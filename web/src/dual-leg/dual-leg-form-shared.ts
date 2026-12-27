// Shared dual-leg form types, venue/order-type rules, validation and four-leg intent builder used by
// oil-form.ts, hynix-form.ts and goldoil-form.ts. Kept free of the DOM so server-side tests import it.

export type OilVenue = 'binance' | 'bybit' | 'okx' | 'variational';
export type OilSide = 'long' | 'short';
export type OilPreset = 'same-exchange' | 'cross-exchange';
/** The form's presets: four-leg is two same-venue pairs on two venues, sent as one POST /api/four-leg/preview (docs/oil.md 11). */
export type FormPreset = OilPreset | 'four-leg';
export type OilLeadType = 'market' | 'chase' | 'local-chase';
export type OilHedgeType = 'market' | 'local-chase';

/** The lead order types a venue offers: Bybit chases with its own strategy, Binance and OKX with the executor's post-only orders. */
export const LEAD_TYPES: Record<OilVenue, readonly (readonly [OilLeadType, string])[]> = {
  binance: [['market', '市价'], ['local-chase', '本地追价']],
  bybit: [['market', '市价'], ['chase', '追价策略']],
  okx: [['market', '市价'], ['local-chase', '本地追价']],
  variational: [['market', '市价']],
};
export const leadTypeAllowed = (venue: OilVenue, type: OilLeadType): boolean => LEAD_TYPES[venue].some(([key]) => key === type);
/** The hedge order types a venue offers: a local chase (going to market once its time is up) on Binance and OKX only. */
export const HEDGE_TYPES: Record<OilVenue, readonly (readonly [OilHedgeType, string])[]> = {
  binance: [['market', '市价'], ['local-chase', '本地追价']],
  bybit: [['market', '市价']],
  okx: [['market', '市价'], ['local-chase', '本地追价']],
  variational: [['market', '市价']],
};
export const hedgeTypeAllowed = (venue: OilVenue, type: OilHedgeType): boolean => HEDGE_TYPES[venue].some(([key]) => key === type);
/** The hedge leg's venue of a two-leg form: the one venue of a same-venue pair, the other venue across venues. */
export const hedgeVenueOf = (form: { preset: FormPreset; venue: OilVenue; hedgeVenue: OilVenue }): OilVenue => form.preset === 'cross-exchange' ? form.hedgeVenue : form.venue;
/** The hedge leg's order fields; a chasing hedge carries its chase time in milliseconds. */
export const hedgeOrder = (form: { hedgeOrderType: OilHedgeType; hedgeChaseSeconds: string }): { orderType: OilHedgeType; chaseTimeoutMs?: number } =>
  form.hedgeOrderType === 'local-chase' ? { orderType: 'local-chase', chaseTimeoutMs: Number(form.hedgeChaseSeconds.trim()) * 1000 } : { orderType: 'market' };
/** The order types put back to market where the venue they now sit on does not offer them (a lead or hedge venue changed). */
export function allowedOrderTypes<T extends { preset: FormPreset; venue: OilVenue; hedgeVenue: OilVenue; leadOrderType: OilLeadType; peerLeadOrderType: OilLeadType; hedgeOrderType: OilHedgeType }>(form: T): T {
  const next = { ...form };
  if (!leadTypeAllowed(next.venue, next.leadOrderType)) next.leadOrderType = 'market';
  if (!leadTypeAllowed(next.hedgeVenue, next.peerLeadOrderType)) next.peerLeadOrderType = 'market';
  if (!hedgeTypeAllowed(hedgeVenueOf(next), next.hedgeOrderType)) next.hedgeOrderType = 'market';
  return next;
}
/** The first thing wrong with a two-leg form's hedge order fields (the executor's parsePairIntent checks the same), or null. */
export function hedgeOrderError(form: { preset: FormPreset; venue: OilVenue; hedgeVenue: OilVenue; hedgeOrderType: OilHedgeType; hedgeChaseSeconds: string }): string | null {
  if (form.hedgeOrderType !== 'local-chase') return null;
  if (!hedgeTypeAllowed(hedgeVenueOf(form), 'local-chase')) return '对冲腿本地追价只用于 Binance 或 OKX';
  const seconds = form.hedgeChaseSeconds.trim();
  return /^[1-9]\d{0,2}$/.test(seconds) && Number(seconds) <= 600 ? null : '对冲追价时限须为 1–600 秒的整数';
}

