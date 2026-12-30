// 改编自 project-aggregation 工作台 src/use-live-resource.ts（提交 056e9c3）：请求层换成本服务的 api.ts；增加 background。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { createResourceStore, monitorGenerationChanged, readAccessDenied, type DisplayRetention, type ResourceSnapshot, type Subscription } from './live-resource.ts';
import type { FlashView, MovesView } from './news/news.ts';
import { READ_SESSION_EXPIRED } from './shared/read-cache-events.ts';
import type { StateView } from '../../src/fundingbook/views.ts';
import type { GlobalRiskOverview } from '../../src/service/global-risk.ts';

// 工作台只读页面的共享读取入口，调度与失效规则见 live-resource.ts。
const store = createResourceStore({
  now: () => Date.now(), hidden: () => document.hidden, online: () => navigator.onLine,
  setTimer: (callback, ms) => setTimeout(callback, ms), clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  listen: wake => {
    document.addEventListener('visibilitychange', wake);
    for (const name of ['online', 'offline', 'focus', 'pageshow']) window.addEventListener(name, wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      for (const name of ['online', 'offline', 'focus', 'pageshow']) window.removeEventListener(name, wake);
    };
  },
});

if (typeof window !== 'undefined') window.addEventListener(READ_SESSION_EXPIRED, () => {
  store.invalidate(() => true, new ApiError('会话已失效，请重新登录。', 401));
});

export function invalidateMonitorDisplay(market: string, error: Error | null, reload = false) {
  const prefix = `/api/monitor/${market}/`;
  store.invalidate(key => key.startsWith(prefix), error, reload);
}

export const isVarScreenerKey = (key: string) =>
  key === '/api/var-screener' || key.startsWith('/api/var-screener/') || key.startsWith('/api/var-screener?');
export const isApyxKey = (key: string) =>
  key === '/api/apyx' || key === '/api/apyx/history' || key.startsWith('/api/apyx/history?');
export const isOptionsIvKey = (key: string) =>
  key === '/api/options/iv' || key.startsWith('/api/options/iv?');
export const isNewsKey = (key: string) =>
  key === '/api/news' || key === '/api/news/moves';
export const isFundingBookKey = (key: string) =>
  key === '/api/fundingbook/state';
export const isTokenRegimeKey = (key: string) =>
  key === '/api/token-regime/state'
  || key === '/api/token-regime/detail'
  || key.startsWith('/api/token-regime/detail?')
  || key === '/api/token-regime/alpha-control'
  || key.startsWith('/api/token-regime/alpha-control?');
export const isOnchainDiscountKey = (key: string) =>
  key === '/api/onchain-discount/state'
  || key === '/api/onchain-discount/detail'
  || key.startsWith('/api/onchain-discount/detail?')
  || key === '/api/onchain-discount/alerts';
export const isFundingArbKey = (key: string) =>
  key === '/api/funding-arb/state'
  || key.startsWith('/api/funding-arb/state?')
  || key.startsWith('/api/funding-arb/backfill?')
  || key === '/api/funding-arb/detail'
  || key.startsWith('/api/funding-arb/detail?')
  || key === '/api/funding-arb/multi-leg'
  || key.startsWith('/api/funding-arb/multi-leg?');
export const isTickerTapeKey = (key: string) => key === '/api/ticker-tape';
export const isOverviewKey = (key: string) => key === '/api/risk/overview';

const invalidator = (matches: (key: string) => boolean) => (error: Error | null, reload = false) => {
  store.invalidate(matches, error, reload);
};

export const invalidateVarScreenerDisplay = invalidator(isVarScreenerKey);
export const invalidateApyxDisplay = invalidator(isApyxKey);
export const invalidateOptionsIvDisplay = invalidator(isOptionsIvKey);
export const invalidateNewsDisplay = invalidator(isNewsKey);
export const invalidateFundingBookDisplay = invalidator(isFundingBookKey);
export const invalidateTokenRegimeDisplay = invalidator(isTokenRegimeKey);
export const invalidateOnchainDiscountDisplay = invalidator(isOnchainDiscountKey);
export const invalidateFundingArbDisplay = invalidator(isFundingArbKey);
export const invalidateTickerTapeDisplay = invalidator(isTickerTapeKey);
export const invalidateOverviewDisplay = invalidator(isOverviewKey);

export const MOVES_STALE_MS = 90_000;
export const FUNDINGBOOK_STALE_MS = 30_000;

