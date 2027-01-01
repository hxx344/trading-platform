import { useMemo } from 'react';
import { hedgeTaskLine, isActive, money, orderState, quantityText, signedMoney, STATUS_TEXT, strategyName, taskSummary, utcTime, type OptionsLiveReadStatus } from './options-form.ts';
import type { OptionsState, Task, TrackedGroupView } from './options-types.ts';
import { useCoarseNow } from '../use-live-resource.ts';
import { Bar, EvidenceReview, marginLabel, number, Panel } from './OptionsShared.tsx';

export function HealthPanel({ state }: { state: OptionsState | null }) {
  const health = state?.health ?? null;
  const rate = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const im = rate(health?.initialMarginRate), mm = rate(health?.maintenanceMarginRate);
  const pm = health?.portfolioMargin ?? null;
  const increment = (value: number | null) => value === null ? '—' : `${value >= 0 ? '+' : ''}${money(value)}`;
  return <section className="health panel" aria-label="账户保证金健康度">
    <div className="panel-h"><h2>账户保证金健康度</h2><span className="source-tag">{health?.available ? `Bybit ${state?.account ?? ''}` : '未连接账户'}</span></div>
    {!health?.available ? <div className="health-unavailable">{health?.message ? `账户读取失败：${health.message}` : '连接账户后，将显示余额、保证金和风险指标。'}</div> : <div className="health-content">
      <div className="health-values"><div className="balance-featured"><span>可用余额</span><strong>{number(health.availableBalanceUsd)}</strong><small>USD</small></div><div><span>保证金余额</span><strong>{number(health.marginBalanceUsd)}</strong><small>USD</small></div><div><span>总权益</span><strong>{number(health.totalEquityUsd)}</strong><small>USD</small></div></div>
      <div className="health-metric"><div><span>初始保证金率</span><b>{im === null ? '—' : `${(im * 100).toFixed(2)}%`}</b></div><Bar className="progress" ratio={im} /></div>
      <div className="health-metric"><div><span>维护保证金率</span><b>{mm === null ? '—' : `${(mm * 100).toFixed(2)}%`}</b></div><Bar className="progress danger" ratio={mm} /></div>
      <div className="health-account-mode"><span>账户模式</span><strong>{marginLabel(health.marginMode)}</strong></div>
      {health.marginMode === 'PORTFOLIO_MARGIN' ? <details className="disclosure"><summary>真实 PM 明细 · 8 项</summary><div className="pm-details">{pm ? <>
        <div><span>真实账户 IM</span><strong>{money(pm.accountIm)}</strong></div><div><span>真实账户 MM</span><strong>{money(pm.accountMm)}</strong></div>
        <div><span>BTC 风险单元 IM</span><strong>{money(pm.assetIm)}</strong></div><div><span>BTC 风险单元 MM</span><strong>{money(pm.assetMm)}</strong></div>
        <div><span>本次开仓 IM 增量</span><strong className={pm.incrementalImUsd === null ? 'muted' : pm.incrementalImUsd > 0 ? 'loss' : 'profit'}>{increment(pm.incrementalImUsd)}</strong></div>
        <div><span>本次开仓 MM 增量</span><strong className={pm.incrementalMmUsd === null ? 'muted' : pm.incrementalMmUsd > 0 ? 'loss' : 'profit'}>{increment(pm.incrementalMmUsd)}</strong></div>
        <div><span>Contingency</span><strong>{money(pm.contingency)}</strong></div>
        <div><span>最大压力场景</span><strong>{pm.maxLossPriceMove === null ? '—' : `价格 ${(pm.maxLossPriceMove * 100).toFixed(0)}% · IV ${pm.maxLossIvShock === null ? '—' : `${(pm.maxLossIvShock * 100).toFixed(0)}%`}`}</strong></div>
      </> : <div className="pm-message">真实 PM 明细不可用：{health.portfolioMarginMessage ?? '等待 Bybit 返回'}</div>}</div></details> : null}
    </div>}
  </section>;
}

function ActiveElapsed({ acceptedAt }: { acceptedAt: number }) {
  const now = useCoarseNow(1_000);
  const elapsed = Math.max(0, Math.floor((now - acceptedAt) / 1000));
  return <span>耗时 {Math.floor(elapsed / 60)}分 {elapsed % 60}秒</span>;
}

