import { Activity, ArrowLeftRight, ChevronDown, CircleAlert, KeyRound, RefreshCw } from 'lucide-react';
import { focusSpreadSection, SpreadMark, SpreadVenue } from '../SpreadDesk.tsx';
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { VENUES, VENUE_NAMES, type Venue } from '../../../src/contracts.ts';
import { add, sub } from '../../../src/decimal.ts';
import { NATIVE_PORTFOLIO_READ_MS, meetsThreshold, spreadPercent, type NativePair, type NativeTicket } from '../../../src/native-contracts.ts';
import { distanceText, nativeRiskText } from '../../../src/dual-leg/margin-risk.ts';
import type { NativeSpreadDetails as DetailsView } from '../../../src/native-spread/details.ts';
import type { NativeAccountPortfolioView, NativePortfolioView, NativeSpreadPositionPair, NativeUnmatchedPosition } from '../../../src/dual-leg/native-portfolio.ts';
import { NATIVE_BASES, NATIVE_SYMBOLS, isNativeSymbol, nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { loginStorage, tradeSessionReady } from '../shared/trade-session.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Choice, JobsSection } from '../dual-leg/trading-shared.tsx';
import '../dual-leg/trading.css';
import './native-spread.css';
import './native-desk.css';
import { nativeJobState, type OilJob } from '../dual-leg/oil-types.ts';
import { errorText, type OrderConfirmMessage } from '../dual-leg/order-confirm.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { readTradeRequest, tradeAcceptanceText, tradeRejectionText, TradeRequestRejected, tradeRequests } from '../shared/trade-request-client.ts';
import { confirmPendingStop } from '../dual-leg/order-confirm.ts';
import { StatePanel } from '../StateViews.tsx';
import { startCoarseClock, useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { PREVIEW_EXPIRED_TITLE, previewCountdown } from '../dual-leg/dual-leg-form-shared.ts';
import {
  advanceNativePortfolio, advanceServerNow, balanceCurrencyLabel, checkNativePreview, emptyLadder, formatNativeMoney, formatNativePercent, formatNativePrice, formatNativeQty, hasOkxMarginMismatch, makeNativeTicket,
  nativeAdlWaitReason, nativeAssetClassLabel, nativeConfirmedRefusalDetail, nativeFundingSummary, nativeMakerLeadIsShort, nativeMarginModeLabel, nativeReadState, nativeLegLive, nativeCloseIssue, nativeClosePortions, exitNativeIncrease, prefillNativeClose, prefillNativeIncrease, resetNativeRepeat, setNativeTimed, supportsFirstLegMaker, VENUE_SETTLE, type NativeForm, type NativeFundingDraft, type NativeSlotState,
} from './native-spread-form.ts';
import { peekFundingDraft, releaseFundingDraft } from '../funding-arb/funding-arb-portfolio-draft.ts';
import { nativePairSupported } from '../../../src/live/pepe-units.ts';
import { nativeSpreadHref } from '../native-pair-route.ts';
import { NativeTabContext, type NativeTab } from './native-tab-draft.ts';
import { readAccessDenied } from '../live-resource.ts';
import { isNativeCommand, nativeAcceptedId, nativeCommandStore, nativePreview, type NativeCommand, type NativePreview } from './native-spread-requests.ts';
import { copyRule } from './rule-copy.ts';
import { PauseRules, RuleMaintenance } from './NativeRuleControls.tsx';
import { NativeHistoryProvider, NativeQuantiles } from './NativeSpreadChart.tsx';
import { OrderPreset } from '../shared/OrderPreset.tsx';
import { NativeSpreadDetails } from './NativeSpreadDetails.tsx';
import { focusNativeTicket, NativeWorkspace, NativeWorkspaceNav, positionsSynced, singleRowKey, useNativeScreen } from './NativeWorkbench.tsx';
import { useDeskSelection } from '../arbitrage/selection.ts';
import { NativeSymbolInput } from './NativeSymbolInput.tsx';
import { NativeSingleOrder } from './NativeSingleOrder.tsx';
import { pairBalance, singleIssue, type SingleDraft } from './single-order-form.ts';
import { NativeCostPanel, NativeMakerHint } from './NativeCostPanel.tsx';
import { nativeAmountIssue, nativeOpenAmount } from './native-amount.ts';
import { ladderLines, NativeLadderEditor, NativeLadderSummary } from './NativeLadder.tsx';
import { newRequestId, RequestIds } from '../shared/request-ids.ts';
import { tradeRequestIdForDomain } from '../../../src/trade-request.ts';
import { HistoryWindow, IncreaseRates, PairRateCells, useNativePairRates, type PairRates } from './NativePairRates.tsx';

const phases = { waiting: '等待开仓', holding: '等待平仓', working: '委托执行中', review: '需人工核对', ended: '已结束' };
const modes = { open: '手动开仓', close: '手动平仓', auto: '自动开平仓' };
const timedModes = { open: '分时开仓', close: '分时平仓' };
const timedName = (ticket: NativeTicket) => ticket.increase ? '分时加仓' : timedModes[ticket.action];
const openStrategies = [['immediate', '即时'], ['sustained-30s', '持续 30 秒']] as const;
const READ_STATUS_TEXT: Record<NativeSlotState, string> = { live: '实时', stale: '已过期', loading: '读取中', error: '读取失败' };
const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const pct = (value: string) => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 }) + '%';
const polarity = (value: string | null | undefined) => !value || !/[1-9]/.test(value) ? undefined : value.startsWith('-') ? 'trading-negative' : 'trading-positive';
const moneyWithCurrency = (value: string | null | undefined, currency: string | null | undefined, signed = false) => {
  const formatted = formatNativeMoney(value, signed);
  return formatted === '—' || !currency ? formatted : `${formatted} ${currency}`;
};
interface RuleView {
  revision?: number;
  paused?: 'all' | 'open';
  closeOnly?: boolean;
  nextAt?: number;
  fundingExitStreak?: { count: number; lastPeriodKey: string | null };
  fundingSwitch?: { longVenue: string; shortVenue: string; gapPct: number; note: string; at: number } | null;
  id: string; ticket: NativeTicket; phase: keyof typeof phases; held: string; completed: number; stopping: boolean; note: string;
  positionVerified: boolean; jobId: string | null; observation: { percent: string; at: number; action: 'open' | 'close' } | null;
}
function ruleStatus(rule: RuleView) {
  return rule.paused === 'all' ? '已暂停' : rule.paused === 'open' ? '开仓已暂停'
    : rule.ticket.automation?.ladder && rule.phase === 'holding' ? '持仓中' : phases[rule.phase];
}
interface AdlAttemptView {
  attempt: number;
  tier: 1 | 2 | 3;
  clientOrderId: string;
  quantity: string;
  limitPrice: string;
  filledQuantity: string;
  state: string;
  note: string | null;
}
interface AdlIncidentView {
  id: string;
  symbol: string;
  shortVenue: Venue;
  shortAccountMasked: string;
  longVenue: Venue;
  longAccountMasked: string;
  triggerSide?: 'long' | 'short';
  previousLongQuantity?: string;
  confirmedLongQuantity?: string;
  previousShortQuantity: string;
  confirmedShortQuantity: string;
  targetReduceQuantity: string;
  reducedQuantity: string;
  remainingQuantity: string;
  sendAttempts: number;
  maxSendAttempts: number;
  status: 'reducing' | 'awaiting_reconcile' | 'completed' | 'manual_review';
  freezeExempt: boolean;
  attempts: AdlAttemptView[];
  reason: string;
  acknowledgedAt: number | null;
  updatedAt: number;
}
interface AdlGuardView {
  enabled: boolean;
  pendingReviewCount: number;
  incidents: AdlIncidentView[];
}
interface Desk {
  venues: Venue[];
  transport: 'simulated' | 'live';
  error: string | null;
  rules: RuleView[];
  jobs: OilJob[];
  portfolio?: NativePortfolioView;
  adl?: AdlGuardView;
}
interface SymbolCatalog { symbols: string[]; core: string[]; source: string }

function ReadBadge({ state }: { state: NativeSlotState }) {
  return <span className={`trading-status ${state}`}><i aria-hidden="true" />{READ_STATUS_TEXT[state]}</span>;
}

function AdlWaitTag({ reason }: { reason: string }) {
  const id = useId();
  const tip = useRef<HTMLSpanElement>(null);
  const show = () => tip.current?.showPopover?.();
  const hide = () => tip.current?.hidePopover?.();
  return <span className="native-adl-help"
    onPointerEnter={event => { if (event.pointerType !== 'touch') show(); }}
    onPointerLeave={event => { if (event.pointerType !== 'touch' && !event.currentTarget.querySelector(':focus-visible')) hide(); }}>
    <button type="button" className="native-tag" aria-describedby={id}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) show(); }}
      onClick={show} onBlur={hide}>ADL 待核仓</button>
    <span ref={tip} id={id} className="native-adl-tip" role="tooltip" popover="auto">{reason}</span>
  </span>;
}

function baseOfSymbol(symbol: string): string {
  const normalized = normalizeNativeSymbol(symbol);
  if (normalized) return nativeBaseOf(normalized)!;
  return symbol.trim().toUpperCase().replace(/USDT$/, '') || 'BTC';
}

function defaultForm(pair: NativePair | null, venues: Venue[]): NativeForm {
  const longVenue = pair?.longVenue ?? venues[0] ?? 'binance';
  return {
    symbol: pair?.symbol ?? 'BTCUSDT', longVenue,
    shortVenue: pair?.shortVenue ?? venues[1] ?? (longVenue === 'bybit' ? 'binance' : 'bybit'),
    mode: 'open', quantity: '', slippage: '10', open: '', close: '', budget: '', rounds: '1',
  };
}

type TicketDraft =
  | { opening: true; funding: NativeForm | undefined; resume: boolean }
  | { opening: false; tab: NativeTab | null; scope: string; form: NativeForm };

function useTicketDraft(pair: NativePair | null, desk: Desk | null, error: Error | null) {
  const tab = useContext(NativeTabContext);
  const [draft, setDraft] = useState<TicketDraft>(() => ({
    opening: true, funding: peekFundingDraft(pair)?.form, resume: !pair || tab?.resumeHref === nativeSpreadHref(pair),
  }));
  useLayoutEffect(releaseFundingDraft, []);
  // Account labels are masked. This detects visible changes only. Editing an account also
  // clears the draft explicitly, and every order still needs a new server preview.
  const scope = desk && JSON.stringify([desk.transport,
    desk.portfolio?.accounts.map(a => [a.venue, a.accountId, a.accountMode]).sort()]);
  const form = !draft.opening && draft.scope === scope && draft.tab === tab ? draft.form : null;
  useLayoutEffect(() => {
    if (tab) {
      tab.resumeHref = null;
      if (draft.opening && (!draft.resume || draft.funding)) tab.draft = null;
    }
    if (readAccessDenied(error)) {
      if (tab) tab.draft = null;
      if (!draft.opening || draft.funding || draft.resume) setDraft({ opening: true, funding: undefined, resume: false });
      return;
    }
    if (!desk || !scope) return;
    if (!form) {
      const saved = draft.opening && draft.resume ? tab?.draft : null;
      const preset = draft.opening ? draft.funding : undefined;
      setDraft({ opening: false, tab, scope, form: preset ?? (saved?.scope === scope ? saved.form : defaultForm(pair, desk.venues)) });
    }
  }, [desk, draft, error, form, pair, scope, tab]);
  // Sync committed edits, never an unmount cleanup that could resurrect a closed tab.
  useLayoutEffect(() => {
    if (tab && form && scope) tab.draft = { form, scope };
  }, [tab, form, scope]);

  const setForm: Dispatch<SetStateAction<NativeForm>> = useCallback(update => {
    setDraft(prev => prev.opening ? prev : { ...prev, form: typeof update === 'function' ? update(prev.form) : update });
  }, []);
  return [form, setForm] as const;
}

function protectionText(plan: NativePreview) {
  const tif = plan.legs[0].tif;
  const fok = tif === 'fok';
  const maker = tif === 'gtx' || Boolean(plan.intent.native.firstLegMaker);
  const pair = plan.legs.map(leg => leg.venue);
  const lighter = (venue: string) => venue === 'lighter' || venue === 'rh-lighter';
  const makerName = pair[0] === 'hyperliquid' || pair[0] === 'hl-xyz' ? 'Alo 被动只挂单' : 'Post-Only 被动只挂单';
  const order = maker
    ? `首腿（${VENUE_NAMES[pair[0]!]}）以 ${makerName} 挂在己方最优价，撤单后按原单号核查实成量，仅对已证实的新增净成交差额发对冲单。`
    : fok ? '首腿以 FOK 限价下单，不能立即全部成交就整笔取消。'
    : lighter(pair[0]!) ? '首腿使用带滑点保护的 IOC 市价单。'
    : pair[0] === 'variational' ? '首腿使用带保护价的 IOC 询价。' : '首腿以 IOC 限价下单，未立即成交的余量取消。';
  const risk = fok ? '' : '部分成交不足对冲所下单门槛时会保留敞口，需人工处理。';
  const hedge = pair[1] === 'hyperliquid' || pair[1] === 'hl-xyz' ? 'IOC 限价'
    : lighter(pair[1]!) ? '带滑点保护的 0bp IOC'
    : pair[1] === 'variational' ? 'OLP RFQ IOC' : '市价';
  const depth = plan.legs[0].tif && !maker && pair.includes('binance') && pair.includes('bybit') ? '发单前按整批数量核对两所深度。' : '';
  const leverage = plan.intent.native.action === 'open' && pair.includes('binance')
    ? '实盘开仓时若 Binance 持仓限额不足，将自动降低该合约杠杆并核实后继续。保证金占用可能增加，结束后保留新倍数。' : '';
  return order + depth + '按实际成交量以' + hedge + '对冲，对冲成交价可能越过预览界限。' + leverage + risk;
}

