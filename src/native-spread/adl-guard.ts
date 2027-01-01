import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { anySignal } from '../any-signal.mjs';
import { meetsCancelEvidence, mergeCancelEvidence, type CancelEvidence, OrderOwnerConflict, VarTerminalConflict, parseOrderReport, VenueError, type NativePositionRow, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { sameVarOrder, type VarOrderIdentity, accountKey, checkQuoteFresh, ContractError, exactKeys, isExecutionRequestId, parseAccountSnapshot, parseInstrument, parseQuote, positionOf, reject, text, UUID, VENUE_NAMES, type AccountBinding, type Instrument, type PositionSide, type Quote, type Venue } from '../contracts.ts';
import { add, cmp, floorToStep, fromUnits, isZero, min, mul, sub, units } from '../decimal.ts';
import { matchesNativePositionSize, maskAccountId, type NativeReadSlot, type NativeSpreadPositionPair } from '../dual-leg/native-portfolio.ts';
import { nativeAdlRecoveryFinished, openNativeAdlRows } from '../legs/native-adl-claims.ts';
import { WriterLostError } from '../legs/executor.ts';
import { hyperliquidPriceValid, hyperliquidTick } from '../live/hyperliquid-market.ts';
import { manualBaseQuantity, nativePairSupported } from '../live/pepe-units.ts';
import { isNativeSymbol, nativeVenueSymbol } from '../live/native-symbols.ts';
import { NATIVE_PORTFOLIO_READ_MS, sameNativePair, type NativePair } from '../native-contracts.ts';
import { evaluateSettlementCloseFreeze } from './funding-guard.ts';
import { publishAdlNotices, type AdlNotices } from './alerts.ts';

/**
 * 策略 5B — 双腿监控 ADL 被动减仓识别与对侧极速三档递进保护限价 `reduceOnly` IOC 同步减仓。
 * 借鉴 `src/crossex/adl.ts` 的三档保护限价与独立有界预算（L084），严格遵守：
 * - L205：排除本执行器在途任务、合约锁与已知自编号委托，暂停同配对自动规则防并发写冲突；
 * - L054：必须同时具备盈利腿外部 ADL/系统被动减仓证据与重读现场持仓下降，绝不凭单一快照或未证实消息动作；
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

export interface ExternalAdlSignalInput extends NativeAdlTriggerInput {
  liveShortQuantity: string;
  liveLongQuantity: string;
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
  | 'no_long_drop'
  | 'no_unhedged_short'
  | 'no_short_drop'
  | 'no_unhedged_long'
  | 'not_profitable_or_tagged';

export interface ExternalAdlClassification {
  isExternalAdl: boolean;
  excludedBy?: AdlExclusionReason;
  confirmedDropQuantity: string;
  unhedgedQuantity: string;
  targetReduceQuantity: string;
  tagMatched: boolean;
  profitable: boolean;
}

const ADL_TAG_PATTERN = /(?:^adl\b|auto[-_ ]?deleverag|^autoclose-|createbyadl|adl_passthrough|system_adl|passive_adl)/i;
const LOCAL_EXECUTOR_PREFIX = /^pa1-[0-9a-f]{24}-[01](?:r\d{1,3})?$/;

export function isAdlEventTag(tag: string | null | undefined): boolean {
  if (!tag || typeof tag !== 'string') return false;
  return ADL_TAG_PATTERN.test(tag.trim());
}

/**
 * 无副作用纯分类函数：结合成交/事件标记、盈利方向、本机在途任务排除（L205）与重读持仓下降（L054）识别外部 ADL。
 */
export function classifyExternalAdlEvent(input: ExternalAdlSignalInput): ExternalAdlClassification {
  const zero: ExternalAdlClassification = {
    isExternalAdl: false,
    confirmedDropQuantity: '0',
    unhedgedQuantity: '0',
    targetReduceQuantity: '0',
    tagMatched: false,
    profitable: false,
  };
  if (!isNativeSymbol(input.symbol) || input.shortVenue === input.longVenue || !nativePairSupported(input.symbol, input.longVenue, input.shortVenue)) {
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
  const fromLong = input.triggerSide === 'long';
  const previous = (fromLong ? input.previousLongQuantity : input.previousShortQuantity) ?? '0';
  const source = fromLong ? input.liveLongQuantity : input.liveShortQuantity;
  const target = fromLong ? input.liveShortQuantity : input.liveLongQuantity;
  if (cmp(previous, '0') <= 0 || cmp(source, previous) >= 0) {
    return { ...zero, excludedBy: fromLong ? 'no_long_drop' : 'no_short_drop' };
  }
  const confirmedDropQuantity = sub(previous, source);
  const noExposure = fromLong ? 'no_unhedged_short' : 'no_unhedged_long';
  if (cmp(target, source) <= 0) return { ...zero, confirmedDropQuantity, excludedBy: noExposure };
  const unhedgedQuantity = sub(target, source);
  const tagMatched = isAdlEventTag(input.eventTag) || isAdlEventTag(cid);
  const pnl = fromLong ? input.longUnrealizedPnl : input.shortUnrealizedPnl;
  const entry = fromLong ? input.longEntryPrice : input.shortEntryPrice;
  const mark = fromLong ? input.longMarkPrice : input.shortMarkPrice;
  const profitable = (fromLong ? input.longProfitable : input.shortProfitable) === true
    || (pnl != null && cmp(pnl, '0') > 0)
    || ((pnl == null || isZero(pnl)) && entry != null && mark != null && cmp(entry, '0') > 0 && cmp(mark, '0') > 0 && (fromLong ? cmp(mark, entry) > 0 : cmp(mark, entry) < 0));
  if (!tagMatched && !profitable) {
    return { ...zero, confirmedDropQuantity, unhedgedQuantity, tagMatched, profitable, excludedBy: 'not_profitable_or_tagged' };
  }
  const adlDelta = input.eventQuantity && cmp(input.eventQuantity, '0') > 0
    ? min(input.eventQuantity, confirmedDropQuantity)
    : confirmedDropQuantity;
  const targetReduceQuantity = min(min(adlDelta, unhedgedQuantity), target);
  if (cmp(targetReduceQuantity, '0') <= 0) {
    return { ...zero, confirmedDropQuantity, unhedgedQuantity, tagMatched, profitable, excludedBy: noExposure };
  }
  return {
    isExternalAdl: true,
    confirmedDropQuantity,
    unhedgedQuantity,
    targetReduceQuantity,
    tagMatched,
    profitable,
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
    side: 'sell' | 'buy';
    positionSide: PositionSide;
  }
  | {
    ok: false;
    reasonCode: 'below_min_quantity' | 'invalid_book' | 'impact_exceeded';
    reason: string;
  };

/**
 * 剩余敞口和现场仓位用标的数量，委托按面值折张。卖多守买一的下界，买空守卖一的上界。
 * 旧调用方未指定目标腿时仍按卖多处理。
 */
export function planNativeAdlReduction(input: {
  venue: Venue;
  quote: Pick<Quote, 'bid' | 'ask'>;
  instrument: Pick<Instrument, 'tickSize' | 'quantityStep' | 'minQuantity' | 'maxQuantity' | 'maxMarketQuantity' | 'contractSize'>;
  remainingQuantity: string;
  attemptIndex: number;
  sweepWorstBid?: string | null;
  sweepWorstAsk?: string | null;
} & ({ positionSide?: 'long'; liveLongQuantity: string } | { positionSide: 'short'; liveShortQuantity: string })): NativeAdlPlanResult {
  const { venue, quote, instrument, remainingQuantity, attemptIndex } = input;
  const buy = input.positionSide === 'short';
  if (cmp(quote.bid, '0') <= 0 || cmp(quote.ask, quote.bid) <= 0) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧盘口无效或买卖交叉，暂停发送' };
  }
  const tier = selectNativeAdlTier(attemptIndex);
  const cappedBaseTarget = min(remainingQuantity, buy ? input.liveShortQuantity : input.liveLongQuantity);
  if (cmp(cappedBaseTarget, '0') <= 0) {
    return { ok: false, reasonCode: 'below_min_quantity', reason: '对侧无可继续削减的敞口' };
  }
  const touch = units(buy ? quote.ask : quote.bid);
  const contractUnits = units(instrument.contractSize);
  const stepUnits = units(instrument.quantityStep);
  if (contractUnits <= 0n || stepUnits <= 0n || units(instrument.tickSize) <= 0n) {
    return { ok: false, reasonCode: 'invalid_book', reason: '对侧合约面值或步长无效' };
  }
  const worst = buy ? input.sweepWorstAsk : input.sweepWorstBid;
  const edge = (px: bigint, bps: bigint) => buy
    ? px * (10_000n + bps) / 10_000n : (px * (10_000n - bps) + 9_999n) / 10_000n;
  let bound = edge(touch, tier.maxFromBestBps);
  if (worst != null && cmp(worst, '0') > 0) {
    const sweep = units(worst);
    if (buy ? sweep > edge(touch, tier.impactCapBps) : sweep < edge(touch, tier.impactCapBps)) {
      return { ok: false, reasonCode: 'impact_exceeded', reason: `第 ${tier.tier} 档盘口冲击超过 ${tier.impactCapBps} bp 上限` };
    }
    const buffered = edge(sweep, tier.bufferBps);
    if (buy ? sweep >= touch && buffered < bound : sweep <= touch && buffered > bound) bound = buffered;
  }
  const hl = venue === 'hyperliquid' || venue === 'hl-xyz';
  const szDecimals = Math.min(6, countDecimals(instrument.quantityStep));
  const tick = hl && bound > 0n ? units(hyperliquidTick(fromUnits(bound), szDecimals)) : units(instrument.tickSize);
  const limit = buy ? bound / tick * tick : ceilToStep(bound, tick);
  const limitPrice = fromUnits(limit);
  if (limit <= 0n || (buy ? limit < touch : limit > touch) || (hl && !hyperliquidPriceValid(limitPrice, szDecimals))) {
    return { ok: false, reasonCode: 'invalid_book', reason: '保护范围内无有效对手价，暂停发送' };
  }
  const scale = units('1');
  const targetContracts = fromUnits(units(cappedBaseTarget) * scale / contractUnits);
  const maxByUsd = fromUnits(units(tier.batchCapUsd) * scale ** 2n / ((buy ? limit : touch) * contractUnits));
  const orderQuantity = floorToStep(min(min(targetContracts, maxByUsd), instrument.maxQuantity), instrument.quantityStep);
  if (cmp(orderQuantity, instrument.minQuantity) < 0 || isZero(orderQuantity)) {
    return { ok: false, reasonCode: 'below_min_quantity', reason: `待减敞口 ${cappedBaseTarget} 按额度与步长取整后低于交易所最小下单量 ${instrument.minQuantity}，保留待人工确认` };
  }
  const quantity = mul(orderQuantity, instrument.contractSize);
  return {
    ok: true,
    tier: tier.tier,
    quantity,
    orderQuantity,
    limitPrice,
    reduceOnly: true,
    timeInForce: 'ioc',
    side: buy ? 'buy' : 'sell',
    positionSide: buy ? 'short' : 'long',
  };
}

export type NativeAdlIncidentStatus = 'reducing' | 'awaiting_reconcile' | 'completed' | 'manual_review';

export interface NativeAdlAttemptRecord {
  attempt: number;
  tier: 1 | 2 | 3;
  clientOrderId: string;
  remoteId: string | null;
  varOrderIdentity?: VarOrderIdentity;
  /** 原单单位的已见成交下限，未核清前不计入基础币已减量。 */
  evidence?: CancelEvidence;
  evidencePrice?: string | null;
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
  notices?: AdlNotices;
  reconciliationAnnounced?: true;
  id: string;
  pairKey: string;
  symbol: string;
  shortVenue: Venue;
  shortAccountKey: string;
  shortAccountMasked: string;
  longVenue: Venue;
  longAccountKey: string;
  longAccountMasked: string;
  /** 历史事件无 triggerSide，固定由空腿触发。多空字段均指真实方向，不随触发方向互换。 */
  triggerSide?: PositionSide;
  previousLongQuantity?: string;
  confirmedLongQuantity?: string;
  shortPositionMode?: 'one-way' | 'hedge';
  shortContractSize?: string;
  shortGateSpec?: Instrument;
  lastShortPosition?: string | null;
  assetClass?: Instrument['assetClass'];
  longVenueSymbol?: string;
  shortVenueSymbol?: string;
  longAccountMode?: string;
  shortAccountMode?: string;
  longPositionMode?: 'one-way' | 'hedge';
  longContractSize?: string;
  longGateSpec?: Instrument;
  previousShortQuantity: string;
  confirmedShortQuantity: string;
  /** 触发前就不属于配对的对侧底仓。即使稍后取消手动标记，本事件也无权减掉。 */
  protectedTargetQuantity?: string;
  naturalPair?: true;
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
    liveTargetQuantity: string | null;
    note: string;
    at: number;
  }
  | {
    type: 'halt_manual';
    liveTargetQuantity: string | null;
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
  if ((event.type === 'halt_manual' || event.type === 'reconcile_exhausted') && event.liveTargetQuantity !== null) {
    if (current.triggerSide === 'long') next.lastShortPosition = event.liveTargetQuantity;
    else next.lastLongPosition = event.liveTargetQuantity;
  }
  if (event.type === 'halt_manual') {
    next.status = 'manual_review';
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
    next.reason = `已按第 ${op.tier} 档保护限价 reduceOnly IOC 同步减仓 ${next.reducedQuantity}，本次减仓目标已完成`;
    return next;
  }

  const nonPriceRejection = op.state === 'rejected' && event.reasonCode !== 'price_moved';
  if (nonPriceRejection) {
    next.status = 'manual_review';
    next.reason = `对侧 ${VENUE_NAMES[next.triggerSide === 'long' ? next.shortVenue : next.longVenue]} 拒绝只减仓委托（${event.note ?? '非价格原因'}），剩余 ${next.remainingQuantity} 停在待人工确认`;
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
  triggerSide?: PositionSide;
  previousLongQuantity?: string;
  longProfitable?: boolean;
  longUnrealizedPnl?: string | null;
  longEntryPrice?: string | null;
  longMarkPrice?: string | null;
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
  currentPositions?: () => readonly NativeBoundPositionsSlot[];
  checkConflict?: (symbol: string, venues: readonly Venue[]) => void;
  maxAgeMs?: number;
  futureToleranceMs?: number;
  /** 当识别到外部 ADL 时，暂停同配对自动规则以避免规则并发发单（L205）。 */
  pauseOwnedRule?: (pair: { symbol: string; longVenue: Venue; shortVenue: Venue }, reason: string) => string | null;
}

export interface NativeBoundPositionsSlot {
  readonly startedAt?: number;
  readonly waitingForRefresh?: boolean;
  readonly binding: AccountBinding;
  readonly positions: NativeReadSlot<readonly NativePositionRow[]>;
}
interface BaselineSlot extends NativePair {
  awaitingReflection?: { at: number; side: PositionSide };
  id: string;
  longCredentialVersion: number;
  shortCredentialVersion: number;
  owner: string | null;
  shortAccountKey: string;
  longAccountKey: string;
  rawShortQuantity: string;
  rawLongQuantity: string;
  pairedQuantity: string;
  longContractSize: string;
  shortContractSize: string;
  assetClass: 'crypto' | 'equity';
  longVenueSymbol: string;
  shortVenueSymbol: string;
  longAccountMode: string;
  shortAccountMode: string;
  longUnrealizedPnl: string | null;
  longEntryPrice: string | null;
  longMarkPrice: string | null;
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
  const pendingBaselines = new Map<string, BaselineSlot>();
  let tableReady = false;
  let legacyRecovered = false;
  let advanceCursor = 0;
  let serialQueue: Promise<unknown> = Promise.resolve();
  const pendingNotices = new Set<string>();

  // Read back committed snapshots only. A broken alert sink cannot roll back a
  // reduction or skip reconciliation. Rotate failed entries so newer ones can pass.
  function flushNotice(id: string) {
    pendingNotices.delete(id);
    try {
      const item = readIncident(id);
      if (item) publishAdlNotices(db, fence, item);
    } catch { pendingNotices.add(id); }
  }
  function flushNotices() {
    const count = Math.min(20, pendingNotices.size);
    for (let i = 0; i < count; i++) flushNotice(pendingNotices.values().next().value!);
  }

  function runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = serialQueue.then(work, work).finally(flushNotices);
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
      if (item.notices) pendingNotices.add(item.id);
      const open = unresolvedAttempts(item);
      if (!awaitsLegacyQuery(item)) continue;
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
    nativeAdlRecoveryFinished(db);
    if (failure !== null) throw failure;
  }

  function awaitsLegacyQuery(item: NativeAdlIncident) {
    return (item.status === 'completed' && unresolvedAttempts(item).length > 0)
      || (!legacyRecovered && item.status === 'manual_review' && item.acknowledgedAt === null
        && item.attempts.some(attempt => attempt.state === 'sending'));
  }

  function listOpenIncidents(): NativeAdlIncident[] {
    if (!tableReady) return [];
    return openNativeAdlRows(db).map(({ json }) => {
      const item = JSON.parse(json) as NativeAdlIncident;
      if (awaitsLegacyQuery(item)) {
        item.status = 'awaiting_reconcile';
        item.reason = '历史事件仍有原单待核，等待按原号复查';
      }
      return item;
    }).filter(item => item.status !== 'manual_review' || item.acknowledgedAt === null);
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
    if (incident.acknowledgedAt === null && (incident.status === 'completed' || incident.status === 'manual_review')) {
      incident.notices = { ...incident.notices, outcome: incident.status };
    }
    if (incident.notices) pendingNotices.add(incident.id);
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

  let postAckHandoffStmt: ReturnType<typeof db.prepare> | false | null = null;
  function hasPendingPostAckHandoff(symbol: string, shortKey: string, longKey: string): boolean {
    if (postAckHandoffStmt === null) {
      const jobCols = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
      const opCols = new Set((db.prepare('PRAGMA table_info(operations)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
      postAckHandoffStmt = jobCols.has('id') && jobCols.has('status') && jobCols.has('json')
        && opCols.has('job_id') && opCols.has('leg') && opCols.has('settled') && opCols.has('json')
        ? db.prepare(`SELECT 1 FROM operations o JOIN jobs j ON j.id = o.job_id
            WHERE j.status = 'attention'
              AND (
                NOT json_valid(j.json)
                OR NOT json_valid(o.json)
                OR (
                  json_extract(j.json, '$.market') = 'native'
                  AND json_extract(j.json, '$.acknowledgedAt') IS NOT NULL
                  AND json_extract(o.json, '$.nativeManualAt') IS NULL
                  AND (o.settled = 0 OR json_extract(o.json, '$.nativePositionPending') = 1)
                  AND json_extract(j.json, '$.legs[' || o.leg || '].symbol') = ?
                  AND json_extract(j.json, '$.legs[' || o.leg || '].accountKey') IN (?, ?)
                )
              )
            LIMIT 1`)
        : false;
    }
    try {
      return postAckHandoffStmt !== false && Boolean(postAckHandoffStmt.get(symbol, shortKey, longKey));
    } catch {
      return true;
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
    ) || hasPendingPostAckHandoff(symbol, shortKey, longKey);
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
    receivedAt: number;
    baseQuantity: string;
    rawContracts: string;
    positionMode: 'one-way' | 'hedge';
    instrument: Instrument;
    hasOpenOrders: boolean;
  }

  function readManualQuantity(key: string, venue: Venue, symbol: string, side: PositionSide, rawSymbol?: string): string {
    const symbols = new Set([nativeVenueSymbol(venue, symbol), symbol, rawSymbol]);
    const rows = db.prepare(
      'SELECT venue_symbol, quantity FROM native_manual_positions WHERE account_key = ? AND side = ?',
    ).all(key, side) as { venue_symbol: string; quantity: string }[];
    let total = '0';
    for (const row of rows) {
      if (!symbols.has(row.venue_symbol)) continue;
      if (cmp(row.quantity, '0') < 0) throw new Error('手动底仓保护量无效');
      total = add(total, manualBaseQuantity(venue, row.venue_symbol, row.quantity));
    }
    return total;
  }

  const excess = (a: string, b: string) => cmp(a, b) > 0 ? sub(a, b) : '0';
  const larger = (a: string, b: string) => cmp(a, b) > 0 ? a : b;
  const maxAge = deps.maxAgeMs ?? 10_000;
  const tolerance = deps.futureToleranceMs ?? 1_000;
  const fresh = (at: number | null, ttl = maxAge) => at !== null && at <= now() + tolerance && now() - at <= ttl;
  const sameBinding = (expected: AccountBinding) => {
    const live = boundAccount(expected.venue);
    const connector = byVenue.get(expected.venue);
    return !!live && !!connector && accountKey(live) === accountKey(expected) && live.credentialVersion === expected.credentialVersion
      && live.accountMode === expected.accountMode && connector.available?.() !== false && connector.matchesBinding?.(live) !== false;
  };

  /** 委托方向、目标账户和原号复查都从同一份落盘方向推导。 */
  function reductionRoute(item: NativeAdlIncident) {
    const buy = item.triggerSide === 'long';
    if (item.triggerSide !== undefined && !buy && item.triggerSide !== 'short') throw new Error('ADL 记录缺少有效方向');
    if (buy && item.confirmedLongQuantity == null) throw new Error('ADL 记录缺少已核实多头数量');
    return {
      side: buy ? 'buy' as const : 'sell' as const,
      positionSide: buy ? 'short' as const : 'long' as const,
      venue: buy ? item.shortVenue : item.longVenue,
      key: buy ? item.shortAccountKey : item.longAccountKey,
      mode: buy ? item.shortPositionMode : item.longPositionMode,
      accountMode: buy ? item.shortAccountMode : item.longAccountMode,
      size: buy ? item.shortContractSize : item.longContractSize,
      gateSpec: buy ? item.shortGateSpec : item.longGateSpec,
      venueSymbol: buy ? item.shortVenueSymbol : item.longVenueSymbol,
      sourceVenue: buy ? item.longVenue : item.shortVenue,
      sourceKey: buy ? item.longAccountKey : item.shortAccountKey,
      sourceGateSpec: buy ? item.longGateSpec : item.shortGateSpec,
      sourceMode: buy ? item.longPositionMode : item.shortPositionMode,
      sourceAccountMode: buy ? item.longAccountMode : item.shortAccountMode,
      sourceSize: buy ? item.longContractSize : item.shortContractSize,
      confirmed: buy ? item.confirmedLongQuantity! : item.confirmedShortQuantity,
    };
  }

  function checkFree(pair: NativePair, shortKey: string, longKey: string) {
    deps.checkConflict?.(pair.symbol, [pair.longVenue, pair.shortVenue]);
    const local = hasLocalExecutorActivity(pair.symbol, shortKey, longKey);
    if (local.hasJob || local.hasLock) throw new Error('配对存在在途任务或合约锁');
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
    if (!fresh(snapshot.receivedAt) || !isZero(positionOf(snapshot, symbol, side === 'long' ? 'short' : 'long'))) {
      throw new Error('持仓快照已过期或存在反向仓位');
    }
    return { baseQuantity, rawContracts, positionMode, instrument, hasOpenOrders, receivedAt: snapshot.receivedAt };
  }

  function sameGateSpec(inst: Instrument, saved?: Instrument) {
    return inst.venue !== 'gate' || (cmp(inst.contractSize, '1') === 0 && (!saved
      || (cmp(inst.quantityStep, saved.quantityStep) === 0 && cmp(inst.tickSize, saved.tickSize) === 0)));
  }

  // 收到非终态或回退的终态，只保存可验证的原号和成交下限。未决下限不能用来授权重发。
  function observeReport(op: NativeAdlAttemptRecord, report: OrderReport, size: string): boolean {
    if (op.varOrderIdentity && (!report.varOrderIdentity || report.varOrderIdentity.source !== op.varOrderIdentity.source
      || !sameVarOrder(op.varOrderIdentity, report.varOrderIdentity))) throw new Error('Variational 原号归属冲突');
    const valid = report.terminal && meetsCancelEvidence(op.evidence, report)
      && cmp(mul(report.filledQuantity, size), op.filledQuantity) >= 0
      && (report.status !== 'filled' || cmp(report.filledQuantity, report.quantity) === 0)
      && (report.status !== 'rejected' || isZero(report.filledQuantity));
    op.remoteId = report.remoteId;
    if (report.varOrderIdentity) op.varOrderIdentity = { ...op.varOrderIdentity, ...report.varOrderIdentity };
    if (report.status !== 'acknowledged') {
      if (!op.evidence || cmp(report.filledQuantity, op.evidence.filledQuantity) > 0) op.evidencePrice = report.averagePrice;
      op.evidence = mergeCancelEvidence(op.evidence, report);
    }
    return valid;
  }

  /** 按原客户订单号有界复查未决的只减仓委托，并在最后一次查询后重读现场持仓（L039 / L091）。 */
  async function reconcileIncidentInternal(id: string): Promise<NativeAdlIncident | null> {
    assertWriter();
    const current = readIncident(id);
    if (!current || current.status !== 'awaiting_reconcile') return current;
    const open = unresolvedAttempts(current).reverse();
    const op = open.find(item => item.reconcileChecks < maxReconcileChecks) ?? open[0];
    if (!op) return current;
    // A routine sending checkpoint is not an uncertain result. Announce only
    // when we actually have to query, including a sending record after restart.
    if (!current.reconciliationAnnounced) {
      current.notices = { ...current.notices, reconcile: true };
      current.reconciliationAnnounced = true;
    }
    const target = reductionRoute(current);
    const binding = boundAccount(target.venue);
    const connector = byVenue.get(target.venue);
    if (!binding || accountKey(binding) !== target.key || !connector || (target.accountMode && target.accountMode !== binding.accountMode)) {
      const halted = stepNativeAdlIncident(current, {
        type: 'halt_manual',
        liveTargetQuantity: null,
        note: `${VENUE_NAMES[target.venue]} 绑定账户或连接器已变更，暂停核对并转人工确认`,
        at: now(),
      });
      fence(() => saveIncident(halted));
      return halted;
    }
    const request: OrderRequest = {
      clientOrderId: op.clientOrderId,
      symbol: current.symbol,
      side: target.side,
      positionSide: target.positionSide,
      quantity: op.orderQuantity ?? op.quantity,
      type: 'limit',
      limitPrice: op.limitPrice,
      timeInForce: 'ioc',
      reduceOnly: true,
    };
    let report: OrderReport | null = null;
    let queryError: string | null = null;
    let confirmed = false;
    try {
      if (connector.capabilities.queryByClientOrderId !== false || op.remoteId !== null) {
        const raw = await withTimeout(signal => connector.query(binding, request, {
          signal,
          remoteId: op.remoteId,
          ...(op.varOrderIdentity ? { varOrderIdentity: op.varOrderIdentity, varPersistedFill: {
            filledQuantity: op.evidence?.filledQuantity ?? '0', averagePrice: op.evidencePrice ?? null,
          } } : {}),
          ...(current.assetClass ? { expectedAssetClass: current.assetClass } : {}),
          ...(target.mode ? { positionMode: target.mode } : {}),
          ...(target.venue === 'gate' && target.gateSpec ? { expectedGateSpec: target.gateSpec } : {}),
        }));
        if (raw) {
          report = parseOrderReport(raw, request, op.remoteId);
          confirmed = observeReport(op, report, target.size ?? '1');
          if (report.terminal && !confirmed) queryError = '终态与已观察到的原单成交或时间不符';
        }
      } else {
        queryError = `${VENUE_NAMES[target.venue]} 不支持按自编号查单且无交易所订单号`;
      }
    } catch (error) {
      queryError = error instanceof Error ? error.message.slice(0, 140) : '查单失败';
      if (error instanceof VarTerminalConflict || error instanceof OrderOwnerConflict) {
        const halted = stepNativeAdlIncident(current, {
          type: 'halt_manual', liveTargetQuantity: null, note: '原单归属或终态冲突，停止续发，请人工核对。' + queryError, at: now(),
        });
        fence(() => saveIncident(halted));
        return halted;
      }
    }

    if (report && confirmed) {
      const orderStatus = report.status === 'filled' ? 'filled' : report.status === 'rejected' ? 'rejected' : 'canceled';
      const filledBase = mul(report.filledQuantity, target.size ?? '1');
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

    const queryable = connector.capabilities.queryByClientOrderId !== false || op.remoteId !== null;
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
    if (report) fence(() => saveIncident(current));
    let liveTarget: string | null = null;
    try { liveTarget = (await readLiveLeg(connector, binding, current.symbol, target.positionSide)).baseQuantity; }
    catch { liveTarget = null; }
    const detail = [
      queryError ?? (report ? `委托仍为 ${report.status}` : '多次按原号查无该委托'),
      liveTarget !== null ? `重读 ${VENUE_NAMES[target.venue]} 持仓 ${liveTarget}` : '现场持仓重读失败',
    ].join('；');
    const exhausted = stepNativeAdlIncident(current, {
      type: 'reconcile_exhausted',
      clientOrderId: op.clientOrderId,
      liveTargetQuantity: liveTarget,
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
      const target = reductionRoute(current);
      const binding = boundAccount(target.venue), source = boundAccount(target.sourceVenue);
      const connector = byVenue.get(target.venue), sourceConnector = byVenue.get(target.sourceVenue);
      if (!binding || accountKey(binding) !== target.key || !connector || !source || accountKey(source) !== target.sourceKey || !sourceConnector
        || (target.accountMode && target.accountMode !== binding.accountMode) || (target.sourceAccountMode && target.sourceAccountMode !== source.accountMode)) {
        const halted = stepNativeAdlIncident(current, {
          type: 'halt_manual', liveTargetQuantity: null,
          note: `执行账户不可用或已更换，剩余 ${current.remainingQuantity} 待人工确认`, at: now(),
        });
        fence(() => saveIncident(halted));
        return halted;
      }

      // 每档重读两边。被减腿补回只收紧目标，再次下降不扩大本事件的授权。
      let live: LiveLegSnapshot, origin: LiveLegSnapshot, quote: Quote, manual: string;
      const protectedQuantity = () => readManualQuantity(target.key, target.venue, current.symbol, target.positionSide, target.venueSymbol);
      const checkEvidence = () => {
        assertWriter();
        checkFree(current, current.shortAccountKey, current.longAccountKey);
        checkQuoteFresh(quote, now(), maxAge, tolerance);
        if (connector.quoteCurrent?.(quote) === false || !sameBinding(binding) || !sameBinding(source) || !fresh(live.receivedAt) || !fresh(origin.receivedAt)
          || live.hasOpenOrders || origin.hasOpenOrders || (target.mode && target.mode !== live.positionMode)
          || (target.sourceMode && target.sourceMode !== origin.positionMode)
          || !sameGateSpec(live.instrument, target.gateSpec) || !sameGateSpec(origin.instrument, target.sourceGateSpec)
          || (current.naturalPair && deps.currentPositions && !uniquePair(current, deps.currentPositions(), true))
          || (target.size && cmp(target.size, live.instrument.contractSize) !== 0)
          || (target.sourceSize && cmp(target.sourceSize, origin.instrument.contractSize) !== 0)
          || (origin.instrument.assetClass ?? 'crypto') !== (live.instrument.assetClass ?? 'crypto')
          || (current.assetClass && current.assetClass !== (live.instrument.assetClass ?? 'crypto'))
          || protectedQuantity() !== manual) throw new Error('双腿账户、挂单、手动底仓或合约证据发生变化');
      };
      try {
        const [leg, other, quoteRaw] = await Promise.all([
          readLiveLeg(connector, binding, current.symbol, target.positionSide),
          readLiveLeg(sourceConnector, source, current.symbol, current.triggerSide ?? 'short'),
          withTimeout(signal => connector.quote(current.symbol, { signal, quantity: current.remainingQuantity })),
        ]);
        live = leg;
        origin = other;
        quote = parseQuote(quoteRaw, target.venue, current.symbol);
        manual = protectedQuantity();
        checkEvidence();
      } catch (error) {
        if (error instanceof WriterLostError) throw error;
        const note = error instanceof Error ? error.message.slice(0, 140) : '对侧账户或盘口读取失败';
        const updated: NativeAdlIncident = { ...current, refusalCount: current.refusalCount + 1, updatedAt: now() };
        if (updated.refusalCount >= updated.maxRefusals) {
          const halted = stepNativeAdlIncident(updated, {
            type: 'halt_manual',
            liveTargetQuantity: null,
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

      const { instrument, positionMode } = live;
      const reserve = larger(manual, current.protectedTargetQuantity ?? '0');
      const available = excess(live.baseQuantity, reserve);
      const keep = cmp(target.confirmed, origin.baseQuantity) > 0 ? target.confirmed : origin.baseQuantity;
      const effectiveRemaining = min(current.remainingQuantity, excess(available, keep));
      const evidence = target.positionSide === 'long'
        ? { longPositionMode: positionMode, longContractSize: instrument.contractSize, lastLongPosition: live.baseQuantity,
          ...(target.venue === 'gate' ? { longGateSpec: instrument } : {}) }
        : { shortPositionMode: positionMode, shortContractSize: instrument.contractSize, lastShortPosition: live.baseQuantity,
          ...(target.venue === 'gate' ? { shortGateSpec: instrument } : {}) };
      if (isZero(effectiveRemaining)) {
        const done: NativeAdlIncident = {
          ...current, ...evidence, remainingQuantity: '0', status: 'completed',
          reason: `现场可减仓位 ${available}（总量 ${live.baseQuantity}，保留底仓 ${reserve}）未超过需保留的 ${keep}，无需继续减仓`,
          updatedAt: now(),
        };
        fence(() => saveIncident(done));
        return done;
      }

      const plan = planNativeAdlReduction({
        venue: target.venue, quote, instrument, remainingQuantity: effectiveRemaining, attemptIndex: current.sendAttempts,
        ...(target.positionSide === 'short' ? { positionSide: 'short', liveShortQuantity: available } : { positionSide: 'long', liveLongQuantity: available }),
      });
      if (!plan.ok) {
        const halted = stepNativeAdlIncident(current, {
          type: 'halt_manual',
          liveTargetQuantity: live.baseQuantity,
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
        ...evidence,
        // 现场上限小于剩余量时同步收紧目标。成交后剩余量按目标重算，不收紧就会在快照滞后时按旧目标多减。
        targetReduceQuantity: add(current.reducedQuantity, effectiveRemaining),
        remainingQuantity: effectiveRemaining,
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
        side: plan.side,
        positionSide: plan.positionSide,
        quantity: plan.orderQuantity,
        type: 'limit',
        limitPrice: plan.limitPrice,
        timeInForce: 'ioc',
        reduceOnly: true,
      };

      try {
        const raw = await withTimeout(signal => connector.place(binding, request, {
          signal,
          beforeSend: checkEvidence,
          ackOnly: true,
          positionMode,
          ...(target.venue === 'gate' ? { expectedGateSpec: instrument } : {}),
          ...(instrument.assetClass ? { expectedAssetClass: instrument.assetClass } : {}),
        }));

        const report = parseOrderReport(raw, request);
        if (!observeReport(attemptRecord, report, instrument.contractSize)) {
          const uncertain = stepNativeAdlIncident(preparedIncident, {
            type: 'order_uncertain',
            clientOrderId,
            remoteId: report.remoteId,
            note: `收到待核回报 ${report.status}`,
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
        if (error instanceof WriterLostError) throw error;
        // 已获得交易所原号后，本地落盘失败不能走发送拒绝或查无路径。
        if (attemptRecord.remoteId !== null) throw error;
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
   * 2. 实时重读两所账户持仓核实盈利腿真实被动减仓与对侧未配平敞口（L054）；
   * 3. 暂停同配对自动规则并立即启动三档递进保护限价 `reduceOnly` IOC 同步削减对侧敞口。
   */
  async function evaluateAndGuardInternal(trigger: NativeAdlTriggerInput, sample?: { prev: BaselineSlot; sourceNow: string; observedAt: number }): Promise<{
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
        if (next) settleBaseline(next);
        return { triggered: false, excludedBy: 'incident_active', incident: next };
      }
      return { triggered: false, excludedBy: 'incident_active', incident: existing };
    }

    const pKey = pairKeyOf(trigger.symbol, trigger.longVenue, trigger.shortVenue);
    const cached = baselines.get(pKey);
    const baseSlot = cached?.shortAccountKey === shortKey && cached.longAccountKey === longKey ? cached : undefined;
    if (sample && (sample.prev !== baseSlot || !fresh(sample.prev.observedAt, portfolioTtl) || !fresh(sample.observedAt, portfolioTtl))) return { triggered: false, excludedBy: 'missing_account', incident: null };
    const fromLong = trigger.triggerSide === 'long';
    const previousShortQuantity = trigger.previousShortQuantity ?? baseSlot?.rawShortQuantity ?? '0';
    const previousLongQuantity = trigger.previousLongQuantity ?? baseSlot?.rawLongQuantity ?? '0';
    const local = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
    if (local.hasJob || local.hasLock) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }

    let shortLeg: LiveLegSnapshot, longLeg: LiveLegSnapshot;
    let manual: string;
    try {
      [shortLeg, longLeg] = await Promise.all([
        readLiveLeg(shortConnector, shortBinding, trigger.symbol, 'short'),
        readLiveLeg(longConnector, longBinding, trigger.symbol, 'long'),
      ]);
      if (!sameBinding(shortBinding) || !sameBinding(longBinding) || !fresh(shortLeg.receivedAt) || !fresh(longLeg.receivedAt)
        || (longLeg.instrument.assetClass ?? 'crypto') !== (shortLeg.instrument.assetClass ?? 'crypto')
        || (baseSlot && (baseSlot.assetClass !== (longLeg.instrument.assetClass ?? 'crypto')
          || !matchesNativePositionSize(longLeg.instrument, baseSlot.longContractSize) || !matchesNativePositionSize(shortLeg.instrument, baseSlot.shortContractSize)
          || longBinding.accountMode !== baseSlot.longAccountMode || shortBinding.accountMode !== baseSlot.shortAccountMode))) {
        return { triggered: false, excludedBy: 'read_failed', incident: null };
      }
      manual = fromLong
        ? readManualQuantity(shortKey, trigger.shortVenue, trigger.symbol, 'short', baseSlot?.shortVenueSymbol)
        : readManualQuantity(longKey, trigger.longVenue, trigger.symbol, 'long', baseSlot?.longVenueSymbol);
      if (sample) {
        const owners = [...readActiveRulePairOwners().values()].flat().filter(rule => sameNativePair(rule, trigger));
        if (sample.prev.owner ? owners.length !== 1 || owners[0]?.id !== sample.prev.owner
          || owners[0].longAccountKey !== longKey || owners[0].shortAccountKey !== shortKey
          : owners.length || (deps.currentPositions && !uniquePair(trigger, deps.currentPositions(), true))) {
          return { triggered: false, excludedBy: 'read_failed', incident: null };
        }
      }
      deps.checkConflict?.(trigger.symbol, [trigger.longVenue, trigger.shortVenue]);
    } catch {
      return { triggered: false, excludedBy: 'read_failed', incident: null };
    }
    // 现场变化、同腿活动单或核仓期间本机任务刚结清时不接管。
    if (sample && (sample.prev !== baselines.get(pKey) || !fresh(sample.prev.observedAt, portfolioTtl) || !fresh(sample.observedAt, portfolioTtl))) {
      return { triggered: false, excludedBy: 'read_failed', incident: null };
    }
    if (shortLeg.hasOpenOrders || longLeg.hasOpenOrders
      || (baseSlot && hasLocalSettledJobSince(trigger.symbol, shortKey, longKey, baseSlot.observedAt))) {
      return { triggered: false, excludedBy: 'local_inflight', incident: null };
    }
    const recheck = hasLocalExecutorActivity(trigger.symbol, shortKey, longKey, trigger.eventClientOrderId, trigger.eventRemoteId);
    const liveShortQuantity = shortLeg.baseQuantity, liveLongQuantity = longLeg.baseQuantity;
    const protectedTargetQuantity = baseSlot
      ? larger(manual, excess(fromLong ? baseSlot.rawShortQuantity : baseSlot.rawLongQuantity, baseSlot.pairedQuantity)) : manual;
    const classified = classifyExternalAdlEvent({
      ...trigger, previousShortQuantity, previousLongQuantity,
      liveShortQuantity: fromLong ? excess(liveShortQuantity, protectedTargetQuantity) : liveShortQuantity,
      liveLongQuantity: fromLong ? liveLongQuantity : excess(liveLongQuantity, protectedTargetQuantity),
      hasLocalInFlightJob: recheck.hasJob, hasLocalSymbolLock: recheck.hasLock,
      knownLocalClientOrderIds: recheck.knownClientIds, knownLocalRemoteIds: recheck.knownRemoteIds,
    });

    if (!classified.isExternalAdl) {
      return { triggered: false, excludedBy: classified.excludedBy, incident: null };
    }

    const createdAt = now();
    const id = randomUUID();
    const sourceLabel = fromLong ? `${VENUE_NAMES[trigger.longVenue]} 多腿` : `${VENUE_NAMES[trigger.shortVenue]} 空腿`;
    const targetLabel = fromLong ? `${VENUE_NAMES[trigger.shortVenue]} 买回空仓` : `${VENUE_NAMES[trigger.longVenue]} 卖出多仓`;
    const pauseNote = `检测到 ${sourceLabel} 疑似外部 ADL 被动减仓 ${classified.confirmedDropQuantity}，暂停自动规则并启动 ${targetLabel}`;
    const incident = fence(() => {
      const pausedRuleId = deps.pauseOwnedRule?.({
        symbol: trigger.symbol,
        longVenue: trigger.longVenue,
        shortVenue: trigger.shortVenue,
      }, pauseNote) ?? null;
      const record: NativeAdlIncident = {
        id,
        notices: { start: classified.targetReduceQuantity },
        pairKey: pKey,
        symbol: trigger.symbol,
        shortVenue: trigger.shortVenue,
        shortAccountKey: shortKey,
        shortAccountMasked: maskAccountId(shortBinding.accountId),
        longVenue: trigger.longVenue,
        longAccountKey: longKey,
        longAccountMasked: maskAccountId(longBinding.accountId),
        triggerSide: fromLong ? 'long' : 'short',
        previousLongQuantity, confirmedLongQuantity: liveLongQuantity,
        shortPositionMode: shortLeg.positionMode, shortContractSize: shortLeg.instrument.contractSize,
        longAccountMode: longBinding.accountMode, shortAccountMode: shortBinding.accountMode,
        longVenueSymbol: baseSlot?.longVenueSymbol, shortVenueSymbol: baseSlot?.shortVenueSymbol,
        assetClass: longLeg.instrument.assetClass ?? 'crypto',
        ...(trigger.shortVenue === 'gate' ? { shortGateSpec: shortLeg.instrument } : {}),
        longPositionMode: longLeg.positionMode,
        longContractSize: longLeg.instrument.contractSize,
        ...(trigger.longVenue === 'gate' ? { longGateSpec: longLeg.instrument } : {}),
        previousShortQuantity,
        confirmedShortQuantity: liveShortQuantity,
        protectedTargetQuantity,
        ...(sample?.prev.owner === null ? { naturalPair: true } : {}),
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
        lastShortPosition: liveShortQuantity,
        reason: `已核实 ${sourceLabel} 减仓 ${classified.confirmedDropQuantity}，按保护限价只减，${targetLabel}`,
        acknowledgedAt: null,
        createdAt,
        updatedAt: createdAt,
      };
      saveIncident(record);
      return record;
    });
    baselines.delete(pKey);
    if (sample) {
      // 二读可能又少了一笔。只消耗首次观察到的下降，额外缺口留到下一份新鲜快照独立核实。
      pendingBaselines.set(incident.id, {
        ...sample.prev, id: randomUUID(), observedAt: sample.observedAt,
        rawLongQuantity: fromLong ? larger(sample.sourceNow, liveLongQuantity) : liveLongQuantity,
        rawShortQuantity: fromLong ? liveShortQuantity : larger(sample.sourceNow, liveShortQuantity),
        longUnrealizedPnl: trigger.longUnrealizedPnl ?? null, longEntryPrice: trigger.longEntryPrice ?? null,
        longMarkPrice: trigger.longMarkPrice ?? null, shortUnrealizedPnl: trigger.shortUnrealizedPnl ?? null,
        shortEntryPrice: trigger.shortEntryPrice ?? null, shortMarkPrice: trigger.shortMarkPrice ?? null,
      });
    }
    flushNotice(incident.id);
    const settled = await driveReduction(incident.id);
    if (settled) settleBaseline(settled);
    return { triggered: true, incident: settled ?? incident };
  }

  function settleBaseline(item: NativeAdlIncident) {
    const slot = pendingBaselines.get(item.id);
    if (!slot || item.status === 'awaiting_reconcile' || item.status === 'reducing') return;
    pendingBaselines.delete(item.id);
    if (item.status !== 'completed' || !fresh(slot.observedAt, portfolioTtl)) return;
    const fromLong = item.triggerSide === 'long';
    // 扣掉本事件已核实的只减成交，防下一轮把它当成反向 ADL。
    const rawLongQuantity = fromLong ? slot.rawLongQuantity : excess(slot.rawLongQuantity, item.reducedQuantity);
    const rawShortQuantity = fromLong ? excess(slot.rawShortQuantity, item.reducedQuantity) : slot.rawShortQuantity;
    const targetLeft = excess(fromLong ? rawShortQuantity : rawLongQuantity, item.protectedTargetQuantity ?? '0');
    const pairedQuantity = min(slot.pairedQuantity, min(fromLong ? rawLongQuantity : rawShortQuantity, targetLeft));
    if (!isZero(pairedQuantity)) baselines.set(item.pairKey, {
      ...slot, rawLongQuantity, rawShortQuantity, pairedQuantity,
      awaitingReflection: isZero(item.reducedQuantity) ? undefined : { at: now(), side: fromLong ? 'short' : 'long' },
    });
  }

  /**
   * 接入 `nativePortfolio` 周期持仓巡检：
   * - 推进所有 `awaiting_reconcile` 未决原单的有界复查；
   * - 当双所账户完整读取且无本地在途任务时，记录已配对双腿基线；
   * - 扣除本机已结清平仓任务与多腿同步减少量（严防双腿同步平仓后误减手动底仓！），仅对单边盈利腿减仓二次重读现场（L054）并触发同步只减仓。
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
        if (item?.notices) pendingNotices.add(id);
        const updated = item?.status === 'awaiting_reconcile' ? await reconcileIncidentInternal(id)
          : item?.status === 'reducing' ? await driveReduction(id) : item;
        if (updated) settleBaseline(updated);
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
    id: string;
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
        if (typeof row.json !== 'string') throw new Error('规则记录缺失');
        const parsed = JSON.parse(row.json) as {
          id?: string;
          ticket?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown; firstLegMaker?: unknown; makerLeadSide?: unknown };
          principals?: readonly { accountKey?: unknown }[];
        };
        const t = parsed.ticket;
        if (!t || typeof t.symbol !== 'string' || typeof t.longVenue !== 'string' || typeof t.shortVenue !== 'string') throw new Error('规则配对缺失');
        // 分时开仓尚未成交时 held=0，已有配对底仓仍在该规则的 offset 中。
        if (!Array.isArray(parsed.principals) || parsed.principals.length !== 2) throw new Error('规则账户缺失');
        const p0 = typeof parsed.principals[0]?.accountKey === 'string' ? parsed.principals[0].accountKey : '';
        const p1 = typeof parsed.principals[1]?.accountKey === 'string' ? parsed.principals[1].accountKey : '';
        if (!p0 || !p1) throw new Error('规则账户缺失');
        const longVenue = t.longVenue as Venue;
        const shortVenue = t.shortVenue as Venue;
        const longAccountKey = p0.startsWith(`${longVenue}:`) ? p0 : (p1.startsWith(`${longVenue}:`) ? p1 : '');
        const shortAccountKey = p1.startsWith(`${shortVenue}:`) ? p1 : (p0.startsWith(`${shortVenue}:`) ? p0 : '');
        if (!longAccountKey || !shortAccountKey) throw new Error('规则账户与配对不符');
        const pKey = pairKeyOf(t.symbol, longVenue, shortVenue);
        const bucket = map.get(pKey) ?? [];
        bucket.push({ id: parsed.id ?? pKey, pairKey: pKey, symbol: t.symbol, longVenue, shortVenue, longAccountKey, shortAccountKey });
        map.set(pKey, bucket);
      }
    } catch {
      throw new Error('无法核实活动规则持仓归属，暂停建立 ADL 基线');
    }
    return map;
  }

  type ObservedLeg = { binding: AccountBinding; row: NativePositionRow };
  const portfolioTtl = 2 * NATIVE_PORTFOLIO_READ_MS + callTimeoutMs;
  const unreadable = ({ positions }: NativeBoundPositionsSlot) =>
    positions.data === null || positions.error !== null || !fresh(positions.receivedAt, portfolioTtl);
  function portfolioReady(bound: readonly NativeBoundPositionsSlot[] = deps.currentPositions?.() ?? []) {
    return bound.length > 0 && !bound.some(unreadable);
  }

  function portfolioWaitReason(bound: readonly NativeBoundPositionsSlot[]) {
    if (!bound.length) return '尚未取得已绑定账户的持仓。';
    const slot = bound.find(unreadable);
    if (!slot) return;
    if (slot.waitingForRefresh) return '正在等待所有账户完成一轮持仓刷新，暂不能用表中数量核仓。';
    const venue = VENUE_NAMES[slot.binding.venue];
    if (slot.positions.error !== null) return `${venue} 持仓读取失败，需等所有账户读取成功后再核仓。`;
    if (slot.positions.data === null || slot.positions.receivedAt === null) return `尚未读到 ${venue} 的持仓，需等所有账户同步。`;
    return `${venue} 持仓已过期或读取时间异常，需等该账户更新。`;
  }

  function uniquePair(pair: NativePair, bound = deps.currentPositions?.() ?? [], allowMissing = false) {
    if (!portfolioReady(bound)) return false;
    const seen = new Set<Venue>();
    for (const { binding, positions } of bound) {
      for (const row of positions.data!) {
        if (row.symbol !== pair.symbol || cmp(row.quantity, '0') <= 0) continue;
        if (seen.has(binding.venue) || binding.venue !== pair[`${row.side}Venue`] || !eligible({ binding, row })) return false;
        seen.add(binding.venue);
      }
    }
    return allowMissing || seen.size === 2;
  }

  function eligible({ binding, row }: ObservedLeg) {
    return row.tradableNative && (row.assetClass === 'crypto' || row.assetClass === 'equity' || row.assetClass === undefined)
      && !(binding.venue === 'okx' && row.marginMode && row.marginMode !== binding.accountMode)
      && sameBinding(binding);
  }

  function matchesBaseline(prev: BaselineSlot, leg: ObservedLeg, side: PositionSide) {
    const { row, binding } = leg;
    return eligible(leg) && (row.assetClass ?? 'crypto') === prev.assetClass && row.side === side
      && accountKey(binding) === prev[`${side}AccountKey`] && binding.accountMode === prev[`${side}AccountMode`]
      && binding.credentialVersion === prev[`${side}CredentialVersion`]
      && (row.venueSymbol ?? row.symbol) === prev[`${side}VenueSymbol`] && cmp(row.contractSize, prev[`${side}ContractSize`]) === 0;
  }

  // 仅解释本轮没有建立基线的原因。只读展示须匹配原来的两份快照，不让旧提示跟到下一轮。
  const skipped = new Map<string, {
    long: NativeBoundPositionsSlot['positions']; short: NativeBoundPositionsSlot['positions']; reason: string;
  }>();
  const ambiguous = '同一合约有多笔持仓，无法唯一确认哪一多一空属于这组配对。';
  const occupied = (hasJob: boolean) => hasJob ? '该合约有未结束的交易任务，需等任务结清后重新核仓。'
    : '该合约仍被执行器锁定，需等锁释放后重新核仓。';

  async function inspectBaselines(bound: readonly NativeBoundPositionsSlot[]): Promise<void> {
    skipped.clear();
    if (!portfolioReady(bound)) return;
    let owners: ReturnType<typeof readActiveRulePairOwners>;
    try { owners = readActiveRulePairOwners(); }
    catch (error) { baselines.clear(); throw error; }
    const bySymbol = new Map<string, ObservedLeg[]>();
    for (const { binding, positions } of bound) {
      for (const row of positions.data!) {
        if (!isNativeSymbol(row.symbol) || cmp(row.quantity, '0') <= 0) continue;
        const rows = bySymbol.get(row.symbol) ?? [];
        rows.push({ binding, row });
        bySymbol.set(row.symbol, rows);
      }
    }

    // 只允许明确绑定的规则或唯一的一多一空。每轮重新检查，旧基线不能跨换绑或拆腿使用。
    const candidates = new Map<string, NativePair>(baselines);
    for (const [key, group] of owners) if (group.length === 1) candidates.set(key, group[0]!);
    for (const [symbol, rows] of bySymbol) {
      const long = rows.find(l => l.row.side === 'long'), short = rows.find(l => l.row.side === 'short');
      if (rows.length !== 2 || !long || !short || long.binding.venue === short.binding.venue) continue;
      const longVenue = long.binding.venue, shortVenue = short.binding.venue;
      if (!nativePairSupported(symbol, longVenue, shortVenue)) continue;
      candidates.set(pairKeyOf(symbol, longVenue, shortVenue), { symbol, longVenue, shortVenue });
    }
    const open = listOpenIncidents();
    for (const [key, pair] of candidates) {
      const { symbol, longVenue, shortVenue } = pair;
      const group = owners.get(key) ?? [], owner = group[0];
      const prev = baselines.get(key);
      const longSlot = bound.find(s => s.binding.venue === longVenue);
      const shortSlot = bound.find(s => s.binding.venue === shortVenue);
      if (!longSlot || !shortSlot) {
        if (!owner || owner.id !== prev?.owner) baselines.delete(key);
        continue;
      }
      const long = longSlot.binding, short = shortSlot.binding;
      const longKey = accountKey(long), shortKey = accountKey(short);
      const rows = bySymbol.get(symbol) ?? [];
      const relevant = rows.filter(leg => leg.binding.venue === longVenue || leg.binding.venue === shortVenue);
      const l = relevant.find(leg => leg.binding.venue === longVenue && leg.row.side === 'long');
      const r = relevant.find(leg => leg.binding.venue === shortVenue && leg.row.side === 'short');
      const skip = (reason: string) => {
        skipped.set(key, { long: longSlot.positions, short: shortSlot.positions, reason });
        baselines.delete(key);
      };
      if (group.length > 1 || [...owners.values()].some(list => list.some(rule => rule !== owner && sameNativePair(rule, pair)))
        || (owner && (owner.longAccountKey !== longKey || owner.shortAccountKey !== shortKey))) {
        skip('自动规则的配对或账户归属有冲突，无法确认双腿持仓。');
        continue;
      }
      if (!owner && rows.length !== relevant.length) { skip(ambiguous); continue; }
      const invalid = relevant.find(leg => (leg !== l && leg !== r) || !eligible(leg));
      if (invalid) {
        const { binding, row } = invalid;
        skip(invalid !== l && invalid !== r ? ambiguous
          : binding.venue === 'okx' && row.marginMode && row.marginMode !== binding.accountMode
            ? 'OKX 持仓保证金模式与账户配置不一致。'
            : `${VENUE_NAMES[binding.venue]} 的合约或账户绑定未通过核对。`);
        continue;
      }
      if (!sameBinding(long) || !sameBinding(short)) {
        skip('双腿账户绑定或连接状态未通过核对。');
        continue;
      }
      // 人工确认后会复用本轮持仓。未决状态只依据 describePairs 当时的事件列表。
      if (open.some(item => sameNativePair(item, pair))) { baselines.delete(key); continue; }
      if (l && r && (l.row.assetClass ?? 'crypto') !== (r.row.assetClass ?? 'crypto')) {
        skip('多空两腿的资产类别不一致。');
        continue;
      }
      const local = hasLocalExecutorActivity(symbol, shortKey, longKey);
      if (local.hasJob || local.hasLock) { skip(occupied(local.hasJob)); continue; }
      const observedAt = Math.min(longSlot.positions.receivedAt!, shortSlot.positions.receivedAt!, now());
      const continuous = prev && fresh(prev.observedAt, portfolioTtl) && prev.owner === (owner?.id ?? null)
        && prev.shortAccountKey === shortKey && prev.longAccountKey === longKey
        && prev.shortAccountMode === short.accountMode && prev.longAccountMode === long.accountMode
        && prev.shortCredentialVersion === short.credentialVersion && prev.longCredentialVersion === long.credentialVersion
        && (!l || matchesBaseline(prev, l, 'long')) && (!r || matchesBaseline(prev, r, 'short'))
        && !hasLocalSettledJobSince(symbol, shortKey, longKey, prev.observedAt);
      if (prev && observedAt < prev.observedAt) continue;
      const rawLong = l?.row.quantity ?? '0', rawShort = r?.row.quantity ?? '0';
      // 查单可能晚于本轮读仓。缓存复用或目标所尚未反映成交时保留合成基线，防止把本机成交误算为同步下降。
      if (continuous && prev.awaitingReflection) {
        const { at, side } = prev.awaitingReflection;
        const startedAt = Math.min(longSlot.startedAt ?? observedAt, shortSlot.startedAt ?? observedAt, observedAt);
        if (startedAt <= at || (side === 'short' ? cmp(rawShort, prev.rawShortQuantity) : cmp(rawLong, prev.rawLongQuantity)) > 0) continue;
      }
      const manualLong = readManualQuantity(longKey, longVenue, symbol, 'long', l?.row.venueSymbol ?? prev?.longVenueSymbol);
      const manualShort = readManualQuantity(shortKey, shortVenue, symbol, 'short', r?.row.venueSymbol ?? prev?.shortVenueSymbol);
      const availableLong = excess(rawLong, manualLong), availableShort = excess(rawShort, manualShort);
      if (prev && continuous) {
        // 下降量只比较原始持仓。手动标记的增删不是成交，保护量只用于收紧可减上限。
        const longDrop = excess(prev.rawLongQuantity, rawLong), shortDrop = excess(prev.rawShortQuantity, rawShort);
        const fromLong = cmp(longDrop, shortDrop) > 0;
        const unilateral = fromLong ? excess(longDrop, shortDrop) : excess(shortDrop, longDrop);
        const protectedPair = min(excess(prev.rawLongQuantity, manualLong), excess(prev.rawShortQuantity, manualShort));
        const sourceNow = fromLong ? rawLong : rawShort;
        const targetNow = fromLong ? availableShort : availableLong;
        const cap = min(unilateral, min(excess(min(prev.pairedQuantity, protectedPair), sourceNow), excess(targetNow, sourceNow)));
        if (!isZero(cap)) {
          const result = await evaluateAndGuardInternal({
            symbol, longVenue, shortVenue, triggerSide: fromLong ? 'long' : 'short', eventQuantity: cap,
            // 同一条持仓记录整体提供盈利证据。仅整腿消失时允许使用上次仍有效的完整记录。
            longUnrealizedPnl: l ? l.row.unrealizedPnl : prev.longUnrealizedPnl,
            longEntryPrice: l ? l.row.entryPrice : prev.longEntryPrice, longMarkPrice: l ? l.row.markPrice : prev.longMarkPrice,
            shortUnrealizedPnl: r ? r.row.unrealizedPnl : prev.shortUnrealizedPnl,
            shortEntryPrice: r ? r.row.entryPrice : prev.shortEntryPrice, shortMarkPrice: r ? r.row.markPrice : prev.shortMarkPrice,
          }, { prev, sourceNow, observedAt });
          if (result.triggered || result.excludedBy !== 'not_profitable_or_tagged') continue;
        }
      }
      const pairedQuantity = min(availableLong, availableShort);
      if (!l || !r || isZero(pairedQuantity)) {
        skip(!l || !r ? '未同时读到这组配对的多仓和空仓。' : '扣除手动保留的仓位后，没有可供监控的配对数量。');
        continue;
      }
      const unchanged = continuous && prev.rawLongQuantity === rawLong && prev.rawShortQuantity === rawShort;
      baselines.set(key, {
        id: unchanged ? prev.id : randomUUID(), owner: owner?.id ?? null,
        symbol, longVenue, shortVenue, assetClass: l.row.assetClass === 'equity' ? 'equity' : 'crypto',
        longAccountKey: longKey, shortAccountKey: shortKey, longAccountMode: long.accountMode, shortAccountMode: short.accountMode,
        longCredentialVersion: long.credentialVersion, shortCredentialVersion: short.credentialVersion,
        longVenueSymbol: l.row.venueSymbol ?? symbol, shortVenueSymbol: r.row.venueSymbol ?? symbol,
        longContractSize: l.row.contractSize, shortContractSize: r.row.contractSize,
        rawLongQuantity: rawLong, rawShortQuantity: rawShort, pairedQuantity, observedAt,
        longUnrealizedPnl: l.row.unrealizedPnl, longEntryPrice: l.row.entryPrice, longMarkPrice: l.row.markPrice,
        shortUnrealizedPnl: r.row.unrealizedPnl, shortEntryPrice: r.row.entryPrice, shortMarkPrice: r.row.markPrice,
      });
    }
  }

  function missingBaselineReason(pair: NativeSpreadPositionPair, bound: readonly NativeBoundPositionsSlot[], key: string) {
    const last = skipped.get(key);
    if (last && bound.some(s => s.binding.venue === pair.longVenue && s.positions === last.long)
      && bound.some(s => s.binding.venue === pair.shortVenue && s.positions === last.short)) return `上次核仓时，${last.reason}`;
    // 同币多腿首次出现就不会成为自然配对候选，表格仍可按数量拆成多行。
    if (!pair.ruleId && bound.reduce((count, slot) => count + (slot.positions.data?.filter(
      row => row.symbol === pair.symbol && cmp(row.quantity, '0') > 0).length ?? 0), 0) > 2) return ambiguous;
    return '尚未建立这组配对的持仓基准，需等下一轮核对多空两腿。';
  }

  function baselineIssue(pair: NativeSpreadPositionPair, prev: BaselineSlot, bound: readonly NativeBoundPositionsSlot[]) {
    // 配对键不含账户。先核对两腿身份，再解释上一轮成交与仓量变化。
    const slots = {
      long: bound.find(item => item.binding.venue === pair.long.venue),
      short: bound.find(item => item.binding.venue === pair.short.venue),
    };
    for (const side of ['long', 'short'] as const) {
      const slot = slots[side];
      const name = VENUE_NAMES[pair[side].venue];
      if (!slot) return `未找到 ${name} 的绑定账户。`;
      if (accountKey(slot.binding) !== prev[`${side}AccountKey`] || slot.binding.accountMode !== prev[`${side}AccountMode`]
        || slot.binding.credentialVersion !== prev[`${side}CredentialVersion`]) {
        return `${name} 账户绑定或模式已变化，需重新核仓。`;
      }
    }
    if (!fresh(prev.observedAt, portfolioTtl)) return '上次核实的双腿持仓已过期，需重新核仓。';
    if (pair.assetClass !== prev.assetClass) return '配对的资产类别已变化，需重新核仓。';
    if (pair.ruleId !== prev.owner) return '配对所属的自动规则已变化，需重新确认持仓归属。';
    if (pair.long.venueSymbol !== prev.longVenueSymbol || pair.short.venueSymbol !== prev.shortVenueSymbol) {
      return '交易所合约与上次核仓时不一致，需重新确认配对。';
    }
    if (prev.awaitingReflection) {
      const side = prev.awaitingReflection.side;
      return `只减仓已成交，需等双腿持仓更新并确认 ${VENUE_NAMES[pair[side].venue]} ${side === 'long' ? '多' : '空'}仓已减少。`;
    }
    if (cmp(pair.long.totalQuantity, prev.rawLongQuantity) !== 0) return `${VENUE_NAMES[pair.longVenue]} 多仓数量已变化，需重新核仓。`;
    if (cmp(pair.short.totalQuantity, prev.rawShortQuantity) !== 0) return `${VENUE_NAMES[pair.shortVenue]} 空仓数量已变化，需重新核仓。`;
    for (const slot of [slots.long!, slots.short!]) {
      const name = VENUE_NAMES[slot.binding.venue];
      if (slot.positions.receivedAt === null || slot.positions.receivedAt < prev.observedAt) return `${name} 持仓早于上次核仓，需等新数据。`;
      if (!sameBinding(slot.binding)) return `${name} 账户绑定或连接状态未通过核对。`;
    }
    if (!prev.owner && !uniquePair(pair, bound)) return '当前持仓未通过唯一配对核对，需确认同合约的多空仓位及账户。';
    const local = hasLocalExecutorActivity(pair.symbol, prev.shortAccountKey, prev.longAccountKey);
    if (local.hasJob || local.hasLock) return occupied(local.hasJob);
  }

  /** 单次读取共用一份未决列表。表可读并不代表每组都有双向监控基线。 */
  function describePairs(bound: readonly NativeBoundPositionsSlot[], pairs: NativeSpreadPositionPair[]) {
    const pending = listOpenIncidents();
    const portfolioIssue = portfolioWaitReason(bound);
    for (const pair of pairs) {
      delete pair.adlWaitReason;
      if (pending.some(item => sameNativePair(item, pair))) { pair.adlStatus = 'pending'; continue; }
      if (!tableReady || !pair.tradableNative) { pair.adlStatus = 'unavailable'; continue; }
      pair.adlStatus = 'waiting';
      const key = pairKeyOf(pair.symbol, pair.longVenue, pair.shortVenue);
      const prev = baselines.get(key);
      if (portfolioIssue !== undefined || !prev) {
        pair.adlWaitReason = portfolioIssue ?? missingBaselineReason(pair, bound, key);
        continue;
      }
      const issue = baselineIssue(pair, prev, bound);
      if (issue !== undefined) { pair.adlWaitReason = issue; continue; }
      pair.adlStatus = 'monitoring';
      if (!prev.owner && pair.canCloseManually && cmp(prev.rawLongQuantity, prev.rawShortQuantity) === 0
        && cmp(prev.pairedQuantity, pair.matchedQuantity) === 0 && cmp(prev.rawLongQuantity, pair.matchedQuantity) === 0) {
        pair.increaseBaselineId = prev.id;
      }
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
    if (current!.status === 'reducing' || current!.status === 'awaiting_reconcile' || awaitsLegacyQuery(current!)) {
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
    const incidents = [...open.slice(0, 100), ...recent.filter(item => !openIds.has(item.id))].map(({ shortAccountKey: _sk, longAccountKey: _lk,
      notices: _notices, reconciliationAnnounced: _announced, ...publicRow }) => ({
      ...publicRow, attempts: publicRow.attempts.map(({ varOrderIdentity: _id, evidence: _e, evidencePrice: _p, ...op }) => op),
    }));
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
    reconcileIncident: (id: string) => runExclusive(async () => {
      const next = await reconcileIncidentInternal(id);
      if (next) settleBaseline(next);
      return next;
    }),
    describePairs, uniquePair, portfolioReady, get enabled() { return tableReady; },
    noteLocalJobSettled,
    acknowledge,
    guardPair,
    view,
  };
}
