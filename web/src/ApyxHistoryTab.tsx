// Apyx「成交记录」页签（#/apyx/history，docs/apyx.md 第 6 节）：复合游标分页与 Binance STRC 对冲明细。
import { useListFilters } from './shared/use-list-filters.ts';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { ApyxHedgeRecord, ApyxPositionRecord } from '../../src/apyx/exec-types.ts';
import { APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { pageCursor, type PageCursor } from '../../src/contracts.ts';
import { api, ApiError } from './api.ts';
import { fmtDateTime } from './apyx-form.ts';
import { APYX_EXEC_BASE, formatRawToken, shortHex } from './apyx-exec-form.ts';
import { StatePanel, TableEmpty } from './StateViews.tsx';

type HistoryItem = ApyxPositionRecord & { hedges: ApyxHedgeRecord[] };
interface HistoryReply {
  items: HistoryItem[];
  nextCursor: PageCursor | null;
}

export function ApyxHistoryTab({ onExpired }: { onExpired: () => void }) {
  const [{ mode }, changeHistory] = useListFilters('apyx.history', { mode: ['all', 'live', 'observe'] });
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<PageCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  const loadPage = useCallback(async (cursor: PageCursor | null, append: boolean) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const seq = ++reqSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ mode, limit: '25' });
      if (cursor) qs.set('before', pageCursor(cursor.at, cursor.id));
      const res = await api<HistoryReply>(`${APYX_EXEC_BASE}/history?${qs}`, {
        timeoutMs: 12_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
      setItems(prev => (append ? [...prev, ...res.items] : res.items));
      setNextCursor(res.nextCursor);
    } catch (err) {
      if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setError(err instanceof Error ? err.message : '读取成交记录失败');
    } finally {
      if (!ctrl.signal.aborted && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [mode, onExpired]);

  useEffect(() => {
    setItems([]);
    setNextCursor(null);
    setExpanded({});
    void loadPage(null, false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadPage]);

  return <div className="apyx-body">
    <section className="apyx-card" aria-label="已结清成交与对冲历史">
      <div className="apyx-card-head">
        <h3>已平仓记录</h3>
        <div className="apyx-tabs" role="tablist" aria-label="历史模式筛选">
          {(['all', 'live', 'observe'] as const).map(m => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={`apyx-seg-btn${mode === m ? ' active' : ''}`}
              onClick={() => changeHistory({ mode: m })}
            >
              {m === 'all' ? '全部' : m === 'live' ? '实盘' : '观察'}
            </button>
          ))}
        </div>
      </div>

      {error ? <StatePanel kind="error" title="无法读取成交历史" detail={error}>
        <button type="button" className="button secondary" onClick={() => void loadPage(null, false)}>重试</button>
      </StatePanel> : (
        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>平仓时间 / 编号</th>
                <th>模式 / 通道</th>
                <th className="num">买入标的</th>
                <th className="num">入场 / 退出价</th>
                <th className="num">STRC 空单量</th>
                <th className="num">开空 / 平空均价</th>
                <th className="num">净盈亏 (USD)</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>{loading ? '正在加载成交记录…' : '暂无已平仓记录'}</TableEmpty></td></tr>
              ) : items.map(item => {
                const open = Boolean(expanded[item.id]);
                const pnl = item.realizedPnlUsd;
                return <Fragment key={item.id}>
                  <tr>
                    <td>
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        aria-expanded={open}
                        onClick={() => setExpanded(prev => ({ ...prev, [item.id]: !open }))}
                      >
                        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}{' '}
                        <span className="apyx-mono">{item.id.slice(0, 8)}</span>
                      </button>
                      <small className="apyx-cell-sub">{fmtDateTime(item.closedAt)}</small>
                    </td>
                    <td>
                      <span className={`apyx-pill ${item.mode === 'live' ? 'err' : 'info'}`}>{item.mode === 'live' ? '实盘' : '观察'}</span>{' '}
                      <span className={`apyx-pill ${item.venue === 'kyber' ? 'warn' : 'muted'}`}>{item.venue === 'kyber' ? 'Kyber' : 'CoW'}</span>
                      <small className="apyx-cell-sub">
                        {item.walletMode === 'vault'
                          ? `金库 ${shortHex(item.vaultAddress ?? item.tradingAddress, 6, 4)}`
                          : 'EOA'}
                      </small>
                    </td>
                    <td className="num">
                      {formatRawToken(item.apxQtyRaw, APYX_DECIMALS.apxUsd, 2)} {item.baseAsset ?? 'apxUSD'}
                    </td>
                    <td className="num">${item.entryAvgPriceUsd.toFixed(4)} → {item.exitAvgPriceUsd !== null ? `$${item.exitAvgPriceUsd.toFixed(4)}` : '—'}</td>
                    <td className="num">{item.hedgedStrcQty}</td>
                    <td className="num">{item.hedgeAvgPrice ?? '—'} → {item.unwindAvgPrice ?? '—'}</td>
                    <td className={`num${pnl !== null && pnl > 0 ? ' apyx-num-ok' : pnl !== null && pnl < 0 ? ' apyx-num-err' : ''}`}>
                      {pnl !== null ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : '—'}
                    </td>
                  </tr>
                  {open ? (
                    <tr>
                      <td colSpan={7}>
                        <div className="apyx-subcard">
                          <div className="apyx-subcard-head">
                            <h3>对冲明细（手续费约 ${item.hedgeFeeUsd.toFixed(4)}）</h3>
                            {item.attentionReason ? <span className="apyx-pill warn">{item.attentionReason}</span> : null}
                          </div>
                          {item.hedges.length === 0 ? <p className="apyx-ref-foot">无对冲委托</p> : (
                            <ul className="apyx-list">
                              {item.hedges.map(h => (
                                <li key={h.clientOrderId} className="apyx-mono">
                                  [{h.role === 'hedge' ? '开空' : '平空'}] 成交 {h.filledQty} / {h.qty} @ ${h.avgPrice ?? '—'} · {h.status} · {h.clientOrderId}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>;
              })}
            </tbody>
          </table>
        </div>
      )}

      {nextCursor ? (
        <div className="apyx-btn-row">
          <button type="button" className="button secondary" disabled={loading} onClick={() => void loadPage(nextCursor, true)}>
            {loading ? '加载中…' : '加载更多'}
          </button>
        </div>
      ) : null}
    </section>
  </div>;
}
