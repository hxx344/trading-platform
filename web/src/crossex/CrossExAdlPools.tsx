import type { AdlPool, AdlPoolsView } from '../../../src/crossex/types.ts';
import { parseSymbolInfo } from '../../../src/crossex/pair.ts';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { VENUE } from './crossex-form.ts';
import { compactUsd, percent, poolGroupingText, poolSummary, poolSymbols } from './adl-pools-form.ts';

function PoolCard({ pool }: { pool: AdlPool }) {
  const info = parseSymbolInfo(pool.symbol);
  const title = info ? VENUE[info.venue] + ' ' + info.base + '/' + info.quote : pool.symbol;
  if (!pool.supported) {
    return <div className="cx-pool"><div className="cx-pool-head"><b>{title}</b><span className="muted">该场所未接入池子容量</span></div></div>;
  }
  const { balance, group, rating, drawdown } = pool;
  const view = poolSummary(pool);
  const grouping = poolGroupingText(pool);
  return <div className="cx-pool">
    <div className="cx-pool-head">
      <b>{title}</b>
      {balance ? <span>池子容量 <strong>{compactUsd(balance.amount)} {balance.currency}</strong></span>
        : <span className="cx-warn">池子容量读取失败</span>}
    </div>
    <dl className="cx-pool-facts">
      {group && <>
        <div><dt>同池持仓（{group.count} 个合约）</dt><dd>{compactUsd(group.notional)} USD</dd></div>
        <div><dt>容量 / 同池持仓</dt><dd>{percent(view.coverage)}</dd></div>
      </>}
      <div><dt>本合约持仓</dt><dd>{pool.contractNotional === null ? '—' : compactUsd(pool.contractNotional) + ' USD'}{view.share !== null && ' · 占池 ' + percent(view.share)}</dd></div>
      {view.weekChange !== null && <div><dt>容量近 7 日</dt><dd>{percent(view.weekChange, true)}</dd></div>}
      {pool.sharedBy !== undefined && <div><dt>共用合约</dt><dd>{pool.sharedBy} 个</dd></div>}
      {rating && <div><dt>交易所 ADL 评级</dt><dd>{view.rating}</dd></div>}
      {drawdown && <div><dt>8 小时回撤 / 触发线</dt><dd>{percent(drawdown.ratio)} / {percent(drawdown.trigger)}</dd></div>}
    </dl>
    {pool.contracts && pool.contracts.length > 0 && <div className="table-wrap">
      <table className="data cx-pool-table">
        <thead><tr><th>合约</th><th>单边持仓</th><th>24h 涨跌</th><th>24h 爆仓 多/空</th><th>1% 深度 买/卖</th></tr></thead>
        <tbody>{pool.contracts.map(c => <tr key={c.contract}>
          <td>{c.contract.replace(/_USDT$/, '')}</td>
          <td>{compactUsd(c.notional)}</td>
          <td>{c.change24h === null ? '—' : percent(c.change24h / 100, true)}</td>
          <td>{c.liquidated24h ? compactUsd(c.liquidated24h.long) + ' / ' + compactUsd(c.liquidated24h.short) : '—'}</td>
          <td>{c.depth1pct ? (c.depth1pct.capped ? '≥ ' : '') + compactUsd(c.depth1pct.bid) + ' / ' + compactUsd(c.depth1pct.ask) : '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    <small className="muted">
      {balance?.at ? <span className={balance.stale ? 'cx-warn' : undefined}>容量时间 {stamp(balance.at)}{balance.stale ? '（未按日更新）' : ''}</span> : null}
      {grouping && <span className={grouping.warn ? 'cx-warn' : undefined}>{grouping.text}</span>}
    </small>
  </div>;
}

export function CrossExAdlPools({ held, pair, onExpired }: { held: string[]; pair: string[]; onExpired: () => void }) {
  const { shown: symbols, total } = poolSymbols(held, pair);
  const path = '/api/crossex/adl-pools?' + new URLSearchParams({ symbols: symbols.join(',') });
  const { data, error } = useLiveResource<AdlPoolsView>(path, { onExpired, intervalMs: 60_000, timeoutMs: 25_000 });
  if (data && !data.pools.length) return null;
  return <section className="cx-pools" aria-label="ADL 池子容量">
    <div className="cx-pool-title">
      <strong>ADL 池子容量</strong>
      <small className={error ? 'cx-warn' : 'muted'}>{error
        ? data ? '更新失败，显示 ' + stamp(data.at) + ' 的结果' : '读取失败，将自动重试'
        : data ? '读取 ' + stamp(data.at) : '正在读取'}</small>
    </div>
    {data && <>
      <div className="cx-pool-grid">{data.pools.map(pool => <PoolCard key={pool.symbol} pool={pool} />)}</div>
      <small className="muted">{total > symbols.length && '共持有 ' + total + ' 个合约，此处优先当前组合，只显示 ' + symbols.length + ' 个。'}保险基金难以承接强平亏损时才会触发 ADL。容量越小、同池持仓越大，缓冲越薄。交易所未公布全部触发阈值，此处只作参考，不影响下单和 ADL 自动只减。</small>
    </>}
  </section>;
}
