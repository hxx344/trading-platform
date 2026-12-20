// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-market-metrics.ts（提交 c84ba27），只改导入路径（collection-policy 的副本在同目录）。
import { MARKET_METRICS_POLL_MS } from './perpetual-collection-policy.mjs';

export const METRIC_IDENTITY_FIELDS = ['exchange', 'symbol', 'base', 'rawBase', 'quoteCurrency', 'marketId', 'multiplier', 'contractSize', 'dex', 'contractUnit', 'collateralCurrency', 'settlementCurrency', 'counterCurrency', 'productType', 'contractKind', 'assetClass'];
export const perpetualMetricsIdentity = (market: Record<string, unknown>) => JSON.stringify(['market-metrics-v1', ...METRIC_IDENTITY_FIELDS.map(field => market[field] ?? null)]);

export const PERPETUAL_MARKET_METRICS_REFRESH_MS = MARKET_METRICS_POLL_MS;
// Observation cadence does not change five-minute source publications.
export const PERPETUAL_MARKET_METRICS_STALE_MS = 615_000;

/** Amounts retain the source denomination; stablecoins are not silently USD. */
export interface PerpetualMarketMetric {
  value: number | null;
  currency: string | null;
  observedAt: number | null;
  source: string;
  error: string;
}
export interface PerpetualMarketMetricsLeg {
  key: string;
  exchange: string;
  symbol: string;
  identity: string;
  status: 'pending' | 'ready' | 'error' | 'unsupported';
  fetchedAt: number | null;
  volume24h: PerpetualMarketMetric;
  openInterest: PerpetualMarketMetric;
  error: string;
}
export interface PerpetualMarketMetricsReport {
  schemaVersion: 1;
  generatedAt: number;
  legs: Record<string, PerpetualMarketMetricsLeg>;
  storageError?: string;
}
export interface PerpetualMarketMetricsPairRequest { base: string; longKey: string; shortKey: string }
export interface PerpetualMarketMetricsLegRequest { base: string; key: string }
export type PerpetualMarketMetricsReadInput =
  | { pairs: readonly PerpetualMarketMetricsPairRequest[]; legs?: undefined }
  | { legs: readonly PerpetualMarketMetricsLegRequest[]; pairs?: undefined };
