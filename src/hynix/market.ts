// SK hynix market display for the service page (docs/hynix.md): the ADR and ordinary-share books on each configured venue and
// the accounts' hynix positions, read the same way as oil's, and the two legs' notional balance per venue (section 7.4). The
// spread rules judge on these books (docs/hynix.md 8.2); a preview and a send read their own.
import { ContractError, HYNIX_ADR, HYNIX_ORDINARY, HYNIX_SYMBOLS, VENUE_NAMES, parseInstrument, type Instrument, type PositionSide, type Venue } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { isZero, mul } from '../decimal.ts';
import { createMarketReader, type BookSlot, type MarketReadConnector, type MarketReadOptions } from '../dual-leg/market-reader.ts';
import { MARKET_READ_MS, MARKET_TIMEOUT_MS, POSITIONS_READ_MS, POSITIONS_TIMEOUT_MS, boundedRead } from '../dual-leg/read-timing.ts';
import type { RebalanceHeldLeg } from '../legs/rebalance-policy.ts';
import { balanceLevel, baseToContracts, offsetCrossVenuePositions, pairBalance, rebalanceOrder, type BalanceLevel, type BalanceThresholds, type ContractSides, type PairBalance, type RebalanceOrder, type VenueBaseHoldings } from './balance.ts';
import { midOf, premiumPercent } from './sizing.ts';

/** Contract rules change rarely: a good read is kept this long before it is read again (a failed one is retried next round). */
export const RULES_READ_MS = 10 * 60_000;
/** After this long with continuous refresh failures, cached rules are no longer trusted for balance or cross-rebalance. */
export const RULES_MAX_STALE_MS = 6 * RULES_READ_MS;
const CROSS_REBALANCE_DISABLED = '存在跨所对冲仓位，不能直接按单所原始持仓调平；请先人工核对';

interface HynixMarketOptions extends MarketReadOptions {
  connectors: readonly (MarketReadConnector & Pick<VenueConnector, 'instrument'>)[];
}

type Rules = Pick<Instrument, 'contractSize' | 'quantityStep' | 'minQuantity'>;
interface RulesSlot { rules: Rules | null; readAt: number | null; failedAt: number | null; error: string | null }

/** One cross-venue same-contract offset deducted from a venue before evaluating single-venue pair balance. */
export interface CrossVenueOffset {
  symbol: string;
  side: PositionSide;
  /** Deducted quantity in this venue's contract units. */
  quantity: string;
  counterparty: Venue;
}

/** One external peer venue's hynix holdings snapshot (in base units) for cross-venue netting. */
export interface CrossVenuePeerSnapshot {
  venue: Venue;
  /** True when the peer's latest snapshot is present, error-free and within its freshness window. */
  ok: boolean;
  /** True before the peer has completed its first position read. */
  neverRead: boolean;
  /** Human-readable reason when ok is false. */
  reason: string | null;
  /** Base-unit holdings from the latest valid snapshot (null when unread or unavailable). */
  holdings: Readonly<Record<string, ContractSides>> | null;
}

/** One venue's balance row. Amounts stay exact decimal strings; the page rounds them for display. */
export type BalanceRow = { venue: Venue; positionsAt: number | null; quotesAt: number | null } & (
  | { status: 'unavailable'; reason: string }
  | (PairBalance & {
      level: BalanceLevel;
      crossOffsets?: CrossVenueOffset[];
      suggest?: { reduce: RebalanceOrder | { error: string }; add: RebalanceOrder | { error: string } };
    })
);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);
const CONTRACT_LABELS: Record<string, string> = { [HYNIX_ADR]: 'ADR', [HYNIX_ORDINARY]: '正股' };
const SIDE_LABELS: Record<PositionSide, string> = { long: '多头', short: '空头' };

function formatPeerUnavailable(peers: readonly Pick<CrossVenuePeerSnapshot, 'venue' | 'reason'>[]): string {
  return `跨所对家持仓不可用：${peers.map(peer => `${VENUE_NAMES[peer.venue]}（${peer.reason ?? '持仓不可用'}）`).join('；')}`;
}

function hasAnyHolding(holdings: Readonly<Record<string, ContractSides>>): boolean {
  return HYNIX_SYMBOLS.some(symbol => !isZero(holdings[symbol]?.long ?? '0') || !isZero(holdings[symbol]?.short ?? '0'));
}

