import { clock } from '../labels.ts';
import type { OilSymbol } from './oil-form.ts';
import {
  DEFAULT_GOLDOIL_FORM, GOLDOIL_LABEL, GOLDOIL_SYMBOLS, LEG_FIELDS, closeQuantities, describeGoldOilIntent,
  draftGoldOilLegs, goldOilFormToIntent,
  type GoldOilForm, type GoldOilHeld, type GoldOilIntent, type GoldOilSymbol,
} from './goldoil-form.ts';
import type { CrossRow, OilBook, OilJob, OilPreview, OilState } from './oil-types.ts';
import {
  Choice, DualLegDirectionChoice, DualLegMarketPanel, DualLegOrderFormShell, DualLegPresets, DualLegTradingPage,
  DualLegVenueRow, ExecutionAdvanced, NotionalSizingRow, PROPORTIONAL_ADVANCED_HELP, TwoLegInputs, TwoLegPreviewCard,
  useDualLegOrder, venueName, type PositionsKind,
} from './trading-shared.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import './trading.css';

// The gold-oil page (docs/goldoil.md), laid out as the hynix page (HynixPage.tsx) without its balance panel, four legs and
// rules: the ratio and books, the gold-oil positions, then one execution panel with the jobs, the preview and the order
// form. Execution accounts, locks and the executor are oil's; no new styles, all from trading.css.
export const GOLDOIL_STATE_PATH = '/api/goldoil/state';

interface GoldOilMarket {
  now: number; readAt: number | null; readEveryMs: number; timeoutMs: number;
  books: OilBook[];
  /** One row per venue and oil contract: ratio = gold mid ÷ oil mid; sell = gold bid ÷ oil ask; buy = gold ask ÷ oil bid. */
  sameExchange: { venue: string; oilSymbol: OilSymbol; ratio: string | null; sell: string | null; buy: string | null; receivedAt: number | null }[];
  /** XAUUSDT only. */
  crossExchange: CrossRow[];
}
type GoldOilPreview = Omit<OilPreview, 'intent'> & { intent: GoldOilIntent };
/** The oil state with what the gold-oil jobs hold, netted over all of them, per venue (closeQuantities caps by it). */
type GoldOilState = OilState & { goldoilHeld: GoldOilHeld[] };

const name = (symbol: string): string => GOLDOIL_LABEL[symbol as GoldOilSymbol] ?? symbol;
const POSITIONS: PositionsKind = { name: '金油', symbols: GOLDOIL_SYMBOLS, contract: name, id: 'goldoilPositions' };
const ratioText = (value: string | null): string | null => value === null ? null : Number(value).toFixed(3);

const GOLDOIL_PREVIEW_HELP = '首腿按所选方式下单：市价时以价格保护界限为 IOC 限价；追价时界限是最高追价（卖出时为最低）。对冲腿在首腿成交后按市价或本地追价跟上，数量按两腿计划比例（对冲腿计划 × 首腿成交 ÷ 首腿计划，向下取整到步长）。油腿与原油页共用同一合约的持仓与合约锁。';

function MarketPanel({ live }: { live: LiveResource<GoldOilMarket> }) {
  return <DualLegMarketPanel
    live={live} idPrefix="goldoil" title="金油比实时行情"
    subtitle="同所黄金对原油 · 金油比 = XAU ÷ 油价 · 卖出按 XAU 买一 ÷ 油卖一，买入按 XAU 卖一 ÷ 油买一"
    sameTableId="goldoilRatios" sameCaption="黄金 / 原油 · 同所金油比"
    sameHead={<tr><th scope="col">交易所 · 油品</th><th scope="col">XAU 买一 / 卖一</th><th scope="col">油 买一 / 卖一</th><th scope="col">金油比<small>中间价</small></th><th scope="col">卖出比值<small>空 XAU · 多油</small></th><th scope="col">买入比值<small>多 XAU · 空油</small></th></tr>}
    renderSameRows={(market, { book, quote, cell }) => market.sameExchange.map(row => <tr key={`${row.venue}:${row.oilSymbol}`}>
      <th scope="row">{venueName(row.venue)} · {name(row.oilSymbol)}</th>
      <td data-label="XAU 买一 / 卖一">{quote(book(row.venue, 'XAUUSDT'))}</td>
      <td data-label={`${name(row.oilSymbol)} 买一 / 卖一`}>{quote(book(row.venue, row.oilSymbol))}</td>
      {cell('金油比', ratioText(row.ratio), row.receivedAt)}{cell('卖出比值', ratioText(row.sell), row.receivedAt)}{cell('买入比值', ratioText(row.buy), row.receivedAt)}
    </tr>)}
    crossSuffix="XAU（USDT）" symbolName={name}
  />;
}

