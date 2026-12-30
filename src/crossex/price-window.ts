/** 已收盘的成交 K 线。time 为 UTC 毫秒右边界，价格保留原生单位。 */
export const PRICE_WINDOWS = [15, 60, 240, 1440, 10080, 43200] as const;
export const PRICE_FX_SYMBOL = 'BINANCE_SPOT_USDC_USDT';
export type PriceWindow = typeof PRICE_WINDOWS[number];
export const priceStepMs = (minutes: PriceWindow): number =>
  (minutes <= 240 ? 1 : minutes === 1440 ? 5 : minutes === 10080 ? 15 : 60) * 60_000;
export type PriceLeg = { symbol: string; points: { time: number; close: number }[]; error?: string };
export type PriceChart = {
  minutes: PriceWindow; intervalMs: number; from: number; to: number; at: number;
  a: PriceLeg; b: PriceLeg; fx?: PriceLeg;
};
