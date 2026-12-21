import { CrossExHistoryPairs } from './CrossExHistoryPairs.tsx';
import { lazy, Suspense, useMemo, useState } from 'react';
import { analyzeCrossExHistory } from '../../../src/crossex/history.ts';
import { isMakerMode, type State } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { formatFee, VENUE } from './crossex-form.ts';
import { CrossExHistorySummary, recentHistoryLimitText } from './CrossExHistorySummary.tsx';
import { OrderRows } from './CrossExOrderRows.tsx';

const CrossExAllTrades = lazy(() => import('./CrossExAllTrades.tsx').then(m => ({ default: m.CrossExAllTrades })));
const side = { BUY: '买', SELL: '卖' };

export function CrossExHistoryBody({ state, onExpired }: { state: State; onExpired: () => void }) {
  const [tab, setTab] = useState<'open' | 'orders' | 'trades' | 'all'>('open');
  const labels = { open: '当前挂单', orders: '近期委托', trades: '近期成交', all: '全部成交' };
  const unloaded = state.historyLoaded === false;
  const hasCachedHistory = Boolean(state.historyError && (state.orders.length || state.trades.length));
  const canAnalyze = !unloaded || hasCachedHistory;
  const analysis = useMemo(
    () => canAnalyze
      ? analyzeCrossExHistory(state.orders, state.trades, {
          ordersTruncated: state.ordersTruncated,
          tradesTruncated: state.tradesTruncated,
          openOrders: state.account?.openOrders,
          makerJob: isMakerMode(state.job?.plan.mode),
        })
      : null,
    [canAnalyze, state.orders, state.trades, state.ordersTruncated, state.tradesTruncated, state.account?.openOrders, state.job?.plan.mode],
  );
  const hasTradeView = Boolean(state.trades.length || analysis?.pairs.length || analysis?.unmatched.length);
  const rowsEmpty = tab === 'orders' ? !state.orders.length : !hasTradeView;
  const s = analysis?.summary;
  const limitText = s && recentHistoryLimitText(s);
  const showAll = () => setTab('all');

  return <div className="panel-body">
    <div className="cx-seg cx-seg-wrap">{(['open', 'orders', 'trades', 'all'] as const).map(key =>
      <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{labels[key]}</button>)}</div>
    {tab === 'all' ? (
      <LazyBoundary what="全部成交分页" className="panel-note err">
        <Suspense fallback={<TableEmpty>正在加载全部成交明细…</TableEmpty>}>
          <CrossExAllTrades key={`${state.sessionScope}:${state.bindingVersion}`} bindingVersion={state.bindingVersion} onExpired={onExpired} />
        </Suspense>
      </LazyBoundary>
    ) : <>
      {state.historyError && <Callout tone="error">{state.historyError}</Callout>}
      {tab === 'open' ? state.account ? <OrderRows rows={state.account.openOrders} /> : <TableEmpty>挂单读取失败</TableEmpty>
        : state.historyError && rowsEmpty ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
          : !state.historyError && unloaded ? <TableEmpty>正在加载最近 100 条委托与成交…</TableEmpty>
            : tab === 'orders' ? <div className="cx-history-trades">
              {state.ordersTruncated && <Callout tone="info">
                近期委托最多显示 100 条，历史记录可能不完整。
              </Callout>}
              <OrderRows rows={state.orders} fees={analysis?.orderFees} />
            </div>
              : hasTradeView && analysis && s ? <div className="cx-history-trades">
                <CrossExHistorySummary scope="recent" summary={s} onShowAll={showAll} />
                {analysis.pairs.length > 0 && <>
                  <div className="cx-line cx-subhead">
                    <b>双腿配对明细</b>
                    <span>差价损失 / 成本 / 手续费：正为支出、负为收益或返佣；实际价差正为有利</span>
                  </div>
                  <CrossExHistoryPairs pairs={analysis.pairs} />
                </>}
                <div className="cx-line cx-subhead">
                  <b>逐笔成交明细</b>
                  <span>{state.trades.length ? `共 ${state.trades.length} 笔` : '逐笔未返回，以上按委托记录统计'}</span>
                </div>
                {state.trades.length > 0 && <div className="table-wrap"><table className="data cx-trades">
                  <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交数量</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
                  <tbody>{state.trades.map(row => <tr key={row.venue + row.id}>
                    <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}{row.symbol && <small className="cx-cell-note">{row.symbol}</small>}</td><td>{side[row.side]}</td>
                    <td>{row.qty}</td><td>{row.price}</td>
                    <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
                    <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
                    <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
                  </tr>)}</tbody>
                </table></div>}
                <small className="muted">仅统计最近 100 条委托与成交。普通 Maker、RPI 挂单与关联对冲按原号汇总，仅将已结清且双腿等量的完整批次计入配对成本。差价损失 = 买入金额 − 卖出金额（正为损失、负为收益），实际价差 =（卖出 − 买入）÷ 买入。手续费按交易所原符号统计（正为扣费、负为返佣），缺费或非 USDT 币种不折算计入合计成本，不含资金费率与股息。如需跨页查看全部历史，请切换至「全部成交」标签。</small>
              </div> : state.historyError ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
                : limitText ? <div className="cx-history-trades">
                  <Callout tone="info" action={{ label: '查看全部成交', onClick: showAll }}>
                    {limitText}当前窗口内未筛出跟踪合约的成交记录。
                  </Callout>
                  <TableEmpty>暂无成交记录</TableEmpty>
                </div> : <TableEmpty>暂无成交记录</TableEmpty>}
    </>}
  </div>;
}
