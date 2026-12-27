// Inventory-Skewed Double-Maker（库存偏置双边被动挂单）状态机与双道反马丁硬帽风控（策略 4B，R3）：
// - 双侧（Hyperliquid Alo + Lighter Post-Only）同时按目标边际与净库存偏置挂被动单；
// - 任一腿先成交后不立即吃高价 Taker，而是将对侧挂单保留价按净库存偏置内移（skewBps = clamp(baseSkew + k * |netInvRatio|, minSkew, maxSkew)）等待被动配平；
// - 未配平敞口持续超过 maxUnhedgedSec（默认 15s）或逆向偏离触及 stopLossBps 时，先撤对侧在簿挂单并按原号确认终态（L212 防重复对冲），再降级派发有界保护限价 IOC 兜底配平；
// - 发单前先同步落盘意图与进度（L095/L212），撤单查无或发单异常保持 pending_reconcile 原号复查，过期判定要求最后一次查单后现读新鲜账户核验无痕（L039/L091）；
// - 强制执行两道反马丁硬帽：① 单币（实仓 + 挂单）占账户净值 <= 2%..5%（默认 3%）；② 全户（|Live Gross Position USD| + ∑ Resting Open Orders Notional USD）/ Equity <= 1.25x（仅放行 reduceOnly 平仓/减险配平单，L084）。
import { createHash } from 'node:crypto';

import { IDENTITY_MAX_GAP_BPS, isHyperliquidVenue, pairUnitProblem, type MarketSpec } from './model.ts';
import { hyperliquidTickAt, roundEntropyPostOnlyPrice } from './maker-signal.ts';
import { rememberOrderEvidence } from './live-recovery.ts';
import { roundHyperliquidPrice } from './plan.ts';
import {
  LIGHTER_POST_ONLY_EXPIRY_MS,
  ORDER_EXPIRY_MS,
  scrub,
  type AloPlaceOutcome,
  type CancelOutcome,
  type OrderOutcome,
  type OrderStatusInspect,
  type ResolveOutcome,
  type UnconfirmedOrder,
  type VenueOrder,
  type VenueTrader,
} from './orders.ts';

export const SINGLE_COIN_CAP_MIN_RATIO = 0.02;
export const SINGLE_COIN_CAP_MAX_RATIO = 0.05;
export const SINGLE_COIN_CAP_DEFAULT_RATIO = 0.03;
export const MAX_POTENTIAL_LEVERAGE_HARD_CEILING = 1.25;
/** Double-Maker 独占 48-bit clientId 号段 [2^47 + 2^46, 2^48 - 2]，与 live/scalp/order-bench/maker-engine 严格物理隔离。 */
export const DOUBLE_MAKER_CLIENT_ID_MIN = 0xc000_0000_0000;
export const DOUBLE_MAKER_CLIENT_ID_MAX = 0xffff_ffff_fffe;

export class DoubleMakerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DoubleMakerConfigError';
  }
}

export interface DoubleMakerConfig {
  /** 是否允许宿主周期循环自动驱动已登记配对（默认 false）。 */
  enabled?: boolean;
  /** 双边被动挂单锁定的最低净边际（基点，扣除双腿 Maker 费后）。 */
  minEdgeBps: number;
  /** 单次双边被动切片名义金额（美元）。 */
  clipNotionalUsd: number;
  /** 单腿先成交后对侧保留价内移基础偏置（基点）。 */
  baseSkewBps: number;
  /** 保留价随 |netInvRatio| 线性放大的斜率系数 k（基点）。 */
  skewSlopeBps: number;
  /** 有未配平库存时的最小保留价内移偏置（基点）。 */
  minSkewBps: number;
  /** 保留价内移最大偏置上限（基点）。 */
  maxSkewBps: number;
  /** 在簿被动单触发撤单改价的最小价格偏离（基点）。 */
  requoteDriftBps: number;
  /** 未配平敞口允许被动等待的最长秒数（默认 15s，超时自动降级有界 IOC）。 */
  maxUnhedgedSec: number;
  /** 未配平敞口逆向行情止损偏离（基点，触及立即降级有界 IOC）。 */
  stopLossBps: number;
  /** 降级 IOC 兜底配平单的最大滑点保护界限（基点）。 */
  iocSlippageBps: number;
  /** 降级 IOC 未满成时的最大尝试次数（耗尽转 attention 人工核对）。 */
  maxIocAttempts: number;
  /** 减险/配平单连续本地未发出（notSent）的独立上限（L084，达到后转 attention）。 */
  maxReduceLocalRejects: number;
  /** 开仓盘口新鲜度上限（毫秒）。 */
  maxQuoteAgeMs: number;
  /** 未知单 / 撤单查无待核状态最小复查间隔（毫秒）。 */
  reconcileIntervalMs: number;
  /** 硬帽 1：单标的（实仓 + 未成交挂单）占账户总净值上限（强制在 2%..5% 之间，默认 3% = 0.03）。 */
  maxSingleCoinEquityRatio: number;
  /** 硬帽 2：全账户（|Live Gross Position USD| + ∑ Resting Open Orders Notional USD）/ Equity 反马丁上限（强制 <= 1.25x）。 */
  maxPotentialLeverage: number;
}

export const DEFAULT_DOUBLE_MAKER_CONFIG: DoubleMakerConfig = {
  minEdgeBps: 3.0,
  clipNotionalUsd: 300,
  baseSkewBps: 2.0,
  skewSlopeBps: 3.0,
  minSkewBps: 1.5,
  maxSkewBps: 8.0,
  requoteDriftBps: 1.0,
  maxUnhedgedSec: 15,
  stopLossBps: 15,
  iocSlippageBps: 25,
  maxIocAttempts: 3,
  maxReduceLocalRejects: 5,
  maxQuoteAgeMs: 5_000,
  reconcileIntervalMs: 1_000,
  maxSingleCoinEquityRatio: SINGLE_COIN_CAP_DEFAULT_RATIO,
  maxPotentialLeverage: MAX_POTENTIAL_LEVERAGE_HARD_CEILING,
};

function requireRange(value: unknown, min: number, max: number, integer: boolean, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DoubleMakerConfigError(`${label} 须为有限数值`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new DoubleMakerConfigError(`${label} 须为整数`);
  }
  if (value < min - 1e-12 || value > max + 1e-12) {
    throw new DoubleMakerConfigError(`${label} 须在 ${min} 到 ${max} 之间`);
  }
  return value;
}

export function parseDoubleMakerConfig(partial?: Partial<DoubleMakerConfig> | null): DoubleMakerConfig {
  const merged: DoubleMakerConfig = { ...DEFAULT_DOUBLE_MAKER_CONFIG, ...(partial ?? {}) };
  const minSkewBps = requireRange(merged.minSkewBps, 0, 50, false, '最小库存偏置 minSkewBps');
  const maxSkewBps = requireRange(merged.maxSkewBps, minSkewBps, 100, false, '最大库存偏置 maxSkewBps');
  const maxPotentialLeverage = requireRange(merged.maxPotentialLeverage, 0.05, MAX_POTENTIAL_LEVERAGE_HARD_CEILING, false, '总潜在杠杆上限 maxPotentialLeverage');
  const maxSingleCoinEquityRatio = requireRange(
    merged.maxSingleCoinEquityRatio,
    SINGLE_COIN_CAP_MIN_RATIO,
    SINGLE_COIN_CAP_MAX_RATIO,
    false,
    '单币净值硬帽 maxSingleCoinEquityRatio（2%–5%）',
  );
  return {
    ...(merged.enabled !== undefined ? { enabled: Boolean(merged.enabled) } : {}),
    minEdgeBps: requireRange(merged.minEdgeBps, -10, 200, false, '最低净边际 minEdgeBps'),
    clipNotionalUsd: requireRange(merged.clipNotionalUsd, 10, 100_000, false, '单切片名义额 clipNotionalUsd'),
    baseSkewBps: requireRange(merged.baseSkewBps, 0, 50, false, '基础库存偏置 baseSkewBps'),
    skewSlopeBps: requireRange(merged.skewSlopeBps, 0, 100, false, '库存偏置斜率 skewSlopeBps'),
    minSkewBps,
    maxSkewBps,
    requoteDriftBps: requireRange(merged.requoteDriftBps, 0.05, 50, false, '改价偏离阈值 requoteDriftBps'),
    maxUnhedgedSec: requireRange(merged.maxUnhedgedSec, 1, 300, false, '最大未配平等待秒数 maxUnhedgedSec'),
    stopLossBps: requireRange(merged.stopLossBps, 1, 500, false, '未配平止损阈值 stopLossBps'),
    iocSlippageBps: requireRange(merged.iocSlippageBps, 1, 200, false, 'IOC 保护滑点 iocSlippageBps'),
    maxIocAttempts: requireRange(merged.maxIocAttempts, 1, 10, true, 'IOC 最大尝试次数 maxIocAttempts'),
    maxReduceLocalRejects: requireRange(merged.maxReduceLocalRejects, 1, 20, true, '减险单本地否决上限 maxReduceLocalRejects'),
    maxQuoteAgeMs: requireRange(merged.maxQuoteAgeMs, 200, 60_000, true, '盘口有效期 maxQuoteAgeMs'),
    reconcileIntervalMs: requireRange(merged.reconcileIntervalMs, 100, 60_000, true, '未知单复查间隔 reconcileIntervalMs'),
    maxSingleCoinEquityRatio,
    maxPotentialLeverage,
  };
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value));

/** 去掉场所子盘前缀（如 xyz:NVDA / io:NVDA -> NVDA），统一按标的聚合单币风险敞口。 */
export function normalizeRiskSymbol(symbol: string): string {
  const trimmed = symbol.trim();
  const colonIdx = trimmed.indexOf(':');
  const core = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
  return core.toUpperCase();
}

/**
 * 计算单腿成交后对侧挂单保留价的内移库存偏置（基点）：
 * 无未配平库存时为 0；有库存时 `skewBps = clamp(baseSkewBps + skewSlopeBps * |netInvRatio|, minSkewBps, maxSkewBps)`。
 */
export function computeInventorySkewBps(
  netUnhedgedUsd: number,
  referenceNotionalUsd: number,
  config: Pick<DoubleMakerConfig, 'baseSkewBps' | 'skewSlopeBps' | 'minSkewBps' | 'maxSkewBps'>,
): number {
  if (!Number.isFinite(netUnhedgedUsd) || Math.abs(netUnhedgedUsd) <= 1e-9) return 0;
  const denom = Math.max(1e-6, Number.isFinite(referenceNotionalUsd) ? Math.abs(referenceNotionalUsd) : 1);
  const netInvRatio = Math.abs(netUnhedgedUsd) / denom;
  return clamp(config.baseSkewBps + config.skewSlopeBps * netInvRatio, config.minSkewBps, config.maxSkewBps);
}

export interface RiskExposureItem {
  symbol: string;
  notionalUsd: number;
  reduceOnly?: boolean;
  /** 可选场所标记（如 entropy / xyz / lighter / rh / hl），用于本引擎已结算实仓下限与外部账户快照按场所+标的精确去重合并。 */
  venue?: string;
  /** 可选委托自编号，用于跨来源在簿挂单按 (venue, clientId) 精确去重防双计。 */
  clientId?: number;
  /** 可选跨执行器挂单唯一键（如 maker:<venue>:<cloid|id>），用于无数值 clientId 的在簿挂单精确去重防双计。 */
  orderKey?: string;
}

export type DoubleMakerRiskRejectCode =
  | 'invalid_input'
  | 'invalid_equity'
  | 'single_coin_equity_cap_exceeded'
  | 'max_potential_leverage_exceeded';

export interface DoubleMakerRiskCheckInput {
  equityUsd: number;
  symbol: string;
  proposedNotionalUsd: number;
  /** 纯减仓 / 被动或 IOC 配平单为 true 时按 L084 豁免开仓限额拦截。 */
  reduceOnly: boolean;
  livePositions: readonly RiskExposureItem[];
  restingOpenOrders: readonly RiskExposureItem[];
  config?: Pick<DoubleMakerConfig, 'maxSingleCoinEquityRatio' | 'maxPotentialLeverage'>;
}

export interface DoubleMakerRiskCheckResult {
  allowed: boolean;
  reduceOnlyExempt: boolean;
  rejectCode: DoubleMakerRiskRejectCode | null;
  reason: string | null;
  liveGrossPositionUsd: number;
  restingOpenOrdersUsd: number;
  currentPotentialLeverage: number | null;
  projectedPotentialLeverage: number | null;
  symbolExposureUsd: number;
  projectedSingleCoinRatio: number | null;
}

/**
 * 双道反马丁风控硬帽检查：
 * 1. 单币净值硬帽：`(symbolLiveGrossUsd + symbolRestingOpenUsd + proposedUsd) / equityUsd <= maxSingleCoinEquityRatio`（2%..5%）；
 * 2. 总潜在杠杆硬帽：`(|Live Gross Position USD| + ∑ Resting Open Orders Notional USD + proposedUsd) / equityUsd <= maxPotentialLeverage`（<= 1.25x）；
 * 3. `reduceOnly === true` 的平仓/减险配平单严格豁免开仓硬帽（L084），确保高杠杆报警状态下仍能顺畅平仓降险。
 */
