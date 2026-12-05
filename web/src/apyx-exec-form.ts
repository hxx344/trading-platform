// Apyx CoW Swap 执行与对冲前端无 DOM 表单校验、确认文案与格式化（供页面与单元测试共用）。
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import {
  APYX_MAX_DISCOUNT_PCT,
  APYX_MAX_TIERS,
  APYX_MIN_DISCOUNT_PCT,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecStatus,
  type ApyxPositionStatus,
} from '../../src/apyx/exec-types.ts';

export type ApyxTab = 'monitor' | 'trade' | 'wallet' | 'history';

export const APYX_TABS: readonly { id: ApyxTab; label: string }[] = [
  { id: 'monitor', label: '行情监控' },
  { id: 'trade', label: 'CoW 执行与对冲' },
  { id: 'wallet', label: '热钱包与授权' },
  { id: 'history', label: '成交记录' },
];

export const APYX_EXEC_BASE = '/api/apyx/exec';

export function apyxHref(tab: ApyxTab): string {
  return tab === 'monitor' ? '#/apyx' : `#/apyx/${tab}`;
}

export const EXEC_STATUS_LABELS: Record<ApyxExecStatus, string> = {
  stopped: '已停止',
  running: '运行中',
  paused: '已暂停',
  halted: '熔断停机',
};

export const EXEC_STATUS_TONES: Record<ApyxExecStatus, 'muted' | 'ok' | 'warn' | 'err'> = {
  stopped: 'muted',
  running: 'ok',
  paused: 'warn',
  halted: 'err',
};

export const POS_STATUS_LABELS: Record<ApyxPositionStatus, string> = {
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '回归退出中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const POS_STATUS_TONES: Record<ApyxPositionStatus, 'info' | 'ok' | 'warn' | 'muted' | 'err'> = {
  hedging: 'info',
  hedged: 'ok',
  unwinding: 'warn',
  closed: 'muted',
  attention: 'err',
};

export const COW_STATUS_LABELS: Record<string, string> = {
  prepared: '已入库待发',
  open: '挂单中',
  canceling: '撤单保护窗',
  filled: '已成交',
  canceled: '已撤单',
  expired: '已过期',
  rejected: '被拒收',
  unknown: '待核对',
};

export interface ApyxTierDraft {
  discountPct: string;
  amountUsdc: string;
  enabled: boolean;
}

export interface ApyxExecConfigDraft {
  tiers: ApyxTierDraft[];
  maxTotalUsdc: string;
  orderTtlSec: string;
  refreshLeadSec: string;
  repriceThresholdBps: string;
  hedgeRatio: string;
  hedgeSlip1Bps: string;
  hedgeSlip2Bps: string;
  hedgeMarketFallback: boolean;
  hedgeMaxSpreadBps: string;
  exitTargetRatio: string;
  exitDiscountBps: string;
  maxHoldHours: string;
  strcDrop1mPct: string;
  strcDrop5mPct: string;
  strcCooldownSec: string;
  crDropStepPct: string;
  minCappedCr: string;
  maxRpcStaleSec: string;
  maxStrcStaleSec: string;
  maxDailyLossUsd: string;
  minEthGas: string;
}