export const newsRetention: DisplayRetention<FlashView> = {
  history: true,
  fresh(view, now) {
    return view.connection.state === 'open'
      && !view.rest.error
      && view.connection.since <= now
      && (view.connection.lastPushAt === null || view.connection.lastPushAt <= now)
      && view.rest.at !== null
      && view.rest.at <= now;
  },
};

export const movesRetention: DisplayRetention<MovesView> = {
  history: true,
  fresh(view, now) {
    return !view.loading
      && view.channels.length > 0
      && view.channels.every(channel => !channel.error && channel.at !== null && channel.at <= now && now - channel.at < MOVES_STALE_MS);
  },
};

export const fundingBookRetention: DisplayRetention<StateView> = {
  history: true,
  fresh(view, now) {
    return !view.solving
      && view.checkedAt <= now
      && now < view.checkedAt + FUNDINGBOOK_STALE_MS;
  },
};

/** 切回总览驾驶舱时 0ms 瞬时展示上次缓存快照，同时立即在后台向服务端复核最新状态。 */
export const overviewRetention: DisplayRetention<GlobalRiskOverview> = {
  history: true,
  fresh: () => false,
};

/** 在 React 首帧挂载前预热共享只读资源，与后续 useLiveResource 复用同一单飞请求（0 重复请求）。 */
export function prefetchLiveResource<T>(
  path: string,
  { timeoutMs = 10_000, retain }: { timeoutMs?: number; retain?: DisplayRetention<T> } = {},
): void {
  if (typeof window === 'undefined') return;
  store.prefetch<T>(path, {
    read: signal => api<T>(path, { signal, timeoutMs }),
    retain,
  });
}

/** Replace the in-flight read, keeping metadata for markets whose collector has not changed. */
export const revalidateMonitorState = () => store.refresh('/api/monitor/state');

export type LiveResource<T> = ResourceSnapshot<T> & {
  // 立即重读，之前发出的读取作废。
  refresh: () => Promise<void>;
  // 写操作确认后的结果直接成为当前值，之前发出的读取作废。
  commit: (data: T) => void;
};

type Options<T> = {
  // null 表示只在打开时读取一次，之后靠 refresh；变化时只调整计时。
  intervalMs: number | null;
  timeoutMs?: number;
  // 边界校验：抛错按读取失败处理，不覆盖上次结果。
  parse?: (raw: unknown) => T;
  // An authoritative refusal revokes the previous view, including through subsequent transient failures.
  clearOnError?: (error: unknown) => boolean;
  // A conditional history read can use its own transport while sharing the same polling lifecycle.
  read?: (signal: AbortSignal) => Promise<T>;
  // 只有明确列入的只读展示数据可以跨页面复用；私有账户、执行盘口与预览不传此项。
  retain?: DisplayRetention<T>;
  // false 时不订阅，重新启用后从当前范围的订阅取数。
  enabled?: boolean;
  // true 时页面隐藏也照常轮询（离线仍暂停）；变化时只调整本订阅者，不重新订阅。
  background?: boolean;
  onExpired: () => void;
};

const INITIAL_LOADING: ResourceSnapshot<unknown> = { data: null, error: null, status: 'loading', receivedAt: null };
const INITIAL_PAUSED: ResourceSnapshot<unknown> = { data: null, error: null, status: 'paused', receivedAt: null };
const initial = <T,>(enabled: boolean): ResourceSnapshot<T> => (enabled ? INITIAL_LOADING : INITIAL_PAUSED) as ResourceSnapshot<T>;

export type CoarseClockEnv = {
  now: () => number;
  hidden: () => boolean;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  listen: (onVisibility: () => void, onPageshow: () => void) => () => void;
};

export function attachCoarseClock(
  intervalMs: number,
  onTick: (now: number) => void,
  env: CoarseClockEnv,
): () => void {
  let timer: unknown = null;
  const stop = () => {
    if (timer !== null) {
      env.clearTimer(timer);
      timer = null;
    }
  };
  const arm = () => {
    stop();
    if (env.hidden()) return;
    timer = env.setTimer(() => onTick(env.now()), intervalMs);
  };
  const onWake = () => {
    if (env.hidden()) return;
    onTick(env.now());
    arm();
  };
  const onVisibility = () => {
    if (env.hidden()) stop();
    else onWake();
  };
  arm();
  const unlisten = env.listen(onVisibility, onWake);
  return () => {
    stop();
    unlisten();
  };
}

