// CrossEx 通用双腿组合模型、常用预设、符号解析、FX 折算与账本归属兼容层。
// 零破坏兼容既有 GATE/BINANCE/OKX KORU 账本（owned 仅镜像 3 个旧 KORU 合约，ownedBySymbol 覆盖全量 9 所合约）。
import { pepeHedge, pepeOpeningIssue, pepeUnits } from './pepe.ts';
import Decimal from '../vendor/decimal.mjs';
import {
  ALL_VENUES,
  LEGACY_VENUES,
  MARKET_ORDER_VENUES,
  MARKET_SUPPORTED_VENUES,
  isMakerMode,
  isMarketOrderVenue,
  isTradingVenue,
  isMarketSupportedVenue,
  usesMarketHedge,
  usesQueuePricing,
  type Account,
  type HedgeOrderType,
  type Intent,
  type Job,
  type LegacyVenue,
  type LegSide,
  type LegSpec,
  type MakerLeg,
  type PairConfig,
  type Plan,
  type PositionDetail,
  type ShortVenue,
  type Venue,
} from './types.ts';
export { MARKET_ORDER_VENUES, MARKET_SUPPORTED_VENUES, isMarketOrderVenue, isMarketSupportedVenue };
import type { Tier } from './market.ts';

const D = Decimal.clone({ precision: 64 });
const SYMBOL_RE = /^([A-Z]+)_FUTURE_([A-Z0-9]+)_([A-Z0-9]+)$/;
const ASTER_SYMBOL_RE = /^(ASTER)_FUTURE_([A-Z0-9\p{Script=Han}]{1,64})_(USDT)$/u;
const VENUE_SET: ReadonlySet<string> = new Set(ALL_VENUES);
const LEGACY_SET: ReadonlySet<string> = new Set(LEGACY_VENUES);

export const legacyKoruSymbol = (venue: LegacyVenue): string => `${venue}_FUTURE_KORU_USDT`;

export const isVenue = (raw: unknown): raw is Venue => typeof raw === 'string' && VENUE_SET.has(raw);
export const isLegacyVenue = (raw: unknown): raw is LegacyVenue => typeof raw === 'string' && LEGACY_SET.has(raw);

export interface ParsedSymbol {
  symbol: string;
  venue: Venue;
  base: string;
  quote: string;
}

export function parseSymbolInfo(symbol: unknown): ParsedSymbol | null {
  if (typeof symbol !== 'string') return null;
  const match = SYMBOL_RE.exec(symbol) ?? ASTER_SYMBOL_RE.exec(symbol);
  if (!match) return null;
  const venue = match[1];
  if (!isVenue(venue)) return null;
  return { symbol, venue, base: match[2], quote: match[3] };
}

export function isTradingSymbol(venue: Venue, symbol: string): boolean {
  const info = parseSymbolInfo(symbol);
  return isTradingVenue(venue) && info?.venue === venue && supportsQuote(info);
}

export function isTradingPair(pair: PairConfig): boolean {
  return [pair.legA, pair.legB].every(leg => isTradingSymbol(leg.venue, leg.symbol));
}

export const limitOnlyVenue = (venue: Venue) => venue === 'LIGHTER' || venue === 'HYPERLIQUID' || venue === 'ASTER';
export const hasLimitOnlyLeg = (pair: PairConfig) => limitOnlyVenue(pair.legA.venue) || limitOnlyVenue(pair.legB.venue);

export const requiresSpreadValuation = (pair: PairConfig) =>
  [pair.legA, pair.legB].some(l => l.venue === 'HYPERLIQUID' || l.venue === 'ASTER');

// 跨币等量多空的 Maker 报价依赖两侧实时估值，平仓也不能用 1 代替未知汇率。
export function makerSpreadNeedsFx(pair: PairConfig) {
  return requiresSpreadValuation(pair) &&
    pair.ratioMode === 'qty' && pair.legA.side !== pair.legB.side &&
    quoteCoinOf(pair.legA.symbol) !== quoteCoinOf(pair.legB.symbol);
}

