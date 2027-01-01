import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { perpetualSpreadKey, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { useCrossCatalogGuard } from '../arbitrage/cross-tab.ts';
import { useCrossExEntry } from '../crossex/use-crossex-entry.ts';
import { parseRoute } from '../route-parse.ts';
import { withoutMonitorLink } from '../monitor/monitor-link.ts';
import type { NativeSpreadImportOptions } from '../native-spread/native-spread-form.ts';
import { prepareCrossExImport } from './crossex-import.ts';
import { rankingKey } from './perpetual-ranking-order.ts';

type ImportRequest = Pick<NativeSpreadImportOptions, 'priceMode' | 'opportunityKind'> & {
  key: string; href: string; from: string;
};
type Entry = ReturnType<typeof useCrossExEntry>;
const ImportContext = createContext<{
  request: ImportRequest | null;
  select: (request: ImportRequest | null) => void;
  entry: Entry;
} | null>(null);

// 全表只核对用户点击的一组。列表与展开行共享结果，换方向、换约或离开列表即放弃旧请求。
export function CrossExImportScope({ rows, expanded, options, readNow, onExpired, children }: {
  expanded: string | null;
  rows: readonly PerpetualSpread[];
  options: NativeSpreadImportOptions;
  readNow: () => number;
  onExpired: () => void;
  children: ReactNode;
}) {
  const [request, select] = useState<ImportRequest | null>(null);
  const [wakeCount, setWakeCount] = useState(0);
  const previousExpanded = useRef(expanded);
  const row = request && request.priceMode === options.priceMode && request.opportunityKind === options.opportunityKind
    ? rows.find(candidate => rankingKey(candidate) === request.key) : undefined;
  const route = row && request ? parseRoute(request.href) : null;
  const entry = useCrossExEntry(route?.page === 'crossex' ? route.contracts : undefined, onExpired, 'ranking');
  useCrossCatalogGuard(entry.denied);

  useEffect(() => {
    if (!request || typeof document === 'undefined') return undefined;
    const onVisibility = () => {
      if (!document.hidden) setWakeCount(n => n + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [request]);

  useEffect(() => {
    // 只在改选详情时撤销，允许从已展开的组合旁主动导入另一行。
    const changed = previousExpanded.current !== expanded;
    previousExpanded.current = expanded;
    if (!request) return;
    if (!row || location.href !== request.from || (changed && expanded !== perpetualSpreadKey(row))) {
      select(null);
      return;
    }
    const current = prepareCrossExImport(row, { ...options, now: readNow() });
    if (current.href !== request.href) {
      select(null);
      return;
    }
    if (!entry.pair || entry.loading || document.hidden) return;
    const url = new URL(withoutMonitorLink(request.from));
    url.hash = current.href;
    select(null);
    history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, [request, row, expanded, options, readNow, entry.pair, entry.loading, wakeCount]);

  return <ImportContext.Provider value={{ request, select, entry }}>{children}</ImportContext.Provider>;
}

function entryMessage(entry: Entry) {
  if (entry.offline) return '离线，等待联网';
  if (entry.loading) return entry.retryStep ? `重试 ${entry.retryStep}/${entry.maxRetries}` : '核对在售合约中';
  return entry.detail ?? '合约身份不符';
}

export function CrossExImportButton({ row, pairLabel, options, readNow }: {
  row: PerpetualSpread;
  pairLabel: string;
  options: NativeSpreadImportOptions;
  readNow: () => number;
}) {
  const reasonId = useId();
  const { request, select, entry } = useContext(ImportContext)!;
  const [failure, setFailure] = useState<{ at: number; reason: string } | null>(null);
  const selection = prepareCrossExImport(row, options);
  const reason = selection.reason ?? (failure && options.now < failure.at ? failure.reason : null);
  const label = selection.marketOnly ? 'CrossEx 行情' : 'CrossEx';
  const active = request && rankingKey(row) === request.key;
  const checking = active && (entry.loading || entry.offline);
  const message = reason ?? (active && !entry.pair ? entryMessage(entry) : null);
  const action = checking ? '取消核对' : active ? '重查' : '导入';
  return <div className="scanner-native-import scanner-crossex">
    <button type="button" disabled={!!reason} aria-label={`${action}${label}：${pairLabel}`} aria-describedby={message ? reasonId : undefined}
      onClick={event => {
        event.stopPropagation();
        if (checking) { select(null); return; }
        const at = readNow();
        const current = prepareCrossExImport(row, { ...options, now: at });
        if (current.reason !== null) { setFailure({ at, reason: current.reason }); return; }
        if (active && request.href === current.href) { entry.retryNow(); return; }
        select({ key: rankingKey(row), href: current.href, from: location.href,
          priceMode: options.priceMode, opportunityKind: options.opportunityKind });
      }}>{active ? action : label}</button>
    {message && <small id={reasonId} role={active ? "status" : undefined}>{message}</small>}
  </div>;
}