function TaskCard({ task, state, stopping, onStop }: { task: Task; state: OptionsState; stopping: boolean; onStop: (task: Task) => void }) {
  const summary = useMemo(() => taskSummary(task, state.orders, state.executions), [task, state.orders, state.executions]);
  const active = isActive(task);
  const finishedElapsed = task.finishedAt !== null ? Math.max(0, Math.floor((task.finishedAt - task.acceptedAt) / 1000)) : null;
  const amount = (value: number) => summary.amountsComplete ? signedMoney(value, summary.currency ?? 'USDT') : '待核对';
  const stopped = task.stopRequested || task.status === 'stopping';
  const unknown = summary.legs.some(leg => leg.unknown);
  const message = task.error ?? (task.netBlocked ? '净价限制已触发，未成交委托已停止。' : task.riskBlocked ? '组合风险超出上限，未成交委托已停止。' : null);
  return <article className="execution-card" data-active={String(active)}>
    <div className="execution-card-head"><div><h3>{task.scheduled ? <span className="lock-badge scheduled-tag">定时</span> : null}{task.aiProposalId ? <span className="lock-badge scheduled-tag" title={`来自 AI 提案 ${task.aiProposalId}`}>AI 提案</span> : null}{task.execution === 'taker' ? <span className="lock-badge scheduled-tag" title="确认时选了对手价立即成交：每腿一张 IOC">对手价</span> : null}{task.rfq ? <span className="lock-badge scheduled-tag" title={`询价 ${task.rfq.rfqId} · 报价 ${task.rfq.quoteId}`}>询价 · {task.rfq.deskCode || '做市商'}</span> : null}{task.type === 'close' ? '平仓组合' : '开仓组合'} · {strategyName(task.mode)}</h3><span className="execution-status">{STATUS_TEXT[task.status]}{unknown ? ' · 成交待核对' : ''}</span></div>
      {finishedElapsed === null ? <ActiveElapsed acceptedAt={task.acceptedAt} /> : <span>耗时 {Math.floor(finishedElapsed / 60)}分 {finishedElapsed % 60}秒</span>}
      {active ? <button type="button" className="button stop-execution" disabled={stopped || stopping} title={stopped ? '已请求停止，正在等待终态' : stopping ? '停止请求待核对' : undefined} onClick={() => onStop(task)}>{stopped ? '已请求停止 · 等待终态' : stopping ? '停止请求待核对…' : '停止执行'}</button> : null}</div>
    <div className="execution-progress"><span>{summary.ratio === null ? `共 ${summary.totalLegs} 腿` : `完成 ${summary.completedLegs} / ${summary.totalLegs} 腿`}</span><span>{summary.ratio === null ? '进度待核对' : `${Math.round(summary.ratio * 100)}%`}</span><progress max={1} value={summary.ratio ?? undefined} aria-label="组合成交进度" /></div>
    <div className="execution-amounts"><div><span>累计成交净额（未扣费）</span><strong>{amount(summary.gross)}</strong></div><div><span>手续费</span><strong>{amount(-summary.fee)}</strong></div><div><span>累计成交净额（含费）</span><strong>{amount(summary.net)}</strong></div></div>
    {message ? <p className="execution-caveat">{message}</p> : null}
    {!summary.amountsComplete ? <p className="execution-caveat">金额与费用待核对，缺失数据未计作零。</p> : null}
    {active || summary.completedLegs !== summary.totalLegs ? <p className="execution-caveat">分腿尚未全部完成时，净价限制不代表已实现净额。停止仅撤未成交委托，已成交部分保留。</p> : null}
    <div className="execution-legs">{summary.legs.map(leg => <div className="execution-leg" key={leg.symbol}>
      <div><strong>{leg.symbol}</strong><span>{leg.side === 'Sell' ? '卖出' : '买入'}</span></div>
      <div className="execution-leg-quantity"><span>已成 <b>{quantityText(leg.filled)}</b></span><span>目标 <b>{quantityText(leg.target)}</b></span><span>剩余 <b>{quantityText(leg.remaining)}</b> BTC</span><span className={leg.unknown ? 'loss' : leg.complete ? 'profit' : 'muted'}>{leg.unknown ? '待核对' : leg.complete ? '已完成' : '未完成'}</span></div>
      <details><summary>委托详情 · {leg.orders.length} 笔</summary><div className="orders-table-wrap"><table className="orders-table" aria-label="本腿委托明细"><tbody>{leg.orders.map(order => { const phase = orderState(order, task); return <tr key={order.link}>
        <td data-label="合约 / 订单标识" className="order-contract"><strong>{order.symbol}</strong><small>关联 {order.link}</small><small>交易所 {order.orderId || '--'}</small></td>
        <td data-label="执行"><div className="order-operation">{task.type === 'close' ? '平仓' : '开仓'} <span>{order.kind === 'ioc' ? 'IOC' : order.kind === 'rfq' ? 'RFQ' : 'BBO'}</span></div><span className={`order-side ${order.side === 'Buy' ? 'buy' : 'sell'}`}>{order.side === 'Buy' ? '买入' : '卖出'}</span></td>
        <td data-label="价格 · USD"><div className="order-values"><span><small>最近</small><b>{order.price ?? '--'}</b></span></div></td>
        <td data-label="数量 · BTC"><div className="order-values"><span><small>委托</small><b>{quantityText(order.qty)}</b></span><span><small>累计成交</small><b>{quantityText(order.filledQty)}</b></span></div></td>
        <td data-label="状态阶段"><span className="order-phase" data-tone={phase.tone}>{phase.label}</span>{order.message ? <small className="order-exchange-status">{order.message}</small> : null}</td>
        <td data-label="时间 · UTC"><div className="order-values order-times"><span><small>更新</small><b>{utcTime(order.updatedAt)}</b></span><span><small>创建</small><b>{utcTime(order.createdAt)}</b></span></div></td>
      </tr>; })}</tbody></table></div></details>
    </div>)}{task.hedge ? (() => { const line = hedgeTaskLine(task.hedge); return <div className="execution-leg execution-hedge">
      <div><strong>{task.hedge.symbol} 永续</strong><span>{task.hedge.side === 'Buy' ? '买入开多' : '卖出开空'}</span></div>
      <div className="execution-leg-quantity"><span>{line.detail}</span><span className={line.tone}>{line.label}</span></div>
      {task.hedge.message ? <p className="execution-caveat">{task.hedge.message}</p> : null}
      {task.hedge.orderQty !== null ? <small className="muted">关联 {task.hedge.link} · 交易所 {task.hedge.orderId || '--'}</small> : null}
      {task.status === 'recovery_needed' && task.hedge.status === 'unknown'
        ? <EvidenceReview kind="hedge" id={task.id} link={task.hedge.link} /> : null}
    </div>; })() : null}</div>
    <details className="execution-identifiers"><summary>执行标识与时间</summary><p>任务 {task.id}<br />请求 {task.requestId}<br />方案 {task.planId}<br />创建 {utcTime(task.acceptedAt)} UTC{task.finishedAt ? <><br />结束 {utcTime(task.finishedAt)} UTC</> : null}</p></details>
  </article>;
}

