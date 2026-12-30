import type { Account, AdlRank, Venue } from '../../../src/crossex/types.ts';
import { parseSymbolInfo } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatDecimal } from './crossex-format.ts';

export function formatMarginRate(rate?: string | null, margin?: string | null): string {
  if (!rate || !margin) return '—';
  try {
    const m = new Decimal(margin), r = new Decimal(rate);
    if (!m.isFinite() || m.lte(0) || !r.isFinite()) return '—';
    return formatDecimal(r.times(100).toFixed(), 1) + '%';
  } catch { return '—'; }
}

export type RiskLevel = 'normal' | 'warn' | 'danger' | 'unknown';

export interface RiskTrack {
  pct: number | null;
  level: RiskLevel;
  label: string;
  atLimit: boolean;
  exceeded: boolean;
  warnAt: number;
  dangerAt: number;
}

export interface RiskThermometerView {
  mmr: RiskTrack;
  imr: RiskTrack;
  overall: RiskLevel;
  openBlocked: string | null;
}

const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  normal: 0,
  unknown: 1,
  warn: 2,
  danger: 3,
};

/**
 * 将 Gate CrossEx 倒数口径（权益 / 保证金）换算为风险占用百分比（保证金 / 权益 × 100%）。
 * - 保证金缺失、非有限或为负时返回 null，避免脏数据误显 0% 安全。
 * - 空仓（margin === 0）直接返回 0，避免 Gate 占位值（0、9999.99、空串）误报高危。
 * - 有保证金但权益缺失、非有限或 <= 0 时保守返回 100%。
 * - 同时取直接比值与倒数换算的较大值（保守口径），ROUND_HALF_UP 保留 2 位小数，封顶 999.99%。
 */
