// Shared HTTP mock skeleton for stateful exchange stand-ins (Binance, Bybit, OKX). No network is used.
import { VenueError, type OrderRequest } from '../../src/connector.ts';

export const NOW = 1_800_000_000_000;
export type Row = Record<string, unknown>;
export type ScriptReply<TCall> = (call: TCall) => Response | Promise<Response>;

// BigInt values are written as bare JSON numbers, like the venue's 64-bit ids.
export const json = (body: unknown, status = 200): Response => new Response(
  JSON.stringify(body, (_key, value) => typeof value === 'bigint' ? `__big${value}__` : value).replace(/"__big(\d+)__"/g, '$1'),
  { status, headers: { 'content-type': 'application/json' } },
);
export const makeOrder = (overrides: Partial<OrderRequest> = {}, defaults: Partial<OrderRequest> = {}): OrderRequest => ({
  clientOrderId: 'pa1-0123456789abcdef01234567-0', symbol: 'CLUSDT', side: 'buy', positionSide: 'long',
  quantity: '2', type: 'limit', limitPrice: '70.5', timeInForce: 'ioc', reduceOnly: false, ...defaults, ...overrides,
});
export const kind = (expected: string) => (error: unknown) => error instanceof VenueError && error.kind === expected;
export const signal = () => new AbortController().signal;
export const send = (beforeSend: () => void = () => undefined) => ({ signal: signal(), beforeSend });

export class FakeVenueBase<TCall extends { method: string; path: string }> {
  clock = NOW;
  serverSkew = 0;
  calls: TCall[] = [];
  scripted = new Map<string, ScriptReply<TCall>[]>();
  net = new Map<string, number>();

  script(route: string, ...replies: ScriptReply<TCall>[]): void { this.scripted.set(route, [...(this.scripted.get(route) ?? []), ...replies]); }
  count(route: string): number { return this.calls.filter(call => `${call.method} ${call.path}` === route).length; }
  last(route: string): TCall { return this.calls.filter(call => `${call.method} ${call.path}` === route).at(-1)!; }
  protected nextScripted(route: string, call: TCall): Response | Promise<Response> | null { const queue = this.scripted.get(route); return queue?.length ? queue.shift()!(call) : null; }
  protected recordCall(call: TCall): string { this.calls.push(call); return `${call.method} ${call.path}`; }
  protected adjustNet(key: string, delta: number): void { this.net.set(key, (this.net.get(key) ?? 0) + delta); }
}
