import './crossex.css';
import { createPortal } from 'react-dom';
import { ImpactTable, CostComparison, PairFundingSummary } from './CrossExInsights.tsx';
import { EXIT_FUNDING_UNAVAILABLE, supportsExit, supportsExitFunding, supportsExitSpread } from '../../../src/crossex/exit-conditions.ts';
import { KoreaPanel, KoreaConditions } from './CrossExKorea.tsx';
import { useCrossCatalogGuard, RestoreCrossInputs } from '../arbitrage/cross-tab.ts';
import { ActiveCross, DeskOverlay } from '../arbitrage/active.ts';
import { useDeskSelection } from '../arbitrage/selection.ts';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import { lazy, memo, Suspense, useContext, useLayoutEffect, useRef, useState } from 'react';
import { isMakerMode, MAKER_DUST_MS, MAKER_TTL_MS, usesMarketHedge, type PairConfig, type ShortVenue, type State } from '../../../src/crossex/types.ts';
import { accountLevFor, baseCoinOf, genericMarketHedgeIssue, limitOnlyVenue, VENUE_NAME, koreaPair, legacyKoruPair, quoteCoinOf, resolveRoleSpecs } from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { PendingLeverage, Positions } from './CrossExAccount.tsx';
import { Dividend, Quotes, QuoteSource, Risk } from './CrossExMarket.tsx';
import { MakerAdvice, QuickSpread } from './CrossExMakerAdvice.tsx';
import { CrossExWorkbench } from './CrossExWorkbench.tsx';
import { CrossExCarry } from './CrossExCarry.tsx';
import { portfolioLists, portfolioTitle } from './portfolio-form.ts';
import { CrossExPreview } from './CrossExPreview.tsx';
import { OpeningMargin } from './OpeningMargin.tsx';
import { PairLeverage } from './PairLeverage.tsx';
import { OrderPreset } from '../shared/OrderPreset.tsx';
import { closeQuickAmounts, closeSwitchPatch, DEFAULT_DRAFT, type Draft, estimateAmountDisplay, estimateDraftBatchUsd, formatDecimal, makerRepriceHint, marginLegLabels, modeLabel, num, shareUnit, spreadTerms, switchToQuantityPatch, toClose, VENUE } from './crossex-form.ts';
import { useCrossEx, type CrossExVM } from './use-crossex.ts';
import { useCrossExEntry } from './use-crossex-entry.ts';
import { pairLeverageReceipt, reconciledNotice } from './crossex-display.ts';
import { clock } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, StatePanel } from '../StateViews.tsx';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';

const CrossExAccountPanel = lazy(() => import('./CrossExAccountPanel.tsx').then(m => ({ default: m.CrossExAccountPanel })));
const CrossExProgressPanel = lazy(() => import('./CrossExProgressPanel.tsx').then(m => ({ default: m.CrossExProgressPanel })));

type TextField = Exclude<keyof Draft, 'closeBasis' | 'addition' | 'conditions' | 'exit' | 'timed' | 'unit' | 'action' | 'short' | 'mode' | 'pair' | 'makerLeg' | 'hedgeOrderType'>;

