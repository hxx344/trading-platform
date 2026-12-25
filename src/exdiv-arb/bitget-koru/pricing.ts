// Bitget 50× 跨所四腿 + 海力士保证金护盾 定价、风控、分档 IM/MM、资金配比与敞口纯计算模块。
// 所有数量/步长/外部仓差值均使用 src/decimal.ts 精确十进制 bigint，杜绝浮点漂移。
import { createHash } from 'node:crypto';
import { add, cmp, floorToStep, fromUnits, isMultiple, isZero, mul, sub, units } from '../../decimal.ts';
import {
  ALL_SYMBOLS,
  BitgetKoruError,
  KORU_SYMBOL,
  MIN_BITGET_LAG_BUFFER_FLOOR_PCT,
  MIN_LAG_DROP_PCT_FLOOR,
  SKHYNIX_SYMBOL,
  SKHY_SYMBOL,
  VERIFIED_FALLBACK_TIERS,
  type BitgetKoruCapitalPlan,
  type BitgetKoruConfig,
  type BitgetKoruExposureView,
  type BitgetKoruLegQuote,
  type BitgetKoruMarketView,
  type BitgetKoruRiskView,
  type BitgetKoruSymbol,
  type BitgetKoruVenue,
  type ClassicLimits,
  type CapitalPlanLegBreakdown,
  type ContractRule,
  type CounterVenue,
  type DividendTermsConfig,
  type ExternalPositionInfo,
  type FundingTrapInfo,
  type HynixSplitMode,
  type LagGuardStatus,
  type LeverageTier,
  type RepairMode,
  type TierSource,
} from './types.ts';

const SCALE = 10n ** 18n;

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

export function numberToDecimal(value: number, maxFrac = 8): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const fixed = value.toFixed(maxFrac).replace(/\.?0+$/, '');
  return fixed === '' || fixed === '-0' ? '0' : fixed;
}

export function signedNumberToDecimal(value: number, maxFrac = 8): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value).toFixed(maxFrac).replace(/\.?0+$/, '');
  if (abs === '' || abs === '0') return '0';
  return value < 0 ? `-${abs}` : abs;
}

/** 按 tickSize 对齐限价：买单被动向下取整、卖单被动向上取整；激进方向相反。 */
export function alignPriceToTick(
  price: string,
  tickSize: string,
  side: 'buy' | 'sell',
  mode: 'passive' | 'aggressive' = 'passive',
): string {
  const p = units(price);
  const tick = units(tickSize);
  if (p <= 0n || tick <= 0n) return price;
  const rem = p % tick;
  if (rem === 0n) return fromUnits(p);
  const roundUp = (side === 'sell' && mode === 'passive') || (side === 'buy' && mode === 'aggressive');
  return fromUnits(roundUp ? p + (tick - rem) : p - rem);
}

export function orderPrice(q: BitgetKoruLegQuote | null, side: 'buy' | 'sell', type: 'ioc' | 'post_only' | 'market'): string | null {
  const aggressive = type !== 'post_only';
  const price = (side === 'buy') !== aggressive ? q?.bestBid : q?.bestAsk;
  if (!price || !q?.spec?.tickSize || cmp(price, '0') <= 0) return null;
  return alignPriceToTick(price, q.spec.tickSize, side, aggressive ? 'aggressive' : 'passive');
}

// 按配置本身的十进制值交叉相乘，保留小数基点，避免边界一档被浮点误差排除。
function slippageRatio(bps: number) {
  if (!Number.isFinite(bps) || bps < 0) throw new Error('滑点基点无效');
  const [value, exponent = '0'] = String(bps).split('e');
  const [whole, fraction = ''] = value.split('.');
  const power = Number(exponent) - fraction.length;
  return {
    numerator: BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, power)),
    denominator: 10_000n * 10n ** BigInt(Math.max(0, -power)),
  };
}

/** 预览和追价限制双向偏离，逐档深度只限制不利方向。 */
export function withinSlippage(price: string, anchor: string, slipBps: number, side?: 'buy' | 'sell'): boolean {
  const px = units(price), base = units(anchor);
  if (px <= 0n || base <= 0n) return false;
  const diff = px - base;
  const adverse = side === 'sell' || (!side && diff < 0n) ? -diff : diff;
  const { numerator, denominator } = slippageRatio(slipBps);
  return adverse * denominator <= base * numerator;
}

// 预留上沿以内最高合法价，给已成挂单的增量对冲及后续追价留出空间。
// 滑点门槛仍独立按确认时的一档校验，单批和风险预算从不向上突破授权金额。
export function openingBudgetPrice(anchor: string, tick: string, slipBps: number): string {
  const price = units(anchor);
  const { numerator, denominator } = slippageRatio(slipBps);
  const upper = price + price * numerator / denominator;
  return alignPriceToTick(fromUnits(upper), tick, 'buy');
}

export function openingRiskPrice(cfg: BitgetKoruConfig, q: BitgetKoruLegQuote): number | null {
  const type = pairOrderType(cfg, q.venue);
  const ref = referencePriceOfLeg(q);
  if (!type || !ref) return ref;
  const side = (q.venue === 'bitget') === (q.symbol === KORU_SYMBOL) ? 'buy' : 'sell';
  const anchor = orderPrice(q, side, type);
  return anchor ? Math.max(ref, Number(openingBudgetPrice(anchor, q.spec!.tickSize, cfg.maxSlippageBps))) : null;
}

type PairConfig = { counterVenue: CounterVenue; makerVenue?: BitgetKoruConfig['makerVenue'] };

/** 仅适用于 Binance 与 Bitget 的配对开平。旧 OKX 和单腿修复各自沿用原流程。 */
export function pairOrderType(cfg: PairConfig, venue: BitgetKoruVenue): 'post_only' | 'market' | null {
  if (cfg.counterVenue !== 'binance' || venue === 'okx') return null;
  return venue === (cfg.makerVenue ?? 'binance') ? 'post_only' : 'market';
}

export function executionRule(rule: ContractRule, type: 'post_only' | 'ioc' | 'market'): ContractRule {
  if (type !== 'market') return rule;
  return {
    ...rule,
    quantityStep: rule.marketQuantityStep ?? rule.quantityStep,
    minQuantity: rule.marketMinQuantity ?? rule.minQuantity,
    maxQuantity: rule.marketMaxQuantity ?? rule.maxQuantity,
  };
}

export function hasMarketRule(rule: ContractRule | null): boolean {
  if (!rule?.marketQuantityStep || !rule.marketMinQuantity || !rule.marketMaxQuantity) return false;
  return cmp(rule.marketQuantityStep, '0') > 0 && cmp(rule.marketMinQuantity, '0') > 0
    && cmp(rule.marketMaxQuantity, rule.marketMinQuantity) >= 0 && cmp(rule.marketMaxQuantity, rule.marketQuantityStep) >= 0;
}

/** Binance USDⓈ-M 市价单的 MIN_NOTIONAL 单独取标记价，不能用成交成本或一档替代。 */
export function minimumPrice(q: BitgetKoruLegQuote | null, type: 'market' | 'post_only' | 'ioc', price: string): string {
  if (type !== 'market' || q?.venue !== 'binance') return price;
  if (!q.markPrice || cmp(q.markPrice, '0') <= 0) throw new Error(`binance:${q.symbol} 缺少市价最小名义校验所需的标记价`);
  return q.markPrice;
}

export function positionRestriction(rule: ContractRule, side: 'buy' | 'sell'): string | null {
  if (rule.venue !== 'binance') return null;
  const blocked = rule.positionControlSide;
  const direction = side === 'buy' ? 'LONG' : 'SHORT';
  return blocked === 'BOTH' || blocked === direction
    ? `binance:${rule.symbol} POSITION_RISK_CONTROL 限制 ${direction} 方向增仓` : null;
}

/** 校验委托数量与名义额是否满足合约 spec 的步长/上下限/最小名义额。 */
export function validateOrderAgainstSpec(
  qty: string,
  price: string,
  spec: ContractRule | null,
): string | null {
  if (!spec) return '缺少合约规则规格（spec）';
  const q = units(qty);
  const p = units(price);
  if (q <= 0n || p <= 0n) return '委托数量与价格必须为正数';
  const minQ = units(spec.minQuantity);
  const maxQ = units(spec.maxQuantity);
  const minNotional = units(spec.minNotionalUsd);
  if (q < minQ) return `${spec.venue}:${spec.symbol} 数量 ${qty} 低于最小下单量 ${spec.minQuantity}`;
  if (q > maxQ) return `${spec.venue}:${spec.symbol} 数量 ${qty} 超过最大下单量 ${spec.maxQuantity}`;
  if (!isMultiple(qty, spec.quantityStep)) return `${spec.venue}:${spec.symbol} 数量 ${qty} 不符合下单步长 ${spec.quantityStep}`;
  if (units(mul(qty, price)) < minNotional) {
    return `${spec.venue}:${spec.symbol} 名义额低于最小下单额 $${spec.minNotionalUsd}`;
  }
  return null;
}

