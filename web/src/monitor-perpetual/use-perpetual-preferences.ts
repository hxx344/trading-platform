import { useEffect, useMemo, useRef, useState } from 'react';
import { parseCapitalAssumptions, type CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import { CURATED_PERPETUAL_EXCHANGES } from '../../../src/vendor/perpetual-curated.ts';
import { parseQualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import { defaultPerpetualFilters, parsePerpetualPreferences, type PerpetualFilters } from '../../../src/vendor/perpetual-spreads.ts';
import { rankingBasis } from './perpetual-preview.ts';
import { parseScannerRangeInputs, type ScannerRangeInputs } from './perpetual-scanner-filters.ts';
import { parseScannerSort, type ScannerSort } from './perpetual-scanner-sort.ts';
import { parseScannerPreferences, parseScannerPrincipal, type ScannerPreferences } from './perpetual-scanner.ts';
import { parseVarFundingPreferences, PERPETUAL_VAR_PREFS_KEY, type VarFundingPreferences } from './perpetual-variational.ts';
import {
  CROSSEX_CORE_VENUES, isCrossExPreset, parsePerpetualTruthPreferences, PERPETUAL_TRUTH_PREFS_KEY,
  restorePresetFilters, type PerpetualTruthPreferences,
} from './perpetual-truth.ts';

const scannerPreferencesKey = 'market-monitor:perpetual-scanner:v1';
const scannerRangesKey = 'market-monitor:perpetual-scanner-ranges:v1';
const scannerSortKey = 'market-monitor:perpetual-scanner-sort:v1';
const capitalAssumptionsKey = 'market-monitor:perpetual-capital-assumptions:v1';
const principalKey = 'market-monitor:perpetual-principal:v1';
const preferencesKey = 'market-monitor:perpetual:v1';
const qualityBudgetKey = 'market-monitor:perpetual-quality-budget:v1';

function storedValue(key: string): string | null {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

function useStoredPreference<T>({
  key,
  parse,
  serialize = JSON.stringify,
  onRestore,
}: {
  key: string;
  parse: (raw: string | null) => T;
  serialize?: (value: T) => string;
  onRestore?: () => void;
}) {
  // 首帧就使用已保存的筛选，避免先按默认模式订阅、展示或缓存另一套结果。
  const [value, setValue] = useState<T>(() => parse(storedValue(key)));
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const serializeRef = useRef(serialize);
  serializeRef.current = serialize;
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;

  useEffect(() => {
    const restore = (event: StorageEvent) => {
      if (event.key !== key) return;
      onRestoreRef.current?.();
      try {
        setValue(parseRef.current(localStorage.getItem(key)));
      } catch { /* Storage is optional. */ }
    };
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [key]);

  useEffect(() => {
    try {
      localStorage.setItem(key, serializeRef.current(value));
    } catch { /* Storage is optional. */ }
  }, [key, value]);

  return [value, setValue] as const;
}

export function usePerpetualPreferences(onResetInspection: () => void, onResetPage: () => void) {
  const resetInspectionRef = useRef(onResetInspection);
  resetInspectionRef.current = onResetInspection;
  const resetPageRef = useRef(onResetPage);
  resetPageRef.current = onResetPage;
  const resetInspection = () => resetInspectionRef.current();
  const resetInspectionAndPage = () => {
    resetInspectionRef.current();
    resetPageRef.current();
  };

  const [freshBrowser] = useState(() => storedValue(preferencesKey) === null && storedValue(PERPETUAL_TRUTH_PREFS_KEY) === null);
  const freshVarDefault = (): VarFundingPreferences => ({
    version: 1,
    includeVariational: true,
    onlyVariational: false,
    stabilityWindow: '7d',
    stabilityFilter: 'medium_plus',
  });
  const freshFilterDefault = (): PerpetualFilters => ({
    ...defaultPerpetualFilters,
    sortBy: 'funding',
    exchanges: [...CURATED_PERPETUAL_EXCHANGES],
    crossCurrency: true,
  });

  const [varPrefs, setVarPrefs] = useStoredPreference<VarFundingPreferences>({
    key: PERPETUAL_VAR_PREFS_KEY,
    parse: raw => raw === null && freshBrowser ? freshVarDefault() : parseVarFundingPreferences(raw),
    onRestore: resetInspection,
  });

  const [scanner, setScanner] = useStoredPreference<ScannerPreferences>({
    key: scannerPreferencesKey,
    parse: parseScannerPreferences,
    onRestore: resetInspection,
  });

  const [scannerSort, setScannerSort] = useStoredPreference<ScannerSort | null>({
    key: scannerSortKey,
    parse: parseScannerSort,
    onRestore: resetInspectionAndPage,
  });

  const [capitalAssumptions, setCapitalAssumptions] = useStoredPreference<CapitalAssumptions>({
    key: capitalAssumptionsKey,
    parse: parseCapitalAssumptions,
    onRestore: resetInspection,
  });

  const [principal, setPrincipal] = useStoredPreference<number>({
    key: principalKey,
    parse: parseScannerPrincipal,
    serialize: value => JSON.stringify({ version: 1, principal: value }),
  });

  const [rangeInputs, setRangeInputs] = useStoredPreference<ScannerRangeInputs>({
    key: scannerRangesKey,
    parse: saved => {
      if (saved !== null) return parseScannerRangeInputs(saved);
      const legacyRaw = storedValue(preferencesKey);
      if (legacyRaw === null) return parseScannerRangeInputs(null);
      // Make the old active threshold visible once, then persist the new
      // independent ranges. Clearing a range really removes its bound.
      const legacy = parsePerpetualPreferences(legacyRaw);
      return parseScannerRangeInputs(legacy.sortBy === 'funding'
        ? { fundingSpread: { min: String(legacy.minFundingSpreadPercent ?? 0) } }
        : { spread: { min: String(legacy.minSpreadPercent) } });
    },
    onRestore: resetInspectionAndPage,
  });

  const [filters, setFilters] = useStoredPreference<PerpetualFilters>({
    key: preferencesKey,
    parse: raw => raw === null
      ? (freshBrowser ? freshFilterDefault() : { ...defaultPerpetualFilters, sortBy: 'funding' })
      : rankingBasis(restorePresetFilters(parsePerpetualPreferences(raw),
        parsePerpetualTruthPreferences(storedValue(PERPETUAL_TRUTH_PREFS_KEY)).activePreset)),
    serialize: value => JSON.stringify({ version: 2, ...value }),
    onRestore: resetInspection,
  });

  const [qualityBudget, setQualityBudget] = useStoredPreference({
    key: qualityBudgetKey,
    parse: parseQualityBudget,
    serialize: value => JSON.stringify({ version: 2, ...value }),
    onRestore: resetInspection,
  });

  const [savedTruth, setTruthPrefs] = useStoredPreference<PerpetualTruthPreferences>({
    key: PERPETUAL_TRUTH_PREFS_KEY,
    parse: raw => parsePerpetualTruthPreferences(raw, { freshUser: freshBrowser }),
    onRestore: resetInspectionAndPage,
  });
  // 旧版手动改所后仍会留下预设名。保留手选范围，避免把它标为 CrossEx。
  const truthPrefs = useMemo(() => {
    const venues = filters.exchanges;
    if (isCrossExPreset(savedTruth.activePreset) && (venues?.length !== CROSSEX_CORE_VENUES.length
      || !CROSSEX_CORE_VENUES.every(id => venues.includes(id)))) return { ...savedTruth, activePreset: null };
    return savedTruth;
  }, [filters.exchanges, savedTruth]);

  return {
    varPrefs, setVarPrefs,
    filters, setFilters,
    scanner, setScanner,
    scannerSort, setScannerSort,
    capitalAssumptions, setCapitalAssumptions,
    principal, setPrincipal,
    rangeInputs, setRangeInputs,
    qualityBudget, setQualityBudget,
    truthPrefs, setTruthPrefs,
  };
}