function Ticket({ state, vm, settings }: { state: State; vm: CrossExVM; settings: boolean }) {
  const { preview, draft, edit, estimate, busy, deny, now, activePair, isLegacyPair, isLegacyExec, switchingShort } = vm;
  const opening = draft.action === 'open', amount = opening && draft.unit === 'amount';
  const adding = draft.addition;
  const limitVenues = [...new Set([activePair.legA.venue, activePair.legB.venue].filter(limitOnlyVenue))];
  const limitLabel = limitVenues.map(v => VENUE_NAME[v]).join(' 和 ');
  const maker = isMakerMode(draft.mode);
  const makerLeg = maker ? draft.makerLeg : 'A';
  const { makerSpec, hedgeSpec } = resolveRoleSpecs(activePair, makerLeg);
  const [labelA, labelB] = marginLegLabels(activePair);
  const [makerLabel, hedgeLabel] = makerLeg === 'A' ? [labelA, labelB] : [labelB, labelA];
  const genericMarketIssue = !isLegacyExec && maker
    ? genericMarketHedgeIssue(activePair, draft.mode, makerLeg)
    : undefined;
  const canGenericMarket = !isLegacyExec && maker && !genericMarketIssue;
  const genericMarketHedge = canGenericMarket && draft.hedgeOrderType === 'market';
  const marketHedge = (isLegacyExec && usesMarketHedge(draft)) || genericMarketHedge;
  const wsMaker = !isLegacyExec && (!!state.portfolio || koreaPair(activePair));
  const spread = spreadTerms({ ...draft, pair: activePair, ...(genericMarketHedge ? { hedgeOrderType: 'market' as const } : { hedgeOrderType: undefined }) });
  const hedgeTag = (isLegacyPair && draft.short === 'BINANCE' && makerLeg === 'A') || genericMarketHedge ? '市价' : 'IOC';
  const rpiSupportedA = isLegacyPair
    ? state.market.gate.rule?.supportRpi !== false
    : !limitOnlyVenue(activePair.legA.venue) && state.market.gate.rule?.supportRpi === true;
  const rpiSupportedB = !limitOnlyVenue(activePair.legB.venue) && state.market.short.rule?.supportRpi === true;
  const anyRpiSupported = isLegacyPair || rpiSupportedA || rpiSupportedB;
  const makerRpiSupported = makerLeg === 'A' ? rpiSupportedA : rpiSupportedB;
  const rpiHint = !anyRpiSupported
    ? '双腿均不支持 RPI。'
    : draft.mode === 'rpi' && !makerRpiSupported
      ? `${makerLabel} 不支持 RPI，请切换挂单腿。`
      : draft.mode !== 'rpi' && (!isLegacyPair || rpiSupportedA) && (!rpiSupportedA || !rpiSupportedB)
        ? `选 RPI 将自动在 ${rpiSupportedA ? labelA : labelB} 挂单。`
        : draft.mode === 'rpi' && (!rpiSupportedA || !rpiSupportedB)
          ? `仅 ${makerLabel} 支持 RPI。`
          : null;
  const live = !!state.account;
  const p = estimate?.pricing;
  const remaining = preview ? Math.min(30, Math.ceil((preview.expiresAt - now) / 1000)) : 0;
  const closeAmounts = opening || switchingShort || vm.unavailable ? null : closeQuickAmounts(state, activePair, now);
  const canClose = closeAmounts?.[100];
  const errors = p?.waitForSpread || vm.busyJob ? [] : [...new Set(p?.errors ?? [])];
  const legABase = baseCoinOf(activePair.legA.symbol) ?? 'KORU';
  const equityUnits = shareUnit(legABase);
  const sizeUnit = equityUnits ? '股' : legABase;
  const emptyAmount = amount && !draft.amount.trim();
  const legAQuote = quoteCoinOf(activePair.legA.symbol) ?? 'USDT';
  const notionalPair = !isLegacyPair && activePair.ratioMode === 'notional';
  const isolatedLeg = !vm.switchingPair && !isLegacyPair && (
    state.market.gate.rule?.supportCross === false || state.market.short.rule?.supportCross === false
  );
  const levA = live ? (accountLevFor(state.account!, activePair.legA.symbol) ?? '—') : draft.gateLeverage;
  const levB = live ? (accountLevFor(state.account!, activePair.legB.symbol) ?? '—') : draft.shortLeverage;
  const batchUsd = !switchingShort && p && p.next !== '0'
    ? estimateDraftBatchUsd(activePair, p.next, state.market, state.account)
    : null;
  function field(key: TextField, label: string, unit: string) {
    return <label>{label}<span className="cx-control">
      <input maxLength={(adding || !opening) && (key === 'qty' || key === 'slice') ? 43 : 22} inputMode={key === 'spreadBps' ? 'text' : 'decimal'} value={draft[key]} placeholder={key === 'amount' ? '输入金额' : undefined} onChange={event => edit({ [key]: event.target.value })} />
      <span>{unit}</span>
    </span></label>;
  }
  function setShort(short: ShortVenue) {
    if (short === draft.short) return;
    if (state.portfolio) return vm.selectPair(legacyKoruPair(short));
    edit({
      short, pair: undefined,
      shortLeverage: short === 'BINANCE' ? '20' : '12',
      ...(draft.mode === 'rpi' ? { makerLeg: 'A' as const } : {}),
      ...(opening ? {} : toClose(state, short)),
    });
  }
  function selectRpi() {
    if (switchingShort || !anyRpiSupported) return;
    let nextMakerLeg = draft.makerLeg;
    if (nextMakerLeg === 'A' && !rpiSupportedA && rpiSupportedB) nextMakerLeg = 'B';
    else if (nextMakerLeg === 'B' && !rpiSupportedB && (isLegacyPair || rpiSupportedA)) nextMakerLeg = 'A';
    edit({ mode: 'rpi', makerLeg: nextMakerLeg });
  }
  const previewMakerPx = makerLeg === 'A' ? p?.gateLimit : p?.shortLimit;
  const previewHedgePx = marketHedge ? p?.shortEstimate : (makerLeg === 'A' ? p?.shortLimit : p?.gateLimit);
  const amountDisplay = amount && !vm.switchingPair ? estimateAmountDisplay({
    draft, pair: activePair, market: state.market, account: state.account, preview,
    plan: estimate?.plan, pricing: p,
  }) : null;
  return <section className="panel cx-ticket" tabIndex={-1}>
    <div className="panel-heading">
      <h2>双腿委托{vm.busyJob ? '草稿' : ''}</h2>
      <small className="cx-ticket-mode">
        {maker && modeLabel(draft.mode, draft.short, undefined, makerLeg, activePair, genericMarketHedge ? 'market' : undefined)}
        <span className={live ? 'cx-live' : 'muted'}>{live ? '实盘' : '公开试算'}</span>
      </small>
    </div>
    <form
      className="panel-body cx-ticket-form"
      onSubmit={event => {
        event.preventDefault();
        if (!preview && !busy && !deny) void vm.getPreview();
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && preview && !busy) {
          event.preventDefault();
          vm.clearPreview();
        }
      }}
    >
      <fieldset disabled={busy || vm.switchingPair} aria-label="委托参数">
        <div className="cx-seg cx-action">
          <button type="button" aria-pressed={opening} disabled={!opening && !!vm.additionRow && vm.additionDisabled} onClick={() => {
            if (opening) return;
            if (vm.additionRow) vm.fillAddition();
            else edit({ action: 'open', unit: 'amount', qty: '' });
          }}>{adding || (!opening && vm.additionRow) ? '加仓' : '开仓'}</button>
          <button type="button" aria-pressed={!opening} onClick={() => { if (opening) edit(closeSwitchPatch(state, draft, activePair)); }}>
            {isLegacyExec && usesMarketHedge(draft) && draft.mode === 'maker' ? '平仓' : '只减平仓'}
          </button>
        </div>
        {opening && !adding && vm.additionRow && <button type="button" className="button secondary" disabled={vm.additionDisabled}
          onClick={() => vm.fillAddition()}>{vm.additionRow.job?.plan.action === 'open' || vm.additionRow.job?.previousOpen
            ? '沿用上次开仓参数加仓' : '按当前配对加仓'}</button>}
        {adding && <div className="cx-line">
          <small>{adding.restored ? '已沿用上次开仓参数，可改加仓量。' : '无历史参数，请填写加仓量并核对设置。'}</small>
          <button type="button" className="button secondary" onClick={vm.cancelAddition}>取消加仓</button>
        </div>}
        {isLegacyPair && <div className="cx-line"><b>空腿交易所</b>
          <div className="cx-seg">{(['BINANCE', 'OKX'] as const).map(v =>
            <button key={v} type="button" aria-pressed={draft.short === v}
              disabled={!state.portfolio && vm.busyJob && state.job?.plan.short !== v} onClick={() => setShort(v)}>{VENUE[v]}</button>)}</div>
        </div>}
        {isolatedLeg && <Callout tone="warning">含逐仓合约，保证金不与全仓互抵。</Callout>}
        <div className="cx-seg cx-modes" role="group" aria-label="执行模式">
          <button type="button" aria-pressed={draft.mode === 'fok'} disabled={!!limitLabel} title={limitLabel ? limitLabel + ' 永续不支持 FOK' : undefined} onClick={() => edit({ mode: 'fok' })}>双 FOK</button>
          <button type="button" aria-pressed={draft.mode === 'maker'} aria-label={'普通 Maker 挂单 + ' + hedgeTag + ' 对冲'} onClick={() => edit({ mode: 'maker' })}>Maker + {hedgeTag}</button>
          <button type="button" aria-pressed={draft.mode === 'rpi'} disabled={!anyRpiSupported} title={anyRpiSupported ? undefined : '当前组合两条腿均不支持 RPI 挂单'} aria-label={'RPI 挂单 + ' + hedgeTag + ' 对冲'} onClick={selectRpi}>RPI + {hedgeTag}</button>
        </div>
        {limitLabel && <small className="muted">{limitLabel} 永续支持普通挂单和限价 IOC 对冲，不支持双 FOK。</small>}
        {maker && <div className="cx-line">
          <b>挂单腿</b>
          <div className="cx-seg" role="group" aria-label="挂单腿">
            <button
              type="button"
              aria-pressed={makerLeg === 'A'}
              disabled={draft.mode === 'rpi' && !rpiSupportedA}
              title={draft.mode === 'rpi' && !rpiSupportedA ? `${labelA} 不支持 RPI 挂单` : undefined}
              onClick={() => edit({ makerLeg: 'A' })}
            >{labelA}</button>
            <button
              type="button"
              aria-pressed={makerLeg === 'B'}
              disabled={draft.mode === 'rpi' && !rpiSupportedB}
              title={draft.mode === 'rpi' && !rpiSupportedB ? `${labelB} 不支持 RPI 挂单` : undefined}
              onClick={() => edit({ makerLeg: 'B' })}
            >{labelB}</button>
          </div>
        </div>}
        {maker && !isLegacyExec && <div className="cx-line">
          <b>对冲方式</b>
          <div className="cx-seg" role="group" aria-label="对冲方式">
            <button
              type="button"
              aria-pressed={!genericMarketHedge}
              onClick={() => edit({ hedgeOrderType: undefined })}
            >限价 IOC</button>
            <button
              type="button"
              aria-pressed={genericMarketHedge}
              disabled={!canGenericMarket}
              title={genericMarketIssue}
              onClick={() => edit({ hedgeOrderType: 'market' })}
            >市价（无保护限价）</button>
          </div>
        </div>}
        {maker && !isLegacyExec && genericMarketHedge && !preview && <Callout tone="warning">
          市价对冲不设保护限价，行情剧烈或深度不足时可能大幅滑价。挂单前按滑点上限核对深度和单笔限额。
          {hedgeSpec.venue !== 'BINANCE' ? ` ${VENUE[hedgeSpec.venue]} 通用市价回显建议先以最小量验证。` : ''}
        </Callout>}
        {maker && !preview && !vm.unavailable && !switchingShort && (draft.mode !== 'rpi' || (state.market.gate.rule?.supportRpi && rpiSupportedA && rpiSupportedB)) &&
          <MakerAdvice pair={activePair} draft={draft} pricing={p ?? null} state={state} now={now} />}
        {maker && !preview && <div className="cx-maker-guide">
          <small>在 {makerLabel} 挂{draft.mode === 'maker' ? '普通限价单（POC），无需 RPI 权限。' : ' RPI 单，需 RPI 做市权限。'}
            {wsMaker ? '部分成交即撤余，核清后' : '成交后'}立即在 {hedgeLabel} {marketHedge ? '市价对冲（无保护限价）' : '限价 IOC 对冲'}。</small>
          <small className="muted">挂单最长 {koreaPair(activePair) ? draft.conditions?.maxNakedSec || 45 : MAKER_TTL_MS / 1000} 秒，拒单不换模式{wsMaker
            ? makerRepriceHint(estimate?.plan) : isLegacyExec ? `，零头最多累计 ${MAKER_DUST_MS / 1000} 秒` : ''}。{rpiHint}</small>
        </div>}
        <div className="cx-line cx-amount-row">
          {opening ? <div className="cx-seg">
            <button type="button" aria-pressed={amount} onClick={() => edit({ unit: 'amount' })}>按金额折算</button>
            <button type="button" aria-pressed={!amount} onClick={() => { if (amount) edit(switchToQuantityPatch(draft, state.market, state.account, preview)); }}>{equityUnits ? '按股数' : '按数量'}</button>
          </div> : <button type="button" className="button secondary" disabled={!canClose} title={!canClose ? '当前无可平持仓' : undefined} onClick={() => edit({ qty: canClose }, 100)}>全部可平 {canClose || '—'} {sizeUnit}</button>}
          <div className="cx-seg">
            <button type="button" aria-pressed={!draft.timed} onClick={() => edit({ timed: false })}>单次</button>
            <button type="button" aria-pressed={draft.timed} onClick={() => edit({ timed: true })}>分时</button>
          </div>
        </div>
        {!opening && <div className="cx-line">
          <b>平仓比例</b>
          <div className="cx-seg" role="group" aria-label="平仓比例">
            {([25, 50, 100] as const).map(pct => {
              const qty = closeAmounts?.[pct];
              return <button type="button" key={pct} disabled={!qty}
                title={qty ? '填入 ' + qty + ' ' + sizeUnit : !closeAmounts ? '请先核对本组持仓、委托和合约规则' : '按步长取整后数量或余仓不符合规则'}
                onClick={() => { if (qty) edit({ qty }, pct); }}>{pct}%</button>;
            })}
          </div>
        </div>}
        {amount ? field('amount', adding ? '本次加仓参考金额' : isLegacyExec ? '每腿参考金额' : '主腿参考金额', isLegacyExec ? 'USDT' : 'USD')
          : field('qty', adding ? (isLegacyPair ? '每腿加仓股数' : '主腿加仓数量') : isLegacyExec ? '每腿总股数' : equityUnits ? '主腿总股数' : '主腿总数量', legABase)}
        {adding && !preview && vm.existingQty && <small className="muted">
          {isLegacyPair ? '每腿' : '主腿'}现有 <b>{vm.existingQty}</b> {sizeUnit}
          {estimate?.plan && <>，本次新增 <b>{estimate.plan.qty}</b> {sizeUnit}，完成后合计 <b>{new D(vm.existingQty).plus(estimate.plan.qty).toFixed()}</b> {sizeUnit}</>}
        </small>}
        {adding && vm.additionRow?.adl && <Callout tone="warning">启动加仓后本组 ADL 保护会解除，需重新核对开启。</Callout>}
        {!emptyAmount && amountDisplay && <small className="muted">{amountDisplay.totalLead} <b>{amountDisplay.totalQty}</b> {amountDisplay.totalUnit}{amountDisplay.totalSuffix}</small>}
        {draft.timed && <div className="cx-two">{amount ? field('sliceAmount', '每批上限', isLegacyExec ? 'USDT' : 'USD') : field('slice', '每批上限', sizeUnit)}{field('intervalSec', '批次间隔', '秒')}</div>}
        <OrderPreset scope={{ desk: 'crossex', pair: vm.activeKey, action: adding ? 'increase' : draft.action,
          unit: amount ? isLegacyExec ? 'USDT' : 'USD' : sizeUnit, timed: draft.timed, sizing: amount ? 'amount' : 'quantity' }}
          values={{ slippage: draft.slippageBps, batch: amount ? draft.sliceAmount : draft.slice, interval: draft.intervalSec }}
          apply={p => edit({ slippageBps: p.slippage, ...(p.batch && p.interval && {
            intervalSec: p.interval, ...(amount ? { sliceAmount: p.batch } : { slice: p.batch }),
          }) })} />
        {!emptyAmount && amountDisplay && draft.timed && <small className="muted">{amountDisplay.batchLead} <b>{amountDisplay.batchQty}</b> {amountDisplay.batchUnit}{amountDisplay.batchSuffix}</small>}
        {koreaPair(activePair) && <KoreaConditions vm={vm} state={state} />}
        {!opening && supportsExit(activePair) && <>
          <div className="cx-line">
            <b>平仓方式</b>
            <div className="cx-seg" role="group" aria-label="平仓方式">
              <button type="button" aria-pressed={!draft.exit} onClick={() => edit({ exit: undefined })}>普通平仓</button>
              <button type="button" aria-pressed={!!draft.exit} onClick={() => !draft.exit && edit({ exit: { days: 1 } })}>条件退出</button>
            </div>
          </div>
          {draft.exit && <div className="cx-advanced cx-advanced-body">
            <small>任一满足即触发，留空不启用。触发后余批仍受下方执行保护限制。</small>
            <div className="cx-two">
              {supportsExitSpread(activePair) && <label>平仓价差 ≥（bp）
                <input maxLength={15} placeholder="未设置" value={draft.exit.closeSpreadBps ?? ''}
                  onChange={e => edit({ exit: { ...draft.exit!, closeSpreadBps: e.target.value } })} /></label>}
              <label>估算净收益 ≥（USD）
                <input inputMode="decimal" maxLength={21} placeholder="未设置" value={draft.exit.netProfitUsd ?? ''}
                  onChange={e => edit({ exit: { ...draft.exit!, netProfitUsd: e.target.value } })} /></label>
              <label>净资金费连续为负（期）
                <input disabled={!supportsExitFunding(activePair)} inputMode="numeric" maxLength={2} placeholder="2–7 期" value={draft.exit.negativePeriods ?? ''}
                  onChange={e => edit({ exit: { ...draft.exit!, negativePeriods: e.target.value } })} /></label>
              <label>授权有效期
                <select value={draft.exit.days} onChange={e => edit({ exit: { ...draft.exit!, days: Number(e.target.value) as 1 | 3 | 7 } })}>
                  <option value={1}>1 天</option><option value={3}>3 天</option><option value={7}>7 天</option>
                </select></label>
            </div>
            {!supportsExitFunding(activePair) && <small className="muted">{EXIT_FUNDING_UNAVAILABLE}。</small>}
            {supportsExitSpread(activePair) && <small className="muted">按首批深度算平仓价差，卖出多腿均价 ÷ 买回空腿均价 − 1。</small>}
            <small className="muted">净收益按整组平仓深度、已收付资金费、实际手续费及每腿 {draft.feeBps || '—'} bp 平仓费估算。资金费只看两腿同期、同间隔的连续结算。缺数据时对应条件不触发。</small>
            <small className="muted">触发后最多执行 24 小时且不超授权期限。暂停或服务重启后须重新预览。条件退出期间及暂停、停止后均不能开启 ADL 自动只减。</small>
          </div>}
        </>}
        {!spread ? field('slippageBps', marketHedge ? '挂单前对冲滑点上限' : maker ? '对冲滑点上限' : '单腿滑点上限', 'bp') : <div className="cx-two">{field('spreadBps', spread.label, 'bp')}{field('slippageBps', marketHedge ? '挂单前对冲滑点上限' : maker ? '对冲滑点上限' : '单腿滑点上限', 'bp')}</div>}
        {spread && !preview && !draft.exit && !vm.unavailable && !switchingShort && !vm.switchingPair &&
          <QuickSpread label={spread.label} pair={activePair} draft={draft} state={state} apply={spreadBps => edit({ spreadBps })} />}
        {spread?.admissionOnly && !preview && <small className="muted">{spread.hint}</small>}
        {!live && <div className="cx-two">{field('gateLeverage', isLegacyPair ? 'Gate 模拟杠杆' : '主腿模拟杠杆', '×')}{field('shortLeverage', isLegacyPair ? '空腿模拟杠杆' : '对冲腿模拟杠杆', '×')}</div>}
        <details className="cx-advanced">
          <summary>费率{!live || isLegacyExec ? '与模拟参数' : '假设'}</summary>
          <div className="cx-advanced-body">
            {!live && field('capital', '模拟本金', 'USDT')}
            <div className="cx-two">{field('feeBps', '每腿单程费率假设', 'bp')}{(isLegacyExec || draft.dividend !== '0') && field('dividend', '每股股息差假设', legAQuote)}</div>
          </div>
        </details>
        <CostComparison key={state.sessionScope + ':' + state.bindingVersion + ':' + vm.activeKey} state={state} vm={vm}
          visible={!preview && !vm.unavailable && !switchingShort && !emptyAmount && !!estimate?.plan && !estimate.error &&
            !!p && (!p.errors.length || p.waitForSpread)} />
      </fieldset>
      {!emptyAmount && <div className="cx-line cx-estimate">
        <span>预计 {p?.batches ?? '—'} 批{batchUsd !== null ? ` · 单批约 $${num(batchUsd, 2)}` : ''}</span>
        <span>{notionalPair ? '配比偏差' : spread?.admissionOnly ? '挂单时预估价差' : marketHedge ? '预估吃单价差' : '限价最差价差'} <b>{num(p?.worstBps, 2)} bp</b></span>
      </div>}
      {maker && !preview && previewMakerPx && previewHedgePx && p && p.expiresAt > now && !p.errors.length && (!vm.unavailable || vm.reviewing) &&
        <div className="cx-line"><span>试算挂单价 <b>{previewMakerPx}</b> {quoteCoinOf(makerSpec.symbol) ?? 'USD'}</span><span>{marketHedge ? <>{isLegacyExec ? VENUE[draft.short] : hedgeLabel} 市价对冲（末档参考 <b>{previewHedgePx}</b> {quoteCoinOf(hedgeSpec.symbol) ?? 'USD'}）</> : <>{hedgeLabel} {spread?.admissionOnly ? 'IOC 试算限价' : 'IOC 保护价'} <b>{previewHedgePx}</b> {quoteCoinOf(hedgeSpec.symbol) ?? 'USD'}</>}</span></div>}
      {live && !vm.switchingPair && <div className="cx-line cx-leverage"><span>可用 <b>{num(state.account?.available, 2)} USD</b></span>
        <span>当前杠杆 <b>{levA}× / {levB}×</b></span></div>}
      {!preview && (!settings || !live) && <PairLeverage vm={vm} state={state} />}
      {opening && !emptyAmount && <OpeningMargin plan={estimate?.plan} state={state} vm={vm} />}
      <ImpactTable state={state} vm={vm} />
      {!vm.busyJob && p?.waitForSpread && <Callout tone="warning">{koreaPair(activePair) ? p.errors[0] : '价差未达'}。{draft.exit ? '触发条件后仍须满足执行门槛。' : '启动后按间隔复查，满 24 小时仍未达时暂停。'}</Callout>}
      {!emptyAmount && !vm.busyJob && !vm.switchingShort && (estimate?.error || errors.length > 0) && <Callout tone="warning">{estimate?.error || errors.join(' · ')}</Callout>}
      {deny && !vm.reviewing && !errors.includes(deny) && (vm.switchingShort || deny !== estimate?.error) && <small className="muted">{deny}</small>}
      {preview ? <div className="cx-preview">
        <b>{adding ? '实盘加仓预览' : '实盘预览'} · {remaining > 0 ? '剩余 ' + remaining + ' 秒' : '已失效，请重新预览'}</b>
        <CrossExPreview preview={preview} adding={!!adding} existingQty={vm.existingQty} portfolio={state.portfolio} />
        <div className="toolbar">
          <button type="button" className="button secondary" disabled={busy} onClick={vm.clearPreview}>返回修改</button>
          <button
            type="button"
            className="button danger"
            disabled={busy || !!deny || remaining <= 0}
            title={busy ? '请求处理中，请稍候' : deny ? deny : remaining <= 0 ? '实盘预览已失效，请返回重新生成预览' : undefined}
            onClick={() => void vm.start()}
          >确认实盘计划</button>
        </div>
      </div> : <button
        type="submit"
        className="button primary"
        disabled={busy || !!deny}
        title={busy ? '请求处理中，请稍候' : deny ?? undefined}
      >
        预览实盘{adding ? '加仓' : opening ? '开仓' : '平仓'}
      </button>}
    </form>
  </section>;
}