export function evaluateDoubleMakerRiskCaps(input: DoubleMakerRiskCheckInput): DoubleMakerRiskCheckResult {
  const maxCoinRatio = input.config?.maxSingleCoinEquityRatio ?? DEFAULT_DOUBLE_MAKER_CONFIG.maxSingleCoinEquityRatio;
  const maxPotLev = input.config?.maxPotentialLeverage ?? DEFAULT_DOUBLE_MAKER_CONFIG.maxPotentialLeverage;

  if (!Number.isFinite(input.proposedNotionalUsd) || input.proposedNotionalUsd < 0) {
    return {
      allowed: false,
      reduceOnlyExempt: false,
      rejectCode: 'invalid_input',
      reason: '拟挂单名义金额无效',
      liveGrossPositionUsd: 0,
      restingOpenOrdersUsd: 0,
      currentPotentialLeverage: null,
      projectedPotentialLeverage: null,
      symbolExposureUsd: 0,
      projectedSingleCoinRatio: null,
    };
  }

  const targetSym = normalizeRiskSymbol(input.symbol);
  let liveGrossPositionUsd = 0;
  let symbolLiveUsd = 0;
  for (const pos of input.livePositions) {
    if (!Number.isFinite(pos.notionalUsd)) {
      return {
        allowed: false,
        reduceOnlyExempt: false,
        rejectCode: 'invalid_input',
        reason: '实仓名义金额存在非有限值',
        liveGrossPositionUsd: 0,
        restingOpenOrdersUsd: 0,
        currentPotentialLeverage: null,
        projectedPotentialLeverage: null,
        symbolExposureUsd: 0,
        projectedSingleCoinRatio: null,
      };
    }
    const absUsd = Math.abs(pos.notionalUsd);
    liveGrossPositionUsd += absUsd;
    if (normalizeRiskSymbol(pos.symbol) === targetSym) symbolLiveUsd += absUsd;
  }

  let restingOpenOrdersUsd = 0;
  let symbolRestingUsd = 0;
  const seenOrderIds = new Set<string>();
  for (const ord of input.restingOpenOrders) {
    if (!Number.isFinite(ord.notionalUsd)) {
      return {
        allowed: false,
        reduceOnlyExempt: false,
        rejectCode: 'invalid_input',
        reason: '在簿挂单名义金额存在非有限值',
        liveGrossPositionUsd,
        restingOpenOrdersUsd: 0,
        currentPotentialLeverage: null,
        projectedPotentialLeverage: null,
        symbolExposureUsd: 0,
        projectedSingleCoinRatio: null,
      };
    }
    const dedupKey = ord.orderKey
      ?? (ord.clientId !== undefined ? `${ord.venue ?? ''}:${ord.clientId}` : null);
    if (dedupKey !== null) {
      if (seenOrderIds.has(dedupKey)) continue;
      seenOrderIds.add(dedupKey);
    }
    const absUsd = Math.abs(ord.notionalUsd);
    restingOpenOrdersUsd += absUsd;
    if (!ord.reduceOnly && normalizeRiskSymbol(ord.symbol) === targetSym) symbolRestingUsd += absUsd;
  }

  const equityValid = Number.isFinite(input.equityUsd) && input.equityUsd > 0;
  const currentPotentialLeverage = equityValid ? (liveGrossPositionUsd + restingOpenOrdersUsd) / input.equityUsd : null;
  const projectedPotentialLeverage = equityValid
    ? (liveGrossPositionUsd + restingOpenOrdersUsd + (input.reduceOnly ? 0 : input.proposedNotionalUsd)) / input.equityUsd
    : null;
  const symbolExposureUsd = symbolLiveUsd + symbolRestingUsd;
  const projectedSingleCoinRatio = equityValid
    ? (symbolExposureUsd + (input.reduceOnly ? 0 : input.proposedNotionalUsd)) / input.equityUsd
    : null;

  if (input.reduceOnly) {
    return {
      allowed: true,
      reduceOnlyExempt: true,
      rejectCode: null,
      reason: null,
      liveGrossPositionUsd,
      restingOpenOrdersUsd,
      currentPotentialLeverage,
      projectedPotentialLeverage,
      symbolExposureUsd,
      projectedSingleCoinRatio,
    };
  }

  if (!equityValid) {
    return {
      allowed: false,
      reduceOnlyExempt: false,
      rejectCode: 'invalid_equity',
      reason: '账户总净值无效或非正，拒绝新增开仓挂单',
      liveGrossPositionUsd,
      restingOpenOrdersUsd,
      currentPotentialLeverage: null,
      projectedPotentialLeverage: null,
      symbolExposureUsd,
      projectedSingleCoinRatio: null,
    };
  }

  if (maxCoinRatio < SINGLE_COIN_CAP_MIN_RATIO - 1e-12 || maxCoinRatio > SINGLE_COIN_CAP_MAX_RATIO + 1e-12 || maxPotLev <= 0 || maxPotLev > MAX_POTENTIAL_LEVERAGE_HARD_CEILING + 1e-12) {
    return {
      allowed: false,
      reduceOnlyExempt: false,
      rejectCode: 'invalid_input',
      reason: '风控硬帽配置越界，拒绝新增开仓挂单',
      liveGrossPositionUsd,
      restingOpenOrdersUsd,
      currentPotentialLeverage,
      projectedPotentialLeverage,
      symbolExposureUsd,
      projectedSingleCoinRatio,
    };
  }

  if (projectedPotentialLeverage! > maxPotLev + 1e-12) {
    return {
      allowed: false,
      reduceOnlyExempt: false,
      rejectCode: 'max_potential_leverage_exceeded',
      reason: `实仓+挂单总潜在杠杆 ${projectedPotentialLeverage!.toFixed(3)}x 超过反马丁硬帽 ${maxPotLev.toFixed(2)}x，严禁新增开仓挂单`,
      liveGrossPositionUsd,
      restingOpenOrdersUsd,
      currentPotentialLeverage,
      projectedPotentialLeverage,
      symbolExposureUsd,
      projectedSingleCoinRatio,
    };
  }

  if (projectedSingleCoinRatio! > maxCoinRatio + 1e-12) {
    return {
      allowed: false,
      reduceOnlyExempt: false,
      rejectCode: 'single_coin_equity_cap_exceeded',
      reason: `单币 ${targetSym} 实仓+挂单占净值 ${(projectedSingleCoinRatio! * 100).toFixed(2)}% 超过单币硬帽 ${(maxCoinRatio * 100).toFixed(2)}%`,
      liveGrossPositionUsd,
      restingOpenOrdersUsd,
      currentPotentialLeverage,
      projectedPotentialLeverage,
      symbolExposureUsd,
      projectedSingleCoinRatio,
    };
  }

  return {
    allowed: true,
    reduceOnlyExempt: false,
    rejectCode: null,
    reason: null,
    liveGrossPositionUsd,
    restingOpenOrdersUsd,
    currentPotentialLeverage,
    projectedPotentialLeverage,
    symbolExposureUsd,
    projectedSingleCoinRatio,
  };
}

export type DoubleMakerLegId = 'hl' | 'lighter';
export type DoubleMakerVenueKind = 'entropy' | 'xyz' | 'lighter' | 'rh';
export type DoubleMakerPhase =
  | 'idle'
  | 'quoting_dual'
  | 'passive_rebalance'
  | 'canceling_for_ioc'
  | 'ioc_hedging'
  | 'pending_reconcile'
  | 'attention';

export interface DoubleMakerBookQuote {
  bid: number;
  ask: number;
  at: number;
}

export interface DoubleMakerOrderIntent {
  clientId: number;
  pairKey: string;
  leg: DoubleMakerLegId;
  venue: DoubleMakerVenueKind;
  accountIndex?: number;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  limit: number;
  reduceOnly: boolean;
  purpose: 'dual_open' | 'passive_rebalance' | 'ioc_fallback' | 'dual_close';
  status: 'sending' | 'resting' | 'canceling' | 'unknown' | 'filled' | 'canceled' | 'rejected' | 'not_sent';
  filledQty: number;
  /** 未核实的下界不得用于配平或计算净仓。 */
  observedFilledQty?: number;
  absenceBlocked?: true;
  avgPrice: number | null;
  oid: number | null;
  createdAt: number;
  sentAt: number;
  lastQueryAt: number | null;
  absentChecks: number;
  /** 按实际单种与签名期限算出的最晚可能生效时刻，过后才允许查无归档。旧记录没有时按单种推算。 */
  liveUntil?: number;
  /** 已因长时间查无提醒过人工，确认后不再重复提醒。 */
  absentEscalated?: boolean;
  /** 最近一次读取账户证据的时刻，用于限频。 */
  evidenceAt?: number;
  /** 首次撤单未完成的时刻，撤成前保留，用于告警。 */
  cancelPendingAt?: number;
  /** 连续撤单未发出（notSent）次数，达上限锁入 attention 防止每秒重置 resting 死循环。 */
  cancelNotSentCount?: number;
  note: string;
}

export interface DoubleMakerPairRuntimeState {
  pairKey: string;
  symbol: string;
  phase: DoubleMakerPhase;
  unhedgedSinceAt: number | null;
  lastSkewBps: number;
  iocAttempts: number;
  reduceLocalRejects: number;
  attentionReason: string | null;
  lastRiskBlock: DoubleMakerRiskCheckResult | null;
  completedCycles: number;
  /** 已配平结算周期累计的双腿带符号成交底数（周期结束后委托明细并入此处，保持持久化有界）。 */
  settledHlBase: number;
  settledLtBase: number;
  /** Lighter 多分片模式下按子账户编号归属的已结算带符号持仓底数（防止反向挂单/reduceOnly 跨子号串号）。 */
  settledLtByShard?: Record<string, number>;
  /** closeOnly 首次接管外部仓位时一次性锁定的三元增量锚点（真实净余量恒为 closeAnchor + settled；平清或退出 closeOnly 时折叠核销进 settled）。 */
  closeAnchored?: boolean;
  closeAnchorHlBase?: number;
  closeAnchorLtBase?: number;
  closeAnchorLtByShard?: Record<string, number>;
  hlVenue?: 'entropy' | 'xyz';
  lighterVenue?: 'lighter' | 'rh';
  lastHlMidPx?: number;
  lastLtMidPx?: number;
  /** 本引擎最近一次确认成交或周期结算的毫秒时刻（用于宿主区分成交前滞后账户快照与成交后新鲜快照）。 */
  lastSettleAt?: number;
  /** 双边开仓第二腿连续挂不上的冷却，只拦新开仓；第二腿挂上后清除。 */
  secondLegFailure?: { count: number; since: number; retryAt: number };
  orders: DoubleMakerOrderIntent[];
}

export interface DoubleMakerPersistedState {
  nextClientId: number;
  pairs: Record<string, DoubleMakerPairRuntimeState>;
}

export interface DoubleMakerPersistence {
  load(): DoubleMakerPersistedState | null;
  save(state: DoubleMakerPersistedState): void;
}

export interface DoubleMakerFreshAccountEvidence {
  /** 账户快照实际发起并完成读取的时刻（须 >= 最后一次查单完成时刻，L091）。 */
  fetchedAt: number;
  hasOpenOrderForClientId: boolean;
  /** 成交记录里是否有这笔委托。 */
  hasFillForClientId: boolean;
  /** 本单成交按成交编号去重后的合计；只有成交窗口读全时才给。 */
  ownFill?: { qty: number; avgPrice: number };
  /** 该标的当前实仓带符号数量（正多负空）。给出 accountIndex 时只含该 Lighter 子账户。 */
  positionSize: number;
  accountIndex?: number;
}

export interface DoubleMakerPairSpec {
  pairKey: string;
  symbol: string;
  hlVenue?: 'entropy' | 'xyz';
  lighterVenue?: 'lighter' | 'rh';
  hlMarket: MarketSpec;
  lighterMarket: MarketSpec;
  /** B 腿相对 A 腿的乘数，缺省 1。 */
  ratio?: number;
  /** HL Maker 费率（基点，返佣为负，如 -0.10）。 */
  hlMakerFeeBps?: number;
  /** Lighter Maker 费率（基点，如 litLease advanced_7 为 +0.28，standard 为 0）。 */
  lighterMakerFeeBps?: number;
  /** 均衡基差（基点，缺省 0）。 */
  equilibriumBasisBps?: number;
  /** 为 true 时仅发双边 reduceOnly 平仓单（豁免 1.25x 开仓硬帽，L084）。 */
  closeOnly?: boolean;
  /** closeOnly 模式下双腿待平现有持仓带符号数量（用于计算严格 reduceOnly 平仓方向与上限，不越过平衡点 L054）。 */
  existingHlPositionSize?: number;
  existingLighterPositionSize?: number;
  /** Lighter 多分片模式下按子账户编号归属的现有待平带符号持仓映射。 */
  existingLighterShardPositions?: Readonly<Record<number, number>>;
}

export interface DoubleMakerStepContext {
  equityUsd: number;
  quotes: Record<string, { hl: DoubleMakerBookQuote | null; lighter: DoubleMakerBookQuote | null }>;
  /** 账户当前全部实仓（含其他策略/标的，用于 1.25x 与单币硬帽汇总）。 */
  externalLivePositions?: readonly RiskExposureItem[];
  /** 账户当前外部在簿挂单（引擎自身活跃挂单会自动去重并计入总潜在杠杆，绝不漏算在途单）。 */
  externalRestingOrders?: readonly RiskExposureItem[];
  /** 停止新开仓：撤掉在簿开仓单，只继续核对与减险。 */
  haltOpens?: boolean;
}

export interface DoubleMakerEngineOptions {
  config?: Partial<DoubleMakerConfig>;
  hlTrader: VenueTrader;
  lighterTrader: VenueTrader & { boundAccountOf?(clientId: number): number | null };
  persistence?: DoubleMakerPersistence;
  /** 可选宿主级全局单调 clientId 分配器（跨多场所组合实例共享同一 48-bit 号段防碰撞）。 */
  allocateClientId?: () => number;
  /** 未知单过有效期且累计查无后，在最后一次查单完成后现读账户无痕核验（L039/L091）。 */
  readFreshAccountAfterQuery?: (
    leg: DoubleMakerLegId,
    order: DoubleMakerOrderIntent,
    signalFor: () => AbortSignal,
  ) => Promise<DoubleMakerFreshAccountEvidence | null>;
  now?: () => number;
  signalFor?: () => AbortSignal;
}

function tickOf(market: MarketSpec): number {
  const dec = market.priceDecimals ?? 2;
  return 10 ** -Math.max(0, Math.min(10, dec));
}

function sizeStepOf(market: MarketSpec): number {
  const dec = market.sizeDecimals ?? 4;
  return 10 ** -Math.max(0, Math.min(10, dec));
}

function roundToDecimals(value: number, decimals: number, mode: 'floor' | 'ceil' | 'round'): number {
  const d = Math.max(0, Math.min(10, decimals));
  const factor = 10 ** d;
  const scaled = value * factor;
  const rounded = mode === 'floor'
    ? Math.floor(scaled + 1e-9)
    : mode === 'ceil'
      ? Math.ceil(scaled - 1e-9)
      : Math.round(scaled);
  return Number((rounded / factor).toFixed(d));
}

export function roundPassiveBuyPrice(rawPrice: number, bestAsk: number, market: MarketSpec, isHl = isHyperliquidVenue(market.venue)): number {
  const dec = market.priceDecimals ?? 2;
  if (isHl) {
    const lowBid = Math.min(bestAsk * 0.5, rawPrice * 0.5);
    if (bestAsk > 0 && lowBid > 0 && bestAsk > lowBid && rawPrice > 0) {
      const hlPx = roundEntropyPostOnlyPrice(rawPrice, 'buy', lowBid, bestAsk, dec);
      if (hlPx !== null) return hlPx;
    }
    const step = hyperliquidTickAt(Math.max(1e-9, bestAsk * (1 - 1e-12)), dec);
    return Math.max(step, roundHyperliquidPrice(Math.min(rawPrice, bestAsk - step), dec, false));
  }
  const tick = tickOf(market);
  const maxPassive = bestAsk - tick;
  const clamped = Math.min(rawPrice, maxPassive);
  return Math.max(tick, roundToDecimals(clamped, dec, 'floor'));
}

export function roundPassiveSellPrice(rawPrice: number, bestBid: number, market: MarketSpec, isHl = isHyperliquidVenue(market.venue)): number {
  const dec = market.priceDecimals ?? 2;
  if (isHl) {
    const highAsk = Math.max(bestBid * 1.5 + 1, rawPrice * 1.5 + 1);
    if (bestBid > 0 && highAsk > bestBid && rawPrice > 0) {
      const hlPx = roundEntropyPostOnlyPrice(rawPrice, 'sell', bestBid, highAsk, dec);
      if (hlPx !== null) return hlPx;
    }
    const step = hyperliquidTickAt(Math.max(1e-9, bestBid), dec);
    return Math.max(step, roundHyperliquidPrice(Math.max(rawPrice, bestBid + step), dec, true));
  }
  const tick = tickOf(market);
  const minPassive = bestBid + tick;
  const clamped = Math.max(rawPrice, minPassive);
  return Math.max(tick, roundToDecimals(clamped, dec, 'ceil'));
}

