import { createContext, useContext, useMemo } from 'react';
import { baseCoinOf } from '../../../src/crossex/pair.ts';
import type { Pricing } from '../../../src/crossex/pricing.ts';
import type { PairConfig, State } from '../../../src/crossex/types.ts';
import { formatDecimal, marginLegLabels, type Draft } from './crossex-form.ts';
import { entryCosts, quickSpread, type CostRates } from './entry-costs.ts';
import { hedgeBatch, makerAdvice, type MakerBooks } from './maker-advice.ts';
import './entry-costs.css';

export const MakerBookContext = createContext<MakerBooks | null>(null);

type Comparison = ReturnType<typeof entryCosts>;
// 同一普通盘帧的建议与成本表共用一次多模式定价，手动试算与实际建议分开。
const frameCosts = new WeakMap<MakerBooks, { state: State; pair: PairConfig; draft: Draft; result: Comparison }>();
export function useEntryComparison(visible: boolean, pair: PairConfig, draft: Draft, state: State, rates?: CostRates) {
  const books = useContext(MakerBookContext);
  return useMemo(() => {
    if (!visible) return null;
    if (!books || rates) return entryCosts(books, pair, draft, state, rates);
    const cached = frameCosts.get(books);
    if (cached && cached.state === state && cached.pair === pair && cached.draft === draft) return cached.result;
    const result = entryCosts(books, pair, draft, state);
    frameCosts.set(books, { state, pair, draft, result });
    return result;
  }, [visible, books, pair, draft, state, rates]);
}

export function CostLeader({ result, pair, custom }: { result: Comparison; pair: PairConfig; custom?: boolean }) {
  if (typeof result === 'string' || !result.best.length) return <small className="muted">
    暂不推荐 · {typeof result === 'string' ? result : result.reason}
  </small>;
  const labels = marginLegLabels(pair);
  const { best } = result;
  const names = best.map(r => r.mode === 'fok' ? '双 FOK' :
    (r.mode === 'rpi' ? 'RPI ' : 'Maker ') + labels[r.makerLeg === 'A' ? 0 : 1]);
  const value = best[0].value;
  const fmt = (v: typeof value.total) => formatDecimal(v.toFixed(), 4);
  const sources = [...new Set(best.flatMap(r => r.value.rates.map(rate => rate.source)))];
  return <div className="cx-cost-leader">
    <strong>{custom ? '模拟' : '同量'}{best.length > 1 && '并列'}最省 · {names.join(' / ')}</strong>
    <span>{fmt(value.total)} USD</span>
    <small>{best.length === 1 && '手续费 ' + fmt(value.fee) + ' · 盘口 ' + fmt(value.impact) + ' · '}
      {sources.join(' / ')}{best.some(r => r.mode !== 'fok') && ' · 假设挂单全成'}
      {best.some(r => r.mode === 'rpi') && ' · 需 RPI 权限'}</small>
  </div>;
}

export function MakerAdvice({ pair, draft, pricing, state, now }: {
  pair: PairConfig; draft: Draft; pricing: Pricing | null; state: State; now: number;
}) {
  const books = useContext(MakerBookContext);
  const batch = useMemo(() => hedgeBatch(draft, state, pricing, now), [draft, state, pricing, now]);
  const costs = useEntryComparison(!!batch, pair, draft, state);
  const advice = makerAdvice(books, pair, state.market, draft, batch);
  if (typeof advice === 'string') return <small className="muted">暂不推荐挂单腿 · {advice}</small>;
  const { maker, reason, a, b, slip } = advice;
  const { legA, legB } = pair;
  return <div className="cx-maker-advice" role="group" aria-label="挂单腿建议">
    {costs ? <CostLeader result={costs} pair={pair} /> : <div className="cx-line">
      {maker && <strong>建议挂 {marginLegLabels(pair)[maker === 'A' ? 0 : 1]}</strong>}
      <span>{reason}</span>
    </div>}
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
          <th scope="row">{advice.names[i]} {row.side === 'BUY' ? '买入' : '卖出'}</th>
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

export function QuickSpread({ pair, draft, state, label, apply }: {
  pair: PairConfig; draft: Draft; state: State; label: string; apply: (bps: string) => void;
}) {
  const books = useContext(MakerBookContext);
  const offer = useMemo(() => quickSpread(books, pair, draft, state), [books, pair, draft, state]);
  const renderedAt = Date.now();
  if (!offer || !books) return <small className="muted">快速成交参考需有效首批数量、同步盘口和足够深度。</small>;
  const { bps, expiresAt, maker } = offer;
  return <div className="cx-quick-spread" role="group" aria-label="快速成交参考">
    <div className="cx-line">
      <span>建议{label} <strong className={Number(bps) < 0 ? 'cx-warn' : 'cx-up'}>{bps} bp</strong></span>
      <button type="button" className="button secondary" disabled={draft.spreadBps === bps}
        aria-label="填入快速成交参考值" onClick={() => {
          if (!document.hidden && books.time + Math.max(0, Date.now() - renderedAt) < expiresAt) apply(bps);
        }}>{draft.spreadBps === bps ? '已填入' : '填入'}</button>
    </div>
    <small className="muted">{maker ? '按挂单一档与首批对冲末档估算' : '按首批双腿末档估算'}，未扣费，不保证成交。{Number(bps) < 0 && '当前价差为负。'}</small>
  </div>;
}