export function configToDraft(cfg: ApyxExecConfig): ApyxExecConfigDraft {
  return {
    tiers: cfg.tiers.map(t => ({
      discountPct: String(t.discountPct),
      amountUsdc: String(t.amountUsdc),
      enabled: t.enabled,
    })),
    maxTotalUsdc: String(cfg.maxTotalUsdc),
    orderTtlSec: String(cfg.orderTtlSec),
    refreshLeadSec: String(cfg.refreshLeadSec),
    repriceThresholdBps: String(cfg.repriceThresholdBps),
    hedgeRatio: String(cfg.hedgeRatio),
    hedgeSlip1Bps: String(cfg.hedgeSlip1Bps),
    hedgeSlip2Bps: String(cfg.hedgeSlip2Bps),
    hedgeMarketFallback: cfg.hedgeMarketFallback,
    hedgeMaxSpreadBps: String(cfg.hedgeMaxSpreadBps),
    exitTargetRatio: String(cfg.exitTargetRatio),
    exitDiscountBps: String(cfg.exitDiscountBps),
    maxHoldHours: String(cfg.maxHoldHours),
    strcDrop1mPct: String(cfg.strcDrop1mPct),
    strcDrop5mPct: String(cfg.strcDrop5mPct),
    strcCooldownSec: String(cfg.strcCooldownSec),
    crDropStepPct: String(cfg.crDropStepPct),
    minCappedCr: String(cfg.minCappedCr),
    maxRpcStaleSec: String(cfg.maxRpcStaleSec),
    maxStrcStaleSec: String(cfg.maxStrcStaleSec),
    maxDailyLossUsd: String(cfg.maxDailyLossUsd),
    minEthGas: String(cfg.minEthGas),
  };
}

function parseFinite(raw: string, min: number, max: number, label: string, integer = false): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} 不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || (integer && !Number.isSafeInteger(n)) || n < min || n > max) {
    return { ok: false, error: `${label} 须为介于 ${min} 与 ${max} 之间的${integer ? '整数' : '数字'}` };
  }
  return { ok: true, value: n };
}

