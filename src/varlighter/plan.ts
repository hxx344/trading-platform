// 实盘下单预演（docs/varlighter.md 第 8 节、docs/dexspread.md 第 6 节）：按最新样本算出两腿将要提交的数量与限价，并核对各场所的
// 最小数量、最小金额与精度。只生成计划，不签名、不发送；实盘（live.ts）用它定两腿的数量与第一腿的限价。
import { VENUE_NAMES, bucketOf, hyperliquidCoinOf, isHyperliquidVenue, isLive, spreadOf, type LegInfo, type PairInfo, type Sample, type VenueId } from './model.ts';
import type { Direction } from './strategy.ts';

export interface PlanCheck { ok: boolean; label: string }
export interface LegPlan {
  venue: VenueId; side: 'buy' | 'sell';
  /** 基础数量（十进制字符串，已按精度向下取整）。 */ qty: string;
  /** 预期成交价与带滑点保护的限价（该场所原始价格，不乘乘数）。 */ expected: number; limit: string;
  notionalUsd: number;
  /** 交易所下单接口里的字段（预览）。 */ fields: Record<string, string | number | boolean>;
}
export interface OrderPlan {
  /** 配对键。 */ symbol: string; direction: Direction; notionalUsd: number; at: number;
  legs: LegPlan[]; checks: PlanCheck[]; ready: boolean;
  /** 先下哪条腿、另一条腿失败时怎么处理。 */ sequence: string[];
}

export const floorTo = (value: number, decimals: number) => { const scale = 10 ** decimals; return Math.floor(value * scale + 1e-9) / scale; };
export const roundTo = (value: number, decimals: number, up: boolean) => { const scale = 10 ** decimals; return (up ? Math.ceil(value * scale - 1e-9) : Math.floor(value * scale + 1e-9)) / scale; };
/** Hyperliquid 价格最多 5 位有效数字。 */
export const significant = (value: number, digits: number) => Number(value.toPrecision(digits));
/**
 * Hyperliquid 价格方向性取整：同时满足最多 5 位有效数字（整数不受限）与最多 priceDecimals 位小数；
 * 买单向上（不低于原值）、卖单向下（不高于原值），消除先 toPrecision(5) 四舍五入导致的反向漂移。
 */
export function roundHyperliquidPrice(value: number, priceDecimals: number, up: boolean): number {
  if (!(value > 0) || !Number.isFinite(value)) return roundTo(value, priceDecimals, up);
  const exp = Number(value.toExponential().split('e')[1]);
  const effectiveDecimals = Math.min(priceDecimals, Math.max(0, 4 - exp));
  return roundTo(value, effectiveDecimals, up);
}

/** 下单前报价须足够新、两边须对得上：较慢一腿报价距现在与两腿报价时刻之差的上限。 */
export const PLAN_MAX_QUOTE_AGE_MS = 90_000;
/** 采集时已按 75 秒对齐，这里是兜底，防止用库里拼出的旧样本。 */
export const PLAN_MAX_ALIGN_MS = 75_000;
/** 时钟差：报价时刻晚于本机不超过 5 秒时按 0 秒算，不判失败。 */
const CLOCK_SKEW_MS = 5_000;

function legFields(leg: LegInfo, side: 'buy' | 'sell', qty: number, qtyText: string, limit: number, limitText: string, slip: number): Record<string, string | number | boolean> {
  const market = leg.market;
  if (leg.venue === 'var') return { underlying: leg.symbol, side, qty: qtyText, max_slippage: slip, order_type: 'market (RFQ)' };
  if (isHyperliquidVenue(leg.venue)) return { coin: market.coin ?? hyperliquidCoinOf(leg.venue, leg.symbol), is_buy: side === 'buy', sz: qtyText, limit_px: limitText, order_type: 'limit', tif: 'Ioc', reduce_only: false };
  const sizeDecimals = market.sizeDecimals ?? 0, priceDecimals = market.priceDecimals ?? 0;
  return { market_index: market.id, base_amount: Math.round(qty * 10 ** sizeDecimals), price: Math.round(limit * 10 ** priceDecimals), is_ask: side === 'sell', order_type: 'LIMIT', time_in_force: 'IMMEDIATE_OR_CANCEL', reduce_only: false };
}

/** 带滑点保护的限价（数值与按精度写出的文本）：买单向上、卖单向下取整；Hyperliquid 盘口按 5 位有效数字与小数位同步方向性取整。 */
export function limitPrice(leg: LegInfo, side: 'buy' | 'sell', expected: number, slippageBps: number): [number, string] {
  const slip = slippageBps / 10_000, raw = side === 'buy' ? expected * (1 + slip) : expected * (1 - slip), decimals = leg.market.priceDecimals;
  if (leg.venue === 'var' || decimals === null) return [raw, raw.toPrecision(8)];
  const rounded = isHyperliquidVenue(leg.venue) ? roundHyperliquidPrice(raw, decimals, side === 'buy') : roundTo(raw, decimals, side === 'buy');
  return [rounded, rounded.toFixed(decimals)];
}

