// Binance Alpha 45–90 天高控盘追踪面板（静态子组件，挂载于 #/token-regime 区域一与区域二之间）。
// 严格遵守 docs/frontend.md：零内联 style=、零 <script>、零外域 <img>、保留标签页 resuming 静默核对与本地筛选记忆。
import { ChevronDown, RefreshCw } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shortHex } from '../../../src/token-regime/contracts.ts';
import { api, ApiError } from '../api.ts';
import { readFailure } from '../live-resource.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { filterText, useListFilters } from '../shared/use-list-filters.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import type { LiveResource } from '../use-live-resource.ts';
import {
  ALPHA_AGE_PRESETS,
  ALPHA_AGE_PRESET_SPECS,
  ALPHA_VERDICT_FILTERS,
  ALPHA_WINDOW_STAGE_FILTERS,
  alphaChainLabel,
  alphaEvidenceStanceBadge,
  alphaHolderBucketBadge,
  alphaPenetrationBadge,
  alphaSecurityBadge,
  alphaVerdictBadge,
  alphaWindowStageLabel,
  buildAlphaControlRefreshBody,
  filterAlphaControlItems,
  fmtAlphaAgeDays,
  fmtAlphaControlRange,
  fmtAlphaFloatRangeUsd,
  fmtAlphaPct,
  fmtCompactUsd,
  fmtDateTime,
  fmtFunding8h,
  isAlphaControlReadOnlyProjection,
  isOldWashoutAlphaRecord,
  parseAlphaControlState,
  TOKEN_REGIME_ALPHA_CONTROL_REFRESH_PATH,
  type AlphaAgePreset,
  type AlphaControlRecord,
  type AlphaControlRefreshResult,
  type AlphaControlStateView,
  type AlphaVerdictFilter,
  type AlphaWindowStageFilter,
} from './token-regime-form.ts';

interface Props {
  resource: LiveResource<AlphaControlStateView>;
  parentSamplingEnabled: boolean;
  parentStorageAvailable: boolean;
  onSelectToken: (tokenId: string) => void;
  onVerifiedQuickAdd: (row: AlphaControlRecord) => void;
  onAlphaMutated?: () => void;
  onExpired: () => void;
}

const VERDICT_TAB_LABELS: Readonly<Record<AlphaVerdictFilter, string>> = {
  candidate: '高控盘候选',
  watch: '观察待过考',
  rejected: '排雷淘汰',
  all: '全部',
};

const EVIDENCE_DIM_LABELS: Readonly<Record<AlphaControlRecord['evidences'][number]['dimension'], string>> = {
  discovery: '发现',
  control: '控盘',
  security: '安全',
  perp: '衍生品',
  krw: '韩所',
  cycle: '周期',
  unlock: '解锁',
};

function alphaStatusBadge(status: AlphaControlRecord['alphaStatus']): { text: string; tone: 'danger' | 'warning' } | null {
  switch (status) {
    case 'OFFLINE_AND_OFFSELL': return { text: 'Alpha 下线/禁卖', tone: 'danger' };
    case 'OFFLINE': return { text: 'Alpha 下线', tone: 'danger' };
    case 'OFFSELL': return { text: 'Alpha 禁卖', tone: 'danger' };
    case 'FULLY_DELISTED': return { text: '彻底下架', tone: 'danger' };
    case 'GRADUATED_TO_BN_SPOT': return { text: '已上 BN 现货', tone: 'warning' };
    case 'ACTIVE':
    default:
      return null;
  }
}

