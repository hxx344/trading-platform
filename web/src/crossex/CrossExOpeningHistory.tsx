import { useCallback, useEffect, useRef, useState } from 'react';
import type { OpeningHistoryPage } from '../../../src/crossex/opening-history.ts';
import type { State } from '../../../src/crossex/types.ts';
import { api } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { CrossExHistorySummary } from './CrossExHistorySummary.tsx';
import { TradeRows } from './CrossExOrderRows.tsx';

const discardOnError = () => true;

export function CrossExOpeningHistory({ state, jobId, onExpired }: {
  state: State; jobId: string; onExpired: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const restart = useRef(false);
  const bindingVersion = state.bindingVersion;
  const path = '/api/crossex/opening-history?' + new URLSearchParams({ jobId, bindingVersion, page: String(page) });
  const read = useCallback(async (signal: AbortSignal) => {
    for (let batch = 0; batch < 100 && !signal.aborted; batch++) {
      const url = path + (restart.current ? '&refresh=1' : '');
      restart.current = false;
      const result = await api<OpeningHistoryPage>(url, { signal, timeoutMs: 24_000 });
      if (result.jobId !== jobId || result.bindingVersion !== bindingVersion) throw new Error('开仓任务或账户已变化');
      if (!result.more) return result;
    }
    throw new Error('成交补查未完成，请稍后重试');
  }, [path, jobId, bindingVersion]);
  const enabled = !!state.account && !state.accountError;
  const { data, error } = useLiveResource<OpeningHistoryPage>(path + '#' + state.sessionScope + ':' + attempt, {
    enabled, intervalMs: null, read, onExpired, clearOnError: discardOnError,
  });
  const retry = useCallback(() => {
    restart.current = true;
    setPage(1);
    setAttempt(n => n + 1);
  }, []);
  // Private history may lag the final fill. Allow one delayed recheck, independent of the state poll.
  useEffect(() => {
    if (attempt || page !== 1 || !data?.retryable) return;
    const timer = setTimeout(retry, 5000);
    return () => clearTimeout(timer);
  }, [attempt, page, data?.retryable, retry]);

  return <section className="cx-history-trades cx-opening-history" aria-label="本次开仓成本" tabIndex={-1}>
    <div className="cx-line cx-subhead">
      <b>本次开仓成本</b>
      {data && <span>逐笔已核对 {data.coveredOrders} / {data.orderCount} 笔委托</span>}
      {data && data.tradeCount > 0 && <button type="button" className="button secondary"
        aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        {expanded ? '收起' : '查看'} {data.tradeCount} 笔成交
      </button>}
    </div>
    {!enabled ? <small className="muted">等待账户恢复后自动补查</small>
      : error || data?.issue ? <Callout tone="info" action={{ label: '重新补查', onClick: retry }}>
        {error?.message ?? data?.issue}。{data?.summary && '以下为暂计结果。'}
      </Callout>
      : !data && <small role="status">{page === 1 ? '正在按本次开仓原单补查双腿成交和手续费…' : '正在读取成交明细…'}</small>}
    {data?.summary && <CrossExHistorySummary scope="opening" summary={data.summary} />}
    {expanded && data && data.trades.length > 0 && <>
      {data.pages > 1 && <div className="cx-line">
        <button type="button" className="button secondary" disabled={data.page <= 1}
          onClick={() => setPage(data.page - 1)}>本次开仓上一页</button>
        <span>第 {data.page} / {data.pages} 页</span>
        <button type="button" className="button secondary" disabled={data.page >= data.pages}
          onClick={() => setPage(data.page + 1)}>本次开仓下一页</button>
      </div>}
      <TradeRows rows={data.trades} />
    </>}
  </section>;
}