export const MISSING_SPREAD_FX = '跨币挂单缺少 USDC 或 USDT 折 USD 实时估值，请刷新账户后重新预览';

export function genericMarketHedgeIssue(
  pair: PairConfig,
  mode: Plan['mode'],
  makerLeg?: MakerLeg,
  mandate?: Plan['dividendMandate'],
): string | undefined {
  if (!isTradingPair(pair)) return READ_ONLY_MARKET;
  if (!isMakerMode(mode)) return '仅普通 Maker 或 RPI 模式支持市价对冲';
  if (mandate) return '除息任务暂不支持通用市价对冲，请使用限价 IOC';
  if (isLegacyKoruPair(pair) && (makerLeg ?? 'A') === 'A') {
    return pair.legB.venue === 'BINANCE'
      ? '旧版 Gate/Binance KORU 已默认市价对冲，无需单独开启'
      : '旧版 Gate/OKX KORU 维持限价 IOC 对冲';
  }
  if (koreaPair(pair) || pair.ratioMode !== 'qty') return '名义配比或 KORU/EWY 组合暂不支持市价对冲，请使用限价 IOC';
  const unitIssue = pepeOpeningIssue(pair);
  if (unitIssue) return unitIssue;
  const { hedgeSpec } = resolveRoleSpecs(pair, makerLeg === 'B' ? 'B' : 'A');
  if (!isMarketOrderVenue(hedgeSpec.venue)) {
    return `${VENUE_NAME[hedgeSpec.venue]} 不支持市价对冲，请使用限价 IOC`;
  }
  return undefined;
}

export function canUseGenericMarketHedge(
  pair: PairConfig,
  mode: Plan['mode'],
  makerLeg?: MakerLeg,
  mandate?: Plan['dividendMandate'],
): boolean {
  return genericMarketHedgeIssue(pair, mode, makerLeg, mandate) === undefined;
}

export function usesGenericMarketHedge(
  plan: Pick<Plan, 'mode' | 'short' | 'pair' | 'makerLeg' | 'hedgeOrderType' | 'dividendMandate'>,
): boolean {
  if (plan.hedgeOrderType !== 'market') return false;
  return canUseGenericMarketHedge(resolvePair(plan), plan.mode, plan.makerLeg, plan.dividendMandate);
}

export function usesAnyMarketHedge(
  plan: Pick<Plan, 'mode' | 'short' | 'pair' | 'makerLeg' | 'hedgeOrderType' | 'dividendMandate'>,
): boolean {
  return usesMarketHedge(plan) || usesGenericMarketHedge(plan);
}

export function pairModeIssue(
  pair: PairConfig,
  mode: Plan['mode'],
  makerLeg?: MakerLeg,
  mandate?: Plan['dividendMandate'],
  hedgeOrderType?: HedgeOrderType,
) {
  // 除息专用 xyz 授权由服务端单独核对。普通组合和 URL 不能提供授权。
  const restricted = (leg: LegSpec) => limitOnlyVenue(leg.venue) &&
    !(leg === pair.legA && leg.venue === 'HYPERLIQUID' && mandate?.nativeA === 'xyz:' + baseCoinOf(leg.symbol));
  const label = (leg: LegSpec) => VENUE_NAME[leg.venue];
  if (!isMakerMode(mode)) {
    const leg = [pair.legA, pair.legB].find(restricted);
    if (leg) return label(leg) + ' 不支持双 FOK，请使用 Maker + IOC';
  }
  const maker = makerLeg === 'B' ? pair.legB : pair.legA;
  if (mode === 'rpi' && restricted(maker)) {
    return label(maker) + ' 不支持 RPI 挂单，请使用普通 Maker 或切换至支持 RPI 的挂单腿';
  }
  if (hedgeOrderType === 'market') {
    const marketIssue = genericMarketHedgeIssue(pair, mode, makerLeg, mandate);
    if (marketIssue) return marketIssue;
  }
}

export const READ_ONLY_MARKET = '仅供查看行情，未开放交易';

