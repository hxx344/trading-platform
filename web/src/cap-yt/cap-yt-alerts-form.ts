// Cap YT 飞书监控告警表单校验与展示辅助（零 DOM 依赖，前后端边界严格对齐 CAP_YT_ALERT_BOUNDS）。
import {
  CAP_YT_ALERT_BOUNDS,
  type CapYtAlertConfig,
  type CapYtAlertDelivered,
  type CapYtAlertKind,
  type CapYtAlertSeverity,
  type CapYtAlertsView,
} from '../../../src/cap-yt/alerts.ts';

export const CAP_YT_ALERTS_PATH = '/api/cap-yt/alerts';
export const CAP_YT_ALERTS_CONFIG_PATH = '/api/cap-yt/alerts/config';
export const CAP_YT_ALERTS_TEST_PATH = '/api/cap-yt/alerts/test';
export const CAP_YT_ALERTS_REFRESH_MS = 15_000;
export const CAP_YT_ALERTS_WRITE_TIMEOUT_MS = 15_000;

export interface CapYtAlertDraft {
  enabled: boolean;
  morphoNewMarketEnabled: boolean;
  morphoSupplyMinUsd: string;
  ptBuyTxMinPt: string;
  ptBuy5mMinPt: string;
  impliedApyHighPct: string;
  impliedApyLowPct: string;
  underlyingApyHighPct: string;
  underlyingApyLowPct: string;
  cooldownMinutes: string;
  hysteresisPct: string;
  notifyRecovery: boolean;
  dumpUpbitDepositTxMinCap: string;
  dumpUpbitRoundTotalMinCap: string;
  dumpSafeOutflowMinCap: string;
  dumpEthGasFundedEnabled: boolean;
  dumpMultiWalletSplitMin: string;
  dumpUpbitBidWallMinUsd: string;
  dumpUpbitBidWallDropPct: string;
  dumpHighFundingAnnPct: string;
  dumpNegativePremiumPct: string;
}

const numStr = (value: number | null): string => (value === null ? '' : String(value));

export function parseCapYtAlertsView(raw: unknown): CapYtAlertsView {
  if (!raw || typeof raw !== 'object') throw new Error('Cap YT 告警视图格式无效');
  const rec = raw as Record<string, unknown>;
  if (!rec.config || typeof rec.revision !== 'number' || !rec.scan || !Array.isArray(rec.history)) {
    throw new Error('Cap YT 告警视图缺少必要字段');
  }
  return raw as CapYtAlertsView;
}

export function capYtAlertConfigToDraft(config: CapYtAlertConfig): CapYtAlertDraft {
  return {
    enabled: config.enabled,
    morphoNewMarketEnabled: config.morphoNewMarketEnabled,
    morphoSupplyMinUsd: numStr(config.morphoSupplyMinUsd),
    ptBuyTxMinPt: numStr(config.ptBuyTxMinPt),
    ptBuy5mMinPt: numStr(config.ptBuy5mMinPt),
    impliedApyHighPct: numStr(config.impliedApyHighPct),
    impliedApyLowPct: numStr(config.impliedApyLowPct),
    underlyingApyHighPct: numStr(config.underlyingApyHighPct),
    underlyingApyLowPct: numStr(config.underlyingApyLowPct),
    cooldownMinutes: String(config.cooldownMinutes),
    hysteresisPct: String(config.hysteresisPct),
    notifyRecovery: config.notifyRecovery,
    dumpUpbitDepositTxMinCap: numStr(config.dumpUpbitDepositTxMinCap),
    dumpUpbitRoundTotalMinCap: numStr(config.dumpUpbitRoundTotalMinCap),
    dumpSafeOutflowMinCap: numStr(config.dumpSafeOutflowMinCap),
    dumpEthGasFundedEnabled: config.dumpEthGasFundedEnabled,
    dumpMultiWalletSplitMin: numStr(config.dumpMultiWalletSplitMin),
    dumpUpbitBidWallMinUsd: numStr(config.dumpUpbitBidWallMinUsd),
    dumpUpbitBidWallDropPct: numStr(config.dumpUpbitBidWallDropPct),
    dumpHighFundingAnnPct: numStr(config.dumpHighFundingAnnPct),
    dumpNegativePremiumPct: numStr(config.dumpNegativePremiumPct),
  };
}

function roundDigits(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function parseOptionalNumber(
  raw: string,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < spec.min || num > spec.max) {
    return { ok: false, error: `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}或留空` };
  }
  return { ok: true, value: integer ? num : roundDigits(num, spec.digits) };
}

function parseRequiredNumber(
  raw: string,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, error: `请填写${spec.label}` };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < spec.min || num > spec.max) {
    return { ok: false, error: `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}` };
  }
  return { ok: true, value: integer ? num : roundDigits(num, spec.digits) };
}

