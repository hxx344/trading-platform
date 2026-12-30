import { UUID, text, VENUES, decimalField, exactKeys, integer, isObject, oneOf, reject, type Action, type PairIntent, type Venue } from './contracts.ts';
import { cmp, fromUnits, units } from './decimal.ts';
import { nativePairSupported } from './live/pepe-units.ts';
import { isNativeSymbol } from './live/native-symbols.ts';

export interface NativePair { symbol: string; longVenue: Venue; shortVenue: Venue }
const NATIVE_OPEN_STRATEGIES = ['immediate', 'sustained-30s'] as const;
export type NativeOpenStrategyId = typeof NATIVE_OPEN_STRATEGIES[number];
export interface NativeLevel { openPercent: string; closePercent: string; targetUsdt: string }
export interface LadderSizing { price: string; step: string; minQuantity: string; maxQuantity: string; longMinimum: string; shortMinimum: string }
export interface NativeLadder {
  levels: NativeLevel[]; minOrderUsdt: string; maxOrderUsdt: string; repeat: boolean;
  /** Only the executor supplies the sizing in a confirmed plan. */
  sizing?: LadderSizing;
}
export const MAX_NATIVE_LEVELS = 10;
export interface NativeFundingGuard {
  openAnnPct: number;
  closeAnnPct: number;
  exitSpreadCapPercent: string;
  maxPaybackHours?: number;
  roundTripFeeBps?: number;
  negativeExitPeriods?: number;
  settlementFreeze?: boolean;
}
export const DEX_FUNDING_RULE_VENUES: readonly Venue[] = ['hyperliquid', 'hl-xyz', 'lighter', 'rh-lighter', 'variational', 'aster'];
export const FUNDING_RULE_VENUES: readonly Venue[] = ['binance', 'bybit', 'okx', 'bitget', 'gate', 'aster', 'hyperliquid', 'hl-xyz', 'lighter', 'rh-lighter', 'variational'];
// Tickets issued before explicit selection used this exact list to pick a leg. Keep that order on recovery.
const LEGACY_MAKER_VENUES: readonly Venue[] = ['hyperliquid', 'hl-xyz', 'aster', 'binance', 'okx'];
export const FIRST_LEG_MAKER_VENUES: readonly Venue[] = [...LEGACY_MAKER_VENUES, 'bitget'];
export const supportsFirstLegMaker = (venue: Venue): boolean => FIRST_LEG_MAKER_VENUES.includes(venue);
export interface NativeTimed {
  totalQuantity: string;
  maxQuantity: string;
  intervalSec: number;
  spreadPercent: string;
  maxLegUsdt?: string;
}
export type NativeAutomation = {
  timed: NativeTimed;
  funding?: never; ladder?: never; openStrategy?: never;
  openPercent?: never; closePercent?: never; maxLegUsdt?: never; rounds?: never;
} | {
  timed?: never;
  funding?: NativeFundingGuard;
  openPercent: string; closePercent: string; maxLegUsdt: string; rounds: number; openStrategy?: NativeOpenStrategyId; ladder?: NativeLadder;
};
export interface NativeTicket extends NativePair {
  action: Action;
  quantity: string;
  slippageBps: number;
  firstLegMaker?: true;
  /** 指定挂单方，不改变原多空方向。旧规则未指定时保留旧选择。 */
  makerLeadSide?: 'long' | 'short';
  emergencyClose?: true;
  /** 绑定服务端已核实的双腿底仓，单次或分时数量均只计新增。 */
  increase?: { baselineId: string; held: string };
  automation?: NativeAutomation;
}
export function nativeMakerLeadIsShort(ticket: Pick<NativeTicket, 'longVenue' | 'shortVenue' | 'firstLegMaker' | 'makerLeadSide'>): boolean {
  if (!ticket.firstLegMaker) return false;
  if (ticket.makerLeadSide) return ticket.makerLeadSide === 'short';
  if (LEGACY_MAKER_VENUES.includes(ticket.longVenue)) return false;
  if (LEGACY_MAKER_VENUES.includes(ticket.shortVenue)) return true;
  return !supportsFirstLegMaker(ticket.longVenue) && supportsFirstLegMaker(ticket.shortVenue);
}

