import { useMemo, useState, type ReactNode } from 'react';
import { analyzeCrossExHistory, type FeeSummary } from '../../../src/crossex/history.ts';
import type { Job, Order, State, Venue } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import {
  availableToClose, canArchiveMissing, canSettleLeverage, checkRemainingMargin, computeRemainingMargin,
  costTone, costUnavailableText, credentialsInputError, formatDecimal, formatFee, formatFeeSummary,
  leverageBarrier, leverageDraft, num, resumeScope, spreadTone, summary, toClose, VENUE,
} from './crossex-form.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { Metric } from './CrossExMarket.tsx';
import type { CrossExVM } from './use-crossex.ts';

const VENUES: Venue[] = ['GATE', 'BINANCE', 'OKX'];
const STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };
const side = { BUY: '买', SELL: '卖' };
const hasOwned = (state: State) => VENUES.some(v => !new Decimal(state.owned[v]).isZero());

function RpiProgress({ job, state }: { job: Job; state: State }) {
  const { pending, ioc, status, makerFilled } = job;
  if (!pending && !ioc) return null;
  const conflict = state.pendingConflict || state.iocConflict;
  const net = new Decimal(state.owned.GATE).plus(state.owned[job.plan.short]);
  return <Callout tone={conflict || status === 'review' ? 'error' : 'warning'}>
    {pending && <>
      <p>Gate RPI {side[pending.side]} {pending.qty} 股，挂单价 {pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
      <p>{state.pendingConflict ? '挂单回报冲突，实际成交量待核' : state.pendingPositive && state.pendingFill === '0'
        ? '挂单有成交迹象，数量待核' : '挂单已知成交下限 ' + state.pendingFill + ' 股'}，本单已入账 {makerFilled ?? '—'} 股。</p>
    </>}
    {ioc && <>
      <p>{VENUE[ioc.venue]} IOC {side[ioc.side]} {ioc.qty} 股，保护价 {ioc.price}，原号 {ioc.text}，订单号 {state.iocId ?? '待核实'}。</p>
      <p>{state.iocConflict ? '对冲回报冲突，实际成交量待核' : state.iocPositive && state.iocFill === '0'
        ? '对冲有成交迹象，数量待核' : '对冲已知成交下限 ' + (state.iocFill ?? '—') + ' 股'}，终态待核。</p>
    </>}
    <p>已入账净敞口 {formatDecimal(net.toFixed(), 8, { signed: true })} 股，实际敞口待核。{status === 'review' || conflict
      ? '请在 CrossEx 按原号核查挂单、末笔成交和持仓，若仍有余单请撤销，再核对订单与持仓。' : '撤单期间仍可能成交，请勿重复发送。'}</p>
  </Callout>;
}

export function Progress({ vm, job, state }: { vm: CrossExVM; job: Job; state: State }) {
  const { plan, status, pending } = job;
  const rpi = plan.mode === 'rpi', unsettled = !!pending || !!job.ioc;
  const locked = vm.unavailable || vm.busy;
  const review = status === 'review';
  const computedRemaining = useMemo(() => computeRemainingMargin(state), [state]);
  const remaining = vm.unavailable ? null : checkRemainingMargin(computedRemaining, state, vm.now);
  const residual = new Decimal(state.owned.GATE).plus(state.owned[plan.short]);
  const canClose = !vm.busyJob && availableToClose(state, plan.short);
  function fillClose() {
    vm.edit({ ...toClose(state, plan.short), short: plan.short, timed: plan.qty !== plan.slice,
      slice: plan.slice, intervalSec: String(plan.intervalSec), spreadBps: '0', slippageBps: plan.slippageBps });
    document.querySelector('.cx-ticket')?.scrollIntoView({ block: 'start' });
  }
  return <section className="panel cx-progress">
    <div className="panel-heading">
      <h2>{plan.action === 'open' ? '开仓' : '只减平仓'} · Gate / {VENUE[plan.short]} · {rpi ? 'RPI + IOC' : '双 FOK'} <span className={review ? 'err' : 'cx-warn'}>{STATUS[status]}</span></h2>
      <div className="toolbar">
        {status === 'running' && <button className="button secondary" disabled={vm.stopBusy} onClick={() => void vm.control('pause')}>暂停</button>}
        {status === 'paused' && <button className="button primary" disabled={locked || !resumeScope(state, vm.now)} onClick={() => void vm.control('resume')}>继续执行</button>}
        {(status === 'running' || status === 'paused') && <button className="button danger" disabled={vm.stopBusy} onClick={() => void vm.control('stop')}>停止任务</button>}
        {(review || (!vm.busyJob && hasOwned(state))) && <button className="button secondary" disabled={locked} onClick={() => void vm.control('reconcile')}>核对订单与持仓</button>}
        {status !== 'running' && !unsettled && hasOwned(state) && <button className="button danger" disabled={locked} onClick={() => void vm.control('handoff')}>已在外部全平</button>}
        {canClose && <button className="button primary" disabled={locked} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <div className="panel-body">
      <div className="cx-line"><b>已配对 {job.done} / {plan.qty} 股{plan.action === 'open' && job.startOwned && !new Decimal(job.startOwned).isZero() ? '（起仓 ' + job.startOwned + ' 股）' : ''} · {rpi ? 'Gate 已结成交单 ' + job.batches + ' 笔' : job.batches + ' 批'}</b>
        <span>每批最多 {plan.slice} 股 · 间隔 {plan.intervalSec} 秒 · 最低价差 {plan.spreadBps} bp · 滑点 {plan.slippageBps} bp</span>
        {status === 'running' && <span>{!unsettled && job.nextAt ? '下次检查 ' + stamp(job.nextAt) + ' · ' : ''}有效至 {stamp(job.validUntil)}</span>}
      </div>
      <progress aria-label="双腿成交进度" value={Number(job.done)} max={Number(plan.qty)} />
      {remaining && <p>本任务剩余 {remaining.qty} 股，含缓冲所需保证金 {num(remaining.margin, 2)} USDT。</p>}
      <p className={review ? 'err' : ''} role="status">{job.message}</p>
      {status === 'paused' && !resumeScope(state, vm.now) && <Callout tone="warning">请核对最新账户、委托和持仓。未核实前不能继续执行。</Callout>}
      {review && !unsettled && !residual.isZero() && <Callout tone="error">本模块有{residual.gt(0) ? '多' : '空'}头残腿 {residual.abs().toFixed()} 股。请先核对原委托与实际仓位，再到 CrossEx 人工处理风险。确认三腿均已空仓后，选择「已在外部全平」。</Callout>}
      {rpi ? <RpiProgress job={job} state={state} /> : pending && <Callout tone={state.pendingConflict ? 'error' : 'warning'}>
        <p>待查 {VENUE[pending.venue]} {side[pending.side]} {pending.qty} 股，限价 {pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
        <p>{state.pendingConflict ? '委托或成交回报冲突，无法确认成交数量，不能结清，请到 CrossEx 核实'
          : state.pendingPositive && state.pendingFill === '0' ? '有成交迹象，数量待核'
            : '已知成交下限 ' + state.pendingFill + ' 股'}。此委托未计入本模块已确认持仓。净敞口待核，核对前请勿重复发送。</p>
      </Callout>}
      {!rpi && review && pending && !state.pendingPositive && !state.pendingConflict && state.absentAfter != null && <div className="cx-line">
        <span>{stamp(state.absentAfter)} 起可尝试归档。须在委托发出 24 小时内核实从未创建、三腿全空且无挂单。</span>
        <button className="button danger" disabled={locked || !canArchiveMissing(state, vm.now)}
          onClick={() => void vm.control('archive-missing')}>归档查无委托</button>
      </div>}
      <div className="cx-line">{VENUES.map(v => <span key={v}>{VENUE[v]} 本模块 <b>{state.owned[v]}</b> / 实仓 <b>{state.account?.positions[v] ?? '—'}</b> 股</span>)}</div>
      <details><summary>任务 {job.id} · 更新于 {stamp(job.updatedAt)}</summary>
        <p className="cx-pre">{summary(plan)}</p>
        <OrderRows rows={job.lastOrders} />
      </details>
    </div>
  </section>;
}

function OrderRows({ rows, fees }: { rows: Order[]; fees?: ReadonlyMap<string, FeeSummary> }) {
  if (!rows.length) return <TableEmpty>暂无委托记录</TableEmpty>;
  return <div className="table-wrap"><table className="data">
    <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>委托 / 已成（股）</th><th>限价 / 均价</th><th>手续费</th><th>状态</th><th>订单号 / 原号</th></tr></thead>
    <tbody>{rows.map(o => {
      const resolved = fees?.get(o.id);
      const feeText = resolved ? formatFeeSummary(resolved) : o.filled === '0' ? '—' : formatFee(o.fee, o.feeCoin);
      return <tr key={o.venue + o.id}>
        <td>{stamp(o.at)}</td><td>{VENUE[o.venue]}</td><td>{side[o.side]}{o.reduceOnly ? ' · 只减' : ''}{o.tif && ' · ' + o.tif}</td>
        <td>{o.qty} / {o.filled}</td><td>{o.price} / {o.average ?? '—'}</td><td>{feeText}</td><td>{o.status}</td><td>{o.id} / {o.text}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function HistoryMetric({ name, value, note, tone }: { name: string; value: ReactNode; note?: ReactNode; tone?: 'up' | 'down' | 'warn' }) {
  return <div className="cx-metric">
    <span>{name}</span>
    <strong className={tone && 'cx-' + tone}>{value}</strong>
    {note ? <small>{note}</small> : null}
  </div>;
}

function CredentialsForm({ vm, version }: { vm: CrossExVM; version: string }) {
  const [inputError, setInputError] = useState<string | null>(null);
  return <>
    <form noValidate autoComplete="off" className="cx-config" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const key = String(fields.get('key') ?? '').trim();
      const secret = String(fields.get('secret') ?? '').trim();
      const error = credentialsInputError(key, secret);
      if (error) {
        setInputError(error);
        return;
      }
      setInputError(null);
      event.currentTarget.reset();
      void vm.setup({ key, secret }, version);
    }}>
      <label>Gate API Key<input name="key" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <label>Gate API Secret<input name="secret" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <button type="submit" className="button primary" disabled={vm.busy || vm.unavailable || vm.state?.job?.status === 'running'}>{vm.state?.configured ? '验证并更换' : '验证并连接'}</button>
    </form>
    {inputError && <p className="err" role="alert">{inputError}</p>}
  </>;
}

export function PendingLeverage({ vm, state }: { vm: CrossExVM; state: State }) {
  const pending = state.pendingLeverage;
  if (!pending) return null;
  return <Callout tone="warning">
    <p>{VENUE[pending.venue]} 杠杆待核实，目标 {pending.target}×，当前 {state.account?.leverage[pending.venue] ?? '—'}×。暂不能开仓、移除连接或再次调整。可只减平仓或更换同一账户的密钥。</p>
    <div className="toolbar">
      <span>{leverageBarrier(state, vm.now) ?? stamp(pending.requestedAt + 120000) + ' 起可在 CrossEx 核实后手动结清。'}</span>
      <button className="button danger" disabled={vm.busy || vm.unavailable || !canSettleLeverage(state, vm.now)}
        onClick={() => void vm.settleLeverage()}>核实未决杠杆</button>
    </div>
  </Callout>;
}

export function Account({ vm, state }: { vm: CrossExVM; state: State }) {
  const [venue, setVenue] = useState<Venue>('GATE');
  const [value, setValue] = useState('');
  const { account } = state;
  // The parent mounts a fresh editor on each binding revision, including same-UID key rotation.
  const [version] = useState(state.bindingVersion);
  const removeLocked = vm.busyJob || vm.busy || vm.unavailable || hasOwned(state) || !!state.pendingLeverage;
  const exposure = account && (account.openOrders.length > 0 || VENUES.some(v => !new Decimal(account.positions[v]).isZero()));
  const change = leverageDraft(state, venue, value, vm.now);
  const blocked = vm.unavailable ? '等待服务刷新' : vm.busy ? '正在处理操作，请稍候' : change.error;
  if (!state.configured) return <section className="panel cx-setup">
    <div className="panel-heading"><h2>连接专用 Gate CrossEx 账户</h2></div>
    <div className="panel-body">
      <p>使用跨所全仓、单向持仓的专用 Gate API Key。三份 KORU 合约仅由本模块交易。无需原生 Binance 或 OKX 密钥。</p>
      <CredentialsForm vm={vm} version={version} />
    </div>
  </section>;
  return <section className="panel cx-setup">
    <div className="panel-heading"><h2>Gate CrossEx · UID {account?.uid ?? '待核实'}</h2>
      <button className="button secondary" disabled={removeLocked || !!exposure} onClick={() => void vm.setup(null, version)}>移除连接</button>
    </div>
    <div className="panel-body">
      {account && <>
        <div className="cx-line">
          <span>账户净值 <b>{num(account.equity, 2)} USDT</b></span>
          <span>初始保证金 <b>{num(account.initialMargin, 2)} USDT</b></span>
          <span>可用保证金 <b>{num(account.available, 2)} USDT</b></span>
          <span>读取于 {stamp(account.at)}</span>
        </div>
        <div className="cx-positions">
          {VENUES.map(v => <Metric key={v} name={VENUE[v] + ' · ' + account.leverage[v] + '× · 实仓 / 本模块（股）'} value={account.positions[v] + ' / ' + state.owned[v]} />)}
        </div>
        <form className="cx-config" onSubmit={async event => {
          event.preventDefault();
          if (blocked || !change.request) return;
          const submittedValue = value;
          if (await vm.leverage(venue, submittedValue)) setValue(cur => cur === submittedValue ? '' : cur);
        }}>
          <label>调整实盘杠杆<select disabled={vm.busy} value={venue} onChange={e => { setVenue(e.target.value as Venue); setValue(''); }}>
            {VENUES.map(v => <option key={v} value={v}>{VENUE[v]} KORU / USDT</option>)}
          </select></label>
          <label>目标倍数<input disabled={vm.busy} required inputMode="numeric" value={value} onChange={e => setValue(e.target.value)} maxLength={3} /></label>
          <button className="button secondary" disabled={!!blocked || !change.request}>修改杠杆</button>
        </form>
        <div className="cx-line" role="status">
          {change.detail && <span>{change.detail}</span>}
          <span className={blocked && value ? 'cx-warn' : 'muted'}>{blocked || '只调整所选合约，不改变持仓股数。'}</span>
        </div>
      </>}
      <details>
        <summary>更换密钥 · 只允许同一 UID 重新验证，原任务和归属不变</summary>
        {state.job?.status === 'running' ? <small>更换密钥前请先暂停任务。</small> : <CredentialsForm vm={vm} version={version} />}
      </details>
    </div>
  </section>;
}

export function History({ state, open, onToggle }: { state: State; open: boolean; onToggle: (open: boolean) => void }) {
  const [tab, setTab] = useState<'open' | 'orders' | 'trades'>('open');
  const labels = { open: '当前挂单', orders: '近期委托', trades: '近期成交' };
  const openCount = state.account ? String(state.account.openOrders.length) : '—';
  const unloaded = state.historyLoaded === false;
  const hasCachedHistory = Boolean(state.historyError && (state.orders.length || state.trades.length));
  const canAnalyze = open && (!unloaded || hasCachedHistory);
  const analysis = useMemo(
    () => canAnalyze
      ? analyzeCrossExHistory(state.orders, state.trades, {
          ordersTruncated: state.ordersTruncated,
          tradesTruncated: state.tradesTruncated,
          openOrders: state.account?.openOrders,
          rpiJob: state.job?.plan.mode === 'rpi',
        })
      : null,
    [canAnalyze, state.orders, state.trades, state.ordersTruncated, state.tradesTruncated, state.account?.openOrders, state.job?.plan.mode],
  );
  const hasTradeView = Boolean(state.trades.length || analysis?.pairs.length || analysis?.unmatched.length);
  const rowsEmpty = tab === 'orders' ? !state.orders.length : !hasTradeView;
  const s = analysis?.summary;
  const truncatedList = s ? [s.ordersTruncated && '历史委托', s.tradesTruncated && '逐笔成交'].filter(Boolean).join('、') : '';
  const feeValue = s ? (s.pairedCount > 0 ? formatFeeSummary(s.pairedFees) : formatFeeSummary(s.allFees)) : '—';
  const feeNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '两腿实收合计')
    : s && s.unmatchedCount > 0 ? '未配对单腿合计' : null;
  const costNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '差价损失 + 配对手续费')
    : null;
  return <details className="panel cx-history" open={open} onToggle={e => onToggle(e.currentTarget.open)}>
    <summary className="panel-heading">
      <h2>账户记录 · KORU</h2>
      <small className={state.historyError ? 'err' : 'muted'}>
        {state.historyError ? `当前挂单 ${openCount} · 委托 — · 成交 — · 历史读取失败`
          : unloaded ? `当前挂单 ${openCount} · ${open ? '正在加载近期记录…' : '展开后加载最近 100 条委托与成交'}`
            : `当前挂单 ${openCount} · 委托 ${state.orders.length} · 成交 ${state.trades.length}`}
      </small>
    </summary>
    <div className="panel-body">
      <div className="cx-seg">{(['open', 'orders', 'trades'] as const).map(key =>
        <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{labels[key]}</button>)}</div>
      {state.historyError && <Callout tone="error">{state.historyError}</Callout>}
      {tab === 'open' ? state.account ? <OrderRows rows={state.account.openOrders} /> : <TableEmpty>挂单读取失败</TableEmpty>
        : state.historyError && rowsEmpty ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
          : !state.historyError && unloaded ? <TableEmpty>{open ? '正在加载最近 100 条委托与成交…' : '展开后加载最近 100 条委托与成交'}</TableEmpty>
            : tab === 'orders' ? <div className="cx-history-trades">
              {state.ordersTruncated && <Callout tone="warning">
                历史委托已达单页 100 条上限，更早的 KORU 委托可能被截断或已被其他合约记录挤出当前窗口。
              </Callout>}
              <OrderRows rows={state.orders} fees={analysis?.orderFees} />
            </div>
              : hasTradeView && analysis && s ? <div className="cx-history-trades">
                {truncatedList && <Callout tone="warning">
                  {truncatedList}已达单页 100 条上限，更早记录可能被截断，以下仅汇总当前窗口内的完整配对。
                  {s.truncatedBoundaryCount > 0 ? `另有 ${s.truncatedBoundaryCount} 笔位于截断尾部且无委托佐证的逐笔组已排除自动配对。` : ''}
                </Callout>}
                {s.unmatchedCount > 0 && <Callout tone="warning">
                  窗口内有 {s.unmatchedCount} 笔未配对单腿成交（含残腿、未结清或关联记录不全），不计入配对差价损失
                  {Object.keys(s.unmatchedFees.byCoin).length > 0 || s.unmatchedFees.hasUnknownCoin
                    ? `；单腿手续费 ${formatFeeSummary(s.unmatchedFees)}` : ''}。
                </Callout>}
                <div className="cx-metrics cx-history-metrics">
                  <HistoryMetric
                    name="已配对批次"
                    value={`${s.pairedCount} 批 · ${formatDecimal(s.pairedQty, 8)} 股`}
                    note={s.unmatchedCount > 0 ? `未配对 ${s.unmatchedCount} 笔` : '双腿等股配对'}
                  />
                  <HistoryMetric
                    name="差价损失"
                    value={s.totalSpreadLoss !== null ? `${formatDecimal(s.totalSpreadLoss, 4, { signed: true })} USDT` : '—'}
                    tone={costTone(s.totalSpreadLoss)}
                    note={s.weightedSpreadBps !== null ? `加权价差 ${formatDecimal(s.weightedSpreadBps, 2, { signed: true })} bp` : '暂无配对'}
                  />
                  <HistoryMetric
                    name={s.pairedCount > 0 ? '配对实收手续费' : '窗口内手续费'}
                    value={feeValue}
                    note={feeNote}
                  />
                  <HistoryMetric
                    name="合计执行成本"
                    value={s.totalCostUsdt !== null ? `${formatDecimal(s.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
                    tone={costTone(s.totalCostUsdt)}
                    note={costNote}
                  />
                </div>
                {analysis.pairs.length > 0 && <>
                  <div className="cx-line cx-subhead">
                    <b>双腿配对明细</b>
                    <span>差价损失 / 成本 / 手续费：正为支出、负为收益或返佣；实际价差正为有利</span>
                  </div>
                  <div className="table-wrap"><table className="data cx-pairs">
                    <thead><tr><th>时间</th><th>方向 / 空腿</th><th>股数</th><th>Gate / 空腿均价</th><th>实际价差</th><th>差价损失</th><th>两腿手续费</th><th>合计成本</th></tr></thead>
                    <tbody>{analysis.pairs.map(p => {
                      const sTone = spreadTone(p.spreadBps);
                      const lTone = costTone(p.spreadLoss);
                      const cTone = costTone(p.totalCostUsdt);
                      return <tr key={p.id}>
                        <td>{stamp(p.at)}</td>
                        <td>{p.action === 'open' ? '开仓' : '平仓'} · {VENUE[p.shortVenue]}{p.mode === 'rpi' && <small className="cx-cell-note">RPI + IOC</small>}</td>
                        <td>{p.qty}</td>
                        <td>{formatDecimal(p.gatePrice, 6)} / {formatDecimal(p.shortPrice, 6)}</td>
                        <td className={sTone && 'cx-' + sTone}>{formatDecimal(p.spreadBps, 2, { signed: true })} bp</td>
                        <td className={lTone && 'cx-' + lTone}>{formatDecimal(p.spreadLoss, 4, { signed: true })} USDT</td>
                        <td>{formatFeeSummary(p.fee)}</td>
                        <td className={cTone && 'cx-' + cTone}>
                          {p.totalCostUsdt !== null ? `${formatDecimal(p.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
                          {p.costUnavailableReason ? <small className="cx-cell-note">{costUnavailableText(p.costUnavailableReason)}</small> : null}
                        </td>
                      </tr>;
                    })}</tbody>
                  </table></div>
                </>}
                <div className="cx-line cx-subhead">
                  <b>逐笔成交明细</b>
                  <span>{state.trades.length ? `共 ${state.trades.length} 笔` : '逐笔未返回，以上按委托记录统计'}</span>
                </div>
                {state.trades.length > 0 && <div className="table-wrap"><table className="data cx-trades">
                  <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交股数</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
                  <tbody>{state.trades.map(row => <tr key={row.venue + row.id}>
                    <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}</td><td>{side[row.side]}</td>
                    <td>{row.qty}</td><td>{row.price}</td>
                    <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
                    <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
                    <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
                  </tr>)}</tbody>
                </table></div>}
                <small className="muted">仅统计最近 100 条委托与成交。RPI 挂单与关联 IOC 按原号汇总，终态或等股数量不全时不配对。差价损失 = 买入金额 − 卖出金额（正为损失、负为收益），实际价差 =（卖出 − 买入）÷ 买入。手续费按交易所原符号统计（正为扣费、负为返佣），缺费或非 USDT 币种不折算计入合计成本，不含资金费率与股息。</small>
              </div> : state.historyError ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
                : truncatedList ? <div className="cx-history-trades">
                  <Callout tone="warning">
                    {truncatedList}已达单页 100 条上限，当前窗口内未筛出 KORU 成交记录，更早记录可能已被截断。
                  </Callout>
                  <TableEmpty>暂无成交记录</TableEmpty>
                </div> : <TableEmpty>暂无成交记录</TableEmpty>}
    </div>
  </details>;
}
