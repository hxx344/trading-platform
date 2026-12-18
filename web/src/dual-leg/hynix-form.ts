// The SK hynix order form turned into the executor's intent (POST /api/preview, market 'hynix', docs/hynix.md). Kept free
// of the DOM so the server-side tests import it.
import {
  HEDGE_TYPES, LEAD_TYPES, OIL_VENUES, VENUE_LABEL, allowedOrderTypes, buildFourLegIntent, describeDualLegIntent,
  describeFourLegIntent, hedgeOrder, hedgeVenueFor, leadChaseBound, opposite, other, validateCommonIntent, validateSizing,
  type FormPreset, type HeldPositions, type OilHedgeType, type OilLeadType, type OilPreset, type OilSide, type OilVenue,
} from './dual-leg-form-shared.ts';

export type HynixSymbol = 'SKHYUSDT' | 'SKHYNIXUSDT';
export const HYNIX_SYMBOLS: readonly HynixSymbol[] = ['SKHYUSDT', 'SKHYNIXUSDT'];
export const HYNIX_LABEL: Record<HynixSymbol, string> = { SKHYUSDT: 'ADR', SKHYNIXUSDT: '正股' };
export { HEDGE_TYPES, LEAD_TYPES, OIL_VENUES, VENUE_LABEL, allowedOrderTypes, hedgeVenueFor, type HeldPositions };

export interface HynixForm {
  preset: FormPreset;
  /** Same venue: the venue of both legs. Cross venue: the first leg's venue. */
  venue: OilVenue;
  /** Cross venue: the hedge leg's venue, never the first leg's. Four legs: the second venue. */
  hedgeVenue: OilVenue;
  action: 'open' | 'close';
  /** Same venue: long the premium is long the ADR / short the ordinary share (on open; close takes the same choice back). */
  premium: OilSide;
  /** Four legs: the first venue's premium, unset ('') until picked; cleared with the preset or the venue pair (oil-form.ts fourSpread). */
  fourPremium: OilSide | '';
  /** Same venue: the contract sent first. */
  leadSymbol: HynixSymbol;
  /** Cross venue: the one contract both legs trade. */
  symbol: HynixSymbol;
  /** Cross venue: the first leg's side; the hedge takes the other. */
  leadSide: OilSide;
  /** notional: equal USDT on both legs, sized at the preview's midpoints; quantity (close only): each leg's own contract quantity. */
  sizing: 'notional' | 'quantity';
  notional: string;
  /** Quantity sizing: the first and the hedge leg's quantities, in the order the legs are sent. */
  leadQuantity: string;
  hedgeQuantity: string;
  leadOrderType: OilLeadType;
  /** Four legs: the second venue's lead order type (leadOrderType is the first venue's). */
  peerLeadOrderType: OilLeadType;
  chaseLimit: string;
  /** Two legs: market, or a local chase on Binance or OKX that goes to market after hedgeChaseSeconds (docs/oil.md 13). */
  hedgeOrderType: OilHedgeType;
  hedgeChaseSeconds: string;
  timeoutSeconds: string;
  slippageBps: string;
  /** Lead market or local chase only: the lead split on its step, each batch's hedge in the planned proportion (docs/hynix.md 8.2). */
  batchCount: string;
  batchIntervalSeconds: string;
}

export interface HynixLegIntent { venue: OilVenue; symbol?: HynixSymbol; side: OilSide; orderType: OilLeadType; notional?: string; quantity?: string; limitPrice?: string; chaseTimeoutMs?: number }
export interface HynixIntent {
  market: 'hynix'; preset: OilPreset; symbol?: HynixSymbol; action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number; batches?: { count: number; intervalMs: number };
  legs: [HynixLegIntent, HynixLegIntent];
}
/** Four legs: the first venue's lead and hedge, then the second venue's, equal notional on all four (docs/oil.md 11). */
export interface HynixFourLegIntent {
  market: 'hynix'; preset: 'four-leg'; action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number; batches?: { count: number; intervalMs: number };
  legs: [HynixLegIntent, HynixLegIntent, HynixLegIntent, HynixLegIntent];
}

export const DEFAULT_HYNIX_FORM: HynixForm = {
  preset: 'same-exchange', venue: 'binance', hedgeVenue: 'bybit', action: 'open', premium: 'short', leadSymbol: 'SKHYUSDT', symbol: 'SKHYUSDT', leadSide: 'long',
  sizing: 'notional', notional: '', leadQuantity: '', hedgeQuantity: '', leadOrderType: 'market', fourPremium: '', peerLeadOrderType: 'market', chaseLimit: '', hedgeOrderType: 'market', hedgeChaseSeconds: '10', timeoutSeconds: '60', slippageBps: '',
  batchCount: '1', batchIntervalSeconds: '0',
};