export function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/** 两个正十进制步长的最小公倍数（如 0.01 与 0.1 -> 0.1；0.2 与 0.5 -> 1）。 */
export function commonCoarserStep(stepA: string, stepB: string): string {
  const a = units(stepA);
  const b = units(stepB);
  if (a <= 0n || b <= 0n) {
    throw new BitgetKoruError(400, 'invalid_step', '合约数量步长必须为正数');
  }
  return fromUnits((a / gcdBigInt(a, b)) * b);
}

/** 精确十进制商并向下取整至 step 倍数。 */
export function divFloorToStep(numerator: string, denominator: string, step: string): string {
  const num = units(numerator);
  const den = units(denominator);
  const st = units(step);
  if (num < 0n || den <= 0n || st <= 0n) return '0';
  const raw = (num * SCALE) / den;
  return fromUnits(raw - (raw % st));
}

export function decAbs(value: string): string {
  return cmp(value, '0') < 0 ? sub('0', value) : value;
}

export function decMax(a: string, b: string): string {
  return cmp(a, b) >= 0 ? a : b;
}

/** 精确十进制计算外部存量仓位：external = remoteSignedQty - moduleOwnedSignedQty。 */
export function computeExternalSignedQty(remoteSignedQty: string, moduleOwnedSignedQty: string): string {
  return sub(remoteSignedQty, moduleOwnedSignedQty);
}

/**
 * 强方向守卫（规划层与下单层双层硬拦）：
 * - Bitget 开仓仅允许多 KORUUSDT（buy）、空 SKHYNIXUSDT / SKHYUSDT（sell）。
 * - 对手所（Binance / OKX）开仓仅允许空 KORU（sell）、多 SKHYNIX / SKHY（buy）。
 * - reduceOnly 必须与平掉允许方向严格一致。
 */
export function assertAllowedDirection(
  venue: BitgetKoruVenue,
  symbol: BitgetKoruSymbol,
  side: 'buy' | 'sell',
  reduceOnly: boolean,
): void {
  if (venue === 'bitget') {
    if (symbol === KORU_SYMBOL) {
      if (!reduceOnly && side === 'sell') {
        throw new BitgetKoruError(
          400,
          'bitget_short_koru_forbidden',
          '严禁在 Bitget 开空 KORUUSDT（本策略 Bitget 仅允许多 KORUUSDT 收取补息）',
        );
      }
      if (reduceOnly && side === 'buy') {
        throw new BitgetKoruError(
          400,
          'invalid_reduce_direction',
          'Bitget KORUUSDT 只减平仓必须为卖出（sell）',
        );
      }
    } else {
      if (!reduceOnly && side === 'buy') {
        throw new BitgetKoruError(
          400,
          'bitget_long_hynix_forbidden',
          `Bitget ${symbol} 开仓仅允许做空（sell）以构造海力士保证金护盾`,
        );
      }
      if (reduceOnly && side === 'sell') {
        throw new BitgetKoruError(
          400,
          'invalid_reduce_direction',
          `Bitget ${symbol} 只减平仓必须为买入（buy）`,
        );
      }
    }
    return;
  }

  // 对手所：Binance / OKX
  if (symbol === KORU_SYMBOL) {
    if (!reduceOnly && side === 'buy') {
      throw new BitgetKoruError(
        400,
        'counter_long_koru_forbidden',
        `严禁在对手所 ${venue} 开多 KORU（对手所仅允许空 KORU 豁免不扣息）`,
      );
    }
    if (reduceOnly && side === 'sell') {
      throw new BitgetKoruError(
        400,
        'invalid_reduce_direction',
        `对手所 ${venue} KORU 只减平仓必须为买入（buy）`,
      );
    }
  } else {
    if (!reduceOnly && side === 'sell') {
      throw new BitgetKoruError(
        400,
        'counter_short_hynix_forbidden',
        `对手所 ${venue} ${symbol} 开仓仅允许做多（buy）以 1:1 对冲 Bitget 海力士空单`,
      );
    }
    if (reduceOnly && side === 'buy') {
      throw new BitgetKoruError(
        400,
        'invalid_reduce_direction',
        `对手所 ${venue} ${symbol} 只减平仓必须为卖出（sell）`,
      );
    }
  }
}

/** 派息条款内容哈希（任一关键字段变更即变化）。 */
export function computeDividendTermsHash(
  terms: Pick<
    DividendTermsConfig,
    | 'inSettlementQueue'
    | 'snapshotTimeUtc8'
    | 'basis'
    | 'expectedDividendPct'
    | 'perShareUsd'
    | 'reduceOnlyWindowStartUtc8'
    | 'reduceOnlyWindowEndUtc8'
  >,
): string {
  const payload = JSON.stringify({
    inSettlementQueue: Boolean(terms.inSettlementQueue),
    snapshotTimeUtc8: terms.snapshotTimeUtc8.trim(),
    basis: terms.basis,
    expectedDividendPct: round4(Number(terms.expectedDividendPct) || 0),
    ...(terms.perShareUsd ? { perShareUsd: terms.perShareUsd } : {}),
    reduceOnlyWindowStartUtc8: terms.reduceOnlyWindowStartUtc8.trim(),
    reduceOnlyWindowEndUtc8: terms.reduceOnlyWindowEndUtc8.trim(),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/** 解析 UTC+8 时间串（支持 YYYY-MM-DD HH:mm[:ss]、YYYY-MM-DDTHH:mm[:ss] 或含时区 ISO 字符串，严防日期滚月如 02-31）。 */
export function parseUtc8TimestampMs(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const checkCalendar = (y: number, m: number, d: number, hh: number, mm: number, ss: number): boolean => {
    if (m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return false;
    const probe = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    return probe.getUTCFullYear() === y
      && probe.getUTCMonth() === m - 1
      && probe.getUTCDate() === d
      && probe.getUTCHours() === hh
      && probe.getUTCMinutes() === mm
      && probe.getUTCSeconds() === ss;
  };
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(text);
    if (!isoMatch) return null;
    const y = Number(isoMatch[1]), m = Number(isoMatch[2]), d = Number(isoMatch[3]);
    const hh = Number(isoMatch[4]), mm = Number(isoMatch[5]), ss = Number(isoMatch[6] ?? '0');
    if (!checkCalendar(y, m, d, hh, mm, ss)) return null;
    const normalizedIso = text.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2');
    const parsed = Date.parse(normalizedIso);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  const y = Number(match[1]), m = Number(match[2]), d = Number(match[3]);
  const hh = Number(match[4]), mm = Number(match[5]), ss = Number(match[6] ?? '0');
  if (!checkCalendar(y, m, d, hh, mm, ss)) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? '00'}+08:00`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatUtc8Timestamp(ms: number): string {
  const shifted = new Date(ms + 8 * 3_600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm} UTC+8`;
}

export function isInReduceOnlyWindow(
  nowMs: number,
  startUtc8: string,
  endUtc8: string,
): boolean {
  const startRaw = startUtc8.trim();
  const endRaw = endUtc8.trim();
  if (!startRaw && !endRaw) return false;
  const start = startRaw ? parseUtc8TimestampMs(startRaw) : null;
  const end = endRaw ? parseUtc8TimestampMs(endRaw) : null;
  // fail-closed：非空时间串解析失败或起止倒置，均按处于只减窗口内阻断开仓
  if (startRaw && start === null) return true;
  if (endRaw && end === null) return true;
  if (start !== null && end !== null) {
    if (start > end) return true;
    return nowMs >= start && nowMs <= end;
  }
  if (start !== null) return nowMs >= start;
  return nowMs <= end!;
}

/** 核验派息队列与条款强门禁（仅约束开仓/加仓/hedge_missing，L084 只减豁免）。 */
export function evaluateDividendTermsGate(
  terms: DividendTermsConfig,
  nowMs: number,
): { ok: boolean; blockers: string[]; inReduceOnlyWindow: boolean; expectedHash: string } {
  const blockers: string[] = [];
  const expectedHash = computeDividendTermsHash(terms);
  const inReduceOnly = isInReduceOnlyWindow(
    nowMs,
    terms.reduceOnlyWindowStartUtc8,
    terms.reduceOnlyWindowEndUtc8,
  );

  if (!terms.confirmed) {
    blockers.push('派息队列条款尚未确认（修改任一条款后须重新勾选确认）');
  }
  if (!terms.inSettlementQueue) {
    blockers.push('未确认 Bitget KORUUSDT 位于现金股息结算队列内');
  }
  const snapshotAt = parseUtc8TimestampMs(terms.snapshotTimeUtc8);
  if (snapshotAt === null) {
    blockers.push('缺少派息快照时间（UTC+8，如美东收盘 05:00 或盘后 09:00）');
  }
  if (snapshotAt !== null && nowMs >= snapshotAt) {
    blockers.push('派息快照已到期，请更新下一期条款并重新确认');
  }
  if (!terms.confirmedTermsHash || terms.confirmedTermsHash !== expectedHash) {
    blockers.push('派息条款确认哈希不匹配（条款已变更，请重新核实并确认）');
  }
  if (inReduceOnly) {
    blockers.push('当前处于 Bitget 公告 reduce-only 只减窗口内，禁止开仓或加仓');
  }
  return { ok: blockers.length === 0, blockers, inReduceOnlyWindow: inReduceOnly, expectedHash };
}

export interface TieredMarginResult {
  imUsd: number;
  mmUsd: number;
  maxLeverage: number;
  imr: number;
  mmr: number;
  tierIndex: number;
  crossedSweetSpot: boolean;
}

/** 按分档表计算指定仓位的 IM/MM（支持按名义额计档与 OKX KORU 按股数计档）。 */
export function computeTieredMargin(
  notionalUsd: number,
  shares: number,
  tiers: readonly LeverageTier[],
): TieredMarginResult {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0 || tiers.length === 0) {
    return { imUsd: 0, mmUsd: 0, maxLeverage: tiers[0]?.maxLeverage ?? 20, imr: tiers[0]?.imr ?? 0.05, mmr: tiers[0]?.mmr ?? 0.025, tierIndex: 0, crossedSweetSpot: false };
  }
  const absNotional = Math.abs(notionalUsd);
  const absShares = Math.abs(Number.isFinite(shares) ? shares : 0);
  const shareBased = tiers.some(t => t.maxShares !== null);

  let selectedIdx = tiers.length - 1;
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]!;
    if (shareBased) {
      if (tier.maxShares === null || absShares <= tier.maxShares) {
        selectedIdx = i;
        break;
      }
    } else if (tier.maxNotionalUsd === null || absNotional <= tier.maxNotionalUsd) {
      selectedIdx = i;
      break;
    }
  }
  const chosen = tiers[selectedIdx]!;
  // 采用保守全档 IMR/MMR 估算（高于累进档），确保极端偏离下绝不低估维持保证金
  return {
    imUsd: round2(absNotional * chosen.imr),
    mmUsd: round2(absNotional * chosen.mmr),
    maxLeverage: chosen.maxLeverage,
    imr: chosen.imr,
    mmr: chosen.mmr,
    tierIndex: selectedIdx + 1,
    crossedSweetSpot: selectedIdx > 0,
  };
}

