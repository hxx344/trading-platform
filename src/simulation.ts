// Seeded simulated venues shared by the entry point and the tests. Venue state lives in memory and is lost when the
// process exits.
import { SimulatedVenue } from './sim-venue.ts';

export const SIM_ACCOUNTS = { binance: 'BN1001', bybit: 'BY2002' } as const;

export function createSimulatedVenues(clock: () => number): { binance: SimulatedVenue; bybit: SimulatedVenue } {
  const binance = new SimulatedVenue('binance', clock);
  const bybit = new SimulatedVenue('bybit', clock);
  const rules = { kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.01', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'sim-1' };
  binance.listInstrument({ ...rules, symbol: 'CLUSDT', quantityStep: '0.01', minQuantity: '0.01' }, { bid: '70.00', ask: '70.02' });
  binance.listInstrument({ ...rules, symbol: 'BZUSDT', quantityStep: '0.01', minQuantity: '0.01' }, { bid: '74.10', ask: '74.12' });
  binance.listInstrument({ ...rules, symbol: 'ANTUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '410.5', ask: '410.9' });
  bybit.listInstrument({ ...rules, symbol: 'CLUSDT', quantityStep: '0.1', minQuantity: '0.1' }, { bid: '70.05', ask: '70.07' });
  bybit.listInstrument({ ...rules, symbol: 'BZUSDT', quantityStep: '0.1', minQuantity: '0.1' }, { bid: '74.15', ask: '74.17' });
  // SK hynix: the ADR near a tenth of the ordinary share, a premium of about 3 % (docs/hynix.md).
  binance.listInstrument({ ...rules, symbol: 'SKHYUSDT', quantityStep: '0.01', minQuantity: '0.01' }, { bid: '41.20', ask: '41.24' });
  binance.listInstrument({ ...rules, symbol: 'SKHYNIXUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '400.00', ask: '400.40' });
  bybit.listInstrument({ ...rules, symbol: 'SKHYUSDT', quantityStep: '0.1', minQuantity: '0.1' }, { bid: '41.22', ask: '41.26' });
  bybit.listInstrument({ ...rules, symbol: 'SKHYNIXUSDT', quantityStep: '0.01', minQuantity: '0.01' }, { bid: '400.10', ask: '400.50' });
  // Gold against oil (docs/goldoil.md): XAUUSDT at about 37.9 times CL.
  binance.listInstrument({ ...rules, symbol: 'XAUUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '2650.00', ask: '2650.60' });
  bybit.listInstrument({ ...rules, symbol: 'XAUUSDT', quantityStep: '0.01', minQuantity: '0.01' }, { bid: '2650.20', ask: '2650.80' });
  binance.listInstrument({ ...rules, symbol: 'BTCUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '99000', ask: '99001' });
  bybit.listInstrument({ ...rules, symbol: 'BTCUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '99992', ask: '99993' });
  binance.openAccount(SIM_ACCOUNTS.binance, { BTCUSDT: 'one-way', CLUSDT: 'one-way', BZUSDT: 'one-way', ANTUSDT: 'one-way', SKHYUSDT: 'one-way', SKHYNIXUSDT: 'one-way', XAUUSDT: 'one-way' }, '25000');
  bybit.openAccount(SIM_ACCOUNTS.bybit, { BTCUSDT: 'one-way', CLUSDT: 'one-way', BZUSDT: 'one-way', SKHYUSDT: 'one-way', SKHYNIXUSDT: 'one-way', XAUUSDT: 'one-way' }, '20000');
  return { binance, bybit };
}

export const SIM_BINDINGS = [
  { venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'standard', credentialVersion: 1 },
  { venue: 'bybit', environment: 'simulated', accountId: SIM_ACCOUNTS.bybit, accountMode: 'unified', credentialVersion: 1 },
] as const;
