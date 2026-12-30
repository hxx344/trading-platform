import { clock } from '../labels.ts';
import { useDeskJump } from './desk-navigation.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { CrossExHistoryPairs } from './CrossExHistoryPairs.tsx';
import { lazy, Suspense, useMemo } from 'react';
import { analyzeCrossExHistory } from '../../../src/crossex/history.ts';
import { isMakerMode, type State } from '../../../src/crossex/types.ts';
import { canReadOpeningHistory } from '../../../src/crossex/pair.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { CrossExHistorySummary, recentHistoryLimitText } from './CrossExHistorySummary.tsx';
import { HistoryMetric, OrderRows, TradeRows } from './CrossExOrderRows.tsx';
import { formatDecimal } from './crossex-form.ts';

const CrossExAllTrades = lazy(() => import('./CrossExAllTrades.tsx').then(m => ({ default: m.CrossExAllTrades })));

function HedgeSummary({ quality: q }: { quality: NonNullable<State['hedgeQuality']> }) {
  if (!q.batches) return <small className="muted">本机暂无当前账户的通用双腿对冲样本。</small>;
  const rate = (count: number) => formatDecimal(100 * count / q.batches, 1) + '%';
  const bps = (v: string | null) => v === null ? '—' : formatDecimal(v, 2, { signed: true }) + ' bp';
  return <section aria-label="对冲执行质量" className="cx-history-trades">
    <div className="cx-line cx-subhead"><b>通用双腿对冲</b>
      <span>本账户 · {q.limited ? '最近' : '共'} {q.batches} 批</span></div>
    <div className="cx-metrics cx-history-metrics">
      <HistoryMetric name="首单成功率" value={rate(q.firstFilled)} note={q.firstFilled + ' 批首单足量'} />
      <HistoryMetric name="累计成功率" value={rate(q.filled)} note={'含后续补齐 ' + (q.filled - q.firstFilled) + ' 批'} />
      <HistoryMetric name="平均对冲滑点" value={bps(q.meanBps)} note={q.priced ? q.priced + ' 批有价格基准' : '缺少成交或参考价'} />
      <HistoryMetric name="最大对冲滑点" value={bps(q.worstBps)} note="正值为损耗，负值为改善" />
    </div>
    <details className="cx-notes">
      <summary>统计口径 · 未足量或待核 {q.batches - q.filled} 批</summary>
      <p>含回退 {q.rollback} 批、缺少对冲单或记录待核 {q.unverified} 批。只取当前绑定后本机连续记录中首腿有成交的最近 100 批。</p>
      <p>以每批首张已入账的对冲委托量为目标，后续同批补齐计入累计成功率。手动平衡和只减回退不算补齐，实际仓位以持仓核对为准。</p>
      <p>买入用发单时的卖一价，卖出用买一价，与实际成交均价比较。同批分片按参考成交额加权，价格完整的批次等权统计。</p>
    </details>
  </section>;
}

type HistoryTab = 'open' | 'orders' | 'trades' | 'all';
export function CrossExHistoryBody({ state, onExpired, selected, onSelect }: {
  state: State; onExpired: () => void; selected?: HistoryTab; onSelect?: (tab: HistoryTab) => void;
}) {
  const jump = useDeskJump();
  const [{ tab: last }, changeHistory] = useListFilters('crossex.history', { tab: ['open', 'orders', 'trades', 'all'] });
  const tab = selected ?? last;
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
  const showAll = () => onSelect ? onSelect('all') : changeHistory({ tab: 'all' });

  return <div className="panel-body">
    {!selected && <div className="cx-seg cx-seg-wrap">{(['open', 'orders', 'trades', 'all'] as const).map(key =>
      <button key={key} type="button" aria-pressed={tab === key} onClick={() => changeHistory({ tab: key })}>{labels[key]}</button>)}</div>}
    {tab === 'trades' && state.configured && state.historyLoaded && !state.historyError &&
      (state.hedgeQuality ? <HedgeSummary quality={state.hedgeQuality} />
        : <small className="muted">账户或本地账本归属待核，暂不统计对冲成功率。</small>)}
    {tab === 'trades' && state.job && canReadOpeningHistory(state.job) && <div className="cx-line">
      <span>近期成交仅展示账户最近 100 条。本次开仓会按原单自动补查。</span>
      <button type="button" className="button secondary" onClick={() => jump('.cx-opening-history')}>查看本次开仓成本</button>
    </div>}
    {tab === 'all' ? (
      <LazyBoundary what="全部成交分页" className="panel-note err">
        <Suspense fallback={<TableEmpty>正在加载全部成交明细…</TableEmpty>}>
          <CrossExAllTrades key={`${state.sessionScope}:${state.bindingVersion}`} bindingVersion={state.bindingVersion} onExpired={onExpired} />
        </Suspense>
      </LazyBoundary>
    ) : <>
      {state.historyError && <Callout tone="error">{state.historyError}</Callout>}
      {tab === 'open' ? state.account ? <>
        <small>{state.portfolio ? '本组视图 · 已排除其他组合已核实挂单 · ' : ''}账户快照 {clock(state.account.at)}</small>
        <OrderRows rows={state.account.openOrders} />
      </> : <TableEmpty>挂单快照待刷新</TableEmpty>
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
                <small className="muted">最近 100 条委托与成交，不含资金费和股息。更早记录见「全部成交」。</small>
                <details className="cx-notes">
                  <summary>配对成本怎么算</summary>
                  <p>普通 Maker、RPI 和关联对冲按原号汇总。只计已结清且双腿等量的完整批次。</p>
                  <p>差价损失 = 买入金额 − 卖出金额。实际价差 =（卖出金额 − 买入金额）÷ 买入金额。</p>
                  <p>手续费为正表示扣费，为负表示返佣。缺费或币种非 USDT 时不折算合计成本。</p>
                </details>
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
