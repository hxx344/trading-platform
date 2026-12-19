// 公共告警迟滞与冷却状态机（Layer 0，固化 LESSONS.md L228 / L230，docs/shared-primitives.md）：
// - 独立触发阈值与恢复阈值（迟滞带，支持 above / below 双方向）
// - 连续命中次数（minConsecutiveHits）与最小持续时长（minTriggerDurationMs）双防抖（触发与恢复各自独立可配）
// - 冷却期节流（cooldownMs 控制活跃提醒节流，可选 retriggerCooldownMs 控制恢复后再次触发节流）
// - 快照时效与来源证据守卫（L228 / L230）：断源、缺数、过期快照、未来时钟偏移、源时间倒退、滚动窗口证据不完整
//   或恢复样本与触发源不匹配时，一律返回 stale_ignored，绝不误清活跃告警或误报恢复！
// - 明确区分 triggered / reminded / recovered / suppressed / stale_ignored 五类动作并支持完整快照序列化/反序列化。

export type AlertHysteresisDirection = 'above' | 'below';

export type AlertHysteresisAction =
  | 'triggered'
  | 'reminded'
  | 'recovered'
  | 'suppressed'
  | 'stale_ignored';

export type AlertStaleReason =
  | 'source_unavailable'
  | 'missing_value'
  | 'snapshot_missing'
  | 'snapshot_stale'
  | 'snapshot_future'
  | 'clock_regression'
  | 'duplicate_snapshot'
  | 'evidence_incomplete'
  | 'source_mismatch';

export type AlertSuppressReason =
  | 'healthy'
  | 'debounce_pending'
  | 'retrigger_cooldown'
  | 'cooldown'
  | 'hysteresis_hold'
  | 'recover_debounce_pending';

export interface AlertHysteresisConfig {
  /** 方向：`'above'` 表示 value >= triggerThreshold 触发、<= recoverThreshold 恢复；`'below'` 相反。默认 `'above'`。 */
  readonly direction?: AlertHysteresisDirection;
  readonly triggerThreshold: number;
  readonly recoverThreshold: number;
  /** 触发前需要的连续新鲜命中次数（默认 1）。 */
  readonly minConsecutiveHits?: number;
  /** 触发前需要持续满足触发条件的最小毫秒数（默认 0）。 */
  readonly minTriggerDurationMs?: number;
  /** 恢复前需要的连续新鲜恢复样本次数（默认 1）。 */
  readonly minRecoverConsecutiveHits?: number;
  /** 恢复前需要持续满足恢复条件的最小毫秒数（默认 0）。 */
  readonly minRecoverDurationMs?: number;
  /** 活跃期间重复提醒冷却时长（ms，默认 60_000；设为 0 表示每次触发态样本都提醒，Infinity 禁止提醒）。 */
  readonly cooldownMs?: number;
  /** 恢复后再次触发的最小冷却时长（ms，默认 0 表示允许立即重新触发）。 */
  readonly retriggerCooldownMs?: number;
  /** 处于迟滞带内（未恢复但低于触发线）是否按 cooldownMs 发出 reminded（默认 false，仅保持活跃不重复打扰）。 */
  readonly remindInHysteresisZone?: boolean;
  /** 快照允许的最大陈旧时长（observedAt - snapshotTs > maxSnapshotAgeMs 视为过期，默认 60_000）。 */
  readonly maxSnapshotAgeMs?: number;
  /** 快照允许的最大未来偏移（snapshotTs - observedAt > maxFutureSkewMs 视为异常，默认 30_000）。 */
  readonly maxFutureSkewMs?: number;
  /** L230：恢复样本是否必须匹配触发时的 sourceId（默认 true；未传 sourceId 时自动放行）。 */
  readonly requireMatchingSourceForRecovery?: boolean;
}

