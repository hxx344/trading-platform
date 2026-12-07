// Apyx 飞书监控表单与展示辅助（无 DOM 依赖，供服务端测试与页面共用，前后端边界严格对齐 APYX_ALERT_BOUNDS）。
import {
  APYX_ALERT_BOUNDS,
  type ApyxAlertConfig,
  type ApyxAlertDelivered,
  type ApyxAlertKind,
  type ApyxAlertSeverity,
} from '../../src/apyx/alerts.ts';

export const APYX_ALERTS_PATH = '/api/apyx/alerts';
export const APYX_ALERTS_TEST_PATH = '/api/apyx/alerts/test';
export const APYX_ALERTS_REFRESH_MS = 15_000;
export const APYX_ALERTS_WRITE_TIMEOUT_MS = 15_000;

export interface ApyxAlertDraft {
  enabled: boolean;
  dumpTxApxUsd: string;
  dump5mApxUsd: string;
  liveCrDiscountPct: string;
  liveCrPremiumPct: string;
  cappedCrDiscountPct: string;
  cappedCrFloor: string;
  crRoundDropPct: string;
  apyVaultDiscountPct: string;
  curveUsdcShareMinPct: string;
  morphoUtilMaxPct: string;
  sourceStaleEnabled: boolean;
  subSourceStaleEnabled: boolean;
  morphoBorrowApyMaxPct: string;
  morphoOracleDevMaxPct: string;
  strcNegFundingMaxPct: string;
  apyVaultRateDrawdownBps: string;
  apxSupplySpikePct: string;
  cooldownMinutes: string;
  hysteresisPct: string;
  notifyRecovery: boolean;
}

const numStr = (value: number | null): string => (value === null ? '' : String(value));

export function apyxAlertConfigToDraft(config: ApyxAlertConfig): ApyxAlertDraft {
  return {
    enabled: config.enabled,
    dumpTxApxUsd: numStr(config.dumpTxApxUsd),
    dump5mApxUsd: numStr(config.dump5mApxUsd),
    liveCrDiscountPct: numStr(config.liveCrDiscountPct),
    liveCrPremiumPct: numStr(config.liveCrPremiumPct),
    cappedCrDiscountPct: numStr(config.cappedCrDiscountPct),
    cappedCrFloor: numStr(config.cappedCrFloor),
    crRoundDropPct: numStr(config.crRoundDropPct),
    apyVaultDiscountPct: numStr(config.apyVaultDiscountPct),
    curveUsdcShareMinPct: numStr(config.curveUsdcShareMinPct),
    morphoUtilMaxPct: numStr(config.morphoUtilMaxPct),
    sourceStaleEnabled: config.sourceStaleEnabled,
    subSourceStaleEnabled: config.subSourceStaleEnabled,
    morphoBorrowApyMaxPct: numStr(config.morphoBorrowApyMaxPct),
    morphoOracleDevMaxPct: numStr(config.morphoOracleDevMaxPct),
    strcNegFundingMaxPct: numStr(config.strcNegFundingMaxPct),
    apyVaultRateDrawdownBps: numStr(config.apyVaultRateDrawdownBps),
    apxSupplySpikePct: numStr(config.apxSupplySpikePct),
    cooldownMinutes: String(config.cooldownMinutes),
    hysteresisPct: String(config.hysteresisPct),
    notifyRecovery: config.notifyRecovery,
  };
}

function roundDigits(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function parseOptionalNumber(
  raw: string,
  spec: { min: number; max: number; digits: number; label: string },
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < spec.min || num > spec.max) {
    return { ok: false, error: `${spec.label}须为 ${spec.min} 到 ${spec.max} 的数字或留空` };
  }
  return { ok: true, value: roundDigits(num, spec.digits) };
}

function parseRequiredNumber(
  raw: string,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, error: `请填写${spec.label}` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < spec.min || num > spec.max) {
    return { ok: false, error: `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}` };
  }
  return { ok: true, value: integer ? num : roundDigits(num, spec.digits) };
}

