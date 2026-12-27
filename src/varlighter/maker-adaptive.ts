// 预测型 Entropy ALO 挂单按配对自适应调参器（docs/dexspread.md 第 66 节，纯计算无 I/O）：
// - 全部观测指标用时间衰减 EWMA 在 O(1) 内增量更新，严禁在行情热路径排序或分配大数组；
// - 每配对每 5 秒刷新一次目标参数，结合安全上下限与单步限速 EMA 平滑输出生效参数；
// - 仅接管报价/边际/防抖/毒流 11 项参数，名义金额、止损与最大持仓时间等风控锚始终由用户手动掌控；
// - 切回手动模式（adaptive: false）立即还原用户手填配置，不覆盖原手动值。
import {
  MAKER_PAIR_RANGES,
  type MakerAdaptiveInputs,
  type MakerAdaptiveManagedKey,
  type MakerAdaptiveSnapshot,
  type MakerPairParams,
} from './maker-types.ts';

export const MAKER_ADAPTIVE_REFRESH_MS = 5_000;
export const MAKER_ADAPTIVE_MIN_SAMPLES = 5;

const SPREAD_HALF_LIFE_MS = 15_000;
const VOL_HALF_LIFE_MS = 20_000;
const BASIS_VOL_HALF_LIFE_MS = 180_000;
const LAG_HALF_LIFE_MS = 10_000;
const DEFAULT_SMOOTH_ALPHA = 0.30;

export type MakerAdaptiveManagedParams = Pick<MakerPairParams, MakerAdaptiveManagedKey>;

