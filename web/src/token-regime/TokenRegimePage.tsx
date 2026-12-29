// 币种阶段与见顶见底研判页（#/token-regime 与 #/token-regime/<id>，docs/token-regime.md）。
// - 零内联 style=、零 <script>、零外域 <img>，严格遵守生产 CSP；
// - 四大区块：页头+KPI+健康胶囊、区域一全市场初筛雷达、区域二深度观察池总览与人工核验添加、
//   区域三单币四维详情+三联同步 SvgPlot/createHoverStore() 叠图复盘+2×2 四维明细卡片、区域四飞书告警。
import { useListFilters } from '../shared/use-list-filters.ts';
import './token-regime.css';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { TokenRegimeChainId } from '../../../src/token-regime/contracts.ts';
import type {
  RadarRowView,
  SearchCandidateResult,
  TokenChainBinding,
  TokenRegimeDetailView,
  TokenRegimeRefreshResult,
  TokenRegimeStateView,
} from '../../../src/token-regime/types.ts';
import { api, ApiError } from '../api.ts';
import { readFailure } from '../live-resource.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { StatePanel } from '../StateViews.tsx';
import { TokenRegimeAlertsPanel } from './TokenRegimeAlertsPanel.tsx';
import { TokenRegimeAlphaControlPanel } from './TokenRegimeAlphaControlPanel.tsx';
import {
  alphaRowToWatchlistDraft,
  EMPTY_ADDRESS_TAG_DRAFT,
  EMPTY_UNLOCK_DRAFT,
  EMPTY_WATCHLIST_DRAFT,
  parseAddressTagDraft,
  parseAlphaControlState,
  parseTokenRegimeDetail,
  parseTokenRegimeState,
  parseUnlockDraft,
  parseWatchlistDraft,
  TOKEN_REGIME_ALPHA_CONTROL_PATH,
  TOKEN_REGIME_ALPHA_CONTROL_POLL_MS,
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
  type AddressTagDraft,
  type AlphaControlRecord,
  type AlphaControlStateView,
  type UnlockEventDraft,
  type WatchlistDraft,
} from './token-regime-form.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import type { NoticeState } from './shared.ts';
import { TokenRegimeDetailSection } from './TokenRegimeDetailSection.tsx';
import { TokenRegimeHeader } from './TokenRegimeHeader.tsx';
import { TokenRegimeRadarPanel } from './TokenRegimeRadarPanel.tsx';
import { TokenRegimeWatchlistPanel } from './TokenRegimeWatchlistPanel.tsx';

interface Props {
  tokenId: string | null;
  onExpired: () => void;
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

  const [{ detailRange, detailInterval }, changeDetail] = useListFilters('tokenRegime.detail', {
    detailRange: ['7d', '24h', '3d', '30d'], detailInterval: ['1h', '4h'],
  });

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

  // Binance Alpha 45–90 天高控盘追踪独立只读订阅
  const alphaRes = useLiveResource<AlphaControlStateView>(TOKEN_REGIME_ALPHA_CONTROL_PATH, {
    intervalMs: TOKEN_REGIME_ALPHA_CONTROL_POLL_MS,
    timeoutMs: TOKEN_REGIME_READ_TIMEOUT_MS,
    parse: parseAlphaControlState,
    onExpired,
  });

  const handleAlphaMutated = useCallback(() => {
    void stateRes.refresh();
  }, [stateRes]);

  const headerData = useMemo(() => {
    if (!data || !alphaRes.data || alphaRes.status !== 'ready') return data;
    const nextCount = alphaRes.data.counts.candidateInDefaultWindow;
    if (data.kpis.alphaCandidate45_90Count === nextCount) return data;
    if (alphaRes.data.generatedAt >= data.generatedAt) {
      return {
        ...data,
        kpis: { ...data.kpis, alphaCandidate45_90Count: nextCount },
      };
    }
    return data;
  }, [data, alphaRes.data, alphaRes.status]);

