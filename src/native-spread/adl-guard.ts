import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type NativePositionRow, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { accountKey, ContractError, exactKeys, isExecutionRequestId, parseAccountSnapshot, parseInstrument, parseQuote, positionOf, reject, text, UUID, VENUE_NAMES, type AccountBinding, type Instrument, type Quote, type Venue } from '../contracts.ts';
import { add, cmp, floorToStep, fromUnits, isMultiple, isZero, min, mul, sub, units } from '../decimal.ts';
import { maskAccountId, type NativeReadSlot } from '../dual-leg/native-portfolio.ts';
import { WriterLostError } from '../legs/executor.ts';
import { hyperliquidPriceValid } from '../live/hyperliquid-market.ts';
import { isNativeSymbol, nativeVenueSymbol } from '../live/native-symbols.ts';
import { evaluateSettlementCloseFreeze } from './funding-guard.ts';

/**
 * 策略 5B — 双腿监控 ADL 被动减仓识别与对侧多头极速三档递进保护限价 `reduceOnly` IOC 同步减仓。
 * 借鉴 `src/crossex/adl.ts` 的三档保护限价与独立有界预算（L084），严格遵守：
 * - L205：排除本执行器在途任务、合约锁与已知自编号委托，暂停同配对自动规则防并发写冲突；
 * - L054：必须同时具备盈利空腿外部 ADL/系统被动减仓证据与重读现场持仓下降，绝不凭单一快照或未证实消息动作；
 * - L212 / L095：发单前同步落盘意图与 `clientOrderId`，按已核实净减仓差额 `confirmedAdlDelta - reducedQuantity` 推进；
 * - L039 / L091：超时、查无、读不懂的应答一律按原号有界复查并在终判前重读账户现场，未核清转 `manual_review` 待人工确认，绝不盲目重发；
 * - L084：对侧同步减仓 100% 强制 `reduceOnly: true`，100% 豁免整点 `00:00..04:00 UTC` 平仓防踩踏冻结，独立有界重试后停机交人工确认，绝不反向开新仓。
 */

export interface NativeAdlTier {
  readonly tier: 1 | 2 | 3;
  readonly maxFromBestBps: bigint;
  readonly bufferBps: bigint;
  readonly impactCapBps: bigint;
  readonly batchCapUsd: string;
}

export const NATIVE_ADL_TIERS: readonly [NativeAdlTier, NativeAdlTier, NativeAdlTier] = [
  { tier: 1, maxFromBestBps: 20n, bufferBps: 5n, impactCapBps: 12n, batchCapUsd: '10000' },
  { tier: 2, maxFromBestBps: 35n, bufferBps: 8n, impactCapBps: 25n, batchCapUsd: '20000' },
  { tier: 3, maxFromBestBps: 65n, bufferBps: 15n, impactCapBps: 50n, batchCapUsd: '30000' },
] as const;

export const NATIVE_ADL_DEFAULT_MAX_SEND_ATTEMPTS = 3;
export const NATIVE_ADL_DEFAULT_MAX_REFUSALS = 3;
export const NATIVE_ADL_DEFAULT_MAX_RECONCILE_CHECKS = 3;
/** 事件超过这个时长后续发，立案时确认的空腿数量不再可信，须一并重读。 */
const CONFIRMED_SHORT_TTL_MS = 60_000;

export function selectNativeAdlTier(attemptIndex: number): NativeAdlTier {
  if (attemptIndex <= 0) return NATIVE_ADL_TIERS[0];
  if (attemptIndex === 1) return NATIVE_ADL_TIERS[1];
  return NATIVE_ADL_TIERS[2];
}

export interface ExternalAdlSignalInput {
  symbol: string;
  shortVenue: Venue;
  longVenue: Venue;
  previousShortQuantity: string;
  liveShortQuantity: string;
  liveLongQuantity: string;
  /** 空腿是否处于浮盈状态（ADL 仅挑选盈利方向对手盘被动减仓）。 */
  shortProfitable?: boolean;
  shortUnrealizedPnl?: string | null;
  shortEntryPrice?: string | null;
  shortMarkPrice?: string | null;
  /** 交易所成交/事件流携带的 ADL 标记（如 HL Auto-Deleveraging、autoclose-、CreateByAdl 等）。 */
  eventTag?: string | null;
  eventQuantity?: string | null;
  eventClientOrderId?: string | null;
  eventRemoteId?: string | null;
  /** 本机执行器是否在该交易对任一腿持有活动任务、合约锁或匹配的本地委托号（L205）。 */
  hasLocalInFlightJob?: boolean;
  hasLocalSymbolLock?: boolean;
  knownLocalClientOrderIds?: ReadonlySet<string>;
  knownLocalRemoteIds?: ReadonlySet<string>;
}

export type AdlExclusionReason =
  | 'invalid_pair'
  | 'local_inflight'
  | 'local_order_match'
  | 'no_short_drop'
  | 'no_unhedged_long'
  | 'not_profitable_or_tagged';

export interface ExternalAdlClassification {
  isExternalAdl: boolean;
  excludedBy?: AdlExclusionReason;
  confirmedDropQuantity: string;
  unhedgedLongQuantity: string;
  targetReduceQuantity: string;
  tagMatched: boolean;
  profitableShort: boolean;
}

const ADL_TAG_PATTERN = /(?:^adl\b|auto[-_ ]?deleverag|^autoclose-|createbyadl|adl_passthrough|system_adl|passive_adl)/i;
const LOCAL_EXECUTOR_PREFIX = /^pa1-[0-9a-f]{24}-[01](?:r\d{1,3})?$/;

export function isAdlEventTag(tag: string | null | undefined): boolean {
  if (!tag || typeof tag !== 'string') return false;
  return ADL_TAG_PATTERN.test(tag.trim());
}

/**
 * 无副作用纯分类函数：结合成交/事件标记、盈利空头方向、本机在途任务排除（L205）与重读持仓下降（L054）识别外部 ADL。
 */
export function classifyExternalAdlEvent(input: ExternalAdlSignalInput): ExternalAdlClassification {
  const zero: ExternalAdlClassification = {
    isExternalAdl: false,
    confirmedDropQuantity: '0',
    unhedgedLongQuantity: '0',
    targetReduceQuantity: '0',
    tagMatched: false,
    profitableShort: false,
  };
  if (!isNativeSymbol(input.symbol) || input.shortVenue === input.longVenue) {
    return { ...zero, excludedBy: 'invalid_pair' };
  }
  if (input.hasLocalInFlightJob || input.hasLocalSymbolLock) {
    return { ...zero, excludedBy: 'local_inflight' };
  }
  const cid = input.eventClientOrderId?.trim() ?? '';
  const rid = input.eventRemoteId?.trim() ?? '';
  if ((cid && (LOCAL_EXECUTOR_PREFIX.test(cid) || input.knownLocalClientOrderIds?.has(cid)))
    || (rid && input.knownLocalRemoteIds?.has(rid))) {
    return { ...zero, excludedBy: 'local_order_match' };
  }
  if (cmp(input.previousShortQuantity, '0') <= 0 || cmp(input.liveShortQuantity, input.previousShortQuantity) >= 0) {
    return { ...zero, excludedBy: 'no_short_drop' };
  }
  const confirmedDropQuantity = sub(input.previousShortQuantity, input.liveShortQuantity);
  if (cmp(input.liveLongQuantity, input.liveShortQuantity) <= 0) {
    return { ...zero, confirmedDropQuantity, excludedBy: 'no_unhedged_long' };
  }
  const unhedgedLongQuantity = sub(input.liveLongQuantity, input.liveShortQuantity);
  const tagMatched = isAdlEventTag(input.eventTag) || isAdlEventTag(cid);
  const pnlPositive = input.shortUnrealizedPnl != null && cmp(input.shortUnrealizedPnl, '0') > 0;
  const priceProfitable = input.shortEntryPrice != null && input.shortMarkPrice != null
    && cmp(input.shortEntryPrice, '0') > 0 && cmp(input.shortMarkPrice, '0') > 0
    && cmp(input.shortEntryPrice, input.shortMarkPrice) > 0;
  const profitableShort = input.shortProfitable === true || pnlPositive || priceProfitable;
  if (!tagMatched && !profitableShort) {
    return { ...zero, confirmedDropQuantity, unhedgedLongQuantity, tagMatched, profitableShort, excludedBy: 'not_profitable_or_tagged' };
  }
  const adlDelta = input.eventQuantity && cmp(input.eventQuantity, '0') > 0
    ? min(input.eventQuantity, confirmedDropQuantity)
    : confirmedDropQuantity;
  const targetReduceQuantity = min(min(adlDelta, unhedgedLongQuantity), input.liveLongQuantity);
  if (cmp(targetReduceQuantity, '0') <= 0) {
    return { ...zero, confirmedDropQuantity, unhedgedLongQuantity, tagMatched, profitableShort, excludedBy: 'no_unhedged_long' };
  }
  return {
    isExternalAdl: true,
    confirmedDropQuantity,
    unhedgedLongQuantity,
    targetReduceQuantity,
    tagMatched,
    profitableShort,
  };
}

function ceilToStep(valueUnits: bigint, stepUnits: bigint): bigint {
  if (valueUnits <= 0n) return stepUnits;
  return ((valueUnits + stepUnits - 1n) / stepUnits) * stepUnits;
}

function countDecimals(step: string): number {
  const dot = step.indexOf('.');
  return dot === -1 ? 0 : step.length - dot - 1;
}

/** Hyperliquid 限价最多 5 位有效数字且小数位不超过 6 - szDecimals：向买一侧（更高卖出保护限价）收敛，绝不放松滑点上限。 */
function snapHyperliquidSellLimit(price: string, bid: string, instrument: Pick<Instrument, 'tickSize' | 'quantityStep'>): string {
  const szDecimals = Math.min(6, countDecimals(instrument.quantityStep));
  if (hyperliquidPriceValid(price, szDecimals)) return price;
  const maxDecimals = Math.max(0, 6 - szDecimals);
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0) return price;
  const intDigits = num >= 1 ? Math.floor(Math.log10(Math.floor(num))) + 1 : 0;
  const decimals = intDigits >= 5 ? 0 : Math.min(maxDecimals, 5 - Math.max(0, intDigits));
  const factor = 10 ** decimals;
  const ceiled = (Math.ceil(num * factor - 1e-12) / factor).toFixed(decimals).replace(/\.?0+$/, '');
  if (ceiled && cmp(ceiled, '0') > 0 && cmp(ceiled, bid) <= 0 && hyperliquidPriceValid(ceiled, szDecimals)) {
    return ceiled;
  }
  const floored = (Math.floor(Number(bid) * factor + 1e-12) / factor).toFixed(decimals).replace(/\.?0+$/, '');
  if (floored && cmp(floored, '0') > 0 && hyperliquidPriceValid(floored, szDecimals)) {
    return floored;
  }
  return price;
}

