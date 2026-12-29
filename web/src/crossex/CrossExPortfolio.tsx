import { useListFilters } from '../shared/use-list-filters.ts';
import { useEffect, useState } from 'react';
import { CircleStop, Layers3, Pause, Settings2, Star } from 'lucide-react';
import { baseCoinOf, formatLegShort, isLegacyExecution, quoteCoinOf } from '../../../src/crossex/pair.ts';
import type { PortfolioLimits, PortfolioRow, PortfolioView, State } from '../../../src/crossex/types.ts';
import { clock } from '../labels.ts';
import { TableEmpty } from '../StateViews.tsx';
import { currentTaskAccount, taskPercent, taskQuantity } from './crossex-display.ts';
import { canAddToPair, formatDecimal, sizeLabel, VENUE } from './crossex-form.ts';
import { parsePortfolioLimits, portfolioOccupied, portfolioQuote, showAccountHandoff, type LimitsDraft } from './portfolio-form.ts';
import type { CrossExVM } from './use-crossex.ts';
import { VenueMark } from './VenueMark.tsx';
import { PairEarnings, PairNetSummary } from './CrossExInsights.tsx';
import { entryBasisView, tradeResult } from './desk-insights.ts';
import { useDeskJump } from './desk-navigation.ts';
import './crossex-portfolio.css';

const statusText = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };
const attention = (row: PortfolioRow) => row.pendingLeverage || row.residual || row.pending || row.job?.status === 'review';
const usd = (value: string | null | undefined) => formatDecimal(value, 2);
const cap = (value: string) => Number(value) === 0 ? '未另设' : usd(value);

function sameLimits(a: PortfolioLimits, b: PortfolioLimits) {
  return a.concurrency === b.concurrency && a.maxPairUsd === b.maxPairUsd && a.maxTotalUsd === b.maxTotalUsd;
}

function PortfolioLimitsForm({ vm, limits }: { vm: CrossExVM; limits: PortfolioLimits }) {
  const [edit, setEdit] = useState<{ base: PortfolioLimits; draft: LimitsDraft } | null>(null);
  const draft = edit?.draft ?? { ...limits, concurrency: String(limits.concurrency) };
  const parsed = parsePortfolioLimits(draft);
  const dirty = 'error' in parsed || !sameLimits(parsed.limits, limits);
  const conflict = dirty && edit && !sameLimits(edit.base, limits);
  useEffect(() => {
    if (edit && !sameLimits(edit.base, limits) && !dirty) setEdit(null);
  }, [dirty, edit, limits]);
  const field = (name: keyof LimitsDraft, label: string) => <label>{label}
    <input value={draft[name]} disabled={vm.busy} inputMode={name === 'concurrency' ? 'numeric' : 'decimal'}
      onChange={event => setEdit({ base: edit?.base ?? limits, draft: { ...draft, [name]: event.target.value } })} />
  </label>;
  const disabled = !!conflict || !dirty || 'error' in parsed || vm.unavailable || vm.busy;
  const saveTitle = conflict ? '服务端限额已变化，请先载入最新限额'
    : 'error' in parsed ? parsed.error
    : !dirty ? '限额未修改'
    : vm.unavailable ? '组合状态待刷新'
    : vm.busy ? '当前有操作进行中'
    : undefined;
  return <form className="cx-portfolio-limits" aria-label="组合限额" onSubmit={event => {
    event.preventDefault();
    if (!disabled && 'limits' in parsed) void vm.changePortfolio({ action: 'limits', limits: parsed.limits });
  }}>
    {field('concurrency', '同时发单组数（1–8）')}
    {field('maxTotalUsd', '全户名义限额（USD）')}
    {field('maxPairUsd', '单组名义限额（USD）')}
    <div className="toolbar">
      <button type="submit" className="button primary" disabled={disabled} title={saveTitle}>保存限额</button>
      {dirty && <button type="button" className="button secondary" disabled={vm.busy} onClick={() => setEdit(null)}>
        {conflict ? '载入最新限额' : '还原'}</button>}
    </div>
    <small className="muted">名义按双腿绝对值相加，0 表示未另设限额。等待时不占发单名额，共用合约轮流发单。</small>
    {conflict ? <small className="cx-warn" role="alert">服务端限额已变化，请重新核对。</small>
      : 'error' in parsed && <small className="cx-warn" role="alert">{parsed.error}</small>}
  </form>;
}

