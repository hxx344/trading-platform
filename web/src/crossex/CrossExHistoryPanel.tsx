import { lazy, Suspense, useMemo, useState } from 'react';
import { analyzeCrossExHistory } from '../../../src/crossex/history.ts';
import { isMakerMode, type State } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, TableEmpty } from '../StateViews.tsx';
import {
  costTone, costUnavailableText, formatDecimal, formatFee, formatFeeSummary,
  historyModeLabel, spreadTone, VENUE,
} from './crossex-form.ts';
import { HistoryMetric, OrderRows } from './CrossExOrderRows.tsx';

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
  const truncatedList = s ? [s.ordersTruncated && '历史委托', s.tradesTruncated && '逐笔成交'].filter(Boolean).join('、') : '';
  const feeValue = s ? (s.pairedCount > 0 ? formatFeeSummary(s.pairedFees) : formatFeeSummary(s.allFees)) : '—';
  const feeNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '两腿实收合计')
    : s && s.unmatchedCount > 0 ? '未配对单腿合计' : null;
  const costNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '差价损失 + 配对手续费')
    : null;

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
              {state.ordersTruncated && <Callout tone="warning">
                历史委托已达单页 100 条上限，更早的 KORU 委托可能被截断或已被其他合约记录挤出当前窗口。
              </Callout>}
              <OrderRows rows={state.orders} fees={analysis?.orderFees} />
            </div>
              : hasTradeView && analysis && s ? <div className="cx-history-trades">
                {truncatedList && <Callout tone="warning">
                  {truncatedList}已达单页 100 条上限，更早记录可能被截断，以下仅汇总当前窗口内的完整配对。
                  {s.truncatedBoundaryCount > 0 ? `另有 ${s.truncatedBoundaryCount} 笔位于截断尾部且无委托佐证的逐笔组已排除自动配对。` : ''}
                </Callout>}
                {s.unmatchedCount > 0 && <Callout tone="warning">
                  窗口内有 {s.unmatchedCount} 笔未配对单腿成交（含残腿、未结清或关联记录不全），不计入配对差价损失
                  {Object.keys(s.unmatchedFees.byCoin).length > 0 || s.unmatchedFees.hasUnknownCoin
                    ? `；单腿手续费 ${formatFeeSummary(s.unmatchedFees)}` : ''}。
                </Callout>}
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
                    name={s.pairedCount > 0 ? '配对实收手续费' : '窗口内手续费'}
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
                {analysis.pairs.length > 0 && <>
                  <div className="cx-line cx-subhead">
                    <b>双腿配对明细</b>
                    <span>差价损失 / 成本 / 手续费：正为支出、负为收益或返佣；实际价差正为有利</span>
                  </div>
                  <div className="table-wrap"><table className="data cx-pairs">
                    <thead><tr><th>时间</th><th>方向 / 空腿</th><th>股数</th><th>Gate / 空腿均价</th><th>实际价差</th><th>差价损失</th><th>两腿手续费</th><th>合计成本</th></tr></thead>
                    <tbody>{analysis.pairs.map(p => {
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
                </>}
                <div className="cx-line cx-subhead">
                  <b>逐笔成交明细</b>
                  <span>{state.trades.length ? `共 ${state.trades.length} 笔` : '逐笔未返回，以上按委托记录统计'}</span>
                </div>
                {state.trades.length > 0 && <div className="table-wrap"><table className="data cx-trades">
                  <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交股数</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
                  <tbody>{state.trades.map(row => <tr key={row.venue + row.id}>
                    <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}</td><td>{side[row.side]}</td>
                    <td>{row.qty}</td><td>{row.price}</td>
                    <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
                    <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
                    <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
                  </tr>)}</tbody>
                </table></div>}
                <small className="muted">仅统计最近 100 条委托与成交。普通 Maker、RPI 挂单与关联对冲（Binance 市价 / OKX IOC）按原号汇总，终态或等股数量不全时不配对。差价损失 = 买入金额 − 卖出金额（正为损失、负为收益），实际价差 =（卖出 − 买入）÷ 买入。手续费按交易所原符号统计（正为扣费、负为返佣），缺费或非 USDT 币种不折算计入合计成本，不含资金费率与股息。如需跨页查看全部历史，请切换至「全部成交」标签。</small>
              </div> : state.historyError ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
                : truncatedList ? <div className="cx-history-trades">
                  <Callout tone="warning">
                    {truncatedList}已达单页 100 条上限，当前窗口内未筛出 KORU 成交记录，更早记录可能已被截断。
                  </Callout>
                  <TableEmpty>暂无成交记录</TableEmpty>
                </div> : <TableEmpty>暂无成交记录</TableEmpty>}
    </>}
  </div>;
}
