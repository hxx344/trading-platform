// The oil order form turned into the executor's intent (POST /api/preview), and the rules for which job actions the
// page offers. Kept free of the DOM so the server-side tests import it.
import {
  HEDGE_TYPES, LEAD_TYPES, OIL_TWO_LEG_VENUES, OIL_VENUES, SIDE_LABEL, VENUE_LABEL, allowedOrderTypes, buildFourLegIntent,
  describeDualLegIntent, describeFourLegIntent, hedgeOrder, hedgeOrderError, hedgeTypeAllowed, hedgeVenueFor,
  hedgeVenueOf, isOilVenue, leadChaseBound, leadTypeAllowed, opposite, other, positive, validateCommonIntent,
  type FormPreset, type OilHedgeType, type OilLeadType, type OilPreset, type OilSide, type OilVenue,
} from './dual-leg-form-shared.ts';

export {
  HEDGE_TYPES, LEAD_TYPES, OIL_TWO_LEG_VENUES, OIL_VENUES, SIDE_LABEL, VENUE_LABEL, allowedOrderTypes, hedgeOrder, hedgeOrderError,
  hedgeTypeAllowed, hedgeVenueFor, hedgeVenueOf, isOilVenue, leadTypeAllowed,
  type FormPreset, type OilHedgeType, type OilLeadType, type OilPreset, type OilSide, type OilVenue,
};

export type OilSymbol = 'CLUSDT' | 'BZUSDT';

export interface OilForm {
  preset: FormPreset;
  /** Same venue: the venue of both legs. Cross venue: the first leg's venue. */
  venue: OilVenue;
  /** Cross venue: the hedge leg's venue, never the first leg's. Four legs: the second venue. */
  hedgeVenue: OilVenue;
  action: 'open' | 'close';
  /** Same venue: long the spread is long BZ / short CL (on open; close takes the same choice back). */
  spread: OilSide;
  /** Same venue: the contract sent first. */
  leadSymbol: OilSymbol;
  /** Cross venue: the one contract both legs trade. */
  symbol: OilSymbol;
  /** Cross venue: the first leg's side; the hedge takes the other. */
  leadSide: OilSide;
  /** Barrels per leg, equal on both legs. */
  barrels: string;
  /** chase: Bybit's native strategy; local-chase: post-only orders the executor moves, Binance or OKX only. */
  leadOrderType: OilLeadType;
  /**
   * Four legs: the first venue's spread, unset ('') until picked and cleared whenever the preset or the venue pair changes,
   * since the same button means the opposite trade once the first venue changes (workbench TradingExecution.tsx, 7745181).
   */
  fourSpread: OilSide | '';
  /** Four legs: the second venue's lead order type (leadOrderType is the first venue's). */
  peerLeadOrderType: OilLeadType;
  /** Local chase: the highest buy / lowest sell it chases to; empty takes the preview's price protection bound. */
  chaseLimit: string;
  /** Two legs: the hedge goes to market, or chases with post-only orders on Binance or OKX (docs/oil.md 13). Four legs: market. */
  hedgeOrderType: OilHedgeType;
  /** Chasing hedge: seconds one unhedged gap may chase before the rest goes to market. */
  hedgeChaseSeconds: string;
  /** Lead split into this many batches (1: one batch), each hedged before the next; market and local chase only. */
  batchCount: string;
  batchIntervalSeconds: string;
  timeoutSeconds: string;
  /** Empty: the executor's default price protection. */
  slippageBps: string;
}

export interface OilLegIntent { venue: OilVenue; symbol?: OilSymbol; side: OilSide; orderType: OilLeadType; barrels: string; limitPrice?: string; chaseTimeoutMs?: number }
export interface OilIntent {
  market: 'oil'; preset: OilPreset; symbol?: OilSymbol; action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number;
  legs: [OilLegIntent, OilLegIntent]; batches?: { count: number; intervalMs: number };
}
/** Four legs: the first venue's lead and hedge, then the second venue's, each pair as a same-venue intent's legs. */
export interface OilFourLegIntent {
  market: 'oil'; preset: 'four-leg'; action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number;
  legs: [OilLegIntent, OilLegIntent, OilLegIntent, OilLegIntent]; batches?: { count: number; intervalMs: number };
}

export const DEFAULT_FORM: OilForm = {
  preset: 'same-exchange', venue: 'binance', hedgeVenue: 'bybit', action: 'open', spread: 'long', leadSymbol: 'CLUSDT', symbol: 'BZUSDT', leadSide: 'long',
  barrels: '', leadOrderType: 'market', fourSpread: '', peerLeadOrderType: 'market', chaseLimit: '', hedgeOrderType: 'market', hedgeChaseSeconds: '10', batchCount: '1', batchIntervalSeconds: '0', timeoutSeconds: '60', slippageBps: '',
};

/**
 * The intent for this form, or the first thing to fix. Only what the page can tell on its own is checked here (a number
 * where one is needed, chase only on a Bybit lead, local chase only on a Binance or OKX one, two different venues across
 * venues, batches only for market and local
 * chase); the executor checks the rest at preview (barrel step, batch sizes, caps, books).
 */