type PageProps = { onExpired: () => void; retired: boolean };

export const CrossExPage = memo(function CrossExPage({ contracts, selected, resume, ...props }: PageProps & { contracts?: string; selected?: PairConfig; resume: boolean }) {
  const [revoked, revoke] = useState(false);
  const { pair, detail, denied, offline, loading, canRetry, retryNow, retryStep, maxRetries, retryBusy } = useCrossExEntry(contracts, props.onExpired, 'desk');
  useCrossCatalogGuard(denied);
  // A retry must not resurrect the old tab's selection after a denied entry read.
  useLayoutEffect(() => { if (denied) revoke(true); }, [denied]);
  if (!contracts || pair) return <RestoreCrossInputs value={resume && !revoked}>
    <CrossExDesk {...props} initialPair={(!revoked && selected) || pair || undefined} />
  </RestoreCrossInputs>;
  if (offline) {
    return <StatePanel
      kind="loading"
      title="网络离线，恢复连接后自动核对 CrossEx 组合…"
      detail="当前浏览器处于离线状态，恢复联网后将自动继续核对两腿合约。"
    >
      <div className="toolbar">
        <a className="button secondary" href="#/perpetual">返回合约价差</a>
        <a className="button secondary" href="#/crossex">打开默认组合</a>
      </div>
    </StatePanel>;
  }
  if (loading) {
    const retrying = retryStep > 0;
    return <StatePanel
      kind="loading"
      title="正在核对 CrossEx 两腿合约…"
      detail={retrying ? `合约目录暂时不可用，正在第 ${retryStep}/${maxRetries} 次自动重试…` : undefined}
    >
      {retrying && <div className="toolbar">
        <button
          type="button"
          className="button secondary"
          disabled={retryBusy}
          onClick={retryNow}
        >立即重试</button>
        <a className="button secondary" href="#/perpetual">返回合约价差</a>
        <a className="button secondary" href="#/crossex">打开默认组合</a>
      </div>}
    </StatePanel>;
  }
  return <StatePanel kind="error" title="无法带入 CrossEx 组合" detail={detail ?? '请核对两腿的交易所、标的和计价币'}>
    <div className="toolbar">
      {canRetry && <button type="button" className="button secondary" onClick={retryNow}>重试</button>}
      <a className="button secondary" href="#/perpetual">返回合约价差</a>
      <a className="button secondary" href="#/crossex">打开默认组合</a>
    </div>
  </StatePanel>;
});

