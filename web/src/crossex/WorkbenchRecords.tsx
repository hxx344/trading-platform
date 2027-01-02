import { lazy, Suspense, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { State } from '../../../src/crossex/types.ts';
import { baseCoinOf, intentSymbol, isLegacyVenue } from '../../../src/crossex/pair.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { TableEmpty } from '../StateViews.tsx';
import { priceLabel } from './trade-trend.ts';
import { clock } from '../labels.ts';
import { formatDecimal, spreadTone, VENUE } from './crossex-form.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { canReadFundingLedger, FundingLedger } from './CrossExInsights.tsx';
import { OrderRows, TradeRows } from './CrossExOrderRows.tsx';
import { VenueMark } from './VenueMark.tsx';
import type { PortfolioItem } from './portfolio-form.ts';
import type { CrossExVM } from './use-crossex.ts';
import { positionMarks, type workbenchPosition } from './workbench-view.ts';

const History = lazy(() => import('./CrossExHistoryPanel.tsx').then(m => ({ default: m.CrossExHistoryBody })));
const tabs = { positions: '双腿持仓', open: '当前挂单', orders: '历史委托', trades: '成交记录', funding: '资金费账单' };
export type RecordTab = keyof typeof tabs | 'all';
type Props = {
  state: State; vm: CrossExVM; single?: string; item?: PortfolioItem; position?: ReturnType<typeof workbenchPosition>;
  tab: RecordTab; select: (tab: RecordTab) => void; onExpired: () => void; onRisk: () => void;
};

function Legs({ position, state, vm, onRisk, single }: Props) {
  const entry = position?.entry;
  const legs = [vm.activePair.legA, vm.activePair.legB];
  const { marks, spreadBps, note } = positionMarks(vm.activePair, state.market, vm.now, vm.unavailable, position);
  const tone = spreadTone(spreadBps);
  return <div className="cxw-positions">
    {!single && entry && <dl className="cxw-position-spreads" aria-label="双腿价差">
      <div title="按空腿开仓均价相对多腿开仓均价计算">
        <dt>开仓价差</dt><dd className={entry.spreadTone}>{entry.spreadText}</dd>
        {entry.available && <small>{entry.costReference ? '成本参考' : '成交加权'}</small>}
      </div>
      <div title="按空腿标记价相对多腿标记价计算">
        <dt>当前价差</dt><dd className={tone && 'cx-' + tone}>
          {spreadBps == null ? '—' : formatDecimal(spreadBps, 2, { signed: true }) + ' bp'}</dd>
        <small>{note}</small>
      </div>
    </dl>}
    {!single && <table aria-label="双腿持仓">
      <thead><tr><th>交易所</th><th>方向</th><th>本组数量</th><th>开仓均价</th><th>标记价</th><th>名义 (USD)</th><th>浮盈 (USD)</th></tr></thead>
      <tbody>{legs.map((leg, i) => {
        const line = position?.legs[i];
        const avg = i ? entry?.avgPriceB : entry?.avgPriceA;
        return <tr key={leg.symbol}>
          <th scope="row"><span className="cxw-exchange"><VenueMark venue={leg.venue} />{VENUE[leg.venue]}</span>
            {line?.shared && <small>共享</small>}</th>
          <td>{leg.side === 'LONG' ? <b className="cx-up">多</b> : <b className="cx-down">空</b>}</td>
          <td>{formatDecimal(line?.qty, 18, { signed: true })} {baseCoinOf(leg.symbol)}
            {vm.portfolioConflict && <small className="cx-warn">
              全户 {formatDecimal(i ? vm.portfolioConflict.qtyB : vm.portfolioConflict.qtyA, 36, { signed: true })} {baseCoinOf(leg.symbol)}
            </small>}</td>
          <td title={entry?.note ?? undefined}>{avg ?? '—'}</td>
          <td title={priceLabel(leg.symbol)}>{formatDecimal(marks[i], 12)}</td>
          <td>{formatDecimal(line?.notional, 2)}</td>
          <td className={Number(line?.pnl) > 0 ? 'cx-up' : Number(line?.pnl) < 0 ? 'cx-down' : ''}>
            {formatDecimal(line?.pnl, 2, { signed: true })}{line?.pnlNote && <small>{line.pnlNote}</small>}</td>
        </tr>;
      })}</tbody>
    </table>}
    <div className="cxw-line"><small>{single ? single + '，请在「风险」中核对持仓' : position?.status ?? '暂无本组持仓记录'}{entry?.note && ' · ' + entry.note}</small>
      <button type="button" className="cxw-link" onClick={onRisk}>持仓详情 <ChevronRight size={14} aria-hidden="true" /></button>
    </div>
  </div>;
}

function ContractRecords({ state, tab, vm }: Props) {
  // 同一合约可由多组共用。只筛交易所与合约，不把账户成交推断为本组独占。
  const { legA, legB } = vm.activePair;
  const matches = (r: State['trades'][number] | State['orders'][number]) =>
    (r.symbol || isLegacyVenue(r.venue)) && [legA, legB].some(leg => leg.venue === r.venue && leg.symbol === intentSymbol(r));
  if (state.historyError) return <TableEmpty>{state.historyError}</TableEmpty>;
  if (state.historyLoaded === false) return <TableEmpty>正在加载最近 100 条记录…</TableEmpty>;
  const trades = tab === 'trades' ? state.trades.filter(matches) : null;
  return <div className="panel-body">
    <small>按两腿合约筛选，包含共享合约的其他组合，无法核实合约的记录仅在账户记录展示。</small>
    {trades ? trades.length ? <TradeRows rows={trades} /> : <TableEmpty>暂无匹配的合约成交</TableEmpty>
      : <OrderRows rows={state.orders.filter(matches)} />}
  </div>;
}

export function WorkbenchRecords(props: Props) {
  const [byContract, setByContract] = useState(false);
  const { vm, state, item, tab, select, onExpired } = props;
  const ready = !vm.switchingPair && !vm.switchingShort;
  const account = !ready || vm.unavailable ? null : currentTaskAccount(state, vm.now);
  const row = item?.row;
  return <section className="cxw-records" aria-label="持仓与记录">
    <nav className="cxw-nav" aria-label="持仓与账单">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
        <button type="button" key={key} aria-pressed={key === tab || (key === 'trades' && tab === 'all')}
          onClick={() => select(key)}>{tabs[key]}{key === 'open' && !!account?.openOrders.length && ' ' + account.openOrders.length}</button>)}
      <small>{tab === 'positions' ? account ? '账户快照 ' + clock(account.at) :
        vm.portfolioConflict ? '未分仓 ' + clock(vm.portfolioConflict.at) : '账户待刷新' : tab === 'funding' ? '本组' : '本地时间'}</small>
    </nav>
    {!ready ? <TableEmpty>核对组合中…</TableEmpty>
      : tab === 'positions' ? <Legs {...props} />
      : tab === 'funding' ? row && canReadFundingLedger(row, state, vm)
        ? <FundingLedger key={row.key} row={row} state={state} onExpired={onExpired} />
        : <TableEmpty>暂无可核实归属的本组账单，请先核对账户和持仓。</TableEmpty>
      : <div className="cx-history">
        {(tab === 'orders' || tab === 'trades') && <small className="cxw-counts">
          {state.portfolio ? '本组视图' : '账户'}当前挂单 {account?.openOrders.length ?? '—'} · {vm.historyChanging ? '账户近期委托 — · 成交 —'
            : state.historyError ? '账户近期委托 — · 成交 — · 历史读取失败'
            : state.historyLoaded === false ? '正在加载近期记录…' : `账户近期委托 ${state.orders.length} · 成交 ${state.trades.length}`}
        </small>}
        <div className="cxw-line"><div className="cxw-scope">
          {tab !== 'all' && tab !== 'open' && <div className="cx-seg" role="group" aria-label="记录范围">
            <button type="button" aria-pressed={byContract} onClick={() => setByContract(true)}>本组合约</button>
            <button type="button" aria-pressed={!byContract} onClick={() => setByContract(false)}>账户记录</button>
          </div>}
          {tab !== 'open' && <small>{tab === 'all' ? '账户成交 · 分页查询' : '跟踪合约 · 账户最近 100 条'}</small>}
        </div>
          {tab !== 'all' && <button type="button" className="cxw-link" onClick={() => select('all')}>全部成交 <ChevronRight size={14} aria-hidden="true" /></button>}
        </div>
        <LazyBoundary what="CrossEx 账户记录" className="panel-note err">
          <Suspense fallback={<TableEmpty>正在读取账户记录…</TableEmpty>}>
            {vm.historyChanging && tab !== 'all' ? <TableEmpty>{vm.accountUpdating ? '正在更新账户与记录…' : '账户与记录待刷新'}</TableEmpty>
              : byContract && tab !== 'all' && tab !== 'open' ? <ContractRecords {...props} />
              : <History state={{ ...state, account }} onExpired={onExpired} selected={tab} onSelect={select} />}
          </Suspense>
        </LazyBoundary>
      </div>}
  </section>;
}
