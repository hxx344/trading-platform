import type { Market, Tier } from './market.ts';
import type { Pricing } from './pricing.ts';

export type Venue = 'GATE' | 'BINANCE' | 'OKX';
export type ShortVenue = Exclude<Venue, 'GATE'>;
export const RPI_TTL_MS = 12_000, RPI_DUST_MS = 2000;
export interface Credentials { key: string; secret: string }
export interface Intent {
  tif?: 'FOK' | 'IOC' | 'RPI';
  venue: Venue;
  side: 'BUY' | 'SELL';
  qty: string;
  price: string;
  reduceOnly: boolean;
  text: string;
}
export interface Order extends Intent {
  rejection?: string;
  id: string;
  status: string;
  terminal: boolean;
  filled: string;
  average: string | null;
  at: number;
  executedAmount?: string;
  fee?: string;
  feeCoin?: string;
}
export interface Trade {
  id: string; venue: Venue; side: 'BUY' | 'SELL'; qty: string; price: string; at: number;
  text?: string; orderId?: string;
  fee?: string; feeCoin?: string; feeRate?: string; role?: 'MAKER' | 'TAKER';
}
export interface Account {
  uid: string;
  at: number;
  equity: string;
  initialMargin: string;
  available: string;
  leverage: Record<Venue, string>;
  positions: Record<Venue, string>;
  positionVersion?: string;
  positionMaxLeverage?: Partial<Record<Venue, string | null>>;
  openOrders: Order[];
  risks: Partial<Record<Venue, Tier[]>>;
  openBlocked: string | null;
}
export interface Observation {
  identityConflict?: boolean;
  orderId?: string; at?: number; filled?: string; positive?: boolean; tradeId?: string; tradePrice?: string; conflict?: boolean;
}
export interface EvidenceWatch {
  uid: string;
  intent: Intent;
  orderId: string | null;
  record(observations: readonly Observation[], aliases?: readonly Observation[]): void;
}
export interface ReadBatch {
  uid: string;
  record: EvidenceWatch['record'];
  capture(data: unknown, trade: boolean): void;
  openOrdersDone(): void;
}
export type ReadWatch = EvidenceWatch | ReadBatch;
export interface CrossExClient {
  account(watch?: ReadWatch): Promise<Account>;
  history(watch?: ReadWatch): Promise<{
    orders: Order[];
    trades: Trade[];
    ordersTruncated?: boolean;
    tradesTruncated?: boolean;
  }>;
  place(intent: Intent, watch?: EvidenceWatch): Promise<string>;
  cancel?(intent: Intent, orderId: string): Promise<void>;
  subscribe?(uid: string, notify: (data: unknown, trade: boolean) => void, lost: () => void): Promise<() => void>;
  lookup(intent: Intent, orderId?: string | null, watch?: EvidenceWatch): Promise<Order | null>;
  proveMissing(intent: Intent, sentAt: number, watch?: EvidenceWatch): Promise<void>;
  setLeverage(venue: Venue, leverage: string): Promise<void>;
}
export interface Plan {
  mode?: 'fok' | 'rpi';
  action: 'open' | 'close';
  short: ShortVenue;
  qty: string;
  slice: string;
  intervalSec: number;
  spreadBps: string;
  slippageBps: string;
  capital: string;
  gateLeverage: string;
  shortLeverage: string;
  feeBps: string;
  dividend: string;
}
export interface Preview {
  previewId: string;
  expiresAt: number;
  plan: Plan;
  pricing: Pricing;
  account: Account;
}
export interface Job {
  id: string;
  plan: Plan;
  status: 'running' | 'paused' | 'review' | 'completed' | 'stopped';
  message: string;
  done: string;
  startOwned?: string;
  batches: number;
  nextAt: number | null;
  createdAt: number;
  validUntil: number;
  updatedAt: number;
  pending: Intent | null;
  ioc?: Intent | null;
  makerFilled?: string;
  stopRequested?: boolean;
  lastOrders: Order[];
}
export interface State {
  now: number;
  sessionScope: string;
  revision: number;
  configured: boolean;
  bindingVersion: string;
  leverageBlocked: string | null;
  pendingLeverage: { venue: Venue; target: string; requestedAt: number; requestId: string } | null;
  absentAfter: number | null;
  pendingFill: string;
  pendingId: string | null;
  pendingPositive: boolean;
  pendingConflict: boolean;
  iocId?: string | null;
  iocFill?: string;
  iocPositive?: boolean;
  iocConflict?: boolean;
  market: Market;
  account: Account | null;
  accountError: string | null;
  historyError: string | null;
  historyLoaded?: boolean;
  orders: Order[];
  trades: Trade[];
  ordersTruncated?: boolean;
  tradesTruncated?: boolean;
  owned: Record<Venue, string>;
  job: Job | null;
  notice: string | null;
}
export interface Receipt { message: string; jobId?: string }
export type Control = 'pause' | 'resume' | 'stop' | 'reconcile' | 'handoff' | 'archive-missing';