export function TokenRegimeAlphaControlPanel({
  resource,
  parentSamplingEnabled,
  parentStorageAvailable,
  onSelectToken,
  onVerifiedQuickAdd,
  onAlphaMutated,
  onExpired,
}: Props) {
  const [panelOpen, setPanelOpen] = useState(true);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [filters, change] = useListFilters('tokenAlphaControl', {
    agePreset: ALPHA_AGE_PRESETS,
    minAgeDays: filterText(6, /^\d*$/),
    maxAgeDays: filterText(6, /^\d*$/),
    verdict: ALPHA_VERDICT_FILTERS,
    windowStage: ALPHA_WINDOW_STAGE_FILTERS,
    preTgeOnly: false,
    query: '',
  });

  const [refreshingTarget, setRefreshingTarget] = useState<string | null>(null);
  const refreshingRef = useRef(false);
  const [refreshNote, setRefreshNote] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [readOnlyDenied, setReadOnlyDenied] = useState(false);
  const refreshIds = useMemo(() => new RequestIds(), []);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const data = resource.data;
  const alphaFailure = readFailure(resource);
  const resuming = Boolean(resource.resuming);
  const alphaStale = resource.status !== 'ready' || alphaFailure !== null || Boolean(resource.cached);
  const effectiveSamplingEnabled = (data ? data.samplingEnabled : parentSamplingEnabled) && parentSamplingEnabled;
  const effectiveStorageAvailable = (data ? data.storageAvailable : parentStorageAvailable) && parentStorageAvailable;
  const readOnlyProjection = readOnlyDenied || (data ? isAlphaControlReadOnlyProjection(data) : false);

  const filtered = useMemo(
    () => filterAlphaControlItems(data?.items ?? [], {
      agePreset: filters.agePreset,
      minAgeDays: filters.minAgeDays,
      maxAgeDays: filters.maxAgeDays,
      verdict: filters.verdict,
      windowStage: filters.windowStage,
      preTgeOnly: filters.preTgeOnly,
      query: filters.query,
    }),
    [data?.items, filters],
  );

  const toggleExpand = useCallback((alphaKey: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev);
      if (next.has(alphaKey)) next.delete(alphaKey);
      else next.add(alphaKey);
      return next;
    });
  }, []);

  const handleRefresh = useCallback(async (alphaKey?: string) => {
    if (alphaStale || !effectiveSamplingEnabled || readOnlyProjection || refreshingRef.current) return;
    refreshingRef.current = true;
    const targetKey = alphaKey ?? '__all__';
    setRefreshingTarget(targetKey);
    setRefreshNote(null);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await refreshIds.run(targetKey, alphaKey ?? '', requestId =>
        api<AlphaControlRefreshResult>(TOKEN_REGIME_ALPHA_CONTROL_REFRESH_PATH, {
          body: buildAlphaControlRefreshBody({ alphaKey, requestId }),
          timeoutMs: 30_000,
          signal: ctrl.signal,
        }));
      if (ctrl.signal.aborted || !mountedRef.current) return;
      if (res.state) {
        resource.commit(parseAlphaControlState(res.state));
        onAlphaMutated?.();
      } else {
        void resource.refresh();
        if (res.refreshed) onAlphaMutated?.();
      }
      if (!res.refreshed && res.cooldownRemainingMs > 0) {
        const sec = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1000));
        setRefreshNote({ tone: 'info', text: `Alpha 刷新冷却中，${sec} 秒后可再次触发。` });
      } else if (!res.refreshed) {
        setRefreshNote({ tone: 'info', text: '当前后台采样已暂停或未执行新一轮扫描。' });
      } else {
        setRefreshNote({
          tone: 'info',
          text: alphaKey ? '已完成该币单币深扫并更新四桶控盘快照。' : '已触发 Alpha 发现与深扫批次刷新。',
        });
      }
    } catch (error) {
      if (ctrl.signal.aborted || !mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (error instanceof ApiError && error.status === 403 && error.code === 'read_only') {
        setReadOnlyDenied(true);
        setRefreshNote({ tone: 'error', text: '当前为只读令牌访问，Alpha 手动刷新与写操作已禁用。' });
        return;
      }
      if (error instanceof ApiError && error.status === 429) {
        setRefreshNote({ tone: 'error', text: error.message || 'Alpha 刷新冷却中，请稍后再试。' });
        return;
      }
      setRefreshNote({ tone: 'error', text: error instanceof Error ? error.message : 'Alpha 手动刷新失败' });
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        refreshingRef.current = false;
        if (mountedRef.current) setRefreshingTarget(null);
      }
    }
  }, [alphaStale, effectiveSamplingEnabled, readOnlyProjection, refreshIds, resource, onAlphaMutated, onExpired]);

  const degradedSources = useMemo(
    () => (data?.sources ?? []).filter(s => s.degraded || !s.ok),
    [data?.sources],
  );

  const customMinPlaceholder = filtered.effectiveMinAgeDays !== null ? String(filtered.effectiveMinAgeDays) : '不限';
  const customMaxPlaceholder = filtered.effectiveMaxAgeDays !== null ? String(filtered.effectiveMaxAgeDays) : '不限';
  const refreshDisabled = alphaStale || !effectiveSamplingEnabled || readOnlyProjection || refreshingTarget !== null;

  const refreshDisabledReason = readOnlyProjection
    ? '只读令牌投影下写操作不可用'
    : alphaStale
      ? '快照待核实或失联，暂不可刷新'
      : !effectiveSamplingEnabled
        ? '后台采样已暂停'
        : undefined;

  return (
    <details
      className="panel token-regime-details token-regime-alpha-panel"
      open={panelOpen}
      onToggle={e => setPanelOpen(e.currentTarget.open)}
    >
      <summary className="token-regime-section-summary">
        <div className="token-regime-alerts-summary-left">
          <ChevronDown size={15} className="token-regime-chevron" aria-hidden="true" />
          <div>
            <strong>Alpha 高控盘猎手（45–90 天新币 + 老币洗盘补充池）</strong>
            <small>四桶控盘穿透 + 老币二次窒息洗盘补充池（&gt;180d，不占主队列）+ 非 EVM 轻穿透标注（需人工复核）</small>
          </div>
        </div>
        <div className="token-regime-alerts-summary-right">
          {readOnlyProjection ? (
            <span className="token-regime-pill muted">只读投影</span>
          ) : null}
          {data ? (
            <>
              <span className={`token-regime-pill ${filtered.counts.candidate > 0 ? 'ok' : 'muted'}`}>
                当前窗候选 {filtered.counts.candidate} / 共 {filtered.counts.all} 枚
              </span>
              {(data.meta.oldWashoutTrackedCount ?? data.counts.oldWashoutTotal ?? 0) > 0 ? (
                <span className="token-regime-pill muted">
                  老币池 {data.counts.candidateInOldWashout ?? 0}/{data.meta.oldWashoutTrackedCount ?? data.counts.oldWashoutTotal ?? 0}
                </span>
              ) : null}
              <span className="token-regime-pill muted">
                深扫 {data.meta.deepScannedCount ?? data.items.filter(i => i.deepScannedAt !== null).length}/{data.items.length}
                {data.meta.lastDeepScanAt ? ` · ${fmtDateTime(data.meta.lastDeepScanAt)}` : ''}
              </span>
            </>
          ) : (
            <span className="token-regime-pill muted">
              {resource.status === 'error' || resource.status === 'offline' ? '读取失败' : '加载中'}
            </span>
          )}
        </div>
      </summary>

      <div className="token-regime-section-body">
        {!data ? (
          resource.status === 'error' || resource.status === 'offline' ? (
            <Callout tone="warning" action={{ label: '重试', onClick: () => void resource.refresh() }}>
              Alpha 高控盘追踪读取失败：{alphaFailure ?? '网络离线或服务暂不可用'}
            </Callout>
          ) : (
            <p className="token-regime-meta">正在加载 Binance Alpha 高控盘追踪快照…</p>
          )
        ) : (
          <>
            {alphaStale && !resuming ? (
              <Callout tone="warning" action={{ label: '重读 Alpha 快照', onClick: () => void resource.refresh() }}>
                {alphaFailure !== null ? `Alpha 追踪失联（${alphaFailure}）` : '正在核对 Alpha 快照'}。上次快照 {fmtDateTime(data.generatedAt)}，手动刷新已暂停。
              </Callout>
            ) : null}

            {!alphaStale && !effectiveSamplingEnabled ? (
              <Callout tone="info">
                后台采样已暂停：保留已落盘的 Alpha 历史快照与四桶证据，发现与深扫轮次及手动刷新已暂停。
              </Callout>
            ) : null}

            {readOnlyProjection ? (
              <p className="token-regime-meta" role="status">
                当前为只读令牌短地址脱敏投影，合约与持有者仅展示短串；手动刷新、单币重扫与核验入池已禁用。
              </p>
            ) : null}

            {!alphaStale && degradedSources.length > 0 ? (
              <p className="token-regime-meta">
                部分公开源降级或冷却中：{degradedSources.map(s => `${s.label}${s.error ? `（${s.error}）` : ''}`).join(' / ')}
              </p>
            ) : null}

            {/* 第一排：上线天数窗口分段器 + 自定义起止天数 */}
            <div className="token-regime-toolbar token-regime-alpha-toolbar">
              <div className="token-regime-seg" role="group" aria-label="Alpha 上线天数窗口">
                {ALPHA_AGE_PRESET_SPECS.map(spec => (
                  <button
                    key={spec.key}
                    type="button"
                    className={`token-regime-seg-btn ${filters.agePreset === spec.key ? 'active' : ''}`}
                    aria-pressed={filters.agePreset === spec.key}
                    onClick={() => change({ agePreset: spec.key as AlphaAgePreset })}
                  >
                    {spec.label}
                  </button>
                ))}
              </div>
              <div className="token-regime-alpha-custom-age">
                <label className="token-regime-inline-field">
                  <span>最小天</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="token-regime-alpha-day-input"
                    aria-label="自定义最小上线天数"
                    placeholder={customMinPlaceholder}
                    value={filters.agePreset === 'custom' ? filters.minAgeDays : ''}
                    onChange={e => {
                      const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
                      change({
                        agePreset: 'custom',
                        minAgeDays: digits,
                        maxAgeDays: filters.agePreset === 'custom'
                          ? filters.maxAgeDays
                          : (filtered.effectiveMaxAgeDays !== null ? String(filtered.effectiveMaxAgeDays) : ''),
                      });
                    }}
                  />
                </label>
                <label className="token-regime-inline-field">
                  <span>最大天</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="token-regime-alpha-day-input"
                    aria-label="自定义最大上线天数"
                    placeholder={customMaxPlaceholder}
                    value={filters.agePreset === 'custom' ? filters.maxAgeDays : ''}
                    onChange={e => {
                      const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
                      change({
                        agePreset: 'custom',
                        minAgeDays: filters.agePreset === 'custom'
                          ? filters.minAgeDays
                          : (filtered.effectiveMinAgeDays !== null ? String(filtered.effectiveMinAgeDays) : ''),
                        maxAgeDays: digits,
                      });
                    }}
                  />
                </label>
              </div>
            </div>

            {filtered.rangeInvalid ? (
              <p className="panel-note err" role="status">自定义上线天数范围无效（最小天数不能大于最大天数，且须在 0–3650 之间）。</p>
            ) : null}

            {/* 第二排：三栏裁决页签 + 辅助过滤 + 手动刷新 */}
            <div className="token-regime-toolbar token-regime-alpha-toolbar">
              <div className="token-regime-seg" role="group" aria-label="Alpha 三栏裁决页签">
                {ALPHA_VERDICT_FILTERS.map(verdict => (
                  <button
                    key={verdict}
                    type="button"
                    className={`token-regime-seg-btn ${filters.verdict === verdict ? 'active' : ''}`}
                    aria-pressed={filters.verdict === verdict}
                    onClick={() => change({ verdict })}
                  >
                    {VERDICT_TAB_LABELS[verdict]} ({filtered.counts[verdict]})
                  </button>
                ))}
              </div>

              <label className="token-regime-inline-field">
                <span>永续窗口</span>
                <select
                  aria-label="永续窗口"
                  value={filters.windowStage}
                  onChange={e => change({ windowStage: e.target.value as AlphaWindowStageFilter })}
                >
                  <option value="all">全部窗口</option>
                  <option value="window_b">Window B · BN永续</option>
                  <option value="window_a_perp">Window A · 外所永续</option>
                  <option value="window_a_alpha_only">仅 Alpha</option>
                </select>
              </label>

              <label className="token-regime-check">
                <input
                  type="checkbox"
                  checked={filters.preTgeOnly}
                  onChange={e => change({ preTgeOnly: e.target.checked })}
                />
                <span>仅 Pre-TGE</span>
              </label>

              <input
                type="search"
                className="token-regime-search-input"
                aria-label="搜索 Alpha 币种"
                placeholder="搜币种 / 链 / 短合约…"
                value={filters.query}
                onChange={e => change({ query: e.target.value })}
              />

              {!readOnlyProjection ? (
                <button
                  type="button"
                  className="button secondary token-regime-alpha-refresh-btn"
                  disabled={refreshDisabled}
                  title={refreshDisabledReason}
                  onClick={() => void handleRefresh()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>{refreshingTarget === '__all__' ? '刷新中…' : '刷新 Alpha 追踪'}</span>
                </button>
              ) : null}
            </div>

            {refreshNote ? (
              <p className={`panel-note ${refreshNote.tone === 'error' ? 'err' : ''}`} role="status">{refreshNote.text}</p>
            ) : null}

            {/* 8 列主表（包在 .table-wrap 内独立横向滚动，零页面横向溢出） */}
            <div className="table-wrap">
              <table className="data token-regime-alpha-table">
                <thead>
                  <tr>
                    <th>币种 / 链 / 上线天数</th>
                    <th>裁决 & 穿透</th>
                    <th>真实有效控盘 & 四桶</th>
                    <th>真实游离盘 & 尾盘</th>
                    <th>永续窗口 & 6 所 OI</th>
                    <th>安全 / 韩所 / 500d 周期</th>
                    <th>核心人话证据</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.items.length === 0 ? (
                    <tr>
                      <td colSpan={8}>
                        <div className="token-regime-alpha-empty">
                          {filters.verdict === 'candidate' && filtered.counts.watch > 0 ? (
                            <>
                              <TableEmpty>
                                当前窗口内暂无同时通过 {filters.agePreset === 'old_washout' ? 'H1–H7' : 'H1–H6'} 全部硬门槛的高控盘候选（观察待过考有 {filtered.counts.watch} 枚）。
                              </TableEmpty>
                              <button
                                type="button"
                                className="button secondary"
                                onClick={() => change({ verdict: 'watch' })}
                              >
                                一键切至「观察待过考」({filtered.counts.watch})
                              </button>
                            </>
                          ) : filters.verdict === 'candidate' && filtered.counts.all > 0 ? (
                            <>
                              <TableEmpty>
                                当前窗口内暂无高控盘候选（排雷淘汰 {filtered.counts.rejected} 枚）。
                              </TableEmpty>
                              <button
                                type="button"
                                className="button secondary"
                                onClick={() => change({ verdict: 'all' })}
                              >
                                查看当前窗口全部 ({filtered.counts.all})
                              </button>
                            </>
                          ) : (
                            <TableEmpty>当前窗口与筛选条件下暂无匹配的 Alpha 追踪标的</TableEmpty>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    filtered.items.map(row => {
                      const expanded = expandedKeys.has(row.alphaKey);
                      const vBadge = alphaVerdictBadge(row.verdict, row.tier);
                      const pBadge = alphaPenetrationBadge(row.penetrationStatus);
                      const sBadge = alphaSecurityBadge(row.security.verdict);
                      const statusBadge = alphaStatusBadge(row.alphaStatus);
                      const rowShortAddr = row.contractShort ?? (row.contractAddress ? shortHex(row.contractAddress) : null);
                      const rowReadOnly = readOnlyProjection || (row.contractAddress === null && row.contractShort !== null);
                      const unpenetrated = row.penetrationStatus === 'unpenetrated';
                      const isNonEvmLight = row.penetrationStatus === 'non_evm_light' || row.nonEvmManualReview === true;
                      const isOldWashout = isOldWashoutAlphaRecord(row);
                      const rescanBusy = refreshingTarget === row.alphaKey;

                      return (
                        <Fragment key={row.alphaKey}>
                          <tr className={expanded ? 'token-regime-row-active' : undefined}>
                            {/* 1. 币种 / 链 / 上线天数 / [Pre-TGE] / [老币洗盘] */}
                            <td>
                              <div className="token-regime-alpha-sym-line">
                                <strong>{row.symbol}</strong>
                                <span className="token-regime-chain-tag">{alphaChainLabel(row.chainNorm)}</span>
                                <span className={`token-regime-badge ${row.inDefaultWindow ? 'accent' : 'muted'}`}>
                                  {fmtAlphaAgeDays(row.ageDays)}
                                </span>
                                {isOldWashout ? (
                                  <span className="token-regime-badge info">老币洗盘</span>
                                ) : null}
                                {row.onlineTge ? (
                                  <span className="token-regime-badge info">Pre-TGE</span>
                                ) : null}
                              </div>
                              <small className="token-regime-cell-sub token-regime-alpha-sub-truncate">
                                {row.name}{rowShortAddr ? ` · ${rowShortAddr}` : ''}
                              </small>
                              {statusBadge ? (
                                <div className="token-regime-tag-list">
                                  <span className={`token-regime-badge ${statusBadge.tone}`}>{statusBadge.text}</span>
                                </div>
                              ) : null}
                            </td>

                            {/* 2. 裁决 & 穿透状态 */}
                            <td>
                              <div className="token-regime-tag-list">
                                <span className={`token-regime-badge ${vBadge.tone}`}>{vBadge.text}</span>
                                <span className={`token-regime-badge ${pBadge.tone}`}>{pBadge.text}</span>
                              </div>
                              {isNonEvmLight || row.buckets.t2BareEoaRisk || row.buckets.hiddenKoreanColdWalletSuspected || (row.buckets.bridgeSuspectedPct !== null && row.buckets.bridgeSuspectedPct >= 40) ? (
                                <div className="token-regime-tag-list token-regime-alpha-flags">
                                  {isNonEvmLight ? (
                                    <span className="token-regime-badge warning">非 EVM 需人工复核</span>
                                  ) : null}
                                  {row.buckets.t2BareEoaRisk ? (
                                    <span className="token-regime-badge warning">T2 裸EOA风险</span>
                                  ) : null}
                                  {row.buckets.hiddenKoreanColdWalletSuspected ? (
                                    <span className="token-regime-badge danger">疑隐藏韩所冷仓</span>
                                  ) : null}
                                  {row.buckets.bridgeSuspectedPct !== null && row.buckets.bridgeSuspectedPct >= 40 ? (
                                    <span className="token-regime-badge danger">跨链桥假象</span>
                                  ) : null}
                                </div>
                              ) : null}
                            </td>

                            {/* 3. 真实有效控盘区间 & 四桶速览 */}
                            <td className="mono">
                              <strong>
                                {fmtAlphaControlRange(row.effectiveControlMinPct, row.effectiveControlMaxPct, row.penetrationStatus, row.buckets.top50LivePct)}
                              </strong>
                              {unpenetrated ? (
                                <small className="token-regime-cell-sub">缺 Top50 持仓穿透</small>
                              ) : isNonEvmLight ? (
                                <>
                                  <small className="token-regime-cell-sub">未拆合约/EOA · 轻穿透</small>
                                  <small className="token-regime-cell-sub">
                                    韩所 {fmtAlphaPct(row.buckets.koreanCexPct)} · 国际所 {fmtAlphaPct(row.buckets.globalCexCustodyPct)} · DEX {fmtAlphaPct(row.buckets.dexLpPct)}
                                  </small>
                                </>
                              ) : (
                                <>
                                  <small className="token-regime-cell-sub">
                                    硬锁 {fmtAlphaPct(row.buckets.hardLockContractPct)} · EOA {fmtAlphaPct(row.buckets.controlledEoaPct)}
                                  </small>
                                  <small className="token-regime-cell-sub">
                                    韩所 {fmtAlphaPct(row.buckets.koreanCexPct)} · 国际所 {fmtAlphaPct(row.buckets.globalCexCustodyPct)}
                                    {row.buckets.bridgeSuspectedPct !== null && row.buckets.bridgeSuspectedPct >= 1
                                      ? ` · 桥 ${fmtAlphaPct(row.buckets.bridgeSuspectedPct)}`
                                      : ''}
                                  </small>
                                </>
                              )}
                            </td>

                            {/* 4. 真实外部游离盘 USD & Top50 外尾盘% */}
                            <td className="mono">
                              <strong>
                                {fmtAlphaFloatRangeUsd(row.trueFloatMinUsd, row.trueFloatMaxUsd, row.penetrationStatus, row.buckets.estimatedExternalFloatMaxUsd)}
                              </strong>
                              {isNonEvmLight ? (
                                <small className="token-regime-cell-sub">
                                  保守估算（≤{fmtAlphaPct(row.buckets.estimatedExternalFloatMaxPct)} · 需人工复核）
                                </small>
                              ) : null}
                              <small className="token-regime-cell-sub">
                                FDV {fmtCompactUsd(row.fdvUsd)}
                              </small>
                              <small className="token-regime-cell-sub">
                                Top50外尾盘 {unpenetrated ? '—' : fmtAlphaPct(row.buckets.tailOutsideTop50Pct)}
                              </small>
                            </td>

                            {/* 5. 永续窗口 & 6 所 OI/MC & 最低 8h 费率 */}
                            <td className="mono">
                              <span className={`token-regime-badge ${row.windowStage === 'window_b' ? 'ok' : row.windowStage === 'window_a_perp' ? 'accent' : 'muted'}`}>
                                {alphaWindowStageLabel(row.windowStage)}
                              </span>
                              <small className="token-regime-cell-sub">
                                OI {fmtCompactUsd(row.perp.totalOiUsd)} · OI/MC {fmtAlphaPct(row.perp.oiToMcPct)}
                              </small>
                              <small className="token-regime-cell-sub">
                                最低费率 {fmtFunding8h(row.perp.minFunding8h)}
                                {row.perp.compressed1hVenues.length > 0 ? ` · 1h压迫(${row.perp.compressed1hVenues.join('/')})` : ''}
                              </small>
                            </td>

                            {/* 6. 安全 / 韩所成交占比 / 500d 最大涨幅与缩量比 */}
                            <td>
                              <div className="token-regime-tag-list">
                                <span className={`token-regime-badge ${sBadge.tone}`}>{sBadge.text}</span>
                                <span className="token-regime-meta mono">
                                  韩所 {fmtAlphaPct(row.krw.krwSpotSharePct)}
                                </span>
                              </div>
                              <small className="token-regime-cell-sub mono">
                                {row.cycle ? (
                                  <>
                                    500d涨 {row.cycle.closeMaxPumpX !== null ? `${row.cycle.closeMaxPumpX.toFixed(1)}x` : '—'}
                                    {' · '}7d缩量 {fmtAlphaPct(row.cycle.volRatio7dToPeakPct)}
                                  </>
                                ) : '暂无大所日线'}
                              </small>
                              {row.cycle?.isGraveyard || row.cycle?.isSuffocatedWashout ? (
                                <div className="token-regime-tag-list token-regime-alpha-flags">
                                  {row.cycle.isGraveyard ? <span className="token-regime-badge danger">百倍墓地</span> : null}
                                  {row.cycle.isSuffocatedWashout ? <span className="token-regime-badge ok">窒息洗盘</span> : null}
                                </div>
                              ) : null}
                            </td>

                            {/* 7. 核心人话证据 + 明细展开 */}
                            <td className="token-regime-evidence-cell">
                              <div>{row.primaryEvidence}</div>
                              <div className="token-regime-alpha-ev-actions">
                                <button
                                  type="button"
                                  className="button ghost"
                                  aria-expanded={expanded}
                                  onClick={() => toggleExpand(row.alphaKey)}
                                >
                                  {expanded ? '收起明细' : `明细 (${row.evidences.length})`}
                                </button>
                              </div>
                            </td>

                            {/* 8. 操作 */}
                            <td>
                              <div className="token-regime-btn-group token-regime-alpha-row-actions">
                                {row.watchedTokenId ? (
                                  <button
                                    type="button"
                                    className="button ghost"
                                    onClick={() => onSelectToken(row.watchedTokenId!)}
                                  >
                                    查看详情
                                  </button>
                                ) : rowReadOnly ? (
                                  <span className="token-regime-meta" title="只读令牌投影下写操作不可用">只读</span>
                                ) : (
                                  <button
                                    type="button"
                                    className="button secondary"
                                    disabled={!effectiveStorageAvailable}
                                    title={!effectiveStorageAvailable ? '存储降级只读，暂不可入池' : undefined}
                                    onClick={() => onVerifiedQuickAdd(row)}
                                  >
                                    + 核验加入观察池
                                  </button>
                                )}
                                {!rowReadOnly ? (
                                  <button
                                    type="button"
                                    className="button ghost"
                                    disabled={refreshDisabled}
                                    title={refreshDisabledReason}
                                    onClick={() => void handleRefresh(row.alphaKey)}
                                  >
                                    {rescanBusy ? '重扫中…' : '单币重扫'}
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          </tr>

                          {/* 行内展开：完整人话证据 + 四桶 Top 持有者短地址 + 警示 */}
                          {expanded ? (
                            <tr className="token-regime-alpha-detail-row">
                              <td colSpan={8}>
                                <div className="token-regime-alpha-drawer">
                                  {isNonEvmLight ? (
                                    <Callout tone="warning">
                                      非 EVM 需人工复核：当前标的（{alphaChainLabel(row.chainNorm)}）经 OKX Web3 Top100 完整覆盖 + Top50 ≥ 95% + GoPlus 对应链 CLEAN + 主流永续与窒息洗盘共振轻量晋级。未执行 EVM RPC 合约/EOA 精确拆分{row.chainNorm === 'sui' ? '，且暂缺 Sui 内置韩所冷仓种子' : '，且韩所冷仓种子覆盖有限'}；外部游离（{fmtAlphaFloatRangeUsd(row.trueFloatMinUsd, row.trueFloatMaxUsd, row.penetrationStatus, row.buckets.estimatedExternalFloatMaxUsd)}，≤{fmtAlphaPct(row.buckets.estimatedExternalFloatMaxPct)}）为保守估算上限，请人工核查锁仓合约权限、DEX LP 与隐藏韩所冷仓。
                                    </Callout>
                                  ) : null}
                                  {isOldWashout && row.cycle ? (
                                    <Callout tone="info">
                                      老币二次窒息洗盘补充池（上线 {fmtAlphaAgeDays(row.ageDays)}）：当前日线覆盖 {row.cycle.days}d{row.cycle.source ? `（${row.cycle.source}）` : ''}，距高点回撤 {fmtAlphaPct(row.cycle.athDrawdownPct, 1)}、近 7d 缩量比 {fmtAlphaPct(row.cycle.volRatio7dToPeakPct, 1)}
                                      {row.ageDays !== null && row.cycle.days < row.ageDays * 0.85 ? '。注意：日线覆盖短于上线天数，请人工核查更早期首浪高点是否触及 15x 坟场线。' : '。'}
                                    </Callout>
                                  ) : null}
                                  {row.buckets.hiddenKoreanColdWalletSuspected ? (
                                    <Callout tone="error">
                                      隐藏韩所冷钱包预警：韩所现货占比达 {fmtAlphaPct(row.krw.krwSpotSharePct)}（24h 量 {fmtCompactUsd(row.krw.krwSpotVol24hUsd)}），但链上 Top20 已识别韩所托管不足 1%，高度疑似存在未打标隐藏韩所冷仓。
                                    </Callout>
                                  ) : null}
                                  {row.buckets.bridgeSuspectedPct !== null && row.buckets.bridgeSuspectedPct >= 5 ? (
                                    <Callout tone={row.buckets.bridgeSuspectedPct >= 40 ? 'error' : 'warning'}>
                                      跨链桥仓位提示：Top50 检出 {fmtAlphaPct(row.buckets.bridgeSuspectedPct, 2)} 疑似跨链桥合约仓位，已从确认硬锁仓中扣除（未递归拆包目标链）。
                                    </Callout>
                                  ) : null}
                                  {row.buckets.t2BareEoaRisk ? (
                                    <Callout tone="warning">
                                      T2 纯裸 EOA 假锁警示：链上确认硬合约锁仓仅 {fmtAlphaPct(row.buckets.hardLockContractPct, 2)}，裸 EOA 占 {fmtAlphaPct(row.buckets.controlledEoaPct, 2)}，存在裸 EOA 随时砸盘风险。
                                    </Callout>
                                  ) : null}

                                  <div className="token-regime-alpha-drawer-grid">
                                    {/* 左：完整支持 / 冲突 / 排雷证据列表 */}
                                    <div className="token-regime-subblock">
                                      <div className="token-regime-subblock-head">
                                        <strong>完整确定性人话证据（{row.evidences.length} 条）</strong>
                                        <span className="token-regime-meta">
                                          深扫于 {fmtDateTime(row.deepScannedAt)} · 发现于 {fmtDateTime(row.discoveredAt)}
                                        </span>
                                      </div>
                                      <ul className="token-regime-evidence-list">
                                        {row.evidences.map(ev => {
                                          const st = alphaEvidenceStanceBadge(ev.stance);
                                          return (
                                            <li key={ev.id} className="token-regime-evidence-item">
                                              <span className={`token-regime-badge ${st.tone}`}>
                                                {EVIDENCE_DIM_LABELS[ev.dimension]}·{st.text}
                                              </span>
                                              <span>{ev.summary}</span>
                                            </li>
                                          );
                                        })}
                                      </ul>
                                    </div>

                                    {/* 右：四桶与衍生品/解锁速览 + Top 持有者短地址 */}
                                    <div className="token-regime-subblock">
                                      <div className="token-regime-subblock-head">
                                        <strong>四桶拆解与跨所特征</strong>
                                        <span className="token-regime-meta">
                                          穿透口径：{pBadge.text}（RPC 实证 {row.buckets.rpcVerifiedCount} 个）
                                        </span>
                                      </div>
                                      <dl className="token-regime-kv-grid token-regime-alpha-kv">
                                        <div>
                                          <dt>桶1 硬合约锁 / 桶2 裸EOA</dt>
                                          <dd className="mono">
                                            {unpenetrated ? '未穿透' : isNonEvmLight ? '未拆分（非 EVM 轻穿透）' : `${fmtAlphaPct(row.buckets.hardLockContractPct, 2)} / ${fmtAlphaPct(row.buckets.controlledEoaPct, 2)}`}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>nonce=0 静态冷仓 / 同步集群</dt>
                                          <dd className="mono">
                                            {unpenetrated ? '未穿透' : isNonEvmLight ? '不适用（非 EVM）' : `${fmtAlphaPct(row.buckets.zeroNonceEoaPct, 2)} / ${row.buckets.syncRoundZeroNonceClusterCount} 址 (${fmtAlphaPct(row.buckets.syncRoundZeroNonceClusterPct, 2)})`}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>桶3A 韩所 / 桶3B 国际所托管</dt>
                                          <dd className="mono">
                                            {unpenetrated ? '未穿透' : `${fmtAlphaPct(row.buckets.koreanCexPct, 2)} / ${fmtAlphaPct(row.buckets.globalCexCustodyPct, 2)}`}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>桶4 DEX池 / Top50外尾盘</dt>
                                          <dd className="mono">
                                            {unpenetrated ? '未穿透' : `${fmtAlphaPct(row.buckets.dexLpPct, 2)} / ${fmtAlphaPct(row.buckets.tailOutsideTop50Pct, 2)}`}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>永续覆盖所 / 24h 总量</dt>
                                          <dd className="mono">
                                            {row.perp.perpVenues.length > 0 ? row.perp.perpVenues.join(', ') : '无永续'} · {fmtCompactUsd(row.totalVol24hUsd)}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>观察池 T5 解锁联动</dt>
                                          <dd className="mono">
                                            {row.unlockLinkage.watchedTokenId
                                              ? `30d ${fmtAlphaPct(row.unlockLinkage.externalReal30dPct)} / 90d ${fmtAlphaPct(row.unlockLinkage.externalReal90dPct)}`
                                              : '未入观察池（须人工核查悬崖）'}
                                          </dd>
                                        </div>
                                      </dl>

                                      {row.topHoldersPreview.length > 0 ? (
                                        <div className="token-regime-alpha-holders">
                                          <span className="token-regime-meta">Top 持有者四桶短地址预览（前 {row.topHoldersPreview.length} 位）</span>
                                          <div className="table-wrap">
                                            <table className="data token-regime-alpha-holders-table">
                                              <thead>
                                                <tr>
                                                  <th>#</th>
                                                  <th>短地址</th>
                                                  <th>有效%</th>
                                                  <th>四桶归属</th>
                                                  <th>类型 / Nonce</th>
                                                  <th>标签 / 供资</th>
                                                </tr>
                                              </thead>
                                              <tbody>
                                                {row.topHoldersPreview.map((h, idx) => {
                                                  const bBadge = alphaHolderBucketBadge(h.bucket);
                                                  return (
                                                    <tr key={`${h.shortAddress}-${idx}`}>
                                                      <td className="mono">{idx + 1}</td>
                                                      <td className="mono">{h.shortAddress}</td>
                                                      <td className="mono">{fmtAlphaPct(h.pct, 2)}</td>
                                                      <td>
                                                        <span className={`token-regime-badge ${bBadge.tone}`}>{bBadge.text}</span>
                                                      </td>
                                                      <td className="mono">
                                                        {h.isContract === true
                                                          ? '合约'
                                                          : h.isContract === false
                                                            ? `EOA${h.nonce !== null ? ` (n=${h.nonce})` : ''}`
                                                            : '未知'}
                                                        {h.isSyncRoundZeroNonceCluster ? (
                                                          <span className="token-regime-badge accent token-regime-alpha-inline-badge">同步集群</span>
                                                        ) : null}
                                                      </td>
                                                      <td className="token-regime-wrap-cell">
                                                        {h.label ?? '—'}
                                                        {h.fundingSource ? <small className="token-regime-cell-sub">供资：{h.fundingSource}</small> : null}
                                                      </td>
                                                    </tr>
                                                  );
                                                })}
                                              </tbody>
                                            </table>
                                          </div>
                                        </div>
                                      ) : null}
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