function orderText(ticket: NativeTicket) {
  const rule = ticket.automation;
  const base = baseOfSymbol(ticket.symbol);
  const cross = VENUE_SETTLE[ticket.longVenue] !== VENUE_SETTLE[ticket.shortVenue];
  const hold = rule?.openStrategy === 'sustained-30s' ? ' 且持续 30 秒' : '';
  const makerLeadVenue = ticket.firstLegMaker ? (nativeMakerLeadIsShort(ticket) ? ticket.shortVenue : ticket.longVenue) : null;
  const makerLine = makerLeadVenue
    ? `首腿 ${VENUE_NAMES[makerLeadVenue]} ${makerLeadVenue === 'hyperliquid' || makerLeadVenue === 'hl-xyz' ? 'Alo' : 'Post-Only'} 挂单，${VENUE_NAMES[makerLeadVenue === ticket.longVenue ? ticket.shortVenue : ticket.longVenue]} 按已确认成交量对冲。\n`
    : '';
  const emergencyLine = ticket.emergencyClose ? '紧急减险平仓：豁免每小时整点后前 4 分钟的主动平仓冻结。\n' : '';
  if (ticket.increase && !rule?.timed) {
    const { held } = ticket.increase;
    return `${ticket.symbol} · ${VENUE_NAMES[ticket.longVenue]} 多 / ${VENUE_NAMES[ticket.shortVenue]} 空。\n`
      + `每腿原有 ${held} ${base}，本次新增 ${ticket.quantity} ${base}，全部成交后每腿 ${add(held, ticket.quantity)} ${base}。\n`
      + makerLine + (cross ? '两腿结算币不同，未折算汇率。' : '');
  }
  if (rule?.timed) {
    const { totalQuantity, maxQuantity, intervalSec, spreadPercent, maxLegUsdt } = rule.timed;
    const open = ticket.action === 'open';
    return [
      `${timedName(ticket)} · ${ticket.symbol} · ${VENUE_NAMES[ticket.longVenue]}（${VENUE_SETTLE[ticket.longVenue]}）多 / ${VENUE_NAMES[ticket.shortVenue]}（${VENUE_SETTLE[ticket.shortVenue]}）空。${cross ? '两腿结算币不同，未折算汇率。' : ''}`,
      (ticket.increase ? `每腿原有 ${ticket.increase.held} ${base}，计划新增 ${totalQuantity} ${base}，全部成交后每腿 ${add(ticket.increase.held, totalQuantity)} ${base}。` : `每腿共 ${totalQuantity} ${base}，`)
        + `每批最多 ${maxQuantity} ${base}，首批预估 ${ticket.quantity} ${base}。每批结清后至少间隔 ${intervalSec} 秒。`,
      ...(makerLine ? [makerLine.trim()] : []),
      `每批须满足毛价差 ${open ? '≥' : '≤'} ${spreadPercent}%，价格保护 ${ticket.slippageBps} bp。未达标时持续等待，达标后从剩余数量继续。`,
      open ? `按本计划累计数量和最新报价核对每腿开仓额度 ${maxLegUsdt} U，对冲可能超额。开完即结束，不自动平仓。`
        : '两腿只减仓，平完计划数量即结束。',
    ].join('\n');
  }
  if (rule?.ladder) {
    const ladder = rule.ladder;
    return [
      `${VENUE_NAMES[ticket.longVenue]}（${VENUE_SETTLE[ticket.longVenue]}）多 / ${VENUE_NAMES[ticket.shortVenue]}（${VENUE_SETTLE[ticket.shortVenue]}）空，${base} 金额梯度。${cross ? '两腿结算币不同，未折算汇率。' : ''}`,
      ...ladderLines(ladder, base),
      `每腿单笔开仓 ${ladder.minOrderUsdt}–${ladder.maxOrderUsdt} U，${hold ? '价差持续 30 秒达标才加仓' : '达标即时加仓'}。${ladder.repeat ? '持续循环，直至只平不开或停止' : `最多 ${rule.rounds} 轮`}。`,
      '清零才计一轮，轮内可反复加减。减仓按预览换算的数量分批。开仓前按最新价格复核累计额度，实际对冲金额可能超出预估。',
    ].join('\n');
  }
  return `${VENUE_NAMES[ticket.longVenue]}（${VENUE_SETTLE[ticket.longVenue]}）多 / ${VENUE_NAMES[ticket.shortVenue]}（${VENUE_SETTLE[ticket.shortVenue]}）空，每腿 ${ticket.quantity} ${base}。\n`
    + makerLine
    + emergencyLine
    + (cross ? `提示：两腿分别为 ${VENUE_SETTLE[ticket.longVenue]} 与 ${VENUE_SETTLE[ticket.shortVenue]} 结算。\n` : '')
    + (rule ? `${nativeFundingSummary(rule)}，最多 ${rule.rounds} 轮。发出首腿前按两所报价核对每腿开仓上限 ${rule.maxLegUsdt} U。首腿成交后的市价对冲可能超过此额度。` : ticket.action === 'open' ? '两腿开仓。' : '两腿只减仓。');
}

