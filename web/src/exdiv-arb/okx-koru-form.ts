// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利前端纯函数表单校验、费率试算与错误指引（无 DOM 依赖，便于 web/test 离线单测）。
import {
  OKX_EWY_DEFAULT_MAX_SHARES,
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  OKX_KORU_DEFAULT_MAX_SHARES,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import type {
  OkxKoruAccountSource,
  OkxKoruConfig,
  OkxKoruJobAction,
  OkxKoruJobStatus,
  OkxKoruMarketView,
  OkxKoruNyCloseInfo,
  OkxKoruOrderRole,
  OkxKoruOrderStatus,
  OkxKoruPoolAccountKind,
  OkxKoruPoolAccountRow,
  OkxKoruPoolAccountStatus,
  OkxKoruPoolFaultPolicy,
  OkxKoruPoolView,
  OkxKoruPosition,
  OkxKoruRebalanceAdvice,
  OkxKoruRebalanceAdviceAction,
  OkxKoruRebalanceOutcome,
  OkxKoruTierStatus,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import { formatCutoffUtc8 } from './exdiv-arb-form.ts';

const API_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const API_SECRET_RE = /^[\x21-\x7e]{1,256}$/;
const PASSPHRASE_RE = /^[\x21-\x7e](?:[\x20-\x7e]{6,126})[\x21-\x7e]$/;
const DECIMAL_POS_RE = /^\d+(?:\.\d{1,8})?$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ACCOUNT_SOURCES: readonly OkxKoruAccountSource[] = ['dedicated', 'native', 'oil'];
const POOL_FAULT_POLICIES: readonly OkxKoruPoolFaultPolicy[] = ['pause_all', 'isolate_faulty'];
const POOL_ACCOUNT_KINDS: readonly OkxKoruPoolAccountKind[] = ['dedicated', 'native', 'oil'];
const MAX_POOL_LABEL_LENGTH = 32;
const MIN_EWY_CAP_SHARES = 1;
const MAX_EWY_CAP_SHARES = 50_000;
const MIN_KORU_CAP_SHARES = 1;
const MAX_KORU_CAP_SHARES = 500_000;

export const POOL_FAULT_POLICY_LABELS: Record<OkxKoruPoolFaultPolicy, string> = {
  pause_all: '任一号异常暂停全池（保守默认）',
  isolate_faulty: '隔离故障号，余号继续轮转',
};

export const POOL_ACCOUNT_STATUS_LABELS: Record<OkxKoruPoolAccountStatus, string> = {
  active_token: '持令牌执行中',
  healthy: '健康就绪',
  capped: '已达甜点硬帽',
  attention: '待人工核对',
  disabled: '已停用',
  unavailable: '不可用',
};

export const TIER_STATUS_LABELS: Record<OkxKoruTierStatus, string> = {
  sweet_40x: '40× 甜点档',
  buffer_zone: '935–950 股缓冲带',
  crossed_20x: '已跨档 · 20× 档',
};

export const POOL_ACCOUNT_KIND_LABELS: Record<OkxKoruPoolAccountKind, string> = {
  dedicated: '独立专户',
  native: '复用交易账户',
  oil: '复用托管全仓',
};

export const ACCOUNT_SOURCE_LABELS: Record<OkxKoruAccountSource, string> = {
  dedicated: 'OKX 专户（独立录入）',
  native: '复用交易账户（native OKX）',
  oil: '复用托管全仓（oil OKX）',
};

export const ORDER_ROLE_LABELS: Record<OkxKoruOrderRole, string> = {
  mo: '开仓首腿 · EWY Maker',
  ho: '开仓对冲 · KORU IOC',
  mc: '平仓首腿 · EWY Maker',
  hc: '平仓对冲 · KORU IOC',
  rb: '收盘调仓 · EWY',
  rh: '残腿补齐 · IOC',
  rr: '残腿只减 · IOC',
};

export const ORDER_STATUS_LABELS: Record<OkxKoruOrderStatus, string> = {
  prepared: '已落盘待发',
  sending: '发送中',
  working: '挂单排队中',
  partially_filled: '部分成交',
  canceling: '撤单中',
  filled: '全部成交',
  canceled: '已撤单',
  expired: '已过期/拒单',
  rejected: '已拒绝',
  not_sent: '未发送',
  not_created: '确认未创建',
  uncertain: '结果未知(待核)',
};

export const JOB_ACTION_LABELS: Record<OkxKoruJobAction, string> = {
  open: '分批开仓',
  close: '只减平仓',
  rebalance: 'EWY 收盘调仓',
  repair_hedge: '残腿补齐',
  repair_reduce: '残腿只减',
  reconcile: '原号核单',
  handoff: '人工交接',
};

export const JOB_STATUS_LABELS: Record<OkxKoruJobStatus, string> = {
  running: '执行中',
  stopping: '停止续批中',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
  attention: '待人工核对',
};

export const REBALANCE_ACTION_LABELS: Record<OkxKoruRebalanceAdviceAction, string> = {
  no_position: '暂无归属持仓',
  index_unavailable: '指数价不可用',
  past_cutoff: '已过除息切价',
  hold: '敞口平衡，无需调仓',
  add_long_ewy: '建议加多 EWY',
  reduce_long_ewy: '建议减多 EWY',
};

export const REBALANCE_OUTCOME_LABELS: Record<OkxKoruRebalanceOutcome, string> = {
  completed: '已完成',
  partial_capped: '已成交（触顶截断）',
  partial_stopped: '部分成交已停',
  blocked_cap: '拦截：触及名义上限',
  blocked_margin: '拦截：可用保证金不足',
  blocked_discount: '拦截：贴水已充分兑现',
  blocked_funding: '拦截：日化资金费超限',
  blocked_mismatch: '拦截：实仓核对不一致',
  blocked_l205: '拦截：L205 合约冲突',
  attention: '需人工核对',
  failed: '执行失败',
  skipped_hold: '死区内跳过',
  skipped_index: '缺少新鲜指数价',
  skipped_cutoff: '已过切价停止',
};

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatDecimalQty(value: number): string {
  const rounded = round4(Math.max(0, value));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

export interface OkxKoruCloseScopeQty {
  ewyQty: string;
  koruQty: string;
  skippedAttentionCount: number;
}

/**
 * 解析只减平仓作用范围的可平 EWY/KORU 股数上限：
 * - 单号定向时，取目标账户持仓；
 * - 全池模式时，仅汇总 `positionStatus === 'open'` 账户，自动排除 `attention` 待核账户并返回被跳过的待核账户数；
 * - 无 pool（一期单账户回退）时，回退 `fallbackPosition`。
 */
export function resolveCloseScopeQty(
  pool: Pick<OkxKoruPoolView, 'accounts'> | undefined,
  targetAccountId: string | undefined,
  fallbackPosition: Pick<OkxKoruPosition, 'ewyQty' | 'koruQty'>,
): OkxKoruCloseScopeQty {
  if (!pool) {
    return {
      ewyQty: fallbackPosition.ewyQty,
      koruQty: fallbackPosition.koruQty,
      skippedAttentionCount: 0,
    };
  }
  const target = targetAccountId
    ? pool.accounts.find(a => a.accountId === targetAccountId) ?? null
    : null;
  if (target) {
    return {
      ewyQty: target.ewyQty,
      koruQty: target.koruQty,
      skippedAttentionCount: 0,
    };
  }
  let ewySum = 0;
  let koruSum = 0;
  let skippedAttentionCount = 0;
  for (const acc of pool.accounts) {
    if (acc.positionStatus === 'open') {
      const e = Number(acc.ewyQty);
      const k = Number(acc.koruQty);
      if (Number.isFinite(e) && e > 0) ewySum += e;
      if (Number.isFinite(k) && k > 0) koruSum += k;
    } else if (acc.positionStatus === 'attention' || acc.status === 'attention') {
      skippedAttentionCount += 1;
    }
  }
  return {
    ewyQty: formatDecimalQty(ewySum),
    koruQty: formatDecimalQty(koruSum),
    skippedAttentionCount,
  };
}

/**
 * 基于单账户持仓（ewyQty / koruQty）与双腿新鲜指数价实时核算单号定向调仓 KPI 口径，
 * 与服务端 `computeRebalanceAdvice` 保持同源 3:1 公式与死区/切价规则。
 */
export function calcAccountRebalanceAdvice(
  account: Pick<OkxKoruPoolAccountRow, 'label' | 'positionStatus' | 'ewyQty' | 'koruQty'>,
  market: Pick<OkxKoruMarketView, 'ewy' | 'koru' | 'indexFresh'> & {
    metrics: { pastCutoff: boolean };
  },
  config: Pick<OkxKoruConfig, 'rebalanceMinDeltaUsd' | 'rebalanceMinDriftPct' | 'rebalanceForceDeltaUsd'>,
): OkxKoruRebalanceAdvice {
  const koruQty = Number(account.koruQty);
  const ewyQty = Number(account.ewyQty);
  const hasKoru = Number.isFinite(koruQty) && koruQty > 0;
  const safeEwyQty = Number.isFinite(ewyQty) && ewyQty > 0 ? ewyQty : 0;

  if (account.positionStatus === 'flat' || !hasKoru) {
    return {
      action: 'no_position',
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      reason: `单号「${account.label}」当前无活跃 KORU 空头持仓`,
    };
  }

  const ewyIdx = market.ewy.indexPrice ? Number(market.ewy.indexPrice) : Number.NaN;
  const koruIdx = market.koru.indexPrice ? Number(market.koru.indexPrice) : Number.NaN;
  const pastCutoff = market.metrics.pastCutoff;

  if (!market.indexFresh || !Number.isFinite(ewyIdx) || ewyIdx <= 0 || !Number.isFinite(koruIdx) || koruIdx <= 0) {
    return {
      action: pastCutoff ? 'past_cutoff' : 'index_unavailable',
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      reason: pastCutoff
        ? `单号「${account.label}」已过除息切价时刻，且双腿新鲜指数价不可用`
        : `单号「${account.label}」双腿新鲜指数价不可用，拒绝回退 mid/markPrice 计算调仓`,
    };
  }

  const targetNum = round2(3 * koruQty * koruIdx);
  const currentNum = round2(safeEwyQty * ewyIdx);
  const deltaUsdNum = round2(targetNum - currentNum);
  const driftPctNum = targetNum > 0 ? round2((deltaUsdNum / targetNum) * 100) : 0;

  const rawLot = Number(market.ewy.spec?.lotSz ?? '0.01');
  const lotSz = Number.isFinite(rawLot) && rawLot > 0 ? rawLot : 0.01;
  const absShareSteps = Math.floor((Math.abs(targetNum - currentNum) / ewyIdx + 1e-12) / lotSz);
  const absSharesStr = formatDecimalQty(absShareSteps * lotSz);
  const deltaEwyShares = absShareSteps === 0
    ? '0'
    : deltaUsdNum < 0
      ? `-${absSharesStr}`
      : absSharesStr;

  const attentionTail = account.positionStatus === 'attention'
    ? '（该号处于待核 attention 状态，须先核清残腿后方可调仓）'
    : '';

  const needRebalance =
    (Math.abs(deltaUsdNum) >= config.rebalanceMinDeltaUsd && Math.abs(driftPctNum) >= config.rebalanceMinDriftPct)
    || Math.abs(deltaUsdNum) >= config.rebalanceForceDeltaUsd;

  if (pastCutoff) {
    if (needRebalance && deltaUsdNum < 0 && absShareSteps > 0) {
      return {
        action: 'reduce_long_ewy',
        targetEwyIndexNotionalUsd: targetNum,
        currentEwyIndexNotionalUsd: currentNum,
        deltaEwyUsd: deltaUsdNum,
        deltaEwyShares,
        driftPct: driftPctNum,
        reason: `单号「${account.label}」已过切价时刻，L084 仅放行只减多头调仓（建议直接全平退出）${attentionTail}`,
      };
    }
    return {
      action: 'past_cutoff',
      targetEwyIndexNotionalUsd: targetNum,
      currentEwyIndexNotionalUsd: currentNum,
      deltaEwyUsd: deltaUsdNum,
      deltaEwyShares,
      driftPct: driftPctNum,
      reason: `单号「${account.label}」已过除息切价时刻，停止加多调仓，请直接执行只减平仓${attentionTail}`,
    };
  }

  if (!needRebalance || absShareSteps === 0) {
    return {
      action: 'hold',
      targetEwyIndexNotionalUsd: targetNum,
      currentEwyIndexNotionalUsd: currentNum,
      deltaEwyUsd: deltaUsdNum,
      deltaEwyShares,
      driftPct: driftPctNum,
      reason: `单号「${account.label}」当前 3:1 指数敞口偏离 ${driftPctNum}%（${deltaUsdNum} USD），在死区阈值内暂不调仓${attentionTail}`,
    };
  }

  if (deltaUsdNum > 0) {
    return {
      action: 'add_long_ewy',
      targetEwyIndexNotionalUsd: targetNum,
      currentEwyIndexNotionalUsd: currentNum,
      deltaEwyUsd: deltaUsdNum,
      deltaEwyShares,
      driftPct: driftPctNum,
      reason: `单号「${account.label}」3×KORU 指数敞口高于 EWY 多头 ${deltaUsdNum} USD（+${driftPctNum}%），建议补多 ${absSharesStr} 股 EWY${attentionTail}`,
    };
  }

  return {
    action: 'reduce_long_ewy',
    targetEwyIndexNotionalUsd: targetNum,
    currentEwyIndexNotionalUsd: currentNum,
    deltaEwyUsd: deltaUsdNum,
    deltaEwyShares,
    driftPct: driftPctNum,
    reason: `单号「${account.label}」EWY 多头敞口高于 3×KORU 指数目标 ${round2(Math.abs(deltaUsdNum))} USD（${driftPctNum}%），建议只减卖出 ${absSharesStr} 股 EWY${attentionTail}`,
  };
}

function parseStrictFinite(
  raw: string,
  min: number,
  max: number,
  label: string,
  integer = false,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: false, error: `${label}不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  }
  if (integer && !Number.isInteger(n)) {
    return { ok: false, error: `${label}须为整数` };
  }
  return { ok: true, value: n };
}

function checkNumericRange(
  value: unknown,
  min: number,
  max: number,
  label: string,
  integer = false,
): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `${label}须为有效数字`;
  }
  if (value < min || value > max) {
    return `${label}须在 ${min}–${max} 之间`;
  }
  if (integer && !Number.isInteger(value)) {
    return `${label}须为整数`;
  }
  return null;
}

export function validateOkxDedicatedAccountInput(input: {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}): string | null {
  const apiKey = (input?.apiKey ?? '').trim();
  if (!apiKey) return '请填写 OKX API Key';
  if (!API_KEY_RE.test(apiKey)) {
    return 'OKX API Key 格式无效（仅支持可见 ASCII 字符且不含空白，最多 128 位）';
  }
  const apiSecret = (input?.apiSecret ?? '').trim();
  if (!apiSecret) return '请填写 OKX API Secret';
  if (!API_SECRET_RE.test(apiSecret)) {
    return 'OKX API Secret 格式无效（仅支持可见 ASCII 字符且不含空白，最多 256 位）';
  }
  const rawPassphrase = input?.passphrase ?? '';
  if (!rawPassphrase.trim()) return '请填写 OKX Passphrase';
  if (!PASSPHRASE_RE.test(rawPassphrase)) {
    return 'OKX Passphrase 须为 8–128 位可打印 ASCII 字符，且首尾不能有空格';
  }
  return null;
}

export interface OkxKoruEwyTierMeta {
  shares: number;
  effectiveCap: number;
  tierLine: number;
  tierStatus: OkxKoruTierStatus;
  tierShortLabel: string;
  summaryLabel: string;
  progressValue: number;
  progressMax: number;
  tone: 'ok' | 'warn' | 'danger';
}

export function calcEwyTierMeta(
  ewyQty: string | number,
  effectiveMaxEwyShares: number,
): OkxKoruEwyTierMeta {
  const rawShares = typeof ewyQty === 'string'
    ? (ewyQty.trim() ? Number(ewyQty.trim()) : 0)
    : ewyQty;
  const shares = typeof rawShares === 'number' && Number.isFinite(rawShares) && rawShares > 0
    ? round4(rawShares)
    : 0;
  const effectiveCap = typeof effectiveMaxEwyShares === 'number'
    && Number.isFinite(effectiveMaxEwyShares)
    && effectiveMaxEwyShares > 0
    ? round4(effectiveMaxEwyShares)
    : OKX_EWY_DEFAULT_MAX_SHARES;
  const tierLine = OKX_EWY_TIER2_CROSSOVER_SHARES;
  const progressMax = tierLine;
  const progressValue = Math.min(progressMax, Math.max(0, shares));

  let tierStatus: OkxKoruTierStatus;
  let tierShortLabel: string;
  let tone: 'ok' | 'warn' | 'danger';
  if (shares > tierLine) {
    tierStatus = 'crossed_20x';
    tierShortLabel = '20× 档';
    tone = 'danger';
  } else if (shares > effectiveCap) {
    tierStatus = 'buffer_zone';
    tierShortLabel = '缓冲带';
    tone = 'warn';
  } else {
    tierStatus = 'sweet_40x';
    tierShortLabel = '40× 档';
    tone = 'ok';
  }

  const sharesText = String(shares);
  return {
    shares,
    effectiveCap,
    tierLine,
    tierStatus,
    tierShortLabel,
    summaryLabel: `${sharesText}/${tierLine} 股 · ${tierShortLabel}`,
    progressValue,
    progressMax,
    tone,
  };
}

export function calcPoolEffectiveLeverage(
  totalNotionalUsd: number | null | undefined,
  totalEquityUsd: number | null | undefined,
): number | null {
  if (
    typeof totalNotionalUsd !== 'number'
    || typeof totalEquityUsd !== 'number'
    || !Number.isFinite(totalNotionalUsd)
    || !Number.isFinite(totalEquityUsd)
    || totalNotionalUsd < 0
    || totalEquityUsd <= 0
  ) {
    return null;
  }
  const lev = totalNotionalUsd / totalEquityUsd;
  if (!Number.isFinite(lev)) return null;
  return round4(lev);
}

export function formatMarginBuffer(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—';
  const fixed = pct.toFixed(1);
  if (Number(fixed) === 0) return '0.0%';
  return `${fixed}%`;
}

function validatePoolAccountLabel(raw: string | undefined): { ok: true; value: string } | { ok: false; error: string } {
  const source = raw ?? '';
  if (CONTROL_CHAR_RE.test(source)) {
    return { ok: false, error: '账户标签不能包含换行或控制字符' };
  }
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, error: '请填写账户标签' };
  }
  if (trimmed.length > MAX_POOL_LABEL_LENGTH) {
    return { ok: false, error: `账户标签长度不能超过 ${MAX_POOL_LABEL_LENGTH} 个字符` };
  }
  return { ok: true, value: trimmed };
}

function parseOptionalCapOverride(
  raw: string | undefined,
  min: number,
  max: number,
  label: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = parseStrictFinite(trimmed, min, max, label);
  if (!parsed.ok) return parsed;
  return { ok: true, value: parsed.value };
}

function ewyCapAboveTierWarning(cap: number | null): string[] {
  if (cap !== null && cap > OKX_EWY_TIER2_CROSSOVER_SHARES) {
    return [
      `EWY 单账户硬帽（${cap} 股）已超过 ${OKX_EWY_TIER2_CROSSOVER_SHARES} 股（OKX 第 2 档 40× 红线），建仓越过 ${OKX_EWY_TIER2_CROSSOVER_SHARES} 股将掉入 20× 档并显著抬高保证金占用。`,
    ];
  }
  return [];
}

export interface OkxPoolAccountInput {
  kind: OkxKoruPoolAccountKind;
  label: string;
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
  maxEwySharesOverride?: string;
  maxKoruSharesOverride?: string;
  enabled?: boolean;
}

export interface OkxPoolAccountPayload {
  kind: OkxKoruPoolAccountKind;
  label: string;
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
  maxEwySharesOverride: number | null;
  maxKoruSharesOverride: number | null;
  enabled: boolean;
}

export function validateOkxPoolAccountInput(
  input: OkxPoolAccountInput,
): { error: string } | { payload: OkxPoolAccountPayload; warnings: string[] } {
  if (!input || typeof input !== 'object') {
    return { error: '账户参数无效' };
  }
  if (!POOL_ACCOUNT_KINDS.includes(input.kind)) {
    return { error: '账户类型须为独立专户、复用交易账户或复用托管全仓之一' };
  }
  const labelRes = validatePoolAccountLabel(input.label);
  if (!labelRes.ok) return { error: labelRes.error };

  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    return { error: '启用状态须为布尔值' };
  }

  let dedicatedCreds: { apiKey: string; apiSecret: string; passphrase: string } | null = null;
  if (input.kind === 'dedicated') {
    const credErr = validateOkxDedicatedAccountInput({
      apiKey: input.apiKey ?? '',
      apiSecret: input.apiSecret ?? '',
      passphrase: input.passphrase ?? '',
    });
    if (credErr) return { error: credErr };
    dedicatedCreds = {
      apiKey: (input.apiKey ?? '').trim(),
      apiSecret: (input.apiSecret ?? '').trim(),
      passphrase: input.passphrase ?? '',
    };
  }

  const ewyCap = parseOptionalCapOverride(
    input.maxEwySharesOverride,
    MIN_EWY_CAP_SHARES,
    MAX_EWY_CAP_SHARES,
    '单账户 EWY 硬帽覆写（股）',
  );
  if (!ewyCap.ok) return { error: ewyCap.error };

  const koruCap = parseOptionalCapOverride(
    input.maxKoruSharesOverride,
    MIN_KORU_CAP_SHARES,
    MAX_KORU_CAP_SHARES,
    '单账户 KORU 硬帽覆写（股）',
  );
  if (!koruCap.ok) return { error: koruCap.error };

  const payload: OkxPoolAccountPayload = {
    kind: input.kind,
    label: labelRes.value,
    ...(dedicatedCreds ?? {}),
    maxEwySharesOverride: ewyCap.value,
    maxKoruSharesOverride: koruCap.value,
    enabled: input.enabled ?? true,
  };
  return {
    payload,
    warnings: ewyCapAboveTierWarning(ewyCap.value),
  };
}

export interface OkxPoolAccountPatchInput {
  label: string;
  enabled: boolean;
  maxEwySharesOverride: string;
  maxKoruSharesOverride: string;
}

export interface OkxPoolAccountPatchPayload {
  label: string;
  enabled: boolean;
  maxEwySharesOverride: number | null;
  maxKoruSharesOverride: number | null;
}

export function validateOkxPoolAccountPatchInput(
  input: OkxPoolAccountPatchInput,
): { error: string } | { payload: OkxPoolAccountPatchPayload; warnings: string[] } {
  if (!input || typeof input !== 'object') {
    return { error: '账户编辑参数无效' };
  }
  const labelRes = validatePoolAccountLabel(input.label);
  if (!labelRes.ok) return { error: labelRes.error };

  if (typeof input.enabled !== 'boolean') {
    return { error: '启用状态须为布尔值' };
  }

  const ewyCap = parseOptionalCapOverride(
    input.maxEwySharesOverride,
    MIN_EWY_CAP_SHARES,
    MAX_EWY_CAP_SHARES,
    '单账户 EWY 硬帽覆写（股）',
  );
  if (!ewyCap.ok) return { error: ewyCap.error };

  const koruCap = parseOptionalCapOverride(
    input.maxKoruSharesOverride,
    MIN_KORU_CAP_SHARES,
    MAX_KORU_CAP_SHARES,
    '单账户 KORU 硬帽覆写（股）',
  );
  if (!koruCap.ok) return { error: koruCap.error };

  return {
    payload: {
      label: labelRes.value,
      enabled: input.enabled,
      maxEwySharesOverride: ewyCap.value,
      maxKoruSharesOverride: koruCap.value,
    },
    warnings: ewyCapAboveTierWarning(ewyCap.value),
  };
}

export interface OkxPoolDefaultsDraftInput {
  poolFaultPolicy: OkxKoruPoolFaultPolicy;
  defaultMaxEwySharesPerAccount: string;
  defaultMaxKoruSharesPerAccount: string;
  rebalanceBlockAboveTierLine: boolean;
}

export interface OkxPoolDefaultsPayload {
  poolFaultPolicy: OkxKoruPoolFaultPolicy;
  defaultMaxEwySharesPerAccount: number;
  defaultMaxKoruSharesPerAccount: number;
  rebalanceBlockAboveTierLine: boolean;
}

export function validateOkxPoolDefaultsDraft(
  input: OkxPoolDefaultsDraftInput,
): { error: string } | { payload: OkxPoolDefaultsPayload; warnings: string[] } {
  if (!input || typeof input !== 'object') {
    return { error: '账户池默认配置无效' };
  }
  if (!POOL_FAULT_POLICIES.includes(input.poolFaultPolicy)) {
    return { error: '故障隔离策略须为暂停全池或隔离故障号之一' };
  }
  if (typeof input.rebalanceBlockAboveTierLine !== 'boolean') {
    return { error: '950 股跨档拦截开关须为布尔值' };
  }
  const ewyCap = parseStrictFinite(
    input.defaultMaxEwySharesPerAccount,
    MIN_EWY_CAP_SHARES,
    MAX_EWY_CAP_SHARES,
    '池级默认单账户 EWY 硬帽（股）',
  );
  if (!ewyCap.ok) return { error: ewyCap.error };

  const koruCap = parseStrictFinite(
    input.defaultMaxKoruSharesPerAccount,
    MIN_KORU_CAP_SHARES,
    MAX_KORU_CAP_SHARES,
    '池级默认单账户 KORU 硬帽（股）',
  );
  if (!koruCap.ok) return { error: koruCap.error };

  return {
    payload: {
      poolFaultPolicy: input.poolFaultPolicy,
      defaultMaxEwySharesPerAccount: ewyCap.value,
      defaultMaxKoruSharesPerAccount: koruCap.value,
      rebalanceBlockAboveTierLine: input.rebalanceBlockAboveTierLine,
    },
    warnings: ewyCapAboveTierWarning(ewyCap.value),
  };
}

export function validateOkxKoruConfigDraft(draft: Partial<OkxKoruConfig>): string | null {
  if (!draft || typeof draft !== 'object') return '配置对象无效';

  if (draft.accountSource !== undefined && !ACCOUNT_SOURCES.includes(draft.accountSource)) {
    return '账户来源须为专户、交易账户或托管全仓之一';
  }
  if (draft.autoRebalanceEnabled !== undefined && typeof draft.autoRebalanceEnabled !== 'boolean') {
    return '自动调仓开关须为布尔值';
  }
  if (draft.poolFaultPolicy !== undefined && !POOL_FAULT_POLICIES.includes(draft.poolFaultPolicy)) {
    return '故障隔离策略须为暂停全池或隔离故障号之一';
  }
  if (draft.rebalanceBlockAboveTierLine !== undefined && typeof draft.rebalanceBlockAboveTierLine !== 'boolean') {
    return '950 股跨档拦截开关须为布尔值';
  }

  const numericChecks: readonly [keyof OkxKoruConfig, number, number, string, boolean?][] = [
    ['makerFeeBp', -5, 50, 'Maker 费率（bp）'],
    ['takerFeeBp', 0, 100, 'Taker 费率（bp）'],
    ['defaultTotalNotionalUsd', 100, 10_000_000, '默认总名义额（USD）'],
    ['defaultSliceEwyNotionalUsd', 50, 5_000_000, '默认单批 EWY 名义上限（USD）'],
    ['maxTotalNotionalUsd', 100, 20_000_000, '最大总名义额上限（USD）'],
    ['slippageBp', 1, 500, '滑点保护（bp）'],
    ['maxQuoteAgeMs', 1_000, 120_000, '行情新鲜度上限（ms）', true],
    ['maxPairSkewMs', 500, 60_000, '双腿时间差上限（ms）', true],
    ['maxChaseTicks', 0, 50, '追价 tick 上限', true],
    ['maxRepostsPerSlice', 0, 50, '单批重挂上限', true],
    ['makerOrderTimeoutMs', 500, 120_000, 'Maker 单单超时（ms）', true],
    ['sliceIntervalSec', 0, 300, '批间间隔（秒）'],
    ['rebalanceWindowStartBeforeCloseMin', 2, 180, '收盘前调仓窗口开始（分钟）', true],
    ['rebalanceWindowEndBeforeCloseMin', 0, 60, '收盘前调仓窗口结束（分钟）', true],
    ['rebalanceMinDriftPct', 0.1, 20, '最小偏离比例（%）'],
    ['rebalanceMinDeltaUsd', 10, 100_000, '最小调仓金额（USD）'],
    ['rebalanceForceDeltaUsd', 50, 500_000, '强制调仓金额（USD）'],
    ['rebalanceMaxOrderNotionalUsd', 50, 500_000, '单笔拆单上限（USD）'],
    ['rebalanceMaxSlicesPerRound', 1, 50, '单轮最大拆单数', true],
    ['rebalanceMaxEwyNotionalUsd', 0, 20_000_000, 'EWY 绝对名义上限（USD）'],
    ['rebalanceMaxEwyMultiplierOfBase', 1.0, 5.0, 'EWY 初始基准倍数上限'],
    ['rebalanceMinAvailableMarginUsd', 0, 10_000_000, '可用保证金底线（USD）'],
    ['rebalancePauseAddAboveDiscountRealizedPct', 0, 100, '贴水兑现暂停加多阈值（%）'],
    ['rebalancePauseAddAboveDailyFundingBp', 0, 1_000, '日化资金费暂停加多阈值（bp）'],
    ['rebalanceMismatchTolerancePct', 0.1, 20, '实仓核对容差（%）'],
    ['defaultMaxEwySharesPerAccount', MIN_EWY_CAP_SHARES, MAX_EWY_CAP_SHARES, '池级默认单账户 EWY 硬帽（股）'],
    ['defaultMaxKoruSharesPerAccount', MIN_KORU_CAP_SHARES, MAX_KORU_CAP_SHARES, '池级默认单账户 KORU 硬帽（股）'],
    ['minAccountAvailMarginUsd', 0, 10_000_000, '单账户最低可用保证金门控（USD）'],
    ['minMarginRatioAlarm', 0, 1_000, '单账户保证金率告警阈值'],
  ];

  for (const [key, min, max, label, integer] of numericChecks) {
    const val = draft[key];
    if (val !== undefined) {
      const err = checkNumericRange(val, min, max, label, Boolean(integer));
      if (err) return err;
    }
  }

  if (draft.maxEntryBasisKoruBp !== undefined && draft.maxEntryBasisKoruBp !== null) {
    const err = checkNumericRange(draft.maxEntryBasisKoruBp, -10_000, 10_000, '批间进场综合贴水门控上限（bp）');
    if (err) return err;
  }
  if (draft.maxDailyFundingKoruBp !== undefined && draft.maxDailyFundingKoruBp !== null) {
    const err = checkNumericRange(draft.maxDailyFundingKoruBp, -10_000, 10_000, '批间日化净资金费门控上限（bp）');
    if (err) return err;
  }

  if (
    draft.defaultTotalNotionalUsd !== undefined
    && draft.maxTotalNotionalUsd !== undefined
    && draft.defaultTotalNotionalUsd > draft.maxTotalNotionalUsd
  ) {
    return '默认总名义额不能大于最大总名义额上限';
  }

  if (
    draft.rebalanceWindowStartBeforeCloseMin !== undefined
    && draft.rebalanceWindowEndBeforeCloseMin !== undefined
    && draft.rebalanceWindowStartBeforeCloseMin <= draft.rebalanceWindowEndBeforeCloseMin
  ) {
    return '收盘前调仓窗口开始分钟必须严格大于结束分钟';
  }

  if (
    draft.rebalanceForceDeltaUsd !== undefined
    && draft.rebalanceMinDeltaUsd !== undefined
    && draft.rebalanceForceDeltaUsd < draft.rebalanceMinDeltaUsd
  ) {
    return '强制调仓金额不能小于最小调仓金额';
  }

  return null;
}

export function parseOkxKoruFeeDraft(
  makerFeeBpRaw: string,
  takerFeeBpRaw: string,
): { error: string } | { makerFeeBp: number; takerFeeBp: number } {
  const maker = parseStrictFinite(makerFeeBpRaw, -5, 50, 'Maker 费率（bp）');
  if (!maker.ok) return { error: maker.error };
  const taker = parseStrictFinite(takerFeeBpRaw, 0, 100, 'Taker 费率（bp）');
  if (!taker.ok) return { error: taker.error };
  return { makerFeeBp: maker.value, takerFeeBp: taker.value };
}

export interface OkxKoruOpenInput {
  totalNotionalUsd: string;
  sliceEwyNotionalUsd: string;
  slippageBp: string;
  maxChaseTicks: string;
  maxRepostsPerSlice: string;
  sliceIntervalSec: string;
}

export interface OkxKoruOpenPayload {
  totalNotionalUsd: number;
  sliceEwyNotionalUsd: number;
  slippageBp: number;
  maxChaseTicks: number;
  maxRepostsPerSlice: number;
  sliceIntervalSec: number;
}

export function validateOkxKoruOpenInput(
  input: OkxKoruOpenInput,
): { error: string } | { payload: OkxKoruOpenPayload } {
  const total = parseStrictFinite(input?.totalNotionalUsd, 10, 20_000_000, '总名义额（USD）');
  if (!total.ok) return { error: total.error };
  const slice = parseStrictFinite(input?.sliceEwyNotionalUsd, 10, 5_000_000, '单批 EWY 上限（USD）');
  if (!slice.ok) return { error: slice.error };
  const slippage = parseStrictFinite(input?.slippageBp, 1, 500, '滑点保护（bp）');
  if (!slippage.ok) return { error: slippage.error };
  const chase = parseStrictFinite(input?.maxChaseTicks, 0, 50, '追价 tick 上限', true);
  if (!chase.ok) return { error: chase.error };
  const reposts = parseStrictFinite(input?.maxRepostsPerSlice, 0, 50, '单批重挂上限', true);
  if (!reposts.ok) return { error: reposts.error };
  const interval = parseStrictFinite(input?.sliceIntervalSec, 0, 300, '批间间隔（秒）');
  if (!interval.ok) return { error: interval.error };
  return {
    payload: {
      totalNotionalUsd: total.value,
      sliceEwyNotionalUsd: slice.value,
      slippageBp: slippage.value,
      maxChaseTicks: chase.value,
      maxRepostsPerSlice: reposts.value,
      sliceIntervalSec: interval.value,
    },
  };
}

export interface OkxKoruCloseInput {
  mode: 'full' | 'ratio' | 'qty';
  closeRatioPct: string;
  ewyCloseQty: string;
  sliceEwyNotionalUsd: string;
  slippageBp: string;
  maxChaseTicks: string;
  maxRepostsPerSlice: string;
  sliceIntervalSec: string;
}

export interface OkxKoruClosePayload {
  fullClose: boolean;
  closeRatio?: number;
  ewyCloseQty?: string;
  sliceEwyNotionalUsd: number;
  slippageBp: number;
  maxChaseTicks: number;
  maxRepostsPerSlice: number;
  sliceIntervalSec: number;
}

export function validateOkxKoruCloseInput(
  input: OkxKoruCloseInput,
  currentEwyQty: string,
  currentKoruQty = '0',
): { error: string } | { payload: OkxKoruClosePayload } {
  if (input?.mode !== 'full' && input?.mode !== 'ratio' && input?.mode !== 'qty') {
    return { error: '不支持的平仓方式' };
  }
  const ewyTrim = (currentEwyQty ?? '').trim();
  const ewyNum = ewyTrim ? Number(ewyTrim) : 0;
  const hasEwy = Number.isFinite(ewyNum) && ewyNum > 0;
  const koruTrim = (currentKoruQty ?? '').trim();
  const koruNum = koruTrim ? Number(koruTrim) : 0;
  const hasKoru = Number.isFinite(koruNum) && koruNum > 0;

  if (input.mode === 'qty') {
    if (!hasEwy) {
      return { error: '当前没有可按股数平仓的 EWY 多头持仓' };
    }
  } else if (!hasEwy && !hasKoru) {
    return { error: '当前没有可平仓的 EWY/KORU 持仓' };
  }

  const slice = parseStrictFinite(input?.sliceEwyNotionalUsd, 10, 5_000_000, '单批 EWY 上限（USD）');
  if (!slice.ok) return { error: slice.error };
  const slippage = parseStrictFinite(input?.slippageBp, 1, 500, '滑点保护（bp）');
  if (!slippage.ok) return { error: slippage.error };
  const chase = parseStrictFinite(input?.maxChaseTicks, 0, 50, '追价 tick 上限', true);
  if (!chase.ok) return { error: chase.error };
  const reposts = parseStrictFinite(input?.maxRepostsPerSlice, 0, 50, '单批重挂上限', true);
  if (!reposts.ok) return { error: reposts.error };
  const interval = parseStrictFinite(input?.sliceIntervalSec, 0, 300, '批间间隔（秒）');
  if (!interval.ok) return { error: interval.error };

  const base = {
    sliceEwyNotionalUsd: slice.value,
    slippageBp: slippage.value,
    maxChaseTicks: chase.value,
    maxRepostsPerSlice: reposts.value,
    sliceIntervalSec: interval.value,
  };

  if (input.mode === 'full') {
    return { payload: { fullClose: true, ...base } };
  }

  if (input.mode === 'ratio') {
    const pct = parseStrictFinite(input.closeRatioPct, 0.01, 100, '平仓比例（%）');
    if (!pct.ok) return { error: pct.error };
    const ratio = round4(pct.value / 100);
    return {
      payload: {
        fullClose: pct.value >= 100,
        closeRatio: ratio,
        ...base,
      },
    };
  }

  const qtyTrim = (input.ewyCloseQty ?? '').trim();
  if (!qtyTrim) return { error: 'EWY 平仓股数不能为空' };
  if (!DECIMAL_POS_RE.test(qtyTrim)) return { error: 'EWY 平仓股数须为正数' };
  const qtyNum = Number(qtyTrim);
  if (!Number.isFinite(qtyNum) || qtyNum < 0.01) {
    return { error: 'EWY 平仓股数不能低于最小下单量 0.01 股' };
  }
  const dotIdx = qtyTrim.indexOf('.');
  if (dotIdx !== -1 && qtyTrim.slice(dotIdx + 1).replace(/0+$/, '').length > 2) {
    return { error: 'EWY 平仓股数最小步长为 0.01 股（最多 2 位小数）' };
  }
  if (qtyNum > ewyNum + 1e-12) {
    return { error: `EWY 平仓股数不能超过当前可平持仓（${ewyTrim} 股）` };
  }
  const isFull = Math.abs(qtyNum - ewyNum) <= 1e-9;
  return {
    payload: {
      fullClose: isFull,
      ewyCloseQty: qtyTrim,
      ...base,
    },
  };
}

const ERROR_CODE_HINTS: Readonly<Record<string, string>> = {
  l205_conflict:
    'L205 同 UID 合约隔离拦截：EWYUSDT 或 KORUUSDT 正被原生跨所、原油等模块占用，请先等待对方平仓并释放锁后再试。',
  l205_quota_exceeded:
    'L205 账户名义配额已达上限，请降低开仓名义额或等待同账户其他策略减仓后再试。',
  l205_degraded:
    'L205 跨模块隔离状态降级不可核实，已按安全策略暂停新开仓，请先排查关联模块健康状态。',
  l205_store_unavailable:
    'L205 跨模块隔离或共享账户核查服务暂不可用（fail-closed），已暂停新开仓与加多；请稍后刷新状态或排查服务健康。',
  foreign_open_order:
    '检测到 OKX 账户存在非本策略（非 ek1 前缀）的 EWY/KORU 活动挂单或条件单，已中止发单以防串单；请先在 OKX 撤清外部挂单与条件单后再试。',
  open_orders_exist:
    '检测到 OKX 远端仍有未结清的本策略（ek1 前缀）活动挂单，已中止新操作；请先在下方修复台执行「原号核单」核清挂单终态。',
  unresolved_orders_exist:
    '本地台账仍存在未决（uncertain）或未终态委托，已阻断后续发单；请先在下方修复台执行「原号核单」核实终态。',
  isolated_position_exists:
    '检测到 OKX 远端存在逐仓（isolated）EWY/KORU 持仓，本策略仅支持全仓（cross）模式；请先在 OKX 结清或处理逐仓持仓。',
  remote_position_mismatch:
    '检测到 OKX 远端存在反向持仓（EWY 空头或 KORU 多头），与本策略多 EWY 空 KORU 方向冲突，已中止执行；请先在 OKX 核查实仓。',
  remote_position_exists:
    '检测到 OKX 远端已有非零 EWY 或 KORU 持仓，但本地台账为空仓；为防归属混淆（L205），请先在 OKX 核对清仓，或在残腿修复控制台执行原号核单 / 人工交接。',
  position_mismatch:
    'OKX 远端实仓与本地归属台账差异超出容差，已阻断自动/手动调仓并转入待人工核对；请先在下方修复台执行原号核单或人工交接。',
  uid_mismatch:
    'OKX 实盘返回账户 UID 与当前已配置账户或持仓归属 UID 不一致，已中止发单以防错账；请核对当前账户来源与凭据。',
  okx_account_revoked:
    '当前 OKX 账户凭据已失效、被移除或专户文件身份发生变更（L207），已立即中止发送；请刷新账户状态或重新核验保存凭据。',
  okx_not_cross:
    '当前 OKX 账户不是全仓（cross）模式，本策略仅支持全仓账户；请在 OKX 调整为全仓或切换账户来源后再试。',
  account_not_configured:
    '当前选定的 OKX 账户来源尚未配置或不可用，请先录入专户凭据或切换至已就绪的全仓来源。',
  account_busy:
    '当前 OKX 账户仍有活跃持仓或未结束任务，禁止切换账户来源、覆盖或移除专户凭据；请先平仓并核清任务后再操作。',
  job_in_progress:
    '当前已有 OKX 分批任务正在执行中，请等待当前任务收敛或先点击「停止续批」后再试。',
  no_active_job:
    '当前没有正在运行的 OKX 分批任务，无需重复发送停止指令。',
  no_open_position:
    '当前没有处于正常持仓（open）状态的归属仓位；若处于待核对（attention）状态，请先在下方修复台处理。',
  no_residual_to_repair:
    '当前双腿持仓无需要修复的残腿偏差，请刷新状态核对最新实仓。',
  handoff_open_orders:
    '人工交接被拒绝（L233）：两次独立远端核查期间仍检测到活动挂单或条件单；请先在 OKX 撤清全部 EWY/KORU 挂单与条件单，间隔 3 秒以上再重试交接。',
  handoff_position_not_flat:
    '空仓交接被拒绝（L233）：OKX 远端仍检测到非零持仓，请确认已全平或改用「按实仓同步交接」。',
  handoff_position_changed:
    '人工交接被拒绝（L233）：两次独立远端核查期间 OKX 持仓发生变化，请等待成交与持仓完全稳定后再重新交接。',
  index_stale:
    '双腿新鲜指数价不可用或已过期（严格遵循 L100 拒用永续中间价替代），请点击「刷新盘口与指数」待恢复后再生成预览。',
  quote_stale:
    '双腿盘口报价缺失或已过期，请先点击「刷新盘口与指数」重新获取实时盘口。',
  ledger_blocked:
    '本地资金台账写盘异常已触发保护锁（ledgerBlocked），已停止全部新单与续批；请勿盲目重发，立即执行「原号核单」核查 OKX 实仓并排查服务器磁盘与 SQLite 状态。',
  uid_lock_busy:
    '同 OKX UID 唯一写者锁正被另一笔任务占用，请等待当前任务完成或先点击「停止续批」收敛后再操作。',
  position_attention:
    '当前持仓处于待人工核对（attention）状态，已阻断新开仓、普通平仓与自动调仓；请先在「残腿与未决修复控制台」完成核单、修复或交接。',
  preview_expired:
    '当前预览已过期或已被使用，请重新生成预览后再确认提交。',
  preview_stale:
    '配置、持仓状态或 OKX 账户来源已变更，旧预览已失效，请重新生成预览后再确认提交。',
  config_revision_conflict:
    '配置版本已在其他窗口更新，请先点击「载入最新配置」同步后再保存。',
  request_id_conflict:
    '请求编号与历史提交内容不一致，请先查看页面顶部交易回执核实原请求状态后再重新发起。',
  past_cutoff:
    '已过 2026-12-29 09:00 UTC+8 除息切价门控，已停止新开仓与加多调仓（只减平仓与减多调仓不受限制）。',
  exdiv_okx_degraded:
    'OKX 原生 1:3 子引擎当前处于降级状态，请先核查服务日志与独立状态库。',
  duplicate_uid:
    '该 OKX 账户真实 UID 已存在于账户池中（主/子账户按真实 UID 严格去重，跨独立专户与平台复用来源共享去重），无需重复录入；如需更换密钥请执行凭据轮换。',
  pool_empty:
    'OKX 多账户凭据池为空，尚未录入或接入任何全仓账户；请先在上方「多账户池管理」录入专户或接入平台全仓账户后再操作。',
  no_enabled_accounts:
    '账户池中当前没有已启用且就绪的全仓账户，无法分配轮转执行令牌；请先启用至少一个健康账户并核验全仓模式后再试。',
  pool_all_capped:
    '所有已启用账户均已达到 EWY（默认 935 股 40× 甜点档）或 KORU 硬帽上限，当前无剩余可开仓容量；请新增账户、调整硬帽或降低目标名义额后再预演。',
  pool_paused_by_fault:
    '账户池因存在待人工核对（attention）账户且当前策略为「任一号异常暂停全池」，已冻结全池新开仓与续批；请先核清故障账户，或审慎评估后切换为「隔离故障号」策略。',
  pool_token_busy:
    '全局单令牌轮转调度器正被另一账户持有执行（任一时刻全池仅允许单户挂单与对冲），请等待当前批次结清释放令牌，或点击「停止续批」收敛后再试。',
  account_not_found:
    '未在 OKX 账户池中找到指定账户（可能已被移除或编号已失效），请刷新页面同步最新账户池列表后再操作。',
  account_disabled:
    '目标 OKX 账户当前处于停用状态，已拒绝新开仓或加多请求（只减平仓与残腿修复不受停用限制）；请先启用该账户后再试。',
  account_has_position:
    '该 OKX 账户当前仍有活跃持仓、待人工核对（attention）状态或未结清委托/屏障记录，禁止移除；请先只减平清全部持仓并完成原号核单或人工交接后再移除。',
  account_cap_exceeded:
    '目标下单量超出该账户有效 EWY 或 KORU 股数硬帽上限，已按单号风控硬顶拦截；请调低目标名义额、检查单号硬帽或改用池级轮转分摊。',
  tier_950_cross_blocked:
    '收盘补多调仓将使账户 EWY 持仓越过 950 股（OKX 第 2 档 40× 红线，超线掉入 20× 档），当前已开启硬顶拦截；请维持 40× 甜点档安全仓位，或关闭自动拦截后重新预演并显式确认。',
  tier_950_confirm_required:
    '本次手动调仓将使部分账户 EWY 持仓越过 950 股并掉入 20× 杠杆档，须在预演区显式勾选「确认越过 950 股红线」后方可提交执行。',
  account_label_duplicate:
    '账户标签与池内现有账户重名，请更换为唯一的区分标签（如「子户-A」「主户-01」）后重试。',
  pool_revision_conflict:
    'OKX 账户池配置已在其他窗口发生变更（poolRevision 冲突），请刷新页面核对最新账户状态与硬帽后再重新操作。',
  smp_same_master_conflict:
    '检测到同主账户（mainUid）下多个子账户存在潜在自成交（SMP）风险，已阻断并发或反向挂单；请等待当前令牌账户委托 L234 归零结清后再串行执行。',
  read_only_key_rejected:
    '检测到提交的 OKX API Key 为只读权限（缺少交易权限），本模块严禁接入只读或资产账本密钥；请在 OKX 创建带交易权限且绑定出口 IP 白名单的全仓 API Key 后重录。',
  account_id_required:
    '多账户池模式下须明确指定目标账户（accountId）以防跨号误操作，请先在操作区选择具体账户后再提交。',
  pool_full:
    'OKX 独立专户数量已达池容量上限（最多 16 个专户），无法继续新增；请先移除已平清的闲置专户后再录入。',
  okx_account_changed:
    '轮换提交的新 OKX 凭据真实 UID 与原账户不一致，或专户凭据文件在并发校验期间发生变更，已拒绝覆盖以防账本串户；请刷新核对后重试（如需接入新 UID 请通过「新增账户」录入）。',
  engine_stopping:
    'OKX 原生 1:3 子引擎正在安全停机或收敛在途任务，暂不接受新写入或发单请求；请稍后刷新状态，待服务恢复后再操作。',
  position_revision_conflict:
    '目标账户持仓或台账版本已在其他请求中更新（positionRevision 冲突），已中止本次操作以防覆盖；请刷新页面核对最新持仓与委托状态后重新预演。',
};

const KNOWN_ERROR_CODES = Object.keys(ERROR_CODE_HINTS).sort((a, b) => b.length - a.length);

function extractErrorInfo(err: unknown): { status?: number; code?: string; message: string } {
  if (typeof err === 'string') {
    return { message: err };
  }
  if (err && typeof err === 'object') {
    const obj = err as {
      status?: unknown;
      code?: unknown;
      rejectionCode?: unknown;
      message?: unknown;
      body?: unknown;
    };
    const body = obj.body && typeof obj.body === 'object'
      ? (obj.body as { code?: unknown; message?: unknown })
      : null;
    const status = typeof obj.status === 'number' ? obj.status : undefined;
    const code = typeof obj.code === 'string' && obj.code
      ? obj.code
      : typeof body?.code === 'string' && body.code
        ? body.code
        : typeof obj.rejectionCode === 'string' && obj.rejectionCode
          ? obj.rejectionCode
          : undefined;
    const message = typeof obj.message === 'string' && obj.message.trim()
      ? obj.message.trim()
      : typeof body?.message === 'string' && body.message.trim()
        ? body.message.trim()
        : '';
    return { status, code, message };
  }
  return { message: '' };
}

export function formatOkxKoruErrorHint(err: unknown): string {
  const { status, code, message } = extractErrorInfo(err);
  const matchedCode = (code && ERROR_CODE_HINTS[code])
    ? code
    : KNOWN_ERROR_CODES.find(k => message.toLowerCase().includes(k));

  if (matchedCode) {
    const hint = ERROR_CODE_HINTS[matchedCode]!;
    if (message && message !== matchedCode && !hint.includes(message)) {
      return `${hint}（服务端提示：${message}）`;
    }
    return hint;
  }

  if (status === 409) {
    return message
      ? `状态冲突（409）：${message}。请刷新状态核对持仓、挂单及配置版本后再操作。`
      : '状态冲突（409）：当前账户、持仓、挂单或配置版本已变化，请刷新核对后再试。';
  }
  if (status === 401) {
    return '登录会话已失效，请重新登录后再操作。';
  }
  if (status === 403) {
    return message || '当前无操作权限或安全二次校验未通过，请确认使用网页会话后重试。';
  }
  if (status === 503) {
    return message ? `OKX 原生 1:3 服务暂不可用（503）：${message}` : 'OKX 原生 1:3 服务暂不可用，请稍后刷新核对。';
  }
  return message || '操作失败，请刷新页面核对最新状态后再试。';
}

/** 按 3× EWY Maker + 1× KORU Taker 比例试算往返总手续费（bp）。 */
export function calcFeeSummary(
  makerFeeBp: number,
  takerFeeBp: number,
): { roundTripFeeKoruBp: number; roundTripFeeTotalBp: number } {
  const m = Number.isFinite(makerFeeBp) ? makerFeeBp : 0;
  const t = Number.isFinite(takerFeeBp) ? takerFeeBp : 0;
  const roundTripFeeKoruBp = round4(2 * (3 * m + t));
  const roundTripFeeTotalBp = round4(2 * (0.75 * m + 0.25 * t));
  return { roundTripFeeKoruBp, roundTripFeeTotalBp };
}

export interface OkxKoruConfigDraft {
  revision: number;
  accountSource: OkxKoruAccountSource;
  makerFeeBp: string;
  takerFeeBp: string;
  defaultTotalNotionalUsd: string;
  defaultSliceEwyNotionalUsd: string;
  maxTotalNotionalUsd: string;
  slippageBp: string;
  maxQuoteAgeMs: string;
  maxPairSkewMs: string;
  maxChaseTicks: string;
  maxRepostsPerSlice: string;
  makerOrderTimeoutMs: string;
  sliceIntervalSec: string;
  autoRebalanceEnabled: boolean;
  rebalanceWindowStartBeforeCloseMin: string;
  rebalanceWindowEndBeforeCloseMin: string;
  rebalanceMinDriftPct: string;
  rebalanceMinDeltaUsd: string;
  rebalanceForceDeltaUsd: string;
  rebalanceMaxOrderNotionalUsd: string;
  rebalanceMaxSlicesPerRound: string;
  rebalanceMaxEwyNotionalUsd: string;
  rebalanceMaxEwyMultiplierOfBase: string;
  rebalanceMinAvailableMarginUsd: string;
  rebalancePauseAddAboveDiscountRealizedPct: string;
  rebalancePauseAddAboveDailyFundingBp: string;
  rebalanceMismatchTolerancePct: string;
  poolFaultPolicy: OkxKoruPoolFaultPolicy;
  defaultMaxEwySharesPerAccount: string;
  defaultMaxKoruSharesPerAccount: string;
  rebalanceBlockAboveTierLine: boolean;
  minAccountAvailMarginUsd?: string;
  minMarginRatioAlarm?: string;
  maxEntryBasisKoruBp?: string;
  maxDailyFundingKoruBp?: string;
}

export function okxKoruConfigToDraft(config: OkxKoruConfig): OkxKoruConfigDraft {
  return {
    revision: config.revision,
    accountSource: config.accountSource,
    makerFeeBp: String(config.makerFeeBp),
    takerFeeBp: String(config.takerFeeBp),
    defaultTotalNotionalUsd: String(config.defaultTotalNotionalUsd),
    defaultSliceEwyNotionalUsd: String(config.defaultSliceEwyNotionalUsd),
    maxTotalNotionalUsd: String(config.maxTotalNotionalUsd),
    slippageBp: String(config.slippageBp),
    maxQuoteAgeMs: String(config.maxQuoteAgeMs),
    maxPairSkewMs: String(config.maxPairSkewMs),
    maxChaseTicks: String(config.maxChaseTicks),
    maxRepostsPerSlice: String(config.maxRepostsPerSlice),
    makerOrderTimeoutMs: String(config.makerOrderTimeoutMs),
    sliceIntervalSec: String(config.sliceIntervalSec),
    autoRebalanceEnabled: config.autoRebalanceEnabled,
    rebalanceWindowStartBeforeCloseMin: String(config.rebalanceWindowStartBeforeCloseMin),
    rebalanceWindowEndBeforeCloseMin: String(config.rebalanceWindowEndBeforeCloseMin),
    rebalanceMinDriftPct: String(config.rebalanceMinDriftPct),
    rebalanceMinDeltaUsd: String(config.rebalanceMinDeltaUsd),
    rebalanceForceDeltaUsd: String(config.rebalanceForceDeltaUsd),
    rebalanceMaxOrderNotionalUsd: String(config.rebalanceMaxOrderNotionalUsd),
    rebalanceMaxSlicesPerRound: String(config.rebalanceMaxSlicesPerRound),
    rebalanceMaxEwyNotionalUsd: String(config.rebalanceMaxEwyNotionalUsd),
    rebalanceMaxEwyMultiplierOfBase: String(config.rebalanceMaxEwyMultiplierOfBase),
    rebalanceMinAvailableMarginUsd: String(config.rebalanceMinAvailableMarginUsd),
    rebalancePauseAddAboveDiscountRealizedPct: String(config.rebalancePauseAddAboveDiscountRealizedPct),
    rebalancePauseAddAboveDailyFundingBp: String(config.rebalancePauseAddAboveDailyFundingBp),
    rebalanceMismatchTolerancePct: String(config.rebalanceMismatchTolerancePct),
    poolFaultPolicy: config.poolFaultPolicy ?? 'pause_all',
    defaultMaxEwySharesPerAccount: String(config.defaultMaxEwySharesPerAccount ?? OKX_EWY_DEFAULT_MAX_SHARES),
    defaultMaxKoruSharesPerAccount: String(config.defaultMaxKoruSharesPerAccount ?? OKX_KORU_DEFAULT_MAX_SHARES),
    rebalanceBlockAboveTierLine: config.rebalanceBlockAboveTierLine ?? true,
    minAccountAvailMarginUsd: String(config.minAccountAvailMarginUsd ?? 0),
    minMarginRatioAlarm: String(config.minMarginRatioAlarm ?? 0),
    maxEntryBasisKoruBp:
      config.maxEntryBasisKoruBp === null || config.maxEntryBasisKoruBp === undefined
        ? ''
        : String(config.maxEntryBasisKoruBp),
    maxDailyFundingKoruBp:
      config.maxDailyFundingKoruBp === null || config.maxDailyFundingKoruBp === undefined
        ? ''
        : String(config.maxDailyFundingKoruBp),
  };
}

export const configToOkxKoruDraft = okxKoruConfigToDraft;

type OkxKoruRequiredNumericDraftKey =
  | 'makerFeeBp'
  | 'takerFeeBp'
  | 'defaultTotalNotionalUsd'
  | 'defaultSliceEwyNotionalUsd'
  | 'maxTotalNotionalUsd'
  | 'slippageBp'
  | 'maxQuoteAgeMs'
  | 'maxPairSkewMs'
  | 'maxChaseTicks'
  | 'maxRepostsPerSlice'
  | 'makerOrderTimeoutMs'
  | 'sliceIntervalSec'
  | 'rebalanceWindowStartBeforeCloseMin'
  | 'rebalanceWindowEndBeforeCloseMin'
  | 'rebalanceMinDriftPct'
  | 'rebalanceMinDeltaUsd'
  | 'rebalanceForceDeltaUsd'
  | 'rebalanceMaxOrderNotionalUsd'
  | 'rebalanceMaxSlicesPerRound'
  | 'rebalanceMaxEwyNotionalUsd'
  | 'rebalanceMaxEwyMultiplierOfBase'
  | 'rebalanceMinAvailableMarginUsd'
  | 'rebalancePauseAddAboveDiscountRealizedPct'
  | 'rebalancePauseAddAboveDailyFundingBp'
  | 'rebalanceMismatchTolerancePct';

export function parseOkxKoruConfigDraft(
  draft: OkxKoruConfigDraft,
): { error: string } | { payload: Omit<OkxKoruConfig, 'revision' | 'updatedAt'> } {
  const num = (raw: string, label: string): { ok: true; value: number } | { ok: false; error: string } => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return { ok: false, error: `${label}不能为空` };
    const v = Number(trimmed);
    if (!Number.isFinite(v)) return { ok: false, error: `${label}须为有效数字` };
    return { ok: true, value: v };
  };

  const fields: readonly [OkxKoruRequiredNumericDraftKey, string][] = [
    ['makerFeeBp', 'Maker 费率（bp）'],
    ['takerFeeBp', 'Taker 费率（bp）'],
    ['defaultTotalNotionalUsd', '默认总名义额（USD）'],
    ['defaultSliceEwyNotionalUsd', '默认单批 EWY 名义上限（USD）'],
    ['maxTotalNotionalUsd', '最大总名义额上限（USD）'],
    ['slippageBp', '滑点保护（bp）'],
    ['maxQuoteAgeMs', '行情新鲜度上限（ms）'],
    ['maxPairSkewMs', '双腿时间差上限（ms）'],
    ['maxChaseTicks', '追价 tick 上限'],
    ['maxRepostsPerSlice', '单批重挂上限'],
    ['makerOrderTimeoutMs', 'Maker 单单超时（ms）'],
    ['sliceIntervalSec', '批间间隔（秒）'],
    ['rebalanceWindowStartBeforeCloseMin', '收盘前调仓窗口开始（分钟）'],
    ['rebalanceWindowEndBeforeCloseMin', '收盘前调仓窗口结束（分钟）'],
    ['rebalanceMinDriftPct', '最小偏离比例（%）'],
    ['rebalanceMinDeltaUsd', '最小调仓金额（USD）'],
    ['rebalanceForceDeltaUsd', '强制调仓金额（USD）'],
    ['rebalanceMaxOrderNotionalUsd', '单笔拆单上限（USD）'],
    ['rebalanceMaxSlicesPerRound', '单轮最大拆单数'],
    ['rebalanceMaxEwyNotionalUsd', 'EWY 绝对名义上限（USD）'],
    ['rebalanceMaxEwyMultiplierOfBase', 'EWY 初始基准倍数上限'],
    ['rebalanceMinAvailableMarginUsd', '可用保证金底线（USD）'],
    ['rebalancePauseAddAboveDiscountRealizedPct', '贴水兑现暂停加多阈值（%）'],
    ['rebalancePauseAddAboveDailyFundingBp', '日化资金费暂停加多阈值（bp）'],
    ['rebalanceMismatchTolerancePct', '实仓核对容差（%）'],
  ];

  const parsed: Record<string, number> = {};
  for (const [key, label] of fields) {
    const r = num(draft[key], label);
    if (!r.ok) return { error: r.error };
    parsed[key] = r.value;
  }

  let defaultMaxEwySharesPerAccount = OKX_EWY_DEFAULT_MAX_SHARES;
  if (draft.defaultMaxEwySharesPerAccount !== undefined) {
    const r = num(draft.defaultMaxEwySharesPerAccount, '池级默认单账户 EWY 硬帽（股）');
    if (!r.ok) return { error: r.error };
    defaultMaxEwySharesPerAccount = r.value;
  }

  let defaultMaxKoruSharesPerAccount = OKX_KORU_DEFAULT_MAX_SHARES;
  if (draft.defaultMaxKoruSharesPerAccount !== undefined) {
    const r = num(draft.defaultMaxKoruSharesPerAccount, '池级默认单账户 KORU 硬帽（股）');
    if (!r.ok) return { error: r.error };
    defaultMaxKoruSharesPerAccount = r.value;
  }

  let minAccountAvailMarginUsd = 0;
  if (draft.minAccountAvailMarginUsd !== undefined && draft.minAccountAvailMarginUsd.trim() !== '') {
    const r = num(draft.minAccountAvailMarginUsd, '单账户最低可用保证金门控（USD）');
    if (!r.ok) return { error: r.error };
    minAccountAvailMarginUsd = r.value;
  }

  let minMarginRatioAlarm = 0;
  if (draft.minMarginRatioAlarm !== undefined && draft.minMarginRatioAlarm.trim() !== '') {
    const r = num(draft.minMarginRatioAlarm, '单账户保证金率告警阈值');
    if (!r.ok) return { error: r.error };
    minMarginRatioAlarm = r.value;
  }

  let maxEntryBasisKoruBp: number | null = null;
  if (draft.maxEntryBasisKoruBp !== undefined && draft.maxEntryBasisKoruBp.trim() !== '') {
    const r = num(draft.maxEntryBasisKoruBp, '批间进场综合贴水门控上限（bp）');
    if (!r.ok) return { error: r.error };
    maxEntryBasisKoruBp = r.value;
  }

  let maxDailyFundingKoruBp: number | null = null;
  if (draft.maxDailyFundingKoruBp !== undefined && draft.maxDailyFundingKoruBp.trim() !== '') {
    const r = num(draft.maxDailyFundingKoruBp, '批间日化净资金费门控上限（bp）');
    if (!r.ok) return { error: r.error };
    maxDailyFundingKoruBp = r.value;
  }

  const payload: Omit<OkxKoruConfig, 'revision' | 'updatedAt'> = {
    accountSource: draft.accountSource,
    makerFeeBp: parsed.makerFeeBp!,
    takerFeeBp: parsed.takerFeeBp!,
    defaultTotalNotionalUsd: parsed.defaultTotalNotionalUsd!,
    defaultSliceEwyNotionalUsd: parsed.defaultSliceEwyNotionalUsd!,
    maxTotalNotionalUsd: parsed.maxTotalNotionalUsd!,
    slippageBp: parsed.slippageBp!,
    maxQuoteAgeMs: parsed.maxQuoteAgeMs!,
    maxPairSkewMs: parsed.maxPairSkewMs!,
    maxChaseTicks: parsed.maxChaseTicks!,
    maxRepostsPerSlice: parsed.maxRepostsPerSlice!,
    makerOrderTimeoutMs: parsed.makerOrderTimeoutMs!,
    sliceIntervalSec: parsed.sliceIntervalSec!,
    autoRebalanceEnabled: draft.autoRebalanceEnabled,
    rebalanceWindowStartBeforeCloseMin: parsed.rebalanceWindowStartBeforeCloseMin!,
    rebalanceWindowEndBeforeCloseMin: parsed.rebalanceWindowEndBeforeCloseMin!,
    rebalanceMinDriftPct: parsed.rebalanceMinDriftPct!,
    rebalanceMinDeltaUsd: parsed.rebalanceMinDeltaUsd!,
    rebalanceForceDeltaUsd: parsed.rebalanceForceDeltaUsd!,
    rebalanceMaxOrderNotionalUsd: parsed.rebalanceMaxOrderNotionalUsd!,
    rebalanceMaxSlicesPerRound: parsed.rebalanceMaxSlicesPerRound!,
    rebalanceMaxEwyNotionalUsd: parsed.rebalanceMaxEwyNotionalUsd!,
    rebalanceMaxEwyMultiplierOfBase: parsed.rebalanceMaxEwyMultiplierOfBase!,
    rebalanceMinAvailableMarginUsd: parsed.rebalanceMinAvailableMarginUsd!,
    rebalancePauseAddAboveDiscountRealizedPct: parsed.rebalancePauseAddAboveDiscountRealizedPct!,
    rebalancePauseAddAboveDailyFundingBp: parsed.rebalancePauseAddAboveDailyFundingBp!,
    rebalanceMismatchTolerancePct: parsed.rebalanceMismatchTolerancePct!,
    poolFaultPolicy: draft.poolFaultPolicy ?? 'pause_all',
    defaultMaxEwySharesPerAccount,
    defaultMaxKoruSharesPerAccount,
    rebalanceBlockAboveTierLine: draft.rebalanceBlockAboveTierLine ?? true,
    minAccountAvailMarginUsd,
    minMarginRatioAlarm,
    maxEntryBasisKoruBp,
    maxDailyFundingKoruBp,
  };

  const err = validateOkxKoruConfigDraft(payload);
  if (err) return { error: err };
  return { payload };
}

export function formatMsDuration(ms: number): string {
  const abs = Math.abs(ms);
  const totalSec = Math.floor(abs / 1_000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}天 ${hours}时 ${mins}分`;
  if (hours > 0) return `${hours}时 ${mins}分 ${secs}秒`;
  if (mins > 0) return `${mins}分 ${secs}秒`;
  return `${secs}秒`;
}

export function formatNyCloseBanner(nyClose: OkxKoruNyCloseInfo): string {
  if (nyClose.isTradingDay && nyClose.closeUtcMs !== null) {
    const session = nyClose.isEarlyClose
      ? '今日美股半日市提前收盘 13:00 ET（12/24 半日市提示）'
      : '今日美股常规收盘 16:00 ET';
    const base = `${nyClose.nyDate} · ${session}（${formatCutoffUtc8(nyClose.closeUtcMs)}）`;
    return nyClose.inRebalanceWindow ? `${base} · 调仓窗口内` : base;
  }
  return `${nyClose.nyDate} 美股休市 · 下次收盘 ${formatCutoffUtc8(nyClose.nextCloseUtcMs)}`;
}

export function isOkxKoruConfigDraftDirty(
  draft: OkxKoruConfigDraft,
  config: OkxKoruConfig,
): boolean {
  const baseline = okxKoruConfigToDraft(config);
  if (draft.accountSource !== baseline.accountSource) return true;
  if (draft.autoRebalanceEnabled !== baseline.autoRebalanceEnabled) return true;
  if (draft.poolFaultPolicy !== undefined && draft.poolFaultPolicy !== baseline.poolFaultPolicy) return true;
  if (
    draft.rebalanceBlockAboveTierLine !== undefined
    && draft.rebalanceBlockAboveTierLine !== baseline.rebalanceBlockAboveTierLine
  ) {
    return true;
  }
  const numericKeys: readonly OkxKoruRequiredNumericDraftKey[] = [
    'makerFeeBp',
    'takerFeeBp',
    'defaultTotalNotionalUsd',
    'defaultSliceEwyNotionalUsd',
    'maxTotalNotionalUsd',
    'slippageBp',
    'maxQuoteAgeMs',
    'maxPairSkewMs',
    'maxChaseTicks',
    'maxRepostsPerSlice',
    'makerOrderTimeoutMs',
    'sliceIntervalSec',
    'rebalanceWindowStartBeforeCloseMin',
    'rebalanceWindowEndBeforeCloseMin',
    'rebalanceMinDriftPct',
    'rebalanceMinDeltaUsd',
    'rebalanceForceDeltaUsd',
    'rebalanceMaxOrderNotionalUsd',
    'rebalanceMaxSlicesPerRound',
    'rebalanceMaxEwyNotionalUsd',
    'rebalanceMaxEwyMultiplierOfBase',
    'rebalanceMinAvailableMarginUsd',
    'rebalancePauseAddAboveDiscountRealizedPct',
    'rebalancePauseAddAboveDailyFundingBp',
    'rebalanceMismatchTolerancePct',
  ];
  if (numericKeys.some(key => draft[key].trim() !== baseline[key])) return true;

  const poolNumericKeys: readonly (
    | 'defaultMaxEwySharesPerAccount'
    | 'defaultMaxKoruSharesPerAccount'
    | 'minAccountAvailMarginUsd'
    | 'minMarginRatioAlarm'
    | 'maxEntryBasisKoruBp'
    | 'maxDailyFundingKoruBp'
  )[] = [
    'defaultMaxEwySharesPerAccount',
    'defaultMaxKoruSharesPerAccount',
    'minAccountAvailMarginUsd',
    'minMarginRatioAlarm',
    'maxEntryBasisKoruBp',
    'maxDailyFundingKoruBp',
  ];
  return poolNumericKeys.some(key => {
    const val = draft[key];
    return val !== undefined && val.trim() !== (baseline[key] ?? '');
  });
}

export function configToPayload(config: OkxKoruConfig): Omit<OkxKoruConfig, 'revision' | 'updatedAt'> {
  const { revision: _r, updatedAt: _u, ...rest } = config;
  return {
    ...rest,
    poolFaultPolicy: rest.poolFaultPolicy ?? 'pause_all',
    defaultMaxEwySharesPerAccount: rest.defaultMaxEwySharesPerAccount ?? OKX_EWY_DEFAULT_MAX_SHARES,
    defaultMaxKoruSharesPerAccount: rest.defaultMaxKoruSharesPerAccount ?? OKX_KORU_DEFAULT_MAX_SHARES,
    rebalanceBlockAboveTierLine: rest.rebalanceBlockAboveTierLine ?? true,
    minAccountAvailMarginUsd: rest.minAccountAvailMarginUsd ?? 0,
    minMarginRatioAlarm: rest.minMarginRatioAlarm ?? 0,
    maxEntryBasisKoruBp: rest.maxEntryBasisKoruBp ?? null,
    maxDailyFundingKoruBp: rest.maxDailyFundingKoruBp ?? null,
  };
}