function hasOppositeHolding(peerHoldings: Readonly<Record<string, ContractSides>> | null, ownHoldings: Readonly<Record<string, ContractSides>>): boolean {
  if (peerHoldings === null) return true;
  return HYNIX_SYMBOLS.some(symbol => {
    const ownLong = !isZero(ownHoldings[symbol]?.long ?? '0'), ownShort = !isZero(ownHoldings[symbol]?.short ?? '0');
    const peerLong = !isZero(peerHoldings[symbol]?.long ?? '0'), peerShort = !isZero(peerHoldings[symbol]?.short ?? '0');
    return (ownLong && peerShort) || (ownShort && peerLong);
  });
}

/**
 * Same venue: the ADR's premium over a tenth of the ordinary share, in percent. mid from both midpoints; sell = ADR bid
 * against the ordinary ask (sell the ADR, buy the share: what shorting the premium gets); buy = ADR ask against the
 * ordinary bid (what going long the premium costs). Across venues: one contract's first bid − second ask and back for every two venues, USDT.
 */
export function createHynixMarket(options: HynixMarketOptions) {
  const reader = createMarketReader({ ...options, symbols: HYNIX_SYMBOLS });
  const { venues, slot, book, oldest } = reader;
  const now = options.now ?? Date.now;
  const quoteTimeoutMs = options.quoteTimeoutMs ?? MARKET_TIMEOUT_MS, positionsTimeoutMs = options.positionsTimeoutMs ?? POSITIONS_TIMEOUT_MS;
  const mid = (item: BookSlot): string | null => item.error === null && item.bid !== null && item.ask !== null ? midOf(item.bid, item.ask) : null;
  function view() {
    return {
      ...reader.header(),
      books: venues.flatMap(venue => HYNIX_SYMBOLS.map(symbol => book(venue, symbol))),
      sameExchange: venues.map(venue => {
        const adr = slot(venue, HYNIX_ADR), ordinary = slot(venue, HYNIX_ORDINARY);
        const valid = adr.error === null && ordinary.error === null;
        const adrMid = mid(adr), ordinaryMid = mid(ordinary);
        return {
          venue,
          premium: valid && adrMid !== null && ordinaryMid !== null ? premiumPercent(adrMid, ordinaryMid) : null,
          sell: valid && adr.bid !== null && ordinary.ask !== null ? premiumPercent(adr.bid, ordinary.ask) : null,
          buy: valid && adr.ask !== null && ordinary.bid !== null ? premiumPercent(adr.ask, ordinary.bid) : null,
          receivedAt: valid ? oldest(adr, ordinary) : null,
        };
      }),
      crossExchange: reader.crossExchange(),
    };
  }

  const rules = new Map<string, RulesSlot>(options.connectors.flatMap(connector => HYNIX_SYMBOLS.map(symbol => [`${connector.venue}:${symbol}`, { rules: null, readAt: null, failedAt: null, error: null }] as const)));
  const staleRulesError = (slot: RulesSlot | undefined, time: number): string | null => (
    slot && slot.error !== null && slot.readAt !== null && time - slot.readAt >= RULES_MAX_STALE_MS ? slot.error : null
  );
  async function refreshRules(): Promise<void> {
    await Promise.all(options.connectors.flatMap(connector => HYNIX_SYMBOLS.map(async symbol => {
      const target = rules.get(`${connector.venue}:${symbol}`)!;
      const age = target.readAt !== null ? now() - target.readAt : Infinity;
      if (target.readAt !== null && target.error === null && age >= 0 && age < RULES_READ_MS) return;
      try {
        const { contractSize, quantityStep, minQuantity } = parseInstrument(await boundedRead(signal => connector.instrument(symbol, { signal }), positionsTimeoutMs), connector.venue, symbol);
        Object.assign(target, { rules: { contractSize, quantityStep, minQuantity }, readAt: now(), error: null });
      } catch (error) { Object.assign(target, { failedAt: now(), error: message(error) }); }
    })));
  }
  /** The accounts' positions and, in the same round, the contract rules the balance needs (not on the 3 s book loop). */
  async function refreshPositions(): Promise<void> {
    await Promise.all([reader.refreshPositions(), refreshRules()]);
  }

  type PositionsAccount = ReturnType<typeof reader.positionsView>['accounts'][number];

  function oilPeerState(account: PositionsAccount, time: number, positionsMaxAge: number): CrossVenuePeerSnapshot {
    const venue = account.venue;
    if (account.receivedAt === null || account.long === null || account.short === null) {
      return { venue, ok: false, neverRead: true, reason: account.error ? `持仓尚未读到（${account.error}）` : '持仓尚未读到', holdings: null };
    }
    let missingRule: string | null = null;
    const holdings: Record<string, ContractSides> = {};
    for (const symbol of HYNIX_SYMBOLS) {
      const longContracts = account.long[symbol] ?? '0', shortContracts = account.short[symbol] ?? '0';
      const hasPos = !isZero(longContracts) || !isZero(shortContracts);
      const slotEntry = rules.get(`${venue}:${symbol}`);
      const contractSize = slotEntry?.rules?.contractSize ?? null;
      if (hasPos && (contractSize === null || staleRulesError(slotEntry, time) !== null)) {
        missingRule = symbol;
        break;
      }
      holdings[symbol] = {
        long: !isZero(longContracts) ? mul(longContracts, contractSize!) : '0',
        short: !isZero(shortContracts) ? mul(shortContracts, contractSize!) : '0',
      };
    }
    const validHoldings = missingRule === null ? holdings : null;
    if (account.error !== null) return { venue, ok: false, neverRead: false, reason: `持仓最近一次读取失败：${account.error}`, holdings: validHoldings };
    if (time - account.receivedAt > positionsMaxAge) return { venue, ok: false, neverRead: false, reason: '持仓读数已过期', holdings: validHoldings };
    if (missingRule !== null) {
      const error = rules.get(`${venue}:${missingRule}`)?.error;
      return { venue, ok: false, neverRead: false, reason: `${missingRule} 合约规则未读到${error ? `（${error}）` : ''}`, holdings: null };
    }
    return { venue, ok: true, neverRead: false, reason: null, holdings: validHoldings };
  }

  function mergePeerStates(accounts: readonly PositionsAccount[], peers: readonly CrossVenuePeerSnapshot[], time: number, positionsMaxAge: number): CrossVenuePeerSnapshot[] {
    const seen = new Set<Venue>();
    const merged: CrossVenuePeerSnapshot[] = [];
    for (const account of accounts) {
      seen.add(account.venue);
      merged.push(oilPeerState(account, time, positionsMaxAge));
    }
    for (const peer of peers) {
      if (seen.has(peer.venue)) continue;
      seen.add(peer.venue);
      merged.push(peer);
    }
    return merged;
  }

  /**
   * One row per configured account (one per venue). A row with positions or either book missing, failed or older than two
   * read spacings plus a timeout, or without both contracts' rules, is unavailable: no reading and no suggestion.
   * Cross-venue opposing positions in the same contract (across oil accounts and optional external peers) are deducted
   * before evaluating single-venue balance so cross-exchange arbitrage legs are not flagged as single-venue imbalances.
   */
  function balanceView(settings: BalanceThresholds, peers: readonly CrossVenuePeerSnapshot[] = []): BalanceRow[] {
    const time = now();
    const quoteMaxAge = 2 * MARKET_READ_MS + quoteTimeoutMs, positionsMaxAge = 2 * POSITIONS_READ_MS + positionsTimeoutMs;
    const accounts = reader.positionsView().accounts;
    const peerStates = mergePeerStates(accounts, peers, time, positionsMaxAge);
    const healthyHoldings: VenueBaseHoldings[] = [];
    const unhealthyPeers: CrossVenuePeerSnapshot[] = [];
    for (const peer of peerStates) {
      if (peer.ok && peer.holdings !== null) healthyHoldings.push({ venue: peer.venue, holdings: peer.holdings });
      else unhealthyPeers.push(peer);
    }
    const netByVenue = new Map(offsetCrossVenuePositions(HYNIX_SYMBOLS, healthyHoldings).map(item => [item.venue, item] as const));
    const peerByVenue = new Map(peerStates.map(peer => [peer.venue, peer] as const));

    return accounts.map((account): BalanceRow => {
      const venue = account.venue, adr = slot(venue, HYNIX_ADR), ordinary = slot(venue, HYNIX_ORDINARY);
      const base = { venue, positionsAt: account.receivedAt, quotesAt: oldest(adr, ordinary) };
      const unavailable = (reason: string): BalanceRow => ({ ...base, status: 'unavailable', reason });
      if (account.receivedAt === null || account.long === null || account.short === null) return unavailable(account.error ? `持仓尚未读到（${account.error}）` : '持仓尚未读到');
      if (account.error !== null) return unavailable(`持仓最近一次读取失败：${account.error}`);
      if (time - account.receivedAt > positionsMaxAge) return unavailable('持仓读数已过期');
      for (const [symbol, item] of [[HYNIX_ADR, adr], [HYNIX_ORDINARY, ordinary]] as const) {
        if (item.bid === null || item.ask === null || item.receivedAt === null) return unavailable(item.error ? `${symbol} 盘口未取得（${item.error}）` : `${symbol} 盘口未取得`);
        if (item.error !== null) return unavailable(`${symbol} 盘口最近一次读取失败：${item.error}`);
        const quoteAt = Math.min(item.sourceAt ?? item.receivedAt, item.receivedAt);
        if (time - quoteAt > quoteMaxAge) return unavailable(`${symbol} 盘口已过期`);
      }
      const adrSlot = rules.get(`${venue}:${HYNIX_ADR}`), ordinarySlot = rules.get(`${venue}:${HYNIX_ORDINARY}`);
      const adrRules = adrSlot?.rules, ordinaryRules = ordinarySlot?.rules;
      for (const [symbol, slotEntry] of [[HYNIX_ADR, adrSlot], [HYNIX_ORDINARY, ordinarySlot]] as const) {
        if (!slotEntry?.rules) { const error = slotEntry?.error; return unavailable(`${VENUE_NAMES[venue]} ${symbol} 合约规则未读到${error ? `（${error}）` : ''}`); }
        const staleErr = staleRulesError(slotEntry, time);
        if (staleErr !== null) return unavailable(`${VENUE_NAMES[venue]} ${symbol} 合约规则持续刷新失败（${staleErr}）`);
      }
      const rawHoldings = peerByVenue.get(venue)?.holdings;
      if (!rawHoldings || !hasAnyHolding(rawHoldings)) return { ...base, status: 'none', level: 'ok' };
      const net = netByVenue.get(venue)!;
      const contractSizeOf = (symbol: string): string => symbol === HYNIX_ADR ? adrRules!.contractSize : ordinaryRules!.contractSize;
      const held = (symbol: string, item: BookSlot, contract: Rules) => ({
        symbol,
        long: baseToContracts(net.residual[symbol]!.long, contract.contractSize),
        short: baseToContracts(net.residual[symbol]!.short, contract.contractSize),
        price: mid(item)!,
        contractSize: contract.contractSize,
      });
      const balance = pairBalance(held(HYNIX_ADR, adr, adrRules!), held(HYNIX_ORDINARY, ordinary, ordinaryRules!));
      const otherUnhealthy = unhealthyPeers.filter(peer => peer.venue !== venue);
      if (otherUnhealthy.length > 0 && (balance.status === 'unpaired' || net.offsets.length > 0)) {
        return unavailable(formatPeerUnavailable(otherUnhealthy));
      }
      if (balance.status === 'paired' && otherUnhealthy.length > 0) {
        const blocking = otherUnhealthy.filter(peer => peer.neverRead || hasOppositeHolding(peer.holdings, rawHoldings));
        if (blocking.length > 0) return unavailable(formatPeerUnavailable(blocking));
      }
      const crossOffsets: CrossVenueOffset[] = net.offsets.map(offset => ({
        symbol: offset.symbol,
        side: offset.side,
        quantity: baseToContracts(offset.baseQuantity, contractSizeOf(offset.symbol)),
        counterparty: offset.counterparty,
      }));
      const level = balanceLevel(balance, settings);
      const offsetField = crossOffsets.length ? { crossOffsets } : {};
      if (balance.status !== 'paired') return { ...base, ...balance, level, ...offsetField };
      if (crossOffsets.length > 0) {
        const blocked = { error: CROSS_REBALANCE_DISABLED };
        return { ...base, ...balance, level, ...offsetField, suggest: { reduce: blocked, add: blocked } };
      }
      const instruments = { [HYNIX_ADR]: adrRules!, [HYNIX_ORDINARY]: ordinaryRules! };
      return { ...base, ...balance, level, suggest: { reduce: rebalanceOrder(balance, 'reduce', instruments), add: rebalanceOrder(balance, 'add', instruments) } };
    });
  }

  /**
   * Synchronous fail-closed guard for single-venue manual rebalance (L205): refuses with 503 if any other configured peer
   * cannot be verified fresh, and with 409 if this venue's holdings have any cross-venue same-contract hedge.
   */
  function checkCrossRebalance(venue: Venue, held?: readonly RebalanceHeldLeg[], peers: readonly CrossVenuePeerSnapshot[] = []): void {
    const time = now();
    const positionsMaxAge = 2 * POSITIONS_READ_MS + positionsTimeoutMs;
    const accounts = reader.positionsView().accounts;
    const peerStates = mergePeerStates(accounts, peers, time, positionsMaxAge);
    const otherPeers = peerStates.filter(peer => peer.venue !== venue);
    const unhealthy = otherPeers.filter(peer => !peer.ok || peer.holdings === null);
    if (unhealthy.length > 0) {
      throw new ContractError(503, 'rebalance_cross_unavailable', `无法核对跨所海力士持仓（${formatPeerUnavailable(unhealthy)}），暂不能手动调平`);
    }
    if (otherPeers.length === 0) return;

    let ownHoldings: Readonly<Record<string, ContractSides>>;
    if (held !== undefined) {
      const bySymbol = new Map(held.map(item => [item.symbol, item] as const));
      const built: Record<string, ContractSides> = {};
      for (const symbol of HYNIX_SYMBOLS) {
        const entry = bySymbol.get(symbol);
        const longContracts = entry?.long ?? '0', shortContracts = entry?.short ?? '0';
        const hasPos = !isZero(longContracts) || !isZero(shortContracts);
        const slotEntry = rules.get(`${venue}:${symbol}`);
        const staleErr = entry?.contractSize === undefined ? staleRulesError(slotEntry, time) : null;
        const contractSize = entry?.contractSize ?? (staleErr === null ? slotEntry?.rules?.contractSize ?? null : null);
        if (hasPos && contractSize === null) {
          throw new ContractError(
            503,
            'rebalance_cross_unavailable',
            staleErr
              ? `${VENUE_NAMES[venue]} ${symbol} 合约规则已过期（${staleErr}），无法核对跨所海力士持仓`
              : `${VENUE_NAMES[venue]} ${symbol} 合约规则未读到，无法核对跨所海力士持仓`,
          );
        }
        built[symbol] = {
          long: !isZero(longContracts) ? mul(longContracts, contractSize!) : '0',
          short: !isZero(shortContracts) ? mul(shortContracts, contractSize!) : '0',
        };
      }
      ownHoldings = built;
    } else {
      const ownPeer = peerStates.find(peer => peer.venue === venue);
      if (!ownPeer || !ownPeer.ok || ownPeer.holdings === null) return;
      ownHoldings = ownPeer.holdings;
    }

    const results = offsetCrossVenuePositions(HYNIX_SYMBOLS, [
      { venue, holdings: ownHoldings },
      ...otherPeers.map(peer => ({ venue: peer.venue, holdings: peer.holdings! })),
    ]);
    const ownResult = results.find(item => item.venue === venue);
    if (ownResult && ownResult.offsets.length > 0) {
      const detail = ownResult.offsets.map(item => `${CONTRACT_LABELS[item.symbol] ?? item.symbol} ${SIDE_LABELS[item.side]}对 ${VENUE_NAMES[item.counterparty]}`).join('、');
      throw new ContractError(409, 'rebalance_cross_conflict', `${VENUE_NAMES[venue]} 存在跨所对冲海力士仓位（${detail}），禁止直接按单所原始持仓调平；请先人工核对`);
    }
  }

  return { refreshQuotes: reader.refreshQuotes, refreshPositions, view, positionsView: reader.positionsView, balanceView, checkCrossRebalance };
}
export type HynixMarket = ReturnType<typeof createHynixMarket>;
