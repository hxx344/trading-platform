import './crossex.css';
import { createPortal, flushSync } from 'react-dom';
import { DeskJump } from './desk-navigation.ts';
import { ImpactTable, CostComparison, PairFundingSummary } from './CrossExInsights.tsx';
import { EXIT_FUNDING_UNAVAILABLE, supportsExit, supportsExitFunding, supportsExitSpread } from '../../../src/crossex/exit-conditions.ts';
import { KoreaPanel, KoreaConditions } from './CrossExKorea.tsx';
import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Activity, CheckCheck, History, KeyRound, RefreshCw, Rows3, Wallet } from 'lucide-react';
import { isMakerMode, MAKER_DUST_MS, MAKER_TTL_MS, usesMarketHedge, type CatalogResponse, type PairConfig, type ShortVenue, type State } from '../../../src/crossex/types.ts';
import { accountLevFor, baseCoinOf, genericMarketHedgeIssue, limitOnlyVenue, VENUE_NAME, isLegacyExecution, koreaPair, legacyKoruPair, quoteCoinOf, resolveMakerLeg, resolvePair, resolveRoleSpecs, usesAnyMarketHedge } from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { PendingLeverage, Positions } from './CrossExAccount.tsx';
import { Dividend, Quotes, Risk } from './CrossExMarket.tsx';
import { MakerAdvice } from './CrossExMakerAdvice.tsx';
import { CrossExPairBar } from './CrossExPairBar.tsx';
import { CrossExWorkbench } from './CrossExWorkbench.tsx';
import { CrossExPortfolio } from './CrossExPortfolio.tsx';
import { CrossExCarry } from './CrossExCarry.tsx';
import { portfolioLists, settledTask } from './portfolio-form.ts';
import { OpeningMargin } from './OpeningMargin.tsx';
import { PairLeverage } from './PairLeverage.tsx';
import { OrderPreset } from '../shared/OrderPreset.tsx';
import { closeQuickAmounts, closeSwitchPatch, DEFAULT_DRAFT, type Draft, estimateAmountDisplay, estimateDraftBatchUsd, makerRepriceHint, marginLegLabels, modeLabel, num, positionRiskThermometer, previewLimits, shareUnit, spreadTerms, summary, switchToQuantityPatch, toClose, VENUE } from './crossex-form.ts';
import { useCrossEx, type CrossExVM } from './use-crossex.ts';
import { CATALOG_ENTRY_RETRY_DELAYS_MS, catalogEntryPath, entrySymbols, isRetryableCatalogError, resolveEntry } from './crossex-entry.ts';
import { currentTaskAccount, verifiedLeverageNotice } from './crossex-display.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { clock } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';

