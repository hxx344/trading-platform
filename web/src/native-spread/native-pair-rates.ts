import type { NativeSpreadPositionPair } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativePairFunding } from '../../../src/native-spread/funding.ts';
import { nativeVenueSymbol } from '../../../src/live/native-symbols.ts';
import { fundingTotalIsFresh } from '../../../src/vendor/perpetual-funding-history.ts';
import { canonicalScannerDataPair, scannerDataHistoryForPair, scannerDataPairKey, type PerpetualScannerDataReport, type ScannerDataPair } from '../../../src/vendor/perpetual-scanner-data.ts';
import { nativeFundingKey, VENUE_SETTLE } from './native-spread-form.ts';

export const windows = { '24': '24 小时', '168': '7 天', '720': '30 天' } as const;
export type RateWindow = keyof typeof windows;

/** Only send the monitor's public contract identities, never the position or account. */
export function nativeHistoryPair(pair: NativeSpreadPositionPair): ScannerDataPair | null {
  if (!nativeFundingKey(pair) || (pair.assetClass !== 'crypto' && pair.assetClass !== 'equity')
    || pair.base + 'USDT' !== pair.symbol) return null;
  const key = (side: 'long' | 'short') => {
    const { venue, venueSymbol, quoteCurrency } = pair[side];
    if (venue === 'variational' || venue !== pair[`${side}Venue`] || quoteCurrency !== VENUE_SETTLE[venue]
      || venueSymbol !== nativeVenueSymbol(venue, pair.symbol)) return null;
    const exchange = venue === 'hyperliquid' && venueSymbol.startsWith('io:') ? 'entropy' : venue;
    return `${exchange}:${venueSymbol}`;
  };
  const longKey = key('long'), shortKey = key('short');
  return longKey && shortKey ? { base: pair.assetClass === 'equity' ? 'EQUITY:' + pair.base : pair.base, longKey, shortKey } : null;
}

// The scanner registers canonical keys. Keep the original position direction for reads.
export function nativeHistoryRequests(pairs: readonly NativeSpreadPositionPair[]) {
  const unique = new Map<string, ScannerDataPair>();
  for (const pair of pairs) {
    const request = nativeHistoryPair(pair);
    if (request) unique.set(scannerDataPairKey(request), canonicalScannerDataPair(request));
  }
  return [...unique.values()];
}

const unavailable = (reason: string) => ({ net: null, annualized: null, asOf: null, reason });
export function realizedRates(pair: ScannerDataPair | null, report: PerpetualScannerDataReport | null, window: RateWindow, now: number, error: string) {
  if (!pair) return unavailable('不支持结算历史');
  const total = scannerDataHistoryForPair(report, pair, Number(window) as 24 | 168 | 720);
  if (!total) return unavailable(error ? '历史读取失败' : '历史采集中');
  if (total.status !== 'ready') return unavailable({
    pending: '历史采集中', stale: '历史已过期', partial: '历史不足或有缺口', error: '历史读取失败', unsupported: '不支持结算历史',
  }[total.status]);
  if (!fundingTotalIsFresh(total, now)) return unavailable('历史已过期');
  if (total.netPercent === null || !Number.isFinite(total.netPercent) || !total.longCount || !total.shortCount) return unavailable('历史不足');
  // The scanner returns percentage points. All native rate formatters take fractions.
  const net = total.netPercent / 100;
  return { net, annualized: net * 8760 / total.hours, asOf: total.asOf, reason: '' };
}

export function currentRateStatus(pair: NativePairFunding | undefined, fetchedAt: number | undefined, now: number, failed: boolean) {
  if (failed) return '当前读取失败';
  if (!pair) return fetchedAt ? '当前费率缺失' : '读取中…';
  if (!fetchedAt || !Number.isFinite(fetchedAt) || fetchedAt - now > 5_000 || now - fetchedAt > 75_000 ||
    [pair.long, pair.short].some(leg => now >= Math.min(leg.validUntil ?? Infinity, leg.nextAt ?? Infinity))) return '当前费率已过期';
  return Number.isFinite(pair.netAnnualized) && Number.isFinite(pair.net8h) ? '' : '当前费率缺失';
}

export function resolveCurrentPairRate(
  pair: NativePairFunding | undefined,
  resource: { status: string; resuming?: boolean; error: Error | null; fetchedAt?: number },
  now: number,
): { item: NativePairFunding | undefined; issue: string } {
  if (resource.error) return { item: undefined, issue: '当前读取失败' };
  if (resource.status === 'offline') return { item: undefined, issue: '网络离线，待刷新' };
  if (resource.status !== 'ready' || resource.resuming) {
    return { item: undefined, issue: resource.fetchedAt ? '当前费率待刷新' : '读取中…' };
  }
  const issue = currentRateStatus(pair, resource.fetchedAt, now, false);
  return { item: issue ? undefined : pair, issue };
}
