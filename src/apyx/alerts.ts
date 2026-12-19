// Apyx 监控飞书阈值与大额砸盘告警引擎（docs/apyx.md）。
// - 零 node:* 运行时依赖，类型与边界常量可供前端表单复用，保证前后端 1:1 校验一致；
// - 覆盖 apxUSD 单笔/5分钟大额砸盘、相对实时理论 CR 折溢价、相对官方 Capped CR 脱锚、
//   Capped CR 下限与单轮骤降、apyUSD 金库折价、Curve 池 USDC 失衡、Morpho 核心池高利用率与 ETH RPC 持续异常；
// - 带乐观锁配置保存（L089）、跨重启冷却/回差重武装/交易哈希去重与 60s 限频测试发送。
import { ContractError, exactKeys } from '../contracts.ts';
import {
  MAX_ALERT_CARD_BYTES,
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  truncateUtf8,
  utf8ByteLength,
  type FeishuCard,
  type FeishuCardTemplate,
  type FeishuTextColor,
} from '../service/feishu-card.ts';
import { MORPHO_CORE_MARKETS } from './contracts.ts';
import { roundNum, type ApyxAlertsSummary, type ApyxSnapshotView } from './model.ts';
export type { ApyxAlertsSummary };
import type { CurveApxUsdcSwapEvent, CurveSwapScanResult } from './rpc.ts';

export const APYX_ALERT_KINDS = [
  'apx_dump_tx',
  'apx_dump_window',
  'live_cr_discount',
  'live_cr_premium',
  'capped_cr_discount',
  'cr_floor',
  'cr_round_drop',
  'apy_vault_discount',
  'curve_usdc_low',
  'morpho_util_high',
  'source_stale',
  'sub_source_stale',
  'morpho_borrow_apy_high',
  'morpho_oracle_deviation',
  'strc_funding_extreme',
  'apy_vault_rate_drawdown',
  'apx_supply_spike',
] as const;

export type ApyxAlertKind = typeof APYX_ALERT_KINDS[number];
export type ApyxAlertSeverity = 'info' | 'warning' | 'critical' | 'recovery';
export type ApyxAlertDelivered = 'queued' | 'log_only' | 'failed';

export interface ApyxAlertConfig {
  enabled: boolean;
  /** 单笔大额砸盘阈值（apxUSD，1,000–50,000,000，null 关闭）。 */
  dumpTxApxUsd: number | null;
  /** 5 分钟累计砸盘阈值（apxUSD，5,000–100,000,000，null 关闭）。 */
  dump5mApxUsd: number | null;
  /** apxUSD 相对实时理论 CR 折价阈值（%，正数如 4 表示 <= -4.0%，null 关闭）。 */
  liveCrDiscountPct: number | null;
  /** apxUSD 相对实时理论 CR 溢价阈值（%，正数如 2 表示 >= +2.0%，null 关闭）。 */
  liveCrPremiumPct: number | null;
  /** apxUSD 相对官方 Capped CR 折价阈值（%，正数如 6 表示 <= -6.0% / 0.94，null 关闭）。 */
  cappedCrDiscountPct: number | null;
  /** 官方 Capped CR 跌破下限（绝对值如 0.90，null 关闭）。 */
  cappedCrFloor: number | null;
  /** 官方 Capped CR 单轮骤降阈值（%，如 1 表示单轮跌 >= 1.0%，null 关闭）。 */
  crRoundDropPct: number | null;
  /** apyUSD 相对 ERC-4626 金库净值折价阈值（%，正数如 3 表示 <= -3.0%，null 关闭）。 */
  apyVaultDiscountPct: number | null;
  /** Curve apxUSD/USDC 池 USDC 占比下限（%，如 8.5 表示 <= 8.50%，null 关闭）。 */
  curveUsdcShareMinPct: number | null;
  /** Morpho 核心池利用率上限（%，如 95 表示 >= 95.0%，null 关闭）。 */
  morphoUtilMaxPct: number | null;
  /** 主网 ETH RPC 连续异常或快照持续过期 >= 5 分钟时告警。 */
  sourceStaleEnabled: boolean;
  /** STRC / Morpho 子数据源连续异常或断源 >= 5 分钟时告警（Morpho 链上 IRM 正常供数时不因 Morpho API 降级误报）。 */
  subSourceStaleEnabled: boolean;
  /** Morpho 市场借款年化上限（%，如 40 表示 >= 40.0%，null 关闭）。 */
  morphoBorrowApyMaxPct: number | null;
  /** Morpho 预言机相对二级市场现货价偏离上限（%，绝对值如 5 表示 |偏离| >= 5.0%，null 关闭）。 */
  morphoOracleDevMaxPct: number | null;
  /** STRC 永续极端负资金费年化阈值（%，正数如 40 表示 <= -40.0%，null 关闭）。 */
  strcNegFundingMaxPct: number | null;
  /** apyUSD ERC-4626 金库净值汇率相对历史峰值回撤阈值（bps，如 1 表示回撤 >= 1 bps，null 关闭）。 */
  apyVaultRateDrawdownBps: number | null;
  /** apxUSD 总供应量相对基线异常增发阈值（%，如 10 表示增发 >= +10.0%，null 关闭）。 */
  apxSupplySpikePct: number | null;
  /** 同规则重复触发最小冷却时间（分钟，1–1440）。 */
  cooldownMinutes: number;
  /** 百分比类规则退出告警区间的回差重武装幅度（百分点，0–20）。 */
  hysteresisPct: number;
  /** 状态型规则退出告警区间后是否推送恢复通知。 */
  notifyRecovery: boolean;
}

export interface ApyxAlertConfigRecord {
  revision: number;
  config: ApyxAlertConfig;
  updatedAt: number | null;
}

export interface ApyxAlertRuleState {
  ruleKey: string;
  armed: boolean;
  lastTriggeredAt: number | null;
  lastValue: number | null;
  meta: string | null;
  updatedAt: number;
}

export interface ApyxAlertHistoryRow {
  id: number;
  at: number;
  kind: ApyxAlertKind;
  severity: ApyxAlertSeverity;
  message: string;
  value: number | null;
  threshold: number | null;
  delivered: ApyxAlertDelivered;
}

export interface ApyxSwapScanStatus {
  active: boolean;
  ok: boolean;
  lastScannedBlock: number | null;
  lastScanAt: number | null;
  window5mSoldApxUsd: number;
  window5mTxCount: number;
  truncated: boolean;
  error: string | null;
}

export interface ApyxAlertsView {
  storageAvailable: boolean;
  storageError: string | null;
  robotAvailable: boolean;
  robotName: string | null;
  revision: number;
  updatedAt: number | null;
  config: ApyxAlertConfig;
  swapScan: ApyxSwapScanStatus;
  history: ApyxAlertHistoryRow[];
}

export interface ApyxAlertPersistence {
  alertStorageAvailable(): boolean;
  alertStorageError(): string | null;
  getAlertConfig(): ApyxAlertConfigRecord;
  saveAlertConfig(next: ApyxAlertConfig, expectedRevision: number, at: number): ApyxAlertConfigRecord;
  getAlertStates(): Map<string, ApyxAlertRuleState>;
  saveAlertState(state: ApyxAlertRuleState): void;
  appendAlertHistory(row: Omit<ApyxAlertHistoryRow, 'id'>): ApyxAlertHistoryRow;
  listAlertHistory(limit?: number): ApyxAlertHistoryRow[];
}

export const APYX_ALERT_HISTORY_MAX = 100;
export const APYX_DUMP_WINDOW_MS = 5 * 60_000;
export const APYX_SOURCE_STALE_ALERT_MS = 5 * 60_000;
export const APYX_TEST_ALERT_COOLDOWN_MS = 60_000;
/** 除核心两池外，Morpho REST API 新发现的高 TVL Morpho 市场纳入利用率/利率/预言机偏离告警的最低存款规模（USD）。 */
export const APYX_MORPHO_ALERT_MIN_TVL_USD = 500_000;
const APX_SUPPLY_BASELINE_WINDOW_MS = 24 * 3_600_000;
const MAX_REPORTED_TXS = 200;
const MAX_INDIVIDUAL_DUMP_ALERTS_PER_POLL = 3;
const MAX_PENDING_DUMP_ALERTS = 50;
const PENDING_DUMP_ALERT_TTL_MS = 24 * 3_600_000;
const MAX_SANE_VAULT_RATE = 100;
const MAX_MESSAGE_CHARS = 1_400;
const ETH_BLOCK_MS = 12_000;
/** 正常增量扫描固定回看 2 块，覆盖公开 RPC 备节点 1–2 块同步滞后与链顶 1 块重组（配合 txHash 持久去重，零额外请求）。 */
export const CURVE_LOG_OVERLAP_BLOCKS = 2;
const META_LAST_CR_ROUND = 'meta:last_cr_round';
const META_SWAP_CURSOR = 'meta:swap_cursor';
const META_VAULT_RATE_PEAK = 'meta:vault_rate_peak';
const META_APX_SUPPLY_BASELINE = 'meta:apx_supply_baseline';

export const APYX_ALERT_BOUNDS = {
  dumpTxApxUsd: { min: 1_000, max: 50_000_000, digits: 0, label: '单笔大额砸盘阈值（apxUSD）' },
  dump5mApxUsd: { min: 5_000, max: 100_000_000, digits: 0, label: '5 分钟累计砸盘阈值（apxUSD）' },
  liveCrDiscountPct: { min: 0.5, max: 50, digits: 2, label: '偏离实时 CR 折价阈值（%）' },
  liveCrPremiumPct: { min: 0.5, max: 50, digits: 2, label: '偏离实时 CR 溢价阈值（%）' },
  cappedCrDiscountPct: { min: 0.5, max: 50, digits: 2, label: '相对官方 CR 折价阈值（%）' },
  cappedCrFloor: { min: 0.5, max: 0.999, digits: 4, label: '官方 CR 下限' },
  crRoundDropPct: { min: 0.1, max: 30, digits: 2, label: '官方 CR 单轮骤降阈值（%）' },
  apyVaultDiscountPct: { min: 0.5, max: 50, digits: 2, label: 'apyUSD 金库折价阈值（%）' },
  curveUsdcShareMinPct: { min: 1, max: 45, digits: 2, label: 'Curve 池 USDC 占比下限（%）' },
  morphoUtilMaxPct: { min: 50, max: 100, digits: 2, label: 'Morpho 市场利用率上限（%）' },
  morphoBorrowApyMaxPct: { min: 5, max: 500, digits: 2, label: 'Morpho 借款年化上限（%）' },
  morphoOracleDevMaxPct: { min: 0.5, max: 50, digits: 2, label: 'Morpho 预言机偏离上限（%）' },
  strcNegFundingMaxPct: { min: 5, max: 500, digits: 2, label: 'STRC 极端负资金费年化阈值（%）' },
  apyVaultRateDrawdownBps: { min: 0.5, max: 5_000, digits: 2, label: 'apyUSD 金库净值回撤阈值（bps）' },
  apxSupplySpikePct: { min: 1, max: 200, digits: 2, label: 'apxUSD 异常增发阈值（%）' },
  cooldownMinutes: { min: 1, max: 1_440, digits: 0, label: '同规则冷却时间（分钟）' },
  hysteresisPct: { min: 0, max: 20, digits: 2, label: '回差重武装幅度（百分点）' },
} as const;

export const DEFAULT_APYX_ALERT_CONFIG: ApyxAlertConfig = {
  enabled: false,
  dumpTxApxUsd: 100_000,
  dump5mApxUsd: 300_000,
  liveCrDiscountPct: 4,
  liveCrPremiumPct: 2,
  cappedCrDiscountPct: 6,
  cappedCrFloor: 0.9,
  crRoundDropPct: 1,
  apyVaultDiscountPct: 3,
  curveUsdcShareMinPct: 8.5,
  morphoUtilMaxPct: 95,
  sourceStaleEnabled: true,
  subSourceStaleEnabled: true,
  morphoBorrowApyMaxPct: 40,
  morphoOracleDevMaxPct: 5,
  strcNegFundingMaxPct: 40,
  apyVaultRateDrawdownBps: 1,
  apxSupplySpikePct: 10,
  cooldownMinutes: 30,
  hysteresisPct: 0.5,
  notifyRecovery: true,
};

function roundDigits(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function nullableBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的数字或留空`);
  }
  return roundDigits(value, spec.digits);
}

function requiredBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): number {
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || (integer && !Number.isInteger(value))
    || value < spec.min
    || value > spec.max
  ) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}`);
  }
  return integer ? value : roundDigits(value, spec.digits);
}

export const APYX_ALERT_V0206_ONLY_KEYS = [
  'subSourceStaleEnabled',
  'morphoBorrowApyMaxPct',
  'morphoOracleDevMaxPct',
  'strcNegFundingMaxPct',
  'apyVaultRateDrawdownBps',
  'apxSupplySpikePct',
] as const;

const REQUIRED_ALERT_CONFIG_KEYS = [
  'enabled',
  'dumpTxApxUsd',
  'dump5mApxUsd',
  'liveCrDiscountPct',
  'liveCrPremiumPct',
  'cappedCrDiscountPct',
  'cappedCrFloor',
  'crRoundDropPct',
  'apyVaultDiscountPct',
  'curveUsdcShareMinPct',
  'morphoUtilMaxPct',
  'sourceStaleEnabled',
  'cooldownMinutes',
  'hysteresisPct',
  'notifyRecovery',
] as const;

const ALLOWED_ALERT_CONFIG_KEYS = new Set<string>([
  ...REQUIRED_ALERT_CONFIG_KEYS,
  ...APYX_ALERT_V0206_ONLY_KEYS,
]);

export interface ParseApyxAlertConfigOptions {
  /** 为 true 时忽略未知配置字段（仅用于读取持久化 apyx.sqlite，保障版本回滚不退回默认值）；默认 false（HTTP 写入严拒未知字段）。 */
  allowUnknown?: boolean;
  /** 仅在 allowUnknown 为 true 且发现未知字段时回调，供调用方记录告警日志。 */
  onUnknownKeys?: (keys: string[]) => void;
}

