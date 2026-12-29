// Binance Alpha 45–90 天高控盘独立双频分层调度引擎（alpha-control-plan.md 第 2.2 / 5.1 / 5.3 节）。
// - L049：独立发现层（15m）+ 深扫批处理层（2m，每批 2–3 枚，60m TTL，队列上限 80 枚，P1 优先全覆盖 45–90d），不占用现有 45s 永续雷达预算；
// - L089：停机或暂停采样立即中止在途请求并丢弃未提交结果，绝不向 SQLite 写入或触发告警；
// - L206：全部超时与停机/暂停信号均走 anySignal，严禁 AbortSignal.any；
// - 测试隔离：silent 模式或 clients=null 时零外网静默，不破坏任何既有离线测试。
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import type { BulkMarketVenueRow } from './clients.ts';
import { EVM_ADDRESS_RE, isValidEvmAddress, normalizeEvmAddress, sanitizeTokenRegimeError } from './contracts.ts';
import type { TokenRegimeStore } from './store.ts';
import type { SourceHealthItem, UnlockEventRecord, WatchedTokenRecord } from './types.ts';
import {
  createAlphaControlClients,
  createSilentAlphaControlClients,
  type AlphaBitgetPerpRow,
  type AlphaControlClients,
  type AlphaDiscoveryBatchResult,
  type RawAlphaTokenEntry,
} from './alpha-control-clients.ts';
import {
  ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS,
  ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS,
  ALPHA_CONTROL_MAX_TRACKED,
  ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED,
  ALPHA_CONTROL_TRACK_MAX_AGE_DAYS,
  classifyAlphaHolderBuckets,
  compareAlphaControlRecords,
  computeAlphaAgeDays,
  createEmptyAlphaBuckets,
  createUnknownAlphaSecurity,
  evaluateAlphaControlToken,
  isInAlphaDefaultWindow,
  isNonEvmLightEligibleChain,
  isOldWashoutAlphaRecord,
  isPriceConsistent,
  preclassifyKnownHolderBucket,
  reevaluateAlphaRecordWithLinkage,
  resolveAlphaTrackPool,
  shouldExcludeAlphaTokenG0,
  type AlphaControlKrwSummary,
  type AlphaControlMetaRecord,
  type AlphaControlPerpSummary,
  type AlphaControlRecord,
  type AlphaControlRefreshResult,
  type AlphaControlStateView,
  type AlphaControlUnlockLinkage,
  type AlphaControlVerdict,
  type AlphaKrwVenueQuote,
  type AlphaPerpVenueQuote,
  type AlphaRawHolderInput,
  type AlphaTrackPool,
  type AlphaWindowStage,
} from './alpha-control-rules.ts';

export const ALPHA_DISCOVERY_INTERVAL_MS = 15 * 60_000;
export const ALPHA_DEEP_SCAN_INTERVAL_MS = 2 * 60_000;
export const ALPHA_DEEP_SCAN_TTL_MS = 60 * 60_000;
export const ALPHA_OLD_WASHOUT_DEEP_SCAN_TTL_MS = 4 * 60 * 60_000;
export const ALPHA_OLD_WASHOUT_REJECT_TTL_MS = 24 * 60 * 60_000;
export const ALPHA_OLD_WASHOUT_BATCH_CAP = 1;
export const ALPHA_DEEP_SCAN_BATCH_SIZE = 3;
export const ALPHA_MANUAL_REFRESH_COOLDOWN_MS = 30_000;
export const ALPHA_PER_TOKEN_BUDGET_MS = 18_000;

export interface AlphaPerpSnapshotInput {
  bulkRowsByBase?: ReadonlyMap<string, readonly BulkMarketVenueRow[]>;
  livePerpQuotes?: readonly PerpetualQuote[];
  gateDelistingBases?: ReadonlySet<string>;
}

export interface AlphaWatchedLinkageInput {
  watchedTokens: readonly WatchedTokenRecord[];
  unlockEvents: readonly UnlockEventRecord[];
}

export interface AlphaControlStateQuery {
  minAgeDays?: number | null;
  maxAgeDays?: number | null;
  verdict?: AlphaControlVerdict | null;
}

export interface AlphaControlScannerOptions {
  store: TokenRegimeStore;
  /** 注入自定义/替身客户端；传 null 或设 silent=true 时进入零外网静默态。 */
  clients?: AlphaControlClients | null;
  /** 为 true 时绝不发任何外网请求（供单元测试向 feed 注入自定义 clients 替身时自动隔离）。 */
  silent?: boolean;
  /** 零额外请求复用 feed.ts 内存已持有的 5 所永续批量行情与 liveQuotes。 */
  getPerpSnapshot?: () => AlphaPerpSnapshotInput;
  /** 获取当前观察池与解锁日历（缺省直接读取 store）。 */
  getWatchedLinkage?: () => AlphaWatchedLinkageInput;
  /** 当 45–90 天黄金窗标的经深扫首次/再次确认 candidate 时通知下游（供包 B 飞书候选告警接线）。 */
  onCandidateDiscovered?: (record: AlphaControlRecord, now: number) => void;
  /** 当 >180 天老币二次窒息洗盘补充池标的经深扫确认 candidate 时通知下游（独立默认关闭开关）。 */
  onOldWashoutDiscovered?: (record: AlphaControlRecord, now: number) => void;
  now?: () => number;
  log?: (line: string) => void;
  discoveryIntervalMs?: number;
  deepScanIntervalMs?: number;
  deepScanTtlMs?: number;
  deepScanBatchSize?: number;
  manualRefreshCooldownMs?: number;
  perTokenBudgetMs?: number;
  maxTracked?: number;
  maxOldWashoutTracked?: number;
}

export interface AlphaControlScanner {
  version(): number;
  isSilent(): boolean;
  stateView(query?: AlphaControlStateQuery): AlphaControlStateView;
  candidateInDefaultWindowCount(): number;
  tick(signal?: AbortSignal): Promise<{ ranDiscovery: boolean; deepScannedKeys: string[] }>;
  refreshNow(options?: { alphaKey?: string | null; signal?: AbortSignal }): Promise<AlphaControlRefreshResult>;
  runDiscovery(signal?: AbortSignal): Promise<boolean>;
  runDeepScanBatch(options?: { targetAlphaKey?: string | null; signal?: AbortSignal }): Promise<string[]>;
  notifySamplingChanged(enabled: boolean): void;
  notifyWriteEpochChanged(): void;
  shutdown(): void;
  close(): Promise<void>;
}

const CORE_PERP_VENUES = ['binance', 'bybit', 'bitget', 'gate', 'okx', 'hyperliquid'] as const;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function medianPositive(values: readonly (number | null | undefined)[]): number | null {
  const valid = values
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid]! : (valid[mid - 1]! + valid[mid]!) / 2;
}

function venueDisplayName(venue: string): string {
  if (venue === 'binance') return 'Binance';
  if (venue === 'bybit') return 'Bybit';
  if (venue === 'bitget') return 'Bitget';
  if (venue === 'gate') return 'Gate';
  if (venue === 'okx') return 'OKX';
  if (venue === 'hyperliquid') return 'Hyperliquid';
  return venue;
}

function isEarlyDeterministicReject(record: Pick<AlphaControlRecord, 'listingCex' | 'cexCoinName' | 'hasPriceMatchedBnSpot' | 'alphaStatus'>): boolean {
  if (record.listingCex || Boolean(record.cexCoinName?.trim()) || record.hasPriceMatchedBnSpot) return true;
  return record.alphaStatus === 'OFFLINE'
    || record.alphaStatus === 'OFFSELL'
    || record.alphaStatus === 'OFFLINE_AND_OFFSELL'
    || record.alphaStatus === 'FULLY_DELISTED';
}

function resolveWatchedLinkageForToken(
  token: Pick<AlphaControlRecord, 'symbol' | 'evmChainId' | 'contractAddress' | 'circulatingSupply'>,
  linkage: AlphaWatchedLinkageInput,
  now: number,
): AlphaControlUnlockLinkage {
  const normSym = token.symbol.trim().toUpperCase();
  const normContract = token.evmChainId !== null && token.contractAddress && isValidEvmAddress(token.contractAddress)
    ? normalizeEvmAddress(token.contractAddress)
    : null;

  let matched: WatchedTokenRecord | null = null;
  if (normContract !== null && token.evmChainId !== null) {
    matched = linkage.watchedTokens.find(w =>
      w.chains.some(c => c.chainId === token.evmChainId && normalizeEvmAddress(c.tokenAddress) === normContract),
    ) ?? null;
  }
  if (!matched) {
    // 仅当观察币为纯衍生品模式（未绑定任何 EVM 合约）时按 symbol 联结，严禁跨合约撞名误联
    matched = linkage.watchedTokens.find(w => w.chains.length === 0 && w.symbol.trim().toUpperCase() === normSym) ?? null;
  }

  if (!matched) {
    return {
      watchedTokenId: null,
      externalReal30dPct: null,
      externalReal90dPct: null,
      externalReal90dTokens: 0,
      nominal90dTokens: 0,
      nextRealUnlockAt: null,
    };
  }

  const end30 = now + 30 * 86_400_000;
  const end90 = now + 90 * 86_400_000;
  let real30Pct: number | null = null;
  let real90Pct: number | null = null;
  let real90Tokens = 0;
  let nominal90Tokens = 0;
  let nextRealUnlockAt: number | null = null;
  const circ = token.circulatingSupply && token.circulatingSupply > 0 ? token.circulatingSupply : null;

  for (const ev of linkage.unlockEvents) {
    if (ev.tokenId !== matched.id) continue;
    if (ev.unlockAt < now || ev.unlockAt > end90) continue;
    if (ev.pressureClass === 'external_real') {
      real90Tokens += ev.amountTokens;
      if (nextRealUnlockAt === null || ev.unlockAt < nextRealUnlockAt) nextRealUnlockAt = ev.unlockAt;
      const pct = ev.pctCirculating !== null && Number.isFinite(ev.pctCirculating)
        ? ev.pctCirculating
        : circ !== null
          ? (ev.amountTokens / circ) * 100
          : null;
      if (pct !== null && Number.isFinite(pct)) {
        real90Pct = round2((real90Pct ?? 0) + pct);
        if (ev.unlockAt <= end30) {
          real30Pct = round2((real30Pct ?? 0) + pct);
        }
      }
    } else {
      nominal90Tokens += ev.amountTokens;
    }
  }

  return {
    watchedTokenId: matched.id,
    externalReal30dPct: real30Pct,
    externalReal90dPct: real90Pct,
    externalReal90dTokens: real90Tokens,
    nominal90dTokens: nominal90Tokens,
    nextRealUnlockAt,
  };
}