export interface LagGuardResult {
  preShockBufferPct: number | null;
  postShockBufferPct: number | null;
  tolerableBitgetDivergencePct: number | null;
  lagGuardStatus: LagGuardStatus;
  lagGuardReason: string | null;
  blocked: boolean;
}

/**
 * -5% 滞后防爆仓护栏：
 * - preShockBufferPct = (bitgetEquity - bitgetMm) / Q_KORU_total * 100
 * - postShockBufferPct = (bitgetEquity - lagDropPct% * Q_KORU_total - bitgetMm) / Q_KORU_total * 100
 */
export function computeLagGuard(params: {
  bitgetEquityUsd: number;
  bitgetMmUsd: number;
  bitgetKoruNotionalUsd: number;
  lagDropPct: number;
  minBitgetLagBufferPct: number;
}): LagGuardResult {
  const effectiveLagDrop = Math.max(MIN_LAG_DROP_PCT_FLOOR, params.lagDropPct);
  const effectiveMinBuf = Math.max(MIN_BITGET_LAG_BUFFER_FLOOR_PCT, params.minBitgetLagBufferPct);
  const equity = Number.isFinite(params.bitgetEquityUsd) ? params.bitgetEquityUsd : 0;
  const mm = Number.isFinite(params.bitgetMmUsd) ? params.bitgetMmUsd : 0;
  if (!Number.isFinite(params.bitgetKoruNotionalUsd) || params.bitgetKoruNotionalUsd <= 0) {
    if (equity < 0 || (mm > 0 && equity <= mm)) {
      return {
        preShockBufferPct: null,
        postShockBufferPct: null,
        tolerableBitgetDivergencePct: null,
        lagGuardStatus: 'blocked',
        lagGuardReason: `Bitget 账户权益（$${round2(equity)}）不足以覆盖维持保证金（$${round2(mm)}）`,
        blocked: true,
      };
    }
    return {
      preShockBufferPct: null,
      postShockBufferPct: null,
      tolerableBitgetDivergencePct: null,
      lagGuardStatus: 'ok',
      lagGuardReason: null,
      blocked: false,
    };
  }
  const koru = params.bitgetKoruNotionalUsd;

  const preShock = ((equity - mm) / koru) * 100;
  const postShock = ((equity - (effectiveLagDrop / 100) * koru - mm) / koru) * 100;
  const preRounded = round2(preShock);
  const postRounded = round2(postShock);

  if (postShock <= 0) {
    return {
      preShockBufferPct: preRounded,
      postShockBufferPct: postRounded,
      tolerableBitgetDivergencePct: preRounded,
      lagGuardStatus: 'blocked',
      lagGuardReason: `扣除 -${effectiveLagDrop}% 切价滞后冲击后 Bitget 剩余缓冲为 ${postRounded}%（低于维持保证金，有爆仓风险）`,
      blocked: true,
    };
  }
  if (preShock < effectiveMinBuf) {
    return {
      preShockBufferPct: preRounded,
      postShockBufferPct: postRounded,
      tolerableBitgetDivergencePct: preRounded,
      lagGuardStatus: 'blocked',
      lagGuardReason: `Bitget 护栏缓冲 ${preRounded}% 低于安全下限 ${effectiveMinBuf}%（(权益−MM)/Q_KORU）`,
      blocked: true,
    };
  }
  if (preShock < effectiveMinBuf + 1.5 || postShock < 2.5) {
    return {
      preShockBufferPct: preRounded,
      postShockBufferPct: postRounded,
      tolerableBitgetDivergencePct: preRounded,
      lagGuardStatus: 'warn',
      lagGuardReason: `Bitget 缓冲接近护栏线（冲击前 ${preRounded}% / -${effectiveLagDrop}% 冲击后 ${postRounded}%）`,
      blocked: false,
    };
  }
  return {
    preShockBufferPct: preRounded,
    postShockBufferPct: postRounded,
    tolerableBitgetDivergencePct: preRounded,
    lagGuardStatus: 'ok',
    lagGuardReason: null,
    blocked: false,
  };
}

export function getActiveHynixSymbols(mode: HynixSplitMode): { symbol: BitgetKoruSymbol; weight: number }[] {
  if (mode === 'skhynix_only') return [{ symbol: SKHYNIX_SYMBOL, weight: 1 }];
  if (mode === 'skhy_only') return [{ symbol: SKHY_SYMBOL, weight: 1 }];
  return [
    { symbol: SKHYNIX_SYMBOL, weight: 0.5 },
    { symbol: SKHY_SYMBOL, weight: 0.5 },
  ];
}

export function findLegQuote(
  market: Pick<BitgetKoruMarketView, 'legs'>,
  venue: BitgetKoruVenue,
  symbol: BitgetKoruSymbol,
): BitgetKoruLegQuote | null {
  return market.legs.find(l => l.venue === venue && l.symbol === symbol) ?? null;
}

export function getTiersFor(
  market: Pick<BitgetKoruMarketView, 'legs'>,
  venue: BitgetKoruVenue,
  symbol: BitgetKoruSymbol,
): { tiers: readonly LeverageTier[]; source: TierSource } {
  const leg = findLegQuote(market, venue, symbol);
  if (leg && leg.tiers.length > 0) {
    return { tiers: leg.tiers, source: leg.tierSource };
  }
  return { tiers: VERIFIED_FALLBACK_TIERS[venue][symbol], source: 'fallback' };
}

/** 账户约束缺项用空对象表示；未传约束仅用于未绑定试算、PM、OKX 和只减。 */
export function openingTiers(
  market: Pick<BitgetKoruMarketView, 'legs'>,
  venue: BitgetKoruVenue,
  symbol: BitgetKoruSymbol,
  utaLeverage?: Record<string, number>,
  classicLimits?: ClassicLimits,
) {
  if (!classicLimits && !utaLeverage) return { ...getTiersFor(market, venue, symbol), maxUsd: Infinity };
  const leg = findLegQuote(market, venue, symbol);
  const limit = classicLimits?.[symbol];
  const leverage = utaLeverage ? utaLeverage[symbol] : limit?.leverage;
  // Binance 公开盘口不含当前账户的私有分档。它必须和杠杆来自同一次账户读取。
  const tiers = venue === 'binance' ? limit?.privateTiers : leg?.tierSource === 'venue' ? leg.tiers : undefined;
  if (!leg || Boolean(leg.utaTiers) !== Boolean(utaLeverage)
    || !leverage || !Number.isFinite(leverage) || leverage <= 0 || !tiers?.length
    || (venue === 'binance' && (!limit?.maxUsd || !Number.isFinite(limit.maxUsd) || limit.maxUsd <= 0))) return null;
  // 只允许按当前杠杆从首档连续开仓。跨档不能假设交易所会主动降低账户杠杆。
  let maxUsd = 0;
  for (const tier of tiers) {
    const cap = tier.maxNotionalUsd;
    if (cap === null || !Number.isFinite(cap) || cap <= maxUsd || !Number.isFinite(tier.maxLeverage)) return null;
    if (leverage > tier.maxLeverage) break;
    maxUsd = cap;
  }
  return {
    source: 'venue' as const,
    maxUsd: Math.min(maxUsd, limit?.maxUsd ?? Infinity),
    // 保留完整分档供存量风险只读估算，超过 maxUsd 的存量仍可只减。
    tiers: tiers.map(t => ({
      ...t, maxLeverage: Math.min(t.maxLeverage, leverage), imr: Math.max(t.imr, 1 / leverage),
    })),
  };
}