function parseLadder(value: unknown): NativeLadder {
  const input = exactKeys(value, ['levels', 'minOrderUsdt', 'maxOrderUsdt', 'repeat'], ['sizing']);
  if (!Array.isArray(input.levels) || !input.levels.length || input.levels.length > MAX_NATIVE_LEVELS || typeof input.repeat !== 'boolean') {
    return reject('native_ladder', `金额梯度需要 1 至 ${MAX_NATIVE_LEVELS} 档和有效的循环方式`);
  }
  const minOrderUsdt = decimalField(input.minOrderUsdt, '单笔开仓下限');
  const maxOrderUsdt = decimalField(input.maxOrderUsdt, '单笔上限');
  if (cmp(minOrderUsdt, maxOrderUsdt) > 0) reject('native_ladder', '单笔开仓下限不能超过上限');
  const levels: NativeLevel[] = [];
  for (const item of input.levels) {
    const row = exactKeys(item, ['openPercent', 'closePercent', 'targetUsdt']);
    const label = `第 ${levels.length + 1} 档`;
    const openPercent = decimalField(row.openPercent, label + '开仓价差', 'any');
    const closePercent = decimalField(row.closePercent, label + '减仓价差', 'any');
    const targetUsdt = decimalField(row.targetUsdt, label + '累计额度');
    if (cmp(openPercent, closePercent) <= 0 || cmp(closePercent, '-100') <= 0) {
      reject('native_ladder', label + '开仓价差须高于减仓价差，减仓价差须大于 -100%');
    }
    const prev = levels.at(-1);
    if (prev && (cmp(openPercent, prev.openPercent) <= 0 || cmp(closePercent, prev.closePercent) <= 0 || cmp(targetUsdt, prev.targetUsdt) <= 0)) {
      reject('native_ladder', label + '开仓价差、减仓价差和累计额度均须高于上一档');
    }
    levels.push({ openPercent, closePercent, targetUsdt });
  }
  const ladder: NativeLadder = { levels, minOrderUsdt, maxOrderUsdt, repeat: input.repeat };
  if (input.sizing !== undefined) {
    const raw = exactKeys(input.sizing, ['price', 'step', 'minQuantity', 'maxQuantity', 'longMinimum', 'shortMinimum']);
    ladder.sizing = {
      price: decimalField(raw.price, '换算价格'), step: decimalField(raw.step, '共同步长'),
      minQuantity: decimalField(raw.minQuantity, '最小下单量'), maxQuantity: decimalField(raw.maxQuantity, '最大下单量'),
      longMinimum: decimalField(raw.longMinimum, '多腿最小名义额', 'nonnegative'),
      shortMinimum: decimalField(raw.shortMinimum, '空腿最小名义额', 'nonnegative'),
    };
  }
  return ladder;
}
export function parseNativeTicket(input: unknown): NativeTicket {
  const row = exactKeys(input, ['symbol', 'longVenue', 'shortVenue', 'action', 'quantity', 'slippageBps'], ['automation', 'firstLegMaker', 'makerLeadSide', 'emergencyClose', 'increase']);
  if (typeof row.symbol !== 'string' || !isNativeSymbol(row.symbol)) return reject('invalid_value', '原生 USDT 永续合约无效');
  const symbol = row.symbol;
  const longVenue = oneOf(row.longVenue, VENUES, '做多交易所'), shortVenue = oneOf(row.shortVenue, VENUES, '做空交易所');
  if (!nativePairSupported(symbol, longVenue, shortVenue)) reject('invalid_value', 'Binance 1000PEPE 仅支持与 OKX PEPE 配对');
  if (longVenue === shortVenue) reject('same_venue', '多空两腿须选择不同交易所');
  const action = oneOf(row.action, ['open', 'close'] as const, '开平仓');
  if (row.firstLegMaker !== undefined && typeof row.firstLegMaker !== 'boolean') {
    return reject('native_maker', '首腿被动挂单参数无效');
  }
  const firstLegMaker = row.firstLegMaker === true;
  if (firstLegMaker && !supportsFirstLegMaker(longVenue) && !supportsFirstLegMaker(shortVenue)) {
    return reject('native_maker', '首腿被动挂单（Alo / Post-Only）需要至少一腿为 Hyperliquid、HL-XYZ、Aster、Binance、OKX 或 Bitget');
  }
  if (row.emergencyClose !== undefined && typeof row.emergencyClose !== 'boolean') {
    return reject('invalid_value', '紧急减险平仓标记无效');
  }
  const emergencyClose = row.emergencyClose === true;
  if (emergencyClose && (action !== 'close' || row.automation !== undefined)) {
    return reject('invalid_value', '紧急减险豁免仅适用于手动单次平仓');
  }
  const ticket: NativeTicket = {
    symbol, longVenue, shortVenue, action,
    quantity: decimalField(row.quantity, '每腿基础币数量', row.automation === undefined ? 'positive' : 'nonnegative'),
    slippageBps: integer(row.slippageBps, 1, 1000, '价格保护基点'),
    ...(firstLegMaker ? { firstLegMaker: true } : {}),
    ...(emergencyClose ? { emergencyClose: true } : {}),
  };
  const isTimed = isObject(row.automation) && Object.hasOwn(row.automation, 'timed');
  if (row.increase !== undefined) {
    if (action !== 'open' || (row.automation !== undefined && !isTimed)) reject('native_increase', '配对加仓仅支持单次或分时开仓');
    const increase = exactKeys(row.increase, ['baselineId', 'held']);
    ticket.increase = { baselineId: text(increase.baselineId, '配对基线', UUID), held: decimalField(increase.held, '每腿现有数量') };
  }
  if (row.makerLeadSide !== undefined) {
    if (!firstLegMaker) reject('native_maker', '仅被动挂单可指定首腿');
    const side = oneOf(row.makerLeadSide, ['long', 'short'] as const, '首腿挂单交易所');
    if (!supportsFirstLegMaker(side === 'short' ? shortVenue : longVenue)) reject('native_maker', '所选首腿不支持被动只挂单');
    ticket.makerLeadSide = side;
  } else if (firstLegMaker && ticket.increase && isTimed) {
    ticket.makerLeadSide = nativeMakerLeadIsShort(ticket) ? 'short' : 'long';
  }
  if (row.automation === undefined) return ticket;
  if (isTimed) {
    if (firstLegMaker && !ticket.makerLeadSide) reject('native_maker', '分时只挂单须指定挂单腿');
    const rule = exactKeys(row.automation, ['timed']);
    const params = exactKeys(rule.timed, ['totalQuantity', 'maxQuantity', 'intervalSec', 'spreadPercent',
      ...(action === 'open' ? ['maxLegUsdt'] : [])]);
    const timed: NativeTimed = {
      totalQuantity: decimalField(params.totalQuantity, '每腿计划总量'),
      maxQuantity: decimalField(params.maxQuantity, '每批数量上限'),
      intervalSec: integer(params.intervalSec, 1, 86400, '批次间隔秒数'),
      spreadPercent: decimalField(params.spreadPercent, '分时价差', 'any'),
      ...(action === 'open' ? { maxLegUsdt: decimalField(params.maxLegUsdt, '每腿开仓额度') } : {}),
    };
    if (cmp(timed.spreadPercent, '-100') <= 0) reject('native_threshold', '分时价差须大于 -100%');
    if (cmp(ticket.quantity, timed.maxQuantity) > 0 || cmp(ticket.quantity, timed.totalQuantity) > 0) {
      reject('native_timed', '首批数量超出计划总量或每批上限');
    }
    return { ...ticket, automation: { timed } };
  }
  const rule = exactKeys(row.automation, ['openPercent', 'closePercent', 'maxLegUsdt', 'rounds'], ['openStrategy', 'ladder', 'funding']);
  const openStrategy = rule.openStrategy === undefined ? 'immediate' : oneOf(rule.openStrategy, NATIVE_OPEN_STRATEGIES, '开仓触发方式');
  const openPercent = decimalField(rule.openPercent, '开仓价差', 'any'), closePercent = decimalField(rule.closePercent, '平仓价差', 'any');
  if (action !== 'open' || cmp(openPercent, closePercent) <= 0 || cmp(closePercent, '-100') <= 0) reject('native_threshold', '自动规则须从开仓开始，开仓阈值须高于平仓阈值，平仓阈值须大于 -100%');
  const maxLegUsdt = decimalField(rule.maxLegUsdt, '每腿开仓名义额上限');
  const rounds = integer(rule.rounds, 1, 100, '完整开平轮数');
  const ladder = rule.ladder === undefined ? undefined : parseLadder(rule.ladder);
  if (firstLegMaker && ladder) reject('native_maker', '首腿被动挂单（Alo / Post-Only）仅支持单次双腿委托与固定数量自动规则');
  let funding: NativeFundingGuard | undefined;
  if (rule.funding !== undefined) {
    if (ladder || !FUNDING_RULE_VENUES.includes(longVenue) || !FUNDING_RULE_VENUES.includes(shortVenue)) {
      return reject('native_funding', '资金费条件只支持固定数量、两腿均为支持场所的 1:1 永续合约');
    }
    const f = exactKeys(rule.funding, ['openAnnPct', 'closeAnnPct', 'exitSpreadCapPercent'], [
      'maxPaybackHours', 'roundTripFeeBps', 'negativeExitPeriods', 'settlementFreeze',
    ]);
    const { openAnnPct, closeAnnPct, maxPaybackHours, roundTripFeeBps, negativeExitPeriods, settlementFreeze } = f;
    const exitSpreadCapPercent = decimalField(f.exitSpreadCapPercent, '费差收窄平仓价差上限', 'any');
    if (typeof openAnnPct !== 'number' || !Number.isFinite(openAnnPct) || openAnnPct < 0.01 || openAnnPct > 1000
      || typeof closeAnnPct !== 'number' || !Number.isFinite(closeAnnPct) || closeAnnPct < -1000 || closeAnnPct > 999.99
      || closeAnnPct >= openAnnPct || cmp(exitSpreadCapPercent, closePercent) < 0 || cmp(exitSpreadCapPercent, '10') > 0) {
      return reject('native_funding', '开仓年化须为 0.01 至 1000%，退出年化须为 -1000 至 999.99% 且低于开仓值，退出价差上限从常规平仓阈值至 10%');
    }
    if (maxPaybackHours !== undefined && (typeof maxPaybackHours !== 'number' || !Number.isFinite(maxPaybackHours) || maxPaybackHours < 0.01 || maxPaybackHours > 720)) {
      return reject('native_funding', '最大回本周期须为 0.01 至 720 小时');
    }
    if (roundTripFeeBps !== undefined && (typeof roundTripFeeBps !== 'number' || !Number.isFinite(roundTripFeeBps) || roundTripFeeBps < 0 || roundTripFeeBps > 500)) {
      return reject('native_funding', '往返手续费须为 0 至 500 bp');
    }
    if (negativeExitPeriods !== undefined && (typeof negativeExitPeriods !== 'number' || !Number.isSafeInteger(negativeExitPeriods) || negativeExitPeriods < 2 || negativeExitPeriods > 6)) {
      return reject('native_funding', '连续退出采样次数须为 2 至 6 的整数');
    }
    if (settlementFreeze !== undefined && typeof settlementFreeze !== 'boolean') {
      return reject('native_funding', '每小时整点暂停主动平仓设置无效');
    }
    funding = {
      openAnnPct, closeAnnPct, exitSpreadCapPercent,
      ...(maxPaybackHours !== undefined ? { maxPaybackHours } : {}),
      ...(roundTripFeeBps !== undefined ? { roundTripFeeBps } : {}),
      ...(negativeExitPeriods !== undefined ? { negativeExitPeriods } : {}),
      ...(settlementFreeze !== undefined ? { settlementFreeze } : {}),
    };
  }
  if (ladder && (openPercent !== ladder.levels[0]!.openPercent || closePercent !== ladder.levels[0]!.closePercent
    || maxLegUsdt !== ladder.levels.at(-1)!.targetUsdt || (ladder.repeat && rounds !== 1))) {
    reject('native_ladder', '规则阈值、总额度或轮数与梯度配置不一致');
  }
  if (ladder && !ladder.sizing) {
    if (ticket.quantity !== '0') reject('native_ladder', '金额梯度按实时报价换算数量');
  } else if (ticket.quantity === '0') reject('invalid_decimal', '每腿基础币数量必须为正');
  return { ...ticket, automation: { openPercent, closePercent, maxLegUsdt, rounds,
    ...(openStrategy === 'immediate' ? {} : { openStrategy }), ...(ladder ? { ladder } : {}), ...(funding ? { funding } : {}) } };
}

