/** 会话内决策面板的只读数据，金额以 USDT 计，时间为 UTC 毫秒。 */
export interface CarryPeriod {
  at: number;
  cost: number;
  projected: boolean;
  legs: string[];
}
export interface EntryQuote {
  targetUsd: number;
  shares: number;
  until: number;
  gross: number | null;
  entry: number;
  entryBp: number;
  exit: number;
  funding: number | null;
  periods: CarryPeriod[];
  fees: number;
  takerFees: number | null;
  net: number | null;
  conservative: number | null;
  maxEntryBp: number | null;
  breakEvenPct: number | null;
  roi: number | null;
  prices: { leg: string; qty: number; buy: boolean; open: number; close: number }[];
}
export interface DeskPlan {
  makerVenue: 'binance' | 'bitget' | null;
  asOf: number;
  expiresAt: number;
  revision: number;
  venue: string;
  account: string | null;
  issue: string | null;
  quote: EntryQuote | null;
  maximum: number | null;
  maximumInput: number | null;
  stress: { k: number; h: number; bg: number; ct: number }[];
  worst: number | null;
  drop: number;
  stressIssue: string | null;
}
export interface VenueEvent {
  venue: string;
  at: number;
  text: string;
  url: string;
  warning: boolean;
}
export interface Portfolio {
  makerVenue: 'binance' | 'bitget' | null;
  expiresAt: number;
  rows: { venue: string; account: string; symbol: string; qty: number; avg: number | null;
    mid: number | null; pnl: number | null; exitPnl: number | null }[];
  realized: number;
  fees: number;
  floating: number | null;
  exit: number | null;
  exitFees: number | null;
  carry: number | null;
  next: CarryPeriod | null;
  issue: string | null;
}
export interface Statement {
  snapshot: number;
  checked: number;
  qty: number | null;
  expected: number | null;
  received: number | null;
  funding: number | null;
  note: string;
  bills: { id: string; account?: string; venue: string; symbol: string; time: number; amount: number; kind: string }[];
}
export interface DeskView {
  plan: DeskPlan;
  events: VenueEvent[];
  portfolio: Portfolio;
  statement: Statement | null;
  history: { t: number; basis: number | null; bg: number | null; ct: number | null }[];
}
