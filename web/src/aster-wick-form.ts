// Pure, DOM-free helpers, formatting, draft validation and request builders for AsterWickPage.
import type { WickStateView } from '../../src/aster-wick/engine.ts';
import type { AsterWickSetupView } from '../../src/aster-wick/setup.ts';
import type {
  UniverseExcludedEntry,
  WickConfig,
  WickDirection,
  WickEngineStatus,
  WickMode,
  WickPositionStatus,
  WickSymbolBudgetState,
  WickUnwindMode,
} from '../../src/aster-wick/types.ts';

export type AsterWickTab = 'overview' | 'universe' | 'settings' | 'history';

export const ASTER_WICK_BASE = '/api/aster-wick';

export const ASTER_WICK_TABS: readonly { id: AsterWickTab; label: string }[] = [
  { id: 'overview', label: '运行总览' },
  { id: 'universe', label: '选币与挂单网' },
  { id: 'settings', label: '参数与风控' },
  { id: 'history', label: '流水与收益' },
];

export const asterWickHref = (tab: AsterWickTab): string =>
  tab === 'overview' ? '#/aster-wick' : `#/aster-wick/${tab}`;

export const ENGINE_STATUS_LABELS: Record<WickEngineStatus, string> = {
  stopped: '已停止',
  shadow: '影子观测中',
  running: '实盘运行中',
  pausing: '正在撤单暂停',
  paused: '已暂停（监控平仓）',
  draining: '正在急停撤清',
  halted: '异常停机（需核实）',
};

export const ENGINE_STATUS_TONES: Record<WickEngineStatus, 'ok' | 'warn' | 'bad' | 'info' | ''> = {
  stopped: '',
  shadow: 'info',
  running: 'ok',
  pausing: 'warn',
  paused: 'warn',
  draining: 'warn',
  halted: 'bad',
};

export const POSITION_STATUS_LABELS: Record<WickPositionStatus, string> = {
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '回归平仓中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const POSITION_STATUS_TONES: Record<WickPositionStatus, 'ok' | 'warn' | 'bad' | 'info' | ''> = {
  hedging: 'warn',
  hedged: 'ok',
  unwinding: 'info',
  closed: '',
  attention: 'bad',
};

export const DIRECTION_LABELS: Record<WickDirection, string> = {
  long_aster: '接下针（多 Aster / 空 Binance）',
  short_aster: '接上针（空 Aster / 多 Binance）',
};

export const EXCLUDED_CATEGORY_LABELS: Record<UniverseExcludedEntry['category'], string> = {
  l205: 'L205 同账户隔离',
  depth: '深度/滑点不足',
  basis: '基差偏离过大',
  funding: '资金费异常',
  identity: '合约身份/价差拦截',
  volume: '成交量不足',
  filter: '池容量/规则过滤',
  manual: '黑名单/大币排除',
};

export const BUDGET_STATE_LABELS: Record<WickSymbolBudgetState, string> = {
  quoting: '正常挂单',
  budget_skipped: '预算已满',
  budget_trimmed: '预算收缩',
  leverage_pending: '杠杆确认中',
};

export const BUDGET_STATE_TONES: Record<WickSymbolBudgetState, 'ok' | 'warn' | 'info'> = {
  quoting: 'ok',
  budget_skipped: 'warn',
  budget_trimmed: 'warn',
  leverage_pending: 'info',
};

export function formatUsd(value: string | number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatSignedUsd(value: string | number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${n > 0 ? '+' : n < 0 ? '-' : ''}$${abs}`;
}

export function formatCompactUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${Math.round(value)}`;
}

export function formatBps(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)} bps`;
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} s`;
  return `${Math.round(value)} ms`;
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return '—';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

export function recordingExportUrl(
  table: 'events' | 'scans',
  fromAt: number,
  after: string | null = null,
  limit = table === 'scans' ? 200 : 1_000,
): string {
  const qs = new URLSearchParams({
    table,
    from: String(Math.max(0, Math.floor(fromAt))),
    limit: String(limit),
  });
  if (after) qs.set('after', after);
  return `${ASTER_WICK_BASE}/recording/export?${qs.toString()}`;
}