export type NativeAdlPlanResult =
  | {
    ok: true;
    tier: 1 | 2 | 3;
    /** 本批削减的基础币敞口数量（1:1 标的口径）。 */
    quantity: string;
    /** 发往交易所的委托张数/数量（contractSize=1 时与 quantity 相同，OKX 等按张折算）。 */
    orderQuantity: string;
    limitPrice: string;
    reduceOnly: true;
    timeInForce: 'ioc';
    side: 'sell';
    positionSide: 'long';
  }
  | {
    ok: false;
    reasonCode: 'below_min_quantity' | 'invalid_book' | 'impact_exceeded';
    reason: string;
  };

/**
 * 无副作用纯算价与拆批函数：为对侧多头计算三档递进保护限价 `reduceOnly` IOC 参数。
 * `remainingQuantity` 与 `liveLongQuantity` 均为基础币口径；返回的 `orderQuantity` 已按 `instrument.contractSize` 折算为委托数量。
 */
export function planNativeAdlReduction({
  venue,
  quote,
  instrument,
  remainingQuantity,
  liveLongQuantity,
  attemptIndex,
  sweepWorstBid,
}: {
  venue: Venue;
  quote: Pick<Quote, 'bid' | 'ask'>;
  instrument: Pick<Instrument, 'tickSize' | 'quantityStep' | 'minQuantity' | 'maxQuantity' | 'maxMarketQuantity' | 'contractSize'>;
  remainingQuantity: string;
  liveLongQuantity: string;
  attemptIndex: number;
  sweepWorstBid?: string | null;
}): NativeAdlPlanResult {
  if (cmp(quote.bid, '0') <= 0 || cmp(quote.ask, quote.bid) < 0) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧多头盘口无效或买卖交叉，暂停发送' };
  }
  const tier = selectNativeAdlTier(attemptIndex);
  const cappedBaseTarget = min(remainingQuantity, liveLongQuantity);
  if (cmp(cappedBaseTarget, '0') <= 0) {
    return { ok: false, reasonCode: 'below_min_quantity', reason: '对侧多头无可继续削减的正向敞口' };
  }
  const bidUnits = units(quote.bid);
  const contractUnits = units(instrument.contractSize);
  const stepUnits = units(instrument.quantityStep);
  if (bidUnits <= 0n || contractUnits <= 0n || stepUnits <= 0n) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧合约面值或步长无效' };
  }
  const scale = units('1');
  const targetContracts = fromUnits((units(cappedBaseTarget) * scale) / contractUnits);
  const batchCapUnits = units(tier.batchCapUsd);
  const denom = (bidUnits * contractUnits) / scale;
  const maxByUsdContracts = denom > 0n ? fromUnits((batchCapUnits * scale) / denom) : targetContracts;
  const maxVenueContracts = cmp(instrument.maxQuantity, '0') > 0 ? instrument.maxQuantity : targetContracts;
  const rawBatchContracts = min(min(targetContracts, maxByUsdContracts), maxVenueContracts);
  const batchContracts = floorToStep(rawBatchContracts, instrument.quantityStep);
  if (cmp(batchContracts, instrument.minQuantity) < 0) {
    const totalFloored = floorToStep(min(targetContracts, maxVenueContracts), instrument.quantityStep);
    if (cmp(totalFloored, instrument.minQuantity) < 0) {
      return {
        ok: false,
        reasonCode: 'below_min_quantity',
        reason: `待减敞口 ${cappedBaseTarget} 按面值与步长取整后低于交易所最小下单量 ${instrument.minQuantity}，保留待人工确认`,
      };
    }
  }
  const orderQuantity = cmp(batchContracts, instrument.minQuantity) >= 0
    ? batchContracts
    : floorToStep(min(targetContracts, maxVenueContracts), instrument.quantityStep);
  const quantity = mul(orderQuantity, instrument.contractSize);

  const tickUnits = units(instrument.tickSize);
  if (tickUnits <= 0n) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧合约价格步长无效' };
  }
  if (sweepWorstBid != null && cmp(sweepWorstBid, '0') > 0) {
    const worstUnits = units(sweepWorstBid);
    if (worstUnits < (bidUnits * (10_000n - tier.impactCapBps)) / 10_000n) {
      return {
        ok: false,
        reasonCode: 'impact_exceeded',
        reason: `第 ${tier.tier} 档盘口冲击超过 ${tier.impactCapBps.toString()} bp 上限，等待深度恢复或下一档`,
      };
    }
  }
  const maxFloorRaw = (bidUnits * (10_000n - tier.maxFromBestBps) + 9_999n) / 10_000n;
  const hasSweep = sweepWorstBid != null && cmp(sweepWorstBid, '0') > 0 && cmp(sweepWorstBid, quote.bid) <= 0;
  const rawLimitUnits = hasSweep
    ? (() => {
      const bufferedRaw = (units(sweepWorstBid!) * (10_000n - tier.bufferBps) + 9_999n) / 10_000n;
      return maxFloorRaw > bufferedRaw ? maxFloorRaw : bufferedRaw;
    })()
    : maxFloorRaw;
  let limitUnits = ceilToStep(rawLimitUnits, tickUnits);
  const flooredBidUnits = (bidUnits / tickUnits) * tickUnits;
  if (flooredBidUnits > 0n && limitUnits > flooredBidUnits) {
    limitUnits = flooredBidUnits;
  }
  if (limitUnits <= 0n) limitUnits = tickUnits;
  let limitPrice = fromUnits(limitUnits);
  if (venue === 'hyperliquid' || venue === 'hl-xyz') {
    limitPrice = snapHyperliquidSellLimit(limitPrice, quote.bid, instrument);
  }
  if (!isMultiple(limitPrice, instrument.tickSize) && venue !== 'hyperliquid' && venue !== 'hl-xyz') {
    limitPrice = fromUnits(ceilToStep(units(limitPrice), tickUnits));
  }
  return {
    ok: true,
    tier: tier.tier,
    quantity,
    orderQuantity,
    limitPrice,
    reduceOnly: true,
    timeInForce: 'ioc',
    side: 'sell',
    positionSide: 'long',
  };
}

export type NativeAdlIncidentStatus = 'reducing' | 'awaiting_reconcile' | 'completed' | 'manual_review';

export interface NativeAdlAttemptRecord {
  attempt: number;
  tier: 1 | 2 | 3;
  clientOrderId: string;
  remoteId: string | null;
  quantity: string;
  orderQuantity?: string;
  limitPrice: string;
  filledQuantity: string;
  averagePrice: string | null;
  state: 'sending' | 'unknown' | 'filled' | 'canceled' | 'rejected' | 'not-sent';
  reasonCode?: string;
  reconcileChecks: number;
  sentAt: number;
  updatedAt: number;
  note: string | null;
}

export interface NativeAdlIncident {
  id: string;
  pairKey: string;
  symbol: string;
  shortVenue: Venue;
  shortAccountKey: string;
  shortAccountMasked: string;
  longVenue: Venue;
  longAccountKey: string;
  longAccountMasked: string;
  longPositionMode?: 'one-way' | 'hedge';
  longContractSize?: string;
  longGateSpec?: Instrument;
  previousShortQuantity: string;
  confirmedShortQuantity: string;
  targetReduceQuantity: string;
  reducedQuantity: string;
  remainingQuantity: string;
  sendAttempts: number;
  maxSendAttempts: number;
  refusalCount: number;
  maxRefusals: number;
  status: NativeAdlIncidentStatus;
  freezeExempt: true;
  pausedRuleId: string | null;
  attempts: NativeAdlAttemptRecord[];
  lastLongPosition: string | null;
  reason: string;
  acknowledgedAt: number | null;
  /** 旧库遗留事件只核对原单，不再续发：事件结束后同配对已放开，持仓可能早已变化。 */
  reconcileOnly?: true;
  createdAt: number;
  updatedAt: number;
}

function unresolvedAttempts(incident: NativeAdlIncident): NativeAdlAttemptRecord[] {
  return incident.attempts.filter(item => item.state === 'sending' || item.state === 'unknown');
}

export type NativeAdlStepEvent =
  | {
    type: 'order_terminal';
    clientOrderId: string;
    remoteId: string | null;
    filledQuantity: string;
    averagePrice: string | null;
    orderStatus: 'filled' | 'canceled' | 'rejected';
    reasonCode?: string;
    note?: string;
    at: number;
  }
  | {
    type: 'order_uncertain';
    clientOrderId: string;
    remoteId: string | null;
    note: string;
    at: number;
  }
  | {
    type: 'order_not_sent';
    clientOrderId: string;
    note: string;
    at: number;
  }
  | {
    type: 'reconcile_exhausted';
    clientOrderId: string;
    liveLongQuantity: string | null;
    note: string;
    at: number;
  }
  | {
    type: 'halt_manual';
    liveLongQuantity: string | null;
    note: string;
    at: number;
  };

/**
 * 无副作用纯状态机推进函数：按幂等累计成交更新 `reducedQuantity`，强制执行独立有界重试上限（L084）与未知态冻结（L039）。
 */