const VENUE_QUOTES: Readonly<Record<Venue, ReadonlySet<string>>> = {
  GATE: new Set(['USDT', 'USDC']),
  BINANCE: new Set(['USDT', 'USDC']),
  OKX: new Set(['USDT', 'USDC']),
  BYBIT: new Set(['USDT', 'USDC']),
  HYPERLIQUID: new Set(['USDC']),
  DERIBIT: new Set(['USDC']),
  LIGHTER: new Set(['USDC']),
  ASTER: new Set(['USDT']),
  KRAKEN: new Set(['USD']),
};

export function supportsQuote({ venue, quote }: ParsedSymbol): boolean {
  return VENUE_QUOTES[venue]?.has(quote) === true;
}

export const isHyperliquidTag = (tag: unknown): tag is '' | 'xyz' | 'para' | 'io' =>
  tag === '' || tag === 'xyz' || tag === 'para' || tag === 'io';

export const isValidCrossExSymbol = (symbol: unknown): symbol is string => parseSymbolInfo(symbol) !== null;
export const baseCoinOf = (symbol: string): string | null => parseSymbolInfo(symbol)?.base ?? null;
export const quoteCoinOf = (symbol: string): string | null => parseSymbolInfo(symbol)?.quote ?? null;

export function intentSymbol(intent: Pick<Intent, 'venue' | 'symbol'>): string {
  if (intent.symbol) return intent.symbol;
  if (isLegacyVenue(intent.venue)) return legacyKoruSymbol(intent.venue);
  throw new Error(`委托缺少合约代码（${intent.venue}）`);
}

export const openOrderSide = (side: LegSide): 'BUY' | 'SELL' => side === 'LONG' ? 'BUY' : 'SELL';
export const closeOrderSide = (side: LegSide): 'BUY' | 'SELL' => side === 'LONG' ? 'SELL' : 'BUY';
export const signedFactor = (side: LegSide): 1 | -1 => side === 'LONG' ? 1 : -1;

