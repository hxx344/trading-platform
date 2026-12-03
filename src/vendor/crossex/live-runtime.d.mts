// Types for live-runtime.mjs, only what the service's TypeScript uses; loose on purpose.
import type { CrossexMarket } from './market.mjs';
import type { GateClient, GateClientOptions } from './live-client.mjs';
export interface CrossexConnectionView {
  configured: boolean; connected: boolean; status: string; accountId: string | null;
  keySuffix: string | null; apiKeySuffix: string | null; version: number; positionMode: string | null;
  permissions: { read: string; trade: string }; lastVerifiedAt: number | null; error: string | null;
}
export interface CrossexRequestSession { session: string; bind: boolean; numbered?: true }
type CrossexRequestKind = 'confirm' | 'cancel';
export type CrossexCommandEvidence =
  | { kind: CrossexRequestKind; id: string; acceptedAt: number; status: string }
  | { kind: CrossexRequestKind; rejection: 'precondition_failed' };
export interface CrossexLiveRuntime {
  connection(input: { apiKey: string; apiSecret: string; exchangeType?: string }): Promise<unknown>;
  disconnect(): Promise<unknown>;
  refresh(options?: { includeView?: boolean; [key: string]: unknown }): Promise<unknown>;
  preview(input: unknown): Promise<unknown>;
  openCapacity(input: unknown): Promise<unknown>;
  confirm(input: unknown, scope?: CrossexRequestSession): Promise<unknown>;
  cancel(input: unknown, scope?: CrossexRequestSession): Promise<unknown>;
  requestStatus(requestId: unknown, session?: string): Promise<unknown>;
  commandEvidence(requestId: string, session: string): CrossexCommandEvidence | null;
  refreshDetails(): Promise<unknown>;
  view(options?: Record<string, unknown>): Record<string, any>;
  connectionView(): CrossexConnectionView;
  summary(): { updatedAt: string | null; health: { state: string; message: string }; metrics: { key: string; label: string; value: number; unit: string }[]; [key: string]: unknown };
  updateStatus(): { busy: boolean; reason?: string };
  /** Whether this runtime still holds the live_owner lease; false for good once it was lost or the runtime stopped. */
  ownsLock(): boolean;
  stop(): Promise<void>;
}
export interface CrossexLiveOptions {
  market: CrossexMarket;
  clientFactory?: (options: GateClientOptions) => GateClient;
  clock?: () => number;
  /** How many previews / refreshes may wait in the queue (running one included) before the next is refused with 429; 4 and 3 by default. */
  queueLimits?: { preview?: number; refresh?: number };
  [key: string]: unknown;
}
export function createLiveRuntime(store: unknown, options: CrossexLiveOptions): CrossexLiveRuntime;