export function itemsToJsonl(items: readonly unknown[]): string {
  return items.map(item => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : '');
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1_000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min} 分 ${remSec} 秒`;
  const hr = Math.floor(min / 60);
  return `${hr} 小时 ${min % 60} 分`;
}

export function shortAddress(address: string): string {
  if (!address || address.length <= 12) return address || '—';
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Parse and strictly validate comma/whitespace/newline-separated symbols against backend rules. */
export function parseAndValidateSymbolList(raw: string, label: string): { symbols: string[]; errors: string[] } {
  const tokens = raw.split(/[\s,，;；]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  const out = new Set<string>();
  const errors: string[] = [];
  for (const token of tokens) {
    if (!/^[A-Z0-9]{1,24}$/.test(token)) {
      errors.push(`${label}包含无效标的「${token.slice(0, 32)}」（仅允许字母与数字，请勿带横杠或斜杠）`);
      continue;
    }
    const normalized = token.endsWith('USDT') ? token : `${token}USDT`;
    if (normalized.length > 24) {
      errors.push(`${label}标的「${normalized.slice(0, 32)}」补全 USDT 后超过 24 字符`);
      continue;
    }
    out.add(normalized);
  }
  if (out.size > 200) {
    errors.push(`${label}最多允许 200 个标的（当前 ${out.size} 个）`);
  }
  return { symbols: [...out], errors };
}

/** Parse comma/whitespace/newline-separated valid symbol tokens into canonical uppercase `*USDT` symbols. */
export function parseSymbolInput(raw: string): string[] {
  return parseAndValidateSymbolList(raw, '标的列表').symbols;
}

export interface WickConfigDraft {
  maxSymbols: string;
  scanIntervalSec: string;
  excludeTopCaps: boolean;
  allowMultiplier: boolean;
  minAsterVol24hUsd: string;
  minBinanceVol24hUsd: string;
  tierAMinDepth50BpsUsd: string;
  tierAMaxSlip5kBps: string;
  tierBMinDepth50BpsUsd: string;
  tierBMaxSlip2kBps: string;
  tierCMinDepth50BpsUsd: string;
  tierCMaxSlip500Bps: string;
  maxLiveBasisBps: string;
  maxAbsFundingRatePct: string;
  tierABps: string;
  tierAUsd: string;
  tierAMaxSideUsd: string;
  tierBBps: string;
  tierBUsd: string;
  tierBMaxSideUsd: string;
  tierCBps: string;
  tierCUsd: string;
  tierCMaxSideUsd: string;
  shrinkTriggerBps: string;
  expandTriggerBps: string;
  momentum1sBps: string;
  momentum5sBps: string;
  momentumCooldownSec: string;
  btc1mCrashBps: string;
  leverage: string;
  hedgeSlip1Bps: string;
  hedgeSlip2Bps: string;
  hedgeMarketFallback: boolean;
  hedgeMaxSpreadBps: string;
  unwindMode: WickUnwindMode;
  exitTargetBps: string;
  exitCaptureRatioPct: string;
  maxHoldMinutes: string;
  makerUnwindTimeoutSec: string;
  maxTotalNotionalUsd: string;
  maxActiveSymbols: string;
  dailyLossLimitUsd: string;
  maxConsecutiveLosses: string;
  lossPauseMinutes: string;
  maxNakedExposureUsd: string;
  maxNakedDurationSec: string;
  minAsterFreeMarginRatioPct: string;
  allowlistText: string;
  denylistText: string;
  shadowRecordingEnabled: boolean;
  shadowRecordingRetentionDays: string;
}

export function configToDraft(cfg: WickConfig): WickConfigDraft {
  return {
    maxSymbols: String(cfg.maxSymbols),
    scanIntervalSec: String(cfg.scanIntervalSec),
    excludeTopCaps: cfg.excludeTopCaps,
    allowMultiplier: cfg.allowMultiplier,
    minAsterVol24hUsd: String(cfg.minAsterVol24hUsd),
    minBinanceVol24hUsd: String(cfg.minBinanceVol24hUsd),
    tierAMinDepth50BpsUsd: String(cfg.tierAMinDepth50BpsUsd),
    tierAMaxSlip5kBps: String(cfg.tierAMaxSlip5kBps),
    tierBMinDepth50BpsUsd: String(cfg.tierBMinDepth50BpsUsd),
    tierBMaxSlip2kBps: String(cfg.tierBMaxSlip2kBps),
    tierCMinDepth50BpsUsd: String(cfg.tierCMinDepth50BpsUsd),
    tierCMaxSlip500Bps: String(cfg.tierCMaxSlip500Bps),
    maxLiveBasisBps: String(cfg.maxLiveBasisBps),
    maxAbsFundingRatePct: String(cfg.maxAbsFundingRatePct),
    tierABps: String(cfg.tierA.bps),
    tierAUsd: String(cfg.tierA.notionalUsd),
    tierAMaxSideUsd: String(cfg.tierA.maxSymbolSideUsd),
    tierBBps: String(cfg.tierB.bps),
    tierBUsd: String(cfg.tierB.notionalUsd),
    tierBMaxSideUsd: String(cfg.tierB.maxSymbolSideUsd),
    tierCBps: String(cfg.tierC.bps),
    tierCUsd: String(cfg.tierC.notionalUsd),
    tierCMaxSideUsd: String(cfg.tierC.maxSymbolSideUsd),
    shrinkTriggerBps: String(cfg.shrinkTriggerBps),
    expandTriggerBps: String(cfg.expandTriggerBps),
    momentum1sBps: String(cfg.momentum1sBps),
    momentum5sBps: String(cfg.momentum5sBps),
    momentumCooldownSec: String(cfg.momentumCooldownSec),
    btc1mCrashBps: String(cfg.btc1mCrashBps),
    leverage: String(cfg.leverage),
    hedgeSlip1Bps: String(cfg.hedgeSlip1Bps),
    hedgeSlip2Bps: String(cfg.hedgeSlip2Bps),
    hedgeMarketFallback: cfg.hedgeMarketFallback,
    hedgeMaxSpreadBps: String(cfg.hedgeMaxSpreadBps),
    unwindMode: cfg.unwindMode,
    exitTargetBps: String(cfg.exitTargetBps),
    exitCaptureRatioPct: String(Number((cfg.exitCaptureRatio * 100).toFixed(2))),
    maxHoldMinutes: String(cfg.maxHoldMinutes),
    makerUnwindTimeoutSec: String(cfg.makerUnwindTimeoutSec),
    maxTotalNotionalUsd: String(cfg.maxTotalNotionalUsd),
    maxActiveSymbols: String(cfg.maxActiveSymbols),
    dailyLossLimitUsd: String(cfg.dailyLossLimitUsd),
    maxConsecutiveLosses: String(cfg.maxConsecutiveLosses),
    lossPauseMinutes: String(cfg.lossPauseMinutes),
    maxNakedExposureUsd: String(cfg.maxNakedExposureUsd),
    maxNakedDurationSec: String(cfg.maxNakedDurationSec),
    minAsterFreeMarginRatioPct: String(Number((cfg.minAsterFreeMarginRatio * 100).toFixed(2))),
    allowlistText: cfg.allowlist.join(', '),
    denylistText: cfg.denylist.join(', '),
    shadowRecordingEnabled: cfg.shadowRecordingEnabled,
    shadowRecordingRetentionDays: String(cfg.shadowRecordingRetentionDays),
  };
}

export function applyBalancedL1Preset(draft: WickConfigDraft): WickConfigDraft {
  return {
    ...draft,
    maxSymbols: '60',
    minAsterVol24hUsd: '200000',
    minBinanceVol24hUsd: '3000000',
    tierAMinDepth50BpsUsd: '35000',
    tierAMaxSlip5kBps: '10',
    tierBMinDepth50BpsUsd: '8000',
    tierBMaxSlip2kBps: '18',
    tierCMinDepth50BpsUsd: '3000',
    tierCMaxSlip500Bps: '15',
    tierABps: '60',
    tierAUsd: '1500',
    tierAMaxSideUsd: '3000',
    tierBBps: '80',
    tierBUsd: '600',
    tierBMaxSideUsd: '1500',
    tierCBps: '100',
    tierCUsd: '300',
    tierCMaxSideUsd: '600',
    shrinkTriggerBps: '25',
    leverage: '5',
    momentum1sBps: '45',
    momentumCooldownSec: '8',
  };
}

function parseFieldNum(raw: string, label: string, min: number, max: number, errors: string[], integer = false): number {
  const n = Number(raw.trim());
  if (raw.trim() === '' || !Number.isFinite(n)) {
    errors.push(`${label}必须是有效数字`);
    return min;
  }
  if (integer && !Number.isInteger(n)) {
    errors.push(`${label}必须是整数`);
    return Math.round(n);
  }
  if (n < min || n > max) {
    errors.push(`${label}须在 ${min} 到 ${max} 之间`);
  }
  return n;
}

function parseLevelNotional(raw: string, label: string, allowZero: boolean, errors: string[]): number {
  const n = Number(raw.trim());
  if (raw.trim() === '' || !Number.isFinite(n)) {
    errors.push(`${label}必须是有效数字`);
    return allowZero ? 0 : 20;
  }
  if (allowZero && n === 0) return 0;
  if (n < 20 || n > 50_000) {
    errors.push(allowZero ? `${label}须为 0（禁用）或在 20 到 50000 之间` : `${label}须在 20 到 50000 之间`);
  }
  return n;
}

export function validateDraft(draft: WickConfigDraft, base: WickConfig): { ok: true; config: WickConfig } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const maxSymbols = parseFieldNum(draft.maxSymbols, '最大监控币数', 1, 80, errors, true);
  const scanIntervalSec = parseFieldNum(draft.scanIntervalSec, '选币刷新周期(秒)', 60, 1800, errors, true);
  const minAsterVol24hUsd = parseFieldNum(draft.minAsterVol24hUsd, 'Aster 24h 最低成交额', 10_000, 100_000_000, errors);
  const minBinanceVol24hUsd = parseFieldNum(draft.minBinanceVol24hUsd, 'Binance 24h 最低成交额', 100_000, 1_000_000_000, errors);
  const tierAMinDepth50BpsUsd = parseFieldNum(draft.tierAMinDepth50BpsUsd, 'A 档 50bps 最低深度', 5_000, 5_000_000, errors);
  const tierAMaxSlip5kBps = parseFieldNum(draft.tierAMaxSlip5kBps, 'A 档 5k 最大滑点', 1, 100, errors);
  const tierBMinDepth50BpsUsd = parseFieldNum(draft.tierBMinDepth50BpsUsd, 'B 档 50bps 最低深度', 2_000, 5_000_000, errors);
  const tierBMaxSlip2kBps = parseFieldNum(draft.tierBMaxSlip2kBps, 'B 档 2k 最大滑点', 1, 150, errors);
  const tierCMinDepth50BpsUsd = parseFieldNum(draft.tierCMinDepth50BpsUsd, 'C 档 50bps 最低深度', 1_000, 5_000_000, errors);
  const tierCMaxSlip500Bps = parseFieldNum(draft.tierCMaxSlip500Bps, 'C 档 500 最大滑点', 1, 150, errors);
  const maxLiveBasisBps = parseFieldNum(draft.maxLiveBasisBps, '暂停开仓基差阈值', 5, 150, errors);
  const maxAbsFundingRatePct = parseFieldNum(draft.maxAbsFundingRatePct, '资金费绝对值上限(%)', 0.02, 2.0, errors);

  const aBps = parseFieldNum(draft.tierABps, 'A 档挂单偏离(bps)', 20, 900, errors);
  const aUsd = parseLevelNotional(draft.tierAUsd, 'A 档单笔金额($)', false, errors);
  const aMax = parseFieldNum(draft.tierAMaxSideUsd, 'A 档单币单侧上限($)', 50, 100_000, errors);
  if (aMax < aUsd) errors.push('A 档单币单侧上限不能小于单笔金额');

  const bBps = parseFieldNum(draft.tierBBps, 'B 档挂单偏离(bps)', 20, 900, errors);
  const bUsd = parseLevelNotional(draft.tierBUsd, 'B 档单笔金额($)', false, errors);
  const bMax = parseFieldNum(draft.tierBMaxSideUsd, 'B 档单币单侧上限($)', 50, 100_000, errors);
  if (bMax < bUsd) errors.push('B 档单币单侧上限不能小于单笔金额');

  const cBps = parseFieldNum(draft.tierCBps, 'C 档挂单偏离(bps)', 20, 900, errors);
  const cUsd = parseLevelNotional(draft.tierCUsd, 'C 档单笔金额($)', true, errors);
  const cMax = parseFieldNum(draft.tierCMaxSideUsd, 'C 档单币单侧上限($)', 50, 100_000, errors);
  if (cMax < cUsd) errors.push('C 档单币单侧上限不能小于单笔金额');

  const shrinkTriggerBps = parseFieldNum(draft.shrinkTriggerBps, '逆向逼近撤单阈值(bps)', 5, 100, errors);
  if (shrinkTriggerBps >= aBps || shrinkTriggerBps >= bBps || shrinkTriggerBps >= cBps) {
    errors.push('逆向逼近撤单阈值必须小于 A/B/C 档挂单偏离');
  }
  const expandTriggerBps = parseFieldNum(draft.expandTriggerBps, '远离惰性改挂阈值(bps)', 5, 200, errors);
  const momentum1sBps = parseFieldNum(draft.momentum1sBps, '1 秒动量撤单阈值(bps)', 5, 300, errors);
  const momentum5sBps = parseFieldNum(draft.momentum5sBps, '5 秒动量撤单阈值(bps)', 15, 500, errors);
  const momentumCooldownSec = parseFieldNum(draft.momentumCooldownSec, '动量撤单冷却时长(秒)', 3, 180, errors, true);
  const btc1mCrashBps = parseFieldNum(draft.btc1mCrashBps, 'BTC 1 分钟熔断阈值(bps)', 30, 500, errors);
  const leverage = parseFieldNum(draft.leverage, '目标杠杆倍数', 1, 20, errors, true);

  const hedgeSlip1Bps = parseFieldNum(draft.hedgeSlip1Bps, '一轮对冲滑点保护(bps)', 5, 300, errors);
  const hedgeSlip2Bps = parseFieldNum(draft.hedgeSlip2Bps, '二轮对冲滑点保护(bps)', 10, 500, errors);
  if (hedgeSlip2Bps < hedgeSlip1Bps) errors.push('二轮对冲滑点保护不能小于一轮滑点');
  const hedgeMaxSpreadBps = parseFieldNum(draft.hedgeMaxSpreadBps, '市价兜底最大盘口点差(bps)', 20, 500, errors);

  const exitTargetBps = parseFieldNum(draft.exitTargetBps, '回归止盈目标价差(bps)', -20, 100, errors);
  const exitCaptureRatioPct = parseFieldNum(draft.exitCaptureRatioPct, '回归收益收回比例(%)', 20, 100, errors);
  const maxHoldMinutes = parseFieldNum(draft.maxHoldMinutes, '最长持仓超时(分钟)', 1, 120, errors, true);
  const makerUnwindTimeoutSec = parseFieldNum(draft.makerUnwindTimeoutSec, 'Maker 平仓降级超时(秒)', 15, 600, errors, true);

  const maxTotalNotionalUsd = parseFieldNum(draft.maxTotalNotionalUsd, '总在途名义上限($)', 200, 500_000, errors);
  const maxActiveSymbols = parseFieldNum(draft.maxActiveSymbols, '最大同时活跃持仓币数', 1, 30, errors, true);
  const dailyLossLimitUsd = parseFieldNum(draft.dailyLossLimitUsd, '当日累计亏损熔断($)', 10, 50_000, errors);
  const maxConsecutiveLosses = parseFieldNum(draft.maxConsecutiveLosses, '连亏暂停次数', 1, 20, errors, true);
  const lossPauseMinutes = parseFieldNum(draft.lossPauseMinutes, '连亏暂停时长(分钟)', 1, 240, errors, true);
  const maxNakedExposureUsd = parseFieldNum(draft.maxNakedExposureUsd, '裸露敞口熔断阈值($)', 50, 20_000, errors);
  const maxNakedDurationSec = parseFieldNum(draft.maxNakedDurationSec, '裸露敞口容忍时长(秒)', 2, 60, errors, true);
  const minAsterFreeMarginRatioPct = parseFieldNum(draft.minAsterFreeMarginRatioPct, 'Aster 最低保留可用保证金(%)', 10, 90, errors);

  const allowParsed = parseAndValidateSymbolList(draft.allowlistText, '优先白名单');
  const denyParsed = parseAndValidateSymbolList(draft.denylistText, '永久黑名单');
  errors.push(...allowParsed.errors, ...denyParsed.errors);
  const shadowRecordingRetentionDays = parseFieldNum(draft.shadowRecordingRetentionDays, '影子实盘录制保留天数', 1, 30, errors, true);

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: {
      ...base,
      maxSymbols,
      scanIntervalSec,
      excludeTopCaps: draft.excludeTopCaps,
      allowMultiplier: draft.allowMultiplier,
      minAsterVol24hUsd,
      minBinanceVol24hUsd,
      tierAMinDepth50BpsUsd,
      tierAMaxSlip5kBps,
      tierBMinDepth50BpsUsd,
      tierBMaxSlip2kBps,
      tierCMinDepth50BpsUsd,
      tierCMaxSlip500Bps,
      maxLiveBasisBps,
      maxAbsFundingRatePct,
      tierA: { bps: aBps, notionalUsd: aUsd, maxSymbolSideUsd: aMax },
      tierB: { bps: bBps, notionalUsd: bUsd, maxSymbolSideUsd: bMax },
      tierC: { bps: cBps, notionalUsd: cUsd, maxSymbolSideUsd: cMax },
      shrinkTriggerBps,
      expandTriggerBps,
      momentum1sBps,
      momentum5sBps,
      momentumCooldownSec,
      btc1mCrashBps,
      leverage,
      hedgeSlip1Bps,
      hedgeSlip2Bps,
      hedgeMarketFallback: draft.hedgeMarketFallback,
      hedgeMaxSpreadBps,
      unwindMode: draft.unwindMode,
      exitTargetBps,
      exitCaptureRatio: Number((exitCaptureRatioPct / 100).toFixed(4)),
      maxHoldMinutes,
      makerUnwindTimeoutSec,
      maxTotalNotionalUsd,
      maxActiveSymbols,
      dailyLossLimitUsd,
      maxConsecutiveLosses,
      lossPauseMinutes,
      maxNakedExposureUsd,
      maxNakedDurationSec,
      minAsterFreeMarginRatio: Number((minAsterFreeMarginRatioPct / 100).toFixed(4)),
      allowlist: allowParsed.symbols,
      denylist: denyParsed.symbols,
      shadowRecordingEnabled: draft.shadowRecordingEnabled,
      shadowRecordingRetentionDays,
    },
  };
}

export function liveStartBlocker(state: WickStateView): string | null {
  if (state.exposure.attentionCount > 0) {
    return `存在 ${state.exposure.attentionCount} 笔待人工核对（attention）仓位，请先在下方核实并归档`;
  }
  if (state.liveTodayStats.netPnlUsd <= -state.config.dailyLossLimitUsd) {
    return `今日实盘亏损已触及日亏上限 ${formatUsd(state.config.dailyLossLimitUsd)}`;
  }
  return null;
}

export function liveStartConfirmText(state: WickStateView): string {
  const bnText = state.binanceSource === 'oil'
    ? `复用 oil Binance 账户（***${state.binanceAccountId.slice(-4)}，已启用 L205 同账户隔离）`
    : `独立 Binance 账户（***${state.binanceAccountId.slice(-4)}）`;
  const lines = [
    `即将以「实盘模式（LIVE）」启动 Aster 接针策略：`,
    `• Aster 专用账户：${state.asterAccountName}（${shortAddress(state.asterAccountId)}，须为单向持仓模式）`,
    `• Binance 对冲腿：${bnText}`,
    `• 敞口与日亏上限：总名义 ${formatUsd(state.config.maxTotalNotionalUsd, 0)} / 最多 ${state.config.maxActiveSymbols} 币 / 日亏熔断 ${formatUsd(state.config.dailyLossLimitUsd, 0)}`,
    `• 保证金预算与杠杆：最低保留 ${Math.round(state.config.minAsterFreeMarginRatio * 100)}% 可用保证金，按币种评分高到低铺网；目标杠杆 ${state.config.leverage}x（受限币种自动降档）`,
    `• 平仓方式：${state.config.unwindMode === 'maker_first' ? 'Aster GTX Maker 优先 + Binance IOC 秒跟（超时降级双边 IOC）' : '双边 IOC 快平'}`,
    '• 服务重启策略：更新或重启后，若冷启动核验与实盘预检全部通过将自动恢复实盘；检出异常或停机窗口成交则自动拦截。',
  ];
  if (state.status === 'halted') {
    lines.push(`• 本次将同时解除上次异常停机状态（原因：${state.haltReason ?? '未知'}）。`);
  }
  lines.push('确认使用真实资金挂出 GTX 接针限价单并自动同步对冲吗？');
  return lines.join('\n');
}

export function emergencyCancelConfirmText(state: WickStateView): string {
  return `确认执行「急停全撤」？将立即撤销全部 ${state.exposure.activeQuotesCount} 笔活动 wk-* 挂单（含 Maker 平仓单）并将模块切入异常停机（halted）状态，在途持仓不会自动平仓。`;
}

export function startBody(
  requestId: string,
  mode: WickMode,
  options: { confirmLive?: boolean; clearHalt?: boolean; expectedRevision?: number; expectedSessionId?: string } = {},
) {
  return {
    requestId,
    mode,
    ...(options.confirmLive ? { confirmLive: true } : {}),
    ...(options.clearHalt ? { clearHalt: true } : {}),
    ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    ...(options.expectedSessionId !== undefined ? { expectedSessionId: options.expectedSessionId } : {}),
  };
}

export function sessionActionBody(requestId: string, expectedSessionId: string, extra?: Record<string, unknown>) {
  return { requestId, expectedSessionId, ...(extra ?? {}) };
}

export function saveConfigBody(requestId: string, expectedRevision: number, config: WickConfig) {
  return { requestId, expectedRevision, config };
}

// ---- Page-based credential setup helpers (DOM-free for unit tests) ---------------------------------

export type AsterWickStatePayload = (WickStateView & { setup?: AsterWickSetupView }) | { setup: AsterWickSetupView };

export function isEngineReadyState(data: AsterWickStatePayload | null): data is WickStateView & { setup?: AsterWickSetupView } {
  return data !== null && 'status' in data && 'config' in data;
}

export interface AsterWickSetupForm {
  asterAccountName: string;
  asterUser: string;
  asterSigner: string;
  asterPrivateKey: string;
  binanceSource: 'oil' | 'dedicated';
  binanceAccountId: string;
  binanceAccountMode: 'standard' | 'portfolio-margin';
  binanceApiKey: string;
  binanceApiSecret: string;
}

export const emptySetupForm = (oilAvailable: boolean): AsterWickSetupForm => ({
  asterAccountName: 'wick',
  asterUser: '',
  asterSigner: '',
  asterPrivateKey: '',
  binanceSource: oilAvailable ? 'oil' : 'dedicated',
  binanceAccountId: '',
  binanceAccountMode: 'portfolio-margin',
  binanceApiKey: '',
  binanceApiSecret: '',
});

/** Plain HTTP on non-loopback/non-Tailscale host: warn before submitting private keys. */
export { insecurePage } from './page-transport.ts';

/** Format-only validation; errors NEVER echo privateKey, apiKey, or apiSecret. */
export function asterWickSetupRequest(
  form: AsterWickSetupForm,
  options: { existingAsterUser?: string | null } = {},
): { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
  const accountName = form.asterAccountName.trim() || 'wick';
  if (!/^[0-9A-Za-z_-]{1,32}$/.test(accountName)) {
    return { ok: false, message: '账户展示名须为 1–32 位字母、数字、_ 或 -' };
  }
  const user = form.asterUser.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(user) || /^0x0{40}$/i.test(user)) {
    return { ok: false, message: 'Aster 账户地址须为 0x 开头的 40 位十六进制地址' };
  }
  const rawKey = form.asterPrivateKey.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    return { ok: false, message: 'Aster API 私钥须为 64 位十六进制（可带 0x），不支持助记词' };
  }
  const signer = form.asterSigner.trim();
  if (signer && !/^0x[0-9a-fA-F]{40}$/.test(signer)) {
    return { ok: false, message: 'Aster API 钱包地址（signer）须为 0x 开头的 40 位十六进制地址' };
  }
  if (signer && signer.toLowerCase() === user.toLowerCase()) {
    return { ok: false, message: 'Aster API 钱包地址（signer）不能与账户地址相同，必须使用独立 API 钱包' };
  }

  const body: Record<string, unknown> = {
    asterAccountName: accountName,
    asterUser: user,
    asterPrivateKey: `0x${rawKey}`,
    binanceSource: form.binanceSource,
    ...(signer ? { asterSigner: signer } : {}),
    ...(options.existingAsterUser ? { confirm: options.existingAsterUser } : {}),
  };

  if (form.binanceSource === 'dedicated') {
    const accountId = form.binanceAccountId.trim();
    if (!/^[0-9A-Za-z_-]{1,64}$/.test(accountId)) {
      return { ok: false, message: '独立 Binance 账户 UID 格式无效（1–64 位字母、数字、_ 或 -）' };
    }
    if (form.binanceAccountMode !== 'standard' && form.binanceAccountMode !== 'portfolio-margin') {
      return { ok: false, message: 'Binance 账户模式无效' };
    }
    const apiKey = form.binanceApiKey.trim();
    const apiSecret = form.binanceApiSecret.trim();
    if (!apiKey || apiKey.length > 256 || /\s/.test(apiKey)) {
      return { ok: false, message: '请填写有效的独立 Binance API Key' };
    }
    if (!apiSecret || apiSecret.length > 256 || /\s/.test(apiSecret)) {
      return { ok: false, message: '请填写有效的独立 Binance API Secret' };
    }
    body.binanceAccountId = accountId;
    body.binanceAccountMode = form.binanceAccountMode;
    body.binanceApiKey = apiKey;
    body.binanceApiSecret = apiSecret;
  }

  return { ok: true, body };
}

export function removeCredentialsConfirmText(setup: AsterWickSetupView): string {
  const lines = [
    `确认移除 Aster 接针专用账户 ${setup.asterUser ?? '—'}？`,
    '服务器数据目录中的 aster-wick-credentials.json 私钥文件将被立即删除，模块回到未配置状态。',
    '交易所内的历史成交与账户资金不受影响；本地历史记录库 aster-wick.sqlite 仍保留。',
  ];
  if (setup.engineHalted) {
    lines.push('注意：当前模块处于异常停机（halted）状态，移除前请先在 Aster 与 Binance 核实没有遗留活动挂单或未平仓位。');
  }
  return lines.join('\n');
}

export function reconfigureConfirmText(setup: AsterWickSetupView, nextUser: string, nextSource: 'oil' | 'dedicated'): string {
  const lines = [
    `确认将 Aster 接针专用账户从 ${setup.asterUser ?? '—'} 更换为 ${nextUser}？`,
    `新对冲腿：${nextSource === 'oil' ? '复用 oil Binance（含 L205 隔离）' : '独立 Binance 账户'}。`,
    '更换后会重新初始化引擎并回到已停止（stopped）状态，需重新手动启动。',
  ];
  if (setup.engineHalted) {
    lines.push('注意：当前模块处于异常停机（halted）状态，请先核实原账户无遗留挂单与持仓。');
  }
  return lines.join('\n');
}
