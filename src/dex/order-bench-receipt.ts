import type { OrderBenchReceiptView } from '../varlighter/views.ts';
import type { DexPageAnswer, DexPageRequest } from './protocol.ts';

const REQUEST_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function isOrderBenchRequestId(id: unknown): id is string {
  return typeof id === 'string' && REQUEST_ID.test(id);
}

export function readOrderBenchReceipt(raw: unknown, requestId: string): OrderBenchReceiptView | null {
  const value = raw as Partial<OrderBenchReceiptView> | null;
  const id = requestId.toLowerCase();
  if (!isOrderBenchRequestId(id) || !value || value.requestId !== id || value.runId !== `ob-${id}`) return null;
  const { status, acceptedAt } = value;
  if (typeof acceptedAt !== 'number' || !Number.isFinite(acceptedAt) || acceptedAt < 0) return null;
  if (status !== null && status !== 'running' && status !== 'completed' && status !== 'stopped' && status !== 'aborted') return null;
  return { requestId: id, runId: value.runId, acceptedAt, status };
}

export function orderBenchStartRequestId(request: DexPageRequest): unknown {
  if (request.method !== 'POST' || request.path !== 'order-bench/start') return undefined;
  return (request.body as { requestId?: unknown } | null)?.requestId;
}

/** Once dispatched, a numbered start needs a matching acceptance or a definite refusal. */
export function orderBenchStartUnconfirmed(request: DexPageRequest, answer: DexPageAnswer): boolean {
  const requestId = orderBenchStartRequestId(request);
  if (requestId === undefined) return false;
  if (answer.status >= 500) return true;
  if (answer.status < 200 || answer.status >= 300) return false;
  return typeof requestId !== 'string' || !readOrderBenchReceipt((answer.body as { receipt?: unknown } | null)?.receipt, requestId);
}