export function parseApyxAlertConfig(raw: unknown, options?: ParseApyxAlertConfigOptions): ApyxAlertConfig {
  let candidate: unknown = raw;
  if (options?.allowUnknown && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    const unknownKeys: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      if (ALLOWED_ALERT_CONFIG_KEYS.has(key)) cleaned[key] = value;
      else unknownKeys.push(key);
    }
    if (unknownKeys.length > 0) {
      options.onUnknownKeys?.(unknownKeys);
    }
    candidate = cleaned;
  }
  const input = exactKeys(
    candidate,
    [...REQUIRED_ALERT_CONFIG_KEYS],
    [
      // 6 类新增前兆告警在输入端允许省略并回落默认值，保证旧版 apyx.sqlite 配置与旧前端载荷 100% 无损兼容；
      // 一旦提供则严格按边界校验；HTTP 入口默认严拒未知键，持久化读取通过 allowUnknown 剥离未知键以保回滚兼容。
      ...APYX_ALERT_V0206_ONLY_KEYS,
    ],
  );
  if (typeof input.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'enabled 须为 true 或 false');
  }
  if (typeof input.sourceStaleEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'sourceStaleEnabled 须为 true 或 false');
  }
  if (input.subSourceStaleEnabled !== undefined && typeof input.subSourceStaleEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'subSourceStaleEnabled 须为 true 或 false');
  }
  if (typeof input.notifyRecovery !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'notifyRecovery 须为 true 或 false');
  }
  const dumpTxApxUsd = nullableBounded(input.dumpTxApxUsd, APYX_ALERT_BOUNDS.dumpTxApxUsd);
  const dump5mApxUsd = nullableBounded(input.dump5mApxUsd, APYX_ALERT_BOUNDS.dump5mApxUsd);
  if (dumpTxApxUsd !== null && dump5mApxUsd !== null && dump5mApxUsd < dumpTxApxUsd) {
    throw new ContractError(400, 'invalid_value', '5 分钟累计砸盘阈值不能小于单笔大额砸盘阈值');
  }
  const optionalNullableBounded = (
    value: unknown,
    spec: { min: number; max: number; digits: number; label: string },
    fallback: number | null,
  ): number | null => (value === undefined ? fallback : nullableBounded(value, spec));

  return {
    enabled: input.enabled,
    dumpTxApxUsd,
    dump5mApxUsd,
    liveCrDiscountPct: nullableBounded(input.liveCrDiscountPct, APYX_ALERT_BOUNDS.liveCrDiscountPct),
    liveCrPremiumPct: nullableBounded(input.liveCrPremiumPct, APYX_ALERT_BOUNDS.liveCrPremiumPct),
    cappedCrDiscountPct: nullableBounded(input.cappedCrDiscountPct, APYX_ALERT_BOUNDS.cappedCrDiscountPct),
    cappedCrFloor: nullableBounded(input.cappedCrFloor, APYX_ALERT_BOUNDS.cappedCrFloor),
    crRoundDropPct: nullableBounded(input.crRoundDropPct, APYX_ALERT_BOUNDS.crRoundDropPct),
    apyVaultDiscountPct: nullableBounded(input.apyVaultDiscountPct, APYX_ALERT_BOUNDS.apyVaultDiscountPct),
    curveUsdcShareMinPct: nullableBounded(input.curveUsdcShareMinPct, APYX_ALERT_BOUNDS.curveUsdcShareMinPct),
    morphoUtilMaxPct: nullableBounded(input.morphoUtilMaxPct, APYX_ALERT_BOUNDS.morphoUtilMaxPct),
    sourceStaleEnabled: input.sourceStaleEnabled,
    subSourceStaleEnabled: input.subSourceStaleEnabled === undefined
      ? DEFAULT_APYX_ALERT_CONFIG.subSourceStaleEnabled
      : input.subSourceStaleEnabled,
    morphoBorrowApyMaxPct: optionalNullableBounded(
      input.morphoBorrowApyMaxPct,
      APYX_ALERT_BOUNDS.morphoBorrowApyMaxPct,
      DEFAULT_APYX_ALERT_CONFIG.morphoBorrowApyMaxPct,
    ),
    morphoOracleDevMaxPct: optionalNullableBounded(
      input.morphoOracleDevMaxPct,
      APYX_ALERT_BOUNDS.morphoOracleDevMaxPct,
      DEFAULT_APYX_ALERT_CONFIG.morphoOracleDevMaxPct,
    ),
    strcNegFundingMaxPct: optionalNullableBounded(
      input.strcNegFundingMaxPct,
      APYX_ALERT_BOUNDS.strcNegFundingMaxPct,
      DEFAULT_APYX_ALERT_CONFIG.strcNegFundingMaxPct,
    ),
    apyVaultRateDrawdownBps: optionalNullableBounded(
      input.apyVaultRateDrawdownBps,
      APYX_ALERT_BOUNDS.apyVaultRateDrawdownBps,
      DEFAULT_APYX_ALERT_CONFIG.apyVaultRateDrawdownBps,
    ),
    apxSupplySpikePct: optionalNullableBounded(
      input.apxSupplySpikePct,
      APYX_ALERT_BOUNDS.apxSupplySpikePct,
      DEFAULT_APYX_ALERT_CONFIG.apxSupplySpikePct,
    ),
    cooldownMinutes: requiredBounded(input.cooldownMinutes, APYX_ALERT_BOUNDS.cooldownMinutes, true),
    hysteresisPct: requiredBounded(input.hysteresisPct, APYX_ALERT_BOUNDS.hysteresisPct),
    notifyRecovery: input.notifyRecovery,
  };
}

/** 读取持久化 apyx_alert_config 专用解析器：忽略未知字段并回调告警日志，保留全部已知规则与飞书开关。 */
export function parsePersistedApyxAlertConfig(
  raw: unknown,
  onUnknownKeys?: (keys: string[]) => void,
): ApyxAlertConfig {
  return parseApyxAlertConfig(raw, { allowUnknown: true, onUnknownKeys });
}

export function countActiveApyxAlertRules(config: ApyxAlertConfig): number {
  let count = 0;
  if (config.dumpTxApxUsd !== null) count++;
  if (config.dump5mApxUsd !== null) count++;
  if (config.liveCrDiscountPct !== null) count++;
  if (config.liveCrPremiumPct !== null) count++;
  if (config.cappedCrDiscountPct !== null) count++;
  if (config.cappedCrFloor !== null) count++;
  if (config.crRoundDropPct !== null) count++;
  if (config.apyVaultDiscountPct !== null) count++;
  if (config.curveUsdcShareMinPct !== null) count++;
  if (config.morphoUtilMaxPct !== null) count++;
  if (config.sourceStaleEnabled) count++;
  if (config.subSourceStaleEnabled) count++;
  if (config.morphoBorrowApyMaxPct !== null) count++;
  if (config.morphoOracleDevMaxPct !== null) count++;
  if (config.strcNegFundingMaxPct !== null) count++;
  if (config.apyVaultRateDrawdownBps !== null) count++;
  if (config.apxSupplySpikePct !== null) count++;
  return count;
}

export interface AggregatedApxDumpTx {
  txHash: string;
  blockNumber: number;
  buyer: string;
  soldApxUsd: number;
  boughtUsdc: number;
  avgPrice: number;
  swapCount: number;
}

/** 按 txHash 合并同笔交易内多条 Curve apxUSD->USDC 拆单日志，防止路由拆分漏报或重复计数。 */
export function aggregateCurveDumpsByTx(events: readonly CurveApxUsdcSwapEvent[]): AggregatedApxDumpTx[] {
  const byTx = new Map<string, AggregatedApxDumpTx>();
  for (const ev of events) {
    if (!ev.txHash || ev.soldApxUsd <= 0 || ev.boughtUsdc <= 0) continue;
    const key = ev.txHash.toLowerCase();
    const existing = byTx.get(key);
    if (existing) {
      existing.soldApxUsd = roundDigits(existing.soldApxUsd + ev.soldApxUsd, 2);
      existing.boughtUsdc = roundDigits(existing.boughtUsdc + ev.boughtUsdc, 2);
      existing.avgPrice = roundDigits(existing.boughtUsdc / existing.soldApxUsd, 5);
      existing.swapCount += 1;
      if (ev.blockNumber > existing.blockNumber) existing.blockNumber = ev.blockNumber;
    } else {
      byTx.set(key, {
        txHash: key,
        blockNumber: ev.blockNumber,
        buyer: ev.buyer,
        soldApxUsd: roundDigits(ev.soldApxUsd, 2),
        boughtUsdc: roundDigits(ev.boughtUsdc, 2),
        avgPrice: roundDigits(ev.boughtUsdc / ev.soldApxUsd, 5),
        swapCount: 1,
      });
    }
  }
  return [...byTx.values()].sort((a, b) => a.blockNumber - b.blockNumber || (a.txHash < b.txHash ? -1 : 1));
}

function fmtAmount(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '--';
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (Math.abs(v) >= 1_000) return `${Math.round(v).toLocaleString('en-US')}`;
  return v.toFixed(2);
}

function fmtPrice(v: number | null, digits = 4): string {
  return v !== null && Number.isFinite(v) ? `$${v.toFixed(digits)}` : '--';
}

function fmtRatio(v: number | null, digits = 4): string {
  return v !== null && Number.isFinite(v) ? v.toFixed(digits) : '--';
}

function fmtSignedPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function shortHex(hex: string): string {
  return hex.length > 14 ? `${hex.slice(0, 10)}…${hex.slice(-6)}` : hex;
}

function trimMessage(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
}

function errorSummary(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 160);
}

interface SwapCursorMeta {
  lastBlock: number | null;
  /** 允许回看的最早区块号（防止回看重叠越过冷启动/重新开启时的基线块补报历史砸盘）。 */
  minScanBlock: number | null;
  reportedTxs: string[];
}

interface LastCrRoundMeta {
  roundId: string;
  cr: number;
  updatedAt: number | null;
}

interface VaultRatePeakMeta {
  peak: number | null;
  observedAt: number;
  resetAt?: number | null;
}

interface ApxSupplyBaselineMeta {
  supply: number;
  at: number;
}

interface WindowDumpEntry {
  txHash: string;
  at: number;
  soldApxUsd: number;
  boughtUsdc: number;
}

function parseSwapCursorMeta(raw: string | null): SwapCursorMeta {
  if (!raw) return { lastBlock: null, minScanBlock: null, reportedTxs: [] };
  try {
    const parsed = JSON.parse(raw) as { lastBlock?: unknown; minScanBlock?: unknown; reportedTxs?: unknown };
    const lastBlock = typeof parsed.lastBlock === 'number' && Number.isSafeInteger(parsed.lastBlock) && parsed.lastBlock > 0
      ? parsed.lastBlock
      : null;
    const minScanBlock = typeof parsed.minScanBlock === 'number' && Number.isSafeInteger(parsed.minScanBlock) && parsed.minScanBlock > 0
      ? parsed.minScanBlock
      : (lastBlock !== null ? lastBlock + 1 : null);
    const reportedTxs = Array.isArray(parsed.reportedTxs)
      ? parsed.reportedTxs.filter((x): x is string => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x)).slice(-MAX_REPORTED_TXS)
      : [];
    return { lastBlock, minScanBlock, reportedTxs };
  } catch {
    return { lastBlock: null, minScanBlock: null, reportedTxs: [] };
  }
}

function parseLastCrRoundMeta(raw: string | null): LastCrRoundMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { roundId?: unknown; cr?: unknown; updatedAt?: unknown };
    if (typeof parsed.roundId !== 'string' || !parsed.roundId || typeof parsed.cr !== 'number' || !Number.isFinite(parsed.cr) || parsed.cr <= 0) {
      return null;
    }
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null;
    return { roundId: parsed.roundId, cr: parsed.cr, updatedAt };
  } catch {
    return null;
  }
}

function parseVaultRatePeakMeta(raw: string | null): VaultRatePeakMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { peak?: unknown; observedAt?: unknown; resetAt?: unknown };
    const observedAt = typeof parsed.observedAt === 'number' && Number.isFinite(parsed.observedAt) ? parsed.observedAt : 0;
    const resetAt = typeof parsed.resetAt === 'number' && Number.isFinite(parsed.resetAt) && parsed.resetAt > 0
      ? parsed.resetAt
      : null;
    if (parsed.peak === null) {
      return resetAt !== null ? { peak: null, observedAt, resetAt } : null;
    }
    if (
      typeof parsed.peak !== 'number'
      || !Number.isFinite(parsed.peak)
      || parsed.peak <= 0
      || parsed.peak > MAX_SANE_VAULT_RATE
    ) return null;
    return resetAt !== null ? { peak: parsed.peak, observedAt, resetAt } : { peak: parsed.peak, observedAt };
  } catch {
    return null;
  }
}

function parseApxSupplyBaselineMeta(raw: string | null): ApxSupplyBaselineMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { supply?: unknown; at?: unknown };
    if (typeof parsed.supply !== 'number' || !Number.isFinite(parsed.supply) || parsed.supply <= 0) return null;
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at) || parsed.at <= 0) return null;
    return { supply: parsed.supply, at: parsed.at };
  } catch {
    return null;
  }
}

export interface ApyxAlertEngineOptions {
  store: ApyxAlertPersistence;
  robotName?: string | null;
  notify?: (text: string, card?: FeishuCard) => boolean;
  sendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  onEnabledChange?: (enabled: boolean) => void;
}

export interface ApyxSwapScanRange {
  fromBlock: number;
  toBlock: number;
  epoch: number;
}

export interface ApyxAlertEngine {
  isEnabled(): boolean;
  needsSwapScan(): boolean;
  nextSwapScanRange(currentBlock: number, at: number): ApyxSwapScanRange | null;
  beginPollBatch?(): void;
  flushPollBatch?(snapshot: ApyxSnapshotView, at: number): void;
  recordSwapScanResult(result: CurveSwapScanResult, snapshot: ApyxSnapshotView, at: number, epoch?: number): void;
  recordSwapScanFailure(error: string, at: number, epoch?: number): void;
  evaluateSnapshot(snapshot: ApyxSnapshotView, at: number): void;
  syncVaultRatePeak?(peak: number, at: number): void;
  resetVaultRatePeak?(peak: number | null, at: number): void;
  resetSupplyBaseline?(supply: number, at: number): void;
  summary(): ApyxAlertsSummary;
  view(): ApyxAlertsView;
  save(body: unknown): ApyxAlertsView;
  testAlert(snapshot: ApyxSnapshotView | null): Promise<{ ok: true; robot: string; sentAt: number }>;
}

const CORE_MORPHO_MAP = new Map<string, string>(
  MORPHO_CORE_MARKETS.map(m => [m.marketId.toLowerCase(), m.label]),
);

interface ApyxAlertMetric {
  label: string;
  value: string;
  color?: FeishuTextColor;
  sub?: string | null;
  subColor?: FeishuTextColor;
}

interface ApyxStateCommit {
  ruleKey: string;
  prev: ApyxAlertRuleState;
  value: number | null;
  cooldownMs: number;
  at: number;
}

interface PendingApyxAlert {
  at: number;
  kind: ApyxAlertKind;
  severity: ApyxAlertSeverity;
  title: string;
  summary: string;
  metrics: ApyxAlertMetric[];
  detail?: string | null;
  includeMarketFooter?: boolean;
  value: number | null;
  threshold: number | null;
  stateCommit?: ApyxStateCommit;
  onSettled?: (delivered: ApyxAlertDelivered) => void;
}

const SEVERITY_PRIORITY: Readonly<Record<ApyxAlertSeverity, number>> = {
  critical: 3,
  warning: 2,
  info: 1,
  recovery: 0,
};

const SEVERITY_TEMPLATE: Readonly<Record<ApyxAlertSeverity, FeishuCardTemplate>> = {
  critical: 'red',
  warning: 'orange',
  info: 'blue',
  recovery: 'green',
};

const SEVERITY_COLOR: Readonly<Record<ApyxAlertSeverity, FeishuTextColor>> = {
  critical: 'red',
  warning: 'orange',
  info: 'blue',
  recovery: 'green',
};