export function capYtAlertDraftToConfig(draft: CapYtAlertDraft): { config: CapYtAlertConfig } | { error: string } {
  const morphoSupply = parseOptionalNumber(draft.morphoSupplyMinUsd, CAP_YT_ALERT_BOUNDS.morphoSupplyMinUsd, true);
  if (!morphoSupply.ok) return { error: morphoSupply.error };
  const ptTx = parseOptionalNumber(draft.ptBuyTxMinPt, CAP_YT_ALERT_BOUNDS.ptBuyTxMinPt, true);
  if (!ptTx.ok) return { error: ptTx.error };
  const pt5m = parseOptionalNumber(draft.ptBuy5mMinPt, CAP_YT_ALERT_BOUNDS.ptBuy5mMinPt, true);
  if (!pt5m.ok) return { error: pt5m.error };
  if (ptTx.value !== null && pt5m.value !== null && pt5m.value < ptTx.value) {
    return { error: '5 分钟累计买 PT 阈值不能小于单笔大额买 PT 阈值' };
  }
  const impHigh = parseOptionalNumber(draft.impliedApyHighPct, CAP_YT_ALERT_BOUNDS.impliedApyHighPct);
  if (!impHigh.ok) return { error: impHigh.error };
  const impLow = parseOptionalNumber(draft.impliedApyLowPct, CAP_YT_ALERT_BOUNDS.impliedApyLowPct);
  if (!impLow.ok) return { error: impLow.error };
  if (impHigh.value !== null && impLow.value !== null && impLow.value >= impHigh.value) {
    return { error: 'Implied APY 下限须小于上限' };
  }
  const undHigh = parseOptionalNumber(draft.underlyingApyHighPct, CAP_YT_ALERT_BOUNDS.underlyingApyHighPct);
  if (!undHigh.ok) return { error: undHigh.error };
  const undLow = parseOptionalNumber(draft.underlyingApyLowPct, CAP_YT_ALERT_BOUNDS.underlyingApyLowPct);
  if (!undLow.ok) return { error: undLow.error };
  if (undHigh.value !== null && undLow.value !== null && undLow.value >= undHigh.value) {
    return { error: 'Underlying APY 下限须小于上限' };
  }
  const cooldown = parseRequiredNumber(draft.cooldownMinutes, CAP_YT_ALERT_BOUNDS.cooldownMinutes, true);
  if (!cooldown.ok) return { error: cooldown.error };
  const hysteresis = parseRequiredNumber(draft.hysteresisPct, CAP_YT_ALERT_BOUNDS.hysteresisPct, false);
  if (!hysteresis.ok) return { error: hysteresis.error };
  const dumpTx = parseOptionalNumber(draft.dumpUpbitDepositTxMinCap, CAP_YT_ALERT_BOUNDS.dumpUpbitDepositTxMinCap, true);
  if (!dumpTx.ok) return { error: dumpTx.error };
  const dumpTotal = parseOptionalNumber(draft.dumpUpbitRoundTotalMinCap, CAP_YT_ALERT_BOUNDS.dumpUpbitRoundTotalMinCap, true);
  if (!dumpTotal.ok) return { error: dumpTotal.error };
  if (dumpTx.value !== null && dumpTotal.value !== null && dumpTotal.value < dumpTx.value) {
    return { error: '本轮累计充 Upbit 阈值不能小于单笔充 Upbit 阈值' };
  }
  const dumpSafe = parseOptionalNumber(draft.dumpSafeOutflowMinCap, CAP_YT_ALERT_BOUNDS.dumpSafeOutflowMinCap, true);
  if (!dumpSafe.ok) return { error: dumpSafe.error };
  const dumpMulti = parseOptionalNumber(draft.dumpMultiWalletSplitMin, CAP_YT_ALERT_BOUNDS.dumpMultiWalletSplitMin, true);
  if (!dumpMulti.ok) return { error: dumpMulti.error };
  const dumpBidMin = parseOptionalNumber(draft.dumpUpbitBidWallMinUsd, CAP_YT_ALERT_BOUNDS.dumpUpbitBidWallMinUsd, true);
  if (!dumpBidMin.ok) return { error: dumpBidMin.error };
  const dumpBidDrop = parseOptionalNumber(draft.dumpUpbitBidWallDropPct, CAP_YT_ALERT_BOUNDS.dumpUpbitBidWallDropPct, false);
  if (!dumpBidDrop.ok) return { error: dumpBidDrop.error };
  const dumpFunding = parseOptionalNumber(draft.dumpHighFundingAnnPct, CAP_YT_ALERT_BOUNDS.dumpHighFundingAnnPct, false);
  if (!dumpFunding.ok) return { error: dumpFunding.error };
  const dumpNegPrem = parseOptionalNumber(draft.dumpNegativePremiumPct, CAP_YT_ALERT_BOUNDS.dumpNegativePremiumPct, false);
  if (!dumpNegPrem.ok) return { error: dumpNegPrem.error };

  return {
    config: {
      enabled: draft.enabled,
      morphoNewMarketEnabled: draft.morphoNewMarketEnabled,
      morphoSupplyMinUsd: morphoSupply.value,
      ptBuyTxMinPt: ptTx.value,
      ptBuy5mMinPt: pt5m.value,
      impliedApyHighPct: impHigh.value,
      impliedApyLowPct: impLow.value,
      underlyingApyHighPct: undHigh.value,
      underlyingApyLowPct: undLow.value,
      cooldownMinutes: cooldown.value,
      hysteresisPct: hysteresis.value,
      notifyRecovery: draft.notifyRecovery,
      dumpUpbitDepositTxMinCap: dumpTx.value,
      dumpUpbitRoundTotalMinCap: dumpTotal.value,
      dumpSafeOutflowMinCap: dumpSafe.value,
      dumpEthGasFundedEnabled: draft.dumpEthGasFundedEnabled,
      dumpMultiWalletSplitMin: dumpMulti.value,
      dumpUpbitBidWallMinUsd: dumpBidMin.value,
      dumpUpbitBidWallDropPct: dumpBidDrop.value,
      dumpHighFundingAnnPct: dumpFunding.value,
      dumpNegativePremiumPct: dumpNegPrem.value,
    },
  };
}

