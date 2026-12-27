// DEX 价差「自适应套利」策略核心（docs/dexspread.md 第 37 节）：
// 基于 0xde2f5bdd 实证模式（宽阈值 + 越过基线平仓 + 资金费倾斜 + 分层切片 + 双腿并发保护 IOC，0 挂单）
// 加入滚动分时段统计、精确手续费/盘口成本与实盘成交质量遥测的自适应调优（无 I/O，纯计算，引擎与回测共用）。
import { VENUE_NAMES, isHyperliquidVenue, isLive, upgradeKey, type PairInfo, type Regime, type Sample } from './model.ts';
import type { RegimeStats } from './stats.ts';
import { ParamsError, type Direction, type GlobalParams, type LegFees } from './strategy.ts';

export const ARB_CONFIG_KEY = 'arbConfig';
export type ArbOpenMode = 'parallel_ioc' | 'sequential';
export const ARB_OPEN_MODES: readonly ArbOpenMode[] = ['parallel_ioc', 'sequential'];
export type ArbProfile = 'standard' | 'thin_edge' | 'l2_band';
export const ARB_PROFILES: readonly ArbProfile[] = ['standard', 'thin_edge', 'l2_band'];
export type ArbInventoryMode = 'discrete' | 'rolling';
export const ARB_INVENTORY_MODES: readonly ArbInventoryMode[] = ['discrete', 'rolling'];
export type ArbL2HedgeMode = 'wide_ioc' | 'economic';
export const ARB_L2_HEDGE_MODES: readonly ArbL2HedgeMode[] = ['wide_ioc', 'economic'];

export interface ArbConfig {
  enabled: boolean;
  pairs: string[];
  openMode: ArbOpenMode;
  profile?: ArbProfile;
  inventoryMode?: ArbInventoryMode;
  clipUsd: number;
  maxPairNotionalUsd: number;
  maxClipsPerPair: number;
  clipCooldownSec: number;
  clipStepBps: number;
  minIocSlippageBps: number;
  maxIocSlippageBps: number;
  minEntryBps: number;
  maxEntryBps: number;
  minExitBps: number;
  maxExitBps: number;
  fundingWeight: number;
  maxFundingTiltBps: number;
  requireGrowthMode: boolean;
  refreshSec: number;
  guardianEnabled?: boolean;
  guardianTriggerPct?: number;
  guardianRecoverPct?: number;
  guardianIntervalSec?: number;
  l2TakeFraction?: number;
  l2MinOrderUsd?: number;
  l2InvFloorFrac?: number;
  l2InvScaleBps?: number;
  l2UpperBps?: number | null;
  l2LowerBps?: number | null;
  l2HedgeMode?: ArbL2HedgeMode;
  /** l2_band 档位发包前二次实时价差保护开关（默认 true；关闭时跳过 liveSpreadProblem 复算，仍保留 quoteProblem/限价/growth/余额/MarginGuardian 校验）。 */
  l2PreSendGuard?: boolean;
  /** l2_band 短窗（5 秒）单腿中间价波幅熔断倍数（默认 3；0 关闭，阈值 = max(12, mult × 最小 L2 减仓轨) bps，仅拦新开与跨零反手，不拦纯减仓）。 */
  l2ShortVolMult?: number;
  /** 整点结算后 [00m..04m] UTC 顺资费持仓主动 Taker 平仓防踩踏冻结秒数（可选，未传默认 240s = 4 分钟；0 为关闭；L084 紧急减险恒豁免）。 */
  postSettlementFreezeSec?: number;
}

export const ARB_POST_SETTLEMENT_FREEZE_SEC = 240;

const ARB_L084_EXEMPT_CLOSE_REASONS = new Set([
  'stop',
  'stop_loss',
  'timeout',
  'margin_guardian',
  'adl',
  'adl_sync',
  'manual',
  'single_leg',
]);

/** 判断当前时刻是否落在每小时整点结算后的 `[00m00s, freezeSec]` UTC 防踩踏窗口内。 */
export function isPostSettlementUnwindWindow(nowMs: number, freezeSec = ARB_POST_SETTLEMENT_FREEZE_SEC): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(freezeSec) || freezeSec <= 0) return false;
  const msInHour = ((nowMs % 3_600_000) + 3_600_000) % 3_600_000;
  return msInHour <= freezeSec * 1_000;
}

/** 计算持仓方向（a_rich=卖A买B，a_cheap=买A卖B）的净小时资金费收益（bps/h，正值表示顺资费净收息）。 */
export function computeArbCarryBpsPerHour(
  heldDirection: Direction,
  funding: { aHourly: number | null | undefined; bHourly: number | null | undefined },
): number {
  const a = typeof funding.aHourly === 'number' && Number.isFinite(funding.aHourly) ? funding.aHourly : 0;
  const b = typeof funding.bHourly === 'number' && Number.isFinite(funding.bHourly) ? funding.bHourly : 0;
  const richCarry = (a - b) * 10_000;
  return heldDirection === 'a_rich' ? richCarry : -richCarry;
}

export interface ArbPostSettlementTakerCloseCheck {
  frozen: boolean;
  exemptedL084: boolean;
  inWindow: boolean;
  carryBpsPerHour: number;
  recommendPassiveAlo: boolean;
  reason: string | null;
}

/**
 * 自适应套利整点结算后 `[00m00s, 04m00s]` UTC 顺资费主动 Taker 平仓防踩踏判定：
 * - 顺资费持仓（`carryBpsPerHour > 0`）在 `[00m..04m]` UTC 禁止主动 Taker `revert` / `rolling_unwind` 平仓（可改被动 `Alo` 减仓）；
 * - `stop`、`stop_loss`（`stopLossBps`）、`MarginGuardian`、`ADL` 同步只减与手动急平按 L084 100% 豁免。
 */
export function evaluateArbPostSettlementTakerClose(input: {
  now: number;
  heldDirection: Direction;
  funding: { aHourly: number | null | undefined; bHourly: number | null | undefined };
  closeReason?: string | null;
  stopLossHit?: boolean;
  guardianTriggered?: boolean;
  adlTriggered?: boolean;
  freezeSec?: number;
}): ArbPostSettlementTakerCloseCheck {
  const freezeSec = input.freezeSec ?? ARB_POST_SETTLEMENT_FREEZE_SEC;
  const inWindow = isPostSettlementUnwindWindow(input.now, freezeSec);
  const carryBpsPerHour = computeArbCarryBpsPerHour(input.heldDirection, input.funding);
  const exempted = Boolean(
    input.stopLossHit
    || input.guardianTriggered
    || input.adlTriggered
    || (input.closeReason && ARB_L084_EXEMPT_CLOSE_REASONS.has(input.closeReason)),
  );
  if (exempted) {
    return {
      frozen: false,
      exemptedL084: true,
      inWindow,
      carryBpsPerHour,
      recommendPassiveAlo: false,
      reason: null,
    };
  }
  if (inWindow && carryBpsPerHour > 1e-9) {
    return {
      frozen: true,
      exemptedL084: false,
      inWindow: true,
      carryBpsPerHour,
      recommendPassiveAlo: true,
      reason: `整点后 [00m..04m] UTC 顺资费持仓（+${carryBpsPerHour.toFixed(2)} bps/h）禁止主动 Taker 平仓，建议被动 Alo 减仓`,
    };
  }
  return {
    frozen: false,
    exemptedL084: false,
    inWindow,
    carryBpsPerHour,
    recommendPassiveAlo: false,
    reason: null,
  };
}

