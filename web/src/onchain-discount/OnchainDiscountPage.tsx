// Top 100 链上折价与「砸盘 vs 超发」归因监控主页面（#/onchain-discount，docs/onchain-discount.md）。
import './onchain-discount.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ASSET_CATEGORY_LABELS,
  CHAIN_CONFIGS,
  SUPPORTED_CHAINS,
  VERDICT_LABELS,
} from '../../../src/onchain-discount/contracts.ts';
import type {
  DetailTimeRange,
  OnchainDiscountAlertsView,
  OnchainDiscountDetailView,
  OnchainDiscountRefreshResult,
  OnchainDiscountStateView,
} from '../../../src/onchain-discount/types.ts';
import { api } from '../api.ts';
import { clock } from '../labels.ts';
import { readFailure } from '../live-resource.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { OnchainDiscountAlertsPanel } from './OnchainDiscountAlertsPanel.tsx';
import { OnchainDiscountDetailPanel } from './OnchainDiscountDetailPanel.tsx';
import {
  DEFAULT_ONCHAIN_DISCOUNT_FILTERS,
  ONCHAIN_DISCOUNT_FILTER_SCHEMA,
  filterAndSortItems,
  formatDiscountPct,
  formatPriceUsd,
  formatSignedPct,
  formatSupplyCompact,
  formatUsdCompact,
  verdictToneClass,
} from './onchain-discount-form.ts';
import { OnchainDiscountTargetModal } from './OnchainDiscountTargetModal.tsx';

const STATE_PATH = '/api/onchain-discount/state';
const ALERTS_PATH = '/api/onchain-discount/alerts';