export const PAIR_PRESETS: readonly PairConfig[] = [
  {
    id: 'gate-bn-koru-1x',
    label: 'Gate KORU 多 + BN KORU 空 (1:1)',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  },
  {
    id: 'gate-okx-koru-1x',
    label: 'Gate KORU 多 + OKX KORU 空 (1:1)',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_KORU_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  },
  {
    id: 'bn-koru-gate-ewy-3x',
    label: 'BN KORU 空 + Gate EWY 多 (1:3)',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  },
  {
    id: 'bn-koru-bn-ewy-3x',
    label: 'BN KORU 空 + BN EWY 多 (1:3)',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  },
  {
    id: 'bn-koru-okx-ewy-3x',
    label: 'BN KORU 空 + OKX EWY 多 (1:3)',
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_EWY_USDT', side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  },
];

export function legacyKoruPair(short: ShortVenue): PairConfig {
  return PAIR_PRESETS.find(p => isLegacyKoruPair(p) && p.legB.venue === short) ?? PAIR_PRESETS[0];
}

export const defaultPair = (): PairConfig => PAIR_PRESETS[0];

export function splitKoruOpen(plan: Plan) {
  return plan.action === 'open' && !plan.dividendMandate && !plan.korea &&
    isLegacyKoruPair(resolvePair(plan)) && new D(plan.qty).gt(plan.slice);
}

function quantityPlan(plan: Plan) {
  const pair = resolvePair(plan);
  return !plan.dividendMandate && !plan.korea && pair.ratioMode === 'qty' && isTradingPair(pair);
}

export function splitOpenPlan(plan: Plan) {
  return plan.action === 'open' && quantityPlan(plan) && new D(plan.qty).gt(plan.slice);
}

export type PairResidualState =
  | { kind: 'matched'; pairedQtyA: string; pairedQtyB: string }
  | { kind: 'abnormal'; reason: string }
  | {
    kind: 'residual';
    pairedQtyA: string;
    pairedQtyB: string;
    residualQty: string;
    hedgeQty: string;
    residualSide: 'long' | 'short';
    excessLeg: LegSpec;
    missingLeg: LegSpec;
    reduceOrder: { venue: Venue; symbol: string; side: 'BUY' | 'SELL'; reduceOnly: true; qty: string };
    hedgeOrder: { venue: Venue; symbol: string; side: 'BUY' | 'SELL'; reduceOnly: false; qty: string };
  };

/** 仅限数量配比（ratioMode === 'qty'）双腿组合的残腿计算；浏览器与执行端共用。 */
export function residualInfoForPair(ownedMap: Readonly<Record<string, string>>, pair: PairConfig): PairResidualState {
  if (pair.ratioMode !== 'qty') {
    return { kind: 'abnormal', reason: '名义配比组合请使用调仓卡片对齐' };
  }
  let ratio: Decimal;
  let signedA: Decimal;
  let signedB: Decimal;
  try {
    ratio = new D(pair.ratio);
    signedA = new D(ownedMap[pair.legA.symbol] ?? '0');
    signedB = new D(ownedMap[pair.legB.symbol] ?? '0');
  } catch {
    return { kind: 'abnormal', reason: '持仓数量或配比格式无效，请人工核查' };
  }
  if (!ratio.isFinite() || !ratio.gt(0) || !signedA.isFinite() || !signedB.isFinite()) {
    return { kind: 'abnormal', reason: '持仓数量或配比无效，请人工核查' };
  }
  if ((!signedA.isZero() && !signedA.times(signedFactor(pair.legA.side)).gt(0))
    || (!signedB.isZero() && !signedB.times(signedFactor(pair.legB.side)).gt(0))) {
    return { kind: 'abnormal', reason: '持仓方向与组合配置不符，请到 CrossEx 人工核查' };
  }
  const absA = signedA.abs();
  const absB = signedB.abs();
  const expectedB = absA.times(ratio);
  if (expectedB.eq(absB)) {
    return { kind: 'matched', pairedQtyA: absA.toFixed(), pairedQtyB: absB.toFixed() };
  }
  const excessIsA = expectedB.gt(absB);
  const excessLeg = excessIsA ? pair.legA : pair.legB;
  const missingLeg = excessIsA ? pair.legB : pair.legA;
  const pairedQtyA = excessIsA ? (absB.isZero() ? new D(0) : absB.div(ratio)) : absA;
  const pairedQtyB = excessIsA ? absB : expectedB;
  const reduceQty = excessIsA ? absA.minus(pairedQtyA) : absB.minus(expectedB);
  const hedgeQty = excessIsA ? expectedB.minus(absB) : (absA.isZero() ? absB.div(ratio) : reduceQty.div(ratio));
  return {
    kind: 'residual',
    pairedQtyA: pairedQtyA.toFixed(),
    pairedQtyB: pairedQtyB.toFixed(),
    residualQty: reduceQty.toFixed(),
    hedgeQty: hedgeQty.toFixed(),
    residualSide: excessLeg.side === 'LONG' ? 'long' : 'short',
    excessLeg,
    missingLeg,
    reduceOrder: { venue: excessLeg.venue, symbol: excessLeg.symbol, side: closeOrderSide(excessLeg.side), reduceOnly: true, qty: reduceQty.toFixed() },
    hedgeOrder: { venue: missingLeg.venue, symbol: missingLeg.symbol, side: openOrderSide(missingLeg.side), reduceOnly: false, qty: hedgeQty.toFixed() },
  };
}

export function isLegacyKoruPair(pair: PairConfig): boolean {
  try {
    return pair.legA.venue === 'GATE'
      && pair.legA.symbol === 'GATE_FUTURE_KORU_USDT'
      && pair.legA.side === 'LONG'
      && (pair.legB.venue === 'BINANCE' || pair.legB.venue === 'OKX')
      && pair.legB.symbol === `${pair.legB.venue}_FUTURE_KORU_USDT`
      && pair.legB.side === 'SHORT'
      && pair.ratioMode === 'qty'
      && new D(pair.ratio).eq(1);
  } catch {
    return false;
  }
}

export function resolvePair(plan: Pick<Plan, 'pair' | 'short'>): PairConfig {
  if (plan.pair) return plan.pair;
  return legacyKoruPair(plan.short === 'OKX' ? 'OKX' : 'BINANCE');
}

export function canReadOpeningHistory(job: Job): boolean {
  if (job.status !== 'completed' || job.plan.action !== 'open' || job.pending || job.ioc || job.pendingHedge) return false;
  const { legA, legB, ratioMode, ratio } = resolvePair(job.plan);
  const a = parseSymbolInfo(legA.symbol), b = parseSymbolInfo(legB.symbol);
  return !!a && !!b && a.base === b.base && a.quote === b.quote && legA.side !== legB.side &&
    ratioMode === 'qty' && new D(ratio).eq(1) && new D(job.done).gt(0) && new D(job.done).eq(job.plan.qty);
}

export function resolveMakerLeg(plan: Pick<Plan, 'mode' | 'makerLeg'>): MakerLeg {
  return isMakerMode(plan.mode) && plan.makerLeg === 'B' ? 'B' : 'A';
}

export function isLegacyExecution(plan: Pick<Plan, 'pair' | 'short' | 'mode' | 'makerLeg'>): boolean {
  return isLegacyKoruPair(resolvePair(plan)) && resolveMakerLeg(plan) === 'A';
}

export const canAutoResume = (plan: Plan) =>
  !plan.exit && !plan.dividendMandate && !plan.korea && !koreaPair(resolvePair(plan)) && new Decimal(plan.qty).gt(plan.slice);

export function continuousRepriceScope(plan: Plan) {
  if (plan.exit || plan.mode !== 'maker' || isLegacyExecution(plan) || !quantityPlan(plan)) return;
  if (canAutoResume(plan)) return 'split';
  if (plan.action === 'close' && new D(plan.qty).eq(plan.slice)) return 'singleClose';
}

export const canRepriceContinuously = (plan: Plan) => continuousRepriceScope(plan) !== undefined;

export function hasContinuousReprice(job: Job) {
  if (!Number.isSafeInteger(job.validUntil)) return false;
  const scope = continuousRepriceScope(job.plan);
  if (scope === 'singleClose') {
    return job.status === 'running' && !job.stopRequested && !job.autoResume &&
      job.singleCloseRepriceUntil === job.validUntil;
  }
  return scope === 'split' && job.autoResume?.generic === true && job.autoResume.until === job.validUntil &&
    job.autoResume.continuousRepriceUntil === job.validUntil;
}

export const canRestoreClose = (plan: Plan) =>
  plan.action === 'close' && usesQueuePricing(plan) && isLegacyExecution(plan) && canAutoResume(plan);

export function closeRestoreGrant(job: Job, binding: string) {
  const grant = job.autoResume?.restoreClose;
  if (grant && grant.binding === binding && grant.until === job.validUntil &&
      job.autoResume?.until === grant.until && canRestoreClose(job.plan)) return grant;
}

export function resolveRoleSpecs(pair: PairConfig, makerLeg: MakerLeg): { makerLeg: MakerLeg; makerSpec: LegSpec; hedgeSpec: LegSpec } {
  return makerLeg === 'B'
    ? { makerLeg: 'B', makerSpec: pair.legB, hedgeSpec: pair.legA }
    : { makerLeg: 'A', makerSpec: pair.legA, hedgeSpec: pair.legB };
}

export function pairKey(pair: PairConfig): string {
  const ratio = (() => { try { return new D(pair.ratio).toFixed(); } catch { return pair.ratio; } })();
  return `${pair.legA.symbol}:${pair.legA.side}|${pair.legB.symbol}:${pair.legB.side}|${pair.ratioMode}:${ratio}`;
}

export const koreaPair = (p: PairConfig) => pairKey(p) === 'BINANCE_FUTURE_KORU_USDT:SHORT|GATE_FUTURE_EWY_USDT:LONG|notional:3';

export const samePair = (a: PairConfig, b: PairConfig): boolean => pairKey(a) === pairKey(b);

export const supportsMinSpread = (p: PairConfig) => p.ratioMode === 'qty' && p.legA.side !== p.legB.side;

export const orderPrefixFor = (pair: PairConfig, makerLeg: MakerLeg = 'A'): 'koru' | 'cx' =>
  isLegacyKoruPair(pair) && makerLeg === 'A' ? 'koru' : 'cx';

export const VENUE_NAME: Record<Venue, string> = {
  GATE: 'Gate',
  BINANCE: 'Binance',
  OKX: 'OKX',
  BYBIT: 'Bybit',
  HYPERLIQUID: 'Hyperliquid',
  DERIBIT: 'Deribit',
  LIGHTER: 'Lighter',
  ASTER: 'Aster',
  KRAKEN: 'Kraken',
};
export const VENUE_SHORT_NAME: Record<Venue, string> = {
  GATE: 'Gate',
  BINANCE: 'BN',
  OKX: 'OKX',
  BYBIT: 'Bybit',
  HYPERLIQUID: 'HL',
  DERIBIT: 'Deribit',
  LIGHTER: 'Lighter',
  ASTER: 'Aster',
  KRAKEN: 'Kraken',
};

export function formatLegShort(leg: LegSpec): string {
  const info = parseSymbolInfo(leg.symbol);
  const base = info?.base ?? leg.symbol;
  return `${VENUE_SHORT_NAME[leg.venue] ?? leg.venue} ${base} ${leg.side === 'LONG' ? '多' : '空'}`;
}

export function formatPairLabel(pair: PairConfig): string {
  const ratio = (() => { try { return new D(pair.ratio).toFixed(); } catch { return pair.ratio; } })();
  const tag = pair.ratioMode === 'notional' ? `1:${ratio} 名义` : `1:${ratio} ${pepeHedge(pair) ? '数量' : '同量'}`;
  return `${formatLegShort(pair.legA)} + ${formatLegShort(pair.legB)} · ${tag}`;
}

export function parseLegSpec(raw: unknown, label: string): LegSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} 参数无效`);
  const row = raw as Record<string, unknown>;
  const venue = row.venue;
  const symbol = row.symbol;
  const side = row.side;
  if (!isVenue(venue)) throw new Error(`${label} 交易所不受 CrossEx 支持`);
  const parsed = parseSymbolInfo(symbol);
  if (!parsed || parsed.venue !== venue) throw new Error(`${label} 合约代码与交易所不匹配`);
  if (!supportsQuote(parsed)) throw new Error(label + ' 暂不支持该行情计价币');
  if (side !== 'LONG' && side !== 'SHORT') throw new Error(`${label} 方向须为做多或做空`);
  return { venue, symbol: parsed.symbol, side };
}

export const PAIR_RATIO_MAX = 100;
export const REBALANCE_LIMITS = {
  windowStartBeforeCloseMin: { min: 5, max: 60 },
  windowEndBeforeCloseMin: { min: 1, max: 30 },
  intervalMin: { min: 5, max: 1440 },
  minDriftPct: { min: 0.5, max: 20 },
  minDeltaUsd: { min: 10, max: 10_000 },
  forceDeltaUsd: { min: 50, max: 100_000 },
  maxEwyUsd: { min: 0, max: 1e9 },
  maxDailyAddUsd: { min: 0, max: 1e9 },
  minAvailableUsd: { min: 0, max: 1e9 },
  maxCarryBps: { min: 0, max: 10000 },
  slippageBps: { min: 5, max: 300 },
} as const;
export const DEFAULT_REBALANCE_CONFIG = {
  enabled: false,
  mode: 'close' as const,
  windowStartBeforeCloseMin: 45,
  windowEndBeforeCloseMin: 2,
  intervalMin: 60,
  minDriftPct: 2,
  minDeltaUsd: 50,
  forceDeltaUsd: 500,
  slippageBps: 30,
  tierGuard: 'cap' as const,
};

export function parsePairConfig(raw: unknown): PairConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('组合参数无效');
  const row = raw as Record<string, unknown>;
  const legA = parseLegSpec(row.legA, '主腿');
  const legB = parseLegSpec(row.legB, '对冲腿');
  if (legA.symbol === legB.symbol) throw new Error('两条腿不能选择完全相同的合约');
  const ratioMode = row.ratioMode;
  if (ratioMode !== 'qty' && ratioMode !== 'notional') throw new Error('配比模式仅支持同量（qty）或名义（notional）');
  const rawRatio = typeof row.ratio === 'number' ? String(row.ratio) : row.ratio;
  if (typeof rawRatio !== 'string' || !/^\d{1,4}(?:\.\d{1,8})?$/.test(rawRatio)) {
    throw new Error('配比倍数格式无效');
  }
  const ratioDec = new D(rawRatio);
  const scaled = pepeHedge({ legA, legB, ratioMode, ratio: ratioDec.toFixed() });
  if (row.id === 'spread' && pepeUnits(legA.symbol, legB.symbol) && !scaled) throw new Error('PEPE 合约方向或数量配比不符');
  if (!ratioDec.isFinite() || ratioDec.lte(0) || (ratioDec.gt(PAIR_RATIO_MAX) && !scaled)) {
    throw new Error(`配比倍数须在 0 到 ${PAIR_RATIO_MAX} 之间`);
  }
  const id = typeof row.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.id) ? row.id : 'custom';
  const preset = PAIR_PRESETS.find(p =>
    p.legA.symbol === legA.symbol && p.legA.side === legA.side
    && p.legB.symbol === legB.symbol && p.legB.side === legB.side
    && p.ratioMode === ratioMode && new D(p.ratio).eq(ratioDec));
  const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 80) : preset?.label;
  return {
    id: preset?.id ?? id,
    ...(label ? { label } : {}),
    legA,
    legB,
    ratioMode,
    ratio: ratioDec.toFixed(),
  };
}

/**
 * 计价币折 USD 汇率：USDT 缺省基准为 1；其他币种（如 USDC）必须来自账户资产列表的新鲜有效正值。
 * 缺失时返回 null（上层 fail-closed 拦截异标的开仓/调仓，只减平仓仍可按自身股数放行）。
 */
export function fxRateForCoin(coin: string | null, assetPrices?: Readonly<Record<string, string>>): string | null {
  if (!coin) return null;
  const upper = coin.toUpperCase();
  const raw = assetPrices?.[upper];
  if (raw !== undefined) {
    try {
      const val = new D(raw);
      if (val.isFinite() && val.gt(0)) return val.toFixed();
    } catch { /* fall through */ }
    return null;
  }
  if (upper === 'USDT') return '1';
  return null;
}

export function ownedSymbolMap(
  owned: Readonly<Record<LegacyVenue, string>>,
  ownedBySymbol?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (ownedBySymbol) {
    for (const [sym, qty] of Object.entries(ownedBySymbol)) {
      if (!isValidCrossExSymbol(sym)) continue;
      out[sym] = qty;
    }
  }
  for (const venue of LEGACY_VENUES) {
    const sym = legacyKoruSymbol(venue);
    if (out[sym] === undefined || owned[venue] !== undefined) {
      out[sym] = owned[venue] ?? '0';
    }
  }
  return out;
}

export function ownedQtyFor(
  state: { owned: Readonly<Record<LegacyVenue, string>>; ownedBySymbol?: Readonly<Record<string, string>> },
  symbol: string,
): string {
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return state.owned[info.venue] ?? state.ownedBySymbol?.[symbol] ?? '0';
  }
  return state.ownedBySymbol?.[symbol] ?? '0';
}

export function setOwnedSymbol(
  draft: { owned: Record<LegacyVenue, string>; ownedBySymbol?: Record<string, string> },
  symbol: string,
  qty: string,
): void {
  const normalized = new D(qty).isZero() ? '0' : new D(qty).toFixed();
  const map = draft.ownedBySymbol ?? ownedSymbolMap(draft.owned);
  map[symbol] = normalized;
  draft.ownedBySymbol = map;
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    draft.owned[info.venue] = normalized;
  }
}

export function activeOwnedSymbols(
  state: { owned: Readonly<Record<LegacyVenue, string>>; ownedBySymbol?: Readonly<Record<string, string>> },
): string[] {
  const map = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const out: string[] = [];
  for (const [sym, qty] of Object.entries(map)) {
    try {
      if (!new D(qty).isZero()) out.push(sym);
    } catch { /* ignore malformed */ }
  }
  return out.sort();
}

const LEGACY_KORU_SYMBOL_SET = new Set(LEGACY_VENUES.map(legacyKoruSymbol));
export function hasNonLegacyOwned(
  state: { owned: Readonly<Record<LegacyVenue, string>>; ownedBySymbol?: Readonly<Record<string, string>> },
): boolean {
  const map = ownedSymbolMap(state.owned, state.ownedBySymbol);
  for (const [sym, qty] of Object.entries(map)) {
    if (LEGACY_KORU_SYMBOL_SET.has(sym)) continue;
    try {
      if (!new D(qty).isZero()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function accountPosFor(account: Account, symbol: string): string {
  if (account.positionsBySymbol && symbol in account.positionsBySymbol) {
    return account.positionsBySymbol[symbol]!;
  }
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return account.positions[info.venue] ?? '0';
  }
  return '0';
}

export function accountLevFor(account: Account, symbol: string): string | undefined {
  if (account.leverageBySymbol && symbol in account.leverageBySymbol) {
    return account.leverageBySymbol[symbol] || undefined;
  }
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return account.leverage[info.venue] || undefined;
  }
  return undefined;
}

export function accountRisksFor(account: Account, symbol: string): Tier[] | undefined {
  if (account.risksBySymbol && symbol in account.risksBySymbol) {
    return account.risksBySymbol[symbol];
  }
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return account.risks[info.venue];
  }
  return undefined;
}

export function accountMaxLevFor(account: Account, symbol: string): string | null | undefined {
  if (account.positionMaxLeverageBySymbol && symbol in account.positionMaxLeverageBySymbol) {
    return account.positionMaxLeverageBySymbol[symbol];
  }
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return account.positionMaxLeverage?.[info.venue];
  }
  return undefined;
}

export function accountDetailFor(account: Account, symbol: string): PositionDetail | undefined {
  if (account.positionDetailsBySymbol && symbol in account.positionDetailsBySymbol) {
    return account.positionDetailsBySymbol[symbol];
  }
  const info = parseSymbolInfo(symbol);
  if (info && isLegacyVenue(info.venue) && info.symbol === legacyKoruSymbol(info.venue)) {
    return account.positionDetails?.[info.venue];
  }
  return undefined;
}

export function sameOwnedMaps(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!new D(a[key] ?? '0').eq(b[key] ?? '0')) return false;
  }
  return true;
}

/** 汇总当前组合、非零持仓及额外指定的强依赖合约（不含未持有且未选中的闲置旧合约，防单旧所下架瘫痪全组合）。 */
export function collectRequiredSymbols(
  pair: PairConfig,
  owned: Readonly<Record<LegacyVenue, string>>,
  ownedBySymbol?: Readonly<Record<string, string>>,
  extra: readonly string[] = [],
): string[] {
  const set = new Set<string>([
    pair.legA.symbol,
    pair.legB.symbol,
    ...extra,
  ]);
  const map = ownedSymbolMap(owned, ownedBySymbol);
  for (const [sym, qty] of Object.entries(map)) {
    try { if (!new D(qty).isZero()) set.add(sym); } catch { /* ignore */ }
  }
  return [...set].sort();
}

/** 从账户与归属中汇总全部涉及的合约（至少包含 pair 两腿和 legacy 3 腿 + 所有非零持仓合约）。 */
export function collectTrackedSymbols(
  pair: PairConfig,
  owned: Readonly<Record<LegacyVenue, string>>,
  ownedBySymbol?: Readonly<Record<string, string>>,
  extra: readonly string[] = [],
): string[] {
  const set = new Set<string>([
    ...collectRequiredSymbols(pair, owned, ownedBySymbol, extra),
    ...LEGACY_VENUES.map(legacyKoruSymbol),
  ]);
  return [...set].sort();
}
