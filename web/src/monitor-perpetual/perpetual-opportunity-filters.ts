import type { CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import type { QualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import type { PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import { perpetualSpreadKey, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import {
  prepareNativeSpreadImport, prepareVarNativeSpreadImport,
  type NativeSpreadImportOptions, type VarNativeSpreadImportMeta,
} from '../native-spread/native-spread-form.ts';
import { prepareCrossExImport } from './crossex-import.ts';
import { estimateFundingPayback } from './perpetual-funding-payback.ts';
import { scannerCapitalMetrics } from './perpetual-capital.ts';
import type { OpportunityFilters } from './perpetual-scanner.ts';
import { isVariationalRow, type VarPairMeta } from './perpetual-variational.ts';

export function opportunityFilterCount(filters: OpportunityFilters) {
  return [filters.entry !== 'all', filters.breakEvenDays !== 'all', filters.longExchange, filters.shortExchange].filter(Boolean).length;
}

/** null 表示不限，undefined 表示自定义输入无效，不能悄悄放宽为不限。 */
export function breakEvenLimitHours({ breakEvenDays, customDays }: OpportunityFilters): number | null | undefined {
  if (breakEvenDays === 'all') return null;
  const text = breakEvenDays === 'custom' ? customDays.trim() : breakEvenDays;
  const hours = Number(text) * 24;
  return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) && Number.isFinite(hours) && hours > 0 ? hours : undefined;
}

export function varImportMeta(meta: VarPairMeta, restAt: number | null, restStaleAfterMs: number) {
  const { varItem, varSide, extVenue, extSymbol, extQuote } = meta;
  return { varItem, varSide, extVenue, extSymbol, extQuote, restAt, restStaleAfterMs } satisfies VarNativeSpreadImportMeta;
}

interface FilterContext {
  options: NativeSpreadImportOptions;
  crossExAvailable: boolean;
  capital: CapitalAssumptions;
  budget: QualityBudget;
  fx: PerpetualFxSnapshot | null;
  varMetaByKey: ReadonlyMap<string, VarPairMeta>;
  varRestAt: number | null;
  varStaleAfterMs: number;
}

// 和行内按钮共用导入校验。在售目录只在用户点击后查询。
function matchesEntry(row: PerpetualSpread, entry: OpportunityFilters['entry'], meta: VarPairMeta | undefined, context: FilterContext) {
  const { options, crossExAvailable, varRestAt, varStaleAfterMs } = context;
  if (entry !== 'crossex' && options.connected) {
    const selection = meta
      ? prepareVarNativeSpreadImport(varImportMeta(meta, varRestAt, varStaleAfterMs), options)
      : prepareNativeSpreadImport(row, options);
    if (selection.reason === null) return true;
  }
  if (entry === 'native' || !crossExAvailable || meta) return false;
  const cross = prepareCrossExImport(row, options);
  return cross.reason === null && !cross.marketOnly;
}

export function filterOpportunities(rows: PerpetualSpread[], filters: OpportunityFilters, context: FilterContext) {
  if (!opportunityFilterCount(filters)) return rows;
  const limit = breakEvenLimitHours(filters);
  if (limit === undefined) return [];
  const funding = context.options.opportunityKind === 'funding';
  // Subtracting adjacent quotes can put an exact 72h result a few trillionths
  // above the limit. Allow at most 3.6 microseconds, never the displayed rounding.
  const maxHours = limit === null ? null : funding ? limit + Math.min(1e-9, limit * 1e-12) : limit;
  return rows.filter(row => {
    if (filters.longExchange && row.long.exchange !== filters.longExchange) return false;
    if (filters.shortExchange && row.short.exchange !== filters.shortExchange) return false;
    if (limit === null && filters.entry === 'all') return true;
    const isVar = isVariationalRow(row);
    const meta = isVar ? context.varMetaByKey.get(perpetualSpreadKey(row)) : undefined;
    if (isVar && !meta) return false;
    if (maxHours !== null) {
      // Compare raw hours before display rounding. RFQ-only quotes have no maker/taker book.
      const hours = funding
        ? estimateFundingPayback(row, { ...context.options, budget: context.budget, fx: context.fx }).best?.breakEvenHours ?? null
        : scannerCapitalMetrics(row, context.capital, context.options).breakEven.hours;
      if (hours === null || !Number.isFinite(hours) || hours < 0 || hours > maxHours) return false;
    }
    return filters.entry === 'all' || matchesEntry(row, filters.entry, meta, context);
  });
}
