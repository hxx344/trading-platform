import { createAdl, DEFAULT_ADL_BUDGETS, type Adl, type AdlBudgets } from '../adl.ts';
import type { AdlConnector } from '../adl-contracts.ts';
import type { TransferConnector } from '../connector.ts';
import { ContractError, type Environment, type TransferConfig } from '../contracts.ts';
import type { ExecutionAuthority } from '../legs/executor.ts';
import { commandResolution, readCommandReceipt } from '../legs/command-receipts.ts';
import { singleFlight } from '../legs/single-flight.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { createPositions, DEFAULT_POSITIONS_BUDGETS, type AsterPositionsConnector, type PositionsBudgets } from '../positions.ts';
import { createTransfers, type PairRecord, type TransferDeps } from '../transfer.ts';

export interface AsterExecutionBudgets extends AdlBudgets, PositionsBudgets {
  /** A transfer without an answer is labeled once this long has passed since the send, or once the signed request has expired if that is later. */
  transferHistorySpanMs: number;
  /** How far the venue clock may differ: receipts are read from this long before the send, and the pre-send snapshot looks back this far. */
  transferClockToleranceMs: number;
  /** How long a label read that fails or is incomplete may be put off before the transfer is settled from what is known. */
  transferLabelDeferMs: number;
  /** Least cooldown after a transfer without an answer was settled, and the longer one when it is still open whether money moved. */
  transferSettleCooldownMs: number;
  transferUncertainCooldownMs: number;
  /** Spacing of read-only retries: the balance refresh after an acknowledgement and a deferred label read. */
  transferRetryMs: number;
  /** Timeout of one transfer read (balance, sub-account list, label history). The send keeps callTimeoutMs, which is what a transfer's expiry counts on. */
  transferReadTimeoutMs: number;
  /** Timeout of the optional pre-send receipt snapshot; a side not read by then is sent without one. */
  transferBaselineTimeoutMs: number;
  /** A transfer is only planned and sent from balance snapshots received within this long. */
  transferBalanceMaxAgeMs: number;
  /** How long after its acknowledgement a transfer may wait for both balances to be read again before it is settled on the acknowledgement alone. */
  transferRefreshDeferMs: number;
  /** Once a pass has spent this long on transfers it starts no further transfer or pair; the rest goes first in the next pass. */
  transferTickBudgetMs: number;
}

export const DEFAULT_ASTER_EXECUTION_BUDGETS: Readonly<AsterExecutionBudgets> = Object.freeze({
  transferHistorySpanMs: 180_000, transferClockToleranceMs: 60_000, transferLabelDeferMs: 300_000, transferSettleCooldownMs: 30_000, transferUncertainCooldownMs: 300_000, transferRetryMs: 5_000,
  transferReadTimeoutMs: 8_000, transferBaselineTimeoutMs: 1_500, transferBalanceMaxAgeMs: 8_000, transferRefreshDeferMs: 300_000, transferTickBudgetMs: 10_000,
  ...DEFAULT_ADL_BUDGETS,
  ...DEFAULT_POSITIONS_BUDGETS,
});

export interface AsterExecutionOptions {
  transfers?: TransferConnector;
  adl?: AdlConnector;
  /** Read-only display of the pairs' ASTER positions; read by `refreshPositions`, which the entry schedules apart from the other passes. */
  positions?: AsterPositionsConnector;
  /** Extra checks before a transfer pair is switched on (after ownership is proven); throws a ContractError to refuse. */
  enableGuard?: TransferDeps['enableGuard'];
  /** Checks a transfer pair's new settings from the page before they are stored; throws a ContractError to refuse. */
  transferConfigGuard?: TransferDeps['configGuard'];
  /**
   * ADL acts only on pairs whose transfers are switched on, plus any pair it still has unfinished work on. The service
   * sets it: a configured pair is not taken over from the workbench until it is enabled here.
   */
  adlOnlyEnabledPairs?: boolean;
}