function buildPerpSummary(params: {
  symbol: string;
  anchorPrice: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  perpSnapshot: AlphaPerpSnapshotInput;
  bitgetPerp: AlphaBitgetPerpRow | null;
  binanceOiOverride?: { oiCoin: number; observedAt: number } | null;
}): AlphaControlPerpSummary {
  const sym = params.symbol.trim().toUpperCase();
  const bulkRows = params.perpSnapshot.bulkRowsByBase?.get(sym) ?? [];
  const liveQuotes = (params.perpSnapshot.livePerpQuotes ?? []).filter(q => q.base?.toUpperCase() === sym);

  const venueQuotes: AlphaPerpVenueQuote[] = [];
  const perpVenues: string[] = [];
  const compressed1hVenues: string[] = [];
  let perpCollisionIgnored = false;
  let gateInDelisting = params.perpSnapshot.gateDelistingBases?.has(sym) ?? false;

  const byVenue = new Map<string, {
    symbol: string;
    price: number | null;
    oiUsd: number | null;
    volume24hUsd: number | null;
    fundingRate8h: number | null;
    fundingIntervalHours: number | null;
  }>();

  for (const row of bulkRows) {
    const ex = row.exchange.trim().toLowerCase();
    if (!(CORE_PERP_VENUES as readonly string[]).includes(ex)) continue;
    byVenue.set(ex, {
      symbol: row.symbol,
      price: row.price,
      oiUsd: row.oiUsd,
      volume24hUsd: row.volume24hUsd,
      fundingRate8h: row.fundingRate8h,
      fundingIntervalHours: row.fundingIntervalHours ?? null,
    });
  }

  // 用实时 monitor.perpetual 补齐价格/费率/周期与下架标记
  for (const q of liveQuotes) {
    const ex = q.exchange.trim().toLowerCase();
    if (ex === 'gate' && q.delisting) gateInDelisting = true;
    if (!(CORE_PERP_VENUES as readonly string[]).includes(ex)) continue;
    if (q.delisting) continue;
    const price = q.mark ?? q.last ?? (q.bid && q.ask ? (q.bid + q.ask) / 2 : null);
    const interval = typeof q.fundingIntervalHours === 'number' && q.fundingIntervalHours > 0 ? q.fundingIntervalHours : null;
    const rate8h = typeof q.fundingRate === 'number' && Number.isFinite(q.fundingRate) && interval !== null
      ? q.fundingRate * (8 / interval)
      : null;
    const existing = byVenue.get(ex);
    if (existing) {
      if (existing.price === null && price !== null) existing.price = price;
      if (existing.fundingRate8h === null && rate8h !== null) existing.fundingRate8h = rate8h;
      if (existing.fundingIntervalHours === null && interval !== null) existing.fundingIntervalHours = interval;
    } else if (price !== null) {
      byVenue.set(ex, {
        symbol: q.symbol,
        price,
        oiUsd: null,
        volume24hUsd: null,
        fundingRate8h: rate8h,
        fundingIntervalHours: interval,
      });
    }
  }

  // 合并 Bitget USDT-FUTURES 补齐第 6 所单边 OI
  if (params.bitgetPerp) {
    const bg = params.bitgetPerp;
    byVenue.set('bitget', {
      symbol: bg.symbol,
      price: bg.priceUsd,
      oiUsd: bg.oiUsd,
      volume24hUsd: bg.volume24hUsd,
      fundingRate8h: bg.fundingRate8h,
      fundingIntervalHours: bg.fundingIntervalHours,
    });
  }

  // 合并单飞补查的 Binance OI
  if (params.binanceOiOverride && byVenue.has('binance')) {
    const bn = byVenue.get('binance')!;
    if (bn.oiUsd === null && bn.price !== null && bn.price > 0) {
      bn.oiUsd = params.binanceOiOverride.oiCoin * bn.price;
    }
  }

  let hasBinancePerp = false;
  let totalOiUsd = 0;
  let totalPerpVol24hUsd = 0;
  const funding8hList: number[] = [];

  for (const ex of CORE_PERP_VENUES) {
    const entry = byVenue.get(ex);
    if (!entry) continue;
    // 剔除零量零 OI 幽灵/下架残留合约
    const active = (entry.oiUsd !== null && entry.oiUsd > 0) || (entry.volume24hUsd !== null && entry.volume24hUsd > 0);
    if (!active) continue;

    if (params.anchorPrice !== null && entry.price !== null && !isPriceConsistent(entry.price, params.anchorPrice, 'perp')) {
      perpCollisionIgnored = true;
      continue;
    }

    const display = venueDisplayName(ex);
    const compressed1h = entry.fundingIntervalHours !== null && entry.fundingIntervalHours <= 2;
    if (compressed1h) compressed1hVenues.push(`${display}(${entry.fundingIntervalHours}h)`);
    if (ex === 'binance') hasBinancePerp = true;
    perpVenues.push(display);
    if (entry.oiUsd !== null && Number.isFinite(entry.oiUsd) && entry.oiUsd > 0) totalOiUsd += entry.oiUsd;
    if (entry.volume24hUsd !== null && Number.isFinite(entry.volume24hUsd) && entry.volume24hUsd > 0) {
      totalPerpVol24hUsd += entry.volume24hUsd;
    }
    if (entry.fundingRate8h !== null && Number.isFinite(entry.fundingRate8h)) {
      funding8hList.push(entry.fundingRate8h);
    }

    venueQuotes.push({
      venue: display,
      symbol: entry.symbol,
      price: entry.price,
      oiUsd: entry.oiUsd !== null ? round2(entry.oiUsd) : null,
      volume24hUsd: entry.volume24hUsd !== null ? round2(entry.volume24hUsd) : null,
      fundingRate8h: entry.fundingRate8h,
      fundingIntervalHours: entry.fundingIntervalHours,
      compressed1h,
    });
  }

  const windowStage: AlphaWindowStage = hasBinancePerp
    ? 'window_b'
    : perpVenues.length > 0
      ? 'window_a_perp'
      : 'window_a_alpha_only';

  const mc = params.marketCapUsd && params.marketCapUsd > 0 ? params.marketCapUsd : null;
  const fdv = params.fdvUsd && params.fdvUsd > 0 ? params.fdvUsd : null;

  return {
    windowStage,
    hasBinancePerp,
    perpVenues,
    totalOiUsd: round2(totalOiUsd),
    totalPerpVol24hUsd: round2(totalPerpVol24hUsd),
    oiToMcPct: mc !== null && totalOiUsd > 0 ? round2((totalOiUsd / mc) * 100) : null,
    oiToFdvPct: fdv !== null && totalOiUsd > 0 ? round2((totalOiUsd / fdv) * 100) : null,
    minFunding8h: funding8hList.length > 0 ? Math.min(...funding8hList) : null,
    maxFunding8h: funding8hList.length > 0 ? Math.max(...funding8hList) : null,
    compressed1hVenues,
    perpCollisionIgnored,
    gateInDelisting,
    venueQuotes,
  };
}

function extractPrevBitgetPerp(prev: AlphaControlRecord | null, symbol: string): AlphaBitgetPerpRow | null {
  if (!prev) return null;
  const q = prev.perp.venueQuotes.find(v => v.venue.toLowerCase() === 'bitget');
  if (!q) return null;
  const interval = q.fundingIntervalHours !== null && q.fundingIntervalHours > 0 ? q.fundingIntervalHours : 8;
  const oiCoin = q.oiUsd !== null && q.price !== null && q.price > 0 ? q.oiUsd / q.price : null;
  return {
    symbol: q.symbol,
    base: symbol.trim().toUpperCase(),
    priceUsd: q.price,
    oiCoin,
    oiUsd: q.oiUsd,
    volume24hUsd: q.volume24hUsd,
    fundingRateRaw: q.fundingRate8h !== null ? q.fundingRate8h * (interval / 8) : null,
    fundingIntervalHours: interval,
    fundingRate8h: q.fundingRate8h,
  };
}

