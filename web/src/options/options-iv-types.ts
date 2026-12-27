// Client view shapes for the Deribit IV monitor tab (#/options/iv),
// matching src/options/iv-monitor.ts and src/options/iv-store.ts.

export type IvCurrency = 'BTC' | 'ETH';
export type IvWindow = '7d' | '30d' | '90d' | '365d';
export type IvTermShape = 'contango' | 'flat' | 'backwardation' | 'unknown';
export type IvRegime = 'low_vol_window' | 'vol_spike' | 'backwardation' | 'iv_discount' | 'neutral';
export type IvCandidateBucket = 'atm' | 'otm25' | 'tail';

export interface IvWindowStats {
  days: number;
  sampleDays: number;
  complete: boolean;
  low: number | null;
  high: number | null;
  median: number | null;
  percentile: number | null;
  ivRank: number | null;
}

export interface IvTermPoint {
  expiry: number;
  expiryLabel: string;
  dte: number;
  forward: number;
  atmStrike: number;
  atmIv: number;
  call25Iv: number | null;
  put25Iv: number | null;
  rr25: number | null;
  bf25: number | null;
  openInterest: number | null;
  volumeUsd: number | null;
  contractCount: number;
}

export interface IvCandidate {
  instrumentName: string;
  optionType: 'call' | 'put';
  bucket: IvCandidateBucket;
  expiry: number;
  expiryLabel: string;
  dte: number;
  strike: number;
  forward: number;
  moneynessPct: number;
  estDelta: number;
  markIv: number;
  ivVsDvol: number | null;
  ivVsAtm: number | null;
  bidCoin: number | null;
  askCoin: number | null;
  markCoin: number | null;
  bidUsd: number | null;
  askUsd: number | null;
  markUsd: number | null;
  spreadPct: number | null;
  openInterest: number | null;
  volumeUsd: number | null;
}

export interface IvStraddleCandidate {
  expiry: number;
  expiryLabel: string;
  dte: number;
  strike: number;
  forward: number;
  callInstrument: string;
  putInstrument: string;
  avgIv: number;
  ivVsDvol: number | null;
  askUsd: number | null;
  markUsd: number | null;
  breakevenMovePct: number | null;
  spreadPct: number | null;
  totalOi: number | null;
}

export interface IvHistoryPoint {
  time: number;
  dvol: number;
  high: number;
  low: number;
  rv: number | null;
}

export interface IvRegimeSummary {
  regime: IvRegime;
  label: string;
  reasons: string[];
}

export interface IvTermSummary {
  front: IvTermPoint | null;
  mid30: IvTermPoint | null;
  far: IvTermPoint | null;
  far180: IvTermPoint | null;
  slopeFarMinusFront: number | null;
  shape: IvTermShape;
}

export interface IvCurrencyOverview {
  currency: IvCurrency;
  spot: number | null;
  dvol: number | null;
  dvolChange24h: number | null;
  rv: number | null;
  ivMinusRv: number | null;
  percentile365d: number | null;
  ivRank365d: number | null;
  d365Complete: boolean;
  frontIv: number | null;
  farIv: number | null;
  slopeFarMinusFront: number | null;
  termShape: IvTermShape;
  regime: IvRegimeSummary;
  sourceAt: number | null;
  receivedAt: number | null;
  stale: boolean;
  error: string | null;
}

export interface IvMonitorView {
  venue: 'Deribit';
  pollSeconds: number;
  staleSeconds: number;
  selectedCurrency: IvCurrency;
  window: IvWindow;
  overview: Record<IvCurrency, IvCurrencyOverview>;
  detail: {
    currency: IvCurrency;
    spot: number | null;
    dvol: number | null;
    dvolChange24h: number | null;
    dvolChange7d: number | null;
    rv: number | null;
    ivMinusRv: number | null;
    ivRvRatio: number | null;
    stats: {
      d30: IvWindowStats;
      d90: IvWindowStats;
      d365: IvWindowStats;
    };
    termSummary: IvTermSummary;
    termStructure: IvTermPoint[];
    straddles: IvStraddleCandidate[];
    candidates: IvCandidate[];
    regime: IvRegimeSummary;
    history: IvHistoryPoint[];
    sourceAt: number | null;
    receivedAt: number | null;
    stale: boolean;
    errors: string[];
    dailyComplete: boolean;
  };
  alertsSummary: {
    enabled: boolean;
    robotAvailable: boolean;
    robotName: string | null;
    recentCount: number;
  };
}

export interface IvAlertConfig {
  enabled: boolean;
  currencies: IvCurrency[];
  lowPercentile365d: number | null;
  lowDvolMax: number | null;
  highPercentile365d: number | null;
  spike24hPts: number | null;
  backwardationSlopePts: number | null;
  cooldownMinutes: number;
  hysteresisPts: number;
}

export interface IvAlertHistoryRow {
  id: number;
  at: number;
  currency: IvCurrency;
  kind: 'low_vol' | 'high_vol' | 'vol_spike' | 'backwardation';
  severity: 'info' | 'warning';
  message: string;
  value: number | null;
  threshold: number | null;
  delivered: 'queued' | 'log_only' | 'failed';
}

export interface IvAlertsView {
  storageAvailable: boolean;
  storageError: string | null;
  robotAvailable: boolean;
  robotName: string | null;
  revision: number;
  updatedAt: number | null;
  config: IvAlertConfig;
  history: IvAlertHistoryRow[];
}
