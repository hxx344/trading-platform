import { lazy, Suspense, useMemo } from 'react';
import { clock } from '../labels.ts';
import {
  DEFAULT_HYNIX_FORM, HYNIX_LABEL, HYNIX_SYMBOLS, LEG_FIELDS, closeQuantities, describeHynixFourLeg,
  describeHynixIntent, draftHynixFourLegs, draftHynixLegs, hynixFormToIntent, hynixFourLegFormToIntent,
  type HynixForm, type HynixFourLegIntent, type HynixIntent, type HynixSymbol,
} from './hynix-form.ts';
import { isFourLegPreview } from './four-leg.ts';
import type { CrossRow, HynixState, OilBook, OilJob, OilPreview, OilState } from './oil-types.ts';
import { BalancePanel } from './HynixBalance.tsx';
import { readBalance } from './hynix-balance.ts';
import {
  Choice, DualLegDirectionChoice, DualLegMarketPanel, DualLegOrderFormShell, DualLegPresets, DualLegTradingPage,
  DualLegVenueRow, ExecutionAdvanced, FourLegInputs, FourLegPreviewCard, NotionalSizingRow, PROPORTIONAL_ADVANCED_HELP,
  TwoLegInputs, TwoLegPreviewCard, useDualLegOrder, venueName, type PositionsKind,
} from './trading-shared.tsx';
import { LazyBoundary } from '../LazyBoundary.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import './trading.css';

const OilRules = lazy(() => import('./OilRules.tsx').then(m => ({ default: m.OilRules })));

// The SK hynix page (docs/hynix.md), laid out as the workbench trading page's hynix market (TradingSpread /
// TradingExecution, workbench origin/main 7745181): the premium and books, the hynix positions, the two legs' notional
// balance with its rebalance (HynixBalance.tsx), then one execution panel with the jobs, the preview and the order form.
export const HYNIX_STATE_PATH = '/api/hynix/state';

interface HynixMarket {
  now: number; readAt: number | null; readEveryMs: number; timeoutMs: number;
  books: OilBook[];
  /** Percent: premium from both midpoints; sell = ADR bid × 10 ÷ ordinary ask − 1; buy = ADR ask × 10 ÷ ordinary bid − 1. */
  sameExchange: { venue: string; premium: string | null; sell: string | null; buy: string | null; receivedAt: number | null }[];
  crossExchange: CrossRow[];
}
type HynixPreview = Omit<OilPreview, 'intent'> & { intent: HynixIntent };

const name = (symbol: string): string => HYNIX_LABEL[symbol as HynixSymbol] ?? symbol;
const POSITIONS: PositionsKind = { name: '海力士', symbols: HYNIX_SYMBOLS, contract: name, id: 'hynixPositions' };
const percent = (value: string | null): string | null => value === null ? null : `${Number(value).toFixed(2)}%`;

const HYNIX_PREVIEW_HELP = '首腿按所选方式下单：市价时以价格保护界限为 IOC 限价；追价时界限是最高追价（卖出时为最低）。对冲腿在首腿成交后按市价或本地追价跟上，数量按两腿计划比例（对冲腿计划 × 首腿成交 ÷ 首腿计划，向下取整到步长）。同一账户请勿同时在工作台下海力士单。';

function MarketPanel({ live }: { live: LiveResource<HynixMarket> }) {
  return <DualLegMarketPanel
    live={live} idPrefix="hynix" title="海力士实时溢价"
    subtitle="同所 ADR 对正股 · 1 股正股 = 10 份 ADR · 溢价率 = ADR × 10 ÷ 正股 − 1 · 卖出按 ADR 买一 ÷ 正股卖一，买入按 ADR 卖一 ÷ 正股买一"
    sameTableId="hynixSpreads" sameCaption="SK 海力士 · 同所 ADR 溢价"
    sameHead={<tr><th scope="col">交易所</th><th scope="col">ADR 买一 / 卖一</th><th scope="col">正股 买一 / 卖一</th><th scope="col">溢价率<small>中间价</small></th><th scope="col">卖出溢价<small>空 ADR · 多正股</small></th><th scope="col">买入溢价<small>多 ADR · 空正股</small></th></tr>}
    renderSameRows={(market, { book, quote, cell }) => market.sameExchange.map(row => <tr key={row.venue}>
      <th scope="row">{venueName(row.venue)}</th>
      <td data-label="ADR 买一 / 卖一">{quote(book(row.venue, 'SKHYUSDT'))}</td>
      <td data-label="正股 买一 / 卖一">{quote(book(row.venue, 'SKHYNIXUSDT'))}</td>
      {cell('溢价率', percent(row.premium), row.receivedAt)}{cell('卖出溢价', percent(row.sell), row.receivedAt)}{cell('买入溢价', percent(row.buy), row.receivedAt)}
    </tr>)}
    crossSuffix="同一合约（USDT）" symbolName={name}
  />;
}