export function apyxAlertDraftToConfig(draft: ApyxAlertDraft): { config: ApyxAlertConfig } | { error: string } {
  const dumpTx = parseOptionalNumber(draft.dumpTxApxUsd, APYX_ALERT_BOUNDS.dumpTxApxUsd);
  if (!dumpTx.ok) return { error: dumpTx.error };
  const dump5m = parseOptionalNumber(draft.dump5mApxUsd, APYX_ALERT_BOUNDS.dump5mApxUsd);
  if (!dump5m.ok) return { error: dump5m.error };
  if (dumpTx.value !== null && dump5m.value !== null && dump5m.value < dumpTx.value) {
    return { error: '5 分钟累计砸盘阈值不能小于单笔大额砸盘阈值' };
  }
  const liveDisc = parseOptionalNumber(draft.liveCrDiscountPct, APYX_ALERT_BOUNDS.liveCrDiscountPct);
  if (!liveDisc.ok) return { error: liveDisc.error };
  const livePrem = parseOptionalNumber(draft.liveCrPremiumPct, APYX_ALERT_BOUNDS.liveCrPremiumPct);
  if (!livePrem.ok) return { error: livePrem.error };
  const cappedDisc = parseOptionalNumber(draft.cappedCrDiscountPct, APYX_ALERT_BOUNDS.cappedCrDiscountPct);
  if (!cappedDisc.ok) return { error: cappedDisc.error };
  const crFloor = parseOptionalNumber(draft.cappedCrFloor, APYX_ALERT_BOUNDS.cappedCrFloor);
  if (!crFloor.ok) return { error: crFloor.error };
  const crDrop = parseOptionalNumber(draft.crRoundDropPct, APYX_ALERT_BOUNDS.crRoundDropPct);
  if (!crDrop.ok) return { error: crDrop.error };
  const apyDisc = parseOptionalNumber(draft.apyVaultDiscountPct, APYX_ALERT_BOUNDS.apyVaultDiscountPct);
  if (!apyDisc.ok) return { error: apyDisc.error };
  const curveMin = parseOptionalNumber(draft.curveUsdcShareMinPct, APYX_ALERT_BOUNDS.curveUsdcShareMinPct);
  if (!curveMin.ok) return { error: curveMin.error };
  const morphoMax = parseOptionalNumber(draft.morphoUtilMaxPct, APYX_ALERT_BOUNDS.morphoUtilMaxPct);
  if (!morphoMax.ok) return { error: morphoMax.error };
  const morphoBorrowApy = parseOptionalNumber(draft.morphoBorrowApyMaxPct, APYX_ALERT_BOUNDS.morphoBorrowApyMaxPct);
  if (!morphoBorrowApy.ok) return { error: morphoBorrowApy.error };
  const morphoOracleDev = parseOptionalNumber(draft.morphoOracleDevMaxPct, APYX_ALERT_BOUNDS.morphoOracleDevMaxPct);
  if (!morphoOracleDev.ok) return { error: morphoOracleDev.error };
  const strcNegFunding = parseOptionalNumber(draft.strcNegFundingMaxPct, APYX_ALERT_BOUNDS.strcNegFundingMaxPct);
  if (!strcNegFunding.ok) return { error: strcNegFunding.error };
  const apyRateDrawdown = parseOptionalNumber(draft.apyVaultRateDrawdownBps, APYX_ALERT_BOUNDS.apyVaultRateDrawdownBps);
  if (!apyRateDrawdown.ok) return { error: apyRateDrawdown.error };
  const apxSupplySpike = parseOptionalNumber(draft.apxSupplySpikePct, APYX_ALERT_BOUNDS.apxSupplySpikePct);
  if (!apxSupplySpike.ok) return { error: apxSupplySpike.error };
  const cooldown = parseRequiredNumber(draft.cooldownMinutes, APYX_ALERT_BOUNDS.cooldownMinutes, true);
  if (!cooldown.ok) return { error: cooldown.error };
  const hysteresis = parseRequiredNumber(draft.hysteresisPct, APYX_ALERT_BOUNDS.hysteresisPct, false);
  if (!hysteresis.ok) return { error: hysteresis.error };

  return {
    config: {
      enabled: draft.enabled,
      dumpTxApxUsd: dumpTx.value,
      dump5mApxUsd: dump5m.value,
      liveCrDiscountPct: liveDisc.value,
      liveCrPremiumPct: livePrem.value,
      cappedCrDiscountPct: cappedDisc.value,
      cappedCrFloor: crFloor.value,
      crRoundDropPct: crDrop.value,
      apyVaultDiscountPct: apyDisc.value,
      curveUsdcShareMinPct: curveMin.value,
      morphoUtilMaxPct: morphoMax.value,
      sourceStaleEnabled: draft.sourceStaleEnabled,
      subSourceStaleEnabled: draft.subSourceStaleEnabled,
      morphoBorrowApyMaxPct: morphoBorrowApy.value,
      morphoOracleDevMaxPct: morphoOracleDev.value,
      strcNegFundingMaxPct: strcNegFunding.value,
      apyVaultRateDrawdownBps: apyRateDrawdown.value,
      apxSupplySpikePct: apxSupplySpike.value,
      cooldownMinutes: cooldown.value,
      hysteresisPct: hysteresis.value,
      notifyRecovery: draft.notifyRecovery,
    },
  };
}