export const VENUE_LABEL: Record<OilVenue, string> = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX', variational: 'Variational' };
/** Two-leg presets only allow CEX venues across oil, hynix and gold-oil. */
export const OIL_TWO_LEG_VENUES: readonly OilVenue[] = ['binance', 'bybit', 'okx'];
/** Venue order on the page, as the service lists them (contracts.ts VENUES). */
export const OIL_VENUES: readonly OilVenue[] = ['binance', 'bybit', 'okx', 'variational'];
export const isOilVenue = (value: string): value is OilVenue => (OIL_VENUES as readonly string[]).includes(value);
/** The hedge venue a cross-venue form falls back to: the one kept if still valid, else the first other configured venue. */
export const hedgeVenueFor = (venues: readonly OilVenue[], lead: OilVenue, current: OilVenue): OilVenue | null =>
  current !== lead && venues.includes(current) ? current : venues.find(venue => venue !== lead) ?? null;
export const SIDE_LABEL: Record<OilSide, string> = { long: '多', short: '空' };

export const DECIMAL = /^(0|[1-9]\d{0,11})(\.\d{1,8})?$/;
export const INTEGER = /^[1-9]\d{0,6}$/;
export const COUNT = /^(0|[1-9]\d{0,6})$/;
const LOOSE_COUNT = /^\d{1,6}$/;
export const other = <T extends string>(value: T, pair: readonly [T, T]): T => (value === pair[0] ? pair[1] : pair[0]);
export const opposite = (side: OilSide): OilSide => (side === 'long' ? 'short' : 'long');
export const positive = (value: string): boolean => DECIMAL.test(value) && Number(value) > 0;
export const leadChaseBound = (form: { leadOrderType: OilLeadType; chaseLimit: string }): { limitPrice?: string } =>
  form.leadOrderType === 'local-chase' && form.chaseLimit.trim() ? { limitPrice: form.chaseLimit.trim() } : {};

/** The held amounts a position read gives, by side and contract (null: that account's read has not answered). */
export interface HeldPositions { venue: string; long: Record<string, string> | null; short: Record<string, string> | null }
export interface CommonDualLegForm {
  preset: FormPreset; venue: OilVenue; hedgeVenue: OilVenue; action: 'open' | 'close';
  leadOrderType: OilLeadType; chaseLimit: string; hedgeOrderType: OilHedgeType; hedgeChaseSeconds: string;
  batchCount: string; batchIntervalSeconds: string; timeoutSeconds: string; slippageBps: string;
}
export interface ValidatedCommonIntent { action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number; batches?: { count: number; intervalMs: number }; chaseLimit: string }

/** Sizing check shared by notional/quantity dual-leg markets (hynix and gold-oil). */
export function validateSizing(form: { action: 'open' | 'close'; sizing: 'notional' | 'quantity'; notional: string; leadQuantity: string; hedgeQuantity: string }): string | null {
  if (form.action === 'open' && form.sizing !== 'notional') return '开仓须按每腿相同的名义金额下单；按各腿数量只用于平仓';
  if (form.sizing === 'notional') return positive(form.notional.trim()) ? null : '每腿名义金额须为正数 USDT（最多 8 位小数）';
  return positive(form.leadQuantity.trim()) && positive(form.hedgeQuantity.trim()) ? null : '两腿合约数量都须为正数（最多 8 位小数）';
}