export interface AlertSampleInput {
  /** 当前观测数值；null / undefined / NaN / 非有限数视为断源缺数。 */
  readonly value: number | null | undefined;
  /** 评估时刻（UTC ms）。 */
  readonly observedAt: number;
  /** 底层快照生成时刻（UTC ms）；省略时默认等于 observedAt，显式传 null/NaN 视为缺失快照时间。 */
  readonly snapshotTs?: number | null;
  /** 显式源可用性标记（L228：与风控数值分离）；false 表示读取失败或断线。 */
  readonly sourceAvailable?: boolean;
  /** 滚动窗口或对账证据是否完整（L228 / L230）；false 时绝不允许恢复活跃告警。 */
  readonly evidenceComplete?: boolean;
  /** 可选目标/窗口/数据源标识（L230：用于核对恢复证据与触发目标同源）。 */
  readonly sourceId?: string | null;
}

export interface AlertHysteresisSnapshot {
  readonly version: 1;
  readonly active: boolean;
  readonly activeSince: number | null;
  readonly triggeredValue: number | null;
  readonly triggeredSourceId: string | null;
  readonly lastNotifiedAt: number | null;
  readonly lastRecoveredAt: number | null;
  readonly lastTransitionAt: number | null;
  readonly lastTransitionAction: AlertHysteresisAction | null;
  readonly lastFreshSnapshotTs: number | null;
  readonly lastObservedAt: number | null;
  readonly lastValue: number | null;
  readonly triggerStreak: number;
  readonly firstTriggerHitAt: number | null;
  readonly recoverStreak: number;
  readonly firstRecoverHitAt: number | null;
  readonly consecutiveStaleCount: number;
  readonly lastStaleAt: number | null;
  readonly lastStaleReason: AlertStaleReason | null;
  readonly triggerCount: number;
  readonly remindCount: number;
  readonly recoverCount: number;
  readonly staleIgnoredCount: number;
}

export interface AlertHysteresisEvaluation {
  readonly action: AlertHysteresisAction;
  readonly active: boolean;
  readonly changed: boolean;
  readonly value: number | null;
  readonly observedAt: number;
  readonly snapshotTs: number | null;
  readonly reason: AlertStaleReason | AlertSuppressReason | 'triggered' | 'reminded' | 'recovered';
  readonly snapshot: AlertHysteresisSnapshot;
}

interface NormalizedConfig {
  readonly direction: AlertHysteresisDirection;
  readonly triggerThreshold: number;
  readonly recoverThreshold: number;
  readonly minConsecutiveHits: number;
  readonly minTriggerDurationMs: number;
  readonly minRecoverConsecutiveHits: number;
  readonly minRecoverDurationMs: number;
  readonly cooldownMs: number;
  readonly retriggerCooldownMs: number;
  readonly remindInHysteresisZone: boolean;
  readonly maxSnapshotAgeMs: number;
  readonly maxFutureSkewMs: number;
  readonly requireMatchingSourceForRecovery: boolean;
}

const VALID_ACTIONS = new Set<AlertHysteresisAction>([
  'triggered',
  'reminded',
  'recovered',
  'suppressed',
  'stale_ignored',
]);
const VALID_STALE_REASONS = new Set<AlertStaleReason>([
  'source_unavailable',
  'missing_value',
  'snapshot_missing',
  'snapshot_stale',
  'snapshot_future',
  'clock_regression',
  'duplicate_snapshot',
  'evidence_incomplete',
  'source_mismatch',
]);