function buildOilPairIntent(form: OilForm, allowVariational: boolean): { intent: OilIntent } | { error: string } {
  const barrels = form.barrels.trim();
  if (!positive(barrels)) return { error: '每腿桶数须为正数（最多 8 位小数）' };
  const checked = validateCommonIntent(form, { fourLegFn: 'fourLegFormToIntent', strictBatch: true, allowVariational });
  if ('error' in checked) return checked;
  const { chaseLimit, ...base } = checked.ok;
  const common = { market: 'oil' as const, ...base };
  const legs = draftLegs({ ...form, barrels, chaseLimit });
  return { intent: form.preset === 'same-exchange' ? { ...common, preset: 'same-exchange', legs } : { ...common, preset: 'cross-exchange', symbol: form.symbol, legs } };
}

export function formToIntent(form: OilForm): { intent: OilIntent } | { error: string } {
  return buildOilPairIntent(form, false);
}

/**
 * The four-leg intent for this form: the first venue (venue) takes the spread as picked, the second (hedgeVenue) the
 * opposite, both sending leadSymbol first. Each venue's pair passes the same checks as a same-venue form; no custom chase
 * limit, since one price cannot bound two venues' opposite leads.
 */
export function fourLegFormToIntent(form: OilForm): { intent: OilFourLegIntent } | { error: string } {
  return buildFourLegIntent(
    form,
    form.fourSpread,
    next => buildOilPairIntent(next, true),
    (base, spread) => ({ ...base, preset: 'same-exchange' as const, chaseLimit: '', hedgeOrderType: 'market' as const, spread }),
  );
}

/** The four legs a four-leg form describes for a picked spread, in the intent's order; the page shows them while the form is filled. */
export function draftFourLegs(form: OilForm, spread: OilSide): [OilLegIntent, OilLegIntent, OilLegIntent, OilLegIntent] {
  const same = { ...form, preset: 'same-exchange' as const, chaseLimit: '', hedgeOrderType: 'market' as const, spread };
  return [...draftLegs(same), ...draftLegs({ ...same, venue: form.hedgeVenue, spread: opposite(spread), leadOrderType: form.peerLeadOrderType })];
}

/** One line for the confirm dialog and the preview heading, e.g. "开仓四腿 Binance 做多价差 / Bybit 做空价差". */
export const describeFourLeg = (intent: OilFourLegIntent): string => describeFourLegIntent(intent, 'BZUSDT', '价差');

/** The two legs this form describes, first leg first, whatever the fields hold; the page shows them while the form is filled. */
export function draftLegs(form: OilForm): [OilLegIntent, OilLegIntent] {
  const barrels = form.barrels;
  const bound = leadChaseBound(form);
  if (form.preset === 'same-exchange') {
    // Long the spread: long BZ, short CL. The first leg is whichever contract was picked to go first.
    const sideOf = (symbol: OilSymbol): OilSide => (symbol === 'BZUSDT') === (form.spread === 'long') ? 'long' : 'short';
    const hedge = other(form.leadSymbol, ['CLUSDT', 'BZUSDT'] as const);
    return [
      { venue: form.venue, symbol: form.leadSymbol, side: sideOf(form.leadSymbol), orderType: form.leadOrderType, barrels, ...bound },
      { venue: form.venue, symbol: hedge, side: sideOf(hedge), ...hedgeOrder(form), barrels },
    ];
  }
  return [
    { venue: form.venue, side: form.leadSide, orderType: form.leadOrderType, barrels, ...bound },
    { venue: form.hedgeVenue, side: opposite(form.leadSide), ...hedgeOrder(form), barrels },
  ];
}

/** One line for the confirm dialog and the preview heading, e.g. "开仓 Binance 做多价差：多 BZ / 空 CL". */
export const describeIntent = (intent: OilIntent): string =>
  describeDualLegIntent(intent, { primarySymbol: 'BZUSDT', spreadWord: '价差', legLabel: symbol => (symbol ?? '').replace('USDT', ''), crossTitle: intent.symbol ?? '' });

/** The fields of a job the action rules read (GET /api/oil/state jobs[]). */
export interface JobFlags { status: string; stopRequested: boolean; locked: boolean; strategyPending: boolean; acknowledgedAt?: number | null; nativeManualOnly?: true }
/**
 * Which buttons a job gets, as the earlier page offered them: stop while it runs; for a strategy create whose answer was
 * lost, adopt / confirm-not-created / force release; for any other job left needing attention (still locked or explicitly
 * unacknowledged), the acknowledgement that releases/closes it.
 */
export function jobActions(job: JobFlags): { stop: boolean; strategy: boolean; acknowledge: boolean } {
  const pending = job.status === 'attention' && job.strategyPending;
  const unacknowledged = job.acknowledgedAt === null
    || (typeof job.acknowledgedAt === 'number' && (!Number.isFinite(job.acknowledgedAt) || job.acknowledgedAt <= 0));
  return {
    stop: (job.status === 'accepted' || job.status === 'running') && !job.stopRequested,
    strategy: pending,
    acknowledge: job.status === 'attention' && !pending && (job.locked || unacknowledged || job.nativeManualOnly === true),
  };
}

export const ACTIVE_STATUSES: readonly string[] = ['accepted', 'running'];
export const CONFIRM_NOT_CREATED = '确认已在交易所核对，该合约没有本次下单产生的追价策略？';
export const CONFIRM_RELEASE = '强制释放：本次追价策略可能已在交易所创建并成交，执行器将不再认领、核对或停止它，敞口与仍在运行的策略须由你在交易所自行处理。确定释放？';
export const CONFIRM_ACKNOWLEDGE = '确认已在交易所人工处理完这笔任务的敞口与挂单？释放后这两个合约可以再次下单。';
