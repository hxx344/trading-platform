import { useEffect, useRef, useState } from 'react';
import type { CatalogResponse, PairConfig } from '../../../src/crossex/types.ts';
import { readAccessDenied } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { CATALOG_ENTRY_RETRY_DELAYS_MS, catalogEntryPath, entrySymbols, isRetryableCatalogError, resolveEntry } from './crossex-entry.ts';

// 稳定引用，避免 useLiveResource 重复订阅；手动重试遇 5xx 时清空旧无效目录，避免旧错误遮蔽新故障。
const CLEAR_CATALOG_ON_ERROR = () => true;

type EntryRetryState = { path: string; force: boolean; attempts: number; triggeredError: Error | null };

export function useCrossExEntry(contracts: string | undefined, onExpired: () => void, source: 'ranking' | 'desk') {
  const symbols = contracts ? entrySymbols(contracts) : null;
  const catalogPath = symbols ? catalogEntryPath(symbols) : '';
  const [retry, setRetry] = useState<EntryRetryState>({ path: catalogPath, force: false, attempts: 0, triggeredError: null });
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const samePath = retry.path === catalogPath;
  // 排行点击定向拉新。落地复核使用不同的订阅地址，避免切页期间复用排行快照提前打开工作台。
  const force = !!symbols && (source === 'ranking' || (samePath && retry.force));
  if (!samePath) setRetry({ path: catalogPath, force: false, attempts: 0, triggeredError: null });
  const catalog = useLiveResource<CatalogResponse>(force ? catalogPath + '&refresh=1' : catalogPath, {
    enabled: !!symbols, intervalMs: null, timeoutMs: 20_000, clearOnError: CLEAR_CATALOG_ON_ERROR, onExpired,
  });
  const attempts = samePath ? retry.attempts : 0;
  const triggeredError = samePath ? retry.triggeredError : null;
  const maxRetries = CATALOG_ENTRY_RETRY_DELAYS_MS.length;
  const { status: catalogStatus, error: catalogError, data: catalogData, refresh: refreshCatalog } = catalog;
  const retryableError = Boolean(
    symbols && !catalogData && catalogStatus === 'error' && isRetryableCatalogError(catalogError),
  );
  const alreadyTriggered = Boolean(catalogError && triggeredError === catalogError);
  const waitingNextRetry = retryableError && !alreadyTriggered && attempts < maxRetries;
  const resumingInterruptedRetry = retryableError && alreadyTriggered;

  useEffect(() => {
    if (!waitingNextRetry || !catalogError) return undefined;
    const delay = CATALOG_ENTRY_RETRY_DELAYS_MS[attempts];
    if (delay === undefined) return undefined;
    let disposed = false;
    let waitingVisible = false;
    const fire = () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.hidden) {
        waitingVisible = true;
        return;
      }
      retryTimer.current = undefined;
      setRetry({ path: catalogPath, force, attempts: attempts + 1, triggeredError: catalogError });
      void refreshCatalog();
    };
    const onVisibility = () => {
      if (!waitingVisible || (typeof document !== 'undefined' && document.hidden)) return;
      waitingVisible = false;
      fire();
    };
    const timer = setTimeout(fire, delay);
    retryTimer.current = timer;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (retryTimer.current === timer) retryTimer.current = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [waitingNextRetry, catalogPath, catalogError, attempts, force, refreshCatalog]);

  function retryNow() {
    if (retryTimer.current !== undefined) {
      clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
    }
    // 已使用强制重查地址时直接刷新，否则切换地址触发首次重查。
    setRetry({ path: catalogPath, force: true, attempts: 0, triggeredError: catalogError });
    if (force) void refreshCatalog();
  }

  let pair: PairConfig | null = null;
  let detail = catalogError?.message;
  if (symbols && catalogData && !catalogError) {
    try {
      pair = resolveEntry(symbols, catalogData);
    } catch (error) { detail = (error as Error).message; }
  }
  const canRecoverOnOnline = !catalogError
    || (isRetryableCatalogError(catalogError) && (attempts < maxRetries || alreadyTriggered));
  const offline = !!symbols && !catalogData && catalogStatus === 'offline' && canRecoverOnOnline;
  const loading = !!symbols && (catalogStatus === 'loading' || (!catalogError && catalogStatus === 'paused')
    || waitingNextRetry || resumingInterruptedRetry);
  return {
    pair, catalogData, catalogStatus, denied: readAccessDenied(catalogError), detail, offline, loading, canRetry: !!symbols, retryNow, maxRetries,
    retryStep: waitingNextRetry ? attempts + 1 : attempts,
    retryBusy: catalogStatus === 'loading' || resumingInterruptedRetry,
  };
}