function OrderForm({ state, onAccepted }: { state: OilState; onAccepted: (job: OilJob) => void }) {
  const order = useDualLegOrder<HynixForm, HynixPreview, HynixFourLegIntent>({
    accounts: state.accounts,
    defaultForm: DEFAULT_HYNIX_FORM,
    normalize: (current, patch, next) => {
      if (next.preset !== current.preset || next.venue !== current.venue || next.hedgeVenue !== current.hedgeVenue) next.fourPremium = '';
      if (patch.action && patch.action !== current.action) next.sizing = patch.action === 'open' ? 'notional' : 'quantity';
      if (next.preset === 'four-leg') next.sizing = 'notional';
      if (LEG_FIELDS.some(key => key in patch && patch[key] !== current[key])) { next.leadQuantity = ''; next.hedgeQuantity = ''; }
    },
    buildIntent: current => current.preset === 'four-leg' ? hynixFourLegFormToIntent(current) : hynixFormToIntent(current),
    slot: 'hynix-confirm',
    twoLegLabel: '海力士双腿确认',
    twoLegConfirmText: current => {
      const sizes = current.legs.map(leg => `${name(leg.symbol)} ${leg.quantity}`).join('、');
      return `实盘执行：${describeHynixIntent(current.intent)}，${sizes}，名义金额约 ${current.notional} USDT，${Math.round(current.intent.timeoutMs / 1000)} 秒内完成。确定发送到交易所？`;
    },
    fourLegLabel: '海力士四腿确认',
    fourLegConfirmText: current => `实盘执行：${describeHynixFourLeg(current.intent)}，每腿 ${current.intent.legs[0].notional ?? '?'} USDT，名义金额约 ${current.notional} USDT（四腿合计），${Math.round(current.intent.timeoutMs / 1000)} 秒内完成。确定发送到交易所？`,
    onAccepted,
  });
  const { venues, form, preview, message, setMessage, busy, unanswered, advanced, setAdvanced, swapNote, reviewRef, update, set, setPair, runPreview, runConfirm, leave, four, same, crossed, action } = order;

  function fillHeld(): void {
    const held = closeQuantities(form, state.positions.accounts);
    if ('error' in held) { setMessage({ tone: 'err', text: held.error }); return; }
    update(held);
    setMessage({ tone: 'muted', text: `已按持仓填入：首腿 ${held.leadQuantity}、对冲腿 ${held.hedgeQuantity}（持仓 ${clock(state.positions.readAt)} 读取，预览前请核对）` });
  }

  const perLeg = preview && !isFourLegPreview<HynixFourLegIntent>(preview) ? preview.intent.legs[0].notional : undefined;
  const previewNode = preview ? isFourLegPreview<HynixFourLegIntent>(preview)
    ? <FourLegPreviewCard preview={preview} title={describeHynixFourLeg(preview.intent)} size={['每腿下单方式', `等金额 ${preview.intent.legs[0].notional ?? '—'} USDT`]} legName={name} quantityNote={leg => `${leg.symbol} · 步长 ${leg.instrument.quantityStep}`} idPrefix="hynix" busy={busy} unknown={unanswered === preview.id} onConfirm={() => void runConfirm(preview)} onEdit={() => void leave()} />
    : <TwoLegPreviewCard preview={preview} title={describeHynixIntent(preview.intent)} size={['每腿下单方式', perLeg ? `等金额 ${perLeg} USDT` : '按各腿数量']} legName={name} quantityNote={leg => `${leg.symbol} · 步长 ${leg.instrument.quantityStep}`} batchSuffix="，对冲腿每批按计划比例" help={HYNIX_PREVIEW_HELP} idPrefix="hynix" busy={busy} unknown={unanswered === preview.id} onConfirm={() => void runConfirm(preview)} onEdit={() => void leave()} /> : null;
  return <DualLegOrderFormShell
    idPrefix="hynix" formLabel="海力士组合交易参数" emptyText="没有配置执行账户，不能下单。"
    hasVenues={venues.length > 0} previewNode={previewNode} hasPreview={!!preview} busy={busy}
    message={message} action={action} previewDisabled={four && !form.fourPremium} reviewRef={reviewRef} onSubmit={() => void runPreview()} onLeave={() => void leave()}
  >
    <DualLegPresets idPrefix="hynix" preset={form.preset} venues={venues} sameLabel="同所溢价" sameSub="单所 · ADR 对正股 · 两腿同一账户" fourSub="ADR 对正股" crossLabel="跨所同合约" crossDetail="同一合约" onChange={next => set('preset', next)} />
    <DualLegVenueRow idPrefix="hynix" form={form} venues={venues} four={four} same={same} crossed={crossed} swapNote={swapNote} onUpdate={update} setPair={setPair}>
      {!crossed
        ? <Choice label="首腿合约" id="hynixLeadSymbol" value={form.leadSymbol} options={[['SKHYUSDT', 'ADR 先下'], ['SKHYNIXUSDT', '正股先下']]} onChange={next => set('leadSymbol', next)} />
        : <Choice label="合约" id="hynixSymbol" value={form.symbol} options={[['SKHYUSDT', 'ADR'], ['SKHYNIXUSDT', '正股']]} onChange={next => set('symbol', next)} />}
    </DualLegVenueRow>
    <DualLegDirectionChoice
      idPrefix="hynix" action={form.action} sides={['short', 'long']} four={four} same={same} venue={form.venue} hedgeVenue={form.hedgeVenue}
      spreadWord="溢价" primarySymbol="SKHYUSDT" defaultSymbol={form.symbol} legName={name}
      selected={four ? form.fourPremium : same ? form.premium : form.leadSide}
      onSelect={side => set(four ? 'fourPremium' : same ? 'premium' : 'leadSide', side)}
      legsFor={side => four ? draftHynixFourLegs(form, side) : draftHynixLegs(same ? { ...form, premium: side } : { ...form, leadSide: side })}
    />
    <NotionalSizingRow
      idPrefix="hynix" action={form.action} four={four} sizing={form.sizing} notional={form.notional}
      onSizing={next => set('sizing', next)} onNotional={value => set('notional', value)} onFillHeld={fillHeld}
      notionalHelp="每腿按预览盘口中间价折算相同 USDT 名义金额，向下取整到下单步长；10 份 ADR 约对应 1 股正股。实际各腿数量以预览为准。"
      quantityHelp="两腿各填合约数量，可以不等（按实际持仓）；对冲腿按两腿数量比例跟上首腿成交。改动交易所、合约、方向或动作后数量会清空，需重新填写。"
    />
    {four && !form.fourPremium ? <p className="execution-choose-direction" id="hynixChooseDirection">先选择方向，再设置各腿下单方式。</p>
      : four ? <FourLegInputs legs={draftHynixFourLegs(form, form.fourPremium || 'short')} action={form.action} leadTypes={[form.leadOrderType, form.peerLeadOrderType]} onLeadType={(venue, next) => set(venue === 0 ? 'leadOrderType' : 'peerLeadOrderType', next)} legName={name} idPrefix="hynix" hedgeNote="本所首腿成交后按市价跟上，数量按两腿计划比例；首腿挂单期间的成交也会随时跟上。" />
      : <TwoLegInputs
        legs={draftHynixLegs(form)} defaultSymbol={form.symbol} form={form} onUpdate={update} legName={name} idPrefix="hynix" hedgeAmountText="按两腿计划比例"
        quantity={form.sizing === 'quantity' ? { lead: form.leadQuantity, hedge: form.hedgeQuantity, onLead: value => set('leadQuantity', value), onHedge: value => set('hedgeQuantity', value) } : undefined}
      />}
    <ExecutionAdvanced idPrefix="hynix" open={advanced} onToggle={setAdvanced} form={form} onUpdate={update} help={PROPORTIONAL_ADVANCED_HELP} />
  </DualLegOrderFormShell>;
}