export function startCoarseClock(intervalMs: number, onTick: (now: number) => void): () => void {
  return attachCoarseClock(intervalMs, onTick, {
    now: () => Date.now(),
    hidden: () => typeof document !== 'undefined' && document.hidden,
    setTimer: (callback, ms) => setInterval(callback, ms),
    clearTimer: id => clearInterval(id as ReturnType<typeof setInterval>),
    listen: (onVisibility, onPageshow) => {
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pageshow', onPageshow);
      return () => {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pageshow', onPageshow);
      };
    },
  });
}

/** Coarse local clock for memoized pages so time-based staleness updates without riding the 2s shell poll. */
export function useCoarseNow(intervalMs: number, syncAt?: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const prevSync = useRef(syncAt);
  useEffect(() => {
    if (prevSync.current === syncAt) return;
    prevSync.current = syncAt;
    if (syncAt !== undefined && syncAt !== null) setNow(Date.now());
  }, [syncAt]);
  useEffect(() => startCoarseClock(intervalMs, setNow), [intervalMs]);
  return now;
}

// 同一 path 的订阅者共享请求与结果，读取函数、超时与校验以第一个订阅者为准，
// 所以共享同一 path 的页面须使用相同的 timeoutMs 与 parse。
export function useLiveResource<T>(path: string, { intervalMs, timeoutMs = 10_000, parse, clearOnError, read: customRead, retain, enabled = true, background = false, onExpired }: Options<T>): LiveResource<T> {
  const [state, setState] = useState<{ path: string; snapshot: ResourceSnapshot<T> }>(() => ({
    path,
    snapshot: enabled ? (store.peek<T>(path, retain) ?? initial<T>(true)) : initial<T>(false),
  }));
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const parser = useRef(parse);
  parser.current = parse;
  const handled = useRef<Error | null>(null);
  const interval = useRef(intervalMs);
  interval.current = intervalMs;
  const inBackground = useRef(background);
  inBackground.current = background;
  const subscription = useRef<Subscription | null>(null);
  useEffect(() => {
    if (!enabled) {
      setState({ path, snapshot: initial<T>(false) });
      return undefined;
    }
    const read = async (signal: AbortSignal) => {
      try {
        if (customRead) return await customRead(signal);
        const raw = await api<unknown>(path, { signal, timeoutMs });
        return parser.current ? parser.current(raw) : raw as T;
      } catch (error) {
        const market = /^\/api\/monitor\/(anthropic|oil|goldoil|hynix)\//.exec(path)?.[1];
        if (market && !signal.aborted && error instanceof ApiError && (error.status === 423 || monitorGenerationChanged(error) || path.endsWith('/quote') && readAccessDenied(error))) {
          store.invalidate(key => key !== path && key.startsWith(`/api/monitor/${market}/`), error);
        }
        throw error;
      }
    };
    const current = store.subscribe<T>(path, { read, retain, clearOnError, intervalMs: interval.current, background: inBackground.current }, snapshot => {
      if (snapshot.error instanceof ApiError && snapshot.error.status === 401 && snapshot.error !== handled.current) { handled.current = snapshot.error; expired.current(); }
      if (path === '/api/shell' && snapshot.status === 'ready') store.resumeSession();
      setState({ path, snapshot });
    });
    subscription.current = current;
    return () => { if (subscription.current === current) subscription.current = null; current(); };
  }, [path, enabled, timeoutMs, customRead, retain, clearOnError]);
  // 间隔随页面状态变化时只调整计时，不重新订阅。
  useEffect(() => { subscription.current?.retune(intervalMs); }, [intervalMs]);
  useEffect(() => { subscription.current?.setBackground(background); }, [background]);
  const refresh = useCallback(() => store.refresh(path), [path]);
  const commit = useCallback((data: T) => store.commit(path, data), [path]);
  const snapshot = enabled && state.path === path
    ? state.snapshot
    : enabled
      ? (store.peek<T>(path, retain) ?? initial<T>(true))
      : initial<T>(false);
  // store 用 paused 调度暂停与复核，页面继续显示原来的失败原因，避免卸载重试入口。
  return useMemo(() => {
    const status = snapshot.status === 'paused' && snapshot.data === null && snapshot.error ? 'error' : snapshot.status;
    return { ...snapshot, status, refresh, commit };
  }, [snapshot, refresh, commit]);
}
