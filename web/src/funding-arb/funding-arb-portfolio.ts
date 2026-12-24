import { fromUnits, units } from '../../../src/decimal.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import { closestLiquidation, fresh, type Holding } from '../../../src/funding-arb/portfolio.ts';
import { settlementOf, type FundingBudget } from '../../../src/funding-arb/portfolio-allocation.ts';
import type { FundingArbOpportunityRow } from '../../../src/funding-arb/types.ts';
import { FUNDING_RULE_VENUES, type NativePair } from '../../../src/native-contracts.ts';
import type { OilJob } from '../dual-leg/oil-types.ts';
import { fundingArbNativeHref } from './funding-arb-form.ts';
import { nativePair } from '../native-spread/native-spread-form.ts';
import type { FundingDraft } from './funding-arb-portfolio-draft.ts';

export { stageFundingDraft } from './funding-arb-portfolio-draft.ts';

/** Indicative quantity only. The native preview verifies contract sizes and common step. */
function draftQuantity(cap: number, ask: number, protection: number) {
  const price = units(ask.toFixed(18));
  if (price <= 0n) return null;
  const quantity = units(String(cap)) * units('10000') / (price * BigInt(10_000 + protection));
  if (quantity <= 0n) return null;
  const step = 10n ** BigInt(Math.max(0, quantity.toString().length - 2));
  return fromUnits(quantity - quantity % step);
}

export function fundingDraftFor(row: FundingArbOpportunityRow, cap = row.economics.notional, now = Date.now()): FundingDraft | null {
  const href = fundingArbNativeHref(row);
  const pair = nativePair(row.symbol + 'USDT', row.longVenue, row.shortVenue);
  const e = row.economics;
  // Match the execution service's age and settlement boundary. A recent sample from the
  // preceding funding period cannot be used to initialize the next period's trigger.
  const currentRate = (at: number, next: number | null, hours: number | null) =>
    Number.isFinite(at) && at > 0 && at <= now + 1000 && now - at <= 120_000
    && hours !== null && hours >= 1 && hours <= 24 && next !== null && next > now && at >= next - hours * 3_600_000;
  if (!pair || !href || !FUNDING_RULE_VENUES.includes(pair.longVenue) || !FUNDING_RULE_VENUES.includes(pair.shortVenue)
    || row.category !== 'crypto' || row.longQuoteCurrency !== 'USDT' || row.shortQuoteCurrency !== 'USDT'
    || row.longMarketStatus !== 'open' || row.shortMarketStatus !== 'open'
    || ![row.longBidAskAt, row.shortBidAskAt].every(at => at != null && at <= now + 1000 && now - at <= 30_000)
    || !currentRate(row.longFundingAt, row.longNextFundingAt, row.longIntervalHours)
    || !currentRate(row.shortFundingAt, row.shortNextFundingAt, row.shortIntervalHours)
    || !row.longBid || !row.longAsk || !row.shortBid || !row.shortAsk
    || ![row.longBid, row.longAsk, row.shortBid, row.shortAsk].every(n => Number.isFinite(n) && n < 1e21)
    || row.longBid > row.longAsk || row.shortBid > row.shortAsk || row.longBid <= 0 || row.shortBid <= 0
    || !Number.isFinite(cap) || cap <= 0 || cap > e.notional || row.book.ratioGuarded || row.book.openSpreadBps === null
    || !(row.netAnn >= 0.0001 && row.netAnn <= 10)
    || !(e.status === 'verified' && e.feasible && e.depthStatus === 'verified' && fresh(e.depthAt, now, 10_000)
      || e.status === 'estimated' && e.depthStatus === 'pending')
    || e.netUsd === null || !(e.netUsd > 0) || row.cost.execMode !== 'taker') return null;
  // Native percentages use the long trade price, not the monitor's two-venue midpoint.
  const open = (row.shortBid / row.longAsk - 1) * 100;
  const exit = (row.shortAsk / row.longBid - 1) * 100;
  if (!Number.isFinite(open) || !Number.isFinite(exit) || exit > 10 || open <= -99.9) return null;
  const protection = Math.max(1, Math.ceil(e.slippageBps));
  if (!Number.isInteger(protection) || protection > 1000) return null;
  const quantity = draftQuantity(cap, Math.max(row.longAsk, row.shortAsk), protection);
  if (!quantity) return null;
  return { href, form: {
    ...pair, mode: 'auto', sizingMode: 'fixed', rounds: '1', budget: String(cap), quantity,
    open: open.toFixed(4), close: (open - 0.1).toFixed(4), slippage: String(protection),
    funding: { openAnnPct: (row.netAnn * 100).toFixed(2), closeAnnPct: '0', exitSpreadCapPercent: exit.toFixed(4) },
  } };
}

export interface FundingDesk {
  error: string | null;
  transport: 'live' | 'simulated';
  venues: string[];
  portfolio?: NativePortfolioView;
  rules: { ticket: NativePair; phase: string }[];
  jobs: OilJob[];
}