export function stepNativeAdlIncident(current: NativeAdlIncident, event: NativeAdlStepEvent): NativeAdlIncident {
  const next: NativeAdlIncident = {
    ...current,
    attempts: current.attempts.map(item => ({ ...item })),
    updatedAt: event.at,
  };
  if (event.type === 'halt_manual') {
    next.status = 'manual_review';
    if (event.liveLongQuantity !== null) next.lastLongPosition = event.liveLongQuantity;
    next.reason = event.note;
    return next;
  }
  const op = next.attempts.find(item => item.clientOrderId === event.clientOrderId);
  if (!op) return next;

  if (event.type === 'order_not_sent') {
    op.state = 'not-sent';
    op.updatedAt = event.at;
    op.note = event.note;
    next.sendAttempts = Math.max(0, next.sendAttempts - 1);
    next.refusalCount += 1;
    if (next.refusalCount >= next.maxRefusals) {
      next.status = 'manual_review';
      next.reason = `ADL 对侧只减仓连续 ${next.refusalCount} 次发送前未通过（${event.note}），已停机待人工确认`;
    } else {
      next.status = 'reducing';
      next.reason = `发送前检查未通过（${next.refusalCount}/${next.maxRefusals}）：${event.note}`;
    }
    return next;
  }

  if (event.type === 'order_uncertain') {
    op.state = 'unknown';
    if (event.remoteId) op.remoteId = event.remoteId;
    op.updatedAt = event.at;
    op.note = event.note;
    next.status = 'awaiting_reconcile';
    next.reason = `第 ${op.tier} 档只减仓委托 ${op.clientOrderId} 结果未明（${event.note}），按原号有界核查，禁止重发`;
    return next;
  }

  if (event.type === 'reconcile_exhausted') {
    op.state = 'unknown';
    op.reconcileChecks += 1;
    op.updatedAt = event.at;
    op.note = event.note;
    if (event.liveLongQuantity !== null) next.lastLongPosition = event.liveLongQuantity;
    next.status = 'manual_review';
    next.reason = `原单 ${unresolvedAttempts(next).map(item => item.clientOrderId).join('、')} 有界复查仍未确认终态（${event.note}），已重读现场持仓并停机待人工确认`;
    return next;
  }

  // order_terminal: idempotent cumulative fill delta (L095 / L212)
  const clampedFill = cmp(event.filledQuantity, op.quantity) > 0
    ? op.quantity
    : cmp(event.filledQuantity, op.filledQuantity) < 0
      ? op.filledQuantity
      : event.filledQuantity;
  op.filledQuantity = clampedFill;
  op.averagePrice = isZero(clampedFill) ? null : event.averagePrice;
  if (event.remoteId) op.remoteId = event.remoteId;
  op.state = event.orderStatus === 'filled' ? 'filled' : event.orderStatus === 'rejected' && isZero(clampedFill) ? 'rejected' : 'canceled';
  if (event.reasonCode) op.reasonCode = event.reasonCode;
  op.updatedAt = event.at;
  op.note = event.note ?? null;

  const totalReduced = add('0', ...next.attempts.map(item => item.filledQuantity));
  next.reducedQuantity = cmp(totalReduced, next.targetReduceQuantity) > 0 ? next.targetReduceQuantity : totalReduced;
  next.remainingQuantity = cmp(next.targetReduceQuantity, next.reducedQuantity) > 0
    ? sub(next.targetReduceQuantity, next.reducedQuantity)
    : '0';

  const unresolved = unresolvedAttempts(next);
  if (unresolved.length > 0) {
    next.status = 'awaiting_reconcile';
    next.reason = `原单 ${op.clientOrderId} 已核清，仍有 ${unresolved.length} 笔原单未决，继续按原号核对，禁止重发`;
    return next;
  }

  if (cmp(totalReduced, next.targetReduceQuantity) > 0) {
    next.status = 'manual_review';
    next.reason = `核清全部原单后累计减仓 ${totalReduced}，超过目标 ${next.targetReduceQuantity}，请核对双腿持仓`;
    return next;
  }

  if (isZero(next.remainingQuantity)) {
    next.status = 'completed';
    next.reason = `已按第 ${op.tier} 档保护限价 reduceOnly IOC 同步减仓 ${next.reducedQuantity}，双腿敞口已重新对齐`;
    return next;
  }

  const nonPriceRejection = op.state === 'rejected' && event.reasonCode !== 'price_moved';
  if (nonPriceRejection) {
    next.status = 'manual_review';
    next.reason = `对侧 ${VENUE_NAMES[next.longVenue]} 拒绝只减仓委托（${event.note ?? '非价格原因'}），剩余 ${next.remainingQuantity} 停在待人工确认`;
    return next;
  }

  if (next.reconcileOnly) {
    next.status = 'manual_review';
    next.reason = `历史原单已核清，累计减仓 ${next.reducedQuantity}、目标剩余 ${next.remainingQuantity}；持仓可能已变化，不自动续发，请人工确认`;
    return next;
  }

  if (next.sendAttempts >= next.maxSendAttempts) {
    next.status = 'manual_review';
    next.reason = `已完成 ${next.sendAttempts}/${next.maxSendAttempts} 档保护限价 reduceOnly IOC，已减 ${next.reducedQuantity}、剩余 ${next.remainingQuantity} 待人工确认`;
    return next;
  }

  next.status = 'reducing';
  next.reason = `第 ${op.tier} 档已减 ${clampedFill}（累计 ${next.reducedQuantity}/${next.targetReduceQuantity}），继续尝试第 ${selectNativeAdlTier(next.sendAttempts).tier} 档保护限价只减仓`;
  return next;
}

/** 生成兼容 Hyperliquid 32 位十六进制 cloid（`pa1-ad1<21hex>-1[r<n>]`，长度 <= 33）与全部 CEX/DEX 限长的确定性自编号。 */
export function adlClientOrderId(incidentId: string, attemptIndex: number): string {
  const hex = incidentId.replace(/[^0-9a-f]/gi, '').toLowerCase().padEnd(21, '0').slice(0, 21);
  return attemptIndex === 0 ? `pa1-ad1${hex}-1` : `pa1-ad1${hex}-1r${attemptIndex}`;
}

export function isAdlClientOrderId(clientOrderId: string | null | undefined): boolean {
  return typeof clientOrderId === 'string' && /^pa1-ad1[0-9a-f]{21}-1(?:r\d{1,3})?$/.test(clientOrderId);
}

export interface NativeAdlTriggerInput {
  symbol: string;
  shortVenue: Venue;
  longVenue: Venue;
  previousShortQuantity?: string;
  shortProfitable?: boolean;
  shortUnrealizedPnl?: string | null;
  shortEntryPrice?: string | null;
  shortMarkPrice?: string | null;
  eventTag?: string | null;
  eventQuantity?: string | null;
  eventClientOrderId?: string | null;
  eventRemoteId?: string | null;
}

export interface NativeAdlGuardDeps {
  db: DatabaseSync;
  connectors: readonly VenueConnector[];
  boundAccount: (venue: Venue) => AccountBinding | undefined;
  assertWriter: () => void;
  fence: <T>(work: () => T) => T;
  now: () => number;
  callTimeoutMs?: number;
  maxSendAttempts?: number;
  maxRefusals?: number;
  maxReconcileChecks?: number;
  /** 当识别到外部 ADL 时，暂停同配对自动规则以避免规则并发发单（L205）。 */
  pauseOwnedRule?: (pair: { symbol: string; longVenue: Venue; shortVenue: Venue }, reason: string) => string | null;
}

export interface NativeBoundPositionsSlot {
  readonly binding: AccountBinding;
  readonly positions: NativeReadSlot<readonly NativePositionRow[]>;
}
interface BaselineSlot {
  shortAccountKey: string;
  longAccountKey: string;
  rawShortQuantity: string;
  rawLongQuantity: string;
  pairedQuantity: string;
  longQuantity: string;
  shortUnrealizedPnl: string | null;
  shortEntryPrice: string | null;
  shortMarkPrice: string | null;
  observedAt: number;
}