function coins(amounts: Record<string, string> | null | undefined) {
  if (!amounts) return '缺少完整凭证';
  return Object.entries(amounts).map(([coin, value]) => formatDecimal(value, 8, {signed: true}) + ' ' + coin).join('、') || '—';
}

function PairRow({ row, vm, fresh }: { row: PortfolioRow; vm: CrossExVM; fresh: boolean }) {
  const jump = useDeskJump();
  const { job, pair } = row;
  const net = tradeResult(row, fresh && vm.state ? vm.state.account : null)?.net;
  const entry = entryBasisView(row, fresh);
  const selected = row.key === vm.activeKey;
  const quote = portfolioQuote(row, vm.now);
  const pct = job && taskPercent(job.done, job.plan.qty);
  const waiting = job?.status === 'running' && !row.pending && !row.residual && job.nextAt && job.nextAt > vm.now;
  const title = [pair.legA, pair.legB].map(leg => formatLegShort(leg) + '/' + quoteCoinOf(leg.symbol)).join('、') +
    ' ' + (pair.ratioMode === 'qty' ? '数量' : '名义') + ' 1:' + pair.ratio;
  const protection = [row.adl && 'ADL', row.rebalance && '自动调仓'].filter(Boolean).join(' · ');
  const issue = [row.pendingLeverage && '杠杆未决', row.pending && '未决', row.residual && '残腿'].filter(Boolean).join(' · ');
  const stale = vm.unavailable || quote === 'stale';
  function inspect() {
    if (!selected) return vm.selectPair(pair);
    const selector = job ? '.cx-progress' : row.pending || row.residual ? '.cx-positions-panel' : '.cx-books-area';
    jump(selector);
  }
  return <tr data-selected={selected} data-pair={row.key}>
    <th scope="row" className="cx-portfolio-name">
      <button type="button" aria-label={'查看 ' + title} aria-pressed={selected} onClick={inspect} disabled={!selected && vm.busy}>
        {[pair.legA, pair.legB].map(leg => <span key={leg.symbol}>
          <VenueMark venue={leg.venue} />{VENUE[leg.venue]} {baseCoinOf(leg.symbol)}/{quoteCoinOf(leg.symbol)}
          <b className={leg.side === 'LONG' ? 'cx-up' : 'cx-down'}>{leg.side === 'LONG' ? '多' : '空'}</b>
        </span>)}
      </button>
    </th>
    <td className="num" data-label="本组 A / B">
      <b>{formatDecimal(row.ownedA, 8, { signed: true })} / {formatDecimal(row.ownedB, 8, { signed: true })}</b>
      <small>{pair.ratioMode === 'qty' ? '数量' : '名义'} 1:{pair.ratio}</small>
      {entry?.avgPairText && <small className="cx-entry-avg">均价 {entry.avgPairText}</small>}
    </td>
    <td className="num" data-label="开仓一档">
      <b>{!stale && quote === 'fresh' ? formatDecimal(row.spreadBps, 2, { signed: true }) + ' bp' : '—'}</b>
      <small className={stale ? 'cx-warn' : undefined}>{stale ? '待刷新' : quote === 'fresh' ? clock(row.at!) : '暂无报价'}</small>
      {entry?.spreadCompact && <small className={entry.spreadTone || undefined}>实成 {entry.spreadCompact}</small>}
    </td>
    <td className="num" data-label="名义 / 浮盈 · USD">
      <b>{fresh ? usd(row.exposureUsd) : '—'}</b>
      <small className={fresh && row.pnlUsd && Number(row.pnlUsd) ? Number(row.pnlUsd) > 0 ? 'cx-up' : 'cx-down' : undefined}>
        {fresh ? formatDecimal(row.pnlUsd, 2, { signed: true }) : '—'}
      </small>
      {net && <small>交易净额 {formatDecimal(net.toFixed(), 2, { signed: true })}</small>}
      {fresh && row.realizedByCoin !== undefined && <details>
        <summary>本组累计</summary>
        <small>已实现毛盈亏 {coins(row.realizedByCoin)}</small>
        <small>手续费 {coins(row.feesByCoin)}</small>
        <small>按成交币种，未计资金费</small>
      </details>}
    </td>
    <td className="num" data-label="预留保证金 · USD">
      <b>{usd(row.reservedUsd)}</b>
      <small>{protection || '—'}</small>
      <PairNetSummary row={row} vm={vm} />
    </td>
    <td className="cx-portfolio-job">
      <span className={attention(row) ? 'cx-warn' : job?.status === 'running' ? 'cx-portfolio-running' : undefined}>
        {job ? (job.plan.action === 'open' ? '开仓' : '平仓') + ' · ' + statusText[job.status] : '无任务'}
        {issue && ' · ' + issue}
      </span>
      {job && pct && <>
        <progress aria-label={title + ' 进度'} value={pct.value} max={100} aria-valuetext={pct.label} />
        <small>{isLegacyExecution(job.plan) ? '配对' : '主腿'} {taskQuantity(job.done)} / {taskQuantity(job.plan.qty)} {sizeLabel(baseCoinOf(pair.legA.symbol) ?? '')} · {pct.label}</small>
      </>}
      {waiting && <small>下次检查 {clock(job.nextAt!)}</small>}
      {row.notice && attention(row) && <small className="cx-warn">{row.notice}</small>}
    </td>
    <td className="cx-portfolio-action">
      <button type="button" className="button secondary" onClick={inspect} disabled={!selected && vm.busy}>
        {selected ? (vm.switchingPair ? '切换中' : '当前组合') : '切换'}
      </button>
      {canAddToPair(row) && <button type="button" className="button primary"
        disabled={vm.additionDisabled || (selected && vm.marketOnly)}
        title={'填入加仓计划 · ' + title} onClick={() => {
          vm.fillAddition(row);
          jump('.cx-ticket', row.key);
        }}>加仓</button>}
      {canAddToPair(row) && <button type="button" className="button secondary"
        disabled={!fresh || vm.busy || vm.unavailable || (selected && vm.marketOnly)}
        aria-label={'平仓 · ' + title} title={'填入只减平仓计划 · ' + title} onClick={() => {
          vm.fillClose(row);
          jump('.cx-ticket', row.key);
        }}>平仓</button>}
      {!vm.switchingPair && job?.status === 'running' && <button type="button" className="button secondary"
        disabled={vm.stopBusy} aria-label={selected ? '暂停本组' : '暂停本组 · ' + title} title={'暂停 · ' + title} onClick={() => void vm.control('pause', selected ? undefined : row)}>暂停本组</button>}
    </td>
  </tr>;
}

