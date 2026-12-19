import { ChevronDown, Pause, Play, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  TICKER_TAPE_PATH,
  TICKER_TAPE_REFRESH_MS,
  TICKER_TAPE_TIMEOUT_MS,
  formatTickerSecondary,
  formatTickerValue,
  isTickerItemStale,
  parseTickerTapeView,
  resolveTickerHref,
  tickerSpeedBand,
  tickerValueUnitLabel,
  type TickerTapeItem,
  type TickerTapeView,
} from '../../src/ticker-tape.ts';
import { ApiError } from './api.ts';
import { clock } from './labels.ts';
import { LazyBoundary } from './LazyBoundary.tsx';
import { invalidateTickerTapeDisplay, useCoarseNow, useLiveResource } from './use-live-resource.ts';
import type { NavEntry } from './workspace-nav.ts';

const TickerTapeSettingsDialog = lazy(() => import('./TickerTapeSettingsDialog.tsx'));

const PAUSED_STORAGE_KEY = 'tp:ticker-tape-paused:v1';
const MIN_TRACK_ITEMS = 6;

function readPausedPreference(): boolean {
  try { return localStorage.getItem(PAUSED_STORAGE_KEY) === '1'; } catch { return false; }
}

function isTickerHardError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404);
}

interface TickerTapeProps {
  available: ReadonlySet<NavEntry>;
  onCollapse: () => void;
  onUnavailable: () => void;
  onExpired: () => void;
}

interface TickerEntryProps {
  item: TickerTapeItem;
  stale: boolean;
  href: string | null;
  clone: boolean;
  filler: boolean;
}

const TickerEntry = memo(function TickerEntry({ item, stale, href, clone, filler }: TickerEntryProps) {
  const valueText = formatTickerValue(item.value, item.valueUnit);
  const secondaryText = formatTickerSecondary(item.secondary);
  const unitLabel = tickerValueUnitLabel(item.valueUnit);
  const title = `${item.symbol} · ${item.venue} · ${valueText} (${unitLabel})${secondaryText ? ` · ${secondaryText}` : ''}${item.fromPosition ? ' · 持仓关注' : ''} · 更新 ${clock(item.updatedAt)}${stale ? '（陈旧）' : ''}`;
  const content = <>
    {item.fromPosition ? <span className="ticker-pos-tag">持</span> : null}
    <span className="ticker-symbol">{item.symbol}</span>
    <span className="ticker-venue">{item.venue}</span>
    <span className="ticker-value">{valueText}</span>
    {secondaryText ? <span className={`ticker-secondary ${item.direction}`}>{secondaryText}</span> : null}
    {stale ? <span className="ticker-stale-tag">旧</span> : null}
  </>;
  const itemClass = `ticker-item${stale ? ' is-stale' : ''}${item.fromPosition ? ' is-held' : ''}${filler ? ' ticker-filler' : ''}`;
  const hiddenFromAT = clone || filler;
  return <li className={itemClass} aria-hidden={hiddenFromAT || undefined} data-ticker-id={clone || filler ? undefined : item.id}>
    {href ? (
      <a
        className="ticker-link"
        href={href}
        title={title}
        tabIndex={hiddenFromAT ? -1 : undefined}
        aria-label={hiddenFromAT ? undefined : title}
      >
        {content}
      </a>
    ) : (
      <span className="ticker-static" title={title}>{content}</span>
    )}
  </li>;
});

/**
 * 工作台底部独立行情滚动条：
 * - 独立订阅 /api/ticker-tape（5 秒轮询，折叠或 404 时停读），避免牵连 App 或主内容区重渲染。
 * - 零内联 style=，通过离散 data-speed 与 CSS @keyframes 实现无缝循环；页面隐藏/悬停/聚焦自动暂停。
 */
