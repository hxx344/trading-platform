import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { PerpetualDepthVerifyEntry, PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import { api, ApiError } from '../api.ts';
import { foregroundReadsAllowed, observeReadActivity } from '../shared/read-activity.ts';

export const PERPETUAL_DEPTH_VERIFY_PATH = '/api/monitor/perpetual/depth-verify';
const MAX_PAIRS = 12;
const MAX_CLIENT_CACHE_ITEMS = 200;
const MAX_BODY_BYTES = 16 * 1024;
const POLL_WARMING_MS = 12_000;
const POLL_STEADY_MS = 25_000;
const POLL_ERROR_MS = 30_000;

export interface DepthVerifyPairRequest {
  base: string;
  longKey: string;
  shortKey: string;
}

/** Merge unexpired server entries into a bounded client cache so pairs rotated out of the 12-pair request retain their cooldown/verified state without oscillating back in. */
export function mergeDepthVerifyReport(
  previous: PerpetualDepthVerifyReport | null,
  incoming: PerpetualDepthVerifyReport,
  now = incoming.generatedAt,
): PerpetualDepthVerifyReport {
  if (!previous || previous.notional !== incoming.notional) return incoming;
  const merged: Record<string, PerpetualDepthVerifyEntry> = { ...incoming.items };
  const retained: [string, PerpetualDepthVerifyEntry][] = [];
  for (const [key, item] of Object.entries(previous.items)) {
    if (key in merged) continue;
    if (item.status === 'pending' || item.status === 'deferred') continue;
    if (item.expiresAt !== null && item.expiresAt <= now) continue;
    if ((item.status === 'insufficient' || item.status === 'cooldown') && item.cooldownUntil !== null && item.cooldownUntil <= now) continue;
    retained.push([key, item]);
  }
  retained.sort((a, b) => (b[1].checkedAt ?? 0) - (a[1].checkedAt ?? 0));
  let count = Object.keys(merged).length;
  for (const [key, item] of retained) {
    if (count >= MAX_CLIENT_CACHE_ITEMS) break;
    merged[key] = item;
    count++;
  }
  return { ...incoming, items: merged };
}

function serializeOverrides(takerOverrides: Record<string, number>): string {
  const overrides = Object.entries(takerOverrides)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(overrides);
}

function buildRequestKey(pairs: readonly DepthVerifyPairRequest[], notional: number, takerOverrides: Record<string, number>): string {
  const unique: DepthVerifyPairRequest[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (unique.length >= MAX_PAIRS) break;
    const id = `${pair.base}|${pair.longKey}|${pair.shortKey}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push({ base: pair.base, longKey: pair.longKey, shortKey: pair.shortKey });
  }
  const overrides = Object.entries(takerOverrides)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = {
    pairs: unique,
    notional: Math.round(notional),
    ...(overrides.length ? { takerOverrides: Object.fromEntries(overrides) } : {}),
  };
  let serialized = JSON.stringify(payload);
  // L235: enforce bounded request payload size.
  while (serialized.length > MAX_BODY_BYTES && payload.pairs.length > 1) {
    payload.pairs.pop();
    serialized = JSON.stringify(payload);
  }
  return serialized;
}

function validDepthVerifyReport(value: unknown): value is PerpetualDepthVerifyReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<PerpetualDepthVerifyReport>;
  return candidate.schemaVersion === 1
    && typeof candidate.generatedAt === 'number' && Number.isFinite(candidate.generatedAt)
    && typeof candidate.notional === 'number' && Number.isFinite(candidate.notional)
    && Boolean(candidate.items && typeof candidate.items === 'object' && !Array.isArray(candidate.items));
}

export function usePerpetualDepthVerifySync(
  pairs: readonly DepthVerifyPairRequest[],
  notional: number,
  takerOverrides: Record<string, number>,
  active: boolean,
  onExpired: () => void,
  setReport: Dispatch<SetStateAction<PerpetualDepthVerifyReport | null>>,
  streamId?: string,
) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const expiredRef = useRef(onExpired);
  expiredRef.current = onExpired;
  const setReportRef = useRef(setReport);
  setReportRef.current = setReport;
  const overridesKey = useMemo(() => serializeOverrides(takerOverrides), [takerOverrides]);
  const requestKey = useMemo(() => buildRequestKey(pairs, notional, takerOverrides), [pairs, notional, takerOverrides]);
  const lastStreamIdRef = useRef<string | undefined>(streamId);
  const lastOverridesKeyRef = useRef<string>(overridesKey);

  useEffect(() => {
    if (lastStreamIdRef.current !== streamId) {
      lastStreamIdRef.current = streamId;
      setReportRef.current(null);
      setError('');
    }
  }, [streamId]);

  // Clear cached verified entries when fee overrides change so rotated-out items never retain stale fee totals.
  useEffect(() => {
    if (lastOverridesKeyRef.current !== overridesKey) {
      lastOverridesKeyRef.current = overridesKey;
      setReportRef.current(previous => {
        if (!previous) return null;
        const nextItems: Record<string, PerpetualDepthVerifyEntry> = {};
        for (const [key, item] of Object.entries(previous.items)) {
          if (item.status !== 'verified') nextItems[key] = item;
        }
        return { ...previous, items: nextItems };
      });
    }
  }, [overridesKey]);

  useEffect(() => {
    const payload = JSON.parse(requestKey) as { pairs: DepthVerifyPairRequest[]; notional: number; takerOverrides?: Record<string, number> };
    if (!active || !payload.pairs.length) {
      setLoading(false);
      return;
    }

    let stopped = false;
    let unsupported = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let version = 0;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = (ms: number) => {
      clearTimer();
      if (stopped || unsupported || !foregroundReadsAllowed(active)) return;
      timer = setTimeout(() => { void run(); }, ms);
    };

    const run = async () => {
      clearTimer();
      if (stopped || unsupported || !foregroundReadsAllowed(active)) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const myVersion = ++version;
      setLoading(true);
      try {
        const data = await api<unknown>(PERPETUAL_DEPTH_VERIFY_PATH, {
          body: payload,
          signal: current.signal,
          timeoutMs: 10_000,
        });
        if (stopped || current.signal.aborted || myVersion !== version) return;
        if (!validDepthVerifyReport(data)) throw new Error('自动深度核验格式异常');
        setReportRef.current(previous => mergeDepthVerifyReport(previous, data));
        setError('');
        const entries = Object.values(data.items);
        const warming = entries.some(item => item.status === 'pending' || item.status === 'deferred');
        schedule(warming ? POLL_WARMING_MS : POLL_STEADY_MS);
      } catch (cause) {
        if (stopped || current.signal.aborted || myVersion !== version) return;
        if (cause instanceof ApiError && cause.status === 401) {
          expiredRef.current();
          return;
        }
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 501)) {
          unsupported = true;
          setError('');
          return;
        }
        const message = cause instanceof ApiError && cause.message
          ? cause.message
          : cause instanceof Error && cause.message === '自动深度核验格式异常'
            ? cause.message
            : '后台深度核验暂时不可用';
        setError(message);
        schedule(POLL_ERROR_MS);
      } finally {
        if (!stopped && myVersion === version) setLoading(false);
      }
    };

    const synchronize = () => {
      if (!foregroundReadsAllowed(active)) {
        clearTimer();
        controller?.abort();
        setLoading(false);
      } else if (timer === null && !unsupported) {
        void run();
      }
    };

    const stopObserve = observeReadActivity(synchronize, () => {
      if (foregroundReadsAllowed(active) && !unsupported) void run();
    });
    if (foregroundReadsAllowed(active)) void run();

    return () => {
      stopped = true;
      clearTimer();
      controller?.abort();
      stopObserve();
    };
  }, [requestKey, active, streamId]);

  return { loading, error };
}

export function usePerpetualDepthVerify(
  pairs: readonly DepthVerifyPairRequest[],
  notional: number,
  takerOverrides: Record<string, number>,
  active: boolean,
  onExpired: () => void,
  streamId?: string,
) {
  const [report, setReport] = useState<PerpetualDepthVerifyReport | null>(null);
  const { loading, error } = usePerpetualDepthVerifySync(pairs, notional, takerOverrides, active, onExpired, setReport, streamId);
  const effectiveReport = report && report.notional === Math.round(notional) ? report : null;
  return { report: effectiveReport, loading, error };
}