export function capYtAlertDraftDirty(draft: CapYtAlertDraft, base: CapYtAlertConfig): boolean {
  const parsed = capYtAlertDraftToConfig(draft);
  if ('error' in parsed) return true;
  const c = parsed.config;
  return c.enabled !== base.enabled
    || c.morphoNewMarketEnabled !== base.morphoNewMarketEnabled
    || c.morphoSupplyMinUsd !== base.morphoSupplyMinUsd
    || c.ptBuyTxMinPt !== base.ptBuyTxMinPt
    || c.ptBuy5mMinPt !== base.ptBuy5mMinPt
    || c.impliedApyHighPct !== base.impliedApyHighPct
    || c.impliedApyLowPct !== base.impliedApyLowPct
    || c.underlyingApyHighPct !== base.underlyingApyHighPct
    || c.underlyingApyLowPct !== base.underlyingApyLowPct
    || c.cooldownMinutes !== base.cooldownMinutes
    || c.hysteresisPct !== base.hysteresisPct
    || c.notifyRecovery !== base.notifyRecovery
    || c.dumpUpbitDepositTxMinCap !== base.dumpUpbitDepositTxMinCap
    || c.dumpUpbitRoundTotalMinCap !== base.dumpUpbitRoundTotalMinCap
    || c.dumpSafeOutflowMinCap !== base.dumpSafeOutflowMinCap
    || c.dumpEthGasFundedEnabled !== base.dumpEthGasFundedEnabled
    || c.dumpMultiWalletSplitMin !== base.dumpMultiWalletSplitMin
    || c.dumpUpbitBidWallMinUsd !== base.dumpUpbitBidWallMinUsd
    || c.dumpUpbitBidWallDropPct !== base.dumpUpbitBidWallDropPct
    || c.dumpHighFundingAnnPct !== base.dumpHighFundingAnnPct
    || c.dumpNegativePremiumPct !== base.dumpNegativePremiumPct;
}

export function capYtAlertKindLabel(kind: CapYtAlertKind): string {
  switch (kind) {
    case 'morpho_new_market': return 'Morpho 新池上线';
    case 'morpho_liquidity_active': return 'Morpho 池放量激活';
    case 'pt_buy_tx': return 'PT 单笔大额买入';
    case 'pt_buy_window': return '5 分钟累计买 PT';
    case 'implied_apy_high': return 'Implied APY 达上限';
    case 'implied_apy_low': return 'Implied APY 触下限';
    case 'underlying_apy_high': return 'Underlying APY 达上限';
    case 'underlying_apy_low': return 'Underlying APY 触下限';
    case 'dump_upbit_deposit_tx': return '主力单笔充 Upbit';
    case 'dump_upbit_round_total': return '本轮累计充 Upbit';
    case 'dump_safe_outflow': return 'Safe 多签大额转出';
    case 'dump_eth_gas_funded': return '休眠分仓收到 Gas';
    case 'dump_multi_wallet_split': return '多钱包并发充 Upbit';
    case 'dump_upbit_bid_wall_drop': return 'Upbit 买盘承接异动';
    case 'dump_high_positive_funding': return '横盘高正资金费率';
    case 'dump_pump_negative_premium': return '拉升期 Upbit 负溢价';
  }
}

export function capYtAlertSeverityLabel(severity: CapYtAlertSeverity): string {
  switch (severity) {
    case 'critical': return '严重';
    case 'warning': return '提醒';
    case 'recovery': return '恢复';
    case 'info': return '信息';
  }
}

export function capYtAlertSeverityTone(severity: CapYtAlertSeverity): 'err' | 'warn' | 'ok' | 'info' {
  switch (severity) {
    case 'critical': return 'err';
    case 'warning': return 'warn';
    case 'recovery': return 'ok';
    case 'info': return 'info';
  }
}

export function capYtAlertDeliveredLabel(delivered: CapYtAlertDelivered): string {
  switch (delivered) {
    case 'sent': return '已推送';
    case 'no_robot': return '未配机器人';
    case 'failed': return '推送失败';
  }
}

export function capYtAlertDeliveredTone(delivered: CapYtAlertDelivered): 'ok' | 'warn' | 'err' {
  switch (delivered) {
    case 'sent': return 'ok';
    case 'no_robot': return 'warn';
    case 'failed': return 'err';
  }
}