export function accountTierIssue(symbol: BitgetKoruSymbol, maxUsd: number, classic?: BitgetKoruVenue): string {
  if (classic) return `${classic} ${symbol} 超出经典账户已核实档位（当前杠杆可开上限 ${maxUsd} USD）`;
  return `Bitget ${symbol} 超出统一账户已核实档位（当前杠杆可开上限 ${maxUsd} USD）`;
}

export function referencePriceOfLeg(leg: BitgetKoruLegQuote | null): number | null {
  if (!leg) return null;
  for (const raw of [leg.mid, leg.indexPrice, leg.markPrice, leg.bestBid, leg.bestAsk]) {
    if (raw !== null && raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/** 计算冬令时 08:00 UTC+8（00:00 UTC）负资金费陷阱。 */
export function detectFundingTrap(
  legs: readonly BitgetKoruLegQuote[],
  counterVenue: CounterVenue,
  hynixRatio: number,
  hynixSplitMode: HynixSplitMode,
  thresholdBps: number,
  nowMs: number,
): FundingTrapInfo {
  const bgKoru = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL) ?? null;
  const ctKoru = legs.find(l => l.venue === counterVenue && l.symbol === KORU_SYMBOL) ?? null;
  const hynixWeights = hynixRatio > 0 ? getActiveHynixSymbols(hynixSplitMode) : [];

  let netDailyBps = 0;
  let hasUnknownInterval = false;
  let maxCycleCostBps = 0;
  let nearestSettlementMs: number | null = null;
  const byTime = new Map<number, number>();
  const trappedSymbols: string[] = [];
  let hasAnyFunding = false;

  const accountLeg = (leg: BitgetKoruLegQuote | null, side: 'long' | 'short', weight: number): void => {
    if (!leg || leg.fundingRate === null || !Number.isFinite(leg.fundingRate)) { hasUnknownInterval = true; return; }
    hasAnyFunding = true;
    // 正数费率：多头支付、空头收取。costBps > 0 表示本腿付出资金费。
    const costBps = (side === 'long' ? leg.fundingRate : -leg.fundingRate) * 10_000 * weight;
    if (leg.fundingIntervalHours !== null && Number.isFinite(leg.fundingIntervalHours) && leg.fundingIntervalHours > 0) {
      netDailyBps += costBps * (24 / leg.fundingIntervalHours);
    } else {
      hasUnknownInterval = true;
    }
    if (costBps > maxCycleCostBps) maxCycleCostBps = costBps;
    if (leg.nextFundingTime === null || !Number.isSafeInteger(leg.nextFundingTime) || leg.nextFundingTime <= nowMs) {
      hasUnknownInterval = true;
    } else {
      byTime.set(leg.nextFundingTime, (byTime.get(leg.nextFundingTime) ?? 0) + costBps);
      if (nearestSettlementMs === null || leg.nextFundingTime < nearestSettlementMs) {
        nearestSettlementMs = leg.nextFundingTime;
      }
    }
    const utcHour = leg.nextFundingTime !== null ? new Date(leg.nextFundingTime).getUTCHours() : -1;
    const isUtc0Window = utcHour === 0; // 冬令时 08:00 UTC+8
    // 陷阱判断：单腿 KORU 空头负费率 / 多头正费率 或 任一腿在 00:00 UTC 窗口高额支出
    if (costBps >= thresholdBps || (isUtc0Window && costBps >= Math.min(10, thresholdBps * 0.5))) {
      trappedSymbols.push(`${leg.venue}:${leg.symbol}(${round2(costBps)}bp)`);
    }
  };

  accountLeg(bgKoru, 'long', 1);
  accountLeg(ctKoru, 'short', 1);
  for (const hw of hynixWeights) {
    accountLeg(legs.find(l => l.venue === 'bitget' && l.symbol === hw.symbol) ?? null, 'short', hynixRatio * hw.weight);
    accountLeg(legs.find(l => l.venue === counterVenue && l.symbol === hw.symbol) ?? null, 'long', hynixRatio * hw.weight);
  }

  if (!hasAnyFunding) {
    return {
      active: false,
      severity: 'none',
      reason: null,
      nextSettlementUtc8: null,
      netCycleBps: null,
      netDailyBps: null,
      trappedSymbols: [],
    };
  }

  if (hasUnknownInterval) nearestSettlementMs = null;
  const checkMs = nearestSettlementMs ?? nowMs;
  const dt = new Date(checkMs);
  const utcMonth = dt.getUTCMonth() + 1;
  const isWinterDst = utcMonth >= 11 || utcMonth <= 3;
  const isUtc0Settlement = nearestSettlementMs !== null && dt.getUTCHours() === 0;
  const netCycleApprox = nearestSettlementMs === null || hasUnknownInterval ? null : round2(byTime.get(nearestSettlementMs) ?? 0);
  const netDailyRounded: number | null = hasUnknownInterval ? null : round2(netDailyBps);

  // 特别警惕：除息前冬令时 08:00 UTC+8（00:00 UTC）负资金费（空 KORU 付息或净日化过高）
  const koruShortNegTrap = ctKoru?.fundingRate !== null && ctKoru !== null
    && (-ctKoru.fundingRate * 10_000) >= Math.min(10, thresholdBps * 0.5);

  if (trappedSymbols.length > 0 && ((netDailyRounded !== null && netDailyRounded >= thresholdBps * 3) || koruShortNegTrap || maxCycleCostBps >= thresholdBps)) {
    const label = isUtc0Settlement || isWinterDst ? '冬令时 08:00 UTC+8 / 00:00 UTC 负资金费陷阱' : '高资金费拖累告警';
    const dailyText = netDailyRounded !== null ? `预计净日化资金费支出 ${netDailyRounded} bp` : '资金费结算周期缺失，无法可靠折算日化';
    return {
      active: true,
      severity: 'critical',
      reason: `${label}：${dailyText}（触发腿：${trappedSymbols.join('、')}）`,
      nextSettlementUtc8: nearestSettlementMs !== null ? formatUtc8Timestamp(nearestSettlementMs) : null,
      netCycleBps: netCycleApprox,
      netDailyBps: netDailyRounded,
      trappedSymbols,
    };
  }
  if ((netDailyRounded !== null && netDailyRounded >= thresholdBps) || (isWinterDst && isUtc0Settlement && koruShortNegTrap)) {
    const dailyText = netDailyRounded !== null ? `预计净日化支出 ${netDailyRounded} bp` : '单周期费率偏高（结算周期缺失）';
    return {
      active: true,
      severity: 'warn',
      reason: `资金费偏高提醒：${dailyText}（留意 08:00 UTC+8 结算窗口）`,
      nextSettlementUtc8: nearestSettlementMs !== null ? formatUtc8Timestamp(nearestSettlementMs) : null,
      netCycleBps: netCycleApprox,
      netDailyBps: netDailyRounded,
      trappedSymbols,
    };
  }
  return {
    active: false,
    severity: 'none',
    reason: null,
    nextSettlementUtc8: nearestSettlementMs !== null ? formatUtc8Timestamp(nearestSettlementMs) : null,
    netCycleBps: netCycleApprox,
    netDailyBps: netDailyRounded,
    trappedSymbols: [],
  };
}

/** 同一合约的两种实际订单各用自己的步长。 */
export function pairStep(cfg: PairConfig, bg: ContractRule, ct: ContractRule): string {
  const step = (r: ContractRule) => executionRule(r, pairOrderType(cfg, r.venue) ?? 'post_only').quantityStep;
  return commonCoarserStep(step(bg), step(ct));
}

type PairSize = { symbol: BitgetKoruSymbol; shares: string };
type SizeIssue = { reason: string; small: boolean; lower?: PairSize };

/** 用共同步长计算满足两所数量与最小名义要求的可拆批数范围。 */
function batchRange(cfg: PairConfig, market: Pick<BitgetKoruMarketView, 'legs'>, { symbol, shares }: PairSize, reduceOnly: boolean) {
  const issue = (reason: string, small = false) => ({ reason: symbol + ' ' + reason, small });
  const bg = findLegQuote(market, 'bitget', symbol);
  const bn = findLegQuote(market, 'binance', symbol);
  if (!bg?.spec || !bn?.spec) return issue('缺少合约规格');
  const step = pairStep(cfg, bg.spec, bn.spec);
  const unit = units(step);
  const total = units(shares);
  if (total % unit) return issue('数量未对齐共同步长');
  const count = total / unit;
  const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
  let min = 1n, max = count;
  for (const leg of [bg, bn]) {
    const type = pairOrderType(cfg, leg.venue)!;
    if (type === 'market' && !hasMarketRule(leg.spec)) return issue(`${leg.venue} 缺少市价委托规格`);
    const rule = executionRule(leg.spec!, type);
    if (!leg.bestBid) return issue('缺少参考价');
    // 开、平取较低一侧的参考价约束最小名义额，实际批次仍须复核。
    const bid = type === 'market' ? leg.bestBid : alignPriceToTick(leg.bestBid, rule.tickSize, 'buy');
    const restricted = positionRestriction(rule, symbol === KORU_SYMBOL ? 'sell' : 'buy');
    if (!reduceOnly && restricted) return issue(restricted);
    if (leg.venue === 'binance' && type === 'market' && !leg.markPrice) return issue('缺少 Binance 标记价');
    const notional = units(mul(step, minimumPrice(leg, type, bid)));
    if (notional <= 0n) return issue('参考价无效');
    const minQty = ceil(units(rule.minQuantity), unit);
    const minValue = ceil(units(rule.minNotionalUsd), notional);
    const maxQty = units(rule.maxQuantity) / unit;
    if (minQty > min) min = minQty;
    if (minValue > min) min = minValue;
    if (maxQty < max) max = maxQty;
  }
  if (count < min) return issue('未达最小委托量或名义额', true);
  if (max < min) return issue('两所单笔上下限没有共同可用数量');
  return { symbol, least: ceil(count, max), most: count / min, maxUnits: max * unit };
}

/** 沿用预览的总批次清单。组间无需同步成交，但批数须能覆盖每个品种的单笔上限及最小量。 */
export function pairSizeIssue(cfg: PairConfig, market: Pick<BitgetKoruMarketView, 'legs'>, legs: PairSize[], reduceOnly = false): SizeIssue | null {
  if (cfg.counterVenue !== 'binance') return null;
  let binding: { symbol: BitgetKoruSymbol; least: bigint; maxUnits: bigint } | null = null;
  let most: bigint | null = null;
  for (const leg of legs) {
    const range = batchRange(cfg, market, leg, reduceOnly);
    if ('reason' in range) return range;
    if (!binding || range.least > binding.least) binding = range;
    if (!most || range.most < most) most = range.most;
  }
  if (binding && most && binding.least > most) return {
    reason: binding.symbol + ' 无法按两所单笔上下限拆分', small: false,
    lower: { symbol: binding.symbol, shares: fromUnits(most * binding.maxUnits) },
  };
  return null;
}

/** 计算给定四腿目标在 Bitget / 对手所的 1:1 对齐数量（使用共同步长向下取整）。 */
export function planAlignedFourLegShares(params: PairConfig & {
  targetKoruUsd: number;
  hynixRatio: number;
  hynixSplitMode: HynixSplitMode;
  market: Pick<BitgetKoruMarketView, 'legs'>;
}): {
  koruShares: string;
  koruNotionalUsd: number;
  hynixLegs: { symbol: BitgetKoruSymbol; shares: string; notionalUsd: number; bitgetPrice: number; counterPrice: number }[];
  totalHynixUsd: number;
} | null {
  if (!Number.isFinite(params.targetKoruUsd) || params.targetKoruUsd <= 0) return null;
  const bgKoru = findLegQuote(params.market, 'bitget', KORU_SYMBOL);
  const ctKoru = findLegQuote(params.market, params.counterVenue, KORU_SYMBOL);
  const bgKoruPx = referencePriceOfLeg(bgKoru);
  const ctKoruPx = referencePriceOfLeg(ctKoru);
  if (!bgKoruPx || !ctKoruPx) return null;

  const koruAvgPx = (bgKoruPx + ctKoruPx) / 2;
  if (!bgKoru?.spec?.quantityStep || !ctKoru?.spec?.quantityStep) return null;
  const koruStep = pairStep(params, bgKoru.spec, ctKoru.spec);
  const koruShares = divFloorToStep(
    numberToDecimal(params.targetKoruUsd),
    numberToDecimal(koruAvgPx),
    koruStep,
  );
  if (isZero(koruShares)) return null;
  const koruNotionalUsd = round2(Number(koruShares) * koruAvgPx);

  const weights = params.hynixRatio > 0 ? getActiveHynixSymbols(params.hynixSplitMode) : [];
  const totalTargetHynixUsd = koruNotionalUsd * params.hynixRatio;
  const hynixLegs: { symbol: BitgetKoruSymbol; shares: string; notionalUsd: number; bitgetPrice: number; counterPrice: number }[] = [];
  let actualTotalHynixUsd = 0;

  for (const hw of weights) {
    const bgH = findLegQuote(params.market, 'bitget', hw.symbol);
    const ctH = findLegQuote(params.market, params.counterVenue, hw.symbol);
    const bgPx = referencePriceOfLeg(bgH);
    const ctPx = referencePriceOfLeg(ctH);
    if (!bgPx || !ctPx || !bgH?.spec?.quantityStep || !ctH?.spec?.quantityStep) return null;
    const avgPx = (bgPx + ctPx) / 2;
    const step = pairStep(params, bgH.spec, ctH.spec);
    const shares = divFloorToStep(
      numberToDecimal(totalTargetHynixUsd * hw.weight),
      numberToDecimal(avgPx),
      step,
    );
    const notionalUsd = round2(Number(shares) * avgPx);
    hynixLegs.push({ symbol: hw.symbol, shares, notionalUsd, bitgetPrice: bgPx, counterPrice: ctPx });
    actualTotalHynixUsd += notionalUsd;
  }

  return {
    koruShares,
    koruNotionalUsd,
    hynixLegs,
    totalHynixUsd: round2(actualTotalHynixUsd),
  };
}

/** 单笔最小量较大时拆分可行性不单调，如每批 3～4 股，5 股不能下、6 股能下。
 * 先求资金和深度上限，再按触发腿的可拆量回退。指定试算及预览数量不会自动缩小。 */
export function splittableInput(cfg: BitgetKoruConfig, market: BitgetKoruMarketView, input: number): number {
  if (cfg.counterVenue !== 'binance' || !input) return input;
  const quantities = (targetKoruUsd: number) => {
    const a = planAlignedFourLegShares({ ...cfg, market, targetKoruUsd });
    return a ? [{ symbol: KORU_SYMBOL, shares: a.koruShares }, ...a.hynixLegs] : [];
  };
  let cap = input;
  for (let attempt = 0; attempt < 8; attempt++) {
    const legs = quantities(cap);
    if (!legs.length) return 0;
    const issue = pairSizeIssue(cfg, market, legs);
    if (!issue) return cap;
    const lower = issue.lower;
    if (!lower) return 0;
    // 护盾由 KORU 实际股数再取整。按同一函数反查，避免用未对齐的倍数反推。
    let lo = 0, hi = cap;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      const qty = quantities(mid).find(l => l.symbol === lower.symbol)?.shares ?? '0';
      if (cmp(qty, lower.shares) <= 0) lo = mid;
      else hi = mid;
    }
    cap = Math.floor(lo * 100) / 100;
  }
  return 0;
}

/** 资金配比与成本/ROI 自动测算器。 */
export function shockPct(cfg: BitgetKoruConfig, market: BitgetKoruMarketView): number {
  const px = referencePriceOfLeg(findLegQuote(market, 'bitget', KORU_SYMBOL));
  const perShare = cfg.dividendTerms.perShareUsd;
  return Math.max(MIN_LAG_DROP_PCT_FLOOR, cfg.lagDropPct, cfg.dividendTerms.expectedDividendPct,
    perShare && px ? 100 * perShare / px : 0);
}

export function computeCapitalPlan(params: {
  config: BitgetKoruConfig;
  market: BitgetKoruMarketView;
  utaLeverage?: Record<string, number>;
  bitgetLimits?: ClassicLimits;
  counterLimits?: ClassicLimits;
  okxPoolAccountsCount?: number;
  existingBitgetNotionalBySymbol?: Partial<Record<BitgetKoruSymbol, number>>;
  existingCounterNotionalBySymbol?: Partial<Record<BitgetKoruSymbol, number>>;
  existingCounterKoruShares?: number;
}): BitgetKoruCapitalPlan {
  const { config, market } = params;
  const totalCapital = Math.max(0, Number.isFinite(config.totalCapitalUsd) ? config.totalCapitalUsd : 0);
  const counter = config.counterVenue;
  const hynixRatio = Math.max(0, config.hynixRatio);
  const splitMode = config.hynixSplitMode;
  const lagDropPct = shockPct(config, market);
  const minLagBufPct = Math.max(MIN_BITGET_LAG_BUFFER_FLOOR_PCT, config.minBitgetLagBufferPct);
  const okxMultiplier = counter === 'okx' ? Math.max(1, params.okxPoolAccountsCount ?? 1) : 1;

  const bgKoruLeg = findLegQuote(market, 'bitget', KORU_SYMBOL);
  const ctKoruLeg = findLegQuote(market, counter, KORU_SYMBOL);
  const koruPx = referencePriceOfLeg(bgKoruLeg) ?? referencePriceOfLeg(ctKoruLeg);
  const ctKoruPx = referencePriceOfLeg(ctKoruLeg);
  const hynixWeights = hynixRatio > 0 ? getActiveHynixSymbols(splitMode) : [];
  const hynixPxMap = new Map<BitgetKoruSymbol, number>();
  let missingPrice = koruPx === null;
  for (const hw of hynixWeights) {
    const px = referencePriceOfLeg(findLegQuote(market, 'bitget', hw.symbol))
      ?? referencePriceOfLeg(findLegQuote(market, counter, hw.symbol));
    if (px === null) missingPrice = true;
    else hynixPxMap.set(hw.symbol, px);
  }
  const active = [KORU_SYMBOL, ...hynixWeights.map(h => h.symbol)];
  const bgTiers = new Map(active.map(sym => [sym, openingTiers(market, 'bitget', sym, params.utaLeverage, params.bitgetLimits)]));
  const ctTiers = new Map(active.map(sym => [sym, openingTiers(market, counter, sym, undefined, params.counterLimits)]));
  const missingTiers = active.some(sym => !bgTiers.get(sym) || !ctTiers.get(sym));
  const riskPrices = new Map<string, number>();
  const missingRules = counter === 'binance' && active.some(symbol =>
    (['bitget', 'binance'] as const).some(venue => {
      const leg = findLegQuote(market, venue, symbol);
      const price = leg && openingRiskPrice(config, leg);
      if (!leg?.spec || !price) return true;
      riskPrices.set(venue + symbol, price);
      return pairOrderType(config, venue) === 'market' && !hasMarketRule(leg.spec);
    }));
  if (missingTiers || missingRules || missingPrice || koruPx === null) {
    const half = round2(totalCapital * 0.5);
    return {
      totalCapitalUsd: round2(totalCapital),
      counterVenue: counter,
      hynixRatio,
      hynixSplitMode: splitMode,
      recommendedBitgetUsd: half,
      recommendedCounterUsd: round2(totalCapital - half),
      recommendedBitgetPct: totalCapital > 0 ? 50 : 0,
      recommendedCounterPct: totalCapital > 0 ? 50 : 0,
      safeMaxKoruUsd: 0,
      safeMaxKoruShares: '0',
      bindingConstraint: params.utaLeverage && active.some(sym => !bgTiers.get(sym)) ? 'bitget_uta_unavailable' : 'market_unavailable',
      legsBreakdown: [],
      roundTripMakerFeeUsd: 0,
      roundTripMakerTakerFeeUsd: 0,
      roundTripTakerFeeUsd: 0,
      expectedGrossDividendUsd: 0,
    };
  }

  const bgKoruTiers = bgTiers.get(KORU_SYMBOL)!;
  const ctKoruTiers = ctTiers.get(KORU_SYMBOL)!;

  const extBg = params.existingBitgetNotionalBySymbol ?? {};
  const extCt = params.existingCounterNotionalBySymbol ?? {};
  const extCtKoruShares = params.existingCounterKoruShares ?? 0;

  // 账户跨档时既有仓位一并重算，不能只乘本次新增名义。
  const increment = (sym: BitgetKoruSymbol, addedUsd: number, after: TieredMarginResult, bg: boolean) => {
    if (!(bg ? params.utaLeverage || params.bitgetLimits : params.counterLimits)) {
      return { imUsd: round2(addedUsd * after.imr), mmUsd: round2(addedUsd * after.mmr) };
    }
    const before = computeTieredMargin((bg ? extBg : extCt)[sym] ?? 0, 0, (bg ? bgTiers : ctTiers).get(sym)!.tiers);
    return { imUsd: round2(Math.max(0, after.imUsd - before.imUsd)), mmUsd: round2(Math.max(0, after.mmUsd - before.mmUsd)) };
  };

  const requiredForQ = (qKoruUsd: number): {
    bgReqUsd: number;
    ctReqUsd: number;
    legs: CapitalPlanLegBreakdown[];
    capHit: string | null;
  } => {
    // 股数以中价对齐，新增名义和保证金按与预览一致的两腿滑点预算封顶。
    const aligned = counter === 'binance' ? planAlignedFourLegShares({ ...config, market, targetKoruUsd: qKoruUsd }) : null;
    const koruSharesNum = counter === 'binance' ? Number(aligned?.koruShares ?? 0) : qKoruUsd / koruPx;
    const koruShares = aligned?.koruShares ?? numberToDecimal(koruSharesNum, 4);
    const bgKoruUsd = counter === 'binance' ? koruSharesNum * riskPrices.get('bitget' + KORU_SYMBOL)! : qKoruUsd;
    const ctKoruUsd = counter === 'binance' ? koruSharesNum * riskPrices.get(counter + KORU_SYMBOL)! : qKoruUsd;
    const bgKoruTotalUsd = bgKoruUsd + (extBg[KORU_SYMBOL] ?? 0);
    const ctKoruTotalUsd = ctKoruUsd + (extCt[KORU_SYMBOL] ?? 0);
    const ctKoruTotalShares = koruSharesNum + extCtKoruShares;

    const bgKoruMargin = computeTieredMargin(bgKoruTotalUsd, koruSharesNum, bgKoruTiers.tiers);
    const ctKoruMargin = computeTieredMargin(ctKoruTotalUsd, ctKoruTotalShares, ctKoruTiers.tiers);

    let bgIm = bgKoruMargin.imUsd;
    let bgMm = bgKoruMargin.mmUsd;
    let ctIm = ctKoruMargin.imUsd;
    let ctMm = ctKoruMargin.mmUsd;

    const bgMakerBps = config.fees.bitgetMakerBps;
    const bgTakerBps = config.fees.bitgetTakerBps;
    const ctMakerBps = counter === 'binance' ? config.fees.binanceMakerBps : config.fees.okxMakerBps;
    const ctTakerBps = counter === 'binance' ? config.fees.binanceTakerBps : config.fees.okxTakerBps;

    let capHit: string | null = null;
    if (bgKoruTotalUsd > bgKoruTiers.maxUsd) capHit = params.utaLeverage ? 'bitget_uta_tier' : 'bitget_koru_cap';
    else if (ctKoruTotalUsd > ctKoruTiers.maxUsd) capHit = 'counter_koru_cap';
    else if (bgKoruTotalUsd > config.caps.bitgetPerContractUsd) capHit = 'bitget_koru_cap';
    if (!capHit) {
      if (counter === 'binance' && ctKoruTotalUsd > config.caps.binanceKoruUsd) {
        capHit = 'counter_koru_cap';
      } else if (counter === 'okx' && ctKoruTotalShares > config.caps.okxKoruMaxShares * okxMultiplier) {
        capHit = 'counter_koru_cap';
      }
    }

    const legs: CapitalPlanLegBreakdown[] = [
      {
        venue: 'bitget',
        symbol: KORU_SYMBOL,
        side: 'buy',
        notionalUsd: round2(bgKoruUsd),
        shares: koruShares,
        ...increment(KORU_SYMBOL, bgKoruUsd, bgKoruMargin, true),
        maxLeverage: bgKoruMargin.maxLeverage,
        tierSource: bgKoruTiers.source,
        makerFeeBps: bgMakerBps,
        takerFeeBps: bgTakerBps,
      },
      {
        venue: counter,
        symbol: KORU_SYMBOL,
        side: 'sell',
        notionalUsd: round2(ctKoruUsd),
        shares: koruShares,
        ...increment(KORU_SYMBOL, ctKoruUsd, ctKoruMargin, false),
        maxLeverage: ctKoruMargin.maxLeverage,
        tierSource: ctKoruTiers.source,
        makerFeeBps: ctMakerBps,
        takerFeeBps: ctTakerBps,
      },
    ];

    for (const hw of hynixWeights) {
      const hUsd = qKoruUsd * hynixRatio * hw.weight;
      const hPx = hynixPxMap.get(hw.symbol)!;
      const pair = aligned?.hynixLegs.find(h => h.symbol === hw.symbol);
      const hShares = counter === 'binance' ? Number(pair?.shares ?? 0) : hUsd / hPx;
      const shares = pair?.shares ?? numberToDecimal(hShares, 4);
      const bgHUsd = counter === 'binance' ? hShares * riskPrices.get('bitget' + hw.symbol)! : hUsd;
      const ctHUsd = counter === 'binance' ? hShares * riskPrices.get(counter + hw.symbol)! : hUsd;
      const bgT = bgTiers.get(hw.symbol)!;
      const ctT = ctTiers.get(hw.symbol)!;
      const bgHUsdTotal = bgHUsd + (extBg[hw.symbol] ?? 0);
      const ctHUsdTotal = ctHUsd + (extCt[hw.symbol] ?? 0);
      const bgHM = computeTieredMargin(bgHUsdTotal, hShares, bgT.tiers);
      const ctHM = computeTieredMargin(ctHUsdTotal, hShares, ctT.tiers);
      bgIm += bgHM.imUsd;
      bgMm += bgHM.mmUsd;
      ctIm += ctHM.imUsd;
      ctMm += ctHM.mmUsd;

      if (!capHit && bgHUsdTotal > bgT.maxUsd) capHit = params.utaLeverage ? 'bitget_uta_tier' : 'bitget_hynix_cap';
      if (!capHit && ctHUsdTotal > ctT.maxUsd) capHit = 'counter_hynix_cap';
      if (!capHit && bgHUsdTotal > config.caps.bitgetPerContractUsd) capHit = 'bitget_hynix_cap';
      const ctHynixCap = counter === 'binance'
        ? config.caps.binanceHynixPerContractUsd
        : config.caps.okxHynixPerContractUsd * okxMultiplier;
      if (!capHit && ctHUsdTotal > ctHynixCap) capHit = 'counter_hynix_cap';

      legs.push(
        {
          venue: 'bitget',
          symbol: hw.symbol,
          side: 'sell',
          notionalUsd: round2(bgHUsd),
          shares,
          ...increment(hw.symbol, bgHUsd, bgHM, true),
          maxLeverage: bgHM.maxLeverage,
          tierSource: bgT.source,
          makerFeeBps: bgMakerBps,
          takerFeeBps: bgTakerBps,
        },
        {
          venue: counter,
          symbol: hw.symbol,
          side: 'buy',
          notionalUsd: round2(ctHUsd),
          shares,
          ...increment(hw.symbol, ctHUsd, ctHM, false),
          maxLeverage: ctHM.maxLeverage,
          tierSource: ctT.source,
          makerFeeBps: ctMakerBps,
          takerFeeBps: ctTakerBps,
        },
      );
    }

    // Bitget 所需最低权益：计入存量 extBg KORU 名义，同时满足 IM 留 5% 余量、(权益-MM)/Q_KORU >= minLagBufPct%、且扣 -lagDropPct% 仍 > MM
    const bgLagReq = bgMm + (Math.max(minLagBufPct, lagDropPct + 1.5) / 100) * bgKoruTotalUsd;
    const bgImReq = bgIm * 1.05;
    // 预留开仓费用，不提前使用挂单返佣。
    const openingCost = (venue: BitgetKoruVenue) => counter === 'binance' ? legs.reduce((sum, leg) => {
      const bps = pairOrderType(config, venue) === 'post_only' ? leg.makerFeeBps : leg.takerFeeBps;
      return leg.venue === venue ? sum + leg.notionalUsd * Math.max(0, bps) / 10_000 : sum;
    }, 0) : 0;
    const bgReqUsd = Math.max(bgLagReq, bgImReq) + openingCost('bitget');

    // 对手所所需最低权益：计入存量 extCt KORU 名义，IM 留 10% 余量，且能承受 warnCounterDivergencePct%（或至少 5%）KORU 反向偏离
    const divPct = Math.max(5, config.warnCounterDivergencePct || 10);
    const ctDivReq = ctMm + (divPct / 100) * ctKoruTotalUsd;
    const ctImReq = ctIm * 1.1;
    const ctReqUsd = Math.max(ctDivReq, ctImReq) + openingCost(counter);

    return { bgReqUsd, ctReqUsd, legs, capHit };
  };

  // 二分求解在 totalCapitalUsd 与甜点档硬帽下的最大安全 Q_KORU
  let lo = 0;
  let hi = Math.max(config.caps.bitgetPerContractUsd, totalCapital * 20, 1);
  let bindingConstraint = 'bitget_lag_buffer';
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const res = requiredForQ(mid);
    if (res.capHit) {
      bindingConstraint = res.capHit;
      hi = mid;
      continue;
    }
    if (res.bgReqUsd + res.ctReqUsd <= totalCapital) {
      lo = mid;
    } else {
      bindingConstraint = res.bgReqUsd >= res.ctReqUsd ? 'bitget_lag_buffer' : 'counter_margin';
      hi = mid;
    }
  }

  let safeMaxKoruUsd = Math.floor(lo * 100) / 100;
  const splittable = splittableInput(config, market, safeMaxKoruUsd);
  // 当前杠杆下连一步都开不了时，保留档位受限的原因。
  if (splittable < safeMaxKoruUsd && (splittable > 0 || bindingConstraint !== 'bitget_uta_tier')) bindingConstraint = 'quantity_limit';
  const finalEval = requiredForQ(splittable);
  if (counter === 'binance') {
    safeMaxKoruUsd = Number(mul(finalEval.legs[0].shares, numberToDecimal((koruPx + ctKoruPx!) / 2)));
  }
  const totalReq = finalEval.bgReqUsd + finalEval.ctReqUsd;
  let recommendedBitgetUsd = 0;
  let recommendedCounterUsd = 0;
  if (totalCapital > 0) {
    if (totalReq > 0) {
      // 按双方最低需求占比分配总本金，多余资本同样按风控比例缓冲
      const bgRatio = finalEval.bgReqUsd / totalReq;
      recommendedBitgetUsd = round2(totalCapital * bgRatio);
      recommendedCounterUsd = round2(totalCapital - recommendedBitgetUsd);
    } else {
      recommendedBitgetUsd = round2(totalCapital * 0.5);
      recommendedCounterUsd = round2(totalCapital - recommendedBitgetUsd);
    }
  }
  const recommendedBitgetPct = totalCapital > 0 ? round2((recommendedBitgetUsd / totalCapital) * 100) : 0;
  const recommendedCounterPct = totalCapital > 0 ? round2((recommendedCounterUsd / totalCapital) * 100) : 0;

  // 三档手续费（往返 = 开 + 平 = 2 × 单边）
  let roundTripMakerFeeUsd = 0;
  let roundTripMakerTakerFeeUsd = 0;
  let roundTripTakerFeeUsd = 0;
  for (const leg of finalEval.legs) {
    const maker = leg.notionalUsd * (leg.makerFeeBps / 10_000) * 2;
    const taker = leg.notionalUsd * (leg.takerFeeBps / 10_000) * 2;
    roundTripMakerFeeUsd += maker;
    roundTripTakerFeeUsd += taker;
    // 旧 OKX 仍按 KORU 吃单、海力士挂单估算。
    const type = pairOrderType(config, leg.venue);
    roundTripMakerTakerFeeUsd += (type ? type === 'market' : leg.symbol === KORU_SYMBOL) ? taker : maker;
  }
  roundTripMakerFeeUsd = round2(roundTripMakerFeeUsd);
  roundTripMakerTakerFeeUsd = round2(roundTripMakerTakerFeeUsd);
  roundTripTakerFeeUsd = round2(roundTripTakerFeeUsd);

  const expectedDivPct = Math.max(0, Number(config.dividendTerms.expectedDividendPct) || 0);
  const safeMaxKoruShares = finalEval.legs[0].shares;
  const expectedGrossDividendUsd = round2((counter === 'binance' ? Number(safeMaxKoruShares) : safeMaxKoruUsd / koruPx)
    * (config.dividendTerms.perShareUsd || koruPx * expectedDivPct / 100));

  return {
    totalCapitalUsd: round2(totalCapital),
    counterVenue: counter,
    hynixRatio,
    hynixSplitMode: splitMode,
    recommendedBitgetUsd,
    recommendedCounterUsd,
    recommendedBitgetPct,
    recommendedCounterPct,
    safeMaxKoruUsd,
    safeMaxKoruShares,
    bindingConstraint,
    legsBreakdown: finalEval.legs,
    roundTripMakerFeeUsd,
    roundTripMakerTakerFeeUsd,
    roundTripTakerFeeUsd,
    expectedGrossDividendUsd,
  };
}