export function OnchainDiscountPage({
  targetId: routeTargetId,
  onExpired,
}: {
  targetId: string | null;
  onExpired: () => void;
}) {
  const [filters, setFilters] = useListFilters('onchainDiscount', ONCHAIN_DISCOUNT_FILTER_SCHEMA);
  const [selectedId, setSelectedId] = useState<string | null>(routeTargetId);
  const [detailRange, setDetailRange] = useState<DetailTimeRange>('24h');
  const [showAlerts, setShowAlerts] = useState(false);
  const [showAddTarget, setShowAddTarget] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const writeLockRef = useRef(false);

  useEffect(() => {
    setSelectedId(routeTargetId);
  }, [routeTargetId]);

  const readState = useCallback(
    (signal: AbortSignal) => api<OnchainDiscountStateView>(STATE_PATH, { signal, timeoutMs: 15_000 }),
    [],
  );
  const stateRes = useLiveResource(STATE_PATH, { intervalMs: 15_000, read: readState, onExpired });

  const detailPath = selectedId
    ? `/api/onchain-discount/detail?id=${encodeURIComponent(selectedId)}&range=${encodeURIComponent(detailRange)}`
    : null;
  const readDetail = useCallback(
    (signal: AbortSignal) => api<OnchainDiscountDetailView>(detailPath!, { signal, timeoutMs: 15_000 }),
    [detailPath],
  );
  const detailRes = useLiveResource(detailPath ?? '', {
    intervalMs: 20_000,
    enabled: detailPath !== null,
    read: readDetail,
    onExpired,
  });

  const readAlerts = useCallback(
    (signal: AbortSignal) => api<OnchainDiscountAlertsView>(ALERTS_PATH, { signal, timeoutMs: 15_000 }),
    [],
  );
  const alertsRes = useLiveResource(ALERTS_PATH, {
    intervalMs: 60_000,
    enabled: showAlerts,
    read: readAlerts,
    onExpired,
  });

  const stateData = stateRes.data;
  const alertsData = alertsRes.data;
  const alertThresholdPct = alertsData?.config.minDiscountPct ?? 3.0;

  const visibleItems = useMemo(
    () => (stateData ? filterAndSortItems(stateData.items, filters) : []),
    [stateData, filters],
  );

  const selectTarget = useCallback((id: string | null) => {
    setSelectedId(id);
    const nextHash = id ? `#/onchain-discount/${encodeURIComponent(id)}` : '#/onchain-discount';
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  }, []);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    if (writeLockRef.current) return;
    writeLockRef.current = true;
    setActionBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '操作失败');
    } finally {
      writeLockRef.current = false;
      setActionBusy(false);
    }
  }, []);

  const handleRefresh = useCallback((targetId: string | null) => {
    void runAction(async () => {
      const res = await api<OnchainDiscountRefreshResult>('/api/onchain-discount/refresh', {
        body: targetId ? { targetId } : {},
        timeoutMs: 30_000,
      });
      // L089：用 commit 直接覆盖当前值并作废先前在途 GET，再按需刷新详情
      stateRes.commit(res.state);
      if (detailPath) void detailRes.refresh();
    });
  }, [runAction, stateRes, detailPath, detailRes]);

  const handleToggleSampling = useCallback(() => {
    if (!stateData) return;
    void runAction(async () => {
      const next = await api<OnchainDiscountStateView>('/api/onchain-discount/sampling', {
        body: { enabled: !stateData.samplingEnabled },
      });
      stateRes.commit(next);
    });
  }, [runAction, stateData, stateRes]);

  const handleToggleTargetEnabled = useCallback((id: string, enabled: boolean) => {
    const item = stateData?.items.find(i => i.target.id === id);
    if (!item) return;
    void runAction(async () => {
      const next = await api<OnchainDiscountStateView>('/api/onchain-discount/targets/save', {
        body: {
          id: item.target.id,
          anchorSymbol: item.target.anchorSymbol,
          tokenSymbol: item.target.tokenSymbol,
          chainId: item.target.chainId,
          tokenAddress: item.target.tokenAddress,
          decimals: item.target.decimals,
          category: item.target.category,
          enabled,
        },
      });
      stateRes.commit(next);
      if (detailPath) void detailRes.refresh();
    });
  }, [runAction, stateData, stateRes, detailPath, detailRes]);

  const handleDeleteCustom = useCallback((id: string) => {
    void runAction(async () => {
      const next = await api<OnchainDiscountStateView>('/api/onchain-discount/targets/delete', {
        body: { id },
      });
      stateRes.commit(next);
      if (selectedId === id) selectTarget(null);
    });
  }, [runAction, stateRes, selectedId, selectTarget]);

  const failure = !stateData ? readFailure(stateRes) : null;

  return <div className="wb-page od-page">
    <header className="wb-heading">
      <div>
        <h1>链上折价与超发监控</h1>
        <p>监测 Top 100 现货与链上原生币 / 包装币 / 质押币折价，按链上供给、Mint 日志与 DEX 卖压自动判定「纯砸盘」或「增发/超发」。</p>
      </div>
      <div className="od-head-actions">
        <button type="button" className="button primary" disabled={actionBusy || stateData?.polling}
          onClick={() => handleRefresh(null)}>
          {actionBusy || stateData?.polling ? '采集中…' : '立即刷新'}
        </button>
        <button type="button" className="button secondary" disabled={actionBusy || !stateData}
          onClick={handleToggleSampling}>
          {stateData?.samplingEnabled === false ? '开启后台采样' : '暂停后台采样'}
        </button>
        <button type="button" className={'button ' + (showAddTarget ? 'primary' : 'secondary')}
          aria-pressed={showAddTarget} onClick={() => setShowAddTarget(v => !v)}>
          添加自定义标的
        </button>
        <button type="button" className={'button ' + (showAlerts ? 'primary' : 'secondary')}
          aria-pressed={showAlerts} onClick={() => setShowAlerts(v => !v)}>
          飞书告警
        </button>
      </div>
    </header>

    {actionError ? <Callout tone="error">{actionError}</Callout> : null}
    {(stateRes.status === 'error' || stateRes.status === 'offline') && stateData ? (
      <Callout tone="warning">最新轮询失败，当前展示上次采样缓存{stateData.lastPollAt ? `（${clock(stateData.lastPollAt)}）` : ''}。</Callout>
    ) : null}

    {showAddTarget ? (
      <OnchainDiscountTargetModal
        onSaved={next => {
          stateRes.commit(next);
        }}
        onClose={() => setShowAddTarget(false)}
      />
    ) : null}

    {showAlerts ? (
      <OnchainDiscountAlertsPanel
        read={alertsRes}
        onSaved={next => alertsRes.commit(next)}
        onTested={() => { void alertsRes.refresh(); }}
        onClose={() => setShowAlerts(false)}
      />
    ) : null}

    {failure ? <StatePanel kind="error" title="读取链上折价监控失败" detail={failure} /> : null}
    {!failure && !stateData ? <StatePanel kind="loading" title="正在加载 Top 100 链上折价与供给归因…" /> : null}

    {stateData ? <>
      {!stateData.storageAvailable ? (
        <Callout tone="error">{stateData.storageError ?? '独立数据库不可用'}</Callout>
      ) : null}

      <div className="od-source-bar" aria-label="数据源健康状态">
        {stateData.sourceHealth.map(src => (
          <span key={src.key} className="od-source-chip" data-ok={src.ok ? 'true' : 'false'} title={src.error ?? '正常'}>
            <span>{src.label}</span>
            <span>{src.ok ? '正常' : '异常'}</span>
          </span>
        ))}
        <span className="muted">
          最近采样：{stateData.lastPollAt ? clock(stateData.lastPollAt) : '尚未采样'}
          {stateData.top100UpdatedAt ? ` · Top100 更新：${clock(stateData.top100UpdatedAt)}` : ''}
        </span>
      </div>

      <section className="od-kpi-grid" aria-label="监控核心指标">
        <div className="od-kpi-card">
          <span className="od-kpi-label">监控标的</span>
          <span className="od-kpi-value">{stateData.kpis.totalTargets}</span>
          <span className="od-kpi-sub">含精选包装/LST + Top100</span>
        </div>
        <div className="od-kpi-card">
          <span className="od-kpi-label">疑似超发</span>
          <span className={'od-kpi-value ' + (stateData.kpis.overmintCount > 0 ? 'od-danger' : 'od-ok')}>
            {stateData.kpis.overmintCount}
          </span>
          <span className="od-kpi-sub">供给异常暴增</span>
        </div>
        <div className="od-kpi-card">
          <span className="od-kpi-label">增发 + 砸盘</span>
          <span className={'od-kpi-value ' + (stateData.kpis.mintAndDumpCount > 0 ? 'od-danger' : 'od-ok')}>
            {stateData.kpis.mintAndDumpCount}
          </span>
          <span className="od-kpi-sub">跨链涌入/铸造抛压</span>
        </div>
        <div className="od-kpi-card">
          <span className="od-kpi-label">纯砸盘折价</span>
          <span className={'od-kpi-value ' + (stateData.kpis.dumpCount > 0 ? 'od-warn' : '')}>
            {stateData.kpis.dumpCount}
          </span>
          <span className="od-kpi-sub">供给平稳 + DEX 卖压</span>
        </div>
        <div className="od-kpi-card">
          <span className="od-kpi-label">LST 异常 / 待核实</span>
          <span className="od-kpi-value">{stateData.kpis.rateAnomalyCount} / {stateData.kpis.inconclusiveCount}</span>
          <span className="od-kpi-sub">缺证据不误判纯砸盘</span>
        </div>
        <div className="od-kpi-card">
          <span className="od-kpi-label">最大折价</span>
          <span className={'od-kpi-value ' + ((stateData.kpis.worstDiscountPct ?? 0) >= 3 ? 'od-danger' : '')}>
            {stateData.kpis.worstDiscountPct !== null ? formatDiscountPct(stateData.kpis.worstDiscountPct) : '—'}
          </span>
          <span className="od-kpi-sub">{stateData.kpis.worstTargetSymbol ?? '暂无样本'}</span>
        </div>
      </section>

      {selectedId ? (
        <OnchainDiscountDetailPanel
          targetId={selectedId}
          range={detailRange}
          alertThresholdPct={alertThresholdPct}
          read={detailRes}
          busy={actionBusy}
          onRangeChange={setDetailRange}
          onRefreshTarget={id => handleRefresh(id)}
          onToggleEnabled={handleToggleTargetEnabled}
          onDeleteCustom={handleDeleteCustom}
          onClose={() => selectTarget(null)}
        />
      ) : null}

      <section className="od-filter-bar" aria-label="列表筛选">
        <label className="od-filter-field od-search">
          <span>搜索标的 / 协议 / 地址</span>
          <input data-slot="input" type="search" value={filters.search} placeholder="wTAO / WBTC / wstETH / 0x..."
            onChange={e => setFilters({ search: e.target.value })} />
        </label>
        <label className="od-filter-field">
          <span>归因状态</span>
          <select data-slot="select-trigger" value={filters.verdict}
            onChange={e => setFilters({ verdict: e.target.value as typeof filters.verdict })}>
            <option value="all">全部状态</option>
            <option value="anomalies">仅看异常/折价</option>
            <option value="overmint">疑似超发</option>
            <option value="mint_and_dump">增发 + 砸盘</option>
            <option value="dump">纯砸盘折价</option>
            <option value="rate_anomaly">LST 汇率/合约异常</option>
            <option value="inconclusive">折价·待核实</option>
            <option value="normal">正常锚定</option>
          </select>
        </label>
        <label className="od-filter-field">
          <span>资产类别</span>
          <select data-slot="select-trigger" value={filters.category}
            onChange={e => setFilters({ category: e.target.value as typeof filters.category })}>
            <option value="all">全部类别</option>
            <option value="wrapped_bridged">包装 / 跨链桥币</option>
            <option value="lst">质押币 (LST)</option>
            <option value="canonical_onchain">Top100 链上原生币</option>
            <option value="stablecoin">稳定币</option>
          </select>
        </label>
        <label className="od-filter-field">
          <span>链</span>
          <select data-slot="select-trigger" value={filters.chain}
            onChange={e => setFilters({ chain: e.target.value as typeof filters.chain })}>
            <option value="all">全部链</option>
            {SUPPORTED_CHAINS.map(cid => (
              <option key={String(cid)} value={String(cid)}>{CHAIN_CONFIGS[cid].short}</option>
            ))}
          </select>
        </label>
        <label className="od-filter-field">
          <span>最低流动性</span>
          <select data-slot="select-trigger" value={filters.minLiq}
            onChange={e => setFilters({ minLiq: e.target.value as typeof filters.minLiq })}>
            <option value="0">不限</option>
            <option value="50000">&ge; $50K</option>
            <option value="100000">&ge; $100K</option>
            <option value="500000">&ge; $500K</option>
            <option value="1000000">&ge; $1M</option>
          </select>
        </label>
        <label className="od-filter-field">
          <span>排序</span>
          <select data-slot="select-trigger" value={filters.sortBy}
            onChange={e => setFilters({ sortBy: e.target.value as typeof filters.sortBy })}>
            <option value="severity">按风险严重度</option>
            <option value="discount">按折价幅度</option>
            <option value="supply1h">按 1h 供给增幅</option>
            <option value="liquidity">按 DEX 流动性</option>
            <option value="rank">按市值排名</option>
          </select>
        </label>
        <label className="od-check-inline">
          <input type="checkbox" checked={filters.showStablecoins}
            onChange={e => setFilters({ showStablecoins: e.target.checked })} />
          <span>含稳定币</span>
        </label>
        <button type="button" className="button secondary" onClick={() => setFilters(DEFAULT_ONCHAIN_DISCOUNT_FILTERS)}>
          重置筛选
        </button>
      </section>

      <section className="panel">
        <div className="section-head">
          <div>
            <h2>Top 100 链上折价与归因清单（共 {visibleItems.length} 项）</h2>
            <p>点击任意标的展开「折价率 + 总供给」双联走势、Mint 铸造与二跳转出取证。</p>
          </div>
        </div>
        <div className="panel-body">
          {visibleItems.length === 0 ? (
            <StatePanel kind="empty" title="当前筛选下无匹配标的" detail="可尝试放宽归因/流动性条件或点击「重置筛选」。" />
          ) : (
            <div className="table-wrap">
              <table className="data od-table">
                <thead>
                  <tr>
                    <th>标的 / 锚定 / 链</th>
                    <th>公允锚价</th>
                    <th>链上 DEX 价</th>
                    <th>折价 / 溢价</th>
                    <th>1h / 24h 供给变化</th>
                    <th>1h Mint / 池深</th>
                    <th>DEX 池深 / 1h 卖压</th>
                    <th>归因结论</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map(item => {
                    const t = item.target;
                    const l = item.latest;
                    const verdict = l?.verdict ?? 'normal';
                    const discount = l?.discountPct ?? null;
                    const discountClass = discount === null
                      ? ''
                      : discount >= 3
                        ? 'od-discount-high'
                        : discount >= 1.5
                          ? 'od-discount-mid'
                          : discount < -0.5
                            ? 'od-discount-prem'
                            : '';
                    const supplyUp = (l?.supplyDelta1hPct ?? 0) >= 1.0 || (l?.supplyDelta24hPct ?? 0) >= 3.0;
                    const selected = selectedId === t.id;
                    return (
                      <tr key={t.id} className={selected ? 'od-row-selected' : undefined}>
                        <td>
                          <button type="button" className="od-token-btn" onClick={() => selectTarget(t.id)}>
                            <span className="od-token-sym">
                              {t.tokenSymbol}
                              {t.marketCapRank !== null ? ` #${t.marketCapRank}` : ''}
                              {!t.enabled ? ' [已停用]' : ''}
                            </span>
                            <span className="od-token-meta">
                              锚 {t.anchorSymbol} · {CHAIN_CONFIGS[t.chainId].short} · {ASSET_CATEGORY_LABELS[t.category]}
                              {t.protocol ? ` · ${t.protocol}` : ''}
                            </span>
                          </button>
                        </td>
                        <td className="od-num">
                          <div>{formatPriceUsd(l?.fairPriceUsd)}</div>
                          {l?.onchainExchangeRate !== null && l?.onchainExchangeRate !== undefined ? (
                            <div className="od-token-meta">汇率 {l.onchainExchangeRate.toFixed(4)}</div>
                          ) : null}
                        </td>
                        <td className="od-num">{formatPriceUsd(l?.onchainPriceUsd)}</td>
                        <td className={`od-num ${discountClass}`}>{formatDiscountPct(discount)}</td>
                        <td className={`od-num ${supplyUp ? 'od-supply-up' : ''}`}>
                          {l?.supplyDelta1hPct === null && l?.supplyDelta24hPct === null && l?.totalSupplyFormatted != null ? (
                            <div className="muted" title="连续采样满 1h / 24h 后自动计算供给增幅">采集基线中</div>
                          ) : (
                            <div>{formatSignedPct(l?.supplyDelta1hPct)} / {formatSignedPct(l?.supplyDelta24hPct)}</div>
                          )}
                          {l?.totalSupplyFormatted !== null && l?.totalSupplyFormatted !== undefined ? (
                            <div className="od-token-meta">总供给 {formatSupplyCompact(l.totalSupplyFormatted)}</div>
                          ) : null}
                        </td>
                        <td className="od-num">
                          {l?.evidence.mintStatus === 'error' ? (
                            <span className="od-warn">日志失败</span>
                          ) : l?.evidence.mintStatus === 'truncated' ? (
                            l.mintUsd1h !== null && l.mintUsd1h > 0 ? (
                              <>
                                <div>
                                  {formatUsdCompact(l.mintUsd1h)}
                                  {l.mintToLiquidityRatio !== null ? ` (${(l.mintToLiquidityRatio * 100).toFixed(0)}%)` : ''}
                                </div>
                                <div className="od-token-meta od-warn">扫描截断</div>
                              </>
                            ) : (
                              <span className="od-warn">扫描截断</span>
                            )
                          ) : l?.mintUsd1h !== null && l?.mintUsd1h !== undefined ? (
                            `${formatUsdCompact(l.mintUsd1h)}${l.mintToLiquidityRatio !== null ? ` (${(l.mintToLiquidityRatio * 100).toFixed(0)}%)` : ''}`
                          ) : l?.evidence.mintStatus === 'not_needed' ? (
                            <span className="muted" title="仅在折价 ≥1.5% 或供给跳变时按需扫描 EVM Mint 日志">未触发</span>
                          ) : l?.evidence.mintStatus === 'unsupported' ? (
                            <span className="muted" title="Solana 按 SPL Mint 实时总供给变化判定超发">Solana 仅供给</span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="od-num">
                          <div>{formatUsdCompact(l?.totalLiquidityUsd)}</div>
                          <div className="od-token-meta">
                            {l?.sellPressureH1 !== null && l?.sellPressureH1 !== undefined
                              ? `卖单 ${(l.sellPressureH1 * 100).toFixed(0)}%${l.volumeSpikeRatio ? ` · ${l.volumeSpikeRatio}x` : ''}`
                              : `1h 量 ${formatUsdCompact(l?.volumeH1Usd)}`}
                          </div>
                        </td>
                        <td>
                          <span className={`od-badge ${verdictToneClass(verdict)}`}>{VERDICT_LABELS[verdict]}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </> : null}
  </div>;
}