export function validateConfigDraft(draft: ApyxExecConfigDraft): { ok: true; config: ApyxExecConfig } | { ok: false; error: string } {
  if (!Array.isArray(draft.tiers) || draft.tiers.length < 1 || draft.tiers.length > APYX_MAX_TIERS) {
    return { ok: false, error: `挂单档位须为 1–${APYX_MAX_TIERS} 档` };
  }
  const tiers: ApyxExecConfig['tiers'] = [];
  const seen = new Set<string>();
  let enabledCount = 0;
  let minEnabledDiscount = Infinity;
  for (let i = 0; i < draft.tiers.length; i++) {
    const row = draft.tiers[i]!;
    const d = parseFinite(row.discountPct, APYX_MIN_DISCOUNT_PCT, APYX_MAX_DISCOUNT_PCT, `第 ${i + 1} 档脱锚折价(%)`);
    if (!d.ok) return d;
    const a = parseFinite(row.amountUsdc, 50, 500_000, `第 ${i + 1} 档金额(USDC)`);
    if (!a.ok) return a;
    const discountPct = Math.round(d.value * 100) / 100;
    const amountUsdc = Math.round(a.value * 100) / 100;
    const key = discountPct.toFixed(2);
    if (seen.has(key)) return { ok: false, error: `档位折价 ${discountPct}% 重复` };
    seen.add(key);
    if (row.enabled) {
      enabledCount++;
      if (discountPct < minEnabledDiscount) minEnabledDiscount = discountPct;
    }
    tiers.push({ discountPct, amountUsdc, enabled: row.enabled });
  }
  if (enabledCount === 0) return { ok: false, error: '至少须启用一个挂单档位' };
  tiers.sort((a, b) => a.discountPct - b.discountPct);

  const maxTotalUsdc = parseFinite(draft.maxTotalUsdc, 100, 1_000_000, '总仓位上限(USDC)');
  if (!maxTotalUsdc.ok) return maxTotalUsdc;
  const maxTotalRounded = Math.round(maxTotalUsdc.value * 100) / 100;
  for (const tier of tiers) {
    if (tier.enabled && tier.amountUsdc > maxTotalRounded) {
      return { ok: false, error: `启用档位（-${tier.discountPct}%）金额 ${tier.amountUsdc} 不能超过总上限 ${maxTotalRounded}` };
    }
  }
  const orderTtlSec = parseFinite(draft.orderTtlSec, 120, 300, '挂单有效期(秒)', true);
  if (!orderTtlSec.ok) return orderTtlSec;
  const refreshLeadSec = parseFinite(draft.refreshLeadSec, 20, 120, '提前重挂秒数', true);
  if (!refreshLeadSec.ok) return refreshLeadSec;
  if (refreshLeadSec.value >= orderTtlSec.value - 30) {
    return { ok: false, error: '提前重挂秒数须至少比挂单有效期小 30 秒' };
  }
  const repriceThresholdBps = parseFinite(draft.repriceThresholdBps, 10, 500, '改价重挂阈值(bps)', true);
  if (!repriceThresholdBps.ok) return repriceThresholdBps;
  const hedgeRatio = parseFinite(draft.hedgeRatio, 0.5, 1.0, 'STRC 对冲比率');
  if (!hedgeRatio.ok) return hedgeRatio;
  const hedgeSlip1Bps = parseFinite(draft.hedgeSlip1Bps, 5, 300, '首轮对冲滑点(bps)', true);
  if (!hedgeSlip1Bps.ok) return hedgeSlip1Bps;
  const hedgeSlip2Bps = parseFinite(draft.hedgeSlip2Bps, 10, 500, '二轮对冲滑点(bps)', true);
  if (!hedgeSlip2Bps.ok) return hedgeSlip2Bps;
  if (hedgeSlip2Bps.value < hedgeSlip1Bps.value) return { ok: false, error: '二轮对冲滑点不能小于首轮滑点' };
  const hedgeMaxSpreadBps = parseFinite(draft.hedgeMaxSpreadBps, 10, 500, '市价兜底点差上限(bps)', true);
  if (!hedgeMaxSpreadBps.ok) return hedgeMaxSpreadBps;
  const exitTargetRatio = parseFinite(draft.exitTargetRatio, 0.85, 1.01, '回归退出目标比率');
  if (!exitTargetRatio.ok) return exitTargetRatio;
  const exitTargetRounded = Math.round(exitTargetRatio.value * 10000) / 10000;
  const shallowest = 1 - minEnabledDiscount / 100;
  if (exitTargetRounded <= shallowest + 0.01) {
    return { ok: false, error: `回归退出目标比率须高于最浅买单比率（${shallowest.toFixed(4)}）至少 0.01` };
  }
  const exitDiscountBps = parseFinite(draft.exitDiscountBps, 0, 200, '退出卖单让利(bps)', true);
  if (!exitDiscountBps.ok) return exitDiscountBps;
  const maxHoldHours = parseFinite(draft.maxHoldHours, 1, 720, '最长持仓小时数', true);
  if (!maxHoldHours.ok) return maxHoldHours;
  const strcDrop1mPct = parseFinite(draft.strcDrop1mPct, 0.5, 20, 'STRC 1分钟急跌熔断(%)');
  if (!strcDrop1mPct.ok) return strcDrop1mPct;
  const strcDrop5mPct = parseFinite(draft.strcDrop5mPct, 1.0, 30, 'STRC 5分钟急跌熔断(%)');
  if (!strcDrop5mPct.ok) return strcDrop5mPct;
  if (strcDrop5mPct.value < strcDrop1mPct.value) return { ok: false, error: 'STRC 5分钟急跌阈值不能小于 1分钟阈值' };
  const strcCooldownSec = parseFinite(draft.strcCooldownSec, 30, 3600, '急跌熔断冷却(秒)', true);
  if (!strcCooldownSec.ok) return strcCooldownSec;
  const crDropStepPct = parseFinite(draft.crDropStepPct, 0.2, 20, 'CR 单轮下移熔断(%)');
  if (!crDropStepPct.ok) return crDropStepPct;
  const minCappedCr = parseFinite(draft.minCappedCr, 0.5, 0.99, 'CR 绝对下限');
  if (!minCappedCr.ok) return minCappedCr;
  const maxRpcStaleSec = parseFinite(draft.maxRpcStaleSec, 15, 180, '主网 RPC 陈旧上限(秒)', true);
  if (!maxRpcStaleSec.ok) return maxRpcStaleSec;
  const maxStrcStaleSec = parseFinite(draft.maxStrcStaleSec, 5, 120, 'STRC 报价陈旧上限(秒)', true);
  if (!maxStrcStaleSec.ok) return maxStrcStaleSec;
  const maxDailyLossUsd = parseFinite(draft.maxDailyLossUsd, 20, 100_000, '单日亏损硬熔断(USD)');
  if (!maxDailyLossUsd.ok) return maxDailyLossUsd;
  const minEthGas = parseFinite(draft.minEthGas, 0.001, 1.0, 'ETH Gas 警戒下限');
  if (!minEthGas.ok) return minEthGas;

  return {
    ok: true,
    config: {
      tiers,
      maxTotalUsdc: maxTotalRounded,
      orderTtlSec: orderTtlSec.value,
      refreshLeadSec: refreshLeadSec.value,
      repriceThresholdBps: repriceThresholdBps.value,
      hedgeRatio: Math.round(hedgeRatio.value * 1000) / 1000,
      hedgeSlip1Bps: hedgeSlip1Bps.value,
      hedgeSlip2Bps: hedgeSlip2Bps.value,
      hedgeMarketFallback: draft.hedgeMarketFallback,
      hedgeMaxSpreadBps: hedgeMaxSpreadBps.value,
      exitTargetRatio: exitTargetRounded,
      exitDiscountBps: exitDiscountBps.value,
      maxHoldHours: maxHoldHours.value,
      strcDrop1mPct: Math.round(strcDrop1mPct.value * 100) / 100,
      strcDrop5mPct: Math.round(strcDrop5mPct.value * 100) / 100,
      strcCooldownSec: strcCooldownSec.value,
      crDropStepPct: Math.round(crDropStepPct.value * 100) / 100,
      minCappedCr: Math.round(minCappedCr.value * 10000) / 10000,
      maxRpcStaleSec: maxRpcStaleSec.value,
      maxStrcStaleSec: maxStrcStaleSec.value,
      maxDailyLossUsd: Math.round(maxDailyLossUsd.value * 100) / 100,
      minEthGas: Math.round(minEthGas.value * 10000) / 10000,
    },
  };
}

