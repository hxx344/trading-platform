// 改写自 project-aggregation 工作台 modules/monitor/hooks/use-perpetual-scanner-data.ts（提交 c84ba27）。改动：地址改为
// 本服务的 /api/monitor/perpetual/scanner-data，读取走 api.ts（401 转登录，其它失败显示服务给的原因），与
// use-perpetual-market-metrics.ts 同一做法；read-activity 为独立页版。
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import type { FundingStabilityFilter } from './perpetual-truth.ts';
import { metricRegistrationPairs, startPerpetualScannerDataFeed, type ScannerBrowserReport } from './perpetual-scanner-data-feed.ts';
import { observeReadActivity, readsAllowed } from '../shared/read-activity.ts';
import { scannerDataWireRequest, type PerpetualScannerDataReport, type ScannerDataPair, type ScannerDataRequirements } from '../../../src/vendor/perpetual-scanner-data.ts';

export const PERPETUAL_SCANNER_DATA_PATH = '/api/monitor/perpetual/scanner-data';

const noPairs: ScannerDataPair[] = [];
const metricsOnly: ScannerDataRequirements = { metrics: true, historyHours: [] };

/** Preserve the first ranked page, then keep each asset's contracts together for archive and disk locality. */
export function groupScannerHistory(pairs: ScannerDataPair[]) {
  if (pairs.length <= 180) return pairs;
  const groups = new Map<string, ScannerDataPair[]>();
  for (let i = 30; i < pairs.length; i++) {
    const pair = pairs[i]!, group = groups.get(pair.base);
    if (group) group.push(pair);
    else groups.set(pair.base, [pair]);
  }
  return pairs.slice(0, 30).concat(...groups.values());
}

export function usePerpetualScannerData(pairs: ScannerDataPair[], requirements: ScannerDataRequirements, active: boolean, onExpired: () => void, streamId?: string, sourceNow?: () => number, filter?: FundingStabilityFilter) {
  const hasHistory = requirements.historyHours.length > 0;
  const historyPairs = useMemo(() => hasHistory ? groupScannerHistory(pairs) : noPairs, [pairs, hasHistory]);
  const windows = useMemo(() => ({ ...requirements, metrics: false }), [requirements]);
  // Amounts are per contract, even when a 30-day pair sort is active. Never let
  // pending histories hold up their independent 30-second refresh clock.
  const amounts = useScannerChannel(requirements.metrics ? pairs : noPairs, metricsOnly, active && requirements.metrics, onExpired, streamId, sourceNow);
  const history = useScannerChannel(historyPairs, windows, active && hasHistory, onExpired, streamId, sourceNow, filter);
  const report = useMemo(() => {
    if (!hasHistory) return amounts.report;
    if (!requirements.metrics || !amounts.report) return history.report;
    if (!history.report) return amounts.report;
    const a = amounts.report, h = history.report;
    return { ...h, generatedAt: Math.max(a.generatedAt, h.generatedAt), metrics: a.metrics,
      progress: h.progress && { ...h.progress, deferred: h.progress.deferred + (a.progress?.deferred ?? 0) } };
  }, [hasHistory, requirements.metrics, history.report, amounts.report]);
  return { report, loading: amounts.loading || history.loading, error: [...new Set([amounts.error, history.error].filter(Boolean))].join(' ') };
}

function useScannerChannel(pairs: ScannerDataPair[], requirements: ScannerDataRequirements, active: boolean, onExpired: () => void, streamId?: string, sourceNow?: () => number, filter?: FundingStabilityFilter) {
  const currentFilter = useRef(filter);
  currentFilter.current = filter;
  const [received, setReceived] = useState<{ streamId?: string; report: ScannerBrowserReport } | null>(null);
  // The first render in a new stream precedes layout-effect cleanup of the
  // previous subscription. Never combine its results with the new baseline.
  const report = received && received.streamId === streamId ? received.report : null;
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const controls = useRef<ReturnType<typeof startPerpetualScannerDataFeed> | null>(null);
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const rejected = JSON.stringify(report?.rejectedMetrics ?? []);
  const registrations = useMemo(() => requirements.metrics && !requirements.historyHours.length
    ? metricRegistrationPairs(pairs, new Set<string>(JSON.parse(rejected))) : pairs, [pairs, requirements, rejected]);
  useLayoutEffect(() => {
    setReceived(null); setError(''); setLoading(false);
    const feed = startPerpetualScannerDataFeed({
      load: async (request, signal) => {
        try {
          return await api<PerpetualScannerDataReport>(PERPETUAL_SCANNER_DATA_PATH, { body: scannerDataWireRequest(request), signal, timeoutMs: 12_000 });
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 401) expired.current();
          throw cause;
        }
      },
      onData: report => setReceived({ streamId, report }), onLoading: setLoading, onError: setError, sourceNow, readFilter: () => currentFilter.current,
    }, streamId, requirements.metrics);
    controls.current = feed;
    return () => { feed.stop(); controls.current = null; };
  }, [streamId, requirements.metrics, sourceNow]);
  useLayoutEffect(() => { controls.current?.setSelection(registrations, requirements, true); }, [registrations, requirements, streamId]);
  useLayoutEffect(() => {
    const synchronize = () => controls.current?.setActive(readsAllowed(active));
    const stop = observeReadActivity(synchronize, () => { synchronize(); if (readsAllowed(active)) controls.current?.refresh(); });
    return () => { stop(); controls.current?.setActive(false); };
  }, [active, streamId]);
  return { report, loading: active && loading, error: active ? [error, report?.storageError].filter(Boolean).join(' ') : '' };
}