function normalizeConfig(raw: AlertHysteresisConfig): NormalizedConfig {
  const direction: AlertHysteresisDirection = raw.direction ?? 'above';
  if (direction !== 'above' && direction !== 'below') {
    throw new TypeError(`告警迟滞方向非法：${String(direction)}`);
  }
  if (typeof raw.triggerThreshold !== 'number' || !Number.isFinite(raw.triggerThreshold)) {
    throw new TypeError('triggerThreshold 须为有限数值');
  }
  if (typeof raw.recoverThreshold !== 'number' || !Number.isFinite(raw.recoverThreshold)) {
    throw new TypeError('recoverThreshold 须为有限数值');
  }
  if (direction === 'above' && raw.recoverThreshold > raw.triggerThreshold) {
    throw new TypeError('direction=above 时 recoverThreshold 不能高于 triggerThreshold');
  }
  if (direction === 'below' && raw.recoverThreshold < raw.triggerThreshold) {
    throw new TypeError('direction=below 时 recoverThreshold 不能低于 triggerThreshold');
  }

  const posInt = (val: number | undefined, fallback: number, name: string): number => {
    const n = val ?? fallback;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      throw new TypeError(`${name} 须为 >= 1 的整数`);
    }
    return n;
  };
  const nonNegNum = (val: number | undefined, fallback: number, name: string, allowInf = false): number => {
    const n = val ?? fallback;
    if (typeof n !== 'number' || Number.isNaN(n) || n < 0 || (!allowInf && !Number.isFinite(n))) {
      throw new TypeError(`${name} 须为非负有限数`);
    }
    return n;
  };

  return {
    direction,
    triggerThreshold: raw.triggerThreshold,
    recoverThreshold: raw.recoverThreshold,
    minConsecutiveHits: posInt(raw.minConsecutiveHits, 1, 'minConsecutiveHits'),
    minTriggerDurationMs: nonNegNum(raw.minTriggerDurationMs, 0, 'minTriggerDurationMs'),
    minRecoverConsecutiveHits: posInt(raw.minRecoverConsecutiveHits, 1, 'minRecoverConsecutiveHits'),
    minRecoverDurationMs: nonNegNum(raw.minRecoverDurationMs, 0, 'minRecoverDurationMs'),
    cooldownMs: nonNegNum(raw.cooldownMs, 60_000, 'cooldownMs', true),
    retriggerCooldownMs: nonNegNum(raw.retriggerCooldownMs, 0, 'retriggerCooldownMs'),
    remindInHysteresisZone: raw.remindInHysteresisZone ?? false,
    maxSnapshotAgeMs: nonNegNum(raw.maxSnapshotAgeMs, 60_000, 'maxSnapshotAgeMs'),
    maxFutureSkewMs: nonNegNum(raw.maxFutureSkewMs, 30_000, 'maxFutureSkewMs'),
    requireMatchingSourceForRecovery: raw.requireMatchingSourceForRecovery ?? true,
  };
}

function emptySnapshot(): AlertHysteresisSnapshot {
  return {
    version: 1,
    active: false,
    activeSince: null,
    triggeredValue: null,
    triggeredSourceId: null,
    lastNotifiedAt: null,
    lastRecoveredAt: null,
    lastTransitionAt: null,
    lastTransitionAction: null,
    lastFreshSnapshotTs: null,
    lastObservedAt: null,
    lastValue: null,
    triggerStreak: 0,
    firstTriggerHitAt: null,
    recoverStreak: 0,
    firstRecoverHitAt: null,
    consecutiveStaleCount: 0,
    lastStaleAt: null,
    lastStaleReason: null,
    triggerCount: 0,
    remindCount: 0,
    recoverCount: 0,
    staleIgnoredCount: 0,
  };
}

function parseNullableFinite(val: unknown): { ok: true; value: number | null } | { ok: false } {
  if (val === null) return { ok: true, value: null };
  if (typeof val === 'number' && Number.isFinite(val)) return { ok: true, value: val };
  return { ok: false };
}

function parseNullableString(val: unknown): { ok: true; value: string | null } | { ok: false } {
  if (val === null) return { ok: true, value: null };
  if (typeof val === 'string') return { ok: true, value: val };
  return { ok: false };
}

function nonNegIntOrNull(val: unknown): number | null {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : null;
}

/**
 * 校验并反序列化持久化的告警迟滞快照；任一字段类型或枚举非法、结构损坏或版本不匹配时返回 null（拒绝坏快照覆盖）。
 */