export type NativeBooks = readonly [{ bid: string; ask: string }, { bid: string; ask: string }];
/** Opening sells the short bid against the long ask. Closing buys the short ask against the long bid. */
export function spreadPrices(action: Action, [long, short]: NativeBooks): [string, string] {
  return action === 'open' ? [long.ask, short.bid] : [long.bid, short.ask];
}
export function meetsThreshold(action: Action, books: NativeBooks, threshold: string): boolean {
  const [long, short] = spreadPrices(action, books).map(units);
  const difference = (short - long) * units('100') - long * units(threshold);
  return action === 'open' ? difference >= 0n : difference <= 0n;
}
export function spreadPercent(action: Action, books: NativeBooks): string {
  const [long, short] = spreadPrices(action, books).map(units);
  return fromUnits((short - long) * units('100') / long);
}
export function nativeIntent(ticket: NativeTicket, bounds?: [string, string]): PairIntent {
  const shortLead = nativeMakerLeadIsShort(ticket);
  const leadOrderType = ticket.firstLegMaker ? 'local-chase' as const : 'market' as const;
  const orderedBounds = bounds && shortLead ? [bounds[1], bounds[0]] as const : bounds;
  const leg = (venue: Venue, side: 'long' | 'short', index: 0 | 1) => ({
    venue, symbol: ticket.symbol, side, orderType: index === 0 ? leadOrderType : 'market' as const,
    limitPrice: null, quantity: null, barrels: null,
    ...(orderedBounds ? { priceBound: orderedBounds[index] } : {}),
  });
  const legs: PairIntent['legs'] = shortLead
    ? [leg(ticket.shortVenue, 'short', 0), leg(ticket.longVenue, 'long', 1)]
    : [leg(ticket.longVenue, 'long', 0), leg(ticket.shortVenue, 'short', 1)];
  return { market: 'native', preset: 'cross-exchange', symbol: ticket.symbol, action: ticket.action, timeoutMs: 60_000, maxSlippageBps: ticket.slippageBps,
    legs, native: ticket };
}
export const NATIVE_PORTFOLIO_READ_MS = 15_000;
/** Most pairs one GET /api/native-spread/funding read accepts. */
export const NATIVE_FUNDING_MAX_PAIRS = 40;

export function sameNativePair(a: NativePair, b: NativePair): boolean {
  return a.symbol === b.symbol && (a.longVenue === b.longVenue || a.longVenue === b.shortVenue || a.shortVenue === b.longVenue || a.shortVenue === b.shortVenue);
}
