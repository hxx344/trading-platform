import { ContractError, VENUE_NAMES, type AccountBinding, type Venue } from '../contracts.ts';
import {
  OrderOwnerConflict, parseOrderReport, parseStrategyReport,
  type ChaseConnector, type ChaseRequest, type OrderLookupOptions, type OrderReport, type OrderRequest, type StrategyIdentity, type StrategyReport, type VenueConnector,
} from '../connector.ts';
import type { Operation, PlannedLeg } from './executor.ts';

export const isStrategy = (op: Operation): boolean => op.kind === 'strategy';
export const ackHint = (op: Operation): string => op.ackStrategyId ? `；交易所曾回报策略编号 ${op.ackStrategyId}，核对后可认领` : '';

export function strategyIdentity(op: Operation): StrategyIdentity {
  const { symbol, side, positionSide, reduceOnly, quantity, maxChasePrice } = op.request as ChaseRequest;
  return { symbol, side, positionSide, reduceOnly, quantity, maxChasePrice };
}

type Evidence<Report> =
  | { type: 'found'; report: Report }
  | { type: 'missing' }
  | { type: 'conflict' }
  | { type: 'failed'; error: unknown };

interface VenueReads {
  callVenue: <T>(kind: 'read', operation: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  connectorFor: (venue: Venue) => VenueConnector;
  chaseConnector: (venue: Venue) => ChaseConnector;
  hasClientOrderId: (venue: Venue) => boolean;
}

/** Reads and validates venue evidence; the executor decides how to apply it under its writer lease. */
export function createOrderEvidenceReader({ callVenue, connectorFor, chaseConnector, hasClientOrderId }: VenueReads) {
  async function order(op: Operation, leg: Pick<PlannedLeg, 'positionMode' | 'instrument'>, binding: AccountBinding, varCreateWindow?: OrderLookupOptions['varCreateWindow']): Promise<Evidence<OrderReport>> {
    const request = op.request as OrderRequest;
    try {
      const value = await callVenue('read', signal => connectorFor(op.venue).query(binding, request, {
        signal, remoteId: op.remoteId, positionMode: leg.positionMode,
        ...(op.venue === 'gate' ? { expectedGateSpec: leg.instrument } : {}),
        ...(op.varOrderIdentity ? { varOrderIdentity: op.varOrderIdentity, varPersistedFill: { filledQuantity: op.filledQuantity, averagePrice: op.averagePrice } } : {}),
        ...(op.varDisputedFill !== undefined ? { varDisputedFill: op.varDisputedFill } : {}),
        ...(varCreateWindow ? { varCreateWindow } : {}),
        ...(leg.instrument.assetClass ? { expectedAssetClass: leg.instrument.assetClass } : {}),
      }));
      if (value === null) return { type: 'missing' };
      return { type: 'found', report: parseOrderReport(value, request, op.remoteId, { matchClientOrderId: hasClientOrderId(op.venue) }) };
    } catch (error) {
      if (error instanceof OrderOwnerConflict) return { type: 'conflict' };
      return { type: 'failed', error };
    }
  }

  async function strategy(op: Operation, strategyId: string, binding: AccountBinding): Promise<Evidence<StrategyReport>> {
    try {
      const value = await callVenue('read', signal => chaseConnector(op.venue).queryStrategy(binding, strategyId, { signal, symbol: op.request.symbol }));
      if (value === null) return { type: 'missing' };
      return { type: 'found', report: parseStrategyReport(value, { ...strategyIdentity(op), strategyId }) };
    } catch (error) {
      if (error instanceof ContractError && error.code === 'strategy_identity') return { type: 'conflict' };
      return { type: 'failed', error };
    }
  }

  return { order, strategy };
}

type InterruptedPlacement = { state: 'not-sent' | 'unknown'; note: string };

/** Only a committed sending mark means the order could have reached the venue. */
export function interruptedPlacement(op: Operation, reason: 'takeover' | 'idle', hasClientOrderId: (venue: Venue) => boolean): InterruptedPlacement | null {
  if (op.state === 'prepared') {
    return { state: 'not-sent', note: reason === 'takeover' ? '恢复：落盘后、发送前中断，传输未调用' : '落盘后发送标记未写入，传输未调用' };
  }
  if (op.state !== 'sending') return null;
  if (isStrategy(op)) {
    const prefix = reason === 'takeover' ? '恢复：追价策略发送中断' : '追价策略发送结果未能写入';
    return { state: 'unknown', note: `${prefix}，结果未知；交易所无客户编号，需人工认领或确认未创建${ackHint(op)}` };
  }
  if (reason === 'takeover') return { state: 'unknown', note: '恢复：发送中断，结果未知，按原客户订单号核对' };
  if (!hasClientOrderId(op.venue)) return { state: 'unknown', note: `发送结果未能写入，且 ${VENUE_NAMES[op.venue]} 无客户订单号，无法按客户编号自动核对` };
  return { state: 'unknown', note: '发送结果未能写入，按原客户订单号核对' };
}