function floorCommonQty(rawQty: number, m1: MarketSpec, m2: MarketSpec, ratio: number): { hlQty: number; ltQty: number } | null {
  if (!Number.isFinite(rawQty) || rawQty <= 0 || !Number.isFinite(ratio) || ratio <= 0) return null;
  const hlDec = m1.sizeDecimals ?? 4;
  const ltDec = m2.sizeDecimals ?? 4;
  let hlQty = roundToDecimals(rawQty, hlDec, 'floor');
  let ltQty = roundToDecimals(hlQty / ratio, ltDec, 'floor');
  if (ltQty <= 0) return null;
  const backHl = roundToDecimals(ltQty * ratio, hlDec, 'floor');
  if (backHl < hlQty) {
    hlQty = backHl;
    ltQty = roundToDecimals(hlQty / ratio, ltDec, 'floor');
  }
  const ltStep = 10 ** -Math.max(0, Math.min(10, ltDec));
  for (let i = 0; i < 64 && ltQty > 0 && Math.abs(hlQty - ltQty * ratio) > 1e-9; i++) {
    const candidateHl = roundToDecimals(ltQty * ratio, hlDec, 'round');
    if (candidateHl <= rawQty + 1e-12 && Math.abs(candidateHl - ltQty * ratio) <= 1e-9) {
      hlQty = candidateHl;
      break;
    }
    ltQty = roundToDecimals(ltQty - ltStep, ltDec, 'round');
    hlQty = roundToDecimals(ltQty * ratio, hlDec, 'floor');
  }
  if (hlQty <= 0 || ltQty <= 0 || Math.abs(hlQty - ltQty * ratio) > 1e-9) return null;
  if (hlQty < (m1.minBase || 0) || ltQty < (m2.minBase || 0)) return null;
  return { hlQty, ltQty };
}

function inferPairVenues(pairKey: string): { hlVenue?: 'entropy' | 'xyz'; lighterVenue?: 'lighter' | 'rh' } {
  const parts = pairKey.split('|');
  if (parts.length !== 2) return {};
  let hlVenue: 'entropy' | 'xyz' | undefined;
  let lighterVenue: 'lighter' | 'rh' | undefined;
  for (const p of parts) {
    const idx = p.indexOf(':');
    if (idx <= 0) continue;
    const v = p.slice(0, idx);
    if (v === 'entropy' || v === 'xyz') hlVenue = v;
    else if (v === 'lighter' || v === 'rh') lighterVenue = v;
  }
  return {
    ...(hlVenue ? { hlVenue } : {}),
    ...(lighterVenue ? { lighterVenue } : {}),
  };
}

/** 首次落盘到实际发送之间的余量；收到真实发送时刻后按它重算。 */
const SEND_DELAY_MARGIN_MS = 60_000;
/** 证据要读三个账户接口，人工待核期间也持续核对，限频避免占满场所额度。 */
const EVIDENCE_INTERVAL_MS = 10_000;
const UNRESOLVED_ALERT_MS = 60_000;
/** 第二腿挂不上时每轮都会挂撤一次首腿，按次数翻倍冷却，避免反复暴露单边成交并占用场所额度。 */
const SECOND_LEG_COOLDOWN_BASE_MS = 5_000;
const SECOND_LEG_COOLDOWN_MAX_MS = 60_000;
const SECOND_LEG_ALERT_COUNT = 5;
/** 连续撤单未发出（notSent，如签名器缺失或前置异常）达上限即锁入 attention，破除每秒重置 resting 死循环。 */
const MAX_CANCEL_NOT_SENT_STREAK = 3;
/** 不短于 maxUnhedgedSec 的上限，正常等待配平不告警。 */
const UNHEDGED_ALERT_MS = 5 * 60_000;

/** v0.391.x 及以前按一整步容差、未核在簿挂单就归档的委托备注。 */
const LEGACY_ABSENT_ARCHIVE_NOTE = '已过订单有效期且多次查无，经查单后新鲜账户核验无痕归档';

function orderLifetimeMs(ord: Pick<DoubleMakerOrderIntent, 'venue' | 'purpose'>, postOnlyExpiryMs?: number): number {
  const base = ORDER_EXPIRY_MS[ord.venue];
  if (ord.purpose === 'ioc_fallback' || ord.venue === 'entropy' || ord.venue === 'xyz') return base;
  // 签名时刻可能晚于落盘时刻，再留出交易排队打包的时间。
  return (postOnlyExpiryMs ?? LIGHTER_POST_ONLY_EXPIRY_MS) + base;
}

function isOrderActiveOrPending(status: DoubleMakerOrderIntent['status']): boolean {
  return status === 'sending' || status === 'resting' || status === 'canceling' || status === 'unknown';
}

/** 需要人工处理的双边挂单告警，按落盘状态推导；同一委托、同一原因的 key 不变（原因里的实时数值不参与），由执行服务去重。 */
export function doubleMakerAlerts(state: DoubleMakerPersistedState | null, at: number): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = [];
  for (const [pairKey, st] of Object.entries(state?.pairs ?? {})) {
    const lastId = st.orders.reduce((max, ord) => Math.max(max, ord.clientId), 0);
    if (st.phase === 'attention') {
      const reason = st.attentionReason ?? '原因未记录';
      const digest = createHash('sha256').update(reason.replace(/（-?\d[\d.e+-]*）|：.*$/g, '')).digest('hex').slice(0, 10);
      out.push({ key: `dm:attention:${lastId}:${digest}:${pairKey}`, text: `【双边挂单待人工】${pairKey}：${reason}` });
    }
    if (st.phase !== 'attention' && st.unhedgedSinceAt !== null && at - st.unhedgedSinceAt >= UNHEDGED_ALERT_MS) {
      out.push({ key: `dm:unhedged:${st.unhedgedSinceAt}:${pairKey}`, text: `【双边挂单单边敞口】${pairKey}：已成交部分超过 5 分钟仍未配平，请核对双腿持仓` });
    }
    if (st.secondLegFailure && st.secondLegFailure.count >= SECOND_LEG_ALERT_COUNT) {
      out.push({ key: `dm:second-leg:${st.secondLegFailure.since}:${pairKey}`, text: `【双边挂单第二腿挂不上】${pairKey}：连续 ${st.secondLegFailure.count} 次，已放慢开仓重试，请检查盘口时效、Lighter 限额与签名` });
    }
    for (const ord of st.orders) {
      if ((ord.status === 'resting' || ord.status === 'canceling') && ord.cancelPendingAt !== undefined && at - ord.cancelPendingAt >= UNRESOLVED_ALERT_MS) {
        out.push({ key: `dm:cancel:${ord.clientId}:${pairKey}`, text: `【双边挂单撤单未完成】${pairKey}：委托 #${ord.clientId} 超过 1 分钟仍未撤掉，可能继续成交，请到交易所核对。${ord.note}` });
      }
      if (ord.status !== 'unknown' && ord.status !== 'sending') continue;
      if (st.orders.some(other => other !== ord && other.filledQty > 0)) {
        out.push({ key: `dm:exposed:${ord.clientId}:${pairKey}`, text: `【双边挂单可能单边】${pairKey}：委托 #${ord.clientId} 未核清，同轮已有成交，核清前不会自动补对冲，请到交易所核对` });
      }
      if (at - ord.sentAt >= UNRESOLVED_ALERT_MS) {
        out.push({ key: `dm:unresolved:${ord.clientId}:${pairKey}`, text: `【双边挂单待核】${pairKey}：委托 #${ord.clientId} 超过 1 分钟仍未核清，该配对暂停开仓。${ord.note}` });
      }
    }
  }
  return out;
}

function cloneState(state: DoubleMakerPersistedState): DoubleMakerPersistedState {
  const pairs: Record<string, DoubleMakerPairRuntimeState> = {};
  for (const [k, v] of Object.entries(state.pairs)) {
    pairs[k] = {
      ...v,
      ...(v.settledLtByShard ? { settledLtByShard: { ...v.settledLtByShard } } : {}),
      ...(v.closeAnchorLtByShard ? { closeAnchorLtByShard: { ...v.closeAnchorLtByShard } } : {}),
      lastRiskBlock: v.lastRiskBlock ? { ...v.lastRiskBlock } : null,
      orders: v.orders.map(o => ({ ...o })),
    };
  }
  return { nextClientId: state.nextClientId, pairs };
}

export interface DoubleMakerEngine {
  config(): DoubleMakerConfig;
  updateConfig(patch: Partial<DoubleMakerConfig>): DoubleMakerConfig;
  state(): DoubleMakerPersistedState;
  pairState(pairKey: string): DoubleMakerPairRuntimeState | null;
  acknowledgeAttention(pairKey: string): void;
  stepPair(pair: DoubleMakerPairSpec, ctx: DoubleMakerStepContext): Promise<DoubleMakerPairRuntimeState>;
}

