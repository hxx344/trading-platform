import './crossex.css';
import { useState } from 'react';
import { KeyRound, RefreshCw } from 'lucide-react';
import { isMakerMode, MAKER_DUST_MS, MAKER_TTL_MS, usesMarketHedge, type ShortVenue, type State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { Account, History, PendingLeverage, Positions, Progress } from './CrossExAccount.tsx';
import { Dividend, Quotes, Risk } from './CrossExMarket.tsx';
import { availableToClose, type Draft, modeLabel, num, previewLimits, summary, toClose, VENUE } from './crossex-form.ts';
import { useCrossEx, type CrossExVM } from './use-crossex.ts';
import { clock } from '../labels.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';

type TextField = Exclude<keyof Draft, 'timed' | 'unit' | 'action' | 'short' | 'mode'>;

function Ticket({ state, vm }: { state: State; vm: CrossExVM }) {
  const { preview, draft, edit, estimate, busy, deny, now } = vm;
  const opening = draft.action === 'open', amount = opening && draft.unit === 'amount';
  const maker = isMakerMode(draft.mode), marketHedge = usesMarketHedge(draft);
  const hedgeTag = draft.short === 'BINANCE' ? '市价' : 'IOC';
  const live = !!state.account;
  const p = estimate?.pricing;
  const remaining = preview ? Math.min(30, Math.ceil((preview.expiresAt - now) / 1000)) : 0;
  const canClose = availableToClose(state, draft.short);
  const errors = p?.waitForSpread || vm.busyJob ? [] : [...new Set(p?.errors ?? [])];
  function field(key: TextField, label: string, unit: string) {
    return <label>{label}<span className="cx-control">
      <input maxLength={22} inputMode={key === 'spreadBps' ? 'text' : 'decimal'} value={draft[key]} onChange={event => edit({ [key]: event.target.value })} />
      <span>{unit}</span>
    </span></label>;
  }
  function setShort(short: ShortVenue) {
    if (short === draft.short) return;
    edit({ short, shortLeverage: short === 'BINANCE' ? '20' : '12', ...(opening ? {} : toClose(state, short)) });
  }
  return <section className="panel cx-ticket">
    <div className="panel-heading"><h2>双腿委托{vm.busyJob ? '草稿' : ''}</h2><small className={live ? 'cx-warn' : 'muted'}>{live ? '实盘 · 全仓' : '公开试算'} · {modeLabel(draft.mode, draft.short)}</small></div>
    <div className="panel-body">
      <fieldset disabled={busy} aria-label="委托参数">
        <div className="cx-seg">
          <button aria-pressed={opening} onClick={() => { if (!opening) edit({ action: 'open', unit: 'amount', qty: '' }); }}>开仓</button>
          <button aria-pressed={!opening} onClick={() => { if (opening) edit(toClose(state, draft.short)); }}>只减平仓</button>
        </div>
        <div className="cx-line"><b>多 Gate / 空腿</b>
          <div className="cx-seg">{(['BINANCE', 'OKX'] as const).map(v =>
            <button key={v} aria-pressed={draft.short === v} onClick={() => setShort(v)}>{VENUE[v]}</button>)}</div>
        </div>
        <div className="cx-seg" role="group" aria-label="执行模式">
          <button aria-pressed={draft.mode === 'fok'} onClick={() => edit({ mode: 'fok' })}>双 FOK</button>
          <button aria-pressed={draft.mode === 'maker'} aria-label={'普通 Maker 挂单 + ' + hedgeTag + ' 对冲'} onClick={() => edit({ mode: 'maker' })}>普通 Maker + {hedgeTag}</button>
          <button aria-pressed={draft.mode === 'rpi'} aria-label={'RPI 挂单 + ' + hedgeTag + ' 对冲'} onClick={() => edit({ mode: 'rpi' })}>RPI + {hedgeTag}</button>
        </div>
        {maker && <small className="muted">{draft.mode === 'maker' ? 'Gate 普通限价只挂单（POC），无需 RPI 权限。' : 'Gate 需 RPI 做市权限。'}拒单不换模式。每次核实新成交后立即在 {VENUE[draft.short]} 用{marketHedge ? '市价单对冲（无保护限价）' : '限价 IOC 吃单对冲'}，不等下一批。盘口变化时批内先撤单核实再自动追价重挂，单次挂单最长 {MAKER_TTL_MS / 1000} 秒，批次间隔仅用于批间，零头最多累计 {MAKER_DUST_MS / 1000} 秒。</small>}
        <div className="cx-line">
          {opening ? <div className="cx-seg">
            <button aria-pressed={amount} onClick={() => edit({ unit: 'amount' })}>按金额折算</button>
            <button aria-pressed={!amount} onClick={() => { if (amount) edit({ unit: 'quantity', qty: estimate?.plan?.qty ?? '' }); }}>按股数</button>
          </div> : <button className="button secondary" disabled={!canClose} onClick={() => edit({ qty: canClose })}>全部可平 {canClose || '—'} 股</button>}
          <div className="cx-seg">
            <button aria-pressed={!draft.timed} onClick={() => edit({ timed: false })}>单次</button>
            <button aria-pressed={draft.timed} onClick={() => edit({ timed: true })}>分时</button>
          </div>
        </div>
        {amount ? field('amount', '每腿参考金额', 'USDT') : field('qty', '每腿总股数', 'KORU')}
        {amount && <small className="muted">按较高标记价向下取整，{preview ? '预览锁定' : '当前'}每腿 <b>{estimate?.plan?.qty ?? '—'}</b> 股。实际金额随成交价变化。</small>}
        {draft.timed && <div className="cx-two">{field('slice', '每批上限', '股')}{field('intervalSec', '批次间隔', '秒')}</div>}
        <div className="cx-two">{field('spreadBps', '最低价差', 'bp')}{field('slippageBps', marketHedge ? '挂单前对冲滑点上限' : maker ? '对冲滑点上限' : '单腿滑点上限', 'bp')}</div>
        <small className="muted">{marketHedge ? '按 Binance 普通深度、挂单前滑点和最低价差推算 Gate 挂单价；Gate 成交后按市价立即对冲，不设保护限价。含 RPI 深度仅供参考。' : maker ? '按空腿普通深度、滑点和最低价差推算 Gate 挂单价，含 RPI 深度仅供参考。' : '按买一或卖一限制滑点，用两腿限价核对最低价差。'}1 bp = 0.01%。</small>
        {!live && <>{field('capital', '模拟本金', 'USDT')}<div className="cx-two">{field('gateLeverage', 'Gate 模拟杠杆', '×')}{field('shortLeverage', '空腿模拟杠杆', '×')}</div></>}
        <div className="cx-two">{field('feeBps', '每腿单程费率假设', 'bp')}{field('dividend', '每股股息差假设', 'USDT')}</div>
      </fieldset>
      <div className="cx-line"><span>预计 {p?.batches ?? '—'} 批</span><span>{marketHedge ? '预估吃单价差' : '限价最差价差'} <b>{num(p?.worstBps, 2)} bp</b></span></div>
      {maker && !preview && p?.gateLimit && (marketHedge ? p.shortEstimate : p.shortLimit) && p.expiresAt > now && !p.errors.length && !vm.unavailable &&
        <div className="cx-line"><span>试算挂单价 <b>{p.gateLimit}</b></span><span>{marketHedge ? <>{VENUE[draft.short]} 市价对冲（末档参考 <b>{p.shortEstimate}</b> USDT）</> : <>{VENUE[draft.short]} IOC 保护价 <b>{p.shortLimit}</b> USDT</>}</span></div>}
      {live && <div className="cx-line"><span>可用 <b>{num(state.account?.available, 2)} USDT</b></span>
        <span>当前杠杆 <b>{state.account?.leverage.GATE}× / {state.account?.leverage[draft.short]}×</b></span></div>}
      {!vm.busyJob && p?.waitForSpread && <Callout tone="warning">价差未达。启动后按间隔复查，满 24 小时仍未达时暂停。</Callout>}
      {!vm.busyJob && !vm.switchingShort && (estimate?.error || errors.length > 0) && <Callout tone="warning">{estimate?.error || errors.join(' · ')}</Callout>}
      {deny && !errors.includes(deny) && (vm.switchingShort || deny !== estimate?.error) && <small className="muted">{deny}</small>}
      {preview ? <div className="cx-preview">
        <b>实盘预览 · {remaining > 0 ? '剩余 ' + remaining + ' 秒' : '已失效，请重新预览'}</b>
        <p className="cx-pre">{summary(preview.plan)}</p>
        {opening && vm.existingQty && <p>当前持仓 {vm.existingQty} 股，本次开仓 {preview.plan.qty} 股，完成后每腿合计 {new Decimal(vm.existingQty).plus(preview.plan.qty).toFixed()} 股。</p>}
        <p>{previewLimits(preview)}</p>
        {isMakerMode(preview.plan.mode) && <p>每次重新挂单前按最新盘口定价。单批最多可能有 {preview.plan.slice} 股尚未对冲，{usesMarketHedge(preview.plan) ? 'Binance 市价对冲无保护限价，极端行情下成交价可能偏离预估；对冲未足额成交、深度不足或零头不足起订时可能留下残腿。' : 'IOC 部分成交或零头不足起订时可能留下残腿。'}</p>}
        <p>可用保证金 {num(preview.account.available, 2)}，挂单 IM {num(preview.pricing.orderIM, 2)} USDT。</p>
        {opening && <p>含缓冲所需保证金 {num(preview.pricing.requiredMargin, 2)} USDT。</p>}
        <div className="toolbar">
          <button className="button secondary" disabled={busy} onClick={vm.clearPreview}>返回修改</button>
          <button className="button danger" disabled={busy || !!deny || remaining <= 0} onClick={() => void vm.start()}>确认实盘计划</button>
        </div>
      </div> : <button className="button primary" disabled={busy || !!deny} onClick={() => void vm.getPreview()}>
        预览实盘{opening ? '开仓' : '平仓'}
      </button>}
    </div>
  </section>;
}

export function CrossExPage({ onExpired, retired }: { onExpired: () => void; retired: boolean }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const vm = useCrossEx(onExpired, retired, historyOpen);
  const [settings, setSettings] = useState(false);
  const { state, busy, resource: { status, error, refresh }, banner, now } = vm;
  if (!state) {
    if (status === 'loading') return <StatePanel kind="loading" title="正在读取 CrossEx 规则与 KORU 盘口…" />;
    return <StatePanel kind="error" title="无法读取 CrossEx" detail={error?.message ?? '检查服务连接'}>
      <button className="button secondary" onClick={() => void refresh()}>重新连接</button>
    </StatePanel>;
  }
  const pricing = vm.estimate?.pricing ?? null;
  return <div className="cx-desk">
    <header className="cx-header">
      <div className="toolbar"><h1>KORU / USDT</h1><span>Gate CrossEx · 等股对冲</span></div>
      <div className="toolbar">
        {vm.switchingShort ? <small className="cx-warn" role="status">切换中…</small>
          : vm.loadingHistory ? <small className="cx-warn" role="status">读取记录…</small> : null}
        <small>快照 {clock(state.now)}</small>
        <button className="button secondary" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14} aria-hidden="true" />刷新</button>
        <button className="button secondary" aria-expanded={settings} onClick={() => setSettings(!settings)}>
          <KeyRound size={14} aria-hidden="true" />{state.configured ? '账户与杠杆' : '连接账户'}
        </button>
      </div>
    </header>
    <DomainTradeRecovery key={state.sessionScope} domain="crossex" sessionScope={state.sessionScope}
      onAcknowledged={() => void refresh()} onSeal={busy || vm.unavailable ? undefined : vm.seal} />
    {vm.unavailable && (!vm.switching || !!error || vm.stale) && <Callout tone="error">{error?.message ?? '连接中断或数据过期'}。以下为上次读数，暂不能启动新任务。</Callout>}
    {banner && <Callout tone={banner.tone}>{banner.text}</Callout>}
    {state.notice && <Callout tone="warning">{state.notice}</Callout>}
    {state.accountError && <Callout tone="error">{state.accountError}</Callout>}
    <PendingLeverage vm={vm} state={state} />
    {state.job && <Progress vm={vm} job={state.job} state={state} />}
    {state.configured && <Positions key={state.sessionScope + ':' + state.bindingVersion} vm={vm} state={state} />}
    {settings && <Account key={state.sessionScope + ':' + state.bindingVersion} vm={vm} state={state} />}
    <div className="cx-grid">
      <Quotes key={state.sessionScope} market={state.market} pricing={pricing} now={now} preview={vm.preview}
        short={vm.draft.short} feeBps={vm.estimate?.plan?.feeBps} retired={retired} />
      <Ticket vm={vm} state={state} />
      <Risk market={state.market} pricing={pricing} now={now} live={!!state.account} busyJob={vm.busyJob} existingQty={vm.existingQty} />
      <Dividend pricing={pricing} />
    </div>
    {state.configured && <History state={state} open={historyOpen} onToggle={setHistoryOpen} onExpired={onExpired} />}
  </div>;
}