  // 刷新控制
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [samplingWrite, setSamplingWrite] = useState<'global' | 'single' | null>(null);
  const samplingBusyRef = useRef(false);
  const savingSampling = samplingWrite !== null;
  const searchDisabled = stateStale || !data?.samplingEnabled || samplingWrite === 'global';
  const samplingIds = useMemo(() => new RequestIds(), []);
  const samplingEpoch = useRef(0);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => refreshAbortRef.current?.abort(), []);

  // 区域二：添加/编辑观察币表单 + DexScreener/DefiLlama 按需搜索
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [watchDraft, setWatchDraft] = useState<WatchlistDraft>(EMPTY_WATCHLIST_DRAFT);
  const [extraChains, setExtraChains] = useState<TokenChainBinding[]>([]);
  const [alphaVerifiedBanner, setAlphaVerifiedBanner] = useState<{ tone: 'success' | 'info'; text: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<SearchCandidateResult | null>(null);
  const searchSeqRef = useRef(0);
  const [watchSaving, setWatchSaving] = useState(false);
  const watchSavingRef = useRef(false);
  const [deletingWatchId, setDeletingWatchId] = useState<string | null>(null);
  const deletingWatchRef = useRef(false);
  const [watchNotice, setWatchNotice] = useState<NoticeState>(null);

  // 区域三：地址手动打标签表单
  const [tagDraft, setTagDraft] = useState<AddressTagDraft>(EMPTY_ADDRESS_TAG_DRAFT);
  const [tagSaving, setTagSaving] = useState(false);
  const tagSavingRef = useRef(false);
  const [deletingTagKey, setDeletingTagKey] = useState<string | null>(null);
  const deletingTagRef = useRef(false);
  const [tagNotice, setTagNotice] = useState<NoticeState>(null);

  // 区域三：手动解锁日历表单
  const [unlockDraft, setUnlockDraft] = useState<UnlockEventDraft>(EMPTY_UNLOCK_DRAFT);
  const [unlockSaving, setUnlockSaving] = useState(false);
  const unlockSavingRef = useRef(false);
  const [deletingUnlockId, setDeletingUnlockId] = useState<string | null>(null);
  const deletingUnlockRef = useRef(false);
  const [unlockNotice, setUnlockNotice] = useState<NoticeState>(null);

  const selectToken = useCallback((id: string) => {
    setSelectedId(id);
    if (typeof window !== 'undefined' && window.location.hash !== `#/token-regime/${id}`) {
      window.location.hash = `#/token-regime/${id}`;
    }
  }, []);

  const handleRefresh = useCallback(async () => {
    if (stateStale || !data?.samplingEnabled || refreshingRef.current || samplingBusyRef.current) return;
    refreshingRef.current = true;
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
      if (refreshAbortRef.current === ctrl) {
        refreshingRef.current = false;
        refreshAbortRef.current = null;
        setRefreshing(false);
      }
    }
  }, [stateStale, data?.samplingEnabled, stateRes, detailRes, activeTokenId, onExpired]);

  const handleSampling = async (enabled: boolean, tokenId?: string) => {
    if (stateStale || samplingBusyRef.current) return;
    samplingBusyRef.current = true;
    setSamplingWrite(tokenId === undefined ? 'global' : 'single');
    setRefreshNote(null);
    refreshAbortRef.current?.abort();
    if (tokenId === undefined) {
      searchSeqRef.current++;
      setSearching(false);
    }
    samplingEpoch.current++;
    stateWriteSeqRef.current++;
    try {
      const key = tokenId === undefined ? 'global' : `token:${tokenId}`;
      const next = await samplingIds.run(key, String(enabled), requestId =>
        api<TokenRegimeStateView>(TOKEN_REGIME_SAMPLING_PATH, {
          body: { enabled, tokenId, requestId },
          timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS,
        }));
      stateRes.commit(parseTokenRegimeState(next));
      if (activeTokenId) void detailRes.refresh();
      void alphaRes.refresh();
      if (tokenId !== undefined) {
        setRefreshNote('已更新单币采样设置。若有采样正在进行，本轮会中断，未完成的任务将在下一轮按新设置重试。');
      } else if (enabled) setRefreshNote('已恢复采样，将从下一轮续采。');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setRefreshNote(error instanceof Error ? error.message : '采样设置保存失败');
      void stateRes.refresh();
    } finally {
      samplingEpoch.current++;
      samplingBusyRef.current = false;
      setSamplingWrite(null);
    }
  };

  const stateWriteSeqRef = useRef(0);
  // 切换采样前或切换过程中发出的普通写入、或并发的多类保存请求乱序返回时，不能把旧状态覆盖到页面（L089）。
  const saveState = useCallback(async (path: string, body: unknown) => {
    const epoch = samplingEpoch.current;
    const seq = ++stateWriteSeqRef.current;
    const next = parseTokenRegimeState(await api<TokenRegimeStateView>(path, { body, timeoutMs: TOKEN_REGIME_WRITE_TIMEOUT_MS }));
    if (epoch === samplingEpoch.current && !samplingBusyRef.current && seq === stateWriteSeqRef.current) {
      stateRes.commit(next);
    } else {
      void stateRes.refresh();
    }
    return next;
  }, [stateRes]);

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
    setAlphaVerifiedBanner(null);
    setSearchResult(null);
    setWatchNotice(null);
    setAddFormOpen(true);
    void handleSearchCandidates(row.symbol);
  }, [handleSearchCandidates]);

  const openQuickAddFromAlpha = useCallback((row: AlphaControlRecord) => {
    const prepared = alphaRowToWatchlistDraft(row);
    setWatchDraft(prepared.draft);
    setExtraChains([]);
    setSearchResult(null);
    setWatchNotice(null);
    setAlphaVerifiedBanner({ tone: prepared.bannerTone, text: prepared.bannerText });
    setAddFormOpen(true);
  }, []);

  const handleSaveWatchlist = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (watchSavingRef.current) return;
    const parsed = parseWatchlistDraft(watchDraft, extraChains);
    if (!parsed.ok) {
      setWatchNotice({ tone: 'error', text: parsed.error });
      return;
    }
    watchSavingRef.current = true;
    setWatchSaving(true);
    setWatchNotice(null);
    try {
      const nextState = await saveState(TOKEN_REGIME_WATCHLIST_SAVE_PATH, parsed.body);
      const addedSym = String(parsed.body.symbol);
      const found = nextState.watchlist.find(w => w.symbol === addedSym);
      if (found) selectToken(found.id);
      setWatchDraft(EMPTY_WATCHLIST_DRAFT);
      setExtraChains([]);
      setAlphaVerifiedBanner(null);
      setSearchResult(null);
      setWatchNotice({ tone: 'info', text: `已将 ${addedSym} 加入深度观察池。` });
      setAddFormOpen(false);
      void alphaRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setWatchNotice({ tone: 'error', text: error instanceof Error ? error.message : '保存观察币失败' });
    } finally {
      watchSavingRef.current = false;
      setWatchSaving(false);
    }
  }, [watchDraft, extraChains, saveState, selectToken, onExpired]);

  const handleDeleteWatched = useCallback(async (id: string) => {
    if (deletingWatchRef.current) return;
    deletingWatchRef.current = true;
    setDeletingWatchId(id);
    setWatchNotice(null);
    try {
      const nextState = await saveState(TOKEN_REGIME_WATCHLIST_DELETE_PATH, { id });
      if (activeTokenId === id) {
        const nextId = nextState.watchlist[0]?.id ?? null;
        setSelectedId(nextId);
      }
      void alphaRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setWatchNotice({ tone: 'error', text: error instanceof Error ? error.message : '移除观察币失败' });
    } finally {
      deletingWatchRef.current = false;
      setDeletingWatchId(null);
    }
  }, [activeTokenId, saveState, onExpired]);

  const handleSaveTag = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!activeTokenId || tagSavingRef.current) return;
    const parsed = parseAddressTagDraft(tagDraft, activeTokenId);
    if (!parsed.ok) {
      setTagNotice({ tone: 'error', text: parsed.error });
      return;
    }
    tagSavingRef.current = true;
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
      tagSavingRef.current = false;
      setTagSaving(false);
    }
  }, [activeTokenId, tagDraft, saveState, detailRes, onExpired]);

  const handleDeleteTag = useCallback(async (chainId: TokenRegimeChainId, address: string, tokenId: string | null) => {
    if (deletingTagRef.current) return;
    deletingTagRef.current = true;
    setDeletingTagKey(`${chainId}:${address}:${tokenId ?? ''}`);
    setTagNotice(null);
    try {
      await saveState(TOKEN_REGIME_TAGS_DELETE_PATH, { chainId, address, tokenId });
      void detailRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setTagNotice({ tone: 'error', text: error instanceof Error ? error.message : '删除地址标签失败' });
    } finally {
      deletingTagRef.current = false;
      setDeletingTagKey(null);
    }
  }, [saveState, detailRes, onExpired]);

  const handleSaveUnlock = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!activeTokenId || unlockSavingRef.current) return;
    const parsed = parseUnlockDraft(unlockDraft, activeTokenId);
    if (!parsed.ok) {
      setUnlockNotice({ tone: 'error', text: parsed.error });
      return;
    }
    unlockSavingRef.current = true;
    setUnlockSaving(true);
    setUnlockNotice(null);
    try {
      await saveState(TOKEN_REGIME_UNLOCKS_SAVE_PATH, parsed.body);
      void detailRes.refresh();
      void alphaRes.refresh();
      setUnlockDraft(EMPTY_UNLOCK_DRAFT);
      setUnlockNotice({ tone: 'info', text: '解锁事件已保存并更新真/假抛压统计。' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setUnlockNotice({ tone: 'error', text: error instanceof Error ? error.message : '保存解锁事件失败' });
    } finally {
      unlockSavingRef.current = false;
      setUnlockSaving(false);
    }
  }, [activeTokenId, unlockDraft, saveState, detailRes, onExpired]);

  const handleDeleteUnlock = useCallback(async (id: string) => {
    if (deletingUnlockRef.current) return;
    deletingUnlockRef.current = true;
    setDeletingUnlockId(id);
    setUnlockNotice(null);
    try {
      await saveState(TOKEN_REGIME_UNLOCKS_DELETE_PATH, { id });
      void detailRes.refresh();
      void alphaRes.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setUnlockNotice({ tone: 'error', text: error instanceof Error ? error.message : '删除解锁事件失败' });
    } finally {
      deletingUnlockRef.current = false;
      setDeletingUnlockId(null);
    }
  }, [saveState, detailRes, onExpired]);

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

  return (
    <div className="token-regime-page">
      <TokenRegimeHeader
        data={headerData ?? data}
        alphaCandidateCount={alphaRes.data?.counts.candidateInDefaultWindow ?? null}
        alphaOldWashoutCandidateCount={alphaRes.data?.counts.candidateInOldWashout ?? null}
        stateStale={stateStale}
        resuming={!!stateRes.resuming}
        stateFailure={stateFailure}
        detailFailure={detailFailure}
        savingSampling={savingSampling}
        refreshing={refreshing}
        refreshNote={refreshNote}
        onRetryState={() => void stateRes.refresh()}
        onToggleSampling={enabled => void handleSampling(enabled)}
        onRefresh={() => void handleRefresh()}
      />

      <TokenRegimeRadarPanel
        radar={data.radar}
        stateStale={stateStale}
        onSelectToken={selectToken}
        onQuickAdd={openQuickAddFromRadar}
      />

      <TokenRegimeAlphaControlPanel
        resource={alphaRes}
        parentSamplingEnabled={data.samplingEnabled}
        parentStorageAvailable={data.storageAvailable}
        onSelectToken={selectToken}
        onVerifiedQuickAdd={openQuickAddFromAlpha}
        onAlphaMutated={handleAlphaMutated}
        onExpired={onExpired}
      />

      <TokenRegimeWatchlistPanel
        data={data}
        activeTokenId={activeTokenId}
        stateStale={stateStale}
        savingSampling={savingSampling}
        searchDisabled={searchDisabled}
        addFormOpen={addFormOpen}
        onToggleAddForm={() => {
          const nextOpen = !addFormOpen;
          setAddFormOpen(nextOpen);
          if (!nextOpen) setAlphaVerifiedBanner(null);
        }}
        onCloseAddForm={() => { setAddFormOpen(false); setAlphaVerifiedBanner(null); setWatchNotice(null); }}
        watchDraft={watchDraft}
        onChangeWatchDraft={setWatchDraft}
        alphaVerifiedBanner={alphaVerifiedBanner}
        searching={searching}
        searchResult={searchResult}
        watchSaving={watchSaving}
        deletingWatchId={deletingWatchId}
        watchNotice={watchNotice}
        onSearchCandidates={q => void handleSearchCandidates(q)}
        onSaveWatchlist={handleSaveWatchlist}
        onSelectToken={selectToken}
        onToggleTokenSampling={(enabled, tokenId) => void handleSampling(enabled, tokenId)}
        onDeleteWatched={id => void handleDeleteWatched(id)}
      />

      {activeTokenId ? (
        <TokenRegimeDetailSection
          detail={detailRes.data}
          detailFailure={detailFailure}
          resuming={!!detailRes.resuming}
          detailStale={detailStale}
          now={now}
          storageAvailable={data.storageAvailable}
          detailRange={detailRange}
          detailInterval={detailInterval}
          onChangeRange={detailRange => changeDetail({ detailRange })}
          onChangeInterval={interval => changeDetail({ detailInterval: interval === '4h' ? '4h' : '1h' })}
          onRetryDetail={() => void detailRes.refresh()}
          tagDraft={tagDraft}
          onChangeTagDraft={setTagDraft}
          tagSaving={tagSaving}
          deletingTagKey={deletingTagKey}
          tagNotice={tagNotice}
          onSaveTag={handleSaveTag}
          onDeleteTag={(chainId, address, tokenId) => void handleDeleteTag(chainId, address, tokenId)}
          unlockDraft={unlockDraft}
          onChangeUnlockDraft={setUnlockDraft}
          unlockSaving={unlockSaving}
          deletingUnlockId={deletingUnlockId}
          unlockNotice={unlockNotice}
          onSaveUnlock={handleSaveUnlock}
          onDeleteUnlock={id => void handleDeleteUnlock(id)}
        />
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
