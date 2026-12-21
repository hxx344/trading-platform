// Cap Pendle YT-stcUSD 飞书监控告警引擎（docs/cap-yt.md）。
// 零 node:* 依赖，前后端可共用配置边界、校验与标签；仅在飞书通道推送结构化 Card JSON 2.0，绝不输出完整 42 位以太坊地址或 64 位哈希。
import { ContractError, exactKeys } from '../contracts.ts';
import { createAlertHysteresis, type AlertHysteresisSnapshot } from '../core/alert-hysteresis.ts';
import {
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  MAX_ALERT_CARD_BYTES,
  truncateUtf8,
  utf8ByteLength,
  type FeishuCard,
  type FeishuCardTemplate,
  type FeishuTextColor,
} from '../service/feishu-card.ts';
import {
  CAP_YT_CONTRACTS,
  CAP_YT_LOG_MAX_CHUNKS_PER_POLL,
  CAP_YT_LOG_MAX_ROWS,
  CAP_YT_LOG_OVERLAP_BLOCKS,
  CAP_YT_MORPHO_CORE_MARKET,
  sanitizeCapYtError,
  shortHex,
} from './contracts.ts';
import {
  createCapDumpTracker,
  META_CAP_DUMP_CURSOR,
  META_CAP_DUMP_ETH_GAS,
  META_CAP_DUMP_MARKET_WINDOW,
  type DumpAlertThresholdConfig,
  type DumpEthGasAlertCandidate,
  type DumpEventAlertCandidate,
  type DumpThresholdCheck,
} from './dump-alerts.ts';
import type {
  CapDumpScanBatch,
  CapDumpScanState,
  CapDumpUpbitMarketView,
  CapYtDumpMonitorView,
  OnchainDumpWalletRead,
} from './dump-model.ts';
import type {
  CapYtAlertsSummary,
  CapYtMorphoMarketInput,
  CapYtSnapshotView,
} from './model.ts';

export type CapYtAlertKind =
  | 'morpho_new_market'
  | 'morpho_liquidity_active'
  | 'pt_buy_tx'
  | 'pt_buy_window'
  | 'implied_apy_high'
  | 'implied_apy_low'
  | 'underlying_apy_high'
  | 'underlying_apy_low'
  | 'dump_upbit_deposit_tx'
  | 'dump_upbit_round_total'
  | 'dump_safe_outflow'
  | 'dump_eth_gas_funded'
  | 'dump_multi_wallet_split'
  | 'dump_upbit_bid_wall_drop'
  | 'dump_high_positive_funding'
  | 'dump_pump_negative_premium';

export type CapYtAlertSeverity = 'critical' | 'warning' | 'info' | 'recovery';
export type CapYtAlertDelivered = 'sent' | 'no_robot' | 'failed';

export interface CapYtAlertConfig {
  enabled: boolean;
  /** 发现新的 PT-stcUSD Morpho Blue 借贷池时提醒。 */
  morphoNewMarketEnabled: boolean;
  /** 任一 PT-stcUSD Morpho 池总存款达到阈值（USD）时提醒（含核心测试池放量启动），null 关闭。 */
  morphoSupplyMinUsd: number | null;
  /** 单笔交易净买入 PT-stcUSD ≥ 阈值（PT 枚数）时提醒，null 关闭。 */
  ptBuyTxMinPt: number | null;
  /** 5 分钟滚动窗口累计净买入 PT-stcUSD ≥ 阈值（PT 枚数）时提醒，null 关闭。 */
  ptBuy5mMinPt: number | null;
  /** Pendle Implied APY ≥ 上限（%）时提醒，null 关闭。 */
  impliedApyHighPct: number | null;
  /** Pendle Implied APY ≤ 下限（%）时提醒，null 关闭。 */
  impliedApyLowPct: number | null;
  /** Pendle Underlying APY ≥ 上限（%）时提醒，null 关闭。 */
  underlyingApyHighPct: number | null;
  /** Pendle Underlying APY ≤ 下限（%）时提醒，null 关闭。 */
  underlyingApyLowPct: number | null;
  /** 同类状态规则最短重复提醒间隔（分钟）。 */
  cooldownMinutes: number;
  /** 恢复重武装回差（APY 规则按百分点，Morpho/窗口按百分比回落）。 */
  hysteresisPct: number;
  /** 退出告警区间后是否推送恢复通知。 */
  notifyRecovery: boolean;
  /** 单笔主力追踪钱包向 Upbit 充币 ≥ 阈值（CAP）时提醒，null 关闭。 */
  dumpUpbitDepositTxMinCap: number | null;
  /** 本轮累计充入 Upbit ≥ 阈值（CAP）时提醒，null 关闭。 */
  dumpUpbitRoundTotalMinCap: number | null;
  /** 主力 Safe 多签单笔转出 ≥ 阈值（CAP）时提醒，null 关闭。 */
  dumpSafeOutflowMinCap: number | null;
  /** 休眠分仓收到 ETH Gas（<0.002 → ≥0.005 ETH）时提醒。 */
  dumpEthGasFundedEnabled: boolean;
  /** 60 分钟内多钱包向 ≥2 条 Upbit 通道分批充币达到个数时提醒，null 关闭。 */
  dumpMultiWalletSplitMin: number | null;
  /** Upbit -2% 买盘深度跌破下限（USD）时提醒，null 关闭。 */
  dumpUpbitBidWallMinUsd: number | null;
  /** Upbit -2% 买盘深度 15 分钟内较峰值骤降 ≥ X% 时提醒，null 关闭。 */
  dumpUpbitBidWallDropPct: number | null;
  /** 横盘期 ≥3 家主流永续所资金费率 ≥ X% 年化时提醒，null 关闭。 */
  dumpHighFundingAnnPct: number | null;
  /** 放量拉升期 Upbit 负溢价达到 X%（溢价 ≤ -X%）时提醒，null 关闭。 */
  dumpNegativePremiumPct: number | null;
}

export interface CapYtAlertConfigRecord {
  revision: number;
  config: CapYtAlertConfig;
  updatedAt: number;
}

export interface CapYtAlertRuleState {
  ruleKey: string;
  armed: boolean;
  lastTriggeredAt: number | null;
  lastValue: number | null;
  meta: string | null;
  updatedAt: number;
}

export interface CapYtAlertHistoryRow {
  id: number;
  at: number;
  kind: CapYtAlertKind;
  severity: CapYtAlertSeverity;
  message: string;
  value: number | null;
  threshold: number | null;
  delivered: CapYtAlertDelivered;
}

export interface CapYtScanStatusView {
  ptActive: boolean;
  ptOk: boolean;
  ptLastScannedBlock: number | null;
  ptLastScanAt: number | null;
  ptError: string | null;
  ptTruncated: boolean;
  /** ptOk 为 false 时仅表示已知下限，不能将空集解释为无成交。 */
  window5mBoughtPt: number;
  window5mTxCount: number;
  morphoCreateActive: boolean;
  morphoCreateOk: boolean;
  morphoCreateLastScannedBlock: number | null;
  morphoCreateError: string | null;
  capDumpActive: boolean;
  capDumpOk: boolean;
  capDumpState: CapDumpScanState;
  capDumpLastScannedBlock: number | null;
  capDumpBehindBlocks: number;
  capDumpGapBlocks: number;
  capDumpError: string | null;
}

export interface CapYtAlertsView {
  storageAvailable: boolean;
  storageError: string | null;
  robotAvailable: boolean;
  robotName: string | null;
  revision: number;
  updatedAt: number;
  config: CapYtAlertConfig;
  scan: CapYtScanStatusView;
  history: CapYtAlertHistoryRow[];
}

export interface CapYtAlertPersistence {
  isAvailable(): boolean;
  storageError(): string | null;
  getAlertConfig(): CapYtAlertConfigRecord;
  saveAlertConfig(config: CapYtAlertConfig, expectedRevision: number, now: number): CapYtAlertConfigRecord;
  getAlertStates(): Map<string, CapYtAlertRuleState> | null;
  upsertAlertState(state: CapYtAlertRuleState): boolean;
  appendAlertHistory(entry: Omit<CapYtAlertHistoryRow, 'id'>, keepLimit: number): CapYtAlertHistoryRow | null;
  listAlertHistory(limit: number): CapYtAlertHistoryRow[];
}

export interface PtTransferLogEvent {
  blockHash?: string;
  blockTimestamp?: number;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  from: string;
  to: string;
  amountPtRaw: bigint;
  amountPt: number;
}

export interface PtTransferScanResult {
  events: PtTransferLogEvent[];
  scannedFromBlock: number;
  scannedToBlock: number;
  truncated: boolean;
  droppedBlocks: number;
  endpointLabel: string;
}

export interface MorphoCreateMarketLogEvent {
  blockNumber: number;
  logIndex: number;
  txHash: string;
  marketId: string;
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  lltv: number;
}

export interface MorphoCreateScanResult {
  events: MorphoCreateMarketLogEvent[];
  scannedFromBlock: number;
  scannedToBlock: number;
  truncated: boolean;
  droppedBlocks: number;
  endpointLabel: string;
}

export type PtBuyRouteKind = 'amm' | 'mint' | 'amm_mint' | 'morpho_loop' | 'router_limit';

export interface AggregatedPtBuyTx {
  blockTimestamp: number | null;
  txHash: string;
  txShort: string;
  blockNumber: number;
  boughtPt: number;
  buyerShort: string;
  buyerCount: number;
  routeKind: PtBuyRouteKind;
  transferCount: number;
}

export interface CapYtScanRange {
  fromBlock: number;
  toBlock: number;
  epoch: number;
}

export const CAP_YT_ALERT_HISTORY_MAX = 100;
export const CAP_YT_ALERT_TEST_COOLDOWN_MS = 60_000;
export const CAP_YT_PT_WINDOW_MS = 5 * 60_000;
const MAX_WINDOW_TXS = 4_000;
const MAX_PENDING_RETRIES = 50;
// 交易按块升序结算，至少保留一轮最大扫描和同轮重试，覆盖下一轮重叠区。
const MAX_REPORTED_TXS = CAP_YT_LOG_MAX_CHUNKS_PER_POLL * CAP_YT_LOG_MAX_ROWS + MAX_PENDING_RETRIES;
const PENDING_RETRY_TTL_MS = 24 * 3_600_000;
const MAX_MESSAGE_CHARS = 900;
const ENQUEUE_RETRY_BACKOFFS_MS = [0, 15_000, 60_000, 300_000] as const;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const META_PT_SCAN_CURSOR = 'meta:pt_scan_cursor';
const META_MORPHO_CREATE_CURSOR = 'meta:morpho_create_cursor';
const META_KNOWN_MORPHO_MARKETS = 'meta:known_morpho_markets';

export const CAP_YT_ALERT_BOUNDS = {
  morphoSupplyMinUsd: { min: 1_000, max: 100_000_000, digits: 0, label: 'Morpho 池存款激活门槛 (USD)' },
  ptBuyTxMinPt: { min: 10_000, max: 50_000_000, digits: 0, label: '单笔大额买 PT 阈值 (PT)' },
  ptBuy5mMinPt: { min: 10_000, max: 100_000_000, digits: 0, label: '5 分钟累计买 PT 阈值 (PT)' },
  impliedApyHighPct: { min: 1, max: 200, digits: 2, label: 'Implied APY 上限 (%)' },
  impliedApyLowPct: { min: 0.1, max: 100, digits: 2, label: 'Implied APY 下限 (%)' },
  underlyingApyHighPct: { min: 1, max: 200, digits: 2, label: 'Underlying APY 上限 (%)' },
  underlyingApyLowPct: { min: 0.1, max: 100, digits: 2, label: 'Underlying APY 下限 (%)' },
  cooldownMinutes: { min: 1, max: 1_440, digits: 0, label: '冷却时间 (分钟)' },
  hysteresisPct: { min: 0, max: 20, digits: 2, label: '回差 (%)' },
  dumpUpbitDepositTxMinCap: { min: 50_000, max: 50_000_000, digits: 0, label: '单笔充 Upbit 阈值 (CAP)' },
  dumpUpbitRoundTotalMinCap: { min: 1_000_000, max: 200_000_000, digits: 0, label: '本轮累计充 Upbit 阈值 (CAP)' },
  dumpSafeOutflowMinCap: { min: 100_000, max: 100_000_000, digits: 0, label: 'Safe 大额转出阈值 (CAP)' },
  dumpMultiWalletSplitMin: { min: 2, max: 10, digits: 0, label: '60 分钟多钱包充币个数' },
  dumpUpbitBidWallMinUsd: { min: 5_000, max: 5_000_000, digits: 0, label: 'Upbit -2% 买盘下限 (USD)' },
  dumpUpbitBidWallDropPct: { min: 10, max: 90, digits: 1, label: 'Upbit -2% 买盘 15m 骤降 (%)' },
  dumpHighFundingAnnPct: { min: 10, max: 500, digits: 1, label: '横盘高正资金费率阈值 (%)' },
  dumpNegativePremiumPct: { min: 0.3, max: 20, digits: 2, label: '拉升期 Upbit 负溢价阈值 (%)' },
} as const;