/** The two legs this form describes, first leg first, sized as the form says; the page shows them while the form is filled. */
export function draftHynixLegs(form: HynixForm): [HynixLegIntent, HynixLegIntent] {
  const bound = leadChaseBound(form);
  const size = (quantity: string) => form.sizing === 'notional' ? { notional: form.notional.trim() } : { quantity: quantity.trim() };
  if (form.preset === 'same-exchange') {
    // Long the premium: long the ADR, short the ordinary share.
    const sideOf = (symbol: HynixSymbol): OilSide => (symbol === 'SKHYUSDT') === (form.premium === 'long') ? 'long' : 'short';
    const hedge = other(form.leadSymbol, ['SKHYUSDT', 'SKHYNIXUSDT'] as const);
    return [
      { venue: form.venue, symbol: form.leadSymbol, side: sideOf(form.leadSymbol), orderType: form.leadOrderType, ...size(form.leadQuantity), ...bound },
      { venue: form.venue, symbol: hedge, side: sideOf(hedge), ...hedgeOrder(form), ...size(form.hedgeQuantity) },
    ];
  }
  return [
    { venue: form.venue, side: form.leadSide, orderType: form.leadOrderType, ...size(form.leadQuantity), ...bound },
    { venue: form.hedgeVenue, side: opposite(form.leadSide), ...hedgeOrder(form), ...size(form.hedgeQuantity) },
  ];
}

/** The intent for this form, or the first thing to fix; the executor checks the rest at preview (steps, minimums, caps, books). */
export function hynixFormToIntent(form: HynixForm): { intent: HynixIntent } | { error: string } {
  const sizingError = validateSizing(form);
  if (sizingError) return { error: sizingError };
  const checked = validateCommonIntent(form, { fourLegFn: 'hynixFourLegFormToIntent' });
  if ('error' in checked) return checked;
  const { chaseLimit, ...base } = checked.ok;
  const common = { market: 'hynix' as const, ...base };
  const legs = draftHynixLegs({ ...form, chaseLimit });
  return { intent: form.preset === 'same-exchange' ? { ...common, preset: 'same-exchange', legs } : { ...common, preset: 'cross-exchange', symbol: form.symbol, legs } };
}

/**
 * The four-leg intent for this form: the first venue (venue) takes the premium as picked, the second (hedgeVenue) the
 * opposite, both sending leadSymbol first, equal notional on all four legs. No custom chase limit, as in the oil form.
 */
export function hynixFourLegFormToIntent(form: HynixForm): { intent: HynixFourLegIntent } | { error: string } {
  return buildFourLegIntent(
    form,
    form.fourPremium,
    hynixFormToIntent,
    (base, premium) => ({ ...base, preset: 'same-exchange' as const, chaseLimit: '', hedgeOrderType: 'market' as const, premium }),
    form.sizing !== 'notional' ? '四腿须按每腿相同的名义金额下单' : null,
  );
}

/** The four legs a four-leg form describes for a picked premium, in the intent's order. */
export function draftHynixFourLegs(form: HynixForm, premium: OilSide): [HynixLegIntent, HynixLegIntent, HynixLegIntent, HynixLegIntent] {
  const same = { ...form, preset: 'same-exchange' as const, chaseLimit: '', hedgeOrderType: 'market' as const, sizing: 'notional' as const, premium };
  return [...draftHynixLegs(same), ...draftHynixLegs({ ...same, venue: form.hedgeVenue, premium: opposite(premium), leadOrderType: form.peerLeadOrderType })];
}

/** One line for the confirm dialog and the preview heading, e.g. "开仓四腿 Binance 做空溢价 / Bybit 做多溢价". */
export const describeHynixFourLeg = (intent: HynixFourLegIntent): string => describeFourLegIntent(intent, 'SKHYUSDT', '溢价');

/** One line for the confirm dialog and the preview heading, e.g. "开仓 Binance 做空溢价：空 ADR / 多 正股". */
export const describeHynixIntent = (intent: HynixIntent): string => {
  const name = (symbol: HynixSymbol | undefined) => symbol ? HYNIX_LABEL[symbol] : '';
  return describeDualLegIntent(intent, { primarySymbol: 'SKHYUSDT', spreadWord: '溢价', legLabel: name, crossTitle: name(intent.symbol) });
};

/** The fields that decide which contract and account each leg is: a change to any of them clears the per-leg quantities. */
export const LEG_FIELDS: readonly (keyof HynixForm)[] = ['preset', 'venue', 'hedgeVenue', 'action', 'premium', 'fourPremium', 'leadSymbol', 'symbol', 'leadSide'];

/**
 * Close sizing taken from the positions read: each leg closes what its account holds on that leg's side and contract. A
 * leg whose account has not been read, or holds nothing, gives the reason instead.
 */
export function closeQuantities(form: HynixForm, accounts: readonly HeldPositions[]): { leadQuantity: string; hedgeQuantity: string } | { error: string } {
  const legs = draftHynixLegs(form);
  const held = legs.map(leg => {
    const symbol = leg.symbol ?? form.symbol;
    const side = accounts.find(account => account.venue === leg.venue)?.[leg.side];
    const amount = side ? side[symbol] ?? '0' : null;
    return { leg, symbol, amount };
  });
  const missing = held.find(item => item.amount === null || !(Number(item.amount) > 0));
  if (missing) {
    const where = `${VENUE_LABEL[missing.leg.venue]} ${HYNIX_LABEL[missing.symbol]}${missing.leg.side === 'long' ? '多' : '空'}头`;
    return { error: missing.amount === null ? `${where}持仓尚未读到，请稍后再填` : `${where}没有持仓，不能按持仓平仓` };
  }
  return { leadQuantity: held[0]!.amount!, hedgeQuantity: held[1]!.amount! };
}