export const DEFAULT_ARB_CONFIG: ArbConfig = {
  enabled: false,
  pairs: [],
  openMode: 'parallel_ioc',
  profile: 'standard',
  inventoryMode: 'discrete',
  clipUsd: 500,
  maxPairNotionalUsd: 2_000,
  maxClipsPerPair: 3,
  clipCooldownSec: 3,
  clipStepBps: 1.5,
  minIocSlippageBps: 25,
  maxIocSlippageBps: 50,
  minEntryBps: 6,
  maxEntryBps: 80,
  minExitBps: -6,
  maxExitBps: 1,
  fundingWeight: 0.5,
  maxFundingTiltBps: 2.5,
  requireGrowthMode: true,
  refreshSec: 300,
  guardianEnabled: false,
  guardianTriggerPct: 75,
  guardianRecoverPct: 65,
  guardianIntervalSec: 30,
  l2TakeFraction: 0.5,
  l2MinOrderUsd: 10,
  l2InvFloorFrac: 0.25,
  l2InvScaleBps: 10,
  l2UpperBps: null,
  l2LowerBps: null,
  l2HedgeMode: 'wide_ioc',
  l2PreSendGuard: true,
  l2ShortVolMult: 3,
};

export const ARB_CONFIG_RANGES = {
  clipUsd: [10, 50_000],
  maxPairNotionalUsd: [10, 500_000],
  maxClipsPerPair: [1, 30],
  clipCooldownSec: [1, 120],
  clipStepBps: [0, 20],
  minIocSlippageBps: [2, 100],
  maxIocSlippageBps: [2, 150],
  minEntryBps: [2, 200],
  maxEntryBps: [5, 500],
  minExitBps: [-20, 10],
  maxExitBps: [-20, 20],
  fundingWeight: [0, 1.5],
  maxFundingTiltBps: [0, 8],
  refreshSec: [60, 1_800],
  guardianTriggerPct: [40, 95],
  guardianRecoverPct: [20, 90],
  // 严格小于 ACCOUNT_STALE_MS (180s)，避免巡检周期超过快照有效期产生周期性假 stale 窗口（L049）。
  guardianIntervalSec: [10, 150],
  l2TakeFraction: [0.1, 1.0],
  l2MinOrderUsd: [10, 500],
  l2InvFloorFrac: [0, 0.9],
  l2InvScaleBps: [0, 30],
  l2UpperBps: [0.5, 50],
  l2LowerBps: [0.5, 50],
  l2ShortVolMult: [0, 20],
} as const;

type ArbNullableNumericKey = 'l2UpperBps' | 'l2LowerBps';
const isNullableNumericKey = (key: keyof typeof ARB_CONFIG_RANGES): key is ArbNullableNumericKey =>
  key === 'l2UpperBps' || key === 'l2LowerBps';

const INTEGER_KEYS = new Set<string>(['maxClipsPerPair', 'clipCooldownSec', 'refreshSec', 'guardianIntervalSec']);
const L2_ONLY_KEYS: ReadonlyArray<keyof ArbConfig> = [
  'l2TakeFraction',
  'l2MinOrderUsd',
  'l2InvFloorFrac',
  'l2InvScaleBps',
  'l2UpperBps',
  'l2LowerBps',
  'l2HedgeMode',
  'l2PreSendGuard',
  'l2ShortVolMult',
];
export const ARB_MAX_PAIRS = 50;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const round1 = (value: number): number => Math.round(value * 10) / 10;
const dayStart = (time: number): number => Math.floor(time / 86_400_000) * 86_400_000;

export function readArbConfig(value: unknown, base: ArbConfig = DEFAULT_ARB_CONFIG): ArbConfig {
  const fail = (message: string): never => { throw new ParamsError(message); };
  if (!isObject(value)) return fail('自适应套利设置须为对象');
  const allowed = new Set([...Object.keys(DEFAULT_ARB_CONFIG), 'postSettlementFreezeSec']);
  const unknown = Object.keys(value).find(key => !allowed.has(key));
  if (unknown) return fail(`自适应套利设置包含未知字段 ${unknown.slice(0, 40)}`);
  const next: ArbConfig = {
    ...DEFAULT_ARB_CONFIG,
    ...base,
    pairs: [...base.pairs],
    profile: base.profile ?? DEFAULT_ARB_CONFIG.profile,
    inventoryMode: base.inventoryMode ?? DEFAULT_ARB_CONFIG.inventoryMode,
    guardianEnabled: base.guardianEnabled ?? DEFAULT_ARB_CONFIG.guardianEnabled,
    guardianTriggerPct: base.guardianTriggerPct ?? DEFAULT_ARB_CONFIG.guardianTriggerPct,
    guardianRecoverPct: base.guardianRecoverPct ?? DEFAULT_ARB_CONFIG.guardianRecoverPct,
    guardianIntervalSec: base.guardianIntervalSec ?? DEFAULT_ARB_CONFIG.guardianIntervalSec,
    l2TakeFraction: base.l2TakeFraction ?? DEFAULT_ARB_CONFIG.l2TakeFraction,
    l2MinOrderUsd: base.l2MinOrderUsd ?? DEFAULT_ARB_CONFIG.l2MinOrderUsd,
    l2InvFloorFrac: base.l2InvFloorFrac ?? DEFAULT_ARB_CONFIG.l2InvFloorFrac,
    l2InvScaleBps: base.l2InvScaleBps ?? DEFAULT_ARB_CONFIG.l2InvScaleBps,
    l2UpperBps: base.l2UpperBps ?? DEFAULT_ARB_CONFIG.l2UpperBps,
    l2LowerBps: base.l2LowerBps ?? DEFAULT_ARB_CONFIG.l2LowerBps,
    l2HedgeMode: base.l2HedgeMode ?? DEFAULT_ARB_CONFIG.l2HedgeMode,
    l2PreSendGuard: base.l2PreSendGuard ?? DEFAULT_ARB_CONFIG.l2PreSendGuard,
    l2ShortVolMult: base.l2ShortVolMult ?? DEFAULT_ARB_CONFIG.l2ShortVolMult,
  };
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') return fail('自适应套利开关须为布尔值');
    next.enabled = value.enabled;
  }
  if ('requireGrowthMode' in value) {
    if (typeof value.requireGrowthMode !== 'boolean') return fail('GrowthMode 护栏开关须为布尔值');
    next.requireGrowthMode = value.requireGrowthMode;
  }
  if ('openMode' in value) {
    if (typeof value.openMode !== 'string' || !ARB_OPEN_MODES.includes(value.openMode as ArbOpenMode)) {
      return fail('开仓方式须为 parallel_ioc 或 sequential');
    }
    next.openMode = value.openMode as ArbOpenMode;
  }
  if ('profile' in value) {
    if (typeof value.profile !== 'string' || !ARB_PROFILES.includes(value.profile as ArbProfile)) {
      return fail('策略档位须为 standard、thin_edge 或 l2_band');
    }
    next.profile = value.profile as ArbProfile;
  }
  if ('inventoryMode' in value) {
    if (typeof value.inventoryMode !== 'string' || !ARB_INVENTORY_MODES.includes(value.inventoryMode as ArbInventoryMode)) {
      return fail('库存模式须为 discrete 或 rolling');
    }
    next.inventoryMode = value.inventoryMode as ArbInventoryMode;
  }
  if ('l2HedgeMode' in value) {
    if (typeof value.l2HedgeMode !== 'string' || !ARB_L2_HEDGE_MODES.includes(value.l2HedgeMode as ArbL2HedgeMode)) {
      return fail('L2 对冲模式须为 wide_ioc 或 economic');
    }
    next.l2HedgeMode = value.l2HedgeMode as ArbL2HedgeMode;
  } else if ('profile' in value && next.profile === 'l2_band' && base.profile !== 'l2_band') {
    next.l2HedgeMode = 'wide_ioc';
  }
  if ('l2PreSendGuard' in value) {
    if (typeof value.l2PreSendGuard !== 'boolean') return fail('发包前二次价差保护开关须为布尔值');
    next.l2PreSendGuard = value.l2PreSendGuard;
  }
  if ('guardianEnabled' in value) {
    if (typeof value.guardianEnabled !== 'boolean') return fail('保证金守卫开关须为布尔值');
    next.guardianEnabled = value.guardianEnabled;
  }
  if ('postSettlementFreezeSec' in value && value.postSettlementFreezeSec !== undefined) {
    const rawFreeze = value.postSettlementFreezeSec;
    if (typeof rawFreeze !== 'number' || !Number.isFinite(rawFreeze) || !Number.isInteger(rawFreeze) || rawFreeze < 0 || rawFreeze > 900) {
      return fail('自适应套利参数 postSettlementFreezeSec 须在 0 到 900 之间（整数）');
    }
    if (rawFreeze === ARB_POST_SETTLEMENT_FREEZE_SEC) delete next.postSettlementFreezeSec;
    else next.postSettlementFreezeSec = rawFreeze;
  }
  if ('pairs' in value) {
    if (!Array.isArray(value.pairs) || value.pairs.length > ARB_MAX_PAIRS) {
      return fail(`自适应套利配对最多 ${ARB_MAX_PAIRS} 个`);
    }
    const cleaned: string[] = [];
    for (const raw of value.pairs) {
      const key = typeof raw === 'string' ? upgradeKey(raw) : null;
      if (!key) return fail('自适应套利配对键格式无效');
      cleaned.push(key);
    }
    next.pairs = [...new Set(cleaned)].sort();
  }
  for (const [key, [low, high]] of Object.entries(ARB_CONFIG_RANGES) as [keyof typeof ARB_CONFIG_RANGES, readonly [number, number]][]) {
    if (!(key in value)) continue;
    const raw = value[key];
    if (isNullableNumericKey(key) && raw === null) {
      next[key] = null;
      continue;
    }
    const integer = INTEGER_KEYS.has(key);
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < low || raw > high || (integer && !Number.isInteger(raw))) {
      return fail(`自适应套利参数 ${key} 须在 ${low} 到 ${high} 之间${integer ? '（整数）' : ''}`);
    }
    next[key] = raw;
  }
  if (next.minIocSlippageBps > next.maxIocSlippageBps) return fail('最小保护滑点不能大于最大保护滑点');
  if (next.minEntryBps >= next.maxEntryBps) return fail('最小入场偏离须小于最大入场偏离');
  if (next.minExitBps > next.maxExitBps) return fail('最小出场偏离不能大于最大出场偏离');
  if ((next.guardianRecoverPct ?? 65) >= (next.guardianTriggerPct ?? 75)) return fail('保证金恢复阈值须小于触发阈值');
  if (next.profile === 'l2_band') next.inventoryMode = 'rolling';
  return next;
}