/** 聚合四腿风险视图（含外部存量仓位对 IM/MM 与缓冲的占用）。 */
export function computeRiskView(params: {
  config: BitgetKoruConfig;
  market: BitgetKoruMarketView;
  utaLeverage?: Record<string, number>;
  bitgetLimits?: ClassicLimits;
  counterLimits?: ClassicLimits;
  bitgetEquityUsd: number;
  counterEquityUsd: number;
  bitgetIncrementalMmUsd?: number;
  counterIncrementalMmUsd?: number;
  bitgetRemoteMmUsd?: number | null;
  counterRemoteMmUsd?: number | null;
  bitgetTotalNotionalBySymbol: Partial<Record<BitgetKoruSymbol, number>>;
  bitgetTotalSharesBySymbol: Partial<Record<BitgetKoruSymbol, number>>;
  counterTotalNotionalBySymbol: Partial<Record<BitgetKoruSymbol, number>>;
  counterTotalSharesBySymbol: Partial<Record<BitgetKoruSymbol, number>>;
  externalPositionsDetected: ExternalPositionInfo[];
  extraGateBlockers?: string[];
  reduceOnlyWindowActive?: boolean;
}): BitgetKoruRiskView {
  let bgIm = 0;
  let bgMmComputed = 0;
  let ctIm = 0;
  let ctMmComputed = 0;

  for (const sym of ALL_SYMBOLS) {
    const bgNotional = Math.abs(params.bitgetTotalNotionalBySymbol[sym] ?? 0);
    const bgShares = Math.abs(params.bitgetTotalSharesBySymbol[sym] ?? 0);
    if (bgNotional > 0) {
      // 持仓只读估算不阻断只减。增仓使用 openingTiers，在缺杠杆或缺分档时拒绝。
      const tiers = openingTiers(params.market, 'bitget', sym, params.utaLeverage, params.bitgetLimits) ?? getTiersFor(params.market, 'bitget', sym);
      const m = computeTieredMargin(bgNotional, bgShares, tiers.tiers);
      bgIm += m.imUsd;
      bgMmComputed += m.mmUsd;
    }
    const ctNotional = Math.abs(params.counterTotalNotionalBySymbol[sym] ?? 0);
    const ctShares = Math.abs(params.counterTotalSharesBySymbol[sym] ?? 0);
    if (ctNotional > 0) {
      const venue = params.config.counterVenue;
      const tiers = openingTiers(params.market, venue, sym, undefined, params.counterLimits) ?? getTiersFor(params.market, venue, sym);
      const m = computeTieredMargin(ctNotional, ctShares, tiers.tiers);
      ctIm += m.imUsd;
      ctMmComputed += m.mmUsd;
    }
  }

  // 全户现有 MM 包含其他品种，投影时只叠加目标品种分档后的增量。
  const bgMm = Math.max(bgMmComputed, (params.bitgetRemoteMmUsd ?? 0) + (params.bitgetIncrementalMmUsd ?? 0));
  const ctMm = Math.max(ctMmComputed, (params.counterRemoteMmUsd ?? 0) + (params.counterIncrementalMmUsd ?? 0));

  const bgKoruNotional = round2(Math.abs(params.bitgetTotalNotionalBySymbol[KORU_SYMBOL] ?? 0));
  const ctKoruNotional = round2(Math.abs(params.counterTotalNotionalBySymbol[KORU_SYMBOL] ?? 0));
  const lag = computeLagGuard({
    bitgetEquityUsd: params.bitgetEquityUsd,
    bitgetMmUsd: bgMm,
    bitgetKoruNotionalUsd: bgKoruNotional,
    lagDropPct: shockPct(params.config, params.market),
    minBitgetLagBufferPct: params.config.minBitgetLagBufferPct,
  });

  const tolerableCounterDivergencePct = ctKoruNotional > 0
    ? round2(((params.counterEquityUsd - ctMm) / ctKoruNotional) * 100)
    : null;

  const reduceOnlyWindowActive = params.reduceOnlyWindowActive ?? isInReduceOnlyWindow(
    Date.now(),
    params.config.dividendTerms.reduceOnlyWindowStartUtc8,
    params.config.dividendTerms.reduceOnlyWindowEndUtc8,
  );

  const blockers: string[] = [...(params.extraGateBlockers ?? [])];
  if (lag.blocked && lag.lagGuardReason) blockers.push(lag.lagGuardReason);

  return {
    bitgetEquityUsd: round2(params.bitgetEquityUsd),
    bitgetImUsd: round2(bgIm),
    bitgetMmUsd: round2(bgMm),
    bitgetKoruNotionalUsd: bgKoruNotional,
    bitgetLagDropPct: shockPct(params.config, params.market),
    preShockBufferPct: lag.preShockBufferPct,
    postShockBufferPct: lag.postShockBufferPct,
    minBitgetLagBufferPct: Math.max(MIN_BITGET_LAG_BUFFER_FLOOR_PCT, params.config.minBitgetLagBufferPct),
    lagGuardStatus: lag.lagGuardStatus,
    lagGuardReason: lag.lagGuardReason,
    counterEquityUsd: round2(params.counterEquityUsd),
    counterImUsd: round2(ctIm),
    counterMmUsd: round2(ctMm),
    counterKoruNotionalUsd: ctKoruNotional,
    tolerableBitgetDivergencePct: lag.tolerableBitgetDivergencePct,
    tolerableCounterDivergencePct,
    reduceOnlyWindowActive,
    externalPositionsDetected: params.externalPositionsDetected,
    gateBlockers: blockers,
  };
}