export function CrossExPortfolio({ state, portfolio, vm, onExpired }: {
  state: State; portfolio: PortfolioView; vm: CrossExVM; onExpired: () => void;
}) {
  const [settings, setSettings] = useState(false);
  const [{ filter }, changeFilters] = useListFilters('crossex.portfolio', { filter: ['all', 'running', 'attention'] });
  const { pairs, limits } = portfolio;
  const current = pairs.find(row => row.key === vm.activeKey);
  const account = vm.unavailable ? null : currentTaskAccount(state, vm.now);
  const running = pairs.filter(row => row.job?.status === 'running');
  const alerts = pairs.filter(attention);
  const items = filter === 'running' ? running : filter === 'attention' ? alerts : pairs;
  const occupied = current && portfolioOccupied(current);
  const remove = current?.saved || (portfolio.full && current && current.revision > 0 && !occupied);
  const locked = vm.busy || vm.unavailable;
  return <section className="panel cx-portfolio" tabIndex={-1} aria-label="组合工作台">
    <div className="panel-heading">
      <h2><Layers3 size={17} aria-hidden="true" />组合工作台
        <small>{pairs.length ? `${pairs.length} 组 · 运行 ${running.length}` : '暂无组合'}</small>
        {alerts.length > 0 && <small className="cx-warn">需关注 {alerts.length}</small>}
      </h2>
      <div className="toolbar">
        {(!vm.marketOnly || remove) && <button type="button" className="button secondary" disabled={locked || !!(remove && occupied)}
          title={remove && occupied ? '仅可移除空仓且没有任务、未决和自动保护的组合' : undefined}
          onClick={() => void vm.changePortfolio({ action: remove ? 'remove' : 'save', pair: vm.activePair })}>
          <Star size={14} aria-hidden="true" />{remove ? '移除组合' : '收藏当前组合'}
        </button>}
        <button type="button" className="button secondary" aria-expanded={settings} onClick={() => setSettings(!settings)}>
          <Settings2 size={14} aria-hidden="true" />组合限额</button>
        {showAccountHandoff(state) && <button type="button" className="button danger" disabled={locked}
          onClick={() => void vm.changePortfolio({ action: 'handoff-flat' })}>整户已在外部全平</button>}
        <button type="button" className="button secondary" disabled={vm.stopBusy}
          onClick={() => void vm.changePortfolio({ action: 'pause-opens' })}><Pause size={14} aria-hidden="true" />暂停全部开仓</button>
        <button type="button" className="button danger" disabled={vm.stopBusy}
          onClick={() => void vm.changePortfolio({ action: 'halt' })}><CircleStop size={15} aria-hidden="true" />全部急停</button>
      </div>
    </div>
    <dl className="cx-portfolio-totals">
      <div><dt>账户净值 · USD</dt><dd>{usd(account?.equity)}</dd></div>
      <div><dt>本组可用 · USD</dt><dd>{usd(account?.available)}</dd></div>
      <div><dt>全户预留 · USD</dt><dd>{usd(portfolio.reservedUsd)}</dd></div>
      <div><dt>总名义 / 限额 · USD</dt><dd>{account ? usd(portfolio.exposureUsd) : '—'} <small>/ {cap(limits.maxTotalUsd)}</small></dd></div>
      <div><dt>单组限额 · USD</dt><dd>{cap(limits.maxPairUsd)}</dd></div>
      <div><dt>发单并发上限</dt><dd>{limits.concurrency} 组</dd></div>
    </dl>
    {settings && <PortfolioLimitsForm limits={limits} vm={vm} />}
    {current && !vm.marketOnly && (current.revision > 0 || current.job || current.realizedByCoin !== undefined || current.entryBasis !== undefined)
      ? <PairEarnings key={state.sessionScope + ':' + state.bindingVersion + ':' + current.key} row={current} vm={vm} state={state} onExpired={onExpired} />
      : <small className="cx-earnings-empty muted">选择有成交的组合查看损益和资金费。</small>}
    {pairs.length > 0 && <div className="cx-portfolio-note">
      <small className={!account || portfolio.exposureUsd == null ? 'cx-warn' : 'muted'}>
        {!account ? '账户待刷新' : portfolio.exposureUsd == null ? '全户估值不完整' : '本组可用已扣除其他组预留'} · 持仓按本组已入账数量列示 · 交易净额按账本累计，不含资金费 · 综合收益按本轮持仓计
      </small>
      {(pairs.length > 4 || filter !== 'all') && <div className="cx-seg" role="group" aria-label="筛选组合">
        {([['all', '全部'], ['running', '运行中'], ['attention', '需关注']] as const).map(([key, label]) =>
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => changeFilters({ filter: key })}>{label}</button>)}
      </div>}
    </div>}
    {items.length > 0 ? <div className="cx-portfolio-scroll">
      <table className="cx-portfolio-table" aria-label="组合持仓与任务">
        <thead><tr><th>组合 · A / B</th><th className="num">本组持仓 · A / B</th><th className="num">开仓一档</th><th className="num">名义 / 浮盈 · USD</th>
          <th className="num">预留保证金 · USD</th><th>任务与进度</th><th>操作</th></tr></thead>
        <tbody>{items.map(row => <PairRow key={row.key} vm={vm} row={row} fresh={!!account} />)}</tbody>
      </table>
    </div> : pairs.length > 0 && <TableEmpty>没有符合条件的组合</TableEmpty>}
  </section>;
}