function MarketOnlyNotice() {
  const [closed, setClosed] = useState(false);
  return closed ? null : <Callout tone="info" action={{ label: '关闭提示', onClick: () => setClosed(true) }}>
    当前组合仅供查看行情，未开放下单、调杠杆和调仓。已有调仓设置不变。
  </Callout>;
}

const conflictReasons = {
  evidence: '原单身份或成交证据有冲突',
  pending: '未决委托与组合账本不符',
  order: '当前挂单与原委托记录不符',
  ambiguous: '多笔委托的归属无法区分',
};

function DeskNotices({ state, vm }: { state: State; vm: CrossExVM }) {
  const { banner, verified, pairReceipt } = vm;
  const localInfo = banner?.tone === 'info' || banner?.tone === 'success';
  const notice = !vm.switchingShort && state.notice;
  const conflict = vm.portfolioConflict;
  const peer = conflict?.peerKey && conflict.peerKey !== vm.activeKey && conflict.reason !== 'ambiguous'
    ? state.portfolio?.pairs.find(row => row.key === conflict.peerKey && row.pending) : undefined;
  // 交易风险和错误没有关闭按钮。杠杆成功以当前账本为准，避免先关本地回执又被下一轮轮询打开。
  const coalesced = (localInfo && (banner.text === notice || pairLeverageReceipt(banner.text, vm.activePair))) ||
    (banner?.tone === 'warning' && !verified && banner.text === notice);
  return <>
    {banner && !coalesced && <Callout tone={banner.tone}
      action={localInfo ? { label: '关闭提示', onClick: vm.dismissBanner } : undefined}>{banner.text}</Callout>}
    {vm.adlWarning && <Callout tone="warning">{vm.adlWarning}</Callout>}
    {pairReceipt && <Callout tone="info" action={{ label: '关闭提示', onClick: vm.dismissReceipt }}>{pairReceipt}</Callout>}
    {verified && !pairReceipt && <details className="cx-receipt" key={vm.activeKey + notice}><summary>操作记录</summary><p>{notice}</p></details>}
    {notice && !reconciledNotice(notice) && !verified &&
      <Callout tone={notice.startsWith('执行账本暂不可写') ? 'error' : 'warning'}>{notice}</Callout>}
    {conflict ? <Callout tone="error" action={peer && !vm.busy && !vm.stopBusy
      ? { label: '查看待核组合', onClick: () => vm.selectPair(peer.pair) } : undefined}>
      <strong>{peer ? portfolioTitle(peer.pair) : '同账户组合'}</strong> 的{conflictReasons[conflict.reason]}，请按原号核对委托和逐笔成交。
      <p>全户快照 {clock(conflict.at)} · 净值 {formatDecimal(conflict.equity, 2)} USD ·
        两腿实仓为全户合计，尚未分仓。</p>
    </Callout> : !vm.switchingPair && !vm.accountUpdating && state.accountError && <Callout tone="error">{state.accountError}</Callout>}
  </>;
}