export const TickerTape = memo(function TickerTape({
  available,
  onCollapse,
  onUnavailable,
  onExpired,
}: TickerTapeProps) {
  const [paused, setPaused] = useState(readPausedPreference);
  const [unavailable, setUnavailable] = useState(false);
  const [docHidden, setDocHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsBtnRef = useRef<HTMLButtonElement>(null);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => settingsBtnRef.current?.focus());
    }
  }, []);

  const handleSettingsSaved = useCallback(() => {
    invalidateTickerTapeDisplay(null, true);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const sync = () => setDocHidden(document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  const enabled = !unavailable;
  const live = useLiveResource<TickerTapeView>(TICKER_TAPE_PATH, {
    intervalMs: TICKER_TAPE_REFRESH_MS,
    timeoutMs: TICKER_TAPE_TIMEOUT_MS,
    parse: parseTickerTapeView,
    clearOnError: isTickerHardError,
    enabled,
    onExpired,
  });

  const missing = live.error instanceof ApiError && live.error.status === 404;
  useEffect(() => {
    if (!missing || unavailable) return;
    setUnavailable(true);
    onUnavailable();
  }, [missing, unavailable, onUnavailable]);

  const now = useCoarseNow(TICKER_TAPE_REFRESH_MS, live.receivedAt);

  const togglePaused = useCallback(() => {
    setPaused(prev => {
      const next = !prev;
      try { localStorage.setItem(PAUSED_STORAGE_KEY, next ? '1' : '0'); } catch { /* unavailable storage */ }
      return next;
    });
  }, []);

  const retry = useCallback(() => { void live.refresh(); }, [live.refresh]);

  const items = live.data?.items ?? [];
  const staleFlags = useMemo(
    () => items.map(item => isTickerItemStale(item, now)),
    [items, now],
  );
  const resolvedHrefs = useMemo(
    () => items.map(item => resolveTickerHref(item, available)),
    [items, available],
  );

  if (unavailable || missing) return null;

  const hasItems = items.length > 0;
  const repeats = hasItems ? Math.max(1, Math.ceil(MIN_TRACK_ITEMS / items.length)) : 0;
  const renderedCount = items.length * repeats;
  const speed = tickerSpeedBand(renderedCount);
  const allStale = hasItems && staleFlags.every(Boolean);
  const someStale = hasItems && staleFlags.some(Boolean);
  const failed = live.status === 'error' || live.status === 'offline';
  const readStale = live.data !== null && (
    failed
    || live.status === 'paused'
    || (live.status === 'loading' && live.error !== null)
    || (live.receivedAt !== null && now - live.receivedAt > 2 * TICKER_TAPE_REFRESH_MS + TICKER_TAPE_TIMEOUT_MS)
  );

  let tone: 'live' | 'warn' | 'error' | 'idle' = 'idle';
  let statusText = '等待行情';
  let statusTitle = '正在读取实时行情';
  if (live.status === 'offline') {
    tone = 'error';
    statusText = '离线';
    statusTitle = live.receivedAt ? `网络离线（停留在 ${clock(live.receivedAt)}）` : '网络离线';
  } else if (live.status === 'error') {
    tone = 'error';
    statusText = hasItems ? '陈旧' : '异常';
    statusTitle = `行情读取失败：${live.error?.message ?? '服务暂不可用'}${live.receivedAt ? `（停留在 ${clock(live.receivedAt)}）` : ''}`;
  } else if (!live.data) {
    tone = 'idle';
    statusText = '载入中';
    statusTitle = '正在载入工作台行情滚动条';
  } else if (!hasItems) {
    tone = 'idle';
    statusText = live.data.activeSources.length > 0 ? '采集中' : '未选行情';
    statusTitle = live.data.activeSources.length > 0
      ? '已启用行情源正在采集首轮数据，就绪后自动滚动'
      : '当前未启用任何公开行情板块，点击右侧设置调整';
  } else if (paused) {
    if (readStale || allStale) {
      tone = 'warn';
      statusText = '暂停·陈旧';
      statusTitle = live.data.latestUpdatedAt
        ? `滚动已手动暂停，且行情数据已过期（最新来源 ${clock(live.data.latestUpdatedAt)}）`
        : '滚动已手动暂停，且行情数据已过期';
    } else if (someStale) {
      tone = 'warn';
      statusText = '暂停·部分旧';
      statusTitle = live.data.latestUpdatedAt
        ? `滚动已手动暂停，部分行情来源陈旧（最新来源 ${clock(live.data.latestUpdatedAt)}）`
        : '滚动已手动暂停，部分行情来源陈旧';
    } else {
      tone = 'live';
      statusText = '已暂停';
      statusTitle = '滚动已手动暂停，点击右侧按钮继续';
    }
  } else if (readStale || allStale) {
    tone = 'warn';
    statusText = '陈旧';
    statusTitle = live.data.latestUpdatedAt
      ? `行情数据已过期（最新来源 ${clock(live.data.latestUpdatedAt)}）`
      : '行情数据已过期';
  } else if (someStale) {
    tone = 'warn';
    statusText = '部分旧';
    statusTitle = live.data.latestUpdatedAt
      ? `部分行情来源陈旧（最新来源 ${clock(live.data.latestUpdatedAt)}）`
      : '部分行情来源陈旧';
  } else {
    tone = 'live';
    statusText = '行情';
    statusTitle = live.data.latestUpdatedAt
      ? `实时行情 · 最新来源 ${clock(live.data.latestUpdatedAt)}`
      : '实时行情';
  }

  const effectivePaused = paused || docHidden || settingsOpen;
  const pace = live.data?.speed ?? 'normal';
  const renderGroup = (clone: boolean) => {
    const nodes = [];
    for (let round = 0; round < repeats; round++) {
      const filler = round > 0;
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx]!;
        nodes.push(
          <TickerEntry
            key={`${clone ? 'c' : 'm'}-${round}-${item.id}`}
            item={item}
            stale={staleFlags[idx]!}
            href={resolvedHrefs[idx]!}
            clone={clone}
            filler={filler}
          />,
        );
      }
    }
    return <ul className={clone ? 'ticker-group ticker-group-clone' : 'ticker-group'} aria-hidden={clone || undefined}>
      {nodes}
    </ul>;
  };

  return <section
    className="ticker-tape"
    aria-label="实时行情滚动条"
    data-ticker-tape=""
    data-tone={tone}
    data-paused={effectivePaused ? 'true' : 'false'}
  >
    {hasItems ? (
      <button
        type="button"
        className={`ticker-status ticker-status-toggle ${tone}`}
        aria-pressed={paused}
        aria-label="点按切换行情滚动"
        title={`${statusTitle}（点按切换暂停或继续）`}
        onClick={togglePaused}
      >
        <span className="ticker-dot" aria-hidden="true" />
        <span className="ticker-status-text">{statusText}</span>
      </button>
    ) : (
      <div className={`ticker-status ${tone}`} title={statusTitle}>
        <span className="ticker-dot" role="img" aria-label={statusTitle} />
        <span className="ticker-status-text">{statusText}</span>
      </div>
    )}
    <div className="ticker-viewport">
      {hasItems ? (
        <div className="ticker-track" data-speed={speed} data-pace={pace}>
          {renderGroup(false)}
          {renderGroup(true)}
        </div>
      ) : (
        <div className="ticker-empty" role="status">{statusTitle}</div>
      )}
    </div>
    <div className="ticker-controls">
      {failed || readStale ? (
        <button
          type="button"
          className="ticker-btn ticker-btn-refresh"
          aria-label="刷新行情滚动条"
          title="立即重试读取行情"
          onClick={retry}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      ) : null}
      {hasItems ? (
        <button
          type="button"
          className="ticker-btn ticker-btn-pause"
          aria-pressed={paused}
          aria-label={paused ? '继续行情滚动' : '暂停行情滚动'}
          title={paused ? '继续行情滚动' : '暂停行情滚动'}
          onClick={togglePaused}
        >
          {paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
        </button>
      ) : null}
      <button
        ref={settingsBtnRef}
        type="button"
        className="ticker-btn ticker-btn-settings"
        aria-label="底栏行情设置"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
        title="设置显示板块、自选与持仓自动导入"
        onClick={() => setSettingsOpen(true)}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="ticker-btn ticker-btn-collapse"
        aria-label="收起行情滚动条"
        title="收起行情滚动条"
        onClick={onCollapse}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
    </div>
    {settingsOpen && typeof document !== 'undefined' ? createPortal(
      <LazyBoundary what="底栏行情设置" className="ticker-settings-fallback" onDismiss={closeSettings} dismissLabel="关闭">
        <Suspense fallback={null}>
          <TickerTapeSettingsDialog
            onClose={closeSettings}
            onSaved={handleSettingsSaved}
            onExpired={onExpired}
          />
        </Suspense>
      </LazyBoundary>,
      document.body,
    ) : null}
  </section>;
});