export const DEFAULT_CAP_YT_ALERT_CONFIG: CapYtAlertConfig = {
  enabled: false,
  morphoNewMarketEnabled: true,
  morphoSupplyMinUsd: 100_000,
  ptBuyTxMinPt: 250_000,
  ptBuy5mMinPt: 500_000,
  impliedApyHighPct: 16,
  impliedApyLowPct: 9.5,
  underlyingApyHighPct: null,
  underlyingApyLowPct: null,
  cooldownMinutes: 30,
  hysteresisPct: 0.5,
  notifyRecovery: true,
  dumpUpbitDepositTxMinCap: 500_000,
  dumpUpbitRoundTotalMinCap: 15_000_000,
  dumpSafeOutflowMinCap: 1_000_000,
  dumpEthGasFundedEnabled: true,
  dumpMultiWalletSplitMin: 3,
  dumpUpbitBidWallMinUsd: 80_000,
  dumpUpbitBidWallDropPct: 40,
  dumpHighFundingAnnPct: 60,
  dumpNegativePremiumPct: 1.5,
};

const DUMP_UPGRADE_FILL_KEYS = [
  'dumpUpbitDepositTxMinCap',
  'dumpUpbitRoundTotalMinCap',
  'dumpSafeOutflowMinCap',
  'dumpEthGasFundedEnabled',
  'dumpMultiWalletSplitMin',
  'dumpUpbitBidWallMinUsd',
  'dumpUpbitBidWallDropPct',
  'dumpHighFundingAnnPct',
  'dumpNegativePremiumPct',
] as const;

const REQUIRED_CONFIG_KEYS = [
  'enabled',
  'morphoNewMarketEnabled',
  'morphoSupplyMinUsd',
  'ptBuyTxMinPt',
  'ptBuy5mMinPt',
  'impliedApyHighPct',
  'impliedApyLowPct',
  'underlyingApyHighPct',
  'underlyingApyLowPct',
  'cooldownMinutes',
  'hysteresisPct',
  'notifyRecovery',
  ...DUMP_UPGRADE_FILL_KEYS,
] as const;

const ALLOWED_CONFIG_KEYS = new Set<string>(REQUIRED_CONFIG_KEYS);
const MORPHO_API_SOURCE_LABEL = 'Morpho REST';

function roundDigits(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function nullableBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}或 null`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为整数`);
  }
  return integer ? value : roundDigits(value, spec.digits);
}