export function liveStartBlocker(state: ApyxExecStateView, liveError: string | null): string | null {
  if (liveError) return `状态刷新失败（${liveError}），请恢复连接后再启动实盘`;
  if (state.liveBlockers.length > 0) return state.liveBlockers[0]!;
  return null;
}

export function liveStartConfirmText(state: ApyxExecStateView): string {
  const tiers = state.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}% / $${t.amountUsdc}`).join('，');
  return [
    '确认启动以太坊主网 CoW Swap 实盘挂单与 Binance STRCUSDT 自动对冲？',
    `热钱包：${state.wallet.address ?? '未配置'}（节点：${state.wallet.rpcHost}）`,
    `对冲账户：Binance #${state.binance.accountId ?? '未配置'}（${state.binance.accountMode ?? '-'}，对冲率 ${(state.config.hedgeRatio * 100).toFixed(0)}%）`,
    `买单档位：${tiers}；总仓位上限：$${state.config.maxTotalUsdc} USDC；挂单 TTL：${state.config.orderTtlSec}s`,
    `熔断：STRC 1m/5m 跌 ${state.config.strcDrop1mPct}%/${state.config.strcDrop5mPct}% 撤单，CR 跌破 ${state.config.minCappedCr} 或日亏 $${state.config.maxDailyLossUsd} 停机`,
    state.haltReason ? `上次停机原因：${state.haltReason}` : null,
  ].filter(Boolean).join('\n');
}

export function formatRawToken(raw: string | null | undefined, decimals: number, fracDigits = 4): string {
  if (!raw || !/^-?\d+$/.test(raw)) return '—';
  const n = BigInt(raw);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rem = abs % base;
  const fracStr = rem.toString().padStart(decimals, '0').slice(0, fracDigits).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}${fracStr ? `.${fracStr}` : ''}`;
}

export function shortHex(hex: string | null | undefined, head = 8, tail = 6): string {
  if (!hex) return '—';
  return hex.length <= head + tail + 2 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function startModeLabel(mode: ApyxExecMode): string {
  return mode === 'live' ? '实盘模式' : '观察模式';
}
