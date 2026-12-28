// 采集周期沿用工作台 modules/monitor/modules/perpetual/collection-policy.mjs（提交 c84ba27）。
// Public collection cadence, inspired by https://perpdexlist.com/about.
// These intervals never replace the exchange's original observation timestamps.
export const STREAM_OBSERVATION_MS = 1_000;
export const MARKET_CATALOG_MS = 300_000;
// Per decoded directory response, including each page and any accompanying funding metadata.
export const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
export const MARKET_METRICS_POLL_MS = 30_000;
export const AUXILIARY_BOOK_POLL_MS = 30_000;

// Continuous pair matching requires source timestamps within five seconds.
// Keep bounded bulk confirmations where a full-universe stream is too costly.
export const BULK_BOOK_CONFIRM_MS = 5_000;
export const LIGHTER_BOOK_CONFIRM_MS = 3_000;
export const RH_LIGHTER_BOOK_CONFIRM_MS = 10_000;

// Bounded, serially staggered auxiliary ticker/<market_id> shards for Lighter deployments (L1 bidSize/askSize).
// Kept strictly separate from market_stats/all so rate limits or quiet markets never disrupt primary feeds.
export const LIGHTER_TICKER_SHARD_SIZE = 40;
export const LIGHTER_TICKER_MAX_SHARDS = 5;
export const LIGHTER_TICKER_SEND_MS = 250;
export const RH_LIGHTER_TICKER_SHARD_SIZE = 40;
export const RH_LIGHTER_TICKER_MAX_SHARDS = 3;
export const RH_LIGHTER_TICKER_SEND_MS = 300;
export const LIGHTER_TICKER_START_DELAY_MS = 2_000;
export const LIGHTER_TICKER_SHARD_GAP_MS = 2_000;
export const LIGHTER_TICKER_RECONNECT_BASE_MS = 15_000;