function requiredBounded(
  value: unknown,
  spec: { min: number; max: number; digits: number; label: string },
  integer = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < spec.min || value > spec.max) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为 ${spec.min} 到 ${spec.max} 的${integer ? '整数' : '数字'}`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ContractError(400, 'invalid_value', `${spec.label}须为整数`);
  }
  return integer ? value : roundDigits(value, spec.digits);
}

export interface ParseCapYtAlertConfigOptions {
  allowUnknown?: boolean;
  fillMissingDefaults?: boolean;
  onUnknownKeys?: (keys: string[]) => void;
}

export function parseCapYtAlertConfig(raw: unknown, options?: ParseCapYtAlertConfigOptions): CapYtAlertConfig {
  let candidate: unknown = raw;
  if ((options?.allowUnknown || options?.fillMissingDefaults) && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    const unknown: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (ALLOWED_CONFIG_KEYS.has(k)) cleaned[k] = v;
      else if (options.allowUnknown) unknown.push(k);
      else cleaned[k] = v;
    }
    if (options.fillMissingDefaults) {
      for (const k of DUMP_UPGRADE_FILL_KEYS) {
        if (!(k in cleaned) || cleaned[k] === undefined) {
          cleaned[k] = DEFAULT_CAP_YT_ALERT_CONFIG[k];
        }
      }
    }
    if (unknown.length > 0) options.onUnknownKeys?.(unknown);
    candidate = cleaned;
  }
  const input = exactKeys(candidate, [...REQUIRED_CONFIG_KEYS]);
  if (typeof input.enabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'enabled 须为 true 或 false');
  }
  if (typeof input.morphoNewMarketEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'morphoNewMarketEnabled 须为 true 或 false');
  }
  if (typeof input.notifyRecovery !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'notifyRecovery 须为 true 或 false');
  }
  if (typeof input.dumpEthGasFundedEnabled !== 'boolean') {
    throw new ContractError(400, 'invalid_value', 'dumpEthGasFundedEnabled 须为 true 或 false');
  }
  const morphoSupplyMinUsd = nullableBounded(input.morphoSupplyMinUsd, CAP_YT_ALERT_BOUNDS.morphoSupplyMinUsd, true);
  const ptBuyTxMinPt = nullableBounded(input.ptBuyTxMinPt, CAP_YT_ALERT_BOUNDS.ptBuyTxMinPt, true);
  const ptBuy5mMinPt = nullableBounded(input.ptBuy5mMinPt, CAP_YT_ALERT_BOUNDS.ptBuy5mMinPt, true);
  if (ptBuyTxMinPt !== null && ptBuy5mMinPt !== null && ptBuy5mMinPt < ptBuyTxMinPt) {
    throw new ContractError(400, 'invalid_value', '5 分钟累计买 PT 阈值不能小于单笔大额买 PT 阈值');
  }
  const impliedApyHighPct = nullableBounded(input.impliedApyHighPct, CAP_YT_ALERT_BOUNDS.impliedApyHighPct);
  const impliedApyLowPct = nullableBounded(input.impliedApyLowPct, CAP_YT_ALERT_BOUNDS.impliedApyLowPct);
  if (impliedApyHighPct !== null && impliedApyLowPct !== null && impliedApyLowPct >= impliedApyHighPct) {
    throw new ContractError(400, 'invalid_value', 'Implied APY 下限须小于上限');
  }
  const underlyingApyHighPct = nullableBounded(input.underlyingApyHighPct, CAP_YT_ALERT_BOUNDS.underlyingApyHighPct);
  const underlyingApyLowPct = nullableBounded(input.underlyingApyLowPct, CAP_YT_ALERT_BOUNDS.underlyingApyLowPct);
  if (underlyingApyHighPct !== null && underlyingApyLowPct !== null && underlyingApyLowPct >= underlyingApyHighPct) {
    throw new ContractError(400, 'invalid_value', 'Underlying APY 下限须小于上限');
  }
  const cooldownMinutes = requiredBounded(input.cooldownMinutes, CAP_YT_ALERT_BOUNDS.cooldownMinutes, true);
  const hysteresisPct = requiredBounded(input.hysteresisPct, CAP_YT_ALERT_BOUNDS.hysteresisPct);
  const dumpUpbitDepositTxMinCap = nullableBounded(input.dumpUpbitDepositTxMinCap, CAP_YT_ALERT_BOUNDS.dumpUpbitDepositTxMinCap, true);
  const dumpUpbitRoundTotalMinCap = nullableBounded(input.dumpUpbitRoundTotalMinCap, CAP_YT_ALERT_BOUNDS.dumpUpbitRoundTotalMinCap, true);
  if (dumpUpbitDepositTxMinCap !== null && dumpUpbitRoundTotalMinCap !== null && dumpUpbitRoundTotalMinCap < dumpUpbitDepositTxMinCap) {
    throw new ContractError(400, 'invalid_value', '本轮累计充 Upbit 阈值不能小于单笔充 Upbit 阈值');
  }
  const dumpSafeOutflowMinCap = nullableBounded(input.dumpSafeOutflowMinCap, CAP_YT_ALERT_BOUNDS.dumpSafeOutflowMinCap, true);
  const dumpMultiWalletSplitMin = nullableBounded(input.dumpMultiWalletSplitMin, CAP_YT_ALERT_BOUNDS.dumpMultiWalletSplitMin, true);
  const dumpUpbitBidWallMinUsd = nullableBounded(input.dumpUpbitBidWallMinUsd, CAP_YT_ALERT_BOUNDS.dumpUpbitBidWallMinUsd, true);
  const dumpUpbitBidWallDropPct = nullableBounded(input.dumpUpbitBidWallDropPct, CAP_YT_ALERT_BOUNDS.dumpUpbitBidWallDropPct);
  const dumpHighFundingAnnPct = nullableBounded(input.dumpHighFundingAnnPct, CAP_YT_ALERT_BOUNDS.dumpHighFundingAnnPct);
  const dumpNegativePremiumPct = nullableBounded(input.dumpNegativePremiumPct, CAP_YT_ALERT_BOUNDS.dumpNegativePremiumPct);

  return {
    enabled: input.enabled,
    morphoNewMarketEnabled: input.morphoNewMarketEnabled,
    morphoSupplyMinUsd,
    ptBuyTxMinPt,
    ptBuy5mMinPt,
    impliedApyHighPct,
    impliedApyLowPct,
    underlyingApyHighPct,
    underlyingApyLowPct,
    cooldownMinutes,
    hysteresisPct,
    notifyRecovery: input.notifyRecovery,
    dumpUpbitDepositTxMinCap,
    dumpUpbitRoundTotalMinCap,
    dumpSafeOutflowMinCap,
    dumpEthGasFundedEnabled: input.dumpEthGasFundedEnabled,
    dumpMultiWalletSplitMin,
    dumpUpbitBidWallMinUsd,
    dumpUpbitBidWallDropPct,
    dumpHighFundingAnnPct,
    dumpNegativePremiumPct,
  };
}

export function parsePersistedCapYtAlertConfig(
  raw: unknown,
  onUnknownKeys?: (keys: string[]) => void,
): CapYtAlertConfig {
  return parseCapYtAlertConfig(raw, { allowUnknown: true, fillMissingDefaults: true, onUnknownKeys });
}

export function countActiveCapYtAlertRules(config: CapYtAlertConfig): number {
  let count = 0;
  if (config.morphoNewMarketEnabled) count++;
  if (config.morphoSupplyMinUsd !== null) count++;
  if (config.ptBuyTxMinPt !== null) count++;
  if (config.ptBuy5mMinPt !== null) count++;
  if (config.impliedApyHighPct !== null) count++;
  if (config.impliedApyLowPct !== null) count++;
  if (config.underlyingApyHighPct !== null) count++;
  if (config.underlyingApyLowPct !== null) count++;
  if (config.dumpUpbitDepositTxMinCap !== null) count++;
  if (config.dumpUpbitRoundTotalMinCap !== null) count++;
  if (config.dumpSafeOutflowMinCap !== null) count++;
  if (config.dumpEthGasFundedEnabled) count++;
  if (config.dumpMultiWalletSplitMin !== null) count++;
  if (config.dumpUpbitBidWallMinUsd !== null) count++;
  if (config.dumpUpbitBidWallDropPct !== null) count++;
  if (config.dumpHighFundingAnnPct !== null) count++;
  if (config.dumpNegativePremiumPct !== null) count++;
  return count;
}

const PT_INFRA_ADDRESSES = new Set<string>([
  ZERO_ADDRESS,
  CAP_YT_CONTRACTS.market.toLowerCase(),
  CAP_YT_CONTRACTS.pendleRouter.toLowerCase(),
  CAP_YT_CONTRACTS.pendleLimitOrderRouter.toLowerCase(),
  CAP_YT_CONTRACTS.sy.toLowerCase(),
  CAP_YT_CONTRACTS.yt.toLowerCase(),
]);

const PENDLE_MARKET_LOWER = CAP_YT_CONTRACTS.market.toLowerCase();
const PENDLE_ROUTER_LOWER = CAP_YT_CONTRACTS.pendleRouter.toLowerCase();
const PENDLE_LIMIT_ROUTER_LOWER = CAP_YT_CONTRACTS.pendleLimitOrderRouter.toLowerCase();
const MORPHO_BLUE_LOWER = CAP_YT_CONTRACTS.morphoBlue.toLowerCase();

function bigIntToScaledPt(raw: bigint): number {
  const scaled = Number(raw / 10_000_000_000_000_000n) / 100;
  return Number.isFinite(scaled) ? roundDigits(scaled, 2) : 0;
}

/**
 * 按 txHash 聚合单笔交易内 PT-stcUSD Transfer 净变动，精准区分真实大额买入与加 LP/赎回/套利拆单/普通转账。
 * Morpho Blue 不计入基础设施剔除集，以捕获 Pendle -> Helper -> Morpho Blue 闪贷循环买 PT 入池的巨鲸交易。
 */
export function aggregatePtBuysByTx(events: readonly PtTransferLogEvent[]): AggregatedPtBuyTx[] {
  const groups = new Map<string, { blockNumber: number; items: PtTransferLogEvent[] }>();
  for (const ev of events) {
    if (!ev.txHash || ev.amountPtRaw <= 0n) continue;
    const from = ev.from.toLowerCase();
    const to = ev.to.toLowerCase();
    if (from === to) continue;
    const key = ev.txHash.toLowerCase();
    const g = groups.get(key);
    if (g) {
      g.items.push(ev);
      if (ev.blockNumber > g.blockNumber) g.blockNumber = ev.blockNumber;
    } else {
      groups.set(key, { blockNumber: ev.blockNumber, items: [ev] });
    }
  }

  const out: AggregatedPtBuyTx[] = [];
  for (const [txHash, group] of groups.entries()) {
    const netDelta = new Map<string, bigint>();
    let touchedRouter = false;
    for (const ev of group.items) {
      const from = ev.from.toLowerCase();
      const to = ev.to.toLowerCase();
      if (
        from === PENDLE_ROUTER_LOWER
        || to === PENDLE_ROUTER_LOWER
        || from === PENDLE_LIMIT_ROUTER_LOWER
        || to === PENDLE_LIMIT_ROUTER_LOWER
      ) {
        touchedRouter = true;
      }
      netDelta.set(from, (netDelta.get(from) ?? 0n) - ev.amountPtRaw);
      netDelta.set(to, (netDelta.get(to) ?? 0n) + ev.amountPtRaw);
    }

    let acquiredRaw = 0n;
    let topBuyerAddr: string | null = null;
    let topBuyerDelta = 0n;
    let buyerCount = 0;
    for (const [addr, delta] of netDelta.entries()) {
      if (PT_INFRA_ADDRESSES.has(addr) || delta <= 0n) continue;
      acquiredRaw += delta;
      buyerCount += 1;
      if (delta > topBuyerDelta) {
        topBuyerDelta = delta;
        topBuyerAddr = addr;
      }
    }
    if (acquiredRaw <= 0n || !topBuyerAddr) continue;

    const marketDelta = netDelta.get(PENDLE_MARKET_LOWER) ?? 0n;
    const zeroDelta = netDelta.get(ZERO_ADDRESS) ?? 0n;
    const marketOutflow = marketDelta < 0n ? -marketDelta : 0n;
    const netMinted = zeroDelta < 0n ? -zeroDelta : 0n;
    const buySourceRaw = marketOutflow + netMinted;

    let boughtRaw = 0n;
    if (buySourceRaw > 0n) {
      boughtRaw = acquiredRaw < buySourceRaw ? acquiredRaw : buySourceRaw;
    } else if (touchedRouter && marketDelta <= 0n && zeroDelta <= 0n) {
      boughtRaw = acquiredRaw;
    }
    if (boughtRaw <= 0n) continue;

    const boughtPt = bigIntToScaledPt(boughtRaw);
    if (boughtPt <= 0) continue;

    const isMorphoBuyer = topBuyerAddr === MORPHO_BLUE_LOWER;
    const buyerShort = isMorphoBuyer ? 'Morpho Blue (循环贷/抵押)' : shortHex(topBuyerAddr, 6, 4);
    const routeKind: PtBuyRouteKind = isMorphoBuyer
      ? 'morpho_loop'
      : marketOutflow > 0n && netMinted > 0n
        ? 'amm_mint'
        : marketOutflow > 0n
          ? 'amm'
          : netMinted > 0n
            ? 'mint'
            : 'router_limit';

    const timestamp = group.items[0]?.blockTimestamp;
    out.push({
      txHash,
      txShort: shortHex(txHash, 8, 6),
      blockNumber: group.blockNumber,
      blockTimestamp: timestamp && Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= 8.64e15
        && group.items.every(ev => ev.blockNumber === group.blockNumber && ev.blockTimestamp === timestamp) ? timestamp : null,
      boughtPt,
      buyerShort,
      buyerCount,
      routeKind,
      transferCount: group.items.length,
    });
  }

  return out.sort((a, b) => a.blockNumber - b.blockNumber || (a.txHash < b.txHash ? -1 : 1));
}

function routeKindLabel(kind: PtBuyRouteKind): string {
  switch (kind) {
    case 'amm': return 'Pendle AMM 买入';
    case 'mint': return '铸造/合成买入';
    case 'amm_mint': return 'AMM + 铸造买入';
    case 'morpho_loop': return 'Morpho 循环贷买入';
    case 'router_limit': return 'Router / 限价单买入';
  }
}

function fmtAmount(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '--';
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (Math.abs(v) >= 1_000) return `${Math.round(v).toLocaleString('en-US')}`;
  return v.toFixed(2);
}

function fmtUsd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '--';
  return `$${fmtAmount(v)}`;
}

function fmtPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '--';
  return `${v.toFixed(digits)}%`;
}

function trimMessage(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
}

function errorSummary(error: unknown): string {
  return sanitizeCapYtError(error, '未知错误');
}

interface PtScanCursor extends BlockCursorMeta {
  reportedTxs: string[];
  windowEntries: Map<string, WindowPtBuyEntry>;
  unknownBlockTimes: Map<string, number>;
  incompleteUntil: number;
}

interface BlockCursorMeta {
  lastBlock: number | null;
  minScanBlock: number | null;
}

interface KnownMorphoMarketsMeta {
  initialized: boolean;
  marketIds: string[];
}

function isPtTxHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
}

function restorePtCursor(state: CapYtAlertRuleState | undefined, at: number, triggered: boolean): PtScanCursor {
  const cursor: PtScanCursor = {
    lastBlock: null, minScanBlock: null, reportedTxs: [],
    windowEntries: new Map(), unknownBlockTimes: new Map(), incompleteUntil: 0,
  };
  if (!state && !triggered) return cursor;
  // 旧版本只有游标。有可靠游标可继续增量扫描时，用上次保存时间限定旧窗口缺口。
  const savedAt = state && state.updatedAt > 0 && state.updatedAt <= at ? state.updatedAt : at;
  cursor.incompleteUntil = at + CAP_YT_PT_WINDOW_MS;
  if (state?.lastValue && Number.isSafeInteger(state.lastValue) && state.lastValue > 0) {
    cursor.lastBlock = state.lastValue;
    cursor.minScanBlock = state.lastValue + 1;
    cursor.incompleteUntil = savedAt + CAP_YT_PT_WINDOW_MS;
  }
  if (!state?.meta) return cursor;
  try {
    const parsed = JSON.parse(state.meta) as Record<string, unknown>;
    const { lastBlock, minScanBlock, reportedTxs, windowEntries, unknownBlockTimes, incompleteUntil } = parsed;
    if (Array.isArray(reportedTxs)) cursor.reportedTxs = reportedTxs.filter(isPtTxHash).slice(-MAX_REPORTED_TXS);
    if (typeof lastBlock === 'number' && Number.isSafeInteger(lastBlock) && lastBlock > 0) {
      if (cursor.lastBlock !== null && lastBlock > cursor.lastBlock) return cursor;
      cursor.lastBlock = lastBlock;
      cursor.minScanBlock = typeof minScanBlock === 'number' && Number.isSafeInteger(minScanBlock)
        && minScanBlock > 0 && minScanBlock <= lastBlock + 1 ? minScanBlock : lastBlock + 1;
    }
    if (lastBlock !== cursor.lastBlock || minScanBlock !== cursor.minScanBlock || state.lastValue !== cursor.lastBlock
      || !Array.isArray(windowEntries) || windowEntries.length > MAX_WINDOW_TXS
      || !Array.isArray(unknownBlockTimes) || unknownBlockTimes.length > MAX_PENDING_RETRIES
      || typeof incompleteUntil !== 'number' || !Number.isSafeInteger(incompleteUntil)
      || incompleteUntil < 0 || incompleteUntil > savedAt + CAP_YT_PT_WINDOW_MS) return cursor;
    const entries = new Map<string, WindowPtBuyEntry>();
    const unknown = new Map<string, number>();
    for (const entry of windowEntries) {
      if (!entry || !isPtTxHash(entry.txHash) || entries.has(entry.txHash)
        || !Number.isSafeInteger(entry.at) || entry.at <= 0 || entry.at > savedAt
        || !Number.isFinite(entry.boughtPt) || entry.boughtPt <= 0) return cursor;
      if (entry.at >= at - CAP_YT_PT_WINDOW_MS) entries.set(entry.txHash, entry);
    }
    for (const pair of unknownBlockTimes) {
      if (!Array.isArray(pair) || pair.length !== 2) return cursor;
      const [hash, until] = pair;
      if (!isPtTxHash(hash) || entries.has(hash) || unknown.has(hash)
        || !Number.isSafeInteger(until) || until <= 0 || until > savedAt + CAP_YT_PT_WINDOW_MS) return cursor;
      if (at <= until) unknown.set(hash, until);
    }
    return { ...cursor, windowEntries: entries, unknownBlockTimes: unknown, incompleteUntil };
  } catch {
    return cursor;
  }
}

function parseBlockCursorMeta(raw: string | null): BlockCursorMeta {
  if (!raw) return { lastBlock: null, minScanBlock: null };
  try {
    const parsed = JSON.parse(raw) as { lastBlock?: unknown; minScanBlock?: unknown };
    const lastBlock = typeof parsed.lastBlock === 'number' && Number.isSafeInteger(parsed.lastBlock) && parsed.lastBlock > 0
      ? parsed.lastBlock
      : null;
    const minScanBlock = typeof parsed.minScanBlock === 'number' && Number.isSafeInteger(parsed.minScanBlock) && parsed.minScanBlock > 0
      ? parsed.minScanBlock
      : (lastBlock !== null ? lastBlock + 1 : null);
    return { lastBlock, minScanBlock };
  } catch {
    return { lastBlock: null, minScanBlock: null };
  }
}

function parseKnownMorphoMeta(raw: string | null): KnownMorphoMarketsMeta {
  const coreId = CAP_YT_MORPHO_CORE_MARKET.marketId.toLowerCase();
  const base = new Set<string>([coreId]);
  if (!raw) return { initialized: false, marketIds: [...base] };
  try {
    const parsed = JSON.parse(raw) as { initialized?: unknown; marketIds?: unknown };
    if (Array.isArray(parsed.marketIds)) {
      for (const item of parsed.marketIds) {
        if (typeof item === 'string' && /^0x[0-9a-fA-F]{64}$/.test(item)) {
          base.add(item.toLowerCase());
        }
      }
    }
    return { initialized: parsed.initialized === true, marketIds: [...base].slice(-200) };
  } catch {
    return { initialized: false, marketIds: [...base] };
  }
}

interface CapYtAlertMetric {
  label: string;
  value: string;
  color?: FeishuTextColor;
  sub?: string | null;
  subColor?: FeishuTextColor;
}

interface PendingCapYtAlert {
  at: number;
  kind: CapYtAlertKind;
  severity: CapYtAlertSeverity;
  title: string;
  summary: string;
  metrics: CapYtAlertMetric[];
  detail?: string | null;
  includeMarketFooter?: boolean;
  value: number | null;
  threshold: number | null;
  onSettled?: (delivered: CapYtAlertDelivered) => void;
}

const SEVERITY_PRIORITY: Readonly<Record<CapYtAlertSeverity, number>> = {
  critical: 3,
  warning: 2,
  info: 1,
  recovery: 0,
};

const SEVERITY_TEMPLATE: Readonly<Record<CapYtAlertSeverity, FeishuCardTemplate>> = {
  critical: 'red',
  warning: 'orange',
  info: 'blue',
  recovery: 'green',
};

const SEVERITY_COLOR: Readonly<Record<CapYtAlertSeverity, FeishuTextColor>> = {
  critical: 'red',
  warning: 'orange',
  info: 'blue',
  recovery: 'green',
};

function buildCapYtMarketFooter(snapshot: CapYtSnapshotView | null): unknown[] {
  if (!snapshot) return [];
  const row1: unknown[][] = [];
  const row2: unknown[][] = [];
  if (snapshot.market.impliedApyPct !== null) {
    row1.push(cardMetric('Implied APY', fmtPct(snapshot.market.impliedApyPct, 2), { size: 'normal' }));
  }
  if (snapshot.market.ptPriceUsd !== null || snapshot.market.ytPriceUsd !== null) {
    row1.push(cardMetric(
      'PT / YT 价格',
      `${snapshot.market.ptPriceUsd !== null ? `$${snapshot.market.ptPriceUsd.toFixed(4)}` : '--'} / ${snapshot.market.ytPriceUsd !== null ? `$${snapshot.market.ytPriceUsd.toFixed(4)}` : '--'}`,
      { size: 'normal' },
    ));
  }
  if (snapshot.campaign.ytTotal !== null) {
    row2.push(cardMetric('全网合格 YT', `${fmtAmount(snapshot.campaign.ytTotal)} YT`, { size: 'normal' }));
  }
  if (snapshot.morpho.totalSupplyUsd !== null) {
    row2.push(cardMetric(
      'Morpho 总存款',
      `${fmtUsd(snapshot.morpho.totalSupplyUsd)} (${snapshot.morpho.marketCount} 池)`,
      { size: 'normal' },
    ));
  }
  const inner: unknown[] = [];
  if (row1.length > 0) inner.push(cardColumns(row1, { background: 'grey', flexMode: row1.length === 2 ? 'bisect' : 'none' }));
  if (row2.length > 0) inner.push(cardColumns(row2, { background: 'grey', flexMode: row2.length === 2 ? 'bisect' : 'none' }));
  if (inner.length === 0) return [];
  return [cardDivider(), cardColumns([inner], { background: 'grey', padding: '10px', flexMode: 'none' })];
}

function renderItemElements(item: PendingCapYtAlert, showHeading: boolean): unknown[] {
  const color = SEVERITY_COLOR[item.severity];
  const elements: unknown[] = [];
  if (showHeading) {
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
      { flexMode: item.metrics.length === 2 ? 'bisect' : item.metrics.length === 3 ? 'trisect' : 'none' },
    ));
  } else {
    elements.push(cardText(item.summary, 'normal', item.severity === 'recovery' ? 'green' : 'default'));
  }
  if (item.detail) {
    elements.push(cardText(item.detail, 'notation', 'grey'));
  }
  return elements;
}

function buildGroupCard(
  items: readonly PendingCapYtAlert[],
  snapshot: CapYtSnapshotView | null,
  at: number,
  isRecovery: boolean,
): { text: string; card: FeishuCard } {
  const sorted = isRecovery
    ? [...items]
    : [...items].sort((a, b) => SEVERITY_PRIORITY[b.severity] - SEVERITY_PRIORITY[a.severity]);
  const topSeverity: CapYtAlertSeverity = isRecovery ? 'recovery' : sorted[0]!.severity;
  const multi = sorted.length > 1;
  const headerTitle = isRecovery
    ? (multi ? `Cap YT 监控 · ${sorted.length} 项已恢复` : `Cap YT 监控 · ${sorted[0]!.title}`)
    : (multi ? `Cap YT 监控 · ${sorted.length} 项提醒` : `Cap YT 监控 · ${sorted[0]!.title}`);
  const subtitle = formatFeishuStamp(at);
  const includeFooter = !isRecovery && sorted.some(i => i.includeMarketFooter);
  const footer = includeFooter ? buildCapYtMarketFooter(snapshot) : [];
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

  const omittedNote = (count: number) => cardText(`另有 ${count} 项未展开，请在 Cap YT 页面查看。`, 'notation', 'grey');
  let bodyElements: unknown[] = [];
  let omitted = 0;
  for (let i = 0; i < sorted.length; i++) {
    const itemElements = renderItemElements(sorted[i]!, multi);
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
  if (omitted > 0) bodyElements.push(omittedNote(omitted));
  let card = makeCard([...bodyElements, ...footer]);
  if (utf8ByteLength(JSON.stringify(card)) > MAX_ALERT_CARD_BYTES) {
    card = makeCard(bodyElements);
  }
  if (utf8ByteLength(JSON.stringify(card)) > MAX_ALERT_CARD_BYTES) {
    const only = sorted[0]!;
    card = makeCard([cardText(truncateUtf8(only.summary, 2_048) || only.title, 'normal', SEVERITY_COLOR[only.severity])]);
  }
  const text = trimMessage(
    multi
      ? `【${headerTitle}】${sorted.map(i => `${i.title}：${i.summary}`).join('；')}`
      : `【${headerTitle}】${sorted[0]!.summary}`,
  );
  return { text, card };
}

export interface CapYtAlertEngineOptions {
  store: CapYtAlertPersistence;
  robotName?: string | null;
  notify?: (text: string, card?: FeishuCard) => boolean;
  sendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  onEnabledChange?: (enabled: boolean) => void;
}

export interface CapYtAlertEngine {
  isEnabled(): boolean;
  needsPtScan(): boolean;
  needsMorphoCreateScan(): boolean;
  needsCapDumpScan(activeViewer?: boolean): boolean;
  nextPtScanRange(currentBlock: number, at: number): CapYtScanRange | null;
  nextMorphoCreateScanRange(currentBlock: number, at: number): CapYtScanRange | null;
  nextCapDumpScanRange(currentBlock: number, at: number, activeViewer?: boolean): CapYtScanRange | null;
  beginPollBatch(): void;
  flushPollBatch(snapshot: CapYtSnapshotView, at: number): void;
  recordPtScanResult(result: PtTransferScanResult, snapshot: CapYtSnapshotView, at: number, epoch?: number): void;
  recordPtScanFailure(error: string, at: number, epoch?: number): void;
  recordMorphoCreateResult(result: MorphoCreateScanResult, snapshot: CapYtSnapshotView, at: number, epoch?: number): void;
  recordMorphoCreateFailure(error: string, at: number, epoch?: number): void;
  syncDumpOnchainWallets(reads: readonly OnchainDumpWalletRead[] | undefined, rpcOk: boolean): void;
  evaluateDumpEthGas(rpcOk: boolean, snapshot: CapYtSnapshotView, at: number): void;
  recordCapDumpScanResult(batch: CapDumpScanBatch, snapshot: CapYtSnapshotView, at: number, epoch?: number): void;
  recordCapDumpScanFailure(error: string, at: number, epoch?: number): void;
  buildDumpView(params: { upbit: CapDumpUpbitMarketView; headBlock: number | null; refPriceUsd: number | null; priceOk: boolean }): CapYtDumpMonitorView;
  evaluateSnapshot(snapshot: CapYtSnapshotView, morphoMarkets: readonly CapYtMorphoMarketInput[], morphoDiscoveryComplete: boolean, at: number): void;
  summary(): CapYtAlertsSummary;
  view(): CapYtAlertsView;
  save(body: unknown): CapYtAlertsView;
  testAlert(snapshot: CapYtSnapshotView | null): Promise<{ ok: true; robot: string; sentAt: number }>;
}

interface WindowPtBuyEntry {
  txHash: string;
  at: number;
  boughtPt: number;
}

interface PendingPtBuyRetry {
  tx: AggregatedPtBuyTx;
  attempts: number;
  nextRetryAt: number;
  firstSeenAt: number;
}

interface NewMarketEvidence {
  marketId: string;
  label: string;
  lltvPct: number | null;
  supplyUsd: number | null;
  oracleShort: string | null;
  sourceLabel: string;
}

interface PendingNewMarketRetry extends NewMarketEvidence {
  attempts: number;
  nextRetryAt: number;
  firstSeenAt: number;
}

export function createCapYtAlertEngine(options: CapYtAlertEngineOptions): CapYtAlertEngine {
  const { store, notify, sendTest, onEnabledChange } = options;
  const robotName = options.robotName ?? null;
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));

  let configRecord: CapYtAlertConfigRecord = store.getAlertConfig();
  let ruleStates = new Map<string, CapYtAlertRuleState>();
  let statesLoaded = false;
  let nextRestoreAt = 0;
  let memoryHistory: CapYtAlertHistoryRow[] = store.listAlertHistory(CAP_YT_ALERT_HISTORY_MAX);

  let ptCursor = restorePtCursor(undefined, now(), false);
  let { windowEntries, unknownBlockTimes } = ptCursor;
  let reportedTxSet = new Set<string>();
  let morphoCreateCursor = parseBlockCursorMeta(null);
  let knownMorphoMeta = parseKnownMorphoMeta(null);
  let knownMorphoSet = new Set<string>();

  let scanEpoch = 0;
  let ptScanError: string | null = null;
  let pendingPtBaseline: number | null = null;
  let pendingPtWarning: CapYtAlertRuleState | null = null;
  let ptScanAt: number | null = null;
  let ptScanTruncated = false;

  let morphoCreateOk = true;
  let morphoCreateError: string | null = null;
  const dumpTracker = createCapDumpTracker();
  let dumpScanEpoch = 0;
  let dumpCursorDirty = false;
  let dumpEthGasDirty = false;
  let dumpMarketWindowDirty = false;

  interface PendingDumpEventRetry {
    candidate: DumpEventAlertCandidate;
    attempts: number;
    nextRetryAt: number;
    firstSeenAt: number;
  }
  const pendingDumpEventRetries = new Map<string, PendingDumpEventRetry>();

  // 读取失败与新库空表分开。状态恢复完成前不建立新基线，也不覆盖原有武装状态。
  function ensureStatesLoaded(at: number): boolean {
    if (statesLoaded) return true;
    if (at < nextRestoreAt) return false;
    const saved = store.getAlertStates();
    if (!saved) {
      nextRestoreAt = at + 1_000;
      morphoCreateOk = false;
      morphoCreateError = ptScanError = '告警状态读取失败，等待重新载入';
      return false;
    }
    ruleStates = saved;
    ptCursor = restorePtCursor(saved.get(META_PT_SCAN_CURSOR), at, saved.get('pt_buy_window')?.armed === false);
    ({ windowEntries, unknownBlockTimes } = ptCursor);
    reportedTxSet = new Set(ptCursor.reportedTxs);
    // 没有有效链头时可能已登记本轮扫描失败，稍后恢复读库不能消除该错误。
    if (ptScanAt === null) ptScanError = ptWindowError(at) ?? (ptCursor.lastBlock === null ? null : '等待重启后首次增量扫描');
    morphoCreateCursor = parseBlockCursorMeta(saved.get(META_MORPHO_CREATE_CURSOR)?.meta ?? null);
    knownMorphoMeta = parseKnownMorphoMeta(saved.get(META_KNOWN_MORPHO_MARKETS)?.meta ?? null);
    knownMorphoSet = new Set(knownMorphoMeta.marketIds);
    dumpTracker.restore(
      saved.get(META_CAP_DUMP_CURSOR)?.meta ?? null,
      saved.get(META_CAP_DUMP_ETH_GAS)?.meta ?? null,
      saved.get(META_CAP_DUMP_MARKET_WINDOW)?.meta ?? null,
    );
    // 重启后恢复未成功送达的单笔主力事件告警，防止 reportedEventIds 已去重却丢通知。
    for (const cand of dumpTracker.getPendingEventAlerts()) {
      const retryKey = `${cand.kind}:${cand.eventId}`;
      const seenAt = cand.at > 0 && cand.at <= at ? cand.at : at;
      if (at - seenAt <= PENDING_RETRY_TTL_MS && !pendingDumpEventRetries.has(retryKey)) {
        pendingDumpEventRetries.set(retryKey, {
          candidate: cand,
          attempts: 1,
          nextRetryAt: at,
          firstSeenAt: seenAt,
        });
      }
    }
    morphoCreateOk = true;
    morphoCreateError = null;
    statesLoaded = true;
    return true;
  }
  ensureStatesLoaded(now());

  let lastTestAt = 0;
  const enqueueRetryState = new Map<string, { attempts: number; nextRetryAt: number }>();
  const pendingPtRetries = new Map<string, PendingPtBuyRetry>();
  const pendingNewMarketRetries = new Map<string, PendingNewMarketRetry>();

  let batchOpen = false;
  let batchItems: PendingCapYtAlert[] = [];
  const batchMarkets = new Map<string, NewMarketEvidence>();

  const robotAvailable = (): boolean => Boolean(robotName && notify);

  function ptWindowError(at: number): string | null {
    if (unknownBlockTimes.size) return '部分 PT 交易区块时间未知或异常，未计入近 5 分钟';
    if (ptCursor.incompleteUntil > 0 && at <= ptCursor.incompleteUntil) return '近 5 分钟 PT 扫描记录不完整，暂停恢复判断';
    return null;
  }

  function persistRuleState(state: CapYtAlertRuleState): boolean {
    const saved = store.upsertAlertState(state);
    if (!saved && (state.ruleKey === META_PT_SCAN_CURSOR || state.ruleKey === 'pt_buy_window')) {
      ptScanError = 'PT 扫描或告警状态保存失败，暂停恢复判断';
      // 已经发出的告警仍在本实例内去重，恢复则必须先写入成功。
      if (!state.armed) {
        ruleStates.set(state.ruleKey, state);
        pendingPtWarning = state;
      }
      return false;
    }
    if (
      !saved
      && (
        state.ruleKey === META_CAP_DUMP_CURSOR
        || state.ruleKey === META_CAP_DUMP_ETH_GAS
        || state.ruleKey === META_CAP_DUMP_MARKET_WINDOW
      )
    ) {
      return false;
    }
    ruleStates.set(state.ruleKey, state);
    return true;
  }

  function persistPtCursor(at: number, blocks: BlockCursorMeta = ptCursor): boolean {
    if (ptCursor.reportedTxs.length > MAX_REPORTED_TXS) {
      const removed = ptCursor.reportedTxs.splice(0, ptCursor.reportedTxs.length - MAX_REPORTED_TXS);
      for (const h of removed) reportedTxSet.delete(h);
    }
    const { lastBlock, minScanBlock } = blocks;
    const saved = persistRuleState({
      ruleKey: META_PT_SCAN_CURSOR,
      armed: true,
      lastTriggeredAt: null,
      lastValue: lastBlock,
      meta: JSON.stringify({
        lastBlock, minScanBlock, reportedTxs: ptCursor.reportedTxs,
        windowEntries: [...windowEntries.values()], unknownBlockTimes: [...unknownBlockTimes],
        incompleteUntil: ptCursor.incompleteUntil,
      }),
      updatedAt: at,
    });
    // 游标和窗口同一行原子落盘。写失败保留已见证据，但下一轮仍从旧游标重扫。
    if (saved) {
      ptCursor.lastBlock = lastBlock;
      ptCursor.minScanBlock = minScanBlock;
    }
    return saved;
  }

  function persistMorphoCreateCursor(at: number): void {
    persistRuleState({
      ruleKey: META_MORPHO_CREATE_CURSOR,
      armed: true,
      lastTriggeredAt: null,
      lastValue: morphoCreateCursor.lastBlock,
      meta: JSON.stringify(morphoCreateCursor),
      updatedAt: at,
    });
  }

  function persistKnownMorpho(at: number): void {
    knownMorphoMeta.marketIds = [...knownMorphoSet].slice(-200);
    persistRuleState({
      ruleKey: META_KNOWN_MORPHO_MARKETS,
      armed: true,
      lastTriggeredAt: null,
      lastValue: knownMorphoMeta.marketIds.length,
      meta: JSON.stringify(knownMorphoMeta),
      updatedAt: at,
    });
  }

  function persistDumpCursor(at: number): boolean {
    dumpTracker.setPendingEventAlerts([...pendingDumpEventRetries.values()].map(e => e.candidate));
    const st = dumpTracker.scanStatus(null);
    const saved = persistRuleState({
      ruleKey: META_CAP_DUMP_CURSOR,
      armed: true,
      lastTriggeredAt: null,
      lastValue: st.lastScannedBlock,
      meta: dumpTracker.serializeCursor(),
      updatedAt: at,
    });
    dumpCursorDirty = !saved;
    return saved;
  }

  function persistDumpEthGas(at: number): boolean {
    const saved = persistRuleState({
      ruleKey: META_CAP_DUMP_ETH_GAS,
      armed: true,
      lastTriggeredAt: null,
      lastValue: null,
      meta: dumpTracker.serializeEthGas(),
      updatedAt: at,
    });
    dumpEthGasDirty = !saved;
    return saved;
  }

  function persistDumpMarketWindow(at: number): boolean {
    const saved = persistRuleState({
      ruleKey: META_CAP_DUMP_MARKET_WINDOW,
      armed: true,
      lastTriggeredAt: null,
      lastValue: null,
      meta: dumpTracker.serializeMarketWindow(),
      updatedAt: at,
    });
    dumpMarketWindowDirty = !saved;
    return saved;
  }

  function getRuleState(ruleKey: string, at: number): CapYtAlertRuleState {
    const existing = ruleStates.get(ruleKey);
    if (existing) return existing;
    return {
      ruleKey,
      armed: true,
      lastTriggeredAt: null,
      lastValue: null,
      meta: null,
      updatedAt: at,
    };
  }

  function recordHistory(entry: Omit<CapYtAlertHistoryRow, 'id'>): void {
    const stored = store.appendAlertHistory(entry, CAP_YT_ALERT_HISTORY_MAX);
    const row: CapYtAlertHistoryRow = stored ?? {
      id: (memoryHistory[0]?.id ?? 0) + 1,
      ...entry,
    };
    memoryHistory = [row, ...memoryHistory].slice(0, CAP_YT_ALERT_HISTORY_MAX);
  }

  function deliverGroup(items: readonly PendingCapYtAlert[], snapshot: CapYtSnapshotView | null, at: number, isRecovery: boolean): void {
    if (items.length === 0) return;
    const { text, card } = buildGroupCard(items, snapshot, at, isRecovery);
    let delivered: CapYtAlertDelivered = 'no_robot';
    if (notify && robotName) {
      try {
        delivered = notify(text, card) ? 'sent' : 'failed';
      } catch (error) {
        delivered = 'failed';
        log(`cap-yt-alerts: 飞书推送异常：${errorSummary(error)}`);
      }
    }
    for (const item of items) {
      recordHistory({
        at: item.at,
        kind: item.kind,
        severity: item.severity,
        message: trimMessage(`${item.title}：${item.summary}`),
        value: item.value,
        threshold: item.threshold,
        delivered,
      });
      item.onSettled?.(delivered);
    }
    // 同一张卡片可能包含多笔单笔提醒，成功的去重记录只需连同窗口写入一次。
    if (delivered !== 'failed' && items.some(item => item.kind === 'pt_buy_tx')) persistPtCursor(at);
  }

  function emitAlert(item: PendingCapYtAlert, snapshot: CapYtSnapshotView | null): void {
    if (batchOpen) {
      batchItems.push(item);
      return;
    }
    deliverGroup([item], snapshot, item.at, item.severity === 'recovery');
  }

  function pruneWindow(at: number): void {
    const cutoff = at - CAP_YT_PT_WINDOW_MS;
    for (const [hash, entry] of windowEntries) if (entry.at < cutoff) windowEntries.delete(hash);
    for (const [hash, until] of unknownBlockTimes) if (at > until) unknownBlockTimes.delete(hash);
  }

  function currentWindowStats(at: number): { boughtPt: number; txCount: number } {
    pruneWindow(at);
    let total = 0;
    for (const e of windowEntries.values()) total += e.boughtPt;
    return { boughtPt: roundDigits(total, 2), txCount: windowEntries.size };
  }

  function evaluateThresholdRule(params: {
    ruleKey: string;
    kind: CapYtAlertKind;
    severity?: CapYtAlertSeverity;
    direction: 'gte' | 'lte';
    value: number | null;
    threshold: number | null;
    rearmValue: number | null;
    title: string;
    summary: string;
    recoveryTitle: string;
    recoverySummary: string;
    metrics: CapYtAlertMetric[];
    detail?: string | null;
    snapshot: CapYtSnapshotView;
    cooldownMs: number;
    at: number;
    sourceAvailable?: boolean;
    evidenceComplete?: boolean;
  }): void {
    const {
      ruleKey, kind, severity = 'warning', direction, value, threshold, rearmValue,
      title, summary, recoveryTitle, recoverySummary, metrics, detail, snapshot, cooldownMs, at,
      sourceAvailable = true, evidenceComplete = true,
    } = params;
    if (threshold === null) return;
    const state = getRuleState(ruleKey, at);
    const recoverThreshold = rearmValue === null
      ? threshold
      : direction === 'gte'
        ? Math.min(threshold, rearmValue)
        : Math.max(threshold, rearmValue);
    const initial: AlertHysteresisSnapshot = {
      version: 1,
      active: !state.armed,
      activeSince: !state.armed ? state.lastTriggeredAt : null,
      triggeredValue: !state.armed ? state.lastValue : null,
      triggeredSourceId: null,
      lastNotifiedAt: state.lastTriggeredAt,
      lastRecoveredAt: state.armed ? state.lastTriggeredAt : null,
      lastTransitionAt: state.updatedAt > 0 ? state.updatedAt : null,
      lastTransitionAction: null,
      lastFreshSnapshotTs: null,
      lastObservedAt: null,
      lastValue: state.lastValue,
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
    const machine = createAlertHysteresis({
      direction: direction === 'gte' ? 'above' : 'below',
      triggerThreshold: threshold,
      recoverThreshold,
      cooldownMs: Infinity,
      retriggerCooldownMs: cooldownMs,
    }, initial);
    const evaluation = machine.evaluate({
      value,
      observedAt: at,
      snapshotTs: at,
      sourceAvailable,
      evidenceComplete,
    });
    if (evaluation.action === 'stale_ignored' || evaluation.value === null) return;

    if (evaluation.action === 'triggered') {
      const retry = enqueueRetryState.get(ruleKey);
      if (retry && at < retry.nextRetryAt) return;
      const numericValue = evaluation.value;
      emitAlert({
        at,
        kind,
        severity,
        title,
        summary,
        metrics,
        detail: detail ?? null,
        includeMarketFooter: true,
        value: roundDigits(numericValue, 4),
        threshold,
        onSettled(delivered) {
          if (delivered === 'failed') {
            const prev = enqueueRetryState.get(ruleKey);
            const attempts = (prev?.attempts ?? 0) + 1;
            const backoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
            enqueueRetryState.set(ruleKey, { attempts, nextRetryAt: at + Math.min(backoff, cooldownMs) });
            return;
          }
          enqueueRetryState.delete(ruleKey);
          persistRuleState({
            ruleKey,
            armed: false,
            lastTriggeredAt: at,
            lastValue: roundDigits(numericValue, 4),
            meta: state.meta,
            updatedAt: at,
          });
        },
      }, snapshot);
      return;
    }

    if (evaluation.action === 'recovered' && rearmValue !== null) {
      const numericValue = evaluation.value;
      if (!persistRuleState({
        ruleKey,
        armed: true,
        lastTriggeredAt: state.lastTriggeredAt,
        lastValue: roundDigits(numericValue, 4),
        meta: state.meta,
        updatedAt: at,
      })) return;
      enqueueRetryState.delete(ruleKey);
      if (configRecord.config.notifyRecovery) {
        emitAlert({
          at,
          kind,
          severity: 'recovery',
          title: recoveryTitle,
          summary: recoverySummary,
          metrics: [],
          detail: null,
          includeMarketFooter: false,
          value: roundDigits(numericValue, 4),
          threshold,
        }, snapshot);
      }
    }
  }

  function queuePtBuyAlert(tx: AggregatedPtBuyTx, threshold: number, snapshot: CapYtSnapshotView, at: number): void {
    const estUsd = snapshot.market.ptPriceUsd !== null ? tx.boughtPt * snapshot.market.ptPriceUsd : null;
    const metrics: CapYtAlertMetric[] = [
      {
        label: '单笔买入 PT',
        value: `${fmtAmount(tx.boughtPt)} PT`,
        color: 'orange',
        sub: estUsd !== null ? `估算约 ${fmtUsd(estUsd)}（阈值 ${fmtAmount(threshold)} PT）` : `阈值 ${fmtAmount(threshold)} PT`,
      },
      {
        label: '买方与路径',
        value: routeKindLabel(tx.routeKind),
        sub: `买方 ${tx.buyerShort}${tx.buyerCount > 1 ? ` 等 ${tx.buyerCount} 地址` : ''}`,
      },
    ];
    const summary = `单笔买入 ${fmtAmount(tx.boughtPt)} PT${estUsd !== null ? `（约 ${fmtUsd(estUsd)}）` : ''}，路径 ${routeKindLabel(tx.routeKind)}，买方 ${tx.buyerShort}，交易 ${tx.txShort}`;
    emitAlert({
      at,
      kind: 'pt_buy_tx',
      severity: 'warning',
      title: 'PT-stcUSD 大额买入',
      summary,
      metrics,
      detail: `区块 #${tx.blockNumber} · ${tx.blockTimestamp === null ? '区块时间未知' : new Date(tx.blockTimestamp).toISOString()} · 交易 ${tx.txShort} · 转账条数 ${tx.transferCount}`,
      includeMarketFooter: true,
      value: tx.boughtPt,
      threshold,
      onSettled(delivered) {
        if (delivered === 'failed') {
          const prev = pendingPtRetries.get(tx.txHash);
          const attempts = (prev?.attempts ?? 0) + 1;
          const backoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
          if (pendingPtRetries.size < MAX_PENDING_RETRIES || pendingPtRetries.has(tx.txHash)) {
            pendingPtRetries.set(tx.txHash, {
              tx,
              attempts,
              nextRetryAt: at + backoff,
              firstSeenAt: prev?.firstSeenAt ?? at,
            });
          }
          return;
        }
        pendingPtRetries.delete(tx.txHash);
        if (!reportedTxSet.has(tx.txHash)) {
          reportedTxSet.add(tx.txHash);
          ptCursor.reportedTxs.push(tx.txHash);
        }
      },
    }, snapshot);
  }

  function emitNewMorphoMarketAlert(
    item: NewMarketEvidence,
    snapshot: CapYtSnapshotView,
    at: number,
    flushing = false,
  ): void {
    if (batchOpen && !flushing) {
      const prev = batchMarkets.get(item.marketId);
      const sources = new Set([...(prev?.sourceLabel.split(' + ') ?? []), item.sourceLabel]);
      batchMarkets.set(item.marketId, {
        ...item,
        label: item.sourceLabel === MORPHO_API_SOURCE_LABEL ? item.label : prev?.label ?? item.label,
        lltvPct: item.lltvPct ?? prev?.lltvPct ?? null,
        supplyUsd: item.supplyUsd ?? prev?.supplyUsd ?? null,
        oracleShort: item.oracleShort ?? prev?.oracleShort ?? null,
        sourceLabel: [...sources].sort().join(' + '),
      });
      return;
    }
    const idShort = shortHex(item.marketId, 6, 4);
    const metrics: CapYtAlertMetric[] = [
      {
        label: '新 Morpho 池',
        value: item.label,
        color: 'orange',
        sub: `Market ${idShort} · LLTV ${item.lltvPct !== null ? `${item.lltvPct.toFixed(1)}%` : '--'}`,
      },
      {
        label: '当前总存款',
        value: item.supplyUsd !== null ? fmtUsd(item.supplyUsd) : '尚未读到',
        sub: `来源 ${item.sourceLabel}${item.oracleShort ? ` · Oracle ${item.oracleShort}` : ''}`,
      },
    ];
    const summary = `发现新 PT-stcUSD Morpho 池 ${item.label}（${idShort}，LLTV ${item.lltvPct !== null ? `${item.lltvPct.toFixed(1)}%` : '--'}，存款 ${item.supplyUsd !== null ? fmtUsd(item.supplyUsd) : '尚未读到'}）`;
    emitAlert({
      at,
      kind: 'morpho_new_market',
      severity: 'warning',
      title: 'Morpho 新借贷池上线',
      summary,
      metrics,
      detail: `发现途径：${item.sourceLabel} · 市场短 ID ${idShort}`,
      includeMarketFooter: true,
      value: item.supplyUsd,
      threshold: null,
      onSettled(delivered) {
        if (delivered === 'failed') {
          const prev = pendingNewMarketRetries.get(item.marketId);
          const attempts = (prev?.attempts ?? 0) + 1;
          const backoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
          if (pendingNewMarketRetries.size < MAX_PENDING_RETRIES || pendingNewMarketRetries.has(item.marketId)) {
            pendingNewMarketRetries.set(item.marketId, {
              ...item,
              attempts,
              nextRetryAt: at + backoff,
              firstSeenAt: prev?.firstSeenAt ?? at,
            });
          }
          return;
        }
        pendingNewMarketRetries.delete(item.marketId);
        if (!knownMorphoSet.has(item.marketId)) {
          knownMorphoSet.add(item.marketId);
          persistKnownMorpho(at);
        }
      },
    }, snapshot);
  }

  function dumpAlertConfig(): DumpAlertThresholdConfig {
    const cfg = configRecord.config;
    return {
      enabled: cfg.enabled,
      dumpUpbitDepositTxMinCap: cfg.dumpUpbitDepositTxMinCap,
      dumpUpbitRoundTotalMinCap: cfg.dumpUpbitRoundTotalMinCap,
      dumpSafeOutflowMinCap: cfg.dumpSafeOutflowMinCap,
      dumpEthGasFundedEnabled: cfg.dumpEthGasFundedEnabled,
      dumpMultiWalletSplitMin: cfg.dumpMultiWalletSplitMin,
      dumpUpbitBidWallMinUsd: cfg.dumpUpbitBidWallMinUsd,
      dumpUpbitBidWallDropPct: cfg.dumpUpbitBidWallDropPct,
      dumpHighFundingAnnPct: cfg.dumpHighFundingAnnPct,
      dumpNegativePremiumPct: cfg.dumpNegativePremiumPct,
      cooldownMinutes: cfg.cooldownMinutes,
      hysteresisPct: cfg.hysteresisPct,
    };
  }

  function queueDumpEventAlert(cand: DumpEventAlertCandidate, snapshot: CapYtSnapshotView, at: number): void {
    const retryKey = `${cand.kind}:${cand.eventId}`;
    const refPrice = snapshot.dump?.upbit.refPriceUsd ?? (snapshot.sources.price.ok ? snapshot.market.capPriceUsd : null);
    const estUsd = refPrice !== null ? cand.amountCap * refPrice : null;
    const isDeposit = cand.kind === 'dump_upbit_deposit_tx';
    const title = isDeposit
      ? (cand.viaTwoHop ? '主力两跳充币 Upbit（新通道）' : '主力大额充币 Upbit')
      : '主力 Safe 多签大额转出';
    const summary = isDeposit
      ? `${cand.srcLabel} 向 ${cand.dstLabel} 充入 ${fmtAmount(cand.amountCap)} CAP${estUsd !== null ? `（约 ${fmtUsd(estUsd)}）` : ''}，交易 ${cand.txShort}`
      : `${cand.srcLabel} 向 ${cand.dstLabel} 转出 ${fmtAmount(cand.amountCap)} CAP${estUsd !== null ? `（约 ${fmtUsd(estUsd)}）` : ''}，交易 ${cand.txShort}`;
    const metrics: CapYtAlertMetric[] = [
      {
        label: isDeposit ? '单笔充 Upbit' : 'Safe 转出量',
        value: `${fmtAmount(cand.amountCap)} CAP`,
        color: isDeposit ? 'red' : 'orange',
        sub: estUsd !== null ? `约 ${fmtUsd(estUsd)} · 阈值 ${fmtAmount(cand.threshold)} CAP` : `阈值 ${fmtAmount(cand.threshold)} CAP`,
      },
      {
        label: '流向与去向',
        value: cand.dstLabel,
        sub: `来源 ${cand.srcLabel}${cand.viaTwoHop ? ' · 两跳归集发现' : ''}`,
      },
    ];
    emitAlert({
      at,
      kind: cand.kind,
      severity: isDeposit ? 'critical' : 'warning',
      title,
      summary,
      metrics,
      detail: `区块 #${cand.blockNumber} · 交易 ${cand.txShort} · 本轮累计充 Upbit ${fmtAmount(dumpTracker.depositedCap())} CAP`,
      includeMarketFooter: false,
      value: cand.amountCap,
      threshold: cand.threshold,
      onSettled(delivered) {
        if (delivered === 'failed') {
          const prev = pendingDumpEventRetries.get(retryKey);
          const attempts = (prev?.attempts ?? 0) + 1;
          const backoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
          if (pendingDumpEventRetries.size < MAX_PENDING_RETRIES || pendingDumpEventRetries.has(retryKey)) {
            pendingDumpEventRetries.set(retryKey, {
              candidate: cand,
              attempts,
              nextRetryAt: at + backoff,
              firstSeenAt: prev?.firstSeenAt ?? at,
            });
            persistDumpCursor(at);
          }
          return;
        }
        if (pendingDumpEventRetries.delete(retryKey)) {
          persistDumpCursor(at);
        }
      },
    }, snapshot);
  }

  function queueDumpEthGasAlert(cand: DumpEthGasAlertCandidate, snapshot: CapYtSnapshotView, at: number): void {
    const retryKey = `dump_eth_gas:${cand.walletKey}`;
    const retry = enqueueRetryState.get(retryKey);
    if (retry && at < retry.nextRetryAt) return;
    const cooldownMs = configRecord.config.cooldownMinutes * 60_000;
    const refPrice = snapshot.dump?.upbit.refPriceUsd ?? (snapshot.sources.price.ok ? snapshot.market.capPriceUsd : null);
    const estUsd = cand.capBalance !== null && refPrice !== null ? cand.capBalance * refPrice : null;
    emitAlert({
      at,
      kind: 'dump_eth_gas_funded',
      severity: 'critical',
      title: `休眠分仓收到 ETH Gas（${cand.roleLabel}）`,
      summary: `${cand.roleLabel} (${cand.addrShort}) ETH 余额升至 ${cand.ethBalance.toFixed(4)} ETH，当前持有 ${cand.capBalance !== null ? `${fmtAmount(cand.capBalance)} CAP` : '--'}${estUsd !== null ? `（约 ${fmtUsd(estUsd)}）` : ''}，疑似准备转币充所`,
      metrics: [
        { label: '当前 ETH Gas', value: `${cand.ethBalance.toFixed(4)} ETH`, color: 'red', sub: '触发门槛 ≥0.005 ETH' },
        { label: '仓内待动用 CAP', value: cand.capBalance !== null ? `${fmtAmount(cand.capBalance)} CAP` : '--', color: 'orange', sub: estUsd !== null ? `约 ${fmtUsd(estUsd)} · ${cand.addrShort}` : cand.addrShort },
      ],
      detail: '历史上主力在向 Upbit 批量转币前均先向空 Gas 分仓转入 0.01–0.05 ETH 作为手续费',
      includeMarketFooter: false,
      value: cand.ethBalance,
      threshold: 0.005,
      onSettled(delivered) {
        if (delivered === 'failed') {
          const prev = enqueueRetryState.get(retryKey);
          const attempts = (prev?.attempts ?? 0) + 1;
          const backoff = ENQUEUE_RETRY_BACKOFFS_MS[Math.min(attempts - 1, ENQUEUE_RETRY_BACKOFFS_MS.length - 1)]!;
          enqueueRetryState.set(retryKey, { attempts, nextRetryAt: at + Math.min(backoff, cooldownMs) });
          return;
        }
        enqueueRetryState.delete(retryKey);
        if (dumpTracker.markEthGasAlertSettled(cand.walletKey, true, at)) {
          persistDumpEthGas(at);
        }
      },
    }, snapshot);
  }

  function applyDumpThresholdChecks(checks: readonly DumpThresholdCheck[], snapshot: CapYtSnapshotView, at: number): void {
    const cooldownMs = configRecord.config.cooldownMinutes * 60_000;
    for (const check of checks) {
      const severity: CapYtAlertSeverity = check.kind === 'dump_high_positive_funding' ? 'warning' : 'critical';
      evaluateThresholdRule({
        ruleKey: check.ruleKey,
        kind: check.kind,
        severity,
        direction: check.direction,
        value: check.value,
        threshold: check.threshold,
        rearmValue: check.rearmValue,
        title: check.title,
        summary: check.summary,
        recoveryTitle: check.recoveryTitle,
        recoverySummary: check.recoverySummary,
        metrics: check.metrics,
        detail: check.detail,
        snapshot,
        cooldownMs,
        at,
        sourceAvailable: check.sourceAvailable,
        evidenceComplete: check.evidenceComplete,
      });
    }
  }

  function flushPendingRetries(snapshot: CapYtSnapshotView, at: number): void {
    const cfg = configRecord.config;
    if (cfg.ptBuyTxMinPt !== null) {
      for (const [txHash, entry] of pendingPtRetries.entries()) {
        if (at - entry.firstSeenAt > PENDING_RETRY_TTL_MS || reportedTxSet.has(txHash)) {
          pendingPtRetries.delete(txHash);
          continue;
        }
        if (at >= entry.nextRetryAt && entry.tx.boughtPt >= cfg.ptBuyTxMinPt) {
          queuePtBuyAlert(entry.tx, cfg.ptBuyTxMinPt, snapshot, at);
        }
      }
    }
    if (cfg.morphoNewMarketEnabled) {
      for (const [marketId, entry] of pendingNewMarketRetries.entries()) {
        if (at - entry.firstSeenAt > PENDING_RETRY_TTL_MS || knownMorphoSet.has(marketId)) {
          pendingNewMarketRetries.delete(marketId);
          continue;
        }
        if (at >= entry.nextRetryAt) {
          emitNewMorphoMarketAlert(entry, snapshot, at);
        }
      }
    }
    for (const [retryKey, entry] of pendingDumpEventRetries.entries()) {
      if (at - entry.firstSeenAt > PENDING_RETRY_TTL_MS) {
        pendingDumpEventRetries.delete(retryKey);
        continue;
      }
      const enabledThreshold = entry.candidate.kind === 'dump_upbit_deposit_tx'
        ? cfg.dumpUpbitDepositTxMinCap
        : cfg.dumpSafeOutflowMinCap;
      if (enabledThreshold === null || entry.candidate.amountCap < enabledThreshold) {
        pendingDumpEventRetries.delete(retryKey);
        continue;
      }
      if (at >= entry.nextRetryAt) {
        queueDumpEventAlert({ ...entry.candidate, threshold: enabledThreshold }, snapshot, at);
      }
    }
  }

  return {
    isEnabled() {
      return configRecord.config.enabled;
    },
    needsPtScan() {
      const cfg = configRecord.config;
      return cfg.enabled && (cfg.ptBuyTxMinPt !== null || cfg.ptBuy5mMinPt !== null);
    },
    needsMorphoCreateScan() {
      const cfg = configRecord.config;
      return cfg.enabled && cfg.morphoNewMarketEnabled;
    },
    needsCapDumpScan(activeViewer = false) {
      const cfg = configRecord.config;
      if (activeViewer) return true;
      return cfg.enabled && (
        cfg.dumpUpbitDepositTxMinCap !== null
        || cfg.dumpUpbitRoundTotalMinCap !== null
        || cfg.dumpSafeOutflowMinCap !== null
        || cfg.dumpMultiWalletSplitMin !== null
      );
    },
    nextPtScanRange(currentBlock, at) {
      if (!this.needsPtScan() || !Number.isSafeInteger(currentBlock) || currentBlock <= 0) return null;
      if (!ensureStatesLoaded(at)) return null;
      if (ptCursor.lastBlock === null) {
        pendingPtBaseline ??= currentBlock;
        if (ptCursor.incompleteUntil > 0 || ruleStates.get('pt_buy_window')?.armed === false) {
          ptCursor.incompleteUntil = at + CAP_YT_PT_WINDOW_MS;
        }
        if (!persistPtCursor(at, { lastBlock: pendingPtBaseline, minScanBlock: pendingPtBaseline + 1 })) return null;
        pendingPtBaseline = null;
        ptScanError = ptWindowError(at);
      }
      if (ptCursor.lastBlock === null || currentBlock <= ptCursor.lastBlock) return null;
      const minBlock = ptCursor.minScanBlock ?? (ptCursor.lastBlock + 1);
      const overlapStart = Math.max(1, ptCursor.lastBlock - CAP_YT_LOG_OVERLAP_BLOCKS + 1);
      const fromBlock = Math.max(minBlock, overlapStart);
      if (fromBlock > currentBlock) return null;
      return { fromBlock, toBlock: currentBlock, epoch: scanEpoch };
    },
    nextMorphoCreateScanRange(currentBlock, at) {
      if (!this.needsMorphoCreateScan() || !Number.isSafeInteger(currentBlock) || currentBlock <= 0) return null;
      if (!ensureStatesLoaded(at)) return null;
      if (morphoCreateCursor.lastBlock === null) {
        morphoCreateCursor = { lastBlock: currentBlock, minScanBlock: currentBlock + 1 };
        morphoCreateOk = true;
        morphoCreateError = null;
        persistMorphoCreateCursor(at);
        return null;
      }
      if (currentBlock <= morphoCreateCursor.lastBlock) return null;
      const minBlock = morphoCreateCursor.minScanBlock ?? (morphoCreateCursor.lastBlock + 1);
      const overlapStart = Math.max(1, morphoCreateCursor.lastBlock - CAP_YT_LOG_OVERLAP_BLOCKS + 1);
      const fromBlock = Math.max(minBlock, overlapStart);
      if (fromBlock > currentBlock) return null;
      return { fromBlock, toBlock: currentBlock, epoch: scanEpoch };
    },
    nextCapDumpScanRange(currentBlock, at, activeViewer = false) {
      if (!this.needsCapDumpScan(activeViewer) || !Number.isSafeInteger(currentBlock) || currentBlock <= 0) return null;
      if (!ensureStatesLoaded(at)) return null;
      const beforeBlock = dumpTracker.scanStatus(currentBlock).lastScannedBlock;
      const range = dumpTracker.nextScanRange(currentBlock, at, dumpScanEpoch);
      const afterBlock = dumpTracker.scanStatus(currentBlock).lastScannedBlock;
      if (beforeBlock !== afterBlock) {
        persistDumpCursor(at);
      }
      return range;
    },
    beginPollBatch() {
      batchOpen = true;
      batchMarkets.clear();
      batchItems = [];
    },
    flushPollBatch(snapshot, at) {
      for (const market of batchMarkets.values()) emitNewMorphoMarketAlert(market, snapshot, at, true);
      const items = batchItems;
      batchItems = [];
      batchOpen = false;
      batchMarkets.clear();
      if (items.length === 0) return;
      const alerts = items.filter(i => i.severity !== 'recovery');
      const recoveries = items.filter(i => i.severity === 'recovery');
      deliverGroup(alerts, snapshot, at, false);
      deliverGroup(recoveries, snapshot, at, true);
    },
    recordPtScanResult(result, snapshot, at, epoch) {
      if (epoch !== undefined && epoch !== scanEpoch) return;
      const cfg = configRecord.config;
      if (!this.needsPtScan() || !ensureStatesLoaded(at)) return;
      ptScanAt = at;
      ptScanTruncated = result.truncated;
      pruneWindow(at);
      if (result.truncated || result.droppedBlocks > 0) {
        ptCursor.incompleteUntil = Math.max(ptCursor.incompleteUntil, at + CAP_YT_PT_WINDOW_MS);
      }

      const buys = aggregatePtBuysByTx(result.events);
      for (const tx of buys) {
        if (tx.blockTimestamp === null || !Number.isFinite(tx.blockTimestamp) || tx.blockTimestamp > at) {
          if (!windowEntries.has(tx.txHash) && !unknownBlockTimes.has(tx.txHash)) {
            if (unknownBlockTimes.size < MAX_PENDING_RETRIES) unknownBlockTimes.set(tx.txHash, at + CAP_YT_PT_WINDOW_MS);
            else ptCursor.incompleteUntil = Math.max(ptCursor.incompleteUntil, at + CAP_YT_PT_WINDOW_MS);
          }
        } else {
          unknownBlockTimes.delete(tx.txHash);
          if (tx.blockTimestamp >= at - CAP_YT_PT_WINDOW_MS && !windowEntries.has(tx.txHash)) {
            if (windowEntries.size < MAX_WINDOW_TXS) {
              windowEntries.set(tx.txHash, { txHash: tx.txHash, at: tx.blockTimestamp, boughtPt: tx.boughtPt });
            } else {
              ptCursor.incompleteUntil = Math.max(ptCursor.incompleteUntil, tx.blockTimestamp + CAP_YT_PT_WINDOW_MS);
            }
          }
        }
      }
      ptScanError = ptWindowError(at);
      if (pendingPtWarning && !persistRuleState(pendingPtWarning)) return;
      pendingPtWarning = null;
      if (!persistPtCursor(at, {
        lastBlock: Math.max(result.scannedToBlock, ptCursor.lastBlock ?? 0),
        minScanBlock: ptCursor.minScanBlock ?? result.scannedFromBlock,
      })) return;

      for (const tx of buys) {
        if (
          cfg.ptBuyTxMinPt !== null
          && tx.boughtPt >= cfg.ptBuyTxMinPt
          && !reportedTxSet.has(tx.txHash)
          && !pendingPtRetries.has(tx.txHash)
        ) {
          queuePtBuyAlert(tx, cfg.ptBuyTxMinPt, snapshot, at);
        }
      }

      const win = currentWindowStats(at);
      if (cfg.ptBuy5mMinPt !== null) {
        const threshold = cfg.ptBuy5mMinPt;
        const lowerBound = ptScanError ? '至少 ' : '';
        const rearm = cfg.hysteresisPct > 0
          ? threshold * (1 - Math.min(50, cfg.hysteresisPct) / 100)
          : threshold - 0.01;
        const estUsd = snapshot.market.ptPriceUsd !== null ? win.boughtPt * snapshot.market.ptPriceUsd : null;
        evaluateThresholdRule({
          ruleKey: 'pt_buy_window',
          kind: 'pt_buy_window',
          direction: 'gte',
          value: win.boughtPt,
          threshold,
          rearmValue: rearm,
          title: '5 分钟累计大额买 PT',
          summary: `近 5 分钟累计净买入 ${lowerBound}${fmtAmount(win.boughtPt)} PT（${win.txCount} 笔${estUsd !== null ? `，约 ${fmtUsd(estUsd)}` : ''}），触发阈值 ${fmtAmount(threshold)} PT`,
          recoveryTitle: '5 分钟累计买 PT 已回落',
          recoverySummary: `近 5 分钟累计买入回落至 ${fmtAmount(win.boughtPt)} PT（低于阈值 ${fmtAmount(threshold)} PT）`,
          metrics: [
            {
              label: '5 分钟累计买入',
              value: `${lowerBound}${fmtAmount(win.boughtPt)} PT`,
              color: 'orange',
              sub: estUsd !== null ? `约 ${fmtUsd(estUsd)} · ${win.txCount} 笔交易` : `${win.txCount} 笔交易`,
            },
            {
              label: '告警阈值',
              value: `${fmtAmount(threshold)} PT`,
              sub: `冷却 ${cfg.cooldownMinutes} 分钟`,
            },
          ],
          snapshot,
          cooldownMs: cfg.cooldownMinutes * 60_000,
          at,
          // L228：扫描异常时仅当已知下限已达阈值才允许触发；低于阈值时视为证据不完整，严禁误报恢复。
          evidenceComplete: !ptScanError || win.boughtPt >= threshold,
        });
      }
    },
    recordPtScanFailure(error, at, epoch) {
      if (epoch !== undefined && epoch !== scanEpoch) return;
      ptScanError = error.slice(0, 180) || 'PT 扫描失败';
      ptScanAt = at;
    },
    recordMorphoCreateResult(result, snapshot, at, epoch) {
      if (epoch !== undefined && epoch !== scanEpoch) return;
      if (!ensureStatesLoaded(at)) return;
      const cfg = configRecord.config;
      if (result.truncated || result.droppedBlocks > 0) {
        morphoCreateOk = false;
        morphoCreateError = `Morpho 建池扫描跳过 ${result.droppedBlocks} 个历史区块，等待 Morpho REST 全量对账`;
      } else if (!morphoCreateError || !morphoCreateError.startsWith('Morpho 建池扫描跳过 ')) {
        morphoCreateOk = true;
        morphoCreateError = null;
      }
      if (morphoCreateCursor.lastBlock === null || result.scannedToBlock > morphoCreateCursor.lastBlock) {
        morphoCreateCursor.lastBlock = result.scannedToBlock;
        persistMorphoCreateCursor(at);
      }
      if (!cfg.enabled || !cfg.morphoNewMarketEnabled) return;

      for (const ev of result.events) {
        const idLower = ev.marketId.toLowerCase();
        if (knownMorphoSet.has(idLower) || pendingNewMarketRetries.has(idLower)) continue;
        const loanLabel = ev.loanToken.toLowerCase() === CAP_YT_CONTRACTS.usdc.toLowerCase()
          ? 'USDC'
          : shortHex(ev.loanToken, 6, 4);
        emitNewMorphoMarketAlert({
          marketId: idLower,
          label: `PT-stcUSD / ${loanLabel}`,
          lltvPct: roundDigits(ev.lltv * 100, 2),
          supplyUsd: null,
          oracleShort: shortHex(ev.oracle, 6, 4),
          sourceLabel: `链上 CreateMarket (#${ev.blockNumber})`,
        }, snapshot, at);
      }
    },
    recordMorphoCreateFailure(error, _at, epoch) {
      if (epoch !== undefined && epoch !== scanEpoch) return;
      morphoCreateOk = false;
      morphoCreateError = error.slice(0, 180);
    },
    syncDumpOnchainWallets(reads, rpcOk) {
      dumpTracker.syncOnchainWallets(reads, rpcOk);
    },
    evaluateDumpEthGas(rpcOk, snapshot, at) {
      if (!ensureStatesLoaded(at)) return;
      const res = dumpTracker.evaluateEthGas(rpcOk, dumpAlertConfig(), at);
      if (res.gasDirty || dumpEthGasDirty) persistDumpEthGas(at);
      for (const cand of res.gasAlerts) {
        queueDumpEthGasAlert(cand, snapshot, at);
      }
    },
    recordCapDumpScanResult(batch, snapshot, at, epoch) {
      if (epoch !== undefined && epoch !== dumpScanEpoch) return;
      if (!ensureStatesLoaded(at)) return;
      const res = dumpTracker.recordScanResult(batch, dumpAlertConfig(), at);
      if (res.cursorDirty || dumpCursorDirty) persistDumpCursor(at);
      for (const cand of res.eventAlerts) {
        queueDumpEventAlert(cand, snapshot, at);
      }
      applyDumpThresholdChecks(res.thresholdChecks, snapshot, at);
    },
    recordCapDumpScanFailure(error, at, epoch) {
      if (epoch !== undefined && epoch !== dumpScanEpoch) return;
      dumpTracker.recordScanFailure(error, at);
    },
    buildDumpView(params) {
      return dumpTracker.buildView(params);
    },
    evaluateSnapshot(snapshot, morphoMarkets, morphoDiscoveryComplete, at) {
      if (!ensureStatesLoaded(at)) return;
      const cfg = configRecord.config;
      if (morphoDiscoveryComplete && snapshot.sources.morpho.ok && morphoCreateError?.startsWith('Morpho 建池扫描跳过 ')) {
        morphoCreateOk = true;
        morphoCreateError = null;
      }
      // 首次成功读取 Morpho REST 时静默纳入既有市场建立基线，避免对已部署的测试池或历史池误报“新池上线”
      if (morphoDiscoveryComplete && !knownMorphoMeta.initialized) {
        for (const m of morphoMarkets) {
          const id = m.marketId.toLowerCase();
          if (!batchMarkets.has(id) && !pendingNewMarketRetries.has(id)) knownMorphoSet.add(id);
        }
        knownMorphoMeta.initialized = true;
        persistKnownMorpho(at);
      }
      if (dumpCursorDirty) persistDumpCursor(at);
      if (dumpEthGasDirty) persistDumpEthGas(at);
      const dumpMarketRes = dumpTracker.evaluateMarket(snapshot, dumpAlertConfig(), at);
      if (dumpMarketRes.marketDirty || dumpMarketWindowDirty) persistDumpMarketWindow(at);
      if (!cfg.enabled) return;

      flushPendingRetries(snapshot, at);
      applyDumpThresholdChecks(dumpMarketRes.thresholdChecks, snapshot, at);

      const cooldownMs = cfg.cooldownMinutes * 60_000;
      const hyst = cfg.hysteresisPct;

      // 1a. Morpho 新借贷池（Morpho REST 发现路径，补充链上 CreateMarket；源失效时不凭旧缓存误报）
      if (cfg.morphoNewMarketEnabled && knownMorphoMeta.initialized && snapshot.sources.morpho.ok) {
        for (const m of morphoMarkets) {
          const idLower = m.marketId.toLowerCase();
          if (knownMorphoSet.has(idLower) || pendingNewMarketRetries.has(idLower)) continue;
          emitNewMorphoMarketAlert({
            marketId: idLower,
            label: m.label,
            lltvPct: m.lltv !== null ? roundDigits(m.lltv * 100, 2) : null,
            supplyUsd: m.supplyUsd,
            oracleShort: m.oracle ? shortHex(m.oracle, 6, 4) : null,
            sourceLabel: m.source === 'onchain' ? '链上核心池' : MORPHO_API_SOURCE_LABEL,
          }, snapshot, at);
        }
      }

      // 1b. Morpho 借贷池流动性激活（总存款 USD 达标；仅当 Morpho 数据源有效时评估，API 降级时仅评估链上实时核心池）
      if (cfg.morphoSupplyMinUsd !== null && snapshot.sources.morpho.ok) {
        const discoveryFresh = morphoDiscoveryComplete || !snapshot.sources.morpho.error;
        const threshold = cfg.morphoSupplyMinUsd;
        const rearm = hyst > 0 ? threshold * (1 - Math.min(50, hyst) / 100) : threshold - 0.01;
        for (const m of morphoMarkets) {
          if (!discoveryFresh && (!m.isCore || !snapshot.sources.rpc.ok)) continue;
          if (m.supplyUsd === null || !Number.isFinite(m.supplyUsd)) continue;
          const idShort = shortHex(m.marketId, 6, 4);
          const lltvText = m.lltv !== null ? `${(m.lltv * 100).toFixed(0)}%` : '--';
          const utilText = m.utilization !== null ? `${(m.utilization * 100).toFixed(1)}%` : '--';
          evaluateThresholdRule({
            ruleKey: `morpho_liq:${m.marketId.toLowerCase()}`,
            kind: 'morpho_liquidity_active',
            direction: 'gte',
            value: m.supplyUsd,
            threshold,
            rearmValue: rearm,
            title: `Morpho 池流动性激活 (${m.label})`,
            summary: `${m.label}（${idShort}，LLTV ${lltvText}）总存款达 ${fmtUsd(m.supplyUsd)}（阈值 ${fmtUsd(threshold)}），已借 ${fmtUsd(m.borrowUsd)}，利用率 ${utilText}`,
            recoveryTitle: `Morpho 池存款回落 (${m.label})`,
            recoverySummary: `${m.label}（${idShort}）总存款回落至 ${fmtUsd(m.supplyUsd)}（低于阈值 ${fmtUsd(threshold)}）`,
            metrics: [
              {
                label: '池子总存款',
                value: fmtUsd(m.supplyUsd),
                color: 'orange',
                sub: `激活阈值 ${fmtUsd(threshold)} · LLTV ${lltvText}`,
              },
              {
                label: '已借 / 利用率',
                value: `${fmtUsd(m.borrowUsd)} (${utilText})`,
                sub: `Market ${idShort}${m.borrowApy !== null ? ` · 借息 ${(m.borrowApy * 100).toFixed(2)}%` : ''}`,
              },
            ],
            detail: `池子 ${m.label} (${idShort}) · 数据源 ${m.source}`,
            snapshot,
            cooldownMs,
            at,
          });
        }
      }

      // 3. Pendle APY 阈值监控（仅当 Pendle 数据源正常时评估，避免旧数据误报）
      if (snapshot.sources.pendle.ok) {
        const imp = snapshot.market.impliedApyPct;
        if (cfg.impliedApyHighPct !== null && imp !== null) {
          const th = cfg.impliedApyHighPct;
          const rearm = hyst > 0 ? th - hyst : th - 0.0001;
          evaluateThresholdRule({
            ruleKey: 'implied_apy_high',
            kind: 'implied_apy_high',
            direction: 'gte',
            value: imp,
            threshold: th,
            rearmValue: rearm,
            title: 'Pendle Implied APY 达到上限',
            summary: `PT-stcUSD Implied APY 升至 ${fmtPct(imp, 2)}（≥ 上限 ${fmtPct(th, 2)}），YT 价格 ${snapshot.market.ytPriceUsd !== null ? `$${snapshot.market.ytPriceUsd.toFixed(5)}` : '--'}`,
            recoveryTitle: 'Pendle Implied APY 回落至上限下方',
            recoverySummary: `Implied APY 回落至 ${fmtPct(imp, 2)}（上限 ${fmtPct(th, 2)}）`,
            metrics: [
              { label: '当前 Implied APY', value: fmtPct(imp, 2), color: 'orange', sub: `上限阈值 ${fmtPct(th, 2)}` },
              { label: 'Underlying APY', value: fmtPct(snapshot.market.underlyingApyPct, 2), sub: `剩余 ${snapshot.campaign.daysLeft.toFixed(1)} 天` },
            ],
            snapshot,
            cooldownMs,
            at,
          });
        }
        if (cfg.impliedApyLowPct !== null && imp !== null) {
          const th = cfg.impliedApyLowPct;
          const rearm = hyst > 0 ? th + hyst : th + 0.0001;
          evaluateThresholdRule({
            ruleKey: 'implied_apy_low',
            kind: 'implied_apy_low',
            direction: 'lte',
            value: imp,
            threshold: th,
            rearmValue: rearm,
            title: 'Pendle Implied APY 触及下限',
            summary: `PT-stcUSD Implied APY 降至 ${fmtPct(imp, 2)}（≤ 下限 ${fmtPct(th, 2)}），YT 价格 ${snapshot.market.ytPriceUsd !== null ? `$${snapshot.market.ytPriceUsd.toFixed(5)}` : '--'}`,
            recoveryTitle: 'Pendle Implied APY 回升至下限上方',
            recoverySummary: `Implied APY 回升至 ${fmtPct(imp, 2)}（下限 ${fmtPct(th, 2)}）`,
            metrics: [
              { label: '当前 Implied APY', value: fmtPct(imp, 2), color: 'orange', sub: `下限阈值 ${fmtPct(th, 2)}` },
              { label: 'Underlying APY', value: fmtPct(snapshot.market.underlyingApyPct, 2), sub: `剩余 ${snapshot.campaign.daysLeft.toFixed(1)} 天` },
            ],
            snapshot,
            cooldownMs,
            at,
          });
        }

        const und = snapshot.market.underlyingApyPct;
        if (cfg.underlyingApyHighPct !== null && und !== null) {
          const th = cfg.underlyingApyHighPct;
          const rearm = hyst > 0 ? th - hyst : th - 0.0001;
          evaluateThresholdRule({
            ruleKey: 'underlying_apy_high',
            kind: 'underlying_apy_high',
            direction: 'gte',
            value: und,
            threshold: th,
            rearmValue: rearm,
            title: 'Underlying APY 达到上限',
            summary: `stcUSD Underlying APY 升至 ${fmtPct(und, 2)}（≥ 上限 ${fmtPct(th, 2)}）`,
            recoveryTitle: 'Underlying APY 回落至上限下方',
            recoverySummary: `Underlying APY 回落至 ${fmtPct(und, 2)}（上限 ${fmtPct(th, 2)}）`,
            metrics: [
              { label: '当前 Underlying APY', value: fmtPct(und, 2), color: 'orange', sub: `上限阈值 ${fmtPct(th, 2)}` },
              { label: 'Implied APY', value: fmtPct(imp, 2), sub: `剩余 ${snapshot.campaign.daysLeft.toFixed(1)} 天` },
            ],
            snapshot,
            cooldownMs,
            at,
          });
        }
        if (cfg.underlyingApyLowPct !== null && und !== null) {
          const th = cfg.underlyingApyLowPct;
          const rearm = hyst > 0 ? th + hyst : th + 0.0001;
          evaluateThresholdRule({
            ruleKey: 'underlying_apy_low',
            kind: 'underlying_apy_low',
            direction: 'lte',
            value: und,
            threshold: th,
            rearmValue: rearm,
            title: 'Underlying APY 触及下限',
            summary: `stcUSD Underlying APY 降至 ${fmtPct(und, 2)}（≤ 下限 ${fmtPct(th, 2)}）`,
            recoveryTitle: 'Underlying APY 回升至下限上方',
            recoverySummary: `Underlying APY 回升至 ${fmtPct(und, 2)}（下限 ${fmtPct(th, 2)}）`,
            metrics: [
              { label: '当前 Underlying APY', value: fmtPct(und, 2), color: 'orange', sub: `下限阈值 ${fmtPct(th, 2)}` },
              { label: 'Implied APY', value: fmtPct(imp, 2), sub: `剩余 ${snapshot.campaign.daysLeft.toFixed(1)} 天` },
            ],
            snapshot,
            cooldownMs,
            at,
          });
        }
      }
    },
    summary() {
      const cfg = configRecord.config;
      const dumpScan = dumpTracker.scanStatus(null);
      const dumpScanNeedOk = !this.needsCapDumpScan(false) || dumpScan.state !== 'error';
      const scanOk = (!this.needsPtScan() || ptScanError === null)
        && (!this.needsMorphoCreateScan() || morphoCreateOk)
        && dumpScanNeedOk;
      return {
        enabled: cfg.enabled,
        robotAvailable: robotAvailable(),
        activeRuleCount: countActiveCapYtAlertRules(cfg),
        scanOk,
        lastAlertAt: memoryHistory[0]?.at ?? null,
      };
    },
    view() {
      const at = now();
      const win = currentWindowStats(at);
      const dumpScan = dumpTracker.scanStatus(null);
      return {
        storageAvailable: store.isAvailable(),
        storageError: store.storageError(),
        robotAvailable: robotAvailable(),
        robotName,
        revision: configRecord.revision,
        updatedAt: configRecord.updatedAt,
        config: { ...configRecord.config },
        scan: {
          ptActive: this.needsPtScan(),
          ptOk: ptScanError === null,
          ptLastScannedBlock: ptCursor.lastBlock,
          ptLastScanAt: ptScanAt,
          ptError: ptScanError,
          ptTruncated: ptScanTruncated,
          window5mBoughtPt: win.boughtPt,
          window5mTxCount: win.txCount,
          morphoCreateActive: this.needsMorphoCreateScan(),
          morphoCreateOk,
          morphoCreateLastScannedBlock: morphoCreateCursor.lastBlock,
          morphoCreateError,
          capDumpActive: this.needsCapDumpScan(false),
          capDumpOk: dumpScan.state !== 'error',
          capDumpState: dumpScan.state,
          capDumpLastScannedBlock: dumpScan.lastScannedBlock,
          capDumpBehindBlocks: dumpScan.behindBlocks,
          capDumpGapBlocks: dumpScan.gapBlocks,
          capDumpError: dumpScan.error,
        },
        history: memoryHistory.slice(0, CAP_YT_ALERT_HISTORY_MAX),
      };
    },
    save(body) {
      const req = exactKeys(body, ['expectedRevision', 'config']);
      if (typeof req.expectedRevision !== 'number' || !Number.isInteger(req.expectedRevision) || req.expectedRevision < 0) {
        throw new ContractError(400, 'invalid_value', 'expectedRevision 须为非负整数');
      }
      const nextConfig = parseCapYtAlertConfig(req.config);
      if (!store.isAvailable()) {
        throw new ContractError(503, 'storage_unavailable', store.storageError() ?? '本地库降级，暂无法保存告警设置');
      }
      const prevEnabled = configRecord.config.enabled;
      const prevRoundTotalMin = configRecord.config.dumpUpbitRoundTotalMinCap;
      const prevPtActive = this.needsPtScan();
      const prevMorphoActive = this.needsMorphoCreateScan();
      const prevCapDumpActive = this.needsCapDumpScan(false);
      const at = now();
      if (!ensureStatesLoaded(at)) throw new ContractError(503, 'storage_unavailable', '告警状态读取失败，稍后再试');
      configRecord = store.saveAlertConfig(nextConfig, req.expectedRevision, at);

      // 上调本轮累计充 Upbit 阈值且高于当前累计量时重新武装并清空旧档位冷却，不清空本轮累计账本
      if (
        nextConfig.dumpUpbitRoundTotalMinCap !== null
        && nextConfig.dumpUpbitRoundTotalMinCap !== prevRoundTotalMin
        && dumpTracker.depositedCap() < nextConfig.dumpUpbitRoundTotalMinCap
      ) {
        enqueueRetryState.delete('dump_upbit_round_total');
        const prevState = ruleStates.get('dump_upbit_round_total');
        if (prevState && (!prevState.armed || prevState.lastTriggeredAt !== null)) {
          persistRuleState({ ...prevState, armed: true, lastTriggeredAt: null, updatedAt: at });
        }
      }

      // 开关变化或重新开启日志扫描时递增 epoch 并重置扫描基线，避免淘汰在途响应遗漏或补报历史旧块
      const nextPtActive = this.needsPtScan();
      const nextMorphoActive = this.needsMorphoCreateScan();
      const nextCapDumpActive = this.needsCapDumpScan(false);
      if (prevCapDumpActive !== nextCapDumpActive) {
        dumpScanEpoch += 1;
      }
      if (prevPtActive !== nextPtActive) {
        scanEpoch += 1;
        pendingPtBaseline = null;
        const incomplete = windowEntries.size > 0 || unknownBlockTimes.size > 0
          || ptCursor.incompleteUntil >= at || ruleStates.get('pt_buy_window')?.armed === false;
        ptCursor.lastBlock = null;
        ptCursor.minScanBlock = null;
        windowEntries.clear();
        unknownBlockTimes.clear();
        ptCursor.incompleteUntil = incomplete ? at + CAP_YT_PT_WINDOW_MS : 0;
        ptScanAt = null;
        ptScanError = ptWindowError(at);
        ptScanTruncated = false;
        persistPtCursor(at);
      }
      if (!prevMorphoActive && nextMorphoActive) {
        scanEpoch += 1;
        morphoCreateCursor = { lastBlock: null, minScanBlock: null };
        morphoCreateOk = true;
        morphoCreateError = null;
        persistMorphoCreateCursor(at);
      } else if (prevMorphoActive && !nextMorphoActive) {
        scanEpoch += 1;
      }

      if (prevEnabled !== nextConfig.enabled) {
        onEnabledChange?.(nextConfig.enabled);
      }
      return this.view();
    },
    async testAlert(snapshot) {
      if (!robotName || !sendTest) {
        throw new ContractError(400, 'no_robot', '未配置飞书监控机器人（secrets.json 缺 feishuMonitor 或 feishu）');
      }
      const at = now();
      if (lastTestAt > 0 && at < lastTestAt) {
        lastTestAt = 0;
      }
      const remaining = CAP_YT_ALERT_TEST_COOLDOWN_MS - (at - lastTestAt);
      if (lastTestAt > 0 && remaining > 0) {
        throw new ContractError(429, 'rate_limited', `测试通知冷却中，请 ${Math.ceil(remaining / 1000)} 秒后再试`);
      }
      lastTestAt = at;

      const activeRules = countActiveCapYtAlertRules(configRecord.config);
      const subtitle = `${formatFeishuStamp(at)} · 机器人 ${robotName}`;
      const metrics: unknown[][] = [
        cardMetric(
          'Implied APY',
          fmtPct(snapshot?.market.impliedApyPct ?? null, 2),
          { size: 'heading-2', color: 'blue', sub: `Underlying ${fmtPct(snapshot?.market.underlyingApyPct ?? null, 2)}` },
        ),
        cardMetric(
          'Morpho 池总存款',
          fmtUsd(snapshot?.morpho.totalSupplyUsd ?? null),
          { size: 'heading-2', sub: `已监测 ${snapshot?.morpho.marketCount ?? 0} 个 PT-stcUSD 池` },
        ),
      ];
      const elements: unknown[] = [
        cardColumns(metrics, { flexMode: 'bisect' }),
        cardText(
          `当前状态：${configRecord.config.enabled ? '已启用' : '未启用'} · 已配置 ${activeRules} 项规则（Morpho 池、PT 大额买入、APY 阈值、主力充 Upbit 与盘面异动）。本测试不含任何个人钱包或仓位信息。`,
          'notation',
          'grey',
        ),
      ];
      const card = buildFeishuCard({
        template: 'blue',
        title: 'Cap YT 监控 · 测试通知',
        subtitle,
        summary: `Cap YT 监控测试通知（Implied APY ${fmtPct(snapshot?.market.impliedApyPct ?? null, 2)}，已配置 ${activeRules} 项规则）`,
        elements,
      });
      const text = `【Cap YT 监控 · 测试通知】飞书通道正常（机器人 ${robotName}，Implied APY ${fmtPct(snapshot?.market.impliedApyPct ?? null, 2)}，已配置 ${activeRules} 项规则）。`;

      try {
        await sendTest(text, card);
        return { ok: true, robot: robotName, sentAt: at };
      } catch (error) {
        lastTestAt = 0;
        throw new ContractError(502, 'feishu_failed', `飞书测试通知发送失败：${errorSummary(error)}`);
      }
    },
  };
}