/**
 * 第二腿的经济边界价（第二腿的原价，docs/dexspread.md 第 23 节）：第一腿已按 leadPrice 成交，第二腿成交在这个价以内（买不高于、卖不低于）时，
 * 这一对的价差相对基线仍留有 edgeBps。价差按 (A − 乘数 × B) ÷ (乘数 × B) 算（基点）；spreadOf 的分母是 B 的中间价，两者只差基点的万分之几。算不出来返回 null。
 */
export function hedgeBound(direction: Direction, lead: 'a' | 'b', leadPrice: number, ratio: number, baselineBps: number, edgeBps: number): number | null {
  const keep = 1 + (direction === 'a_rich' ? baselineBps + edgeBps : baselineBps - edgeBps) / 10_000;
  if (!(keep > 0 && leadPrice > 0 && ratio > 0)) return null;
  const bound = lead === 'a' ? leadPrice / (ratio * keep) : leadPrice * ratio * keep;
  return Number.isFinite(bound) && bound > 0 ? bound : null;
}

/** maxSlippageBps 与 legBSlippageBps 是 A 腿、B 腿的限价滑点；lead 是两腿都是限价簿时先下哪条（带 Var 腿的配对总是先下 Var）。 */
export function orderPlan(pair: PairInfo, sample: Sample, direction: Direction, notionalUsd: number, maxSlippageBps: number, now: number, legBSlippageBps = maxSlippageBps, lead: 'a' | 'b' = 'a', parallel = false): OrderPlan {
  const checks: PlanCheck[] = [], k = pair.ratio, aName = VENUE_NAMES[pair.a.venue], bName = VENUE_NAMES[pair.b.venue];
  const spread = spreadOf(sample, bucketOf(notionalUsd));
  const rich = direction === 'a_rich';
  const aSide = rich ? 'sell' : 'buy', bSide = rich ? 'buy' : 'sell';
  // 预期价：A 腿原价；B 腿 spread 里是折算价，除以乘数回到 B 的原价。
  const aExpected = spread ? (rich ? spread.prices.aBid : spread.prices.aAsk) : rich ? sample.aBid0 : sample.aAsk0;
  const bExpected = spread ? (rich ? spread.prices.bAsk : spread.prices.bBid) / k : rich ? sample.bAsk0 : sample.bBid0;
  const bMid = (sample.bBid0 + sample.bAsk0) / 2;
  // 数量以有精度的一腿为准：B 有精度时先定 B 的数量（名义 ÷ B 中间价），A = B ÷ 乘数；否则先定 A。
  const aDecimals = pair.a.market.sizeDecimals, bDecimals = pair.b.market.sizeDecimals;
  let aQty: number, bQty: number;
  if (bDecimals !== null) {
    bQty = floorTo(notionalUsd / bMid, bDecimals);
    aQty = aDecimals !== null ? floorTo(bQty / k, aDecimals) : bQty / k;
    if (aDecimals !== null) {
      bQty = floorTo(aQty * k, bDecimals);
      if (bQty <= 0) aQty = 0;
      else {
        const aligned = roundTo(bQty / k, aDecimals, true);
        if (aligned < aQty && floorTo(aligned * k, bDecimals) >= bQty) aQty = aligned;
      }
    }
  }
  else { aQty = floorTo(notionalUsd / (k * bMid), aDecimals ?? 6); bQty = aQty * k; }
  const format = (qty: number, decimals: number | null, other: number | null) => decimals !== null ? qty.toFixed(decimals) : other !== null && k === 1 ? qty.toFixed(other) : String(Number(qty.toPrecision(8)));
  const aQtyText = format(aQty, aDecimals, bDecimals), bQtyText = format(bQty, bDecimals, aDecimals);
  const slipA = maxSlippageBps / 10_000, slipB = legBSlippageBps / 10_000;
  const [aLimit, aLimitText] = limitPrice(pair.a, aSide, aExpected, maxSlippageBps), [bLimit, bLimitText] = limitPrice(pair.b, bSide, bExpected, legBSlippageBps);
  for (const [leg, qty, qtyText, expected, name] of [[pair.a, aQty, aQtyText, aExpected, aName], [pair.b, bQty, bQtyText, bExpected, bName]] as const) {
    if (leg.venue === 'var') continue;
    checks.push({ ok: qty > 0, label: `按 ${name} 数量精度 ${leg.market.sizeDecimals} 位取整后数量 ${qtyText}` });
    if (leg.market.minBase > 0) checks.push({ ok: qty >= leg.market.minBase, label: `不小于 ${name} 最小数量 ${leg.market.minBase}` });
    if (leg.market.minQuote > 0) checks.push({ ok: qty * expected >= leg.market.minQuote, label: `不小于 ${name} 最小金额 ${leg.market.minQuote} USDC` });
  }
  checks.push({ ok: !!spread, label: spread ? `${bucketOf(notionalUsd)} 档两边都有可成交价${spread.estimated ? '（有一腿用一档价估算）' : ''}` : '该档位缺少可成交价（100k 档需要两腿的盘口快照）' });
  const slowAt = Math.min(sample.aAt, sample.bAt), quoteAge = Math.max(0, now - slowAt), ahead = sample.t - now > CLOCK_SKEW_MS, align = Math.abs(sample.aAt - sample.bAt);
  checks.push({ ok: !ahead && quoteAge <= PLAN_MAX_QUOTE_AGE_MS, label: ahead ? `报价时刻超前本机 ${Math.round((sample.t - now) / 1000)} 秒` : `较慢一腿报价 ${Math.round(quoteAge / 1000)} 秒前（不超过 ${PLAN_MAX_QUOTE_AGE_MS / 1000} 秒）` });
  checks.push({ ok: align <= PLAN_MAX_ALIGN_MS, label: `${aName} 与 ${bName} 报价相差 ${Math.round(align / 1000)} 秒（不超过 ${PLAN_MAX_ALIGN_MS / 1000} 秒）` });
  checks.push({ ok: pair.identity !== 'mismatch', label: pair.identity === 'verified' ? '两边合约规格已核对' : pair.identity === 'review' ? '两边合约规格待人工确认' : '两边价格差距过大，规格不同' });
  for (const leg of [pair.a, pair.b]) if (leg.venue === 'var') checks.push({ ok: false, label: 'Var 没有下单接口，带 Var 腿的配对不上实盘' });
  const legs: LegPlan[] = [
    { venue: pair.a.venue, side: aSide, qty: aQtyText, expected: aExpected, limit: aLimitText, notionalUsd: aQty * aExpected, fields: legFields(pair.a, aSide, aQty, aQtyText, aLimit, aLimitText, slipA) },
    { venue: pair.b.venue, side: bSide, qty: bQtyText, expected: bExpected, limit: bLimitText, notionalUsd: bQty * bExpected, fields: legFields(pair.b, bSide, bQty, bQtyText, bLimit, bLimitText, slipB) },
  ];
  // 先下没有盘口、按询价成交的 Var；两腿都是限价簿时按 lead（默认 A）。
  const [first, second] = !isLive(pair.b.venue) || (lead === 'b' && isLive(pair.a.venue)) ? [1, 0] : [0, 1];
  const verb = (side: 'buy' | 'sell') => side === 'buy' ? '买入' : '卖出';
  const firstLeg = legs[first], secondLeg = legs[second], firstName = VENUE_NAMES[firstLeg.venue], secondName = VENUE_NAMES[secondLeg.venue];
  const firstText = firstLeg.venue === 'var' ? `1. Var 按询价成交 ${verb(firstLeg.side)} ${firstLeg.qty}，成交价劣于 ${firstLeg.limit} 即放弃本次机会` : `1. ${firstName} 下 IOC 限价单 ${verb(firstLeg.side)} ${firstLeg.qty}，限价 ${firstLeg.limit}，未成交即放弃本次机会`;
  return {
    symbol: pair.key, direction, notionalUsd, at: sample.t, legs, checks, ready: checks.every(check => check.ok),
    sequence: parallel ? [
      `1. 同时向 ${aName}（IOC ${verb(legs[0].side)} ${legs[0].qty}，限价 ${legs[0].limit}）与 ${bName}（IOC ${verb(legs[1].side)} ${legs[1].qty}，限价 ${legs[1].limit}）并发下单`,
      `2. 两腿都在交易所立刻撮合（0 挂单）；任一腿少成交或未成时，按对冲重试与多余仓位回补规则自动处理`,
      `3. 平仓时两腿同时下只减仓（reduce_only）的 IOC 限价单`,
    ] : [
      firstText,
      `2. 按 ${firstName} 实际成交数量${k === 1 ? '' : `（× 乘数 ${k}）`}在 ${secondName}${isLive(secondLeg.venue) && !isHyperliquidVenue(pair[second === 0 ? 'a' : 'b'].venue) ? `（市场 ${pair[second === 0 ? 'a' : 'b'].market.id}）` : ''} 下 IOC 限价单 ${verb(secondLeg.side)}，限价 ${secondLeg.limit}`,
      `3. ${secondName} 未成交或部分成交：在时限内按同一限价重试，仍没补齐的数量在 ${firstName} 反向平掉，记一次单腿事件；连续两次单腿暂停该配对`,
      `4. 平仓时两腿同时下只减仓（reduce_only）的 IOC 限价单`,
    ],
  };
}