function buildApyxMarketFooter(snapshot: ApyxSnapshotView | null): unknown[] {
  if (!snapshot) return [];
  const row1: unknown[][] = [];
  const row2: unknown[][] = [];
  if (snapshot.curves.apxUsdc.spotMidPrice !== null) {
    row1.push(cardMetric('apxUSD 现货', fmtPrice(snapshot.curves.apxUsdc.spotMidPrice), { size: 'normal' }));
  }
  if (snapshot.curves.apxUsdc.quoteBalance !== null) {
    const share = snapshot.curves.apxUsdc.quoteSharePct !== null ? `${snapshot.curves.apxUsdc.quoteSharePct.toFixed(1)}%` : null;
    row1.push(cardMetric(
      'Curve 池 USDC',
      `${fmtAmount(snapshot.curves.apxUsdc.quoteBalance)}${share ? ` (${share})` : ''}`,
      { size: 'normal' },
    ));
  }
  if (snapshot.protocol.estimatedLiveCr !== null) {
    const diff = snapshot.ratios.apxToEstimatedCrDiscountPct;
    row2.push(cardMetric(
      '实时理论 CR',
      `${fmtRatio(snapshot.protocol.estimatedLiveCr, 5)}${diff !== null ? ` (${fmtSignedPct(diff)})` : ''}`,
      { size: 'normal' },
    ));
  }
  if (snapshot.protocol.cappedCr !== null) {
    const diff = snapshot.ratios.apxToCrDiscountPct;
    row2.push(cardMetric(
      '官方 CR',
      `${fmtRatio(snapshot.protocol.cappedCr, 5)}${diff !== null ? ` (${fmtSignedPct(diff)})` : ''}`,
      { size: 'normal' },
    ));
  }
  const inner: unknown[] = [];
  if (row1.length > 0) inner.push(cardColumns(row1, { background: 'grey', flexMode: row1.length === 2 ? 'bisect' : 'none' }));
  if (row2.length > 0) inner.push(cardColumns(row2, { background: 'grey', flexMode: row2.length === 2 ? 'bisect' : 'none' }));
  if (inner.length === 0) return [];
  return [cardDivider(), cardColumns([inner], { background: 'grey', padding: '10px', flexMode: 'none' })];
}

function renderApyxItemElements(item: PendingApyxAlert, showItemHeading: boolean): unknown[] {
  const color = SEVERITY_COLOR[item.severity];
  const elements: unknown[] = [];
  if (showItemHeading) {
    elements.push(cardText(item.title, 'heading', color));
  }
  if (item.metrics.length > 0) {
    elements.push(cardColumns(
      item.metrics.map(m => cardMetric(m.label, m.value, {
        size: 'heading-2',
        color: m.color ?? 'default',
        sub: m.sub ?? null,
        subColor: m.subColor ?? 'grey',
      })),
      { flexMode: item.metrics.length === 2 ? 'bisect' : 'none' },
    ));
  } else {
    elements.push(cardText(item.summary, 'normal', item.severity === 'recovery' ? 'green' : 'default'));
  }
  if (item.detail) {
    elements.push(cardText(item.detail, 'notation', 'grey'));
  }
  return elements;
}

function buildApyxGroupCard(
  items: readonly PendingApyxAlert[],
  snapshot: ApyxSnapshotView | null,
  at: number,
  isRecovery: boolean,
): { text: string; card: FeishuCard } {
  const sorted = isRecovery
    ? [...items]
    : [...items].sort((a, b) => SEVERITY_PRIORITY[b.severity] - SEVERITY_PRIORITY[a.severity]);
  const topSeverity: ApyxAlertSeverity = isRecovery ? 'recovery' : sorted[0]!.severity;
  const multi = sorted.length > 1;
  const headerTitle = isRecovery
    ? (multi ? `Apyx 监控 · ${sorted.length} 项已恢复` : `Apyx 监控 · ${sorted[0]!.title}`)
    : (multi ? `Apyx 监控 · ${sorted.length} 项告警` : `Apyx 监控 · ${sorted[0]!.title}`);
  const blockTag = snapshot?.blockNumber ? ` · 区块 #${snapshot.blockNumber}` : '';
  const subtitle = `${formatFeishuStamp(at)}${!isRecovery && sorted.some(i => i.includeMarketFooter) ? blockTag : ''}`;
  const includeFooter = !isRecovery && sorted.some(i => i.includeMarketFooter);
  const footer = includeFooter ? buildApyxMarketFooter(snapshot) : [];
  const summaryText = multi
    ? `${headerTitle}：${sorted.map(i => i.title).slice(0, 3).join('、')}`
    : `${headerTitle}：${sorted[0]!.summary}`;

  const makeCard = (elements: unknown[]): FeishuCard => buildFeishuCard({
    template: SEVERITY_TEMPLATE[topSeverity],
    title: headerTitle,
    subtitle,
    summary: summaryText,
    elements,
  });

  const omittedNote = (count: number) => cardText(`另有 ${count} 项未展开，请在 Apyx 页面查看。`, 'notation', 'grey');
  let bodyElements: unknown[] = [];
  let omitted = 0;
  for (let i = 0; i < sorted.length; i++) {
    const itemElements = renderApyxItemElements(sorted[i]!, multi);
    const candidate = i === 0 ? itemElements : [...bodyElements, cardDivider(), ...itemElements];
    const remaining = sorted.length - i - 1;
    const tail = remaining > 0 ? [omittedNote(remaining), ...footer] : footer;
    const probe = makeCard([...candidate, ...tail]);
    if (i === 0 || utf8ByteLength(JSON.stringify(probe)) <= MAX_ALERT_CARD_BYTES) {
      bodyElements = candidate;
    } else {
      omitted = sorted.length - i;
      break;
    }
  }
  if (omitted > 0) {
    bodyElements.push(omittedNote(omitted));
  }
  let card = makeCard([...bodyElements, ...footer]);
  if (utf8ByteLength(JSON.stringify(card)) > MAX_ALERT_CARD_BYTES) {
    card = makeCard(bodyElements);
  }
  if (utf8ByteLength(JSON.stringify(card)) > MAX_ALERT_CARD_BYTES) {
    const only = sorted[0]!;
    card = makeCard([cardText(truncateUtf8(only.summary, 2_048) || only.title, 'normal', SEVERITY_COLOR[only.severity])]);
  }

  const fallbackText = trimMessage(
    multi
      ? `【${headerTitle}】${sorted.map(i => `${i.title}：${i.summary}`).join('；')}`
      : `【${headerTitle}】${sorted[0]!.summary}`,
  );
  return { text: fallbackText, card };
}

