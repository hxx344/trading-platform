import { lazy, Suspense } from 'react';
import {
  DEFAULT_FORM, OIL_VENUES, describeFourLeg, describeIntent, draftFourLegs, draftLegs, formToIntent, fourLegFormToIntent,
  type OilForm, type OilFourLegIntent, type OilIntent, type OilSymbol,
} from './oil-form.ts';
import type { OilJob, OilMarket, OilPnlUnavailable, OilPnlView, OilPreview, OilState } from './oil-types.ts';
import { isFourLegPreview } from './four-leg.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { FourLegFundingLine, FourLegPreviewMetrics } from './FourLegMetrics.tsx';
import {
  Choice, DualLegAccountStrip, DualLegDirectionChoice, DualLegMarketPanel, DualLegOrderFormShell, DualLegPresets, DualLegTradingPage,
  DualLegVenueRow, ExecutionAdvanced, FourLegInputs, FourLegPreviewCard, OIL_READ_TIMEOUT_MS, TwoLegInputs, TwoLegPreviewCard, short,
  useDualLegOrder, venueName, type PositionsKind,
} from './trading-shared.tsx';
import { useLiveResource, type LiveResource } from '../use-live-resource.ts';
import './trading.css';

const OilPnl = /* @__PURE__ */ lazy(() => import('./OilPnl.tsx').then(m => ({ default: m.OilPnl })));
const OilRules = /* @__PURE__ */ lazy(() => import('./OilRules.tsx').then(m => ({ default: m.OilRules })));

// The oil page, laid out as the workbench trading page (OilTradingPage / TradingSpread / TradingExecution, styles copied in
// trading.css): the live spread, the oil positions, then one execution panel with the caps, the jobs, the preview and the
// order form.
export const OIL_STATE_PATH = '/api/oil/state';
const SYMBOLS: readonly OilSymbol[] = ['BZUSDT', 'CLUSDT'];
// The gold-oil page trades CL / BZ on the same accounts (docs/goldoil.md 2): the amounts here are the accounts' whole positions.
const OIL_POSITIONS: PositionsKind = { name: '原油', symbols: SYMBOLS, contract: short, id: 'oilPositions', note: 'CL / BZ 为账户合计，含金油任务的油腿' };

const OIL_PREVIEW_HELP = '首腿按所选方式下单：市价时以价格保护界限为 IOC 限价，超出界限的部分不成交；追价时界限是最高追价（卖出时为最低），本地追价自填界限时以自填为准。对冲腿在首腿成交后跟上：市价时不受界限约束，它的界限只在首腿发出前核对一次；本地追价时只挂单且不越过界限，超过对冲追价时限后剩余按市价补齐。同一账户请勿同时在工作台下原油单或开启原油自动规则。';
const OIL_ADVANCED_HELP = '到最长执行时间仍未完成时，停止发送并撤销余单，已成交部分保留。分批时每批首腿成交并对冲后，等满间隔再发下一批；批次间隔合计须短于最长执行时间。价格保护按预览盘口计算界限：首腿超出界限的部分不成交；对冲腿市价成交时界限只在首腿发出前核对，本地追价时挂单不越过界限，超过对冲追价时限后剩余按市价补齐。';

function MarketPanel({ live }: { live: LiveResource<OilMarket> }) {
  return <DualLegMarketPanel
    live={live} idPrefix="oil" title="原油实时价差"
    subtitle="同所 BZ − CL · 单位 USDT/桶 · 卖出价差 = BZ 买一 − CL 卖一，买入价差 = BZ 卖一 − CL 买一"
    sameTableId="oilSpreads" sameCaption="布伦特 / WTI · 同所价差 BZ − CL"
    sameHead={<tr><th scope="col">交易所</th><th scope="col">BZ 买一 / 卖一</th><th scope="col">CL 买一 / 卖一</th><th scope="col">卖出价差<small>BZ 买一 − CL 卖一</small></th><th scope="col">买入价差<small>BZ 卖一 − CL 买一</small></th></tr>}
    renderSameRows={(market, { book, quote, cell }) => market.sameExchange.map(row => <tr key={row.venue}>
      <th scope="row">{venueName(row.venue)}</th>
      <td data-label="BZ 买一 / 卖一">{quote(book(row.venue, 'BZUSDT'))}</td>
      <td data-label="CL 买一 / 卖一">{quote(book(row.venue, 'CLUSDT'))}</td>
      {cell('卖出价差', row.sell, row.receivedAt)}{cell('买入价差', row.buy, row.receivedAt)}
    </tr>)}
    crossSuffix="同一合约" symbolName={short}
  />;
}