export function apyxAlertDraftDirty(draft: ApyxAlertDraft, base: ApyxAlertConfig): boolean {
  const parsed = apyxAlertDraftToConfig(draft);
  if ('error' in parsed) return true;
  const c = parsed.config;
  return c.enabled !== base.enabled
    || c.dumpTxApxUsd !== base.dumpTxApxUsd
    || c.dump5mApxUsd !== base.dump5mApxUsd
    || c.liveCrDiscountPct !== base.liveCrDiscountPct
    || c.liveCrPremiumPct !== base.liveCrPremiumPct
    || c.cappedCrDiscountPct !== base.cappedCrDiscountPct
    || c.cappedCrFloor !== base.cappedCrFloor
    || c.crRoundDropPct !== base.crRoundDropPct
    || c.apyVaultDiscountPct !== base.apyVaultDiscountPct
    || c.curveUsdcShareMinPct !== base.curveUsdcShareMinPct
    || c.morphoUtilMaxPct !== base.morphoUtilMaxPct
    || c.sourceStaleEnabled !== base.sourceStaleEnabled
    || c.subSourceStaleEnabled !== base.subSourceStaleEnabled
    || c.morphoBorrowApyMaxPct !== base.morphoBorrowApyMaxPct
    || c.morphoOracleDevMaxPct !== base.morphoOracleDevMaxPct
    || c.strcNegFundingMaxPct !== base.strcNegFundingMaxPct
    || c.apyVaultRateDrawdownBps !== base.apyVaultRateDrawdownBps
    || c.apxSupplySpikePct !== base.apxSupplySpikePct
    || c.cooldownMinutes !== base.cooldownMinutes
    || c.hysteresisPct !== base.hysteresisPct
    || c.notifyRecovery !== base.notifyRecovery;
}

export function apyxAlertKindLabel(kind: ApyxAlertKind): string {
  switch (kind) {
    case 'apx_dump_tx': return 'apxUSD 单笔砸盘';
    case 'apx_dump_window': return '5 分钟累计砸盘';
    case 'live_cr_discount': return '低于实时 CR';
    case 'live_cr_premium': return '高于实时 CR';
    case 'capped_cr_discount': return '低于官方 CR';
    case 'cr_floor': return '官方 CR 下限';
    case 'cr_round_drop': return '官方 CR 骤降';
    case 'apy_vault_discount': return 'apyUSD 金库折价';
    case 'curve_usdc_low': return 'Curve 池失衡';
    case 'morpho_util_high': return 'Morpho 高利用';
    case 'source_stale': return '数据源异常';
    case 'sub_source_stale': return '子数据源异常';
    case 'morpho_borrow_apy_high': return 'Morpho 借款高息';
    case 'morpho_oracle_deviation': return 'Morpho 预言机偏离';
    case 'strc_funding_extreme': return 'STRC 极端负费率';
    case 'apy_vault_rate_drawdown': return 'apyUSD 净值回撤';
    case 'apx_supply_spike': return 'apxUSD 异常增发';
  }
}

export function apyxAlertSeverityTone(severity: ApyxAlertSeverity): 'err' | 'warn' | 'ok' | 'info' {
  switch (severity) {
    case 'critical': return 'err';
    case 'warning': return 'warn';
    case 'recovery': return 'ok';
    default: return 'info';
  }
}

export function apyxAlertSeverityLabel(severity: ApyxAlertSeverity): string {
  switch (severity) {
    case 'critical': return '高危';
    case 'warning': return '预警';
    case 'recovery': return '恢复';
    default: return '提示';
  }
}

export function apyxAlertDeliveredLabel(delivered: ApyxAlertDelivered): string {
  switch (delivered) {
    case 'queued': return '已入队飞书';
    case 'log_only': return '仅记日志';
    default: return '发送失败';
  }
}
