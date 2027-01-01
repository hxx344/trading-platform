import { useListFilters } from '../shared/use-list-filters.ts';
import { useCallback, useMemo, useRef } from 'react';
import type { NativeSpreadPositionPair } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativeSpreadFunding } from '../../../src/native-spread/funding.ts';
import type { ScannerDataRequirements } from '../../../src/vendor/perpetual-scanner-data.ts';
import { usePerpetualScannerData } from '../monitor-perpetual/use-perpetual-scanner-data.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { Choice } from '../dual-leg/trading-shared.tsx';
import { nativeBookNow } from './native-book.ts';
import { advanceServerNow, formatFundingRate, nativeFundingKey, nativeFundingPath } from './native-spread-form.ts';
import { nativeHistoryPair, nativeHistoryRequests, realizedRates, resolveCurrentPairRate, windows, type RateWindow } from './native-pair-rates.ts';

const requirements: ScannerDataRequirements = { metrics: false, historyHours: [24, 168, 720] };
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

export function useNativePairRates(
  pairs: readonly NativeSpreadPositionPair[],
  onExpired: () => void,
  serverNow?: number,
) {
  const [{ window }, changeWindow] = useListFilters('native.rates', { window: ['24', '168', '720'] });
  const path = nativeFundingPath(pairs);
  const current = useLiveResource<NativeSpreadFunding>(path ?? '/api/native-spread/funding', {
    intervalMs: 30_000, timeoutMs: 20_000, enabled: !!path, onExpired,
  });
  const anchorRef = useRef<{ serverNow: number | undefined; localAt: number }>({ serverNow, localAt: Date.now() });
  if (anchorRef.current.serverNow !== serverNow) {
    anchorRef.current = { serverNow, localAt: Date.now() };
  }
  const sourceNow = useCallback(
    () => advanceServerNow(anchorRef.current.serverNow, anchorRef.current.localAt, Date.now()),
    [],
  );
  const requests = useMemo(() => nativeHistoryRequests(pairs), [pairs]);
  const history = usePerpetualScannerData(requests, requirements, requests.length > 0, onExpired, undefined, sourceNow);
  const byKey = useMemo(() => new Map((current.data?.pairs ?? []).map(item => [
    `${item.symbol}:${item.longVenue}:${item.shortVenue}`, item,
  ])), [current.data]);
  const localNow = useCoarseNow(1_000, current.receivedAt);
  const syncedNow = nativeBookNow(serverNow, current.data?.fetchedAt, current.receivedAt, localNow);
  const now = Number.isFinite(syncedNow)
    ? syncedNow
    : advanceServerNow(anchorRef.current.serverNow, anchorRef.current.localAt, localNow);
  const read = (pair: NativeSpreadPositionPair) => {
    const key = nativeFundingKey(pair);
    const rawItem = key ? byKey.get(key) : undefined;
    const { item, issue } = key
      ? resolveCurrentPairRate(rawItem, {
        status: current.status,
        resuming: current.resuming,
        error: current.error,
        fetchedAt: current.data?.fetchedAt,
      }, now)
      : { item: undefined, issue: '非标准配对' };
    const settled = realizedRates(nativeHistoryPair(pair), history.report, window, now, history.error);
    return { settled, item, issue };
  };
  return { window, select: (window: RateWindow) => changeWindow({ window }), read };
}

export type PairRates = ReturnType<typeof useNativePairRates>;
type Rates = ReturnType<PairRates['read']>;
const color = (rate: number) => rate > 0 ? 'trading-positive' : rate < 0 ? 'trading-negative' : '';

export function HistoryWindow({ rates }: { rates: PairRates }) {
  return <Choice label="已实现费率区间" value={rates.window} onChange={rates.select}
    options={Object.entries(windows) as [RateWindow, string][]} />;
}

export function PairRateCells({ rates: { settled, item, issue }, window }: { rates: Rates; window: RateWindow }) {
  return <>
    <td data-label={`已实现资金费率 · ${windows[window]}`}>
      <div className="native-cell-stack">
        {settled.net === null ? <span className="native-dim">— {settled.reason}</span> : <>
          <strong className={color(settled.net)}>{formatFundingRate(settled.net)}</strong>
          <span>年化 {formatFundingRate(settled.annualized, 2)}</span>
          {settled.asOf && <small>截至 {clock.format(settled.asOf)}</small>}
        </>}
      </div>
    </td>
    <td data-label="当前资金费率差年化">
      <div className="native-cell-stack">
        {!item ? <span className="native-dim">— {issue}</span> : <>
          <strong className={color(item.netAnnualized!)}>{formatFundingRate(item.netAnnualized, 2)}</strong>
          <span>8 小时 {formatFundingRate(item.net8h)}</span>
          <small>多 {formatFundingRate(item.long.rate8h)} · 空 {formatFundingRate(item.short.rate8h)}</small>
        </>}
      </div>
    </td>
  </>;
}

export function IncreaseRates({ pair, rates }: { pair: NativeSpreadPositionPair; rates: PairRates }) {
  const { settled, item, issue } = rates.read(pair);
  return <div className="ns-increase-rates">
    <HistoryWindow rates={rates} />
    <dl>
      <div><dt>已实现资金费率</dt><dd>{formatFundingRate(settled.net)}</dd></div>
      <div><dt>已实现资金费率年化</dt><dd>{formatFundingRate(settled.annualized, 2)}</dd></div>
      <div><dt>当前资金费率差年化</dt><dd>{formatFundingRate(item?.netAnnualized, 2)}</dd></div>
    </dl>
    <small>{settled.asOf ? `截至 ${clock.format(settled.asOf)} 北京时间` : settled.reason} · 等名义空减多{issue && ' · ' + issue}</small>
  </div>;
}