export function parseAlertHysteresisSnapshot(raw: unknown): AlertHysteresisSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.active !== 'boolean') return null;

  const activeSince = parseNullableFinite(obj.activeSince);
  const triggeredValue = parseNullableFinite(obj.triggeredValue);
  const triggeredSourceId = parseNullableString(obj.triggeredSourceId);
  const lastNotifiedAt = parseNullableFinite(obj.lastNotifiedAt);
  const lastRecoveredAt = parseNullableFinite(obj.lastRecoveredAt);
  const lastTransitionAt = parseNullableFinite(obj.lastTransitionAt);
  const lastFreshSnapshotTs = parseNullableFinite(obj.lastFreshSnapshotTs);
  const lastObservedAt = parseNullableFinite(obj.lastObservedAt);
  const lastValue = parseNullableFinite(obj.lastValue);
  const firstTriggerHitAt = parseNullableFinite(obj.firstTriggerHitAt);
  const firstRecoverHitAt = parseNullableFinite(obj.firstRecoverHitAt);
  const lastStaleAt = parseNullableFinite(obj.lastStaleAt);

  if (
    !activeSince.ok
    || !triggeredValue.ok
    || !triggeredSourceId.ok
    || !lastNotifiedAt.ok
    || !lastRecoveredAt.ok
    || !lastTransitionAt.ok
    || !lastFreshSnapshotTs.ok
    || !lastObservedAt.ok
    || !lastValue.ok
    || !firstTriggerHitAt.ok
    || !firstRecoverHitAt.ok
    || !lastStaleAt.ok
  ) {
    return null;
  }

  const triggerStreak = nonNegIntOrNull(obj.triggerStreak);
  const recoverStreak = nonNegIntOrNull(obj.recoverStreak);
  const consecutiveStaleCount = nonNegIntOrNull(obj.consecutiveStaleCount);
  const triggerCount = nonNegIntOrNull(obj.triggerCount);
  const remindCount = nonNegIntOrNull(obj.remindCount);
  const recoverCount = nonNegIntOrNull(obj.recoverCount);
  const staleIgnoredCount = nonNegIntOrNull(obj.staleIgnoredCount);
  if (
    triggerStreak === null
    || recoverStreak === null
    || consecutiveStaleCount === null
    || triggerCount === null
    || remindCount === null
    || recoverCount === null
    || staleIgnoredCount === null
  ) {
    return null;
  }

  let lastTransitionAction: AlertHysteresisAction | null;
  if (obj.lastTransitionAction === null) {
    lastTransitionAction = null;
  } else if (typeof obj.lastTransitionAction === 'string' && VALID_ACTIONS.has(obj.lastTransitionAction as AlertHysteresisAction)) {
    lastTransitionAction = obj.lastTransitionAction as AlertHysteresisAction;
  } else {
    return null;
  }

  let lastStaleReason: AlertStaleReason | null;
  if (obj.lastStaleReason === null) {
    lastStaleReason = null;
  } else if (typeof obj.lastStaleReason === 'string' && VALID_STALE_REASONS.has(obj.lastStaleReason as AlertStaleReason)) {
    lastStaleReason = obj.lastStaleReason as AlertStaleReason;
  } else {
    return null;
  }

  return {
    version: 1,
    active: obj.active,
    activeSince: activeSince.value,
    triggeredValue: triggeredValue.value,
    triggeredSourceId: triggeredSourceId.value,
    lastNotifiedAt: lastNotifiedAt.value,
    lastRecoveredAt: lastRecoveredAt.value,
    lastTransitionAt: lastTransitionAt.value,
    lastTransitionAction,
    lastFreshSnapshotTs: lastFreshSnapshotTs.value,
    lastObservedAt: lastObservedAt.value,
    lastValue: lastValue.value,
    triggerStreak,
    firstTriggerHitAt: firstTriggerHitAt.value,
    recoverStreak,
    firstRecoverHitAt: firstRecoverHitAt.value,
    consecutiveStaleCount,
    lastStaleAt: lastStaleAt.value,
    lastStaleReason,
    triggerCount,
    remindCount,
    recoverCount,
    staleIgnoredCount,
  };
}

