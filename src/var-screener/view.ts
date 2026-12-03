import type { VarScreenerView } from './model.ts';

export function filterVarScreenerView(raw: VarScreenerView, { onlyOpen, compact }: { onlyOpen?: boolean; compact?: boolean } = {}): VarScreenerView {
  let items = raw.items;
  if (onlyOpen) items = items.filter(item => item.marketStatus !== 'closed');
  if (compact) {
    items = items.map(item => {
      let externalFunding = item.externalFunding;
      if (externalFunding.length > 1) {
        const ref = item.fundingAnnualized ?? 0;
        let best = externalFunding[0]!;
        for (const candidate of externalFunding.slice(1)) {
          if (Math.abs(candidate.annualized - ref) > Math.abs(best.annualized - ref)) best = candidate;
        }
        externalFunding = [best];
      }
      return { ...item, name: '', externalFunding };
    });
  }
  return items === raw.items ? raw : { ...raw, items };
}
