import { useListFilters } from '../shared/use-list-filters.ts';
import { CrossExHistoryPairs } from './CrossExHistoryPairs.tsx';
import { historyRowKey } from '../../../src/crossex/history.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ALL_VENUES, type CrossExHistoryPage, type HistoryVenueFilter, type HistoryView } from '../../../src/crossex/types.ts';
import { api, ApiError } from '../api.ts';
import { stamp } from '../labels.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { CrossExHistorySummary } from './CrossExHistorySummary.tsx';
import {
  formatDecimal, formatFee, formatFeeSummary,
  historyPagePath, truncatedReasonText, unmatchedReasonText, VENUE,
} from './crossex-form.ts';

const SIDE = { BUY: '买', SELL: '卖' } as const;
const SUB_VIEWS: readonly { key: HistoryView; label: string }[] = [
  { key: 'trades', label: '逐笔成交明细' },
  { key: 'pairs', label: '双腿配对明细' },
  { key: 'unmatched', label: '未计入配对成本' },
];
const PAGE_SIZES = [20, 50, 100] as const;

type RequestState = {
  view: HistoryView;
  venue: HistoryVenueFilter;
  page: number;
  pageSize: 20 | 50 | 100;
  refresh?: boolean;
  loadMore?: boolean;
};

export function CrossExAllTrades({
  bindingVersion,
  onExpired,
}: {
  bindingVersion: string;
  onExpired: () => void;
}) {
  const [preferences, saveFilters] = useListFilters('crossex.allTrades', {
    view: ['trades', 'pairs', 'unmatched'], venue: ['ALL', ...ALL_VENUES], pageSize: [50, 20, 100],
  });
  const [initial] = useState<RequestState>(() => ({ ...preferences, page: 1 }));
  const [snapshot, setSnapshot] = useState<CrossExHistoryPage | null>(null);
  const [pending, setPending] = useState<RequestState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loading = pending !== null;
  const { view, venue, page, pageSize } = pending ?? snapshot ?? initial;
  // A failed request restores the previous table and its filters together.
  const data = snapshot?.view === view && snapshot.venue === venue && snapshot.pageSize === pageSize ? snapshot : null;

  const reqSeq = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  const fetchPage = useCallback(async (params: RequestState, remember = false) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++reqSeq.current;
    setPending(params);
    setError(null);
    try {
      const path = historyPagePath({ ...params, bindingVersion });
      const result = await api<CrossExHistoryPage>(path, { signal: controller.signal, timeoutMs: 28_000 });
      if (controller.signal.aborted || seq !== reqSeq.current) return;
      if (result.bindingVersion !== bindingVersion) {
        setSnapshot(null);
        setError('账户连接已变化，请重新打开或刷新记录。');
        return;
      }
      // 只记住当前绑定成功返回的条件，失败时仍沿用上次成功的表格。
      if (remember) saveFilters({ view: result.view, venue: result.venue, pageSize: result.pageSize });
      setSnapshot(result);
      setError(null);
    } catch (err) {
      if (controller.signal.aborted || seq !== reqSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        setSnapshot(null);
        setError(null);
        onExpiredRef.current();
        return;
      }
      if (err instanceof ApiError && (err.status === 409 || err.code === 'crossex_auth_failed')) {
        setSnapshot(null);
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : '全部成交读取失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted && seq === reqSeq.current) setPending(null);
    }
  }, [bindingVersion, saveFilters]);

  useEffect(() => {
    void fetchPage(initial);
    return () => {
      controllerRef.current?.abort();
    };
  }, [fetchPage, initial]);

  const changeView = (next: HistoryView) => {
    if (next === view) return;
    void fetchPage({ view: next, venue, page: 1, pageSize }, true);
  };

  const changeVenue = (next: HistoryVenueFilter) => {
    if (next === venue) return;
    void fetchPage({ view, venue: next, page: 1, pageSize }, true);
  };

  const changePageSize = (next: 20 | 50 | 100) => {
    if (next === pageSize) return;
    void fetchPage({ view, venue, page: 1, pageSize: next }, true);
  };

  const goPage = (next: number) => {
    if (!data) return;
    const clamped = Math.min(Math.max(1, next), data.totalPages);
    if (clamped === page && clamped === data.page) return;
    void fetchPage({ view, venue, page: clamped, pageSize });
  };

  const handleRefresh = () => {
    void fetchPage({ view, venue, page: 1, pageSize, refresh: true });
  };

  const handleLoadMore = () => {
    void fetchPage({ view, venue, page, pageSize, loadMore: true });
  };

  const s = data?.summary;
  const streamVenues = [...new Set(snapshot?.streams.map(stream => stream.venue))];
  const filters: HistoryVenueFilter[] = ['ALL', ...streamVenues];
  if (!filters.includes(venue)) filters.push(venue);
  const incompleteStreams = data ? data.streams.filter(st => !st.complete) : [];
  const countMap = snapshot?.venue === venue ? snapshot.counts : null;

  return <div className="cx-history-trades">
    <div className="cx-all-toolbar">
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={loading} onClick={handleRefresh}>
          {pending?.refresh ? '正在刷新…' : '刷新最新'}
        </button>
        {data?.canLoadMore && <button type="button" className="button primary" disabled={loading} onClick={handleLoadMore}>
          {pending?.loadMore ? '正在加载更早记录…' : '继续加载更早记录'}
        </button>}
        {data && <small className="muted">
          数据加载于 {stamp(data.loadedAt)}{data.stale ? '（已过期，建议刷新）' : ''}
        </small>}
      </div>
      <div className="toolbar">
        <label className="cx-page-size">每页
          <select aria-label="每页条数" value={pageSize} disabled={loading}
            onChange={e => changePageSize(Number(e.target.value) as 20 | 50 | 100)}>
            {PAGE_SIZES.map(n => <option key={n} value={n}>{n} 条</option>)}
          </select>
        </label>
      </div>
    </div>

    <div className="cx-all-filters">
      <div className="cx-seg cx-seg-wrap" role="group" aria-label="明细视图">
        {SUB_VIEWS.map(item => (
          <button key={item.key} type="button" aria-pressed={view === item.key} disabled={loading && !snapshot}
            onClick={() => changeView(item.key)}>
            {item.label}{countMap ? `（${countMap[item.key]}）` : ''}
          </button>
        ))}
      </div>
      <div className="cx-seg cx-seg-wrap" role="group" aria-label="场所筛选">
        {filters.map(item => (
          <button key={item} type="button" aria-pressed={venue === item} disabled={loading && !snapshot}
            onClick={() => changeVenue(item)}>
            {item === 'ALL' ? '全部' : VENUE[item]}
          </button>
        ))}
      </div>
    </div>

    {error && <Callout tone="error">{error}{data ? '（以下保留上次已加载快照）' : ''}</Callout>}
    {data?.resetFromStart && <Callout tone="warning">原翻页缓存已过期清理，已从第 1 页重新加载。</Callout>}
    {data?.stale && <Callout tone="warning">当前缓存已超过 60 秒，翻页不会自动重抓；如需包含最新成交请点击「刷新最新」。</Callout>}
    {data?.overlapDetected && <Callout tone="warning">翻页期间检测到跨页重复记录，已按合约与编号去重。如新成交频繁，建议刷新最新。</Callout>}
    {data && !data.openOrdersIncluded && <Callout tone="warning">未取得 6 秒内活动挂单快照，关联成交的成本统计可能不完整。</Callout>}
    {incompleteStreams.length > 0 && <Callout tone="warning">
      历史记录尚未完整加载。以下 {incompleteStreams.length} 组记录只统计已读取的部分。
      {incompleteStreams.map(st => `${VENUE[st.venue]}${st.kind === 'orders' ? '委托' : '成交'}（${st.loadedPages} 页 / ${st.loadedRows} 条，${truncatedReasonText(st.truncatedReason, st.hasMore)}${st.error ? `：${st.error}` : ''}）`).join('；')}。
    </Callout>}
    {data && data.complete && <small className="muted">全部 {data.streams.length} 条流已完整加载（{streamVenues.map(key => VENUE[key]).join(' / ')} 的历史委托与逐笔成交）。</small>}

    {!data && loading && <TableEmpty>正在加载各合约的历史委托与成交…</TableEmpty>}
    {!data && !loading && error && <TableEmpty>全部成交加载失败，请点击「刷新最新」重试</TableEmpty>}

    {data && s && <>
      <CrossExHistorySummary scope="all" summary={s} />

      {venue !== 'ALL' && <small className="muted">汇总指标覆盖已加载的全部场所；下方表格按 {VENUE[venue]} 筛选。</small>}

      <div className="cx-line cx-subhead">
        <b>{SUB_VIEWS.find(i => i.key === view)?.label}</b>
        <span>
          {view === 'pairs'
            ? '差价损失 / 成本 / 手续费：正为支出、负为收益或返佣；实际价差正为有利'
            : `共 ${data.totalItems} 条${loading ? ' · 加载中…' : ''}`}
        </span>
      </div>

      {view === 'trades' && (data.trades.length > 0
        ? <div className="table-wrap"><table className="data cx-trades">
          <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交数量</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
          <tbody>{data.trades.map(row => <tr key={historyRowKey(row)}>
            <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}{row.symbol && <small className="cx-cell-note">{row.symbol}</small>}</td><td>{SIDE[row.side]}</td>
            <td>{row.qty}</td><td>{row.price}</td>
            <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
            <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
            <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
          </tr>)}</tbody>
        </table></div>
        : <TableEmpty>当前筛选条件下暂无成交记录</TableEmpty>)}

      {view === 'pairs' && (data.pairs.length > 0
        ? <CrossExHistoryPairs pairs={data.pairs} />
        : <TableEmpty>当前筛选条件下暂无双腿配对记录</TableEmpty>)}

      {view === 'unmatched' && (data.unmatched.length > 0
        ? <div className="table-wrap"><table className="data cx-unmatched">
          <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>数量</th><th>均价</th><th>手续费</th><th>原因</th><th>订单号 / 原号</th></tr></thead>
          <tbody>{data.unmatched.map(u => <tr key={u.key}>
            <td>{stamp(u.at)}</td><td>{VENUE[u.venue]}{u.symbol && <small className="cx-cell-note">{u.symbol}</small>}</td><td>{SIDE[u.side]}{u.reduceOnly ? ' · 只减' : ''}</td>
            <td>{u.qty}</td><td>{formatDecimal(u.vwap, 6)}</td>
            <td>{formatFeeSummary(u.fee)}</td>
            <td>{unmatchedReasonText(u.reason)}</td>
            <td>{u.orderId ? (u.text ? `${u.orderId} / ${u.text}` : u.orderId) : (u.text ?? '—')}</td>
          </tr>)}</tbody>
        </table></div>
        : <TableEmpty>当前筛选条件下没有未计入配对成本的记录</TableEmpty>)}

      <div className="cx-pagination" role="navigation" aria-label="全部成交分页">
        <small className="muted">共 {data.totalItems} 条 · 第 {data.page} / {data.totalPages} 页</small>
        <div className="toolbar">
          <button type="button" className="button secondary" disabled={loading || data.page <= 1} onClick={() => goPage(1)}>首页</button>
          <button type="button" className="button secondary" disabled={loading || data.page <= 1} onClick={() => goPage(data.page - 1)}>上一页</button>
          <button type="button" className="button secondary" disabled={loading || data.page >= data.totalPages} onClick={() => goPage(data.page + 1)}>下一页</button>
          <button type="button" className="button secondary" disabled={loading || data.page >= data.totalPages} onClick={() => goPage(data.totalPages)}>末页</button>
        </div>
      </div>

      <small className="muted">不含资金费和股息。请按原号核对成交，不能据此判定订单不存在。</small>
      <details className="cx-notes">
        <summary>加载范围</summary>
        <p>各合约的历史委托和逐笔成交分别加载。每批最多 5 页，每个来源最多 50 页，每类最多 10,000 条。</p>
      </details>
    </>}
  </div>;
}
