// 币种阶段与见顶见底研判页（#/token-regime 与 #/token-regime/<id>，docs/token-regime.md）。
// - 零内联 style=、零 <script>、零外域 <img>，严格遵守生产 CSP；
// - 四大区块：页头+KPI+健康胶囊、区域一全市场初筛雷达、区域二深度观察池总览与人工核验添加、
//   区域三单币四维详情+三联同步 SvgPlot/createHoverStore() 叠图复盘+2×2 四维明细卡片、区域四飞书告警。
import './token-regime.css';
import { ChevronDown, Plus, RefreshCw, Search, Tag, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ADDRESS_TAG_TYPES,
  shortHex,
  TOKEN_REGIME_SUPPORTED_CHAINS,
  UNLOCK_CATEGORIES,
  type AddressTagType,
  type TokenRegimeChainId,
  type UnlockCategory,
} from '../../src/token-regime/contracts.ts';
import {
  DETAIL_TIME_RANGES,
  PERP_HISTORY_INTERVALS,
  RADAR_TAG_LABELS,
  type DetailTimeRange,
  type PerpHistoryInterval,
  type RadarRowView,
  type SearchCandidateResult,
  type TokenChainBinding,
  type TokenRegimeDetailView,
  type TokenRegimeRefreshResult,
  type TokenRegimeStateView,
} from '../../src/token-regime/types.ts';
import { api, ApiError } from './api.ts';
import { readFailure } from './live-resource.ts';
import { RequestIds } from './request-ids.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { createHoverStore, SvgPlot, type PlotLayer } from './svg-plot.tsx';
import { TokenRegimeAlertsPanel } from './TokenRegimeAlertsPanel.tsx';
import {
  ADDRESS_TAG_LABELS,
  buildTokenRegimeOverlayData,
  chainShortName,
  chartXTickForRange,
  EMPTY_ADDRESS_TAG_DRAFT,
  EMPTY_UNLOCK_DRAFT,
  EMPTY_WATCHLIST_DRAFT,
  filterAndSortRadar,
  fmtCompactCoins,
  fmtCompactUsd,
  fmtDateTime,
  fmtDurationSince,
  fmtFunding8h,
  fmtPrice,
  fmtSignedPct,
  parseAddressTagDraft,
  parseTokenRegimeDetail,
  parseTokenRegimeState,
  parseUnlockDraft,
  parseWatchlistDraft,
  REGIME_PHASE_META,
  TOKEN_REGIME_DETAIL_PATH,
  TOKEN_REGIME_DETAIL_POLL_MS,
  TOKEN_REGIME_POLL_MS,
  TOKEN_REGIME_READ_TIMEOUT_MS,
  TOKEN_REGIME_REFRESH_PATH,
  TOKEN_REGIME_SAMPLING_PATH,
  TOKEN_REGIME_SEARCH_PATH,
  TOKEN_REGIME_STATE_PATH,
  TOKEN_REGIME_TAGS_DELETE_PATH,
  TOKEN_REGIME_TAGS_SAVE_PATH,
  TOKEN_REGIME_UNLOCKS_DELETE_PATH,
  TOKEN_REGIME_UNLOCKS_SAVE_PATH,
  TOKEN_REGIME_WATCHLIST_DELETE_PATH,
  TOKEN_REGIME_WATCHLIST_SAVE_PATH,
  TOKEN_REGIME_WRITE_TIMEOUT_MS,
  transferFlowBadge,
  UNLOCK_CATEGORY_LABELS,
  type AddressTagDraft,
  type OiChartMode,
  type RadarAssetScope,
  type RadarSortKey,
  type RadarTagFilter,
  type UnlockEventDraft,
  type WatchlistDraft,
} from './token-regime-form.ts';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const PLOT_MARGIN = { top: 12, right: 62, bottom: 28 };
const VENUE_COLORS = ['var(--accent)', 'var(--emerald)', 'var(--warning)', 'var(--chart-5)'] as const;

interface Props {
  tokenId: string | null;
  onExpired: () => void;
}

function signTone(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  return v >= 0 ? 'token-regime-pos' : 'token-regime-neg';
}