function OrderForm({ state, onAccepted, onExpired }: { state: OilState; onAccepted: (job: OilJob) => void; onExpired: () => void }) {
  const order = useDualLegOrder<OilForm, OilPreview, OilFourLegIntent>({
    accounts: state.accounts,
    defaultForm: DEFAULT_FORM,
    fourLegVenues: OIL_VENUES,
    normalize: (current, _patch, next) => {
      if (next.preset !== current.preset || next.venue !== current.venue || next.hedgeVenue !== current.hedgeVenue) next.fourSpread = '';
    },
    buildIntent: current => current.preset === 'four-leg' ? fourLegFormToIntent(current) : formToIntent(current),
    slot: 'oil-confirm',
    twoLegLabel: '原油双腿确认',
    twoLegConfirmText: current => `实盘执行：${describeIntent(current.intent as OilIntent)}，每腿 ${current.barrels ?? '?'} 桶，名义金额约 ${current.notional} USDT，${Math.round(current.intent.timeoutMs / 1000)} 秒内完成。确定发送到交易所？`,
    fourLegLabel: '原油四腿确认',
    fourLegConfirmText: current => `实盘执行：${describeFourLeg(current.intent)}，每腿 ${current.barrels ?? '?'} 桶，名义金额约 ${current.notional} USDT（四腿合计），${Math.round(current.intent.timeoutMs / 1000)} 秒内完成。确定发送到交易所？`,
    onAccepted,
  });
  const { venues, twoLegVenues, fourVenues, form, preview, message, busy, unanswered, advanced, setAdvanced, swapNote, reviewRef, update, set, setPair, runPreview, runConfirm, leave, four, same, crossed, action } = order;
  const previewNode = preview ? isFourLegPreview<OilFourLegIntent>(preview)
    ? <FourLegPreviewCard preview={preview} title={describeFourLeg(preview.intent)} size={['每腿桶数', `${preview.barrels ?? '—'} 桶`]} legName={short} quantityNote={leg => `每张 ${leg.instrument.contractSize} 桶`} idPrefix="oil" busy={busy} unknown={unanswered === preview.id} onConfirm={() => void runConfirm(preview)} onEdit={() => void leave()}
      extra={<FourLegPreviewMetrics action={preview.intent.action} parts={preview.parts.map(part => part.legs)} onExpired={onExpired} />} />
    : <TwoLegPreviewCard preview={preview} title={describeIntent(preview.intent as OilIntent)} size={['每腿桶数', `${preview.barrels ?? '—'} 桶`]} legName={short} quantityNote={leg => `每张 ${leg.instrument.contractSize} 桶`} help={OIL_PREVIEW_HELP} idPrefix="oil" busy={busy} unknown={unanswered === preview.id} onConfirm={() => void runConfirm(preview)} onEdit={() => void leave()} /> : null;
  return <DualLegOrderFormShell
    idPrefix="oil" formLabel="原油组合交易参数" emptyText="没有配置原油执行账户，不能下单。"
    hasVenues={twoLegVenues.length > 0} previewNode={previewNode} hasPreview={!!preview} busy={busy}
    message={message} action={action} previewDisabled={four && !form.fourSpread} reviewRef={reviewRef} onSubmit={() => void runPreview()} onLeave={() => void leave()}
  >
    <DualLegPresets idPrefix="oil" preset={form.preset} venues={twoLegVenues} fourVenues={fourVenues} sameLabel="同所价差" sameSub="单所 · BZ 对 CL · 两腿同一账户" fourSub="BZ 对 CL" crossLabel="跨所同合约" crossDetail="同一合约" onChange={next => set('preset', next)} />
    <DualLegVenueRow idPrefix="oil" form={form} venues={venues} four={four} same={same} crossed={crossed} swapNote={swapNote} onUpdate={update} setPair={setPair}>
      {!crossed
        ? <Choice label="首腿合约" id="oilLeadSymbol" value={form.leadSymbol} options={[['CLUSDT', 'CL 先下'], ['BZUSDT', 'BZ 先下']]} onChange={next => set('leadSymbol', next)} />
        : <Choice label="合约" id="oilSymbol" value={form.symbol} options={[['BZUSDT', 'BZ 布伦特'], ['CLUSDT', 'CL WTI']]} onChange={next => set('symbol', next)} />}
    </DualLegVenueRow>
    <DualLegDirectionChoice
      idPrefix="oil" action={form.action} sides={['long', 'short']} four={four} same={same} venue={form.venue} hedgeVenue={form.hedgeVenue}
      spreadWord="价差" primarySymbol="BZUSDT" defaultSymbol={form.symbol} legName={short}
      selected={four ? form.fourSpread : same ? form.spread : form.leadSide}
      onSelect={side => set(four ? 'fourSpread' : same ? 'spread' : 'leadSide', side)}
      legsFor={side => four ? draftFourLegs(form, side) : draftLegs(same ? { ...form, spread: side } : { ...form, leadSide: side })}
    />
    <div className="execution-row execution-sizing">
      <label className="execution-amount">每腿桶数<span className="execution-input-unit"><input id="oilBarrels" type="text" inputMode="decimal" autoComplete="off" maxLength={24} value={form.barrels} placeholder="例如 10" onChange={event => set('barrels', event.target.value)} /><span aria-hidden="true">桶</span></span></label>
      <p className="execution-help">{four ? '四腿' : '两腿'}桶数相同，按各合约每张桶数换算成合约数量；不足一个数量步长的部分由预览指出，实际各腿数量以预览为准。</p>
    </div>
    {four && form.fourSpread ? <FourLegFundingLine legs={draftFourLegs(form, form.fourSpread).map(leg => ({ venue: leg.venue, symbol: leg.symbol ?? '', side: leg.side }))} onExpired={onExpired} /> : null}
    {four && !form.fourSpread ? <p className="execution-choose-direction" id="oilChooseDirection">先选择方向，再设置各腿下单方式。</p>
      : four ? <FourLegInputs legs={draftFourLegs(form, form.fourSpread || 'long')} action={form.action} leadTypes={[form.leadOrderType, form.peerLeadOrderType]} onLeadType={(venue, next) => set(venue === 0 ? 'leadOrderType' : 'peerLeadOrderType', next)} legName={short} idPrefix="oil" hedgeNote="本所首腿成交后按市价跟上相同桶数；首腿挂单期间的成交也会随时跟上。" />
      : <TwoLegInputs legs={draftLegs(form)} defaultSymbol={form.symbol} form={form} onUpdate={update} legName={short} idPrefix="oil" hedgeAmountText="按相同桶数" />}
    <ExecutionAdvanced idPrefix="oil" open={advanced} onToggle={setAdvanced} form={form} onUpdate={update} help={OIL_ADVANCED_HELP} />
  </DualLegOrderFormShell>;
}

