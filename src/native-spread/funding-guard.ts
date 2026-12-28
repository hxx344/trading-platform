import { VENUE_NAMES, VENUE_SETTLE_ASSET, type SettleAsset, type Venue } from '../contracts.ts';
import { PEPE_SYMBOL, nativePairSupported, verifiedPepeLeg } from '../live/pepe-units.ts';
import { isVenueExcludedTicker, knownEquityTickerOf, nativeVenueSymbol, verifiedEquityBase } from '../live/native-symbols.ts';
import { FUNDING_RULE_VENUES, type NativeFundingGuard, type NativePair } from '../native-contracts.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';

export interface FundingSignal {
  gapPct: number;
  identity: string;
  longAnnPct?: number;
  shortAnnPct?: number;
  longSettle?: SettleAsset;
  shortSettle?: SettleAsset;
  crossSettlement?: boolean;
  periodKey?: string;
}

export type FundingQuoteRow = Pick<PerpetualQuote,
  'exchange' | 'symbol' | 'base' | 'quoteCurrency' | 'multiplier' | 'collateralCurrency' | 'assetClass' | 'comparable'
  | 'historyIdentity' | 'listedAt' | 'delisting' | 'delistingAt' | 'fundingAt' | 'fundingRate' | 'fundingIntervalHours'
  | 'nextFundingAt' | 'bidAskAt' | 'identitySource' | 'identityVerified' | 'reduceOnly' | 'counterCurrency'> & { rawBase?: string; contractKind?: string; settlementCurrency?: string };

export type FundingQuoteReader = (exchange: string, symbol: string) => FundingQuoteRow | undefined;

/** 整点资金费结算后 [00m00s .. 04m00s] UTC 主动市价/Taker 平仓防踩踏冻结窗口（4 分钟）。 */
export const POST_SETTLEMENT_FREEZE_WINDOW_MS = 4 * 60_000;
/** 同一结算周期内区分连续多期资金费采样的时间桶（60 秒），跨结算整点（nextFundingAt 推进）立即计新期。 */
export const FUNDING_STREAK_SAMPLE_BUCKET_MS = 60_000;

function matchesVenueSettlement(venue: Venue, q: FundingQuoteRow): boolean {
  const settle = VENUE_SETTLE_ASSET[venue];
  const quoteOk = q.quoteCurrency === settle
    || (venue === 'hyperliquid' && q.quoteCurrency === 'USDT' && (q.settlementCurrency === undefined || q.settlementCurrency === 'USDC'));
  if (!quoteOk) return false;
  if (q.collateralCurrency !== undefined && q.collateralCurrency !== settle) return false;
  if (q.settlementCurrency !== undefined && q.settlementCurrency !== settle) return false;
  return true;
}

function matchesAssetIdentity(venue: Venue, expectedExchange: string, expectedSymbol: string, base: string, q: FundingQuoteRow): boolean {
  if ((q.multiplier ?? 1) !== 1) return false;
  if (q.assetClass === 'crypto') {
    if (q.base !== base || (q.rawBase !== undefined && q.rawBase !== base)) return false;
    if (isVenueExcludedTicker(venue, base)) return false;
    return true;
  }
  if (q.assetClass === 'equity') {
    if (knownEquityTickerOf(base) !== base) return false;
    if (venue !== 'variational' && verifiedEquityBase(expectedExchange, expectedSymbol) !== base) return false;
    if (q.base !== base && q.base !== `EQUITY:${base}`) return false;
    if (q.rawBase !== undefined && q.rawBase !== base) return false;
    return true;
  }
  return false;
}