/** Validate the common timeout, slippage, lead/hedge order type, cross-venue, chase limit and batching fields. */
export function validateCommonIntent(form: CommonDualLegForm, options: { fourLegFn?: string; strictBatch?: boolean; allowVariational?: boolean } = {}): { ok: ValidatedCommonIntent } | { error: string } {
  const seconds = form.timeoutSeconds.trim();
  if (!INTEGER.test(seconds) || Number(seconds) < 30 || Number(seconds) > 3600) return { error: '最长执行时间须为 30–3600 秒的整数' };
  const bps = form.slippageBps.trim();
  if (bps !== '' && (!INTEGER.test(bps) || Number(bps) > 1000)) return { error: '价格保护须为 1–1000 的整数基点，或留空用默认值' };
  if (!options.allowVariational && (form.venue === 'variational' || (form.preset === 'cross-exchange' && form.hedgeVenue === 'variational'))) {
    return { error: `${VENUE_LABEL.variational} 只用于原油四腿组合，不支持当前交易方式` };
  }
  if (!leadTypeAllowed(form.venue, form.leadOrderType)) {
    return {
      error: form.venue === 'variational'
        ? 'Variational 只支持市价下单'
        : form.leadOrderType === 'chase'
          ? `追价策略只有 Bybit 支持；${VENUE_LABEL[form.venue]} 首腿请选市价或本地追价`
          : '本地追价只用于 Binance 或 OKX 首腿；Bybit 首腿请选追价策略',
    };
  }
  if (form.preset === 'cross-exchange' && form.hedgeVenue === form.venue) return { error: '跨所组合的对冲腿须在另一个交易所' };
  if (options.fourLegFn && form.preset === 'four-leg') return { error: `四腿组合用 ${options.fourLegFn}` };
  const hedgeError = hedgeOrderError(form);
  if (hedgeError) return { error: hedgeError };
  const chaseLimit = form.leadOrderType === 'local-chase' ? form.chaseLimit.trim() : '';
  if (chaseLimit !== '' && !positive(chaseLimit)) return { error: '追价界限须为正数价格，或留空用价格保护界限' };
  const count = options.strictBatch ? form.batchCount.trim() : (form.batchCount.trim() || '1'), interval = form.batchIntervalSeconds.trim() || '0';
  if (!INTEGER.test(count) || Number(count) > 20) return { error: '批次数须为 1–20 的整数' };
  const countPattern = options.strictBatch ? COUNT : LOOSE_COUNT;
  if ((options.strictBatch || Number(count) > 1) && (!countPattern.test(interval) || Number(interval) > 600)) return { error: '批次间隔须为 0–600 秒的整数' };
  if (Number(count) > 1 && form.leadOrderType === 'chase') return { error: '分批只用于首腿市价或本地追价' };
  if ((Number(count) - 1) * Number(interval) >= Number(seconds)) return { error: `${count} 批、每批间隔 ${interval} 秒，总间隔须短于最长执行时间` };
  return { ok: { action: form.action, timeoutMs: Number(seconds) * 1000, ...(bps ? { maxSlippageBps: Number(bps) } : {}), ...(Number(count) > 1 ? { batches: { count: Number(count), intervalMs: Number(interval) * 1000 } } : {}), chaseLimit } };
}

/** Shared four-leg intent builder: first venue takes the picked direction, second takes the opposite, both market-hedged. */
export function buildFourLegIntent<F extends { venue: OilVenue; hedgeVenue: OilVenue; peerLeadOrderType: OilLeadType }, L, I extends { preset: OilPreset; symbol?: unknown; legs: [L, L] }>(
  form: F, direction: OilSide | '', toTwoLeg: (next: F) => { intent: I } | { error: string }, withDirection: (base: F, side: OilSide) => F, preDirectionError?: string | null,
): { intent: Omit<I, 'preset' | 'symbol' | 'legs'> & { preset: 'four-leg'; legs: [L, L, L, L] } } | { error: string } {
  if (form.hedgeVenue === form.venue) return { error: '四腿须选择两个不同的交易所' };
  if (preDirectionError) return { error: preDirectionError };
  if (!direction) return { error: '请先选择方向' };
  const first = toTwoLeg(withDirection(form, direction));
  if ('error' in first) return first;
  const second = toTwoLeg(withDirection({ ...form, venue: form.hedgeVenue, leadOrderType: form.peerLeadOrderType }, opposite(direction)));
  if ('error' in second) return { error: `${VENUE_LABEL[form.hedgeVenue]}：${second.error}` };
  const { preset: _preset, symbol: _symbol, legs, ...common } = first.intent;
  return { intent: { ...common, preset: 'four-leg', legs: [...legs, ...second.intent.legs] } };
}

