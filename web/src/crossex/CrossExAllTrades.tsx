import { useCallback, useEffect, useRef, useState } from 'react';
import type { CrossExHistoryPage, HistoryVenueFilter, HistoryView } from '../../../src/crossex/types.ts';
import { api, ApiError } from '../api.ts';
import { stamp } from '../labels.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { HistoryMetric } from './CrossExOrderRows.tsx';
import {
  costTone, costUnavailableText, formatDecimal, formatFee, formatFeeSummary,
  historyModeLabel, historyPagePath, spreadTone, truncatedReasonText, unmatchedReasonText, VENUE,
} from './crossex-form.ts';

const SIDE = { BUY: '买', SELL: '卖' } as const;
const SUB_VIEWS: readonly { key: HistoryView; label: string }[] = [
  { key: 'trades', label: '逐笔成交明细' },
  { key: 'pairs', label: '双腿配对明细' },
  { key: 'unmatched', label: '未配对单腿' },
];
const VENUE_FILTERS: readonly { key: HistoryVenueFilter; label: string }[] = [
  { key: 'ALL', label: '全部' },
  { key: 'GATE', label: 'Gate' },
  { key: 'BINANCE', label: 'Binance' },
  { key: 'OKX', label: 'OKX' },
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
  const [view, setView] = useState<HistoryView>('trades');
  const [venue, setVenue] = useState<HistoryVenueFilter>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<20 | 50 | 100>(50);
  const [data, setData] = useState<CrossExHistoryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMode, setActionMode] = useState<'load' | 'refresh' | 'more'>('load');

  const reqSeq = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  const fetchPage = useCallback(async (params: RequestState) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++reqSeq.current;
    setLoading(true);
    setError(null);
    setActionMode(params.refresh ? 'refresh' : params.loadMore ? 'more' : 'load');
    try {
      const path = historyPagePath({ ...params, bindingVersion });
      const result = await api<CrossExHistoryPage>(path, { signal: controller.signal, timeoutMs: 28_000 });
      if (controller.signal.aborted || seq !== reqSeq.current) return;
      if (result.bindingVersion !== bindingVersion) {
        setData(null);
        setError('账户连接已变化，请重新打开或刷新记录。');
        return;
      }
      setData(result);
      setPage(result.page);
      setError(null);
    } catch (err) {
      if (controller.signal.aborted || seq !== reqSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        setData(null);
        setError(null);
        onExpiredRef.current();
        return;
      }
      if (err instanceof ApiError && (err.status === 409 || err.code === 'crossex_auth_failed')) {
        setData(null);
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : '全部成交读取失败，请稍后重试');
    } finally {
      if (!controller.signal.aborted && seq === reqSeq.current) setLoading(false);
    }
  }, [bindingVersion]);

  useEffect(() => {
    void fetchPage({ view: 'trades', venue: 'ALL', page: 1, pageSize: 50 });
    return () => {
      controllerRef.current?.abort();
    };
  }, [fetchPage]);

  const changeView = (next: HistoryView) => {
    if (next === view) return;
    setView(next);
    setPage(1);
    void fetchPage({ view: next, venue, page: 1, pageSize });
  };

  const changeVenue = (next: HistoryVenueFilter) => {
    if (next === venue) return;
    setVenue(next);
    setPage(1);
    void fetchPage({ view, venue: next, page: 1, pageSize });
  };

  const changePageSize = (next: 20 | 50 | 100) => {
    if (next === pageSize) return;
    setPageSize(next);
    setPage(1);
    void fetchPage({ view, venue, page: 1, pageSize: next });
  };

  const goPage = (next: number) => {
    if (!data) return;
    const clamped = Math.min(Math.max(1, next), data.totalPages);
    if (clamped === page && clamped === data.page) return;
    setPage(clamped);
    void fetchPage({ view, venue, page: clamped, pageSize });
  };

  const handleRefresh = () => {
    void fetchPage({ view, venue, page: 1, pageSize, refresh: true });
  };

  const handleLoadMore = () => {
    void fetchPage({ view, venue, page, pageSize, loadMore: true });
  };

  const s = data?.summary;
  const incompleteStreams = data ? data.streams.filter(st => !st.complete) : [];
  const feeValue = s ? (s.pairedCount > 0 ? formatFeeSummary(s.pairedFees) : formatFeeSummary(s.allFees)) : '—';
  const feeNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '两腿实收合计')
    : s && s.unmatchedCount > 0 ? '未配对单腿合计' : null;
  const costNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '差价损失 + 配对手续费')
    : null;
  const countMap = data?.counts ?? { trades: 0, pairs: 0, unmatched: 0 };

  return <div className="cx-history-trades">
    <div className="cx-all-toolbar">
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={loading} onClick={handleRefresh}>
          {loading && actionMode === 'refresh' ? '正在刷新…' : '刷新最新'}
        </button>
        {data?.canLoadMore && <button type="button" className="button primary" disabled={loading} onClick={handleLoadMore}>
          {loading && actionMode === 'more' ? '正在加载更早记录…' : '继续加载更早记录'}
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
          <button key={item.key} type="button" aria-pressed={view === item.key} disabled={loading && !data}
            onClick={() => changeView(item.key)}>
            {item.label}{data ? `（${countMap[item.key]}）` : ''}
          </button>
        ))}
      </div>
      <div className="cx-seg cx-seg-wrap" role="group" aria-label="场所筛选">
        {VENUE_FILTERS.map(item => (
          <button key={item.key} type="button" aria-pressed={venue === item.key} disabled={loading && !data}
            onClick={() => changeVenue(item.key)}>
            {item.label}
          </button>
        ))}
      </div>
    </div>

    {error && <Callout tone="error">{error}{data ? '（以下保留上次已加载快照）' : ''}</Callout>}
    {data?.resetFromStart && <Callout tone="warning">原翻页缓存已过期清理，已从第 1 页重新加载。</Callout>}
    {data?.stale && <Callout tone="warning">当前缓存已超过 60 秒，翻页不会自动重抓；如需包含最新成交请点击「刷新最新」。</Callout>}
    {data?.overlapDetected && <Callout tone="warning">翻页期间检测到跨页重复记录，已按场所与编号去重；如新成交频繁，建议刷新最新。</Callout>}
    {data && !data.openOrdersIncluded && <Callout tone="warning">未取得 6 秒内活动挂单快照，挂单关联成交可能暂时归入未配对单腿。</Callout>}
    {incompleteStreams.length > 0 && <Callout tone="warning">
      尚有 {incompleteStreams.length} 条历史流未完整加载：
      {incompleteStreams.map(st => `${VENUE[st.venue]}${st.kind === 'orders' ? '委托' : '成交'}（${st.loadedPages} 页 / ${st.loadedRows} 条，${truncatedReasonText(st.truncatedReason, st.hasMore)}${st.error ? `：${st.error}` : ''}）`).join('；')}。
    </Callout>}
    {data && data.complete && <small className="muted">全部 6 条流已完整加载（Gate / Binance / OKX 的历史委托与逐笔成交）。</small>}

    {!data && loading && <TableEmpty>正在分页加载 Gate / Binance / OKX 历史委托与成交…</TableEmpty>}
    {!data && !loading && error && <TableEmpty>全部成交加载失败，请点击「刷新最新」重试</TableEmpty>}

    {data && s && <>
      <div className="cx-metrics cx-history-metrics">
        <HistoryMetric
          name="已配对批次"
          value={`${s.pairedCount} 批 · ${formatDecimal(s.pairedQty, 8)} 股`}
          note={s.unmatchedCount > 0 ? `未配对 ${s.unmatchedCount} 笔` : '双腿等股配对'}
        />
        <HistoryMetric
          name="差价损失"
          value={s.totalSpreadLoss !== null ? `${formatDecimal(s.totalSpreadLoss, 4, { signed: true })} USDT` : '—'}
          tone={costTone(s.totalSpreadLoss)}
          note={s.weightedSpreadBps !== null ? `加权价差 ${formatDecimal(s.weightedSpreadBps, 2, { signed: true })} bp` : '暂无配对'}
        />
        <HistoryMetric
          name={s.pairedCount > 0 ? '配对实收手续费' : '已加载手续费'}
          value={feeValue}
          note={feeNote}
        />
        <HistoryMetric
          name="合计执行成本"
          value={s.totalCostUsdt !== null ? `${formatDecimal(s.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
          tone={costTone(s.totalCostUsdt)}
          note={costNote}
        />
      </div>

      {venue !== 'ALL' && <small className="muted">汇总指标覆盖已加载的全部场所；下方表格按 {VENUE[venue]} 筛选{view === 'pairs' && venue === 'GATE' ? '（Gate 为所有配对的首腿，因此显示全部配对）' : ''}。</small>}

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
          <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交股数</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
          <tbody>{data.trades.map(row => <tr key={row.venue + ':' + row.id}>
            <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}</td><td>{SIDE[row.side]}</td>
            <td>{row.qty}</td><td>{row.price}</td>
            <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
            <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
            <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
          </tr>)}</tbody>
        </table></div>
        : <TableEmpty>当前筛选条件下暂无成交记录</TableEmpty>)}

      {view === 'pairs' && (data.pairs.length > 0
        ? <div className="table-wrap"><table className="data cx-pairs">
          <thead><tr><th>时间</th><th>方向 / 空腿</th><th>股数</th><th>Gate / 空腿均价</th><th>实际价差</th><th>差价损失</th><th>两腿手续费</th><th>合计成本</th></tr></thead>
          <tbody>{data.pairs.map(p => {
            const sTone = spreadTone(p.spreadBps);
            const lTone = costTone(p.spreadLoss);
            const cTone = costTone(p.totalCostUsdt);
            return <tr key={p.id}>
              <td>{stamp(p.at)}</td>
              <td>{p.action === 'open' ? '开仓' : '平仓'} · {VENUE[p.shortVenue]}{p.mode && <small className="cx-cell-note">{historyModeLabel(p)}</small>}</td>
              <td>{p.qty}</td>
              <td>{formatDecimal(p.gatePrice, 6)} / {formatDecimal(p.shortPrice, 6)}</td>
              <td className={sTone && 'cx-' + sTone}>{formatDecimal(p.spreadBps, 2, { signed: true })} bp</td>
              <td className={lTone && 'cx-' + lTone}>{formatDecimal(p.spreadLoss, 4, { signed: true })} USDT</td>
              <td>{formatFeeSummary(p.fee)}</td>
              <td className={cTone && 'cx-' + cTone}>
                {p.totalCostUsdt !== null ? `${formatDecimal(p.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
                {p.costUnavailableReason ? <small className="cx-cell-note">{costUnavailableText(p.costUnavailableReason)}</small> : null}
              </td>
            </tr>;
          })}</tbody>
        </table></div>
        : <TableEmpty>当前筛选条件下暂无双腿配对记录</TableEmpty>)}

      {view === 'unmatched' && (data.unmatched.length > 0
        ? <div className="table-wrap"><table className="data cx-unmatched">
          <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>股数</th><th>均价</th><th>手续费</th><th>原因</th><th>订单号 / 原号</th></tr></thead>
          <tbody>{data.unmatched.map(u => <tr key={u.key}>
            <td>{stamp(u.at)}</td><td>{VENUE[u.venue]}</td><td>{SIDE[u.side]}{u.reduceOnly ? ' · 只减' : ''}</td>
            <td>{u.qty}</td><td>{formatDecimal(u.vwap, 6)}</td>
            <td>{formatFeeSummary(u.fee)}</td>
            <td>{unmatchedReasonText(u.reason)}</td>
            <td>{u.orderId ? (u.text ? `${u.orderId} / ${u.text}` : u.orderId) : (u.text ?? '—')}</td>
          </tr>)}</tbody>
        </table></div>
        : <TableEmpty>当前筛选条件下暂无未配对单腿</TableEmpty>)}

      <div className="cx-pagination" role="navigation" aria-label="全部成交分页">
        <small className="muted">共 {data.totalItems} 条 · 第 {data.page} / {data.totalPages} 页</small>
        <div className="toolbar">
          <button type="button" className="button secondary" disabled={loading || data.page <= 1} onClick={() => goPage(1)}>首页</button>
          <button type="button" className="button secondary" disabled={loading || data.page <= 1} onClick={() => goPage(data.page - 1)}>上一页</button>
          <button type="button" className="button secondary" disabled={loading || data.page >= data.totalPages} onClick={() => goPage(data.page + 1)}>下一页</button>
          <button type="button" className="button secondary" disabled={loading || data.page >= data.totalPages} onClick={() => goPage(data.totalPages)}>末页</button>
        </div>
      </div>

      <small className="muted">按 Gate / Binance / OKX 分流分页拉取，每批每条流最多 5 页，单流上限 50 页、单类上限 10,000 条。不含资金费率与股息，不替代成交核对或订单查无判断。</small>
    </>}
  </div>;
}