/** Read both sides synchronously from the connected monitor. No REST fallback at the send boundary. */
export function fundingSignal(pair: NativePair, read: FundingQuoteReader, now: number): FundingSignal | null {
  if (!nativePairSupported(pair.symbol, pair.longVenue, pair.shortVenue)
    || !FUNDING_RULE_VENUES.includes(pair.longVenue) || !FUNDING_RULE_VENUES.includes(pair.shortVenue) || pair.longVenue === pair.shortVenue) {
    return null;
  }
  const base = pair.symbol.slice(0, -4);
  const pepe = pair.symbol === PEPE_SYMBOL && (pair.longVenue === 'binance' || pair.shortVenue === 'binance');
  const rates: number[] = [], identities: unknown[] = [], nexts: number[] = [], fundingStamps: number[] = [];
  let expectedAssetClass: 'crypto' | 'equity' | null = null;
  for (const venue of [pair.longVenue, pair.shortVenue]) {
    const symbol = nativeVenueSymbol(venue, pair.symbol);
    let q = read(venue, symbol);
    let expectedExchange: string = venue;
    if (!q && venue === 'hyperliquid' && symbol.startsWith('io:')) {
      q = read('entropy', symbol);
      if (q) expectedExchange = 'entropy';
    }
    if (!q || q.exchange !== expectedExchange || q.symbol !== symbol
      || !(pepe ? verifiedPepeLeg(q) : matchesAssetIdentity(venue, expectedExchange, symbol, base, q))
      || q.comparable === false || q.delisting || (q.delistingAt ?? 0) > 0
      || !q.historyIdentity || q.contractKind === 'quanto'
      || !matchesVenueSettlement(venue, q)) return null;
    const legClass = q.assetClass === 'equity' ? 'equity' : 'crypto';
    if (expectedAssetClass !== null && expectedAssetClass !== legClass) return null;
    expectedAssetClass = legClass;
    const { fundingAt, fundingRate, fundingIntervalHours: hours, nextFundingAt: next, bidAskAt } = q;
    if (!fundingAt || !bidAskAt || !next || !hours || fundingRate == null
      || ![fundingAt, bidAskAt, next, hours, fundingRate, now].every(Number.isFinite)
      || fundingAt > now + 1000 || now - fundingAt > 120_000 || bidAskAt > now + 1000 || now - bidAskAt > 30_000
      || hours < 1 || hours > 24 || next <= now || fundingAt < next - hours * 3_600_000 || Math.abs(fundingRate) > 1) return null;
    rates.push(fundingRate * 8760 / hours);
    identities.push([q.historyIdentity, q.listedAt ?? null]);
    nexts.push(next);
    fundingStamps.push(fundingAt);
  }
  const longAnnPct = rates[0]! * 100;
  const shortAnnPct = rates[1]! * 100;
  const longSettle = VENUE_SETTLE_ASSET[pair.longVenue];
  const shortSettle = VENUE_SETTLE_ASSET[pair.shortVenue];
  const sampleBucket = Math.floor(Math.max(fundingStamps[0]!, fundingStamps[1]!) / FUNDING_STREAK_SAMPLE_BUCKET_MS);
  return {
    gapPct: shortAnnPct - longAnnPct,
    identity: JSON.stringify(identities),
    longAnnPct,
    shortAnnPct,
    longSettle,
    shortSettle,
    crossSettlement: longSettle !== shortSettle,
    periodKey: `${nexts[0]}:${nexts[1]}:${sampleBucket}`,
  };
}

export interface FundingPaybackEvaluation {
  allowed: boolean;
  /** 正基差（足以覆盖摩擦）与正净资金费率共振，零回本期直接放行。 */
  resonant: boolean;
  openBasisBps: number;
  roundTripFeeBps: number;
  entryCostBps: number;
  hourlyCarryBps: number;
  paybackHours: number;
  maxPaybackHours: number;
  reason?: string;
}

/**
 * 进场基差 + 费率耦合准入（回本期门禁）：
 * - 正开仓基差（覆盖往返摩擦）+ 正净资金费率共振时，`entryCostBps = 0`，立即放行；
 * - 逆向开仓基差 + 往返手续费须在 `maxPaybackHours` 的预期净资金费内回本，否则拒绝建仓。
 */
