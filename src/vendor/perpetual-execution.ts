// 原样复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-execution.ts（提交 c84ba27）；服务端（perpetual-depth.mjs）与页面共用。
export interface PerpetualDepthLeg {
  exchange: string;
  symbol: string;
  quoteCurrency: string;
  sourceTime: number;
  receivedAt: number;
  transport: "ws" | "rest";
  source: string;
  levels: number;
  complete: boolean;
  filledQuantity: number;
  filledNotional: number;
  vwap: number | null;
  capacityQuantity: number;
  capacityNotional: number;
}
export interface PerpetualDepthRoundTrip {
  exitComplete: boolean;
  complete: boolean;
  longExit: PerpetualDepthLeg | null;
  shortExit: PerpetualDepthLeg | null;
  exitSpreadPct: number | null;
  exitSlippagePct: number | null;
  /** Immediate open + close book friction (spread + depth slippage) as % of entry long notional. */
  bookCostPct: number | null;
  /** Four-leg taker fee % when both legs' taker fees are known. */
  roundTripFeePct: number | null;
  /** bookCostPct + roundTripFeePct (conservative immediate round-trip cost). */
  totalCostPct: number | null;
  /** Current 8h funding spread (short - long, in percentage points) when fresh. */
  fundingSpread8hPct: number | null;
  /** Hours of current funding needed to cover totalCostPct (null when funding <= 0 or cost unknown). */
  fundingBreakEvenHours: number | null;
  /** Conservative 24h funding return minus full immediate round-trip cost. */
  net24hAfterRoundTripPct: number | null;
  crossCurrency: boolean;
  reasons: string[];
}
export interface PerpetualDepthEstimate {
  notional: number;
  notionalCurrency: "USDT";
  generatedAt: number;
  staleAfterMs: number;
  complete: boolean;
  estimatedSpreadPct: number | null;
  entrySlippagePct: number | null;
  quantity: number | null;
  long: PerpetualDepthLeg | null;
  short: PerpetualDepthLeg | null;
  reasons: string[];
  roundTrip?: PerpetualDepthRoundTrip | null;
}

/** A frozen estimate still ages from the older source snapshot, not the UI click. */
export function depthEstimateExpired(result: PerpetualDepthEstimate, now: number): boolean {
  const times = [result.generatedAt, result.long?.sourceTime, result.short?.sourceTime].filter((time): time is number => typeof time === "number");
  const maxAge = Math.min(10_000, result.staleAfterMs);
  return !Number.isFinite(now) || !Number.isFinite(maxAge) || maxAge <= 0 || times.some(time => !Number.isFinite(time) || time > now + 5_000 || now - time > maxAge);
}
