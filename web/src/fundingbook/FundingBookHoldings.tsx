// 资金费组合页「总览」的真实持仓对照（docs/fundingbook.md 第 12 节）：资产账本的只读持仓快照与本模块的规划目标、模拟盘并列。
// 真实与模拟分列并各自标明来源；读取不完整、过期或对不上的数量显示「未知」，权益、保证金与合约规格未接入同样显示「未知」。
import { Callout, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { Badge } from '../varlighter/parts.tsx';
import type { HoldingRow, HoldingsView } from '../../../src/fundingbook/holdings.ts';
import type { StateView } from '../../../src/fundingbook/views.ts';
import { FUNDINGBOOK_BASE, completenessLabel, knownQuantity, parseHoldings, quantity, sourceTime, stamp } from './fundingbook-form.ts';

const HOLDINGS_PATH = `${FUNDINGBOOK_BASE}/holdings`;

export function FundingBookHoldings({ view, onExpired }: { view: StateView; onExpired: () => void }) {
  const live = useLiveResource<HoldingsView>(HOLDINGS_PATH, { intervalMs: 15_000, timeoutMs: 10_000, parse: parseHoldings, onExpired });
  const data = live.data;
  const venueName = (id: string | null) => id === null ? '—' : view.venues.find(venue => venue.id === id)?.name ?? id;
  return <section className="panel" aria-label="真实持仓对照">
    <div className="panel-heading"><h2>真实持仓对照</h2><span className="muted">只读快照与规划并列 · 不进求解、不下单、不划转</span></div>
    <div className="vl-toolbar fb-sources">
      <Badge tone="info">真实账户 · 只读快照</Badge>
      <Badge>规划目标 · 模拟{data?.plan.roundId ? ` · 第 ${data.plan.roundId} 轮 ${stamp(data.plan.at)}` : ''}</Badge>
      <Badge>模拟盘 · 模拟</Badge>
    </div>
    {live.error ? <p className="vl-note err" role="status">读取对照失败：{live.error.message}{data ? `（停留在 ${sourceTime(new Date(data.checkedAt).toISOString())}）` : ''}</p> : null}
    {!data ? <TableEmpty>{live.error ? '读不到真实持仓对照' : '读取中…'}</TableEmpty> : <>
      {!data.real.available ? <Callout tone="warning">{data.real.error ?? '真实持仓不可用'}。下表的真实持仓一律为未知，不按空仓处理。</Callout> : null}
      {data.plan.note ? <p className="vl-note">规划目标未知：{data.plan.note}</p> : null}
      {data.real.accounts.some(account => account.completeness !== 'unconfigured') ? <div className="vl-table"><table>
        <thead><tr><th>真实账户</th><th>完整性</th><th>数据时刻</th><th className="num">权益</th><th className="num">可用保证金</th><th className="num">维持保证金</th></tr></thead>
        <tbody>{data.real.accounts.filter(account => account.completeness !== 'unconfigured').map(account => {
          const state = completenessLabel(account.completeness);
          return <tr key={account.key}>
            <td><span className="vl-symbol">{account.exchangeName}</span><small>{account.accountName} · {account.venue ? `对应 ${venueName(account.venue)}` : '不对应资金费组合场所'}</small></td>
            <td className="wrap"><Badge tone={state.tone}>{state.label}</Badge>{account.scopes.filter(scope => scope.status !== 'unsupported' && scope.status !== 'live').map(scope => <small key={scope.id}>{scope.label}：{scope.stale ? '已过期' : scope.status === 'error' ? '读取失败' : '读取中'}</small>)}</td>
            <td>{sourceTime(account.oldestAt)}{account.newestAt && account.newestAt !== account.oldestAt ? <small>最新 {sourceTime(account.newestAt)}</small> : null}</td>
            <td className="num vl-dim">未知</td><td className="num vl-dim">未知</td><td className="num vl-dim">未知</td>
          </tr>;
        })}</tbody></table></div> : data.real.available ? <TableEmpty>资产账本没有连接任何交易所账户</TableEmpty> : null}
      <div className="vl-table"><table>
        <thead><tr><th>场所 · 标的</th><th>真实持仓（只读）</th><th>规划目标（模拟）</th><th>模拟盘（模拟）</th><th className="num">差额（目标 − 真实）</th></tr></thead>
        <tbody>{data.rows.map(row => <tr key={`${row.venue}|${row.base}`}>
          <td><span className="vl-symbol">{row.base}</span><small>{venueName(row.venue)}</small></td>
          <td className="wrap"><RealCells row={row} /></td>
          <td className="wrap">{row.targets.length ? row.targets.map(cell => <span key={cell.account} className="fb-cell">{cell.account}：<span className="num">{knownQuantity(cell.qty)}</span></span>) : <span className="vl-dim">规划里没有这个场所的账户</span>}{row.targetNote ? <small>{row.targetNote}</small> : null}</td>
          <td className="wrap">{row.paper.length ? row.paper.map(cell => <span key={cell.account} className="fb-cell">{cell.account}：<span className="num">{knownQuantity(cell.qty)}</span></span>) : <span className="vl-dim">还没有模拟盘</span>}</td>
          <td className="num">{row.pairing ? knownQuantity(row.pairing.diff) : '—'}{row.pairing ? <small>{row.pairing.planAccount} ↔ {row.pairing.realAccount}{row.pairing.basis === 'inferred' ? ' · 按场所唯一账户推定配对，未显式绑定；真实账户可能含其他策略仓位' : ''}</small> : row.pairingNote ? <small>未绑定账户</small> : null}</td>
        </tr>)}</tbody></table></div>
      {data.unmatched.length ? <>
        <div className="fb-group">未匹配的真实持仓（Binance、Bybit、OKX 中对不上的合约，不参与对照）</div>
        <div className="vl-table"><table>
          <thead><tr><th>账户</th><th>合约</th><th className="num">数量</th><th>原因</th></tr></thead>
          <tbody>{data.unmatched.map((item, index) => <tr key={`${item.accountKey}|${item.scope}|${item.instrumentId}|${item.side}|${index}`}>
            <td>{item.exchange}<small>{item.accountName} · {item.scope}</small></td>
            <td>{item.symbol}{item.base ? <small>疑似 {item.base}</small> : null}</td>
            <td className="num">{item.side === 'long' ? '多' : '空'} {item.quantity}<small>{item.quantityUnit}</small></td>
            <td className="wrap">{item.reason}</td>
          </tr>)}</tbody></table></div>
      </> : null}
      <p className="vl-note">仅完整读到 USDT 永续空仓才显示 0。读取不全、合约不符或快照超过 {Math.round(data.real.staleAfterMs / 1000)} 秒均显示「未知」。差额可能含其他策略持仓，未计合约规格，不能直接下单。</p>
      <details className="vl-help">
        <summary>账户配对与数据来源</summary>
        <p>只读资产账本中的 Binance、Bybit、OKX，按交易所、账户和标的分列。仅当同一交易所各有一个真实账户和规划账户时，才推定配对并比较数量。</p>
        <p>规划与模拟盘不读真实账户。本轮未规划的标的、尚未接入的权益、保证金和合约规格均显示「未知」。</p>
      </details>
    </>}
  </section>;
}

function RealCells({ row }: { row: HoldingRow }) {
  if (row.realNote) return <span className="vl-dim">未知 · {row.realNote}</span>;
  return <>{row.real.map(cell => {
    const state = completenessLabel(cell.completeness);
    return <span key={cell.accountKey} className="fb-cell">{cell.accountName}：<span className="num">{knownQuantity(cell.qty)}</span>
      {cell.completeness !== 'complete' ? <Badge tone={state.tone}>{state.label}</Badge> : null}
      {cell.reason ? <small>{cell.reason}</small> : cell.positions.length ? <small>{cell.positions.map(item => `${item.symbol} ${item.side === 'long' ? '多' : '空'} ${item.baseQty === null ? item.quantity : quantity(Math.abs(item.baseQty))}`).join('；')} · {sourceTime(cell.oldestAt)}</small> : <small>{sourceTime(cell.oldestAt)}</small>}
    </span>;
  })}</>;
}
