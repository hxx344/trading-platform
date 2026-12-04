import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetCategory, ContractType } from '../../src/var-screener/model.ts';
import { ApiError, api } from './api.ts';
import { clock } from './labels.ts';
import { StatePanel, TableEmpty } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';
import {
  CATEGORY_LABELS,
  CONTRACT_LABELS,
  DEFAULT_VAR_SCREENER_FILTERS,
  EXTERNAL_VENUE_IDS,
  FUNDING_HISTORY_WINDOWS,
  VAR_SCREENER_FUNDING_STATS_PATH,
  VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
  VAR_SCREENER_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
  VAR_SCREENER_REFRESH_MS,
  VAR_SCREENER_WATCH_PATH,
  externalFundingStatusText,
  filterAndRankVarScreener,
  formatBps,
  formatFunding,
  formatFundingGap,
  formatIntervalRate,
  formatPayback,
  formatPrice,
  formatUsd,
  fundingGapDirectionText,
  fundingHistoryStatusText,
  loadVarScreenerFilters,
  marketStatusWsText,
  parseVarFundingStats,
  parseVarScreener,
  pricesWsText,
  resolveActiveFundingStats,
  saveVarScreenerFilters,
  selectWatchSymbols,
  stabilityGradeLabel,
  venueLabel,
  venueShortLabel,
  type ExternalExecMode,
  type FundingHistoryWindow,
  type MetricBasis,
  type PaybackBasis,
  type SortMode,
  type SpreadTier,
  type StabilityFilter,
  type VarScreenerFilters,
  type VarScreenerFundingStatsView,
  type VarScreenerView,
} from './var-screener.ts';
import { VarScreenerHistoryPanel } from './VarScreenerHistoryPanel.tsx';
import { varScreenerNativeHref } from './native-spread-form.ts';

// Var 标的筛选页（#/var-screener，docs/var-screener.md）：
// 展示全量 Variational 标的的 OI、三档点差与开休市状态，按「低 OI + 低点差」双低口径筛选并订阅前 20 个候选的 WS 实时标记价。

const OI_PRESETS: readonly { label: string; value: number | null }[] = [
  { label: '2万', value: 20_000 },
  { label: '5万', value: 50_000 },
  { label: '10万', value: 100_000 },
  { label: '50万', value: 500_000 },
  { label: '不限', value: null },
];

const SPREAD_PRESETS: readonly { label: string; value: number | null }[] = [
  { label: '3 bp', value: 3 },
  { label: '5 bp', value: 5 },
  { label: '10 bp', value: 10 },
  { label: '20 bp', value: 20 },
  { label: '不限', value: null },
];

const PAYBACK_PRESETS: readonly { label: string; value: number | null }[] = [
  { label: '1天', value: 1 },
  { label: '3天', value: 3 },
  { label: '7天', value: 7 },
  { label: '14天', value: 14 },
  { label: '不限', value: null },
];

const PAGE_LIMIT = 100;
const WATCH_RENEW_MS = 60_000;

function parseInputNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parsePaybackDaysInput(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(365, Math.max(0.01, parsed));
}