export function createAsterExecution({ db, now, acquire, write, assertSendable, callVenue, event, isWriterLost }: ExecutionAuthority, {
  environment, budgets, transfers: transferConnector, adl: adlConnector, positions: positionsConnector,
  enableGuard, transferConfigGuard, adlOnlyEnabledPairs = false,
}: AsterExecutionOptions & {
  environment: Environment;
  budgets: AsterExecutionBudgets & { callTimeoutMs: number; futureToleranceMs: number; venueClockToleranceMs: number };
}) {
  // Same rule as the order venues: the mainnet reaches only the real ASTER connectors, a simulation only simulated ones.
  const asterTransport = environment === 'mainnet' ? 'live' : 'simulated';
  for (const [name, connector] of [['划转', transferConnector], ['ADL', adlConnector], ['持仓展示', positionsConnector]] as const) {
    if (connector && connector.capabilities.transport !== asterTransport) throw new ContractError(500, 'live_transport_refused', environment === 'mainnet' ? `实盘环境的 ASTER ${name}只接受真实连接器` : `模拟环境的 ASTER ${name}只接受模拟传输`);
  }
  const transfers = createTransfers({ db, now, budgets, connector: transferConnector ?? null, write, assertWriter: assertSendable, callVenue, event, isWriterLost,
    busy: pairId => adl.busy(pairId), adlSending: pairId => adl.sending(pairId), enableGuard, configGuard: transferConfigGuard,
    // Only enabled pairs are watched for ADL here, so switching one on starts its watch afresh rather than catching up the pause.
    ...(adlOnlyEnabledPairs ? { onEnabled: (pair: PairRecord, from: number) => adl.watchFrom(pair, from) } : {}) });
  // Validate position budgets before ADL subscribes to venue events.
  const positions = createPositions({ connector: positionsConnector ?? null, now, budgets, pairs: transfers.records, callVenue });
  const adl: Adl = createAdl({ db, now, budgets, connector: adlConnector ?? null, write, assertWriter: assertSendable, callVenue, event, isWriterLost,
    pairs: adlOnlyEnabledPairs ? () => transfers.records().filter(pair => pair.enabled || adl.busy(pair.id) !== null) : transfers.records,
    // A pair switched off can still be given its ADL settings (the config's starting value) before it is taken over.
    configurablePairs: transfers.records,
    transferSending: pairId => transfers.sending(pairId) });

  // The two passes share the writer and the pair's send state. Each has its own schedule and failure marker.
  function pass(tick: () => Promise<void>, failureEvent: string): () => Promise<void> {
    let lastFailure: { reason: string; at: number } | null = null;
    return singleFlight(async () => {
      if (!acquire()) return;
      try { await tick(); }
      catch (error) {
        if (isWriterLost(error)) throw error;
        const reason = error instanceof Error ? error.message.slice(0, 160) : '未知';
        const at = now();
        if (!lastFailure || lastFailure.reason !== reason || at - lastFailure.at >= 60_000) {
          try { write(() => event(null, failureEvent, { reason })); lastFailure = { reason, at }; }
          catch (inner) { if (isWriterLost(inner)) throw inner; }
        }
      }
    });
  }

  const asterTradeRequests: TradeRequestStatusReader = {
    writePaths: [
      /^\/api\/transfer-pairs\/[0-9A-Za-z_-]{1,64}\/(enable|disable|config)$/,
      /^\/api\/adl\/pairs\/[0-9A-Za-z_-]{1,64}\/config$/,
      /^\/api\/adl\/incidents\/[0-9a-f-]{36}\/restart$/,
    ],
    operations: ['transfer-switch', 'transfer-config', 'adl-config', 'adl-restart'],
    read({ operation, requestId }, { subject }) {
      const kind = operation === 'transfer-switch' ? 'transfer-enable' : operation;
      const prior = readCommandReceipt(db, requestId);
      if (!prior || prior.kind !== kind || prior.session !== subject) return { state: 'unknown' };
      switch (operation) {
        case 'transfer-switch': return commandResolution(prior, 'transfer-pair', () => transfers.commandPair(prior.job_id, { identity: prior.pair_identity, switchRequestId: requestId }));
        case 'transfer-config': return commandResolution(prior, 'transfer-pair', () => transfers.commandPair(prior.job_id, { identity: prior.pair_identity }));
        case 'adl-config': return commandResolution(prior, 'adl-pair', () => adl.commandPair(prior.job_id, prior.pair_identity));
        case 'adl-restart': return commandResolution(prior, 'adl-incident', () => adl.incident(prior.job_id));
        default: return { state: 'unknown' };
      }
    },
  };
  const api = {
    asterTradeRequests,
    tickTransfers: pass(transfers.tick, 'transfer-tick-failed'),
    tickAdl: pass(adl.tick, 'adl-tick-failed'),
    registerTransferPair: transfers.registerPair,
    setTransferEnabled: transfers.setEnabled,
    setTransferConfig: transfers.setConfig,
    transferPairs: transfers.pairs,
    /** Each readable pair's switch and stored settings only, without the balances, open transfer or blocks of a pair view. */
    transferPairSettings: (): { id: string; enabled: boolean; config: TransferConfig }[] => transfers.records().map(pair => ({ id: pair.id, enabled: pair.enabled, config: pair.config })),
    /** Unmasked pair records for internal service-level engines (e.g. bilateral GTX unwind). */
    transferPairAccounts: (): { id: string; enabled: boolean; mainAccountId: string; long: string; short: string }[] =>
      transfers.records().map(pair => ({ id: pair.id, enabled: pair.enabled, mainAccountId: pair.mainAccountId, long: pair.long, short: pair.short })),
    /** Unmasked accounts of the pairs that may still write: enabled, or with an ADL incident not yet finished. */
    writableAccounts: (): string[] => [...new Set(transfers.records().filter(pair => pair.enabled || adl.busy(pair.id) !== null).flatMap(pair => [pair.mainAccountId, pair.long, pair.short]))],
    corruptTransferPairs: transfers.corruptPairs,
    recentTransfers: transfers.recent,
    transferHistory: transfers.history,
    adlPairs: adl.pairs,
    adlIncident: adl.incident,
    recentAdlIncidents: adl.recent,
    adlHistory: adl.history,
    setAdlConfig: adl.setConfig,
    restartAdl: adl.restart,
    /** One read round of every paired ASTER account; never part of tick(), so a slow read cannot hold up the jobs, transfers or ADL. */
    refreshPositions: positions.refresh,
    asterPositions: positions.view,
  };
  return {
    api,
    // Both recoveries join the transaction that grants the current writer its lease.
    recover() {
      transfers.recover();
      adl.recover();
    },
    /** Pair commands move out of the active commands table without a job. Their receipt is archived. */
    retainedCommandKinds: ['transfer-enable', 'transfer-config', 'adl-config', 'adl-restart'],
    prune(cutoff: number, limit: number) {
      // A settled transfer is only history: used receipts, cooldown and pacing live on the pair, which is kept.
      const transfers = Number(db.prepare('DELETE FROM transfers WHERE id IN (SELECT id FROM transfers WHERE settled = 1 AND created_at < ? ORDER BY created_at LIMIT ?)').run(cutoff, limit).changes);
      // ADL history: settled batches of closed incidents, then the closed incidents left without batches, then handled evidence.
      // Settings and scan progress live on adl_pairs, which is kept; recent fills (24 h) are far inside the retention period.
      const adlBatches = Number(db.prepare(`DELETE FROM adl_batches WHERE id IN (SELECT b.id FROM adl_batches b JOIN adl_incidents i ON i.id = b.incident_id
        WHERE b.settled = 1 AND i.final = 1 AND b.created_at < ? ORDER BY b.created_at LIMIT ?)`).run(cutoff, limit).changes);
      const adlIncidents = Number(db.prepare(`DELETE FROM adl_incidents WHERE id IN (SELECT i.id FROM adl_incidents i WHERE i.final = 1 AND i.created_at < ?
        AND NOT EXISTS (SELECT 1 FROM adl_batches b WHERE b.incident_id = i.id) ORDER BY i.created_at LIMIT ?)`).run(cutoff, limit).changes);
      const adlEvidence = Number(db.prepare('DELETE FROM adl_evidence WHERE key IN (SELECT key FROM adl_evidence WHERE pending = 0 AND updated_at < ? ORDER BY updated_at LIMIT ?)').run(cutoff, limit).changes);
      const adl = adlBatches + adlIncidents + adlEvidence;
      return { transfers, adl };
    },
    close() {
      adl.close();
      positions.close();
    },
  };
}