export function TokenRegimePage({ tokenId: routeTokenId, onExpired }: Props) {
  const now = useCoarseNow(15_000);
  const [selectedId, setSelectedId] = useState<string | null>(routeTokenId);
  useEffect(() => {
    if (routeTokenId !== null) setSelectedId(routeTokenId);
  }, [routeTokenId]);

  const stateRes = useLiveResource<TokenRegimeStateView>(TOKEN_REGIME_STATE_PATH, {
    intervalMs: TOKEN_REGIME_POLL_MS,
    timeoutMs: TOKEN_REGIME_READ_TIMEOUT_MS,
    parse: parseTokenRegimeState,
    onExpired,
  });

  const data = stateRes.data;
  const stateFailure = readFailure(stateRes);
  const stateStale = stateRes.status !== 'ready' || stateFailure !== null || !!stateRes.cached;
  const activeTokenId = useMemo(() => {
    if (!data) return selectedId;
    if (selectedId && data.watchlist.some(w => w.id === selectedId)) return selectedId;
    return data.watchlist[0]?.id ?? null;
  }, [data, selectedId]);

  const [detailRange, setDetailRange] = useState<DetailTimeRange>('7d');
  const [detailInterval, setDetailInterval] = useState<PerpHistoryInterval>('1h');
  const [oiMode, setOiMode] = useState<OiChartMode>('same_set');
  const [overlayNormOi, setOverlayNormOi] = useState(true);
  const hoverStore = useMemo(() => createHoverStore(), []);

  const detailPath = activeTokenId
    ? `${TOKEN_REGIME_DETAIL_PATH}?id=${encodeURIComponent(activeTokenId)}&range=${detailRange}&interval=${detailInterval}`
    : TOKEN_REGIME_DETAIL_PATH;
  const detailRes = useLiveResource<TokenRegimeDetailView>(detailPath, {
    intervalMs: TOKEN_REGIME_DETAIL_POLL_MS,
    timeoutMs: TOKEN_REGIME_READ_TIMEOUT_MS,
    enabled: Boolean(activeTokenId),
    parse: parseTokenRegimeDetail,
    onExpired,
  });
  const detailFailure = readFailure(detailRes);
  const detailStale = detailRes.status !== 'ready' || detailFailure !== null || !!detailRes.cached;

  // 刷新控制
  const [refreshing, setRefreshing] = useState(false);
  const [samplingWrite, setSamplingWrite] = useState<'global' | 'single' | null>(null);
  const savingSampling = samplingWrite !== null;
  const searchDisabled = stateStale || !data?.samplingEnabled || samplingWrite === 'global';
  const samplingIds = useMemo(() => new RequestIds(), []);
  const samplingEpoch = useRef(0);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => refreshAbortRef.current?.abort(), []);

  // 区域一：初筛雷达筛选与折叠
  const [radarOpen, setRadarOpen] = useState(true);
  const [radarTag, setRadarTag] = useState<RadarTagFilter>('all');
  const [radarVenue, setRadarVenue] = useState('all');
  const [radarQuery, setRadarQuery] = useState('');
  const [radarAssetScope, setRadarAssetScope] = useState<RadarAssetScope>('crypto');
  const [radarSort, setRadarSort] = useState<RadarSortKey>('intensity');

  // 区域二：添加/编辑观察币表单 + DexScreener/DefiLlama 按需搜索
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [watchDraft, setWatchDraft] = useState<WatchlistDraft>(EMPTY_WATCHLIST_DRAFT);
  const [extraChains, setExtraChains] = useState<TokenChainBinding[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<SearchCandidateResult | null>(null);
  const searchSeqRef = useRef(0);
  const [watchSaving, setWatchSaving] = useState(false);
  const [watchNotice, setWatchNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  // 区域三：地址手动打标签表单
  const [tagDraft, setTagDraft] = useState<AddressTagDraft>(EMPTY_ADDRESS_TAG_DRAFT);
  const [tagSaving, setTagSaving] = useState(false);
  const [tagNotice, setTagNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  // 区域三：手动解锁日历表单
  const [unlockDraft, setUnlockDraft] = useState<UnlockEventDraft>(EMPTY_UNLOCK_DRAFT);
  const [unlockSaving, setUnlockSaving] = useState(false);
  const [unlockNotice, setUnlockNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  const selectToken = useCallback((id: string) => {
    setSelectedId(id);
    if (typeof window !== 'undefined' && window.location.hash !== `#/token-regime/${id}`) {
      window.location.hash = `#/token-regime/${id}`;
    }
  }, []);

  const handleRefresh = useCallback(async () => {
    if (stateStale || !data?.samplingEnabled || refreshing || savingSampling) return;
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    setRefreshing(true);
    setRefreshNote(null);
    try {
      const res = await api<TokenRegimeRefreshResult>(TOKEN_REGIME_REFRESH_PATH, {
        body: {},
        timeoutMs: 30_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      stateRes.commit(res.state);
      if (!res.refreshed && res.cooldownRemainingMs === 0) {
        setRefreshNote('本轮刷新未完成，请核对采样状态后重试。');
      } else if (!res.refreshed) {
        const sec = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1000));
        setRefreshNote(`冷却中，${sec} 秒后可再次手动刷新`);
      } else {
        setRefreshNote('已刷新全市场雷达与已启用的观察币');
        if (activeTokenId) void detailRes.refresh();
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setRefreshNote(error instanceof Error ? error.message : '手动刷新失败');
    } finally {
      if (refreshAbortRef.current === ctrl) refreshAbortRef.current = null;
      setRefreshing(false);
    }
  }, [stateStale, data?.samplingEnabled, refreshing, savingSampling, stateRes, detailRes, activeTokenId, onExpired]);

  const handleSampling = async (enabled: boolean, tokenId?: string) => {
    if (stateStale || savingSampling) return;
    setSamplingWrite(tokenId === undefined ? 'global' : 'single');
    setRefreshNote(null);
    refreshAbortRef.current?.abort();
    if (tokenId === undefined) {
      searchSeqRef.current++;
      setSearching(false);
    }
    samplingEpoch.current++;
    try {
      const key = tokenId === undefined ? 'global' : `token:${tokenId}`;
      const next = await samplingIds.run(key, String(enabled), requestId =>
        api<TokenRegimeStateView>(TOKEN_REGIME_SAMPLING_PATH, {
          body: { enabled, tokenId, requestId },
          timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS,
        }));
      stateRes.commit(parseTokenRegimeState(next));
      if (activeTokenId) void detailRes.refresh();
      if (tokenId !== undefined) {
        setRefreshNote('已更新单币采样设置。若有采样正在进行，本轮会中断，未完成的任务将在下一轮按新设置重试。');
      } else if (enabled) setRefreshNote('已恢复采样，将从下一轮续采。');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setRefreshNote(error instanceof Error ? error.message : '采样设置保存失败');
      void stateRes.refresh();
    } finally {
      samplingEpoch.current++;
      setSamplingWrite(null);
    }
  };

  // 切换采样前或切换过程中发出的普通写入可能迟到，不能把旧的开关状态重新发布到页面。
  const saveState = useCallback(async (path: string, body: unknown) => {
    const epoch = samplingEpoch.current;
    const next = await api<TokenRegimeStateView>(path, { body, timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS });
    if (epoch === samplingEpoch.current && !savingSampling) stateRes.commit(next);
    else void stateRes.refresh();
    return next;
  }, [stateRes, savingSampling]);

  const handleSearchCandidates = useCallback(async (qInput?: string) => {
    if (searchDisabled) return;
    const q = (qInput ?? watchDraft.symbol).trim();
    if (!q) {
      setWatchNotice({ tone: 'error', text: '请先输入币种符号再搜索候选合约' });
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setWatchNotice(null);
    try {
      const res = await api<SearchCandidateResult>(`${TOKEN_REGIME_SEARCH_PATH}?q=${encodeURIComponent(q)}`, {
        timeoutMs: 15_000,
      });
      if (seq !== searchSeqRef.current) return;
      setSearchResult(res);
      if (res.contracts.length === 0 && res.protocols.length === 0) {
        setWatchNotice({ tone: 'info', text: '未检索到匹配的 ETH/BSC/Base 合约或 DefiLlama 协议，可先以纯衍生品模式加入观察池。' });
      }
    } catch (error) {
      if (seq !== searchSeqRef.current) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setWatchNotice({ tone: 'error', text: error instanceof Error ? error.message : '搜索候选失败' });
    } finally {
      if (seq === searchSeqRef.current) setSearching(false);
    }
  }, [searchDisabled, watchDraft.symbol, onExpired]);

  const openQuickAddFromRadar = useCallback((row: RadarRowView) => {
    setWatchDraft({
      ...EMPTY_WATCHLIST_DRAFT,
      symbol: row.symbol,
      displayName: row.symbol,
    });
    setExtraChains([]);
    setSearchResult(null);
    setWatchNotice(null);
    setAddFormOpen(true);
    void handleSearchCandidates(row.symbol);
  }, [handleSearchCandidates]);

  const handleSaveWatchlist = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseWatchlistDraft(watchDraft, extraChains);
    if (!parsed.ok) {
      setWatchNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setWatchSaving(true);
    setWatchNotice(null);
    try {
      const nextState = await saveState(TOKEN_REGIME_WATCHLIST_SAVE_PATH, parsed.body);
      const addedSym = String(parsed.body.symbol);
      const found = nextState.watchlist.find(w => w.symbol === addedSym);
      if (found) selectToken(found.id);
      setWatchDraft(EMPTY_WATCHLIST_DRAFT);
      setExtraChains([]);
      setSearchResult(null);
      setWatchNotice({ tone: 'info', text: `已将 ${addedSym} 加入深度观察池。` });
      setAddFormOpen(false);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setWatchNotice({ tone: 'error', text: error instanceof Error ? error.message : '保存观察币失败' });
    } finally {
      setWatchSaving(false);
    }
  }, [watchDraft, extraChains, saveState, selectToken, onExpired]);

  const handleDeleteWatched = useCallback(async (id: string) => {
    setWatchNotice(null);
    try {
      const nextState = await saveState(TOKEN_REGIME_WATCHLIST_DELETE_PATH, { id });
      if (activeTokenId === id) {
        const nextId = nextState.watchlist[0]?.id ?? null;
        setSelectedId(nextId);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setWatchNotice({ tone: 'error', text: error instanceof Error ? error.message : '移除观察币失败' });
    }
  }, [activeTokenId, saveState, onExpired]);

  const handleSaveTag = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeTokenId) return;
    const parsed = parseAddressTagDraft(tagDraft, activeTokenId);
    if (!parsed.ok) {
      setTagNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setTagSaving(true);
    setTagNotice(null);
    try {
      await saveState(TOKEN_REGIME_TAGS_SAVE_PATH, parsed.body);
      void detailRes.refresh();
      setTagDraft(EMPTY_ADDRESS_TAG_DRAFT);
      setTagNotice({ tone: 'info', text: '地址标签已保存并即时重算 CEX 净流入与持仓标注。' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setTagNotice({ tone: 'error', text: error instanceof Error ? error.message : '保存地址标签失败' });
    } finally {
      setTagSaving(false);
    }
  }, [activeTokenId, tagDraft, saveState, detailRes, onExpired]);

  const handleDeleteTag = useCallback(async (chainId: TokenRegimeChainId, address: string, tokenId: string | null) => {
    setTagNotice(null);
    try {
      await saveState(TOKEN_REGIME_TAGS_DELETE_PATH, { chainId, address, tokenId });
      void detailRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setTagNotice({ tone: 'error', text: error instanceof Error ? error.message : '删除地址标签失败' });
    }
  }, [saveState, detailRes, onExpired]);

  const handleSaveUnlock = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeTokenId) return;
    const parsed = parseUnlockDraft(unlockDraft, activeTokenId);
    if (!parsed.ok) {
      setUnlockNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setUnlockSaving(true);
    setUnlockNotice(null);
    try {
      await saveState(TOKEN_REGIME_UNLOCKS_SAVE_PATH, parsed.body);
      void detailRes.refresh();
      setUnlockDraft(EMPTY_UNLOCK_DRAFT);
      setUnlockNotice({ tone: 'info', text: '解锁事件已保存并更新真/假抛压统计。' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setUnlockNotice({ tone: 'error', text: error instanceof Error ? error.message : '保存解锁事件失败' });
    } finally {
      setUnlockSaving(false);
    }
  }, [activeTokenId, unlockDraft, saveState, detailRes, onExpired]);

  const handleDeleteUnlock = useCallback(async (id: string) => {
    setUnlockNotice(null);
    try {
      await saveState(TOKEN_REGIME_UNLOCKS_DELETE_PATH, { id });
      void detailRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setUnlockNotice({ tone: 'error', text: error instanceof Error ? error.message : '删除解锁事件失败' });
    }
  }, [saveState, detailRes, onExpired]);

  const radarVenues = useMemo(() => {
    if (!data) return [];
    const set = new Set<string>();
    for (const r of data.radar) for (const v of r.venues) set.add(v);
    return [...set].sort();
  }, [data]);

  const filteredRadar = useMemo(() => {
    if (!data) return [];
    return filterAndSortRadar(data.radar, {
      tag: radarTag,
      venue: radarVenue,
      query: radarQuery,
      assetScope: radarAssetScope,
      sortBy: radarSort,
    });
  }, [data, radarTag, radarVenue, radarQuery, radarAssetScope, radarSort]);

  const detail = detailRes.data;
  const overlay = useMemo(
    () => (detail ? buildTokenRegimeOverlayData(detail, oiMode) : null),
    [detail, oiMode],
  );
  const xTick = useMemo(() => chartXTickForRange(detailRange), [detailRange]);

  const priceLayers = useMemo<readonly PlotLayer[]>(() => {
    const list: PlotLayer[] = [
      { kind: 'line', key: 'price', color: 'var(--accent)', width: 2.2, active: true },
    ];
    if (overlayNormOi) {
      list.push({ kind: 'line', key: 'oiNormOnPrice', color: 'var(--warning)', width: 1.5, dash: '4 3', opacity: 0.85, active: false });
    }
    return list;
  }, [overlayNormOi]);

  const oiLayers = useMemo<readonly PlotLayer[]>(() => {
    if (!overlay || oiMode === 'same_set') {
      return [
        { kind: 'area', key: 'oiSameSet', lower: overlay?.oiDomain[0] ?? 0, fill: 'var(--emerald)', opacity: 0.12 },
        { kind: 'line', key: 'oiSameSet', color: 'var(--emerald)', width: 2, active: true },
      ];
    }
    return overlay.oiVenueKeys.map((venue, idx) => ({
      kind: 'line' as const,
      key: `oi_${venue}`,
      color: VENUE_COLORS[idx % VENUE_COLORS.length]!,
      width: 1.8,
      active: true,
    }));
  }, [overlay, oiMode]);

  const fundingLayers = useMemo<readonly PlotLayer[]>(() => {
    if (!overlay || overlay.fundingVenueKeys.length <= 1) {
      return [{ kind: 'line', key: 'funding8hPct', color: 'var(--chart-5)', width: 2, active: true }];
    }
    return overlay.fundingVenueKeys.map((venue, idx) => ({
      kind: 'line' as const,
      key: `fr_${venue}`,
      color: VENUE_COLORS[idx % VENUE_COLORS.length]!,
      width: 1.6,
      active: true,
    }));
  }, [overlay]);

  const fundingRefs = useMemo(() => [{ y: 0, color: 'var(--text-tertiary)', dash: '4 4' }], []);

  if (!data) {
    if (stateRes.status === 'error' || stateRes.status === 'offline') {
      return (
        <StatePanel
          kind="error"
          title="币种阶段研判读取失败"
          detail={stateRes.error?.message ?? '网络离线或服务暂不可用'}
        >
          <button type="button" className="button primary" onClick={() => void stateRes.refresh()}>重试</button>
        </StatePanel>
      );
    }
    return <StatePanel kind="loading" title="正在加载币种阶段研判…" />;
  }

  const degradedSources = data.sources.filter(s => s.degraded || !s.ok);
  const awaitingPoll = !data.sources.some(s => s.key === 'bulk_perp');
  const samplingStatus = !data.samplingEnabled ? '后台采样已暂停' : awaitingPoll ? '等待首轮采样' : null;
  const pendingStatus = stateStale ? '总览待核实' : detailFailure !== null ? '详情待核实' : samplingStatus;

  return (
    <div className="token-regime-page">
      {/* 页头与健康胶囊 */}
      <header className="token-regime-head">
        <div className="token-regime-head-main">
          <h1>币种阶段与见顶见底研判</h1>
          <p className="token-regime-sub">
            全市场初筛雷达 → 四维持续追踪 → 6 阶段可解释证据与三联同步叠图复盘（纯只读研判，不自动下单）
          </p>
        </div>
        <div className="token-regime-head-actions">
          <details className="token-regime-health-menu">
            <summary className={`token-regime-pill ${pendingStatus ? 'muted' : degradedSources.length === 0 ? 'ok' : 'warning'}`}>
              {pendingStatus ?? (degradedSources.length === 0
                ? '数据源正常'
                : `部分降级：${degradedSources.map(s => s.label).slice(0, 2).join(' / ')}`)}
            </summary>
            <div className="token-regime-health-pop">
              {stateStale ? <span>上次总览快照 {fmtDateTime(data.generatedAt)}，当前数据源状态未知。</span> : data.sources.map(src => (
                <div key={src.key} className="token-regime-health-row">
                  <strong>{src.label}</strong>
                  <span className={`token-regime-badge ${src.ok && !src.degraded ? 'ok' : src.ok ? 'warning' : 'danger'}`}>
                    {src.ok && !src.degraded ? '正常' : src.ok ? '降级' : '异常'}
                  </span>
                  <small>{src.at ? `${fmtDateTime(src.at)} · ` : ''}{src.detail}{src.error ? ` · ${src.error}` : ''}</small>
                </div>
              ))}
            </div>
          </details>
          <button
            type="button"
            className="button ghost"
            disabled={stateStale || savingSampling || !data.storageAvailable}
            onClick={() => void handleSampling(!data.samplingEnabled)}
          >
            {stateStale ? '后台采样状态未知' : data.samplingEnabled ? '暂停后台采样' : '恢复后台采样'}
          </button>
          <button type="button" className="button ghost" disabled={stateStale || refreshing || savingSampling || !data.samplingEnabled} onClick={handleRefresh}>
            <RefreshCw size={14} aria-hidden="true" />
            <span>{refreshing ? '刷新中…' : '立即刷新'}</span>
          </button>
        </div>
      </header>

      {stateStale ? (
        <Callout tone="warning" action={{ label: '重读总览', onClick: () => void stateRes.refresh() }}>
          {stateFailure !== null ? `总览失联（${stateFailure}）` : '正在核对总览'}。上次总览快照 {fmtDateTime(data.generatedAt)}，当前采样开关、告警和数据源状态均未核实。
        </Callout>
      ) : !data.storageAvailable ? (
        <Callout tone="warning">
          独立存储 <code>token-regime.sqlite</code> 当前处于降级只读态：{data.storageError ?? '打开失败'}；观察池、标签与解锁写操作暂不可用（返回 503）。
        </Callout>
      ) : null}
      {stateStale ? null : !data.samplingEnabled ? (
        <Callout tone="warning">
          全市场雷达、观察币采样、外部检索与自动告警已暂停。页面保留历史数据和告警设置，恢复后只续采已启用的币种。
        </Callout>
      ) : !awaitingPoll && data.perpSourceMode === 'public_rest_fallback' ? (
        <Callout tone="info">
          平台 11 所实时永续快照暂未启用或已暂停，初筛雷达已自动切入公开批量 REST 兜底模式。
        </Callout>
      ) : null}
      {refreshNote && !stateStale ? <p className="token-regime-meta" role="status">{refreshNote}</p> : null}

      {/* 4 格 KPI 卡 */}
      <section className="token-regime-kpis" aria-label="研判总览指标">
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">全市场雷达候选</span>
          <strong className="token-regime-kpi-val">{data.kpis.radarCandidateCount}</strong>
          <span className="token-regime-kpi-sub">扫描覆盖 {data.radar.length} 个永续标的</span>
        </div>
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">深度观察池币种</span>
          <strong className="token-regime-kpi-val">{data.kpis.watchedCount} / {data.kpis.watchedLimit}</strong>
          <span className="token-regime-kpi-sub">
            {stateStale ? '采样状态未知' : data.samplingEnabled ? `${data.watchlist.filter(t => t.enabled).length} 个币种启用四维采样` : '已暂停四维采样'}
          </span>
        </div>
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">高危派发 / 轧空温床</span>
          <strong className="token-regime-kpi-val">{data.kpis.highRiskOrSqueezeCount}</strong>
          <span className="token-regime-kpi-sub">需重点盯防或捕捉反手结构</span>
        </div>
        <div className="panel token-regime-kpi">
          <span className="token-regime-kpi-label">近 24h 告警次数</span>
          <strong className="token-regime-kpi-val">{data.kpis.alerts24hCount}</strong>
          <span className="token-regime-kpi-sub">
            {stateStale ? '告警状态未知' : !data.samplingEnabled ? '自动告警已暂停' : data.alerts.enabled ? `飞书已开启（${data.alerts.activeRuleCount} 类规则）` : '飞书告警未开启'}
          </span>
        </div>
      </section>

      {/* 区域一：全市场初筛雷达 */}
      <details className="panel token-regime-details" open={radarOpen} onToggle={e => setRadarOpen(e.currentTarget.open)}>
        <summary className="token-regime-section-summary">
          <div className="token-regime-alerts-summary-left">
            <ChevronDown size={15} className="token-regime-chevron" aria-hidden="true" />
            <div>
              <strong>区域一 · 全市场初筛雷达</strong>
              <small>按极端资金费率、跨所费差、短时涨跌与同覆盖所按币 OI 异动排序</small>
            </div>
          </div>
          <span className="token-regime-pill muted">显示 {filteredRadar.length} 条</span>
        </summary>

        <div className="token-regime-section-body">
          <div className="token-regime-toolbar">
            <div className="token-regime-seg" role="group" aria-label="异动标签筛选">
              {(['all', 'extreme_neg_funding', 'extreme_pos_funding', 'funding_spread', 'oi_surge', 'oi_drop', 'price_spike'] as const).map(tag => (
                <button
                  key={tag}
                  type="button"
                  className={`token-regime-seg-btn ${radarTag === tag ? 'active' : ''}`}
                  aria-pressed={radarTag === tag}
                  onClick={() => setRadarTag(tag)}
                >
                  {tag === 'all' ? '全部' : RADAR_TAG_LABELS[tag]}
                </button>
              ))}
            </div>
            <label className="token-regime-inline-field">
              <span>交易所</span>
              <select value={radarVenue} onChange={e => setRadarVenue(e.target.value)}>
                <option value="all">全部所</option>
                {radarVenues.map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
            <label className="token-regime-inline-field">
              <span>口径</span>
              <select value={radarAssetScope} onChange={e => setRadarAssetScope(e.target.value as RadarAssetScope)}>
                <option value="crypto">仅加密</option>
                <option value="all">全部标的</option>
              </select>
            </label>
            <label className="token-regime-inline-field">
              <span>排序</span>
              <select value={radarSort} onChange={e => setRadarSort(e.target.value as RadarSortKey)}>
                <option value="intensity">综合异动</option>
                <option value="funding8h">8h 费率极值</option>
                <option value="fundingSpread">跨所费差</option>
                <option value="oi1h">1h OI 异动</option>
                <option value="change1h">1h 涨跌幅</option>
                <option value="change24h">24h 涨跌幅</option>
                <option value="oiUsd">OI 美元规模</option>
              </select>
            </label>
            <input
              type="search"
              className="token-regime-search-input"
              aria-label="搜索雷达币种"
              placeholder="搜币种符号…"
              value={radarQuery}
              onChange={e => setRadarQuery(e.target.value)}
            />
          </div>

          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>币种</th>
                  <th>{stateStale ? '快照价格' : '现价'}</th>
                  <th>15m / 1h / 24h</th>
                  <th>8h 费率 / 跨所年化差</th>
                  <th>按币 OI (主源) & 1h 异动</th>
                  <th>触发标签</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredRadar.length === 0 ? (
                  <tr><td colSpan={7}><TableEmpty>当前筛选条件下暂无雷达候选币</TableEmpty></td></tr>
                ) : (
                  filteredRadar.slice(0, 40).map(row => (
                    <tr key={row.symbol}>
                      <td>
                        <strong>{row.symbol}</strong>
                        <small className="token-regime-cell-sub">{row.venues.slice(0, 4).join(', ')}</small>
                      </td>
                      <td className="mono">{fmtPrice(row.price)}</td>
                      <td className="mono">
                        <span className={signTone(row.change15mPct)}>{fmtSignedPct(row.change15mPct, 1)}</span>
                        {' / '}
                        <span className={signTone(row.change1hPct)}>{fmtSignedPct(row.change1hPct, 1)}</span>
                        {' / '}
                        <span className={signTone(row.change24hPct)}>{fmtSignedPct(row.change24hPct, 1)}</span>
                      </td>
                      <td className="mono">
                        <span className={signTone(row.fundingRate8h)}>{fmtFunding8h(row.fundingRate8h)}</span>
                        <small className="token-regime-cell-sub">
                          差 {row.fundingSpreadAnnPct !== null ? `${row.fundingSpreadAnnPct.toFixed(1)}% 年化` : '—'}
                        </small>
                      </td>
                      <td className="mono">
                        {fmtCompactCoins(row.oiCoin)} {row.oiPrimaryVenue ? `(${row.oiPrimaryVenue})` : ''}
                        <small className={`token-regime-cell-sub ${signTone(row.oiChange1hPct)}`}>
                          1h {fmtSignedPct(row.oiChange1hPct, 1)} · {fmtCompactUsd(row.oiUsd)}
                        </small>
                      </td>
                      <td>
                        <div className="token-regime-tag-list">
                          {row.tags.length === 0 ? <span className="token-regime-meta">—</span> : row.tags.map(t => (
                            <span
                              key={t}
                              className={`token-regime-badge ${t === 'oi_drop' || t === 'extreme_pos_funding' ? 'danger' : t === 'extreme_neg_funding' || t === 'oi_surge' ? 'accent' : 'warning'}`}
                            >
                              {RADAR_TAG_LABELS[t]}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        {row.watchedTokenId ? (
                          <button type="button" className="button ghost" onClick={() => selectToken(row.watchedTokenId!)}>
                            查看详情
                          </button>
                        ) : (
                          <button type="button" className="button ghost" onClick={() => openQuickAddFromRadar(row)}>
                            + 加入观察池
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </details>

      {/* 区域二：深度观察池总览 & 人工核验合约添加表单 */}
      <section className="panel token-regime-panel" aria-label="深度观察池总览">
        <div className="section-head">
          <div>
            <h2>区域二 · 深度观察池总览</h2>
            <p className="token-regime-meta">上限 20 个币种 · 切换单币采样会中断正在进行的整轮采样，未完成的任务将在下一轮按新设置重试。</p>
          </div>
          <button
            type="button"
            className="button primary"
            aria-expanded={addFormOpen}
            onClick={() => setAddFormOpen(v => !v)}
          >
            <Plus size={14} aria-hidden="true" />
            <span>{addFormOpen ? '收起添加表单' : '添加观察币'}</span>
          </button>
        </div>

        {watchNotice ? (
          <p className={`panel-note ${watchNotice.tone === 'error' ? 'err' : ''}`} role="status">{watchNotice.text}</p>
        ) : null}

        {addFormOpen ? (
          <form className="token-regime-form-box" onSubmit={handleSaveWatchlist}>
            <div className="token-regime-form-head">
              <strong>新增 / 更新深度观察币（严禁同名盲绑，合约须人工核验确认）</strong>
              <button
                type="button"
                className="button ghost"
                disabled={searchDisabled || searching || !watchDraft.symbol.trim()}
                onClick={() => void handleSearchCandidates()}
              >
                <Search size={14} aria-hidden="true" />
                <span>{searching ? '检索中…' : '检索 DexScreener 候选合约 & DefiLlama'}</span>
              </button>
            </div>

            <div className="token-regime-form-grid">
              <label className="token-regime-field">
                <span>币种符号（如 ONDO / CAP）</span>
                <input
                  type="text"
                  required
                  disabled={Boolean(watchDraft.id)}
                  value={watchDraft.symbol}
                  placeholder="ONDO"
                  onChange={e => setWatchDraft({ ...watchDraft, symbol: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>展示名称（选填）</span>
                <input
                  type="text"
                  value={watchDraft.displayName}
                  placeholder="Ondo Finance"
                  onChange={e => setWatchDraft({ ...watchDraft, displayName: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>绑定 EVM 链（留空合约地址则仅衍生品模式入池）</span>
                <select value={watchDraft.chainId} onChange={e => setWatchDraft({ ...watchDraft, chainId: e.target.value })}>
                  {TOKEN_REGIME_SUPPORTED_CHAINS.map(cid => (
                    <option key={cid} value={String(cid)}>{chainShortName(cid)} ({cid})</option>
                  ))}
                </select>
              </label>
              <label className="token-regime-field">
                <span>ERC-20 合约地址（选填，须人工核对）</span>
                <input
                  type="text"
                  value={watchDraft.tokenAddress}
                  placeholder="0x..."
                  onChange={e => setWatchDraft({ ...watchDraft, tokenAddress: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>小数位（默认 18）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={watchDraft.decimals}
                  placeholder="18"
                  onChange={e => setWatchDraft({ ...watchDraft, decimals: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>DefiLlama Protocol Slug（选填）</span>
                <input
                  type="text"
                  value={watchDraft.llamaSlug}
                  placeholder="ondo-finance"
                  onChange={e => setWatchDraft({ ...watchDraft, llamaSlug: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>总供应量（选填，缺 FDV 时交叉估算）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={watchDraft.totalSupply}
                  placeholder="10000000000"
                  onChange={e => setWatchDraft({ ...watchDraft, totalSupply: e.target.value })}
                />
              </label>
              <label className="token-regime-field">
                <span>备注（选填）</span>
                <input
                  type="text"
                  value={watchDraft.notes}
                  placeholder="关注解锁与做市商充所"
                  onChange={e => setWatchDraft({ ...watchDraft, notes: e.target.value })}
                />
              </label>
            </div>

            {searchResult && (searchResult.contracts.length > 0 || searchResult.protocols.length > 0) ? (
              <div className="token-regime-candidates">
                {searchResult.contracts.length > 0 ? (
                  <div className="token-regime-candidate-block">
                    <span className="token-regime-meta">DexScreener 候选合约（点击核验填入，绝不自动绑定）：</span>
                    <div className="token-regime-chip-row">
                      {searchResult.contracts.map(c => (
                        <button
                          key={`${c.chainId}:${c.tokenAddress}`}
                          type="button"
                          className="button ghost"
                          onClick={() => setWatchDraft(prev => ({
                            ...prev,
                            chainId: String(c.chainId),
                            tokenAddress: c.tokenAddress,
                            displayName: (prev.displayName || c.name).slice(0, 48),
                          }))}
                        >
                          {c.chainName} · {c.symbol} · {shortHex(c.tokenAddress)} · 池深 {fmtCompactUsd(c.liquidityUsd)}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {searchResult.protocols.length > 0 ? (
                  <div className="token-regime-candidate-block">
                    <span className="token-regime-meta">DefiLlama 协议候选：</span>
                    <div className="token-regime-chip-row">
                      {searchResult.protocols.map(p => (
                        <button
                          key={p.slug}
                          type="button"
                          className="button ghost"
                          onClick={() => setWatchDraft(prev => ({ ...prev, llamaSlug: p.slug }))}
                        >
                          {p.name} ({p.slug}) · TVL {fmtCompactUsd(p.tvlUsd)}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="token-regime-form-actions">
              <button type="submit" className="button primary" disabled={watchSaving || !data.storageAvailable}>
                {watchSaving ? '保存中…' : '确认加入观察池'}
              </button>
              <button
                type="button"
                className="button ghost"
                onClick={() => { setAddFormOpen(false); setWatchNotice(null); }}
              >
                取消
              </button>
            </div>
          </form>
        ) : null}

        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>币种</th>
                <th>{stateStale ? '快照阶段' : '当前阶段'}</th>
                <th>核心人话证据</th>
                <th>24h 涨跌</th>
                <th>8h 费率</th>
                <th>按币 OI 24h (同集合)</th>
                <th>24h CEX 净流入</th>
                <th>DEX 卖笔占比</th>
                <th>TVL / FDV</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {data.watchlist.length === 0 ? (
                <tr><td colSpan={10}><TableEmpty>观察池为空，可从上方初筛雷达一键加入或点击右上角「添加观察币」</TableEmpty></td></tr>
              ) : (
                data.watchlist.map(item => {
                  const meta = REGIME_PHASE_META[item.regime];
                  const selected = item.id === activeTokenId;
                  return (
                    <tr key={item.id} className={selected ? 'token-regime-row-active' : undefined}>
                      <td>
                        <button type="button" className="token-regime-link-btn" onClick={() => selectToken(item.id)}>
                          <strong>{item.symbol}</strong>
                        </button>
                        {!stateStale && !item.enabled ? <small className="token-regime-cell-sub">单币采样已暂停</small> : null}
                        <div className="token-regime-tag-list">
                          {item.chains.length === 0
                            ? <span className="token-regime-meta">仅衍生品</span>
                            : item.chains.map(c => (
                              <span key={`${c.chainId}:${c.tokenAddress}`} className="token-regime-chain-tag">
                                {chainShortName(c.chainId)}
                              </span>
                            ))}
                        </div>
                      </td>
                      <td>
                        <span className={`token-regime-badge ${meta.tone}`}>{meta.label}</span>
                        {item.pendingCount > 0 && item.candidateRegime !== item.regime ? (
                          <small className="token-regime-cell-sub">
                            待确认→{REGIME_PHASE_META[item.candidateRegime].shortLabel} ({item.pendingCount}/2)
                          </small>
                        ) : null}
                      </td>
                      <td className="token-regime-evidence-cell">
                        <div>{item.primaryEvidence}</div>
                        {(() => {
                          const conflict = item.evidences.find(e => e.stance === 'conflicting');
                          return conflict ? <small className="token-regime-conflict-note">{conflict.summary}</small> : null;
                        })()}
                      </td>
                      <td className={`mono ${signTone(item.change24hPct)}`}>{fmtSignedPct(item.change24hPct, 1)}</td>
                      <td className={`mono ${signTone(item.fundingRate8h)}`}>{fmtFunding8h(item.fundingRate8h)}</td>
                      <td className={`mono ${signTone(item.oiChange24hPct)}`}>
                        {fmtSignedPct(item.oiChange24hPct, 1)}
                        <small className="token-regime-cell-sub">
                          {item.oiSharedVenues.length > 0 ? item.oiSharedVenues.join('+') : '—'}
                        </small>
                      </td>
                      <td className={`mono ${item.cexNetInflow24hUsd === null ? '' : item.cexNetInflow24hUsd > 0 ? 'token-regime-neg' : 'token-regime-pos'}`}>
                        {stateStale && item.chains.length > 0
                          ? '覆盖待核实'
                          : item.chains.length && !item.flowCoverage.complete24h
                          ? <span title={item.flowCoverage.detail}>覆盖不足</span>
                          : fmtCompactUsd(item.cexNetInflow24hUsd, true)}
                      </td>
                      <td className="mono">
                        {item.dexSellShareH1 !== null ? `${(item.dexSellShareH1 * 100).toFixed(1)}%` : '—'}
                      </td>
                      <td className="mono">
                        {item.tvlFdvRatio !== null
                          ? `${(item.tvlFdvRatio * 100).toFixed(1)}%`
                          : item.llamaSlug ? '—' : '不适用 TVL'}
                      </td>
                      <td>
                        <div className="token-regime-btn-group">
                          <button type="button" className="button ghost" onClick={() => selectToken(item.id)}>
                            复盘详情
                          </button>
                          <button
                            type="button"
                            className="button ghost"
                            title="调整该币四维采样与自动告警。切换会中断本轮采样，下一轮雷达和其他已启用币种照常采集。"
                            aria-label={stateStale ? `${item.symbol} 采样状态未知` : `${item.enabled ? '暂停' : '恢复'} ${item.symbol} 采样`}
                            disabled={stateStale || !data.samplingEnabled || !data.storageAvailable || savingSampling}
                            onClick={() => void handleSampling(!item.enabled, item.id)}
                          >
                            {stateStale ? '采样状态未知' : item.enabled ? '暂停采样' : '恢复采样'}
                          </button>
                          <button
                            type="button"
                            className="button ghost"
                            aria-label={`移出 ${item.symbol}`}
                            disabled={!data.storageAvailable}
                            onClick={() => void handleDeleteWatched(item.id)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 区域三：单币四维详情与三联同步叠图复盘 */}
      {activeTokenId ? (
        <section className="token-regime-detail-section" aria-label="单币四维详情与叠图复盘">
          {!detail ? (
            detailFailure !== null ? (
              <StatePanel
                kind="error"
                title="读取单币详情失败"
                detail={detailFailure}
              >
                <button type="button" className="button primary" onClick={() => void detailRes.refresh()}>重试</button>
              </StatePanel>
            ) : (
              <StatePanel kind="loading" title="正在加载单币四维详情…" />
            )
          ) : (
            <>
              {detailStale ? (
                <Callout tone="warning" action={{ label: '重读详情', onClick: () => void detailRes.refresh() }}>
                  {detailFailure !== null ? `详情失联（${detailFailure}）` : '正在核对详情'}。上次详情快照 {fmtDateTime(detail.generatedAt)}，以下研判仅供历史复盘。
                </Callout>
              ) : null}
              {/* 顶部研判结论卡 */}
              <div className="panel token-regime-panel">
                <div className="token-regime-verdict-head">
                  <div className="token-regime-verdict-title">
                    <h2>区域三 · {detail.token.symbol} 四维研判与叠图复盘</h2>
                    <span className={`token-regime-badge token-regime-badge-lg ${REGIME_PHASE_META[detail.token.regime].tone}`}>
                      {REGIME_PHASE_META[detail.token.regime].label}
                    </span>
                    <span className="token-regime-pill muted">
                      {fmtDurationSince(detail.token.regimeSince, detailStale ? detail.generatedAt : now)}
                    </span>
                  </div>
                  <div className="token-regime-verdict-price mono">
                    <span>{detailStale ? '快照价格' : '现价'} {fmtPrice(detail.token.price)}</span>
                    <span className={signTone(detail.token.change24hPct)}>24h {fmtSignedPct(detail.token.change24hPct, 2)}</span>
                  </div>
                </div>

                <p className="token-regime-sub">{REGIME_PHASE_META[detail.token.regime].description}</p>

                <ul className="token-regime-evidence-list">
                  {detail.token.evidences.map(ev => (
                    <li key={ev.id} className={`token-regime-evidence-item ${ev.stance}`}>
                      <span className={`token-regime-badge ${ev.stance === 'supporting' ? 'ok' : ev.stance === 'conflicting' ? 'warning' : 'muted'}`}>
                        {ev.stance === 'supporting' ? '支持证据' : ev.stance === 'conflicting' ? '冲突保留' : '中性说明'}
                      </span>
                      <span>{ev.summary}</span>
                    </li>
                  ))}
                </ul>

                {detail.regimeHistory.length > 0 ? (
                  <div className="token-regime-timeline">
                    <span className="token-regime-meta">阶段切换历史：</span>
                    <div className="token-regime-chip-row">
                      {detail.regimeHistory.slice(0, 6).map((h, i) => (
                        <span key={h.id ?? i} className="token-regime-pill muted">
                          {fmtDateTime(h.switchedAt)} · {REGIME_PHASE_META[h.fromRegime].shortLabel} → {REGIME_PHASE_META[h.toRegime].shortLabel}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* 三联同步时间轴叠图复盘 */}
              <div className="panel token-regime-panel">
                <div className="token-regime-chart-head">
                  <div>
                    <h3>三联同步时间轴叠图（价格 + 按币 OI + 资金费率 + 大额充所锚点）</h3>
                    <p className="token-regime-meta">移动鼠标或使用键盘方向键，三层图表同步联动高亮同一时刻</p>
                  </div>
                  <div className="token-regime-chart-controls">
                    <div className="token-regime-seg" role="group" aria-label="时间范围">
                      {DETAIL_TIME_RANGES.map(r => (
                        <button
                          key={r}
                          type="button"
                          className={`token-regime-seg-btn ${detailRange === r ? 'active' : ''}`}
                          aria-pressed={detailRange === r}
                          onClick={() => setDetailRange(r)}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                    <div className="token-regime-seg" role="group" aria-label="采样粒度">
                      {PERP_HISTORY_INTERVALS.map(iv => (
                        <button
                          key={iv}
                          type="button"
                          className={`token-regime-seg-btn ${detailInterval === iv ? 'active' : ''}`}
                          aria-pressed={detailInterval === iv}
                          onClick={() => setDetailInterval(iv)}
                        >
                          {iv}
                        </button>
                      ))}
                    </div>
                    <div className="token-regime-seg" role="group" aria-label="OI 显示模式">
                      <button
                        type="button"
                        className={`token-regime-seg-btn ${oiMode === 'same_set' ? 'active' : ''}`}
                        aria-pressed={oiMode === 'same_set'}
                        onClick={() => setOiMode('same_set')}
                      >
                        同集合合计
                      </button>
                      <button
                        type="button"
                        className={`token-regime-seg-btn ${oiMode === 'per_venue' ? 'active' : ''}`}
                        aria-pressed={oiMode === 'per_venue'}
                        onClick={() => setOiMode('per_venue')}
                      >
                        分所对比
                      </button>
                    </div>
                    <label className="token-regime-check">
                      <input type="checkbox" checked={overlayNormOi} onChange={e => setOverlayNormOi(e.target.checked)} />
                      <span>主图叠 OI 归一化</span>
                    </label>
                  </div>
                </div>

                {overlay ? (
                  <div className="token-regime-plots">
                    {/* 上层主图：价格 + 阶段底色带 + 大额充所锚点 */}
                    <div className="token-regime-plot-wrap">
                      <div className="token-regime-plot-caption">
                        <span>上层主图 · 价格（USD）+ 阶段背景色带 + 链上大额充所/提币</span>
                        <span className="token-regime-meta">
                          红▼ 充所 / 绿▲ 提币（从最近 150 笔中剔除内部归集，图内最多 40 个锚点）
                        </span>
                      </div>
                      <div className="token-regime-chart-box token-regime-chart-lg">
                        <SvgPlot
                          rows={overlay.rows}
                          xDomain={overlay.xDomain}
                          yDomain={overlay.priceDomain}
                          yTicks={overlay.priceTicks}
                          yTick={v => fmtPrice(v)}
                          xTick={xTick}
                          layers={priceLayers}
                          margin={PLOT_MARGIN}
                          label={`${detail.token.symbol} 价格与阶段叠图`}
                          height={220}
                          hover={hoverStore}
                          underlay={(scales, rect) => (
                            <g>
                              {overlay.regimeBands.map((band, idx) => {
                                const x1 = scales.x(band.from);
                                const x2 = scales.x(band.to);
                                return (
                                  <rect
                                    key={idx}
                                    x={Math.min(x1, x2)}
                                    y={rect.y}
                                    width={Math.max(1, Math.abs(x2 - x1))}
                                    height={rect.height}
                                    fill={band.fill}
                                  />
                                );
                              })}
                            </g>
                          )}
                          overlay={scales => (
                            <g>
                              {overlay.transferMarkers.map((m, idx) => {
                                const cx = scales.x(m.time);
                                const cy = m.flowType === 'cex_inflow' ? 22 : 178;
                                const color = m.flowType === 'cex_inflow'
                                  ? (m.isMmOrTreasury ? 'var(--error)' : 'var(--warning)')
                                  : 'var(--emerald)';
                                return (
                                  <g key={`${m.txHash}-${idx}`}>
                                    <line x1={cx} x2={cx} y1={14} y2={192} stroke={color} strokeOpacity={0.35} strokeDasharray="2 3" />
                                    <circle cx={cx} cy={cy} r={m.isMmOrTreasury ? 5 : 3.5} fill={color} />
                                  </g>
                                );
                              })}
                            </g>
                          )}
                          tooltip={rawRow => {
                            const row = rawRow as typeof overlay.rows[number];
                            return (
                              <div className="token-regime-tip">
                                <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                                <div className="token-regime-tip-row"><span>价格</span><strong className="mono">{fmtPrice(row.price)}</strong></div>
                                <div className="token-regime-tip-row"><span>按币 OI</span><strong className="mono">{fmtCompactCoins(row.oiSameSet)}</strong></div>
                                <div className="token-regime-tip-row"><span>8h 费率</span><strong className="mono">{row.funding8hPct !== null ? `${row.funding8hPct.toFixed(3)}%` : '—'}</strong></div>
                                {row.regime ? <div className="token-regime-tip-row"><span>阶段</span><strong>{REGIME_PHASE_META[row.regime].shortLabel}</strong></div> : null}
                              </div>
                            );
                          }}
                        />
                      </div>
                    </div>

                    {/* 中层副图：按币计 OI 曲线 */}
                    <div className="token-regime-plot-wrap">
                      <div className="token-regime-plot-caption">
                        <span>
                          中层副图 · 按币计 OI（{oiMode === 'same_set' ? `同集合：${detail.token.oiSharedVenues.join('+') || '默认'}` : overlay.oiVenueKeys.join(' / ')}）
                        </span>
                        {detail.effectiveInterval && detail.effectiveInterval !== detail.interval ? (
                          <span className="token-regime-meta">
                            当前暂缺 {detail.interval} 细粒度桶，已自动以 {detail.effectiveInterval} 主粒度回落展示
                          </span>
                        ) : null}
                      </div>
                      <div className="token-regime-chart-box token-regime-chart-sm">
                        <SvgPlot
                          rows={overlay.rows}
                          xDomain={overlay.xDomain}
                          yDomain={overlay.oiDomain}
                          yTicks={overlay.oiTicks}
                          yTick={v => fmtCompactCoins(v)}
                          xTick={xTick}
                          layers={oiLayers}
                          margin={PLOT_MARGIN}
                          label={`${detail.token.symbol} 按币计 OI 走势`}
                          height={150}
                          hover={hoverStore}
                          overlay={scales => (
                            <g>
                              {overlay.transferMarkers.filter(m => m.flowType === 'cex_inflow').map((m, idx) => (
                                <line key={idx} x1={scales.x(m.time)} x2={scales.x(m.time)} y1={12} y2={122} stroke="var(--error)" strokeOpacity={0.3} strokeDasharray="2 3" />
                              ))}
                            </g>
                          )}
                          tooltip={rawRow => {
                            const row = rawRow as typeof overlay.rows[number];
                            return (
                              <div className="token-regime-tip">
                                <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                                <div className="token-regime-tip-row"><span>同集合 OI</span><strong className="mono">{fmtCompactCoins(row.oiSameSet)}</strong></div>
                                {oiMode === 'per_venue'
                                  ? overlay.oiVenueKeys.map(v => (
                                    <div key={v} className="token-regime-tip-row">
                                      <span>{v}</span>
                                      <strong className="mono">{fmtCompactCoins(typeof row[`oi_${v}`] === 'number' ? (row[`oi_${v}`] as number) : null)}</strong>
                                    </div>
                                  ))
                                  : null}
                              </div>
                            );
                          }}
                        />
                      </div>
                    </div>

                    {/* 下层副图：资金费率曲线 */}
                    <div className="token-regime-plot-wrap">
                      <div className="token-regime-plot-caption">
                        <span>下层副图 · 8h 折算资金费率（%，0% 虚线参考）</span>
                      </div>
                      <div className="token-regime-chart-box token-regime-chart-sm">
                        <SvgPlot
                          rows={overlay.rows}
                          xDomain={overlay.xDomain}
                          yDomain={overlay.fundingDomain}
                          yTicks={overlay.fundingTicks}
                          yTick={v => `${v.toFixed(3)}%`}
                          xTick={xTick}
                          layers={fundingLayers}
                          references={fundingRefs}
                          margin={PLOT_MARGIN}
                          label={`${detail.token.symbol} 8h 资金费率走势`}
                          height={150}
                          hover={hoverStore}
                          overlay={scales => (
                            <g>
                              {overlay.transferMarkers.filter(m => m.flowType === 'cex_inflow').map((m, idx) => (
                                <line key={idx} x1={scales.x(m.time)} x2={scales.x(m.time)} y1={12} y2={122} stroke="var(--error)" strokeOpacity={0.3} strokeDasharray="2 3" />
                              ))}
                            </g>
                          )}
                          tooltip={rawRow => {
                            const row = rawRow as typeof overlay.rows[number];
                            return (
                              <div className="token-regime-tip">
                                <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                                <div className="token-regime-tip-row"><span>8h 费率</span><strong className="mono">{row.funding8hPct !== null ? `${row.funding8hPct.toFixed(3)}%` : '—'}</strong></div>
                              </div>
                            );
                          }}
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="token-regime-meta">暂无足够历史序列绘制三联叠图，待衍生品历史采样完成后自动呈现。</p>
                )}
              </div>

              {/* 2×2 四维明细卡片 */}
              <div className="token-regime-two-col">
                {/* 卡片 1：衍生品明细 */}
                <div className="panel token-regime-panel">
                  <div className="section-head">
                    <h3>a) 衍生品明细（多所费率与按币 OI 覆盖）</h3>
                    <span className="token-regime-meta">同集合：{detail.token.oiSharedVenues.join('+') || '—'}</span>
                  </div>
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th>交易所</th>
                          <th>状态</th>
                          <th>最新 1h OI 桶起点</th>
                          <th>按币 OI</th>
                          <th>1h / 4h / 24h OI</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.perpVenueCoverage.map(vc => (
                          <tr key={vc.exchange}>
                            <td><strong>{vc.exchange}</strong></td>
                            <td>
                              <span className={`token-regime-badge ${!detailStale && vc.available ? 'ok' : 'muted'}`} title={vc.error ?? undefined}>
                                {detailStale ? '待核实' : vc.available ? '可用' : (vc.error ? '降级' : '无数据')}
                              </span>
                            </td>
                            <td className="mono">{fmtDateTime(vc.lastBarAt)}</td>
                            <td className="mono">{fmtCompactCoins(vc.oiCoin)}</td>
                            <td className="mono">
                              <span className={signTone(vc.oiChange1hPct)}>{fmtSignedPct(vc.oiChange1hPct, 1)}</span>
                              {' / '}
                              <span className={signTone(vc.oiChange4hPct)}>{fmtSignedPct(vc.oiChange4hPct, 1)}</span>
                              {' / '}
                              <span className={signTone(vc.oiChange24hPct)}>{fmtSignedPct(vc.oiChange24hPct, 1)}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th>交易所</th>
                          <th>{detailStale ? '快照价格' : '现价'}</th>
                          <th>8h 费率</th>
                          <th>年化费率</th>
                          <th>计费周期 / 来源</th>
                          <th>费率时间</th>
                          <th>按币 OI</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.perpQuotes.length === 0 ? (
                          <tr><td colSpan={7}><TableEmpty>暂无实时永续报价</TableEmpty></td></tr>
                        ) : (
                          detail.perpQuotes.map(q => (
                            <tr key={`${q.exchange}:${q.symbol}`}>
                              <td><strong>{q.exchange}</strong></td>
                              <td className="mono">{fmtPrice(q.price)}</td>
                              <td className={`mono ${signTone(q.fundingRate8h)}`}>{fmtFunding8h(q.fundingRate8h)}</td>
                              <td className={`mono ${signTone(q.fundingAnnualizedPct)}`}>{fmtSignedPct(q.fundingAnnualizedPct, 1)}</td>
                              <td>{q.fundingIntervalHours ? `${q.fundingIntervalHours}h` : '未知'} · {q.fundingSource === 'monitor' ? '实时监控' : q.fundingSource ? '公开 REST' : '—'}</td>
                              <td className="mono">{fmtDateTime(q.fundingAt)}</td>
                              <td className="mono">
                                {q.exchange === 'gate' && q.oiContracts != null
                                  ? q.contractSize == null ? '缺合约乘数' : `${fmtCompactCoins(q.oiCoin)}（${q.oiContracts} 张 × ${q.contractSize}）`
                                  : fmtCompactCoins(q.oiCoin)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* 卡片 2：链上大户与充所 + 手动打标签 */}
                <div className="panel token-regime-panel">
                  <div className="section-head">
                    <h3>b) 链上大户与 CEX 充提（ETH / BSC / Base）</h3>
                    <span className="token-regime-meta">
                      {detailStale ? '上次快照 · ' : ''}1h 净充所 {fmtCompactUsd(detail.onchain.cexNetInflow1hUsd, true)} · 24h 净充所 {fmtCompactUsd(detail.onchain.cexNetInflow24hUsd, true)}
                      {detail.onchain.internalRebalanceCount24h !== null ? ` · 已剔除内部归集 ${detail.onchain.internalRebalanceCount24h} 笔` : ''}
                    </span>
                  </div>
                  <p className="token-regime-sub">
                    {detailStale ? '当前资金流窗口覆盖待核实' : detail.token.flowCoverage.detail}
                    {detail.token.flowCoverage.through !== null ? ` · 共同区块时间截至 ${fmtDateTime(detail.token.flowCoverage.through)}` : ''}
                    {detail.token.chains.length > 0 ? ' · 按采集时价格估算 USD，缺价或覆盖不足的窗口留空' : ''}
                  </p>
                  {detail.onchain.cursors.map(c => (
                    <p className="token-regime-meta" key={`${c.chainId}:${c.tokenAddress}`}>
                      {chainShortName(c.chainId)} · {shortHex(c.tokenAddress)} · {c.endpointLabel || 'RPC'}
                      {c.lastBlock !== null ? ` · #${c.lastBlock} · ${fmtDateTime(c.coveredTo)}` : ' · 未采集'}
                      {c.truncated ? ' · 补扫中' : ''}{c.lastError ? ` · ${c.lastError}` : ''}
                    </p>
                  ))}

                  {detail.onchain.holders.length === 0 ? (
                    <p className="token-regime-meta">未绑定链合约或尚未完成首轮持仓扫描。</p>
                  ) : (
                    detail.onchain.holders.map(snap => (
                      <div key={snap.chainId} className="token-regime-subblock">
                        <div className="token-regime-subblock-head">
                          <strong>{chainShortName(snap.chainId)} Top 持仓</strong>
                          <span className="token-regime-meta">持仓快照 {fmtDateTime(snap.capturedAt)}</span>
                          <span className={`token-regime-badge ${snap.sourceMode === 'blockscout_v2' ? 'ok' : 'warning'}`}>
                            {snap.sourceMode === 'blockscout_v2'
                              ? '全网 Top 持仓（Blockscout v2）'
                              : '已知/活跃地址快照（RPC Multicall3 降级，非全网完整榜）'}
                          </span>
                        </div>
                        <div className="table-wrap">
                          <table className="data">
                            <thead>
                              <tr>
                                <th>地址 / 标签</th>
                                <th>持仓量</th>
                                <th>占比</th>
                                <th>操作</th>
                              </tr>
                            </thead>
                            <tbody>
                              {snap.holders.slice(0, 8).map(h => (
                                <tr key={h.address}>
                                  <td>
                                    <span className="mono">{h.shortAddress}</span>
                                    {h.label ? (
                                      <span className="token-regime-badge info">{h.label}</span>
                                    ) : null}
                                  </td>
                                  <td className="mono">{fmtCompactCoins(h.balanceTokens)}</td>
                                  <td className="mono">{h.sharePct !== null ? `${h.sharePct.toFixed(2)}%` : '—'}</td>
                                  <td>
                                    <button
                                      type="button"
                                      className="button ghost"
                                      onClick={() => setTagDraft({
                                        chainId: String(snap.chainId),
                                        address: h.address,
                                        scope: 'token',
                                        tagType: h.tagType ?? 'market_maker',
                                        label: h.label ?? '',
                                        exchangeName: h.exchangeName ?? '',
                                      })}
                                    >
                                      <Tag size={12} aria-hidden="true" />
                                      <span>打标签</span>
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))
                  )}

                  <div className="token-regime-subblock">
                    <strong>所选时段最近 12 笔大额或关键地址转账</strong>
                    <div className="table-wrap">
                      <table className="data">
                        <thead>
                          <tr>
                            <th>时间</th>
                            <th>归因</th>
                            <th>流向</th>
                            <th>金额</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.onchain.transfers.length === 0 ? (
                            <tr><td colSpan={4}><TableEmpty>近期暂无大额转所或关键地址转账</TableEmpty></td></tr>
                          ) : (
                            detail.onchain.transfers.slice(0, 12).map(tx => {
                              const badge = transferFlowBadge(tx);
                              return (
                                <tr key={`${tx.chainId}:${tx.txHash}:${tx.logIndex}`}>
                                  <td className="mono">{fmtDateTime(tx.timestamp)}</td>
                                  <td><span className={`token-regime-badge ${badge.tone}`}>{badge.text}</span></td>
                                  <td className="token-regime-wrap-cell">
                                    {tx.fromLabel ?? shortHex(tx.fromAddress)} → {tx.toLabel ?? shortHex(tx.toAddress)}
                                  </td>
                                  <td className="mono">{fmtCompactUsd(tx.usdValue)}</td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* 地址手动打标签表单 */}
                  <form className="token-regime-mini-form" onSubmit={handleSaveTag}>
                    <strong>手动标注地址标签（写后即时重算 CEX 净流入）</strong>
                    {tagNotice ? <p className={`panel-note ${tagNotice.tone === 'error' ? 'err' : ''}`} role="status">{tagNotice.text}</p> : null}
                    <div className="token-regime-form-grid">
                      <label className="token-regime-field">
                        <span>链</span>
                        <select value={tagDraft.chainId} onChange={e => setTagDraft({ ...tagDraft, chainId: e.target.value })}>
                          {TOKEN_REGIME_SUPPORTED_CHAINS.map(cid => (
                            <option key={cid} value={String(cid)}>{chainShortName(cid)}</option>
                          ))}
                        </select>
                      </label>
                      <label className="token-regime-field">
                        <span>地址 (0x...)</span>
                        <input
                          type="text"
                          required
                          value={tagDraft.address}
                          placeholder="0x..."
                          onChange={e => setTagDraft({ ...tagDraft, address: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>标签类型</span>
                        <select value={tagDraft.tagType} onChange={e => setTagDraft({ ...tagDraft, tagType: e.target.value as AddressTagType })}>
                          {ADDRESS_TAG_TYPES.map(t => (
                            <option key={t} value={t}>{ADDRESS_TAG_LABELS[t]}</option>
                          ))}
                        </select>
                      </label>
                      <label className="token-regime-field">
                        <span>备注名称</span>
                        <input
                          type="text"
                          required
                          value={tagDraft.label}
                          placeholder="做市商 A"
                          onChange={e => setTagDraft({ ...tagDraft, label: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>生效范围</span>
                        <select value={tagDraft.scope} onChange={e => setTagDraft({ ...tagDraft, scope: e.target.value as 'token' | 'global' })}>
                          <option value="token">仅当前币种</option>
                          <option value="global">全局跨币生效</option>
                        </select>
                      </label>
                      <label className="token-regime-field">
                        <span>交易所名（CEX 标签选填）</span>
                        <input
                          type="text"
                          value={tagDraft.exchangeName}
                          placeholder="Binance / OKX"
                          onChange={e => setTagDraft({ ...tagDraft, exchangeName: e.target.value })}
                        />
                      </label>
                    </div>
                    <div className="token-regime-form-actions">
                      <button type="submit" className="button primary" disabled={tagSaving || !data.storageAvailable}>
                        {tagSaving ? '保存中…' : '保存地址标签'}
                      </button>
                    </div>
                  </form>

                  {detail.onchain.tags.filter(t => t.source === 'manual').length > 0 ? (
                    <div className="token-regime-chip-row">
                      {detail.onchain.tags.filter(t => t.source === 'manual').map(t => (
                        <span key={`${t.chainId}:${t.address}:${t.tokenId ?? ''}`} className="token-regime-pill muted">
                          {chainShortName(t.chainId)} · {t.label} ({shortHex(t.address)})
                          <button
                            type="button"
                            className="token-regime-x-btn"
                            aria-label={`删除标签 ${t.label}`}
                            onClick={() => void handleDeleteTag(t.chainId, t.address, t.tokenId)}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* 卡片 3：DEX 抛压 */}
                <div className="panel token-regime-panel">
                  <div className="section-head">
                    <h3>c) DEX 抛压与池深度（DexScreener）</h3>
                    <span className="token-regime-meta">
                      {detail.dex ? `采样于 ${fmtDateTime(detail.dex.sampledAt)}` : '暂无 DEX 池快照'}
                    </span>
                  </div>
                  {detail.dex ? (
                    <>
                      <dl className="token-regime-kv-grid">
                        <div>
                          <dt>主力池总深度</dt>
                          <dd className="mono">{fmtCompactUsd(detail.dex.liquidityUsd)}</dd>
                        </div>
                        <div>
                          <dt>1h 卖笔占比</dt>
                          <dd className={`mono ${(detail.dex.sellShareH1 ?? 0) >= 0.6 ? 'token-regime-neg' : ''}`}>
                            {detail.dex.sellShareH1 !== null ? `${(detail.dex.sellShareH1 * 100).toFixed(1)}%` : '—'}
                          </dd>
                        </div>
                        <div>
                          <dt>1h 买 / 卖笔数</dt>
                          <dd className="mono">{detail.dex.buysH1} 买 / {detail.dex.sellsH1} 卖</dd>
                        </div>
                        <div>
                          <dt>5m / 1h / 24h 成交量</dt>
                          <dd className="mono">
                            {fmtCompactUsd(detail.dex.volumeM5)} / {fmtCompactUsd(detail.dex.volumeH1)} / {fmtCompactUsd(detail.dex.volumeH24)}
                          </dd>
                        </div>
                      </dl>
                      <div className="table-wrap">
                        <table className="data">
                          <thead>
                            <tr>
                              <th>池子</th>
                              <th>链</th>
                              <th>深度</th>
                              <th>1h 买卖笔</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.dex.pools.map(p => (
                              <tr key={`${p.chainId}:${p.pairAddress}`}>
                                <td><strong>{p.dexId}</strong> / {p.quoteSymbol} · {shortHex(p.pairAddress)}</td>
                                <td>{chainShortName(p.chainId)}</td>
                                <td className="mono">{fmtCompactUsd(p.liquidityUsd)}</td>
                                <td className="mono">{p.buysH1} / {p.sellsH1}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  ) : (
                    <p className="token-regime-meta">尚未绑定主网/BSC/Base 合约或 DexScreener 暂无深度 ≥ $1,000 的主池。</p>
                  )}
                </div>

                {/* 卡片 4：估值与真/假解锁台账 */}
                <div className="panel token-regime-panel">
                  <div className="section-head">
                    <h3>d) 估值（DefiLlama）与真/假解锁台账</h3>
                    <span className="token-regime-meta">
                      {detail.valuation.latest
                        ? `${detail.valuation.latest.source} · 估值采样于 ${fmtDateTime(detail.valuation.latest.sampledAt)}`
                        : detail.token.llamaSlug ? '等待采样' : '不适用 TVL'}
                    </span>
                  </div>
                  <dl className="token-regime-kv-grid">
                    <div>
                      <dt>TVL / FDV 比值</dt>
                      <dd className="mono">
                        {detail.token.tvlFdvRatio !== null
                          ? `${(detail.token.tvlFdvRatio * 100).toFixed(1)}%`
                          : detail.token.llamaSlug ? '—' : '不适用 TVL'}
                      </dd>
                    </div>
                    <div>
                      <dt>TVL / FDV 规模</dt>
                      <dd className="mono">{fmtCompactUsd(detail.token.tvlUsd)} / {fmtCompactUsd(detail.token.fdvUsd)}</dd>
                    </div>
                    <div>
                      <dt>未来 7d 真外部抛压</dt>
                      <dd className="mono token-regime-neg">
                        {fmtCompactCoins(detail.valuation.realUnlock7dTokens)} 枚
                        {detail.valuation.realUnlock7dPct !== null ? ` (${detail.valuation.realUnlock7dPct.toFixed(2)}%)` : ''}
                      </dd>
                    </div>
                    <div>
                      <dt>未来 7d 假内部解锁（不计抛压）</dt>
                      <dd className="mono">{fmtCompactCoins(detail.valuation.nominalUnlock7dTokens)} 枚</dd>
                    </div>
                  </dl>

                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th>解锁时间</th>
                          <th>抛压性质</th>
                          <th>类别 / 数量</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.valuation.unlocks.length === 0 ? (
                          <tr><td colSpan={4}><TableEmpty>尚未登记解锁日历事件</TableEmpty></td></tr>
                        ) : (
                          detail.valuation.unlocks.map(u => (
                            <tr key={u.id}>
                              <td className="mono">{fmtDateTime(u.unlockAt)}</td>
                              <td>
                                <span className={`token-regime-badge ${u.pressureClass === 'external_real' ? 'danger' : 'muted'}`}>
                                  {u.pressureClass === 'external_real' ? '真外部抛压' : '假内部解锁'}
                                </span>
                              </td>
                              <td>
                                <strong>{UNLOCK_CATEGORY_LABELS[u.category]}</strong>
                                <small className="token-regime-cell-sub">
                                  {fmtCompactCoins(u.amountTokens)} 枚{u.pctCirculating !== null ? ` (${u.pctCirculating.toFixed(2)}%)` : ''}{u.note ? ` · ${u.note}` : ''}
                                </small>
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="button ghost"
                                  aria-label="删除解锁事件"
                                  disabled={!data.storageAvailable}
                                  onClick={() => void handleDeleteUnlock(u.id)}
                                >
                                  <Trash2 size={13} aria-hidden="true" />
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  <form className="token-regime-mini-form" onSubmit={handleSaveUnlock}>
                    <strong>登记解锁事件（自动区分真外部抛压 / 假内部解锁）</strong>
                    {unlockNotice ? <p className={`panel-note ${unlockNotice.tone === 'error' ? 'err' : ''}`} role="status">{unlockNotice.text}</p> : null}
                    <div className="token-regime-form-grid">
                      <label className="token-regime-field">
                        <span>解锁日期时间</span>
                        <input
                          type="datetime-local"
                          required
                          value={unlockDraft.unlockDate}
                          onChange={e => setUnlockDraft({ ...unlockDraft, unlockDate: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>类别</span>
                        <select value={unlockDraft.category} onChange={e => setUnlockDraft({ ...unlockDraft, category: e.target.value as UnlockCategory })}>
                          {UNLOCK_CATEGORIES.map(c => (
                            <option key={c} value={c}>
                              {UNLOCK_CATEGORY_LABELS[c]}（{c === 'airdrop' || c === 'vc_investor' || c === 'public_sale' || c === 'mining_incentive' ? '真外部抛压' : '假内部解锁'}）
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="token-regime-field">
                        <span>数量（枚）</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          required
                          value={unlockDraft.amountTokens}
                          placeholder="5000000"
                          onChange={e => setUnlockDraft({ ...unlockDraft, amountTokens: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>占流通比例 %（选填）</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={unlockDraft.pctCirculating}
                          placeholder="2.5"
                          onChange={e => setUnlockDraft({ ...unlockDraft, pctCirculating: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>接收/监控地址（选填）</span>
                        <input
                          type="text"
                          value={unlockDraft.recipientAddress}
                          placeholder="0x..."
                          onChange={e => setUnlockDraft({ ...unlockDraft, recipientAddress: e.target.value })}
                        />
                      </label>
                      <label className="token-regime-field">
                        <span>备注（选填）</span>
                        <input
                          type="text"
                          value={unlockDraft.note}
                          placeholder="空投第 2 期兑付"
                          onChange={e => setUnlockDraft({ ...unlockDraft, note: e.target.value })}
                        />
                      </label>
                    </div>
                    <div className="token-regime-form-actions">
                      <button type="submit" className="button primary" disabled={unlockSaving || !data.storageAvailable}>
                        {unlockSaving ? '保存中…' : '登记解锁事件'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            </>
          )}
        </section>
      ) : null}

      {/* 区域四：飞书监控告警折叠面板 */}
      <TokenRegimeAlertsPanel
        summary={data.alerts}
        onExpired={onExpired}
        onSaved={() => void stateRes.refresh()}
      />
    </div>
  );
}