export function evaluateFundingPayback({
  openSpreadPercent,
  netAnnPct,
  maxPaybackHours,
  roundTripFeeBps = 0,
}: {
  openSpreadPercent: string | number;
  netAnnPct: number;
  maxPaybackHours: number;
  roundTripFeeBps?: number;
}): FundingPaybackEvaluation {
  const spreadPct = typeof openSpreadPercent === 'number' ? openSpreadPercent : Number(openSpreadPercent);
  const openBasisBps = spreadPct * 100;
  const feeBps = Number.isFinite(roundTripFeeBps) && roundTripFeeBps > 0 ? roundTripFeeBps : 0;
  const hourlyCarryBps = (netAnnPct * 100) / 8760;
  if (!Number.isFinite(openBasisBps) || !Number.isFinite(netAnnPct) || !Number.isFinite(maxPaybackHours) || maxPaybackHours <= 0) {
    return {
      allowed: false, resonant: false, openBasisBps, roundTripFeeBps: feeBps,
      entryCostBps: Infinity, hourlyCarryBps, paybackHours: Infinity, maxPaybackHours,
      reason: '回本期门禁参数或实时基差/费率无效，暂不建仓',
    };
  }
  const entryCostBps = Math.max(0, -openBasisBps + feeBps);
  const resonant = openBasisBps >= feeBps && netAnnPct > 0;
  if (entryCostBps <= 0) {
    if (netAnnPct > 0) {
      return {
        allowed: true, resonant, openBasisBps, roundTripFeeBps: feeBps,
        entryCostBps: 0, hourlyCarryBps, paybackHours: 0, maxPaybackHours,
      };
    }
    return {
      allowed: false, resonant: false, openBasisBps, roundTripFeeBps: feeBps,
      entryCostBps: 0, hourlyCarryBps, paybackHours: Infinity, maxPaybackHours,
      reason: `当前净年化费差 ${netAnnPct.toFixed(2)}% 非正，未形成正费率共振，暂不建仓`,
    };
  }
  if (hourlyCarryBps <= 0) {
    return {
      allowed: false, resonant: false, openBasisBps, roundTripFeeBps: feeBps,
      entryCostBps, hourlyCarryBps, paybackHours: Infinity, maxPaybackHours,
      reason: `进场成本 ${entryCostBps.toFixed(1)} bp 且净资金费率非正（${netAnnPct.toFixed(2)}%），无法回本`,
    };
  }
  const paybackHours = entryCostBps / hourlyCarryBps;
  if (paybackHours > maxPaybackHours) {
    return {
      allowed: false, resonant: false, openBasisBps, roundTripFeeBps: feeBps,
      entryCostBps, hourlyCarryBps, paybackHours, maxPaybackHours,
      reason: `预计回本周期 ${paybackHours.toFixed(1)} 小时超过上限 ${maxPaybackHours} 小时（进场成本 ${entryCostBps.toFixed(1)} bp，每小时净资费 ${hourlyCarryBps.toFixed(2)} bp）`,
    };
  }
  return {
    allowed: true, resonant: false, openBasisBps, roundTripFeeBps: feeBps,
    entryCostBps, hourlyCarryBps, paybackHours, maxPaybackHours,
  };
}

export type CloseFreezeReason = 'normal' | 'stop' | 'emergency' | 'liquidation' | 'adl';

export interface SettlementCloseFreezeResult {
  frozen: boolean;
  exempt: boolean;
  exemption?: CloseFreezeReason | 'passive_maker';
  offsetInHourMs: number;
  remainingMs: number;
  reason?: string;
}

/**
 * 整点结算后 `[00m00s .. 04m00s] UTC` 主动市价/Taker 平仓冻结判定。
 * L084 铁律：人工急停 `stop` / `emergency`、强平减险 `liquidation`、ADL 紧急 `reduceOnly` 单（`adl`）及被动挂单平仓 100% 豁免！
 */
export function evaluateSettlementCloseFreeze({
  nowMs,
  enabled,
  reason = 'normal',
  isPassiveMaker = false,
}: {
  nowMs: number;
  enabled: boolean;
  reason?: CloseFreezeReason;
  isPassiveMaker?: boolean;
}): SettlementCloseFreezeResult {
  const offsetInHourMs = ((Math.trunc(nowMs) % 3_600_000) + 3_600_000) % 3_600_000;
  if (reason === 'stop' || reason === 'emergency' || reason === 'liquidation' || reason === 'adl') {
    return { frozen: false, exempt: true, exemption: reason, offsetInHourMs, remainingMs: 0 };
  }
  if (isPassiveMaker) {
    return { frozen: false, exempt: true, exemption: 'passive_maker', offsetInHourMs, remainingMs: 0 };
  }
  if (!enabled || offsetInHourMs > POST_SETTLEMENT_FREEZE_WINDOW_MS) {
    return { frozen: false, exempt: false, offsetInHourMs, remainingMs: 0 };
  }
  const remainingMs = POST_SETTLEMENT_FREEZE_WINDOW_MS - offsetInHourMs + 1;
  const remainSec = Math.max(1, Math.ceil(remainingMs / 1000));
  return {
    frozen: true,
    exempt: false,
    offsetInHourMs,
    remainingMs,
    reason: `整点结算后 00:00–04:00 UTC 暂停主动市价/Taker 平仓防踩踏（剩余约 ${remainSec} 秒；急停/强平/ADL 豁免）`,
  };
}