function buildKrwSummary(params: {
  symbol: string;
  refPrice: number | null;
  alphaVol24hUsd: number;
  dexVol24hUsd: number;
  totalPerpVol24hUsd: number;
  upbitFresh: boolean;
  bithumbFresh: boolean;
  upbitMeta: { market: string; warning: boolean } | null;
  upbitTicker: { priceUsd: number | null; volume24hUsd: number } | null;
  bithumbTicker: { priceUsd: number | null; volume24hUsd: number } | null;
  prevKrw?: AlphaControlKrwSummary | null;
}): { krw: AlphaControlKrwSummary; totalSpotVol24hUsd: number; totalVol24hUsd: number } {
  const venues: AlphaKrwVenueQuote[] = [];
  let krwSpotVol24hUsd = 0;
  let krwCollisionIgnored = false;
  let upbitWarning = false;
  let weightedPxNum = 0;
  let weightedPxDen = 0;
  const prevKrw = params.prevKrw ?? null;

  if (params.upbitFresh) {
    if (params.upbitMeta) {
      const px = params.upbitTicker?.priceUsd ?? null;
      const vol = params.upbitTicker?.volume24hUsd ?? 0;
      const consistent = px === null || params.refPrice === null || isPriceConsistent(px, params.refPrice, 'krw_spot');
      if (!consistent) {
        krwCollisionIgnored = true;
      } else {
        if (params.upbitMeta.warning) upbitWarning = true;
        if (vol > 0 || px !== null) {
          krwSpotVol24hUsd += vol;
          if (px !== null && vol > 0) {
            weightedPxNum += px * vol;
            weightedPxDen += vol;
          }
          venues.push({
            venue: 'upbit',
            priceUsd: px,
            volume24hUsd: round2(vol),
            warning: params.upbitMeta.warning,
          });
        }
      }
    }
  } else if (prevKrw) {
    const prevUpbit = prevKrw.venues.find(v => v.venue === 'upbit') ?? null;
    if (prevKrw.upbitWarning || prevUpbit?.warning || params.upbitMeta?.warning) upbitWarning = true;
    if (prevKrw.krwCollisionIgnored) krwCollisionIgnored = true;
    if (prevUpbit) {
      krwSpotVol24hUsd += prevUpbit.volume24hUsd;
      if (prevUpbit.priceUsd !== null && prevUpbit.volume24hUsd > 0) {
        weightedPxNum += prevUpbit.priceUsd * prevUpbit.volume24hUsd;
        weightedPxDen += prevUpbit.volume24hUsd;
      }
      venues.push({
        ...prevUpbit,
        warning: prevUpbit.warning || Boolean(params.upbitMeta?.warning),
      });
    }
  } else if (params.upbitMeta?.warning) {
    upbitWarning = true;
  }

  if (params.bithumbFresh) {
    if (params.bithumbTicker) {
      const px = params.bithumbTicker.priceUsd;
      const vol = params.bithumbTicker.volume24hUsd;
      const consistent = px === null || params.refPrice === null || isPriceConsistent(px, params.refPrice, 'krw_spot');
      if (!consistent) {
        krwCollisionIgnored = true;
      } else if (vol > 0 || px !== null) {
        krwSpotVol24hUsd += vol;
        if (px !== null && vol > 0) {
          weightedPxNum += px * vol;
          weightedPxDen += vol;
        }
        venues.push({
          venue: 'bithumb',
          priceUsd: px,
          volume24hUsd: round2(vol),
          warning: false,
        });
      }
    }
  } else if (prevKrw) {
    const prevBithumb = prevKrw.venues.find(v => v.venue === 'bithumb') ?? null;
    if (prevKrw.krwCollisionIgnored) krwCollisionIgnored = true;
    if (prevBithumb) {
      krwSpotVol24hUsd += prevBithumb.volume24hUsd;
      if (prevBithumb.priceUsd !== null && prevBithumb.volume24hUsd > 0) {
        weightedPxNum += prevBithumb.priceUsd * prevBithumb.volume24hUsd;
        weightedPxDen += prevBithumb.volume24hUsd;
      }
      venues.push({ ...prevBithumb });
    }
  }

  // 双源均未刷新且旧快照仅有汇总成交额（无分所明细）时，保留原汇总成交额不写零
  if (!params.upbitFresh && !params.bithumbFresh && venues.length === 0 && prevKrw && prevKrw.krwSpotVol24hUsd > 0) {
    krwSpotVol24hUsd = prevKrw.krwSpotVol24hUsd;
  }

  const totalSpotVol24hUsd = round2(params.alphaVol24hUsd + params.dexVol24hUsd + krwSpotVol24hUsd);
  const totalVol24hUsd = round2(totalSpotVol24hUsd + params.totalPerpVol24hUsd);
  const krwSpotSharePct = totalSpotVol24hUsd > 0 ? round2((krwSpotVol24hUsd / totalSpotVol24hUsd) * 100) : 0;
  const krwTotalVolSharePct = totalVol24hUsd > 0 ? round2((krwSpotVol24hUsd / totalVol24hUsd) * 100) : 0;
  const avgKrwPx = weightedPxDen > 0 ? weightedPxNum / weightedPxDen : null;
  const krwPremiumPct = avgKrwPx !== null && params.refPrice !== null && params.refPrice > 0
    ? round2(((avgKrwPx - params.refPrice) / params.refPrice) * 100)
    : (!params.upbitFresh && !params.bithumbFresh ? (prevKrw?.krwPremiumPct ?? null) : null);

  return {
    krw: {
      krwSpotVol24hUsd: round2(krwSpotVol24hUsd),
      krwSpotSharePct,
      krwTotalVolSharePct,
      krwPremiumPct,
      upbitWarning,
      krwCollisionIgnored,
      venues,
    },
    totalSpotVol24hUsd,
    totalVol24hUsd,
  };
}