export function createAlertHysteresis(
  configInput: AlertHysteresisConfig,
  initialSnapshot?: AlertHysteresisSnapshot | null,
) {
  const cfg = normalizeConfig(configInput);
  let state: AlertHysteresisSnapshot = initialSnapshot
    ? (parseAlertHysteresisSnapshot(initialSnapshot) ?? emptySnapshot())
    : emptySnapshot();

  function isTriggerCondition(value: number): boolean {
    return cfg.direction === 'above'
      ? value >= cfg.triggerThreshold
      : value <= cfg.triggerThreshold;
  }

  function isRecoverCondition(value: number): boolean {
    return cfg.direction === 'above'
      ? value <= cfg.recoverThreshold
      : value >= cfg.recoverThreshold;
  }

  function snapshot(): AlertHysteresisSnapshot {
    return { ...state };
  }

  function restore(raw: unknown): boolean {
    const parsed = parseAlertHysteresisSnapshot(raw);
    if (!parsed) return false;
    state = parsed;
    return true;
  }

  function reset(): void {
    state = emptySnapshot();
  }

  function staleOutcome(
    reason: AlertStaleReason,
    observedAt: number,
    snapshotTs: number | null,
    value: number | null,
  ): AlertHysteresisEvaluation {
    // L228 核心不变量：过期/断源/缺证/异源/重复快照绝不清除 active 状态且绝不推进 lastFreshSnapshotTs；
    // 同源缺证/过期样本清零未完成防抖计数防止拼接断裂样本；异源样本（source_mismatch）与同时间戳重复快照（duplicate_snapshot）不干扰当前连续计数。
    const keepRecoverStreak = reason === 'source_mismatch' || reason === 'duplicate_snapshot';
    state = {
      ...state,
      lastObservedAt: Number.isFinite(observedAt) ? observedAt : state.lastObservedAt,
      lastTransitionAt: Number.isFinite(observedAt) ? observedAt : state.lastTransitionAt,
      lastTransitionAction: 'stale_ignored',
      triggerStreak: keepRecoverStreak ? state.triggerStreak : 0,
      firstTriggerHitAt: keepRecoverStreak ? state.firstTriggerHitAt : null,
      recoverStreak: keepRecoverStreak ? state.recoverStreak : 0,
      firstRecoverHitAt: keepRecoverStreak ? state.firstRecoverHitAt : null,
      consecutiveStaleCount: state.consecutiveStaleCount + 1,
      lastStaleAt: Number.isFinite(observedAt) ? observedAt : state.lastStaleAt,
      lastStaleReason: reason,
      staleIgnoredCount: state.staleIgnoredCount + 1,
    };
    return {
      action: 'stale_ignored',
      active: state.active,
      changed: false,
      value,
      observedAt,
      snapshotTs,
      reason,
      snapshot: snapshot(),
    };
  }

  function evaluate(sample: AlertSampleInput): AlertHysteresisEvaluation {
    const observedAt = sample.observedAt;
    if (typeof observedAt !== 'number' || !Number.isFinite(observedAt)) {
      throw new TypeError('observedAt 须为有限毫秒时间戳');
    }
    const rawValue = typeof sample.value === 'number' && Number.isFinite(sample.value) ? sample.value : null;
    const snapshotTs = sample.snapshotTs === undefined
      ? observedAt
      : (typeof sample.snapshotTs === 'number' && Number.isFinite(sample.snapshotTs) ? sample.snapshotTs : null);

    // 1. 快照可用性、数值完整性、时效、防未来毒化与单调性守卫（L228 / L230）
    if (sample.sourceAvailable === false) {
      return staleOutcome('source_unavailable', observedAt, snapshotTs, rawValue);
    }
    if (rawValue === null) {
      return staleOutcome('missing_value', observedAt, snapshotTs, null);
    }
    if (snapshotTs === null) {
      return staleOutcome('snapshot_missing', observedAt, null, rawValue);
    }
    const ageMs = observedAt - snapshotTs;
    if (ageMs > cfg.maxSnapshotAgeMs) {
      return staleOutcome('snapshot_stale', observedAt, snapshotTs, rawValue);
    }
    if (-ageMs > cfg.maxFutureSkewMs) {
      return staleOutcome('snapshot_future', observedAt, snapshotTs, rawValue);
    }
    if (state.lastFreshSnapshotTs !== null && snapshotTs < state.lastFreshSnapshotTs) {
      return staleOutcome('clock_regression', observedAt, snapshotTs, rawValue);
    }
    if (state.lastFreshSnapshotTs !== null && snapshotTs === state.lastFreshSnapshotTs) {
      return staleOutcome('duplicate_snapshot', observedAt, snapshotTs, rawValue);
    }
    if (sample.evidenceComplete === false) {
      return staleOutcome('evidence_incomplete', observedAt, snapshotTs, rawValue);
    }

    const sampleSourceId = typeof sample.sourceId === 'string' && sample.sourceId.trim()
      ? sample.sourceId.trim()
      : null;

    // 2. 当前未活跃：检查触发阈值、防抖计数、持续时长与可选再触发冷却
    if (!state.active) {
      if (!isTriggerCondition(rawValue)) {
        state = {
          ...state,
          lastFreshSnapshotTs: snapshotTs,
          lastObservedAt: observedAt,
          lastValue: rawValue,
          lastTransitionAt: observedAt,
          lastTransitionAction: 'suppressed',
          triggerStreak: 0,
          firstTriggerHitAt: null,
          recoverStreak: 0,
          firstRecoverHitAt: null,
          consecutiveStaleCount: 0,
        };
        return {
          action: 'suppressed',
          active: false,
          changed: false,
          value: rawValue,
          observedAt,
          snapshotTs,
          reason: 'healthy',
          snapshot: snapshot(),
        };
      }

      const nextStreak = state.triggerStreak + 1;
      const firstHitAt = state.firstTriggerHitAt !== null && snapshotTs >= state.firstTriggerHitAt
        ? state.firstTriggerHitAt
        : snapshotTs;
      const elapsedMs = Math.max(0, snapshotTs - firstHitAt);
      const debounceReady = nextStreak >= cfg.minConsecutiveHits && elapsedMs >= cfg.minTriggerDurationMs;

      if (!debounceReady) {
        state = {
          ...state,
          lastFreshSnapshotTs: snapshotTs,
          lastObservedAt: observedAt,
          lastValue: rawValue,
          lastTransitionAt: observedAt,
          lastTransitionAction: 'suppressed',
          triggerStreak: nextStreak,
          firstTriggerHitAt: firstHitAt,
          recoverStreak: 0,
          firstRecoverHitAt: null,
          consecutiveStaleCount: 0,
        };
        return {
          action: 'suppressed',
          active: false,
          changed: false,
          value: rawValue,
          observedAt,
          snapshotTs,
          reason: 'debounce_pending',
          snapshot: snapshot(),
        };
      }

      if (
        cfg.retriggerCooldownMs > 0
        && state.lastRecoveredAt !== null
        && observedAt - state.lastRecoveredAt < cfg.retriggerCooldownMs
      ) {
        state = {
          ...state,
          lastFreshSnapshotTs: snapshotTs,
          lastObservedAt: observedAt,
          lastValue: rawValue,
          lastTransitionAt: observedAt,
          lastTransitionAction: 'suppressed',
          triggerStreak: nextStreak,
          firstTriggerHitAt: firstHitAt,
          recoverStreak: 0,
          firstRecoverHitAt: null,
          consecutiveStaleCount: 0,
        };
        return {
          action: 'suppressed',
          active: false,
          changed: false,
          value: rawValue,
          observedAt,
          snapshotTs,
          reason: 'retrigger_cooldown',
          snapshot: snapshot(),
        };
      }

      state = {
        ...state,
        active: true,
        activeSince: observedAt,
        triggeredValue: rawValue,
        triggeredSourceId: sampleSourceId,
        lastNotifiedAt: observedAt,
        lastTransitionAt: observedAt,
        lastTransitionAction: 'triggered',
        lastFreshSnapshotTs: snapshotTs,
        lastObservedAt: observedAt,
        lastValue: rawValue,
        triggerStreak: nextStreak,
        firstTriggerHitAt: firstHitAt,
        recoverStreak: 0,
        firstRecoverHitAt: null,
        consecutiveStaleCount: 0,
        triggerCount: state.triggerCount + 1,
      };
      return {
        action: 'triggered',
        active: true,
        changed: true,
        value: rawValue,
        observedAt,
        snapshotTs,
        reason: 'triggered',
        snapshot: snapshot(),
      };
    }

    // 3. 当前已活跃：先在全区间拦截异源样本（L230，防止异源推进 lastFreshSnapshotTs 或错发提醒），再核对恢复阈值
    if (
      cfg.requireMatchingSourceForRecovery
      && state.triggeredSourceId !== null
      && sampleSourceId !== state.triggeredSourceId
    ) {
      return staleOutcome('source_mismatch', observedAt, snapshotTs, rawValue);
    }

    if (!isTriggerCondition(rawValue) && isRecoverCondition(rawValue)) {
      const nextRecoverStreak = state.recoverStreak + 1;
      const firstRecAt = state.firstRecoverHitAt !== null && snapshotTs >= state.firstRecoverHitAt
        ? state.firstRecoverHitAt
        : snapshotTs;
      const recoverElapsedMs = Math.max(0, snapshotTs - firstRecAt);
      const recoverReady = nextRecoverStreak >= cfg.minRecoverConsecutiveHits
        && recoverElapsedMs >= cfg.minRecoverDurationMs;

      if (!recoverReady) {
        state = {
          ...state,
          lastFreshSnapshotTs: snapshotTs,
          lastObservedAt: observedAt,
          lastValue: rawValue,
          lastTransitionAt: observedAt,
          lastTransitionAction: 'suppressed',
          recoverStreak: nextRecoverStreak,
          firstRecoverHitAt: firstRecAt,
          consecutiveStaleCount: 0,
        };
        return {
          action: 'suppressed',
          active: true,
          changed: false,
          value: rawValue,
          observedAt,
          snapshotTs,
          reason: 'recover_debounce_pending',
          snapshot: snapshot(),
        };
      }

      state = {
        ...state,
        active: false,
        activeSince: null,
        triggeredValue: null,
        triggeredSourceId: null,
        lastRecoveredAt: observedAt,
        lastTransitionAt: observedAt,
        lastTransitionAction: 'recovered',
        lastFreshSnapshotTs: snapshotTs,
        lastObservedAt: observedAt,
        lastValue: rawValue,
        triggerStreak: 0,
        firstTriggerHitAt: null,
        recoverStreak: 0,
        firstRecoverHitAt: null,
        consecutiveStaleCount: 0,
        recoverCount: state.recoverCount + 1,
      };
      return {
        action: 'recovered',
        active: false,
        changed: true,
        value: rawValue,
        observedAt,
        snapshotTs,
        reason: 'recovered',
        snapshot: snapshot(),
      };
    }

    // 4. 仍处于活跃态（触发区或迟滞保持区）：清零恢复连续计数，按 cooldownMs 决定 reminded 或 suppressed
    const inTriggerZone = isTriggerCondition(rawValue);
    const eligibleToRemind = inTriggerZone || cfg.remindInHysteresisZone;
    const sinceNotify = state.lastNotifiedAt === null ? Infinity : observedAt - state.lastNotifiedAt;

    if (eligibleToRemind && sinceNotify >= cfg.cooldownMs) {
      state = {
        ...state,
        lastNotifiedAt: observedAt,
        lastTransitionAt: observedAt,
        lastTransitionAction: 'reminded',
        lastFreshSnapshotTs: snapshotTs,
        lastObservedAt: observedAt,
        lastValue: rawValue,
        recoverStreak: 0,
        firstRecoverHitAt: null,
        consecutiveStaleCount: 0,
        remindCount: state.remindCount + 1,
      };
      return {
        action: 'reminded',
        active: true,
        changed: false,
        value: rawValue,
        observedAt,
        snapshotTs,
        reason: 'reminded',
        snapshot: snapshot(),
      };
    }

    state = {
      ...state,
      lastTransitionAt: observedAt,
      lastTransitionAction: 'suppressed',
      lastFreshSnapshotTs: snapshotTs,
      lastObservedAt: observedAt,
      lastValue: rawValue,
      recoverStreak: 0,
      firstRecoverHitAt: null,
      consecutiveStaleCount: 0,
    };
    return {
      action: 'suppressed',
      active: true,
      changed: false,
      value: rawValue,
      observedAt,
      snapshotTs,
      reason: inTriggerZone ? 'cooldown' : 'hysteresis_hold',
      snapshot: snapshot(),
    };
  }

  return {
    config: cfg,
    evaluate,
    snapshot,
    restore,
    reset,
    isActive: (): boolean => state.active,
  };
}

export type AlertHysteresis = ReturnType<typeof createAlertHysteresis>;
