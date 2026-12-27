// Deribit IV monitor engine: periodic polling with elapsed-time compensation (L049),
// bounded request timeouts via anySignal (L206), staleness tracking, hysteresis + cooldown alerts,
// and in-memory read views (zero upstream exchange call on HTTP GET).
import { anySignal } from '../any-signal.mjs';
import { ContractError, exactKeys } from '../contracts.ts';
import {
  buildCurrencyMetrics, buildHistorySeries, IV_CURRENCIES, IV_WINDOWS,
  type IvBookRow, type IvCurrency, type IvCurrencyMetrics, type IvDvolCandle,
  type IvHistoryPoint, type IvInstrumentMeta, type IvRegimeSummary, type IvRvPoint,
  type IvTermShape, type IvWindow,
} from './iv-math.ts';
import {
  DEFAULT_IV_ALERT_CONFIG, parseIvAlertConfig,
  type IvAlertConfig, type IvAlertConfigRecord, type IvAlertHistoryRow,
  type IvAlertRuleState, type IvStore,
} from './iv-store.ts';

export const IV_POLL_MS = 60_000;
export const IV_STALE_MS = 180_000;
export const IV_DAILY_REFRESH_MS = 15 * 60_000;
export const IV_INSTRUMENTS_REFRESH_MS = 30 * 60_000;
const UNKNOWN_INSTRUMENT_COOLDOWN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MIN_GAP_MS = 500;
const TEST_ALERT_COOLDOWN_MS = 60_000;
const DAY_MS = 86_400_000;