function HynixBalanceSection({ state, stale, receivedAt, onSaved, onAccepted }: { state: HynixState; stale: boolean; receivedAt: number | null; onSaved: () => void; onAccepted: (job: OilJob) => void }) {
  const balance = useMemo(() => readBalance(state.balance), [state.balance]);
  return balance ? <BalancePanel balance={balance} accounts={state.accounts} stale={stale} receivedAt={receivedAt} onSaved={onSaved} onAccepted={onAccepted} /> : null;
}

export function HynixPage({ onExpired }: { onExpired: () => void }) {
  return <DualLegTradingPage<HynixState, HynixMarket>
    onExpired={onExpired} statePath={HYNIX_STATE_PATH} marketPath="/api/hynix/market" idPrefix="hynix"
    pageClassName="trading-page oil-page hynix-page" pageTitle="海力士双腿交易" pageSubtitle="ADR 与正股实时溢价、持仓平衡与组合执行"
    emptyTitle="本服务没有配置海力士执行" emptyDetail="海力士与原油共用执行账户：在「设置」页「从工作台导入」勾选原油执行账户（或在 config.json 写入 oil）后重启服务。"
    errorTitle="读取海力士状态失败" executionTitle="海力士组合交易"
    executionSubtitle="同所 ADR 对正股等金额 · 跨所同一合约 · 首腿市价或追价，成交后对冲腿按比例市价或本地追价跟上"
    positionsKind={POSITIONS}
    renderMarket={market => <MarketPanel live={market} />}
    renderBetween={(state, stale, receivedAt, refresh, accepted) => <HynixBalanceSection state={state} stale={stale} receivedAt={receivedAt} onSaved={refresh} onAccepted={accepted} />}
    renderOrderForm={(state, accepted) => <OrderForm state={state} onAccepted={accepted} />}
    renderAfter={() => <LazyBoundary what="海力士自动规则" className="trading-footnote trading-warning"><Suspense fallback={<p className="trading-footnote" role="status">正在加载自动规则…</p>}><OilRules market="hynix" onExpired={onExpired} /></Suspense></LazyBoundary>}
  />;
}
