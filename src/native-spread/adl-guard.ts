import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type NativePositionRow, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { accountKey, ContractError, exactKeys, isExecutionRequestId, parseAccountSnapshot, parseInstrument, parseQuote, positionOf, reject, text, UUID, VENUE_NAMES, type AccountBinding, type Instrument, type Quote, type Venue } from '../contracts.ts';
import { add, cmp, floorToStep, fromUnits, isMultiple, isZero, min, sub, units } from '../decimal.ts';
import { maskAccountId, type NativeReadSlot } from '../dual-leg/native-portfolio.ts';
import { hyperliquidPriceValid } from '../live/hyperliquid-market.ts';
import { isNativeSymbol } from '../live/native-symbols.ts';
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
    quantity: string;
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
  const cappedTarget = min(remainingQuantity, liveLongQuantity);
  if (cmp(cappedTarget, '0') <= 0) {
    return { ok: false, reasonCode: 'below_min_quantity', reason: '对侧多头无可继续削减的正向敞口' };
  }
  const bidUnits = units(quote.bid);
  const contractUnits = units(instrument.contractSize);
  const stepUnits = units(instrument.quantityStep);
  if (bidUnits <= 0n || contractUnits <= 0n || stepUnits <= 0n) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧合约面值或步长无效' };
  }
  const scale = units('1');
  const batchCapUnits = units(tier.batchCapUsd);
  const denom = (bidUnits * contractUnits) / scale;
  const maxByUsdUnits = denom > 0n ? (batchCapUnits * scale) / denom : units(cappedTarget);
  const maxVenueQty = cmp(instrument.maxQuantity, '0') > 0 ? instrument.maxQuantity : cappedTarget;
  const rawBatch = min(min(cappedTarget, fromUnits(maxByUsdUnits)), maxVenueQty);
  const quantity = floorToStep(rawBatch, instrument.quantityStep);
  if (cmp(quantity, instrument.minQuantity) < 0) {
    // 若按美元分批上限截断后不足最小下单量，但总待减量满足最小下单量，则按最小可成交步长尝试；否则停在待人工确认。
    const totalFloored = floorToStep(min(cappedTarget, maxVenueQty), instrument.quantityStep);
    if (cmp(totalFloored, instrument.minQuantity) < 0) {
      return {
        ok: false,
        reasonCode: 'below_min_quantity',
        reason: `待减敞口 ${cappedTarget} 按步长取整后低于交易所最小下单量 ${instrument.minQuantity}，保留待人工确认`,
      };
    }
  }
  const finalQty = cmp(quantity, instrument.minQuantity) >= 0
    ? quantity
    : floorToStep(min(cappedTarget, maxVenueQty), instrument.quantityStep);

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
    quantity: finalQty,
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
  createdAt: number;
  updatedAt: number;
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
    op.reconcileChecks += 1;
    op.updatedAt = event.at;
    op.note = event.note;
    if (event.liveLongQuantity !== null) next.lastLongPosition = event.liveLongQuantity;
    next.status = 'manual_review';
    next.reason = `原单 ${op.clientOrderId} 有界复查仍未确认终态（${event.note}），已重读现场持仓并停机待人工确认`;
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
  shortQuantity: string;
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

  function activeIncidentForPair(symbol: string, venues: readonly Venue[]): NativeAdlIncident | null {
    if (!tableReady) return null;
    const rows = db.prepare("SELECT json FROM native_adl_incidents WHERE status IN ('reducing','awaiting_reconcile','manual_review') ORDER BY updated_at DESC").all() as { json: string }[];
    for (const row of rows) {
      const item = JSON.parse(row.json) as NativeAdlIncident;
      if (item.symbol !== symbol) continue;
      if (item.status === 'manual_review' && item.acknowledgedAt !== null) continue;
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
      db.prepare("SELECT 1 FROM jobs WHERE final = 0 AND json_extract(json, '$.symbol') = ? LIMIT 1").get(symbol),
    );
    const knownClientIds = new Set<string>();
    const knownRemoteIds = new Set<string>();
    if (eventClientOrderId) {
      const hit = db.prepare('SELECT client_order_id FROM operations WHERE client_order_id = ? LIMIT 1').get(eventClientOrderId) as { client_order_id: string } | undefined;
      if (hit) knownClientIds.add(hit.client_order_id);
    }
    if (eventRemoteId) {
      const hit = db.prepare("SELECT json_extract(json, '$.remoteId') AS rid FROM operations WHERE json_extract(json, '$.remoteId') = ? LIMIT 1").get(eventRemoteId) as { rid: string | null } | undefined;
      if (hit?.rid) knownRemoteIds.add(hit.rid);
    }
    return { hasJob, hasLock, knownClientIds, knownRemoteIds };
  }

  async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = anySignal([], callTimeoutMs);
    return work(signal);
  }

  async function readLivePosition(connector: VenueConnector, binding: AccountBinding, symbol: string, side: 'long' | 'short'): Promise<string> {
    const snapshot = parseAccountSnapshot(await withTimeout(signal => connector.account(binding, [symbol], { signal, refreshMode: true })), binding.venue);
    if (snapshot.accountId !== binding.accountId) {
      reject('account_identity', `${VENUE_NAMES[binding.venue]} 账户身份与绑定不符`, 409);
    }
    return positionOf(snapshot, symbol, side);
  }

  /** 按原客户订单号有界复查未决的只减仓委托，并在最后一次查询后重读现场持仓（L039 / L091）。 */
  async function reconcileIncident(id: string): Promise<NativeAdlIncident | null> {
    assertWriter();
    const current = readIncident(id);
    if (!current || current.status !== 'awaiting_reconcile') return current;
    const op = [...current.attempts].reverse().find(item => item.state === 'unknown' || item.state === 'sending');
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
      quantity: op.quantity,
      type: 'limit',
      limitPrice: op.limitPrice,
      timeInForce: 'ioc',
      reduceOnly: true,
    };
    let report: OrderReport | null = null;
    let queryError: string | null = null;
    try {
      if (longConnector.capabilities.queryByClientOrderId !== false || op.remoteId !== null) {
        report = await withTimeout(signal => longConnector.query(longBinding, request, { signal, remoteId: op.remoteId }));
      } else {
        queryError = `${VENUE_NAMES[current.longVenue]} 不支持按自编号查单且无交易所订单号`;
      }
    } catch (error) {
      queryError = error instanceof Error ? error.message.slice(0, 140) : '查单失败';
    }

    if (report && report.terminal) {
      const orderStatus = report.status === 'filled' ? 'filled' : report.status === 'rejected' ? 'rejected' : 'canceled';
      const updated = stepNativeAdlIncident(current, {
        type: 'order_terminal',
        clientOrderId: op.clientOrderId,
        remoteId: report.remoteId,
        filledQuantity: report.filledQuantity,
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

    const checksDone = op.reconcileChecks + 1;
    if (checksDone < maxReconcileChecks && longConnector.capabilities.queryByClientOrderId !== false) {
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
    try { liveLong = await readLivePosition(longConnector, longBinding, current.symbol, 'long'); }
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

      // L091 / L054：每一档发单前重读对侧多头实时持仓、合约规则与最新盘口，绝不超平或反向开空！
      let liveLong: string;
      let instrument: Instrument;
      let quote: Quote;
      try {
        const [pos, instRaw, quoteRaw] = await Promise.all([
          readLivePosition(longConnector, longBinding, current.symbol, 'long'),
          withTimeout(signal => longConnector.instrument(current.symbol, { signal })),
          withTimeout(signal => longConnector.quote(current.symbol, { signal, quantity: current.remainingQuantity })),
        ]);
        liveLong = pos;
        instrument = parseInstrument(instRaw, current.longVenue, current.symbol);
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

      // 若对侧多头已小于等于空头确认持仓，说明敞口已对齐，无需再发单。
      const liveUnhedged = cmp(liveLong, current.confirmedShortQuantity) > 0
        ? sub(liveLong, current.confirmedShortQuantity)
        : '0';
      const effectiveRemaining = min(min(current.remainingQuantity, liveUnhedged), liveLong);
      if (cmp(effectiveRemaining, '0') <= 0) {
        const done: NativeAdlIncident = {
          ...current,
          remainingQuantity: '0',
          lastLongPosition: liveLong,
          status: 'completed',
          reason: `重读确认对侧多头持仓 ${liveLong} 已与空腿 ${current.confirmedShortQuantity} 对齐，无需继续减仓`,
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
        liveLongQuantity: liveLong,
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
        limitPrice: plan.limitPrice,
        filledQuantity: '0',
        averagePrice: null,
        state: 'sending',
        reconcileChecks: 0,
        sentAt,
        updatedAt: sentAt,
        note: null,
      };
      // L212：发单前在同一同步写栅栏内先落盘 clientOrderId 与 sending 状态！
      const preparedIncident: NativeAdlIncident = {
        ...current,
        remainingQuantity: effectiveRemaining,
        lastLongPosition: liveLong,
        sendAttempts: current.sendAttempts + 1,
        attempts: [...current.attempts, attemptRecord],
        updatedAt: sentAt,
      };
      fence(() => saveIncident(preparedIncident));

      const request: OrderRequest = {
        clientOrderId,
        symbol: current.symbol,
        side: 'sell',
        positionSide: 'long',
        quantity: plan.quantity,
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
          positionMode: 'one-way',
          ...(instrument.assetClass ? { expectedAssetClass: instrument.assetClass } : {}),
        }));

        if (!report.terminal) {
          // 如 Hyperliquid 部分成交返回 acknowledged，立即按原号查单确认实成量。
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
          return reconcileIncident(id);
        }

        const orderStatus = report.status === 'filled' ? 'filled' : report.status === 'rejected' ? 'rejected' : 'canceled';
        const progressed = stepNativeAdlIncident(preparedIncident, {
          type: 'order_terminal',
          clientOrderId,
          remoteId: report.remoteId,
          filledQuantity: report.filledQuantity,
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
        return reconcileIncident(id);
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
  async function evaluateAndGuard(trigger: NativeAdlTriggerInput): Promise<{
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
        const next = await reconcileIncident(existing.id);
        return { triggered: false, excludedBy: 'incident_active', incident: next };
      }
      return { triggered: false, excludedBy: 'incident_active', incident: existing };
    }

    const pKey = pairKeyOf(trigger.symbol, trigger.longVenue, trigger.shortVenue);
    const baseSlot = baselines.get(pKey);
    const previousShortQuantity = trigger.previousShortQuantity
      ?? (baseSlot?.shortAccountKey === shortKey && baseSlot.longAccountKey === longKey ? baseSlot.shortQuantity : '0');

    const local = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
    if (local.hasJob || local.hasLock) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }

    // L054：必须重读两所实时账户持仓核实空腿下降与多腿未配平差额。
    let liveShortQuantity: string;
    let liveLongQuantity: string;
    try {
      [liveShortQuantity, liveLongQuantity] = await Promise.all([
        readLivePosition(shortConnector, shortBinding, trigger.symbol, 'short'),
        readLivePosition(longConnector, longBinding, trigger.symbol, 'long'),
      ]);
    } catch {
      return { triggered: false, excludedBy: 'read_failed', incident: null };
    }

    // 重读期间再次检查本机在途锁，防止与刚刚确认的本地任务竞态（L205 / L091）。
    const recheckLocal = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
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
        shortQuantity: liveShortQuantity,
        longQuantity: liveLongQuantity,
        shortUnrealizedPnl: trigger.shortUnrealizedPnl ?? null,
        shortEntryPrice: trigger.shortEntryPrice ?? null,
        shortMarkPrice: trigger.shortMarkPrice ?? null,
        observedAt: createdAt,
      });
      return record;
    });

    const settled = await driveReduction(incident.id);
    return { triggered: true, incident: settled ?? incident };
  }

  /**
   * 接入 `nativePortfolio` 周期持仓巡检：
   * - 推进所有 `awaiting_reconcile` 未决原单的有界复查；
   * - 当双所账户完整读取且无本地在途任务时，记录已配对盈利空腿基线；若观测到盈利空腿突降且对侧多头悬空，二次重读账户现场（L054）并触发同步只减仓。
   */
  async function inspectPortfolio(bound: readonly NativeBoundPositionsSlot[]): Promise<void> {
    if (!tableReady) return;
    assertWriter();
    for (const item of listIncidents(20)) {
      if (item.status === 'awaiting_reconcile') {
        await reconcileIncident(item.id);
      } else if (item.status === 'reducing') {
        await driveReduction(item.id);
      }
    }
    if (!bound.length || bound.some(slot => slot.positions.data === null || slot.positions.error !== null)) return;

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

    // 检查已有基线中的配对是否出现盈利空腿被动突降（含空腿被全部 ADL 归零的场景）。
    for (const [pKey, prev] of [...baselines.entries()]) {
      const [symbol, longVenueRaw, shortVenueRaw] = pKey.split(':');
      const longVenue = longVenueRaw as Venue, shortVenue = shortVenueRaw as Venue;
      const shortSlot = bound.find(s => s.binding.venue === shortVenue && accountKey(s.binding) === prev.shortAccountKey);
      const longSlot = bound.find(s => s.binding.venue === longVenue && accountKey(s.binding) === prev.longAccountKey);
      if (!shortSlot || !longSlot) { baselines.delete(pKey); continue; }
      const shortRow = (shortSlot.positions.data ?? []).find(p => p.tradableNative && p.symbol === symbol && p.side === 'short');
      const longRow = (longSlot.positions.data ?? []).find(p => p.tradableNative && p.symbol === symbol && p.side === 'long');
      const curShortQty = shortRow?.quantity ?? '0';
      const curLongQty = longRow?.quantity ?? '0';
      const local = hasLocalExecutorActivity(symbol!, prev.shortAccountKey, prev.longAccountKey);
      if (!local.hasJob && !local.hasLock
        && cmp(curShortQty, prev.shortQuantity) < 0
        && cmp(curLongQty, curShortQty) > 0) {
        await evaluateAndGuard({
          symbol: symbol!,
          shortVenue,
          longVenue,
          previousShortQuantity: prev.shortQuantity,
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
          shortQuantity: min(curShortQty, curLongQty),
          longQuantity: curLongQty,
          shortUnrealizedPnl: shortRow?.unrealizedPnl ?? null,
          shortEntryPrice: shortRow?.entryPrice ?? null,
          shortMarkPrice: shortRow?.markPrice ?? null,
          observedAt: now(),
        });
      } else if (cmp(curShortQty, '0') === 0 && cmp(curLongQty, '0') === 0) {
        baselines.delete(pKey);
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
      baselines.set(pKey, {
        shortAccountKey: s.accountKey,
        longAccountKey: l.accountKey,
        shortQuantity: min(s.quantity, l.quantity),
        longQuantity: l.quantity,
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
    const incidents = listIncidents(20).map(({ shortAccountKey: _sk, longAccountKey: _lk, ...publicRow }) => publicRow);
    const pendingReviewCount = incidents.filter(item =>
      item.status === 'reducing' || item.status === 'awaiting_reconcile' || (item.status === 'manual_review' && item.acknowledgedAt === null),
    ).length;
    return {
      enabled: tableReady,
      pendingReviewCount,
      incidents,
    };
  }

  return {
    evaluateAndGuard,
    inspectPortfolio,
    reconcileIncident,
    acknowledge,
    guardPair,
    view,
  };
}