export interface DeribitIvSource {
  dvol(
    input: { currency: IvCurrency; startMs: number; endMs: number; resolution: '3600' | '1D' },
    signal: AbortSignal,
  ): Promise<{ candles: IvDvolCandle[]; complete: boolean; sourceAt: number | null; receivedAt: number }>;
  rv(currency: IvCurrency, signal: AbortSignal): Promise<{ points: IvRvPoint[]; sourceAt: number | null; receivedAt: number }>;
  bookSummary(currency: IvCurrency, signal: AbortSignal): Promise<{ rows: IvBookRow[]; sourceAt: number | null; receivedAt: number }>;
  instruments(currency: IvCurrency, signal: AbortSignal): Promise<{ rows: IvInstrumentMeta[]; sourceAt: number | null; receivedAt: number }>;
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
  detail: IvCurrencyMetrics & {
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

export interface IvMonitorOptions {
  source: DeribitIvSource;
  store?: IvStore | null;
  storageError?: string | null;
  pollMs?: number;
  staleMs?: number;
  dailyRefreshMs?: number;
  instrumentsRefreshMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Queue a real alert into the outbox; returns true when queued to a configured robot, false when log-only. */
  notify?: (text: string) => boolean;
  robotName?: string | null;
  /** Direct send for the manual test button. */
  sendTest?: (text: string) => Promise<void>;
}

interface CurrencyCache {
  dailyDvol: IvDvolCandle[];
  dailyComplete: boolean;
  dailyAt: number | null;
  hourlyDvol: IvDvolCandle[];
  hourlyReceivedAt: number | null;
  hourlySourceAt: number | null;
  rvPoints: IvRvPoint[];
  rvReceivedAt: number | null;
  bookRows: IvBookRow[];
  bookReceivedAt: number | null;
  bookSourceAt: number | null;
  instruments: Map<string, IvInstrumentMeta>;
  instrumentsAt: number | null;
  unknownRefreshAt: number;
  errors: string[];
  metrics: IvCurrencyMetrics;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
const isUnsupportedMarketError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;

function emptyCache(currency: IvCurrency, nowMs: number): CurrencyCache {
  const instruments = new Map<string, IvInstrumentMeta>();
  return {
    dailyDvol: [],
    dailyComplete: false,
    dailyAt: null,
    hourlyDvol: [],
    hourlyReceivedAt: null,
    hourlySourceAt: null,
    rvPoints: [],
    rvReceivedAt: null,
    bookRows: [],
    bookReceivedAt: null,
    bookSourceAt: null,
    instruments,
    instrumentsAt: null,
    unknownRefreshAt: 0,
    errors: [],
    metrics: buildCurrencyMetrics({
      currency, nowMs, dailyDvol: [], dailyComplete: false, hourlyDvol: [], rvPoints: [], bookRows: [], instruments,
    }),
  };
}

function formatAlertTimeUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function createOptionsIvMonitor(options: IvMonitorOptions) {
  const {
    source,
    store = null,
    storageError = null,
    pollMs = IV_POLL_MS,
    staleMs = IV_STALE_MS,
    dailyRefreshMs = IV_DAILY_REFRESH_MS,
    instrumentsRefreshMs = IV_INSTRUMENTS_REFRESH_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    now = Date.now,
    log = line => process.stderr.write(`${line}\n`),
    notify,
    robotName = null,
    sendTest,
  } = options;

  const caches: Record<IvCurrency, CurrencyCache> = {
    BTC: emptyCache('BTC', now()),
    ETH: emptyCache('ETH', now()),
  };

  let configRecord: IvAlertConfigRecord = store
    ? store.getConfig()
    : { revision: 0, config: { ...DEFAULT_IV_ALERT_CONFIG, currencies: [...DEFAULT_IV_ALERT_CONFIG.currencies] }, updatedAt: null };
  const ruleStates: Map<string, IvAlertRuleState> = store ? store.getRuleStates() : new Map();
  let memoryHistory: IvAlertHistoryRow[] = store ? store.listHistory() : [];
  let lastTestAt = 0;
  let lastErrorSignature = '';

  const isFreshStamp = (ts: number | null, at: number, maxAgeMs: number): boolean =>
    ts !== null && Number.isFinite(ts) && at - ts >= -5_000 && at - ts <= maxAgeMs;
  const isHourlyFresh = (cache: CurrencyCache, at: number): boolean => isFreshStamp(cache.hourlyReceivedAt, at, staleMs);
  const isBookFresh = (cache: CurrencyCache, at: number): boolean => isFreshStamp(cache.bookReceivedAt, at, staleMs);
  const isRvFresh = (cache: CurrencyCache, at: number): boolean => isFreshStamp(cache.rvReceivedAt, at, staleMs);
  // Both live core feeds (hourly DVOL and option chain) must be fresh; a stalled feed must surface as stale (L049).
  const isStale = (cache: CurrencyCache, at: number): boolean => !isHourlyFresh(cache, at) || !isBookFresh(cache, at);
  const compositeReceivedAt = (cache: CurrencyCache): number | null =>
    cache.hourlyReceivedAt !== null && cache.bookReceivedAt !== null
      ? Math.min(cache.hourlyReceivedAt, cache.bookReceivedAt)
      : (cache.hourlyReceivedAt ?? cache.bookReceivedAt);
  const compositeSourceAt = (cache: CurrencyCache): number | null =>
    cache.hourlySourceAt !== null && cache.bookSourceAt !== null
      ? Math.min(cache.hourlySourceAt, cache.bookSourceAt)
      : (cache.hourlySourceAt ?? cache.bookSourceAt);

  function persistRuleState(state: IvAlertRuleState): void {
    ruleStates.set(state.ruleKey, state);
    if (store) {
      try { store.saveRuleState(state); }
      catch (error) { log(`期权 IV 告警状态保存失败：${errorMessage(error)}`); }
    }
  }

  function recordAlertHistory(row: Omit<IvAlertHistoryRow, 'id'>): void {
    if (store) {
      try {
        const saved = store.appendHistory(row);
        memoryHistory = [saved, ...memoryHistory].slice(0, 100);
        return;
      } catch (error) {
        log(`期权 IV 告警历史写入失败：${errorMessage(error)}`);
      }
    }
    const nextId = (memoryHistory[0]?.id ?? 0) + 1;
    memoryHistory = [{ id: nextId, ...row }, ...memoryHistory].slice(0, 100);
  }

  function evaluateRule(params: {
    currency: IvCurrency;
    kind: IvAlertHistoryRow['kind'];
    severity: IvAlertHistoryRow['severity'];
    triggered: boolean;
    rearm: boolean;
    value: number | null;
    threshold: number | null;
    message: string;
    at: number;
    cooldownMs: number;
  }): void {
    const ruleKey = `${params.currency}:${params.kind}`;
    const prev = ruleStates.get(ruleKey) ?? { ruleKey, armed: true, lastTriggeredAt: null, lastValue: null, updatedAt: params.at };

    if (!prev.armed) {
      if (params.rearm) {
        persistRuleState({ ...prev, armed: true, lastValue: params.value, updatedAt: params.at });
      }
      return;
    }

    if (!params.triggered) return;
    if (prev.lastTriggeredAt !== null && params.at >= prev.lastTriggeredAt && params.at - prev.lastTriggeredAt < params.cooldownMs) return;

    let delivered: IvAlertHistoryRow['delivered'] = 'log_only';
    if (notify) {
      try {
        delivered = notify(params.message) ? 'queued' : 'log_only';
      } catch (error) {
        delivered = 'failed';
        log(`期权 IV 告警发送失败：${errorMessage(error)}`);
      }
    }
    if (delivered !== 'failed') {
      persistRuleState({
        ruleKey,
        armed: false,
        lastTriggeredAt: params.at,
        lastValue: params.value,
        updatedAt: params.at,
      });
    } else {
      persistRuleState({
        ...prev,
        armed: true,
        lastValue: params.value,
        updatedAt: params.at,
      });
    }
    recordAlertHistory({
      at: params.at,
      currency: params.currency,
      kind: params.kind,
      severity: params.severity,
      message: params.message,
      value: params.value,
      threshold: params.threshold,
      delivered,
    });
  }

  function evaluateAlerts(currency: IvCurrency, at: number): void {
    const cfg = configRecord.config;
    if (!cfg.enabled || !cfg.currencies.includes(currency)) return;
    const cache = caches[currency];
    const dvolFresh = isHourlyFresh(cache, at);
    const chainFresh = isBookFresh(cache, at);
    if (!dvolFresh && !chainFresh) return;
    const m = cache.metrics;
    const cooldownMs = cfg.cooldownMinutes * 60_000;
    const h = cfg.hysteresisPts;
    const p365 = m.stats.d365.complete ? m.stats.d365.percentile : null;
    const farText = chainFresh && m.termSummary.far ? `远期(${m.termSummary.far.dte}D) ATM IV ${m.termSummary.far.atmIv.toFixed(1)}%` : '远期 ATM IV --';
    const rvText = isRvFresh(cache, at) && m.rv !== null ? `RV ${m.rv.toFixed(1)}%` : 'RV --';

    // 1. Low-vol entry window (requires fresh DVOL; percentile also requires complete 365D history).
    if (dvolFresh && m.dvol !== null && (cfg.lowPercentile365d !== null || cfg.lowDvolMax !== null)) {
      const pctOk = cfg.lowPercentile365d === null || (p365 !== null && p365 <= cfg.lowPercentile365d);
      const dvolOk = cfg.lowDvolMax === null || m.dvol <= cfg.lowDvolMax;
      const pctRearm = cfg.lowPercentile365d !== null && p365 !== null && p365 > cfg.lowPercentile365d + h;
      const dvolRearm = cfg.lowDvolMax !== null && m.dvol > cfg.lowDvolMax + h;
      const thresholdVal = cfg.lowPercentile365d ?? cfg.lowDvolMax;
      const valueVal = cfg.lowPercentile365d !== null ? p365 : m.dvol;
      evaluateRule({
        currency,
        kind: 'low_vol',
        severity: 'info',
        triggered: pctOk && dvolOk,
        rearm: pctRearm || dvolRearm,
        value: valueVal,
        threshold: thresholdVal,
        message: `【期权 IV 监控】${currency} 进入低波布局窗口：DVOL ${m.dvol.toFixed(1)}%`
          + (p365 !== null ? `（365日分位 ${p365.toFixed(1)}%）` : '')
          + `，${rvText}，${farText}（${formatAlertTimeUtc(at)}）`,
        at,
        cooldownMs,
      });
    }

    // 2. High-vol / take-profit alert (requires fresh DVOL and complete 365D history).
    if (dvolFresh && m.dvol !== null && cfg.highPercentile365d !== null) {
      evaluateRule({
        currency,
        kind: 'high_vol',
        severity: 'warning',
        triggered: p365 !== null && p365 >= cfg.highPercentile365d,
        rearm: p365 !== null && p365 < cfg.highPercentile365d - h,
        value: p365,
        threshold: cfg.highPercentile365d,
        message: `【期权 IV 监控】${currency} 处于高波分位：DVOL ${m.dvol.toFixed(1)}%（365日分位 ${p365?.toFixed(1) ?? '--'}% ≥ ${cfg.highPercentile365d}%），${farText}（${formatAlertTimeUtc(at)}）`,
        at,
        cooldownMs,
      });
    }

    // 3. 24h DVOL spike alert (requires fresh DVOL).
    if (dvolFresh && m.dvol !== null && cfg.spike24hPts !== null) {
      evaluateRule({
        currency,
        kind: 'vol_spike',
        severity: 'warning',
        triggered: m.dvolChange24h !== null && m.dvolChange24h >= cfg.spike24hPts,
        rearm: m.dvolChange24h !== null && m.dvolChange24h < cfg.spike24hPts - h,
        value: m.dvolChange24h,
        threshold: cfg.spike24hPts,
        message: `【期权 IV 监控】${currency} 波动率 24h 急涨：DVOL ${m.dvol.toFixed(1)}%（24h +${m.dvolChange24h?.toFixed(1) ?? '--'} pt ≥ +${cfg.spike24hPts} pt），${farText}（${formatAlertTimeUtc(at)}）`,
        at,
        cooldownMs,
      });
    }

    // 4. Term-structure backwardation alert (requires fresh option book summary).
    if (chainFresh && cfg.backwardationSlopePts !== null) {
      const slope = m.termSummary.slopeFarMinusFront;
      evaluateRule({
        currency,
        kind: 'backwardation',
        severity: 'warning',
        triggered: slope !== null && slope <= cfg.backwardationSlopePts,
        rearm: slope !== null && slope > cfg.backwardationSlopePts + h,
        value: slope,
        threshold: cfg.backwardationSlopePts,
        message: `【期权 IV 监控】${currency} 期限结构深度倒挂：近月 ${m.termSummary.front?.atmIv.toFixed(1) ?? '--'}% / 远月 ${m.termSummary.far?.atmIv.toFixed(1) ?? '--'}%（坡度 ${slope?.toFixed(1) ?? '--'} pt ≤ ${cfg.backwardationSlopePts} pt）（${formatAlertTimeUtc(at)}）`,
        at,
        cooldownMs,
      });
    }
  }

  async function refreshCurrency(currency: IvCurrency, stop?: AbortSignal): Promise<void> {
    const cache = caches[currency];
    const at = now();
    const errors: string[] = [];
    let unsupportedMarketMessage: string | null = null;
    const addError = (prefix: string, error: unknown) => {
      const msg = errorMessage(error);
      if (isUnsupportedMarketError(error)) {
        unsupportedMarketMessage = msg;
        return;
      }
      errors.push(`${prefix}：${msg}`);
    };

    const callBounded = <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const signal = anySignal([stop], requestTimeoutMs);
      return fn(signal);
    };

    // 1. Instruments catalog (30 min cadence).
    if (cache.instrumentsAt === null || at - cache.instrumentsAt >= instrumentsRefreshMs) {
      try {
        const reply = await callBounded(sig => source.instruments(currency, sig));
        if (reply.rows.length) {
          cache.instruments = new Map(reply.rows.map(row => [row.instrumentName, row]));
          cache.instrumentsAt = reply.receivedAt;
        }
      } catch (error) {
        addError('合约目录', error);
      }
    }
    if (stop?.aborted) return;

    // 2. Daily 365D DVOL (15 min cadence) — skip remaining calls when market process doesn't support deribitIv.* (404).
    if (!unsupportedMarketMessage && (cache.dailyAt === null || at - cache.dailyAt >= dailyRefreshMs || !cache.dailyDvol.length)) {
      try {
        const reply = await callBounded(sig => source.dvol({
          currency, startMs: at - 370 * DAY_MS, endMs: at, resolution: '1D',
        }, sig));
        if (reply.candles.length) {
          cache.dailyDvol = reply.candles;
          cache.dailyComplete = reply.complete;
          cache.dailyAt = reply.receivedAt;
        }
      } catch (error) {
        addError('日线 DVOL', error);
      }
    }
    if (stop?.aborted) return;

    // 3. Hourly 30D DVOL + 15D RV + option book summary (every poll round).
    if (!unsupportedMarketMessage) {
      const [hourlyRes, rvRes, bookRes] = await Promise.allSettled([
        callBounded(sig => source.dvol({ currency, startMs: at - 31 * DAY_MS, endMs: at, resolution: '3600' }, sig)),
        callBounded(sig => source.rv(currency, sig)),
        callBounded(sig => source.bookSummary(currency, sig)),
      ]);

      if (hourlyRes.status === 'fulfilled') {
        if (hourlyRes.value.candles.length) {
          cache.hourlyDvol = hourlyRes.value.candles;
          cache.hourlyReceivedAt = hourlyRes.value.receivedAt;
          if (hourlyRes.value.sourceAt !== null) cache.hourlySourceAt = hourlyRes.value.sourceAt;
        } else {
          errors.push('小时 DVOL：返回为空');
        }
      } else {
        addError('小时 DVOL', hourlyRes.reason);
      }

      if (rvRes.status === 'fulfilled') {
        if (rvRes.value.points.length) {
          cache.rvPoints = rvRes.value.points;
          cache.rvReceivedAt = rvRes.value.receivedAt;
        }
      } else {
        addError('RV', rvRes.reason);
      }

      if (bookRes.status === 'fulfilled') {
        if (bookRes.value.rows.length) {
          cache.bookRows = bookRes.value.rows;
          cache.bookReceivedAt = bookRes.value.receivedAt;
          if (bookRes.value.sourceAt !== null) cache.bookSourceAt = bookRes.value.sourceAt;
          // If newly listed contracts appear before the next 30m directory refresh, trigger one bounded refresh.
          if (cache.instruments.size > 0 && at - cache.unknownRefreshAt >= UNKNOWN_INSTRUMENT_COOLDOWN_MS) {
            const hasUnknown = bookRes.value.rows.some(row => !cache.instruments.has(row.instrumentName));
            if (hasUnknown && !stop?.aborted) {
              cache.unknownRefreshAt = at;
              try {
                const reply = await callBounded(sig => source.instruments(currency, sig));
                if (reply.rows.length) {
                  cache.instruments = new Map(reply.rows.map(row => [row.instrumentName, row]));
                  cache.instrumentsAt = reply.receivedAt;
                }
              } catch (error) {
                addError('补刷合约目录', error);
              }
            }
          }
        } else {
          errors.push('期权链：返回为空');
        }
      } else {
        addError('期权链', bookRes.reason);
      }
    }

    cache.errors = unsupportedMarketMessage ? [unsupportedMarketMessage] : [...new Set(errors)];

    const evalAt = now();
    const hourlyFresh = isHourlyFresh(cache, evalAt);
    const rvFresh = isRvFresh(cache, evalAt);
    const bookFresh = isBookFresh(cache, evalAt);
    cache.metrics = buildCurrencyMetrics({
      currency,
      nowMs: evalAt,
      dailyDvol: cache.dailyDvol,
      dailyComplete: cache.dailyComplete,
      hourlyDvol: hourlyFresh ? cache.hourlyDvol : [],
      hourlyFresh,
      rvPoints: rvFresh ? cache.rvPoints : [],
      bookRows: bookFresh ? cache.bookRows : [],
      instruments: cache.instruments,
    });

    // Persist 15-minute monotonic snapshot only when both live feeds are fresh (L049 + L214).
    const snapshotAt = cache.hourlySourceAt !== null && cache.bookSourceAt !== null
      ? Math.min(cache.hourlySourceAt, cache.bookSourceAt)
      : null;
    if (store && !isStale(cache, evalAt) && snapshotAt !== null && cache.metrics.dvol !== null) {
      try {
        store.recordSnapshot({
          currency,
          at: snapshotAt,
          dvol: cache.metrics.dvol,
          rv: isRvFresh(cache, evalAt) ? cache.metrics.rv : null,
          frontIv: cache.metrics.termSummary.front?.atmIv ?? null,
          farIv: cache.metrics.termSummary.far?.atmIv ?? null,
          slope: cache.metrics.termSummary.slopeFarMinusFront,
          regime: cache.metrics.regime.regime,
        }, evalAt);
      } catch (error) {
        log(`期权 IV 快照写入失败：${errorMessage(error)}`);
      }
    }

    evaluateAlerts(currency, evalAt);
  }

  async function refreshOnce(stop?: AbortSignal): Promise<void> {
    for (const currency of IV_CURRENCIES) {
      if (stop?.aborted) break;
      await refreshCurrency(currency, stop);
    }
    const sig = IV_CURRENCIES.map(c => `${c}:${caches[c].errors.join('|')}`).join(';');
    if (sig !== lastErrorSignature) {
      lastErrorSignature = sig;
      const problems = IV_CURRENCIES.flatMap(c => caches[c].errors.map(e => `${c} ${e}`));
      if (problems.length) log(`期权 IV 监控读取部分失败：${problems.join('；')}`);
    }
  }

  function overviewOf(currency: IvCurrency, at: number): IvCurrencyOverview {
    const cache = caches[currency];
    const m = cache.metrics;
    return {
      currency,
      spot: m.spot,
      dvol: m.dvol,
      dvolChange24h: m.dvolChange24h,
      rv: m.rv,
      ivMinusRv: m.ivMinusRv,
      percentile365d: m.stats.d365.percentile,
      ivRank365d: m.stats.d365.ivRank,
      d365Complete: m.stats.d365.complete,
      frontIv: m.termSummary.front?.atmIv ?? null,
      farIv: m.termSummary.far?.atmIv ?? null,
      slopeFarMinusFront: m.termSummary.slopeFarMinusFront,
      termShape: m.termSummary.shape,
      regime: m.regime,
      sourceAt: compositeSourceAt(cache),
      receivedAt: compositeReceivedAt(cache),
      stale: isStale(cache, at),
      error: cache.errors.length ? cache.errors.join('；') : null,
    };
  }

  function parseCurrencyParam(raw: string | null): IvCurrency {
    if (raw === null || raw === '') return 'BTC';
    const upper = raw.toUpperCase();
    if (upper === 'BTC' || upper === 'ETH') return upper;
    throw new ContractError(400, 'invalid_value', 'currency 须为 BTC 或 ETH');
  }

  function parseWindowParam(raw: string | null): IvWindow {
    if (raw === null || raw === '') return '90d';
    if ((IV_WINDOWS as readonly string[]).includes(raw)) return raw as IvWindow;
    throw new ContractError(400, 'invalid_value', 'window 须为 7d、30d、90d 或 365d');
  }

  return {
    refreshOnce,
    view(currencyParam: string | null = null, windowParam: string | null = null): IvMonitorView {
      const selectedCurrency = parseCurrencyParam(currencyParam);
      const window = parseWindowParam(windowParam);
      const at = now();
      const cache = caches[selectedCurrency];
      const receivedAt = compositeReceivedAt(cache);
      const sourceAt = compositeSourceAt(cache);
      // Anchor history cutoff to cached receivedAt so repeated GETs between polls produce identical JSON for ETag/ReadViewCache.
      const historyAnchor = receivedAt ?? cache.dailyAt ?? at;
      const history = buildHistorySeries(
        window,
        cache.dailyDvol,
        cache.hourlyDvol,
        isRvFresh(cache, at) ? cache.rvPoints : [],
        historyAnchor,
      );
      return {
        venue: 'Deribit',
        pollSeconds: Math.round(pollMs / 1000),
        staleSeconds: Math.round(staleMs / 1000),
        selectedCurrency,
        window,
        overview: {
          BTC: overviewOf('BTC', at),
          ETH: overviewOf('ETH', at),
        },
        detail: {
          ...cache.metrics,
          history,
          sourceAt,
          receivedAt,
          stale: isStale(cache, at),
          errors: [...cache.errors],
          dailyComplete: cache.dailyComplete,
        },
        alertsSummary: {
          enabled: configRecord.config.enabled,
          robotAvailable: Boolean(robotName),
          robotName,
          recentCount: memoryHistory.length,
        },
      };
    },
    alertsView(): IvAlertsView {
      return {
        storageAvailable: store !== null,
        storageError,
        robotAvailable: Boolean(robotName),
        robotName,
        revision: configRecord.revision,
        updatedAt: configRecord.updatedAt,
        config: { ...configRecord.config, currencies: [...configRecord.config.currencies] },
        history: [...memoryHistory],
      };
    },
    saveAlerts(body: unknown): IvAlertsView {
      if (!store) {
        throw new ContractError(503, 'storage_unavailable', storageError ?? 'options-iv.sqlite 不可用，无法保存告警配置');
      }
      const raw = exactKeys(body, ['expectedRevision', 'config']);
      if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
        throw new ContractError(400, 'invalid_value', 'expectedRevision 须为非负整数');
      }
      const nextConfig = parseIvAlertConfig(raw.config);
      const prevConfig = configRecord.config;
      const at = now();
      configRecord = store.saveConfig(nextConfig, raw.expectedRevision, at);

      // Re-arm rules whose threshold changed so newly tightened thresholds take effect cleanly
      // while preserving lastTriggeredAt cooldown to prevent accidental spam.
      const changedKinds: IvAlertHistoryRow['kind'][] = [];
      if (prevConfig.lowPercentile365d !== nextConfig.lowPercentile365d || prevConfig.lowDvolMax !== nextConfig.lowDvolMax) changedKinds.push('low_vol');
      if (prevConfig.highPercentile365d !== nextConfig.highPercentile365d) changedKinds.push('high_vol');
      if (prevConfig.spike24hPts !== nextConfig.spike24hPts) changedKinds.push('vol_spike');
      if (prevConfig.backwardationSlopePts !== nextConfig.backwardationSlopePts) changedKinds.push('backwardation');
      for (const currency of IV_CURRENCIES) {
        for (const kind of changedKinds) {
          const key = `${currency}:${kind}`;
          const prevState = ruleStates.get(key);
          if (prevState && !prevState.armed) {
            persistRuleState({ ...prevState, armed: true, updatedAt: at });
          }
        }
      }
      return this.alertsView();
    },
    async testAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
      if (!sendTest || !robotName) {
        throw new ContractError(400, 'no_robot', '未配置飞书告警机器人（secrets.json 中无 feishu / feishuMonitor）');
      }
      const at = now();
      if (lastTestAt > 0 && at < lastTestAt) {
        lastTestAt = 0;
      }
      if (lastTestAt > 0 && at - lastTestAt < TEST_ALERT_COOLDOWN_MS) {
        const wait = Math.ceil((TEST_ALERT_COOLDOWN_MS - (at - lastTestAt)) / 1000);
        throw new ContractError(429, 'rate_limited', `测试消息发送过于频繁，请 ${wait} 秒后再试`);
      }
      const btc = caches.BTC.metrics;
      const eth = caches.ETH.metrics;
      const text = `【期权 IV 监控 · 测试】Deribit 监控连接正常｜BTC DVOL ${btc.dvol?.toFixed(1) ?? '--'}%（365D分位 ${btc.stats.d365.percentile?.toFixed(1) ?? '--'}%）｜ETH DVOL ${eth.dvol?.toFixed(1) ?? '--'}%（365D分位 ${eth.stats.d365.percentile?.toFixed(1) ?? '--'}%）（${formatAlertTimeUtc(at)}）`;
      lastTestAt = at;
      try {
        await sendTest(text);
      } catch (error) {
        lastTestAt = 0;
        throw new ContractError(502, 'feishu_failed', `测试消息发送失败：${errorMessage(error)}`);
      }
      return { ok: true, robot: robotName, sentAt: at };
    },
    async loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }, stopSignal?: AbortSignal): Promise<void> {
      while (!context.stopped() && !stopSignal?.aborted) {
        const started = now();
        try {
          await refreshOnce(stopSignal);
        } catch (error) {
          log(`期权 IV 监控轮询失败：${errorMessage(error)}`);
        }
        if (context.stopped() || stopSignal?.aborted) break;
        await context.pause(Math.max(MIN_GAP_MS, pollMs - (now() - started)));
      }
    },
  };
}

export type OptionsIvMonitor = ReturnType<typeof createOptionsIvMonitor>;