function ageLabel(at: number | null, now: number): string {
  if (at === null) return '—';
  const sec = Math.max(0, Math.round((now - at) / 1_000));
  if (sec < 60) return `${sec}s 前`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min}m 前` : `${Math.round(min / 60)}h 前`;
}

export function VarScreenerPage({ hasNativeSpread = true, onExpired }: { hasNativeSpread?: boolean; onExpired: () => void }) {
  const live = useLiveResource<VarScreenerView>(VAR_SCREENER_PATH, {
    intervalMs: VAR_SCREENER_REFRESH_MS,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarScreener,
    onExpired,
  });

  const [filters, setFilters] = useState<VarScreenerFilters>(loadVarScreenerFilters);
  const [showAll, setShowAll] = useState(false);
  const [expandedTickers, setExpandedTickers] = useState<Set<string>>(() => new Set());
  const deferredQuery = useDeferredValue(filters.query);

  const statsLive = useLiveResource<VarScreenerFundingStatsView>(
    `${VAR_SCREENER_FUNDING_STATS_PATH}?window=${filters.historyWindow}`,
    {
      intervalMs: VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
      timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
      parse: parseVarFundingStats,
      onExpired,
    },
  );
  const statsUnsupported = statsLive.error instanceof ApiError && statsLive.error.status === 501;
  const fundingStatsData = resolveActiveFundingStats(statsLive.data, filters.historyWindow, statsUnsupported);

  const toggleExpand = (ticker: string) => {
    setExpandedTickers(prev => {
      const next = new Set(prev);
      if (next.has(ticker)) next.delete(ticker);
      else next.add(ticker);
      return next;
    });
  };

  const updateFilters = (patch: Partial<VarScreenerFilters>) => {
    setFilters(prev => {
      const next = { ...prev, ...patch };
      saveVarScreenerFilters(next);
      return next;
    });
  };

  const resetFilters = () => {
    const next = { ...DEFAULT_VAR_SCREENER_FILTERS };
    saveVarScreenerFilters(next);
    setFilters(next);
    setShowAll(false);
    setExpandedTickers(new Set());
  };

  const { data, status, error, receivedAt, refresh } = live;
  const hasData = data !== null;
  const serverNow = data?.rest.at ?? receivedAt ?? Date.now();
  const effectiveFilters = useMemo(
    () => ({ ...filters, query: deferredQuery }),
    [filters, deferredQuery],
  );
  const result = useMemo(
    () => (data ? filterAndRankVarScreener(data, effectiveFilters, serverNow, fundingStatsData) : null),
    [data, effectiveFilters, serverNow, fundingStatsData],
  );

  // 将当前筛选命中的前 20 个开市候选同步给服务端 WS /prices 订阅实时标记价；不随 3 秒轮询中止在途请求。
  const watchSymbols = useMemo(
    () => (result ? selectWatchSymbols(result.rows, data?.pricesWs.limit ?? 20) : []),
    [result, data?.pricesWs.limit],
  );
  const watchKey = watchSymbols.join(',');
  const watchSymbolsRef = useRef<string[]>(watchSymbols);
  watchSymbolsRef.current = watchSymbols;

  useEffect(() => {
    if (!hasData || !watchKey) return;
    let activeController: AbortController | null = null;
    const sendWatch = () => {
      if (activeController) return;
      const controller = new AbortController();
      activeController = controller;
      void api(VAR_SCREENER_WATCH_PATH, {
        body: { symbols: watchSymbolsRef.current },
        signal: controller.signal,
        timeoutMs: 8_000,
      }).catch(() => { /* 关注列表同步失败不影响界面显示 */ }).finally(() => {
        if (activeController === controller) activeController = null;
      });
    };

    const delayTimer = setTimeout(sendWatch, 450);
    const renewTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') sendWatch();
    }, WATCH_RENEW_MS);

    return () => {
      clearTimeout(delayTimer);
      clearInterval(renewTimer);
      activeController?.abort();
      activeController = null;
    };
  }, [hasData, watchKey]);

  const statusInfo = data ? marketStatusWsText(data) : null;
  const pricesInfo = data ? pricesWsText(data) : null;
  const extFundingInfo = data ? externalFundingStatusText(data) : null;
  const histFundingInfo = data
    ? fundingHistoryStatusText(data.fundingHistory, statsUnsupported ? null : (statsLive.error?.message ?? null), statsUnsupported)
    : null;
  const failedExtVenues = data?.externalFunding.source === 'public_rest'
    ? data.externalFunding.venues.filter(v => v.error !== null)
    : [];
  const restStale = data?.rest.stale === true;
  const visibleRows = result ? (showAll ? result.rows : result.rows.slice(0, PAGE_LIMIT)) : [];

  const toggleSortHeader = (col: SortMode) => {
    updateFilters({ sort: col });
  };

  return <section className="panel var-screener-panel" aria-label="Var 标的筛选" data-var-screener>
    <div className="section-head">
      <div>
        <h1>Var 标的筛选 · OI 与点差双低扫描</h1>
        <p className="var-screener-subtitle">
          全量统计来自 Variational REST（<code>/metadata/v2/stats</code>），开休市与候选实时标记价来自 WS，并对比其他交易所永续资金费率。
        </p>
      </div>
      <div className="var-screener-statuses">
        {data?.rest.at ? <span className={`connection ${restStale || data.rest.error ? 'amber' : 'mint'}`} data-var-rest>
          <i />统计更新 {clock(data.rest.at)}
        </span> : null}
        {statusInfo ? <span className={`connection ${statusInfo.tone === 'ok' ? 'mint' : statusInfo.tone === 'warn' ? 'amber' : ''}`} data-var-status-ws>
          <i />{statusInfo.text}
        </span> : null}
        {pricesInfo ? <span className={`connection ${pricesInfo.tone === 'ok' ? 'mint' : pricesInfo.tone === 'warn' ? 'amber' : ''}`} data-var-prices-ws>
          <i />{pricesInfo.text}
        </span> : null}
        {extFundingInfo ? <span className={`connection ${extFundingInfo.tone === 'ok' ? 'mint' : extFundingInfo.tone === 'warn' ? 'amber' : ''}`} data-var-ext-funding>
          <i />{extFundingInfo.text}
        </span> : null}
        {histFundingInfo ? <span className={`connection ${histFundingInfo.tone === 'ok' ? 'mint' : histFundingInfo.tone === 'warn' ? 'amber' : ''}`} data-var-hist-funding>
          <i />{histFundingInfo.text}
        </span> : null}
        <button type="button" className="button secondary" data-slot="button" onClick={() => { void refresh(); void statsLive.refresh(); }}>刷新</button>
      </div>
    </div>

    {error && data ? <p className="panel-note err">页面拉取失败：{error.message}（停留在 {clock(receivedAt)}）</p> : null}
    {data?.rest.error ? <p className="panel-note err">统计源异常：{data.rest.error}{data.rest.at ? '（保留上一轮数据）' : ''}</p> : null}
    {statsUnsupported ? <p className="panel-note">当前行情服务版本暂不支持历史资金费统计，主筛选与即时回本估算仍可正常使用。</p> : null}
    {data?.fundingHistory?.error ? <p className="panel-note err">历史资金费库提示：{data.fundingHistory.error}</p> : null}
    {failedExtVenues.length > 0
      ? <p className="panel-note">部分公开交易所资金费率受限（{failedExtVenues.map(v => `${v.name}：${v.error}`).join('；')}）；若已开启行情监控永续采集，将自动复用 11 家交易所实时流。</p>
      : null}
    {data && filters.basis === 'median24h' && data.history.totalSnapshots < 3
      ? <p className="panel-note">24h 内存滚动统计正在积累（当前统计轮询 {data.history.totalSnapshots} 次），样本较少时中位数会接近最新快照。</p>
      : null}

    {!data ? (
      status === 'error' || status === 'offline'
        ? <StatePanel kind="error" title="读取 Var 标的筛选失败" detail={error?.message ?? '网络离线'} />
        : <StatePanel kind="loading" title="正在拉取 Variational 全量统计与 WS 状态…" />
    ) : !result ? null : <>
      <div className="var-screener-kpis">
        <div className="var-screener-kpi">
          <span>命中双低标的</span>
          <strong>{result.rows.length} / {data.items.length}</strong>
          <small>有效基准池 {result.eligibleCount} · 开市 {result.openCount} · 有他所费率 {result.matchedExternalCount}</small>
        </div>
        <div className="var-screener-kpi">
          <span>命中最小 / 中位点差</span>
          <strong>{formatBps(result.minSpreadBps)} / {formatBps(result.medianSpreadBps)}</strong>
          <small>当前口径：{filters.spreadTier.toUpperCase()} · {filters.basis === 'median24h' ? '24h 中位' : '实时'}</small>
        </div>
        <div className="var-screener-kpi">
          <span>命中中位 OI · 平台总 OI</span>
          <strong>{formatUsd(result.medianOiUsd)} / {formatUsd(data.platform.totalOpenInterestUsd)}</strong>
          <small>24h 总成交 {formatUsd(data.platform.totalVolume24hUsd)}（平台 OI 为双边）</small>
        </div>
        <div className="var-screener-kpi">
          <span>24h 滚动覆盖 · 最快点差回本</span>
          <strong>
            {result.fastestPayback
              ? `${formatPayback(result.fastestPayback.payback, filters.paybackBasis)} (${result.fastestPayback.symbol})`
              : `${data.history.windowHours.toFixed(1)}h · ${data.pricesWs.confirmedCount}/${data.pricesWs.limit}`}
          </strong>
          <small>
            稳定（较稳+）{result.stableCount} · WS {data.pricesWs.confirmedCount}/{data.pricesWs.limit}
            {result.topFundingGap ? ` · 最大费差 ${formatFundingGap(result.topFundingGap.gap.absGapAnnualized)} (${result.topFundingGap.symbol}/${venueShortLabel(result.topFundingGap.gap.venue)})` : ''}
          </small>
        </div>
      </div>

      <div className="var-screener-controls">
        <div className="var-screener-row">
          <div className="var-screener-field var-screener-search">
            <label htmlFor="vs-query">搜索标的 / 名称</label>
            <input
              id="vs-query"
              type="search"
              data-slot="input"
              value={filters.query}
              onChange={event => updateFilters({ query: event.target.value })}
              placeholder="如 MCD EIDO 黄金"
            />
          </div>

          <div className="var-screener-field">
            <span className="var-screener-label">点差档位</span>
            <div className="var-screener-seg" role="group" aria-label="点差档位">
              {(['base', '1k', '100k'] as readonly SpreadTier[]).map(tier => (
                <button
                  key={tier}
                  type="button"
                  className={filters.spreadTier === tier ? 'active' : ''}
                  aria-pressed={filters.spreadTier === tier}
                  onClick={() => updateFilters({ spreadTier: tier })}
                >
                  {tier === 'base' ? 'Base' : tier}
                </button>
              ))}
            </div>
          </div>

          <div className="var-screener-field">
            <span className="var-screener-label">统计口径</span>
            <div className="var-screener-seg" role="group" aria-label="统计口径">
              {([['current', '当前'], ['median24h', '24h 中位']] as readonly [MetricBasis, string][]).map(([basis, label]) => (
                <button
                  key={basis}
                  type="button"
                  className={filters.basis === basis ? 'active' : ''}
                  aria-pressed={filters.basis === basis}
                  onClick={() => updateFilters({ basis })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-category">资产类别</label>
            <select
              id="vs-category"
              value={filters.category}
              onChange={event => updateFilters({ category: event.target.value as 'all' | AssetCategory })}
            >
              <option value="all">全部类别</option>
              {(Object.keys(CATEGORY_LABELS) as AssetCategory[]).map(cat => (
                <option key={cat} value={cat}>{CATEGORY_LABELS[cat]}</option>
              ))}
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-contract">合约类型</label>
            <select
              id="vs-contract"
              value={filters.contractType}
              onChange={event => updateFilters({ contractType: event.target.value as 'all' | ContractType })}
            >
              <option value="all">全部类型</option>
              <option value="perpetual">永续（PERP）</option>
              <option value="swap">差价（SWAP）</option>
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-ext-venue">他所资金费</label>
            <select
              id="vs-ext-venue"
              value={filters.externalVenue}
              onChange={event => updateFilters({ externalVenue: event.target.value })}
            >
              <option value="all">全部标的</option>
              <option value="any">仅有他所费率</option>
              {EXTERNAL_VENUE_IDS.map(id => (
                <option key={id} value={id}>{venueLabel(id)}</option>
              ))}
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-sort">排序方式</label>
            <select
              id="vs-sort"
              value={filters.sort}
              onChange={event => updateFilters({ sort: event.target.value as SortMode })}
            >
              <option value="score">双低综合分（高→低）</option>
              <option value="spreadAsc">点差（低→高）</option>
              <option value="oiAsc">总 OI（低→高）</option>
              <option value="volumeDesc">24h 成交额（高→低）</option>
              <option value="fundingAbsDesc">年化资金费绝对值</option>
              <option value="fundingGapDesc">跨所资金费差（高→低）</option>
              <option value="paybackAsc">点差回本（快→慢）</option>
              <option value="stabilityDesc">资费稳定度（高→低）</option>
              <option value="histGapDesc">历史均值费差（高→低）</option>
            </select>
          </div>
        </div>

        <div className="var-screener-row">
          <div className="var-screener-field">
            <span className="var-screener-label">历史资金费窗口</span>
            <div className="var-screener-seg" role="group" aria-label="历史资金费窗口">
              {FUNDING_HISTORY_WINDOWS.map(w => (
                <button
                  key={w}
                  type="button"
                  className={filters.historyWindow === w ? 'active' : ''}
                  aria-pressed={filters.historyWindow === w}
                  onClick={() => updateFilters({ historyWindow: w as FundingHistoryWindow })}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>

          <div className="var-screener-field">
            <span className="var-screener-label">回本收益口径</span>
            <div className="var-screener-seg" role="group" aria-label="回本收益口径">
              {([['current', '即时费差'], ['history', '历史均值']] as readonly [PaybackBasis, string][]).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={filters.paybackBasis === mode ? 'active' : ''}
                  aria-pressed={filters.paybackBasis === mode}
                  onClick={() => updateFilters({ paybackBasis: mode })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="var-screener-field">
            <span className="var-screener-label">外所成本方式</span>
            <div className="var-screener-seg" role="group" aria-label="外所成本方式">
              {([['taker', '吃单 Taker'], ['maker', '挂单 0费']] as readonly [ExternalExecMode, string][]).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={filters.extExecMode === mode ? 'active' : ''}
                  aria-pressed={filters.extExecMode === mode}
                  onClick={() => updateFilters({ extExecMode: mode })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-stability">资费稳定度</label>
            <select
              id="vs-stability"
              value={filters.stabilityFilter}
              onChange={event => updateFilters({ stabilityFilter: event.target.value as StabilityFilter })}
            >
              <option value="all">全部稳定度</option>
              <option value="sufficient">仅样本充足</option>
              <option value="medium_plus">较稳及以上</option>
              <option value="high">仅高稳</option>
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-max-payback">回本上限（天）</label>
            <div className="var-screener-input-presets">
              <input
                id="vs-max-payback"
                type="number"
                min={0.01}
                max={365}
                step={0.5}
                value={filters.maxPaybackDays ?? ''}
                placeholder="不限"
                onChange={event => updateFilters({ maxPaybackDays: parsePaybackDaysInput(event.target.value) })}
              />
              <div className="var-screener-presets">
                {PAYBACK_PRESETS.map(p => (
                  <button
                    key={p.label}
                    type="button"
                    className={filters.maxPaybackDays === p.value ? 'active' : ''}
                    onClick={() => updateFilters({ maxPaybackDays: p.value })}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="var-screener-row">
          <div className="var-screener-field">
            <label htmlFor="vs-max-oi">总 OI 上限（USDC）</label>
            <div className="var-screener-input-presets">
              <input
                id="vs-max-oi"
                type="number"
                min={0}
                step={1000}
                value={filters.maxOiUsd ?? ''}
                placeholder="不限"
                onChange={event => updateFilters({ maxOiUsd: parseInputNumber(event.target.value) })}
              />
              <div className="var-screener-presets">
                {OI_PRESETS.map(p => (
                  <button
                    key={p.label}
                    type="button"
                    className={filters.maxOiUsd === p.value ? 'active' : ''}
                    onClick={() => updateFilters({ maxOiUsd: p.value })}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-max-spread">点差上限（bp）</label>
            <div className="var-screener-input-presets">
              <input
                id="vs-max-spread"
                type="number"
                min={0}
                step={0.5}
                value={filters.maxSpreadBps ?? ''}
                placeholder="不限"
                onChange={event => updateFilters({ maxSpreadBps: parseInputNumber(event.target.value) })}
              />
              <div className="var-screener-presets">
                {SPREAD_PRESETS.map(p => (
                  <button
                    key={p.label}
                    type="button"
                    className={filters.maxSpreadBps === p.value ? 'active' : ''}
                    onClick={() => updateFilters({ maxSpreadBps: p.value })}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-min-oi">总 OI 下限（USDC）</label>
            <input
              id="vs-min-oi"
              type="number"
              min={0}
              step={100}
              value={filters.minOiUsd ?? ''}
              placeholder="0"
              onChange={event => updateFilters({ minOiUsd: parseInputNumber(event.target.value) })}
            />
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-min-vol">最低 24h 成交（USDC）</label>
            <input
              id="vs-min-vol"
              type="number"
              min={0}
              step={1000}
              value={filters.minVolume24hUsd ?? ''}
              placeholder="不限"
              onChange={event => updateFilters({ minVolume24hUsd: parseInputNumber(event.target.value) })}
            />
          </div>
        </div>

        <div className="var-screener-toggles">
          <label className="var-screener-check">
            <input
              type="checkbox"
              checked={filters.onlyOpen}
              onChange={event => updateFilters({ onlyOpen: event.target.checked })}
            />
            仅看开市
          </label>
          <label className="var-screener-check">
            <input
              type="checkbox"
              checked={filters.hideStale}
              onChange={event => updateFilters({ hideStale: event.target.checked })}
            />
            过滤陈旧/异常报价（&gt;10m 或负深度）
          </label>
          <label className="var-screener-check">
            <input
              type="checkbox"
              checked={filters.onlyLive}
              onChange={event => updateFilters({ onlyLive: event.target.checked })}
            />
            仅看 WS 实时价
          </label>
          <button type="button" className="button secondary var-screener-reset" data-slot="button" onClick={resetFilters}>
            恢复默认
          </button>
        </div>
      </div>

      {visibleRows.length === 0 ? (
        <TableEmpty>
          {data.items.length === 0
            ? '正在等待首批统计数据…'
            : '当前 OI 与点差门槛下没有命中标的，可适当放宽上限或切换口径。'}
        </TableEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data var-screener-table" aria-label="Var 双低筛选结果">
            <thead>
              <tr>
                <th>#</th>
                <th>标的</th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'score' ? ' active' : ''}`} onClick={() => toggleSortHeader('score')}>
                    双低分{filters.sort === 'score' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'oiAsc' ? ' active' : ''}`} onClick={() => toggleSortHeader('oiAsc')}>
                    总 OI（多 / 空）{filters.sort === 'oiAsc' ? ' ↑' : ''}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'spreadAsc' ? ' active' : ''}`} onClick={() => toggleSortHeader('spreadAsc')}>
                    点差（{filters.spreadTier.toUpperCase()}）{filters.sort === 'spreadAsc' ? ' ↑' : ''}
                  </button>
                </th>
                <th className="num">24h 点差中位</th>
                <th className="num">标记价 / WS 实时</th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'volumeDesc' ? ' active' : ''}`} onClick={() => toggleSortHeader('volumeDesc')}>
                    24h 成交{filters.sort === 'volumeDesc' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'fundingAbsDesc' ? ' active' : ''}`} onClick={() => toggleSortHeader('fundingAbsDesc')}>
                    Var 年化费率{filters.sort === 'fundingAbsDesc' ? ' ↓' : ''}
                  </button>
                </th>
                <th>
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'fundingGapDesc' ? ' active' : ''}`} onClick={() => toggleSortHeader('fundingGapDesc')}>
                    他所资金费 / 费差{filters.sort === 'fundingGapDesc' ? ' ↓' : ''}
                  </button>
                </th>
                <th>
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'stabilityDesc' ? ' active' : ''}`} onClick={() => toggleSortHeader('stabilityDesc')}>
                    资费稳定({filters.historyWindow}){filters.sort === 'stabilityDesc' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="num">
                  <button type="button" className={`var-screener-th-btn${filters.sort === 'paybackAsc' ? ' active' : ''}`} onClick={() => toggleSortHeader('paybackAsc')}>
                    点差回本{filters.sort === 'paybackAsc' ? ' ↑' : ''}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row, idx) => {
                const { item, visibleExternalFunding, bestFundingGap, focusStability, focusPayback, focusVenue, directionFlipped } = row;
                const liveState = item.livePrice.state;
                const priceShown = liveState === 'live' && item.livePrice.markPrice !== null
                  ? item.livePrice.markPrice
                  : item.markPrice;
                const tierSub = `B ${formatBps(item.spreadBaseBps)} · 1k ${formatBps(item.spread1kBps)} · 100k ${formatBps(item.spread100kBps)}`;
                const isExpanded = expandedTickers.has(item.ticker);
                const top4 = visibleExternalFunding.slice(0, 4);
                const extraCount = visibleExternalFunding.length - top4.length;
                const nativeHref = hasNativeSpread ? varScreenerNativeHref(item) : null;
                return <Fragment key={item.ticker}>
                  <tr data-ticker={item.ticker}>
                    <td className="num">{idx + 1}</td>
                    <td>
                      <div className="var-screener-sym">
                        <span className={`var-status-dot ${item.marketStatus}`} title={item.marketStatus === 'open' ? '开市中' : item.marketStatus === 'closed' ? '休市中' : '状态未知'} />
                        <strong>{item.symbol}</strong>
                        <span className="var-badge">{CATEGORY_LABELS[item.category]}</span>
                        {item.contractType === 'swap' ? <span className="var-badge swap">{CONTRACT_LABELS.swap}</span> : null}
                        {item.marketStatus === 'closed' ? <span className="var-badge closed">休市</span> : null}
                        {row.staleQuote ? <span className="var-badge stale">报价较旧</span> : null}
                        {nativeHref ? <a className="var-native-jump" href={nativeHref} title={`跳转原生跨所详情与交易：${item.symbol}`}>跨所</a> : null}
                      </div>
                      <small className="var-screener-sub">{item.name || item.ticker}</small>
                    </td>
                    <td className="num">
                      <strong className={row.score !== null && row.score >= 80 ? 'ok' : ''}>{row.score ?? '—'}</strong>
                      <small className="var-screener-sub">
                        {row.oiPercentile !== null && row.spreadPercentile !== null
                          ? `OI P${Math.round(row.oiPercentile)} · 差 P${Math.round(row.spreadPercentile)}`
                          : '—'}
                      </small>
                    </td>
                    <td className="num">
                      <strong>{formatUsd(row.oi)}</strong>
                      <small className="var-screener-sub">{formatUsd(item.longOiUsd)} / {formatUsd(item.shortOiUsd)}</small>
                    </td>
                    <td className="num">
                      <strong>{formatBps(row.spread)}</strong>
                      <small className="var-screener-sub">{tierSub}</small>
                    </td>
                    <td className="num">
                      <span>{formatBps(row.spreadMedian24h)}</span>
                      <small className="var-screener-sub">{item.historySamples} 样本</small>
                    </td>
                    <td className="num">
                      <div className="var-screener-price">
                        {liveState === 'live' ? <span className="var-live-tag">WS</span> : null}
                        {liveState === 'pending' ? <span className="var-live-tag pending">订阅中</span> : null}
                        {liveState === 'unsupported' ? <span className="var-live-tag warn">不支持</span> : null}
                        <strong>{formatPrice(priceShown)}</strong>
                      </div>
                      <small className="var-screener-sub">
                        {liveState === 'live'
                          ? `漂移 ${item.livePrice.driftBps !== null ? `${item.livePrice.driftBps >= 0 ? '+' : ''}${item.livePrice.driftBps.toFixed(1)} bp` : '—'} · ${item.livePrice.receivedAt !== null ? clock(item.livePrice.receivedAt) : '—'}`
                          : `报价 ${ageLabel(item.quoteUpdatedAt, serverNow)}`}
                      </small>
                    </td>
                    <td className="num">{formatUsd(item.volume24hUsd)}</td>
                    <td className="num">
                      <strong className={item.fundingAnnualized !== null ? (item.fundingAnnualized > 0 ? 'ok' : item.fundingAnnualized < 0 ? 'err' : '') : ''}>
                        {formatFunding(item.fundingAnnualized)}
                      </strong>
                      <small className="var-screener-sub">
                        {item.fundingIntervalS !== null ? `${Math.round((item.fundingIntervalS / 3600) * 100) / 100}h 周期` : '—'}
                      </small>
                    </td>
                    <td className="var-ext-cell">
                      {visibleExternalFunding.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <div className="var-ext-wrap">
                          <div className="var-ext-head">
                            {bestFundingGap ? (
                              <span
                                className={`var-ext-gap${bestFundingGap.absGapAnnualized >= 0.15 ? ' high' : ''}`}
                                title={`Var ${formatFunding(bestFundingGap.varAnnualized)} 对 ${venueLabel(bestFundingGap.venue)}（${bestFundingGap.symbol}）${formatFunding(bestFundingGap.extAnnualized)}`}
                              >
                                差 {formatFundingGap(bestFundingGap.absGapAnnualized)} · {fundingGapDirectionText(bestFundingGap.direction, bestFundingGap.venue, true)}
                              </span>
                            ) : (
                              <span className="muted">共 {visibleExternalFunding.length} 所</span>
                            )}
                            <button
                              type="button"
                              className="var-ext-toggle"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? `收起 ${item.symbol} 他所资金费明细与曲线` : `展开 ${item.symbol} 他所资金费明细与曲线`}
                              onClick={() => toggleExpand(item.ticker)}
                            >
                              {isExpanded ? '收起' : `曲线/明细(${visibleExternalFunding.length})`}
                            </button>
                          </div>
                          <div className="var-ext-chips">
                            {top4.map(ext => (
                              <span
                                key={ext.venue}
                                className={`var-ext-chip${ext.annualized > 0 ? ' pos' : ext.annualized < 0 ? ' neg' : ''}`}
                                title={`${venueLabel(ext.venue)} ${ext.symbol}：年化 ${formatFunding(ext.annualized)}（单期 ${formatIntervalRate(ext.rate, ext.intervalHours)}）`}
                              >
                                {venueShortLabel(ext.venue)} {formatFunding(ext.annualized)}
                              </span>
                            ))}
                            {extraCount > 0 && !isExpanded ? (
                              <button
                                type="button"
                                className="var-ext-chip more"
                                onClick={() => toggleExpand(item.ticker)}
                              >
                                +{extraCount}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="var-stab-cell">
                      {!focusStability ? (
                        <span className="muted">—</span>
                      ) : (
                        <div className="var-stab-wrap">
                          <div className="var-stab-head">
                            <span className={`var-stab-badge ${focusStability.grade}`}>{stabilityGradeLabel(focusStability.grade)}</span>
                            {directionFlipped ? <span className="var-stab-badge flipped">已反转</span> : null}
                            {focusVenue ? <span className="var-stab-venue">{venueShortLabel(focusVenue)}</span> : null}
                          </div>
                          <small className="var-screener-sub">
                            {focusStability.sufficient
                              ? `均差 ${formatFunding(focusStability.meanDiff)} · 同向 ${focusStability.sameDirPct !== null ? `${focusStability.sameDirPct.toFixed(0)}%` : '—'} · 翻${focusStability.flips}`
                              : `${focusStability.samples}点 / ${focusStability.spanHours.toFixed(1)}h`}
                          </small>
                        </div>
                      )}
                    </td>
                    <td className="num var-payback-cell">
                      {!focusPayback ? (
                        <span className="muted">—</span>
                      ) : (
                        <>
                          <strong className={focusPayback.days !== null && Number.isFinite(focusPayback.days) && focusPayback.days <= 3 ? 'ok' : ''}>
                            {formatPayback(focusPayback, filters.paybackBasis)}
                          </strong>
                          <small className="var-screener-sub">
                            成本 {formatBps(focusPayback.totalCostBps)}
                            {focusPayback.missingNote ? ` · ${focusPayback.missingNote}` : focusVenue ? ` · ${venueShortLabel(focusVenue)}` : ''}
                          </small>
                        </>
                      )}
                    </td>
                  </tr>
                  {isExpanded && visibleExternalFunding.length > 0 ? (
                    <tr className="var-ext-detail-row" data-var-ext-detail={item.ticker}>
                      <td colSpan={12}>
                        <VarScreenerHistoryPanel
                          item={item}
                          visibleExternalFunding={visibleExternalFunding}
                          filters={filters}
                          stabilityByVenue={row.stabilityByVenue}
                          paybackByVenue={row.paybackByVenue}
                          defaultVenue={focusVenue}
                          hasNativeSpread={hasNativeSpread}
                          statsUnsupported={statsUnsupported}
                        />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>;
              })}
            </tbody>
          </table>
        </div>
      )}

      {result.rows.length > PAGE_LIMIT ? (
        <div className="var-screener-more">
          <span className="muted">当前显示前 {visibleRows.length} / {result.rows.length} 条</span>
          <button type="button" className="button secondary" data-slot="button" onClick={() => setShowAll(prev => !prev)}>
            {showAll ? `收起到前 ${PAGE_LIMIT} 条` : `显示全部 ${result.rows.length} 条`}
          </button>
        </div>
      ) : null}

      <p className="panel-note var-screener-foot">
        双低分 = 100 − (OI 全市场分位 + 点差全市场分位) / 2，仅在开市且有效报价池内计算；单标的 OI 为交易者多空之和，顶部平台总 OI 为双边口径。历史资金费按 15 分钟桶持久化保留 8 天（开启行情监控永续采集时 24×7 连续采样 11 所；未开启时仅页面查看期间采 4 所公开接口）。点差回本 = 双边摩擦成本（Var 点差 + 外所点差 + 2×外所吃单费，挂单 0 费模式仅计 Var 点差）÷（年化费差 / 8760）；缺外所点差或费率时前缀「≥」并标明口径，历史均值口径仅在样本充足时计算。
      </p>
    </>}
  </section>;
}