export function describeDualLegIntent<S extends string>(
  intent: { action: 'open' | 'close'; preset: OilPreset; symbol?: S; legs: readonly { venue: OilVenue; symbol?: S; side: OilSide }[] },
  opts: { primarySymbol: S; spreadWord: string; legLabel: (symbol: S | undefined) => string; crossTitle: string },
): string {
  const action = intent.action === 'open' ? '开仓' : '平仓';
  const legs = intent.legs.map(leg => `${intent.preset === 'cross-exchange' ? VENUE_LABEL[leg.venue] + ' ' : ''}${SIDE_LABEL[leg.side]} ${opts.legLabel(leg.symbol ?? intent.symbol)}`);
  if (intent.preset === 'same-exchange') {
    const primary = intent.legs.find(leg => leg.symbol === opts.primarySymbol);
    return `${action} ${VENUE_LABEL[intent.legs[0]!.venue]} ${primary?.side === 'long' ? '做多' : '做空'}${opts.spreadWord}：${legs.join(' / ')}`;
  }
  return `${action} 跨所 ${opts.crossTitle}：${legs.join(' / ')}`;
}

export function describeFourLegIntent<S extends string>(
  intent: { action: 'open' | 'close'; legs: readonly { venue: OilVenue; symbol?: S; side: OilSide }[] },
  primarySymbol: S, spreadWord: string,
): string {
  const pair = (index: number) => `${VENUE_LABEL[intent.legs[index]!.venue]} ${intent.legs.slice(index, index + 2).find(leg => leg.symbol === primarySymbol)?.side === 'long' ? '做多' : '做空'}${spreadWord}`;
  return `${intent.action === 'open' ? '开仓' : '平仓'}四腿 ${pair(0)} / ${pair(2)}`;
}

export const PREVIEW_EXPIRED_TITLE = '预览已过期，请返回重新生成预览';

/** 1s countdown state for live order/rebalance preview cards: <=5s turns amber, <=0ms marks expired. */
export function previewCountdown(
  expiresAt: number,
  now: number,
): { expired: boolean; remainSec: number; urgent: boolean; text: string } {
  const remainingMs = expiresAt - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return { expired: true, remainSec: 0, urgent: true, text: '已过期' };
  }
  const remainSec = Math.ceil(remainingMs / 1_000);
  return { expired: false, remainSec, urgent: remainSec <= 5, text: `剩余 ${remainSec}s` };
}

/** Confirm button disabled/title state: expired previews block confirmation unless reconciling an unanswered requestId. */
export function previewConfirmState({
  busy, expired, unknown,
}: {
  busy: boolean; expired: boolean; unknown: boolean;
}): { disabled: boolean; title: string | undefined } {
  const blockedByExpiry = expired && !unknown;
  return {
    disabled: busy || blockedByExpiry,
    title: blockedByExpiry ? PREVIEW_EXPIRED_TITLE : undefined,
  };
}

/** Whether TwoLegInputs renders 4+ columns (per-leg quantity inputs or local-chase extra bound/timeout input). */
export function needsPerLegInputs({
  hasQuantity, leadOrderType, hedgeOrderType,
}: {
  hasQuantity: boolean; leadOrderType: OilLeadType; hedgeOrderType: OilHedgeType;
}): boolean {
  return hasQuantity || leadOrderType === 'local-chase' || hedgeOrderType === 'local-chase';
}