const CrossExAccountPanel = lazy(() => import('./CrossExAccountPanel.tsx').then(m => ({ default: m.CrossExAccountPanel })));
const CrossExProgressPanel = lazy(() => import('./CrossExProgressPanel.tsx').then(m => ({ default: m.CrossExProgressPanel })));
const CrossExHistoryBody = lazy(() => import('./CrossExHistoryPanel.tsx').then(m => ({ default: m.CrossExHistoryBody })));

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
          <small>{adding.restored ? '已按上次开仓计划填入，可修改本次增量。' : '未找到本组开仓参数，请填写本次增量并核对执行设置。'}</small>
          <button type="button" className="button secondary" onClick={vm.cancelAddition}>取消加仓</button>
        </div>}
        {isLegacyPair && <div className="cx-line"><b>空腿交易所</b>
          <div className="cx-seg">{(['BINANCE', 'OKX'] as const).map(v =>
            <button key={v} type="button" aria-pressed={draft.short === v} onClick={() => setShort(v)}>{VENUE[v]}</button>)}</div>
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
          市价对冲不设保护限价，极端行情或薄盘口下成交价可能显著偏离；挂单前仍按「挂单前对冲滑点上限」检验深度与单笔市价上限。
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
        <p className="cx-pre">{summary(preview.plan, false, { portfolio: state.portfolio, exitUntil: preview.exitUntil })}</p>
        {opening && vm.existingQty && <p>{isLegacyPair ? '当前持仓' : '当前主腿持仓'} {vm.existingQty} {sizeUnit}，本次{adding ? '加仓' : '开仓'} {preview.plan.qty} {sizeUnit}，完成后{isLegacyPair ? '每腿' : '主腿'}合计 {new D(vm.existingQty).plus(preview.plan.qty).toFixed()} {sizeUnit}。</p>}
        <p>{previewLimits(preview)}</p>
        {isMakerMode(preview.plan.mode) && <p>
          {preview.plan.mode === 'rpi' ? '需 RPI 做市权限' : '无需 RPI 权限'}，拒单不换模式。
          {koreaPair(activePair) ? '部分成交撤余，确认终态后按净成交对冲。' : isLegacyExecution(preview.plan)
            ? `挂单最长 ${MAKER_TTL_MS / 1000} 秒，零头最多累计 ${MAKER_DUST_MS / 1000} 秒。每次重新挂单前按最新盘口定价。`
            : `单笔挂单最长 ${MAKER_TTL_MS / 1000} 秒，超时或停止时撤余核单。`}
          单批最多可能有 {preview.plan.slice} {sizeUnit}（锚定主腿）尚未对冲，{usesAnyMarketHedge(preview.plan)
            ? `${VENUE[resolveRoleSpecs(resolvePair(preview.plan), resolveMakerLeg(preview.plan)).hedgeSpec.venue]} 市价对冲无保护限价，极端行情下成交价可能偏离预估；对冲未足额成交、深度不足或零头不足起订时可能留下残腿。`
            : 'IOC 部分成交或零头不足起订时可能留下残腿。'}
        </p>}
        <p>可用保证金 {num(preview.account.available, 2)}，挂单 IM {num(preview.pricing.orderIM, 2)} {isLegacyExec ? 'USDT' : 'USD'}。</p>
        {opening && <p>含缓冲所需保证金 {num(preview.pricing.requiredMargin, 2)} {isLegacyExec ? 'USDT' : 'USD'}。</p>}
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

function HistorySection({
  state, open, onToggle, onExpired,
}: {
  state: State; open: boolean; onToggle: (open: boolean) => void; onExpired: () => void;
}) {
  const openCount = state.account ? String(state.account.openOrders.length) : '—';
  const unloaded = state.historyLoaded === false;
  return <details className="panel cx-history" open={open} onToggle={e => onToggle(e.currentTarget.open)}>
    <summary className="panel-heading">
      <h2>账户记录</h2>
      <small className={state.historyError ? 'err' : 'muted'}>
        {state.historyError ? `当前挂单 ${openCount} · 委托 — · 成交 — · 历史读取失败`
          : unloaded ? `当前挂单 ${openCount} · ${open ? '正在加载近期记录…' : '展开后加载最近 100 条委托与成交'}`
            : `当前挂单 ${openCount} · 委托 ${state.orders.length} · 成交 ${state.trades.length}`}
      </small>
    </summary>
    {open ? (
      <LazyBoundary what="CrossEx 账户记录" className="panel-note err">
        <Suspense fallback={<div className="panel-body"><TableEmpty>正在载入账户记录模块…</TableEmpty></div>}>
          <CrossExHistoryBody state={state} onExpired={onExpired} />
        </Suspense>
      </LazyBoundary>
    ) : null}
  </details>;
}

type PageProps = { onExpired: () => void; retired: boolean; detail?: boolean };

// 稳定引用，避免 useLiveResource 重复订阅；手动重试遇 5xx 时清空旧无效目录，避免旧错误遮蔽新故障。
const CLEAR_CATALOG_ON_ERROR = () => true;

type EntryRetryState = { path: string; attempts: number; triggeredError: Error | null };

export const CrossExPage = memo(function CrossExPage({ contracts, ...props }: PageProps & { contracts?: string }) {
  const symbols = contracts ? entrySymbols(contracts) : null;
  const catalogPath = symbols ? catalogEntryPath(symbols) : '';
  const catalog = useLiveResource<CatalogResponse>(catalogPath, {
    enabled: !!symbols, intervalMs: null, timeoutMs: 20_000, clearOnError: CLEAR_CATALOG_ON_ERROR, onExpired: props.onExpired,
  });
  const [retry, setRetry] = useState<EntryRetryState>({ path: catalogPath, attempts: 0, triggeredError: null });
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const samePath = retry.path === catalogPath;
  const attempts = samePath ? retry.attempts : 0;
  const triggeredError = samePath ? retry.triggeredError : null;
  const maxRetries = CATALOG_ENTRY_RETRY_DELAYS_MS.length;
  const { status: catalogStatus, error: catalogError, data: catalogData, refresh: refreshCatalog } = catalog;
  const retryableError = Boolean(
    symbols && !catalogData && catalogStatus === 'error' && isRetryableCatalogError(catalogError),
  );
  const alreadyTriggered = Boolean(catalogError && triggeredError === catalogError);
  const waitingNextRetry = retryableError && !alreadyTriggered && attempts < maxRetries;
  const resumingInterruptedRetry = retryableError && alreadyTriggered;

  useEffect(() => {
    if (!waitingNextRetry || !catalogError) return undefined;
    const delay = CATALOG_ENTRY_RETRY_DELAYS_MS[attempts];
    if (delay === undefined) return undefined;
    let disposed = false;
    let waitingVisible = false;
    const fire = () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.hidden) {
        waitingVisible = true;
        return;
      }
      retryTimer.current = undefined;
      setRetry({ path: catalogPath, attempts: attempts + 1, triggeredError: catalogError });
      void refreshCatalog();
    };
    const onVisibility = () => {
      if (!waitingVisible || (typeof document !== 'undefined' && document.hidden)) return;
      waitingVisible = false;
      fire();
    };
    const timer = setTimeout(fire, delay);
    retryTimer.current = timer;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (retryTimer.current === timer) retryTimer.current = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [waitingNextRetry, catalogPath, catalogError, attempts, refreshCatalog]);

  function retryNow() {
    if (retryTimer.current !== undefined) {
      clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
    }
    setRetry({ path: catalogPath, attempts: 0, triggeredError: catalogError });
    void refreshCatalog();
  }

  if (!contracts) return <CrossExDesk {...props} />;
  let detail = catalogError?.message;
  if (symbols && catalogData && !catalogError) {
    try {
      const pair = resolveEntry(symbols, catalogData);
      return <CrossExDesk {...props} initialPair={pair} />;
    } catch (error) { detail = (error as Error).message; }
  }
  const canRecoverOnOnline = !catalogError
    || (isRetryableCatalogError(catalogError) && (attempts < maxRetries || alreadyTriggered));
  if (symbols && !catalogData && catalogStatus === 'offline' && canRecoverOnOnline) {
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
  if (symbols && (catalogStatus === 'loading' || (!catalogError && catalogStatus === 'paused') || waitingNextRetry || resumingInterruptedRetry)) {
    const retryStep = waitingNextRetry ? attempts + 1 : attempts;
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
          disabled={catalogStatus === 'loading' || resumingInterruptedRetry}
          onClick={retryNow}
        >立即重试</button>
        <a className="button secondary" href="#/perpetual">返回合约价差</a>
        <a className="button secondary" href="#/crossex">打开默认组合</a>
      </div>}
    </StatePanel>;
  }
  return <StatePanel kind="error" title="无法带入 CrossEx 组合" detail={detail ?? '请核对两腿的交易所、标的和计价币'}>
    <div className="toolbar">
      {symbols && <button type="button" className="button secondary" onClick={retryNow}>重试</button>}
      <a className="button secondary" href="#/perpetual">返回合约价差</a>
      <a className="button secondary" href="#/crossex">打开默认组合</a>
    </div>
  </StatePanel>;
});