function OilAccountSummary({ state, onExpired }: { state: OilState; onExpired: () => void }) {
  // Reuses the exact default subscription path/timeout of OilPnl so zero extra requests are sent.
  const pnlLive = useLiveResource<OilPnlView | OilPnlUnavailable>('/api/oil/pnl?range=7d&page=0', {
    intervalMs: 30_000,
    timeoutMs: OIL_READ_TIMEOUT_MS,
    onExpired,
  });
  const view = pnlLive.data && !('available' in pnlLive.data) ? pnlLive.data : null;
  const pnl = view
    ? { unrealizedPnl: view.latest?.unrealizedPnl ?? null, fundingPnl: view.latest?.fundingPnl ?? view.totals?.funding ?? null }
    : null;
  return <DualLegAccountStrip idPrefix="oil" state={state} pnl={pnl} />;
}

export function OilPage({ onExpired }: { onExpired: () => void }) {
  return <DualLegTradingPage<OilState, OilMarket>
    onExpired={onExpired} statePath={OIL_STATE_PATH} marketPath="/api/oil/market" idPrefix="oil"
    pageClassName="trading-page oil-page" pageTitle="原油双腿交易" pageSubtitle="BZ / CL 实时价差、持仓与组合执行"
    emptyTitle="本服务没有配置原油执行" emptyDetail="在 config.json 写入 oil（或在「设置」页「从工作台导入」勾选原油执行账户）后重启服务。"
    errorTitle="读取原油状态失败" executionTitle="原油组合交易"
    executionSubtitle="同所 BZ − CL 价差 · 跨所同一合约 · 首腿市价或追价，成交后对冲腿市价或本地追价跟上"
    positionsKind={OIL_POSITIONS}
    renderAccountSummary={state => <OilAccountSummary state={state} onExpired={onExpired} />}
    renderMarket={market => <MarketPanel live={market} />}
    renderOrderForm={(state, accepted) => <OrderForm state={state} onAccepted={accepted} onExpired={onExpired} />}
    renderAfter={() => <>
      <LazyBoundary what="原油自动规则" className="trading-footnote trading-warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载自动规则…</p>}><OilRules onExpired={onExpired} /></Suspense></LazyBoundary>
      <LazyBoundary what="原油每日净资产与盈亏" className="trading-footnote trading-warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载收益统计…</p>}><OilPnl onExpired={onExpired} /></Suspense></LazyBoundary>
    </>}
  />;
}
