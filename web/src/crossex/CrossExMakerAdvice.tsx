import { createContext, useContext, useMemo } from 'react';
import { baseCoinOf, formatLegShort } from '../../../src/crossex/pair.ts';
import type { Pricing } from '../../../src/crossex/pricing.ts';
import type { PairConfig, State } from '../../../src/crossex/types.ts';
import { formatDecimal, VENUE, type Draft } from './crossex-form.ts';
import { hedgeBatch, makerAdvice, type MakerBooks } from './maker-advice.ts';

export const MakerBookContext = createContext<MakerBooks | null>(null);

export function MakerAdvice({ pair, draft, pricing, state, now }: {
  pair: PairConfig; draft: Draft; pricing: Pricing | null; state: State; now: number;
}) {
  const books = useContext(MakerBookContext);
  const batch = useMemo(() => hedgeBatch(draft, state, pricing, now), [draft, state, pricing, now]);
  const advice = makerAdvice(books, pair, state.market, draft, batch);
  if (typeof advice === 'string') return <small className="muted">暂不推荐挂单腿 · {advice}</small>;
  const { maker, reason, a, b, slip } = advice;
  const { legA, legB } = pair;
  return <div className="cx-maker-advice" role="group" aria-label="挂单腿建议">
    <div className="cx-line">
      {maker && <strong>建议挂 {formatLegShort(maker === 'A' ? legA : legB)}</strong>}
      <span>{reason}</span>
    </div>
    <table className="cx-compare" aria-label="两种挂法的对冲盘口">
      <thead><tr>
        <th scope="col">{batch ? '首批对冲' : '对冲方向'}</th><th scope="col">买卖点差</th>
        <th scope="col">{slip} bp 内深度</th>
        {batch && <th scope="col" title="对冲成交均价偏离中间价的幅度，未计手续费">偏离中价</th>}
      </tr></thead>
      <tbody>{[a, b].map((row, i) => {
        const leg = i ? legB : legA;
        const base = baseCoinOf(leg.symbol);
        return <tr key={leg.symbol}>
          <th scope="row">{VENUE[leg.venue]}{legA.venue === legB.venue && ' ' + base} {row.side === 'BUY' ? '买入' : '卖出'}</th>
          <td>{row.width.toFixed(2)} bp</td>
          <td>{row.coverage
            ? (row.coverage.isZero() && row.depth.gt(0) ? '<0.01' : formatDecimal(row.coverage.toFixed(), 2)) + ' 倍'
            : formatDecimal(row.depth.toFixed(), 4) + ' ' + base}</td>
          {batch && <td>{row.cost ? row.cost.toFixed(2) + ' bp' : <span className="cx-warn">深度不足</span>}</td>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