export function gateRiskPct(
  margin?: string | null,
  equity?: string | null,
  reciprocalRate?: string | null,
): number | null {
  if (margin == null || margin.trim() === '') return null;
  let m: InstanceType<typeof Decimal>;
  try { m = new Decimal(margin); } catch { return null; }
  if (!m.isFinite() || m.lt(0)) return null;
  if (m.isZero()) return 0;

  if (equity == null || equity.trim() === '') return 100;
  let e: InstanceType<typeof Decimal>;
  try { e = new Decimal(equity); } catch { return 100; }
  if (!e.isFinite() || e.lte(0)) return 100;

  const direct = m.div(e).times(100);
  let inv: InstanceType<typeof Decimal> | null = null;
  if (reciprocalRate != null && reciprocalRate.trim() !== '') {
    try {
      const r = new Decimal(reciprocalRate);
      if (r.isFinite()) inv = r.lte(0) ? new Decimal(100) : new Decimal(100).div(r);
    } catch { /* ignore malformed reciprocalRate and fall back to direct ratio */ }
  }
  const combined = inv ? Decimal.max(direct, inv) : direct;
  return Decimal.min(999.99, Decimal.max(0, combined)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

export function classifyRiskLevel(pct: number | null, warnAt: number, dangerAt: number): RiskLevel {
  if (pct === null || !Number.isFinite(pct)) return 'unknown';
  if (pct >= dangerAt) return 'danger';
  if (pct >= warnAt) return 'warn';
  return 'normal';
}

function buildRiskTrack(
  pct: number | null,
  warnAt: number,
  dangerAt: number,
  labels: { normal: string; warn: string; danger: string; limit: string; unknown: string },
): RiskTrack {
  const level = classifyRiskLevel(pct, warnAt, dangerAt);
  const atLimit = pct !== null && pct >= 100;
  const exceeded = pct !== null && pct > 100;
  const label = atLimit ? labels.limit : labels[level];
  return { pct, level, label, atLimit, exceeded, warnAt, dangerAt };
}

export function positionRiskThermometer(account: Pick<
  Account,
  'equity' | 'initialMargin' | 'maintenanceMargin' | 'initialMarginRate' | 'maintenanceMarginRate' | 'openBlocked'
>): RiskThermometerView {
  const mmrPct = gateRiskPct(account.maintenanceMargin, account.equity, account.maintenanceMarginRate);
  const imrPct = gateRiskPct(account.initialMargin, account.equity, account.initialMarginRate);
  const mmr = buildRiskTrack(mmrPct, 55, 75, {
    normal: '安全',
    warn: '注意',
    danger: '高危',
    limit: '强平线',
    unknown: '待核实',
  });
  const imr = buildRiskTrack(imrPct, 70, 85, {
    normal: '充裕',
    warn: '偏高',
    danger: '紧张',
    limit: '已满',
    unknown: '待核实',
  });
  let overall: RiskLevel = RISK_LEVEL_RANK[mmr.level] >= RISK_LEVEL_RANK[imr.level] ? mmr.level : imr.level;
  const openBlocked = account.openBlocked?.trim() || null;
  if (openBlocked) {
    if (mmr.atLimit || imr.atLimit) overall = 'danger';
    else if (RISK_LEVEL_RANK[overall] < RISK_LEVEL_RANK.warn) overall = 'warn';
  }
  return { mmr, imr, overall, openBlocked };
}

export type AdlRankLevel = 'danger' | 'warn' | 'normal' | 'safe';

export interface AdlRankView {
  level: AdlRankLevel;
  badge: string | null;
  upstreamText: string;
  internalText: string;
  summaryText: string;
  detailTone: 'danger' | 'warn' | 'normal';
}

const ADL_UPSTREAM_SCALES: Partial<Record<Venue, {
  readonly scale: readonly string[];
  readonly maxValue: string;
  readonly direction: string;
  readonly mediumEnd: number;
}>> = {
  GATE: { scale: ['1', '2', '3', '4', '5'], maxValue: '5', direction: '1最高', mediumEnd: 2 },
  BINANCE: { scale: ['4', '3', '2', '1', '0'], maxValue: '4', direction: '4最高', mediumEnd: 2 },
  OKX: { scale: ['5', '4', '3', '2', '1', '0'], maxValue: '5', direction: '5最高', mediumEnd: 3 },
  BYBIT: { scale: ['5', '4', '3', '2', '1', '0'], maxValue: '5', direction: '5最高', mediumEnd: 3 },
};

const ADL_STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  unsupported: '不支持只减保护单',
  rejected: '拒单停批',
  spread: '点差熔断',
  'mark-dev': '偏离标记价熔断',
  depth: '深度/冲击熔断',
  dust: '余量低于最小下单量',
  'notional-cap': '单批名义超限',
  'max-batches': '已达最大批数',
  timeout: '超时停批',
  partial: '部分成交达上限',
  'zero-fill': '零成交达上限',
  'double-adl': '双侧 ADL 冲突',
  'lag-timeout': '实仓快照滞后超限',
  'transient-exhausted': '自动恢复次数耗尽',
  'restart-limit': '重启续接超限',
  cap: '已达事件上限',
  'zero-gap': '剩余缺口已归零',
  book: '盘口不可用',
  'stale-mark': '标记价或汇率过期',
  conflict: '原单或持仓冲突',
  'manual-reconcile': '核清后已停批',
};

const ADL_PHASE_LABELS: Readonly<Record<string, string>> = {
  verifying: '核实中',
  'waiting-book': '等待盘口恢复',
  'waiting-lag': '等待实仓更新',
  'reconciling-pending': '核对在途原单',
  restarting: '短时重启复核中',
  merging: '合并同侧 ADL 中',
};

export function adlStopReasonLabel(reason?: string): string | null {
  if (!reason) return null;
  return ADL_STOP_REASON_LABELS[reason] ?? null;
}

export function adlPhaseLabel(phase?: string): string | null {
  if (!phase) return null;
  return ADL_PHASE_LABELS[phase] ?? null;
}

/** 将两层 ADL 原始档位换算为带刻度方向与综合风险分级的纯展示视图（不改变核仓与下单）。 */
export function adlRankView(rank: AdlRank): AdlRankView {
  const venue = parseSymbolInfo(rank.symbol)?.venue;
  const spec = venue ? ADL_UPSTREAM_SCALES[venue] : undefined;
  const idx = spec ? spec.scale.indexOf(rank.exchange) : -1;
  const internalNum = /^[1-5]$/.test(rank.internal) ? Number(rank.internal) : 0;
  const internalHigh = internalNum >= 4;
  const internalText = `CrossEx ${rank.internal}/5`;

  let upstreamLevel: AdlRankLevel | 'unknown' = 'unknown';
  let upstreamText = `上游 ${rank.exchange}`;
  if (spec && idx >= 0) {
    if (rank.highest || idx === 0) {
      upstreamLevel = 'danger';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·最高档）`;
    } else if (idx === 1) {
      upstreamLevel = 'warn';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·次高危）`;
    } else if (idx <= spec.mediumEnd) {
      upstreamLevel = 'normal';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·中等）`;
    } else {
      upstreamLevel = 'safe';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·偏低）`;
    }
  } else if (rank.highest) {
    upstreamLevel = 'danger';
    upstreamText = `上游 ${rank.exchange}（最高档）`;
  }

  let level: AdlRankLevel = 'normal';
  let badge: string | null = null;
  let detailTone: AdlRankView['detailTone'] = 'normal';
  if (upstreamLevel === 'danger') {
    level = 'danger';
    badge = internalHigh ? '极高危' : '上游最高危';
    detailTone = 'danger';
  } else if (upstreamLevel === 'warn') {
    level = 'warn';
    badge = internalHigh ? '偏高危' : '上游次高危';
    detailTone = 'warn';
  } else if (upstreamLevel === 'normal') {
    level = 'normal';
    badge = internalHigh ? '中等 · 内部靠前' : '中等';
  } else if (upstreamLevel === 'safe') {
    level = 'safe';
    badge = internalHigh ? '低风险 · 内部靠前' : '低风险';
  } else if (internalHigh) {
    level = 'normal';
    badge = '内部靠前';
  }

  return {
    level,
    badge,
    upstreamText,
    internalText,
    summaryText: `${upstreamText} · ${internalText}`,
    detailTone,
  };
}
