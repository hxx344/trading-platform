import { ChevronsUp } from 'lucide-react';
import type { State } from '../../../src/crossex/types.ts';
import { parseSymbolInfo } from '../../../src/crossex/pair.ts';
import { formatDecimal, pairLeverageDraft, VENUE } from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';

export function PairLeverage({ vm, state }: { vm: CrossExVM; state: State }) {
  if (vm.switchingShort || vm.marketOnly || (state.configured && !state.account)) return null;
  const { rows, error, request, done } = pairLeverageDraft(state, vm.activePair, vm.now);
  const live = state.configured && !!state.account;
  const blocked = vm.unavailable ? '等待最新账户与规则' : error;
  return <section className="cx-pair-leverage" aria-label="配对杠杆与持仓上限">
    <div className="cx-line">
      <strong>{live ? '配对杠杆' : '公开首档上限'}</strong>
      {live && <button type="button" className="button secondary" disabled={vm.busy || !!blocked || !request}
        title={blocked ?? undefined} onClick={() => void vm.maxLeverage()}>
        <ChevronsUp size={14} aria-hidden="true" />{done && !blocked ? '两腿均已达上限' : '两腿调至上限'}
      </button>}
    </div>
    {rows.map(({ leg, limit, error: issue }) => {
      const info = parseSymbolInfo(leg.symbol)!;
      const a = limit?.approval;
      return <div className="cx-cap-leg" key={leg.symbol}>
        <div className="cx-line">
          <span>{VENUE[leg.venue]} {info.base}/{info.quote} {leg.side === 'LONG' ? '多' : '空'}</span>
          <span>{live && <>{a?.expectedLeverage || '—'}× · </>}上限 <b>{a ? a.leverage + '×' : '—'}</b></span>
        </div>
        {limit && a ? <>
          <div className="cx-line">
            <span>最大持仓 <b>{formatDecimal(limit.qty, 24)}</b> {limit.base}</span>
            <span><b>{formatDecimal(a.maxNotional, 24)}</b> {limit.unit}</span>
          </div>
          {limit.held !== '0' && <small>档内剩余约 {formatDecimal(limit.remaining, 24)} {limit.base}</small>}
        </> : <small>{issue}</small>}
      </div>;
    })}
    <small>{live && blocked && !rows.some(r => !r.limit && r.error === blocked)
      ? blocked : '按标记价估算总持仓，实际可开量还受保证金和开仓额度限制。'}</small>
  </section>;
}