export function createApyxAlertEngine(options: ApyxAlertEngineOptions): ApyxAlertEngine {
  const { store, notify, sendTest, onEnabledChange } = options;
  const robotName = options.robotName ?? null;
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));

  let configRecord: ApyxAlertConfigRecord = store.getAlertConfig();
  const ruleStates = store.getAlertStates();
  let memoryHistory: ApyxAlertHistoryRow[] = store.listAlertHistory(APYX_ALERT_HISTORY_MAX);

  let swapCursor: SwapCursorMeta = parseSwapCursorMeta(ruleStates.get(META_SWAP_CURSOR)?.meta ?? null);
  let reportedTxSet = new Set<string>(swapCursor.reportedTxs);
  let lastCrRound: LastCrRoundMeta | null = parseLastCrRoundMeta(ruleStates.get(META_LAST_CR_ROUND)?.meta ?? null);
  let vaultRatePeakMeta: VaultRatePeakMeta | null = parseVaultRatePeakMeta(ruleStates.get(META_VAULT_RATE_PEAK)?.meta ?? null);
  let apxSupplyBaselineMeta: ApxSupplyBaselineMeta | null = parseApxSupplyBaselineMeta(ruleStates.get(META_APX_SUPPLY_BASELINE)?.meta ?? null);

  let windowEntries: WindowDumpEntry[] = [];
  let windowTxSet = new Set<string>();
  let swapScanEpoch = 0;
  let swapScanOk = true;
  let swapScanError: string | null = null;
  let swapScanAt: number | null = null;
  let swapScanTruncated = false;

  let rpcProblemSince: number | null = null;
  let strcProblemSince: number | null = null;
  let morphoProblemSince: number | null = null;
  // STRC 极端负资金费需连续 2 个不同时间戳的新鲜样本确认，过滤整点结算窗口的单点毛刺（仅驻内存，重启自动清零）
  let strcFundingStreak: { count: number; lastSampleAt: number } | null = null;
  let lastTestAt = 0;
  // 推送入队失败时保留规则武装状态并做有界退避重试，避免关键告警永久丢失或刷爆内存历史
  const ENQUEUE_RETRY_BACKOFFS_MS = [0, 15_000, 60_000, 300_000] as const;
  const enqueueRetryState = new Map<string, { attempts: number; nextRetryAt: number }>();
  const pendingDumpAlerts = new Map<string, {
    tx: AggregatedApxDumpTx;
    attempts: number;
    lastAttemptAt: number;
    nextRetryAt: number;
    firstSeenAt: number;
  }>();
  const inFlightDumpTxs = new Set<string>();

  function commitReportedTx(txHash: string): boolean {
    pendingDumpAlerts.delete(txHash);
    if (reportedTxSet.has(txHash)) return false;
    reportedTxSet.add(txHash);
    swapCursor.reportedTxs.push(txHash);
    return true;
  }

  function queuePendingDumpAlert(tx: AggregatedApxDumpTx, at: number, cooldownMs: number): void {
    const prev = pendingDumpAlerts.get(tx.txHash);
    const attempts = (prev?.attempts ?? 0) + 1;
    const rawBackoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
    const backoffMs = Math.min(rawBackoff, cooldownMs);
    pendingDumpAlerts.set(tx.txHash, {
      tx,
      attempts,
      lastAttemptAt: at,
      nextRetryAt: at + backoffMs,
      firstSeenAt: prev?.firstSeenAt ?? at,
    });
    while (pendingDumpAlerts.size > MAX_PENDING_DUMP_ALERTS) {
      const oldestKey = pendingDumpAlerts.keys().next().value;
      if (oldestKey === undefined) break;
      pendingDumpAlerts.delete(oldestKey);
    }
    log(`apyx-alerts: 大额砸盘告警 tx ${shortHex(tx.txHash)} 推送入队失败（第 ${attempts} 次），暂不提交已报去重集合（下次重试延迟 ${Math.round(backoffMs / 1_000)}s）`);
  }

  function emitLargeDumpBatch(
    rawTxs: readonly AggregatedApxDumpTx[],
    snapshot: ApyxSnapshotView,
    threshold: number,
    cooldownMs: number,
    at: number,
  ): void {
    const txs = rawTxs.filter(tx => !reportedTxSet.has(tx.txHash) && !inFlightDumpTxs.has(tx.txHash));
    if (txs.length === 0) return;
    for (const tx of txs) inFlightDumpTxs.add(tx.txHash);

    const directCount = txs.length <= MAX_INDIVIDUAL_DUMP_ALERTS_PER_POLL
      ? txs.length
      : MAX_INDIVIDUAL_DUMP_ALERTS_PER_POLL - 1;

    for (let i = 0; i < directCount; i++) {
      const tx = txs[i]!;
      const crRef = snapshot.protocol.estimatedLiveCr ?? snapshot.protocol.cappedCr;
      const crLabel = snapshot.protocol.estimatedLiveCr !== null ? '实时 CR' : '官方 CR';
      const execDisc = crRef !== null && crRef > 0
        ? roundNum(((tx.avgPrice - crRef) / crRef) * 100, 2)
        : null;
      const splitNote = tx.swapCount > 1 ? `（同笔交易拆 ${tx.swapCount} 次换币）` : '';
      const sev: ApyxAlertSeverity = tx.soldApxUsd >= threshold * 2 ? 'critical' : 'warning';
      const accent: FeishuTextColor = sev === 'critical' ? 'red' : 'orange';
      emitAlert({
        at,
        kind: 'apx_dump_tx',
        severity: sev,
        value: tx.soldApxUsd,
        threshold,
        title: 'apxUSD 大额砸盘',
        summary: `Curve 主池单笔卖出 ${fmtAmount(tx.soldApxUsd)} apxUSD → ${fmtAmount(tx.boughtUsdc)} USDC${splitNote}，均价 ${fmtPrice(tx.avgPrice)}`
          + (execDisc !== null ? `（较${crLabel} ${fmtSignedPct(execDisc)}）` : '')
          + ` · #${tx.blockNumber}`,
        metrics: [
          {
            label: '卖出规模',
            value: `${fmtAmount(tx.soldApxUsd)} apxUSD`,
            color: accent,
            sub: `换得 ${fmtAmount(tx.boughtUsdc)} USDC`,
          },
          {
            label: '成交均价',
            value: fmtPrice(tx.avgPrice),
            sub: execDisc !== null ? `较${crLabel} ${fmtSignedPct(execDisc)}` : null,
            subColor: execDisc !== null && execDisc < 0 ? accent : 'grey',
          },
        ],
        detail: `Curve 主池${tx.swapCount > 1 ? ` · 同笔交易拆 ${tx.swapCount} 次换币` : ''} · 区块 #${tx.blockNumber} · tx ${shortHex(tx.txHash)}`,
        includeMarketFooter: true,
        onSettled: delivered => {
          inFlightDumpTxs.delete(tx.txHash);
          if (delivered !== 'failed') {
            if (commitReportedTx(tx.txHash)) persistSwapCursor(at);
          } else {
            queuePendingDumpAlert(tx, at, cooldownMs);
          }
        },
      });
    }

    if (txs.length > directCount) {
      const rest = txs.slice(directCount);
      const restSold = roundDigits(rest.reduce((s, t) => s + t.soldApxUsd, 0), 2);
      const restBought = roundDigits(rest.reduce((s, t) => s + t.boughtUsdc, 0), 2);
      const restAvg = restSold > 0 ? roundDigits(restBought / restSold, 5) : null;
      const maxTx = rest.reduce((best, t) => (t.soldApxUsd > best.soldApxUsd ? t : best), rest[0]!);
      emitAlert({
        at,
        kind: 'apx_dump_tx',
        severity: 'critical',
        value: restSold,
        threshold,
        title: 'apxUSD 连续大额砸盘汇总',
        summary: `本轮另捕获 ${rest.length} 笔超阈砸盘，合计卖出 ${fmtAmount(restSold)} apxUSD → ${fmtAmount(restBought)} USDC（均价 ${fmtPrice(restAvg)}）`,
        metrics: [
          {
            label: `另有 ${rest.length} 笔合计`,
            value: `${fmtAmount(restSold)} apxUSD`,
            color: 'red',
            sub: `换得 ${fmtAmount(restBought)} USDC`,
          },
          {
            label: '成交均价',
            value: fmtPrice(restAvg),
            sub: `最大单笔 ${fmtAmount(maxTx.soldApxUsd)} apxUSD`,
          },
        ],
        detail: `最大单笔 tx ${shortHex(maxTx.txHash)}`,
        includeMarketFooter: true,
        onSettled: delivered => {
          let committedAny = false;
          for (const tx of rest) {
            inFlightDumpTxs.delete(tx.txHash);
            if (delivered !== 'failed') {
              if (commitReportedTx(tx.txHash)) committedAny = true;
            } else {
              queuePendingDumpAlert(tx, at, cooldownMs);
            }
          }
          if (committedAny) persistSwapCursor(at);
        },
      });
    }
  }

  function persistState(state: ApyxAlertRuleState): void {
    ruleStates.set(state.ruleKey, state);
    try {
      store.saveAlertState(state);
    } catch (error) {
      log(`apyx-alerts: 保存规则状态失败：${errorSummary(error)}`);
    }
  }

  function persistSwapCursor(at: number): void {
    if (swapCursor.reportedTxs.length > MAX_REPORTED_TXS) {
      swapCursor.reportedTxs = swapCursor.reportedTxs.slice(-MAX_REPORTED_TXS);
      reportedTxSet = new Set(swapCursor.reportedTxs);
    }
    persistState({
      ruleKey: META_SWAP_CURSOR,
      armed: true,
      lastTriggeredAt: null,
      lastValue: swapCursor.lastBlock,
      meta: JSON.stringify(swapCursor),
      updatedAt: at,
    });
  }

  function persistLastCrRound(next: LastCrRoundMeta, at: number): void {
    lastCrRound = next;
    persistState({
      ruleKey: META_LAST_CR_ROUND,
      armed: true,
      lastTriggeredAt: null,
      lastValue: next.cr,
      meta: JSON.stringify(next),
      updatedAt: at,
    });
  }

  function persistVaultRatePeak(next: VaultRatePeakMeta, at: number): void {
    vaultRatePeakMeta = next;
    persistState({
      ruleKey: META_VAULT_RATE_PEAK,
      armed: true,
      lastTriggeredAt: null,
      lastValue: next.peak,
      meta: JSON.stringify(next),
      updatedAt: at,
    });
  }

  function persistApxSupplyBaseline(next: ApxSupplyBaselineMeta, at: number): void {
    apxSupplyBaselineMeta = next;
    persistState({
      ruleKey: META_APX_SUPPLY_BASELINE,
      armed: true,
      lastTriggeredAt: null,
      lastValue: next.supply,
      meta: JSON.stringify(next),
      updatedAt: at,
    });
  }

  function rearmPrefix(prefix: string, at: number): void {
    for (const [key, state] of ruleStates.entries()) {
      if (key.startsWith(prefix)) {
        enqueueRetryState.delete(key);
        if (!state.armed) {
          persistState({ ...state, armed: true, updatedAt: at });
        }
      }
    }
  }

  let explicitBatch = false;
  let pendingBatch: PendingApyxAlert[] = [];

  function appendHistoryRow(row: Omit<ApyxAlertHistoryRow, 'id'>): ApyxAlertHistoryRow {
    try {
      const saved = store.appendAlertHistory(row);
      memoryHistory = [saved, ...memoryHistory].slice(0, APYX_ALERT_HISTORY_MAX);
      return saved;
    } catch (error) {
      log(`apyx-alerts: 写入告警历史失败：${errorSummary(error)}`);
      const nextId = (memoryHistory[0]?.id ?? 0) + 1;
      const fallback: ApyxAlertHistoryRow = { id: nextId, ...row };
      memoryHistory = [fallback, ...memoryHistory].slice(0, APYX_ALERT_HISTORY_MAX);
      return fallback;
    }
  }

  function deliverGroup(
    items: readonly PendingApyxAlert[],
    snapshot: ApyxSnapshotView | null,
    at: number,
    isRecovery: boolean,
  ): void {
    if (items.length === 0) return;
    const { text, card } = buildApyxGroupCard(items, snapshot, at, isRecovery);
    let delivered: ApyxAlertDelivered = 'log_only';
    if (notify) {
      try {
        if (notify(text, card)) {
          delivered = 'queued';
        } else {
          delivered = 'failed';
          log('apyx-alerts: 飞书入队返回 false（队列不可用或被拒），保留规则武装状态以待重试');
        }
      } catch (error) {
        delivered = 'failed';
        log(`apyx-alerts: 飞书入队失败：${errorSummary(error)}`);
      }
    }
    if (delivered === 'log_only') {
      log(`告警：${text}`);
    }

    for (const item of items) {
      appendHistoryRow({
        at: item.at,
        kind: item.kind,
        severity: item.severity,
        message: trimMessage(item.summary),
        value: item.value,
        threshold: item.threshold,
        delivered,
      });
      if (item.stateCommit) {
        const sc = item.stateCommit;
        if (delivered === 'failed') {
          const retry = enqueueRetryState.get(sc.ruleKey);
          const attempts = (retry?.attempts ?? 0) + 1;
          const rawBackoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
          const backoffMs = Math.min(rawBackoff, sc.cooldownMs);
          enqueueRetryState.set(sc.ruleKey, { attempts, nextRetryAt: sc.at + backoffMs });
          log(`apyx-alerts: 规则 ${sc.ruleKey} 推送入队失败（第 ${attempts} 次），保持武装状态不解除（下次重试延迟 ${Math.round(backoffMs / 1_000)}s）`);
          persistState({
            ruleKey: sc.ruleKey,
            armed: true,
            lastTriggeredAt: sc.prev.lastTriggeredAt,
            lastValue: sc.value,
            meta: sc.prev.meta,
            updatedAt: sc.at,
          });
        } else {
          enqueueRetryState.delete(sc.ruleKey);
          persistState({
            ruleKey: sc.ruleKey,
            armed: false,
            lastTriggeredAt: sc.at,
            lastValue: sc.value,
            meta: sc.prev.meta,
            updatedAt: sc.at,
          });
        }
      }
      item.onSettled?.(delivered);
    }
  }

  function flushPending(snapshot: ApyxSnapshotView | null, at: number): void {
    const items = pendingBatch;
    pendingBatch = [];
    if (items.length === 0) return;
    const alertsGroup = items.filter(item => item.severity !== 'recovery');
    const recoveriesGroup = items.filter(item => item.severity === 'recovery');
    deliverGroup(alertsGroup, snapshot, at, false);
    deliverGroup(recoveriesGroup, snapshot, at, true);
  }

  function emitAlert(item: PendingApyxAlert): void {
    pendingBatch.push(item);
  }

  function evaluateStateRule(params: {
    ruleKey: string;
    kind: ApyxAlertKind;
    severity: ApyxAlertSeverity;
    triggered: boolean;
    rearm: boolean;
    value: number | null;
    threshold: number | null;
    title: string;
    summary: string;
    metrics: ApyxAlertMetric[];
    detail?: string | null;
    includeMarketFooter?: boolean;
    recovery?: { title: string; summary: string; detail?: string | null; includeMarketFooter?: boolean };
    at: number;
    cooldownMs: number;
  }): void {
    const prev = ruleStates.get(params.ruleKey) ?? {
      ruleKey: params.ruleKey,
      armed: true,
      lastTriggeredAt: null,
      lastValue: null,
      meta: null,
      updatedAt: params.at,
    };

    if (!prev.armed) {
      if (params.rearm) {
        enqueueRetryState.delete(params.ruleKey);
        persistState({ ...prev, armed: true, lastValue: params.value, updatedAt: params.at });
        if (configRecord.config.notifyRecovery && params.recovery) {
          emitAlert({
            at: params.at,
            kind: params.kind,
            severity: 'recovery',
            title: params.recovery.title,
            summary: params.recovery.summary,
            metrics: [],
            detail: params.recovery.detail ?? null,
            includeMarketFooter: params.recovery.includeMarketFooter ?? false,
            value: params.value,
            threshold: params.threshold,
          });
        }
      }
      return;
    }

    if (!params.triggered) {
      enqueueRetryState.delete(params.ruleKey);
      return;
    }
    if (prev.lastTriggeredAt !== null && params.at - prev.lastTriggeredAt < params.cooldownMs) return;
    const retry = enqueueRetryState.get(params.ruleKey);
    if (retry && params.at < retry.nextRetryAt) return;

    emitAlert({
      at: params.at,
      kind: params.kind,
      severity: params.severity,
      title: params.title,
      summary: params.summary,
      metrics: params.metrics,
      detail: params.detail ?? null,
      includeMarketFooter: params.includeMarketFooter ?? false,
      value: params.value,
      threshold: params.threshold,
      stateCommit: {
        ruleKey: params.ruleKey,
        prev,
        value: params.value,
        cooldownMs: params.cooldownMs,
        at: params.at,
      },
    });
  }

  function pruneWindow(at: number): void {
    const cutoff = at - APYX_DUMP_WINDOW_MS;
    if (windowEntries.length === 0) return;
    const kept = windowEntries.filter(e => e.at >= cutoff);
    if (kept.length !== windowEntries.length) {
      windowEntries = kept;
      windowTxSet = new Set(kept.map(e => e.txHash));
    }
  }

  function windowStats(at: number): { soldApxUsd: number; boughtUsdc: number; txCount: number } {
    pruneWindow(at);
    let sold = 0;
    let bought = 0;
    for (const e of windowEntries) {
      sold += e.soldApxUsd;
      bought += e.boughtUsdc;
    }
    return { soldApxUsd: roundDigits(sold, 2), boughtUsdc: roundDigits(bought, 2), txCount: windowEntries.length };
  }

  function rearmKey(ruleKey: string, at: number): void {
    enqueueRetryState.delete(ruleKey);
    const prev = ruleStates.get(ruleKey);
    if (prev && !prev.armed) {
      persistState({ ...prev, armed: true, updatedAt: at });
    }
  }

  function rearmAllStateRules(at: number): void {
    enqueueRetryState.clear();
    for (const [key, state] of ruleStates.entries()) {
      if (key.startsWith('meta:')) continue;
      if (!state.armed) {
        persistState({ ...state, armed: true, updatedAt: at });
      }
    }
  }

  function formatDiscountRecovery(discount: number, rearmAt: number): string {
    return discount <= 0
      ? `已回归平价/溢价（当前 ${fmtSignedPct(-discount)}，恢复线 ≤ ${rearmAt}%）`
      : `折价已收窄至 ${discount.toFixed(2)}%（恢复线 ≤ ${rearmAt}%）`;
  }

  function buildPriceContext(snapshot: ApyxSnapshotView): string {
    const parts: string[] = [];
    if (snapshot.curves.apxUsdc.spotMidPrice !== null) {
      parts.push(`apxUSD ${fmtPrice(snapshot.curves.apxUsdc.spotMidPrice)}`);
    }
    if (snapshot.protocol.estimatedLiveCr !== null) {
      parts.push(`实时理论 CR ${fmtRatio(snapshot.protocol.estimatedLiveCr, 5)}（偏离 ${fmtSignedPct(snapshot.ratios.apxToEstimatedCrDiscountPct)}）`);
    }
    if (snapshot.protocol.cappedCr !== null) {
      parts.push(`官方 CR ${fmtRatio(snapshot.protocol.cappedCr, 5)}（偏离 ${fmtSignedPct(snapshot.ratios.apxToCrDiscountPct)}）`);
    }
    if (snapshot.curves.apxUsdc.quoteBalance !== null) {
      const share = snapshot.curves.apxUsdc.quoteSharePct !== null ? ` / 占比 ${snapshot.curves.apxUsdc.quoteSharePct.toFixed(1)}%` : '';
      parts.push(`Curve 池余 ${fmtAmount(snapshot.curves.apxUsdc.quoteBalance)} USDC${share}`);
    }
    return parts.join('｜');
  }

  return {
    isEnabled(): boolean {
      return configRecord.config.enabled;
    },

    needsSwapScan(): boolean {
      const cfg = configRecord.config;
      return cfg.enabled && (cfg.dumpTxApxUsd !== null || cfg.dump5mApxUsd !== null);
    },

    nextSwapScanRange(currentBlock: number, at: number): ApyxSwapScanRange | null {
      if (!this.needsSwapScan()) return null;
      if (!Number.isSafeInteger(currentBlock) || currentBlock <= 0) return null;
      if (swapCursor.lastBlock === null) {
        // 冷启动或首次启用：以当前区块建立基线，minScanBlock = currentBlock + 1，不补报历史砸盘
        swapCursor = { lastBlock: currentBlock, minScanBlock: currentBlock + 1, reportedTxs: swapCursor.reportedTxs };
        persistSwapCursor(at);
        swapScanOk = true;
        swapScanError = null;
        swapScanAt = at;
        swapScanTruncated = false;
        return null;
      }
      if (currentBlock < swapCursor.lastBlock) {
        // 轻微重组（<=10 块）同步回退游标，但不低于冷启动/重开基线 minScanBlock - 1；大幅落后视作异常 RPC 节点，跳过本轮
        if (swapCursor.lastBlock - currentBlock <= 10) {
          const minRetreat = swapCursor.minScanBlock !== null ? swapCursor.minScanBlock - 1 : currentBlock;
          const retreated = Math.max(minRetreat, currentBlock);
          if (retreated !== swapCursor.lastBlock) {
            swapCursor.lastBlock = retreated;
            persistSwapCursor(at);
          }
        }
        return null;
      }
      if (currentBlock === swapCursor.lastBlock) return null;
      // 保留 2 块回看重叠，覆盖备节点 1–2 块滞后与链顶 1 块重组；严格守住 floor 绝不穿透冷启动基线
      const floor = swapCursor.minScanBlock ?? (swapCursor.lastBlock + 1);
      if (currentBlock < floor) return null;
      const fromBlock = Math.max(floor, swapCursor.lastBlock - CURVE_LOG_OVERLAP_BLOCKS + 1);
      return { fromBlock, toBlock: currentBlock, epoch: swapScanEpoch };
    },

    beginPollBatch(): void {
      explicitBatch = true;
      pendingBatch = [];
      inFlightDumpTxs.clear();
    },

    flushPollBatch(snapshot: ApyxSnapshotView, at: number): void {
      explicitBatch = false;
      flushPending(snapshot, at);
    },

    recordSwapScanResult(result: CurveSwapScanResult, snapshot: ApyxSnapshotView, at: number, epoch = swapScanEpoch): void {
      // L089：若请求在途期间配置已关闭或重置砸盘扫描，丢弃陈旧响应，防止覆盖基线或倒灌旧告警
      if (epoch !== swapScanEpoch || !this.needsSwapScan()) return;
      swapScanOk = true;
      swapScanError = null;
      swapScanAt = at;
      swapScanTruncated = result.truncated;

      const cfg = configRecord.config;
      const headBlock = snapshot.blockNumber ?? result.scannedToBlock;
      const headTime = snapshot.blockTimestamp ?? at;

      const aggregated = aggregateCurveDumpsByTx(result.events);
      const largeTxs: AggregatedApxDumpTx[] = [];

      for (const tx of aggregated) {
        const blocksAgo = Math.max(0, headBlock - tx.blockNumber);
        const estAt = Math.min(at, headTime - blocksAgo * ETH_BLOCK_MS);
        if (!windowTxSet.has(tx.txHash) && estAt >= at - APYX_DUMP_WINDOW_MS) {
          windowEntries.push({
            txHash: tx.txHash,
            at: estAt,
            soldApxUsd: tx.soldApxUsd,
            boughtUsdc: tx.boughtUsdc,
          });
          windowTxSet.add(tx.txHash);
        }
        if (
          cfg.enabled
          && cfg.dumpTxApxUsd !== null
          && tx.soldApxUsd >= cfg.dumpTxApxUsd
          && !reportedTxSet.has(tx.txHash)
        ) {
          const pending = pendingDumpAlerts.get(tx.txHash);
          if (!pending || (at > pending.lastAttemptAt && at >= pending.nextRetryAt)) {
            largeTxs.push(tx);
          }
        }
      }

      // 推进区块游标；单笔砸盘 txHash 仅在 Card 2.0 入队未失败时通过 onSettled 提交去重集合（防短暂故障永久丢告警）
      swapCursor.lastBlock = result.scannedToBlock;
      persistSwapCursor(at);

      if (!cfg.enabled) return;

      const ownBatch = !explicitBatch;
      try {
        // 0. 扫描跨度超 120 块上限发生截断丢块时发出运维告警，禁止静默漏报旧区块砸盘
        if (result.truncated) {
          const dropped = typeof result.droppedBlocks === 'number' && result.droppedBlocks > 0
            ? result.droppedBlocks
            : (typeof result.requestedFromBlock === 'number' && result.requestedFromBlock < result.scannedFromBlock
              ? result.scannedFromBlock - result.requestedFromBlock
              : null);
          const dropDetail = dropped !== null
            ? `已跳过 ${dropped} 个旧区块（#${result.requestedFromBlock ?? (result.scannedFromBlock - dropped)}..#${result.scannedFromBlock - 1}）`
            : `已截断至最近区块 #${result.scannedFromBlock}..#${result.scannedToBlock}`;
          log(`apyx-alerts: Curve 砸盘扫描发生区块截断（${dropDetail}），期间可能遗漏链上砸盘事件`);
          evaluateStateRule({
            ruleKey: 'swap_scan_gap',
            kind: 'source_stale',
            severity: 'warning',
            triggered: true,
            rearm: false,
            value: dropped,
            threshold: 120,
            cooldownMs: cfg.cooldownMinutes * 60_000,
            at,
            title: '砸盘扫描跨度截断',
            summary: `Curve 日志扫描超 120 块上限，${dropDetail}，期间可能遗漏链上大额砸盘`,
            metrics: [
              { label: '跳过区块', value: dropped !== null ? `${dropped} 块` : '已截断', color: 'orange' },
              { label: '单轮上限', value: '120 块' },
            ],
            detail: `${dropDetail}，请核查 RPC 可用性与轮询延迟`,
          });
        } else {
          rearmKey('swap_scan_gap', at);
        }

        // 1. 单笔大额砸盘（按 txHash 持久去重；仅 delivered !== 'failed' 才提交 reportedTxSet，失败入有界重试队列）
        if (cfg.dumpTxApxUsd !== null && largeTxs.length > 0) {
          emitLargeDumpBatch(largeTxs, snapshot, cfg.dumpTxApxUsd, cfg.cooldownMinutes * 60_000, at);
        }

        // 2. 5 分钟累计砸盘（滑动窗口 + 冷却 + 降回半阈以下静默重武装）
        if (cfg.dump5mApxUsd !== null) {
          const stats = windowStats(at);
          const avgPx = stats.soldApxUsd > 0 ? roundDigits(stats.boughtUsdc / stats.soldApxUsd, 5) : null;
          const sev: ApyxAlertSeverity = stats.soldApxUsd >= cfg.dump5mApxUsd * 1.5 ? 'critical' : 'warning';
          evaluateStateRule({
            ruleKey: 'apx_dump_window',
            kind: 'apx_dump_window',
            severity: sev,
            triggered: stats.soldApxUsd >= cfg.dump5mApxUsd,
            rearm: stats.soldApxUsd <= cfg.dump5mApxUsd * 0.5,
            value: stats.soldApxUsd,
            threshold: cfg.dump5mApxUsd,
            cooldownMs: cfg.cooldownMinutes * 60_000,
            at,
            title: '5 分钟累计大额砸盘',
            summary: `近 5 分钟累计卖出 ${fmtAmount(stats.soldApxUsd)} apxUSD（${stats.txCount} 笔，换得 ${fmtAmount(stats.boughtUsdc)} USDC，均价 ${fmtPrice(avgPx)}，阈值 ${fmtAmount(cfg.dump5mApxUsd)}）`,
            metrics: [
              {
                label: '5 分钟累计卖出',
                value: `${fmtAmount(stats.soldApxUsd)} apxUSD`,
                color: sev === 'critical' ? 'red' : 'orange',
                sub: `${stats.txCount} 笔 · 阈值 ${fmtAmount(cfg.dump5mApxUsd)}`,
              },
              {
                label: '成交均价',
                value: fmtPrice(avgPx),
                sub: `换得 ${fmtAmount(stats.boughtUsdc)} USDC`,
              },
            ],
            detail: 'Curve apxUSD / USDC 主池',
            includeMarketFooter: true,
          });
        }
      } finally {
        if (ownBatch) flushPending(snapshot, at);
      }
    },

    recordSwapScanFailure(error: string, at: number, epoch = swapScanEpoch): void {
      if (epoch !== swapScanEpoch || !this.needsSwapScan()) return;
      swapScanOk = false;
      swapScanError = error.slice(0, 160);
      swapScanAt = at;
    },

    evaluateSnapshot(snapshot: ApyxSnapshotView, at: number): void {
      const cfg = configRecord.config;
      const rpcFresh = snapshot.sources.rpc.ok && !snapshot.stale;

      // 无论总开关是否开启，有新鲜官方 CR / 金库净值 / 供应量时始终维护基线，防止开关重开瞬间误报或失忆
      const crVal = snapshot.protocol.cappedCr;
      const crRoundId = snapshot.protocol.cappedCrRoundId;
      let crRoundChanged: { prev: LastCrRoundMeta; curr: LastCrRoundMeta } | null = null;
      if (rpcFresh && crVal !== null && crVal > 0 && crRoundId) {
        const currMeta: LastCrRoundMeta = { roundId: crRoundId, cr: crVal, updatedAt: snapshot.protocol.cappedCrUpdatedAt };
        if (!lastCrRound) {
          persistLastCrRound(currMeta, at);
        } else if (lastCrRound.roundId !== crRoundId) {
          let isNewer = true;
          try {
            isNewer = BigInt(crRoundId) > BigInt(lastCrRound.roundId);
          } catch {
            isNewer = true;
          }
          if (isNewer) {
            crRoundChanged = { prev: lastCrRound, curr: currMeta };
            // 仅在告警停用或未启用单轮骤降规则时立即推进基线；启用骤降规则时须在 Card 2.0 投递未失败后再提交 lastCrRound
            if (!cfg.enabled || cfg.crRoundDropPct === null) {
              enqueueRetryState.delete('cr_round_drop');
              persistLastCrRound(currMeta, at);
            }
          }
        }
      }

      const vaultRate = snapshot.protocol.apyVaultRate;
      const rawSnapPeak = snapshot.protocol.apyVaultRatePeak;
      const hasManagedPeak = rawSnapPeak !== undefined;
      const snapPeak = typeof rawSnapPeak === 'number'
        && Number.isFinite(rawSnapPeak)
        && rawSnapPeak > 0
        && rawSnapPeak <= MAX_SANE_VAULT_RATE
        ? rawSnapPeak
        : null;
      if (snapPeak !== null) {
        // 优先采信 feed.ts 经异常跳变与连续确认守卫后的峰值，避免单次脏读覆盖持久化峰值基线
        if (vaultRatePeakMeta === null || snapPeak > (vaultRatePeakMeta.peak ?? 0)) {
          persistVaultRatePeak({
            peak: snapPeak,
            observedAt: at,
            ...(vaultRatePeakMeta?.resetAt ? { resetAt: vaultRatePeakMeta.resetAt } : {}),
          }, at);
        }
      } else if (
        !hasManagedPeak
        && rpcFresh
        && vaultRate !== null
        && Number.isFinite(vaultRate)
        && vaultRate > 0
        && vaultRate <= MAX_SANE_VAULT_RATE
      ) {
        const candidatePeak = Math.max(vaultRatePeakMeta?.peak ?? 0, vaultRate);
        if (candidatePeak > (vaultRatePeakMeta?.peak ?? 0)) {
          persistVaultRatePeak({
            peak: candidatePeak,
            observedAt: at,
            ...(vaultRatePeakMeta?.resetAt ? { resetAt: vaultRatePeakMeta.resetAt } : {}),
          }, at);
        }
      }

      const apxSupply = snapshot.protocol.apxTotalSupply;
      const snapSupplyBaseline = typeof snapshot.protocol.apxSupplyBaseline === 'number'
        && Number.isFinite(snapshot.protocol.apxSupplyBaseline)
        && snapshot.protocol.apxSupplyBaseline > 0
        ? snapshot.protocol.apxSupplyBaseline
        : null;
      const snapSupplyBaselineAt = typeof snapshot.protocol.apxSupplyBaselineAt === 'number'
        && Number.isFinite(snapshot.protocol.apxSupplyBaselineAt)
        && snapshot.protocol.apxSupplyBaselineAt > 0
        ? snapshot.protocol.apxSupplyBaselineAt
        : null;
      if (rpcFresh && apxSupply !== null && Number.isFinite(apxSupply) && apxSupply > 0) {
        if (!apxSupplyBaselineMeta) {
          persistApxSupplyBaseline(
            snapSupplyBaseline !== null && snapSupplyBaselineAt !== null
              ? { supply: snapSupplyBaseline, at: snapSupplyBaselineAt }
              : { supply: apxSupply, at },
            at,
          );
        } else if (
          snapSupplyBaseline !== null
          && snapSupplyBaselineAt !== null
          && snapSupplyBaselineAt > apxSupplyBaselineMeta.at
          && snapSupplyBaselineAt - apxSupplyBaselineMeta.at >= 3_600_000
        ) {
          // 同步 feed.ts 24h 滚动基线落盘（按小时节流写库），确保连续运行 >24h 重启后不退回过期首日基线
          persistApxSupplyBaseline({ supply: snapSupplyBaseline, at: snapSupplyBaselineAt }, at);
        } else if (
          snapSupplyBaseline === null
          && at - apxSupplyBaselineMeta.at >= APX_SUPPLY_BASELINE_WINDOW_MS
        ) {
          const pct = ((apxSupply - apxSupplyBaselineMeta.supply) / apxSupplyBaselineMeta.supply) * 100;
          if (pct < (cfg.apxSupplySpikePct ?? DEFAULT_APYX_ALERT_CONFIG.apxSupplySpikePct ?? 10)) {
            persistApxSupplyBaseline({ supply: apxSupply, at }, at);
          }
        }
      }

      if (!cfg.enabled) {
        strcFundingStreak = null;
        return;
      }

      const ownBatch = !explicitBatch;
      try {
        const cooldownMs = cfg.cooldownMinutes * 60_000;
        const h = cfg.hysteresisPct;

        // 补发上次入队失败的待重试单笔大额砸盘告警（仅 delivered !== 'failed' 才提交去重集合；排除本批次已在途的 tx）
        if (cfg.dumpTxApxUsd !== null && pendingDumpAlerts.size > 0) {
          const dueDumps: AggregatedApxDumpTx[] = [];
          for (const [txHash, entry] of pendingDumpAlerts.entries()) {
            if (
              reportedTxSet.has(txHash)
              || at - entry.firstSeenAt > PENDING_DUMP_ALERT_TTL_MS
              || entry.tx.soldApxUsd < cfg.dumpTxApxUsd
            ) {
              pendingDumpAlerts.delete(txHash);
              continue;
            }
            if (!inFlightDumpTxs.has(txHash) && at > entry.lastAttemptAt && at >= entry.nextRetryAt) {
              dueDumps.push(entry.tx);
            }
          }
          if (dueDumps.length > 0) {
            emitLargeDumpBatch(dueDumps, snapshot, cfg.dumpTxApxUsd, cooldownMs, at);
          }
        }

        // 无新块时也裁剪 5 分钟砸盘窗口并允许滑出后重武装
        if (cfg.dump5mApxUsd !== null) {
          const stats = windowStats(at);
          if (stats.soldApxUsd <= cfg.dump5mApxUsd * 0.5) {
            rearmKey('apx_dump_window', at);
          }
        }

        // 11. 主网 ETH RPC 数据源持续异常或过期 >= 5 分钟
        if (cfg.sourceStaleEnabled) {
          const staleMin = Math.round(APYX_SOURCE_STALE_ALERT_MS / 60_000);
          if (!rpcFresh) {
            if (rpcProblemSince === null) rpcProblemSince = at;
            const outageMs = at - rpcProblemSince;
            const outageMin = (outageMs / 60_000).toFixed(1);
            const reason = snapshot.sources.rpc.error ?? '快照过期';
            evaluateStateRule({
              ruleKey: 'source_stale',
              kind: 'source_stale',
              severity: 'warning',
              triggered: outageMs >= APYX_SOURCE_STALE_ALERT_MS,
              rearm: false,
              value: roundDigits(outageMs / 60_000, 1),
              threshold: staleMin,
              cooldownMs,
              at,
              title: 'ETH RPC 异常',
              summary: `主网链上采集连续异常 ${outageMin} 分钟（${reason}），脱锚与砸盘检测暂停`,
              metrics: [
                { label: '持续异常', value: `${outageMin} 分钟`, color: 'orange', sub: `阈值 ≥ ${staleMin} 分钟` },
                { label: '影响范围', value: '链上检测暂停' },
              ],
              detail: `原因：${reason}`,
            });
          } else {
            rpcProblemSince = null;
            evaluateStateRule({
              ruleKey: 'source_stale',
              kind: 'source_stale',
              severity: 'info',
              triggered: false,
              rearm: true,
              value: 0,
              threshold: staleMin,
              cooldownMs,
              at,
              title: '',
              summary: '',
              metrics: [],
              recovery: {
                title: 'ETH RPC 已恢复',
                summary: `主网链上采集恢复正常（区块 #${snapshot.blockNumber ?? '--'}）`,
              },
            });
          }
        } else {
          rpcProblemSince = null;
        }

        const strcFresh = snapshot.sources.strc.ok && snapshot.strc.markPrice !== null;
        const morphoFresh = snapshot.sources.morpho.ok && snapshot.morpho.markets.length > 0;

        // 12. P2 前兆告警(1)：STRC / Morpho 子数据源持续异常或断源 >= 5 分钟（独立于主 RPC 评估）
        if (cfg.subSourceStaleEnabled) {
          const staleMin = Math.round(APYX_SOURCE_STALE_ALERT_MS / 60_000);
          if (!strcFresh) {
            if (strcProblemSince === null) strcProblemSince = at;
            const outageMs = at - strcProblemSince;
            const outageMin = (outageMs / 60_000).toFixed(1);
            const reason = snapshot.sources.strc.error ?? '无有效报价';
            const sev: ApyxAlertSeverity = outageMs >= APYX_SOURCE_STALE_ALERT_MS * 3 ? 'critical' : 'warning';
            evaluateStateRule({
              ruleKey: 'sub_source_stale:strc',
              kind: 'sub_source_stale',
              severity: sev,
              triggered: outageMs >= APYX_SOURCE_STALE_ALERT_MS,
              rearm: false,
              value: roundDigits(outageMs / 60_000, 1),
              threshold: staleMin,
              cooldownMs,
              at,
              title: 'STRC 永续断源',
              summary: `STRC 永续行情连续断源 ${outageMin} 分钟（${reason}），实时理论 CR 暂停`,
              metrics: [
                { label: '持续断源', value: `${outageMin} 分钟`, color: sev === 'critical' ? 'red' : 'orange', sub: `阈值 ≥ ${staleMin} 分钟` },
                { label: '影响范围', value: '实时 CR 折算暂停' },
              ],
              detail: `原因：${reason}`,
            });
          } else {
            strcProblemSince = null;
            evaluateStateRule({
              ruleKey: 'sub_source_stale:strc',
              kind: 'sub_source_stale',
              severity: 'info',
              triggered: false,
              rearm: true,
              value: 0,
              threshold: staleMin,
              cooldownMs,
              at,
              title: '',
              summary: '',
              metrics: [],
              recovery: {
                title: 'STRC 永续源已恢复',
                summary: `STRC 行情恢复正常（${snapshot.strc.primaryVenue ?? snapshot.strc.source} · ${fmtPrice(snapshot.strc.markPrice, 2)}）`,
              },
            });
          }

          if (!morphoFresh) {
            if (morphoProblemSince === null) morphoProblemSince = at;
            const outageMs = at - morphoProblemSince;
            const outageMin = (outageMs / 60_000).toFixed(1);
            const reason = snapshot.sources.morpho.error ?? '无可用市场';
            const sev: ApyxAlertSeverity = outageMs >= APYX_SOURCE_STALE_ALERT_MS * 3 ? 'critical' : 'warning';
            evaluateStateRule({
              ruleKey: 'sub_source_stale:morpho',
              kind: 'sub_source_stale',
              severity: sev,
              triggered: outageMs >= APYX_SOURCE_STALE_ALERT_MS,
              rearm: false,
              value: roundDigits(outageMs / 60_000, 1),
              threshold: staleMin,
              cooldownMs,
              at,
              title: 'Morpho 数据断源',
              summary: `Morpho 市场数据连续断源 ${outageMin} 分钟（${reason}）`,
              metrics: [
                { label: '持续断源', value: `${outageMin} 分钟`, color: sev === 'critical' ? 'red' : 'orange', sub: `阈值 ≥ ${staleMin} 分钟` },
                { label: '影响范围', value: '借贷池监控暂停' },
              ],
              detail: `原因：${reason}，请检查主网 RPC 与 Morpho 采集`,
            });
          } else {
            morphoProblemSince = null;
            evaluateStateRule({
              ruleKey: 'sub_source_stale:morpho',
              kind: 'sub_source_stale',
              severity: 'info',
              triggered: false,
              rearm: true,
              value: 0,
              threshold: staleMin,
              cooldownMs,
              at,
              title: '',
              summary: '',
              metrics: [],
              recovery: {
                title: 'Morpho 数据源已恢复',
                summary: `Morpho 市场数据恢复正常（当前 ${snapshot.morpho.markets.length} 池，${snapshot.sources.morpho.detail ?? '正常'}）`,
              },
            });
          }
        } else {
          strcProblemSince = null;
          morphoProblemSince = null;
        }

        // 13. P2 前兆告警(4)：STRC 永续极端负资金费率（独立于主 ETH RPC，仅要求 STRC 源新鲜；
        // 武装态需连续 2 个不同时间戳的新鲜样本才触发，过滤整点结算瞬时毛刺；已触发态保持即时恢复）
        if (
          cfg.strcNegFundingMaxPct !== null
          && strcFresh
          && snapshot.strc.fundingAnnualized !== null
          && Number.isFinite(snapshot.strc.fundingAnnualized)
        ) {
          const negFundingPct = roundDigits(-snapshot.strc.fundingAnnualized * 100, 2);
          const rearmAt = Math.max(0, roundDigits(cfg.strcNegFundingMaxPct - h, 2));
          const sev: ApyxAlertSeverity = negFundingPct >= Math.max(cfg.strcNegFundingMaxPct * 1.5, 80) ? 'critical' : 'warning';
          const venue = snapshot.strc.primaryVenue ?? snapshot.strc.source;
          const breach = negFundingPct >= cfg.strcNegFundingMaxPct;
          const rearm = negFundingPct <= rearmAt && negFundingPct < cfg.strcNegFundingMaxPct;
          const prevStrcRule = ruleStates.get('strc_funding_extreme');
          const isArmed = prevStrcRule ? prevStrcRule.armed : true;
          let confirmedTrigger = false;
          if (!isArmed) {
            if (rearm) strcFundingStreak = null;
            confirmedTrigger = breach;
          } else if (breach) {
            const primaryVenueRow = snapshot.strc.venues.find(v => v.venue === snapshot.strc.primaryVenue) ?? snapshot.strc.venues[0];
            const sampleAt = primaryVenueRow?.fundingUpdatedAt ?? primaryVenueRow?.updatedAt ?? snapshot.sources.strc.at ?? at;
            const maxGapMs = Math.max(snapshot.staleAfterMs, 10 * 60_000);
            if (!strcFundingStreak || sampleAt < strcFundingStreak.lastSampleAt || sampleAt - strcFundingStreak.lastSampleAt > maxGapMs) {
              strcFundingStreak = { count: 1, lastSampleAt: sampleAt };
            } else if (sampleAt > strcFundingStreak.lastSampleAt) {
              strcFundingStreak = { count: strcFundingStreak.count + 1, lastSampleAt: sampleAt };
            }
            confirmedTrigger = strcFundingStreak.count >= 2;
          } else {
            strcFundingStreak = null;
          }
          evaluateStateRule({
            ruleKey: 'strc_funding_extreme',
            kind: 'strc_funding_extreme',
            severity: sev,
            triggered: confirmedTrigger,
            rearm,
            value: negFundingPct,
            threshold: cfg.strcNegFundingMaxPct,
            cooldownMs,
            at,
            title: 'STRC 极端负资金费',
            summary: `STRC 永续年化资金费率降至 ${(-negFundingPct).toFixed(2)}%（空头付费 ≥ ${cfg.strcNegFundingMaxPct}%，${venue} ${fmtPrice(snapshot.strc.markPrice, 2)}）`,
            metrics: [
              {
                label: '年化资金费',
                value: `${(-negFundingPct).toFixed(2)}%`,
                color: sev === 'critical' ? 'red' : 'orange',
                sub: `空头付费 ≥ ${cfg.strcNegFundingMaxPct}%`,
              },
              {
                label: 'STRC 标记价',
                value: fmtPrice(snapshot.strc.markPrice, 2),
                sub: `主场所 ${venue}`,
              },
            ],
            detail: '请评估对冲持仓 Carry 损耗',
            recovery: {
              title: 'STRC 资金费率已恢复',
              summary: `STRC 永续年化资金费率已缓和至 ${fmtSignedPct(snapshot.strc.fundingAnnualized * 100)}`,
              detail: `恢复线负费 ≤ ${rearmAt}%`,
            },
          });
        } else {
          strcFundingStreak = null;
        }

        // 后续链上与价差规则均要求 ETH RPC 快照新鲜，严防过期缓存误报（D2/L049）
        if (!rpcFresh) return;

        const apxPoolVerified = snapshot.curves.apxUsdc.coinsVerified;
        const apyPoolVerified = snapshot.curves.apyApx.coinsVerified;

        // 3 & 4. apxUSD 偏离全天候实时理论 CR（折价 / 溢价双独立阈值）
        const liveDiff = snapshot.ratios.apxToEstimatedCrDiscountPct;
        if (apxPoolVerified && strcFresh && liveDiff !== null && snapshot.protocol.estimatedLiveCr !== null) {
          const capHint = snapshot.protocol.cappedCrAtCap ? '注：官方 CR 处于 1.00 封顶，理论折算偏保守' : null;
          if (cfg.liveCrDiscountPct !== null) {
            const discount = roundDigits(-liveDiff, 2);
            const rearmAt = Math.max(0, roundDigits(cfg.liveCrDiscountPct - h, 2));
            const sev: ApyxAlertSeverity = discount >= cfg.liveCrDiscountPct * 1.5 ? 'critical' : 'warning';
            evaluateStateRule({
              ruleKey: 'live_cr_discount',
              kind: 'live_cr_discount',
              severity: sev,
              triggered: discount >= cfg.liveCrDiscountPct,
              rearm: discount <= rearmAt && discount < cfg.liveCrDiscountPct,
              value: discount,
              threshold: cfg.liveCrDiscountPct,
              cooldownMs,
              at,
              title: '低于实时 CR 超阈',
              summary: `apxUSD 相对实时理论 CR 折价 ${discount.toFixed(2)}%（阈值 ≥ ${cfg.liveCrDiscountPct}%），STRC ${fmtPrice(snapshot.strc.markPrice, 2)}`,
              metrics: [
                {
                  label: '相对实时 CR',
                  value: `-${discount.toFixed(2)}%`,
                  color: sev === 'critical' ? 'red' : 'orange',
                  sub: `阈值 ≥ ${cfg.liveCrDiscountPct}%`,
                },
                {
                  label: 'STRC 永续',
                  value: fmtPrice(snapshot.strc.markPrice, 2),
                  sub: `较 CR 更新 ${fmtSignedPct(snapshot.protocol.strcVsRefPct)}`,
                },
              ],
              detail: capHint,
              includeMarketFooter: true,
              recovery: {
                title: '实时 CR 折价已恢复',
                summary: `apxUSD 相对实时理论 CR ${formatDiscountRecovery(discount, rearmAt)}`,
              },
            });
          }

          if (cfg.liveCrPremiumPct !== null) {
            const premium = roundDigits(liveDiff, 2);
            const rearmAt = Math.max(0, roundDigits(cfg.liveCrPremiumPct - h, 2));
            evaluateStateRule({
              ruleKey: 'live_cr_premium',
              kind: 'live_cr_premium',
              severity: 'info',
              triggered: premium >= cfg.liveCrPremiumPct,
              rearm: premium <= rearmAt && premium < cfg.liveCrPremiumPct,
              value: premium,
              threshold: cfg.liveCrPremiumPct,
              cooldownMs,
              at,
              title: '高于实时 CR 超阈',
              summary: `apxUSD 相对实时理论 CR 溢价 +${premium.toFixed(2)}%（阈值 ≥ +${cfg.liveCrPremiumPct}%），STRC ${fmtPrice(snapshot.strc.markPrice, 2)}`,
              metrics: [
                {
                  label: '相对实时 CR',
                  value: `+${premium.toFixed(2)}%`,
                  color: 'blue',
                  sub: `阈值 ≥ +${cfg.liveCrPremiumPct}%`,
                },
                {
                  label: 'STRC 永续',
                  value: fmtPrice(snapshot.strc.markPrice, 2),
                  sub: `较 CR 更新 ${fmtSignedPct(snapshot.protocol.strcVsRefPct)}`,
                },
              ],
              detail: capHint,
              includeMarketFooter: true,
              recovery: {
                title: '实时 CR 溢价已恢复',
                summary: `apxUSD 相对实时理论 CR 溢价已回落至 ${fmtSignedPct(liveDiff)}`,
                detail: `恢复线 ≤ +${rearmAt}%`,
              },
            });
          }
        }

        // 5. apxUSD 相对官方 Capped CR 脱锚折价（不依赖 STRC，STRC 不可用时仍保底）
        const cappedDiff = snapshot.ratios.apxToCrDiscountPct;
        if (apxPoolVerified && cfg.cappedCrDiscountPct !== null && cappedDiff !== null) {
          const discount = roundDigits(-cappedDiff, 2);
          const rearmAt = Math.max(0, roundDigits(cfg.cappedCrDiscountPct - h, 2));
          const sev: ApyxAlertSeverity = discount >= Math.max(cfg.cappedCrDiscountPct * 1.3, 8) ? 'critical' : 'warning';
          evaluateStateRule({
            ruleKey: 'capped_cr_discount',
            kind: 'capped_cr_discount',
            severity: sev,
            triggered: discount >= cfg.cappedCrDiscountPct,
            rearm: discount <= rearmAt && discount < cfg.cappedCrDiscountPct,
            value: discount,
            threshold: cfg.cappedCrDiscountPct,
            cooldownMs,
            at,
            title: '相对官方 CR 脱锚',
            summary: `apxUSD / 官方 CR = ${fmtRatio(snapshot.ratios.apxToCr)}（折价 ${discount.toFixed(2)}%，阈值 ≥ ${cfg.cappedCrDiscountPct}%）`,
            metrics: [
              {
                label: '相对官方 CR',
                value: `-${discount.toFixed(2)}%`,
                color: sev === 'critical' ? 'red' : 'orange',
                sub: `阈值 ≥ ${cfg.cappedCrDiscountPct}%`,
              },
              {
                label: 'apxUSD / CR',
                value: fmtRatio(snapshot.ratios.apxToCr),
              },
            ],
            includeMarketFooter: true,
            recovery: {
              title: '官方 CR 折价已恢复',
              summary: `apxUSD 相对官方 CR ${formatDiscountRecovery(discount, rearmAt)}`,
            },
          });
        }

        // 6. 官方 Capped CR 跌破下限（注意封顶于 1.00，重武装线最高 0.9999 防永久锁死）
        if (cfg.cappedCrFloor !== null && crVal !== null) {
          const rearmCr = Math.min(0.9999, roundDigits(cfg.cappedCrFloor + h / 100, 5));
          evaluateStateRule({
            ruleKey: 'cr_floor',
            kind: 'cr_floor',
            severity: 'critical',
            triggered: crVal <= cfg.cappedCrFloor,
            rearm: crVal >= rearmCr && crVal > cfg.cappedCrFloor,
            value: crVal,
            threshold: cfg.cappedCrFloor,
            cooldownMs,
            at,
            title: '官方 CR 跌破下限',
            summary: `Chainlink Capped CR 降至 ${fmtRatio(crVal, 6)}（≤ 下限 ${fmtRatio(cfg.cappedCrFloor, 4)}）`,
            metrics: [
              {
                label: '官方 Capped CR',
                value: fmtRatio(crVal, 6),
                color: 'red',
                sub: `下限 ≤ ${fmtRatio(cfg.cappedCrFloor, 4)}`,
              },
              {
                label: 'apxUSD 现货',
                value: fmtPrice(snapshot.curves.apxUsdc.spotMidPrice),
              },
            ],
            includeMarketFooter: true,
            recovery: {
              title: '官方 CR 已回升',
              summary: `Chainlink Capped CR 已回升至 ${fmtRatio(crVal, 6)}`,
              detail: `恢复线 ≥ ${fmtRatio(rearmCr, 4)}`,
            },
          });
        }

        // 7. 官方 Capped CR 单轮骤降（仅比对连续新轮次；仅在投递未失败时才提交 lastCrRound，失败按有界退避重发）
        if (cfg.crRoundDropPct !== null && crRoundChanged) {
          const { prev, curr } = crRoundChanged;
          const gapOk = prev.updatedAt === null || curr.updatedAt === null || curr.updatedAt - prev.updatedAt <= 7 * 86_400_000;
          const dropPct = gapOk && prev.cr > 0 ? roundDigits(((prev.cr - curr.cr) / prev.cr) * 100, 2) : null;
          if (dropPct !== null && dropPct >= cfg.crRoundDropPct) {
            const retry = enqueueRetryState.get('cr_round_drop');
            if (!retry || at >= retry.nextRetryAt) {
              const sev: ApyxAlertSeverity = dropPct >= cfg.crRoundDropPct * 2 ? 'critical' : 'warning';
              emitAlert({
                at,
                kind: 'cr_round_drop',
                severity: sev,
                value: dropPct,
                threshold: cfg.crRoundDropPct,
                title: '官方 CR 单轮骤降',
                summary: `Chainlink Capped CR 由 ${fmtRatio(prev.cr, 6)} 降至 ${fmtRatio(curr.cr, 6)}（单轮跌 ${dropPct.toFixed(2)}%，阈值 ≥ ${cfg.crRoundDropPct}%）`,
                metrics: [
                  {
                    label: '单轮跌幅',
                    value: `-${dropPct.toFixed(2)}%`,
                    color: sev === 'critical' ? 'red' : 'orange',
                    sub: `阈值 ≥ ${cfg.crRoundDropPct}%`,
                  },
                  {
                    label: 'CR 变动',
                    value: `${fmtRatio(prev.cr, 5)} → ${fmtRatio(curr.cr, 5)}`,
                  },
                ],
                includeMarketFooter: true,
                onSettled: delivered => {
                  if (delivered !== 'failed') {
                    enqueueRetryState.delete('cr_round_drop');
                    persistLastCrRound(curr, at);
                  } else {
                    const prevRetry = enqueueRetryState.get('cr_round_drop');
                    const attempts = (prevRetry?.attempts ?? 0) + 1;
                    const rawBackoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
                    const backoffMs = Math.min(rawBackoff, cooldownMs);
                    enqueueRetryState.set('cr_round_drop', { attempts, nextRetryAt: at + backoffMs });
                    log(`apyx-alerts: 官方 CR 单轮骤降告警推送入队失败（第 ${attempts} 次），暂不推进 lastCrRound 基线（下次重试延迟 ${Math.round(backoffMs / 1_000)}s）`);
                  }
                },
              });
            }
          } else {
            enqueueRetryState.delete('cr_round_drop');
            persistLastCrRound(curr, at);
          }
        }

        // 8. apyUSD 相对 ERC-4626 金库净值折价
        const apyVaultDiff = snapshot.ratios.apyToVaultDiscountPct;
        if (apyPoolVerified && cfg.apyVaultDiscountPct !== null && apyVaultDiff !== null) {
          const discount = roundDigits(-apyVaultDiff, 2);
          const rearmAt = Math.max(0, roundDigits(cfg.apyVaultDiscountPct - h, 2));
          const sev: ApyxAlertSeverity = discount >= cfg.apyVaultDiscountPct * 1.5 ? 'critical' : 'warning';
          evaluateStateRule({
            ruleKey: 'apy_vault_discount',
            kind: 'apy_vault_discount',
            severity: sev,
            triggered: discount >= cfg.apyVaultDiscountPct,
            rearm: discount <= rearmAt && discount < cfg.apyVaultDiscountPct,
            value: discount,
            threshold: cfg.apyVaultDiscountPct,
            cooldownMs,
            at,
            title: 'apyUSD 金库折价超阈',
            summary: `apyUSD / 金库净值 = ${fmtRatio(snapshot.ratios.apyToVault)}（折价 ${discount.toFixed(2)}%，Curve ${fmtRatio(snapshot.curves.apyApx.spotMidPrice)} vs 净值 ${fmtRatio(snapshot.protocol.apyVaultRate)}）`,
            metrics: [
              {
                label: '相对金库净值',
                value: `-${discount.toFixed(2)}%`,
                color: sev === 'critical' ? 'red' : 'orange',
                sub: `阈值 ≥ ${cfg.apyVaultDiscountPct}%`,
              },
              {
                label: 'Curve / 净值',
                value: `${fmtRatio(snapshot.curves.apyApx.spotMidPrice)} / ${fmtRatio(snapshot.protocol.apyVaultRate)}`,
                sub: `相对官方 NAV ${fmtSignedPct(snapshot.ratios.apyToOfficialNavDiscountPct)}`,
              },
            ],
            recovery: {
              title: 'apyUSD 金库折价已恢复',
              summary: `apyUSD 相对金库净值${formatDiscountRecovery(discount, rearmAt)}`,
            },
          });
        }

        // 9. Curve apxUSD/USDC 池 USDC 占比过低（池子失衡 / 流动性枯竭）
        const usdcShare = snapshot.curves.apxUsdc.quoteSharePct;
        if (apxPoolVerified && cfg.curveUsdcShareMinPct !== null && usdcShare !== null) {
          const rearmShare = Math.min(99, roundDigits(cfg.curveUsdcShareMinPct + h, 2));
          const sev: ApyxAlertSeverity = usdcShare <= Math.min(cfg.curveUsdcShareMinPct * 0.6, 10) ? 'critical' : 'warning';
          evaluateStateRule({
            ruleKey: 'curve_usdc_low',
            kind: 'curve_usdc_low',
            severity: sev,
            triggered: usdcShare <= cfg.curveUsdcShareMinPct,
            rearm: usdcShare >= rearmShare && usdcShare > cfg.curveUsdcShareMinPct,
            value: usdcShare,
            threshold: cfg.curveUsdcShareMinPct,
            cooldownMs,
            at,
            title: 'Curve 池 USDC 失衡',
            summary: `Curve apxUSD/USDC 池 USDC 占比降至 ${usdcShare.toFixed(2)}%（≤ ${cfg.curveUsdcShareMinPct}%），余 ${fmtAmount(snapshot.curves.apxUsdc.quoteBalance)} USDC / ${fmtAmount(snapshot.curves.apxUsdc.baseBalance)} apxUSD`,
            metrics: [
              {
                label: 'USDC 占比',
                value: `${usdcShare.toFixed(2)}%`,
                color: sev === 'critical' ? 'red' : 'orange',
                sub: `阈值 ≤ ${cfg.curveUsdcShareMinPct}%`,
              },
              {
                label: '池内余量',
                value: `${fmtAmount(snapshot.curves.apxUsdc.quoteBalance)} USDC`,
                sub: `${fmtAmount(snapshot.curves.apxUsdc.baseBalance)} apxUSD`,
              },
            ],
            includeMarketFooter: true,
            recovery: {
              title: 'Curve 池占比已恢复',
              summary: `Curve 池 USDC 占比已回升至 ${usdcShare.toFixed(2)}%`,
              detail: `当前余 ${fmtAmount(snapshot.curves.apxUsdc.quoteBalance)} USDC · 恢复线 ≥ ${rearmShare}%`,
            },
          });
        }

        // 10 & 14 & 15. Morpho 市场风险前兆告警（覆盖核心两池 + Morpho REST 发现的高 TVL 市场，按 marketId 独立追踪）
        if (snapshot.sources.morpho.ok) {
          const monitoredMarkets = snapshot.morpho.markets.filter(market => {
            const id = market.marketId.toLowerCase();
            return CORE_MORPHO_MAP.has(id) || (market.supplyUsd !== null && market.supplyUsd >= APYX_MORPHO_ALERT_MIN_TVL_USD);
          });

          // 10. Morpho 高利用率
          if (cfg.morphoUtilMaxPct !== null) {
            const rearmUtil = Math.max(0, roundDigits(cfg.morphoUtilMaxPct - h, 2));
            for (const market of monitoredMarkets) {
              if (market.utilization === null || !Number.isFinite(market.utilization)) continue;
              const id = market.marketId.toLowerCase();
              const label = CORE_MORPHO_MAP.get(id) ?? market.label;
              const utilPct = roundDigits(market.utilization * 100, 2);
              const borrowApyText = market.borrowApy !== null ? `借款年化 ${(market.borrowApy * 100).toFixed(2)}%` : null;
              const liqText = market.liquidityAssets !== null ? `${fmtAmount(market.liquidityAssets)} ${market.loanSymbol}` : '--';
              const sev: ApyxAlertSeverity = utilPct >= 98 ? 'critical' : 'warning';
              evaluateStateRule({
                ruleKey: `morpho_util_high:${id}`,
                kind: 'morpho_util_high',
                severity: sev,
                triggered: utilPct >= cfg.morphoUtilMaxPct,
                rearm: utilPct <= rearmUtil && utilPct < cfg.morphoUtilMaxPct,
                value: utilPct,
                threshold: cfg.morphoUtilMaxPct,
                cooldownMs,
                at,
                title: `Morpho 高利用率 · ${label}`,
                summary: `${label} 利用率升至 ${utilPct.toFixed(2)}%（≥ ${cfg.morphoUtilMaxPct}%）${borrowApyText ? `，${borrowApyText}` : ''}，可借余 ${liqText}`,
                metrics: [
                  {
                    label: '利用率',
                    value: `${utilPct.toFixed(2)}%`,
                    color: sev === 'critical' ? 'red' : 'orange',
                    sub: `阈值 ≥ ${cfg.morphoUtilMaxPct}%`,
                  },
                  {
                    label: '可借流动性',
                    value: liqText,
                    sub: borrowApyText,
                  },
                ],
                recovery: {
                  title: `Morpho 利用率已恢复 · ${label}`,
                  summary: `${label} 利用率已回落至 ${utilPct.toFixed(2)}%`,
                  detail: `可借余 ${liqText} · 恢复线 ≤ ${rearmUtil}%`,
                },
              });
            }
          }

          // 14. P2 前兆告警(2)：Morpho 借款利率 borrowApy 偏高
          if (cfg.morphoBorrowApyMaxPct !== null) {
            const rearmApy = Math.max(0, roundDigits(cfg.morphoBorrowApyMaxPct - h, 2));
            for (const market of monitoredMarkets) {
              if (market.borrowApy === null || !Number.isFinite(market.borrowApy)) continue;
              const id = market.marketId.toLowerCase();
              const label = CORE_MORPHO_MAP.get(id) ?? market.label;
              const apyPct = roundDigits(market.borrowApy * 100, 2);
              const utilVal = market.utilization !== null ? `${(market.utilization * 100).toFixed(2)}%` : '--';
              const srcText = market.borrowApySource === 'onchain_irm' ? '链上 IRM' : (market.source === 'rest' ? 'Morpho REST' : '链上');
              const sev: ApyxAlertSeverity = apyPct >= Math.max(cfg.morphoBorrowApyMaxPct * 1.5, 80) ? 'critical' : 'warning';
              evaluateStateRule({
                ruleKey: `morpho_borrow_apy_high:${id}`,
                kind: 'morpho_borrow_apy_high',
                severity: sev,
                triggered: apyPct >= cfg.morphoBorrowApyMaxPct,
                rearm: apyPct <= rearmApy && apyPct < cfg.morphoBorrowApyMaxPct,
                value: apyPct,
                threshold: cfg.morphoBorrowApyMaxPct,
                cooldownMs,
                at,
                title: `Morpho 高借款利率 · ${label}`,
                summary: `${label} 借款年化升至 ${apyPct.toFixed(2)}%（≥ ${cfg.morphoBorrowApyMaxPct}%，${srcText}，利用率 ${utilVal}）`,
                metrics: [
                  {
                    label: '借款年化',
                    value: `${apyPct.toFixed(2)}%`,
                    color: sev === 'critical' ? 'red' : 'orange',
                    sub: `阈值 ≥ ${cfg.morphoBorrowApyMaxPct}%`,
                  },
                  {
                    label: '利用率',
                    value: utilVal,
                    sub: `来源 ${srcText}`,
                  },
                ],
                detail: '请注意循环贷负 Carry 磨损',
                recovery: {
                  title: `Morpho 借款利率已恢复 · ${label}`,
                  summary: `${label} 借款年化已回落至 ${apyPct.toFixed(2)}%`,
                  detail: `利用率 ${utilVal} · 恢复线 ≤ ${rearmApy}%`,
                },
              });
            }
          }

          // 15. P2 前兆告警(3)：Morpho 预言机相对二级市场现货偏离
          if (cfg.morphoOracleDevMaxPct !== null) {
            const rearmDev = Math.max(0, roundDigits(cfg.morphoOracleDevMaxPct - h, 2));
            for (const market of monitoredMarkets) {
              if (market.oraclePrice === null || market.oracleVsSpotPct === null || !Number.isFinite(market.oracleVsSpotPct)) continue;
              const colSym = market.collateralSymbol.toUpperCase();
              const loanSym = market.loanSymbol.toUpperCase();
              const needsApxPool = loanSym === 'USDC' || colSym === 'APXUSD';
              const needsApyPool = colSym === 'APYUSD';
              if ((needsApxPool && !apxPoolVerified) || (needsApyPool && !apyPoolVerified)) continue;
              const id = market.marketId.toLowerCase();
              const label = CORE_MORPHO_MAP.get(id) ?? market.label;
              const absDev = roundDigits(Math.abs(market.oracleVsSpotPct), 2);
              const dirText = market.oracleVsSpotPct >= 0 ? '高于现货' : '低于现货';
              const sev: ApyxAlertSeverity = absDev >= cfg.morphoOracleDevMaxPct * 2 ? 'critical' : 'warning';
              evaluateStateRule({
                ruleKey: `morpho_oracle_deviation:${id}`,
                kind: 'morpho_oracle_deviation',
                severity: sev,
                triggered: absDev >= cfg.morphoOracleDevMaxPct,
                rearm: absDev <= rearmDev && absDev < cfg.morphoOracleDevMaxPct,
                value: absDev,
                threshold: cfg.morphoOracleDevMaxPct,
                cooldownMs,
                at,
                title: `Morpho 预言机偏离 · ${label}`,
                summary: `${label} 预言机价 ${fmtRatio(market.oraclePrice, 5)} 相对现货偏离 ${fmtSignedPct(market.oracleVsSpotPct)}（${dirText}，阈值 ≥ ${cfg.morphoOracleDevMaxPct}%）`,
                metrics: [
                  {
                    label: '相对现货偏离',
                    value: fmtSignedPct(market.oracleVsSpotPct),
                    color: sev === 'critical' ? 'red' : 'orange',
                    sub: `${dirText} · 阈值 ≥ ${cfg.morphoOracleDevMaxPct}%`,
                  },
                  {
                    label: '预言机价',
                    value: fmtRatio(market.oraclePrice, 5),
                  },
                ],
                includeMarketFooter: true,
                recovery: {
                  title: `Morpho 预言机偏离已恢复 · ${label}`,
                  summary: `${label} 预言机相对现货偏离已收窄至 ${fmtSignedPct(market.oracleVsSpotPct)}`,
                  detail: `恢复线 ≤ ${rearmDev}%`,
                },
              });
            }
          }
        }

        // 16. P2 前兆告警(5)：apyVaultRate（ERC-4626 金库净值汇率）相对历史峰值异常回撤
        if (cfg.apyVaultRateDrawdownBps !== null && vaultRate !== null && Number.isFinite(vaultRate) && vaultRate > 0 && vaultRate <= MAX_SANE_VAULT_RATE) {
          const persistedPeak = vaultRatePeakMeta?.peak !== null && vaultRatePeakMeta?.peak !== undefined && vaultRatePeakMeta.peak <= MAX_SANE_VAULT_RATE
            ? vaultRatePeakMeta.peak
            : 0;
          const effectivePeak = Math.max(persistedPeak, snapPeak ?? 0);
          const computedBps = effectivePeak > 0
            ? roundDigits(Math.max(0, (effectivePeak - vaultRate) / effectivePeak) * 10_000, 2)
            : null;
          const drawdownBps = typeof snapshot.protocol.apyVaultRateDrawdownBps === 'number' && Number.isFinite(snapshot.protocol.apyVaultRateDrawdownBps)
            ? roundDigits(Math.max(0, snapshot.protocol.apyVaultRateDrawdownBps), 2)
            : computedBps;
          if (drawdownBps !== null) {
            const rearmBps = Math.max(0, roundDigits(Math.min(cfg.apyVaultRateDrawdownBps * 0.5, cfg.apyVaultRateDrawdownBps - 0.1), 2));
            evaluateStateRule({
              ruleKey: 'apy_vault_rate_drawdown',
              kind: 'apy_vault_rate_drawdown',
              severity: 'critical',
              triggered: drawdownBps >= cfg.apyVaultRateDrawdownBps,
              rearm: drawdownBps <= rearmBps && drawdownBps < cfg.apyVaultRateDrawdownBps,
              value: drawdownBps,
              threshold: cfg.apyVaultRateDrawdownBps,
              cooldownMs,
              at,
              title: 'apyUSD 金库净值异常回撤',
              summary: `金库净值由峰值 ${fmtRatio(effectivePeak > 0 ? effectivePeak : null, 6)} 回落至 ${fmtRatio(vaultRate, 6)}（回撤 ${drawdownBps.toFixed(2)} bps ≥ ${cfg.apyVaultRateDrawdownBps} bps）`,
              metrics: [
                {
                  label: '净值回撤',
                  value: `${drawdownBps.toFixed(2)} bps`,
                  color: 'red',
                  sub: `阈值 ≥ ${cfg.apyVaultRateDrawdownBps} bps`,
                },
                {
                  label: '净值汇率',
                  value: fmtRatio(vaultRate, 6),
                  sub: `峰值 ${fmtRatio(effectivePeak > 0 ? effectivePeak : null, 6)}`,
                },
              ],
              detail: '存在协议坏账/脱锚风险，请立即核查',
              recovery: {
                title: 'apyUSD 金库净值已回升',
                summary: `apyUSD 金库净值汇率已回升至 ${fmtRatio(vaultRate, 6)}`,
                detail: `相对峰值回撤 ${drawdownBps.toFixed(2)} bps · 恢复线 ≤ ${rearmBps} bps`,
              },
            });
          }
        }

        // 17. P2 前兆告警(6)：apxTotalSupply 相对基线异常增发
        if (cfg.apxSupplySpikePct !== null && apxSupply !== null && Number.isFinite(apxSupply) && apxSupply > 0) {
          const baselineSupply = typeof snapshot.protocol.apxSupplyBaseline === 'number'
            && Number.isFinite(snapshot.protocol.apxSupplyBaseline)
            && snapshot.protocol.apxSupplyBaseline > 0
            ? snapshot.protocol.apxSupplyBaseline
            : (apxSupplyBaselineMeta?.supply ?? null);
          const supplyChangePct = typeof snapshot.protocol.apxSupplyChangePct === 'number' && Number.isFinite(snapshot.protocol.apxSupplyChangePct)
            ? roundDigits(snapshot.protocol.apxSupplyChangePct, 2)
            : (baselineSupply !== null && baselineSupply > 0
              ? roundDigits(((apxSupply - baselineSupply) / baselineSupply) * 100, 2)
              : null);
          if (supplyChangePct !== null) {
            const rearmSpike = Math.max(0, roundDigits(cfg.apxSupplySpikePct - h, 2));
            const sev: ApyxAlertSeverity = supplyChangePct >= cfg.apxSupplySpikePct * 2 ? 'critical' : 'warning';
            evaluateStateRule({
              ruleKey: 'apx_supply_spike',
              kind: 'apx_supply_spike',
              severity: sev,
              triggered: supplyChangePct >= cfg.apxSupplySpikePct,
              rearm: supplyChangePct <= rearmSpike && supplyChangePct < cfg.apxSupplySpikePct,
              value: supplyChangePct,
              threshold: cfg.apxSupplySpikePct,
              cooldownMs,
              at,
              title: 'apxUSD 异常增发',
              summary: `apxUSD 总供应量由 ${fmtAmount(baselineSupply)} 增至 ${fmtAmount(apxSupply)}（${fmtSignedPct(supplyChangePct)} ≥ +${cfg.apxSupplySpikePct}%）`,
              metrics: [
                {
                  label: '供应增幅',
                  value: fmtSignedPct(supplyChangePct),
                  color: sev === 'critical' ? 'red' : 'orange',
                  sub: `阈值 ≥ +${cfg.apxSupplySpikePct}%`,
                },
                {
                  label: '当前总供应',
                  value: fmtAmount(apxSupply),
                  sub: `基线 ${fmtAmount(baselineSupply)}`,
                },
              ],
              detail: '请警惕非正常铸币风险',
              includeMarketFooter: true,
              recovery: {
                title: 'apxUSD 供应增幅已恢复',
                summary: `apxUSD 总供应量增幅已回落至 ${fmtSignedPct(supplyChangePct)}`,
                detail: `当前 ${fmtAmount(apxSupply)} · 恢复线 ≤ +${rearmSpike}%`,
              },
            });
          }
        }
      } finally {
        if (ownBatch) flushPending(snapshot, at);
      }
    },

    syncVaultRatePeak(peak: number, at: number): void {
      if (!Number.isFinite(peak) || peak <= 0 || peak > MAX_SANE_VAULT_RATE) return;
      persistVaultRatePeak({
        peak,
        observedAt: at,
        ...(vaultRatePeakMeta?.resetAt ? { resetAt: vaultRatePeakMeta.resetAt } : {}),
      }, at);
    },

    resetVaultRatePeak(peak: number | null, at: number): void {
      const normalized = peak !== null && Number.isFinite(peak) && peak > 0 && peak <= MAX_SANE_VAULT_RATE ? peak : null;
      persistVaultRatePeak({ peak: normalized, observedAt: at, resetAt: at }, at);
      rearmKey('apy_vault_rate_drawdown', at);
    },

    resetSupplyBaseline(supply: number, at: number): void {
      if (!Number.isFinite(supply) || supply <= 0) return;
      const ts = Number.isFinite(at) && at > 0 ? at : now();
      persistApxSupplyBaseline({ supply, at: ts }, ts);
      rearmKey('apx_supply_spike', ts);
    },

    summary(): ApyxAlertsSummary {
      return {
        enabled: configRecord.config.enabled,
        activeRuleCount: countActiveApyxAlertRules(configRecord.config),
        recentCount: memoryHistory.length,
        swapScanOk: !this.needsSwapScan() || swapScanOk,
      };
    },

    view(): ApyxAlertsView {
      const stats = windowStats(now());
      return {
        storageAvailable: store.alertStorageAvailable(),
        storageError: store.alertStorageError(),
        robotAvailable: Boolean(robotName),
        robotName,
        revision: configRecord.revision,
        updatedAt: configRecord.updatedAt,
        config: { ...configRecord.config },
        swapScan: {
          active: this.needsSwapScan(),
          ok: !this.needsSwapScan() || swapScanOk,
          lastScannedBlock: swapCursor.lastBlock,
          lastScanAt: swapScanAt,
          window5mSoldApxUsd: stats.soldApxUsd,
          window5mTxCount: stats.txCount,
          truncated: swapScanTruncated,
          error: swapScanError,
        },
        history: [...memoryHistory],
      };
    },

    save(body: unknown): ApyxAlertsView {
      if (!store.alertStorageAvailable()) {
        throw new ContractError(503, 'storage_unavailable', store.alertStorageError() ?? 'apyx.sqlite 不可用，无法保存飞书监控设置');
      }
      const raw = exactKeys(body, ['expectedRevision', 'config']);
      if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
        throw new ContractError(400, 'invalid_value', 'expectedRevision 须为非负整数');
      }
      const next = parseApyxAlertConfig(raw.config);
      const prev = configRecord.config;
      const at = now();
      configRecord = store.saveAlertConfig(next, raw.expectedRevision, at);

      // 阈值变化时自动重武装对应规则（保留 lastTriggeredAt 冷却防瞬间刷屏）
      if (prev.dump5mApxUsd !== next.dump5mApxUsd) rearmKey('apx_dump_window', at);
      if (prev.liveCrDiscountPct !== next.liveCrDiscountPct) rearmKey('live_cr_discount', at);
      if (prev.liveCrPremiumPct !== next.liveCrPremiumPct) rearmKey('live_cr_premium', at);
      if (prev.cappedCrDiscountPct !== next.cappedCrDiscountPct) rearmKey('capped_cr_discount', at);
      if (prev.cappedCrFloor !== next.cappedCrFloor) rearmKey('cr_floor', at);
      if (prev.apyVaultDiscountPct !== next.apyVaultDiscountPct) rearmKey('apy_vault_discount', at);
      if (prev.curveUsdcShareMinPct !== next.curveUsdcShareMinPct) rearmKey('curve_usdc_low', at);
      if (prev.morphoUtilMaxPct !== next.morphoUtilMaxPct) rearmPrefix('morpho_util_high:', at);
      if (prev.morphoBorrowApyMaxPct !== next.morphoBorrowApyMaxPct) rearmPrefix('morpho_borrow_apy_high:', at);
      if (prev.morphoOracleDevMaxPct !== next.morphoOracleDevMaxPct) rearmPrefix('morpho_oracle_deviation:', at);
      if (prev.strcNegFundingMaxPct !== next.strcNegFundingMaxPct || !next.enabled || next.strcNegFundingMaxPct === null) {
        strcFundingStreak = null;
      }
      if (prev.strcNegFundingMaxPct !== next.strcNegFundingMaxPct) rearmKey('strc_funding_extreme', at);
      if (prev.apyVaultRateDrawdownBps !== next.apyVaultRateDrawdownBps) rearmKey('apy_vault_rate_drawdown', at);
      if (prev.apxSupplySpikePct !== next.apxSupplySpikePct) rearmKey('apx_supply_spike', at);

      if (prev.sourceStaleEnabled && !next.sourceStaleEnabled) rearmKey('source_stale', at);
      if (prev.subSourceStaleEnabled && !next.subSourceStaleEnabled) {
        rearmPrefix('sub_source_stale:', at);
        strcProblemSince = null;
        morphoProblemSince = null;
      }

      const prevSwapOn = prev.enabled && (prev.dumpTxApxUsd !== null || prev.dump5mApxUsd !== null);
      const nextSwapOn = next.enabled && (next.dumpTxApxUsd !== null || next.dump5mApxUsd !== null);
      if (!prevSwapOn && nextSwapOn) {
        // 新开启砸盘扫描：递增代次淘汰在途请求，清空旧块游标（保留已报 txHash），下轮从最新区块起扫
        swapScanEpoch += 1;
        swapCursor = { lastBlock: null, minScanBlock: null, reportedTxs: swapCursor.reportedTxs };
        persistSwapCursor(at);
        windowEntries = [];
        windowTxSet.clear();
        swapScanOk = true;
        swapScanTruncated = false;
        swapScanError = null;
      } else if (!nextSwapOn) {
        if (prevSwapOn) swapScanEpoch += 1;
        windowEntries = [];
        windowTxSet.clear();
        swapScanOk = true;
        swapScanTruncated = false;
        swapScanError = null;
      }

      if (!next.enabled || next.dumpTxApxUsd === null) {
        pendingDumpAlerts.clear();
        inFlightDumpTxs.clear();
      }
      if (!next.enabled || next.crRoundDropPct === null) enqueueRetryState.delete('cr_round_drop');

      if (prev.enabled && !next.enabled) {
        // 关闭总开关时静默重武装所有状态规则（保留冷却时间戳），避免后续重启监控补发陈旧恢复通知
        rearmAllStateRules(at);
      }

      if (!next.enabled) {
        rpcProblemSince = null;
        strcProblemSince = null;
        morphoProblemSince = null;
      }

      if (prev.enabled !== next.enabled) {
        onEnabledChange?.(next.enabled);
      }
      return this.view();
    },

    async testAlert(snapshot: ApyxSnapshotView | null): Promise<{ ok: true; robot: string; sentAt: number }> {
      if (!sendTest || !robotName) {
        throw new ContractError(400, 'no_robot', '未配置飞书告警机器人（secrets.json 中无 feishuMonitor / feishu）');
      }
      const at = now();
      if (lastTestAt > 0 && at - lastTestAt < APYX_TEST_ALERT_COOLDOWN_MS) {
        const wait = Math.ceil((APYX_TEST_ALERT_COOLDOWN_MS - (at - lastTestAt)) / 1_000);
        throw new ContractError(429, 'rate_limited', `测试消息发送过于频繁，请 ${wait} 秒后再试`);
      }
      const priceCtx = snapshot ? buildPriceContext(snapshot) : '';
      const stale = Boolean(snapshot && (snapshot.stale || !snapshot.sources.rpc.ok));
      const ctx = priceCtx
        ? `${stale ? '（注：当前链上快照已过期/异常，以下为缓存读数）' : ''}${priceCtx}`
        : (stale ? '当前尚无可用链上读数（ETH RPC 异常）' : '尚未采集到首轮链上快照');
      const statusText = configRecord.config.enabled
        ? `监控已开启（${countActiveApyxAlertRules(configRecord.config)} 项规则激活）`
        : '监控当前未开启（仅测试通道）';
      const text = trimMessage(`【Apyx 监控 · 飞书测试】连接正常（${statusText}）｜${ctx}`);
      const footer = priceCtx ? buildApyxMarketFooter(snapshot) : [];
      const testElements: unknown[] = [cardText(`连接正常 · ${statusText}`, 'normal', 'default')];
      if (!priceCtx) {
        testElements.push(cardText(
          stale ? '当前尚无可用链上读数（ETH RPC 异常）' : '尚未采集到首轮链上快照',
          'notation',
          stale ? 'orange' : 'grey',
        ));
      } else if (stale) {
        testElements.push(cardText('当前链上快照已过期/异常，以下为缓存读数', 'notation', 'orange'));
      }
      const card = buildFeishuCard({
        template: 'blue',
        title: 'Apyx 监控 · 连接测试',
        subtitle: formatFeishuStamp(at),
        summary: `Apyx 监控连接测试：${statusText}`,
        elements: [...testElements, ...footer],
      });
      lastTestAt = at;
      try {
        await sendTest(text, card);
      } catch (error) {
        lastTestAt = 0;
        throw new ContractError(502, 'feishu_failed', `测试消息发送失败：${errorSummary(error)}`);
      }
      return { ok: true, robot: robotName, sentAt: at };
    },
  };
}