const numeric = (s: string | null) => s && Number.isFinite(Number(s)) ? Number(s) : null;
const cleanBase = (symbol: string) => symbol.replace(/USDT$/, '');

/** Never use a masked account identifier to join the native and asset views. */
export function nativeFundingView(desk: FundingDesk | null, now: number) {
  const portfolio = desk?.portfolio;
  const budgets: FundingBudget[] = [], holdings: Holding[] = [], issues: string[] = [];
  if (!portfolio || !desk || desk.error) return { budgets, holdings, issues: ['原生账户尚未核实'] };
  const maxAge = 2 * portfolio.readEveryMs + portfolio.timeoutMs;
  const liveVenues = new Set<string>();
  const deskVenues = new Set<string>(desk.venues);
  const venueAccountCounts = new Map<string, number>();
  for (let i = 0; i < portfolio.accounts.length; i++) {
    const v = portfolio.accounts[i]!.venue;
    venueAccountCounts.set(v, (venueAccountCounts.get(v) ?? 0) + 1);
  }
  const ruleJobBlockedByVenue = new Map<string, string[]>();
  const pushVenueBlocked = (venue: string, base: string) => {
    let list = ruleJobBlockedByVenue.get(venue);
    if (!list) {
      list = [];
      ruleJobBlockedByVenue.set(venue, list);
    }
    list.push(base);
  };
  for (let i = 0; i < desk.rules.length; i++) {
    const r = desk.rules[i]!;
    if (r.phase === 'ended') continue;
    const base = cleanBase(r.ticket.symbol);
    pushVenueBlocked(r.ticket.longVenue, base);
    if (r.ticket.shortVenue !== r.ticket.longVenue) pushVenueBlocked(r.ticket.shortVenue, base);
  }
  for (let i = 0; i < desk.jobs.length; i++) {
    const job = desk.jobs[i]!;
    if (!job.locked && !job.strategyPending) continue;
    for (let j = 0; j < job.legs.length; j++) {
      const leg = job.legs[j]!;
      pushVenueBlocked(leg.venue, cleanBase(leg.symbol));
    }
  }

  for (const account of portfolio.accounts) {
    const { venue, positions, balance } = account;
    if (venue === 'hl-xyz') continue;
    if (!deskVenues.has(venue) || !fresh(positions.receivedAt, now, maxAge) || !positions.data || positions.error
      || venueAccountCounts.get(venue) !== 1) {
      issues.push(`${venue} 原生持仓未核实`);
      continue;
    }
    liveVenues.add(venue);
    const currency = settlementOf(venue);
    const data = balance.data;
    const available = data?.currency === currency
      ? data.available ?? (venue === 'bitget' && currency === 'USDT' ? data.usdt?.available : null)
      : data?.currency === 'USD' && currency === 'USDT' ? data.usdt?.available : null;
    if (!fresh(balance.receivedAt, now, maxAge) || balance.error || !available || numeric(available) === null) {
      issues.push(`${venue} 可用 ${currency} 未核实`);
      continue;
    }
    const extraBlocked = ruleJobBlockedByVenue.get(venue);
    const blocked = new Array<string>(positions.data.length + (extraBlocked ? extraBlocked.length : 0));
    for (let i = 0; i < positions.data.length; i++) {
      const p = positions.data[i]!;
      blocked[i] = p.canonicalBase ?? cleanBase(p.symbol);
    }
    if (extraBlocked) {
      for (let i = 0; i < extraBlocked.length; i++) {
        blocked[positions.data.length + i] = extraBlocked[i]!;
      }
    }
    budgets.push({ id: `native-${venue}-${account.accountId}`, venue, label: account.accountId, native: true,
      budget: available, notionalLimit: '', blocked });
  }
  for (const pair of portfolio.pairs) {
    const { base, long, short, longVenue, shortVenue } = pair;
    if (longVenue === 'hl-xyz' || shortVenue === 'hl-xyz' || !liveVenues.has(longVenue) || !liveVenues.has(shortVenue)
      || !pair.tradableNative || pair.assetClass !== 'crypto' || pair.crossSettlement || pair.quoteCurrency !== 'USDT') {
      issues.push(`${base} · ${longVenue} / ${shortVenue} 非同币 USDT 加密永续或持仓未核实`);
      continue;
    }
    holdings.push({
      base, longVenue, shortVenue, quantity: pair.matchedQuantity,
      longAccount: longVenue + ' · ' + long.accountId, shortAccount: shortVenue + ' · ' + short.accountId,
      longSymbol: long.venueSymbol, shortSymbol: short.venueSymbol,
      longEntry: numeric(long.entryPrice), shortEntry: numeric(short.entryPrice), floating: numeric(pair.unrealizedPnl),
      liquidationDistance: closestLiquidation(long, short),
      cash: null, note: (pair.ruleId ? '自动规则管理中。' : '') + '仅核对匹配数量，执行账户没有本轮实收与手续费明细。',
    });
  }
  if (portfolio.unmatched.length) issues.push(`原生账户另有 ${portfolio.unmatched.length} 条未配对仓位`);
  return { budgets, holdings, issues };
}