function CrossExDesk({ onExpired, retired, initialPair }: PageProps & { initialPair?: PairConfig }) {
  const [records, setRecords] = useState(false);
  const [liveHost, setLiveHost] = useState<HTMLDivElement | null>(null);
  const [carryHost, setCarryHost] = useState<HTMLDivElement | null>(null);
  const [taskHost, setTaskHost] = useState<HTMLDivElement | null>(null);
  const vm = useCrossEx(onExpired, retired, records, initialPair);
  const [settings, setSettings] = useState(false);
  const { state, busy, resource: { status, error, refresh }, now } = vm;
  const overlay = useContext(DeskOverlay);
  const qty = vm.draft.unit === 'quantity' ? vm.draft.qty : vm.estimate?.plan?.qty;
  const multiplier = pepeHedge(vm.activePair)?.a ?? 1;
  const quantity = qty && /^\d+(?:\.\d+)?$/.test(qty) ? new D(qty).mul(multiplier).toFixed() : undefined;
  useDeskSelection(state && !retired && !vm.switchingShort && !vm.mainBlocked
    ? { channel: 'crossex', pair: vm.activePair, quantity } : null, busy);
  // 带参直达只展示核过的两腿。默认首页才可选择第一组。
  const initialBoard = useRef(!initialPair);
  useLayoutEffect(() => {
    if (!initialBoard.current || !state?.configured || !state.portfolio || vm.unavailable) return;
    initialBoard.current = false;
    if (vm.busy || vm.draft !== DEFAULT_DRAFT) return;
    const { current } = portfolioLists(state.portfolio.pairs);
    if (current.length && !current.some(item => item.row.key === vm.activeKey)) vm.selectPair(current[0].row.pair);
  }, [state, vm]);
  if (!state || !vm.bookTiming) {
    if (status === 'loading') return <StatePanel kind="loading" title={vm.isLegacyPair ? '正在读取 CrossEx 规则与 KORU 盘口…' : '正在读取 CrossEx 规则与双腿盘口…'} />;
    return <StatePanel kind="error" title="无法读取 CrossEx" detail={error?.message ?? '检查服务连接'}>
      <button type="button" className="button secondary" onClick={() => void refresh()}>重新连接</button>
    </StatePanel>;
  }
  const pricing = vm.estimate?.pricing ?? null;
  const bindingKey = state.sessionScope + ':' + state.bindingVersion;
  const positionKey = state.portfolio ? bindingKey + ':' + vm.activeKey : bindingKey;
  const ticket = !vm.marketOnly && <Ticket vm={vm} state={state} settings={settings} />;
  const pairs = state.configured ? state.portfolio?.pairs ?? [] : [];
  const { current, history } = portfolioLists(pairs, vm.routine ? pairs.find(row => row.key === vm.activeKey) : undefined);
  const accountSettings = settings && (
    <LazyBoundary what="CrossEx 账户与杠杆设置" className="panel-note err">
      <Suspense fallback={<StatePanel kind="loading" title="正在加载账户与杠杆设置…" />}>
        <CrossExAccountPanel key={bindingKey} vm={vm} state={state} />
      </Suspense>
    </LazyBoundary>
  );
  const progress = !vm.switchingPair && state.job && (
    <LazyBoundary what="CrossEx 执行进度" className="panel-note err">
      <Suspense fallback={<StatePanel kind="loading" title="正在加载任务进度…" />}>
        <CrossExProgressPanel taskHost={taskHost} key={state.job.id} vm={vm} job={state.job} state={state} onExpired={onExpired} />
      </Suspense>
    </LazyBoundary>
  );
  const korea = koreaPair(vm.activePair) && !vm.switchingShort && <KoreaPanel key={state.bindingVersion} vm={vm} state={state} onExpired={onExpired} />;
  const positions = !vm.switchingPair && state.configured && <Positions key={positionKey} vm={vm} state={state} onExpired={onExpired} />;
  const quotes = vm.switchingPair
    ? <><div className="panel cx-quotes panel-body muted" role="status">等待所选组合的行情与持仓…</div>{ticket}</>
    : <Quotes key={state.sessionScope} liveHost={!vm.switchingShort ? liveHost : null}
        mainSymbol={vm.mainSymbol} onMainConflict={vm.onMainConflict}
        marketOnly={vm.marketOnly} emptyAmount={vm.draft.action === 'open' && vm.draft.unit === 'amount' && !vm.draft.amount.trim()}
        market={state.market} pricing={pricing} preview={vm.preview} short={vm.draft.short}
        feeBps={vm.estimate?.plan?.feeBps} pair={vm.activePair}>
        {ticket}
        {!vm.marketOnly && !vm.switchingShort && <PairFundingSummary vm={vm} state={state}
          row={state.portfolio?.pairs.find(row => row.key === vm.activeKey)} />}
        {/* 与委托区共享已校验的普通盘，在组合收益区展示，不另开盘口连接。 */}
        {!vm.switchingShort && !vm.mainBlocked && !retired && carryHost &&
          createPortal(<CrossExCarry vm={vm} state={state} onExpired={onExpired} />, carryHost)}
      </Quotes>;
  const riskPanel = !vm.marketOnly && <>
    {!vm.switchingPair && <Risk market={state.market} pricing={pricing} now={now} live={!!state.account}
      busyJob={vm.busyJob} existingQty={vm.existingQty} pair={vm.activePair} marginUnit={vm.isLegacyExec ? 'USDT' : 'USD'} />}
    {!vm.switchingPair && vm.isLegacyExec && <Dividend pricing={pricing} />}
  </>;
  return <div className="cx-desk">
    {vm.portfolioFull ? <Callout tone="warning">在线组合已满 32 组，当前新组合仅供查看行情。请先切换并移除空闲组合，已有组合和全部急停仍可使用。</Callout>
      : vm.hyperliquidUnavailable ? <Callout tone="warning">当前组合仅供查看行情。请确认 Hyperliquid 主盘合约及交易规格，刷新后再试。</Callout>
      : vm.asterUnavailable ? <Callout tone="warning">Aster 交易规格待确认，当前仅供查看行情。请刷新后重新预览。已有调仓设置不变。</Callout>
      : vm.marketOnly && <MarketOnlyNotice key={bindingKey + vm.activeKey} />}
    <DomainTradeRecovery key={state.sessionScope} domain="crossex" sessionScope={state.sessionScope}
      onAcknowledged={() => void refresh()} onSeal={busy || vm.unavailable ? undefined : vm.seal} />
    {vm.unavailable && !vm.reviewing && !vm.accountUpdating && (status !== 'ready' || !state.accountError) &&
      (!vm.switching || !!error || vm.stale) && <Callout tone={vm.stale && !error ? 'warning' : 'error'}>
        {error?.message ?? (vm.stale && state.account ? '账户现场已过期，请刷新' : '连接中断或数据过期')}。以下为上次读数（{clock(state.now)}），暂不能启动新任务。
      </Callout>}
    <DeskNotices state={state} vm={vm} />
    {!vm.switchingPair && <PendingLeverage vm={vm} state={state} />}
    <QuoteSource key={bindingKey} short={vm.draft.short} timing={vm.bookTiming} enabled={!retired && !vm.switchingPair}
      market={state.market} pair={vm.activePair}>
      <ActiveCross value={vm}>{overlay}</ActiveCross>
      <CrossExWorkbench state={state} vm={vm} direct={!!initialPair}
        current={current} history={history} setLiveHost={setLiveHost} setTaskHost={setTaskHost} setCarryHost={setCarryHost}
        onExpired={onExpired} onRecords={setRecords} onSettings={setSettings} settings={accountSettings}
        retired={retired} quotes={quotes} progress={progress} risk={<>{positions}{riskPanel}{korea}</>} />
    </QuoteSource>
  </div>;
}