function TimedProgress({ rule, base }: { rule: RuleView; base: string }) {
  const timed = rule.ticket.automation?.timed;
  if (!timed) return null;
  const open = rule.ticket.action === 'open';
  const other = sub(timed.totalQuantity, rule.held);
  const [filled, remaining] = open ? [rule.held, other] : [other, rule.held];
  return <>
    {rule.ticket.increase && <p>每腿原有 {rule.ticket.increase.held} {base} · 加完后目标 {add(rule.ticket.increase.held, timed.totalQuantity)} {base}</p>}
    {rule.ticket.firstLegMaker && <p>首腿挂单 {VENUE_NAMES[nativeMakerLeadIsShort(rule.ticket) ? rule.ticket.shortVenue : rule.ticket.longVenue]} · 按实际成交量对冲</p>}
    <p className="ns-progress-line">每腿已{rule.ticket.increase ? '加' : open ? '开' : '平'} <strong>{filled} / {timed.totalQuantity} {base}</strong> · 剩余 {remaining} {base} · 已成交 {rule.completed} 批{!rule.positionVerified && ' · 实际持仓待核对'}</p>
    <p>毛价差 {open ? '≥' : '≤'} {timed.spreadPercent}% · 每批最多 {timed.maxQuantity} {base} · 最短间隔 {timed.intervalSec} 秒 · 价格保护 {rule.ticket.slippageBps} bp{open && ` · 本计划每腿开仓额度 ${timed.maxLegUsdt} U`}</p>
    {rule.nextAt !== undefined && rule.nextAt > Date.now() && !rule.stopping && (rule.phase === 'waiting' || rule.phase === 'holding') &&
      <p>下批最早 {new Date(rule.nextAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} 北京时间</p>}
  </>;
}

const OverviewStrip = memo(function OverviewStrip({ portfolio, stale }: { portfolio: NativePortfolioView; stale: boolean }) {
  const { summary, accounts } = portfolio;
  const balanceLive = summary.balanceComplete && accounts.every(account =>
    nativeReadState(account.balance, stale, portfolio.now, 2 * portfolio.readEveryMs + portfolio.timeoutMs) === 'live');
  const positionsLive = positionsSynced(portfolio, stale);
  const currencySummary = summary.byCurrency.map(item =>
    `${balanceCurrencyLabel(item.currency)} 权益 ${formatNativeMoney(item.equity)}${item.available !== null ? ` · 可用 ${formatNativeMoney(item.available)}` : ''}`
  ).join(' / ');
  return <section className="native-overview" aria-label="账户与持仓概览">
      <div className="native-summary-grid">
        <div className="native-summary-card">
          <span>已绑定执行账户</span>
          <strong>{summary.configuredAccounts} 个</strong>
          <small>{currencySummary || '等待首次读取账户余额'}{summary.byCurrency.length > 0 && !balanceLive ? '（部分未同步）' : ''}</small>
        </div>
        <div className="native-summary-card">
          <span>持仓名义汇总（分币种）</span>
          {summary.byPositionCurrency.length ? <strong className="native-currency-stack">
            {summary.byPositionCurrency.map(item => <span key={item.currency}>
              {moneyWithCurrency(item.notional, item.currency)}
            </span>)}
          </strong> : <strong>{positionsLive ? '0' : '—'}</strong>}
          <small>{positionsLive ? '全部加密与股票/ETF 永续合计' : '部分账户持仓未同步，可能不完整'}</small>
        </div>
        <div className="native-summary-card">
          <span>持仓未实现盈亏（分币种）</span>
          {summary.byPositionCurrency.length ? <strong className="native-currency-stack">
            {summary.byPositionCurrency.map(item => <span key={item.currency} className={polarity(item.unrealizedPnl)}>
              {moneyWithCurrency(item.unrealizedPnl, item.currency, true)}
            </span>)}
          </strong> : <strong>{positionsLive ? '0' : '—'}</strong>}
          <small>{summary.legCount} 条永续持仓腿（不含原油/金油）</small>
        </div>
        <div className="native-summary-card">
          <span>跨所配对与敞口</span>
          <strong>{summary.pairCount} 组配对 / {summary.unmatchedCount} 条单腿</strong>
          <small>{positionsLive ? '已核对双边实时持仓' : '等待全部执行账户同步'}{summary.manualCount ? ` · 另有 ${summary.manualCount} 条已标记手动` : ''}</small>
        </div>
      </div>
  </section>;
});

const AssetsPanel = memo(function AssetsPanel({ portfolio, stale, now }: { portfolio: NativePortfolioView; stale: boolean; now: number }) {
  const maxAgeMs = 2 * portfolio.readEveryMs + portfolio.timeoutMs;
  const { accounts } = portfolio;
  return <section className="trading-panel native-portfolio-panel" id="native-assets" tabIndex={-1} aria-labelledby="native-assets-title">
    <header className="trading-panel-heading">
      <div>
        <h2 id="native-assets-title">执行账户资产</h2>
        <p>全部执行账户 · 每 {Math.round(portfolio.readEveryMs / 1000)} 秒同步 · 按原计价币种展示，不跨币种合并</p>
      </div>
      {portfolio.readAt ? <span className="execution-badge">最近同步 {time(portfolio.readAt)} 北京时间</span> : null}
    </header>
    {accounts.length ? <>
      <OverviewStrip portfolio={portfolio} stale={stale} />
      <div className="trading-position-scroll">
        <table className="trading-position-table native-table-wide" aria-label="执行账户资产明细">
          <thead>
            <tr>
              <th scope="col">交易所 / 账户</th>
              <th scope="col">账户总权益<small>原计价币种</small></th>
              <th scope="col">可用余额 / 保证金</th>
              <th scope="col">分币资产 / 浮盈亏</th>
              <th scope="col">保证金占用<small>初始 / 维持</small></th>
              <th scope="col">读取时间 / 状态<small>北京时间</small></th>
            </tr>
          </thead>
          <tbody>{accounts.map(account => {
            const read = nativeReadState(account.balance, stale, now, maxAgeMs);
            const bal = account.balance.data;
            const availableText = bal
              ? bal.available !== null
                ? `${formatNativeMoney(bal.available)} ${bal.currency}`
                : bal.usdt?.available != null
                  ? `${formatNativeMoney(bal.usdt.available)} USDT`
                  : '—'
              : '—';
            const availableNote = bal && bal.available === null
              ? bal.usdt?.available != null ? 'USDT 可用（非账户全币种）' : account.venue === 'variational' ? 'Omni 接口未单列可用余额' : null
              : null;
            return <tr key={`${account.venue}:${account.accountId}`}>
              <th scope="row" className="trading-leg-name">
                <strong className="ns-venue-name"><SpreadVenue venue={account.venue} name={VENUE_NAMES[account.venue]} />{VENUE_NAMES[account.venue]}</strong>
                <span>{account.accountId} · {nativeMarginModeLabel(account.accountMode)}</span>
                <ReadBadge state={read} />
              </th>
              <td data-label="账户总权益">
                <div className="native-cell-stack">
                  <span>{bal ? `${formatNativeMoney(bal.equity)} ${bal.currency}` : '—'}</span>
                  {bal && account.venue === 'variational' ? <small>Omni 净权益（含未实现盈亏）</small> : null}
                </div>
              </td>
              <td data-label="可用余额 / 保证金">
                <div className="native-cell-stack">
                  <span>{availableText}</span>
                  {availableNote ? <small>{availableNote}</small> : null}
                </div>
              </td>
              <td data-label="分币资产 / 浮盈亏">
                {bal?.usdt ? <div className="native-cell-stack">
                  <span>USDT 权益 {formatNativeMoney(bal.usdt.equity)} / 钱包 {formatNativeMoney(bal.usdt.walletBalance)}</span>
                  <small className={polarity(bal.usdt.unrealizedPnl)}>USDT 浮盈亏 {moneyWithCurrency(bal.usdt.unrealizedPnl, 'USDT', true)}</small>
                </div> : bal ? <div className="native-cell-stack">
                  <span>{bal.walletBalance !== null ? `钱包 ${formatNativeMoney(bal.walletBalance)} ${bal.currency}` : `${bal.currency} 单币账户`}</span>
                  <small className={polarity(bal.unrealizedPnl)}>浮盈亏 {moneyWithCurrency(bal.unrealizedPnl, bal.currency, true)}</small>
                </div> : '—'}
              </td>
              <td data-label="保证金占用">
                <div className="native-cell-stack">
                  <span>{bal && (bal.initialMargin !== null || bal.maintMargin !== null)
                    ? `${formatNativeMoney(bal.initialMargin)} / ${formatNativeMoney(bal.maintMargin)} ${bal.currency}`
                    : '—'}</span>
                  <small className="ns-margin-risk">{read === 'live' && bal ? nativeRiskText(bal) : '保证金占用率与权益缺口待核'}</small>
                </div>
              </td>
              <td data-label="读取时间 / 状态" className="native-wide-col">
                {account.balance.error
                  ? <span className="trading-warning">读取失败：{account.balance.error}{account.balance.receivedAt ? `（保留 ${time(account.balance.receivedAt)} 结果）` : ''}</span>
                  : account.balance.receivedAt ? time(account.balance.receivedAt) : '正在读取…'}
              </td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </> : <p className="trading-footnote">尚未读取执行账户。可在<a href="#/native-accounts">交易账户</a>检查绑定或从<a href="#/settings">设置</a>导入。</p>}
    <p className="trading-footnote">资产包含同账户下所有合约的共享保证金（如原油、海力士、金油及人工持仓）。OKX、Bybit 与 Binance 联合/组合保证金总权益按 USD 估值，Binance 普通单币与 Aster、Bitget、Gate 按 USDT，Variational、Hyperliquid（主盘与股票盘合计）、Hyperliquid XYZ 与 Lighter 按 USDC，Lighter RH 按 USDG，互不混加。</p>
  </section>;
});

const PositionsPanel = memo(function PositionsPanel({ portfolio, rates, stale, now, formLocked, live, onPrefill, onExpired, onRefresh, captureNative, writeDisabledReason, onBusyChange }: {
  captureNative: () => () => boolean;
  writeDisabledReason: string | undefined;
  onBusyChange?: (busy: boolean) => void;
  portfolio: NativePortfolioView; rates: PairRates; stale: boolean; now: number; formLocked: boolean; live: boolean;
  onPrefill: (pair: NativeSpreadPositionPair, action: 'increase' | 'close') => void; onExpired: () => void; onRefresh: () => Promise<unknown> | void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [single, setSingle] = useState<SingleDraft | null>(null);
  const [singleBusy, setSingleBusy] = useState(false);
  const guard = useDialogGuard();
  const latest = useRef({ portfolio, single });
  latest.current = { portfolio, single };
  const manualLock = useRef(false);
  const [manualPending, setManualPending] = useState<string | null>(null), [manualError, setManualError] = useState('');
  const panelBusy = Boolean(manualPending) || singleBusy;
  useLayoutEffect(() => { onBusyChange?.(panelBusy); }, [panelBusy, onBusyChange]);
  const setManual = async (item: NativeUnmatchedPosition, key: string, manual: boolean) => {
    const here = captureNative();
    const canReplay = () => {
      if (!guard.isAlive() || !here() || latest.current.single) return false;
      const current = latest.current.portfolio;
      const matches = current.unmatched.filter(row => singleRowKey(row) === singleRowKey(item));
      const row = matches[0];
      return matches.length === 1 && row.symbol === item.symbol && row.accountMode === item.accountMode
        && row.manual === item.manual && row.manualStale === item.manualStale && row.ruleId === item.ruleId
        && row.quantity === item.quantity && row.totalQuantity === item.totalQuantity
        && (manual ? !row.ruleId && !row.manual && current.summary.complete : row.manual || row.manualStale);
    };
    if (manualLock.current || !canReplay()) return;
    manualLock.current = true;
    setManualPending(key); setManualError('');
    try {
      await api<unknown>('/api/native-spread/manual-position', { canReplay, body: {
        venue: item.venue, accountId: item.accountId, venueSymbol: item.venueSymbol, side: item.side, marginMode: item.marginMode, manual,
      } });
      if (guard.isAlive()) await onRefresh();
    } catch (cause) {
      if (!guard.isAlive()) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setManualError(errorText(cause));
    } finally {
      manualLock.current = false;
      if (guard.isAlive()) setManualPending(null);
    }
  };
  const maxAgeMs = 2 * portfolio.readEveryMs + portfolio.timeoutMs;
  const { accounts, pairs, legs, unmatched, summary } = portfolio;
  const accountCoverage = (account: NativeAccountPortfolioView) => {
    const read = nativeReadState(account.positions, stale, now, maxAgeMs);
    return <div key={`${account.venue}:${account.accountId}`}>
      <strong className="ns-venue-name"><SpreadVenue venue={account.venue} name={VENUE_NAMES[account.venue]} />{VENUE_NAMES[account.venue]}</strong>
      <span>{account.accountId} · {nativeMarginModeLabel(account.accountMode)}</span>
      <ReadBadge state={read} />
      <span>{account.positions.receivedAt ? `最近读取 ${time(account.positions.receivedAt)}` : '尚未读取'}</span>
      {account.positions.error ? <p className="trading-warning">持仓读取失败：{account.positions.error}{account.positions.receivedAt ? '（以下为上次读取快照）' : ''}</p> : null}
    </div>;
  };
  const distance = (leg: NativeSpreadPositionPair['long'] | NativeUnmatchedPosition | NativePortfolioView['legs'][number], side: 'long' | 'short') =>
    nativeLegLive(portfolio, leg, stale) ? distanceText(leg.markPrice, leg.liquidationPrice, side) : '距强平待核';
  const pairDisplayTitle = (symbol: string, base: string, assetClass: 'crypto' | 'equity' | 'other') =>
    assetClass === 'crypto' ? symbol : base;
  const legMetaLine = (leg: { venueSymbol: string; quoteCurrency: string; marginMode: 'cross' | 'isolated' | null; accountMode: string; leverage: string | null; liquidationPrice: string | null }, compareSymbol: string) => {
    const parts: string[] = [leg.quoteCurrency];
    if (leg.venueSymbol && leg.venueSymbol !== compareSymbol) parts.push(leg.venueSymbol);
    const mode = nativeMarginModeLabel(leg.marginMode ?? leg.accountMode);
    if (mode && mode !== '—') parts.push(mode);
    if (leg.leverage) parts.push(`${formatNativeQty(leg.leverage)}×`);
    if (leg.liquidationPrice) parts.push(`强平 ${formatNativePrice(leg.liquidationPrice)}`);
    return parts.join(' · ');
  };
  return <section className="trading-panel native-positions-panel" id="native-positions" tabIndex={-1} aria-labelledby="native-positions-title">
    <header className="trading-panel-heading">
      <div>
        <h2 id="native-positions-title">相关套利仓位</h2>
        <p>符合条件的配对默认开启 ADL 双向自动平衡。盈利腿单边减仓经复核后，只减另一腿的多余仓位。交易所手动减仓也可能触发。</p>
      </div>
    </header>
    {accounts.length ? <>
      <div className="trading-funding-coverage native-coverage">
        {!summary.complete ? <p className="trading-warning"><CircleAlert size={15} aria-hidden="true" />部分交易所持仓尚未同步或读取失败，跨所配对与净敞口可能不完整，暂不能确认空仓。</p> : null}
        {accounts.map(accountCoverage)}
      </div>

      {pairs.length ? <>
        <div className="native-subsection-head">
          <div><h3>跨所配对持仓 · {pairs.length} 组</h3>
            <span>毛价差 =（空腿 − 多腿）/ 多腿 · 已实现为等名义结算费率差，空减多，正值净收 · 按 365 天年化 · 北京时间</span>
          </div>
          <HistoryWindow rates={rates} />
        </div>
        <div className="trading-position-scroll">
          <table className="trading-position-table native-table-wide native-pairs-table" aria-label="跨所套利配对仓位">
            <thead>
              <tr>
                <th scope="col">合约 / 配对数量</th>
                <th scope="col" className="native-text-col">多腿</th>
                <th scope="col" className="native-text-col">空腿</th>
                <th scope="col">毛价差<small>开仓 / 当前</small></th>
                <th scope="col">已实现资金费率<small>区间累计 / 年化</small></th>
                <th scope="col">当前资金费率差<small>年化 / 8 小时</small></th>
                <th scope="col">浮盈亏 / 配对名义<small>按结算币种</small></th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>{pairs.map(pair => {
              const unbalanced = pair.netQuantity !== '0';
              const balance = unbalanced ? pairBalance(pair, portfolio) : null;
              const okxMismatch = hasOkxMarginMismatch(pair.long.venue, pair.long.accountMode, pair.long.marginMode)
                || hasOkxMarginMismatch(pair.short.venue, pair.short.accountMode, pair.short.marginMode);
              const livePair = nativeLegLive(portfolio, pair.long, stale) && nativeLegLive(portfolio, pair.short, stale);
              const adl = livePair || pair.adlStatus === 'pending' ? pair.adlStatus : 'waiting';
              const pending = adl === 'pending';
              const disabledReason = writeDisabledReason ?? (pending ? 'ADL 自动平衡尚未结清，请先核对事件' : !pair.canCloseManually
                ? !pair.tradableNative ? '非已核对 1:1 可交易原生永续合约（如非同名股票或其它品类）仅展示持仓，暂不支持在此带入平仓'
                  : okxMismatch ? 'OKX 持仓保证金模式与账户配置不一致，请先到交易所核对'
                  : pair.ruleId ? '自动规则管理中，请先停止规则后再手动管理' : '同币同所存在运行中的自动规则或缺少账户绑定'
                : stale ? '执行状态已过期，请等待连接恢复'
                : formLocked ? '双腿委托表单正在预览或核对原请求，请先完成或返回修改' : nativeCloseIssue(portfolio, pair, stale) || undefined);
              const increaseReason = disabledReason ?? (!pair.increaseBaselineId
                ? unbalanced ? '双腿持仓不等量，请先核实敞口' : '需要持仓新鲜、归属唯一、无在途任务的等量配对'
                : undefined);
              const balanceReason = writeDisabledReason ?? (pending ? 'ADL 正在处理中，请先核对事件' : pair.ruleId ? '请先核清原单并停止自动规则'
                : single ? '请先关闭当前单腿操作' : formLocked || manualPending ? '请先完成当前操作'
                : !balance ? '请核实单腿归属和手动保留标记' : balance.row.single?.reason);
              const legCell = (side: 'long' | 'short') => {
                const leg = pair[side], meta = legMetaLine(leg, pair.symbol);
                return <div className="native-leg">
                  <span className="native-leg-head">
                    <span className={`trading-side${side === 'short' ? ' short' : ''}`}>{side === 'long' ? '多' : '空'}</span>
                    <strong className="ns-venue-name"><SpreadVenue venue={leg.venue} name={VENUE_NAMES[leg.venue]} />{VENUE_NAMES[leg.venue]}</strong>
                    <span>{formatNativeQty(leg.totalQuantity)} {pair.base}</span>
                  </span>
                  <small>均价 {formatNativePrice(leg.entryPrice)} · 标记 {formatNativePrice(leg.markPrice)}</small>
                  {meta ? <small>{meta}</small> : null}
                  <small>{leg.accountId} · {distance(leg, side)}</small>
                </div>;
              };
              return <tr key={pair.id} id={'native-pair-' + pair.id} tabIndex={-1}>
                <th scope="row" className="trading-leg-name">
                  <strong>{pairDisplayTitle(pair.symbol, pair.base, pair.assetClass)}</strong>
                  <span className={unbalanced ? 'trading-warning' : undefined}>{formatNativeQty(pair.matchedQuantity)} {pair.base}{unbalanced ? ` · 净敞口 ${formatNativeQty(pair.netQuantity)}` : ''}</span>
                  <div className="native-cell-tags">
                    {pair.assetClass !== 'crypto' ? <span className={`native-tag${pair.assetClass === 'equity' ? ' accent' : ''}`}>{nativeAssetClassLabel(pair.assetClass)}</span> : null}
                    {pair.crossSettlement ? <span className="native-tag warn">跨币结算</span> : null}
                    {pair.ruleId ? <span className="native-tag accent">自动规则 · {phases[pair.rulePhase as keyof typeof phases] ?? pair.rulePhase}</span> : null}
                    {unbalanced ? <span className="native-tag warn">两腿不等量</span> : null}
                    {adl === 'waiting' || !adl ? <AdlWaitTag reason={nativeAdlWaitReason(portfolio, pair, stale)} /> :
                      <span className={`native-tag${adl === 'monitoring' ? ' accent' : pending ? ' warn' : ''}`}>
                        {adl === 'monitoring' ? 'ADL 双向监控中' : pending ? 'ADL 处理中' : 'ADL 不可用'}
                      </span>}
                  </div>
                </th>
                <td data-label="多腿" className="native-text-col">{legCell('long')}</td>
                <td data-label="空腿" className="native-text-col">{legCell('short')}</td>
                <td data-label="毛价差（开仓 / 当前）">
                  <div className="native-cell-stack">
                    <span>开仓 {formatNativePercent(pair.entrySpreadPercent, true)}</span>
                    <span>{livePair ? '当前' : '上次'} {formatNativePercent(pair.markSpreadPercent, true)}</span>
                  </div>
                </td>
                <PairRateCells rates={rates.read(pair)} window={rates.window} />
                <td data-label="浮盈亏 / 配对名义">
                  {pair.crossSettlement ? <div className="native-cell-stack">
                    <span className={polarity(pair.long.matchedUnrealizedPnl)}>多 {moneyWithCurrency(pair.long.matchedUnrealizedPnl, pair.long.quoteCurrency, true)}</span>
                    <span className={polarity(pair.short.matchedUnrealizedPnl)}>空 {moneyWithCurrency(pair.short.matchedUnrealizedPnl, pair.short.quoteCurrency, true)}</span>
                    <small>名义 {moneyWithCurrency(pair.long.matchedNotional, pair.long.quoteCurrency)} / {moneyWithCurrency(pair.short.matchedNotional, pair.short.quoteCurrency)}</small>
                  </div> : <div className="native-cell-stack">
                    <span className={`native-strong ${polarity(pair.unrealizedPnl) ?? ''}`}>{moneyWithCurrency(pair.unrealizedPnl, pair.quoteCurrency, true)}</span>
                    <small>多 {formatNativeMoney(pair.long.matchedUnrealizedPnl, true)} · 空 {formatNativeMoney(pair.short.matchedUnrealizedPnl, true)}</small>
                    <small>名义 {moneyWithCurrency(pair.notional, pair.quoteCurrency)}</small>
                  </div>}
                </td>
                <td data-label="操作" className="native-wide-col">
                  <div className="native-pair-actions">
                    {unbalanced ? <details>
                      <summary>手动调平</summary>
                      {balanceReason || !balance ? <small className="trading-warning">{balanceReason}</small> :
                        <div className="native-pair-actions">
                          {(['reduce', 'add'] as const).map(method => {
                            const draft = { row: balance.row, method, pairId: pair.id };
                            const reason = writeDisabledReason ?? singleIssue(draft, portfolio, stale);
                            const reduce = method === 'reduce';
                            const label = reduce ? (balance.row.side === 'long' ? '减多' : '减空') : (balance.row.side === 'long' ? '补空' : '补多');
                            return <div className="native-cell-stack" key={method}>
                              <button type="button" className="button secondary" disabled={!!reason} title={reason || undefined} onClick={() => setSingle(draft)}>
                                {VENUE_NAMES[reduce ? balance.row.venue : balance.peer.venue]} {label} {formatNativeQty(balance.gap)} {pair.base}
                              </button>
                              {reason && <small>{reason}</small>}
                            </div>;
                          })}
                        </div>}
                    </details> : null}
                    <button type="button" className="button secondary" disabled={!!increaseReason} title={increaseReason} onClick={() => onPrefill(pair, 'increase')}>带入加仓</button>
                    <button type="button" className="button secondary" disabled={!!disabledReason} title={disabledReason} onClick={() => onPrefill(pair, 'close')}>带入平仓</button>
                  </div>
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </> : null}

      {unmatched.length ? <>
        <div className="native-subsection-head" id="native-unmatched" tabIndex={-1}>
          <h3>未配平单腿敞口</h3>
          <span>{summary.unmatchedCount} 条待核 · {summary.manualCount} 条已标记手动 · 待核项需确认是否手工保留或补齐对冲</span>
        </div>
        {writeDisabledReason && <p className="trading-footnote">{writeDisabledReason}，无法更改手动持仓标记。</p>}
        {manualError ? <p className="execution-message warning" role="alert">手动持仓标记失败：{manualError}</p> : null}
        <div className="trading-position-scroll">
          <table className="trading-position-table native-table-wide" aria-label="未配平单腿敞口">
            <thead>
              <tr>
                <th scope="col">交易所 / 账户</th>
                <th scope="col">合约 / 方向</th>
                <th scope="col">未配对 / 总持仓<small>标的数量</small></th>
                <th scope="col">开仓均价 / 标记价</th>
                <th scope="col">杠杆 / 强平价</th>
                <th scope="col">敞口名义<small>按结算币种</small></th>
                <th scope="col">未实现盈亏<small>按结算币种</small></th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>{unmatched.map((item, index) => {
              const modeMismatch = hasOkxMarginMismatch(item.venue, item.accountMode, item.marginMode);
              const rowKey = singleRowKey(item);
              const clearStaleDisabled = writeDisabledReason ?? (manualPending ? '正在提交上一条标记' : undefined);
              const manualDisabled = clearStaleDisabled ?? (item.ruleId ? '自动规则占用的单腿不能标记为手动持仓'
                : !item.manual && !summary.complete ? '部分账户持仓尚未同步完成，请等待完整后再标记' : undefined);
              const singleButton = (method: SingleDraft['method']) => {
                const draft = { method, row: item };
                const reason = writeDisabledReason ?? (single ? '请先关闭当前单腿操作' : formLocked || manualPending ? '请先完成当前操作'
                  : singleIssue(draft, portfolio, stale));
                return <button type="button" className="button secondary" title={reason || undefined} disabled={!!reason}
                  onClick={() => setSingle(draft)}>{method === 'add' ? '带入补齐' : '带入减仓'}</button>;
              };
              return <tr key={rowKey} id={'native-single-' + index} tabIndex={-1}>
                <th scope="row" className="trading-leg-name">
                  <strong>{VENUE_NAMES[item.venue]}</strong>
                  <span>{item.accountId} · {nativeMarginModeLabel(item.marginMode ?? item.accountMode)}{item.updatedAt ? ` · ${time(item.updatedAt)}` : ''}</span>
                </th>
                <td data-label="合约 / 方向">
                  <div className="native-cell-stack">
                    <span>
                      <strong>{pairDisplayTitle(item.symbol, item.base, item.assetClass)}</strong>{' '}
                      <span className={`trading-side${item.side === 'short' ? ' short' : ''}`}>{item.side === 'long' ? '做多' : '做空'}</span>
                    </span>
                    <div className="native-cell-tags">
                      {item.assetClass !== 'crypto' ? <span className={`native-tag${item.assetClass === 'equity' ? ' accent' : ''}`}>{nativeAssetClassLabel(item.assetClass)}</span> : null}
                      {item.venueSymbol !== pairDisplayTitle(item.symbol, item.base, item.assetClass) ? <span className="native-tag">{item.venueSymbol}</span> : null}
                      <span className="native-tag warn">{item.quoteCurrency} 结算 · 单边敞口</span>
                      {item.ruleId ? <span className="native-tag accent">规则占用</span> : null}
                      {item.manual ? <span className="native-tag accent">手动持仓</span> : null}
                      {item.manualStale ? <span className="native-tag warn">加仓后需重新确认</span> : null}
                      {modeMismatch ? <span className="native-tag warn">模式与配置（{nativeMarginModeLabel(item.accountMode)}）不一致</span> : null}
                    </div>
                  </div>
                </td>
                <td data-label="未配对 / 总持仓">
                  <div className="native-cell-stack">
                    <span>{formatNativeQty(item.quantity)} {item.base}</span>
                    {item.quantity !== item.totalQuantity ? <small>总持仓 {formatNativeQty(item.totalQuantity)} {item.base}</small> : null}
                  </div>
                </td>
                <td data-label="开仓均价 / 标记价">
                  <div className="native-cell-stack">
                    <span>{formatNativePrice(item.entryPrice)}</span>
                    <small>标记 {formatNativePrice(item.markPrice)}</small>
                  </div>
                </td>
                <td data-label="杠杆 / 强平价">
                  <div className="native-cell-stack">
                    <span>{item.leverage ? `${formatNativeQty(item.leverage)}×` : '—'}</span>
                    <small>{item.liquidationPrice ? `强平 ${formatNativePrice(item.liquidationPrice)}` : '强平 —'}</small>
                    <small>{distance(item, item.side)}</small>
                  </div>
                </td>
                <td data-label="敞口名义">{moneyWithCurrency(item.notional, item.quoteCurrency)}</td>
                <td data-label="未实现盈亏" className={polarity(item.unrealizedPnl)}>{moneyWithCurrency(item.unrealizedPnl, item.quoteCurrency, true)}</td>
                <td data-label="操作" className="native-wide-col">
                  <div className="native-cell-tags">
                    {singleButton('add')}{singleButton('reduce')}
                    <button type="button" className="button secondary" disabled={!!manualDisabled || !!single} title={single ? '请先关闭当前单腿操作' : manualDisabled}
                      onClick={() => void setManual(item, rowKey, !item.manual)}>
                      {manualPending === rowKey ? '提交中…' : item.manual ? '取消标记' : item.manualStale ? '按当前数量重新确认' : '标记为手动'}
                    </button>
                    {item.manualStale ? <button type="button" className="button secondary" disabled={!!clearStaleDisabled || !!single} title={single ? '请先关闭当前单腿操作' : clearStaleDisabled}
                      onClick={() => void setManual(item, `${rowKey}:clear`, false)}>
                      {manualPending === `${rowKey}:clear` ? '提交中…' : '取消标记'}
                    </button> : null}
                  </div>
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </> : null}

      {single && <NativeSingleOrder draft={single} portfolio={portfolio} stale={stale || formLocked || Boolean(writeDisabledReason)} live={live}
        captureNative={captureNative} onBusyChange={setSingleBusy}
        onClose={() => setSingle(null)} onRefresh={onRefresh} onExpired={onExpired} />}
      {legs.length ? <details className="native-raw-details" open={detailsOpen} onToggle={e => setDetailsOpen(e.currentTarget.open)}>
        <summary><ChevronDown size={15} aria-hidden="true" /><span>各账户持仓明细（{legs.length} 条 · OKX 张数已按合约面值换算）</span></summary>
        {detailsOpen ? <div className="trading-position-scroll">
          <table className="trading-position-table native-table-wide" aria-label="各账户持仓明细">
            <thead>
              <tr>
                <th scope="col">交易所 / 账户</th>
                <th scope="col">合约 / 方向</th>
                <th scope="col">持仓数量<small>标的数量</small></th>
                <th scope="col">开仓均价 / 标记价</th>
                <th scope="col">杠杆 / 强平价</th>
                <th scope="col">名义价值</th>
                <th scope="col">未实现盈亏</th>
                <th scope="col">交易所更新<small>北京时间</small></th>
              </tr>
            </thead>
            <tbody>{legs.map(leg => {
              const modeMismatch = hasOkxMarginMismatch(leg.venue, leg.accountMode, leg.marginMode);
              const isUnmatched = leg.unmatchedQuantity !== '0';
              const legTitle = pairDisplayTitle(leg.symbol, leg.base, leg.assetClass);
              return <tr key={`${leg.assetClass}:${leg.base}:${leg.venue}:${leg.accountId}:${leg.venueSymbol}:${leg.side}:${leg.marginMode ?? ''}`}>
                <th scope="row" className="trading-leg-name">
                  <strong>{VENUE_NAMES[leg.venue]}</strong>
                  <span>{leg.accountId} · {nativeMarginModeLabel(leg.marginMode ?? leg.accountMode)}</span>
                </th>
                <td data-label="合约 / 方向">
                  <div className="native-cell-stack">
                    <span>
                      <strong>{legTitle}</strong>{' '}
                      <span className={`trading-side${leg.side === 'short' ? ' short' : ''}`}>{leg.side === 'long' ? '做多' : '做空'}</span>
                    </span>
                    <div className="native-cell-tags">
                      <span className={`native-tag${leg.assetClass === 'equity' ? ' accent' : ''}`}>{nativeAssetClassLabel(leg.assetClass)}</span>
                      {leg.venueSymbol !== legTitle ? <span className="native-tag">{leg.venueSymbol}</span> : null}
                      <span className="native-tag">{leg.quoteCurrency}</span>
                      {isUnmatched ? <span className="native-tag warn">未配对 {formatNativeQty(leg.unmatchedQuantity)} {leg.base}</span> : null}
                      {leg.ruleId ? <span className="native-tag accent">规则占用</span> : null}
                      {modeMismatch ? <span className="native-tag warn">模式与配置（{nativeMarginModeLabel(leg.accountMode)}）不一致</span> : null}
                    </div>
                  </div>
                </td>
                <td data-label="持仓数量">
                  <div className="native-cell-stack">
                    <span>{formatNativeQty(leg.quantity)} {leg.base}</span>
                    {leg.contractSize !== '1' ? <small>{formatNativeQty(leg.contracts)} 张 × {leg.contractSize}</small> : null}
                  </div>
                </td>
                <td data-label="开仓均价 / 标记价">
                  <div className="native-cell-stack">
                    <span>{formatNativePrice(leg.entryPrice)}</span>
                    <small>标记 {formatNativePrice(leg.markPrice)}</small>
                  </div>
                </td>
                <td data-label="杠杆 / 强平价">
                  <div className="native-cell-stack">
                    <span>{leg.leverage ? `${formatNativeQty(leg.leverage)}×` : '—'}</span>
                    <small>{leg.liquidationPrice ? `强平 ${formatNativePrice(leg.liquidationPrice)}` : '强平 —'}</small>
                    <small>{distance(leg, leg.side)}</small>
                  </div>
                </td>
                <td data-label="名义价值">{moneyWithCurrency(leg.notional, leg.quoteCurrency)}</td>
                <td data-label="未实现盈亏" className={polarity(leg.unrealizedPnl)}>{moneyWithCurrency(leg.unrealizedPnl, leg.quoteCurrency, true)}</td>
                <td data-label="交易所更新">{leg.updatedAt ? time(leg.updatedAt) : '—'}</td>
              </tr>;
            })}</tbody>
          </table>
        </div> : null}
      </details> : <p className="trading-footnote">{positionsSynced(portfolio, stale) ? '当前无加密或股票/ETF 永续持仓（原油 CL/BZ 与金油 XAU 持仓请在对应专页查看）。' : '持仓未同步或已过期，暂不能确认空仓。'}</p>}
    </> : <p className="trading-footnote">没有绑定原生执行账户。</p>}
  </section>;
});

function Ticket({
  form,
  details,
  rates,
  setForm,
  availableSymbols,
  prefillNonce,
  state,
  writable,
  stale,
  writeDisabledReason,
  captureNative,
  serverClock,
  onLockChange,
  onBusyChange,
  onAccepted,
  onExpired,
}: {
  form: NativeForm;
  details: DetailsView | null;
  rates: PairRates;
  setForm: Dispatch<SetStateAction<NativeForm>>;
  availableSymbols: readonly string[];
  prefillNonce: number;
  state: Desk;
  writable: boolean;
  stale: boolean;
  writeDisabledReason: string | undefined;
  captureNative: () => () => boolean;
  serverClock: { baseNow: number | undefined; receivedAt: number | null };
  onLockChange: (locked: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onAccepted: (job: string | null) => void;
  onExpired: () => void;
}) {
  const [store] = useState(() => nativeCommandStore(location.pathname, () => loginStorage(window.sessionStorage)));
  // Draft fields stay editable while the shell is loading. The confirmation
  // slot belongs to the authenticated login and must never be read unscoped.
  const ready = tradeSessionReady();
  const loaded = useRef(ready);
  const [record, setRecord] = useState(() => ready ? store.read() : null);
  const pending = isNativeCommand(record) ? record : null;
  const [lookup, setLookup] = useState<NativeCommand | null>(() => pending);
  useLayoutEffect(() => {
    if (!ready || loaded.current) return;
    loaded.current = true;
    const saved = store.read();
    setRecord(saved);
    setLookup(isNativeCommand(saved) ? saved : null);
  }, [ready, store]);
  const [plan, setPlan] = useState<NativePreview | null>(null), [busy, setBusy] = useState(false);
  const [planClock, setPlanClock] = useState<{ baseNow: number; receivedAt: number } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [localClockNow, setLocalClockNow] = useState(() => Date.now());
  const clockRef = useRef(serverClock);
  clockRef.current = serverClock;
  const planClockRef = useRef(planClock);
  planClockRef.current = planClock;
  const calibratedNow = (localTs: number, extraClock = planClockRef.current) => {
    const fromState = advanceServerNow(clockRef.current.baseNow, clockRef.current.receivedAt, localTs);
    return extraClock ? Math.max(fromState, advanceServerNow(extraClock.baseNow, extraClock.receivedAt, localTs)) : fromState;
  };
  const readServerNow = () => calibratedNow(Date.now());
  const previewNow = calibratedNow(localClockNow, planClock);
  useEffect(() => {
    if (!plan) return undefined;
    setLocalClockNow(Date.now());
    return startCoarseClock(1_000, setLocalClockNow);
  }, [plan]);
  const [message, setMessage] = useState<OrderConfirmMessage | null>(null);
  const dialog = useDialogGuard(), sending = useRef(false), planRef = useRef(plan);
  const previewAbort = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLElement | null>(null), quantityInputRef = useRef<HTMLInputElement | null>(null);
  const deskHash = useRef(location.hash), navigation = useRef(0), appliedPrefill = useRef(0);
  const isAlive = dialog.isAlive;
  const here = useCallback((epoch: number) => isAlive() && location.hash === deskHash.current && navigation.current === epoch, [isAlive]);
  planRef.current = plan;
  const formLocked = plan !== null || pending !== null || record === 'invalid' || busy;
  const ticketBusy = confirming || lookup !== null;
  useLayoutEffect(() => { onLockChange(formLocked); }, [formLocked, onLockChange]);
  useLayoutEffect(() => { onBusyChange(ticketBusy); }, [ticketBusy, onBusyChange]);
  useEffect(() => () => { onBusyChange(false); }, [onBusyChange]);
  const wasReviewing = useRef(false);
  useLayoutEffect(() => {
    if (plan || wasReviewing.current) focusNativeTicket();
    wasReviewing.current = !!plan;
  }, [plan]);
  useEffect(() => {
    if (prefillNonce <= appliedPrefill.current || formLocked) return;
    appliedPrefill.current = prefillNonce;
    setMessage(null);
    panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    quantityInputRef.current?.focus();
  }, [prefillNonce, formLocked]);
  useEffect(() => {
    const hide = () => { navigation.current++; previewAbort.current?.abort(); };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted || !tradeSessionReady()) return;
      const saved = store.read();
      sending.current = false; setBusy(false); setConfirming(false); setPlan(null); setPlanClock(null); setMessage(null); setRecord(saved);
      setLookup(isNativeCommand(saved) ? saved : null);
    };
    window.addEventListener('pagehide', hide); window.addEventListener('pageshow', show);
    return () => {
      previewAbort.current?.abort();
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
    };
  }, [store]);
  const block = (value: boolean) => { sending.current = value; if (dialog.isAlive()) setBusy(value); };
  const validSymbol = isNativeSymbol(form.symbol);
  const base = baseOfSymbol(form.symbol);
  const selectedVenues = [...new Set<Venue>([form.longVenue, form.shortVenue])];
  const missingVenues = selectedVenues.filter(venue => !state.venues.includes(venue));
  const missingPageConfigurable = missingVenues.filter(venue => venue !== 'binance' && venue !== 'bybit');
  const missingManagedCex = missingVenues.filter(venue => venue === 'binance' || venue === 'bybit');
  const pepe = base === 'PEPE' && selectedVenues.includes('binance');
  const unsupported = !nativePairSupported(form.symbol, form.longVenue, form.shortVenue);
  const portions = form.mode === 'close' ? nativeClosePortions(form, state.portfolio ?? emptyPortfolio, details, stale || !!state.error) : null;
  const portion = form.closePortion;
  const portionChanged = !!portion && (portions?.matched !== portion.matched
    || portions?.options?.find(item => item.percent === portion.percent)?.quantity !== (form.timed?.totalQuantity ?? form.quantity));
  const portionBlocked = useRef(false);
  portionBlocked.current = !!portion && (portionChanged || stale);
  const marketNow = state.portfolio?.now ?? NaN;
  const amount = form.openAmount !== undefined ? nativeOpenAmount(form, stale ? null : details, marketNow) : null;
  const checkAmount = useRef<(preview: NativePreview) => string>(() => '');
  checkAmount.current = preview => nativeAmountIssue(form, stale || state.error || writeDisabledReason ? null : details, readServerNow(), preview);
  const canConfirm = useRef(false);
  const refusalDetailRef = useRef<{ requestId: string; detail: string } | null>(null);
  const amountIssue = plan && amount ? checkAmount.current(plan) : '';
  const unavailable = (!ready ? '正在核实交易登录' : !writable ? '原生交易暂不可用，当前只读' : '') || writeDisabledReason || state.error || (portionChanged ? '配对量或合约规格已变化，请核对后重选比例或手动输入数量。' : '') || (unsupported ? 'Binance 1000PEPE 仅支持与 OKX PEPE 配对' : '') || (missingVenues.length > 0
    ? (missingVenues.length === 1
      ? `所选方向包含 ${VENUE_NAMES[missingVenues[0]!]}，尚未绑定可用的 ${VENUE_NAMES[missingVenues[0]!]} 账户。`
      : state.venues.length < 2 ? '需要绑定两家交易所的原生执行账户。' : '所选组合有交易所尚未绑定执行账户。')
    : '');
  const clear = useCallback((command: NativeCommand | 'invalid') => {
    setPlan(null); setPlanClock(null);
    try { store.clear(command); }
    catch (cause) { setMessage({ tone: 'err', text: errorText(cause) }); return false; }
    setRecord(store.read()); return true;
  }, [store]);
  useEffect(() => {
    if (!ready || !lookup) return;
    const controller = new AbortController(), epoch = navigation.current;
    async function check(command: NativeCommand) {
      try {
        const auto = command.kind === 'auto';
        const result = await readTradeRequest('execution', auto ? 'native-start' : 'confirm', command.requestId, controller.signal);
        if (controller.signal.aborted || !here(epoch)) return;
        if (result.state === 'accepted' && result.receipt.reference.kind === (auto ? 'native-rule' : 'job')) {
          refusalDetailRef.current = null;
          const id = nativeAcceptedId(command, result.receipt.reference.id);
          onAccepted(auto ? null : id);
          if (!clear(command)) return;
          setMessage({ tone: 'ok', text: tradeAcceptanceText(result) });
        } else if (result.state === 'rejected') {
          const detail = refusalDetailRef.current?.requestId === command.requestId ? refusalDetailRef.current.detail : undefined;
          refusalDetailRef.current = null;
          if (!clear(command)) return;
          setPlan(null);
          setMessage({ tone: 'err', text: tradeRejectionText(result.code, detail) });
        } else {
          setPlan(null);
          setMessage({ tone: 'err', text: result.state === 'unknown'
            ? '当前登录无法确认原请求，已保留原编号。请核对任务、自动规则和两所账户。'
            : '交易请求状态暂不可读，已保留原编号。' });
        }
      } catch (cause) {
        if (controller.signal.aborted || !here(epoch)) return;
        setPlan(null);
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        setMessage({ tone: 'err', text: `查询原请求未完成，已保留请求编号。 ${errorText(cause)}` });
      } finally { if (!controller.signal.aborted && here(epoch)) setLookup(null); }
    }
    void check(lookup);
    return () => controller.abort();
  }, [ready, lookup, clear, here, onAccepted, onExpired]);
  const set = <K extends keyof NativeForm,>(key: K, value: NativeForm[K]) => { setForm(prev => ({ ...prev, [key]: value })); setMessage(null); };
  const swapVenues = () => {
    setForm(prev => ({ ...prev, longVenue: prev.shortVenue, shortVenue: prev.longVenue }));
    setMessage(null);
  };
  async function preview() {
    if (sending.current || plan || pending || record === 'invalid' || stale || unavailable || amount?.issue) return;
    const nativeHere = captureNative();
    if (!nativeHere()) return;
    const epoch = navigation.current;
    const normalizedSymbol = normalizeNativeSymbol(form.symbol) ?? form.symbol.trim().toUpperCase();
    if (normalizedSymbol !== form.symbol) set('symbol', normalizedSymbol);
    previewAbort.current?.abort();
    const abort = new AbortController();
    previewAbort.current = abort;
    block(true); setMessage(null);
    try {
      const ticket = makeNativeTicket({ ...form, symbol: normalizedSymbol }, details, readServerNow());
      const hasVar = ticket.longVenue === 'variational' || ticket.shortVenue === 'variational';
      const result = nativePreview(await api('/api/native-spread/preview', { body: ticket, signal: abort.signal, timeoutMs: hasVar ? 60_000 : 30_000 }));
      if (!nativeHere()) return;
      checkNativePreview(ticket, result.intent.native);
      const receivedAt = Date.now();
      const nextPlanClock = {
        baseNow: Math.max(
          advanceServerNow(clockRef.current.baseNow, clockRef.current.receivedAt, receivedAt),
          result.legs[0].quote.receivedAt,
          result.legs[1].quote.receivedAt,
        ),
        receivedAt,
      };
      planClockRef.current = nextPlanClock;
      const changed = checkAmount.current(result);
      if (changed) throw new Error(changed + '，请重新预览。');
      if (here(epoch)) { setPlanClock(nextPlanClock); setPlan(result); }
    } catch (error) {
      if (abort.signal.aborted || !here(epoch)) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setMessage({ tone: 'err', text: error instanceof Error ? error.message : '预览失败' });
    } finally {
      if (previewAbort.current === abort) previewAbort.current = null;
      if (here(epoch)) block(false);
    }
  }
  async function confirm(current: NativePreview) {
    const ticket = current.intent.native, auto = !!ticket.automation;
    const epoch = navigation.current;
    const nativeHere = captureNative();
    if (sending.current || lookup || !nativeHere()) return;
    if (pending) { setPlan(null); setLookup(pending); return; }
    if (!await dialog.confirm((state.transport === 'live' ? '实盘账户。' : '模拟账户。') + orderText(ticket) + '\n' + protectionText(current),
    { title: ticket.automation?.timed ? `启动${timedName(ticket)}` : ticket.increase ? '确认配对加仓' : auto ? '启动自动开平仓规则' : '确认原生双腿委托', confirmLabel: '确定发送', tone: 'danger' })) return;
    if (!here(epoch) || !nativeHere() || sending.current || planRef.current?.id !== current.id) return;
    const changed = checkAmount.current(current);
    if (changed) {
      setMessage({ tone: 'err', text: changed + '，请返回修改后重新预览。' });
      return;
    }
    if (portionBlocked.current) {
      setMessage({ tone: 'err', text: '配对数量或状态已变化，请返回修改后重新核对。' });
      return;
    }
    if (!canConfirm.current || !tradeSessionReady()) {
      setMessage({ tone: 'err', text: '账户或持仓状态已变化，请刷新后重新预览。' });
      return;
    }
    if (current.expiresAt <= readServerNow()) {
      setMessage({ tone: 'err', text: '预览已过期，请返回修改后重新预览。' });
      return;
    }
    let command: NativeCommand;
    try { command = store.begin(auto ? 'auto' : 'manual', current.id, null); }
    catch (cause) {
      const currentRecord = store.read();
      setRecord(currentRecord);
      if (isNativeCommand(currentRecord)) { setPlan(null); setLookup(currentRecord); }
      setMessage({ tone: 'err', text: errorText(cause) }); return;
    }
    setRecord(command); block(true); setConfirming(true); setMessage({ tone: 'muted', text: '正在提交…' });
    try {
      const result = await writeTradeRequest<{ rule?: { id: string }; job?: { id: string } }>(auto ? '/api/native-spread/start' : '/api/confirm',
        { previewId: command.previewId, requestId: command.requestId, confirmLive: true }, {
          canReplay: () => here(epoch) && nativeHere() && canConfirm.current && planRef.current?.id === current.id
            && readServerNow() < current.expiresAt && !portionBlocked.current && !checkAmount.current(current),
        });
      const id = nativeAcceptedId(command, auto ? result.rule?.id : result.job?.id);
      if (!here(epoch)) return;
      onAccepted(auto ? null : id);
      if (!clear(command)) return;
      const accepted = ticket.automation?.timed ? timedName(ticket) + '已启动' : auto ? '规则已启动' : '委托已受理';
      setMessage({ tone: 'ok', text: `${accepted} · ${id.slice(0, 8)}` });
    } catch (cause) {
      if (!here(epoch)) return;
      if (isPreDispatchAuthRejection(cause)) {
        clear(command);
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        setMessage({ tone: 'err', text: errorText(cause) });
        return;
      }
      setPlan(null);
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      const refusalDetail = nativeConfirmedRefusalDetail(cause);
      refusalDetailRef.current = refusalDetail ? { requestId: command.requestId, detail: refusalDetail } : null;
      setMessage({ tone: 'err', text: `提交结果待核对，已保留原请求编号。 ${errorText(cause)}` });
      setLookup(command);
    } finally {
      if (dialog.isAlive()) setConfirming(false);
      if (here(epoch)) block(false);
    }
  }
  function readRecord() {
    if (pending) { setPlan(null); setLookup(pending); return; }
    const saved = store.read(); setRecord(saved);
    if (isNativeCommand(saved)) { setPlan(null); setLookup(saved); }
  }
  async function abandon() {
    const expected = pending ?? (record === 'invalid' ? 'invalid' : null);
    if (!expected || sending.current || lookup || !await dialog.confirm('原请求可能已经受理。请先核对任务、自动规则和两所账户。原编号保留在待核对交易请求。新预览再次确认会使用新编号，可能重复开仓或启动规则。',
      { title: '保留原号并重新预览', confirmLabel: '已核对，保留原号', tone: 'danger' })) return;
    if (!dialog.isAlive() || sending.current) return;
    if (isNativeCommand(expected)) {
      try {
        tradeRequests.retain({ slot: 'native-confirm:' + expected.requestId, label: expected.kind === 'auto' ? '启动原生规则' : '原生双腿确认',
          domain: 'execution', operation: expected.kind === 'auto' ? 'native-start' : 'confirm', requestId: expected.requestId });
      } catch (cause) { setMessage({ tone: 'err', text: errorText(cause) }); return; }
    }
    if (clear(expected)) setMessage({ tone: 'muted', text: isNativeCommand(expected)
      ? '可重新预览，原请求仍可在待核对交易请求中查询。' : '可重新预览。' });
  }
  function input(key: 'quantity' | 'slippage' | 'open' | 'close' | 'budget' | 'rounds', title: string) {
    return <label className="execution-choice">{title}<input ref={key === 'quantity' ? quantityInputRef : undefined} required inputMode="decimal" value={form[key]} onChange={event => set(key, event.target.value)} /></label>;
  }
  function fundingInput(
    key: Exclude<keyof NativeFundingDraft, 'settlementFreeze'>,
    title: string,
    required = true,
    numeric = false,
  ) {
    const funding = form.funding;
    return funding && <label className="execution-choice">{title}<input required={required}
      inputMode={numeric ? 'numeric' : 'decimal'} value={funding[key] ?? ''}
      onChange={event => set('funding', { ...funding, [key]: event.target.value })} /></label>;
  }
  const timed = form.timed;
  function timedInput(key: keyof NonNullable<NativeForm['timed']>, title: string) {
    return timed && <label className="execution-choice">{title}<input required
      inputMode={key === 'intervalSec' ? 'numeric' : key === 'spreadPercent' ? 'text' : 'decimal'} value={timed[key]}
      onChange={event => set('timed', { ...timed, [key]: event.target.value })} /></label>;
  }
  const requireFixed = () => setMessage({ tone: 'err', text: '切换前请先取消资金费条件。手动委托和金额梯度都不核对资金费差。' });
  const countdown = plan ? previewCountdown(plan.expiresAt, previewNow) : null;
  const expired = countdown ? countdown.expired : false;
  const confirmBlockedByExpiry = expired && !pending;
  const planTicket = plan?.intent.native, planBase = planTicket ? baseOfSymbol(planTicket.symbol) : '';
  const timedPlan = planTicket?.automation?.timed;
  const planName = !planTicket ? '' : timedPlan ? timedName(planTicket) : planTicket.increase ? '配对加仓' : modes[planTicket.automation ? 'auto' : planTicket.action];
  const increasePair = form.increase && state.portfolio?.pairs.find(pair => pair.increaseBaselineId === form.increase!.baselineId);
  const increaseChanged = !!form.increase && !increasePair;
  const planUnavailable = !ready || !writable || Boolean(writeDisabledReason) || !!amountIssue || portionChanged || increaseChanged || !!state.error || !!planTicket && (!state.venues.includes(planTicket.longVenue) || !state.venues.includes(planTicket.shortVenue));
  canConfirm.current = !stale && !planUnavailable;
  const includesVar = form.longVenue === 'variational' || form.shortVenue === 'variational';
  const includesHl = form.longVenue === 'hyperliquid' || form.shortVenue === 'hyperliquid' || form.longVenue === 'hl-xyz' || form.shortVenue === 'hl-xyz';
  const includesLighter = form.longVenue === 'lighter' || form.shortVenue === 'lighter' || form.longVenue === 'rh-lighter' || form.shortVenue === 'rh-lighter';
  const crossSettle = VENUE_SETTLE[form.longVenue] !== VENUE_SETTLE[form.shortVenue];
  const emptyLadderFallback = useMemo(() => emptyLadder(), []);
  const ladder = form.mode === 'auto' && form.sizingMode === 'ladder' ? form.ladder ?? emptyLadderFallback : null;
  const canUseFirstLegMaker = !ladder && (supportsFirstLegMaker(form.longVenue) || supportsFirstLegMaker(form.shortVenue));
  const makerSide = form.firstLegMaker ? nativeMakerLeadIsShort({ ...form, firstLegMaker: true }) ? 'short' : 'long' : '';
  const hedgeVenue = makerSide === 'short' ? form.longVenue : form.shortVenue;
  const planLongLeg = plan ? (plan.legs.find(leg => leg.side === 'long') ?? plan.legs[0]) : null;
  const planShortLeg = plan ? (plan.legs.find(leg => leg.side === 'short') ?? plan.legs[1]) : null;
  return <section ref={panelRef} className="trading-panel execution-panel ns-ticket" id="native-ticket" tabIndex={-1} aria-labelledby="native-ticket-title" onKeyDown={event => {
    if (event.key === 'Escape' && plan && !busy && !pending) {
      event.preventDefault();
      setPlan(null);
      setMessage(null);
    }
  }}>
    <header className="trading-panel-heading">
      <h2 id="native-ticket-title">双腿委托</h2>
      <button type="button" className="spread-shortcut ns-switch" onClick={() => focusSpreadSection('native-details')}>
        <Activity size={15} aria-hidden="true" />看行情
      </button>
      <span className="execution-badge" data-live={state.transport === 'live'}>{state.transport === 'live' ? '实盘' : '模拟'}</span>
    </header>
    {record === 'unavailable' && <p className="notice" role="status">无法读取此标签页的确认记录。请允许本站使用会话存储，再确认委托。 <button type="button" className="button secondary" onClick={readRecord}>重新读取</button></p>}
    {(pending || record === 'invalid') && <section className="execution-review ns-pending-review" aria-label="上次确认">
      <div className="execution-review-title"><div><h3>{pending?.kind === 'auto' ? '自动规则启动记录' : pending ? '双腿委托确认记录' : '确认记录待核对'}</h3>
        <p>{pending ? `请求编号 ${pending.requestId}` : '此标签页的原请求编号无法读取，请先核对现有任务与自动规则。'}</p></div></div>
      <div className="execution-actions">
        {pending && <button type="button" className="button secondary" disabled={busy || !!lookup} onClick={readRecord}>{lookup ? '正在查询原请求…' : '核对上次确认'}</button>}
        <button type="button" className="button secondary" disabled={busy || !!lookup} onClick={() => void abandon()}>保留原号并重新预览</button>
      </div>
    </section>}
    {!pending && record !== 'invalid' && <form className="execution-builder" onSubmit={event => { event.preventDefault(); void preview(); }}>
      <fieldset disabled={!!plan || busy}><legend className="visually-hidden">原生跨所委托参数</legend>
        {form.increase ? <div className="execution-row">
          <strong>配对加仓 · {form.symbol}</strong>
          <button type="button" className="button secondary" onClick={() => { setForm(exitNativeIncrease); setMessage(null); }}>退出加仓</button>
        </div> : <div className="ns-mode"><Choice label="执行方式" value={form.mode} options={Object.entries(modes) as [NativeForm['mode'], string][]} onChange={value => form.funding ? requireFixed() : set('mode', value)} /></div>}
        {validSymbol && <OrderPreset scope={{ desk: 'native', pair: [normalizeNativeSymbol(form.symbol), form.longVenue, form.shortVenue].join('/'),
          action: form.increase ? 'increase' : form.mode, unit: form.openAmount === undefined ? base : VENUE_SETTLE[form.longVenue] + ' 金额', timed: !!form.timed }}
          values={{ slippage: form.slippage, batch: form.timed?.maxQuantity, interval: form.timed?.intervalSec }}
          apply={p => {
            if (formLocked) return;
            setForm(prev => ({ ...prev, slippage: p.slippage, ...(prev.timed && p.batch && p.interval && {
              timed: { ...prev.timed, maxQuantity: p.batch, intervalSec: p.interval },
            }) }));
            setMessage(null);
          }} />}
        <div className="ns-form-grid">
          {form.increase ? <div className="ns-span-all">
            <strong>{VENUE_NAMES[form.longVenue]} 多 · {VENUE_NAMES[form.shortVenue]} 空</strong>
            <p className="muted">每腿原有 {form.increase.held} {base}，只填写本次新增数量。</p>
            {increasePair && <IncreaseRates pair={increasePair} rates={rates} />}
            {increaseChanged && <p role="alert" className="trading-warning">配对状态已变化，请刷新持仓后重新带入加仓。</p>}
          </div> : <>
          <NativeSymbolInput
            className="ns-span-all"
            label={pepe ? 'PEPE 原生永续合约' : '1:1 原生永续合约'}
            value={form.symbol}
            symbols={availableSymbols}
            placeholder="如 BTCUSDT / INTC"
            onChange={value => set('symbol', value)}
            onCommit={() => {
              const normalized = normalizeNativeSymbol(form.symbol);
              if (normalized && normalized !== form.symbol) set('symbol', normalized);
            }}
          />
          <div className="ns-core-chips ns-span-all" aria-label="常用标的快速切换">
            {NATIVE_BASES.slice(0, 6).map(itemBase => {
              const sym = `${itemBase}USDT`;
              return <button key={sym} type="button" className={`ns-chip${normalizeNativeSymbol(form.symbol) === sym ? ' active' : ''}`} onClick={() => set('symbol', sym)}>{itemBase}</button>;
            })}
          </div>
          <div className="ns-venue-row ns-span-all">
            <label className="execution-choice">做多交易所（{VENUE_SETTLE[form.longVenue]}）
              <select value={form.longVenue} onChange={event => set('longVenue', event.target.value as Venue)}>
                {VENUES.map(venue => <option key={venue} value={venue}>{VENUE_NAMES[venue]}{state.venues.includes(venue) ? '' : '（未绑定）'}</option>)}
              </select>
            </label>
            <button type="button" className="button secondary ns-swap" title="互换多空交易所方向" aria-label="互换多空交易所方向" onClick={swapVenues}><ArrowLeftRight size={15} aria-hidden="true" /></button>
            <label className="execution-choice">做空交易所（{VENUE_SETTLE[form.shortVenue]}）
              <select value={form.shortVenue} onChange={event => set('shortVenue', event.target.value as Venue)}>
                {VENUES.map(venue => <option key={venue} value={venue}>{VENUE_NAMES[venue]}{state.venues.includes(venue) ? '' : '（未绑定）'}</option>)}
              </select>
            </label>
          </div>
          </>}
          {pepe && !unsupported && <small className="muted ns-span-all">按 PEPE 数量填写。1 份 Binance 1000PEPE = 1,000 PEPE，OKX 张数按当前合约面值换算。</small>}
          {form.mode === 'auto' && <div className="ns-span-all"><Choice label="仓位管理" value={form.sizingMode ?? 'fixed'}
            options={[['fixed', '固定数量'], ['ladder', '金额梯度']] as const} onChange={value => form.funding ? requireFixed() : set('sizingMode', value)} /></div>}
          {form.mode !== 'auto' && <div className={form.mode === 'open' && !form.increase && !timed ? 'ns-unit' : 'ns-span-all'}><Choice label="拆单方式" value={timed ? 'timed' : 'single'}
            options={[['single', '单次'], ['timed', '分时']] as const} onChange={value => {
              setForm(prev => setNativeTimed(prev, value === 'timed'));
              setMessage(null);
            }} /></div>}
          {form.mode === 'open' && !form.increase && !timed && <div className="ns-unit">
            <Choice label="开仓单位" value={amount ? 'amount' : 'quantity'} options={[['quantity', '按数量'], ['amount', '按金额']] as const}
              onChange={value => {
                if ((value === 'amount') === !!amount) return;
                setForm(prev => ({ ...prev, quantity: '', openAmount: value === 'amount' ? '' : undefined }));
                setMessage(null);
              }} />
          </div>}
          {amount ? <label className="execution-choice">每腿目标金额（{crossSettle ? '不同结算币' : VENUE_SETTLE[form.longVenue]}）
            <input required inputMode="decimal" value={form.openAmount} onChange={event => set('openAmount', event.target.value)} />
          </label> : ladder ? <NativeLadderEditor value={ladder} change={value => set('ladder', value)} />
            : timed ? <>
              {timedInput('totalQuantity', form.increase ? `每腿新增总量（${base}）` : validSymbol ? `每腿总量（${base}）` : '每腿总量（基础币）')}
              {timedInput('maxQuantity', validSymbol ? `每批上限（${base}）` : '每批上限（基础币）')}
              {timedInput('intervalSec', '最短间隔（秒）')}
              {timedInput('spreadPercent', form.mode === 'open' ? '开仓价差 ≥（%）' : '平仓价差 ≤（%）')}
              {form.mode === 'open' && timedInput('maxLegUsdt', form.increase ? '每腿新增额度（U）' : '每腿开仓额度（U）')}
            </> : input('quantity', form.increase ? `每腿新增数量（${base}）` : validSymbol ? `每腿数量（${base}）` : '每腿基础币数量')}
          {input('slippage', '价格保护（bp）')}
          {amount && <div className="ns-span-all ns-sized" role="status">
            {plan ? <strong>本次预览每腿 {plan.intent.native.quantity} {base}</strong> : amount.issue ? <span>{amount.issue}</span> : <>
              <strong>折算每腿 {amount.quantity} {base}</strong>
              <small>按两腿卖一、买入保护价和适用的挂卖上限取最高价 {amount.price}，共同步长 {amount.step}，最小量 {amount.minimum} {base}。</small>
            </>}
            <small>金额仅用于向下折算数量，实际成交金额可能超出。</small>
          </div>}
          {portions && <div className="ns-span-all" role="group" aria-label="按可平配对量回填">
            <div className="execution-actions">
              <strong>平仓比例</strong>
              {[25, 50, 100].map(percent => {
                const quantity = portions.options?.find(option => option.percent === percent)?.quantity;
                return <button key={percent} type="button" className="button secondary" disabled={!quantity}
                  title={quantity ? `每腿 ${quantity} ${base}` : portions.issue || '本次数量或剩余数量低于可平下限'}
                  onClick={() => {
                    if (!quantity || !portions.matched) return;
                    const closePortion = { percent, matched: portions.matched };
                    setForm(prev => prev.timed
                      ? { ...prev, closePortion, timed: { ...prev.timed, totalQuantity: quantity } }
                      : { ...prev, closePortion, quantity });
                    setMessage(null);
                  }}>{percent}%</button>;
              })}
            </div>
            <small className="muted">{portions.issue || `配对量 ${portions.matched} ${base}，按共同步长 ${portions.step} 向下取整，最小可平量 ${portions.minimum} ${base}。仅回填每腿${timed ? '总量' : '数量'}，仍需预览和确认。`}</small>
          </div>}
          {canUseFirstLegMaker && <label className="execution-choice ns-span-all">首腿挂单交易所
            <select value={makerSide} onChange={event => {
              const side = event.target.value;
              const makerLeadSide = side === 'long' || side === 'short' ? side : undefined;
              setForm(prev => ({ ...prev, makerLeadSide, firstLegMaker: makerLeadSide ? true : undefined }));
              setMessage(null);
            }}>
              <option value="">不挂单 · 多腿先成交（IOC / FOK）</option>
              {(['long', 'short'] as const).map(side => {
                const venue = form[`${side}Venue`];
                const makerType = venue === 'hyperliquid' || venue === 'hl-xyz' ? 'Alo' : 'Post-Only';
                return <option key={side} value={side} disabled={!supportsFirstLegMaker(venue)}>
                  {VENUE_NAMES[venue]} · {side === 'long' ? '多腿' : '空腿'}（{supportsFirstLegMaker(venue) ? makerType : '不支持只挂单'}）
                </option>;
              })}
            </select>
            {makerSide && <small>{VENUE_NAMES[hedgeVenue]} 按已核实的成交差额{hedgeVenue === 'binance' || hedgeVenue === 'bitget' ? '市价' : ''}对冲</small>}
          </label>}
          {!plan && !unavailable && canUseFirstLegMaker && <NativeMakerHint form={form}
            quantity={amount ? amount.quantity : form.timed?.maxQuantity ?? form.quantity} details={stale ? null : details} now={marketNow} />}
          {form.mode === 'close' && !timed && <label className="ns-checkbox-line ns-span-all">
            <input type="checkbox" checked={Boolean(form.emergencyClose)} onChange={event => set('emergencyClose', event.target.checked || undefined)} />
            <span>紧急减险平仓（豁免每小时整点后前 4 分钟的主动平仓冻结）</span>
          </label>}
          {form.mode === 'auto' && !ladder && <>{input('open', '开仓价差 ≥（%）')}{input('close', '平仓价差 ≤（%）')}{input('budget', '每腿开仓上限（U）')}</>}
          {(form.mode === 'auto' || timed) && <div className="ns-span-all"><NativeQuantiles /></div>}
          {form.mode === 'auto' && !ladder?.repeat && input('rounds', '完整开平轮数')}
          {form.mode === 'auto' && !ladder && <label className="ns-checkbox-line ns-span-all">
            <input type="checkbox" checked={!!form.funding} onChange={event => set('funding', event.target.checked
              ? { openAnnPct: '', closeAnnPct: '', exitSpreadCapPercent: '', maxPaybackHours: '', roundTripFeeBps: '', negativeExitPeriods: '2', settlementFreeze: true }
              : undefined)} />
            <span>同时使用资金费条件（支持六大 DEX 与五大 CEX）</span>
          </label>}
          {form.funding && <>
            {fundingInput('openAnnPct', '开仓年化费差 ≥（%）')}
            {fundingInput('closeAnnPct', '退出年化费差 ≤（%）')}
            {fundingInput('exitSpreadCapPercent', '费差退出价差上限（%）')}
            {fundingInput('maxPaybackHours', '最大回本周期 ≤（小时，选填）', false)}
            {fundingInput('roundTripFeeBps', '往返摩擦费率（bp，选填）', false)}
            {fundingInput('negativeExitPeriods', '连续退出采样次数（2–6 次）', false, true)}
            <small className="muted ns-span-all">每 60 秒划分一个采样桶，同一结算时点组合在桶内只计一次。次数按采样统计，与资金费结算期数无关。</small>
            <label className="ns-checkbox-line ns-span-all">
              <input type="checkbox" checked={Boolean(form.funding.settlementFreeze)}
                onChange={event => set('funding', { ...form.funding!, settlementFreeze: event.target.checked })} />
              <span>每小时整点后前 4 分钟暂停主动 Taker 平仓（含第 4 分钟整，急停、强平及 ADL 豁免）</span>
            </label>
            <p className="muted ns-span-all">适用于 6 家 DEX 和 5 家 CEX 的 1:1 加密及已核实股票、ETF 永续。基差和净费率均为正时通过回本检查。逆向基差与交易成本须在设定期限内收回。连续采样可减少误平仓。</p>
          </>}
        </div>
        {timed && <p className="muted">
          {form.mode === 'open' ? '按空腿买一与多腿卖一计算毛价差。开完即结束，不自动平仓。' : '按空腿卖一与多腿买一计算毛价差。两腿只减仓。'}
          每批结清后开始计时。价差未达标时服务端持续等待，计划不会因等待过期，达标后按剩余数量继续。
        </p>}
        {form.mode === 'auto' && <div className="execution-row"><Choice label="开仓触发" value={form.openStrategy ?? 'immediate'} options={openStrategies} onChange={value => set('openStrategy', value)} /></div>}
        {form.mode === 'auto' && <p className="muted">开仓比较空腿买一与多腿卖一，平仓比较空腿卖一与多腿买一。两项毛价差均以多腿价格为分母，未扣手续费和资金费。规则在服务端运行。</p>}
        {crossSettle && <p className="ns-settlement-note" role="status">跨币结算提醒：{VENUE_NAMES[form.longVenue]} 结算币种为 {VENUE_SETTLE[form.longVenue]}，{VENUE_NAMES[form.shortVenue]} 为 {VENUE_SETTLE[form.shortVenue]}，请注意 {VENUE_SETTLE[form.longVenue]}/{VENUE_SETTLE[form.shortVenue]} 汇率基差及双边保证金独立管理。</p>}
        {includesVar && <p className="muted">Variational 腿采用 OLP 询价成交（无 clientOrderId）：首腿支持保护价 IOC，对冲腿按市价成交。</p>}
        {includesHl && <p className="muted">Hyperliquid（含 XYZ）腿：默认发保护限价 IOC，启用首腿被动挂单时以 Alo 只挂单按自编号（cloid）挂撤与核查实成量。</p>}
        {includesLighter && <p className="muted">Lighter / Lighter RH 腿仅发 IOC 滑点保护市价单（不可撤单）；若本机同时启用 DEX 价差服务，请务必使用独立子账户。</p>}
        {unavailable && <p className="notice" role="status">{unavailable} {missingPageConfigurable.map(venue => <a key={venue} className="callout-action" href={`#/native-accounts/${venue}`}>去配置 {VENUE_NAMES[venue]} 账户</a>)} {missingManagedCex.length > 0 ? <a className="callout-action" href="#/settings">设置 → 从工作台导入 → 原油执行账户</a> : null}</p>}
        <button type="submit" className="button primary" disabled={!!amount?.issue || increaseChanged || !!unavailable || stale || !validSymbol || form.longVenue === form.shortVenue} title={amount?.issue || unavailable ? amount?.issue || unavailable : stale ? '执行状态已过期，请等待连接恢复' : !validSymbol ? '请输入有效的 1:1 加密或股票/ETF 线性永续合约' : form.longVenue === form.shortVenue ? '请选择两个不同交易所' : undefined}>{busy && !plan ? '正在读取两所盘口…' : form.increase ? (timed ? '预览分时加仓' : '预览配对加仓') : form.mode === 'auto' ? '预览自动规则' : timed ? `预览${timedModes[form.mode]}` : '预览双腿委托'}</button>
        {!validSymbol && <span role="status"> 请输入有效的 1:1 加密或股票/ETF 线性永续合约（如 BTCUSDT、INTCUSDT）。</span>}
        {form.longVenue === form.shortVenue && <span role="status"> 请选择两个不同交易所。</span>}
      </fieldset>
    </form>}
    {plan && <section className="execution-review ns-plan-review" id="native-preview" tabIndex={-1} aria-label="原生交易预览">
      <div className="execution-review-title"><div><h3>{planName}预览</h3><p>预览有效至 {time(plan.expiresAt)} 北京时间 · <span className={`execution-countdown${countdown?.urgent ? ' warning' : ''}`} role="timer" aria-live="off">{countdown?.text}</span></p></div></div>
      <p className="ns-order-text">{orderText(plan.intent.native)}</p>
      {plan.intent.native.automation?.ladder && <p>下表按首档首笔试算。实际每笔按已成交仓位、当前价差与可用额度重新计算。</p>}
      <p>{timedPlan ? '首批预览毛价差' : '盘口毛价差'} <strong>{pct(spreadPercent(plan.intent.native.action, [planLongLeg!.quote, planShortLeg!.quote]))}</strong> · 每腿最大预估名义额 {plan.notional} U</p>
      {timedPlan && <p>{meetsThreshold(plan.intent.native.action, [planLongLeg!.quote, planShortLeg!.quote], timedPlan.spreadPercent)
        ? '预览时价差达标，发单前将重新核对。' : '预览时价差未达标，启动后将等待价差达标。'}下表仅展示首批。</p>}
      <div className="execution-table-wrap"><table className="execution-progress-table"><thead><tr><th scope="col">交易腿 / 账户</th><th scope="col">合约数量</th><th scope="col">买一 / 卖一</th><th scope="col">价格界限</th></tr></thead><tbody>{plan.legs.map((leg, i) => <tr key={`${leg.venue}:${leg.side}`}>
        <th scope="row">{leg.side === 'long' ? '多腿' : '空腿'}{i === 0 && leg.tif === 'gtx' ? ' · 首腿被动挂单' : ''} · {VENUE_NAMES[leg.venue]}<small>{nativeVenueSymbol(leg.venue, planBase)} · {VENUE_SETTLE[leg.venue]} · {leg.accountId}</small></th>
        <td data-label="合约数量">{leg.orderSide === 'buy' ? '买' : '卖'} {leg.quantity}<small>每单位 {leg.instrument.contractSize} {planBase}{leg.reduceOnly ? ' · 只减仓' : ''}</small></td>
        <td data-label="买一 / 卖一">{leg.quote.bid} / {leg.quote.ask} {VENUE_SETTLE[leg.venue]}<small>{time(leg.quote.receivedAt)} 北京时间</small></td><td data-label="价格界限">{leg.priceBound} {VENUE_SETTLE[leg.venue]}</td>
      </tr>)}</tbody></table></div>
      {amountIssue && <p className="trading-warning" role="alert">{amountIssue}，请返回修改后重新预览。</p>}
      <NativeCostPanel key={plan.id} plan={plan} details={details} portfolio={state.portfolio}
        stale={stale || planUnavailable || expired} />
      <p>{protectionText(plan)}</p>
      <div className="execution-actions"><button type="button" className="button primary" disabled={busy || !!lookup || confirmBlockedByExpiry || stale || planUnavailable || typeof record === 'string'} title={confirmBlockedByExpiry ? PREVIEW_EXPIRED_TITLE : writeDisabledReason ? writeDisabledReason : portionChanged ? '配对量或状态已变化，请返回修改后重新核对' : busy ? '正在提交确认请求，请稍候' : lookup ? '正在查询原请求结果，请稍候' : stale ? '执行状态已过期，请等待连接恢复' : planUnavailable ? '所选组合存在未绑定或异常的执行账户' : typeof record === 'string' ? '请先处理此标签页的确认记录状态' : undefined} onClick={() => void confirm(plan)}>{confirmBlockedByExpiry ? '预览已过期' : pending ? '按原请求编号确认' : timedPlan ? `确认启动${planName}` : planTicket?.increase ? '确认配对加仓' : plan.intent.native.automation ? '确认启动规则' : '确认双腿委托'}</button>
        {!pending && <button type="button" className="button secondary" disabled={busy} onClick={() => { setPlan(null); setMessage(null); }}>返回修改</button>}</div>
    </section>}
    {message && <p role="status" className={message.tone === 'err' ? 'execution-message warning' : 'execution-message'}>{message.text}</p>}
  </section>;
}

const emptyPortfolio: NativePortfolioView = {
  now: 0,
  readAt: null,
  readEveryMs: NATIVE_PORTFOLIO_READ_MS,
  timeoutMs: 10_000,
  accounts: [],
  pairs: [],
  legs: [],
  unmatched: [],
  summary: {
    configuredAccounts: 0,
    complete: false,
    balanceComplete: false,
    byPositionCurrency: [],
    pairCount: 0,
    legCount: 0,
    unmatchedCount: 0,
    manualCount: 0,
    byCurrency: [],
  },
};

// A successful step-up authenticates the caller, but does not preserve the page's authority.
function useNativeWriteScope(ready: boolean, state: Desk | null) {
  const tab = useContext(NativeTabContext);
  const generation = useRef(0);
  const accountScope = JSON.stringify([state?.transport,
    state?.portfolio?.accounts.map(a => [a.venue, a.accountId, a.accountMode]).sort()]);
  useLayoutEffect(() => {
    const leave = () => { generation.current++; };
    window.addEventListener('pagehide', leave);
    window.addEventListener('hashchange', leave);
    return () => {
      leave();
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('hashchange', leave);
    };
  }, [tab, accountScope, ready]);
  return useCallback(() => {
    const epoch = generation.current, origin = location.hash;
    return () => ready && tradeSessionReady() && !!tab && generation.current === epoch && location.hash === origin && !document.hidden;
  }, [tab, ready]);
}

export default function NativeSpreadPage({ pair, writable, hasVarScreener = true, hasPerpetualMonitor = false, onExpired }: { writable: boolean; pair: NativePair | null; hasPerpetualMonitor?: boolean; hasVarScreener?: boolean; onExpired: () => void }) {
  const [tracked, track] = useState<string | null>(null), [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false), [refreshError, setRefreshError] = useState('');
  const [prefillNonce, setPrefillNonce] = useState(0);
  const [formLocked, setFormLocked] = useState(false);
  const [ticketBusy, setTicketBusy] = useState(false);
  const [positionsBusy, setPositionsBusy] = useState(false);
  const [ruleBusyCount, setRuleBusyCount] = useState(0);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [adlAckId, setAdlAckId] = useState<string | null>(null), [adlError, setAdlError] = useState('');
  const adlAckIds = useRef<RequestIds | null>(null);
  const sessionExpired = useCallback(() => { track(null); setError(''); setRefreshError(''); onExpired(); }, [onExpired]);
  const desk = useLiveResource<Desk>('/api/native-spread/state', { intervalMs: 3000, onExpired: sessionExpired });
  const symbolsRes = useLiveResource<SymbolCatalog>('/api/native-spread/symbols', { intervalMs: 60_000, onExpired: sessionExpired });

  const [details, setDetails] = useState<DetailsView | null>(null);
  const { screen, setScreen, navigate } = useNativeScreen();
  const [form, setForm] = useTicketDraft(pair, desk.data, desk.error);
  const setFormSynced: typeof setForm = useCallback(updater => {
    setForm(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const changedVenues = next.longVenue !== prev.longVenue || next.shortVenue !== prev.shortVenue;
      let cleaned = changedVenues || next.symbol !== prev.symbol || next.mode !== prev.mode || next.sizingMode !== prev.sizingMode
        ? resetNativeRepeat(setNativeTimed(next, false)) : next;
      if (cleaned.closePortion && cleaned.closePortion === prev.closePortion) {
        const switched = changedVenues || cleaned.symbol !== prev.symbol || cleaned.mode !== prev.mode;
        if (switched || (cleaned.timed?.totalQuantity ?? cleaned.quantity) !== (prev.timed?.totalQuantity ?? prev.quantity)) {
          const { closePortion: _drop, ...rest } = cleaned;
          cleaned = switched ? { ...rest, quantity: '' } : rest;
        }
      }
      if (cleaned.firstLegMaker && (changedVenues || (cleaned.mode === 'auto' && cleaned.sizingMode === 'ladder')
        || (!supportsFirstLegMaker(cleaned.longVenue) && !supportsFirstLegMaker(cleaned.shortVenue)))) {
        const { firstLegMaker: _drop, makerLeadSide: _side, ...rest } = cleaned;
        cleaned = rest;
      }
      if (cleaned.emergencyClose && (cleaned.mode !== 'close' || cleaned.timed)) {
        const { emergencyClose: _dropE, ...rest } = cleaned;
        cleaned = rest;
      }
      if (cleaned.openAmount !== undefined && (changedVenues || normalizeNativeSymbol(cleaned.symbol) !== normalizeNativeSymbol(prev.symbol) || cleaned.mode !== 'open' || cleaned.timed || cleaned.increase)) {
        const { openAmount: _dropAmount, ...rest } = cleaned;
        cleaned = rest;
      }
      return cleaned;
    });
  }, [setForm]);

  const listed = desk.data?.jobs.some(job => job.id === tracked);
  const historical = useLiveResource<OilJob>(`/api/jobs/${tracked}`, {
    enabled: !!tracked && !!desk.data && !listed, intervalMs: null, onExpired: sessionExpired,
  });
  const dialog = useDialogGuard();
  const refresh = desk.refresh;
  const localNow = useCoarseNow(1_000, desk.receivedAt);
  const portfolio = useMemo(() => advanceNativePortfolio(desk.data?.portfolio ?? emptyPortfolio, desk.receivedAt, localNow),
    [desk.data?.portfolio, desk.receivedAt, localNow]);
  const staleStatus = !desk.data || desk.status !== 'ready' || !!desk.resuming || !!desk.error || !Number.isFinite(desk.receivedAt);
  const writeDisabledReason = !tradeSessionReady() ? '正在核实交易登录'
    : !writable ? '原生交易暂不可用，当前只读'
    : staleStatus ? '执行状态已过期，请等待连接恢复'
    : desk.data?.error ? '执行状态异常，当前只读' : undefined;
  const captureNative = useNativeWriteScope(!writeDisabledReason, desk.data);
  const currentAdl = useRef(desk.data?.adl);
  currentAdl.current = desk.data?.adl;
  const accepted = useCallback((id: string | null) => {
    if (id === null) setForm(prev => exitNativeIncrease(setNativeTimed(resetNativeRepeat(prev.openStrategy === 'sustained-30s' ? { ...prev, openStrategy: 'immediate' } : prev), false)));
    else setForm(exitNativeIncrease);
    track(id);
    void refresh();
  }, [refresh, setForm]);

  const triggerPrefill = useCallback((target: NativeSpreadPositionPair, action: 'increase' | 'close') => {
    if (formLocked || writeDisabledReason || nativeCloseIssue(portfolio, target, staleStatus) || (action === 'increase' && !target.increaseBaselineId)) return;
    setScreen('trade');
    setFormSynced(prev => action === 'increase' ? prefillNativeIncrease(prev, target) : prefillNativeClose(prev, target));
    setPrefillNonce(n => n + 1);
  }, [formLocked, writeDisabledReason, portfolio, staleStatus, setFormSynced, setScreen]);

  const onRuleBusyChange = useCallback((delta: 1 | -1) => {
    setRuleBusyCount(count => Math.max(0, count + delta));
  }, []);
  const nativeBusy = ticketBusy || positionsBusy || ruleBusyCount > 0 || Boolean(stoppingId) || Boolean(adlAckId);

  const rates = useNativePairRates(
    desk.data?.portfolio?.pairs ?? emptyPortfolio.pairs,
    sessionExpired,
    desk.data?.portfolio ? portfolio.now : undefined,
  );
  const symbol = form && normalizeNativeSymbol(form.symbol);
  const legQuantity = !form || (form.mode === 'auto' && form.sizingMode === 'ladder') ? '' : form.timed?.maxQuantity ?? form.quantity;
  const compareQuantity = form?.openAmount === undefined ? legQuantity
    : nativeOpenAmount(form, staleStatus ? null : details, portfolio.now).quantity;
  useDeskSelection(form && symbol ? {
    channel: 'native-spread', pair: { symbol, longVenue: form.longVenue, shortVenue: form.shortVenue },
    quantity: compareQuantity || undefined,
  } : null, nativeBusy);
  if (!desk.data || !form) return <StatePanel kind={desk.error ? 'error' : 'loading'} title={desk.error?.message ?? '正在读取原生执行账户…'} />;
  const state = { ...desk.data, portfolio }, stale = staleStatus;
  const ruleControls = { stale, writeDisabledReason, captureNative, onBusyChange: onRuleBusyChange, refresh, sessionExpired, notify: setError };
  const now = portfolio.now;
  const pastJob = tracked && !listed && historical.data?.id === tracked && historical.data.market === 'native' ? historical.data : null;
  const jobs = pastJob ? [pastJob, ...state.jobs] : state.jobs;
  const availableSymbols = symbolsRes.data?.symbols ?? NATIVE_SYMBOLS;
  const pendingUnmatchedCount = portfolio.summary.unmatchedCount;
  const reviewRuleCount = state.rules.filter(rule => rule.phase === 'review').length;
  const pendingAttentionJobCount = state.jobs.filter(job => nativeJobState(job).attention).length;
  const pendingAdlCount = state.adl?.pendingReviewCount ?? 0;
  const attentionTotal = pendingUnmatchedCount + reviewRuleCount + pendingAttentionJobCount + pendingAdlCount;

  async function acknowledgeAdl(incident: AdlIncidentView) {
    const incidentId = incident.id, original = JSON.stringify(incident);
    const here = captureNative();
    const canReplay = () => {
      const current = currentAdl.current?.incidents.find(item => item.id === incidentId);
      return here() && dialog.isAlive() && current?.status === 'manual_review' && !current.acknowledgedAt
        && JSON.stringify(current) === original;
    };
    if (adlAckId || !canReplay()) return;
    setAdlAckId(incidentId); setAdlError('');
    try {
      const ids = (adlAckIds.current ??= new RequestIds(() => tradeRequestIdForDomain('execution', newRequestId())));
      await ids.run('adl-ack:' + incidentId, incidentId, requestId =>
        api<Desk>('/api/native-spread/adl/acknowledge', { canReplay, body: { id: incidentId, requestId } }));
      if (dialog.isAlive()) await refresh();
    } catch (cause) {
      if (!dialog.isAlive()) return;
      if (cause instanceof ApiError && cause.status === 401) sessionExpired();
      else setAdlError(errorText(cause));
    } finally {
      if (dialog.isAlive()) setAdlAckId(null);
    }
  }

  async function refreshPortfolio() {
    if (!writable || refreshing) return;
    setRefreshing(true); setRefreshError('');
    try {
      await api<Desk>('/api/native-spread/refresh', { body: {}, timeoutMs: 25_000 });
      if (dialog.isAlive()) await refresh();
    } catch (cause) {
      if (!dialog.isAlive()) return;
      if (cause instanceof ApiError && cause.status === 401) sessionExpired();
      else setRefreshError(errorText(cause));
    } finally {
      if (dialog.isAlive()) setRefreshing(false);
    }
  }

  async function stop(rule: RuleView, closeOnly = false) {
    if (stoppingId || writeDisabledReason) return;
    const origin = location.hash;
    const nativeHere = captureNative();
    const here = () => dialog.isAlive() && location.hash === origin && nativeHere();
    if (rule.stopping || !here()) return;
    const timed = rule.ticket.automation?.timed;
    const label = closeOnly ? '只平不开' : timed ? '停止计划' : '停止规则';
    const message = closeOnly ? '停止新增加仓。在途任务继续结清，已有仓位等原减仓条件达标后分批平仓，清零后结束。切换后无法恢复加仓。'
      : timed ? `${rule.ticket.symbol} · ${VENUE_NAMES[rule.ticket.longVenue]} 多 / ${VENUE_NAMES[rule.ticket.shortVenue]} 空。停止后不再发起新批次，已受理的批次继续结清。剩余仓位交由手动管理。`
      : '停止新的开平仓触发，在途任务继续结清。剩余仓位交由手动管理。';
    const title = closeOnly ? '切换为只平不开' : timed ? '停止' + timedName(rule.ticket) : '停止这条自动规则';
    if (!await dialog.confirm(message, { title, confirmLabel: label, tone: 'danger' }) || stoppingId || !here()) return;
    setStoppingId(rule.id);
    try {
      await tradeRequests.submit({ slot: (closeOnly ? 'native-close-only:' : 'native-stop:') + rule.id, label: closeOnly ? '原生规则只平不开' : '停止原生规则', domain: 'execution', operation: 'native-stop' }, async requestId => {
        const result = await writeTradeRequest<RuleView>('/api/native-spread/stop', { id: rule.id, requestId, ...(closeOnly ? { closeOnly: true } : {}) },
          { canReplay: here });
        if (result?.id !== rule.id || (closeOnly && !result.closeOnly && result.phase !== 'ended')) throw new Error('应答未确认原规则状态');
        return result;
      }, {
        allowUnstoredStop: true,
        beforeNewRequest() { if (!here()) throw new Error('已离开原生工作台或写入状态已变化，请重新核对规则'); },
        replacePending: original => confirmPendingStop(dialog, original, async () => {
          const current = (await api<Desk>('/api/native-spread/state')).rules.find(item => item.id === rule.id);
          return !!current && current.phase !== 'ended' && !current.stopping && (!closeOnly || !current.closeOnly);
        }, closeOnly ? '只平不开' : '停止'),
      });
      if (here()) { setError(''); void desk.refresh(); }
    }
    catch (e) {
      if (!dialog.isAlive()) return;
      setError(closeOnly && e instanceof TradeRequestRejected ? '只平不开请求被拒绝，请核对规则状态。已停止的规则需人工管理余仓。'
        : e instanceof Error ? e.message : label + '未收到应答');
      void desk.refresh();
    } finally {
      if (dialog.isAlive()) setStoppingId(null);
    }
  }
  const synced = positionsSynced(portfolio, stale);
  const activeRules = state.rules.filter(rule => rule.phase !== 'ended');
  return <div className="trading-page oil-page spread-desk ns-desk">
    <header className="ns-top">
      <h1 className="spread-title" aria-label="原生跨所套利"><SpreadMark />原生跨所</h1>
      <span className="execution-badge" data-live={state.transport === 'live'}>{state.transport === 'live' ? '实盘' : '模拟'}</span>
      <section className="ns-var-panel" aria-label="交易账户概览">
        <span className="ns-sync" data-ready={synced}>
          {!state.venues.length ? '未绑定账户' : !synced ? '持仓待同步'
            : portfolio.legs.length ? '持仓已同步' : '暂无套利持仓'}
          {portfolio.readAt ? <small> · {time(portfolio.readAt)} 北京时间</small> : null}
        </span>
        <span className="ns-bound" title={state.venues.map(venue => VENUE_NAMES[venue]).join('、')}>
          已绑定 {state.venues.length} / {VENUES.length} 所
        </span>
        <a className="spread-shortcut" aria-label="管理交易账户" title="管理交易账户" href="#/native-accounts">
          <KeyRound size={16} aria-hidden="true" /><span>管理交易账户</span>
        </a>
        <button type="button" className="spread-shortcut" aria-label={refreshing ? '正在刷新…' : '刷新持仓与资产'}
          title={!writable ? '原生交易暂不可用，当前只读' : '刷新持仓与资产'} disabled={!writable || refreshing || desk.status === 'offline'} onClick={() => void refreshPortfolio()}>
          <RefreshCw size={16} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          <span>{refreshing ? '正在刷新…' : '刷新持仓与资产'}</span>
        </button>
      </section>
    </header>
    {stale && <p className="notice" role="status">执行状态可能已过期 · {desk.error?.message ?? '等待读取恢复'}</p>}
    {refreshError && <p className="execution-message warning" role="alert">刷新持仓与资产失败：{refreshError}</p>}
    {!state.venues.length && <p className="notice">尚未绑定执行账户。<a href="#/native-accounts">前往交易账户配置</a></p>}
    {attentionTotal > 0 ? <section className="trading-panel ns-attention-panel" id="native-attention" tabIndex={-1} aria-label="待人工处理提醒">
      <div className="ns-attention-bar">
        <div className="ns-attention-summary">
          <strong><CircleAlert size={15} aria-hidden="true" />待人工处理（{attentionTotal}）</strong>
          <span>{[
            pendingAdlCount > 0 ? `ADL 同步减仓待核 ${pendingAdlCount} 条` : '',
            pendingUnmatchedCount > 0 ? `未配平单腿 ${pendingUnmatchedCount} 条` : '',
            reviewRuleCount > 0 ? `待核自动规则 ${reviewRuleCount} 条` : '',
            pendingAttentionJobCount > 0 ? `待核执行任务 ${pendingAttentionJobCount} 笔` : '',
          ].filter(Boolean).join(' · ')}</span>
        </div>
        <div className="ns-attention-actions">
          {pendingAdlCount > 0 ? <button type="button" className="button secondary" onClick={() => focusSpreadSection('native-adl')}>查看 ADL 守护</button> : null}
          {pendingUnmatchedCount > 0 ? <button type="button" className="button secondary" onClick={() => focusSpreadSection('native-unmatched')}>查看未配平单腿</button> : null}
          {reviewRuleCount > 0 ? <button type="button" className="button secondary" onClick={() => focusSpreadSection('native-rules')}>查看待核规则</button> : null}
          {pendingAttentionJobCount > 0 ? <button type="button" className="button secondary" onClick={() => focusSpreadSection('native-jobs')}>查看待核任务</button> : null}
        </div>
      </div>
    </section> : null}

    <NativeHistoryProvider serverNow={desk.data.portfolio ? portfolio.now : undefined} quantity={legQuantity} hasPerpetualMonitor={hasPerpetualMonitor} details={details}
      symbol={form.symbol} longVenue={form.longVenue} shortVenue={form.shortVenue} onExpired={sessionExpired}>
      <NativeWorkspace portfolio={portfolio} selected={form} stale={stale} jobs={jobs}
        screen={screen} navigate={navigate} locked={formLocked}
        records={<NativeWorkspaceNav navigate={navigate} pairs={portfolio.pairs.length} rules={activeRules.length}
          jobs={jobs.length} adl={!!state.adl?.incidents.length} attention={attentionTotal} />}
        choose={next => {
          if (formLocked || stale || writeDisabledReason) return;
          setForm(defaultForm(next, state.venues));
          setScreen('trade');
          setPrefillNonce(n => n + 1);
        }}
        rules={activeRules.map(rule => ({ id: rule.id, ticket: rule.ticket, status: ruleStatus(rule), review: rule.phase === 'review' }))}
        market={<NativeSpreadDetails
          hasVarScreener={hasVarScreener}
          symbol={form.symbol}
          longVenue={form.longVenue}
          shortVenue={form.shortVenue}
          quantity={legQuantity}
          portfolio={portfolio}
          serverNow={desk.data.portfolio ? portfolio.now : undefined}
          stalePortfolio={stale}
          showTicket={() => navigate('trade')}
          refreshTrigger={0}
          onDetails={setDetails}
          onExpired={sessionExpired}
        />}>
      <Ticket
        form={form}
        details={details}
        rates={rates}
        setForm={setFormSynced}
        availableSymbols={availableSymbols}
        prefillNonce={prefillNonce}
        state={state}
        writable={writable}
        stale={stale}
        writeDisabledReason={writeDisabledReason}
        captureNative={captureNative}
        serverClock={{ baseNow: desk.data.portfolio?.now, receivedAt: desk.receivedAt }}
        onLockChange={setFormLocked}
        onBusyChange={setTicketBusy}
        onExpired={sessionExpired}
        onAccepted={accepted}
      />
      </NativeWorkspace>
    </NativeHistoryProvider>

    {state.adl && state.adl.incidents.length > 0 ? <section className="trading-panel execution-panel ns-adl-panel" id="native-adl" tabIndex={-1} aria-labelledby="native-adl-title">
      <header className="trading-panel-heading">
        <div>
          <h2 id="native-adl-title">ADL 自动平衡记录</h2>
          <p>多腿被减时买回空仓，空腿被减时卖出多仓。每次只减已核实的差额，最多三档保护限价。</p>
        </div>
      </header>
      {writeDisabledReason && pendingAdlCount > 0 && <p className="trading-footnote">{writeDisabledReason}，无法确认 ADL 事件。</p>}
      {adlError ? <p className="execution-message warning" role="alert">确认 ADL 事件失败：{adlError}</p> : null}
      {state.adl.incidents.map(inc => {
        const incBase = baseOfSymbol(inc.symbol);
        const fromLong = inc.triggerSide === 'long';
        const statusLabel = inc.status === 'completed' ? '本次已完成'
          : inc.status === 'reducing' ? '同步减仓中'
          : inc.status === 'awaiting_reconcile' ? '原单核对中'
          : inc.acknowledgedAt ? '已人工确认' : '待人工确认';
        return <article key={inc.id} className="execution-job">
          <header>
            <div>
              <h3>{inc.symbol} · {fromLong ? `${VENUE_NAMES[inc.longVenue]} 多腿被减 → ${VENUE_NAMES[inc.shortVenue]} 买回空仓`
                : `${VENUE_NAMES[inc.shortVenue]} 空腿被减 → ${VENUE_NAMES[inc.longVenue]} 卖出多仓`}</h3>
              <p>
                <span className={`native-tag ${inc.status === 'completed' ? 'accent' : 'warn'}`}>{statusLabel}</span>
                {' '}<span className="native-tag">紧急减仓豁免整点冻结</span>
                {' '}{inc.reason}
              </p>
            </div>
            {inc.status === 'manual_review' && !inc.acknowledgedAt ? <div className="execution-actions">
              <button type="button" className="button secondary" disabled={!!writeDisabledReason || !!adlAckId} title={writeDisabledReason} onClick={() => void acknowledgeAdl(inc)}>
                {adlAckId === inc.id ? '确认中…' : '确认已人工核对'}
              </button>
            </div> : null}
          </header>
          <div className="ns-rule-body">
            <p>{fromLong ? `多腿 ${inc.previousLongQuantity} → ${inc.confirmedLongQuantity}` : `空腿 ${inc.previousShortQuantity} → ${inc.confirmedShortQuantity}`} {incBase} · 对侧目标减仓 {inc.targetReduceQuantity} {incBase} · 已减 {inc.reducedQuantity} {incBase} · 剩余 {inc.remainingQuantity} {incBase} · 已尝试 {inc.sendAttempts}/{inc.maxSendAttempts} 档</p>
          </div>
        </article>;
      })}
    </section> : null}

    <PositionsPanel captureNative={captureNative} writeDisabledReason={writeDisabledReason} onBusyChange={setPositionsBusy} portfolio={portfolio} rates={rates} stale={stale} now={now} formLocked={formLocked} live={state.transport === 'live'} onPrefill={triggerPrefill} onExpired={sessionExpired} onRefresh={refresh} />
    <AssetsPanel portfolio={portfolio} stale={stale} now={now} />

    <section className="trading-panel execution-panel" id="native-rules" tabIndex={-1}><header className="trading-panel-heading"><h2>自动规则</h2>
      <PauseRules rules={state.rules} batch {...ruleControls} /></header>
      {state.rules.length === 0 && <p className="execution-message">暂无自动规则</p>}
      {state.rules.map(rule => {
        const rBase = baseOfSymbol(rule.ticket.symbol);
        const spec = rule.ticket.automation, ladder = spec?.ladder;
        const rSettle = VENUE_SETTLE[rule.ticket.longVenue] === VENUE_SETTLE[rule.ticket.shortVenue] ? VENUE_SETTLE[rule.ticket.longVenue] : `${VENUE_SETTLE[rule.ticket.longVenue]}/${VENUE_SETTLE[rule.ticket.shortVenue]}`;
        return <article key={rule.id} id={'native-rule-' + rule.id} tabIndex={-1} className="execution-job"><header><div><h3>{spec?.timed && `${timedName(rule.ticket)} · `}{rule.ticket.symbol} · {VENUE_NAMES[rule.ticket.longVenue]} 多 / {VENUE_NAMES[rule.ticket.shortVenue]} 空</h3>
          <p><span className="ns-phase" data-phase={rule.phase}>{ruleStatus(rule)}</span> {rule.note}</p></div>{rule.phase !== 'ended' && <div className="execution-actions">
            <PauseRules key={rule.revision} rules={[rule]} {...ruleControls} />
            {ladder && !rule.closeOnly && rule.phase !== 'review' && rule.paused !== 'all' && <button type="button" className="button secondary" disabled={rule.stopping || Boolean(stoppingId) || stale || Boolean(writeDisabledReason)} title={writeDisabledReason} onClick={() => void stop(rule, true)}>只平不开</button>}
            <button type="button" className="button secondary" disabled={rule.stopping || Boolean(stoppingId) || stale || Boolean(writeDisabledReason)} title={writeDisabledReason} onClick={() => void stop(rule)}>{spec?.timed ? '停止计划' : '停止规则'}</button></div>}</header>
          <div className="ns-rule-body">
          {spec?.timed ? <TimedProgress rule={rule} base={rBase} /> : ladder ? <>
            <p>金额梯度 · {rule.closeOnly ? '只平不开' : spec?.openStrategy === 'sustained-30s' ? '持续 30 秒开仓' : '即时开仓'} · 已完成 {rule.completed} {rule.closeOnly || rule.phase === 'ended' ? '轮' : ladder.repeat ? '轮 · 持续循环' : `/ ${spec?.rounds} 轮`}</p>
            <NativeLadderSummary ladder={ladder} base={rBase} />
          </> : <p>{spec?.funding ? nativeFundingSummary(spec) : `开仓 ≥ ${spec?.openPercent}%${spec?.openStrategy === 'sustained-30s' ? ' 持续 30 秒' : ''} · 平仓 ≤ ${spec?.closePercent}%`} · 已完成 {rule.completed} / {spec?.rounds} 轮</p>}
          {!spec?.timed && <p>{rule.ticket.firstLegMaker && `首腿挂单 ${VENUE_NAMES[nativeMakerLeadIsShort(rule.ticket) ? rule.ticket.shortVenue : rule.ticket.longVenue]} · `}{!ladder && `每腿目标 ${rule.ticket.quantity} ${rBase} · `}{rule.positionVerified === true ? `上次核对每腿 ${rule.held} ${rBase}` : '两腿实际持仓待核对'} · 开仓上限 {spec?.maxLegUsdt} U（{rSettle}）</p>}
          {spec?.funding?.negativeExitPeriods && (rule.fundingExitStreak?.count ?? 0) > 0 && <p>连续退出采样 {rule.fundingExitStreak!.count} / {spec.funding.negativeExitPeriods} 次（每 60 秒一桶）</p>}
          {rule.fundingSwitch && <p className="ns-switch-hint">{rule.fundingSwitch.note}</p>}
          {rule.observation && <p>上次{rule.observation.action === 'open' ? '开仓' : '平仓'}毛价差 {pct(rule.observation.percent)} · {time(rule.observation.at)} 北京时间</p>}
          <RuleMaintenance key={rule.revision} rule={rule} base={rBase} {...ruleControls} />
          {spec && !rule.ticket.increase && <button type="button" className="button secondary" disabled={formLocked || stale || Boolean(writeDisabledReason)}
            title={writeDisabledReason ?? '只填入参数，循环重置为单轮，需重新预览并确认'} onClick={() => {
              if (stale || formLocked || writeDisabledReason) return;
              setScreen('trade');
              setForm(copyRule(rule.ticket));
              setPrefillNonce(n => n + 1);
            }}>复制为新规则</button>}
          {rule.jobId && <button type="button" className="button secondary" title={rule.jobId} onClick={() => {
            track(rule.jobId);
            focusSpreadSection('native-jobs');
          }}>查看最近任务 {rule.jobId.slice(0, 8)}</button>}
          </div>
        </article>;
      })}
      {error && <p role="alert" className="execution-message warning">{error}</p>}
    </section>
    <section className="trading-panel execution-panel" id="native-jobs" tabIndex={-1}><header className="trading-panel-heading"><h2>执行任务</h2></header>
      {tracked && !listed && !pastJob ? <p role="status" className="execution-message">{historical.error ? `读取任务失败：${historical.error.message} ` : '正在读取任务…'}
        {historical.error && <button type="button" className="button secondary" onClick={() => void historical.refresh()}>重试</button>}</p>
        : !jobs.length && <p className="execution-message">暂无执行任务</p>}
      <JobsSection captureNative={captureNative} jobs={jobs} tracked={tracked} stale={!writable || !tradeSessionReady() || stale || !!pastJob && !!historical.error} onUntrack={() => track(null)} onChanged={() => { void desk.refresh(); if (pastJob) void historical.refresh(); }}/>
    </section>
  </div>;
}
