import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import Decimal from '../vendor/decimal.mjs';
import { readDex } from './dex.ts';
import { createGateReader } from './gate.ts';
import { createBinanceReader } from './binance.ts';
import { createBitgetReader } from './bitget.ts';
import type { VenueReader } from './venue.ts';
import { compareChainArb } from './estimate.ts';
import { isDepositVenue, parseChainArb, VENUE_NAMES, type ChainArbVenue, type DepositVenue, type ChainArbView } from './model.ts';
import { parseChainArbScan } from './scan-model.ts';
import { createScanCatalog } from './catalog.ts';
import { createChainArbScanner } from './scan.ts';
import { createQuoteBudget } from './quote-budget.ts';
import { createOkxReader } from './okx.ts';
import { assertOkxDirectory, type OkxDirectory } from './okx-network.ts';

// The single-token view and the scanner share the same public sources, metadata cache and request budget.
export function createChainArbMarket({ fetchImpl = fetch, now = Date.now, venueReaders, WebSocketImpl }: {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number; WebSocketImpl?: typeof WebSocket;
  venueReaders?: Record<Exclude<ChainArbVenue, 'okx'>, VenueReader>;
} = {}) {
  const options = { fetchImpl, now };
  const socket = WebSocketImpl ? (url: string) => new WebSocketImpl(url) : undefined;
  const readers = venueReaders ?? {
    gate: { read: createGateReader({ fetcher: fetchImpl, clock: now }), catalog: createScanCatalog(options) },
    binance: createBinanceReader({ ...options, binanceSocket: socket }),
    bitget: createBitgetReader({ ...options, bitgetSocket: socket }),
  };
  const acquire = createQuoteBudget(now), closing = new AbortController();
  async function quote(raw: unknown, signal: AbortSignal, scanning: boolean, reader: VenueReader): Promise<ChainArbView> {
    const input = parseChainArb(raw);
    signal.throwIfAborted();
    const stop = new AbortController();
    // A scan's batch bounds its wait. A page request keeps its original 12-second end-to-end deadline.
    const waiting = anySignal([stop.signal, signal, closing.signal], scanning ? undefined : 12_000);
    let release: (() => void) | undefined;
    try {
      release = await acquire(waiting, scanning);
      const life = scanning ? anySignal([waiting, stop.signal], 12_000) : waiting;
      life.throwIfAborted();
      const name = input.venue ?? 'gate';
      const [buy, venue] = await untilAborted(Promise.all([readDex(input, life, fetchImpl, now), reader.read(input, life, scanning)]), life);
      life.throwIfAborted();
      const directory = await reader.catalog(life);
      life.throwIfAborted();
      const allowed = directory.find(c => c.chain === input.chain && c.symbol === input.symbol && c.address === input.address);
      if (!allowed?.spot && !('error' in venue.spot)) venue.spot = { error: '当前 ' + VENUE_NAMES[name] + ' 目录未核实该链与合约地址的充值卖出路线' };
      if ((!allowed?.spot || !allowed.perp) && !('error' in venue.perp)) venue.perp = { error: '当前 ' + VENUE_NAMES[name] + ' 目录未核实可充值的同币永续路线' };
      return compareChainArb(input, buy, venue, now());
    } finally {
      stop.abort();
      release?.();
    }
  }
  const context = (reader: VenueReader) => ({ reader, scan: createChainArbScanner({
    catalog: reader.catalog, quote: (raw, signal) => quote(raw, signal, true, reader), now,
  }) });
  const markets = { gate: context(readers.gate), binance: context(readers.binance), bitget: context(readers.bitget) };
  type OkxSession = ReturnType<typeof context> & { directory: OkxDirectory };
  let okx: OkxSession | undefined;
  function market(venue: ChainArbVenue = 'gate', proof?: OkxDirectory) {
    if (venue !== 'okx') return markets[venue];
    assertOkxDirectory(proof, now());
    if (okx && okx.directory.at > proof.at) throw new Error('OKX 链目录已经更新');
    if (!okx || okx.directory.connection !== proof.connection) {
      okx?.scan.close();
      const session: OkxSession = { ...context(createOkxReader(options, () => {
        if (okx !== session || now() < session.directory.at || now() >= session.directory.expiresAt) throw new Error('OKX 链目录需要重新核验');
        return session.directory;
      })), directory: proof };
      okx = session;
    } else if (okx.directory.at !== proof.at) {
      const next = new Map(proof.rows.map(row => [row.chain + ':' + row.address, row]));
      const prior = new Map(okx.directory.rows.map(row => [row.chain + ':' + row.address, row]));
      okx.directory = proof;
      okx.scan.revalidateSamples(candidate => {
        const key = candidate.chain + ':' + candidate.address, row = next.get(key);
        if (row?.symbol !== candidate.symbol) return false;
        const old = prior.get(key);
        return !!old && row.depositEligible && new Decimal(row.minDeposit).eq(old.minDeposit);
      });
    }
    return okx;
  }
  return {
    chainArbCatalog(venue: DepositVenue, signal: AbortSignal, directory?: OkxDirectory) {
      return market(venue, directory).reader.catalog(signal);
    },
    async chainArbBook(raw: unknown, signal: AbortSignal, directory?: OkxDirectory, scanning = false) {
      const input = parseChainArb(raw), name = input.venue ?? 'gate';
      if (!isDepositVenue(name)) throw new Error('该场所尚未接入实际充值地址');
      const reader = market(name, directory).reader;
      const [book, catalog] = await Promise.all([reader.read(input, signal, scanning), reader.catalog(signal)]);
      const allowed = catalog.find(c => c.chain === input.chain && c.symbol === input.symbol && c.address === input.address);
      if (!allowed?.spot) {
        return {
          ...book,
          spot: 'error' in book.spot ? book.spot : { error: '交易所目录未核实同链同合约的充值卖出路线' },
          perp: 'error' in book.perp ? book.perp : { error: '交易所目录未核实可充值的同币永续路线' },
        };
      }
      return { ...book, perp: allowed.perp || 'error' in book.perp ? book.perp : { error: '交易所目录未核实同币永续路线' } };
    },
    async chainArb(raw: unknown, signal: AbortSignal, proof?: OkxDirectory) {
      const input = parseChainArb(raw);
      return quote(raw, signal, false, market(input.venue, proof).reader);
    },
    async scanChainArb(raw: unknown, scope: string, signal: AbortSignal, awaitBatch = false, proof?: OkxDirectory) {
      const input = parseChainArbScan(raw);
      return market(input.venue, proof).scan.read(input, scope, signal, awaitBatch);
    },
    closeChainArb() {
      closing.abort(); okx?.scan.close();
      for (const entry of Object.values(markets)) {
        entry.scan.close();
        entry.reader.close?.();
      }
    } };
}