export function createNativeAdlGuard(deps: NativeAdlGuardDeps) {
  const { db, boundAccount, assertWriter, fence, now } = deps;
  const callTimeoutMs = deps.callTimeoutMs ?? 10_000;
  const maxSendAttempts = deps.maxSendAttempts ?? NATIVE_ADL_DEFAULT_MAX_SEND_ATTEMPTS;
  const maxRefusals = deps.maxRefusals ?? NATIVE_ADL_DEFAULT_MAX_REFUSALS;
  const maxReconcileChecks = deps.maxReconcileChecks ?? NATIVE_ADL_DEFAULT_MAX_RECONCILE_CHECKS;
  const byVenue = new Map(deps.connectors.map(item => [item.venue, item]));
  const baselines = new Map<string, BaselineSlot>();
  let tableReady = false;
  let legacyRecovered = false;
  let advanceCursor = 0;
  let serialQueue: Promise<unknown> = Promise.resolve();

  function runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = serialQueue.then(work, work);
    serialQueue = next.catch(() => undefined);
    return next;
  }

  try {
    db.exec(`CREATE TABLE IF NOT EXISTS native_adl_incidents (
      id TEXT PRIMARY KEY,
      pair_key TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS native_adl_incidents_status ON native_adl_incidents(status, updated_at DESC);`);
    tableReady = true;
  } catch (error) {
    tableReady = false;
    process.stderr.write(`原生跨所 ADL 守护表初始化失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}\n`);
  }

  const pairKeyOf = (symbol: string, longVenue: Venue, shortVenue: Venue) => `${symbol}:${longVenue}:${shortVenue}`;

  function readIncident(id: string): NativeAdlIncident | null {
    if (!tableReady) return null;
    const row = db.prepare('SELECT json FROM native_adl_incidents WHERE id=?').get(id) as { json: string } | undefined;
    return row ? JSON.parse(row.json) as NativeAdlIncident : null;
  }

  function listIncidents(limit = 20): NativeAdlIncident[] {
    if (!tableReady) return [];
    const rows = db.prepare('SELECT json FROM native_adl_incidents ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(limit) as { json: string }[];
    return rows.map(row => JSON.parse(row.json) as NativeAdlIncident);
  }

  /** 推进查询只看未决事件，按 rowid 轮转：每轮有界，且单条反复失败也不会挤掉后面的事件。 */
  function nextAdvanceBatch(limit = 20): string[] {
    const page = db.prepare("SELECT rowid AS seq, id FROM native_adl_incidents WHERE status IN ('reducing','awaiting_reconcile') AND rowid > ? ORDER BY rowid LIMIT ?");
    let rows = page.all(advanceCursor, limit) as { seq: number; id: string }[];
    if (rows.length < limit && advanceCursor > 0) {
      const seen = new Set(rows.map(row => row.id));
      rows = [...rows, ...(page.all(0, limit - rows.length) as { seq: number; id: string }[]).filter(row => !seen.has(row.id))];
    }
    advanceCursor = rows.at(-1)?.seq ?? 0;
    return rows.map(row => row.id);
  }

  /** 旧版本可能在原单未核清时把事件记为完成，或在 sending 未查证时转人工；每次启动后补核一次，已人工确认的不再打扰。 */
  function recoverLegacyUnresolved(): void {
    if (legacyRecovered) return;
    const rows = db.prepare("SELECT json FROM native_adl_incidents WHERE status IN ('completed','manual_review')").all() as { json: string }[];
    let failure: unknown = null;
    for (const row of rows) {
      let item: NativeAdlIncident;
      try { item = JSON.parse(row.json) as NativeAdlIncident; }
      catch (error) { failure ??= error; continue; }
      const open = unresolvedAttempts(item);
      const stranded = item.status === 'completed'
        ? open.length > 0
        : item.acknowledgedAt === null && open.some(attempt => attempt.state === 'sending');
      if (!stranded) continue;
      fence(() => saveIncident({
        ...item,
        status: 'awaiting_reconcile',
        reconcileOnly: true,
        acknowledgedAt: null,
        reason: `历史事件仍有 ${open.length} 笔原单未核清，按原号补核，不自动续发`,
        updatedAt: now(),
      }));
    }
    // 坏记录不再重试，写库失败会在上面抛出并于下一轮重来。
    legacyRecovered = true;
    if (failure !== null) throw failure;
  }

  function listOpenIncidents(): NativeAdlIncident[] {
    if (!tableReady) return [];
    const rows = db.prepare("SELECT json FROM native_adl_incidents WHERE status IN ('reducing','awaiting_reconcile','manual_review') ORDER BY updated_at DESC, rowid DESC").all() as { json: string }[];
    return rows
      .map(row => JSON.parse(row.json) as NativeAdlIncident)
      .filter(item => item.status !== 'manual_review' || item.acknowledgedAt === null);
  }

  function activeIncidentForPair(symbol: string, venues: readonly Venue[]): NativeAdlIncident | null {
    for (const item of listOpenIncidents()) {
      if (item.symbol !== symbol) continue;
      if (venues.includes(item.longVenue) || venues.includes(item.shortVenue)) return item;
    }
    return null;
  }

  function saveIncident(incident: NativeAdlIncident): void {
    if (!tableReady) return;
    db.prepare(`INSERT INTO native_adl_incidents(id, pair_key, status, created_at, updated_at, json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json`)
      .run(incident.id, incident.pairKey, incident.status, incident.createdAt, incident.updatedAt, JSON.stringify(incident));
  }

  // Incremental zero-migration watermark indexes for operations.remoteId and jobs.updated_at (Perf #7a).
  let opThroughRowid = 0;
  const unsettledOpRowids = new Set<number>();
  const remoteIdRowids = new Map<string, Set<number>>();
  let opStmts: {
    maxRowid: ReturnType<typeof db.prepare>;
    unsettled: ReturnType<typeof db.prepare>;
    byRowid: ReturnType<typeof db.prepare>;
    delta: ReturnType<typeof db.prepare>;
  } | null = null;

  function addRemoteIdIndex(remoteId: unknown, rowid: number): void {
    if (typeof remoteId !== 'string' || remoteId.length === 0) return;
    let bucket = remoteIdRowids.get(remoteId);
    if (!bucket) {
      bucket = new Set();
      remoteIdRowids.set(remoteId, bucket);
    }
    bucket.add(rowid);
  }

  function hasKnownOperationRemoteId(eventRemoteId: string): boolean {
    if (db.isTransaction) {
      const hit = db.prepare("SELECT json_extract(json, '$.remoteId') AS rid FROM operations WHERE json_extract(json, '$.remoteId') = ? LIMIT 1").get(eventRemoteId) as { rid: string | null } | undefined;
      return Boolean(hit?.rid);
    }
    opStmts ??= {
      maxRowid: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM operations'),
      unsettled: db.prepare("SELECT rowid, json_extract(json, '$.remoteId') AS rid FROM operations WHERE settled = 0"),
      byRowid: db.prepare("SELECT settled, json_extract(json, '$.remoteId') AS rid FROM operations WHERE rowid = ?"),
      delta: db.prepare("SELECT rowid, settled, json_extract(json, '$.remoteId') AS rid FROM operations WHERE rowid > ? AND rowid <= ?"),
    };
    const maxRowid = Number((opStmts.maxRowid.get() as { m: number }).m);
    if (maxRowid < opThroughRowid) {
      opThroughRowid = 0;
      unsettledOpRowids.clear();
      remoteIdRowids.clear();
    }
    for (const rid of [...unsettledOpRowids]) {
      const row = opStmts.byRowid.get(rid) as { settled: number; rid: string | null } | undefined;
      if (!row) {
        unsettledOpRowids.delete(rid);
        continue;
      }
      addRemoteIdIndex(row.rid, rid);
      if (Number(row.settled) !== 0) unsettledOpRowids.delete(rid);
    }
    for (const row of opStmts.unsettled.all() as { rowid: number; rid: string | null }[]) {
      const rid = Number(row.rowid);
      unsettledOpRowids.add(rid);
      addRemoteIdIndex(row.rid, rid);
    }
    if (maxRowid > opThroughRowid) {
      const rows = opStmts.delta.all(opThroughRowid, maxRowid) as { rowid: number; settled: number; rid: string | null }[];
      for (const row of rows) {
        const rid = Number(row.rowid);
        if (Number(row.settled) === 0) unsettledOpRowids.add(rid);
        addRemoteIdIndex(row.rid, rid);
      }
      opThroughRowid = maxRowid;
    }
    const candidates = remoteIdRowids.get(eventRemoteId);
    if (!candidates || candidates.size === 0) return false;
    for (const rid of [...candidates]) {
      const row = opStmts.byRowid.get(rid) as { settled: number; rid: string | null } | undefined;
      if (row?.rid === eventRemoteId) return true;
      candidates.delete(rid);
    }
    if (candidates.size === 0) remoteIdRowids.delete(eventRemoteId);
    return false;
  }

  let jobThroughRowid = 0;
  const openJobRowids = new Set<number>();
  const latestSettledByLeg = new Map<string, { rowid: number; updatedAt: number }>();
  let jobStmts: {
    hasCreatedAt: boolean;
    maxRowid: ReturnType<typeof db.prepare>;
    unfinished: ReturnType<typeof db.prepare>;
    byRowid: ReturnType<typeof db.prepare>;
    delta: ReturnType<typeof db.prepare>;
    boundedFallback: ReturnType<typeof db.prepare>;
  } | null = null;

  function recordSettledLeg(accountKeyVal: unknown, symbolVal: unknown, rowid: number, updatedAt: number): void {
    if (typeof accountKeyVal !== 'string' || !accountKeyVal || typeof symbolVal !== 'string' || !symbolVal) return;
    const key = `${accountKeyVal}\0${symbolVal}`;
    const prev = latestSettledByLeg.get(key);
    if (!prev || updatedAt >= prev.updatedAt) {
      latestSettledByLeg.set(key, { rowid, updatedAt });
    }
  }

  function hasLocalExecutorActivity(symbol: string, shortKey: string, longKey: string, eventClientOrderId?: string | null, eventRemoteId?: string | null): {
    hasJob: boolean;
    hasLock: boolean;
    knownClientIds: Set<string>;
    knownRemoteIds: Set<string>;
  } {
    const hasLock = Boolean(
      db.prepare('SELECT 1 FROM locks WHERE resource = ? OR resource = ? LIMIT 1').get(`${shortKey}:${symbol}`, `${longKey}:${symbol}`),
    );
    const hasJob = Boolean(
      db.prepare(`SELECT 1 FROM jobs WHERE final = 0 AND (
        (json_extract(json, '$.legs[0].symbol') = ? AND json_extract(json, '$.legs[0].accountKey') IN (?, ?))
        OR (json_extract(json, '$.legs[1].symbol') = ? AND json_extract(json, '$.legs[1].accountKey') IN (?, ?))
      ) LIMIT 1`).get(symbol, shortKey, longKey, symbol, shortKey, longKey),
    );
    const knownClientIds = new Set<string>();
    const knownRemoteIds = new Set<string>();
    if (eventClientOrderId) {
      const hit = db.prepare('SELECT client_order_id FROM operations WHERE client_order_id = ? LIMIT 1').get(eventClientOrderId) as { client_order_id: string } | undefined;
      if (hit) knownClientIds.add(hit.client_order_id);
    }
    if (eventRemoteId && hasKnownOperationRemoteId(eventRemoteId)) {
      knownRemoteIds.add(eventRemoteId);
    }
    return { hasJob, hasLock, knownClientIds, knownRemoteIds };
  }

  function hasLocalSettledJobSince(symbol: string, shortKey: string, longKey: string, sinceMs: number): boolean {
    if (!jobStmts) {
      const jobCols = db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: unknown }>;
      const hasCreatedAt = jobCols.some(col => col.name === 'created_at');
      jobStmts = {
        hasCreatedAt,
        maxRowid: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM jobs'),
        unfinished: db.prepare('SELECT rowid FROM jobs WHERE final = 0'),
        byRowid: db.prepare(`SELECT final, updated_at,
          json_extract(json, '$.legs[0].accountKey') AS a0, json_extract(json, '$.legs[0].symbol') AS s0,
          json_extract(json, '$.legs[1].accountKey') AS a1, json_extract(json, '$.legs[1].symbol') AS s1
          FROM jobs WHERE rowid = ?`),
        delta: db.prepare(`SELECT rowid, final, updated_at,
          json_extract(json, '$.legs[0].accountKey') AS a0, json_extract(json, '$.legs[0].symbol') AS s0,
          json_extract(json, '$.legs[1].accountKey') AS a1, json_extract(json, '$.legs[1].symbol') AS s1
          FROM jobs WHERE rowid > ? AND rowid <= ?`),
        boundedFallback: db.prepare(`SELECT 1 FROM jobs WHERE ${hasCreatedAt ? 'created_at >= ? AND ' : ''}final = 1 AND updated_at >= ? AND (
          (json_extract(json, '$.legs[0].symbol') = ? AND json_extract(json, '$.legs[0].accountKey') IN (?, ?))
          OR (json_extract(json, '$.legs[1].symbol') = ? AND json_extract(json, '$.legs[1].accountKey') IN (?, ?))
        ) LIMIT 1`),
      };
    }
    const createdFloor = sinceMs - 7 * 86_400_000;
    const runBoundedFallback = () => Boolean(
      jobStmts!.hasCreatedAt
        ? jobStmts!.boundedFallback.get(createdFloor, sinceMs, symbol, shortKey, longKey, symbol, shortKey, longKey)
        : jobStmts!.boundedFallback.get(sinceMs, symbol, shortKey, longKey, symbol, shortKey, longKey),
    );
    if (db.isTransaction) {
      return runBoundedFallback();
    }
    const maxRowid = Number((jobStmts.maxRowid.get() as { m: number }).m);
    if (maxRowid < jobThroughRowid) {
      jobThroughRowid = 0;
      openJobRowids.clear();
      latestSettledByLeg.clear();
    }
    for (const rid of [...openJobRowids]) {
      const row = jobStmts.byRowid.get(rid) as {
        final: number; updated_at: number; a0: unknown; s0: unknown; a1: unknown; s1: unknown;
      } | undefined;
      if (!row) {
        openJobRowids.delete(rid);
        continue;
      }
      if (Number(row.final) !== 0) {
        openJobRowids.delete(rid);
        const ts = Number(row.updated_at);
        recordSettledLeg(row.a0, row.s0, rid, ts);
        recordSettledLeg(row.a1, row.s1, rid, ts);
      }
    }
    for (const row of jobStmts.unfinished.all() as { rowid: number }[]) {
      openJobRowids.add(Number(row.rowid));
    }
    if (maxRowid > jobThroughRowid) {
      const rows = jobStmts.delta.all(jobThroughRowid, maxRowid) as {
        rowid: number; final: number; updated_at: number; a0: unknown; s0: unknown; a1: unknown; s1: unknown;
      }[];
      for (const row of rows) {
        const rid = Number(row.rowid);
        if (Number(row.final) === 0) {
          openJobRowids.add(rid);
        } else {
          const ts = Number(row.updated_at);
          recordSettledLeg(row.a0, row.s0, rid, ts);
          recordSettledLeg(row.a1, row.s1, rid, ts);
        }
      }
      jobThroughRowid = maxRowid;
    }
    for (const accountKeyVal of [shortKey, longKey]) {
      const legKey = `${accountKeyVal}\0${symbol}`;
      const hit = latestSettledByLeg.get(legKey);
      if (!hit || hit.updatedAt < sinceMs) continue;
      const verified = jobStmts.byRowid.get(hit.rowid) as { final: number; updated_at: number } | undefined;
      if (verified && Number(verified.final) === 1 && Number(verified.updated_at) >= sinceMs) return true;
      latestSettledByLeg.delete(legKey);
      if (runBoundedFallback()) return true;
    }
    return false;
  }

  function noteLocalJobSettled(legs: readonly { accountKey: string; symbol: string }[]): void {
    for (const [pKey, slot] of [...baselines.entries()]) {
      const [symbol] = pKey.split(':');
      if (legs.some(leg => leg.symbol === symbol && (leg.accountKey === slot.shortAccountKey || leg.accountKey === slot.longAccountKey))) {
        baselines.delete(pKey);
      }
    }
  }

  async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = anySignal([], callTimeoutMs);
    return work(signal);
  }

  interface LiveLegSnapshot {
    baseQuantity: string;
    rawContracts: string;
    positionMode: 'one-way' | 'hedge';
    instrument: Instrument;
    hasOpenOrders: boolean;
  }

  /** 读取共用账户在 `native_manual_positions` 显式标记保护的手动多头底仓（基础币口径，L205 严禁被 ADL 自动只减侵占）。 */
  function readManualLongQuantity(longAccountKey: string, longVenue: Venue, symbol: string): string {
    try {
      const expectedVenueSym = nativeVenueSymbol(longVenue, symbol);
      const rows = db.prepare(
        'SELECT venue_symbol, quantity FROM native_manual_positions WHERE account_key = ? AND side = ?',
      ).all(longAccountKey, 'long') as { venue_symbol: string; quantity: string }[];
      let total = '0';
      for (const row of rows) {
        if (row.venue_symbol !== expectedVenueSym && row.venue_symbol !== symbol) continue;
        if (cmp(row.quantity, '0') > 0) total = add(total, row.quantity);
      }
      return total;
    } catch {
      return '0';
    }
  }

  function subtractManualLong(grossLongQuantity: string, manualLongQuantity: string): string {
    return cmp(grossLongQuantity, manualLongQuantity) > 0 ? sub(grossLongQuantity, manualLongQuantity) : '0';
  }

  async function readLiveLeg(connector: VenueConnector, binding: AccountBinding, symbol: string, side: 'long' | 'short'): Promise<LiveLegSnapshot> {
    const [snapshotRaw, instRaw] = await Promise.all([
      withTimeout(signal => connector.account(binding, [symbol], { signal, refreshMode: true })),
      withTimeout(signal => connector.instrument(symbol, { signal })),
    ]);
    const snapshot = parseAccountSnapshot(snapshotRaw, binding.venue);
    if (snapshot.accountId !== binding.accountId) {
      reject('account_identity', `${VENUE_NAMES[binding.venue]} 账户身份与绑定不符`, 409);
    }
    const instrument = parseInstrument(instRaw, binding.venue, symbol);
    const positionMode = snapshot.positionModes[symbol] ?? reject('position_mode', `${VENUE_NAMES[binding.venue]} ${symbol} 持仓模式无法确认`, 409);
    const rawContracts = positionOf(snapshot, symbol, side);
    const baseQuantity = mul(rawContracts, instrument.contractSize);
    const hasOpenOrders = snapshot.openOrders.some(order => order.symbol === symbol);
    return { baseQuantity, rawContracts, positionMode, instrument, hasOpenOrders };
  }

  /** 按原客户订单号有界复查未决的只减仓委托，并在最后一次查询后重读现场持仓（L039 / L091）。 */
  async function reconcileIncidentInternal(id: string): Promise<NativeAdlIncident | null> {
    assertWriter();
    const current = readIncident(id);
    if (!current || current.status !== 'awaiting_reconcile') return current;
    const open = unresolvedAttempts(current).reverse();
    const op = open.find(item => item.reconcileChecks < maxReconcileChecks) ?? open[0];
    if (!op) return current;
    const longBinding = boundAccount(current.longVenue);
    const longConnector = byVenue.get(current.longVenue);
    if (!longBinding || accountKey(longBinding) !== current.longAccountKey || !longConnector) {
      const halted = stepNativeAdlIncident(current, {
        type: 'halt_manual',
        liveLongQuantity: null,
        note: `${VENUE_NAMES[current.longVenue]} 绑定账户或连接器已变更，暂停核对并转人工确认`,
        at: now(),
      });
      fence(() => saveIncident(halted));
      return halted;
    }
    const request: OrderRequest = {
      clientOrderId: op.clientOrderId,
      symbol: current.symbol,
      side: 'sell',
      positionSide: 'long',
      quantity: op.orderQuantity ?? op.quantity,
      type: 'limit',
      limitPrice: op.limitPrice,
      timeInForce: 'ioc',
      reduceOnly: true,
    };
    let report: OrderReport | null = null;
    let queryError: string | null = null;
    try {
      if (longConnector.capabilities.queryByClientOrderId !== false || op.remoteId !== null) {
        report = await withTimeout(signal => longConnector.query(longBinding, request, {
          signal,
          remoteId: op.remoteId,
          ...(current.longPositionMode ? { positionMode: current.longPositionMode } : {}),
          ...(current.longVenue === 'gate' && current.longGateSpec ? { expectedGateSpec: current.longGateSpec } : {}),
        }));
      } else {
        queryError = `${VENUE_NAMES[current.longVenue]} 不支持按自编号查单且无交易所订单号`;
      }
    } catch (error) {
      queryError = error instanceof Error ? error.message.slice(0, 140) : '查单失败';
    }

    if (report && report.terminal) {
      const orderStatus = report.status === 'filled' ? 'filled' : report.status === 'rejected' ? 'rejected' : 'canceled';
      const filledBase = mul(report.filledQuantity, current.longContractSize ?? '1');
      const updated = stepNativeAdlIncident(current, {
        type: 'order_terminal',
        clientOrderId: op.clientOrderId,
        remoteId: report.remoteId,
        filledQuantity: filledBase,
        averagePrice: report.averagePrice,
        orderStatus,
        reasonCode: report.reasonCode,
        note: `原号复查确认终态 ${report.status}`,
        at: now(),
      });
      fence(() => saveIncident(updated));
      if (updated.status === 'reducing') return driveReduction(updated.id);
      return updated;
    }

    const queryable = longConnector.capabilities.queryByClientOrderId !== false;
    const checksDone = queryable ? op.reconcileChecks + 1 : maxReconcileChecks;
    // 一笔查到上限后先核完其余原单，否则更早的成交会一直漏记。
    if (checksDone < maxReconcileChecks || open.some(item => item !== op && item.reconcileChecks < maxReconcileChecks)) {
      const waiting: NativeAdlIncident = {
        ...current,
        updatedAt: now(),
        attempts: current.attempts.map(item => item.clientOrderId === op.clientOrderId
          ? { ...item, state: 'unknown', reconcileChecks: checksDone, updatedAt: now(), note: queryError ?? (report ? `仍处于非终态 ${report.status}` : '查无原委托，等待下轮复查') }
          : item),
      };
      fence(() => saveIncident(waiting));
      return waiting;
    }

    // L091：原号有界复查耗尽后，重读对侧账户最新现场持仓，绝不盲目重发，停在 manual_review 交人工确认。
    let liveLong: string | null = null;
    try { liveLong = (await readLiveLeg(longConnector, longBinding, current.symbol, 'long')).baseQuantity; }
    catch { liveLong = null; }
    const detail = [
      queryError ?? (report ? `委托仍为 ${report.status}` : '多次按原号查无该委托'),
      liveLong !== null ? `重读 ${VENUE_NAMES[current.longVenue]} 多头持仓 ${liveLong}` : '现场持仓重读失败',
    ].join('；');
    const exhausted = stepNativeAdlIncident(current, {
      type: 'reconcile_exhausted',
      clientOrderId: op.clientOrderId,
      liveLongQuantity: liveLong,
      note: detail,
      at: now(),
    });
    fence(() => saveIncident(exhausted));
    return exhausted;
  }

  /** 对已核实的 ADL 事件按三档递进保护限价连续派发有界 `reduceOnly` IOC（L084 豁免整点平仓冻结）。 */
  async function driveReduction(id: string): Promise<NativeAdlIncident | null> {
    assertWriter();
    // L084 显式核验：ADL 紧急只减仓 100% 豁免整点 00:00..04:00 UTC 平仓防踩踏冻结窗口。
    const freezeCheck = evaluateSettlementCloseFreeze({ nowMs: now(), enabled: true, reason: 'adl' });
    if (freezeCheck.frozen) {
      reject('adl_freeze_invariant', 'ADL 减险单必须豁免整点冻结', 500);
    }

    for (let guardStep = 0; guardStep < maxSendAttempts + maxRefusals; guardStep++) {
      const current = readIncident(id);
      if (!current || current.status !== 'reducing') return current;
      const unresolved = unresolvedAttempts(current);
      if (unresolved.length > 0) {
        fence(() => saveIncident({
          ...current,
          status: 'awaiting_reconcile',
          reason: `仍有 ${unresolved.length} 笔原单未决，先按原号核对，禁止重发`,
          updatedAt: now(),
        }));
        return reconcileIncidentInternal(id);
      }
      const longBinding = boundAccount(current.longVenue);
      const longConnector = byVenue.get(current.longVenue);
      if (!longBinding || accountKey(longBinding) !== current.longAccountKey || !longConnector) {
        const halted = stepNativeAdlIncident(current, {
          type: 'halt_manual',
          liveLongQuantity: null,
          note: `${VENUE_NAMES[current.longVenue]} 执行账户不可用或已更换，剩余 ${current.remainingQuantity} 待人工确认`,
          at: now(),
        });
        fence(() => saveIncident(halted));
        return halted;
      }

      // L091 / L054：每一档发单前重读对侧多头实时持仓、真实持仓模式（one-way / hedge）、合约规则与最新盘口，绝不超平或反向开空！
      let liveLong: string;
      let longMode: 'one-way' | 'hedge';
      let instrument: Instrument;
      let quote: Quote;
      let confirmedShort = current.confirmedShortQuantity;
      try {
        if (now() - current.createdAt > CONFIRMED_SHORT_TTL_MS) {
          const shortBinding = boundAccount(current.shortVenue);
          const shortConnector = byVenue.get(current.shortVenue);
          if (!shortBinding || accountKey(shortBinding) !== current.shortAccountKey || !shortConnector) {
            throw new Error(`${VENUE_NAMES[current.shortVenue]} 空腿账户不可用或已更换`);
          }
          const liveShort = (await readLiveLeg(shortConnector, shortBinding, current.symbol, 'short')).baseQuantity;
          // 空腿被补回时少减。空腿再次下降时不借旧事件扩大减仓，停机期间新增的敞口须人工核对。
          if (cmp(liveShort, confirmedShort) > 0) confirmedShort = liveShort;
        }
        const [longLeg, quoteRaw] = await Promise.all([
          readLiveLeg(longConnector, longBinding, current.symbol, 'long'),
          withTimeout(signal => longConnector.quote(current.symbol, { signal, quantity: current.remainingQuantity })),
        ]);
        liveLong = longLeg.baseQuantity;
        longMode = longLeg.positionMode;
        instrument = longLeg.instrument;
        quote = parseQuote(quoteRaw, current.longVenue, current.symbol);
      } catch (error) {
        const note = error instanceof Error ? error.message.slice(0, 140) : '对侧账户或盘口读取失败';
        const updated: NativeAdlIncident = { ...current, refusalCount: current.refusalCount + 1, updatedAt: now() };
        if (updated.refusalCount >= updated.maxRefusals) {
          const halted = stepNativeAdlIncident(updated, {
            type: 'halt_manual',
            liveLongQuantity: null,
            note: `对侧读取连续失败 ${updated.refusalCount} 次（${note}），剩余 ${current.remainingQuantity} 停机待人工确认`,
            at: now(),
          });
          fence(() => saveIncident(halted));
          return halted;
        }
        updated.reason = `对侧读取暂未完成（${updated.refusalCount}/${updated.maxRefusals}）：${note}`;
        fence(() => saveIncident(updated));
        return updated;
      }

      // L205：先从账户总多头中剥离 native_manual_positions 已标记保护的手动独立多头底仓，绝不侵占手动仓位！
      const manualLong = readManualLongQuantity(current.longAccountKey, current.longVenue, current.symbol);
      const reducibleLong = subtractManualLong(liveLong, manualLong);

      // 若可减配对多头已小于等于空头确认持仓，说明敞口已对齐，无需再发单。
      const liveUnhedged = cmp(reducibleLong, confirmedShort) > 0
        ? sub(reducibleLong, confirmedShort)
        : '0';
      const effectiveRemaining = min(min(current.remainingQuantity, liveUnhedged), reducibleLong);
      if (cmp(effectiveRemaining, '0') <= 0) {
        const done: NativeAdlIncident = {
          ...current,
          longPositionMode: longMode,
          longContractSize: instrument.contractSize,
          remainingQuantity: '0',
          lastLongPosition: liveLong,
          status: 'completed',
          reason: `重读确认对侧可减多头持仓 ${reducibleLong}（总多头 ${liveLong}，手动保护 ${manualLong}）已与空腿 ${confirmedShort} 对齐，无需继续减仓`,
          updatedAt: now(),
        };
        fence(() => saveIncident(done));
        return done;
      }

      const plan = planNativeAdlReduction({
        venue: current.longVenue,
        quote,
        instrument,
        remainingQuantity: effectiveRemaining,
        liveLongQuantity: reducibleLong,
        attemptIndex: current.sendAttempts,
      });
      if (!plan.ok) {
        const halted = stepNativeAdlIncident(current, {
          type: 'halt_manual',
          liveLongQuantity: liveLong,
          note: plan.reason,
          at: now(),
        });
        fence(() => saveIncident(halted));
        return halted;
      }

      const attemptNo = current.attempts.length;
      const clientOrderId = adlClientOrderId(current.id, attemptNo);
      const sentAt = now();
      const attemptRecord: NativeAdlAttemptRecord = {
        attempt: attemptNo,
        tier: plan.tier,
        clientOrderId,
        remoteId: null,
        quantity: plan.quantity,
        orderQuantity: plan.orderQuantity,
        limitPrice: plan.limitPrice,
        filledQuantity: '0',
        averagePrice: null,
        state: 'sending',
        reconcileChecks: 0,
        sentAt,
        updatedAt: sentAt,
        note: null,
      };
      // L212：发单前在同一同步写栅栏内先落盘 clientOrderId、真实 positionMode 与 sending 状态，并直接进入待核：
      // 此后任何时点崩溃，重启都只能先按原号核对，不能从 reducing 续发。
      const preparedIncident: NativeAdlIncident = {
        ...current,
        longPositionMode: longMode,
        longContractSize: instrument.contractSize,
        ...(current.longVenue === 'gate' ? { longGateSpec: instrument } : {}),
        // 现场上限小于剩余量时同步收紧目标。成交后剩余量按目标重算，不收紧就会在快照滞后时按旧目标多减。
        targetReduceQuantity: add(current.reducedQuantity, effectiveRemaining),
        remainingQuantity: effectiveRemaining,
        lastLongPosition: liveLong,
        sendAttempts: current.sendAttempts + 1,
        attempts: [...current.attempts, attemptRecord],
        status: 'awaiting_reconcile',
        reason: `第 ${plan.tier} 档只减仓委托 ${clientOrderId} 已落盘，等待交易所回报`,
        updatedAt: sentAt,
      };
      fence(() => saveIncident(preparedIncident));

      const request: OrderRequest = {
        clientOrderId,
        symbol: current.symbol,
        side: 'sell',
        positionSide: 'long',
        quantity: plan.orderQuantity,
        type: 'limit',
        limitPrice: plan.limitPrice,
        timeInForce: 'ioc',
        reduceOnly: true,
      };

      try {
        const report = await withTimeout(signal => longConnector.place(longBinding, request, {
          signal,
          beforeSend: () => {
            assertWriter();
            const latestBinding = boundAccount(current.longVenue);
            if (!latestBinding || accountKey(latestBinding) !== current.longAccountKey || latestBinding.credentialVersion !== longBinding.credentialVersion) {
              throw new Error(`${VENUE_NAMES[current.longVenue]} 绑定凭据已变更`);
            }
          },
          ackOnly: true,
          positionMode: longMode,
          ...(current.longVenue === 'gate' ? { expectedGateSpec: instrument } : {}),
          ...(instrument.assetClass ? { expectedAssetClass: instrument.assetClass } : {}),
        }));

        if (!report.terminal) {
          // 如 Hyperliquid / Bybit / OKX 返回 acknowledged，立即按原号查单确认实成量。
          fence(() => saveIncident({
            ...preparedIncident,
            attempts: preparedIncident.attempts.map(item => item.clientOrderId === clientOrderId ? { ...item, remoteId: report.remoteId } : item),
          }));
          const uncertain = stepNativeAdlIncident(readIncident(id) ?? preparedIncident, {
            type: 'order_uncertain',
            clientOrderId,
            remoteId: report.remoteId,
            note: `收到非终态受理回报 ${report.status}`,
            at: now(),
          });
          fence(() => saveIncident(uncertain));
          return reconcileIncidentInternal(id);
        }

        const orderStatus = report.status === 'filled' ? 'filled' : report.status === 'rejected' ? 'rejected' : 'canceled';
        const filledBase = mul(report.filledQuantity, instrument.contractSize);
        const progressed = stepNativeAdlIncident(preparedIncident, {
          type: 'order_terminal',
          clientOrderId,
          remoteId: report.remoteId,
          filledQuantity: filledBase,
          averagePrice: report.averagePrice,
          orderStatus,
          reasonCode: report.reasonCode,
          note: `第 ${plan.tier} 档保护限价 ${plan.limitPrice} 回报 ${report.status}`,
          at: now(),
        });
        fence(() => saveIncident(progressed));
        if (progressed.status !== 'reducing') return progressed;
      } catch (error) {
        if (error instanceof VenueError && error.kind === 'not-sent') {
          const notSent = stepNativeAdlIncident(preparedIncident, {
            type: 'order_not_sent',
            clientOrderId,
            note: error.message.slice(0, 140),
            at: now(),
          });
          fence(() => saveIncident(notSent));
          if (notSent.status !== 'reducing') return notSent;
          continue;
        }
        if (error instanceof VenueError && error.kind === 'rejected') {
          const rejected = stepNativeAdlIncident(preparedIncident, {
            type: 'order_terminal',
            clientOrderId,
            remoteId: null,
            filledQuantity: '0',
            averagePrice: null,
            orderStatus: 'rejected',
            reasonCode: error.reasonCode,
            note: error.message.slice(0, 140),
            at: now(),
          });
          fence(() => saveIncident(rejected));
          if (rejected.status !== 'reducing') return rejected;
          continue;
        }
        const uncertain = stepNativeAdlIncident(preparedIncident, {
          type: 'order_uncertain',
          clientOrderId,
          remoteId: null,
          note: error instanceof Error ? error.message.slice(0, 140) : '下单应答未知',
          at: now(),
        });
        fence(() => saveIncident(uncertain));
        return reconcileIncidentInternal(id);
      }
    }
    return readIncident(id);
  }

  /**
   * 接收外部 ADL 事件或双腿监控快照核查请求：
   * 1. 排除本机在途任务/合约锁/已知自编号（L205）；
   * 2. 实时重读两所账户持仓核实盈利空腿真实被动减仓与对侧未配平多头敞口（L054）；
   * 3. 暂停同配对自动规则并立即启动三档递进保护限价 `reduceOnly` IOC 同步削减对侧多头。
   */
  async function evaluateAndGuardInternal(trigger: NativeAdlTriggerInput): Promise<{
    triggered: boolean;
    excludedBy?: AdlExclusionReason | 'missing_account' | 'incident_active' | 'read_failed';
    incident: NativeAdlIncident | null;
  }> {
    assertWriter();
    if (!tableReady) return { triggered: false, excludedBy: 'read_failed', incident: null };
    const shortBinding = boundAccount(trigger.shortVenue);
    const longBinding = boundAccount(trigger.longVenue);
    const shortConnector = byVenue.get(trigger.shortVenue);
    const longConnector = byVenue.get(trigger.longVenue);
    if (!shortBinding || !longBinding || !shortConnector || !longConnector) {
      return { triggered: false, excludedBy: 'missing_account', incident: null };
    }
    const shortKey = accountKey(shortBinding);
    const longKey = accountKey(longBinding);
    const existing = activeIncidentForPair(trigger.symbol, [trigger.longVenue, trigger.shortVenue]);
    if (existing) {
      if (existing.status === 'awaiting_reconcile') {
        const next = await reconcileIncidentInternal(existing.id);
        return { triggered: false, excludedBy: 'incident_active', incident: next };
      }
      return { triggered: false, excludedBy: 'incident_active', incident: existing };
    }

    const pKey = pairKeyOf(trigger.symbol, trigger.longVenue, trigger.shortVenue);
    const baseSlot = baselines.get(pKey);
    const previousShortQuantity = trigger.previousShortQuantity
      ?? (baseSlot?.shortAccountKey === shortKey && baseSlot.longAccountKey === longKey ? baseSlot.rawShortQuantity : '0');

    const local = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
    if (local.hasJob || local.hasLock) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }

    // L054：必须重读两所实时账户持仓、持仓模式与活动挂单，核实空腿下降与多腿未配平差额。
    let shortLeg: LiveLegSnapshot;
    let longLeg: LiveLegSnapshot;
    try {
      [shortLeg, longLeg] = await Promise.all([
        readLiveLeg(shortConnector, shortBinding, trigger.symbol, 'short'),
        readLiveLeg(longConnector, longBinding, trigger.symbol, 'long'),
      ]);
    } catch {
      return { triggered: false, excludedBy: 'read_failed', incident: null };
    }
    const liveShortQuantity = shortLeg.baseQuantity;
    const manualLongQuantity = readManualLongQuantity(longKey, trigger.longVenue, trigger.symbol);
    const liveLongQuantity = subtractManualLong(longLeg.baseQuantity, manualLongQuantity);

    // 若非显式 ADL 成交标记且空腿存在活动挂单，排除手工业内挂单减仓竞态。
    if (!isAdlEventTag(trigger.eventTag) && !isAdlEventTag(trigger.eventClientOrderId) && shortLeg.hasOpenOrders) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }

    // 重读期间再次检查本机在途锁与刚刚结清的本机任务，防止与本地平仓竞态（L205 / L091）。
    const recheckLocal = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
    const settledSinceBaseline = !isAdlEventTag(trigger.eventTag)
      && baseSlot !== undefined
      && hasLocalSettledJobSince(trigger.symbol, shortKey, longKey, baseSlot.observedAt);
    if (settledSinceBaseline) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }

    const classified = classifyExternalAdlEvent({
      symbol: trigger.symbol,
      shortVenue: trigger.shortVenue,
      longVenue: trigger.longVenue,
      previousShortQuantity,
      liveShortQuantity,
      liveLongQuantity,
      shortProfitable: trigger.shortProfitable,
      shortUnrealizedPnl: trigger.shortUnrealizedPnl ?? baseSlot?.shortUnrealizedPnl,
      shortEntryPrice: trigger.shortEntryPrice ?? baseSlot?.shortEntryPrice,
      shortMarkPrice: trigger.shortMarkPrice ?? baseSlot?.shortMarkPrice,
      eventTag: trigger.eventTag,
      eventQuantity: trigger.eventQuantity,
      eventClientOrderId: trigger.eventClientOrderId,
      eventRemoteId: trigger.eventRemoteId,
      hasLocalInFlightJob: recheckLocal.hasJob,
      hasLocalSymbolLock: recheckLocal.hasLock,
      knownLocalClientOrderIds: recheckLocal.knownClientIds,
      knownLocalRemoteIds: recheckLocal.knownRemoteIds,
    });

    if (!classified.isExternalAdl) {
      return { triggered: false, excludedBy: classified.excludedBy, incident: null };
    }

    const createdAt = now();
    const id = randomUUID();
    const pauseNote = `检测到 ${VENUE_NAMES[trigger.shortVenue]} 空腿发生外部 ADL 被动减仓 ${classified.confirmedDropQuantity}，已暂停自动规则并启动对侧 ${VENUE_NAMES[trigger.longVenue]} 保护限价只减仓`;
    const incident = fence(() => {
      const pausedRuleId = deps.pauseOwnedRule?.({
        symbol: trigger.symbol,
        longVenue: trigger.longVenue,
        shortVenue: trigger.shortVenue,
      }, pauseNote) ?? null;
      const record: NativeAdlIncident = {
        id,
        pairKey: pKey,
        symbol: trigger.symbol,
        shortVenue: trigger.shortVenue,
        shortAccountKey: shortKey,
        shortAccountMasked: maskAccountId(shortBinding.accountId),
        longVenue: trigger.longVenue,
        longAccountKey: longKey,
        longAccountMasked: maskAccountId(longBinding.accountId),
        longPositionMode: longLeg.positionMode,
        longContractSize: longLeg.instrument.contractSize,
        ...(trigger.longVenue === 'gate' ? { longGateSpec: longLeg.instrument } : {}),
        previousShortQuantity,
        confirmedShortQuantity: liveShortQuantity,
        targetReduceQuantity: classified.targetReduceQuantity,
        reducedQuantity: '0',
        remainingQuantity: classified.targetReduceQuantity,
        sendAttempts: 0,
        maxSendAttempts,
        refusalCount: 0,
        maxRefusals,
        status: 'reducing',
        freezeExempt: true,
        pausedRuleId,
        attempts: [],
        lastLongPosition: liveLongQuantity,
        reason: `已核实 ${VENUE_NAMES[trigger.shortVenue]} 盈利空腿被动减仓 ${classified.confirmedDropQuantity}，启动 ${VENUE_NAMES[trigger.longVenue]} 三档保护限价 reduceOnly IOC 同步减仓`,
        acknowledgedAt: null,
        createdAt,
        updatedAt: createdAt,
      };
      saveIncident(record);
      baselines.set(pKey, {
        shortAccountKey: shortKey,
        longAccountKey: longKey,
        rawShortQuantity: liveShortQuantity,
        rawLongQuantity: longLeg.baseQuantity,
        pairedQuantity: min(liveShortQuantity, liveLongQuantity),
        longQuantity: liveLongQuantity,
        shortUnrealizedPnl: trigger.shortUnrealizedPnl ?? null,
        shortEntryPrice: trigger.shortEntryPrice ?? null,
        shortMarkPrice: trigger.shortMarkPrice ?? null,
        observedAt: createdAt,
      });
      return record;
    });

    const settled = await driveReduction(incident.id);
    if (settled) {
      const postLongQty = cmp(liveLongQuantity, settled.reducedQuantity) > 0
        ? sub(liveLongQuantity, settled.reducedQuantity)
        : '0';
      const postRawLongQty = cmp(longLeg.baseQuantity, settled.reducedQuantity) > 0
        ? sub(longLeg.baseQuantity, settled.reducedQuantity)
        : '0';
      if (cmp(liveShortQuantity, '0') > 0 && cmp(postLongQty, '0') > 0) {
        baselines.set(pKey, {
          shortAccountKey: shortKey,
          longAccountKey: longKey,
          rawShortQuantity: liveShortQuantity,
          rawLongQuantity: postRawLongQty,
          pairedQuantity: min(liveShortQuantity, postLongQty),
          longQuantity: postLongQty,
          shortUnrealizedPnl: trigger.shortUnrealizedPnl ?? baseSlot?.shortUnrealizedPnl ?? null,
          shortEntryPrice: trigger.shortEntryPrice ?? baseSlot?.shortEntryPrice ?? null,
          shortMarkPrice: trigger.shortMarkPrice ?? baseSlot?.shortMarkPrice ?? null,
          observedAt: now(),
        });
      } else {
        baselines.delete(pKey);
      }
    }
    return { triggered: true, incident: settled ?? incident };
  }

  /**
   * 接入 `nativePortfolio` 周期持仓巡检：
   * - 推进所有 `awaiting_reconcile` 未决原单的有界复查；
   * - 当双所账户完整读取且无本地在途任务时，记录已配对盈利空腿基线；
   * - 扣除本机已结清平仓任务与多腿同步减少量（严防双腿同步平仓后误卖用户手动多头底仓！），仅对单边被动空腿减仓二次重读现场（L054）并触发同步只减仓。
   */
  async function inspectPortfolioInternal(bound: readonly NativeBoundPositionsSlot[]): Promise<void> {
    if (!tableReady) return;
    assertWriter();
    let advanceError: unknown = null;
    try { recoverLegacyUnresolved(); }
    catch (error) {
      if (error instanceof WriterLostError) throw error;
      advanceError = error;
    }
    for (const id of nextAdvanceBatch()) {
      try {
        const item = readIncident(id);
        if (item?.status === 'awaiting_reconcile') await reconcileIncidentInternal(id);
        else if (item?.status === 'reducing') await driveReduction(id);
      } catch (error) {
        if (error instanceof WriterLostError) throw error;
        advanceError ??= error;
      }
    }
    // 旧事件推进失败不能挡住新减仓的识别，先巡检再上报。
    await inspectBaselines(bound);
    if (advanceError !== null) throw advanceError;
  }

  interface ActiveRulePairOwner {
    pairKey: string;
    symbol: string;
    longVenue: Venue;
    shortVenue: Venue;
    longAccountKey: string;
    shortAccountKey: string;
  }

  function readActiveRulePairOwners(): Map<string, ActiveRulePairOwner[]> {
    const map = new Map<string, ActiveRulePairOwner[]>();
    try {
      const hasRules = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
      if (!hasRules) return map;
      const rows = db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0').all() as { json?: unknown }[];
      for (const row of rows) {
        if (typeof row.json !== 'string') continue;
        const parsed = JSON.parse(row.json) as {
          held?: unknown;
          ticket?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown; firstLegMaker?: unknown; makerLeadSide?: unknown };
          principals?: readonly { accountKey?: unknown }[];
        };
        const t = parsed.ticket;
        if (!t || typeof t.symbol !== 'string' || typeof t.longVenue !== 'string' || typeof t.shortVenue !== 'string') continue;
        if (typeof parsed.held === 'string' && cmp(parsed.held, '0') <= 0) continue;
        if (!Array.isArray(parsed.principals) || parsed.principals.length < 2) continue;
        const p0 = typeof parsed.principals[0]?.accountKey === 'string' ? parsed.principals[0].accountKey : '';
        const p1 = typeof parsed.principals[1]?.accountKey === 'string' ? parsed.principals[1].accountKey : '';
        if (!p0 || !p1) continue;
        const longVenue = t.longVenue as Venue;
        const shortVenue = t.shortVenue as Venue;
        const longAccountKey = p0.startsWith(`${longVenue}:`) ? p0 : (p1.startsWith(`${longVenue}:`) ? p1 : '');
        const shortAccountKey = p1.startsWith(`${shortVenue}:`) ? p1 : (p0.startsWith(`${shortVenue}:`) ? p0 : '');
        if (!longAccountKey || !shortAccountKey) continue;
        const pKey = pairKeyOf(t.symbol, longVenue, shortVenue);
        const bucket = map.get(pKey) ?? [];
        bucket.push({ pairKey: pKey, symbol: t.symbol, longVenue, shortVenue, longAccountKey, shortAccountKey });
        map.set(pKey, bucket);
      }
    } catch {
      // ignore parse errors in auxiliary baseline retention
    }
    return map;
  }

  async function inspectBaselines(bound: readonly NativeBoundPositionsSlot[]): Promise<void> {
    if (!bound.length || bound.some(slot => slot.positions.data === null || slot.positions.error !== null)) return;
    const ruleOwnersByPair = readActiveRulePairOwners();

    type LegRow = {
      venue: Venue;
      accountKey: string;
      symbol: string;
      side: 'long' | 'short';
      quantity: string;
      unrealizedPnl: string | null;
      entryPrice: string | null;
      markPrice: string | null;
    };
    const bySymbol = new Map<string, LegRow[]>();
    for (const slot of bound) {
      const key = accountKey(slot.binding);
      for (const pos of slot.positions.data ?? []) {
        if (!pos.tradableNative || !isNativeSymbol(pos.symbol) || cmp(pos.quantity, '0') <= 0) continue;
        const list = bySymbol.get(pos.symbol) ?? [];
        list.push({
          venue: slot.binding.venue,
          accountKey: key,
          symbol: pos.symbol,
          side: pos.side,
          quantity: pos.quantity,
          unrealizedPnl: pos.unrealizedPnl,
          entryPrice: pos.entryPrice,
          markPrice: pos.markPrice,
        });
        bySymbol.set(pos.symbol, list);
      }
    }

    // 检查已有基线中的配对是否出现单边盈利空腿被动突降（严格排除本机已结清任务与双腿同步平仓！）。
    for (const [pKey, prev] of [...baselines.entries()]) {
      const [symbol, longVenueRaw, shortVenueRaw] = pKey.split(':');
      const longVenue = longVenueRaw as Venue, shortVenue = shortVenueRaw as Venue;
      const shortSlot = bound.find(s => s.binding.venue === shortVenue && accountKey(s.binding) === prev.shortAccountKey);
      const longSlot = bound.find(s => s.binding.venue === longVenue && accountKey(s.binding) === prev.longAccountKey);
      if (!shortSlot || !longSlot) {
        const ownedByActiveRule = (ruleOwnersByPair.get(pKey) ?? []).some(
          r => r.shortAccountKey === prev.shortAccountKey && r.longAccountKey === prev.longAccountKey,
        );
        if (!ownedByActiveRule) baselines.delete(pKey);
        continue;
      }
      const shortRow = (shortSlot.positions.data ?? []).find(p => p.tradableNative && p.symbol === symbol && p.side === 'short');
      const longRow = (longSlot.positions.data ?? []).find(p => p.tradableNative && p.symbol === symbol && p.side === 'long');
      const curShortQty = shortRow?.quantity ?? '0';
      const curRawLongQty = longRow?.quantity ?? '0';
      const curLongManual = readManualLongQuantity(prev.longAccountKey, longVenue, symbol!);
      const curLongQty = subtractManualLong(curRawLongQty, curLongManual);
      const local = hasLocalExecutorActivity(symbol!, prev.shortAccountKey, prev.longAccountKey);
      if (local.hasJob || local.hasLock) continue;

      // 若自上次基线采样以来本机刚结清过该配对任务，按最新仓位重锚基线，绝不将本机平仓误判为外部 ADL。
      if (hasLocalSettledJobSince(symbol!, prev.shortAccountKey, prev.longAccountKey, prev.observedAt)) {
        if (cmp(curShortQty, '0') > 0 && cmp(curLongQty, '0') > 0) {
          baselines.set(pKey, {
            shortAccountKey: prev.shortAccountKey,
            longAccountKey: prev.longAccountKey,
            rawShortQuantity: curShortQty,
            rawLongQuantity: curRawLongQty,
            pairedQuantity: min(curShortQty, curLongQty),
            longQuantity: curLongQty,
            shortUnrealizedPnl: shortRow?.unrealizedPnl ?? null,
            shortEntryPrice: shortRow?.entryPrice ?? null,
            shortMarkPrice: shortRow?.markPrice ?? null,
            observedAt: now(),
          });
        } else {
          baselines.delete(pKey);
        }
        continue;
      }

      // [#54 P1-2]：longDrop 必须严格按交易所原始总多头 (prev.rawLongQuantity - curRawLongQty) 同口径计算，杜绝中间 markNativeManual 打标被误算成多头同步平仓；
      // 再按最新手动保护量 curLongManual 校正有效配对上限 effPairedBaseline 与当前未配平多头 unhedgedNow，确保手动多头底仓零侵占且真实空腿 ADL 零漏减！
      const shortDrop = cmp(prev.rawShortQuantity, curShortQty) > 0 ? sub(prev.rawShortQuantity, curShortQty) : '0';
      const longDrop = cmp(prev.rawLongQuantity, curRawLongQty) > 0 ? sub(prev.rawLongQuantity, curRawLongQty) : '0';
      const unilateralShortDrop = cmp(shortDrop, longDrop) > 0 ? sub(shortDrop, longDrop) : '0';
      const prevEffLong = subtractManualLong(prev.rawLongQuantity, curLongManual);
      const effPairedBaseline = min(prev.rawShortQuantity, prevEffLong);
      const pairedBroken = cmp(effPairedBaseline, curShortQty) > 0 ? sub(effPairedBaseline, curShortQty) : '0';
      const unhedgedNow = cmp(curLongQty, curShortQty) > 0 ? sub(curLongQty, curShortQty) : '0';
      const passiveReduceCap = min(min(unilateralShortDrop, pairedBroken), unhedgedNow);

      if (cmp(passiveReduceCap, '0') > 0 && cmp(curLongQty, curShortQty) > 0) {
        await evaluateAndGuardInternal({
          symbol: symbol!,
          shortVenue,
          longVenue,
          previousShortQuantity: prev.rawShortQuantity,
          eventQuantity: passiveReduceCap,
          shortUnrealizedPnl: shortRow?.unrealizedPnl ?? prev.shortUnrealizedPnl,
          shortEntryPrice: shortRow?.entryPrice ?? prev.shortEntryPrice,
          shortMarkPrice: shortRow?.markPrice ?? prev.shortMarkPrice,
        });
        continue;
      }
      if (cmp(curShortQty, '0') > 0 && cmp(curLongQty, '0') > 0) {
        baselines.set(pKey, {
          shortAccountKey: prev.shortAccountKey,
          longAccountKey: prev.longAccountKey,
          rawShortQuantity: curShortQty,
          rawLongQuantity: curRawLongQty,
          pairedQuantity: min(curShortQty, curLongQty),
          longQuantity: curLongQty,
          shortUnrealizedPnl: shortRow?.unrealizedPnl ?? null,
          shortEntryPrice: shortRow?.entryPrice ?? null,
          shortMarkPrice: shortRow?.markPrice ?? null,
          observedAt: now(),
        });
      } else {
        baselines.delete(pKey);
      }
    }

    // 优先按活动 native_spread_rules 的 principals[].accountKey 锚定规则持仓基线（不受同标的跨场所多仓干扰）。
    for (const [pKey, owners] of ruleOwnersByPair.entries()) {
      if (baselines.has(pKey)) continue;
      for (const owner of owners) {
        const rows = bySymbol.get(owner.symbol) ?? [];
        const l = rows.find(r => r.side === 'long' && r.venue === owner.longVenue && r.accountKey === owner.longAccountKey);
        const s = rows.find(r => r.side === 'short' && r.venue === owner.shortVenue && r.accountKey === owner.shortAccountKey);
        if (!l || !s) continue;
        const local = hasLocalExecutorActivity(owner.symbol, s.accountKey, l.accountKey);
        if (local.hasJob || local.hasLock) continue;
        const effLongQty = subtractManualLong(l.quantity, readManualLongQuantity(l.accountKey, l.venue, owner.symbol));
        if (cmp(effLongQty, '0') <= 0) continue;
        baselines.set(pKey, {
          shortAccountKey: s.accountKey,
          longAccountKey: l.accountKey,
          rawShortQuantity: s.quantity,
          rawLongQuantity: l.quantity,
          pairedQuantity: min(s.quantity, effLongQty),
          longQuantity: effLongQty,
          shortUnrealizedPnl: s.unrealizedPnl,
          shortEntryPrice: s.entryPrice,
          shortMarkPrice: s.markPrice,
          observedAt: now(),
        });
        break;
      }
    }

    // 为新出现的已配对双腿持仓登记监控基线。
    for (const [symbol, rows] of bySymbol.entries()) {
      const longs = rows.filter(r => r.side === 'long');
      const shorts = rows.filter(r => r.side === 'short');
      if (longs.length !== 1 || shorts.length !== 1) continue;
      const l = longs[0]!, s = shorts[0]!;
      if (l.venue === s.venue) continue;
      const pKey = pairKeyOf(symbol, l.venue, s.venue);
      if (baselines.has(pKey)) continue;
      const local = hasLocalExecutorActivity(symbol, s.accountKey, l.accountKey);
      if (local.hasJob || local.hasLock) continue;
      const effLongQty = subtractManualLong(l.quantity, readManualLongQuantity(l.accountKey, l.venue, symbol));
      if (cmp(effLongQty, '0') <= 0) continue;
      baselines.set(pKey, {
        shortAccountKey: s.accountKey,
        longAccountKey: l.accountKey,
        rawShortQuantity: s.quantity,
        rawLongQuantity: l.quantity,
        pairedQuantity: min(s.quantity, effLongQty),
        longQuantity: effLongQty,
        shortUnrealizedPnl: s.unrealizedPnl,
        shortEntryPrice: s.entryPrice,
        shortMarkPrice: s.markPrice,
        observedAt: now(),
      });
    }
  }

  function acknowledge(input: unknown): NativeAdlIncident {
    assertWriter();
    const body = exactKeys(input, ['id', 'requestId']);
    const id = text(body.id, 'ADL 事件编号', UUID);
    if (!isExecutionRequestId(body.requestId)) {
      throw new ContractError(400, 'request_id', '请求编号无效');
    }
    const current = readIncident(id);
    if (!current) reject('adl_incident_missing', '找不到该 ADL 同步减仓记录', 404);
    if (current!.status === 'reducing' || current!.status === 'awaiting_reconcile') {
      reject('adl_incident_active', 'ADL 同步减仓仍在执行或核对原单，暂不可确认结清', 409);
    }
    if (current!.acknowledgedAt !== null) return current!;
    const updated: NativeAdlIncident = {
      ...current!,
      acknowledgedAt: now(),
      updatedAt: now(),
    };
    fence(() => saveIncident(updated));
    return updated;
  }

  function guardPair(symbol: string, venues: readonly Venue[]): void {
    const active = activeIncidentForPair(symbol, venues);
    if (active) {
      reject(
        'native_adl_active',
        `${symbol} 存在未结清或待人工确认的 ADL 同步减仓事件（${VENUE_NAMES[active.shortVenue]} 空 / ${VENUE_NAMES[active.longVenue]} 多，状态：${active.status}），请先核对并确认`,
        409,
      );
    }
  }

  function view() {
    const recent = listIncidents(20);
    const open = listOpenIncidents();
    const openIds = new Set(open.map(item => item.id));
    const incidents = [...open.slice(0, 100), ...recent.filter(item => !openIds.has(item.id))].map(({ shortAccountKey: _sk, longAccountKey: _lk, ...publicRow }) => publicRow);
    return {
      enabled: tableReady,
      pendingReviewCount: open.length,
      incidents,
    };
  }

  return {
    evaluateAndGuard: (trigger: NativeAdlTriggerInput) => runExclusive(() => evaluateAndGuardInternal(trigger)),
    inspectPortfolio: (bound: readonly NativeBoundPositionsSlot[]) => runExclusive(async () => {
      try {
        await inspectPortfolioInternal(bound);
      } catch (error) {
        if (error instanceof WriterLostError) return;
        throw error;
      }
    }),
    reconcileIncident: (id: string) => runExclusive(() => reconcileIncidentInternal(id)),
    noteLocalJobSettled,
    acknowledge,
    guardPair,
    view,
  };
}
