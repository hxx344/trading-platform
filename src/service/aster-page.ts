import type { Executor } from '../executor.ts';

type AsterPageReader = Pick<Executor, 'transferPairs' | 'corruptTransferPairs' | 'recentTransfers' |
  'adlPairs' | 'recentAdlIncidents' | 'asterPositions'>;

/** Compatibility fields on /api/state, supplied by the ASTER ledger and positions readers. */
export function asterPageState({ transferPairs, corruptTransferPairs, recentTransfers, adlPairs, recentAdlIncidents, asterPositions }: AsterPageReader) {
  return () => ({
    transfers: { pairs: transferPairs(), corruptPairs: corruptTransferPairs(), recent: recentTransfers(20) },
    adl: { pairs: adlPairs(), recent: recentAdlIncidents(10) },
    positions: asterPositions(),
  });
}