/** 精确十进制跨所同品种净敞口计算。 */
export function computeExposureView(params: {
  bitgetLongKoru: string;
  counterShortKoru: string;
  bitgetShortSkhynix: string;
  counterLongSkhynix: string;
  bitgetShortSkhy: string;
  counterLongSkhy: string;
  market: Pick<BitgetKoruMarketView, 'legs'>;
  counterVenue: CounterVenue;
}): BitgetKoruExposureView {
  const koruNet = sub(params.bitgetLongKoru, params.counterShortKoru);
  const skhynixNet = sub(params.counterLongSkhynix, params.bitgetShortSkhynix);
  const skhyNet = sub(params.counterLongSkhy, params.bitgetShortSkhy);

  const pxOf = (sym: BitgetKoruSymbol): number =>
    referencePriceOfLeg(findLegQuote(params.market, 'bitget', sym))
    ?? referencePriceOfLeg(findLegQuote(params.market, params.counterVenue, sym))
    ?? 0;

  const driftUsd = round2(
    Math.abs(Number(koruNet)) * pxOf(KORU_SYMBOL)
    + Math.abs(Number(skhynixNet)) * pxOf(SKHYNIX_SYMBOL)
    + Math.abs(Number(skhyNet)) * pxOf(SKHY_SYMBOL),
  );

  const balanced = isZero(koruNet) && isZero(skhynixNet) && isZero(skhyNet);
  return {
    koruBitgetLongShares: params.bitgetLongKoru,
    koruCounterShortShares: params.counterShortKoru,
    koruNetShares: koruNet,
    skhynixBitgetShortShares: params.bitgetShortSkhynix,
    skhynixCounterLongShares: params.counterLongSkhynix,
    skhynixNetShares: skhynixNet,
    skhyBitgetShortShares: params.bitgetShortSkhy,
    skhyCounterLongShares: params.counterLongSkhy,
    skhyNetShares: skhyNet,
    totalNotionalDriftUsd: driftUsd,
    balanced,
  };
}

