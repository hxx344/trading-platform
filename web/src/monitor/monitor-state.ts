import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnthropicShares } from '../../../src/vendor/anthropic-market.mjs';
import type { MonitorScopes } from '../../../src/shell-view.ts';
import { api, ApiError } from '../api.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { parseControl, parseControls, switchFailure, toggleBody, type MonitorControl, type MonitorControls } from './monitor-control.ts';

export const MONITOR_STATE_PATH = '/api/monitor/state';
export const MONITOR_READ_TIMEOUT_MS = 10_000;
export const MONITOR_STATE_MS = 60_000;
export const CONTROL_TIMEOUT_MS = 15_000;
export const MONITOR_MARKETS = ['anthropic', 'oil', 'goldoil', 'hynix'] as const;

// controls is null from a service older than M-3c (no run switch): the page then shows the markets as before.
export type MonitorState = { markets: string[]; anthropic: { shares: AnthropicShares } | null; controls: MonitorControls | null };

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

export function parseMonitorState(raw: unknown): MonitorState {
  const value = raw as { markets?: unknown; anthropic?: { shares?: { outstanding?: unknown; diluted?: unknown } }; controls?: unknown } | null;
  if (!value || !Array.isArray(value.markets) || !value.markets.every(market => typeof market === 'string')) throw new Error('行情监控状态格式不正确');
  const controls = parseControls(value.controls, value.markets);
  if (!value.markets.includes('anthropic')) return { markets: value.markets, anthropic: null, controls };
  const shares = value.anthropic?.shares;
  if (!shares || !positive(shares.outstanding) || !positive(shares.diluted)) throw new Error('行情监控状态缺少 Anthropic 股数');
  return { markets: value.markets, anthropic: { shares: { outstanding: shares.outstanding, diluted: shares.diluted } }, controls };
}

export function useMonitorControlState({ scopes, onControlChanged, onExpired }: {
  scopes: MonitorScopes | null;
  onControlChanged: (market: string, control: MonitorControl) => Promise<void>;
  onExpired: () => void;
}) {
  // The first full snapshot must be read after the shell establishes the collector generations.
  const state = useLiveResource<MonitorState>(MONITOR_STATE_PATH, {
    intervalMs: MONITOR_STATE_MS, timeoutMs: MONITOR_READ_TIMEOUT_MS, parse: parseMonitorState, enabled: scopes !== null, onExpired,
  });
  const [pending, setPending] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<{ market: string; text: string } | null>(null);
  const pendingRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { data: current, refresh } = state;
  const toggle = useCallback(async (market: string) => {
    const control = current?.controls?.[market];
    if (!current || !control || pendingRef.current !== null || pending) return;
    pendingRef.current = market;
    setPending(market); setSwitchError(null);
    try {
      const view = parseControl(await api<unknown>(`/api/monitor/${market}/control`, { body: toggleBody(control), timeoutMs: CONTROL_TIMEOUT_MS }));
      await onControlChanged(market, view);
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      const answered = error instanceof ApiError;
      setSwitchError({ market, text: switchFailure(answered ? error.status : null, answered ? error.code : undefined, answered ? error.message : null) });
      // A conflict or an unknown outcome: read the switch again so the page shows what the service has.
      if (!answered || error.code === 'control_conflict') void refresh();
    } finally {
      pendingRef.current = null;
      if (mountedRef.current) setPending(null);
    }
  }, [current, pending, refresh, onControlChanged, onExpired]);
  return { state, pending, switchError, toggle };
}