function jumpTo(selector: string) {
  const target = document.querySelector<HTMLElement>('.cx-desk ' + selector);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: selector === '.cx-balance' ? 'center' : 'start' });
}

type Pane = 'board' | 'all' | 'earnings' | 'trade' | 'risk' | 'history';

function CrossExDesk({ onExpired, retired, initialPair, detail }: PageProps & { initialPair?: PairConfig }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const startPane = detail || initialPair ? 'all' : 'board';
  const [selected, setSelected] = useState<Pane>(startPane);
  const [chartHost, setChartHost] = useState<HTMLDivElement | null>(null);
  const [carryHost, setCarryHost] = useState<HTMLDivElement | null>(null);
  const [taskHost, setTaskHost] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => { setSelected(startPane); }, [startPane]);
  const showHistory = historyOpen && (selected === 'all' || selected === 'history');
  const vm = useCrossEx(onExpired, retired, showHistory, initialPair);
  const [settings, setSettings] = useState(false);
  const { state, busy, resource: { status, error, refresh }, banner, now } = vm;
  const [pendingTicket, setPendingTicket] = useState<string>();
  const initialBoard = useRef(startPane === 'board');
  useLayoutEffect(() => {
    if (!initialBoard.current || !state?.configured || !state.portfolio || vm.unavailable) return;
    initialBoard.current = false;
    if (selected !== 'board' || vm.busy || vm.draft !== DEFAULT_DRAFT) return;
    const { current } = portfolioLists(state.portfolio.pairs);
    if (current.length && !current.some(item => item.row.key === vm.activeKey)) vm.selectPair(current[0].row.pair);
  }, [state, selected, vm]);
  useLayoutEffect(() => {
    if (!pendingTicket || vm.switchingPair) return;
    setPendingTicket(undefined);
    if (vm.activeKey === pendingTicket && vm.draft.addition?.key === pendingTicket) {
      jumpTo(vm.marketOnly ? '.cx-header' : '.cx-ticket');
    }
  }, [pendingTicket, vm.switchingPair, vm.activeKey, vm.draft.addition, vm.marketOnly]);
  if (!state) {
    if (status === 'loading') return <StatePanel kind="loading" title={vm.isLegacyPair ? '正在读取 CrossEx 规则与 KORU 盘口…' : '正在读取 CrossEx 规则与双腿盘口…'} />;
    return <StatePanel kind="error" title="无法读取 CrossEx" detail={error?.message ?? '检查服务连接'}>
      <button type="button" className="button secondary" onClick={() => void refresh()}>重新连接</button>
    </StatePanel>;
  }
  const pricing = vm.estimate?.pricing ?? null;
  const verified = !vm.switchingPair && verifiedLeverageNotice(state);
  const bindingKey = state.sessionScope + ':' + state.bindingVersion;
  const detailKey = state.portfolio ? bindingKey + ':' + vm.activeKey : bindingKey;
  const ticket = !vm.marketOnly && <Ticket vm={vm} state={state} settings={settings} />;
  const pane = !state.configured || (!state.portfolio && (selected === 'earnings' || selected === 'board')) ? 'all' : selected;
  const board = pane === 'board';
  const showCarry = (pane === 'all' || pane === 'earnings') && !vm.switchingShort && !vm.mainBlocked && !retired;
  const account = vm.unavailable ? null : currentTaskAccount(state, now);
  const risk = account && positionRiskThermometer(account);
  const row = state.portfolio?.pairs.find(item => item.key === vm.activeKey);
  const { current, history } = portfolioLists(state.portfolio?.pairs ?? []);
  const attention = row?.residual || row?.pending || row?.pendingLeverage || state.job?.status === 'review' || state.accountError;
  const settled = settledTask(state.job) && !attention && !state.autoRecovering && !state.pendingConflict && !state.iocConflict;
  function show(next: Pane, selector: string, ticketKey?: string) {
    flushSync(() => {
      setSelected(next);
      setPendingTicket(ticketKey);
      if (next === 'history') setHistoryOpen(true);
    });
    if (!ticketKey) jumpTo(selector);
  }
  const jump = (selector: string, ticketKey?: string) => show('all', selector, ticketKey);
  return <DeskJump.Provider value={jump}><div className="cx-desk" data-pane={pane} data-attention={!!attention} data-settled={settled}>
    <div className="cx-route" hidden={board}>
      <strong><svg viewBox="0 0 32 28" fill="none" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 6h5c8 0 9 16 17 16h6l-4-5" /><path d="M2 22h5C15 22 16 6 24 6h6l-4 5" />
      </svg>CrossEx</strong>
      <nav aria-label="CrossEx 区域定位">
        {state.configured && state.portfolio && <button type="button" onClick={() => show('board', '.cx-workbench')}>组合工作台</button>}
        {state.configured && <button type="button" aria-pressed={pane === 'all'} onClick={() => jump('.cx-header')}>全部</button>}
        {state.configured && state.portfolio && <button type="button" aria-pressed={pane === 'earnings'} onClick={() => show('earnings', '.cx-portfolio')}>组合收益</button>}
        <button type="button" aria-pressed={pane === 'trade'} onClick={() => show('trade', '.cx-books-area')}><Rows3 size={15} aria-hidden="true" />{vm.marketOnly ? '双腿盘口' : '盘口与委托'}</button>
        {!vm.switchingPair && state.job && <button type="button" onClick={() => jump('.cx-progress')}><Activity size={15} aria-hidden="true" />任务监控</button>}
        {state.configured && <>
          <button type="button" aria-pressed={pane === 'risk'} onClick={() => show('risk', '.cx-positions-panel')}><Wallet size={15} aria-hidden="true" />持仓风险</button>
          <button type="button" aria-pressed={pane === 'history'} onClick={() => show('history', '.cx-history summary')}><History size={15} aria-hidden="true" />账户记录</button>
        </>}
      </nav>
      {state.configured && <div className="cx-desk-status">
        {risk ? <><span>初始占用 <b>{risk.imr.pct == null ? '—' : risk.imr.pct.toFixed(1) + '%'}</b></span>
          <span className={risk.mmr.level !== 'normal' ? 'cx-warn' : ''}>维持占用 <b>{risk.mmr.pct == null ? '—' : risk.mmr.pct.toFixed(1) + '%'}</b></span></>
          : <span className="cx-warn">账户待刷新</span>}
        {attention && <b className="cx-warn">需核对</b>}
      </div>}
      {verified && <details className="cx-receipt" key={state.sessionScope + state.notice}>
        <summary><CheckCheck size={15} aria-hidden="true" />操作记录</summary>
        <p>{state.notice}</p>
      </details>}
    </div>
    {!board && <CrossExPairBar pair={vm.activePair} history={history} disabled={busy || (vm.busyJob && !state.portfolio)} onSelect={vm.selectPair}>
      <div className="toolbar cx-account-tools">
        {vm.switchingShort ? <small role="status">切换中…</small>
          : vm.loadingHistory ? <small role="status">读取记录…</small> : null}
        <small>快照 {clock(state.now)}</small>
        {!vm.marketOnly && <button type="button" className="button secondary cx-jump" onClick={() => jump('.cx-ticket')}>去委托</button>}
        <button type="button" className="button secondary" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14} aria-hidden="true" />刷新</button>
        <button type="button" className="button secondary" aria-expanded={settings} onClick={() => setSettings(!settings)}>
          <KeyRound size={14} aria-hidden="true" />{state.configured ? '账户与杠杆' : '连接账户'}
        </button>
      </div>
    </CrossExPairBar>}
    {!board && !vm.marketOnly && !vm.switchingShort && pane !== 'history' &&
      (pane === 'trade' || pane === 'risk' || !row || !(row.revision > 0 || row.job || row.realizedByCoin !== undefined)) &&
      <PairFundingSummary row={row} vm={vm} state={state} />}
    {vm.portfolioFull ? <Callout tone="warning">在线组合已满 32 组，当前新组合仅供查看行情。请先切换并移除空闲组合，已有组合和全部急停仍可使用。</Callout>
      : vm.hyperliquidUnavailable ? <Callout tone="warning">当前组合仅供查看行情。请确认 Hyperliquid 主盘合约及交易规格，刷新后再试。</Callout>
      : vm.asterUnavailable ? <Callout tone="warning">Aster 交易规格待确认，当前仅供查看行情。请刷新后重新预览。已有调仓设置不变。</Callout>
      : vm.marketOnly && <Callout tone="info">当前组合仅供查看行情，未开放下单、调杠杆和调仓。已有调仓设置不变。</Callout>}
    <DomainTradeRecovery key={state.sessionScope} domain="crossex" sessionScope={state.sessionScope}
      onAcknowledged={() => void refresh()} onSeal={busy || vm.unavailable ? undefined : vm.seal} />
    {vm.unavailable && !vm.reviewing && (!vm.switching || !!error || vm.stale) && <Callout tone={vm.stale && !error ? 'warning' : 'error'}>{error?.message ?? '连接中断或数据过期'}。以下为上次读数（{clock(state.now)}），暂不能启动新任务。</Callout>}
    {board && verified && <details className="cx-receipt"><summary>操作记录</summary><p>{state.notice}</p></details>}
    {banner && !(verified && banner.tone === 'info' && banner.text === state.notice) && <Callout tone={banner.tone}>{banner.text}</Callout>}
    {!vm.switchingPair && state.notice && !verified && <Callout tone={state.notice.startsWith('执行账本暂不可写') ? 'error' :
      state.notice.startsWith('两腿杠杆已核实，') ? 'info' : 'warning'}>{state.notice}</Callout>}
    {!vm.switchingPair && state.accountError && <Callout tone="error">{state.accountError}</Callout>}
    {!vm.switchingPair && <PendingLeverage vm={vm} state={state} />}
    {board && state.portfolio && <CrossExWorkbench key={bindingKey} state={state} vm={vm} portfolio={state.portfolio}
      current={current} history={history} setChartHost={setChartHost} setTaskHost={setTaskHost}
      onSettings={() => { setSettings(true); show('trade', '.cx-header'); }}
      onHistory={() => show('history', '.cx-history summary')}
      onEarnings={() => show('earnings', '.cx-portfolio')} onRisk={() => show('risk', '.cx-positions-panel')}
      onTrade={() => show('trade', '.cx-books-area')} onDetails={() => show('all', '.cx-header')} />}
    <div className="cx-detail-panels" hidden={board}>
    {state.portfolio && state.configured
      ? <CrossExPortfolio key={bindingKey} vm={vm} state={state} portfolio={state.portfolio} currentPairs={current} onExpired={onExpired}
        carryRef={showCarry ? setCarryHost : undefined} />
      : showCarry && <div className="panel cx-carry-host" ref={setCarryHost} />}
    {settings && (
      <LazyBoundary what="CrossEx 账户与杠杆设置" className="panel-note err" onDismiss={() => setSettings(false)} dismissLabel="关闭">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载账户与杠杆设置…" />}>
          <CrossExAccountPanel key={bindingKey} vm={vm} state={state} />
        </Suspense>
      </LazyBoundary>
    )}
    {!vm.switchingPair && state.job && (
      <LazyBoundary what="CrossEx 执行进度" className="panel-note err">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载任务进度…" />}>
          <CrossExProgressPanel taskHost={board ? taskHost : null} key={state.job.id} vm={vm} job={state.job} state={state} onExpired={onExpired} />
        </Suspense>
      </LazyBoundary>
    )}
    {koreaPair(vm.activePair) && !vm.switchingShort && <KoreaPanel key={state.bindingVersion} vm={vm} state={state} onExpired={onExpired} />}
    <div className={vm.marketOnly ? 'cx-books-area cx-market-only' : 'cx-books-area cx-grid'} tabIndex={-1}>
      {vm.switchingPair ? <><div className="panel cx-quotes panel-body muted" role="status">等待所选组合的行情与持仓…</div>{ticket}</>
        : <Quotes chartHost={board && !vm.switchingShort ? chartHost : null} mainSymbol={vm.mainSymbol} onMainConflict={vm.onMainConflict} marketOnly={vm.marketOnly} emptyAmount={vm.draft.action === 'open' && vm.draft.unit === 'amount' && !vm.draft.amount.trim()} key={state.sessionScope} market={state.market} pricing={pricing} now={now} preview={vm.preview}
          short={vm.draft.short} feeBps={vm.estimate?.plan?.feeBps} retired={retired} pair={vm.activePair} onExpired={onExpired}>
          {ticket}
          {/* 与委托区共享已校验的普通盘，在组合收益区展示，不另开盘口连接。 */}
          {showCarry && carryHost && createPortal(<CrossExCarry vm={vm} state={state} onExpired={onExpired} />, carryHost)}
        </Quotes>}
      {!vm.marketOnly && <>
        {!vm.switchingPair && <Risk market={state.market} pricing={pricing} now={now} live={!!state.account} busyJob={vm.busyJob} existingQty={vm.existingQty} pair={vm.activePair} marginUnit={vm.isLegacyExec ? 'USDT' : 'USD'} />}
        {!vm.switchingPair && vm.isLegacyExec && <Dividend pricing={pricing} />}
      </>}
    </div>
    {!vm.switchingPair && state.configured && <Positions key={detailKey} vm={vm} state={state} onExpired={onExpired} />}
    {!vm.switchingPair && state.configured && <HistorySection state={state} open={historyOpen} onToggle={setHistoryOpen} onExpired={onExpired} />}
    </div>
  </div></DeskJump.Provider>;
}
