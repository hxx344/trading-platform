import { useListFilters } from '../shared/use-list-filters.ts';
import { CrossExHistoryPairs } from './CrossExHistoryPairs.tsx';
import { lazy, Suspense, useMemo } from 'react';
import { analyzeCrossExHistory } from '../../../src/crossex/history.ts';
import { isMakerMode, type State } from '../../../src/crossex/types.ts';
import { canReadOpeningHistory } from '../../../src/crossex/pair.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { CrossExHistorySummary, recentHistoryLimitText } from './CrossExHistorySummary.tsx';
import { OrderRows, TradeRows } from './CrossExOrderRows.tsx';

const CrossExAllTrades = lazy(() => import('./CrossExAllTrades.tsx').then(m => ({ default: m.CrossExAllTrades })));

export function CrossExHistoryBody({ state, onExpired }: { state: State; onExpired: () => void }) {
  const [{ tab }, changeHistory] = useListFilters('crossex.history', { tab: ['open', 'orders', 'trades', 'all'] });
  const labels = { open: '当前挂单', orders: '近期委托', trades: '近期成交', all: '全部成交' };
  const unloaded = state.historyLoaded === false;
  const hasCachedHistory = Boolean(state.historyError && (state.orders.length || state.trades.length));
  const canAnalyze = !unloaded || hasCachedHistory;
  const analysis = useMemo(
    () => canAnalyze
      ? analyzeCrossExHistory(state.orders, state.trades, {
          repairBatches: state.historyRepairBatches,
          ordersTruncated: state.ordersTruncated,
          tradesTruncated: state.tradesTruncated,
          openOrders: state.account?.openOrders,
          makerJob: isMakerMode(state.job?.plan.mode),
        })
      : null,
    [canAnalyze, state.orders, state.trades, state.historyRepairBatches, state.ordersTruncated, state.tradesTruncated, state.account?.openOrders, state.job?.plan.mode],
  );
  const hasTradeView = Boolean(state.trades.length || analysis?.pairs.length || analysis?.unmatched.length);
  const rowsEmpty = tab === 'orders' ? !state.orders.length : !hasTradeView;
  const s = analysis?.summary;
  const limitText = s && recentHistoryLimitText(s);
  const showAll = () => changeHistory({ tab: 'all' });

  return <div className="panel-body">
    <div className="cx-seg cx-seg-wrap">{(['open', 'orders', 'trades', 'all'] as const).map(key =>
      <button key={key} type="button" aria-pressed={tab === key} onClick={() => changeHistory({ tab: key })}>{labels[key]}</button>)}</div>
    {tab === 'trades' && state.job && canReadOpeningHistory(state.job) && <div className="cx-line">
      <span>近期成交仅展示账户最近 100 条。本次开仓会按原单自动补查。</span>
      <button type="button" className="button secondary" onClick={() => {
        const section = document.querySelector<HTMLElement>('.cx-opening-history');
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: 'center' });
      }}>查看本次开仓成本</button>
    </div>}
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
                {state.trades.length > 0 && <TradeRows rows={state.trades} />}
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
