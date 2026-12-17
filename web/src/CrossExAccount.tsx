import { useMemo, useState } from 'react';
import type { Job, Order, State, Venue } from '../../src/crossex/types.ts';
import Decimal from '../../src/vendor/decimal.mjs';
import {
  availableToClose, canArchiveMissing, canSettleLeverage, checkRemainingMargin, computeRemainingMargin,
  credentialsInputError, leverageBarrier, leverageDraft, num, resumeScope, summary, toClose, VENUE,
} from './crossex-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';
import { stamp } from './labels.ts';
import { Metric } from './CrossExMarket.tsx';
import type { CrossExVM } from './use-crossex.ts';

const VENUES: Venue[] = ['GATE', 'BINANCE', 'OKX'];
const STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };
const side = { BUY: '买', SELL: '卖' };
const hasOwned = (state: State) => VENUES.some(v => !new Decimal(state.owned[v]).isZero());

export function Progress({ vm, job, state }: { vm: CrossExVM; job: Job; state: State }) {
  const { plan, status, pending } = job;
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
      <h2>{plan.action === 'open' ? '建仓' : '只减平仓'} · Gate / {VENUE[plan.short]} <span className={review ? 'err' : 'cx-warn'}>{STATUS[status]}</span></h2>
      <div className="toolbar">
        {status === 'running' && <button className="button secondary" disabled={vm.stopBusy} onClick={() => void vm.control('pause')}>暂停</button>}
        {status === 'paused' && <button className="button primary" disabled={locked || !resumeScope(state, vm.now)} onClick={() => void vm.control('resume')}>继续执行</button>}
        {(status === 'running' || status === 'paused') && <button className="button danger" disabled={vm.stopBusy} onClick={() => void vm.control('stop')}>停止任务</button>}
        {(review || (!vm.busyJob && hasOwned(state))) && <button className="button secondary" disabled={locked} onClick={() => void vm.control('reconcile')}>核对订单与持仓</button>}
        {status !== 'running' && !pending && hasOwned(state) && <button className="button danger" disabled={locked} onClick={() => void vm.control('handoff')}>已在外部全平</button>}
        {canClose && <button className="button primary" disabled={locked} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <div className="panel-body">
      <div className="cx-line"><b>已配对 {job.done} / {plan.qty} 股 · {job.batches} 批</b>
        <span>每批最多 {plan.slice} 股 · 间隔 {plan.intervalSec} 秒 · 最低价差 {plan.spreadBps} bp · 滑点 {plan.slippageBps} bp</span>
        {job.nextAt && status === 'running' ? <span>下次检查 {stamp(job.nextAt)} · 有效至 {stamp(job.validUntil)}</span> : null}
      </div>
      <progress aria-label="双腿成交进度" value={Number(job.done)} max={Number(plan.qty)} />
      {remaining && <p>本任务剩余 {remaining.qty} 股，含缓冲所需保证金 {num(remaining.margin, 2)} USDT。</p>}
      <p className={review ? 'err' : ''} role="status">{job.message}</p>
      {status === 'paused' && !resumeScope(state, vm.now) && <Callout tone="warning">请核对最新账户、委托和持仓。未核实前不能继续执行。</Callout>}
      {review && !pending && !residual.isZero() && <Callout tone="error">本模块有{residual.gt(0) ? '多' : '空'}头残腿 {residual.abs().toFixed()} 股。请先核对原委托与实际仓位，再到 CrossEx 人工处理风险。确认三腿均已空仓后，选择「已在外部全平」。</Callout>}
      {pending && <Callout tone={state.pendingConflict ? 'error' : 'warning'}>
        <p>待查 {VENUE[pending.venue]} {side[pending.side]} {pending.qty} 股，限价 {pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
        <p>{state.pendingConflict ? '委托或成交回报冲突，无法确认成交数量，不能结清，请到 CrossEx 核实'
          : state.pendingPositive && state.pendingFill === '0' ? '有成交迹象，数量待核'
            : '已知成交下限 ' + state.pendingFill + ' 股'}。此委托未计入本模块已确认持仓。净敞口待核，核对前请勿重复发送。</p>
      </Callout>}
      {review && pending && !state.pendingPositive && !state.pendingConflict && state.absentAfter != null && <div className="cx-line">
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

function OrderRows({ rows }: { rows: Order[] }) {
  if (!rows.length) return <TableEmpty>暂无委托记录</TableEmpty>;
  return <div className="table-wrap"><table className="data">
    <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>委托 / 已成（股）</th><th>限价 / 均价</th><th>状态</th><th>订单号 / 原号</th></tr></thead>
    <tbody>{rows.map(o => <tr key={o.venue + o.id}>
      <td>{stamp(o.at)}</td><td>{VENUE[o.venue]}</td><td>{side[o.side]}{o.reduceOnly ? ' · 只减' : ''}</td>
      <td>{o.qty} / {o.filled}</td><td>{o.price} / {o.average ?? '—'}</td><td>{o.status}</td><td>{o.id} / {o.text}</td>
    </tr>)}</tbody>
  </table></div>;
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
  const rowsEmpty = tab === 'orders' ? !state.orders.length : !state.trades.length;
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
            : tab === 'orders' ? <OrderRows rows={state.orders} />
              : state.trades.length ? <div className="table-wrap"><table className="data">
                <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交股数</th><th>成交价格</th><th>成交号</th></tr></thead>
                <tbody>{state.trades.map(row => <tr key={row.venue + row.id}><td>{stamp(row.at)}</td><td>{VENUE[row.venue]}</td>
                  <td>{side[row.side]}</td><td>{row.qty}</td><td>{row.price}</td><td>{row.id}</td></tr>)}</tbody>
              </table></div> : <TableEmpty>暂无成交记录</TableEmpty>}
    </div>
  </details>;
}
