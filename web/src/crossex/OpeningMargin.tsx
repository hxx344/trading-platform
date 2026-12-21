import { resolvePair } from '../../../src/crossex/pair.ts';
import type { Plan, State } from '../../../src/crossex/types.ts';
import { estimateOpeningMargin, formatDecimal, marginLegLabels } from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';

export function openingMarginFor(plan: Plan | null | undefined, state: State, vm: CrossExVM) {
  return plan?.action === 'open' && (!vm.unavailable || vm.reviewing) && !vm.switchingShort ? estimateOpeningMargin(plan, state, vm.now) : null;
}

export function OpeningMargin({ plan, state, vm }: {
  plan: Plan | null | undefined; state: State; vm: CrossExVM;
}) {
  const pair = plan ? resolvePair(plan) : vm.activePair;
  const [labelA, labelB] = marginLegLabels(pair);
  const value = openingMarginFor(plan, state, vm);
  return <div className="cx-opening-im" role="group" aria-label="预计占用保证金"
    title="按当前标记价估算整笔开仓新增的持仓初始保证金，不含已有仓位">
    <div className="cx-line">
      <span>预计占用保证金（整笔新增）</span>
      <span>共计 <b>{value ? `${formatDecimal(value.total, 2)} ${value.unit}` : '—'}</b></span>
    </div>
    <div className="cx-line">
      <span>{labelA} <b>{formatDecimal(value?.legA, 2)}</b></span>
      <span>{labelB} <b>{formatDecimal(value?.legB, 2)}</b></span>
    </div>
  </div>;
}
