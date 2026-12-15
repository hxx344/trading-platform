import { useEffect, useReducer } from 'react';
import { OPTIONS_AI_NOTICE_MS, OPTIONS_AI_NOTICE_PATH, clearNoticeOnError, currentOptionsAiNotice } from './options-ai-notice.ts';
import type { OptionsAiNotice } from './options-ai-types.ts';
import { useLiveResource } from './use-live-resource.ts';

/** Wake only at expiry, without re-rendering the entire proposal history on a one-second timer. */
export function useAiDeadline(receivedAt: number | null, now?: number, expiresAt?: number) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (receivedAt === null || !now || !expiresAt || expiresAt <= now) return;
    const timer = setTimeout(tick, Math.max(0, receivedAt + (expiresAt - now) - Date.now()));
    return () => clearTimeout(timer);
  }, [receivedAt, now, expiresAt]);
}

/** Both navigation marks share the same request, pause rules and server-relative expiry. */
export function useOptionsAiNotice(enabled: boolean, onExpired: () => void) {
  const read = useLiveResource<OptionsAiNotice>(OPTIONS_AI_NOTICE_PATH, { intervalMs: OPTIONS_AI_NOTICE_MS, enabled, clearOnError: clearNoticeOnError, onExpired });
  const data = currentOptionsAiNotice(read, Date.now());
  useAiDeadline(read.receivedAt, data?.pending?.now, data?.pending?.expiresAt);
  return { data, refresh: read.refresh };
}