export interface NegativeFundingStreakState {
  count: number;
  lastPeriodKey: string | null;
}

export interface NegativeFundingStreakEvaluation {
  state: NegativeFundingStreakState;
  requiredPeriods: number;
  belowExitThreshold: boolean;
  shouldExit: boolean;
}

/**
 * 连续多期（`2..6` 期，未配置时保持旧版 1 期即时触发兼容）负净费率/低于退出阈值确认状态机。
 */
export function advanceNegativeFundingStreak(
  prev: NegativeFundingStreakState | undefined,
  input: {
    gapPct: number;
    closeAnnPct: number;
    negativeExitPeriods?: number;
    periodKey?: string;
  },
): NegativeFundingStreakEvaluation {
  const requiredPeriods = input.negativeExitPeriods ?? 1;
  if (input.gapPct > input.closeAnnPct) {
    return {
      state: { count: 0, lastPeriodKey: null },
      requiredPeriods,
      belowExitThreshold: false,
      shouldExit: false,
    };
  }
  const key = input.periodKey ?? null;
  const samePeriod = key !== null && prev !== undefined && prev.lastPeriodKey === key && prev.count > 0;
  const count = samePeriod ? prev.count : (prev?.count ?? 0) + 1;
  return {
    state: { count, lastPeriodKey: key },
    requiredPeriods,
    belowExitThreshold: true,
    shouldExit: count >= requiredPeriods,
  };
}

export interface FundingSwitchSignal {
  longVenue: Venue;
  shortVenue: Venue;
  gapPct: number;
  singleLegSwitch: boolean;
  note: string;
}

export function detectFundingLegSwitchFromSignal(
  current: NativePair,
  currentGapPct: number,
  guard: Pick<NativeFundingGuard, 'openAnnPct'>,
  readSignal: (pair: NativePair) => FundingSignal | null,
  candidateVenues: readonly Venue[] = FUNDING_RULE_VENUES,
  minImprovementPct = 5,
): FundingSwitchSignal | null {
  const venues = candidateVenues.filter(v => FUNDING_RULE_VENUES.includes(v));
  let best: FundingSwitchSignal | null = null;
  for (const longVenue of venues) {
    for (const shortVenue of venues) {
      if (longVenue === shortVenue) continue;
      if (longVenue === current.longVenue && shortVenue === current.shortVenue) continue;
      const singleLegSwitch = longVenue === current.longVenue || shortVenue === current.shortVenue;
      const signal = readSignal({ symbol: current.symbol, longVenue, shortVenue });
      if (!signal || !Number.isFinite(signal.gapPct) || signal.gapPct < guard.openAnnPct || signal.gapPct - currentGapPct < minImprovementPct) continue;
      const beatsBest = !best
        || (singleLegSwitch && !best.singleLegSwitch && signal.gapPct >= best.gapPct - 2)
        || (!singleLegSwitch && best.singleLegSwitch ? signal.gapPct > best.gapPct + 2 : signal.gapPct > best.gapPct);
      if (beatsBest) {
        best = {
          longVenue,
          shortVenue,
          gapPct: Math.round(signal.gapPct * 100) / 100,
          singleLegSwitch,
          note: `建议换腿：${VENUE_NAMES[longVenue]} 多 / ${VENUE_NAMES[shortVenue]} 空（实时净年化 +${signal.gapPct.toFixed(1)}%）`,
        };
      }
    }
  }
  return best;
}

/**
 * 当持有组合连续多期负费率/低于退出阈值时，扫描同标的可选场所是否具备正净费率换腿机会（优先单腿换仓以减半摩擦）。
 */
export function detectFundingLegSwitch(
  current: NativePair,
  currentGapPct: number,
  guard: Pick<NativeFundingGuard, 'openAnnPct'>,
  read: FundingQuoteReader,
  now: number,
  candidateVenues: readonly Venue[] = FUNDING_RULE_VENUES,
  minImprovementPct = 5,
): FundingSwitchSignal | null {
  return detectFundingLegSwitchFromSignal(current, currentGapPct, guard, pair => fundingSignal(pair, read, now), candidateVenues, minImprovementPct);
}
