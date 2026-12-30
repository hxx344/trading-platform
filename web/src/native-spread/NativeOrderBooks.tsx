import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { SpreadVenue } from '../SpreadDesk.tsx';
import { useListFilters } from '../shared/use-list-filters.ts';
import { NativeSpreadChart } from './NativeSpreadChart.tsx';
import { bookIssue, nativeQuoteStale } from './native-book.ts';
import '../crossex/order-ladder.css';

const levels = [3, 1, 5] as const;

export function NativeOrderBooks({ data, now, stale }: { data: NativeSpreadDetails; now: number; stale: boolean }) {
  const [{ depth }, setDepth] = useListFilters('native.books', { depth: levels });
  function book(leg: NativeLegDetail) {
    const long = leg.side === 'long', label = long ? '多' : '空';
    const olp = leg.depthKind === 'olp_tiers';
    const issue = stale ? '等待盘口刷新' : !olp ? bookIssue(leg, now) : nativeQuoteStale(leg, now) ? '询价已过期' : '';
    const max = issue || olp ? 1 : Math.max(...[leg.topAsks, leg.topBids].flatMap(rows =>
      rows.slice(0, depth).map(row => Number(row.quantity))));
    function rows(side: 'asks' | 'bids') {
      const ask = side === 'asks';
      return Array.from({ length: depth }, (_, i) => {
        const index = ask ? depth - 1 - i : i;
        const row = ask ? leg.topAsks[index] : leg.topBids[index];
        return <tr key={index} data-side={side}>
          <th scope="row">{ask ? '卖' : '买'}{index + 1}</th>
          <td>{row?.price ?? '—'}</td>
          <td>{row ? <><progress aria-hidden="true" max={max} value={Number(row.quantity)} /><span>{row.quantity}</span></> : '—'}</td>
        </tr>;
      });
    }
    return <section className="cxl-book" data-leg={long ? 'A' : 'B'} aria-label={leg.venueName + ' ' + data.base + ' ' + label}>
      <header>
        <span className="cxl-title"><SpreadVenue venue={leg.venue} name={leg.venueName} />{leg.venueName}
          <b data-side={leg.side}>{label}</b></span>
        {!olp && (long || data.long.depthKind === 'olp_tiers') && <select aria-label="双腿订单簿档位" value={depth}
          onChange={event => setDepth({ depth: Number(event.target.value) as typeof depth })}>
          {levels.map(n => <option key={n} value={n}>{n} 档</option>)}
        </select>}
      </header>
      <div className="cxl-meta"><span>{olp ? 'OLP 询价' : '普通盘'}</span><span>{data.base} · {leg.settleAsset} 结算</span></div>
      {issue ? <div className="cxw-empty">{issue}</div> : olp ? <div className="cxw-empty">
        <strong>{leg.indicative ? '认证询价' : '公开分档'}</strong>
        <span>{leg.indicative ? leg.indicative.qty + ' ' + data.base : '非订单簿'}</span>
        <small>详见盘口深度</small>
      </div>
        : <table aria-label={leg.venueName + ' ' + data.base + ' ' + label + '普通盘订单簿'}>
          <thead><tr><th>档位</th><th>价格</th><th>数量</th></tr></thead>
          <tbody>{rows('asks')}
            <tr className="cxl-gap"><td colSpan={3}>买卖价差 <b>{leg.bidAskDiff ?? '—'}</b></td></tr>
            {rows('bids')}
          </tbody>
        </table>}
    </section>;
  }
  return <div className="ns-stage"><div className="cxh-frame">
    {book(data.long)}
    <div className="cxh-plot"><NativeSpreadChart /></div>
    {book(data.short)}
  </div></div>;
}