function OrderForm({ state, onAccepted }: { state: GoldOilState; onAccepted: (job: OilJob) => void }) {
  const order = useDualLegOrder<GoldOilForm, GoldOilPreview>({
    accounts: state.accounts,
    defaultForm: DEFAULT_GOLDOIL_FORM,
    normalize: (current, patch, next) => {
      if (patch.action && patch.action !== current.action) next.sizing = patch.action === 'open' ? 'notional' : 'quantity';
      if (LEG_FIELDS.some(key => key in patch && patch[key] !== current[key])) { next.leadQuantity = ''; next.hedgeQuantity = ''; }
    },
    buildIntent: goldOilFormToIntent,
    slot: 'goldoil-confirm',
    twoLegLabel: '金油双腿确认',
    twoLegConfirmText: current => {
      const sizes = current.legs.map(leg => `${name(leg.symbol)} ${leg.quantity}`).join('、');
      return `实盘执行：${describeGoldOilIntent(current.intent)}，${sizes}，名义金额约 ${current.notional} USDT，${Math.round(current.intent.timeoutMs / 1000)} 秒内完成。确定发送到交易所？`;
    },
    onAccepted,
  });
  const { venues, form, preview, message, setMessage, busy, unanswered, advanced, setAdvanced, swapNote, reviewRef, update, set, runPreview, runConfirm, leave, same, crossed, action } = order;

  function fillHeld(): void {
    const held = closeQuantities(form, state.positions.accounts, state.goldoilHeld);
    if ('error' in held) { setMessage({ tone: 'err', text: held.error }); return; }
    const { left, ...quantities } = held;
    update(quantities);
    setMessage({ tone: 'muted', text: `已按持仓填入：首腿 ${held.leadQuantity || '未填'}、对冲腿 ${held.hedgeQuantity || '未填'}（持仓 ${clock(state.positions.readAt)} 读取，不超过金油任务累计持有）${left.length ? `；${left.join('；')}` : ''}；预览前请核对` });
  }

  const oilName = name(form.oilSymbol);
  const perLeg = preview?.intent.legs[0].notional;
  const previewNode = preview ? <TwoLegPreviewCard
    preview={preview} title={describeGoldOilIntent(preview.intent)} size={['每腿下单方式', perLeg ? `等金额 ${perLeg} USDT` : '按各腿数量']}
    legName={name} quantityNote={leg => `${leg.symbol} · 步长 ${leg.instrument.quantityStep}`} batchSuffix="，对冲腿每批按计划比例"
    help={GOLDOIL_PREVIEW_HELP} idPrefix="goldoil" busy={busy} unknown={unanswered === preview.id}
    onConfirm={() => void runConfirm(preview)} onEdit={() => void leave()}
  /> : null;
  return <DualLegOrderFormShell
    idPrefix="goldoil" formLabel="金油组合交易参数" emptyText="没有配置执行账户，不能下单。"
    hasVenues={venues.length > 0} previewNode={previewNode} hasPreview={!!preview} busy={busy}
    message={message} action={action} reviewRef={reviewRef} onSubmit={() => void runPreview()} onLeave={() => void leave()}
  >
    <DualLegPresets idPrefix="goldoil" preset={form.preset} venues={venues} sameLabel="同所金油比" sameSub="单所 · XAU 对 CL 或 BZ · 两腿同一账户" crossLabel="跨所 XAU" crossDetail="XAUUSDT" onChange={next => { if (next !== 'four-leg') set('preset', next); }} />
    <DualLegVenueRow
      idPrefix="goldoil" form={form} venues={venues} four={false} same={same} crossed={crossed} swapNote={swapNote} onUpdate={update}
      extraNote={same && form.lead === 'oil' ? <p className="trading-footnote" id="goldoilLeadNote">油腿在前时，XAU 对冲按比例向下取整，最多留一个 XAU 步长未对冲（Bybit 0.01 XAU、Binance 0.001 XAU）；建议 XAU 作首腿。</p> : null}
    >
      {same ? <>
        <Choice label="油品" id="goldoilOilSymbol" value={form.oilSymbol} options={[['CLUSDT', 'CL（WTI）'], ['BZUSDT', 'BZ（布伦特）']]} onChange={next => set('oilSymbol', next)} />
        <Choice label="首腿合约" id="goldoilLead" value={form.lead} options={[['gold', 'XAU 先下'], ['oil', `${oilName} 先下`]]} onChange={next => set('lead', next)} />
      </> : null}
    </DualLegVenueRow>
    <DualLegDirectionChoice
      idPrefix="goldoil" action={form.action} sides={['long', 'short']} four={false} same={same} venue={form.venue} hedgeVenue={form.hedgeVenue}
      spreadWord="金油比" primarySymbol="XAUUSDT" defaultSymbol="XAUUSDT" legName={name}
      selected={same ? form.ratio : form.leadSide}
      onSelect={side => set(same ? 'ratio' : 'leadSide', side)}
      legsFor={side => draftGoldOilLegs(same ? { ...form, ratio: side } : { ...form, leadSide: side })}
    />
    <NotionalSizingRow
      idPrefix="goldoil" action={form.action} four={false} sizing={form.sizing} notional={form.notional}
      onSizing={next => set('sizing', next)} onNotional={value => set('notional', value)} onFillHeld={fillHeld}
      notionalHelp="每腿按预览盘口中间价折算相同 USDT 名义金额，向下取整到下单步长；实际各腿数量以预览为准。"
      quantityHelp="两腿各填合约数量，可以不等（按实际持仓）；对冲腿按两腿数量比例跟上首腿成交。按持仓填入取账户持仓与金油任务累计持有的较小值，账户另有的仓位（如原油页开的油腿）不填入。改动交易所、合约、方向或动作后数量会清空，需重新填写。"
    />
    <TwoLegInputs
      legs={draftGoldOilLegs(form)} defaultSymbol="XAUUSDT" form={form} onUpdate={update} legName={name} idPrefix="goldoil" hedgeAmountText="按两腿计划比例"
      quantity={form.sizing === 'quantity' ? { lead: form.leadQuantity, hedge: form.hedgeQuantity, onLead: value => set('leadQuantity', value), onHedge: value => set('hedgeQuantity', value) } : undefined}
    />
    <ExecutionAdvanced idPrefix="goldoil" open={advanced} onToggle={setAdvanced} form={form} onUpdate={update} help={PROPORTIONAL_ADVANCED_HELP} />
  </DualLegOrderFormShell>;
}

export function GoldOilPage({ onExpired }: { onExpired: () => void }) {
  return <DualLegTradingPage<GoldOilState, GoldOilMarket>
    onExpired={onExpired} statePath={GOLDOIL_STATE_PATH} marketPath="/api/goldoil/market" idPrefix="goldoil"
    pageClassName="trading-page oil-page" pageTitle="金油双腿交易" pageSubtitle="XAU 与原油实时比价、持仓与组合执行"
    emptyTitle="本服务没有配置金油执行" emptyDetail="金油与原油共用执行账户：在「设置」页「从工作台导入」勾选原油执行账户（或在 config.json 写入 oil）后重启服务。"
    errorTitle="读取金油状态失败" executionTitle="金油组合交易"
    executionSubtitle="同所 XAU 对 CL 或 BZ 等金额 · 跨所 XAU · 首腿市价或追价，成交后对冲腿按比例市价或本地追价跟上"
    positionsKind={POSITIONS}
    renderMarket={market => <MarketPanel live={market} />}
    renderOrderForm={(state, accepted) => <OrderForm state={state} onAccepted={accepted} />}
  />;
}
