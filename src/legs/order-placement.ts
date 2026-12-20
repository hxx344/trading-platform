import { randomUUID } from 'node:crypto';
import { reject, type AccountBinding, type Venue } from '../contracts.ts';
import { strategyRequestOf, type ChaseConnector, type ChaseRequest, type OrderRequest, type VenueConnector } from '../connector.ts';
import type { Job, Operation, PlannedLeg } from './executor.ts';
import type { Store } from '../store.ts';

function placementRequest(
  leg: PlannedLeg, index: 0 | 1, quantity: string, clientOrderId: string, leadPrice: string | null,
): OrderRequest | ChaseRequest {
  const { orderType, symbol, orderSide, side, reduceOnly } = leg;
  const base = { clientOrderId, symbol, side: orderSide, positionSide: side, quantity };
  // A chasing hedge falls back to market when its leg has no remaining chase price.
  if (orderType === 'local-chase' && (index === 0 || leadPrice !== null)) {
    if (leadPrice === null) reject('chase_unsupported', '本地追价需要挂单价，未发送', 409);
    return { ...base, type: 'limit', limitPrice: leadPrice, timeInForce: 'gtx', reduceOnly };
  }
  if (orderType === 'chase') {
    if (index !== 0 || !leg.priceBound) reject('chase_unsupported', '追价策略只用于首腿且需要价格保护界限，未发送', 409);
    return { ...base, type: 'chase', maxChasePrice: leg.priceBound as string, reduceOnly };
  }
  // IOC at the preview bound lets the venue enforce a market lead's protection (L100).
  const protectedLead = index === 0 && orderType === 'market' && leg.priceBound != null;
  const type = protectedLead ? 'limit' : orderType === 'local-chase' ? 'market' : orderType;
  return {
    ...base, type, limitPrice: protectedLead ? leadPrice ?? leg.priceBound as string : type === 'market' ? null : leg.limitPrice,
    timeInForce: protectedLead ? leg.nativeLead?.tif ?? 'ioc' : type === 'market' ? 'ioc' : 'gtc', reduceOnly,
  };
}

export function preparePlacement(
  leg: PlannedLeg, { jobId, index, quantity, attempt, batch, price, clientOrderId, now }: {
    jobId: string; index: 0 | 1; quantity: string; attempt: number; batch: number; price: string | null;
    clientOrderId: string; now: () => number;
  },
): Operation {
  const request = placementRequest(leg, index, quantity, clientOrderId, price);
  return {
    id: randomUUID(), jobId, leg: index, attempt, ...(index === 0 ? { batch } : {}), venue: leg.venue,
    kind: request.type === 'chase' ? 'strategy' : 'order', clientOrderId, request, state: 'prepared',
    remoteId: null, filledQuantity: '0', averagePrice: null, venueStatus: null,
    preparedAt: now(), sentAt: null, lastCheckedAt: null, absentChecks: 0, absentAt: null, positionMismatchAt: null,
    cancelSent: 0, cancelRequestedAt: null, note: null,
    ...(request.type === 'chase' ? { strategyStatus: null, childrenSettled: false, childrenWaitSince: null, adoptedAt: null } : {}),
  };
}

/** A new native order commits its request, prepared event and sending marker
 * together before transport. A crash after that commit is always uncertain.
 * Other jobs keep their independent prepared checkpoint. */
export function commitPlacement(op: Operation, {
  db, write, currentJob, binding, saveJob, saveOp, recordPrepared, now,
}: {
  db: Store['db'];
  write: <T>(operation: () => T) => T;
  currentJob: () => Job;
  binding: () => AccountBinding;
  saveJob: (job: Job) => void;
  saveOp: (op: Operation) => void;
  recordPrepared: () => void;
  now: () => number;
}): AccountBinding {
  const markSending = () => { Object.assign(op, { state: 'sending', sentAt: now() }); saveOp(op); };
  const account = write(() => {
    const current = currentJob();
    const valid = binding();
    db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)')
      .run(op.id, op.jobId, op.leg, op.venue, op.clientOrderId, op.state, JSON.stringify(op));
    if (current.status === 'accepted') { current.status = 'running'; saveJob(current); }
    recordPrepared();
    if (current.market === 'native' && current.legs[0].nativeLead) markSending();
    return valid;
  });
  if (op.state === 'prepared') write(markSending);
  return account;
}

/** Start the adapter with the original signal and synchronous last-moment guard. */
export function placePrepared(
  leg: PlannedLeg, binding: AccountBinding, request: OrderRequest | ChaseRequest, {
    call, connectorFor, chaseConnector, beforeSend,
  }: {
    call: (operation: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>;
    connectorFor: (venue: Venue) => VenueConnector;
    chaseConnector: (venue: Venue) => ChaseConnector;
    beforeSend: () => void;
  },
): Promise<unknown> {
  if (request.type === 'chase') {
    return call(signal => chaseConnector(leg.venue).placeChase(binding, strategyRequestOf(request), { signal, beforeSend }));
  }
  return call(signal => connectorFor(leg.venue).place(binding, request, {
    signal, beforeSend, ackOnly: true, positionMode: leg.positionMode,
    ...(leg.venue === 'gate' ? { expectedGateSpec: leg.instrument } : {}),
    ...(leg.instrument.assetClass ? { expectedAssetClass: leg.instrument.assetClass } : {}),
  }));
}