/** 序列化持久化配置：非 l2_band 档位剥离全部 L2 扩展键（可回滚 v0.224.1）；l2_band 下默认值可无损省略以兼容旧版反序列化。 */
export function persistableArbConfig(config: ArbConfig): ArbConfig {
  const out = { ...config, pairs: [...config.pairs] } as ArbConfig & Record<string, unknown>;
  if (out.postSettlementFreezeSec === undefined || out.postSettlementFreezeSec === ARB_POST_SETTLEMENT_FREEZE_SEC) {
    delete out.postSettlementFreezeSec;
  }
  if ((config.profile ?? 'standard') !== 'l2_band') {
    for (const key of L2_ONLY_KEYS) delete out[key];
    return out;
  }
  if (config.l2PreSendGuard !== false) delete out.l2PreSendGuard;
  if ((config.l2ShortVolMult ?? DEFAULT_ARB_CONFIG.l2ShortVolMult) === DEFAULT_ARB_CONFIG.l2ShortVolMult) {
    delete out.l2ShortVolMult;
  }
  return out;
}

/**
 * 计算保存自适应套利配置后联动同步的实盘配对白名单（不修改原数组）：
 * - 自适应模块启用时，将 nextArbPairs 全部并入实盘白名单；
 * - 明确从 prevArbPairs 移除且未启用普通策略的配对，从实盘白名单移出；
 * - 自适应模块关闭时保留未移除的已有白名单，仅清理明确取消勾选且未启用普通策略的配对。
 */
export function computeSyncedLivePairs(
  currentLivePairs: readonly string[],
  prevArbPairs: readonly string[],
  nextArbPairs: readonly string[],
  nextEnabled: boolean,
  isNormalEnabled: (key: string) => boolean,
): string[] {
  const nextSet = new Set(nextArbPairs);
  const removed = new Set(prevArbPairs.filter(key => !nextSet.has(key) && !isNormalEnabled(key)));
  const merged = new Set(currentLivePairs.filter(key => !removed.has(key)));
  if (nextEnabled) {
    for (const key of nextArbPairs) merged.add(key);
  }
  return [...merged].sort();
}

export interface ArbTelemetryPosition {
  symbol: string;
  openedAt: number;
  updatedAt: number;
  closedAt: number | null;
  closeReason: string | null;
  singleLeg: boolean;
  netUsd: number | null;
  a: { qty: number; entryQuote: number; exitQty: number };
  b: { qty: number; exitQty: number };
  plan: { qty: number; limit: number };
  orders?: readonly {
    role: string;
    filledQty: number;
    slippageBps: number | null;
    confirmAt: number;
  }[];
  strategy?: { notionalUsd: number };
}

export interface ArbTelemetry {
  sentCount: number;
  filledCount: number;
  fillRate: number | null;
  singleLegCount: number;
  singleLegRate: number | null;
  ewmaSlippageBps: number | null;
  ewmaNetBps: number | null;
  trades: number;
  wins: number;
  totalNetUsd: number;
  todayNetUsd: number;
}

export const EMPTY_ARB_TELEMETRY: ArbTelemetry = {
  sentCount: 0,
  filledCount: 0,
  fillRate: null,
  singleLegCount: 0,
  singleLegRate: null,
  ewmaSlippageBps: null,
  ewmaNetBps: null,
  trades: 0,
  wins: 0,
  totalNetUsd: 0,
  todayNetUsd: 0,
};

const TELEMETRY_ALPHA = 0.3;
/** 非 l2_band 档位实盘滑点 EWMA 对 costFloor 单腿滑点的最大额外加幅（防止 4× 放大锁死入场阈值）。 */
const MAX_TELEMETRY_SLIP_ADD_BPS = 0.75;
/** l2_band 档位厚盘单腿飞行滑点基准线（bps）：超出部分按双腿往返（2×）计入防御性抬轨。 */
const L2_SLIP_BASELINE_BPS = 2.8;
const L2_MAX_SLIP_PENALTY_BPS = 12.0;
const L2_MAX_NET_PENALTY_BPS = 8.0;
const MAX_TELEMETRY_ADJ_BPS = 22.0;