export function OptionsPositionsTab({ data, trackedGroups, totalTrackedLegs, busy, preparing, closeBlockedReason, onPrepareClose, onRefresh }: {
  data: OptionsState | null;
  trackedGroups: readonly TrackedGroupView[];
  totalTrackedLegs: number;
  busy: boolean;
  preparing: 'open' | 'close' | null;
  closeBlockedReason: string | null;
  onPrepareClose: (groupId: string) => void;
  onRefresh: () => void;
}) {
  return <div className="tab-pane"><div className="pos-grid">
    <Panel className="tracked-panel" title="跟踪策略" detail={<span className="muted">{trackedGroups.length ? `${trackedGroups.length} 组 · ${totalTrackedLegs} 腿` : '无'}</span>} right={trackedGroups.length === 1 ? `开仓任务 ${trackedGroups[0]!.groupId}` : undefined}>
      {trackedGroups.length ? <div className="tracked-groups-list">{trackedGroups.map(group => <div className="tracked-group-card" key={group.groupId}>
        <div className="tracked-group-head">
          <div className="tracked-group-meta">
            <strong>#{group.groupId}</strong>
            <span>{strategyName(group.mode)}</span>
            {group.aiProposalId ? <span>提案 #{group.aiProposalId}</span> : null}
            {group.acceptedAt ? <span>{utcTime(group.acceptedAt)} UTC</span> : null}
          </div>
          <button type="button" className="button close-button tracked-group-close" disabled={busy || preparing !== null || closeBlockedReason !== null} title={(closeBlockedReason ?? (preparing !== null ? (preparing === 'close' ? '正在生成平仓方案' : '正在生成开仓方案') : null)) ?? undefined} onClick={() => onPrepareClose(group.groupId)}>平仓此组</button>
        </div>
        <div className="positions">{group.legs.map(leg => <div className="position-row" key={`${group.groupId}|${leg.symbol}|${leg.side}`}><strong>{leg.symbol}</strong><span>{leg.side} · {quantityText(leg.size)}</span><span className="muted">跟踪数量</span></div>)}</div>
      </div>)}</div> : <div className="empty">没有跟踪中的策略</div>}
      <p className="panel-f">每次平仓针对单个跟踪组合并只平其跟踪数量。持仓在交易所被手动平掉时，须有交易所平仓历史且再读持仓仍不在，才会退役对应的腿。</p>
    </Panel>
    <section className="panel activity-panel" aria-label="仓位与事件">
      <div className="panel-h"><h2>仓位与事件</h2><div className="right"><button type="button" className="link-button" onClick={onRefresh}>刷新 ↗</button></div></div>
      <div className="subhead">当前仓位<span>POSITIONS</span></div>
      {data?.positions?.rows.length ? <div className="positions">{data.positions.rows.map(position => <div className="position-row" key={`${position.symbol}|${position.side}`}><strong>{position.symbol}</strong><span>{position.side} · {quantityText(position.size)}</span><span className={position.unrealisedPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}>{money(position.unrealisedPnl)}</span></div>)}</div> : <div className="positions empty">{data?.positions ? '暂无持仓' : data?.positionsError ? `持仓读取失败：${data.positionsError}` : '等待持仓同步…'}</div>}
      <div className="subhead log-title">成交与手续费<span>FILLS</span></div>
      {data?.executions.length ? <div className="executions">{data.executions.map(item => <div className="execution-row" key={item.execId}><strong>{item.symbol}</strong><span>{item.side} {item.execQty.toFixed(4)} · {money(item.execPrice)}{item.chainPrice !== null ? ` · 链基准 ${item.chainPrice.toFixed(4)}` : ''} · {utcTime(item.execTime)}</span><span className="exec-fee">-{item.execFee.toFixed(6)} {item.feeCurrency}</span></div>)}</div> : <div className="executions empty">暂无成交记录</div>}
    </section>
  </div></div>;
}

export function OptionsOrdersTab({ data, activeTasks, history, busy, stops, stateError, stateStatus, stateStale, receivedAt, onStop }: {
  data: OptionsState | null;
  activeTasks: readonly Task[];
  history: readonly Task[];
  busy: boolean;
  stops: ReadonlySet<string>;
  stateError: Error | null;
  stateStatus: OptionsLiveReadStatus;
  stateStale: boolean;
  receivedAt: number | null;
  onStop: (task: Task) => void;
}) {
  const syncStale = stateStatus === 'offline' || stateError !== null || stateStale;
  const syncLabel = stateStatus === 'offline' ? '已离线' : stateError ? '刷新失败' : stateStale ? '同步已过期' : receivedAt ? `已同步 ${utcTime(receivedAt).slice(6)}` : '等待同步';
  return <div className="tab-pane">
    <section className="panel orders-panel" aria-label="组合执行" data-state={syncStale ? 'stale' : 'ready'}>
      <div className="panel-h"><h2>组合执行<span className="heading-detail">当前进度与净额</span></h2><span className="source-tag" id="ordersSyncState">{syncLabel}</span></div>
      <div className="orders-toolbar"><span>执行中 {activeTasks.length} 组 · 最近结束 {history.length} 组</span><span>前台每 {busy ? 1 : 5} 秒</span></div>
      <div className="panel-b">
        {data ? <>
          <div className="execution-groups">{activeTasks.map(task => <TaskCard key={task.id} task={task} state={data} stopping={stops.has(task.id)} onStop={onStop} />)}</div>
          {!activeTasks.length ? <div className="empty">当前无活动执行</div> : null}
          {history.length ? <details className="execution-history"><summary>最近结束的组合 · {history.length} 笔</summary><div className="execution-groups">{history.map(task => <TaskCard key={task.id} task={task} state={data} stopping={false} onStop={() => undefined} />)}</div></details> : null}
        </> : <div className="empty">{stateError ? `读取失败：${stateError.message}` : '等待执行任务同步…'}</div>}
      </div>
      <p className="orders-note">每次开仓或平仓按一笔组合跟踪。各腿数量单位 BTC；成交净额与手续费按实际币种展示，缺失金额待核对。停止只撤未成交委托，已成交部分保留。</p>
    </section>
  </div>;
}
