import { useEffect, useReducer } from 'react';
import { api } from '../api.ts';
import { OPTIONS_AI_NOTICE_MS, OPTIONS_AI_NOTICE_PATH, clearNoticeOnError, currentOptionsAiNotice } from './options-ai-notice.ts';
import type { OptionsAiNotice } from './options-ai-types.ts';
import { useLiveResource } from '../use-live-resource.ts';

/** Count the round trip against the server's remaining TTL. The local clock may differ from the server's. */
export function optionsAiRead<T>(path: string) {
  return async (signal: AbortSignal) => {
    const requestedAt = Date.now();
    return { ...await api<T>(path, { signal, timeoutMs: 10_000 }), requestedAt };
  };
}
const readNotice = optionsAiRead<OptionsAiNotice>(OPTIONS_AI_NOTICE_PATH);

/** Wake only at expiry, without re-rendering the entire proposal history on a one-second timer. */
export function useAiDeadline(requestedAt?: number, now?: number, expiresAt?: number) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (requestedAt === undefined || now === undefined || expiresAt === undefined || expiresAt <= now) return;
    const timer = setTimeout(tick, Math.max(0, requestedAt + (expiresAt - now) - Date.now()));
    return () => clearTimeout(timer);
  }, [requestedAt, now, expiresAt]);
}

/** Both navigation marks share the same request, pause rules and server-relative expiry. */
export function useOptionsAiNotice(enabled: boolean, onExpired: () => void) {
  const read = useLiveResource(OPTIONS_AI_NOTICE_PATH, { read: readNotice, intervalMs: OPTIONS_AI_NOTICE_MS, enabled, clearOnError: clearNoticeOnError, onExpired });
  const data = currentOptionsAiNotice(read, Date.now());
  useAiDeadline(read.data?.requestedAt, data?.pending?.now, data?.pending?.expiresAt);
  return { data, refresh: read.refresh };
}