export function createDoubleMakerEngine(options: DoubleMakerEngineOptions): DoubleMakerEngine {
  let cfg = parseDoubleMakerConfig(options.config);
  const now = options.now ?? Date.now;
  const defaultSignalFor = options.signalFor ?? (() => new AbortController().signal);
  const loaded = options.persistence?.load();
  const runtime: DoubleMakerPersistedState = loaded
    ? cloneState(loaded)
    : { nextClientId: DOUBLE_MAKER_CLIENT_ID_MIN, pairs: {} };
  if (!Number.isSafeInteger(runtime.nextClientId) || runtime.nextClientId < DOUBLE_MAKER_CLIENT_ID_MIN) {
    runtime.nextClientId = DOUBLE_MAKER_CLIENT_ID_MIN;
  }

  function allocateClientId(): number {
    if (options.allocateClientId) {
      const extId = options.allocateClientId();
      if (!Number.isSafeInteger(extId) || extId < DOUBLE_MAKER_CLIENT_ID_MIN || extId > DOUBLE_MAKER_CLIENT_ID_MAX) {
        throw new Error('双边被动挂单 clientId 号段已耗尽，需人工核对重置');
      }
      if (extId + 1 > runtime.nextClientId) runtime.nextClientId = extId + 1;
      return extId;
    }
    const id = runtime.nextClientId;
    if (!Number.isSafeInteger(id) || id < DOUBLE_MAKER_CLIENT_ID_MIN || id > DOUBLE_MAKER_CLIENT_ID_MAX) {
      throw new Error('双边被动挂单 clientId 号段已耗尽，需人工核对重置');
    }
    runtime.nextClientId = id + 1;
    return id;
  }

  // 启动恢复：此前停留在 sending 的委托一律转为 unknown，严禁在核清前重发（L039/L095/L212）。
  for (const pair of Object.values(runtime.pairs)) {
    let hasUnknown = false;
    for (const ord of pair.orders) {
      if (ord.status === 'sending') ord.status = 'unknown';
      if (ord.status === 'canceled' && ord.note === LEGACY_ABSENT_ARCHIVE_NOTE) {
        ord.status = 'unknown';
        ord.absentChecks = 0;
        ord.note = '旧版本查无归档的委托，重新核对';
      }
      if (ord.status === 'unknown') hasUnknown = true;
    }
    if (hasUnknown && pair.phase !== 'attention') pair.phase = 'pending_reconcile';
  }

  let evidenceDirty = false;
  function flush(): void {
    options.persistence?.save(cloneState(runtime));
    evidenceDirty = false;
  }

  function noteEvidence(ord: DoubleMakerOrderIntent, out: UnconfirmedOrder): void {
    if (!isOrderActiveOrPending(ord.status)) return;
    const reset = ord.absentChecks !== 0;
    ord.absentChecks = 0;
    if (!rememberOrderEvidence(ord, out) && !reset && !evidenceDirty) return;
    evidenceDirty = true;
    try { flush(); }
    catch (error) { flush(); throw error; }
  }

  function validCumulative(ord: DoubleMakerOrderIntent, qty: number): boolean {
    return qty >= Math.max(ord.filledQty, ord.observedFilledQty ?? 0) && qty <= ord.qty + 1e-9;
  }

  function quantityConflict(ord: DoubleMakerOrderIntent): UnconfirmedOrder {
    const conflict: UnconfirmedOrder = { kind: 'unknown', conflict: true, reason: '原号累计成交低于已见数量或超过委托量' };
    noteEvidence(ord, conflict);
    return conflict;
  }

  function ensurePairState(pair: DoubleMakerPairSpec): DoubleMakerPairRuntimeState {
    let st = runtime.pairs[pair.pairKey];
    if (!st) {
      st = {
        pairKey: pair.pairKey,
        symbol: pair.symbol,
        phase: 'idle',
        unhedgedSinceAt: null,
        lastSkewBps: 0,
        iocAttempts: 0,
        reduceLocalRejects: 0,
        attentionReason: null,
        lastRiskBlock: null,
        completedCycles: 0,
        settledHlBase: 0,
        settledLtBase: 0,
        orders: [],
      };
      runtime.pairs[pair.pairKey] = st;
    }
    return st;
  }

  function persistIntentOrRollback(st: DoubleMakerPairRuntimeState, intent: DoubleMakerOrderIntent): void {
    st.orders.push(intent);
    try {
      flush();
    } catch (error) {
      const idx = st.orders.lastIndexOf(intent);
      if (idx >= 0) st.orders.splice(idx, 1);
      throw error;
    }
  }

  /**
   * 首次进入 closeOnly 时一次性锁定外部增量三元锚点 (closeAnchorHlBase, closeAnchorLtBase, closeAnchorLtByShard)：
   * anchor = existing - (settled + inFlight)，使得任意时刻配对真实净余量恒为 anchor + settled + inFlight。
   */
  function ensureCloseAnchorsLatched(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState): void {
    if (!pair.closeOnly || st.closeAnchored) return;
    let hlInFlight = 0;
    let ltInFlight = 0;
    const ltInFlightByShard = new Map<number, number>();
    for (const o of st.orders) {
      if (o.filledQty <= 0) continue;
      const signed = o.side === 'buy' ? o.filledQty : -o.filledQty;
      if (o.leg === 'hl') {
        hlInFlight += signed;
      } else {
        ltInFlight += signed;
        const idx = o.accountIndex ?? options.lighterTrader.boundAccountOf?.(o.clientId) ?? null;
        if (idx !== null && idx !== undefined) {
          ltInFlightByShard.set(idx, (ltInFlightByShard.get(idx) ?? 0) + signed);
        }
      }
    }
    const hlDec = Math.max(0, Math.min(10, (pair.hlMarket.sizeDecimals ?? 4) + 2));
    const ltDec = Math.max(0, Math.min(10, (pair.lighterMarket.sizeDecimals ?? 4) + 2));
    st.closeAnchorHlBase = pair.existingHlPositionSize !== undefined
      ? Number((pair.existingHlPositionSize - ((st.settledHlBase ?? 0) + hlInFlight)).toFixed(hlDec))
      : 0;
    st.closeAnchorLtBase = pair.existingLighterPositionSize !== undefined
      ? Number((pair.existingLighterPositionSize - ((st.settledLtBase ?? 0) + ltInFlight)).toFixed(ltDec))
      : 0;
    const anchoredShards: Record<string, number> = {};
    if (pair.existingLighterShardPositions) {
      const shardKeys = new Set<number>([
        ...Object.keys(pair.existingLighterShardPositions).map(Number).filter(Number.isSafeInteger),
        ...Object.keys(st.settledLtByShard ?? {}).map(Number).filter(Number.isSafeInteger),
        ...ltInFlightByShard.keys(),
      ]);
      for (const idx of shardKeys) {
        const extVal = pair.existingLighterShardPositions[idx] ?? 0;
        const selfVal = (st.settledLtByShard?.[String(idx)] ?? 0) + (ltInFlightByShard.get(idx) ?? 0);
        const diff = Number((extVal - selfVal).toFixed(ltDec));
        if (Math.abs(diff) > 1e-12) anchoredShards[String(idx)] = diff;
      }
    }
    st.closeAnchorLtByShard = anchoredShards;
    st.closeAnchored = true;
  }

  /**
   * 退出 closeOnly 或 closeOnly 平清归零时，将三元外部锚点折叠核销进 settled*（settled <- closeAnchor + settled），
   * 确保平清后 settledHlBase === 0、settledLtBase === 0、settledLtByShard === {}，半途退出亦精确等于交易所真实剩余仓位，绝不残留幽灵底仓。
   * 当 keepLatched === true（仍处于 closeOnly: true 模式内平清归零）时保持 closeAnchored = true，严防后续 closeOnly 拍因滞后快照或重复入参重锚定重复发平仓单；
   * 仅当 !pair.closeOnly 退出只平仓模式时（keepLatched === false）才清除 closeAnchored。
   */
  function foldCloseAnchorsIntoSettled(pair: DoubleMakerPairSpec | null, st: DoubleMakerPairRuntimeState, keepLatched = false): void {
    if (!st.closeAnchored && st.closeAnchorHlBase === undefined && st.closeAnchorLtBase === undefined && !st.closeAnchorLtByShard) {
      return;
    }
    const hlPrec = Math.max(0, Math.min(10, (pair?.hlMarket.sizeDecimals ?? 4) + 2));
    const ltPrec = Math.max(0, Math.min(10, (pair?.lighterMarket.sizeDecimals ?? 4) + 2));
    const nextHl = Number(((st.closeAnchorHlBase ?? 0) + (st.settledHlBase ?? 0)).toFixed(hlPrec));
    const nextLt = Number(((st.closeAnchorLtBase ?? 0) + (st.settledLtBase ?? 0)).toFixed(ltPrec));
    st.settledHlBase = Math.abs(nextHl) <= 1e-12 ? 0 : nextHl;
    st.settledLtBase = Math.abs(nextLt) <= 1e-12 ? 0 : nextLt;
    const mergedShards: Record<string, number> = {};
    const keys = new Set<string>([
      ...Object.keys(st.closeAnchorLtByShard ?? {}),
      ...Object.keys(st.settledLtByShard ?? {}),
    ]);
    for (const k of keys) {
      const val = Number(((st.closeAnchorLtByShard?.[k] ?? 0) + (st.settledLtByShard?.[k] ?? 0)).toFixed(ltPrec));
      if (Math.abs(val) > 1e-12) mergedShards[k] = val;
    }
    st.settledLtByShard = mergedShards;
    delete st.closeAnchorHlBase;
    delete st.closeAnchorLtBase;
    delete st.closeAnchorLtByShard;
    if (keepLatched) {
      st.closeAnchored = true;
    } else {
      delete st.closeAnchored;
    }
  }

  /** 本周期已无活跃/在途委托时结算：成交并入结算底数、有成交则计一轮完成、清空委托并回到 idle；仍有活跃委托则维持双边报价态。 */
  function settleIfFlat(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState): void {
    st.unhedgedSinceAt = null;
    st.lastSkewBps = 0;
    st.iocAttempts = 0;
    if (st.orders.some(o => isOrderActiveOrPending(o.status))) {
      st.phase = 'quoting_dual';
      flush();
      return;
    }
    let hlDelta = 0, ltDelta = 0, anyFill = false;
    const ltShardDelta: Record<string, number> = { ...(st.settledLtByShard ?? {}) };
    for (const o of st.orders) {
      if (o.filledQty <= 0) continue;
      anyFill = true;
      const signed = o.side === 'buy' ? o.filledQty : -o.filledQty;
      if (o.leg === 'hl') {
        hlDelta += signed;
      } else {
        ltDelta += signed;
        const shardIdx = o.accountIndex ?? options.lighterTrader.boundAccountOf?.(o.clientId) ?? null;
        if (shardIdx !== null && shardIdx !== undefined) {
          const k = String(shardIdx);
          ltShardDelta[k] = (ltShardDelta[k] ?? 0) + signed;
        }
      }
    }
    const hlDec = pair.hlMarket.sizeDecimals ?? 4;
    const ltDec = pair.lighterMarket.sizeDecimals ?? 4;
    const ltPrec = Math.max(0, Math.min(10, ltDec + 2));
    const cleanedShards: Record<string, number> = {};
    for (const [k, val] of Object.entries(ltShardDelta)) {
      const rounded = Number(val.toFixed(ltPrec));
      if (Math.abs(rounded) > 1e-12) cleanedShards[k] = rounded;
    }
    st.settledHlBase = Number(((st.settledHlBase ?? 0) + hlDelta).toFixed(Math.max(0, Math.min(10, hlDec + 2))));
    st.settledLtBase = Number(((st.settledLtBase ?? 0) + ltDelta).toFixed(ltPrec));
    st.settledLtByShard = cleanedShards;
    if (anyFill) {
      st.completedCycles++;
      st.lastSettleAt = now();
    }
    st.orders = [];
    if (pair.closeOnly) {
      const remHl = (st.closeAnchorHlBase ?? 0) + st.settledHlBase;
      const remLt = (st.closeAnchorLtBase ?? 0) + st.settledLtBase;
      if (Math.abs(remHl) <= 1e-9 || Math.abs(remLt) <= 1e-9 || Math.sign(remHl) === Math.sign(remLt)) {
        foldCloseAnchorsIntoSettled(pair, st, true);
      }
    }
    st.phase = 'idle';
    flush();
  }

  function traderOf(leg: DoubleMakerLegId): VenueTrader {
    return leg === 'hl' ? options.hlTrader : options.lighterTrader;
  }

  function marketOf(pair: DoubleMakerPairSpec, leg: DoubleMakerLegId): MarketSpec {
    return leg === 'hl' ? pair.hlMarket : pair.lighterMarket;
  }

  function venueKindOf(pair: DoubleMakerPairSpec, leg: DoubleMakerLegId): DoubleMakerVenueKind {
    const inferred = inferPairVenues(pair.pairKey);
    return leg === 'hl'
      ? (pair.hlVenue ?? inferred.hlVenue ?? 'xyz')
      : (pair.lighterVenue ?? inferred.lighterVenue ?? 'lighter');
  }

  function toVenueOrder(pair: DoubleMakerPairSpec, intent: DoubleMakerOrderIntent, verifyIdentity = true, beforeSend?: () => void): VenueOrder {
    return {
      market: marketOf(pair, intent.leg),
      side: intent.side,
      qty: intent.qty,
      limit: intent.limit,
      reduceOnly: intent.reduceOnly,
      clientId: intent.clientId,
      verifyIdentity,
      onUnconfirmed: out => noteEvidence(intent, out),
      ...(beforeSend ? { beforeSend } : {}),
      ...(intent.accountIndex !== undefined ? { accountIndex: intent.accountIndex } : {}),
    };
  }

  function computeConfirmedNetInventory(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState): {
    hlSignedBase: number;
    ltSignedBaseInHl: number;
    netUnhedgedBase: number;
    leadSideAvgPxInHl: number | null;
    dominantLeg: DoubleMakerLegId | null;
  } {
    const ratio = pair.ratio ?? 1;
    let hlBuy = 0, hlBuyQuote = 0, hlSell = 0, hlSellQuote = 0;
    let ltBuy = 0, ltBuyQuote = 0, ltSell = 0, ltSellQuote = 0;
    for (const o of st.orders) {
      if (o.filledQty <= 0) continue;
      const px = o.avgPrice ?? o.limit;
      if (o.leg === 'hl') {
        if (o.side === 'buy') { hlBuy += o.filledQty; hlBuyQuote += o.filledQty * px; }
        else { hlSell += o.filledQty; hlSellQuote += o.filledQty * px; }
      } else {
        if (o.side === 'buy') { ltBuy += o.filledQty; ltBuyQuote += o.filledQty * px; }
        else { ltSell += o.filledQty; ltSellQuote += o.filledQty * px; }
      }
    }
    const hlSignedBase = hlBuy - hlSell + (st.settledHlBase ?? 0);
    const ltSignedBaseInHl = (ltBuy - ltSell + (st.settledLtBase ?? 0)) * ratio;
    const netUnhedgedBase = hlSignedBase + ltSignedBaseInHl;
    const stepEps = 0.5 * Math.min(sizeStepOf(pair.hlMarket), sizeStepOf(pair.lighterMarket) * ratio);
    if (Math.abs(netUnhedgedBase) <= stepEps) {
      return { hlSignedBase, ltSignedBaseInHl, netUnhedgedBase: 0, leadSideAvgPxInHl: null, dominantLeg: null };
    }
    const dominantLeg: DoubleMakerLegId = Math.abs(hlSignedBase) >= Math.abs(ltSignedBaseInHl) ? 'hl' : 'lighter';
    let leadSideAvgPxInHl: number | null = null;
    if (dominantLeg === 'hl') {
      if (hlSignedBase > 0 && hlBuy > 0) leadSideAvgPxInHl = hlBuyQuote / hlBuy;
      else if (hlSignedBase < 0 && hlSell > 0) leadSideAvgPxInHl = hlSellQuote / hlSell;
    } else {
      if (ltSignedBaseInHl > 0 && ltBuy > 0) leadSideAvgPxInHl = (ltBuyQuote / ltBuy) * ratio;
      else if (ltSignedBaseInHl < 0 && ltSell > 0) leadSideAvgPxInHl = (ltSellQuote / ltSell) * ratio;
    }
    return { hlSignedBase, ltSignedBaseInHl, netUnhedgedBase, leadSideAvgPxInHl, dominantLeg };
  }

  function collectAllEngineRestingOrders(): RiskExposureItem[] {
    const items: RiskExposureItem[] = [];
    for (const pair of Object.values(runtime.pairs)) {
      for (const ord of pair.orders) {
        if (!isOrderActiveOrPending(ord.status)) continue;
        const remaining = Math.max(0, ord.qty - ord.filledQty);
        if (remaining <= 0) continue;
        items.push({
          symbol: ord.symbol,
          notionalUsd: remaining * ord.limit,
          reduceOnly: ord.reduceOnly,
          venue: ord.venue,
          clientId: ord.clientId,
        });
      }
    }
    return items;
  }

  function shardPositionsOfState(st: DoubleMakerPairRuntimeState): Map<number, number> {
    const map = new Map<number, number>();
    if (st.closeAnchored && st.closeAnchorLtByShard) {
      for (const [k, v] of Object.entries(st.closeAnchorLtByShard)) {
        const idx = Number(k);
        if (Number.isSafeInteger(idx) && Number.isFinite(v) && Math.abs(v) > 1e-12) {
          map.set(idx, (map.get(idx) ?? 0) + v);
        }
      }
    }
    if (st.settledLtByShard) {
      for (const [k, v] of Object.entries(st.settledLtByShard)) {
        const idx = Number(k);
        if (Number.isSafeInteger(idx) && Number.isFinite(v) && Math.abs(v) > 1e-12) {
          map.set(idx, (map.get(idx) ?? 0) + v);
        }
      }
    }
    for (const o of st.orders) {
      if (o.leg !== 'lighter' || o.filledQty <= 0) continue;
      const idx = o.accountIndex ?? options.lighterTrader.boundAccountOf?.(o.clientId) ?? null;
      if (idx !== null && idx !== undefined) {
        const signed = o.side === 'buy' ? o.filledQty : -o.filledQty;
        map.set(idx, (map.get(idx) ?? 0) + signed);
      }
    }
    return map;
  }

  /**
   * 将本引擎自身已结算与在途已成交实仓（按 closeAnchor + settled + inFlight 折叠后真实净额）作为单币 / 全户潜在杠杆硬帽的权威下限，
   * 并与外部传入的账户实仓按 (venue, symbol) 及 symbol 去重合并：
   * - 即使外部未传 externalLivePositions 或 60s 账户轮询尚未刷新最新成交，本引擎已建实仓也绝不退化为 $0；
   * - 当外部已传入新鲜账户实仓时，同一场所同一标的取 max(外部实仓, 本引擎已知实仓)，绝不双倍累加。
   */
  function mergeLivePositionsWithSelfFloor(currentPair: DoubleMakerPairSpec, ctx: DoubleMakerStepContext): RiskExposureItem[] {
    const rawExternal = [...(ctx.externalLivePositions ?? [])];
    // 保留非有限值条目交由 evaluateDoubleMakerRiskCaps fail-closed 拦截。
    if (rawExternal.some(item => !Number.isFinite(item.notionalUsd))) {
      return rawExternal;
    }

    const dedupedExternal: RiskExposureItem[] = [];
    const taggedExtMap = new Map<string, { venue: string; symbol: string; notionalUsd: number }>();
    const untaggedExtBySym = new Map<string, number>();
    for (const item of rawExternal) {
      const norm = normalizeRiskSymbol(item.symbol);
      const absUsd = Math.abs(item.notionalUsd);
      if (item.venue) {
        const vKey = `${item.venue}:${norm}`;
        const cur = taggedExtMap.get(vKey);
        if (!cur || absUsd > cur.notionalUsd) {
          taggedExtMap.set(vKey, { venue: item.venue, symbol: norm, notionalUsd: absUsd });
        }
      } else {
        dedupedExternal.push(item);
        untaggedExtBySym.set(norm, (untaggedExtBySym.get(norm) ?? 0) + absUsd);
      }
    }
    for (const tagged of taggedExtMap.values()) {
      dedupedExternal.push(tagged);
    }

    const selfByVenueSym = new Map<string, { venue: string; symbol: string; usd: number }>();
    const addSelf = (venue: string, symbol: string, usd: number) => {
      if (!(Number.isFinite(usd) && usd > 1e-9)) return;
      const norm = normalizeRiskSymbol(symbol);
      const key = `${venue}:${norm}`;
      const prev = selfByVenueSym.get(key);
      if (prev) prev.usd += usd;
      else selfByVenueSym.set(key, { venue, symbol: norm, usd });
    };

    const currentInferred = inferPairVenues(currentPair.pairKey);
    for (const [pKey, pSt] of Object.entries(runtime.pairs)) {
      const isCurrent = pKey === currentPair.pairKey;
      const pInf = inferPairVenues(pKey);
      const hlV = pSt.hlVenue ?? pInf.hlVenue ?? (isCurrent ? (currentPair.hlVenue ?? currentInferred.hlVenue ?? 'xyz') : 'xyz');
      const ltV = pSt.lighterVenue ?? pInf.lighterVenue ?? (isCurrent ? (currentPair.lighterVenue ?? currentInferred.lighterVenue ?? 'lighter') : 'lighter');
      const pQuotes = ctx.quotes[pKey];
      const hlQ = pQuotes?.hl;
      const ltQ = pQuotes?.lighter;
      const lastHlOrdPx = [...pSt.orders].reverse().find(o => o.leg === 'hl' && (o.avgPrice ?? o.limit) > 0);
      const lastLtOrdPx = [...pSt.orders].reverse().find(o => o.leg === 'lighter' && (o.avgPrice ?? o.limit) > 0);
      const hlPx = hlQ && hlQ.bid > 0 && hlQ.ask >= hlQ.bid
        ? 0.5 * (hlQ.bid + hlQ.ask)
        : (pSt.lastHlMidPx ?? (lastHlOrdPx ? (lastHlOrdPx.avgPrice ?? lastHlOrdPx.limit) : 0));
      const ltPx = ltQ && ltQ.bid > 0 && ltQ.ask >= ltQ.bid
        ? 0.5 * (ltQ.bid + ltQ.ask)
        : (pSt.lastLtMidPx ?? (lastLtOrdPx ? (lastLtOrdPx.avgPrice ?? lastLtOrdPx.limit) : 0));

      let hlInFlight = 0;
      let ltInFlight = 0;
      for (const o of pSt.orders) {
        if (o.filledQty <= 0) continue;
        const signed = o.side === 'buy' ? o.filledQty : -o.filledQty;
        if (o.leg === 'hl') hlInFlight += signed;
        else ltInFlight += signed;
      }
      const hlAnchor = pSt.closeAnchored ? (pSt.closeAnchorHlBase ?? 0) : 0;
      const hlAbsBase = Math.abs(hlAnchor + (pSt.settledHlBase ?? 0) + hlInFlight);
      if (hlAbsBase > 1e-9 && hlPx > 0) {
        addSelf(hlV, pSt.symbol, hlAbsBase * hlPx);
      }

      const shardView = shardPositionsOfState(pSt);
      let ltAbsBase = 0;
      if (shardView.size > 0) {
        for (const v of shardView.values()) ltAbsBase += Math.abs(v);
      } else {
        const ltAnchor = pSt.closeAnchored ? (pSt.closeAnchorLtBase ?? 0) : 0;
        ltAbsBase = Math.abs(ltAnchor + (pSt.settledLtBase ?? 0) + ltInFlight);
      }
      if (ltAbsBase > 1e-9 && ltPx > 0) {
        addSelf(ltV, pSt.symbol, ltAbsBase * ltPx);
      }
    }

    if (selfByVenueSym.size === 0) return dedupedExternal;

    const shortfallBySym = new Map<string, number>();
    for (const [vKey, entry] of selfByVenueSym.entries()) {
      const extVenueUsd = taggedExtMap.get(vKey)?.notionalUsd ?? 0;
      const diff = Math.max(0, entry.usd - extVenueUsd);
      if (diff > 1e-9) {
        shortfallBySym.set(entry.symbol, (shortfallBySym.get(entry.symbol) ?? 0) + diff);
      }
    }

    const merged = [...dedupedExternal];
    for (const [sym, rawShortfall] of shortfallBySym.entries()) {
      const untaggedSlack = untaggedExtBySym.get(sym) ?? 0;
      const netShortfall = Math.max(0, rawShortfall - untaggedSlack);
      if (netShortfall > 1e-9) {
        merged.push({ symbol: sym, notionalUsd: netShortfall });
      }
    }
    return merged;
  }

  async function inspectOrderOnVenue(pair: DoubleMakerPairSpec, ord: DoubleMakerOrderIntent): Promise<
    | { kind: 'working'; filledQty: number; oid: number | null; note: string }
    | { kind: 'terminal'; canceled: boolean; filledQty: number; avgPrice: number | null; oid: number | null; note: string }
    | { kind: 'absent'; reason: string }
    | { kind: 'unknown'; conflict?: boolean; reason: string }
  > {
    const trader = traderOf(ord.leg);
    const vo = toVenueOrder(pair, ord, true);
    if (trader.queryOrderStatus) {
      const inspected: OrderStatusInspect = await trader.queryOrderStatus(vo, defaultSignalFor);
      if (inspected.kind === 'absent') return { kind: 'absent', reason: inspected.reason };
      if (inspected.kind === 'unknown') {
        noteEvidence(ord, inspected);
        return inspected;
      }
      if (!validCumulative(ord, inspected.filledQty)) return quantityConflict(ord);
      // 完整的零量在簿回报仍允许原有的过期多证据核验；截断页、身份冲突和已见正量单独阻断判零。
      if (inspected.filledQty > 0) noteEvidence(ord, { kind: 'unknown', reason: inspected.note, observedFilledQty: inspected.filledQty });
      if (inspected.working) {
        ord.absentChecks = 0;
        return { kind: 'working', filledQty: inspected.filledQty, oid: inspected.oid, note: inspected.note };
      }
      return {
        kind: 'terminal',
        canceled: inspected.terminalCanceled,
        filledQty: inspected.filledQty,
        avgPrice: ord.avgPrice,
        oid: inspected.oid,
        note: inspected.note,
      };
    }
    const resolved: ResolveOutcome = await trader.resolve(vo, ord.sentAt, defaultSignalFor);
    if (resolved.kind === 'absent') return { kind: 'absent', reason: resolved.reason };
    if (resolved.kind === 'unknown') {
      noteEvidence(ord, resolved);
      if (resolved.active && !resolved.conflict) return { kind: 'working', filledQty: ord.filledQty, oid: ord.oid, note: resolved.reason };
      return resolved;
    }
    if (!validCumulative(ord, resolved.filledQty)) return quantityConflict(ord);
    if (resolved.filledQty > 0) noteEvidence(ord, { kind: 'unknown', reason: resolved.note, observedFilledQty: resolved.filledQty });
    return {
      kind: 'terminal',
      canceled: resolved.filledQty < ord.qty,
      filledQty: resolved.filledQty,
      avgPrice: resolved.avgPrice,
      oid: ord.oid,
      note: resolved.note,
    };
  }

  async function reconcileActiveOrders(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState): Promise<void> {
    const currentNow = now();
    for (const ord of st.orders) {
      if (!isOrderActiveOrPending(ord.status)) continue;
      if ((ord.status === 'unknown' || ord.status === 'canceling') && ord.lastQueryAt !== null && currentNow - ord.lastQueryAt < cfg.reconcileIntervalMs) {
        continue;
      }
      const queryDoneMark = () => now();
      const queryStartedAt = now();
      const res = await inspectOrderOnVenue(pair, ord);
      const afterQueryAt = queryDoneMark();
      ord.lastQueryAt = afterQueryAt;
      if (ord.leg === 'lighter' && ord.accountIndex === undefined && options.lighterTrader.boundAccountOf) {
        const bound = options.lighterTrader.boundAccountOf(ord.clientId);
        if (bound !== null) ord.accountIndex = bound;
      }

      if (res.kind === 'working') {
        if (res.filledQty > ord.filledQty) {
          ord.filledQty = res.filledQty;
          st.lastSettleAt = afterQueryAt;
        }
        if (res.oid !== null) ord.oid = res.oid;
        if (ord.status === 'unknown' || ord.status === 'sending') ord.status = 'resting';
        ord.note = res.note;
        continue;
      }

      if (res.kind === 'terminal') {
        // 单调不回退保护：绝不用滞后回报冲掉已确认成交量（L212）。
        if (res.filledQty > ord.filledQty) {
          ord.filledQty = res.filledQty;
          st.lastSettleAt = afterQueryAt;
        }
        if (res.avgPrice !== null) ord.avgPrice = res.avgPrice;
        if (res.oid !== null) ord.oid = res.oid;
        ord.status = ord.filledQty >= ord.qty - 1e-9 || (!res.canceled && ord.filledQty > 0) ? 'filled' : 'canceled';
        ord.note = res.note;
        continue;
      }

      if (res.kind === 'unknown') {
        ord.status = 'unknown';
        ord.note = scrub(res.reason);
        if (res.conflict) {
          st.phase = 'attention';
          st.attentionReason = `原号对账身份冲突（#${ord.clientId}）：${scrub(res.reason)}`;
        }
        continue;
      }

      // res.kind === 'absent'：查无此单绝不当作未成交或已撤单（L039 / L212 撤单查无待核保护）！
      ord.status = 'unknown';
      ord.absentChecks++;
      ord.note = `查无待核（第 ${ord.absentChecks} 次）：${scrub(res.reason)}`;
      if (ord.absentChecks < 3 || !options.readFreshAccountAfterQuery) continue;
      const liveUntil = ord.liveUntil ?? ord.sentAt + orderLifetimeMs(ord, traderOf(ord.leg).postOnlyExpiryMs);
      if (queryStartedAt < liveUntil) {
        if (!ord.absentEscalated && afterQueryAt - ord.sentAt >= ORDER_EXPIRY_MS[ord.venue]) {
          ord.absentEscalated = true;
          st.phase = 'attention';
          st.attentionReason = `委托 #${ord.clientId} 持续查无，但签名期限未过，仍可能在簿或成交，请到交易所核对`;
        }
        continue;
      }
      if (ord.evidenceAt !== undefined && afterQueryAt - ord.evidenceAt < EVIDENCE_INTERVAL_MS) continue;
      ord.evidenceAt = afterQueryAt;
      let evidence: DoubleMakerFreshAccountEvidence | null = null;
      try { evidence = await options.readFreshAccountAfterQuery(ord.leg, ord, defaultSignalFor); }
      catch (error) { ord.note = `查无待核，账户证据读取失败：${scrub(error instanceof Error ? error.message : String(error))}`; }
      // L091：最终判定所用现场必须在最后一次查单（afterQueryAt）之后读取！
      if (!evidence || evidence.fetchedAt < afterQueryAt) continue;
      const expectedPos = evidence.accountIndex === undefined
        ? expectedLegPositionSize(pair, st, ord.leg)
        : lighterShardPositionsOf(pair, st).get(evidence.accountIndex) ?? 0;
      const halfStep = 0.5 * sizeStepOf(marketOf(pair, ord.leg));
      const fill = evidence.ownFill;
      const credit = fill && !evidence.hasOpenOrderForClientId ? (ord.side === 'buy' ? 1 : -1) * (fill.qty - ord.filledQty) : null;
      if (
        fill && fill.qty > 0 && credit !== null && validCumulative(ord, fill.qty)
        && Math.abs(evidence.positionSize - expectedPos - credit) < halfStep
      ) {
        ord.filledQty = fill.qty;
        ord.avgPrice = fill.avgPrice;
        ord.status = fill.qty >= ord.qty - 1e-9 ? 'filled' : 'canceled';
        ord.note = '原号查无，按本单成交记录入账，实仓已核对';
        st.lastSettleAt = afterQueryAt;
      } else if (fill || evidence.hasOpenOrderForClientId || evidence.hasFillForClientId) {
        noteEvidence(ord, { kind: 'unknown', reason: '账户仍有原号证据', conflict: true, observedFilledQty: fill?.qty });
        st.phase = 'attention';
        st.attentionReason = `委托 #${ord.clientId} 原号查无，但账户里仍有它的${evidence.hasOpenOrderForClientId ? '挂单' : '成交'}，请人工核对`;
      } else if (ord.absenceBlocked || ord.observedFilledQty || ord.filledQty > 0) {
        st.phase = 'attention';
        st.attentionReason = `委托 #${ord.clientId} 已见原号反证，不能按查无归档，请核对累计成交`;
      } else if (Math.abs(evidence.positionSize - expectedPos) < halfStep) {
        ord.status = 'canceled';
        ord.note = '已过签名期限且多次查无，挂单、成交与实仓均已核对，按未成交归档';
      } else {
        st.phase = 'attention';
        st.attentionReason = `过期未知单 #${ord.clientId} 查无，但账户实仓（${evidence.positionSize}）与已知成交（${expectedPos}）不符`;
      }
    }
  }
  function expectedLegPositionSize(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState, leg: DoubleMakerLegId): number {
    if (pair.closeOnly) ensureCloseAnchorsLatched(pair, st);
    const baseAnchor = st.closeAnchored
      ? (leg === 'hl' ? (st.closeAnchorHlBase ?? 0) : (st.closeAnchorLtBase ?? 0))
      : 0;
    let delta = leg === 'hl' ? (st.settledHlBase ?? 0) : (st.settledLtBase ?? 0);
    for (const o of st.orders) {
      if (o.leg !== leg || o.filledQty <= 0) continue;
      delta += o.side === 'buy' ? o.filledQty : -o.filledQty;
    }
    return baseAnchor + delta;
  }

  async function cancelAndVerifyRestingOrder(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState, ord: DoubleMakerOrderIntent): Promise<'settled' | 'pending'> {
    const trader = traderOf(ord.leg);
    if (!trader.cancelByCloid) {
      ord.status = 'unknown';
      ord.note = '连接器不支持 cancelByCloid，转待核';
      st.phase = 'pending_reconcile';
      flush();
      return 'pending';
    }
    ord.status = 'canceling';
    flush();

    const cancelRes: CancelOutcome = await trader.cancelByCloid(toVenueOrder(pair, ord), defaultSignalFor);
    if (cancelRes.kind === 'unknown') {
      delete ord.cancelNotSentCount;
      ord.status = 'unknown';
      ord.note = `撤单结果未知：${scrub(cancelRes.reason)}`;
      st.phase = 'pending_reconcile';
      flush();
      return 'pending';
    }
    if (cancelRes.kind === 'rejected' && cancelRes.notSent) {
      // 撤单未离开进程：保持原挂单状态；若连续达上限则立即锁入 attention，破除每秒重置 resting 死循环（P0-1）！
      ord.status = 'resting';
      ord.note = cancelRes.note;
      ord.cancelPendingAt ??= now();
      ord.cancelNotSentCount = (ord.cancelNotSentCount ?? 0) + 1;
      if (ord.cancelNotSentCount >= MAX_CANCEL_NOT_SENT_STREAK) {
        st.phase = 'attention';
        st.attentionReason = `委托 #${ord.clientId} 连续 ${ord.cancelNotSentCount} 次撤单未发出（${scrub(cancelRes.note)}），已锁入人工核对`;
      }
      flush();
      return 'pending';
    }
    delete ord.cancelNotSentCount;

    // L091 / L212：即便 cancelByCloid 返回 canceled 或 rejected（可能撤前刚满成），也必须再按原号查单核实最终成交量；若查无一律进入待核！
    const verify = await inspectOrderOnVenue(pair, ord);
    const verifiedAt = now();
    ord.lastQueryAt = verifiedAt;
    if (verify.kind === 'terminal') {
      if (verify.filledQty > ord.filledQty) {
        ord.filledQty = verify.filledQty;
        st.lastSettleAt = verifiedAt;
      }
      if (verify.avgPrice !== null) ord.avgPrice = verify.avgPrice;
      if (verify.oid !== null) ord.oid = verify.oid;
      ord.status = ord.filledQty >= ord.qty - 1e-9 || (!verify.canceled && ord.filledQty > 0) ? 'filled' : 'canceled';
      ord.note = verify.note;
      flush();
      return 'settled';
    }
    if (verify.kind === 'working') {
      if (verify.filledQty > ord.filledQty) {
        ord.filledQty = verify.filledQty;
        st.lastSettleAt = verifiedAt;
      }
      ord.status = 'canceling';
      ord.note = '撤单后委托仍在簿，等待下一轮确认';
      ord.cancelPendingAt ??= verifiedAt;
      flush();
      return 'pending';
    }
    // verify.kind === 'absent' | 'unknown' -> 撤单查无待核保护！严禁在未核清前补挂新单或发 IOC 防双倍对冲！
    ord.status = 'unknown';
    if (verify.kind === 'absent') ord.absentChecks++;
    ord.note = `撤单后核单未决（${verify.kind === 'absent' ? '查无此单' : scrub(verify.reason)}），保留待核`;
    st.phase = 'pending_reconcile';
    flush();
    return 'pending';
  }

  /**
   * 双边开仓只有两条腿都确认在簿时才保留；缺腿、对侧未核清、待人工或停止开仓时撤掉在簿的腿。
   * 双边平仓在对侧未核清或待人工时也撤，否则一腿先平会把已对冲仓位变成单边；只够抵减已确认敞口的平仓单保留。
   */
  async function cancelUnpairedQuotes(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState, haltOpens = false): Promise<void> {
    const active = st.orders.filter(o => isOrderActiveOrPending(o.status));
    const attention = st.phase === 'attention';
    if (!attention && !haltOpens && active.length > 1 && active.every(o => o.status === 'resting')) {
      for (const ord of active) {
        delete ord.cancelPendingAt;
        delete ord.cancelNotSentCount;
      }
      return;
    }
    const unresolved = active.some(o => o.status === 'unknown' || o.status === 'sending');
    for (const ord of active) {
      if (ord.status !== 'resting' && ord.status !== 'canceling') continue;
      if (ord.purpose === 'dual_close') {
        if (!attention && !unresolved) continue;
        const net = computeConfirmedNetInventory(pair, st).netUnhedgedBase;
        const remaining = (ord.side === 'buy' ? 1 : -1) * (ord.qty - ord.filledQty) * (ord.leg === 'hl' ? 1 : pair.ratio ?? 1);
        if (Math.sign(remaining) === -Math.sign(net) && Math.abs(remaining) <= Math.abs(net) + 1e-9) {
          delete ord.cancelPendingAt;
          continue;
        }
      } else if (ord.purpose !== 'dual_open') {
        continue;
      }
      await cancelAndVerifyRestingOrder(pair, st, ord);
    }
    if (attention) {
      st.phase = 'attention';
      flush();
    }
  }

  function lighterShardPositionsOf(pair: DoubleMakerPairSpec, st: DoubleMakerPairRuntimeState): Map<number, number> {
    if (pair.closeOnly) ensureCloseAnchorsLatched(pair, st);
    return shardPositionsOfState(st);
  }

  /**
   * 为 Lighter 委托选择目标子账户分片：
   * - 只要任一子账户持有与本次委托相反方向的实仓（无论是否 reduceOnly），一律定向路由至该持仓子账户平旧仓，
   *   严防 reduceOnly 落入空仓分片被拒，以及非 reduceOnly 反向单在 A 留多、B 开空导致跨子号总敞口翻倍；
   * - 若是 reduceOnly 且反方向持仓分散在多个分片，将单笔委托量钳位到最大反方向分片的实际持仓上限，逐分片平齐。
   */
  function selectLighterTargetShard(
    pair: DoubleMakerPairSpec,
    st: DoubleMakerPairRuntimeState,
    side: 'buy' | 'sell',
    desiredQty: number,
    reduceOnly: boolean,
  ): { accountIndex?: number; qty: number } {
    const byShard = lighterShardPositionsOf(pair, st);
    const opposite: Array<{ accountIndex: number; absQty: number }> = [];
    for (const [idx, signedPos] of byShard.entries()) {
      if (side === 'buy' && signedPos < -1e-9) opposite.push({ accountIndex: idx, absQty: Math.abs(signedPos) });
      else if (side === 'sell' && signedPos > 1e-9) opposite.push({ accountIndex: idx, absQty: signedPos });
    }
    if (opposite.length === 0) {
      if (reduceOnly && byShard.size > 0) {
        return { qty: 0 };
      }
      return { qty: desiredQty };
    }
    opposite.sort((a, b) => b.absQty - a.absQty);
    const fullCover = opposite.find(item => item.absQty >= desiredQty - 1e-9);
    if (fullCover) {
      return { accountIndex: fullCover.accountIndex, qty: desiredQty };
    }
    const best = opposite[0]!;
    if (reduceOnly) {
      const dec = pair.lighterMarket.sizeDecimals ?? 4;
      return {
        accountIndex: best.accountIndex,
        qty: roundToDecimals(Math.min(desiredQty, best.absQty), dec, 'floor'),
      };
    }
    return { accountIndex: best.accountIndex, qty: desiredQty };
  }

  async function placePassiveLegOrder(
    pair: DoubleMakerPairSpec,
    st: DoubleMakerPairRuntimeState,
    params: {
      leg: DoubleMakerLegId;
      side: 'buy' | 'sell';
      qty: number;
      limit: number;
      reduceOnly: boolean;
      purpose: DoubleMakerOrderIntent['purpose'];
      accountIndex?: number;
      /** 增仓单的盘口截止时刻，实际发送前再核一次；减险与平仓单不传。 */
      quoteDeadline?: number;
    },
  ): Promise<DoubleMakerOrderIntent | null> {
    const trader = traderOf(params.leg);
    if (!trader.placeAlo) {
      st.phase = 'attention';
      st.attentionReason = `${params.leg} 连接器未实现被动 Post-Only 挂单（placeAlo）`;
      flush();
      return null;
    }
    let resolvedAccountIndex = params.accountIndex;
    let resolvedQty = params.qty;
    if (params.leg === 'lighter' && resolvedAccountIndex === undefined) {
      const routed = selectLighterTargetShard(pair, st, params.side, params.qty, params.reduceOnly);
      resolvedAccountIndex = routed.accountIndex;
      resolvedQty = routed.qty;
      if (!(resolvedQty > 0)) return null;
    }
    const createdAt = now();
    const prevNextClientId = runtime.nextClientId;
    const clientId = allocateClientId();
    const intent: DoubleMakerOrderIntent = {
      clientId,
      pairKey: pair.pairKey,
      leg: params.leg,
      venue: venueKindOf(pair, params.leg),
      symbol: marketOf(pair, params.leg).coin ?? marketOf(pair, params.leg).symbol,
      side: params.side,
      qty: resolvedQty,
      limit: params.limit,
      reduceOnly: params.reduceOnly,
      purpose: params.purpose,
      status: 'sending',
      filledQty: 0,
      avgPrice: null,
      oid: null,
      createdAt,
      sentAt: createdAt,
      lastQueryAt: null,
      absentChecks: 0,
      note: '准备发被动挂单',
      ...(resolvedAccountIndex !== undefined ? { accountIndex: resolvedAccountIndex } : {}),
    };
    const lifetimeMs = orderLifetimeMs(intent, trader.postOnlyExpiryMs);
    intent.liveUntil = createdAt + lifetimeMs + SEND_DELAY_MARGIN_MS;
    // L095 / L212：发单前同步落盘意图与进度；落盘失败抛错即中止发单并回滚内存意图。
    try {
      persistIntentOrRollback(st, intent);
    } catch (error) {
      runtime.nextClientId = prevNextClientId;
      throw error;
    }

    const { quoteDeadline } = params;
    const beforeSend = quoteDeadline === undefined ? undefined : () => {
      if (now() > quoteDeadline) throw new Error('盘口已过有效期');
    };
    const outcome: AloPlaceOutcome = await trader.placeAlo(toVenueOrder(pair, intent, true, beforeSend), defaultSignalFor);
    if (params.leg === 'lighter' && options.lighterTrader.boundAccountOf) {
      const bound = options.lighterTrader.boundAccountOf(clientId);
      if (bound !== null) intent.accountIndex = bound;
    }
    if (outcome.sendAt !== undefined) {
      intent.sentAt = outcome.sendAt;
      intent.liveUntil = outcome.sendAt + lifetimeMs;
    }

    if ((outcome.kind === 'filled' && !validCumulative(intent, outcome.filledQty))
      || (outcome.kind === 'rejected' && !validCumulative(intent, 0))) {
      intent.status = 'unknown';
      intent.note = quantityConflict(intent).reason;
      st.phase = 'pending_reconcile';
    } else if (outcome.kind === 'resting') {
      if (outcome.observedFilledQty) noteEvidence(intent, { kind: 'unknown', active: true, reason: outcome.note, observedFilledQty: outcome.observedFilledQty });
      intent.status = 'resting';
      intent.oid = outcome.oid;
      intent.note = outcome.note;
      if (params.purpose === 'passive_rebalance' || params.reduceOnly) st.reduceLocalRejects = 0;
    } else if (outcome.kind === 'filled') {
      intent.status = 'filled';
      intent.filledQty = outcome.filledQty;
      intent.avgPrice = outcome.avgPrice ?? params.limit;
      intent.oid = outcome.oid;
      intent.note = outcome.note;
      if (outcome.filledQty > 0) st.lastSettleAt = now();
      if (params.purpose === 'passive_rebalance' || params.reduceOnly) st.reduceLocalRejects = 0;
    } else if (outcome.kind === 'rejected') {
      intent.status = outcome.notSent ? 'not_sent' : 'rejected';
      intent.note = outcome.note;
      if (outcome.notSent && (params.purpose === 'passive_rebalance' || params.reduceOnly)) {
        st.reduceLocalRejects++;
        if (st.reduceLocalRejects >= cfg.maxReduceLocalRejects) {
          st.phase = 'attention';
          st.attentionReason = `减险/配平挂单连续本地未发出达上限（${st.reduceLocalRejects} 次，L084）：${outcome.note}`;
        }
      }
    } else {
      noteEvidence(intent, outcome);
      intent.status = 'unknown';
      intent.note = outcome.reason;
      st.phase = 'pending_reconcile';
    }
    flush();
    return intent;
  }

  async function placeBoundedIocHedge(
    pair: DoubleMakerPairSpec,
    st: DoubleMakerPairRuntimeState,
    params: {
      leg: DoubleMakerLegId;
      side: 'buy' | 'sell';
      qty: number;
      limit: number;
      reduceOnly: boolean;
      accountIndex?: number;
    },
  ): Promise<void> {
    const trader = traderOf(params.leg);
    let resolvedAccountIndex = params.accountIndex;
    let resolvedQty = params.qty;
    if (params.leg === 'lighter' && resolvedAccountIndex === undefined) {
      const routed = selectLighterTargetShard(pair, st, params.side, params.qty, params.reduceOnly);
      resolvedAccountIndex = routed.accountIndex;
      resolvedQty = routed.qty;
      if (!(resolvedQty > 0)) return;
    }
    const createdAt = now();
    const prevNextClientId = runtime.nextClientId;
    const clientId = allocateClientId();
    const intent: DoubleMakerOrderIntent = {
      clientId,
      pairKey: pair.pairKey,
      leg: params.leg,
      venue: venueKindOf(pair, params.leg),
      symbol: marketOf(pair, params.leg).coin ?? marketOf(pair, params.leg).symbol,
      side: params.side,
      qty: resolvedQty,
      limit: params.limit,
      reduceOnly: params.reduceOnly,
      purpose: 'ioc_fallback',
      status: 'sending',
      filledQty: 0,
      avgPrice: null,
      oid: null,
      createdAt,
      sentAt: createdAt,
      lastQueryAt: null,
      absentChecks: 0,
      note: '超时/止损降级有界 IOC 配平',
      ...(resolvedAccountIndex !== undefined ? { accountIndex: resolvedAccountIndex } : {}),
    };
    intent.liveUntil = createdAt + orderLifetimeMs(intent) + SEND_DELAY_MARGIN_MS;
    const prevPhase = st.phase;
    st.phase = 'ioc_hedging';
    try {
      persistIntentOrRollback(st, intent);
    } catch (error) {
      st.phase = prevPhase;
      runtime.nextClientId = prevNextClientId;
      throw error;
    }

    const raw: OrderOutcome = await trader.place(toVenueOrder(pair, intent, true), defaultSignalFor);
    const outcome = raw.kind === 'done' && !validCumulative(intent, raw.filledQty) ? quantityConflict(intent) : raw;
    if (params.leg === 'lighter' && options.lighterTrader.boundAccountOf) {
      const bound = options.lighterTrader.boundAccountOf(clientId);
      if (bound !== null) intent.accountIndex = bound;
    }

    if (outcome.kind === 'unknown') {
      noteEvidence(intent, outcome);
      intent.status = 'unknown';
      intent.note = outcome.reason;
      st.phase = 'pending_reconcile';
      flush();
      return;
    }

    if (outcome.notSent) {
      intent.status = 'not_sent';
      intent.note = outcome.note;
      st.reduceLocalRejects++;
      if (st.reduceLocalRejects >= cfg.maxReduceLocalRejects) {
        st.phase = 'attention';
        st.attentionReason = `IOC 兜底配平单连续本地未发出达上限（${st.reduceLocalRejects} 次，L084）：${outcome.note}`;
      }
      flush();
      return;
    }

    st.reduceLocalRejects = 0;
    st.iocAttempts++;
    intent.filledQty = outcome.filledQty;
    if (outcome.filledQty > 0) st.lastSettleAt = now();
    intent.avgPrice = outcome.avgPrice ?? (outcome.filledQty > 0 ? params.limit : null);
    intent.status = outcome.rejected ? 'rejected' : outcome.filledQty > 0 ? 'filled' : 'canceled';
    intent.note = outcome.note;
    flush();
  }

  async function stepPair(pair: DoubleMakerPairSpec, ctx: DoubleMakerStepContext): Promise<DoubleMakerPairRuntimeState> {
    if (evidenceDirty) flush();
    const inferred = inferPairVenues(pair.pairKey);
    const resolvedHlVenue = pair.hlVenue ?? inferred.hlVenue ?? 'xyz';
    const resolvedLtVenue = pair.lighterVenue ?? inferred.lighterVenue ?? 'lighter';
    const unitProblem = pairUnitProblem(
      { venue: resolvedHlVenue, symbol: pair.hlMarket.symbol, coin: pair.hlMarket.coin },
      { venue: resolvedLtVenue, symbol: pair.lighterMarket.symbol, coin: pair.lighterMarket.coin },
      pair.ratio ?? 1,
    );
    if (unitProblem) {
      throw new DoubleMakerConfigError(unitProblem);
    }
    const st = ensurePairState(pair);
    st.hlVenue = resolvedHlVenue;
    st.lighterVenue = resolvedLtVenue;
    if (pair.closeOnly) {
      ensureCloseAnchorsLatched(pair, st);
    } else if (st.closeAnchored || st.closeAnchorHlBase !== undefined || st.closeAnchorLtBase !== undefined || st.closeAnchorLtByShard) {
      foldCloseAnchorsIntoSettled(pair, st, false);
      flush();
    }
    const preQuotes = ctx.quotes[pair.pairKey];
    if (preQuotes?.hl && preQuotes.hl.bid > 0 && preQuotes.hl.ask >= preQuotes.hl.bid) {
      st.lastHlMidPx = 0.5 * (preQuotes.hl.bid + preQuotes.hl.ask);
    }
    if (preQuotes?.lighter && preQuotes.lighter.bid > 0 && preQuotes.lighter.ask >= preQuotes.lighter.bid) {
      st.lastLtMidPx = 0.5 * (preQuotes.lighter.bid + preQuotes.lighter.ask);
    }
    if (st.phase === 'attention' && !st.orders.some(o => isOrderActiveOrPending(o.status))) return cloneState(runtime).pairs[pair.pairKey]!;

    // 1. 先核对全部在途/在簿/未知委托。
    await reconcileActiveOrders(pair, st);
    if (st.phase === 'attention') {
      flush();
      await cancelUnpairedQuotes(pair, st);
      return cloneState(runtime).pairs[pair.pairKey]!;
    }
    const hasUnknown = st.orders.some(o => o.status === 'unknown' || o.status === 'sending');
    if (hasUnknown) {
      st.phase = 'pending_reconcile';
      flush();
      await cancelUnpairedQuotes(pair, st);
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    const currentNow = now();
    const ratio = pair.ratio ?? 1;
    const pairQuotes = ctx.quotes[pair.pairKey];
    const hlQuote = pairQuotes?.hl ?? null;
    const ltQuote = pairQuotes?.lighter ?? null;
    const hlMakerFee = pair.hlMakerFeeBps ?? 0;
    const ltMakerFee = pair.lighterMakerFeeBps ?? 0.28;
    const eqBasis = pair.equilibriumBasisBps ?? 0;

    // 2. 计算当前已确认成交的净未配平敞口。
    let inv = computeConfirmedNetInventory(pair, st);

    if (inv.netUnhedgedBase !== 0) {
      st.unhedgedSinceAt ??= currentNow;

      // 先撤销任何会继续扩大同方向未配平敞口的挂单，严防单边越积越大。
      for (const ord of st.orders) {
        if (ord.status !== 'resting' && ord.status !== 'canceling') continue;
        const ordSignedInHl = (ord.side === 'buy' ? 1 : -1) * (ord.leg === 'hl' ? 1 : ratio);
        if (Math.sign(ordSignedInHl) === Math.sign(inv.netUnhedgedBase)) {
          const settled = await cancelAndVerifyRestingOrder(pair, st, ord);
          if (settled === 'pending') return cloneState(runtime).pairs[pair.pairKey]!;
        }
      }

      inv = computeConfirmedNetInventory(pair, st);
      if (inv.netUnhedgedBase === 0) {
        settleIfFlat(pair, st);
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      const deficitLeg: DoubleMakerLegId = inv.dominantLeg === 'hl' ? 'lighter' : 'hl';
      const deficitMarket = marketOf(pair, deficitLeg);
      const deficitQuote = deficitLeg === 'hl' ? hlQuote : ltQuote;
      const needSide: 'buy' | 'sell' = inv.netUnhedgedBase < 0 ? 'buy' : 'sell';
      const rawDeficitQty = deficitLeg === 'hl' ? Math.abs(inv.netUnhedgedBase) : Math.abs(inv.netUnhedgedBase) / ratio;
      const deficitDec = deficitMarket.sizeDecimals ?? 4;
      // L054：向下取整到步长，绝不跨越平衡点过量反向开仓。
      const targetHedgeQty = roundToDecimals(rawDeficitQty, deficitDec, 'floor');
      if (targetHedgeQty <= 0) {
        settleIfFlat(pair, st);
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      const currentLegPos = expectedLegPositionSize(pair, st, deficitLeg);
      const exchangeReduceOnly = Boolean(
        pair.closeOnly
        || (needSide === 'buy' && currentLegPos < -1e-9 && targetHedgeQty <= Math.abs(currentLegPos) + 1e-9)
        || (needSide === 'sell' && currentLegPos > 1e-9 && targetHedgeQty <= currentLegPos + 1e-9),
      );

      // L084：减险配平不要求开仓新鲜度门禁，只要有正的对手盘口价格即可算出保护限价或被动保留价。
      if (!deficitQuote || !(deficitQuote.bid > 0 && deficitQuote.ask >= deficitQuote.bid)) {
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      const deficitMidInHl = 0.5 * (deficitQuote.bid + deficitQuote.ask) * (deficitLeg === 'hl' ? 1 : ratio);
      const unhedgedUsd = Math.abs(inv.netUnhedgedBase) * deficitMidInHl;
      const unhedgedElapsedMs = currentNow - st.unhedgedSinceAt;
      const timedOut = unhedgedElapsedMs >= cfg.maxUnhedgedSec * 1_000;

      let adverseBps = 0;
      if (inv.leadSideAvgPxInHl !== null && inv.leadSideAvgPxInHl > 0) {
        const oppTouchInHl = (needSide === 'buy' ? deficitQuote.ask : deficitQuote.bid) * (deficitLeg === 'hl' ? 1 : ratio);
        adverseBps = needSide === 'buy'
          ? ((oppTouchInHl - inv.leadSideAvgPxInHl) / inv.leadSideAvgPxInHl) * 10_000
          : ((inv.leadSideAvgPxInHl - oppTouchInHl) / inv.leadSideAvgPxInHl) * 10_000;
      }
      const stoppedOut = adverseBps >= cfg.stopLossBps;

      const activeDeficitOrders = st.orders.filter(o => o.leg === deficitLeg && (o.status === 'resting' || o.status === 'canceling'));

      if (timedOut || stoppedOut) {
        // 3A. 超时或触及止损：先彻底撤销并核清对侧在簿被动挂单，严防被动单与 IOC 单同时成交造成双倍对冲（L212）！
        if (activeDeficitOrders.length > 0) {
          st.phase = 'canceling_for_ioc';
          flush();
          for (const resting of activeDeficitOrders) {
            const settled = await cancelAndVerifyRestingOrder(pair, st, resting);
            if (settled === 'pending') return cloneState(runtime).pairs[pair.pairKey]!;
          }
          inv = computeConfirmedNetInventory(pair, st);
          const remRaw = deficitLeg === 'hl' ? Math.abs(inv.netUnhedgedBase) : Math.abs(inv.netUnhedgedBase) / ratio;
          const remQty = inv.netUnhedgedBase === 0 ? 0 : roundToDecimals(remRaw, deficitDec, 'floor');
          if (remQty <= 0) {
            settleIfFlat(pair, st);
            return cloneState(runtime).pairs[pair.pairKey]!;
          }
        }

        const remRawAfterCancel = deficitLeg === 'hl' ? Math.abs(inv.netUnhedgedBase) : Math.abs(inv.netUnhedgedBase) / ratio;
        const iocQty = roundToDecimals(remRawAfterCancel, deficitDec, 'floor');
        if (iocQty <= 0) {
          settleIfFlat(pair, st);
          return cloneState(runtime).pairs[pair.pairKey]!;
        }
        if (st.iocAttempts >= cfg.maxIocAttempts) {
          st.phase = 'attention';
          st.attentionReason = `超时降级 IOC 配平尝试已耗尽（${st.iocAttempts}/${cfg.maxIocAttempts} 次），剩余敞口交人工核对`;
          flush();
          return cloneState(runtime).pairs[pair.pairKey]!;
        }

        // 配平单按 reduceOnly: true 走 L084 风控豁免核验（确保高潜在杠杆下仍放行配平）。
        const riskCheck = evaluateDoubleMakerRiskCaps({
          equityUsd: ctx.equityUsd,
          symbol: pair.symbol,
          proposedNotionalUsd: iocQty * (needSide === 'buy' ? deficitQuote.ask : deficitQuote.bid),
          reduceOnly: true,
          livePositions: mergeLivePositionsWithSelfFloor(pair, ctx),
          restingOpenOrders: [...(ctx.externalRestingOrders ?? []), ...collectAllEngineRestingOrders()],
          config: cfg,
        });
        st.lastRiskBlock = riskCheck.allowed ? null : riskCheck;
        if (!riskCheck.allowed) {
          flush();
          return cloneState(runtime).pairs[pair.pairKey]!;
        }

        const priceDec = deficitMarket.priceDecimals ?? 2;
        const isDeficitHl = deficitLeg === 'hl' || isHyperliquidVenue(deficitMarket.venue);
        const rawIocLimit = needSide === 'buy'
          ? deficitQuote.ask * (1 + cfg.iocSlippageBps / 10_000)
          : Math.max(isDeficitHl ? hyperliquidTickAt(deficitQuote.bid, priceDec) : tickOf(deficitMarket), deficitQuote.bid * (1 - cfg.iocSlippageBps / 10_000));
        const iocLimit = isDeficitHl
          ? roundHyperliquidPrice(rawIocLimit, priceDec, needSide === 'buy')
          : (needSide === 'buy'
            ? roundToDecimals(rawIocLimit, priceDec, 'ceil')
            : Math.max(tickOf(deficitMarket), roundToDecimals(rawIocLimit, priceDec, 'floor')));
        if (!exchangeReduceOnly && (
          iocQty < (deficitMarket.minBase || 0) - 1e-9
          || (deficitMarket.minQuote > 0 && iocQty * iocLimit + 1e-9 < deficitMarket.minQuote)
        )) {
          st.phase = 'attention';
          st.attentionReason = `待配平尾量 ${iocQty} 低于 ${deficitMarket.symbol} 最小委托门槛（minBase=${deficitMarket.minBase}, minQuote=${deficitMarket.minQuote}），交人工核对`;
          flush();
          return cloneState(runtime).pairs[pair.pairKey]!;
        }

        await placeBoundedIocHedge(pair, st, {
          leg: deficitLeg,
          side: needSide,
          qty: iocQty,
          limit: iocLimit,
          reduceOnly: exchangeReduceOnly,
        });

        const afterIoc = computeConfirmedNetInventory(pair, st);
        if (afterIoc.netUnhedgedBase === 0 && !st.orders.some(o => o.status === 'unknown')) {
          settleIfFlat(pair, st);
        } else if (st.iocAttempts >= cfg.maxIocAttempts && st.phase !== 'pending_reconcile') {
          st.phase = 'attention';
          st.attentionReason = `超时降级 IOC 配平尝试已耗尽（${st.iocAttempts}/${cfg.maxIocAttempts} 次），剩余敞口交人工核对`;
          flush();
        }
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      // 3B. 未超时且未触止损：不吃 Taker，按净库存偏置内移对侧被动挂单保留价等待被动配平！
      st.phase = 'passive_rebalance';
      const skewBps = computeInventorySkewBps(unhedgedUsd, cfg.clipNotionalUsd, cfg);
      st.lastSkewBps = skewBps;

      const totalMakerFeeBps = hlMakerFee + ltMakerFee;
      const targetGrossEdgeBps = cfg.minEdgeBps + totalMakerFeeBps;
      const leadAnchorOnDeficit = inv.leadSideAvgPxInHl !== null
        ? (deficitLeg === 'hl' ? inv.leadSideAvgPxInHl : inv.leadSideAvgPxInHl / ratio)
        : 0.5 * (deficitQuote.bid + deficitQuote.ask);
      // 无偏置时的目标配平价 vs 加上 +skewBps 向对手盘口内移后的保留价：
      // 买单配平：内移 = 提高买价（更贴近卖一，成交率上升），严格钳位 <= bestAsk - tick 保持 Post-Only；
      // 卖单配平：内移 = 降低卖价（更贴近买一，成交率上升），严格钳位 >= bestBid + tick 保持 Post-Only。
      const unskewedReservation = needSide === 'buy'
        ? leadAnchorOnDeficit * (1 - targetGrossEdgeBps / 10_000)
        : leadAnchorOnDeficit * (1 + targetGrossEdgeBps / 10_000);
      const skewedRawReservation = needSide === 'buy'
        ? unskewedReservation * (1 + skewBps / 10_000)
        : unskewedReservation * (1 - skewBps / 10_000);
      const isDeficitHl = deficitLeg === 'hl' || isHyperliquidVenue(deficitMarket.venue);
      const skewedPassivePrice = needSide === 'buy'
        ? roundPassiveBuyPrice(skewedRawReservation, deficitQuote.ask, deficitMarket, isDeficitHl)
        : roundPassiveSellPrice(skewedRawReservation, deficitQuote.bid, deficitMarket, isDeficitHl);

      const existing = activeDeficitOrders[0] ?? null;
      if (existing) {
        const remExisting = Math.max(0, existing.qty - existing.filledQty);
        const driftBps = (Math.abs(existing.limit - skewedPassivePrice) / Math.max(1e-9, existing.limit)) * 10_000;
        const sideMismatch = existing.side !== needSide;
        const qtyMismatch = Math.abs(remExisting - targetHedgeQty) > sizeStepOf(deficitMarket) + 1e-9;
        if (!sideMismatch && !qtyMismatch && driftBps < cfg.requoteDriftBps) {
          delete existing.cancelPendingAt;
          delete existing.cancelNotSentCount;
          flush();
          return cloneState(runtime).pairs[pair.pairKey]!;
        }
        const settled = await cancelAndVerifyRestingOrder(pair, st, existing);
        if (settled === 'pending') return cloneState(runtime).pairs[pair.pairKey]!;
        inv = computeConfirmedNetInventory(pair, st);
        if (inv.netUnhedgedBase === 0) {
          settleIfFlat(pair, st);
          return cloneState(runtime).pairs[pair.pairKey]!;
        }
      }

      const postCancelRaw = deficitLeg === 'hl' ? Math.abs(inv.netUnhedgedBase) : Math.abs(inv.netUnhedgedBase) / ratio;
      const postCancelQty = roundToDecimals(postCancelRaw, deficitDec, 'floor');
      if (postCancelQty <= 0) return cloneState(runtime).pairs[pair.pairKey]!;
      if (!exchangeReduceOnly && (
        postCancelQty < (deficitMarket.minBase || 0) - 1e-9
        || (deficitMarket.minQuote > 0 && postCancelQty * skewedPassivePrice + 1e-9 < deficitMarket.minQuote)
      )) {
        st.phase = 'attention';
        st.attentionReason = `待配平尾量 ${postCancelQty} 低于 ${deficitMarket.symbol} 最小委托门槛（minBase=${deficitMarket.minBase}, minQuote=${deficitMarket.minQuote}），交人工核对`;
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      const rebalanceRisk = evaluateDoubleMakerRiskCaps({
        equityUsd: ctx.equityUsd,
        symbol: pair.symbol,
        proposedNotionalUsd: postCancelQty * skewedPassivePrice,
        reduceOnly: true,
        livePositions: mergeLivePositionsWithSelfFloor(pair, ctx),
        restingOpenOrders: [...(ctx.externalRestingOrders ?? []), ...collectAllEngineRestingOrders()],
        config: cfg,
      });
      st.lastRiskBlock = rebalanceRisk.allowed ? null : rebalanceRisk;
      if (!rebalanceRisk.allowed) {
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }

      await placePassiveLegOrder(pair, st, {
        leg: deficitLeg,
        side: needSide,
        qty: postCancelQty,
        limit: skewedPassivePrice,
        reduceOnly: exchangeReduceOnly,
        purpose: 'passive_rebalance',
      });
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    // 4. 当前已平衡（netUnhedgedBase === 0）：若已有双边挂单在簿则继续等待。
    st.unhedgedSinceAt = null;
    st.lastSkewBps = 0;
    st.iocAttempts = 0;
    if (st.orders.some(o => isOrderActiveOrPending(o.status))) {
      st.phase = 'quoting_dual';
      flush();
      await cancelUnpairedQuotes(pair, st, ctx.haltOpens);
      const activeDual = st.orders.filter(o => isOrderActiveOrPending(o.status));
      if (activeDual.length === 0 && (st.phase as DoubleMakerPhase) !== 'attention') {
        const postCancelInv = computeConfirmedNetInventory(pair, st);
        if (postCancelInv.netUnhedgedBase !== 0) {
          st.unhedgedSinceAt ??= currentNow;
          st.phase = 'passive_rebalance';
          flush();
        } else {
          settleIfFlat(pair, st);
        }
        return cloneState(runtime).pairs[pair.pairKey]!;
      }
      if (
        !ctx.haltOpens
        && (st.phase as DoubleMakerPhase) !== 'attention'
        && activeDual.length > 1
        && activeDual.every(o => o.status === 'resting')
        && hlQuote && ltQuote
        && hlQuote.bid > 0 && hlQuote.ask >= hlQuote.bid
        && ltQuote.bid > 0 && ltQuote.ask >= ltQuote.bid
      ) {
        const curHlMid = 0.5 * (hlQuote.bid + hlQuote.ask);
        const curLtMidScaled = 0.5 * (ltQuote.bid + ltQuote.ask) * ratio;
        const curRefMid = 0.5 * (curHlMid + curLtMidScaled);
        const totalFee = hlMakerFee + ltMakerFee;
        const halfOff = Math.max(0, 0.5 * (cfg.minEdgeBps + totalFee));
        const hlOrd = activeDual.find(o => o.leg === 'hl') ?? null;
        const ltOrd = activeDual.find(o => o.leg === 'lighter') ?? null;
        let needRequote = false;
        if (hlOrd && ltOrd && curRefMid > 0) {
          const curBasisBps = ((curHlMid - curLtMidScaled) / curRefMid) * 10_000 - eqBasis;
          const desiredHlSide: 'buy' | 'sell' = pair.closeOnly ? hlOrd.side : (curBasisBps >= 0 ? 'sell' : 'buy');
          const targetHlPx = hlOrd.side === 'sell'
            ? roundPassiveSellPrice(Math.max(hlQuote.ask, curRefMid * (1 + halfOff / 10_000)), hlQuote.bid, pair.hlMarket, true)
            : roundPassiveBuyPrice(Math.min(hlQuote.bid, curRefMid * (1 - halfOff / 10_000)), hlQuote.ask, pair.hlMarket, true);
          const curLtRefMid = curRefMid / ratio;
          const targetLtPx = ltOrd.side === 'sell'
            ? roundPassiveSellPrice(Math.max(ltQuote.ask, curLtRefMid * (1 + halfOff / 10_000)), ltQuote.bid, pair.lighterMarket, false)
            : roundPassiveBuyPrice(Math.min(ltQuote.bid, curLtRefMid * (1 - halfOff / 10_000)), ltQuote.ask, pair.lighterMarket, false);
          const hlDrift = (Math.abs(hlOrd.limit - targetHlPx) / Math.max(1e-9, hlOrd.limit)) * 10_000;
          const ltDrift = (Math.abs(ltOrd.limit - targetLtPx) / Math.max(1e-9, ltOrd.limit)) * 10_000;
          const curGrossEdge = hlOrd.side === 'sell'
            ? ((hlOrd.limit - ltOrd.limit * ratio) / curRefMid) * 10_000 - eqBasis
            : ((ltOrd.limit * ratio - hlOrd.limit) / curRefMid) * 10_000 + eqBasis;
          const curNetEdge = curGrossEdge - totalFee;
          const sideFlipped = !pair.closeOnly && desiredHlSide !== hlOrd.side && Math.abs(curBasisBps) >= cfg.minEdgeBps;
          needRequote = hlDrift >= cfg.requoteDriftBps
            || ltDrift >= cfg.requoteDriftBps
            || (!pair.closeOnly && curNetEdge < -1e-6)
            || sideFlipped;
        }
        if (needRequote) {
          for (const ord of activeDual) {
            await cancelAndVerifyRestingOrder(pair, st, ord);
          }
          const postCancelInv = computeConfirmedNetInventory(pair, st);
          if (postCancelInv.netUnhedgedBase !== 0 && (st.phase as DoubleMakerPhase) === 'quoting_dual') {
            st.unhedgedSinceAt ??= currentNow;
            st.phase = 'passive_rebalance';
            flush();
          } else if (postCancelInv.netUnhedgedBase === 0 && !st.orders.some(o => isOrderActiveOrPending(o.status))) {
            settleIfFlat(pair, st);
          }
        }
      }
      return cloneState(runtime).pairs[pair.pairKey]!;
    }
    if (st.orders.length > 0) {
      // 周期收尾：把已配平的本轮成交并入结算底数并清空委托，下一步再重新报价，避免同一步内连续开新仓。
      settleIfFlat(pair, st);
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    if (!hlQuote || !ltQuote || !(hlQuote.bid > 0 && hlQuote.ask >= hlQuote.bid) || !(ltQuote.bid > 0 && ltQuote.ask >= ltQuote.bid)) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    const isCloseOnly = Boolean(pair.closeOnly);
    if (!isCloseOnly && (ctx.haltOpens || currentNow < (st.secondLegFailure?.retryAt ?? 0))) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }
    // 开仓要求双侧盘口严格在有效期内；closeOnly 平仓减险按 L084 豁免报价新鲜度拦截。
    if (!isCloseOnly && (currentNow - hlQuote.at > cfg.maxQuoteAgeMs || currentNow - ltQuote.at > cfg.maxQuoteAgeMs)) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    const hlMid = 0.5 * (hlQuote.bid + hlQuote.ask);
    const ltMidScaled = 0.5 * (ltQuote.bid + ltQuote.ask) * ratio;
    const refMid = 0.5 * (hlMid + ltMidScaled);
    if (!isCloseOnly && (Math.abs(hlMid - ltMidScaled) / Math.max(1e-9, Math.min(hlMid, ltMidScaled))) * 10_000 > IDENTITY_MAX_GAP_BPS) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    let hlSide: 'buy' | 'sell';
    let ltSide: 'buy' | 'sell';
    let hlQty: number;
    let ltQty: number;
    let closeLighterAccountIndex: number | undefined;

    if (isCloseOnly) {
      ensureCloseAnchorsLatched(pair, st);
      const existingHl = (st.closeAnchorHlBase ?? 0) + (st.settledHlBase ?? 0);
      const existingLt = (st.closeAnchorLtBase ?? 0) + (st.settledLtBase ?? 0);
      if (Math.abs(existingHl) <= 1e-9 || Math.abs(existingLt) <= 1e-9 || Math.sign(existingHl) === Math.sign(existingLt)) {
        foldCloseAnchorsIntoSettled(pair, st, true);
        st.phase = 'idle';
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }
      hlSide = existingHl > 0 ? 'sell' : 'buy';
      ltSide = existingLt > 0 ? 'sell' : 'buy';
      // 多分片平仓：若已知各分片持仓，按单分片实际持仓上限对齐双腿切片，确保 reduceOnly 100% 命中该持仓分片。
      const routedShard = selectLighterTargetShard(pair, st, ltSide, Math.abs(existingLt), true);
      if (!(routedShard.qty > 0)) {
        st.phase = 'idle';
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }
      closeLighterAccountIndex = routedShard.accountIndex;
      const maxBase = Math.min(Math.abs(existingHl), routedShard.qty * ratio, cfg.clipNotionalUsd / refMid);
      const sized = floorCommonQty(maxBase, pair.hlMarket, pair.lighterMarket, ratio);
      if (!sized) {
        st.phase = 'idle';
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }
      hlQty = sized.hlQty;
      ltQty = sized.ltQty;
    } else {
      const basisBps = ((hlMid - ltMidScaled) / refMid) * 10_000 - eqBasis;
      hlSide = basisBps >= 0 ? 'sell' : 'buy';
      ltSide = hlSide === 'sell' ? 'buy' : 'sell';
      const sized = floorCommonQty(cfg.clipNotionalUsd / refMid, pair.hlMarket, pair.lighterMarket, ratio);
      if (!sized) {
        st.phase = 'idle';
        flush();
        return cloneState(runtime).pairs[pair.pairKey]!;
      }
      hlQty = sized.hlQty;
      ltQty = sized.ltQty;
    }

    const totalMakerFeeBps = hlMakerFee + ltMakerFee;
    const halfOffsetBps = Math.max(0, 0.5 * (cfg.minEdgeBps + totalMakerFeeBps));
    const hlPassivePx = hlSide === 'sell'
      ? roundPassiveSellPrice(Math.max(hlQuote.ask, refMid * (1 + halfOffsetBps / 10_000)), hlQuote.bid, pair.hlMarket, true)
      : roundPassiveBuyPrice(Math.min(hlQuote.bid, refMid * (1 - halfOffsetBps / 10_000)), hlQuote.ask, pair.hlMarket, true);
    const ltRefMid = refMid / ratio;
    const ltPassivePx = ltSide === 'sell'
      ? roundPassiveSellPrice(Math.max(ltQuote.ask, ltRefMid * (1 + halfOffsetBps / 10_000)), ltQuote.bid, pair.lighterMarket, false)
      : roundPassiveBuyPrice(Math.min(ltQuote.bid, ltRefMid * (1 - halfOffsetBps / 10_000)), ltQuote.ask, pair.lighterMarket, false);
    if (!isCloseOnly && (
      (pair.hlMarket.minQuote > 0 && hlQty * hlPassivePx + 1e-9 < pair.hlMarket.minQuote)
      || (pair.lighterMarket.minQuote > 0 && ltQty * ltPassivePx + 1e-9 < pair.lighterMarket.minQuote)
    )) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    const lockedGrossEdgeBps = hlSide === 'sell'
      ? ((hlPassivePx - ltPassivePx * ratio) / refMid) * 10_000 - eqBasis
      : ((ltPassivePx * ratio - hlPassivePx) / refMid) * 10_000 + eqBasis;
    const lockedNetEdgeBps = lockedGrossEdgeBps - totalMakerFeeBps;
    if (!isCloseOnly && lockedNetEdgeBps < cfg.minEdgeBps - 1e-6) {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    // 5. 双腿合计拟新增挂单名义额一次过两道反马丁硬帽（单币 <= 2%..5% 净值、总潜在杠杆 <= 1.25x；closeOnly 豁免 L084）。
    const proposedCombinedUsd = hlQty * hlPassivePx + ltQty * ltPassivePx;
    const riskCheck = evaluateDoubleMakerRiskCaps({
      equityUsd: ctx.equityUsd,
      symbol: pair.symbol,
      proposedNotionalUsd: proposedCombinedUsd,
      reduceOnly: isCloseOnly,
      livePositions: mergeLivePositionsWithSelfFloor(pair, ctx),
      restingOpenOrders: [...(ctx.externalRestingOrders ?? []), ...collectAllEngineRestingOrders()],
      config: cfg,
    });
    if (!riskCheck.allowed) {
      st.lastRiskBlock = riskCheck;
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }
    st.lastRiskBlock = null;

    const purpose: DoubleMakerOrderIntent['purpose'] = isCloseOnly ? 'dual_close' : 'dual_open';
    const quoteDeadline = isCloseOnly ? undefined : Math.min(hlQuote.at, ltQuote.at) + cfg.maxQuoteAgeMs;
    st.phase = 'quoting_dual';
    const hlPlaced = await placePassiveLegOrder(pair, st, {
      leg: 'hl',
      side: hlSide,
      qty: hlQty,
      limit: hlPassivePx,
      reduceOnly: isCloseOnly,
      purpose,
      quoteDeadline,
    });
    // 若首腿挂单后进入 unknown 待核或 attention，立即暂停发第二腿避免双边状态失步。
    if (!hlPlaced || (st.phase as DoubleMakerPhase) === 'pending_reconcile' || (st.phase as DoubleMakerPhase) === 'attention') {
      return cloneState(runtime).pairs[pair.pairKey]!;
    }
    if (hlPlaced.status === 'not_sent' || hlPlaced.status === 'rejected') {
      st.phase = 'idle';
      flush();
      return cloneState(runtime).pairs[pair.pairKey]!;
    }

    const ltPlaced = await placePassiveLegOrder(pair, st, {
      leg: 'lighter',
      side: ltSide,
      qty: ltQty,
      limit: ltPassivePx,
      reduceOnly: isCloseOnly,
      purpose,
      quoteDeadline,
      ...(closeLighterAccountIndex !== undefined ? { accountIndex: closeLighterAccountIndex } : {}),
    });

    if (!isCloseOnly) {
      if (ltPlaced?.status === 'resting' || ltPlaced?.status === 'filled') {
        delete st.secondLegFailure;
      } else if (!ltPlaced || ltPlaced.status === 'not_sent' || ltPlaced.status === 'rejected') {
        const count = (st.secondLegFailure?.count ?? 0) + 1;
        const failedAt = now();
        st.secondLegFailure = {
          count,
          since: st.secondLegFailure?.since ?? failedAt,
          retryAt: failedAt + Math.min(SECOND_LEG_COOLDOWN_MAX_MS, SECOND_LEG_COOLDOWN_BASE_MS * 2 ** Math.min(count - 1, 10)),
        };
      }
      flush();
    }
    await cancelUnpairedQuotes(pair, st);
    const postDualInv = computeConfirmedNetInventory(pair, st);
    if (postDualInv.netUnhedgedBase !== 0 && (st.phase as DoubleMakerPhase) === 'quoting_dual') {
      st.unhedgedSinceAt ??= currentNow;
      st.phase = 'passive_rebalance';
      flush();
    } else if (postDualInv.netUnhedgedBase === 0 && !st.orders.some(o => isOrderActiveOrPending(o.status))) {
      settleIfFlat(pair, st);
    }

    return cloneState(runtime).pairs[pair.pairKey]!;
  }

  return {
    config: () => ({ ...cfg }),
    updateConfig: patch => {
      cfg = parseDoubleMakerConfig({ ...cfg, ...patch });
      return { ...cfg };
    },
    state: () => cloneState(runtime),
    pairState: pairKey => {
      const s = runtime.pairs[pairKey];
      return s ? cloneState(runtime).pairs[pairKey]! : null;
    },
    acknowledgeAttention: pairKey => {
      const st = runtime.pairs[pairKey];
      if (!st || st.phase !== 'attention') return;
      st.attentionReason = null;
      st.reduceLocalRejects = 0;
      st.iocAttempts = 0;
      for (const ord of st.orders) {
        delete ord.cancelNotSentCount;
      }
      const hasUnknown = st.orders.some(o => o.status === 'unknown' || o.status === 'sending');
      st.phase = hasUnknown ? 'pending_reconcile' : 'idle';
      flush();
    },
    stepPair,
  };
}