/** 对已按平仓时刻升序排列且属于同一配对的遥测切片 [startIdx, endIdx) 直接汇总，避免重复过滤与排序。 */
export function summarizeSortedArbTelemetry(
  sortedPositions: readonly ArbTelemetryPosition[],
  startIdx: number,
  endIdx: number,
  nowMs: number,
): ArbTelemetry {
  if (startIdx >= endIdx) return { ...EMPTY_ARB_TELEMETRY };
  const todayCutoff = dayStart(nowMs);
  let sentCount = 0;
  let filledCount = 0;
  let singleLegCount = 0;
  let trades = 0;
  let wins = 0;
  let totalNetUsd = 0;
  let todayNetUsd = 0;
  const slipSamples: number[] = [];
  const netBpsSamples: number[] = [];

  for (let i = startIdx; i < endIdx; i++) {
    const pos = sortedPositions[i]!;
    const orders = pos.orders ?? [];
    if (orders.some(order => order.role === 'openA' || order.role === 'openB')) sentCount++;
    const hasOpenFill = pos.a.qty > 0 || pos.b.qty > 0;
    if (hasOpenFill) {
      filledCount++;
      if (pos.singleLeg) singleLegCount++;
    }
    for (const order of orders) {
      if (order.filledQty > 0 && order.slippageBps !== null && Number.isFinite(order.slippageBps)) {
        slipSamples.push(order.slippageBps);
      }
    }
    const closedTime = pos.closedAt ?? pos.updatedAt;
    if (hasOpenFill && pos.netUsd !== null && Number.isFinite(pos.netUsd)) {
      totalNetUsd += pos.netUsd;
      if (closedTime >= todayCutoff) todayNetUsd += pos.netUsd;
      if (pos.a.qty > 0 && pos.b.qty > 0 && pos.a.exitQty > 0 && pos.b.exitQty > 0) {
        trades++;
        if (pos.netUsd > 0) wins++;
        const notional = pos.strategy?.notionalUsd ?? (pos.a.entryQuote > 0 ? pos.a.entryQuote : pos.plan.qty * pos.plan.limit);
        if (notional > 0 && Number.isFinite(notional)) {
          netBpsSamples.push(pos.netUsd / notional * 10_000);
        }
      }
    }
  }

  const ewma = (values: readonly number[]): number | null => {
    if (!values.length) return null;
    let acc = values[0]!;
    for (let i = 1; i < values.length; i++) acc = TELEMETRY_ALPHA * values[i]! + (1 - TELEMETRY_ALPHA) * acc;
    return acc;
  };

  const rawSlip = slipSamples.length >= 6 ? ewma(slipSamples) : null;
  const rawNetBps = netBpsSamples.length >= 5 ? ewma(netBpsSamples) : null;

  return {
    sentCount,
    filledCount,
    fillRate: sentCount >= 5 ? filledCount / sentCount : null,
    singleLegCount,
    singleLegRate: filledCount >= 3 ? singleLegCount / filledCount : null,
    ewmaSlippageBps: rawSlip !== null ? clamp(rawSlip, 0, 15) : null,
    ewmaNetBps: rawNetBps,
    trades,
    wins,
    totalNetUsd,
    todayNetUsd,
  };
}

export function summarizeArbTelemetry(
  positions: readonly ArbTelemetryPosition[],
  pairKey: string,
  sinceMs: number,
  nowMs: number = sinceMs + 86_400_000,
): ArbTelemetry {
  const closedAtOf = (pos: ArbTelemetryPosition) => pos.closedAt ?? pos.updatedAt;
  const matched = positions
    .filter(pos => pos.symbol === pairKey && pos.closedAt !== null && closedAtOf(pos) >= sinceMs)
    .sort((x, y) => closedAtOf(x) - closedAtOf(y));
  return summarizeSortedArbTelemetry(matched, 0, matched.length, nowMs);
}

export interface AdaptiveBreakdown {
  costFloorBps: number;
  bookCostBps: number;
  feeRoundTripBps: number;
  statTargetBps: number;
  telemetryAdjBps: number;
  effSlippageBps: number;
  hourlyCarryRichBps: number;
  fundingTiltRichBps: number;
  fundingTiltCheapBps: number;
  impact1kBps: number | null;
  minNetBps?: number;
  devBlendBps?: number;
  sigmaBps?: number;
  halfLifeMin?: number | null;
  fastReversion?: boolean;
  singleLegPenaltyBps?: number;
  slipPenaltyBps?: number;
  fillRatePct?: number;
  profile?: ArbProfile;
  inventoryMode?: ArbInventoryMode;
  openMode?: ArbOpenMode;
  l2HedgeMode?: ArbL2HedgeMode;
  l2BandRichBps?: number;
  l2BandCheapBps?: number;
  l2UnwindBandRichBps?: number;
  l2UnwindBandCheapBps?: number;
  l2ManualBand?: boolean;
  l2FlipBlocked?: boolean;
  /** 整点后 [00m..04m] UTC 顺资费持仓主动 Taker 平仓被防踩踏冻结的方向（L084 紧急减险仍豁免）。 */
  postSettlementUnwindFrozenDir?: Direction;
}

export interface AdaptiveReasonInput {
  costFloorBps: number;
  halfBookBps: number;
  feeRoundTripBps: number;
  slip4xBps: number;
  minNetBps: number;
  statTargetBps: number;
  devBlendBps?: number | null;
  sigmaBps?: number | null;
  halfLifeMin?: number | null;
  fastReversion?: boolean | null;
  samples?: number;
  hourlyCarryRichBps: number;
  fundingTiltRichBps: number;
  fundingTiltCheapBps: number;
  telemetryAdjBps: number;
  singleLegPenaltyBps?: number | null;
  slipPenaltyBps?: number | null;
  impact1kBps: number | null;
  clipUsd: number | null;
  fillRatePct?: number | null;
  iocSlippageBps: number | null;
  smoothed?: boolean;
  profile?: ArbProfile;
  inventoryMode?: ArbInventoryMode;
  openMode?: ArbOpenMode;
  l2HedgeMode?: ArbL2HedgeMode;
  l2BandRichBps?: number;
  l2BandCheapBps?: number;
  l2ManualBand?: boolean;
  l2FlipBlocked?: boolean;
  /** 整点后 [00m..04m] UTC 顺资费持仓主动 Taker 平仓被防踩踏冻结的方向（L084 紧急减险仍豁免）。 */
  postSettlementUnwindFrozenDir?: Direction;
}

