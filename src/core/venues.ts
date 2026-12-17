export const CEX_VENUES = ['binance', 'bybit', 'okx'] as const;
export type CexVenue = typeof CEX_VENUES[number];
export const VENUES = ['binance', 'bybit', 'okx', 'variational', 'hyperliquid', 'aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
export type Venue = typeof VENUES[number];
export type SettleAsset = 'USDT' | 'USDC' | 'USDG';
/** The asset each venue's linear perpetuals settle in. Venues outside CEX_VENUES only serve native spreads. */
export const VENUE_SETTLE_ASSET: Record<Venue, SettleAsset> = {
  binance: 'USDT', bybit: 'USDT', okx: 'USDT', variational: 'USDC', hyperliquid: 'USDC',
  aster: 'USDT', bitget: 'USDT', gate: 'USDT', lighter: 'USDC', 'rh-lighter': 'USDG', 'hl-xyz': 'USDC',
};