const MAX_STEP: Record<MakerAdaptiveManagedKey, number> = {
  minQuoteOffsetBps: 0.5,
  maxQuoteOffsetBps: 2.0,
  safetySkewBps: 0.5,
  minEdgeBps: 0.5,
  exitEdgeBps: 0.5,
  requoteDriftBps: 0.5,
  minQuoteLifeMs: 400,
  toxicMoveBps: 1.5,
  toxicOfiThreshold: 0.05,
  toxicCooldownMs: 300,
  kOfiBps: 0.3,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundStep(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function ewmaUpdate(prev: number, next: number, dtMs: number, halfLifeMs: number): number {
  if (!Number.isFinite(next)) return prev;
  if (!(dtMs > 0)) return prev;
  const alpha = 1 - Math.exp(-dtMs / halfLifeMs);
  return prev + alpha * (next - prev);
}

export function smoothStep(prev: number, target: number, alpha: number, maxStep: number): number {
  const blended = prev + alpha * (target - prev);
  const delta = clamp(blended - prev, -maxStep, maxStep);
  return prev + delta;
}

function clampToRange(key: MakerAdaptiveManagedKey, value: number): number {
  const [min, max, integer] = MAKER_PAIR_RANGES[key];
  const bounded = clamp(value, min, max);
  if (integer) return Math.round(bounded);
  return roundTo(bounded, 2);
}

/** 按实时微观结构观测计算 11 项自适应参数的原始目标值（已限幅并满足跨字段不变量）。 */
export function computeMakerAdaptiveTargets(inputs: MakerAdaptiveInputs): MakerAdaptiveManagedParams {
  const tick = Math.max(0.05, Number.isFinite(inputs.tickBps) ? inputs.tickBps : 0.5);
  const sprE = clamp(inputs.spreadEBps, tick, 40);
  const sprL = clamp(inputs.spreadLBps, 0, 40);
  const vol = clamp(inputs.binanceVolBps, 0.3, 30);
  const elVol = clamp(inputs.basisElVolBps, 0, 20);
  const lagMs = inputs.entropyLagMs !== null && Number.isFinite(inputs.entropyLagMs)
    ? clamp(inputs.entropyLagMs, 20, 3_000)
    : 260;
  const lagFactor = clamp(lagMs / 300, 0.5, 3.0);
  const netCost = Number.isFinite(inputs.netCostBps) ? inputs.netCostBps : 0;
  const costFloor = Math.max(0, netCost) + 0.75 * sprL;
  const highBasisPenalty = elVol > 3.0 ? 0.5 * (elVol - 3.0) : 0;
  const cycleMs = clamp(Number.isFinite(inputs.cycleMs) ? inputs.cycleMs : 1_050, 0, 10_000);

  // 允许 1-tick 盘口合法贴一档挂单，避免点差收窄至 1 tick 时被 minQuoteOffsetBps 反复自撤。
  const minQuoteOffsetBps = clamp(Math.min(0.85 * tick, 0.25 * sprE), 0, 8.0);
  const maxQuoteOffsetBps = clamp(
    Math.max(12, 3.0 * sprE + 2.0 * elVol + 2.0 * vol),
    Math.max(12, minQuoteOffsetBps + 5),
    60,
  );
  const safetySkewBps = clamp(0.45 * vol * Math.sqrt(lagFactor) + 0.35 * elVol + 0.5 * tick, 0.8, 12.0);
  const minEdgeBps = clamp(costFloor + 0.45 * vol + 0.75 * elVol + highBasisPenalty + 0.5 * tick, 1.5, 25.0);
  // 减仓初始目标边际恒为正并按开仓门槛与点差留利；若持仓久未成交则在前 25% 平台期后平滑衰减至保本/有限让利，不再静态输出负值。
  const exitEdgeCap = Math.max(0.5, Math.min(6.0, minEdgeBps - 0.5));
  const exitEdgeRaw = Math.max(0.8, 0.5 * minEdgeBps, 0.75 * costFloor + 0.35 * sprE + 0.25 * tick);
  const exitEdgeBps = clamp(exitEdgeRaw, 0.5, exitEdgeCap);
  const requoteDriftBps = clamp(Math.max(2.0 * tick, 0.60 * sprE, 1.0 * vol, 2.0), 2.0, 12.0);
  const lifeScale = clamp(2.0 / Math.max(0.8, vol), 0.85, 1.8);
  const minQuoteLifeMs = clamp(roundStep(Math.max(cycleMs * 2.5, 2_500) * lifeScale, 50), 2_200, 8_000);
  const toxicMoveBps = clamp(Math.max(2.5 * vol, 2.5 * tick, 3.0), 2.5, 25.0);
  const toxicOfiThreshold = clamp(0.65 + (vol < 1.5 ? 0.10 : 0) + (sprE > 4 ? 0.05 : 0), 0.55, 0.90);
  const toxicCooldownMs = clamp(roundStep(1_000 + lagMs * 1.5 + vol * 200, 100), 1_000, 6_000);
  const kOfiBps = clamp(Math.min(2.5, Math.max(0.8, 0.5 * sprE)), 0.8, 3.0);

  return enforceAdaptiveInvariants({
    minQuoteOffsetBps: roundTo(minQuoteOffsetBps, 2),
    maxQuoteOffsetBps: roundTo(maxQuoteOffsetBps, 2),
    safetySkewBps: roundTo(safetySkewBps, 2),
    minEdgeBps: roundTo(minEdgeBps, 2),
    exitEdgeBps: roundTo(exitEdgeBps, 2),
    requoteDriftBps: roundTo(requoteDriftBps, 2),
    minQuoteLifeMs: Math.round(minQuoteLifeMs),
    toxicMoveBps: roundTo(toxicMoveBps, 2),
    toxicOfiThreshold: roundTo(toxicOfiThreshold, 2),
    toxicCooldownMs: Math.round(toxicCooldownMs),
    kOfiBps: roundTo(kOfiBps, 2),
  });
}

function enforceAdaptiveInvariants(raw: MakerAdaptiveManagedParams): MakerAdaptiveManagedParams {
  const minQuoteOffsetBps = clampToRange('minQuoteOffsetBps', clamp(raw.minQuoteOffsetBps, 0, 8.0));
  const maxQuoteOffsetBps = clampToRange('maxQuoteOffsetBps', clamp(raw.maxQuoteOffsetBps, Math.max(12, minQuoteOffsetBps + 5), 60));
  const safetySkewBps = clampToRange('safetySkewBps', clamp(raw.safetySkewBps, 0.8, 12.0));
  const minEdgeBps = clampToRange('minEdgeBps', clamp(raw.minEdgeBps, 1.5, 25.0));
  const exitEdgeBps = clampToRange('exitEdgeBps', clamp(raw.exitEdgeBps, 0.5, Math.max(0.5, Math.min(6.0, minEdgeBps - 0.5))));
  const requoteDriftBps = clampToRange('requoteDriftBps', clamp(raw.requoteDriftBps, 2.0, 12.0));
  const minQuoteLifeMs = clampToRange('minQuoteLifeMs', clamp(roundStep(raw.minQuoteLifeMs, 50), 2_200, 8_000));
  const toxicMoveBps = clampToRange('toxicMoveBps', clamp(raw.toxicMoveBps, 2.5, 25.0));
  const toxicOfiThreshold = clampToRange('toxicOfiThreshold', clamp(raw.toxicOfiThreshold, 0.55, 0.90));
  const toxicCooldownMs = clampToRange('toxicCooldownMs', clamp(roundStep(raw.toxicCooldownMs, 100), 1_000, 6_000));
  const kOfiBps = clampToRange('kOfiBps', clamp(raw.kOfiBps, 0.8, 3.0));

  return {
    minQuoteOffsetBps,
    maxQuoteOffsetBps,
    safetySkewBps,
    minEdgeBps,
    exitEdgeBps,
    requoteDriftBps,
    minQuoteLifeMs,
    toxicMoveBps,
    toxicOfiThreshold,
    toxicCooldownMs,
    kOfiBps,
  };
}

export function smoothAdaptiveParams(
  prev: MakerAdaptiveManagedParams | null,
  target: MakerAdaptiveManagedParams,
  alpha = DEFAULT_SMOOTH_ALPHA,
): MakerAdaptiveManagedParams {
  if (!prev) return enforceAdaptiveInvariants(target);
  return enforceAdaptiveInvariants({
    minQuoteOffsetBps: smoothStep(prev.minQuoteOffsetBps, target.minQuoteOffsetBps, alpha, MAX_STEP.minQuoteOffsetBps),
    maxQuoteOffsetBps: smoothStep(prev.maxQuoteOffsetBps, target.maxQuoteOffsetBps, alpha, MAX_STEP.maxQuoteOffsetBps),
    safetySkewBps: smoothStep(prev.safetySkewBps, target.safetySkewBps, alpha, MAX_STEP.safetySkewBps),
    minEdgeBps: smoothStep(prev.minEdgeBps, target.minEdgeBps, alpha, MAX_STEP.minEdgeBps),
    exitEdgeBps: smoothStep(prev.exitEdgeBps, target.exitEdgeBps, alpha, MAX_STEP.exitEdgeBps),
    requoteDriftBps: smoothStep(prev.requoteDriftBps, target.requoteDriftBps, alpha, MAX_STEP.requoteDriftBps),
    minQuoteLifeMs: smoothStep(prev.minQuoteLifeMs, target.minQuoteLifeMs, alpha, MAX_STEP.minQuoteLifeMs),
    toxicMoveBps: smoothStep(prev.toxicMoveBps, target.toxicMoveBps, alpha, MAX_STEP.toxicMoveBps),
    toxicOfiThreshold: smoothStep(prev.toxicOfiThreshold, target.toxicOfiThreshold, alpha, MAX_STEP.toxicOfiThreshold),
    toxicCooldownMs: smoothStep(prev.toxicCooldownMs, target.toxicCooldownMs, alpha, MAX_STEP.toxicCooldownMs),
    kOfiBps: smoothStep(prev.kOfiBps, target.kOfiBps, alpha, MAX_STEP.kOfiBps),
  });
}

function buildAdaptiveReasons(inputs: MakerAdaptiveInputs, managed: MakerAdaptiveManagedParams): string[] {
  const reasons: string[] = [
    `盘口点差 E ${inputs.spreadEBps.toFixed(2)} / L ${inputs.spreadLBps.toFixed(2)} bps，最小跳动 ${inputs.tickBps.toFixed(2)} bps`,
    `短窗波动 ${inputs.binanceVolBps.toFixed(2)} bps，跨所基差 ${inputs.basisElBps >= 0 ? '+' : ''}${inputs.basisElBps.toFixed(2)} bps（抖动 ${inputs.basisElVolBps.toFixed(2)} bps）`,
    `改价防抖 ${managed.requoteDriftBps.toFixed(2)} bps / 留存 ${managed.minQuoteLifeMs} ms（往返延迟 ${Math.round(inputs.cycleMs)} ms）`,
  ];
  if (inputs.entropyLagMs !== null) {
    reasons.push(`Entropy 滞后 ${Math.round(inputs.entropyLagMs)} ms，毒流急动阈值 ${managed.toxicMoveBps.toFixed(1)} bps / OFI ${managed.toxicOfiThreshold.toFixed(2)}`);
  }
  return reasons;
}

export interface MakerAdaptiveObservation {
  nowMs: number;
  tickBps: number;
  spreadEBps: number;
  spreadLBps: number;
  velShortBps: number | null;
  basisElBps: number;
  rawBasisElBps: number | null;
  entropyLagMs: number | null;
  netCostBps: number;
  cycleMs: number;
}

/** 单配对 O(1) 滚动微观结构观测与 5s 缓存自适应调参器。 */
export class MakerAdaptiveTracker {
  private samples = 0;
  private lastObsAt: number | null = null;
  private tickBps = 0.5;
  private spreadEBps = 2.0;
  private spreadLBps = 1.5;
  private velSqEwma = 1.0;
  private basisElBps = 0;
  private basisElVolBps = 1.0;
  private entropyLagMs: number | null = null;
  private netCostBps = 0;
  private cycleMs = 1_050;

  private smoothed: MakerAdaptiveManagedParams | null = null;
  private cached: MakerAdaptiveSnapshot | null = null;
  private cachedAt = -Infinity;
  private cachedBaseSig = '';

  observe(obs: MakerAdaptiveObservation): void {
    if (!Number.isFinite(obs.nowMs)) return;
    if (this.samples > 0 && this.lastObsAt !== null && obs.nowMs <= this.lastObsAt) return;
    const dtMs = this.lastObsAt !== null ? Math.max(0, obs.nowMs - this.lastObsAt) : 0;
    const isFirst = this.samples === 0;
    if (obs.tickBps > 0 && Number.isFinite(obs.tickBps)) {
      this.tickBps = obs.tickBps;
    }
    if (obs.spreadEBps >= 0 && Number.isFinite(obs.spreadEBps)) {
      this.spreadEBps = isFirst ? obs.spreadEBps : ewmaUpdate(this.spreadEBps, obs.spreadEBps, dtMs || 250, SPREAD_HALF_LIFE_MS);
    }
    if (obs.spreadLBps >= 0 && Number.isFinite(obs.spreadLBps)) {
      this.spreadLBps = isFirst ? obs.spreadLBps : ewmaUpdate(this.spreadLBps, obs.spreadLBps, dtMs || 250, SPREAD_HALF_LIFE_MS);
    }
    if (obs.velShortBps !== null && Number.isFinite(obs.velShortBps)) {
      const sq = obs.velShortBps * obs.velShortBps;
      this.velSqEwma = isFirst ? Math.max(0.09, sq) : ewmaUpdate(this.velSqEwma, sq, dtMs || 250, VOL_HALF_LIFE_MS);
    }
    if (Number.isFinite(obs.basisElBps)) {
      this.basisElBps = obs.basisElBps;
    }
    if (obs.rawBasisElBps !== null && Number.isFinite(obs.rawBasisElBps)) {
      const dev = Math.abs(obs.rawBasisElBps - this.basisElBps);
      this.basisElVolBps = isFirst ? dev : ewmaUpdate(this.basisElVolBps, dev, dtMs || 250, BASIS_VOL_HALF_LIFE_MS);
    }
    if (obs.entropyLagMs !== null && Number.isFinite(obs.entropyLagMs) && obs.entropyLagMs >= 0) {
      this.entropyLagMs = this.entropyLagMs === null
        ? obs.entropyLagMs
        : ewmaUpdate(this.entropyLagMs, obs.entropyLagMs, dtMs || 250, LAG_HALF_LIFE_MS);
    }
    if (Number.isFinite(obs.netCostBps)) this.netCostBps = obs.netCostBps;
    if (Number.isFinite(obs.cycleMs) && obs.cycleMs >= 0) this.cycleMs = obs.cycleMs;

    this.samples++;
    this.lastObsAt = Math.max(this.lastObsAt ?? obs.nowMs, obs.nowMs);
  }

  currentInputs(): MakerAdaptiveInputs | null {
    if (this.samples === 0) return null;
    return {
      tickBps: roundTo(this.tickBps, 3),
      spreadEBps: roundTo(this.spreadEBps, 3),
      spreadLBps: roundTo(this.spreadLBps, 3),
      binanceVolBps: roundTo(Math.sqrt(Math.max(0, this.velSqEwma)), 3),
      basisElBps: roundTo(this.basisElBps, 3),
      basisElVolBps: roundTo(this.basisElVolBps, 3),
      entropyLagMs: this.entropyLagMs !== null ? Math.round(this.entropyLagMs) : null,
      netCostBps: roundTo(this.netCostBps, 3),
      cycleMs: Math.round(this.cycleMs),
    };
  }

  /** 读取当前生效参数快照：配置不变且距上次刷新未满 5 秒直接复用缓存，零分配。 */
  resolve(pairCfg: MakerPairParams, nowMs: number, forceRefresh = false): MakerAdaptiveSnapshot {
    const baseSig = `${pairCfg.adaptive ? 1 : 0}|${pairCfg.enabled ? 1 : 0}|${pairCfg.bboClip ? 1 : 0}|${pairCfg.notionalUsd}|${pairCfg.maxHoldSec}|${pairCfg.stopLossBps}|${pairCfg.shortWindowMs}|${pairCfg.longWindowMs}|${pairCfg.kVel}|${pairCfg.minEdgeBps}|${pairCfg.exitEdgeBps}|${pairCfg.safetySkewBps}|${pairCfg.minQuoteOffsetBps}|${pairCfg.maxQuoteOffsetBps}|${pairCfg.requoteDriftBps}|${pairCfg.minQuoteLifeMs}|${pairCfg.toxicMoveBps}|${pairCfg.toxicOfiThreshold}|${pairCfg.toxicCooldownMs}|${pairCfg.kOfiBps}|${Math.round(this.cycleMs)}`;
    const ready = this.samples >= MAKER_ADAPTIVE_MIN_SAMPLES;
    const readyChanged = this.cached !== null && this.cached.ready !== ready;

    if (
      !forceRefresh
      && !readyChanged
      && this.cached !== null
      && this.cachedBaseSig === baseSig
      && nowMs - this.cachedAt < MAKER_ADAPTIVE_REFRESH_MS
    ) {
      return this.cached;
    }

    const inputs = this.currentInputs();
    if (!pairCfg.adaptive) {
      this.cached = {
        enabled: false,
        ready,
        samples: this.samples,
        minSamples: MAKER_ADAPTIVE_MIN_SAMPLES,
        updatedAt: this.samples > 0 ? nowMs : null,
        inputs,
        effective: { ...pairCfg },
        reasons: ['当前为手动模式，沿用手工配对参数'],
      };
      this.cachedAt = nowMs;
      this.cachedBaseSig = baseSig;
      return this.cached;
    }

    if (!ready || !inputs) {
      this.cached = {
        enabled: true,
        ready: false,
        samples: this.samples,
        minSamples: MAKER_ADAPTIVE_MIN_SAMPLES,
        updatedAt: this.samples > 0 ? nowMs : null,
        inputs,
        effective: { ...pairCfg },
        reasons: [`自适应预热中（${this.samples}/${MAKER_ADAPTIVE_MIN_SAMPLES} 样本），暂沿用手动参数`],
      };
      this.cachedAt = nowMs;
      this.cachedBaseSig = baseSig;
      return this.cached;
    }

    const rawTargets = computeMakerAdaptiveTargets(inputs);
    this.smoothed = smoothAdaptiveParams(this.smoothed, rawTargets, DEFAULT_SMOOTH_ALPHA);
    const effective: MakerPairParams = {
      ...pairCfg,
      ...this.smoothed,
    };
    this.cached = {
      enabled: true,
      ready: true,
      samples: this.samples,
      minSamples: MAKER_ADAPTIVE_MIN_SAMPLES,
      updatedAt: nowMs,
      inputs,
      effective,
      reasons: buildAdaptiveReasons(inputs, this.smoothed),
    };
    this.cachedAt = nowMs;
    this.cachedBaseSig = baseSig;
    return this.cached;
  }

  invalidateCache(): void {
    this.cached = null;
    this.cachedAt = -Infinity;
    this.cachedBaseSig = '';
  }

  reset(): void {
    this.samples = 0;
    this.lastObsAt = null;
    this.smoothed = null;
    this.invalidateCache();
  }
}