/** 统一生成实时快照与历史回放共用的自适应参数合成说明，保证多端文案与单源数值严格一致。 */
export function formatAdaptiveReasons(input: AdaptiveReasonInput): string[] {
  const norm1 = (v: number): number => {
    const r = round1(v);
    return Object.is(r, -0) ? 0 : r;
  };
  const minNet = Object.is(input.minNetBps, -0) ? 0 : input.minNetBps;
  const thinEdge = input.profile === 'thin_edge';
  const l2Band = input.profile === 'l2_band';
  const statLabel = l2Band ? 'L2 穿档统计' : thinEdge ? '薄边际统计' : '统计分布';
  const blendLabel = l2Band || thinEdge ? 'P90/σ 混权' : 'P90/95 混权';
  const statLine = input.devBlendBps != null && input.sigmaBps != null
    ? `${statLabel} 目标 ${norm1(input.statTargetBps)} bps（${blendLabel} ${norm1(input.devBlendBps)}, σ=${norm1(input.sigmaBps)}${input.halfLifeMin != null ? `, 半衰期 ${norm1(input.halfLifeMin)}m` : ''}）`
    : `${statLabel} 目标 ${norm1(input.statTargetBps)} bps${input.samples !== undefined ? `（样本 ${input.samples}）` : ''}`;
  const l2FeeOneWay = l2Band
    ? Math.max(0, norm1(input.costFloorBps - minNet))
    : norm1(input.feeRoundTripBps / 2);
  const costLine = l2Band
    ? `成本底线 ${norm1(input.costFloorBps)} bps（单边毛费 ${l2FeeOneWay} + 净利 ${minNet}，L2 穿档免 4×滑点）`
    : `成本底线 ${norm1(input.costFloorBps)} bps（半盘口 ${norm1(input.halfBookBps)} + 往返费率 ${norm1(input.feeRoundTripBps)} + 4×滑点 ${norm1(input.slip4xBps)} + 净利 ${minNet}）`;
  const reasons: string[] = [costLine, statLine];
  if (thinEdge) {
    reasons.push('薄边际档位（thin_edge，最长持仓上限放宽至 48h）');
  }
  if (l2Band) {
    const bandSuffix = input.l2BandRichBps !== undefined && input.l2BandCheapBps !== undefined
      ? `，${input.l2ManualBand ? '手动' : '自适应'}净轨 +${norm1(input.l2BandRichBps)}/-${norm1(input.l2BandCheapBps)} bps`
      : '';
    reasons.push(`L2 穿档轨道（l2_band，24/7 周末平滑降级${bandSuffix}，${input.l2HedgeMode === 'wide_ioc' ? 'xyz 宽滑点 IOC 对冲' : '经济边界对冲'}，纯反向轨滚动减仓）`);
  }
  if (input.inventoryMode === 'rolling') {
    reasons.push('连续净库存滚动（rolling，反向信号逐片减仓与跨零翻边）');
  }
  if (!l2Band && typeof input.fastReversion === 'boolean') {
    reasons.push(
      input.fastReversion
        ? '快回归显著（半衰期≤45m 且穿越≥4/天），启用强过冲平仓'
        : '常规回归，保守过冲平仓',
    );
  }
  const carry = norm1(input.hourlyCarryRichBps);
  const tiltRich = norm1(input.fundingTiltRichBps);
  const tiltCheap = norm1(input.fundingTiltCheapBps);
  if (carry !== 0 || tiltRich !== 0 || tiltCheap !== 0) {
    const carryPrefix = carry > 0 || (carry === 0 && input.hourlyCarryRichBps >= 0) ? '+' : '';
    reasons.push(`资金费差（卖A买B ${carryPrefix}${carry} bps/h）：卖A倾斜 ${tiltRich} bps，买A倾斜 ${tiltCheap} bps`);
  }
  const tel = norm1(input.telemetryAdjBps);
  if (tel > 0) {
    if (input.singleLegPenaltyBps != null) {
      const single = norm1(input.singleLegPenaltyBps);
      const slip = norm1(input.slipPenaltyBps ?? 0);
      const net = Math.max(0, norm1(tel - single - slip));
      const parts = [`单腿 ${single}`];
      if (input.slipPenaltyBps != null && slip > 0) parts.push(`超额滑点 ${slip}`);
      parts.push(`净利 ${net}`);
      reasons.push(`实盘反馈抬高阈值 +${tel} bps（${parts.join(' / ')}）`);
    } else {
      reasons.push(`实盘反馈抬高阈值 +${tel} bps`);
    }
  }
  if (l2Band && input.l2FlipBlocked) {
    reasons.push('近期遥测处于惩罚态，禁用跨零反手仅允许纯减仓');
  }
  if (!l2Band && input.impact1kBps !== null && input.impact1kBps > 2 && input.clipUsd !== null) {
    reasons.push(`1k 盘口冲击 ${norm1(input.impact1kBps)} bps，切片自动缩量至 ${input.clipUsd} USD`);
  }
  if (input.fillRatePct != null && input.iocSlippageBps !== null) {
    reasons.push(
      l2Band && input.openMode === 'parallel_ioc'
        ? `近期成交率 ${input.fillRatePct}%（l2_band 双腿并发已收敛滑点至 ${input.iocSlippageBps} bps，不因漏单追价）`
        : `近期成交率 ${input.fillRatePct}%，保护滑点放宽至 ${input.iocSlippageBps} bps`,
    );
  }
  if (input.smoothed) reasons.push('已应用 EMA 平滑滞后防抖动');
  return reasons;
}

export interface AdaptiveSnapshot {
  ready: boolean;
  blockedReason: string | null;
  at: number;
  regime: Regime;
  fallback: boolean;
  samples: number;
  entryBpsRich: number;
  entryBpsCheap: number;
  exitBpsRich: number;
  exitBpsCheap: number;
  stopBps: number;
  maxHoldMinutesRich: number;
  maxHoldMinutesCheap: number;
  iocSlippageBps: number;
  clipUsd: number;
  breakdown: AdaptiveBreakdown | null;
  reasons: string[];
}

export interface AdaptiveInput {
  config: ArbConfig;
  pair: PairInfo;
  regime: Regime;
  stats: RegimeStats | null;
  allStats: RegimeStats | null;
  minSamples: number;
  fees: LegFees | null;
  globalCosts: Pick<GlobalParams, 'slippageBps' | 'minNetBps'>;
  liveLimitsSlippageBps: number;
  livePerTradeUsd: number;
  funding: { aHourly: number | null; bHourly: number | null };
  latestSample: Sample | null;
  telemetry: ArbTelemetry;
  previous: AdaptiveSnapshot | null;
  now: number;
}

function sampleImpact1kBps(sample: Sample | null, ratio: number): number | null {
  if (!sample) return null;
  if (sample.aBid1k === null || sample.aAsk1k === null || sample.bBid1k === null || sample.bAsk1k === null) return null;
  const bMid = ratio * ((sample.bBid0 + sample.bAsk0) / 2);
  if (!(bMid > 0) || !(sample.aBid0 > 0) || !(sample.aAsk0 >= sample.aBid0) || !(sample.bBid0 > 0) || !(sample.bAsk0 >= sample.bBid0)) return null;
  const cost0 = ((sample.aAsk0 - ratio * sample.bBid0) - (sample.aBid0 - ratio * sample.bAsk0)) / bMid * 1e4;
  const cost1k = ((sample.aAsk1k - ratio * sample.bBid1k) - (sample.aBid1k - ratio * sample.bAsk1k)) / bMid * 1e4;
  if (!Number.isFinite(cost0) || !Number.isFinite(cost1k)) return null;
  return Math.max(0, cost1k - cost0);
}

