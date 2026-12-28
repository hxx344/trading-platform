import { useEffect, useRef, useState } from 'react';
import { DEFAULT_CAPITAL_ASSUMPTIONS, parseCapitalAssumptions, type CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import { CURATED_PERPETUAL_EXCHANGES } from '../../../src/vendor/perpetual-curated.ts';
import { defaultQualityBudget, parseQualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import { defaultPerpetualFilters, parsePerpetualPreferences, type PerpetualFilters } from '../../../src/vendor/perpetual-spreads.ts';
import { rankingBasis } from './perpetual-preview.ts';
import { parseScannerRangeInputs, type ScannerRangeInputs } from './perpetual-scanner-filters.ts';
import { parseScannerSort, type ScannerSort } from './perpetual-scanner-sort.ts';
import { defaultScannerPreferences, normalizeScannerPrincipal, parseScannerPreferences, parseScannerPrincipal, type ScannerPreferences } from './perpetual-scanner.ts';
import { defaultVarFundingPreferences, parseVarFundingPreferences, PERPETUAL_VAR_PREFS_KEY, type VarFundingPreferences } from './perpetual-variational.ts';
import { defaultCuratedFundingStabilityFilter, defaultNewUserPerpetualTruthPreferences, parsePerpetualTruthPreferences, PERPETUAL_TRUTH_PREFS_KEY, type PerpetualTruthPreferences } from './perpetual-truth.ts';

const scannerPreferencesKey = 'market-monitor:perpetual-scanner:v1';
const scannerRangesKey = 'market-monitor:perpetual-scanner-ranges:v1';
const scannerSortKey = 'market-monitor:perpetual-scanner-sort:v1';
const capitalAssumptionsKey = 'market-monitor:perpetual-capital-assumptions:v1';
const principalKey = 'market-monitor:perpetual-principal:v1';
const preferencesKey = 'market-monitor:perpetual:v1';
const qualityBudgetKey = 'market-monitor:perpetual-quality-budget:v1';

function useStoredPreference<T>({
  key,
  initialValue,
  parse,
  serialize = JSON.stringify,
  onRestore,
}: {
  key: string;
  initialValue: T | (() => T);
  parse: (raw: string | null) => T;
  serialize?: (value: T) => string;
  onRestore?: (isStorageEvent: boolean) => void;
}) {
  const [value, setValue] = useState<T>(initialValue);
  const [ready, setReady] = useState(false);
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const serializeRef = useRef(serialize);
  serializeRef.current = serialize;
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;

  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== key) return;
      onRestoreRef.current?.(Boolean(event));
      try {
        setValue(parseRef.current(localStorage.getItem(key)));
      } catch { /* Storage is optional. */ }
      setReady(true);
    };
    restore();
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [key]);

  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(key, serializeRef.current(value));
    } catch { /* Storage is optional. */ }
  }, [key, value, ready]);

  return [value, setValue, ready] as const;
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

  const freshBrowserRef = useRef<boolean | null>(null);
  const isFreshBrowser = () => {
    if (freshBrowserRef.current === null) {
      try {
        freshBrowserRef.current = localStorage.getItem(preferencesKey) === null
          && localStorage.getItem(PERPETUAL_TRUTH_PREFS_KEY) === null;
      } catch {
        freshBrowserRef.current = true;
      }
    }
    return freshBrowserRef.current;
  };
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
    initialValue: () => isFreshBrowser() ? freshVarDefault() : defaultVarFundingPreferences,
    parse: raw => raw === null && isFreshBrowser() ? freshVarDefault() : parseVarFundingPreferences(raw),
    onRestore: resetInspection,
  });

  const [scanner, setScanner] = useStoredPreference<ScannerPreferences>({
    key: scannerPreferencesKey,
    initialValue: defaultScannerPreferences,
    parse: parseScannerPreferences,
    onRestore: resetInspection,
  });

  const [scannerSort, setScannerSort, sortReady] = useStoredPreference<ScannerSort | null>({
    key: scannerSortKey,
    initialValue: null,
    parse: parseScannerSort,
    onRestore: resetInspectionAndPage,
  });

  const [capitalAssumptions, setCapitalAssumptions] = useStoredPreference<CapitalAssumptions>({
    key: capitalAssumptionsKey,
    initialValue: () => ({ ...DEFAULT_CAPITAL_ASSUMPTIONS }),
    parse: parseCapitalAssumptions,
    onRestore: resetInspection,
  });

  const [principal, setPrincipal] = useStoredPreference<number>({
    key: principalKey,
    initialValue: () => normalizeScannerPrincipal(undefined),
    parse: parseScannerPrincipal,
    serialize: value => JSON.stringify({ version: 1, principal: value }),
  });

  const [rangeInputs, setRangeInputs, rangesReady] = useStoredPreference<ScannerRangeInputs>({
    key: scannerRangesKey,
    initialValue: () => parseScannerRangeInputs(null),
    parse: saved => {
      if (saved !== null) return parseScannerRangeInputs(saved);
      const legacyRaw = localStorage.getItem(preferencesKey);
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
    initialValue: freshFilterDefault,
    parse: raw => raw === null
      ? (isFreshBrowser() ? freshFilterDefault() : { ...defaultPerpetualFilters, sortBy: 'funding' })
      : rankingBasis(parsePerpetualPreferences(raw)),
    serialize: value => JSON.stringify({ version: 2, ...value }),
    onRestore: resetInspection,
  });

  const [qualityBudget, setQualityBudget] = useStoredPreference({
    key: qualityBudgetKey,
    initialValue: defaultQualityBudget,
    parse: parseQualityBudget,
    serialize: value => JSON.stringify({ version: 2, ...value }),
    onRestore: isStorageEvent => {
      if (isStorageEvent) resetInspection();
    },
  });

  const [truthPrefs, setTruthPrefs, truthReady] = useStoredPreference<PerpetualTruthPreferences>({
    key: PERPETUAL_TRUTH_PREFS_KEY,
    initialValue: () => ({ ...defaultNewUserPerpetualTruthPreferences, fundingStability: { ...defaultCuratedFundingStabilityFilter } }),
    parse: raw => parsePerpetualTruthPreferences(raw, { freshUser: isFreshBrowser() }),
    onRestore: resetInspectionAndPage,
  });

  return {
    varPrefs, setVarPrefs,
    filters, setFilters,
    scanner, setScanner,
    scannerSort, setScannerSort,
    capitalAssumptions, setCapitalAssumptions,
    principal, setPrincipal,
    rangeInputs, setRangeInputs,
    rangesReady, sortReady, truthReady,
    qualityBudget, setQualityBudget,
    truthPrefs, setTruthPrefs,
  };
}