export interface DualLegStripMetric {
  text: string;
  tone: 'positive' | 'negative' | null;
}

export interface DualLegPnlSummary {
  unrealizedPnl?: string | null;
  fundingPnl?: string | null;
}

const STRIP_MONEY_FMT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function formatStripUsdt(raw: string | null | undefined, signed = false): DualLegStripMetric {
  if (raw == null || raw.trim() === '') return { text: '—', tone: null };
  const num = Number(raw);
  if (!Number.isFinite(num)) return { text: '—', tone: null };
  const normalized = Math.abs(num) < 0.00005 ? 0 : num;
  const tone = normalized > 0 ? 'positive' : normalized < 0 ? 'negative' : null;
  const prefix = signed && normalized > 0 ? '+' : '';
  return { text: `${prefix}${STRIP_MONEY_FMT.format(normalized)} USDT`, tone };
}

function sumOptionalStrings(values: readonly (string | null | undefined)[]): string | null {
  let total = 0;
  let count = 0;
  for (const item of values) {
    if (item == null || item.trim() === '') continue;
    const num = Number(item);
    if (!Number.isFinite(num)) return null;
    total += num;
    count++;
  }
  return count > 0 ? String(total) : null;
}

/** Top compact account/margin/uPnL summary strip data derived strictly from existing page state/pnl fields. */
export function summarizeDualLegAccountStrip({
  accounts,
  positionAccounts,
  pnl,
  accountModeLabels,
}: {
  accounts: readonly { venue: string; accountMode: string; accountId: string }[];
  positionAccounts: readonly {
    venue: string;
    openOrders: number | null;
    availableMargin?: string | null;
    equity?: string | null;
    unrealizedPnl?: string | null;
    fundingPnl?: string | null;
  }[];
  pnl?: DualLegPnlSummary | null;
  accountModeLabels: Readonly<Record<string, string>>;
}): {
  accountsText: string;
  marginEquityText: string;
  unrealizedPnl: DualLegStripMetric;
  fundingPnl: DualLegStripMetric;
  openOrdersText: string;
} {
  const accountsText = accounts.length
    ? accounts.map(item => `${VENUE_LABEL[item.venue as OilVenue] ?? item.venue}（${accountModeLabels[item.accountMode] ?? item.accountMode}）`).join(' · ')
    : '未配置';
  const marginParts = positionAccounts.flatMap(item => {
    const avail = item.availableMargin != null && item.availableMargin.trim() !== '' ? formatStripUsdt(item.availableMargin).text.replace(/ USDT$/, '') : null;
    const eq = item.equity != null && item.equity.trim() !== '' ? formatStripUsdt(item.equity).text.replace(/ USDT$/, '') : null;
    if (avail === null && eq === null) return [];
    const venue = VENUE_LABEL[item.venue as OilVenue] ?? item.venue;
    return [`${venue} ${avail ?? '—'} / ${eq ?? '—'} USDT`];
  });
  const marginEquityText = marginParts.length ? marginParts.join(' · ') : '—';
  const rawUnrealized = pnl?.unrealizedPnl !== undefined ? pnl.unrealizedPnl : sumOptionalStrings(positionAccounts.map(item => item.unrealizedPnl));
  const rawFunding = pnl?.fundingPnl !== undefined ? pnl.fundingPnl : sumOptionalStrings(positionAccounts.map(item => item.fundingPnl));
  const knownOrders = positionAccounts.filter(item => typeof item.openOrders === 'number' && Number.isFinite(item.openOrders));
  const openOrdersText = knownOrders.length
    ? `${knownOrders.reduce((acc, item) => acc + (item.openOrders ?? 0), 0)} 笔${knownOrders.length < positionAccounts.length ? '（部分未读）' : ''}`
    : '—';
  return {
    accountsText,
    marginEquityText,
    unrealizedPnl: formatStripUsdt(rawUnrealized, true),
    fundingPnl: formatStripUsdt(rawFunding, true),
    openOrdersText,
  };
}
