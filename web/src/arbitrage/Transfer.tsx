import { useContext, useLayoutEffect, useRef } from 'react';
import { VENUE_SETTLE_ASSET } from '../../../src/core/venues.ts';
import { nativeBaseOf, nativeVenueSymbol } from '../../../src/live/native-symbols.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { instrument } from '../native-spread/native-amount.ts';
import { NativeTabContext, useDiscardNativeDraftOnDenial } from '../native-spread/native-tab-draft.ts';
import { catalogPair } from './comparison-cross.ts';
import { useCrossCatalogGuard } from './cross-tab.ts';
import { useActiveCross } from './active.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';
import { nativeSpreadHref } from '../native-pair-route.ts';
import { entrySymbols } from '../crossex/crossex-entry.ts';
import { useCrossExEntry } from '../crossex/use-crossex-entry.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { mapSelection, type Mapped } from './comparison-mapping.ts';
import type { Channel, Selection } from './selection.ts';

type Props = { selection: Selection | null; target: Channel; onExpired: () => void; go: (href: string) => void };

function Failure({ reason, target, go }: Pick<Props, 'target' | 'go'> & { reason: string }) {
  return <>
    <p role="alert">{reason}</p>
    <button className="button secondary" type="button" onClick={() => go('#/' + target)}>
      不带入组合，打开{target === 'crossex' ? 'CrossEx' : '原生跨所'}
    </button>
  </>;
}

// Read-only accounts may have public books without an execution binding. Verify
// each listed instrument independently, without inferring a binding or tradability.
function nativeIssue({ native: pair, contracts }: Mapped, data: NativeSpreadDetails, now: number) {
  const symbols = entrySymbols(contracts);
  if (!symbols || data.symbol !== pair.symbol || data.base !== nativeBaseOf(pair.symbol)
    || !Number.isSafeInteger(data.fetchedAt) || data.fetchedAt > now + 5000 || now - data.fetchedAt > 15_000) {
    return '原生跨所合约不符或行情已过期。';
  }
  for (const side of ['long', 'short'] as const) {
    const leg = data[side], venue = pair[`${side}Venue`];
    const parsed = symbols[side === 'long' ? 0 : 1];
    const equity = entryIdentity(parsed.venue, parsed.base, parsed.quote)?.equity;
    const name = side === 'long' ? '多腿' : '空腿';
    if (!leg || data[`${side}Venue`] !== venue
      || leg.side !== side || leg.venue !== venue || leg.venueSymbol !== nativeVenueSymbol(venue, pair.symbol)
      || leg.settleAsset !== VENUE_SETTLE_ASSET[venue] || leg.spec?.settleAsset !== leg.settleAsset
      || (leg.assetClass && leg.assetClass !== (equity ? 'equity' : 'crypto'))) {
      return '原生跨所' + name + '合约身份或结算币不符。';
    }
    if (leg.spec.catalogVersion) {
      try { instrument(leg, pair.symbol); }
      catch { return '原生跨所' + name + '执行目录或合约面值待核。'; }
    }
    if (!leg.quoteTime || !Number.isSafeInteger(leg.quoteTime) || leg.quoteStale !== false || leg.quoteTime > now + 1000 || now - leg.quoteTime >= 6000
      || !(Number(leg.ask) > Number(leg.bid) && Number(leg.bid) > 0)) return '原生跨所' + name + '行情缺失或已过期。';
  }
}

function Check({ mapped, target, onExpired, go }: Omit<Props, 'selection'> & { mapped: Mapped }) {
  const tab = useContext(NativeTabContext);
  const active = useActiveCross();
  const { native, contracts } = mapped;
  const { symbol, longVenue, shortVenue } = native;
  const source = useRef(location.hash);
  const details = useLiveResource<NativeSpreadDetails>('/api/native-spread/details?' +
    new URLSearchParams({ symbol, longVenue, shortVenue }), { intervalMs: 5000, timeoutMs: 18_000, onExpired });
  useDiscardNativeDraftOnDenial(details.error);
  const catalog = useCrossExEntry(contracts, onExpired, 'ranking');
  const crossTab = useCrossCatalogGuard(catalog.denied);
  // Only elapsed time comes from the browser. Both timestamps are supplied by the service.
  const state = useLiveResource<{ portfolio?: { now: number } }>('/api/native-spread/state',
    { intervalMs: 3000, onExpired, enabled: target === 'crossex' });
  const now = state.data?.portfolio && state.receivedAt != null
    ? state.data.portfolio.now + Math.max(0, Date.now() - state.receivedAt)
    : active?.state && active.resource.receivedAt != null
      ? Math.max(active.now, active.state.now + Math.max(0, Date.now() - active.resource.receivedAt))
      : details.data && details.receivedAt != null
        ? details.data.fetchedAt + Math.max(0, Date.now() - details.receivedAt) : NaN;
  let error = details.error?.message || (!catalog.pair && !catalog.loading ? catalog.detail || 'CrossEx 在售目录不可用。' : undefined);
  if (!error && details.data && catalog.catalogData && catalog.pair) {
    try {
      if (!Number.isSafeInteger(now) || now <= 0) throw new Error('交易服务时钟待核。');
      catalogPair(mapped, catalog.catalogData, now);
      for (const leg of [catalog.pair.legA, catalog.pair.legB]) {
        const item = catalog.catalogData.items.find(entry => entry.symbol === leg.symbol);
        if (!item || item.supportCross !== true || ![item.min, item.tick, item.step].every(n => Number(n) > 0 && Number.isFinite(Number(n)))) {
          throw new Error('CrossEx 在售目录缺少全仓或数量与价格规格。');
        }
      }
      error = nativeIssue(mapped, details.data, now);
    } catch (cause) { error = (cause as Error).message; }
  }
  useLayoutEffect(() => {
    if (error || !catalog.pair || !catalog.catalogData || catalog.loading || details.status !== 'ready' || !details.data
      || catalog.catalogStatus !== 'ready' || document.hidden || location.hash !== source.current) return;
    const href = nativeSpreadHref(native);
    if (tab && target === 'native-spread') {
      const saved = tab.draft?.form;
      tab.resumeHref = saved && nativeSpreadHref(saved) === href ? href : null;
    }
    if (crossTab && target === 'crossex') crossTab.transferHref = '#/crossex/' + contracts;
    go(target === 'crossex' ? '#/crossex/' + contracts : href);
  }, [error, catalog.pair, catalog.catalogData, catalog.catalogStatus, catalog.loading, details, tab, crossTab, target, go, contracts, native]);
  if (error) return <Failure reason={error} target={target} go={go} />;
  return <p role="status">正在核对 {symbol} 的原生双腿与 CrossEx 在售合约…</p>;
}

export default function Transfer({ selection, ...props }: Props) {
  const mapped = selection ? mapSelection(selection) : { error: '当前组合尚未核实，无法带入。' };
  if ('error' in mapped) return <Failure reason={mapped.error} {...props} />;
  return <Check mapped={mapped} {...props} />;
}