const finiteOr = (value: number | null | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const finiteOpt = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function round1Within(value: number, low: number, high: number): number {
  const safeLow = Math.min(low, high);
  const safeHigh = Math.max(low, high);
  const clamped = clamp(Number.isFinite(value) ? value : safeLow, safeLow, safeHigh);
  const rounded = round1(clamped);
  if (rounded > safeHigh) {
    const floored = Math.floor((safeHigh + 1e-12) * 10) / 10;
    return floored >= safeLow ? floored : safeHigh;
  }
  if (rounded < safeLow) {
    const ceiled = Math.ceil((safeLow - 1e-12) * 10) / 10;
    return ceiled <= safeHigh ? ceiled : safeLow;
  }
  return rounded;
}

function smoothStep(prevVal: number, targetVal: number, low: number, high: number, maxStep: number, alpha = 0.35): number {
  const delta = clamp(alpha * (targetVal - prevVal), -maxStep, maxStep);
  return round1Within(prevVal + delta, low, high);
}

function failSnapshot(input: AdaptiveInput, regime: Regime, fallback: boolean, samples: number, blockedReason: string): AdaptiveSnapshot {
  const { config, liveLimitsSlippageBps, livePerTradeUsd, now } = input;
  const safeLiveSlip = Number.isFinite(liveLimitsSlippageBps) && liveLimitsSlippageBps >= 0 ? liveLimitsSlippageBps : config.maxIocSlippageBps;
  const safeLivePerTrade = Number.isFinite(livePerTradeUsd) && livePerTradeUsd >= 0 ? livePerTradeUsd : config.clipUsd;
  const clipUsd = Math.floor(Math.max(0, Math.min(finiteOr(config.clipUsd, 0), safeLivePerTrade, finiteOr(config.maxPairNotionalUsd, Infinity))));
  return {
    ready: false,
    blockedReason,
    at: now,
    regime,
    fallback,
    samples,
    entryBpsRich: finiteOr(config.maxEntryBps, 80),
    entryBpsCheap: finiteOr(config.maxEntryBps, 80),
    exitBpsRich: 0,
    exitBpsCheap: 0,
    stopBps: 60,
    maxHoldMinutesRich: 360,
    maxHoldMinutesCheap: 360,
    iocSlippageBps: Math.max(0, Math.min(finiteOr(config.minIocSlippageBps, 25), safeLiveSlip)),
    clipUsd,
    breakdown: null,
    reasons: [blockedReason],
  };
}

export function computeAdaptiveParams(input: AdaptiveInput): AdaptiveSnapshot {
  const { config, pair, regime, stats, allStats, minSamples, fees, globalCosts, liveLimitsSlippageBps, livePerTradeUsd, funding, latestSample, telemetry, previous, now } = input;
  if (!isLive(pair.a.venue) || !isLive(pair.b.venue)) {
    return failSnapshot(input, regime, false, 0, '带 Var 腿的配对暂不支持实时 IOC 套利');
  }
  if (fees === null) {
    return failSnapshot(input, regime, false, stats?.samples ?? 0, '手续费未知（目录缺失且全局手续费为空）');
  }
  if (!Number.isFinite(fees.aFeeBps) || !Number.isFinite(fees.bFeeBps) || fees.aFeeBps < 0 || fees.bFeeBps < 0) {
    return failSnapshot(input, regime, false, stats?.samples ?? 0, '手续费数据无效，算不出自适应参数');
  }
  if (config.requireGrowthMode) {
    for (const leg of [pair.a, pair.b]) {
      if (isHyperliquidVenue(leg.venue) && leg.market.growthMode !== 'enabled') {
        return failSnapshot(input, regime, false, stats?.samples ?? 0, `${VENUE_NAMES[leg.venue]} ${leg.symbol} 为非 growthMode 合约或费率状态未知（10× 手续费风险），已自动拦截`);
      }
    }
  }

  let chosen: RegimeStats | null = null;
  let fallback = false;
  if (stats && stats.samples >= minSamples) {
    chosen = stats;
  } else if (allStats && allStats.samples >= minSamples) {
    chosen = allStats;
    fallback = true;
  }
  if (!chosen) {
    const have = Math.max(stats?.samples ?? 0, allStats?.samples ?? 0);
    return failSnapshot(input, regime, false, have, `近期样本不足（${have} / ${minSamples}）`);
  }
  if (chosen.costMedian === null || chosen.deviation95 === null || !Number.isFinite(chosen.costMedian) || !Number.isFinite(chosen.deviation95)) {
    return failSnapshot(input, regime, fallback, chosen.samples, '近期样本缺少可成交盘口，算不出自适应参数');
  }

  const safeLiveSlip = Number.isFinite(liveLimitsSlippageBps) && liveLimitsSlippageBps >= 0 ? liveLimitsSlippageBps : config.maxIocSlippageBps;
  const safeLivePerTrade = Number.isFinite(livePerTradeUsd) && livePerTradeUsd >= 0 ? livePerTradeUsd : config.clipUsd;
  const safeGlobalSlip = Number.isFinite(globalCosts.slippageBps) && globalCosts.slippageBps >= 0 ? globalCosts.slippageBps : 0;
  const safeMinNet = Number.isFinite(globalCosts.minNetBps) ? globalCosts.minNetBps : 0;
  const ewmaSlip = finiteOpt(telemetry.ewmaSlippageBps);
  const ewmaNet = finiteOpt(telemetry.ewmaNetBps);
  const singleLegRate = finiteOpt(telemetry.singleLegRate);
  const fillRate = finiteOpt(telemetry.fillRate);

  const profile: ArbProfile = config.profile === 'thin_edge'
    ? 'thin_edge'
    : config.profile === 'l2_band'
      ? 'l2_band'
      : 'standard';
  const l2Band = profile === 'l2_band';
  const inventoryMode: ArbInventoryMode = l2Band || config.inventoryMode === 'rolling' ? 'rolling' : 'discrete';
  const l2HedgeMode: ArbL2HedgeMode = l2Band ? (config.l2HedgeMode ?? 'wide_ioc') : (config.l2HedgeMode ?? 'economic');

  const cost = Math.max(0, chosen.costMedian);
  const feeOneWay = fees.aFeeBps + fees.bFeeBps;
  const feeRt = 2 * feeOneWay;
  const effSlip = ewmaSlip !== null
    ? (l2Band
      ? Math.max(0, ewmaSlip)
      : Math.min(safeGlobalSlip + MAX_TELEMETRY_SLIP_ADD_BPS, Math.max(safeGlobalSlip, ewmaSlip)))
    : safeGlobalSlip;
  const costFloor = l2Band ? feeOneWay + safeMinNet : cost / 2 + feeRt + 4 * effSlip + safeMinNet;

  const dev95 = chosen.deviation95;
  const dev90 = finiteOpt(chosen.deviation90) ?? dev95;
  const sigma = Math.max(0, finiteOpt(chosen.sigma) ?? Math.max(0.5, dev95 / 1.96));
  const halfLifeMin = finiteOpt(chosen.halfLifeMin);
  const crossingsPerDay = finiteOpt(chosen.crossingsPerDay);
  const devBlend = profile === 'standard' ? 0.6 * dev95 + 0.4 * dev90 : 0.5 * dev90 + 0.5 * sigma;
  const statTarget = Math.max(devBlend - cost / 2, (profile === 'standard' ? 1.8 : profile === 'thin_edge' ? 1.2 : 1.0) * sigma);

  const singleLegPenalty = singleLegRate !== null && singleLegRate > 0.15 ? 2.0 : 0;
  const netPenalty = ewmaNet !== null && ewmaNet < 0 ? Math.min(l2Band ? L2_MAX_NET_PENALTY_BPS : 3.0, Math.abs(ewmaNet)) : 0;
  const slipPenalty = l2Band && ewmaSlip !== null
    ? Math.min(L2_MAX_SLIP_PENALTY_BPS, 2.0 * Math.max(0, ewmaSlip - L2_SLIP_BASELINE_BPS))
    : 0;
  const telemetryAdj = Math.min(MAX_TELEMETRY_ADJ_BPS, singleLegPenalty + netPenalty + slipPenalty);
  const l2FlipBlocked = l2Band && (netPenalty > 0 || singleLegPenalty > 0 || slipPenalty >= 2.0);

  const expHoldH = clamp((halfLifeMin ?? 60) / 60 * 1.5, 0.25, 8);
  const aHourly = finiteOpt(funding.aHourly);
  const bHourly = finiteOpt(funding.bHourly);
  const hourlyCarryRich = aHourly !== null && bHourly !== null ? (aHourly - bHourly) * 1e4 : 0;
  const carryOf = (dir: Direction) => (dir === 'a_rich' ? hourlyCarryRich : -hourlyCarryRich);
  const tiltOf = (dir: Direction) => clamp(-carryOf(dir) * expHoldH * config.fundingWeight, -config.maxFundingTiltBps, config.maxFundingTiltBps);

  const entryFloor = Math.max(config.minEntryBps, costFloor);
  // 遥测惩罚必须叠在未惩罚基线之上，避免被 entryFloor（如 minEntryBps=5.5）全额吞掉而失效
  const unpenBaseThreshold = Math.max(entryFloor, statTarget);
  const baseThreshold = unpenBaseThreshold + telemetryAdj;
  const effectiveEntryHigh = Math.max(config.maxEntryBps, entryFloor);
  const tiltRich = tiltOf('a_rich');
  const tiltCheap = tiltOf('a_cheap');
  const manualUpper = l2Band && typeof config.l2UpperBps === 'number' && Number.isFinite(config.l2UpperBps)
    ? clamp(config.l2UpperBps, 0.5, 50)
    : null;
  const manualLower = l2Band && typeof config.l2LowerBps === 'number' && Number.isFinite(config.l2LowerBps)
    ? clamp(config.l2LowerBps, 0.5, 50)
    : null;
  const rawEntryRich = manualUpper !== null
    ? round1(manualUpper + feeOneWay)
    : clamp(baseThreshold + tiltRich, entryFloor, effectiveEntryHigh);
  const rawEntryCheap = manualLower !== null
    ? round1(manualLower + feeOneWay)
    : clamp(baseThreshold + tiltCheap, entryFloor, effectiveEntryHigh);
  const richLow = manualUpper !== null ? rawEntryRich : entryFloor;
  const richHigh = manualUpper !== null ? rawEntryRich : effectiveEntryHigh;
  const cheapLow = manualLower !== null ? rawEntryCheap : entryFloor;
  const cheapHigh = manualLower !== null ? rawEntryCheap : effectiveEntryHigh;

  const fastReversion = halfLifeMin !== null && halfLifeMin <= 45 && (crossingsPerDay ?? 0) >= 4;
  const baseExit = fastReversion ? -clamp(0.35 * sigma, 1.5, 5.5) : -clamp(0.15 * sigma, 0.5, 2.0);
  const exitOf = (dir: Direction, entryVal: number) => {
    const upper = Math.min(config.maxExitBps, entryVal - 2);
    const lower = Math.min(config.minExitBps, upper);
    return clamp(baseExit + clamp(-carryOf(dir) * expHoldH * 0.25, -1.5, 1.5), lower, upper);
  };
  const rawExitRich = exitOf('a_rich', rawEntryRich);
  const rawExitCheap = exitOf('a_cheap', rawEntryCheap);

  const openMode = config.openMode;
  let rawSlip: number;
  if (l2Band && openMode === 'parallel_ioc') {
    const baseGrossEntry = Math.min(rawEntryRich, rawEntryCheap);
    const bandCap = Math.max(6, baseGrossEntry + 2);
    rawSlip = Math.min(
      2.5 + 0.5 * Math.min(sigma, 6) + 0.6 * Math.min(effSlip, 5) + (singleLegRate !== null && singleLegRate > 0.05 ? 2 : 0),
      bandCap,
    );
  } else {
    const driftBuffer = openMode === 'parallel_ioc' ? 22 + 2.5 * sigma : 8;
    rawSlip = cost * 1.5 + 2 * effSlip + driftBuffer;
    if (fillRate !== null && fillRate < 0.85) rawSlip += 5;
    if (fillRate !== null && fillRate < 0.6) rawSlip += 10;
    if (singleLegRate !== null && singleLegRate > 0.05) rawSlip += 8;
  }
  const slipUpper = Math.max(0, Math.min(config.maxIocSlippageBps, safeLiveSlip));
  const slipLower = Math.min(config.minIocSlippageBps, slipUpper);
  const rawIocSlip = clamp(rawSlip, slipLower, slipUpper);

  const unpenRawEntryRich = manualUpper !== null
    ? rawEntryRich
    : clamp(unpenBaseThreshold + tiltRich, entryFloor, effectiveEntryHigh);
  const unpenRawEntryCheap = manualLower !== null
    ? rawEntryCheap
    : clamp(unpenBaseThreshold + tiltCheap, entryFloor, effectiveEntryHigh);
  const penaltyLiftRich = Math.max(0, rawEntryRich - unpenRawEntryRich);
  const penaltyLiftCheap = Math.max(0, rawEntryCheap - unpenRawEntryCheap);

  let entryBpsRich = round1Within(rawEntryRich, richLow, richHigh);
  let entryBpsCheap = round1Within(rawEntryCheap, cheapLow, cheapHigh);
  let unpenEntryBpsRich = round1Within(unpenRawEntryRich, richLow, richHigh);
  let unpenEntryBpsCheap = round1Within(unpenRawEntryCheap, cheapLow, cheapHigh);
  const richExitUpperInit = Math.min(config.maxExitBps, entryBpsRich - 2);
  const cheapExitUpperInit = Math.min(config.maxExitBps, entryBpsCheap - 2);
  let exitBpsRich = round1Within(rawExitRich, Math.min(config.minExitBps, richExitUpperInit), richExitUpperInit);
  let exitBpsCheap = round1Within(rawExitCheap, Math.min(config.minExitBps, cheapExitUpperInit), cheapExitUpperInit);
  let iocSlippageBps = round1Within(rawIocSlip, slipLower, slipUpper);

  const smooth = Boolean(
    previous?.ready
    && (l2Band
      ? (previous.breakdown?.profile ?? 'standard') === 'l2_band'
      : previous.regime === regime && previous.fallback === fallback && (previous.breakdown?.profile ?? 'standard') === profile)
    && [previous.entryBpsRich, previous.entryBpsCheap, previous.exitBpsRich, previous.exitBpsCheap, previous.iocSlippageBps].every(Number.isFinite),
  );
  if (smooth && previous) {
    const prevLiftRich = l2Band && previous.breakdown?.l2BandRichBps !== undefined && previous.breakdown?.l2UnwindBandRichBps !== undefined
      ? Math.max(0, previous.breakdown.l2BandRichBps - previous.breakdown.l2UnwindBandRichBps)
      : 0;
    const prevLiftCheap = l2Band && previous.breakdown?.l2BandCheapBps !== undefined && previous.breakdown?.l2UnwindBandCheapBps !== undefined
      ? Math.max(0, previous.breakdown.l2BandCheapBps - previous.breakdown.l2UnwindBandCheapBps)
      : 0;
    const penIncRich = l2Band ? Math.max(0, penaltyLiftRich - prevLiftRich) : 0;
    const penIncCheap = l2Band ? Math.max(0, penaltyLiftCheap - prevLiftCheap) : 0;
    if (manualUpper === null) {
      const steppedRich = smoothStep(previous.entryBpsRich, rawEntryRich, entryFloor, effectiveEntryHigh, 2.5 + penIncRich);
      entryBpsRich = penIncRich > 0
        ? round1Within(Math.max(steppedRich, Math.min(rawEntryRich, previous.entryBpsRich + penIncRich)), entryFloor, effectiveEntryHigh)
        : steppedRich;
      const prevUnpenRich = previous.breakdown?.l2UnwindBandRichBps !== undefined
        ? Math.min(previous.entryBpsRich, previous.breakdown.l2UnwindBandRichBps + feeOneWay)
        : previous.entryBpsRich;
      unpenEntryBpsRich = smoothStep(prevUnpenRich, unpenRawEntryRich, entryFloor, effectiveEntryHigh, 2.5);
    }
    if (manualLower === null) {
      const steppedCheap = smoothStep(previous.entryBpsCheap, rawEntryCheap, entryFloor, effectiveEntryHigh, 2.5 + penIncCheap);
      entryBpsCheap = penIncCheap > 0
        ? round1Within(Math.max(steppedCheap, Math.min(rawEntryCheap, previous.entryBpsCheap + penIncCheap)), entryFloor, effectiveEntryHigh)
        : steppedCheap;
      const prevUnpenCheap = previous.breakdown?.l2UnwindBandCheapBps !== undefined
        ? Math.min(previous.entryBpsCheap, previous.breakdown.l2UnwindBandCheapBps + feeOneWay)
        : previous.entryBpsCheap;
      unpenEntryBpsCheap = smoothStep(prevUnpenCheap, unpenRawEntryCheap, entryFloor, effectiveEntryHigh, 2.5);
    }
    const richExitUpper = Math.min(config.maxExitBps, entryBpsRich - 2);
    const cheapExitUpper = Math.min(config.maxExitBps, entryBpsCheap - 2);
    exitBpsRich = smoothStep(previous.exitBpsRich, rawExitRich, Math.min(config.minExitBps, richExitUpper), richExitUpper, 1.0);
    exitBpsCheap = smoothStep(previous.exitBpsCheap, rawExitCheap, Math.min(config.minExitBps, cheapExitUpper), cheapExitUpper, 1.0);
    iocSlippageBps = smoothStep(previous.iocSlippageBps, rawIocSlip, slipLower, slipUpper, 5.0);
  }

  const l2BandRichBps = l2Band ? round1(manualUpper ?? Math.max(0.5, entryBpsRich - feeOneWay)) : undefined;
  const l2BandCheapBps = l2Band ? round1(manualLower ?? Math.max(0.5, entryBpsCheap - feeOneWay)) : undefined;
  const l2UnwindBandRichBps = l2Band && l2BandRichBps !== undefined
    ? (manualUpper !== null
      ? l2BandRichBps
      : Math.min(l2BandRichBps, round1(Math.max(0.5, unpenEntryBpsRich - feeOneWay))))
    : undefined;
  const l2UnwindBandCheapBps = l2Band && l2BandCheapBps !== undefined
    ? (manualLower !== null
      ? l2BandCheapBps
      : Math.min(l2BandCheapBps, round1(Math.max(0.5, unpenEntryBpsCheap - feeOneWay))))
    : undefined;

  const baseEntry = Math.min(entryBpsRich, entryBpsCheap);
  const stopBps = round1(clamp(cost + Math.max(3 * baseEntry, 4.5 * sigma), 25, 250));
  const baseHold = profile === 'standard'
    ? (halfLifeMin !== null ? Math.round(clamp(Math.ceil(6 * halfLifeMin), 30, 720)) : 360)
    : (halfLifeMin !== null ? Math.round(clamp(Math.ceil(8 * halfLifeMin), 60, 2880)) : 480);
  const maxHoldMinutesRich = carryOf('a_rich') < -0.5 ? Math.max(30, Math.round(baseHold * 0.65)) : baseHold;
  const maxHoldMinutesCheap = carryOf('a_cheap') < -0.5 ? Math.max(30, Math.round(baseHold * 0.65)) : baseHold;

  let rawClip = Math.max(0, Math.min(config.clipUsd, safeLivePerTrade, config.maxPairNotionalUsd));
  const impact1kBps = sampleImpact1kBps(latestSample, pair.ratio);
  if (!l2Band && impact1kBps !== null) {
    if (impact1kBps > 4) rawClip *= 0.5;
    else if (impact1kBps > 2) rawClip *= 0.75;
  }
  if (singleLegRate !== null && singleLegRate > 0.1) rawClip *= 0.65;
  const clipUsd = Math.floor(rawClip);
  const minFloor = Math.max(l2Band ? (config.l2MinOrderUsd ?? 10) : 15, Math.ceil(pair.a.market.minQuote * 1.2), Math.ceil(pair.b.market.minQuote * 1.2));

  const effectiveTelemetryAdj = l2Band && manualUpper !== null && manualLower !== null ? 0 : telemetryAdj;
  const freezeSec = config.postSettlementFreezeSec ?? ARB_POST_SETTLEMENT_FREEZE_SEC;
  const postSettlementUnwindFrozenDir: Direction | undefined = isPostSettlementUnwindWindow(now, freezeSec)
    ? (hourlyCarryRich > 1e-9 ? 'a_rich' : hourlyCarryRich < -1e-9 ? 'a_cheap' : undefined)
    : undefined;
  const breakdown: AdaptiveBreakdown = {
    costFloorBps: round1(costFloor),
    bookCostBps: round1(cost),
    feeRoundTripBps: round1(feeRt),
    statTargetBps: round1(statTarget),
    telemetryAdjBps: round1(effectiveTelemetryAdj),
    effSlippageBps: round1(effSlip),
    hourlyCarryRichBps: round1(hourlyCarryRich),
    fundingTiltRichBps: round1(tiltRich),
    fundingTiltCheapBps: round1(tiltCheap),
    impact1kBps: impact1kBps !== null ? round1(impact1kBps) : null,
    minNetBps: safeMinNet,
    devBlendBps: round1(devBlend),
    sigmaBps: round1(sigma),
    ...(halfLifeMin !== null ? { halfLifeMin: round1(halfLifeMin) } : {}),
    fastReversion,
    ...(round1(effectiveTelemetryAdj) > 0 ? {
      singleLegPenaltyBps: singleLegPenalty,
      ...(l2Band && round1(slipPenalty) > 0 ? { slipPenaltyBps: round1(slipPenalty) } : {}),
    } : {}),
    ...(fillRate !== null && fillRate < 0.85 ? { fillRatePct: Math.round(fillRate * 100) } : {}),
    profile,
    inventoryMode,
    openMode,
    ...(postSettlementUnwindFrozenDir ? { postSettlementUnwindFrozenDir } : {}),
    ...(l2Band ? {
      l2HedgeMode,
      l2BandRichBps,
      l2BandCheapBps,
      l2UnwindBandRichBps,
      l2UnwindBandCheapBps,
      l2ManualBand: manualUpper !== null || manualLower !== null,
      ...(l2FlipBlocked ? { l2FlipBlocked: true } : {}),
    } : {}),
  };
  const reasons = formatAdaptiveReasons({
    costFloorBps: breakdown.costFloorBps,
    halfBookBps: round1(breakdown.bookCostBps / 2),
    feeRoundTripBps: breakdown.feeRoundTripBps,
    slip4xBps: round1(4 * breakdown.effSlippageBps),
    minNetBps: breakdown.minNetBps ?? safeMinNet,
    statTargetBps: breakdown.statTargetBps,
    devBlendBps: breakdown.devBlendBps,
    sigmaBps: breakdown.sigmaBps,
    halfLifeMin: breakdown.halfLifeMin,
    fastReversion: breakdown.fastReversion,
    samples: chosen.samples,
    hourlyCarryRichBps: breakdown.hourlyCarryRichBps,
    fundingTiltRichBps: breakdown.fundingTiltRichBps,
    fundingTiltCheapBps: breakdown.fundingTiltCheapBps,
    telemetryAdjBps: breakdown.telemetryAdjBps,
    singleLegPenaltyBps: breakdown.singleLegPenaltyBps,
    slipPenaltyBps: breakdown.slipPenaltyBps,
    impact1kBps: breakdown.impact1kBps,
    clipUsd,
    fillRatePct: breakdown.fillRatePct,
    iocSlippageBps,
    smoothed: smooth && (manualUpper === null || manualLower === null),
    profile,
    inventoryMode,
    openMode: breakdown.openMode,
    l2HedgeMode: breakdown.l2HedgeMode,
    l2BandRichBps: breakdown.l2BandRichBps,
    l2BandCheapBps: breakdown.l2BandCheapBps,
    l2ManualBand: breakdown.l2ManualBand,
    l2FlipBlocked: breakdown.l2FlipBlocked,
  });

  if (clipUsd < minFloor) {
    return {
      ready: false,
      blockedReason: `自适应切片 ${clipUsd} USD 低于两腿最小下单额 ${minFloor} USD`,
      at: now,
      regime,
      fallback,
      samples: chosen.samples,
      entryBpsRich,
      entryBpsCheap,
      exitBpsRich,
      exitBpsCheap,
      stopBps,
      maxHoldMinutesRich,
      maxHoldMinutesCheap,
      iocSlippageBps,
      clipUsd,
      breakdown,
      reasons,
    };
  }

  return {
    ready: true,
    blockedReason: null,
    at: now,
    regime,
    fallback,
    samples: chosen.samples,
    entryBpsRich,
    entryBpsCheap,
    exitBpsRich,
    exitBpsCheap,
    stopBps,
    maxHoldMinutesRich,
    maxHoldMinutesCheap,
    iocSlippageBps,
    clipUsd,
    breakdown,
    reasons,
  };
}