export interface RepairOrderPlan {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  shares: string;
}

/**
 * 残腿修复规划：
 * - reduce_residual（L084 豁免）：减掉多出的一侧，只平不加；
 * - hedge_missing：补齐缺失的一侧，严格遵守方向守卫（严禁 Bitget 空 KORU 等）。
 */
export function planRepairOrders(
  exposure: BitgetKoruExposureView,
  counterVenue: CounterVenue,
  mode: RepairMode,
  stepByVenueSymbol: (venue: BitgetKoruVenue, symbol: BitgetKoruSymbol) => string,
): RepairOrderPlan[] {
  const out: RepairOrderPlan[] = [];
  const push = (venue: BitgetKoruVenue, symbol: BitgetKoruSymbol, side: 'buy' | 'sell', reduceOnly: boolean, rawQty: string): void => {
    const qty = floorToStep(decAbs(rawQty), stepByVenueSymbol(venue, symbol));
    if (isZero(qty)) return;
    assertAllowedDirection(venue, symbol, side, reduceOnly);
    out.push({ venue, symbol, side, reduceOnly, shares: qty });
  };

  // KORU：bitget 做多，counter 做空
  if (cmp(exposure.koruNetShares, '0') > 0) {
    // Bitget 多单多出
    if (mode === 'reduce_residual') push('bitget', KORU_SYMBOL, 'sell', true, exposure.koruNetShares);
    else push(counterVenue, KORU_SYMBOL, 'sell', false, exposure.koruNetShares);
  } else if (cmp(exposure.koruNetShares, '0') < 0) {
    // 对手所空单多出
    if (mode === 'reduce_residual') push(counterVenue, KORU_SYMBOL, 'buy', true, exposure.koruNetShares);
    else push('bitget', KORU_SYMBOL, 'buy', false, exposure.koruNetShares);
  }

  // SKHYNIX：counter 做多，bitget 做空
  if (cmp(exposure.skhynixNetShares, '0') > 0) {
    // 对手所多单多出
    if (mode === 'reduce_residual') push(counterVenue, SKHYNIX_SYMBOL, 'sell', true, exposure.skhynixNetShares);
    else push('bitget', SKHYNIX_SYMBOL, 'sell', false, exposure.skhynixNetShares);
  } else if (cmp(exposure.skhynixNetShares, '0') < 0) {
    // Bitget 空单多出
    if (mode === 'reduce_residual') push('bitget', SKHYNIX_SYMBOL, 'buy', true, exposure.skhynixNetShares);
    else push(counterVenue, SKHYNIX_SYMBOL, 'buy', false, exposure.skhynixNetShares);
  }

  // SKHY：counter 做多，bitget 做空
  if (cmp(exposure.skhyNetShares, '0') > 0) {
    if (mode === 'reduce_residual') push(counterVenue, SKHY_SYMBOL, 'sell', true, exposure.skhyNetShares);
    else push('bitget', SKHY_SYMBOL, 'sell', false, exposure.skhyNetShares);
  } else if (cmp(exposure.skhyNetShares, '0') < 0) {
    if (mode === 'reduce_residual') push('bitget', SKHY_SYMBOL, 'buy', true, exposure.skhyNetShares);
    else push(counterVenue, SKHY_SYMBOL, 'buy', false, exposure.skhyNetShares);
  }

  return out;
}

/** 精确十进制累加：字符串数组求和。 */
export function sumDecimals(values: readonly string[]): string {
  return values.length === 0 ? '0' : add(...values);
}

/** 计算给定价格与数量的精确名义金额。 */
export function exactNotional(qty: string, price: string): string {
  return mul(qty, price);
}
