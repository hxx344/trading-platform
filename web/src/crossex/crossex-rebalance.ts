import type { PairConfig, RebalanceConfig } from '../../../src/crossex/types.ts';
import { REBALANCE_LIMITS, samePair } from '../../../src/crossex/pair.ts';

export const koreaCaps = {
  maxEwyUsd: 'EWY 持仓上限 USD', maxDailyAddUsd: '每日新增上限 USD',
  minAvailableUsd: '保留可用保证金 USD', maxCarryBps: '日净付上限 bp',
} as const;
export interface RebalanceConfigDraft {
  forceDeltaUsd: string;
  maxEwyUsd: string;
  maxDailyAddUsd: string;
  minAvailableUsd: string;
  maxCarryBps: string;
  indexTarget: boolean;
  regularOnly: boolean;
  mode: RebalanceConfig['mode'];
  intervalMin: string;
  minDriftPct: string;
  minDeltaUsd: string;
  slippageBps: string;
  tierGuard: RebalanceConfig['tierGuard'];
}

export interface RebalanceDraftEnvelope {
  draft: RebalanceConfigDraft;
  syncedSig: string;
  syncedCfg: RebalanceConfig;
  saveAttempted: boolean;
  dirty: boolean;
}

export function rebalanceConfigSignature(cfg: RebalanceConfig): string {
  return JSON.stringify([
    cfg.mode,
    cfg.intervalMin,
    cfg.minDriftPct,
    cfg.minDeltaUsd, cfg.forceDeltaUsd, cfg.windowStartBeforeCloseMin, cfg.windowEndBeforeCloseMin,
    cfg.maxEwyUsd, cfg.maxDailyAddUsd, cfg.minAvailableUsd, cfg.maxCarryBps, cfg.regularOnly, cfg.indexTarget,
    cfg.slippageBps,
    cfg.tierGuard,
  ]);
}

export interface RebalanceConfirmSnapshot {
  cfgSig: string;
  enabled: boolean;
  pair: PairConfig;
}

export interface RebalanceLiveGuardState {
  cfgSig: string;
  enabled: boolean;
  pair: PairConfig;
  busy: boolean;
  unavailable: boolean;
  configured: boolean;
}

/** L091 / #85 P2-5：确认弹窗返回后用最新 ref 状态二次核对，防止弹窗期间 2s 轮询变更规则/组合被旧值覆盖。 */
export function checkRebalanceConfirmDrift(
  before: RebalanceConfirmSnapshot,
  after: RebalanceLiveGuardState,
): string | null {
  if (after.busy || after.unavailable || !after.configured) {
    return '确认期间服务状态或连接已变化，已取消提交，请刷新核对后再试。';
  }
  if (after.cfgSig !== before.cfgSig || after.enabled !== before.enabled) {
    return '确认期间服务端调仓规则或开关已变更，已取消提交，请核对最新规则后重试。';
  }
  if (!samePair(after.pair, before.pair)) {
    return '确认期间所选组合已切换，已取消提交，请重新核对后再试。';
  }
  return null;
}

export function rebalanceDraftFromConfig(cfg: RebalanceConfig): RebalanceConfigDraft {
  return {
    mode: cfg.mode,
    forceDeltaUsd: String(cfg.forceDeltaUsd),
    maxEwyUsd: String(cfg.maxEwyUsd ?? ''), maxDailyAddUsd: String(cfg.maxDailyAddUsd ?? ''),
    minAvailableUsd: String(cfg.minAvailableUsd ?? ''), maxCarryBps: String(cfg.maxCarryBps ?? ''),
    indexTarget: !!cfg.indexTarget, regularOnly: !!cfg.regularOnly,
    intervalMin: String(cfg.intervalMin),
    minDriftPct: String(cfg.minDriftPct),
    minDeltaUsd: String(cfg.minDeltaUsd),
    slippageBps: String(cfg.slippageBps),
    tierGuard: cfg.tierGuard,
  };
}

export function rebalanceDraftDirty(draft: RebalanceConfigDraft, cfg: RebalanceConfig): boolean {
  const initial = rebalanceDraftFromConfig(cfg);
  return (Object.keys(initial) as (keyof RebalanceConfigDraft)[]).some(k => initial[k] !== draft[k]);
}

function parseRebalanceNumber(
  raw: string,
  title: string,
  limits: { min: number; max: number },
  integer = false,
): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: `请填写${title}（允许范围 ${limits.min} 至 ${limits.max}）` };
  const pattern = integer ? /^\d{1,6}$/ : /^\d{1,10}(?:\.\d{1,6})?$/;
  if (!pattern.test(trimmed)) {
    return { error: `${title}须为有效${integer ? '整数' : '正数'}（允许范围 ${limits.min} 至 ${limits.max}）` };
  }
  const numVal = Number(trimmed);
  if (!Number.isFinite(numVal) || numVal < limits.min || numVal > limits.max) {
    return { error: `${title}须在 ${limits.min} 至 ${limits.max} 之间` };
  }
  return { value: numVal };
}

/** 严格解析并校验自动调仓草稿（P2-2：空值/非法值/越界一律显式报错，严禁静默截断为下限）。 */
export function parseRebalanceConfigDraft(
  draft: RebalanceConfigDraft,
  base: RebalanceConfig,
  enabled: boolean,
): { config: RebalanceConfig } | { error: string } {
  if (draft.mode !== 'close' && draft.mode !== 'interval') return { error: '触发模式无效' };
  if (draft.tierGuard !== 'cap' && draft.tierGuard !== 'trim_anchor') return { error: '超档保护方式无效' };
  const intervalMin = parseRebalanceNumber(draft.intervalMin, '间隔（分钟）', REBALANCE_LIMITS.intervalMin, true);
  if ('error' in intervalMin) return intervalMin;
  const minDriftPct = parseRebalanceNumber(draft.minDriftPct, '最小偏离（%）', REBALANCE_LIMITS.minDriftPct);
  if ('error' in minDriftPct) return minDriftPct;
  const minDeltaUsd = parseRebalanceNumber(draft.minDeltaUsd, '最小调仓（USD）', REBALANCE_LIMITS.minDeltaUsd);
  if ('error' in minDeltaUsd) return minDeltaUsd;
  const force = parseRebalanceNumber(draft.forceDeltaUsd, '独立触发金额', REBALANCE_LIMITS.forceDeltaUsd);
  if ('error' in force) return force;
  const limits: Partial<RebalanceConfig> = {};
  for (const k of Object.keys(koreaCaps) as (keyof typeof koreaCaps)[]) {
    if (!draft[k].trim()) continue;
    const result = parseRebalanceNumber(draft[k], koreaCaps[k], REBALANCE_LIMITS[k]);
    if ('error' in result) return result;
    limits[k] = result.value;
  }
  const slippageBps = parseRebalanceNumber(draft.slippageBps, 'IOC 滑点（bp）', REBALANCE_LIMITS.slippageBps);
  if ('error' in slippageBps) return slippageBps;
  return {
    config: {
      enabled,
      mode: draft.mode,
      windowStartBeforeCloseMin: base.windowStartBeforeCloseMin,
      windowEndBeforeCloseMin: base.windowEndBeforeCloseMin,
      intervalMin: intervalMin.value,
      minDriftPct: minDriftPct.value,
      minDeltaUsd: minDeltaUsd.value,
      forceDeltaUsd: force.value, ...limits, regularOnly: draft.regularOnly, indexTarget: draft.indexTarget,
      slippageBps: slippageBps.value,
      tierGuard: draft.tierGuard,
    },
  };
}