export function createAlphaControlScanner(options: AlphaControlScannerOptions): AlphaControlScanner {
  const { store } = options;
  const now = options.now ?? (() => Date.now());
  const log = options.log;
  const silent = options.silent === true || options.clients === null;
  const ownedClients = !silent && options.clients === undefined ? createAlphaControlClients({ now }) : null;
  const clients: AlphaControlClients = silent
    ? createSilentAlphaControlClients()
    : (options.clients ?? ownedClients!);

  const discoveryIntervalMs = options.discoveryIntervalMs ?? ALPHA_DISCOVERY_INTERVAL_MS;
  const deepScanIntervalMs = options.deepScanIntervalMs ?? ALPHA_DEEP_SCAN_INTERVAL_MS;
  const deepScanTtlMs = options.deepScanTtlMs ?? ALPHA_DEEP_SCAN_TTL_MS;
  const deepScanBatchSize = Math.max(1, Math.min(5, Math.trunc(options.deepScanBatchSize ?? ALPHA_DEEP_SCAN_BATCH_SIZE)));
  const manualRefreshCooldownMs = options.manualRefreshCooldownMs ?? ALPHA_MANUAL_REFRESH_COOLDOWN_MS;
  const perTokenBudgetMs = options.perTokenBudgetMs ?? ALPHA_PER_TOKEN_BUDGET_MS;
  const maxTracked = Math.max(1, Math.min(ALPHA_CONTROL_MAX_TRACKED, Math.trunc(options.maxTracked ?? ALPHA_CONTROL_MAX_TRACKED)));
  const maxOldWashoutTracked = Math.max(
    0,
    Math.min(ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED, Math.trunc(options.maxOldWashoutTracked ?? ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED)),
  );

  const getPerpSnapshot: () => AlphaPerpSnapshotInput = options.getPerpSnapshot ?? (() => ({}));
  const getWatchedLinkage: () => AlphaWatchedLinkageInput = options.getWatchedLinkage ?? (() => ({
    watchedTokens: store.listWatchedTokens(),
    unlockEvents: store.listUnlockEvents(),
  }));

  let stopped = false;
  let closed = false;
  let internalVersion = 0;
  let scanEpoch = 0;
  let stopController = new AbortController();
  let samplingAbortController = new AbortController();

  let lastDiscoveryAttemptAt = 0;
  let lastDeepScanAttemptAt = 0;
  let lastManualRefreshAt = 0;

  let cachedDiscovery: AlphaDiscoveryBatchResult | null = null;
  let cachedUpbitTickers = new Map<string, { priceUsd: number | null; volume24hUsd: number }>();
  let cachedUpbitTickersOk = false;
  let trackedCoreKeys: string[] = [];
  let trackedOldKeys: string[] = [];
  const oldWashoutKlineRetryAt = new Map<string, number>();

  let activeDiscoveryPromise: Promise<boolean> | null = null;
  let activeDeepBatchPromise: Promise<string[]> | null = null;
  let activeTickPromise: Promise<{ ranDiscovery: boolean; deepScannedKeys: string[] }> | null = null;
  let activeManualRefreshPromise: Promise<AlphaControlRefreshResult> | null = null;

  function canCommit(myEpoch: number, signal: AbortSignal): boolean {
    return !stopped && !closed && store.samplingEnabled() && !signal.aborted && myEpoch === scanEpoch;
  }

  function combinedSignal(parentSignal?: AbortSignal): AbortSignal {
    return anySignal([parentSignal, stopController.signal, samplingAbortController.signal]);
  }

  /** 按核心池（<=80）与老币补充池（<=20）独立约束读出快照，确保重启与轮替时两池互不挤占。 */
  function selectActiveSnapshots(
    rawSnapshots: readonly AlphaControlRecord[],
    storedMeta: AlphaControlMetaRecord | null,
    at: number,
  ): AlphaControlRecord[] {
    if (rawSnapshots.length === 0) return [];
    if (trackedCoreKeys.length > 0 || trackedOldKeys.length > 0) {
      const trackedSet = new Set([...trackedCoreKeys, ...trackedOldKeys]);
      return rawSnapshots.filter(r => trackedSet.has(r.alphaKey));
    }
    let active: AlphaControlRecord[] = [...rawSnapshots];
    if (storedMeta?.lastDiscoveryAt !== null && storedMeta?.lastDiscoveryAt !== undefined) {
      const fromLatest = active.filter(r => r.updatedAt >= storedMeta.lastDiscoveryAt!);
      if (fromLatest.length > 0) active = fromLatest;
    }
    const core = active.filter(r => !isOldWashoutAlphaRecord(r));
    const oldPool = active.filter(r => isOldWashoutAlphaRecord(r));
    const croppedCore = core.length <= maxTracked
      ? core
      : core
          .sort((a, b) => {
            const inA = isInAlphaDefaultWindow(computeAlphaAgeDays(a.listingTime, at)) ? 1 : 0;
            const inB = isInAlphaDefaultWindow(computeAlphaAgeDays(b.listingTime, at)) ? 1 : 0;
            if (inA !== inB) return inB - inA;
            if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
            const tgeDiff = (b.onlineTge ? 1 : 0) - (a.onlineTge ? 1 : 0);
            if (tgeDiff !== 0) return tgeDiff;
            return (b.totalVol24hUsd - a.totalVol24hUsd) || a.alphaKey.localeCompare(b.alphaKey);
          })
          .slice(0, maxTracked);
    const croppedOld = maxOldWashoutTracked === 0
      ? []
      : oldPool.length <= maxOldWashoutTracked
        ? oldPool
        : oldPool
            .sort((a, b) => {
              const sA = a.cycle?.isSuffocatedWashout ? 1 : 0;
              const sB = b.cycle?.isSuffocatedWashout ? 1 : 0;
              if (sA !== sB) return sB - sA;
              const bA = a.perp.hasBinancePerp ? 1 : 0;
              const bB = b.perp.hasBinancePerp ? 1 : 0;
              if (bA !== bB) return bB - bA;
              if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
              return (b.perp.totalOiUsd - a.perp.totalOiUsd) || a.alphaKey.localeCompare(b.alphaKey);
            })
            .slice(0, maxOldWashoutTracked);
    return [...croppedCore, ...croppedOld];
  }

  function buildStateView(query: AlphaControlStateQuery = {}): AlphaControlStateView {
    const at = now();
    const storageStatus = store.status();
    const rawSnapshots = store.listAlphaControlSnapshots();
    const storedMeta = store.getAlphaControlMeta();
    const activeSnapshots = selectActiveSnapshots(rawSnapshots, storedMeta, at);
    const linkage = getWatchedLinkage();

    const liveRecords: AlphaControlRecord[] = activeSnapshots.map(rec => {
      const unlock = resolveWatchedLinkageForToken(rec, linkage, at);
      return reevaluateAlphaRecordWithLinkage(rec, at, unlock);
    });

    const minAge = typeof query.minAgeDays === 'number' && Number.isFinite(query.minAgeDays) ? query.minAgeDays : null;
    const maxAge = typeof query.maxAgeDays === 'number' && Number.isFinite(query.maxAgeDays) ? query.maxAgeDays : null;
    const verdictFilter = query.verdict ?? null;

    const ageFiltered = liveRecords.filter(r => {
      if (minAge !== null && (r.ageDays === null || r.ageDays < minAge)) return false;
      if (maxAge !== null && (r.ageDays === null || r.ageDays > maxAge)) return false;
      return true;
    });

    const counts = {
      total: ageFiltered.length,
      inDefaultWindow: ageFiltered.filter(r => r.inDefaultWindow).length,
      candidate: ageFiltered.filter(r => r.verdict === 'candidate').length,
      candidateInDefaultWindow: liveRecords.filter(r => r.inDefaultWindow && r.verdict === 'candidate').length,
      watch: ageFiltered.filter(r => r.verdict === 'watch').length,
      rejected: ageFiltered.filter(r => r.verdict === 'rejected').length,
      oldWashoutTotal: ageFiltered.filter(r => isOldWashoutAlphaRecord(r)).length,
      oldWashoutCandidate: ageFiltered.filter(r => isOldWashoutAlphaRecord(r) && r.verdict === 'candidate').length,
      candidateInOldWashout: liveRecords.filter(r => isOldWashoutAlphaRecord(r) && r.verdict === 'candidate').length,
    };

    const items = (verdictFilter ? ageFiltered.filter(r => r.verdict === verdictFilter) : ageFiltered)
      .sort(compareAlphaControlRecords);

    const liveSources = clients.getSourceStatuses();
    const sources: SourceHealthItem[] = liveSources.length > 0 ? liveSources : (storedMeta?.sources ?? []);
    const deepScannedCount = liveRecords.filter(r => r.deepScannedAt !== null).length;
    const oldWashoutTrackedCount = liveRecords.filter(r => isOldWashoutAlphaRecord(r)).length;
    const pendingDeepScanCount = liveRecords.filter(r => {
      if (isEarlyDeterministicReject(r)) return false;
      const ttl = isOldWashoutAlphaRecord(r)
        ? (r.cycle !== null && (r.cycle.isGraveyard || r.cycle.isExtended180d || !r.cycle.isSuffocatedWashout)
            ? ALPHA_OLD_WASHOUT_REJECT_TTL_MS
            : ALPHA_OLD_WASHOUT_DEEP_SCAN_TTL_MS)
        : deepScanTtlMs;
      return r.deepScannedAt === null || at - r.deepScannedAt >= ttl;
    }).length;

    const meta: AlphaControlMetaRecord = {
      lastDiscoveryAt: storedMeta?.lastDiscoveryAt ?? null,
      lastDeepScanAt: storedMeta?.lastDeepScanAt ?? null,
      universeTotal: storedMeta?.universeTotal ?? liveRecords.length,
      inWindow45_90Count: storedMeta?.inWindow45_90Count ?? liveRecords.filter(r => r.inDefaultWindow).length,
      sources,
      updatedAt: storedMeta?.updatedAt ?? at,
      trackedCount: liveRecords.length,
      oldWashoutTrackedCount,
      deepScannedCount,
      pendingDeepScanCount,
    };

    return {
      generatedAt: at,
      samplingEnabled: store.samplingEnabled(),
      storageAvailable: !storageStatus.degraded,
      storageError: storageStatus.error,
      defaultWindow: {
        minAgeDays: ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS,
        maxAgeDays: ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS,
      },
      meta,
      sources,
      counts,
      items,
    };
  }

  function buildMetaForSave(params: {
    at: number;
    lastDiscoveryAt?: number | null;
    lastDeepScanAt?: number | null;
    universeTotal?: number;
    inWindow45_90Count?: number;
  }): AlphaControlMetaRecord {
    const prev = store.getAlphaControlMeta();
    return {
      lastDiscoveryAt: params.lastDiscoveryAt !== undefined ? params.lastDiscoveryAt : (prev?.lastDiscoveryAt ?? null),
      lastDeepScanAt: params.lastDeepScanAt !== undefined ? params.lastDeepScanAt : (prev?.lastDeepScanAt ?? null),
      universeTotal: params.universeTotal !== undefined ? params.universeTotal : (prev?.universeTotal ?? 0),
      inWindow45_90Count: params.inWindow45_90Count !== undefined ? params.inWindow45_90Count : (prev?.inWindow45_90Count ?? 0),
      sources: clients.getSourceStatuses(),
      updatedAt: params.at,
    };
  }

  async function executeDiscovery(signal?: AbortSignal): Promise<boolean> {
    if (silent || stopped || closed || !store.samplingEnabled()) return false;
    const myEpoch = scanEpoch;
    const effSignal = combinedSignal(signal);
    if (effSignal.aborted) return false;

    const startedAt = now();
    lastDiscoveryAttemptAt = startedAt;

    let bulk: AlphaDiscoveryBatchResult;
    try {
      bulk = await clients.fetchDiscoveryBulk(effSignal);
    } catch (error) {
      if (!effSignal.aborted) {
        log?.(`token-regime/alpha-control: 发现层拉取失败：${sanitizeTokenRegimeError(error)}`);
      }
      return false;
    }

    if (!canCommit(myEpoch, effSignal)) return false;

    if (!bulk.alphaListOk && bulk.alphaTokens.length === 0) {
      // 保留已有快照，仅刷新来源状态
      store.saveAlphaControlMeta(buildMetaForSave({ at: now() }));
      internalVersion++;
      return false;
    }

    cachedDiscovery = bulk;
    const at = now();
    const perpSnapshot = getPerpSnapshot();

    // 1. G0 过滤
    const eligible: Array<{ raw: RawAlphaTokenEntry; ageDays: number | null; inDefault: boolean }> = [];
    for (const raw of bulk.alphaTokens) {
      if (shouldExcludeAlphaTokenG0({
        symbol: raw.symbol,
        name: raw.name,
        chainIdRaw: raw.chainIdRaw,
        chainName: raw.chainName,
        stockState: raw.stockState,
        rwaInfo: raw.rwaInfo,
        fullyDelisted: raw.fullyDelisted,
      })) {
        continue;
      }
      const ageDays = computeAlphaAgeDays(raw.listingTime, at);
      eligible.push({ raw, ageDays, inDefault: isInAlphaDefaultWindow(ageDays) });
    }

    const universeTotal = eligible.length;
    const inWindow45_90All = eligible.filter(e => e.inDefault);
    const inWindow45_90Count = inWindow45_90All.length;

    const bitgetOk = bulk.bitgetOk !== false;
    const bithumbOk = bulk.bithumbOk !== false;
    const upbitListOk = bulk.upbitOk !== false;
    const existingByKey = new Map(store.listAlphaControlSnapshots().map(r => [r.alphaKey, r]));

    // 2. 有界核心队列（<= 80 枚）：P1 优先全量纳入 45–90d，剩余配额分配给 0–44d / 91–180d
    const scorePriority = (entry: { raw: RawAlphaTokenEntry }) => {
      const sym = entry.raw.symbol;
      const hasPerp = bulk.bitgetPerpsByBase.has(sym)
        || (perpSnapshot.bulkRowsByBase?.get(sym)?.length ?? 0) > 0;
      const vol = (entry.raw.volume24hUsd ?? 0) + (bulk.bitgetPerpsByBase.get(sym)?.volume24hUsd ?? 0);
      return { onlineTge: entry.raw.onlineTge ? 1 : 0, hasPerp: hasPerp ? 1 : 0, vol };
    };
    const comparePriority = (
      a: { raw: RawAlphaTokenEntry },
      b: { raw: RawAlphaTokenEntry },
    ): number => {
      const pa = scorePriority(a);
      const pb = scorePriority(b);
      return (pb.onlineTge - pa.onlineTge)
        || (pb.hasPerp - pa.hasPerp)
        || (pb.vol - pa.vol)
        || a.raw.alphaKey.localeCompare(b.raw.alphaKey);
    };

    const p1 = [...inWindow45_90All].sort(comparePriority).slice(0, maxTracked);
    const remainingSlots = Math.max(0, maxTracked - p1.length);
    const p2 = remainingSlots > 0
      ? eligible
        .filter(e => !e.inDefault && e.ageDays !== null && e.ageDays >= 0 && e.ageDays <= ALPHA_CONTROL_TRACK_MAX_AGE_DAYS)
        .sort(comparePriority)
        .slice(0, remainingSlots)
      : [];

    // 2B. 独立「老币二次窒息洗盘」补充池（>180d，<= 20 枚，零额外请求预筛，绝不挤占 0–180d 主队列）
    const p3Candidates: Array<{
      entry: { raw: RawAlphaTokenEntry; ageDays: number | null; inDefault: boolean };
      prev: AlphaControlRecord | null;
      perp: AlphaControlPerpSummary;
      inRejectCooldown: boolean;
    }> = [];
    if (maxOldWashoutTracked > 0) {
      for (const entry of eligible) {
        if (entry.ageDays === null || entry.ageDays <= ALPHA_CONTROL_TRACK_MAX_AGE_DAYS) continue;
        const { raw } = entry;
        if (raw.alphaStatus !== 'ACTIVE') continue;
        const prev = existingByKey.get(raw.alphaKey) ?? null;
        const bnSpot = bulk.bnSpotPriceByBase.get(raw.symbol) ?? null;
        const hasBnSpot = bnSpot !== null && (raw.priceUsd === null || isPriceConsistent(bnSpot.priceUsd, raw.priceUsd, 'bn_spot'));
        if (raw.listingCex || Boolean(raw.cexCoinName?.trim()) || hasBnSpot) continue;
        if (bulk.bnMonitoringAssets.has(raw.symbol)) continue;
        const upbitWarn = upbitListOk
          ? Boolean(bulk.upbitKrwMetaByBase.get(raw.symbol)?.warning)
          : Boolean(prev?.krw.upbitWarning);
        if (upbitWarn) continue;

        const bitgetPerp = bitgetOk
          ? (bulk.bitgetPerpsByBase.get(raw.symbol) ?? null)
          : extractPrevBitgetPerp(prev, raw.symbol);
        const perp = buildPerpSummary({
          symbol: raw.symbol,
          anchorPrice: raw.priceUsd,
          marketCapUsd: raw.marketCapUsd,
          fdvUsd: raw.fdvUsd,
          perpSnapshot,
          bitgetPerp,
        });
        if (!perp.hasBinancePerp && perp.perpVenues.length < 2) continue;
        const prelimTotalVol = (raw.volume24hUsd ?? 0) + (prev?.dexVolume24hUsd ?? 0) + perp.totalPerpVol24hUsd;
        if (prelimTotalVol < 250_000 && perp.totalOiUsd < 500_000) continue;

        // 零额外请求韩所红线预筛（采用已拉取的 Bithumb 或上轮快照）
        const prelimKrwVol = bithumbOk
          ? (() => {
              const bt = bulk.bithumbKrwByBase.get(raw.symbol);
              if (!bt || (bt.priceUsd !== null && raw.priceUsd !== null && !isPriceConsistent(bt.priceUsd, raw.priceUsd, 'krw_spot'))) {
                return 0;
              }
              return bt.volume24hUsd;
            })()
          : (prev?.krw.krwSpotVol24hUsd ?? 0);
        const prelimSpotVol = (raw.volume24hUsd ?? 0) + (prev?.dexVolume24hUsd ?? 0) + prelimKrwVol;
        const prelimKrwShare = prelimSpotVol > 0 ? (prelimKrwVol / prelimSpotVol) * 100 : 0;
        const prelimKrwTotalShare = (prelimSpotVol + perp.totalPerpVol24hUsd) > 0
          ? (prelimKrwVol / (prelimSpotVol + perp.totalPerpVol24hUsd)) * 100
          : 0;
        if (prelimKrwShare >= 50 && (prelimKrwVol >= 400_000 || prelimKrwTotalShare >= 15)) continue;

        const inRejectCooldown = Boolean(
          prev !== null
          && prev.deepScannedAt !== null
          && prev.cycle !== null
          && (prev.cycle.isGraveyard || prev.cycle.isExtended180d || !prev.cycle.isSuffocatedWashout)
          && at - prev.deepScannedAt < ALPHA_OLD_WASHOUT_REJECT_TTL_MS,
        );
        p3Candidates.push({ entry, prev, perp, inRejectCooldown });
      }
      p3Candidates.sort((a, b) => {
        if (a.inRejectCooldown !== b.inRejectCooldown) return a.inRejectCooldown ? 1 : -1;
        const sA = a.prev?.cycle?.isSuffocatedWashout ? 1 : 0;
        const sB = b.prev?.cycle?.isSuffocatedWashout ? 1 : 0;
        if (sA !== sB) return sB - sA;
        const bA = a.perp.hasBinancePerp ? 1 : 0;
        const bB = b.perp.hasBinancePerp ? 1 : 0;
        if (bA !== bB) return bB - bA;
        if (a.perp.perpVenues.length !== b.perp.perpVenues.length) return b.perp.perpVenues.length - a.perp.perpVenues.length;
        if (a.perp.totalOiUsd !== b.perp.totalOiUsd) return b.perp.totalOiUsd - a.perp.totalOiUsd;
        return a.entry.raw.alphaKey.localeCompare(b.entry.raw.alphaKey);
      });
    }
    const p3 = p3Candidates.slice(0, maxOldWashoutTracked).map(item => item.entry);

    const selectedWithPool: Array<{ raw: RawAlphaTokenEntry; ageDays: number | null; inDefault: boolean; trackPool: AlphaTrackPool }> = [
      ...p1.map(e => ({ ...e, trackPool: 'core_45_90' as const })),
      ...p2.map(e => ({ ...e, trackPool: 'core_0_180' as const })),
      ...p3.map(e => ({ ...e, trackPool: 'old_washout' as const })),
    ];
    trackedCoreKeys = [...p1, ...p2].map(s => s.raw.alphaKey);
    trackedOldKeys = p3.map(s => s.raw.alphaKey);

    // 3. 批量拉取命中追踪集合的 Upbit KRW 实时成交（仅 1 次批量 GET）
    const upbitBases = upbitListOk
      ? [...new Set(selectedWithPool.map(s => s.raw.symbol).filter(sym => bulk.upbitKrwMetaByBase.has(sym)))]
      : [];
    let upbitTickersOk = upbitListOk;
    if (upbitListOk) {
      if (upbitBases.length > 0) {
        try {
          const fetchedUpbit = await clients.fetchUpbitTickers(upbitBases, bulk.bithumbUsdtKrw, effSignal);
          const upbitCooling = (clients.getCooldownSnapshot().upbit_krw ?? 0) > now();
          if (upbitCooling || fetchedUpbit.size === 0) {
            upbitTickersOk = false;
          } else {
            cachedUpbitTickers = fetchedUpbit;
          }
        } catch (error) {
          upbitTickersOk = false;
          if (effSignal.aborted) return false;
          log?.(`token-regime/alpha-control: Upbit 批量行情异常：${sanitizeTokenRegimeError(error)}`);
        }
      } else {
        cachedUpbitTickers = new Map();
      }
    }
    cachedUpbitTickersOk = upbitTickersOk;

    if (!canCommit(myEpoch, effSignal)) return false;

    const linkage = getWatchedLinkage();
    const updatedRecords: AlphaControlRecord[] = [];

    for (const { raw, trackPool } of selectedWithPool) {
      const prev = existingByKey.get(raw.alphaKey) ?? null;
      const bnSpot = bulk.bnSpotPriceByBase.get(raw.symbol) ?? null;
      const hasPriceMatchedBnSpot = bnSpot !== null
        && (raw.priceUsd === null || isPriceConsistent(bnSpot.priceUsd, raw.priceUsd, 'bn_spot'));

      const bitgetPerp = bitgetOk
        ? (bulk.bitgetPerpsByBase.get(raw.symbol) ?? null)
        : extractPrevBitgetPerp(prev, raw.symbol);
      const perp = buildPerpSummary({
        symbol: raw.symbol,
        anchorPrice: raw.priceUsd,
        marketCapUsd: raw.marketCapUsd,
        fdvUsd: raw.fdvUsd,
        perpSnapshot,
        bitgetPerp,
      });

      const refPrice = medianPositive([
        raw.priceUsd,
        ...perp.venueQuotes.map(v => v.price),
        hasPriceMatchedBnSpot && bnSpot ? bnSpot.priceUsd : null,
      ]);

      const { krw, totalSpotVol24hUsd, totalVol24hUsd } = buildKrwSummary({
        symbol: raw.symbol,
        refPrice,
        alphaVol24hUsd: raw.volume24hUsd ?? 0,
        dexVol24hUsd: prev?.dexVolume24hUsd ?? 0,
        totalPerpVol24hUsd: perp.totalPerpVol24hUsd,
        upbitFresh: upbitListOk && upbitTickersOk,
        bithumbFresh: bithumbOk,
        upbitMeta: upbitListOk ? (bulk.upbitKrwMetaByBase.get(raw.symbol) ?? null) : null,
        upbitTicker: upbitTickersOk ? (cachedUpbitTickers.get(raw.symbol) ?? null) : null,
        bithumbTicker: bithumbOk ? (bulk.bithumbKrwByBase.get(raw.symbol) ?? null) : null,
        prevKrw: prev?.krw ?? null,
      });

      const bnTags = bulk.bnTagsByBase.get(raw.symbol) ?? (bulk.bnMonitoringAssets.has(raw.symbol) ? ['Monitoring'] : []);
      const unlockLinkage = resolveWatchedLinkageForToken(
        {
          symbol: raw.symbol,
          evmChainId: raw.evmChainId,
          contractAddress: raw.contractAddress,
          circulatingSupply: raw.circulatingSupply,
        },
        linkage,
        at,
      );

      // 保留已有深扫结果并随最新 FDV/韩所占比同步游离 USD（若无则以 unpenetrated / UNKNOWN / null 诚实落盘，绝不伪造控盘率）
      const validFdv = raw.fdvUsd !== null && Number.isFinite(raw.fdvUsd) && raw.fdvUsd > 0 ? raw.fdvUsd : null;
      const buckets = prev?.deepScannedAt !== null && prev
        ? {
            ...prev.buckets,
            trueFloatMinUsd: validFdv !== null && prev.buckets.trueFloatMinPct !== null
              ? round2((validFdv * prev.buckets.trueFloatMinPct) / 100)
              : prev.buckets.trueFloatMinUsd,
            trueFloatMaxUsd: validFdv !== null && prev.buckets.trueFloatMaxPct !== null
              ? round2((validFdv * prev.buckets.trueFloatMaxPct) / 100)
              : prev.buckets.trueFloatMaxUsd,
            estimatedExternalFloatMaxUsd: validFdv !== null
              && prev.buckets.estimatedExternalFloatMaxPct !== null
              && prev.buckets.estimatedExternalFloatMaxPct !== undefined
              ? round2((validFdv * prev.buckets.estimatedExternalFloatMaxPct) / 100)
              : prev.buckets.estimatedExternalFloatMaxUsd,
            hiddenKoreanColdWalletSuspected: prev.buckets.koreanCexPct !== null
              ? (krw.krwSpotSharePct !== null && krw.krwSpotSharePct >= 35 && krw.krwSpotVol24hUsd >= 200_000 && prev.buckets.koreanCexPct < 1)
              : prev.buckets.hiddenKoreanColdWalletSuspected,
          }
        : createEmptyAlphaBuckets('unpenetrated', 'none', raw.holdersCount);
      const topHoldersPreview = prev?.deepScannedAt !== null && prev ? prev.topHoldersPreview : [];
      const security = prev?.deepScannedAt !== null && prev ? prev.security : createUnknownAlphaSecurity();
      const cycle = prev?.deepScannedAt !== null && prev ? prev.cycle : null;

      const record = evaluateAlphaControlToken({
        now: at,
        alphaKey: raw.alphaKey,
        alphaId: raw.alphaId,
        symbol: raw.symbol,
        name: raw.name,
        chainNorm: raw.chainNorm,
        chainIdRaw: raw.chainIdRaw,
        evmChainId: raw.evmChainId,
        contractAddress: raw.contractAddress,
        decimals: raw.decimals,
        listingTime: raw.listingTime,
        trackPool,
        onlineTge: raw.onlineTge,
        onlineAirdrop: raw.onlineAirdrop,
        alphaStatus: raw.alphaStatus,
        listingCex: raw.listingCex,
        cexCoinName: raw.cexCoinName,
        hasPriceMatchedBnSpot,
        bnTags,
        priceUsd: raw.priceUsd,
        marketCapUsd: raw.marketCapUsd,
        fdvUsd: raw.fdvUsd,
        circulatingSupply: raw.circulatingSupply,
        totalSupply: raw.totalSupply,
        alphaLiquidityUsd: raw.liquidityUsd,
        alphaVolume24hUsd: raw.volume24hUsd,
        dexLiquidityUsd: prev?.dexLiquidityUsd ?? null,
        dexVolume24hUsd: prev?.dexVolume24hUsd ?? null,
        dexTurnoverToLiq24h: prev?.dexTurnoverToLiq24h ?? null,
        totalSpotVol24hUsd,
        totalVol24hUsd,
        holdersCount: buckets.holderCount ?? raw.holdersCount,
        buckets,
        topHoldersPreview,
        security,
        perp,
        krw,
        cycle,
        unlockLinkage,
        discoveredAt: prev?.discoveredAt ?? at,
        deepScannedAt: prev?.deepScannedAt ?? null,
      });
      updatedRecords.push(record);
    }

    if (!canCommit(myEpoch, effSignal)) return false;

    store.upsertAlphaControlSnapshots(updatedRecords);
    store.saveAlphaControlMeta(buildMetaForSave({
      at,
      lastDiscoveryAt: at,
      universeTotal,
      inWindow45_90Count,
    }));
    internalVersion++;
    return true;
  }

  function pickDeepScanTargets(at: number, targetAlphaKey?: string | null): AlphaControlRecord[] {
    const snapshots = store.listAlphaControlSnapshots();
    if (snapshots.length === 0) return [];

    if (targetAlphaKey) {
      const hit = snapshots.find(s => s.alphaKey === targetAlphaKey);
      return hit ? [hit] : [];
    }

    const active = selectActiveSnapshots(snapshots, store.getAlphaControlMeta(), at);
    const candidates = active.filter(rec => {
      // 不浪费深扫配额给早期已确定的 G1 币安现货或 Alpha 下线/禁卖币
      if (isEarlyDeterministicReject(rec)) return false;
      if (isOldWashoutAlphaRecord(rec) && (oldWashoutKlineRetryAt.get(rec.alphaKey) ?? 0) > at) {
        return false;
      }
      const ttl = isOldWashoutAlphaRecord(rec)
        ? (rec.cycle !== null && (rec.cycle.isGraveyard || rec.cycle.isExtended180d || !rec.cycle.isSuffocatedWashout)
            ? ALPHA_OLD_WASHOUT_REJECT_TTL_MS
            : ALPHA_OLD_WASHOUT_DEEP_SCAN_TTL_MS)
        : deepScanTtlMs;
      return rec.deepScannedAt === null || at - rec.deepScannedAt >= ttl;
    });

    const priorityTier = (rec: AlphaControlRecord): number => {
      if (isOldWashoutAlphaRecord(rec)) return 4;
      const age = computeAlphaAgeDays(rec.listingTime, at);
      const in45_90 = isInAlphaDefaultWindow(age);
      const never = rec.deepScannedAt === null;
      if (in45_90 && never) return 0;
      if (in45_90 && !never) return 1;
      if (!in45_90 && never) return 2;
      return 3;
    };

    const sortCore = (a: AlphaControlRecord, b: AlphaControlRecord): number => {
      const ta = priorityTier(a);
      const tb = priorityTier(b);
      if (ta !== tb) return ta - tb;
      if (ta === 1 || ta === 3) {
        return (a.deepScannedAt ?? 0) - (b.deepScannedAt ?? 0) || a.alphaKey.localeCompare(b.alphaKey);
      }
      const tgeDiff = (b.onlineTge ? 1 : 0) - (a.onlineTge ? 1 : 0);
      if (tgeDiff !== 0) return tgeDiff;
      const perpDiff = (b.perp.perpVenues.length > 0 ? 1 : 0) - (a.perp.perpVenues.length > 0 ? 1 : 0);
      if (perpDiff !== 0) return perpDiff;
      return (b.totalVol24hUsd - a.totalVol24hUsd) || a.alphaKey.localeCompare(b.alphaKey);
    };

    const core01 = candidates.filter(r => { const t = priorityTier(r); return t === 0 || t === 1; }).sort(sortCore);
    const core23 = candidates.filter(r => { const t = priorityTier(r); return t === 2 || t === 3; }).sort(sortCore);
    const oldPool = candidates.filter(r => priorityTier(r) === 4).sort((a, b) => {
      const neverA = a.deepScannedAt === null ? 1 : 0;
      const neverB = b.deepScannedAt === null ? 1 : 0;
      if (neverA !== neverB) return neverB - neverA;
      if (a.deepScannedAt !== null && b.deepScannedAt !== null && a.deepScannedAt !== b.deepScannedAt) {
        return a.deepScannedAt - b.deepScannedAt;
      }
      const bnA = a.perp.hasBinancePerp ? 1 : 0;
      const bnB = b.perp.hasBinancePerp ? 1 : 0;
      if (bnA !== bnB) return bnB - bnA;
      return (b.perp.totalOiUsd - a.perp.totalOiUsd) || a.alphaKey.localeCompare(b.alphaKey);
    });

    // 45–90d 主队列有任何待扫时，old_washout 本批得 0 槽；追平后每批最多占 1 槽
    if (core01.length > 0) {
      return [...core01, ...core23].slice(0, deepScanBatchSize);
    }
    if (oldPool.length === 0) {
      return core23.slice(0, deepScanBatchSize);
    }
    const oldCap = deepScanBatchSize === 1 && core23.length > 0
      ? 0
      : Math.min(ALPHA_OLD_WASHOUT_BATCH_CAP, deepScanBatchSize);
    const pickedOld = oldPool.slice(0, oldCap);
    const pickedCore = core23.slice(0, Math.max(0, deepScanBatchSize - pickedOld.length));
    return [...pickedCore, ...pickedOld];
  }

  async function deepScanOneToken(
    seed: AlphaControlRecord,
    myEpoch: number,
    effSignal: AbortSignal,
  ): Promise<AlphaControlRecord | null> {
    const tokenSignal = anySignal([effSignal], perTokenBudgetMs);
    const perpSnapshot = getPerpSnapshot();
    const bitgetFresh = cachedDiscovery !== null && cachedDiscovery.bitgetOk !== false;
    const bitgetPerp = bitgetFresh
      ? (cachedDiscovery!.bitgetPerpsByBase.get(seed.symbol) ?? null)
      : extractPrevBitgetPerp(seed, seed.symbol);

    // ① 先算一次永续窗口以确定是否 Window B 需要单飞补查 Binance OI
    let perp = buildPerpSummary({
      symbol: seed.symbol,
      anchorPrice: seed.priceUsd,
      marketCapUsd: seed.marketCapUsd,
      fdvUsd: seed.fdvUsd,
      perpSnapshot,
      bitgetPerp,
    });
    const bnQuote = perp.venueQuotes.find(q => q.venue === 'Binance');
    if (perp.hasBinancePerp && bnQuote && bnQuote.oiUsd === null) {
      const bnOi = await clients.fetchBinanceOpenInterest(seed.symbol, tokenSignal).catch(() => null);
      if (bnOi) {
        perp = buildPerpSummary({
          symbol: seed.symbol,
          anchorPrice: seed.priceUsd,
          marketCapUsd: seed.marketCapUsd,
          fdvUsd: seed.fdvUsd,
          perpSnapshot,
          bitgetPerp,
          binanceOiOverride: bnOi,
        });
      }
    }

    if (!canCommit(myEpoch, effSignal) || tokenSignal.aborted) return null;

    const ageDaysNow = computeAlphaAgeDays(seed.listingTime, now());
    const trackPool = resolveAlphaTrackPool(ageDaysNow, seed.trackPool);
    const isOldWashout = trackPool === 'old_washout';
    const isNonEvmTarget = isNonEvmLightEligibleChain(seed.chainNorm, seed.evmChainId);

    // 对老币洗盘补充池执行 K 线先行短路：未处窒息洗盘/触及 15x 坟场或 180d>=10x 过热时，完全跳过 GoPlus/OKX/RPC
    let cycle: Awaited<ReturnType<AlphaControlClients['fetchDailyKlines']>> = null;
    let goplusRes: Awaited<ReturnType<AlphaControlClients['fetchGoPlusSecurity']>>;
    let okxRes: Awaited<ReturnType<AlphaControlClients['fetchOkxWeb3Holders']>>;
    let rawHolders: AlphaRawHolderInput[] = [];
    let penetrationSource: 'okx_web3_rpc' | 'okx_web3' | 'goplus_fallback' | 'none' = 'none';
    let rpcAttempted = false;
    let rpcSucceeded = false;
    let reusePriorHoldersAndSecurity = false;

    const fetchOnchainAndSecurity = () => Promise.all([
      seed.contractAddress
        ? clients.fetchGoPlusSecurity(seed.chainNorm, seed.contractAddress, tokenSignal).catch(() => ({
            ok: false,
            security: createUnknownAlphaSecurity(),
            fallbackHolders: [] as AlphaRawHolderInput[],
            error: 'GoPlus 异常',
          }))
        : Promise.resolve({
            ok: false,
            security: createUnknownAlphaSecurity(),
            fallbackHolders: [] as AlphaRawHolderInput[],
            error: null,
          }),
      seed.contractAddress
        ? clients.fetchOkxWeb3Holders(seed.chainNorm, seed.contractAddress, tokenSignal).catch(() => ({
            ok: false,
            supported: false,
            holderCount: null,
            holders: [] as AlphaRawHolderInput[],
            error: 'OKX Web3 异常',
          }))
        : Promise.resolve({
            ok: false,
            supported: false,
            holderCount: null,
            holders: [] as AlphaRawHolderInput[],
            error: null,
          }),
    ]);

    if (isOldWashout) {
      cycle = await clients.fetchDailyKlines({
        symbol: seed.symbol,
        hasBinancePerp: perp.hasBinancePerp,
        hasBitget: perp.perpVenues.includes('Bitget'),
        hasGate: perp.perpVenues.includes('Gate'),
        hasBybit: perp.perpVenues.includes('Bybit'),
        preferFullHistory: true,
        minExpectedDays: ageDaysNow ?? undefined,
        signal: tokenSignal,
      }).catch(() => null);

      if (!canCommit(myEpoch, effSignal) || tokenSignal.aborted) return null;

      if (cycle === null) {
        // 日线暂不可用：若已有旧快照则保留旧周期、链上结果与原 deepScannedAt（设 30m 重试退避），否则短路不耗 GoPlus/OKX/RPC
        reusePriorHoldersAndSecurity = seed.deepScannedAt !== null && seed.cycle !== null;
        if (reusePriorHoldersAndSecurity) {
          cycle = seed.cycle;
          oldWashoutKlineRetryAt.set(seed.alphaKey, now() + 30 * 60_000);
        }
        goplusRes = {
          ok: false,
          security: reusePriorHoldersAndSecurity ? seed.security : createUnknownAlphaSecurity(),
          fallbackHolders: [],
          error: null,
        };
        okxRes = { ok: false, supported: false, holderCount: seed.holdersCount, holders: [], error: null };
      } else if (cycle.isGraveyard || cycle.isExtended180d || !cycle.isSuffocatedWashout) {
        oldWashoutKlineRetryAt.delete(seed.alphaKey);
        // 明确触及坟场/过热或未处窒息洗盘：短路跳过 GoPlus/OKX/RPC 并重置旧持仓/安全防过期候选残留
        goplusRes = { ok: false, security: createUnknownAlphaSecurity(), fallbackHolders: [], error: null };
        okxRes = { ok: false, supported: false, holderCount: seed.holdersCount, holders: [], error: null };
      } else {
        oldWashoutKlineRetryAt.delete(seed.alphaKey);
        [goplusRes, okxRes] = await fetchOnchainAndSecurity();
      }
    } else {
      // ② GoPlus 合约安全 + ③ OKX Web3 Top100 + ④ 500d 日线 K 线并发（单币严格有界）
      const [[gp, ox], cyc] = await Promise.all([
        fetchOnchainAndSecurity(),
        clients.fetchDailyKlines({
          symbol: seed.symbol,
          hasBinancePerp: perp.hasBinancePerp,
          hasBitget: perp.perpVenues.includes('Bitget'),
          hasGate: perp.perpVenues.includes('Gate'),
          hasBybit: perp.perpVenues.includes('Bybit'),
          signal: tokenSignal,
        }).catch(() => null),
      ]);
      goplusRes = gp;
      okxRes = ox;
      cycle = cyc;
    }

    if (!canCommit(myEpoch, effSignal) || tokenSignal.aborted) return null;

    if (!reusePriorHoldersAndSecurity) {
      // 合并 GoPlus fallback isContract 提示映射（仅限 EVM 链，严禁给非 EVM 链注入未实证合约/EOA 标记）
      const holderAddrKey = (addr: string): string => {
        const trimmed = addr.trim();
        return EVM_ADDRESS_RE.test(trimmed) ? normalizeEvmAddress(trimmed) : trimmed;
      };
      const gpContractByAddr = new Map<string, boolean>();
      if (!isNonEvmTarget) {
        for (const h of goplusRes.fallbackHolders) {
          if (typeof h.isContract === 'boolean') {
            gpContractByAddr.set(holderAddrKey(h.address), h.isContract);
          }
        }
      }

      if (okxRes.ok && okxRes.holders.length > 0) {
        rawHolders = okxRes.holders.map(h => ({ ...h }));
        penetrationSource = 'okx_web3';
      } else if (goplusRes.fallbackHolders.length > 0) {
        rawHolders = goplusRes.fallbackHolders.map(h => ({ ...h }));
        penetrationSource = 'goplus_fallback';
      }

      // ③-B 对 ETH(1)/BSC(56)/Base(8453) Top 15 非已知标签地址执行批量 JSON-RPC eth_getCode/nonce 实证
      if (seed.evmChainId !== null && penetrationSource === 'okx_web3' && rawHolders.length > 0) {
        const sortedForRpc = [...rawHolders].sort((a, b) => b.pct - a.pct);
        const unknownEvmAddrs: string[] = [];
        for (const h of sortedForRpc) {
          if (preclassifyKnownHolderBucket(h) !== null) continue;
          if (!isValidEvmAddress(h.address)) continue;
          unknownEvmAddrs.push(normalizeEvmAddress(h.address));
          if (unknownEvmAddrs.length >= 15) break;
        }

        if (unknownEvmAddrs.length > 0) {
          rpcAttempted = true;
          const rpcRes = await clients.fetchEvmAddressProfiles(seed.evmChainId, unknownEvmAddrs, tokenSignal).catch(() => ({
            ok: false,
            profiles: new Map<string, { isContract: boolean; nonce: number }>(),
            endpointLabel: null,
            error: 'RPC 异常',
          }));
          if (rpcRes.ok) {
            rpcSucceeded = true;
            penetrationSource = 'okx_web3_rpc';
            for (const h of rawHolders) {
              if (!isValidEvmAddress(h.address)) continue;
              const norm = normalizeEvmAddress(h.address);
              const prof = rpcRes.profiles.get(norm);
              if (prof) {
                h.isContract = prof.isContract;
                h.nonce = prof.nonce;
              } else if (h.isContract === undefined || h.isContract === null) {
                const gpFlag = gpContractByAddr.get(norm);
                if (gpFlag !== undefined) h.isContract = gpFlag;
              }
            }
          } else {
            // RPC 失败降级使用 GoPlus holders[].is_contract 并标注 partial
            for (const h of rawHolders) {
              const gpFlag = gpContractByAddr.get(holderAddrKey(h.address));
              if (gpFlag !== undefined) h.isContract = gpFlag;
            }
          }
        } else {
          // 全部 Top 地址均已由已知标签桶覆蓋，无需发 RPC 即达 full
          rpcAttempted = true;
          rpcSucceeded = true;
          penetrationSource = 'okx_web3_rpc';
        }
      } else if (!isNonEvmTarget && rawHolders.length > 0) {
        for (const h of rawHolders) {
          if (h.isContract !== undefined && h.isContract !== null) continue;
          const gpFlag = gpContractByAddr.get(holderAddrKey(h.address));
          if (gpFlag !== undefined) h.isContract = gpFlag;
        }
      }
    }

    if (!canCommit(myEpoch, effSignal)) return null;

    const at = now();
    const refPrice = medianPositive([
      seed.priceUsd,
      ...perp.venueQuotes.map(v => v.price),
    ]);
    const upbitListOk = cachedDiscovery !== null && cachedDiscovery.upbitOk !== false;
    const upbitFresh = upbitListOk && cachedUpbitTickersOk;
    const bithumbFresh = cachedDiscovery !== null && cachedDiscovery.bithumbOk !== false;
    const { krw, totalSpotVol24hUsd, totalVol24hUsd } = buildKrwSummary({
      symbol: seed.symbol,
      refPrice,
      alphaVol24hUsd: seed.alphaVolume24hUsd ?? 0,
      dexVol24hUsd: seed.dexVolume24hUsd ?? 0,
      totalPerpVol24hUsd: perp.totalPerpVol24hUsd,
      upbitFresh,
      bithumbFresh,
      upbitMeta: upbitListOk ? (cachedDiscovery!.upbitKrwMetaByBase.get(seed.symbol) ?? null) : null,
      upbitTicker: upbitFresh ? (cachedUpbitTickers.get(seed.symbol) ?? null) : null,
      bithumbTicker: bithumbFresh ? (cachedDiscovery!.bithumbKrwByBase.get(seed.symbol) ?? null) : null,
      prevKrw: seed.krw,
    });

    const { buckets, topHoldersPreview } = reusePriorHoldersAndSecurity
      ? {
          buckets: {
            ...seed.buckets,
            hiddenKoreanColdWalletSuspected: seed.buckets.koreanCexPct !== null
              ? (krw.krwSpotSharePct !== null && krw.krwSpotSharePct >= 35 && krw.krwSpotVol24hUsd >= 200_000 && seed.buckets.koreanCexPct < 1)
              : seed.buckets.hiddenKoreanColdWalletSuspected,
          },
          topHoldersPreview: seed.topHoldersPreview,
        }
      : classifyAlphaHolderBuckets({
          chainNorm: seed.chainNorm,
          evmChainId: seed.evmChainId,
          holders: rawHolders,
          penetrationSource,
          rpcAttempted,
          rpcSucceeded,
          holderCount: okxRes.holderCount ?? goplusRes.security.holderCount ?? seed.holdersCount,
          fdvUsd: seed.fdvUsd,
          krwSpotSharePct: krw.krwSpotSharePct,
          krwSpotVol24hUsd: krw.krwSpotVol24hUsd,
        });

    const linkage = getWatchedLinkage();
    const unlockLinkage = resolveWatchedLinkageForToken(seed, linkage, at);

    const record = evaluateAlphaControlToken({
      now: at,
      alphaKey: seed.alphaKey,
      alphaId: seed.alphaId,
      symbol: seed.symbol,
      name: seed.name,
      chainNorm: seed.chainNorm,
      chainIdRaw: seed.chainIdRaw,
      evmChainId: seed.evmChainId,
      contractAddress: seed.contractAddress,
      decimals: seed.decimals,
      listingTime: seed.listingTime,
      trackPool,
      onlineTge: seed.onlineTge,
      onlineAirdrop: seed.onlineAirdrop,
      alphaStatus: seed.alphaStatus,
      listingCex: seed.listingCex,
      cexCoinName: seed.cexCoinName,
      hasPriceMatchedBnSpot: seed.hasPriceMatchedBnSpot,
      bnTags: seed.bnTags,
      priceUsd: seed.priceUsd,
      marketCapUsd: seed.marketCapUsd,
      fdvUsd: seed.fdvUsd,
      circulatingSupply: seed.circulatingSupply,
      totalSupply: seed.totalSupply,
      alphaLiquidityUsd: seed.alphaLiquidityUsd,
      alphaVolume24hUsd: seed.alphaVolume24hUsd,
      dexLiquidityUsd: seed.dexLiquidityUsd,
      dexVolume24hUsd: seed.dexVolume24hUsd,
      dexTurnoverToLiq24h: seed.dexTurnoverToLiq24h,
      totalSpotVol24hUsd,
      totalVol24hUsd,
      holdersCount: buckets.holderCount ?? seed.holdersCount,
      buckets,
      topHoldersPreview,
      security: goplusRes.security,
      perp,
      krw,
      cycle,
      unlockLinkage,
      discoveredAt: seed.discoveredAt,
      deepScannedAt: reusePriorHoldersAndSecurity ? seed.deepScannedAt : at,
    });

    if (!canCommit(myEpoch, effSignal)) return null;

    store.upsertAlphaControlSnapshots([record]);
    internalVersion++;

    if (record.inDefaultWindow && record.verdict === 'candidate') {
      try {
        options.onCandidateDiscovered?.(record, at);
      } catch (error) {
        log?.(`token-regime/alpha-control: 候选回调异常：${sanitizeTokenRegimeError(error)}`);
      }
    } else if (record.trackPool === 'old_washout' && record.verdict === 'candidate') {
      try {
        options.onOldWashoutDiscovered?.(record, at);
      } catch (error) {
        log?.(`token-regime/alpha-control: 老币洗盘候选回调异常：${sanitizeTokenRegimeError(error)}`);
      }
    }
    return record;
  }

  async function executeDeepScanBatch(
    opts: { targetAlphaKey?: string | null; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    if (silent || stopped || closed || !store.samplingEnabled()) return [];
    const myEpoch = scanEpoch;
    const effSignal = combinedSignal(opts.signal);
    if (effSignal.aborted) return [];

    const startedAt = now();
    if (!opts.targetAlphaKey) lastDeepScanAttemptAt = startedAt;

    const targets = pickDeepScanTargets(startedAt, opts.targetAlphaKey);
    if (targets.length === 0) return [];

    const scannedKeys: string[] = [];
    for (const seed of targets) {
      if (!canCommit(myEpoch, effSignal)) break;
      try {
        const result = await deepScanOneToken(seed, myEpoch, effSignal);
        if (result) scannedKeys.push(result.alphaKey);
      } catch (error) {
        if (!effSignal.aborted) {
          log?.(`token-regime/alpha-control: 深扫 ${seed.symbol} 失败：${sanitizeTokenRegimeError(error)}`);
        }
      }
    }

    if (scannedKeys.length > 0 && canCommit(myEpoch, effSignal)) {
      const at = now();
      store.saveAlphaControlMeta(buildMetaForSave({ at, lastDeepScanAt: at }));
      internalVersion++;
    }
    return scannedKeys;
  }

  async function runDiscovery(signal?: AbortSignal): Promise<boolean> {
    if (silent || stopped || closed || !store.samplingEnabled()) return false;
    if (activeDiscoveryPromise) return await untilAborted(activeDiscoveryPromise, signal).catch(() => false);
    const task = executeDiscovery(signal);
    activeDiscoveryPromise = task;
    try {
      return await task;
    } finally {
      if (activeDiscoveryPromise === task) activeDiscoveryPromise = null;
    }
  }

  async function runDeepScanBatch(
    opts: { targetAlphaKey?: string | null; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    if (silent || stopped || closed || !store.samplingEnabled()) return [];
    if (activeDeepBatchPromise && !opts.targetAlphaKey) {
      return await untilAborted(activeDeepBatchPromise, opts.signal).catch(() => []);
    }
    const task = executeDeepScanBatch(opts);
    if (!opts.targetAlphaKey) activeDeepBatchPromise = task;
    try {
      return await task;
    } finally {
      if (activeDeepBatchPromise === task) activeDeepBatchPromise = null;
    }
  }

  async function tick(signal?: AbortSignal): Promise<{ ranDiscovery: boolean; deepScannedKeys: string[] }> {
    if (silent || stopped || closed || !store.samplingEnabled()) {
      return { ranDiscovery: false, deepScannedKeys: [] };
    }
    if (activeTickPromise) {
      return await untilAborted(activeTickPromise, signal).catch(() => ({ ranDiscovery: false, deepScannedKeys: [] }));
    }
    const task = (async () => {
      const at = now();
      const storedMeta = store.getAlphaControlMeta();
      const lastDisc = Math.max(lastDiscoveryAttemptAt, storedMeta?.lastDiscoveryAt ?? 0);
      let ranDiscovery = false;
      if (lastDisc === 0 || at - lastDisc >= discoveryIntervalMs) {
        ranDiscovery = await runDiscovery(signal);
      }
      if (stopped || closed || !store.samplingEnabled() || signal?.aborted) {
        return { ranDiscovery, deepScannedKeys: [] };
      }
      const afterDisc = now();
      const lastDeep = Math.max(lastDeepScanAttemptAt, storedMeta?.lastDeepScanAt ?? 0);
      let deepScannedKeys: string[] = [];
      if (lastDeep === 0 || afterDisc - lastDeep >= deepScanIntervalMs) {
        deepScannedKeys = await runDeepScanBatch({ signal });
      }
      return { ranDiscovery, deepScannedKeys };
    })();
    activeTickPromise = task;
    try {
      return await task;
    } finally {
      if (activeTickPromise === task) activeTickPromise = null;
    }
  }

  async function refreshNow(
    opts: { alphaKey?: string | null; signal?: AbortSignal } = {},
  ): Promise<AlphaControlRefreshResult> {
    const targetAlphaKey = opts.alphaKey?.trim() || null;
    if (silent || stopped || closed || !store.samplingEnabled()) {
      return {
        refreshed: false,
        cooldownRemainingMs: 0,
        targetAlphaKey,
        state: buildStateView(),
      };
    }

    if (activeManualRefreshPromise) {
      return await untilAborted(activeManualRefreshPromise, opts.signal).catch(() => ({
        refreshed: false,
        cooldownRemainingMs: 0,
        targetAlphaKey,
        state: buildStateView(),
      }));
    }

    const at = now();
    const elapsed = at - lastManualRefreshAt;
    if (lastManualRefreshAt > 0 && elapsed < manualRefreshCooldownMs) {
      return {
        refreshed: false,
        cooldownRemainingMs: manualRefreshCooldownMs - elapsed,
        targetAlphaKey,
        state: buildStateView(),
      };
    }

    lastManualRefreshAt = at;
    const myEpoch = scanEpoch;
    const effSignal = combinedSignal(opts.signal);

    const task = (async (): Promise<AlphaControlRefreshResult> => {
      let ok = false;
      if (targetAlphaKey) {
        if (!store.getAlphaControlSnapshot(targetAlphaKey)) {
          await runDiscovery(effSignal);
        }
        const scanned = await runDeepScanBatch({ targetAlphaKey, signal: effSignal });
        ok = scanned.length > 0 && canCommit(myEpoch, effSignal);
      } else {
        const discOk = await runDiscovery(effSignal);
        const scanned = await runDeepScanBatch({ signal: effSignal });
        ok = (discOk || scanned.length > 0) && canCommit(myEpoch, effSignal);
      }
      return {
        refreshed: ok,
        cooldownRemainingMs: 0,
        targetAlphaKey,
        state: buildStateView(),
      };
    })();

    activeManualRefreshPromise = task;
    try {
      return await task;
    } finally {
      if (activeManualRefreshPromise === task) activeManualRefreshPromise = null;
    }
  }

  return {
    version() {
      return internalVersion;
    },

    isSilent() {
      return silent;
    },

    stateView(query) {
      return buildStateView(query);
    },

    candidateInDefaultWindowCount() {
      return buildStateView().counts.candidateInDefaultWindow;
    },

    tick,
    refreshNow,
    runDiscovery,
    runDeepScanBatch,

    notifySamplingChanged(enabled: boolean) {
      scanEpoch++;
      internalVersion++;
      if (!enabled) {
        samplingAbortController.abort(new Error('alpha-control sampling paused'));
      } else if (samplingAbortController.signal.aborted) {
        samplingAbortController = new AbortController();
      }
    },

    notifyWriteEpochChanged() {
      internalVersion++;
    },

    shutdown() {
      if (stopped) return;
      stopped = true;
      scanEpoch++;
      stopController.abort(new Error('alpha-control shutdown'));
    },

    async close() {
      if (closed) return;
      closed = true;
      this.shutdown();
      await ownedClients?.close();
    },
  };
}
