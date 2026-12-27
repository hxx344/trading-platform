// 策略 5C：跨链借贷健康度（HyperLend E-Mode + Ethereum/Arbitrum Aave v3 HF）与同账号 HyperCore `Spot USDC` 热备盾双层守护引擎。
// - 零 node:* 依赖，类型与纯计算原语可供服务端与前端共享；
// - 第一层（L1 内部秒级补保层）：HL 永续空腿距 liquidationPx 缓冲 < 10%（预警 < 12%，迟滞恢复 >= 15%）且同账号 HyperCore
//   Spot USDC 有可用热备金时，立即触发高优飞书 Card 2.0 告警与面板提醒，给出精确到美元的内部 `usdClassTransfer`（Spot -> Perp）建议；
// - 第二层（跨链热备水位与借贷 HF 调平层）：Spot USDC 热备跌破空头名义额 5%（恢复 >= 7%）、Aave v3 / HyperLend HF < 1.18
//   （危险低水位，恢复 >= 1.25），或 HF > 1.55（恢复 <= 1.45）且合约侧缺热备金时，触发跨链借还与 Relay / Across / CCTP 调平建议；
// - 严守 L219 / L228 / D4：断源或陈旧快照一律 fail-closed（stale_ignored，绝不误报健康亦绝不误清活跃告警），且对外视图、日志、
//   飞书卡片一律隐去完整 42 位 0x 地址与任何节点密钥。
import { anySignal } from '../any-signal.mjs';
import {
  createAlertHysteresis,
  parseAlertHysteresisSnapshot,
  type AlertHysteresisAction,
  type AlertHysteresisSnapshot,
} from '../core/alert-hysteresis.ts';
import {
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  isValidFeishuCard,
  MAX_ALERT_CARD_BYTES,
  redactCardValue,
  truncateUtf8,
  type FeishuCard,
  type FeishuCardTemplate,
} from '../service/feishu-card.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import {
  readMultiChainAaveHealth,
  type AaveChainReadResult,
  type MultiChainAaveHealthResult,
  type MultiChainAaveReadOptions,
} from './sources/aave-health.ts';
import { normalizeEvmAddress, type Fetcher } from './sources/evm-rpc.ts';
import {
  readHyperLendAccount,
  type HyperLendHypeDelta,
  type HyperLendReadOptions,
  type HyperLendReadResult,
} from './sources/hyperevm-hyperlend.ts';

const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
const HYPERCORE_TIMEOUT_MS = 10_000;
const HYPERCORE_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_HYPERCORE_MAX_AGE_MS = 90_000;
export const DEFAULT_LENDING_MAX_AGE_MS = 180_000;
const FUTURE_TOLERANCE_MS = 60_000;
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const STRICT_EPS = 1e-9;

export const SPOT_SHIELD_THRESHOLDS = {
  /** L1 空腿距 liquidationPx 紧急秒级补保触发线 (< 10%) */
  l1CriticalLiqBufferPct: 10,
  /** L1 空腿距 liquidationPx 预警线 (< 12%) */
  l1WarningLiqBufferPct: 12,
  /** L1 空腿距 liquidationPx 迟滞恢复线 (>= 15%) */
  l1RecoverLiqBufferPct: 15,
  /** Tier-2 Spot USDC 热备占空头名义额危险触发线 (< 5%) */
  spotShieldTriggerPct: 5,
  /** Tier-2 Spot USDC 热备迟滞恢复线 (>= 7%) */
  spotShieldRecoverPct: 7,
  /** Tier-2 Spot USDC 热备理想基准比例 (12%) */
  spotShieldTargetPct: 12,
  /** Tier-2 Spot USDC 合约侧浮盈富余参考线 (> 18%) */
  spotShieldExcessPct: 18,
  /** Tier-2 Aave v3 / HyperLend 危险低 HF 触发线 (< 1.18) */
  lendingLowHfTrigger: 1.18,
  /** Tier-2 Aave v3 / HyperLend 低 HF 迟滞恢复线 (>= 1.25) */
  lendingLowHfRecover: 1.25,
  /** Tier-2 高 HF 可增借补充热备触发线 (> 1.55) */
  lendingHighHfTrigger: 1.55,
  /** Tier-2 高 HF 迟滞恢复线 (<= 1.45) */
  lendingHighHfRecover: 1.45,
  /** 高 HF 增借后保留的安全 HF 底线 (1.35) */
  lendingSafePostBorrowHf: 1.35,
  /** 高 HF 触发所需的 HL 侧缺热备判定水位 (< 8%) */
  hlNeedsReserveSpotPct: 8,
  /** 高 HF 耦合恢复所需的 HL 侧充足热备水位 (>= 10%) */
  hlRecoveredReserveSpotPct: 10,
} as const;

export type SpotShieldSourceStatus = 'ok' | 'stale' | 'unavailable';

export interface HyperCoreShortLeg {
  readonly coin: string;
  /** 空头数量（负数，如 -2784.79）。 */
  readonly szi: number;
  readonly absQty: number;
  readonly notionalUsd: number;
  readonly entryPx: number | null;
  readonly markPx: number | null;
  readonly liquidationPx: number | null;
  /** 空腿距强平价百分比缓冲：(liquidationPx - markPx) / markPx * 100；无强平价时为 null。 */
  readonly liqBufferPct: number | null;
  readonly marginMode: 'cross' | 'isolated';
  readonly leverage: number | null;
}

export interface HyperCoreShieldSnapshot {
  readonly snapshotTs: number;
  readonly totalSpotUsdc: number;
  readonly holdSpotUsdc: number;
  /** 可立即用于 `usdClassTransfer`（Spot -> Perp）的未冻结 Spot USDC 热备金。 */
  readonly availableSpotUsdc: number;
  readonly spotHypeQty: number;
  readonly stakedHypeQty: number;
  readonly perpAccountValueUsd: number;
  readonly perpMarginUsedUsd: number;
  readonly perpWithdrawableUsd: number;
  /** HL 永续 HYPE 净头寸数量（空单为负，用于与 HyperLend E-Mode 链上净 HYPE Delta 对账）。 */
  readonly perpHypeSignedQty: number;
  readonly shortLegs: readonly HyperCoreShortLeg[];
  readonly totalShortNotionalUsd: number;
  /** 可用 Spot USDC 热备金 / 永续空头总名义额 * 100；无空头仓位时为 null。 */
  readonly spotShieldRatioPct: number | null;
  readonly tightestShortLeg: HyperCoreShortLeg | null;
  /** Hyperliquid 账户保证金抽象模式（如 'default' | 'unifiedAccount' | 'portfolioMargin' | 'dexAbstraction'）。 */
  readonly userAbstraction?: string | null;
  /** 为 true 时 Spot USDC 已计入统一/组合共享保证金池，内部 usdClassTransfer (Spot -> Perp) 不增加全仓缓冲。 */
  readonly sharedMarginPool?: boolean;
}

export type HyperCoreShieldReadResult =
  | {
      readonly status: 'ok';
      readonly observedAt: number;
      readonly snapshotTs: number;
      readonly data: HyperCoreShieldSnapshot;
      readonly errorCode: null;
      readonly message: null;
    }
  | {
      readonly status: 'stale' | 'unavailable';
      readonly observedAt: number;
      readonly snapshotTs: number | null;
      readonly data: null;
      readonly errorCode: 'invalid_address' | 'http_error' | 'rate_limited' | 'network_timeout' | 'stale_snapshot' | 'invalid_payload';
      readonly message: string;
    };

export interface HyperCoreShieldReadOptions {
  readonly infoUrl?: string;
  readonly fetcher?: Fetcher;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly maxSnapshotAgeMs?: number;
}

export interface SpotToPerpTopUpAdvice {
  readonly needed: boolean;
  readonly urgency: 'none' | 'warning' | 'critical' | 'depleted';
  readonly targetLiqBufferPct: number;
  readonly tightestCoin: string | null;
  readonly currentLiqBufferPct: number | null;
  /** 恢复至 >= 15% 缓冲所需的美元保证金总额（向上取整到 1 美元）。 */
  readonly requiredTopUpUsd: number;
  /** 同账号 Spot USDC 当前可立即秒级划转的建议金额（精确到美元）。 */
  readonly recommendedTransferUsd: number;
  /** 若 Spot USDC 不足以完全覆盖至 15%，剩余需跨链补充的缺口（美元）。 */
  readonly shortfallUsd: number;
  readonly canCoverFromSpot: boolean;
  readonly projectedLiqBufferPct: number | null;
  readonly remainingSpotUsdcAfterTransfer: number;
  readonly actionText: string;
}

export type LendingProtocolKey = 'hyperlend_999' | 'aave_eth_1' | 'aave_arb_42161';

export interface LendingMarketHealthView {
  readonly protocolKey: LendingProtocolKey;
  readonly chainId: 999 | 1 | 42161;
  readonly label: string;
  readonly status: SpotShieldSourceStatus;
  readonly errorMessage: string | null;
  readonly blockNumber: number | null;
  readonly blockTimestampMs: number | null;
  readonly hasPosition: boolean;
  readonly hasDebt: boolean;
  readonly eModeActive: boolean;
  readonly eModeCategoryId: number;
  readonly totalCollateralUsd: number | null;
  readonly totalDebtUsd: number | null;
  readonly availableBorrowsUsd: number | null;
  readonly ltvPct: number | null;
  readonly liquidationThresholdPct: number | null;
  readonly healthFactor: number | null;
  readonly hfTone: 'healthy' | 'ample' | 'watch' | 'danger' | 'no_debt' | 'unavailable';
  /** 将低 HF (< 1.18) 纯还债恢复至 >= 1.25 所需的精确还款额（美元，遵循 L219 零撤押直还降 LTV）。 */
  readonly repayToRestoreHf125Usd: number;
  /** 当 HF > 1.55 时在保持借后 HF >= 1.35 前提下可安全增借的美元上限。 */
  readonly safeAdditionalBorrowToHf135Usd: number;
  readonly lowHfAlertActive: boolean;
  readonly highHfRebalanceAlertActive: boolean;
}

export interface ConsolidatedHypeDeltaView {
  readonly status: SpotShieldSourceStatus;
  readonly eModeActive: boolean;
  readonly isCorrelatedEModeLoop: boolean;
  readonly kHypeToHypeRatio: number | null;
  readonly wstHypeToHypeRatio: number | null;
  readonly rateSource: HyperLendHypeDelta['rateSource'] | null;
  readonly grossLendingHypeLong: number | null;
  readonly grossLendingHypeDebt: number | null;
  readonly internallyHedgedHype: number | null;
  readonly internalDebtHedgeRatioPct: number | null;
  readonly netLendingHypeDelta: number | null;
  readonly walletIdleHypeLong: number | null;
  readonly hlSpotAndStakedHypeLong: number | null;
  /** 链上净 HYPE (已扣除 WHYPE 同币负债) + HL 现货/质押 HYPE 总净多头。 */
  readonly consolidatedLongHype: number | null;
  /** HL 永续 HYPE 空头头寸（负数，如 -32302.5）。 */
  readonly hlPerpHypeSigned: number | null;
  /** 全域合并后残余净 HYPE Delta = consolidatedLongHype + hlPerpHypeSigned。 */
  readonly netResidualHypeDelta: number | null;
  /** HL 空单对净多头敞口的对冲覆盖率（%）。 */
  readonly perpHedgeMatchPct: number | null;
  readonly summaryText: string;
}

export type SpotShieldAlertRuleKind =
  | 'l1_spot_to_perp_critical'
  | 'l1_spot_to_perp_warning'
  | 'tier2_spot_shield_low'
  | 'tier2_lending_hf_low'
  | 'tier2_lending_hf_high_rebalance';

export interface ActiveSpotShieldAlertView {
  readonly ruleId: string;
  readonly kind: SpotShieldAlertRuleKind;
  readonly tier: 'L1' | 'L2';
  readonly severity: 'P0' | 'P1' | 'P2';
  readonly tone: 'critical' | 'warning' | 'opportunity';
  readonly title: string;
  readonly detail: string;
  readonly actionText: string;
  readonly currentValue: number | null;
  readonly triggerThreshold: number;
  readonly recoverThreshold: number;
  readonly activeSince: number | null;
  /** 若当前数据源断连但因 L228 保留上次活跃告警，显式标 true。 */
  readonly heldDuringOutage: boolean;
}

export interface SpotShieldAlertDispatch {
  readonly id: string;
  readonly at: number;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly ruleId: string;
  readonly kind: SpotShieldAlertRuleKind;
  readonly tier: 'L1' | 'L2';
  readonly action: 'triggered' | 'reminded' | 'recovered';
  readonly severity: 'P0' | 'P1' | 'P2';
  readonly title: string;
  readonly text: string;
  readonly recommendedUsd: number | null;
  readonly card: FeishuCard;
}

export interface SpotShieldAccountView {
  /** 不可逆单向账户摘要 ID（绝不含原始 0x 地址）。 */
  readonly accountId: string;
  readonly name: string;
  /** 仅 4 位十六进制地址尾号（如 a352），符合资产页脱敏规范。 */
  readonly addressTail: string;
  readonly sources: readonly ('hyperliquid' | 'evm-wallet' | 'rh-lighter')[];
  readonly overallStatus: 'healthy' | 'warning' | 'critical' | 'degraded';
  readonly allSourcesFresh: boolean;
  readonly degradedReasons: readonly string[];
  readonly hyperCore: {
    readonly status: SpotShieldSourceStatus;
    readonly errorMessage: string | null;
    readonly snapshotTs: number | null;
    readonly availableSpotUsdc: number | null;
    readonly totalSpotUsdc: number | null;
    readonly perpAccountValueUsd: number | null;
    readonly perpMarginUsedUsd: number | null;
    readonly perpWithdrawableUsd: number | null;
    readonly totalShortNotionalUsd: number | null;
    readonly spotShieldRatioPct: number | null;
    readonly spotShieldTone: 'healthy' | 'ample' | 'watch' | 'danger' | 'idle' | 'unavailable';
    readonly replenishToFloor7PctUsd: number;
    readonly replenishToTarget12PctUsd: number;
    readonly excessProfitSweepUsd: number;
    readonly shortLegs: readonly HyperCoreShortLeg[];
    readonly tightestShortLeg: HyperCoreShortLeg | null;
  };
  readonly spotToPerp: SpotToPerpTopUpAdvice;
  readonly lendingMarkets: readonly LendingMarketHealthView[];
  readonly hypeDelta: ConsolidatedHypeDeltaView;
  readonly crossChainAdvisories: readonly string[];
  readonly activeAlerts: readonly ActiveSpotShieldAlertView[];
}

export interface AssetSpotShieldView {
  readonly imported: boolean;
  readonly generation: string | null;
  readonly checkedAt: string | null;
  readonly configuredAccountCount: number;
  readonly overallStatus: 'idle' | 'healthy' | 'warning' | 'critical' | 'degraded';
  readonly thresholds: typeof SPOT_SHIELD_THRESHOLDS;
  readonly accounts: readonly SpotShieldAccountView[];
  readonly activeAlertCount: number;
  readonly recentDispatches: readonly Omit<SpotShieldAlertDispatch, 'card'>[];
}

export interface TrackedSpotShieldWallet {
  readonly accountId: string;
  readonly name: string;
  readonly addressTail: string;
  /** 仅在服务端内存中使用；若钱包密文损坏无法解密则为 null（走 fail-closed unavailable 分支）。 */
  readonly address: string | null;
  readonly unreadableError?: string | null;
  readonly sources: readonly ('hyperliquid' | 'evm-wallet' | 'rh-lighter')[];
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
/** 消除 IEEE-754 浮点二进制尾差（如 2978700 * (1 - 1.15/1.25) = 238296.0000000002）导致的伪进位。 */
const ceilUsd = (v: number): number => Math.ceil(v - 1e-9);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const fmtUsdInt = (v: number): string => `$${Math.round(v).toLocaleString('en-US')}`;

/** 抹除任何潜在的 40 位十六进制地址、64 位密钥或带路径/查询串的私有 URL（D4 防泄露兜底）。 */
export function redactSpotShieldText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s)'"`]+/gi, '[RPC]')
    .replace(/\b0x[0-9a-fA-F]{40,}\b/g, m => `0x…${m.slice(-4).toLowerCase()}`)
    .replace(/\b[0-9a-fA-F]{64}\b/g, '[REDACTED]');
}

function parseStrictDecimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !DECIMAL_RE.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || (num === 0 && /[1-9]/.test(trimmed))) return null;
  return num === 0 ? 0 : num;
}

function safeCoinSymbol(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9+@._:-]{1,24}$/.test(value) ? value : 'UNKNOWN';
}

const SHARED_MARGIN_ABSTRACTIONS = new Set(['unifiedAccount', 'portfolioMargin', 'unified']);
const MAX_HIP3_DEXES = 16;

export function isSharedMarginAbstraction(mode: string | null | undefined): boolean {
  return typeof mode === 'string' && SHARED_MARGIN_ABSTRACTIONS.has(mode.trim());
}

/** 识别主站 `HYPE` 与 HIP-3 `dex:HYPE`（如 `xyz:HYPE` / `io:HYPE`），不误伤 `kHYPE` / `WHYPE`。 */
export function isHypePerpSymbol(coin: string): boolean {
  const idx = coin.indexOf(':');
  const base = idx >= 0 ? coin.slice(idx + 1) : coin;
  return base === 'HYPE';
}

/**
 * 读取同 `0x` 账号在 HyperCore 的 `spotClearinghouseState`（可用 Spot USDC 热备盾）与 `clearinghouseState`
 * （永续空腿名义额、保证金与距 liquidationPx 百分比缓冲），带严格时间戳新鲜度与有界超时保护。
 */
export async function readHyperCoreSpotShield(
  walletAddress: string,
  options: HyperCoreShieldReadOptions = {},
): Promise<HyperCoreShieldReadResult> {
  const now = options.now ?? Date.now;
  const observedAt = now();
  const user = normalizeEvmAddress(walletAddress);
  if (!user) {
    return {
      status: 'unavailable',
      observedAt,
      snapshotTs: null,
      data: null,
      errorCode: 'invalid_address',
      message: 'HyperCore 账户地址格式无效',
    };
  }

  const fetcher: Fetcher = options.fetcher ?? fetch;
  const infoUrl = options.infoUrl ?? HYPERLIQUID_INFO_URL;
  const timeoutMs = Math.max(500, options.timeoutMs ?? HYPERCORE_TIMEOUT_MS);
  const maxSnapshotAgeMs = Math.max(5_000, options.maxSnapshotAgeMs ?? DEFAULT_HYPERCORE_MAX_AGE_MS);

  const controller = new AbortController();
  const deadline = options.signal
    ? anySignal([options.signal, controller.signal], timeoutMs)
    : anySignal([controller.signal], timeoutMs);

  type PostOutcome =
    | { ok: true; value: unknown }
    | { ok: false; code: 'rate_limited' | 'http_error' | 'network_timeout' | 'invalid_payload'; message: string };

  const postInfo = async (body: Record<string, unknown>): Promise<PostOutcome> => {
    try {
      const response = await fetcher(infoUrl, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        cache: 'no-store',
        signal: deadline,
      });
      if (!response.ok || response.redirected) {
        void response.body?.cancel?.().catch(() => {});
        if (response.status === 429) {
          return { ok: false, code: 'rate_limited', message: 'HyperCore 读取受到限流（HTTP 429），数据源暂不可用' };
        }
        return { ok: false, code: 'http_error', message: `HyperCore 接口返回 HTTP ${response.status}，数据源暂不可用` };
      }
      const parsed = await readJsonResponse(response, { maxBytes: HYPERCORE_MAX_BYTES });
      return { ok: true, value: parsed };
    } catch (error) {
      if (error instanceof ExchangeResponseError) {
        return {
          ok: false,
          code: error.code === 'aborted' ? 'network_timeout' : 'invalid_payload',
          message: error.code === 'aborted' ? 'HyperCore 读取超时' : 'HyperCore 响应格式无效',
        };
      }
      return { ok: false, code: 'network_timeout', message: 'HyperCore 网络请求超时或中断，数据源暂不可用' };
    }
  };

  try {
    const [spotRes, perpRes, stakeRes, absRes, dexRes] = await Promise.all([
      postInfo({ type: 'spotClearinghouseState', user }),
      postInfo({ type: 'clearinghouseState', user }),
      postInfo({ type: 'delegatorSummary', user }),
      postInfo({ type: 'userAbstraction', user }),
      postInfo({ type: 'perpDexs' }),
    ]);

    if (!spotRes.ok) {
      return { status: 'unavailable', observedAt, snapshotTs: null, data: null, errorCode: spotRes.code, message: spotRes.message };
    }
    if (!perpRes.ok) {
      return { status: 'unavailable', observedAt, snapshotTs: null, data: null, errorCode: perpRes.code, message: perpRes.message };
    }

    const spotRaw = spotRes.value;
    const perpRaw = perpRes.value;
    if (!isRecord(spotRaw) || !Array.isArray(spotRaw.balances) || spotRaw.balances.length > 2_000) {
      return {
        status: 'unavailable',
        observedAt,
        snapshotTs: null,
        data: null,
        errorCode: 'invalid_payload',
        message: 'HyperCore 现货账本返回结构无效',
      };
    }
    if (!isRecord(perpRaw) || !isRecord(perpRaw.marginSummary) || !Array.isArray(perpRaw.assetPositions)) {
      return {
        status: 'unavailable',
        observedAt,
        snapshotTs: null,
        data: null,
        errorCode: 'invalid_payload',
        message: 'HyperCore 永续账本返回结构无效',
      };
    }

    const sourceTime = perpRaw.time;
    const snapshotTs = typeof sourceTime === 'number' && Number.isSafeInteger(sourceTime) && sourceTime > 0
      ? sourceTime
      : null;
    if (snapshotTs === null) {
      return {
        status: 'unavailable',
        observedAt,
        snapshotTs: null,
        data: null,
        errorCode: 'invalid_payload',
        message: 'HyperCore 永续账本缺少源时间戳',
      };
    }
    const checkedNow = now();
    if (checkedNow - snapshotTs > maxSnapshotAgeMs || snapshotTs - checkedNow > FUTURE_TOLERANCE_MS) {
      return {
        status: 'stale',
        observedAt,
        snapshotTs,
        data: null,
        errorCode: 'stale_snapshot',
        message: 'HyperCore 永续账本时间戳已陈旧，拒绝以过期快照更新告警状态',
      };
    }

    let totalSpotUsdc = 0;
    let holdSpotUsdc = 0;
    let spotHypeQty = 0;
    for (const item of spotRaw.balances) {
      if (!isRecord(item)) {
        return {
          status: 'unavailable',
          observedAt,
          snapshotTs,
          data: null,
          errorCode: 'invalid_payload',
          message: 'HyperCore 现货余额条目无效',
        };
      }
      const coin = safeCoinSymbol(item.coin);
      const tokenIdx = typeof item.token === 'number' && Number.isSafeInteger(item.token) ? item.token : null;
      const total = parseStrictDecimal(item.total);
      if (total === null || total < 0) {
        return {
          status: 'unavailable',
          observedAt,
          snapshotTs,
          data: null,
          errorCode: 'invalid_payload',
          message: 'HyperCore 现货余额数值无效',
        };
      }
      const hold = Math.max(0, parseStrictDecimal(item.hold) ?? 0);
      if (coin === 'USDC' || tokenIdx === 0) {
        totalSpotUsdc += total;
        holdSpotUsdc += hold;
      } else if (coin === 'HYPE') {
        spotHypeQty += total;
      }
    }
    const availableSpotUsdc = round2(Math.max(0, totalSpotUsdc - holdSpotUsdc));

    let stakedHypeQty = 0;
    if (stakeRes.ok && isRecord(stakeRes.value)) {
      const del = parseStrictDecimal(stakeRes.value.delegated) ?? 0;
      const undel = parseStrictDecimal(stakeRes.value.undelegated) ?? 0;
      const pending = parseStrictDecimal(stakeRes.value.totalPendingWithdrawal) ?? 0;
      stakedHypeQty = round4(Math.max(0, del + undel + pending));
    }

    const perpAccountValueUsd = parseStrictDecimal(perpRaw.marginSummary.accountValue);
    if (perpAccountValueUsd === null) {
      return {
        status: 'unavailable',
        observedAt,
        snapshotTs,
        data: null,
        errorCode: 'invalid_payload',
        message: 'HyperCore 永续账户净值字段无效',
      };
    }
    const perpMarginUsedUsd = round2(Math.max(0, parseStrictDecimal(perpRaw.marginSummary.totalMarginUsed) ?? 0));
    const perpWithdrawableUsd = round2(Math.max(0, parseStrictDecimal(perpRaw.withdrawable) ?? 0));

    let userAbstraction: string | null = null;
    if (absRes.ok) {
      if (typeof absRes.value === 'string' && absRes.value.trim().length <= 40) {
        userAbstraction = absRes.value.trim();
      } else if (isRecord(absRes.value) && typeof absRes.value.mode === 'string' && absRes.value.mode.trim().length <= 40) {
        userAbstraction = absRes.value.mode.trim();
      }
    }
    const sharedMarginPool = isSharedMarginAbstraction(userAbstraction);

    // 读取 HIP-3 部署的附加永续 DEX（如 xyz / io）以计入 HIP-3 HYPE 空单；未提供数组时兼容单站响应。
    const hip3DexNames: string[] = [];
    if (dexRes.ok && Array.isArray(dexRes.value)) {
      for (const item of dexRes.value.slice(1)) {
        if (isRecord(item) && typeof item.name === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(item.name)) {
          hip3DexNames.push(item.name);
          if (hip3DexNames.length >= MAX_HIP3_DEXES) break;
        }
      }
    }
    const hip3States: { dex: string; state: Record<string, unknown> }[] = [];
    if (hip3DexNames.length > 0) {
      const hip3Reads = await Promise.all(
        hip3DexNames.map(async dex => ({ dex, res: await postInfo({ type: 'clearinghouseState', user, dex }) })),
      );
      const hip3CheckNow = now();
      for (const { dex, res } of hip3Reads) {
        if (!res.ok) {
          return { status: 'unavailable', observedAt, snapshotTs: null, data: null, errorCode: res.code, message: res.message };
        }
        if (!isRecord(res.value) || !Array.isArray(res.value.assetPositions)) {
          return {
            status: 'unavailable',
            observedAt,
            snapshotTs: null,
            data: null,
            errorCode: 'invalid_payload',
            message: `HyperCore HIP-3 (${dex}) 永续账本返回结构无效`,
          };
        }
        if (res.value.assetPositions.length > 0) {
          const dexTs = typeof res.value.time === 'number' && Number.isSafeInteger(res.value.time) && res.value.time > 0
            ? res.value.time
            : null;
          if (dexTs === null) {
            return {
              status: 'unavailable',
              observedAt,
              snapshotTs: null,
              data: null,
              errorCode: 'invalid_payload',
              message: `HyperCore HIP-3 (${dex}) 永续账本缺少源时间戳`,
            };
          }
          if (hip3CheckNow - dexTs > maxSnapshotAgeMs || dexTs - hip3CheckNow > FUTURE_TOLERANCE_MS) {
            return {
              status: 'stale',
              observedAt,
              snapshotTs: dexTs,
              data: null,
              errorCode: 'stale_snapshot',
              message: `HyperCore HIP-3 (${dex}) 永续账本时间戳已陈旧`,
            };
          }
        }
        hip3States.push({ dex, state: res.value });
      }
    }

    const shortLegs: HyperCoreShortLeg[] = [];
    let perpHypeSignedQty = 0;
    const allScopes: { dex: string; positions: unknown[] }[] = [
      { dex: '', positions: perpRaw.assetPositions },
      ...hip3States.map(s => ({ dex: s.dex, positions: s.state.assetPositions as unknown[] })),
    ];
    for (const scope of allScopes) {
      for (const rawItem of scope.positions) {
        if (!isRecord(rawItem) || !isRecord(rawItem.position)) {
          return {
            status: 'unavailable',
            observedAt,
            snapshotTs,
            data: null,
            errorCode: 'invalid_payload',
            message: 'HyperCore 永续持仓结构无效',
          };
        }
        const pos = rawItem.position;
        const rawCoin = safeCoinSymbol(pos.coin);
        const coin = scope.dex && rawCoin !== 'UNKNOWN' && !rawCoin.startsWith(`${scope.dex}:`)
          ? `${scope.dex}:${rawCoin}`
          : rawCoin;
        const szi = parseStrictDecimal(pos.szi);
        if (szi === null) {
          return {
            status: 'unavailable',
            observedAt,
            snapshotTs,
            data: null,
            errorCode: 'invalid_payload',
            message: `HyperCore ${coin} 持仓数量无效`,
          };
        }
        if (isHypePerpSymbol(coin)) {
          perpHypeSignedQty += szi;
        }
        if (szi >= 0) continue;

        const absQty = Math.abs(szi);
        const posVal = parseStrictDecimal(pos.positionValue);
        const entryPx = parseStrictDecimal(pos.entryPx);
        const notionalUsd = posVal !== null && posVal > 0
          ? round2(posVal)
          : (entryPx !== null && entryPx > 0 ? round2(absQty * entryPx) : 0);
        if (notionalUsd <= 0) {
          return {
            status: 'unavailable',
            observedAt,
            snapshotTs,
            data: null,
            errorCode: 'invalid_payload',
            message: `HyperCore ${coin} 空单名义价值缺失`,
          };
        }
        const markPx = absQty > 0 ? round6(notionalUsd / absQty) : entryPx;
        const rawLiq = pos.liquidationPx === null || pos.liquidationPx === undefined
          ? null
          : parseStrictDecimal(pos.liquidationPx);
        const liquidationPx = rawLiq !== null && rawLiq > 0 ? round6(rawLiq) : null;
        const liqBufferPct = liquidationPx !== null && markPx !== null && markPx > 0
          ? round2(((liquidationPx - markPx) / markPx) * 100)
          : null;

        const levObj = isRecord(pos.leverage) ? pos.leverage : null;
        const marginMode: 'cross' | 'isolated' = levObj?.type === 'isolated' ? 'isolated' : 'cross';
        const leverage = levObj ? parseStrictDecimal(levObj.value) : null;

        shortLegs.push({
          coin,
          szi: round4(szi),
          absQty: round4(absQty),
          notionalUsd,
          entryPx: entryPx !== null ? round6(entryPx) : null,
          markPx,
          liquidationPx,
          liqBufferPct,
          marginMode,
          leverage: leverage !== null && leverage > 0 ? round2(leverage) : null,
        });
      }
    }

    shortLegs.sort((a, b) => {
      if (a.liqBufferPct === null && b.liqBufferPct === null) return b.notionalUsd - a.notionalUsd;
      if (a.liqBufferPct === null) return 1;
      if (b.liqBufferPct === null) return -1;
      return a.liqBufferPct - b.liqBufferPct || b.notionalUsd - a.notionalUsd;
    });

    const totalShortNotionalUsd = round2(shortLegs.reduce((sum, leg) => sum + leg.notionalUsd, 0));
    const spotShieldRatioPct = totalShortNotionalUsd > 0
      ? round2((availableSpotUsdc / totalShortNotionalUsd) * 100)
      : null;
    const tightestShortLeg = shortLegs.find(leg => leg.liqBufferPct !== null) ?? null;

    return {
      status: 'ok',
      observedAt,
      snapshotTs,
      data: {
        snapshotTs,
        totalSpotUsdc: round2(totalSpotUsdc),
        holdSpotUsdc: round2(holdSpotUsdc),
        availableSpotUsdc,
        spotHypeQty: round4(spotHypeQty),
        stakedHypeQty,
        perpAccountValueUsd: round2(perpAccountValueUsd),
        perpMarginUsedUsd,
        perpWithdrawableUsd,
        perpHypeSignedQty: round4(perpHypeSignedQty),
        shortLegs,
        totalShortNotionalUsd,
        spotShieldRatioPct,
        tightestShortLeg,
        userAbstraction,
        sharedMarginPool,
      },
      errorCode: null,
      message: null,
    };
  } finally {
    controller.abort();
  }
}

/**
 * 纯函数：计算第一层（L1 内部秒级补保层）精确到美元的 `Spot -> Perp`（`usdClassTransfer`）建议金额。
 * 目标是将距强平最近的空头腿缓冲一次性抬升回迟滞恢复线 `targetLiqBufferPct`（默认 15.0%）。
 */
export function computeSpotToPerpTopUp(
  snapshot: Pick<HyperCoreShieldSnapshot, 'availableSpotUsdc' | 'shortLegs' | 'tightestShortLeg' | 'userAbstraction' | 'sharedMarginPool'> | null,
  targetLiqBufferPct: number = SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct,
): SpotToPerpTopUpAdvice {
  if (!snapshot || !snapshot.tightestShortLeg || snapshot.tightestShortLeg.liqBufferPct === null) {
    return {
      needed: false,
      urgency: 'none',
      targetLiqBufferPct,
      tightestCoin: null,
      currentLiqBufferPct: null,
      requiredTopUpUsd: 0,
      recommendedTransferUsd: 0,
      shortfallUsd: 0,
      canCoverFromSpot: false,
      projectedLiqBufferPct: null,
      remainingSpotUsdcAfterTransfer: snapshot ? snapshot.availableSpotUsdc : 0,
      actionText: '当前无有限强平价的永续空头敞口，无需 L1 补保',
    };
  }

  const tightest = snapshot.tightestShortLeg;
  const currentPct = tightest.liqBufferPct!;
  if (currentPct >= targetLiqBufferPct) {
    return {
      needed: false,
      urgency: 'none',
      targetLiqBufferPct,
      tightestCoin: tightest.coin,
      currentLiqBufferPct: currentPct,
      requiredTopUpUsd: 0,
      recommendedTransferUsd: 0,
      shortfallUsd: 0,
      canCoverFromSpot: true,
      projectedLiqBufferPct: currentPct,
      remainingSpotUsdcAfterTransfer: snapshot.availableSpotUsdc,
      actionText: `${tightest.coin} 空腿距强平缓冲 ${currentPct.toFixed(2)}%（>= ${targetLiqBufferPct}% 安全线），无需补保`,
    };
  }

  const sharedMargin = snapshot.sharedMarginPool === true || isSharedMarginAbstraction(snapshot.userAbstraction);

  // 全仓腿共享同一份新增全仓保证金（取最紧全仓腿所需增量），逐仓腿按各自缺口独立累加
  let maxCrossNeed = 0;
  let isolatedNeedSum = 0;
  let isolatedCount = 0;
  const tightestOwnNeed = Math.max(0, tightest.notionalUsd * ((targetLiqBufferPct - currentPct) / 100));
  for (const leg of snapshot.shortLegs) {
    if (leg.liqBufferPct === null || leg.liqBufferPct >= targetLiqBufferPct) continue;
    const legNeed = leg.notionalUsd * ((targetLiqBufferPct - leg.liqBufferPct) / 100);
    if (leg.marginMode === 'isolated') {
      isolatedNeedSum += legNeed;
      isolatedCount += 1;
    } else if (legNeed > maxCrossNeed) {
      maxCrossNeed = legNeed;
    }
  }
  const totalRawNeed = maxCrossNeed + isolatedNeedSum;
  const requiredTopUpUsd = Math.max(1, ceilUsd(totalRawNeed));
  const availableWholeDollars = Math.max(0, Math.floor(snapshot.availableSpotUsdc));

  // 统一账户 / 组合保证金下 Spot USDC 已在全仓共享池内，Spot -> Perp (usdClassTransfer) 对全仓腿无效；
  // 仅逐仓腿可从闲置共享余额直接调用 updateIsolatedMargin 追保。
  const internalCoverableUsd = sharedMargin
    ? (isolatedNeedSum > 0 ? Math.max(1, ceilUsd(isolatedNeedSum)) : 0)
    : requiredTopUpUsd;
  const recommendedTransferUsd = availableWholeDollars > 0 && internalCoverableUsd > 0
    ? Math.min(availableWholeDollars, internalCoverableUsd)
    : 0;
  const shortfallUsd = Math.max(0, requiredTopUpUsd - recommendedTransferUsd);
  const canCoverFromSpot = recommendedTransferUsd >= requiredTopUpUsd;

  // 仅按实际分配给最紧腿所属保证金池的金额估算补保后强平缓冲，避免把其他腿或未追入逐仓的全仓划转虚报到 tightest 腿上
  let allocatedToTightestUsd = 0;
  if (recommendedTransferUsd > 0) {
    if (sharedMargin) {
      if (tightest.marginMode === 'isolated' && isolatedNeedSum > 0) {
        allocatedToTightestUsd = isolatedCount === 1
          ? recommendedTransferUsd
          : recommendedTransferUsd * (tightestOwnNeed / isolatedNeedSum);
      }
    } else {
      const poolCount = (maxCrossNeed > 0 ? 1 : 0) + isolatedCount;
      const tightestPoolNeed = tightest.marginMode === 'isolated' ? tightestOwnNeed : maxCrossNeed;
      allocatedToTightestUsd = poolCount <= 1
        ? recommendedTransferUsd
        : (totalRawNeed > 0 ? recommendedTransferUsd * (tightestPoolNeed / totalRawNeed) : 0);
    }
  }
  const projectedLiqBufferPct = tightest.notionalUsd > 0 && allocatedToTightestUsd > 0
    ? round2(currentPct + (allocatedToTightestUsd / tightest.notionalUsd) * 100)
    : currentPct;
  const remainingSpotUsdcAfterTransfer = round2(Math.max(0, snapshot.availableSpotUsdc - recommendedTransferUsd));

  const urgency: SpotToPerpTopUpAdvice['urgency'] = currentPct < SPOT_SHIELD_THRESHOLDS.l1CriticalLiqBufferPct
    ? (recommendedTransferUsd > 0 ? 'critical' : 'depleted')
    : 'warning';

  const isTightestIsolated = tightest.marginMode === 'isolated';
  const hasAnyIsolated = isolatedCount > 0;
  const isolatedAllocDisplay = fmtUsdInt(Math.max(1, Math.round(allocatedToTightestUsd)));

  let actionText: string;
  if (sharedMargin) {
    const modeLabel = snapshot.userAbstraction === 'portfolioMargin' ? '组合保证金（portfolioMargin）' : '统一保证金（unifiedAccount）';
    if (isTightestIsolated && recommendedTransferUsd > 0 && canCoverFromSpot) {
      actionText = `账户处于${modeLabel}模式（无需 Spot -> Perp 划转），请直接对 ${tightest.coin} 逐仓空腿调用 updateIsolatedMargin 追加 ${isolatedAllocDisplay} USDC 保证金（预计强平缓冲由 ${currentPct.toFixed(2)}% 升至 ${projectedLiqBufferPct.toFixed(2)}%）`;
    } else if (isTightestIsolated && recommendedTransferUsd > 0) {
      actionText = `账户处于${modeLabel}模式（无需 Spot -> Perp 划转），请先对 ${tightest.coin} 逐仓空腿调用 updateIsolatedMargin 追加 ${isolatedAllocDisplay} USDC（缓冲升至 ~${projectedLiqBufferPct.toFixed(2)}%），并跨链经 Relay/Across/CCTP 紧急补足剩余 ${fmtUsdInt(shortfallUsd)} USDC 缺口`;
    } else {
      actionText = `账户处于${modeLabel}模式，Spot USDC 已计入共享保证金池（内部 Spot -> Perp 划转无效），${tightest.coin} 空腿距强平仅 ${currentPct.toFixed(2)}%，请立即经 Relay/Across/CCTP 跨链充入至少 ${fmtUsdInt(requiredTopUpUsd)} USDC${isTightestIsolated ? ' 并调用 updateIsolatedMargin 追加逐仓保证金' : ''}，或主动双腿减仓`;
    }
  } else if (recommendedTransferUsd > 0 && canCoverFromSpot) {
    if (isTightestIsolated) {
      actionText = `立即执行 HyperCore 内部 Spot -> Perp（usdClassTransfer）划转 ${fmtUsdInt(recommendedTransferUsd)} USDC，并对 ${tightest.coin} 逐仓空腿调用 updateIsolatedMargin 追加 ${isolatedAllocDisplay} USDC 保证金（不调 updateIsolatedMargin 逐仓强平价不变；追加后预计强平缓冲由 ${currentPct.toFixed(2)}% 升至 ${projectedLiqBufferPct.toFixed(2)}%）`;
    } else if (hasAnyIsolated) {
      actionText = `立即执行 HyperCore 内部 Spot -> Perp（usdClassTransfer）划转 ${fmtUsdInt(recommendedTransferUsd)} USDC（含逐仓空腿追保额，须同步对逐仓腿调用 updateIsolatedMargin；${tightest.coin} 全仓强平缓冲预计由 ${currentPct.toFixed(2)}% 升至 ${projectedLiqBufferPct.toFixed(2)}%）`;
    } else {
      actionText = `立即执行 HyperCore 内部 Spot -> Perp（usdClassTransfer）划转 ${fmtUsdInt(recommendedTransferUsd)} USDC（零跨链延迟，<1s 到账，${tightest.coin} 强平缓冲预计由 ${currentPct.toFixed(2)}% 升至 ${projectedLiqBufferPct.toFixed(2)}%）`;
    }
  } else if (recommendedTransferUsd > 0) {
    if (isTightestIsolated) {
      actionText = `立即将可用 Spot USDC ${fmtUsdInt(recommendedTransferUsd)} 全额划转至 Perp（usdClassTransfer）并对 ${tightest.coin} 逐仓空腿调用 updateIsolatedMargin 追加 ${isolatedAllocDisplay} USDC（缓冲升至 ~${projectedLiqBufferPct.toFixed(2)}%），同时跨链经 Relay/Across/CCTP 紧急补足剩余 ${fmtUsdInt(shortfallUsd)} USDC 缺口`;
    } else {
      actionText = `立即将可用 Spot USDC ${fmtUsdInt(recommendedTransferUsd)} 全额划转至 Perp（usdClassTransfer${hasAnyIsolated ? '，逐仓腿须同步调用 updateIsolatedMargin' : ''}，缓冲升至 ~${projectedLiqBufferPct.toFixed(2)}%），并跨链经 Relay/Across/CCTP 紧急补足剩余 ${fmtUsdInt(shortfallUsd)} USDC 缺口`;
    }
  } else {
    actionText = `${tightest.coin} 空腿距强平仅 ${currentPct.toFixed(2)}% 且同账号 Spot USDC 无可用整数热备金，请立即经 Relay/Across/CCTP 跨链充入至少 ${fmtUsdInt(requiredTopUpUsd)} USDC${isTightestIsolated ? ' 并调用 updateIsolatedMargin 追保' : ''} 或主动双腿减仓`;
  }

  return {
    needed: true,
    urgency,
    targetLiqBufferPct,
    tightestCoin: tightest.coin,
    currentLiqBufferPct: currentPct,
    requiredTopUpUsd,
    recommendedTransferUsd,
    shortfallUsd,
    canCoverFromSpot,
    projectedLiqBufferPct,
    remainingSpotUsdcAfterTransfer,
    actionText,
  };
}

/**
 * 纯函数：计算借贷低 HF 纯还债修复金额（L219：零撤押直还使 ΔD/D > ΔC/C=0，单步将 HF 抬回 >= targetHf）
 * 及高 HF 安全可增借金额（保持借后 HF >= safePostBorrowHf）。
 */
export function computeLendingDebtAdjustment(params: {
  readonly totalCollateralUsd: number;
  readonly totalDebtUsd: number;
  readonly availableBorrowsUsd: number;
  readonly healthFactor: number | null;
  readonly hasCollateral: boolean;
  readonly hasDebt: boolean;
}): {
  readonly repayToRestoreHf125Usd: number;
  readonly safeAdditionalBorrowToHf135Usd: number;
} {
  let repayToRestoreHf125Usd = 0;
  if (
    params.hasDebt
    && params.totalDebtUsd > 0
    && params.healthFactor !== null
    && params.healthFactor < SPOT_SHIELD_THRESHOLDS.lendingLowHfRecover
  ) {
    const rawRepay = params.totalDebtUsd * (1 - params.healthFactor / SPOT_SHIELD_THRESHOLDS.lendingLowHfRecover);
    repayToRestoreHf125Usd = Math.max(1, Math.min(ceilUsd(params.totalDebtUsd), ceilUsd(rawRepay)));
  }

  let safeAdditionalBorrowToHf135Usd = 0;
  if (params.hasCollateral && params.availableBorrowsUsd > 0) {
    if (!params.hasDebt || params.totalDebtUsd <= 0) {
      safeAdditionalBorrowToHf135Usd = Math.max(
        0,
        Math.floor(params.availableBorrowsUsd / SPOT_SHIELD_THRESHOLDS.lendingSafePostBorrowHf),
      );
    } else if (
      params.healthFactor !== null
      && params.healthFactor > SPOT_SHIELD_THRESHOLDS.lendingSafePostBorrowHf
    ) {
      const maxByHf = params.totalDebtUsd * (params.healthFactor / SPOT_SHIELD_THRESHOLDS.lendingSafePostBorrowHf - 1);
      safeAdditionalBorrowToHf135Usd = Math.max(0, Math.floor(Math.min(params.availableBorrowsUsd, maxByHf)));
    }
  }

  return { repayToRestoreHf125Usd, safeAdditionalBorrowToHf135Usd };
}

export function buildSpotShieldFeishuCard(params: {
  readonly at: number;
  readonly accountLabel: string;
  readonly tier: 'L1' | 'L2';
  readonly action: 'triggered' | 'reminded' | 'recovered';
  readonly severity: 'P0' | 'P1' | 'P2';
  readonly title: string;
  readonly metrics: readonly { readonly label: string; readonly value: string; readonly sub?: string }[];
  readonly detail: string;
  readonly actionText: string;
}): FeishuCard {
  const template: FeishuCardTemplate = params.action === 'recovered'
    ? 'green'
    : params.severity === 'P0'
      ? 'red'
      : params.tier === 'L1'
        ? 'orange'
        : 'orange';

  const statusTag = params.action === 'recovered'
    ? '已恢复安全线'
    : params.action === 'reminded'
      ? `${params.severity} 持续提醒`
      : `${params.severity} 立即处置`;

  const cols = params.metrics.slice(0, 3).map(m =>
    cardMetric(
      m.label,
      m.value,
      {
        size: 'heading-2',
        color: params.action === 'recovered' ? 'green' : params.severity === 'P0' ? 'red' : 'orange',
        sub: m.sub ?? null,
      },
    ),
  );

  const elements: unknown[] = [
    ...(cols.length > 0 ? [cardColumns(cols, { background: 'grey', padding: '8px' })] : []),
    cardDivider(),
    cardText(truncateUtf8(params.detail, 600), 'normal', 'default'),
    cardText(`建议操作：${truncateUtf8(params.actionText, 600)}`, 'normal', params.action === 'recovered' ? 'green' : 'red'),
    cardText(`账户：${params.accountLabel} · ${formatFeishuStamp(params.at)}`, 'notation', 'grey'),
  ];

  const rawCard = buildFeishuCard({
    template,
    title: `【${params.tier} 热备盾 · ${statusTag}】${params.title}`,
    subtitle: `${params.accountLabel} · 跨链借贷与 HL Spot 护盾`,
    summary: `${params.accountLabel} ${params.title}：${params.actionText}`,
    elements,
  });
  const sanitized = redactCardValue(rawCard, redactSpotShieldText);
  return isValidFeishuCard(sanitized, MAX_ALERT_CARD_BYTES) ? sanitized : rawCard;
}

export interface SpotShieldAccountRawInputs {
  readonly hyperCore: HyperCoreShieldReadResult;
  readonly hyperLend: HyperLendReadResult;
  readonly aave: MultiChainAaveHealthResult;
}

export interface SpotShieldGuardianOptions {
  readonly now?: () => number;
  readonly fetcher?: Fetcher;
  readonly hyperCoreInfoUrl?: string;
  readonly hyperEvmRpcUrls?: readonly string[];
  readonly ethereumRpcUrls?: readonly string[];
  readonly arbitrumRpcUrls?: readonly string[];
  readonly l1CriticalCooldownMs?: number;
  readonly l1WarningCooldownMs?: number;
  readonly tier2CooldownMs?: number;
  readonly hyperCoreMaxAgeMs?: number;
  readonly lendingMaxAgeMs?: number;
  readonly notifyRecovery?: boolean;
  readonly readHyperCore?: (address: string, options: HyperCoreShieldReadOptions) => Promise<HyperCoreShieldReadResult>;
  readonly readHyperLend?: (address: string, options: HyperLendReadOptions) => Promise<HyperLendReadResult>;
  readonly readAave?: (address: string, options: MultiChainAaveReadOptions) => Promise<MultiChainAaveHealthResult>;
  readonly onAlert?: (dispatch: SpotShieldAlertDispatch) => void | Promise<void>;
}

export interface SpotShieldPersistedState {
  readonly version: 1;
  readonly rules: Readonly<Record<string, AlertHysteresisSnapshot>>;
}

interface AccountRuleTrackers {
  readonly l1Critical: ReturnType<typeof createAlertHysteresis>;
  readonly l1Warning: ReturnType<typeof createAlertHysteresis>;
  readonly spotLow: ReturnType<typeof createAlertHysteresis>;
  readonly hfLow: Readonly<Record<LendingProtocolKey, ReturnType<typeof createAlertHysteresis>>>;
  readonly hfHighRebalance: Readonly<Record<LendingProtocolKey, ReturnType<typeof createAlertHysteresis>>>;
}

const PROTOCOL_KEYS: readonly LendingProtocolKey[] = ['hyperlend_999', 'aave_eth_1', 'aave_arb_42161'];
const RECENT_DISPATCH_LIMIT = 40;

export interface SpotShieldGuardian {
  evaluateWallet(
    wallet: TrackedSpotShieldWallet,
    rawOverride?: SpotShieldAccountRawInputs,
    signal?: AbortSignal,
  ): Promise<{ view: SpotShieldAccountView; dispatches: SpotShieldAlertDispatch[] }>;
  evaluateAll(
    wallets: readonly TrackedSpotShieldWallet[],
    meta: { imported: boolean; generation: string | null },
    signal?: AbortSignal,
  ): Promise<{ view: AssetSpotShieldView; dispatches: SpotShieldAlertDispatch[] }>;
  latestView(meta: { imported: boolean; generation: string | null }): AssetSpotShieldView;
  pruneAccounts(validAccountIds: ReadonlySet<string>): void;
  exportState(): SpotShieldPersistedState;
  restoreState(raw: unknown): boolean;
}

export function emptySpotShieldView(
  meta: { imported: boolean; generation: string | null },
  checkedAt: string | null = null,
): AssetSpotShieldView {
  return {
    imported: meta.imported,
    generation: meta.generation,
    checkedAt,
    configuredAccountCount: 0,
    overallStatus: 'idle',
    thresholds: SPOT_SHIELD_THRESHOLDS,
    accounts: [],
    activeAlertCount: 0,
    recentDispatches: [],
  };
}

export function createSpotShieldGuardian(options: SpotShieldGuardianOptions = {}): SpotShieldGuardian {
  const now = options.now ?? Date.now;
  const fetcher = options.fetcher ?? fetch;
  const l1CriticalCooldownMs = options.l1CriticalCooldownMs ?? 10 * 60_000;
  const l1WarningCooldownMs = options.l1WarningCooldownMs ?? 20 * 60_000;
  const tier2CooldownMs = options.tier2CooldownMs ?? 30 * 60_000;
  const hyperCoreMaxAgeMs = options.hyperCoreMaxAgeMs ?? DEFAULT_HYPERCORE_MAX_AGE_MS;
  const lendingMaxAgeMs = options.lendingMaxAgeMs ?? DEFAULT_LENDING_MAX_AGE_MS;
  const notifyRecovery = options.notifyRecovery ?? true;

  const readHyperCoreFn = options.readHyperCore ?? readHyperCoreSpotShield;
  const readHyperLendFn = options.readHyperLend ?? readHyperLendAccount;
  const readAaveFn = options.readAave ?? readMultiChainAaveHealth;

  const trackersByAccount = new Map<string, AccountRuleTrackers>();
  const latestAccountViews = new Map<string, SpotShieldAccountView>();
  const recentDispatches: Omit<SpotShieldAlertDispatch, 'card'>[] = [];
  let lastCheckedAtIso: string | null = null;
  let dispatchSeq = 0;

  function makeTrackers(): AccountRuleTrackers {
    const makeLowHf = () =>
      createAlertHysteresis({
        direction: 'below',
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.lendingLowHfTrigger - STRICT_EPS,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.lendingLowHfRecover,
        cooldownMs: tier2CooldownMs,
        maxSnapshotAgeMs: lendingMaxAgeMs,
        maxFutureSkewMs: FUTURE_TOLERANCE_MS,
      });
    const makeHighHf = () =>
      createAlertHysteresis({
        direction: 'above',
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.lendingHighHfTrigger + STRICT_EPS,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.lendingHighHfRecover,
        cooldownMs: tier2CooldownMs,
        maxSnapshotAgeMs: Math.max(lendingMaxAgeMs, hyperCoreMaxAgeMs),
        maxFutureSkewMs: FUTURE_TOLERANCE_MS,
      });

    return {
      l1Critical: createAlertHysteresis({
        direction: 'below',
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.l1CriticalLiqBufferPct - STRICT_EPS,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct,
        cooldownMs: l1CriticalCooldownMs,
        maxSnapshotAgeMs: hyperCoreMaxAgeMs,
        maxFutureSkewMs: FUTURE_TOLERANCE_MS,
      }),
      l1Warning: createAlertHysteresis({
        direction: 'below',
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.l1WarningLiqBufferPct - STRICT_EPS,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct,
        cooldownMs: l1WarningCooldownMs,
        maxSnapshotAgeMs: hyperCoreMaxAgeMs,
        maxFutureSkewMs: FUTURE_TOLERANCE_MS,
      }),
      spotLow: createAlertHysteresis({
        direction: 'below',
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.spotShieldTriggerPct - STRICT_EPS,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.spotShieldRecoverPct,
        cooldownMs: tier2CooldownMs,
        maxSnapshotAgeMs: hyperCoreMaxAgeMs,
        maxFutureSkewMs: FUTURE_TOLERANCE_MS,
      }),
      hfLow: {
        hyperlend_999: makeLowHf(),
        aave_eth_1: makeLowHf(),
        aave_arb_42161: makeLowHf(),
      },
      hfHighRebalance: {
        hyperlend_999: makeHighHf(),
        aave_eth_1: makeHighHf(),
        aave_arb_42161: makeHighHf(),
      },
    };
  }

  function getTrackers(accountId: string): AccountRuleTrackers {
    let found = trackersByAccount.get(accountId);
    if (!found) {
      found = makeTrackers();
      trackersByAccount.set(accountId, found);
    }
    return found;
  }

  function recordDispatch(dispatch: SpotShieldAlertDispatch): void {
    const { card: _card, ...summary } = dispatch;
    recentDispatches.unshift(summary);
    if (recentDispatches.length > RECENT_DISPATCH_LIMIT) {
      recentDispatches.length = RECENT_DISPATCH_LIMIT;
    }
  }

  async function emitIfNeeded(
    out: SpotShieldAlertDispatch[],
    action: AlertHysteresisAction,
    build: (act: 'triggered' | 'reminded' | 'recovered') => SpotShieldAlertDispatch,
  ): Promise<void> {
    if (action !== 'triggered' && action !== 'reminded' && action !== 'recovered') return;
    if (action === 'recovered' && !notifyRecovery) return;
    const dispatch = build(action);
    out.push(dispatch);
    recordDispatch(dispatch);
    if (options.onAlert) {
      await options.onAlert(dispatch);
    }
  }

  function buildConsolidatedHypeDelta(
    hyperLend: HyperLendReadResult,
    hyperCore: HyperCoreShieldReadResult,
  ): ConsolidatedHypeDeltaView {
    if (hyperLend.status !== 'ok') {
      return {
        status: hyperLend.status,
        eModeActive: false,
        isCorrelatedEModeLoop: false,
        kHypeToHypeRatio: null,
        wstHypeToHypeRatio: null,
        rateSource: null,
        grossLendingHypeLong: null,
        grossLendingHypeDebt: null,
        internallyHedgedHype: null,
        internalDebtHedgeRatioPct: null,
        netLendingHypeDelta: null,
        walletIdleHypeLong: null,
        hlSpotAndStakedHypeLong: hyperCore.status === 'ok'
          ? round4(hyperCore.data.spotHypeQty + hyperCore.data.stakedHypeQty)
          : null,
        consolidatedLongHype: null,
        hlPerpHypeSigned: hyperCore.status === 'ok' ? hyperCore.data.perpHypeSignedQty : null,
        netResidualHypeDelta: null,
        perpHedgeMatchPct: null,
        summaryText: redactSpotShieldText(hyperLend.message) + '（fail-closed：不按零敞口计）',
      };
    }

    const hd = hyperLend.hypeDelta;
    const hlSpotStaked = hyperCore.status === 'ok'
      ? round4(hyperCore.data.spotHypeQty + hyperCore.data.stakedHypeQty)
      : null;
    const hlPerpSigned = hyperCore.status === 'ok' ? hyperCore.data.perpHypeSignedQty : null;
    const consolidatedLongHype = hlSpotStaked !== null
      ? round4(hd.totalOnChainNetHypeDelta + hlSpotStaked)
      : round4(hd.totalOnChainNetHypeDelta);
    const netResidualHypeDelta = hlPerpSigned !== null
      ? round4(consolidatedLongHype + hlPerpSigned)
      : null;
    const perpShortAbs = hlPerpSigned !== null && hlPerpSigned < 0 ? Math.abs(hlPerpSigned) : 0;
    const perpHedgeMatchPct = hlPerpSigned !== null && consolidatedLongHype > 0.01
      ? round2((perpShortAbs / consolidatedLongHype) * 100)
      : null;

    let summaryText: string;
    if (hd.grossLendingHypeLong <= 0 && hd.walletIdleHypeLong <= 0 && (hlSpotStaked ?? 0) <= 0) {
      summaryText = '无链上 kHYPE / WHYPE 循环仓或现货 HYPE 敞口';
    } else if (hd.isCorrelatedEModeLoop) {
      const perpPart = perpHedgeMatchPct !== null
        ? `；HL 永续空单 ${hlPerpSigned!.toFixed(2)} HYPE 对净敞口覆盖率 ${perpHedgeMatchPct.toFixed(2)}%`
        : '（HyperCore 合约未就绪，暂未合并空腿）';
      summaryText = `E-Mode 同币负债内生对冲已识别：抵押折合 ${hd.grossLendingHypeLong.toFixed(2)} HYPE - 同币债务 ${hd.grossLendingHypeDebt.toFixed(2)} HYPE（内部抵消 ${hd.internalDebtHedgeRatioPct.toFixed(1)}%），链上净敞口仅 +${hd.totalOnChainNetHypeDelta.toFixed(2)} HYPE${perpPart}`;
    } else {
      summaryText = `链上净 HYPE 敞口 ${hd.totalOnChainNetHypeDelta.toFixed(2)} HYPE`
        + (perpHedgeMatchPct !== null ? ` · HL 空单覆盖 ${perpHedgeMatchPct.toFixed(1)}%` : '');
    }

    return {
      status: hyperCore.status === 'ok' ? 'ok' : hyperCore.status,
      eModeActive: hyperLend.account.eModeActive,
      isCorrelatedEModeLoop: hd.isCorrelatedEModeLoop,
      kHypeToHypeRatio: hd.kHypeToHypeRatio,
      wstHypeToHypeRatio: hd.wstHypeToHypeRatio,
      rateSource: hd.rateSource,
      grossLendingHypeLong: hd.grossLendingHypeLong,
      grossLendingHypeDebt: hd.grossLendingHypeDebt,
      internallyHedgedHype: hd.internallyHedgedHype,
      internalDebtHedgeRatioPct: hd.internalDebtHedgeRatioPct,
      netLendingHypeDelta: hd.netLendingHypeDelta,
      walletIdleHypeLong: hd.walletIdleHypeLong,
      hlSpotAndStakedHypeLong: hlSpotStaked,
      consolidatedLongHype,
      hlPerpHypeSigned: hlPerpSigned,
      netResidualHypeDelta,
      perpHedgeMatchPct,
      summaryText,
    };
  }

  function buildUnreadableInputs(observedAt: number, reason: string): SpotShieldAccountRawInputs {
    const safeReason = redactSpotShieldText(reason);
    const unavailableAave = (chainId: 1 | 42161, chainKey: 'ethereum' | 'arbitrum', chainLabel: string): AaveChainReadResult => ({
      status: 'unavailable',
      chainId,
      chainKey,
      chainLabel,
      errorCode: 'invalid_address',
      message: safeReason,
      observedAt,
      blockTimestampMs: null,
      account: null,
    });
    return {
      hyperCore: {
        status: 'unavailable',
        observedAt,
        snapshotTs: null,
        data: null,
        errorCode: 'invalid_address',
        message: safeReason,
      },
      hyperLend: {
        status: 'unavailable',
        chainId: 999,
        errorCode: 'invalid_address',
        message: safeReason,
        observedAt,
        blockTimestampMs: null,
        account: null,
        reserves: [],
        hypeDelta: null,
      },
      aave: {
        ethereum: unavailableAave(1, 'ethereum', 'Ethereum Aave v3'),
        arbitrum: unavailableAave(42161, 'arbitrum', 'Arbitrum Aave v3'),
        allChainsAvailable: false,
        lowestKnownHealthFactor: null,
        lowestKnownChain: null,
        totalKnownCollateralUsd: 0,
        totalKnownDebtUsd: 0,
      },
    };
  }

  async function evaluateWallet(
    wallet: TrackedSpotShieldWallet,
    rawOverride?: SpotShieldAccountRawInputs,
    signal?: AbortSignal,
  ): Promise<{ view: SpotShieldAccountView; dispatches: SpotShieldAlertDispatch[] }> {
    const evalAt = now();
    const accountLabel = `${wallet.name}（尾号 ${wallet.addressTail || '----'}）`;
    const trackers = getTrackers(wallet.accountId);
    const dispatches: SpotShieldAlertDispatch[] = [];

    let inputs: SpotShieldAccountRawInputs;
    if (rawOverride) {
      inputs = rawOverride;
    } else if (!wallet.address) {
      inputs = buildUnreadableInputs(evalAt, wallet.unreadableError ?? '钱包地址无法解密读取');
    } else {
      const addr = wallet.address;
      const [hyperCore, aave] = await Promise.all([
        readHyperCoreFn(addr, {
          fetcher,
          infoUrl: options.hyperCoreInfoUrl,
          now,
          signal,
          maxSnapshotAgeMs: hyperCoreMaxAgeMs,
        }),
        readAaveFn(addr, {
          fetcher,
          ethereumRpcUrls: options.ethereumRpcUrls,
          arbitrumRpcUrls: options.arbitrumRpcUrls,
          now,
          signal,
          maxBlockAgeMs: lendingMaxAgeMs,
        }),
      ]);
      const hypeShortLeg = hyperCore.status === 'ok'
        ? hyperCore.data.shortLegs.find(leg => isHypePerpSymbol(leg.coin))
        : undefined;
      const hyperLend = await readHyperLendFn(addr, {
        fetcher,
        rpcUrls: options.hyperEvmRpcUrls,
        now,
        signal,
        maxBlockAgeMs: lendingMaxAgeMs,
        hypeMarkPxUsd: hypeShortLeg?.markPx ?? null,
      });
      inputs = { hyperCore, hyperLend, aave };
    }

    const { hyperCore, hyperLend, aave } = inputs;
    const hcOk = hyperCore.status === 'ok';
    const hcData = hcOk ? hyperCore.data : null;
    const spotToPerp = computeSpotToPerpTopUp(hcData, SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct);

    const degradedReasons: string[] = [];
    if (!hcOk) degradedReasons.push(redactSpotShieldText(hyperCore.message));
    if (hyperLend.status !== 'ok') degradedReasons.push(redactSpotShieldText(hyperLend.message));
    if (aave.ethereum.status !== 'ok') degradedReasons.push(redactSpotShieldText(aave.ethereum.message));
    if (aave.arbitrum.status !== 'ok') degradedReasons.push(redactSpotShieldText(aave.arbitrum.message));

    const activeAlerts: ActiveSpotShieldAlertView[] = [];
    const crossChainAdvisories: string[] = [];

    // ==================== L1：内部秒级补保层（< 10% 高优 / < 12% 预警 / >= 15% 迟滞恢复）====================
    // 统一保证金下全仓腿已共享 Spot USDC（spotToPerp.recommendedTransferUsd === 0），不再误发内部 Spot -> Perp 告警
    const hasSpotReserveForL1 = (hcData?.availableSpotUsdc ?? 0) >= 1
      && (!hcData?.sharedMarginPool || spotToPerp.recommendedTransferUsd >= 1);
    const rawLiqBuf = hcData
      ? (hcData.tightestShortLeg?.liqBufferPct ?? 100)
      : null;

    // 当未激活且无可用 Spot USDC 时不新触发 L1 Spot->Perp（由 L2 热备枯竭告警承接）；一旦已激活则必须等强平缓冲回到 >= 15% 才恢复！
    const l1CritInputValue = !hcOk
      ? null
      : (!trackers.l1Critical.snapshot().active && !hasSpotReserveForL1)
        ? 100
        : rawLiqBuf;
    const l1CritEval = trackers.l1Critical.evaluate({
      value: l1CritInputValue,
      observedAt: evalAt,
      snapshotTs: hcOk ? hyperCore.snapshotTs : null,
      sourceAvailable: hcOk,
      sourceId: 'hypercore',
    });

    const l1WarnInputValue = !hcOk
      ? null
      : (!trackers.l1Warning.snapshot().active && !hasSpotReserveForL1)
        ? 100
        : rawLiqBuf;
    const l1WarnEval = trackers.l1Warning.evaluate({
      value: l1WarnInputValue,
      observedAt: evalAt,
      snapshotTs: hcOk ? hyperCore.snapshotTs : null,
      sourceAvailable: hcOk,
      sourceId: 'hypercore',
    });

    const tightCoin = spotToPerp.tightestCoin ?? '永续空腿';
    await emitIfNeeded(dispatches, l1CritEval.action, act => {
      const id = `ss-${++dispatchSeq}`;
      const title = act === 'recovered'
        ? `HL 永续空腿强平缓冲已恢复至 >= ${SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct}%`
        : `${tightCoin} 空腿距强平仅 ${(rawLiqBuf ?? 0).toFixed(2)}%（< 10%），立即秒级 Spot -> Perp 补保`;
      const detail = act === 'recovered'
        ? `当前空腿最低强平缓冲已回到 ${(rawLiqBuf ?? SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct).toFixed(2)}%，退出 L1 紧急补保状态。`
        : `${tightCoin} 空腿距 liquidationPx 缓冲跌破 10% 红线，同账号 HyperCore 可用 Spot USDC 为 ${fmtUsdInt(hcData?.availableSpotUsdc ?? 0)}。`;
      const actionText = act === 'recovered'
        ? '保持 03:01 / 15:01 UTC 常规核对与 Spot USDC 热备水位监控'
        : spotToPerp.actionText;
      return {
        id,
        at: evalAt,
        accountId: wallet.accountId,
        accountLabel,
        ruleId: 'l1_spot_to_perp_critical',
        kind: 'l1_spot_to_perp_critical',
        tier: 'L1',
        action: act,
        severity: 'P0',
        title,
        text: `【L1 秒级补保 · ${act}】${accountLabel} ${title}。${actionText}`,
        recommendedUsd: act === 'recovered' ? null : spotToPerp.recommendedTransferUsd,
        card: buildSpotShieldFeishuCard({
          at: evalAt,
          accountLabel,
          tier: 'L1',
          action: act,
          severity: 'P0',
          title,
          metrics: [
            { label: `${tightCoin} 强平缓冲`, value: `${(rawLiqBuf ?? 0).toFixed(2)}%`, sub: '触发 <10% / 恢复 >=15%' },
            { label: '建议 Spot->Perp', value: fmtUsdInt(spotToPerp.recommendedTransferUsd), sub: 'usdClassTransfer <1s' },
            { label: '可用 Spot USDC', value: fmtUsdInt(hcData?.availableSpotUsdc ?? 0), sub: `划转后余 ${fmtUsdInt(spotToPerp.remainingSpotUsdcAfterTransfer)}` },
          ],
          detail,
          actionText,
        }),
      };
    });

    // 若同拍未触发 L1 P0 紧急卡片，则处理 L1 < 12% 预警卡片（避免同一时刻连发两张 L1 卡）
    if (
      l1CritEval.action !== 'triggered'
      && l1CritEval.action !== 'reminded'
      && !(l1CritEval.action === 'recovered' && l1WarnEval.action === 'recovered')
    ) {
      await emitIfNeeded(dispatches, l1WarnEval.action, act => {
        const id = `ss-${++dispatchSeq}`;
        const title = act === 'recovered'
          ? `HL 永续空腿强平缓冲预警解除（>= ${SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct}%）`
          : `${tightCoin} 空腿强平缓冲 ${(rawLiqBuf ?? 0).toFixed(2)}% 进入 < 12% 预警区`;
        const detail = act === 'recovered'
          ? `当前空腿强平缓冲已回升至 ${(rawLiqBuf ?? SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct).toFixed(2)}%。`
          : `${tightCoin} 空腿接近 10% 紧急线，同账号可用 Spot USDC 热备 ${fmtUsdInt(hcData?.availableSpotUsdc ?? 0)}。`;
        const actionText = act === 'recovered'
          ? '继续维持双层热备盾监控'
          : spotToPerp.actionText;
        return {
          id,
          at: evalAt,
          accountId: wallet.accountId,
          accountLabel,
          ruleId: 'l1_spot_to_perp_warning',
          kind: 'l1_spot_to_perp_warning',
          tier: 'L1',
          action: act,
          severity: 'P1',
          title,
          text: `【L1 强平缓冲预警 · ${act}】${accountLabel} ${title}。${actionText}`,
          recommendedUsd: act === 'recovered' ? null : spotToPerp.recommendedTransferUsd,
          card: buildSpotShieldFeishuCard({
            at: evalAt,
            accountLabel,
            tier: 'L1',
            action: act,
            severity: 'P1',
            title,
            metrics: [
              { label: `${tightCoin} 强平缓冲`, value: `${(rawLiqBuf ?? 0).toFixed(2)}%`, sub: '预警 <12% / 恢复 >=15%' },
              { label: '预备 Spot->Perp', value: fmtUsdInt(spotToPerp.recommendedTransferUsd), sub: '目标恢复至 15%' },
              { label: '可用 Spot USDC', value: fmtUsdInt(hcData?.availableSpotUsdc ?? 0) },
            ],
            detail,
            actionText,
          }),
        };
      });
    }

    if (l1CritEval.active) {
      activeAlerts.push({
        ruleId: 'l1_spot_to_perp_critical',
        kind: 'l1_spot_to_perp_critical',
        tier: 'L1',
        severity: 'P0',
        tone: 'critical',
        title: !hcOk
          ? 'L1 永续强平缓冲紧急告警保持中（HyperCore 数据源暂不可用，L228 锁定未解除）'
          : `${tightCoin} 空腿强平缓冲 ${(rawLiqBuf ?? l1CritEval.snapshot.lastValue ?? 0).toFixed(2)}%（未回到 >= 15% 恢复线）`,
        detail: hcOk
          ? `可用 Spot USDC ${fmtUsdInt(hcData!.availableSpotUsdc)} · 空头总名义额 ${fmtUsdInt(hcData!.totalShortNotionalUsd)}`
          : hyperCore.message,
        actionText: hcOk ? spotToPerp.actionText : '请先恢复 HyperCore 只读连接并核实永续强平缓冲 >= 15% 后再解除告警',
        currentValue: hcOk ? rawLiqBuf : l1CritEval.snapshot.lastValue,
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.l1CriticalLiqBufferPct,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct,
        activeSince: l1CritEval.snapshot.activeSince,
        heldDuringOutage: !hcOk,
      });
    } else if (l1WarnEval.active) {
      activeAlerts.push({
        ruleId: 'l1_spot_to_perp_warning',
        kind: 'l1_spot_to_perp_warning',
        tier: 'L1',
        severity: 'P1',
        tone: 'warning',
        title: !hcOk
          ? 'L1 永续强平缓冲预警保持中（HyperCore 数据源暂不可用，L228 锁定未解除）'
          : `${tightCoin} 空腿强平缓冲 ${(rawLiqBuf ?? l1WarnEval.snapshot.lastValue ?? 0).toFixed(2)}% 处于预警/迟滞区（恢复线 >= 15%）`,
        detail: hcOk
          ? `可用 Spot USDC ${fmtUsdInt(hcData!.availableSpotUsdc)} · 建议提前划转恢复 15% 缓冲`
          : hyperCore.message,
        actionText: hcOk ? spotToPerp.actionText : '等待新鲜 HyperCore 快照确认强平缓冲 >= 15%',
        currentValue: hcOk ? rawLiqBuf : l1WarnEval.snapshot.lastValue,
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.l1WarningLiqBufferPct,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct,
        activeSince: l1WarnEval.snapshot.activeSince,
        heldDuringOutage: !hcOk,
      });
    }

    // ==================== L2-A：HyperCore Spot USDC 热备水位 (< 5% 触发 / >= 7% 恢复) ====================
    const replenishToFloor7PctUsd = hcData && hcData.totalShortNotionalUsd > 0
      ? Math.max(0, ceilUsd(hcData.totalShortNotionalUsd * (SPOT_SHIELD_THRESHOLDS.spotShieldRecoverPct / 100) - hcData.availableSpotUsdc))
      : 0;
    const replenishToTarget12PctUsd = hcData && hcData.totalShortNotionalUsd > 0
      ? Math.max(
          replenishToFloor7PctUsd,
          ceilUsd(hcData.totalShortNotionalUsd * (SPOT_SHIELD_THRESHOLDS.spotShieldTargetPct / 100) - hcData.availableSpotUsdc),
        )
      : 0;
    const excessProfitSweepUsd = hcData && hcData.totalShortNotionalUsd > 0 && (hcData.spotShieldRatioPct ?? 0) > SPOT_SHIELD_THRESHOLDS.spotShieldExcessPct
      ? Math.max(0, Math.floor(hcData.availableSpotUsdc - hcData.totalShortNotionalUsd * (SPOT_SHIELD_THRESHOLDS.spotShieldTargetPct / 100)))
      : 0;

    const spotRatioSample = !hcOk
      ? null
      : (hcData!.totalShortNotionalUsd > 0 ? hcData!.spotShieldRatioPct : 100);
    const spotLowEval = trackers.spotLow.evaluate({
      value: spotRatioSample,
      observedAt: evalAt,
      snapshotTs: hcOk ? hyperCore.snapshotTs : null,
      sourceAvailable: hcOk,
      sourceId: 'hypercore-spot',
    });

    const spotLowActionText = `经 Relay / Across / Circle CCTP（1.4–15.6m 到账）向同账号 HyperCore Spot 补充至少 ${fmtUsdInt(Math.max(1, replenishToFloor7PctUsd))} USDC（恢复 >= 7% 底线；理想 12% 目标需补 ${fmtUsdInt(Math.max(1, replenishToTarget12PctUsd))} USDC）`;

    await emitIfNeeded(dispatches, spotLowEval.action, act => {
      const id = `ss-${++dispatchSeq}`;
      const ratioNow = hcData?.spotShieldRatioPct ?? 0;
      const title = act === 'recovered'
        ? `HyperCore Spot USDC 热备水位已恢复至 ${ratioNow.toFixed(2)}%（>= 7%）`
        : `HyperCore Spot USDC 热备水位跌至 ${ratioNow.toFixed(2)}%（< 5% 空头名义额）`;
      const detail = act === 'recovered'
        ? `当前可用 Spot USDC ${fmtUsdInt(hcData?.availableSpotUsdc ?? 0)}，已重回空头名义额 7% 恢复线以上。`
        : `永续空头总名义额 ${fmtUsdInt(hcData?.totalShortNotionalUsd ?? 0)}，当前可用 Spot USDC 仅 ${fmtUsdInt(hcData?.availableSpotUsdc ?? 0)}，不足以抵御下一轮急涨补保。`;
      const actText = act === 'recovered' ? '继续保持 L1/L2 双层热备监控' : spotLowActionText;
      return {
        id,
        at: evalAt,
        accountId: wallet.accountId,
        accountLabel,
        ruleId: 'tier2_spot_shield_low',
        kind: 'tier2_spot_shield_low',
        tier: 'L2',
        action: act,
        severity: 'P1',
        title,
        text: `【L2 热备水位 · ${act}】${accountLabel} ${title}。${actText}`,
        recommendedUsd: act === 'recovered' ? null : Math.max(1, replenishToTarget12PctUsd),
        card: buildSpotShieldFeishuCard({
          at: evalAt,
          accountLabel,
          tier: 'L2',
          action: act,
          severity: 'P1',
          title,
          metrics: [
            { label: 'Spot 热备水位', value: `${ratioNow.toFixed(2)}%`, sub: '触发 <5% / 恢复 >=7%' },
            { label: '可用 Spot USDC', value: fmtUsdInt(hcData?.availableSpotUsdc ?? 0), sub: `空头名义 ${fmtUsdInt(hcData?.totalShortNotionalUsd ?? 0)}` },
            { label: '建议跨链补入', value: fmtUsdInt(Math.max(1, replenishToTarget12PctUsd)), sub: '目标恢复至 12% 基准' },
          ],
          detail,
          actionText: actText,
        }),
      };
    });

    if (spotLowEval.active) {
      activeAlerts.push({
        ruleId: 'tier2_spot_shield_low',
        kind: 'tier2_spot_shield_low',
        tier: 'L2',
        severity: 'P1',
        tone: 'warning',
        title: !hcOk
          ? 'Spot USDC 热备低水位告警保持中（HyperCore 数据源暂不可用，L228 锁定未解除）'
          : `Spot USDC 热备水位 ${(hcData?.spotShieldRatioPct ?? spotLowEval.snapshot.lastValue ?? 0).toFixed(2)}%（未回到 >= 7% 恢复线）`,
        detail: hcOk
          ? `可用 Spot USDC ${fmtUsdInt(hcData!.availableSpotUsdc)} / 空头名义额 ${fmtUsdInt(hcData!.totalShortNotionalUsd)}`
          : hyperCore.message,
        actionText: hcOk ? spotLowActionText : '等待新鲜 HyperCore 快照核实 Spot USDC 热备水位 >= 7%',
        currentValue: hcOk ? hcData?.spotShieldRatioPct ?? null : spotLowEval.snapshot.lastValue,
        triggerThreshold: SPOT_SHIELD_THRESHOLDS.spotShieldTriggerPct,
        recoverThreshold: SPOT_SHIELD_THRESHOLDS.spotShieldRecoverPct,
        activeSince: spotLowEval.snapshot.activeSince,
        heldDuringOutage: !hcOk,
      });
      if (hcOk) crossChainAdvisories.push(spotLowActionText);
    }

    // ==================== L2-B & L2-C：跨链借贷 HF (< 1.18 危险还债 / > 1.55 缺热备增借调平) ====================
    const rawMarkets: readonly {
      key: LendingProtocolKey;
      chainId: 999 | 1 | 42161;
      label: string;
      status: SpotShieldSourceStatus;
      errorMessage: string | null;
      blockNumber: number | null;
      blockTimestampMs: number | null;
      account: {
        hasPosition: boolean;
        hasDebt: boolean;
        hasCollateral: boolean;
        eModeActive: boolean;
        eModeCategoryId: number;
        totalCollateralUsd: number;
        totalDebtUsd: number;
        availableBorrowsUsd: number;
        ltvPct: number;
        currentLiquidationThresholdPct: number;
        healthFactor: number | null;
      } | null;
    }[] = [
      {
        key: 'hyperlend_999',
        chainId: 999,
        label: 'HyperEVM HyperLend',
        status: hyperLend.status,
        errorMessage: hyperLend.status === 'ok' ? null : redactSpotShieldText(hyperLend.message),
        blockNumber: hyperLend.status === 'ok' ? hyperLend.blockNumber : null,
        blockTimestampMs: hyperLend.blockTimestampMs,
        account: hyperLend.status === 'ok' ? hyperLend.account : null,
      },
      {
        key: 'aave_eth_1',
        chainId: 1,
        label: 'Ethereum Aave v3',
        status: aave.ethereum.status,
        errorMessage: aave.ethereum.status === 'ok' ? null : redactSpotShieldText(aave.ethereum.message),
        blockNumber: aave.ethereum.status === 'ok' ? aave.ethereum.blockNumber : null,
        blockTimestampMs: aave.ethereum.blockTimestampMs,
        account: aave.ethereum.status === 'ok' ? aave.ethereum.account : null,
      },
      {
        key: 'aave_arb_42161',
        chainId: 42161,
        label: 'Arbitrum Aave v3',
        status: aave.arbitrum.status,
        errorMessage: aave.arbitrum.status === 'ok' ? null : redactSpotShieldText(aave.arbitrum.message),
        blockNumber: aave.arbitrum.status === 'ok' ? aave.arbitrum.blockNumber : null,
        blockTimestampMs: aave.arbitrum.blockTimestampMs,
        account: aave.arbitrum.status === 'ok' ? aave.arbitrum.account : null,
      },
    ];

    const hlLacksReserve = Boolean(
      hcData
      && hcData.totalShortNotionalUsd > 0
      && (
        (hcData.spotShieldRatioPct !== null && hcData.spotShieldRatioPct < SPOT_SHIELD_THRESHOLDS.hlNeedsReserveSpotPct)
        || (hcData.tightestShortLeg?.liqBufferPct !== null && hcData.tightestShortLeg !== null && hcData.tightestShortLeg.liqBufferPct < SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct)
      ),
    );
    const hlReserveRecovered = Boolean(
      hcData
      && (
        hcData.totalShortNotionalUsd === 0
        || (
          (hcData.spotShieldRatioPct === null || hcData.spotShieldRatioPct >= SPOT_SHIELD_THRESHOLDS.hlRecoveredReserveSpotPct)
          && (hcData.tightestShortLeg === null || hcData.tightestShortLeg.liqBufferPct === null || hcData.tightestShortLeg.liqBufferPct >= SPOT_SHIELD_THRESHOLDS.l1RecoverLiqBufferPct + 1)
        )
      ),
    );

    const lendingMarkets: LendingMarketHealthView[] = [];

    for (const m of rawMarkets) {
      const mOk = m.status === 'ok' && m.account !== null;
      const adj = mOk
        ? computeLendingDebtAdjustment(m.account!)
        : { repayToRestoreHf125Usd: 0, safeAdditionalBorrowToHf135Usd: 0 };

      // 1) 低 HF (< 1.18 触发 / >= 1.25 恢复)
      const lowHfSample = !mOk
        ? null
        : (m.account!.hasDebt && m.account!.healthFactor !== null ? m.account!.healthFactor : 999);
      const lowEval = trackers.hfLow[m.key].evaluate({
        value: lowHfSample,
        observedAt: evalAt,
        snapshotTs: mOk ? m.blockTimestampMs : null,
        sourceAvailable: mOk,
        sourceId: m.key,
      });

      const sweepableHlCash = hcData
        ? Math.max(
            0,
            Math.floor(
              Math.max(0, hcData.availableSpotUsdc - hcData.totalShortNotionalUsd * 0.07) + hcData.perpWithdrawableUsd,
            ),
          )
        : 0;
      const lowHfActionText = mOk
        ? (m.key === 'hyperlend_999' && hyperLend.status === 'ok' && hyperLend.hypeDelta.isCorrelatedEModeLoop
            ? `${m.label} E-Mode 循环仓 HF = ${m.account!.healthFactor?.toFixed(3)}（< 1.18；同币 WHYPE 债务已抵消 ${hyperLend.hypeDelta.internalDebtHedgeRatioPct.toFixed(1)}% 币价波动，但借贷利差仍在累积），请补充约 ${fmtUsdInt(adj.repayToRestoreHf125Usd)} 等值还款或追加 kHYPE 抵押使 HF 回到 >= 1.25`
            : `从 HL 提回合约空单浮盈/富余 Spot USDC（当前可安全抽调约 ${fmtUsdInt(sweepableHlCash)}），经 Relay / Across / CCTP 跨链归还 ${m.label} 至少 ${fmtUsdInt(adj.repayToRestoreHf125Usd)} 债务以使 HF 恢复 >= 1.25（零撤押直还，严守 L219）`)
        : `请核查 ${m.label} 只读 RPC 状态并确认链上 HF >= 1.25`;

      await emitIfNeeded(dispatches, lowEval.action, act => {
        const id = `ss-${++dispatchSeq}`;
        const hfVal = m.account?.healthFactor;
        const title = act === 'recovered'
          ? `${m.label} 健康因子 HF 已恢复安全线（${hfVal !== null && hfVal !== undefined ? hfVal.toFixed(3) : '无负债'} >= 1.25）`
          : `${m.label} 健康因子 HF = ${(hfVal ?? 0).toFixed(3)} 跌破 1.18 危险线`;
        const detail = act === 'recovered'
          ? `${m.label} 当前抵押 ${fmtUsdInt(m.account?.totalCollateralUsd ?? 0)} / 债务 ${fmtUsdInt(m.account?.totalDebtUsd ?? 0)}，低 HF 风险解除。`
          : `${m.label} 抵押 ${fmtUsdInt(m.account?.totalCollateralUsd ?? 0)} / 债务 ${fmtUsdInt(m.account?.totalDebtUsd ?? 0)}，接近清算线，需尽快提回合约空单浮盈还款保 HF。`;
        const actText = act === 'recovered' ? '继续维持跨链 HF 与 HL 热备水位联动巡检' : lowHfActionText;
        return {
          id,
          at: evalAt,
          accountId: wallet.accountId,
          accountLabel,
          ruleId: `tier2_hf_low:${m.key}`,
          kind: 'tier2_lending_hf_low',
          tier: 'L2',
          action: act,
          severity: (hfVal ?? 1.18) < 1.08 ? 'P0' : 'P1',
          title,
          text: `【L2 借贷危险 HF · ${act}】${accountLabel} ${title}。${actText}`,
          recommendedUsd: act === 'recovered' ? null : adj.repayToRestoreHf125Usd,
          card: buildSpotShieldFeishuCard({
            at: evalAt,
            accountLabel,
            tier: 'L2',
            action: act,
            severity: (hfVal ?? 1.18) < 1.08 ? 'P0' : 'P1',
            title,
            metrics: [
              { label: `${m.label} HF`, value: hfVal !== null && hfVal !== undefined ? hfVal.toFixed(3) : '—', sub: '触发 <1.18 / 恢复 >=1.25' },
              { label: '建议直还债务', value: fmtUsdInt(adj.repayToRestoreHf125Usd), sub: '恢复 HF 至 1.25' },
              { label: '当前总债务', value: fmtUsdInt(m.account?.totalDebtUsd ?? 0), sub: `抵押 ${fmtUsdInt(m.account?.totalCollateralUsd ?? 0)}` },
            ],
            detail,
            actionText: actText,
          }),
        };
      });

      if (lowEval.active) {
        activeAlerts.push({
          ruleId: `tier2_hf_low:${m.key}`,
          kind: 'tier2_lending_hf_low',
          tier: 'L2',
          severity: (m.account?.healthFactor ?? lowEval.snapshot.lastValue ?? 1.15) < 1.08 ? 'P0' : 'P1',
          tone: 'critical',
          title: !mOk
            ? `${m.label} 低 HF 危险告警保持中（RPC 暂不可用，L228 锁定未解除）`
            : `${m.label} HF = ${(m.account!.healthFactor ?? lowEval.snapshot.lastValue ?? 0).toFixed(3)}（低于 1.25 恢复线）`,
          detail: mOk
            ? `抵押 ${fmtUsdInt(m.account!.totalCollateralUsd)} · 债务 ${fmtUsdInt(m.account!.totalDebtUsd)}`
            : (m.errorMessage ?? '借贷数据源不可用'),
          actionText: lowHfActionText,
          currentValue: mOk ? m.account!.healthFactor : lowEval.snapshot.lastValue,
          triggerThreshold: SPOT_SHIELD_THRESHOLDS.lendingLowHfTrigger,
          recoverThreshold: SPOT_SHIELD_THRESHOLDS.lendingLowHfRecover,
          activeSince: lowEval.snapshot.activeSince,
          heldDuringOutage: !mOk,
        });
        crossChainAdvisories.push(lowHfActionText);
      }

      // 2) 高 HF (> 1.55 触发 / <= 1.45 恢复) 耦合 HL 合约侧缺热备金（增借跨链补热备）
      const bothOk = mOk && hcOk;
      const highTrackerWasActive = trackers.hfHighRebalance[m.key].snapshot().active;
      let highSample: number | null = null;
      let combinedTs: number | null = null;
      if (bothOk) {
        combinedTs = Math.min(m.blockTimestampMs!, hyperCore.snapshotTs!);
        // 防止 combinedTs 因其中一侧区块时间未推进触发 clock_regression：与上次新鲜快照取单调不减（不超过 evalAt）
        const prevTs = trackers.hfHighRebalance[m.key].snapshot().lastFreshSnapshotTs;
        if (prevTs !== null && combinedTs <= prevTs && evalAt > prevTs) {
          combinedTs = Math.min(evalAt, Math.max(m.blockTimestampMs!, hyperCore.snapshotTs!));
        }
        const hasBorrowPower = m.account!.hasCollateral && m.account!.availableBorrowsUsd >= 200;
        const rawHf = hasBorrowPower ? (m.account!.healthFactor ?? 999) : 1.0;
        if (!highTrackerWasActive) {
          highSample = hlLacksReserve ? rawHf : 1.35;
        } else {
          highSample = hlReserveRecovered ? Math.min(rawHf, 1.40) : rawHf;
        }
      }

      const highEval = trackers.hfHighRebalance[m.key].evaluate({
        value: highSample,
        observedAt: evalAt,
        snapshotTs: combinedTs,
        sourceAvailable: bothOk,
        sourceId: `${m.key}+hypercore`,
      });

      const targetReplenish = Math.max(replenishToTarget12PctUsd, spotToPerp.shortfallUsd, 1);
      const suggestedBorrowUsd = Math.min(adj.safeAdditionalBorrowToHf135Usd, targetReplenish);
      const highHfActionText = bothOk
        ? `币价上行致 ${m.label} 抵押升值（HF = ${m.account!.healthFactor !== null ? m.account!.healthFactor.toFixed(2) : '无债充裕'} > 1.55）且 HL 热备不足（Spot 热备 ${(hcData!.spotShieldRatioPct ?? 0).toFixed(2)}%）：建议在 ${m.label} 安全增借 ${fmtUsdInt(Math.max(1, suggestedBorrowUsd || adj.safeAdditionalBorrowToHf135Usd))} 稳定币（借后 HF >= 1.35），经 Relay / Across / CCTP 补入 HyperCore Spot USDC`
        : `等待 ${m.label} 与 HyperCore 双侧新鲜快照确认调平结果`;

      await emitIfNeeded(dispatches, highEval.action, act => {
        const id = `ss-${++dispatchSeq}`;
        const hfDisplay = m.account?.healthFactor !== null && m.account?.healthFactor !== undefined
          ? m.account.healthFactor.toFixed(2)
          : '∞';
        const title = act === 'recovered'
          ? `${m.label} 增借补热备调平条件已收敛`
          : `${m.label} HF = ${hfDisplay} (> 1.55) 且 HL 侧缺热备金，可增借补充 Spot 热备`;
        const detail = act === 'recovered'
          ? `当前 ${m.label} HF 或 HL Spot 热备水位已回到目标区间。`
          : `${m.label} 可安全释放最高 ${fmtUsdInt(adj.safeAdditionalBorrowToHf135Usd)} 借款额度（保留 HF >= 1.35），同步补强 HL 空单热备盾。`;
        const actText = act === 'recovered' ? '跨链热备已重平衡' : highHfActionText;
        return {
          id,
          at: evalAt,
          accountId: wallet.accountId,
          accountLabel,
          ruleId: `tier2_hf_high_rebalance:${m.key}`,
          kind: 'tier2_lending_hf_high_rebalance',
          tier: 'L2',
          action: act,
          severity: 'P2',
          title,
          text: `【L2 跨链增借调平 · ${act}】${accountLabel} ${title}。${actText}`,
          recommendedUsd: act === 'recovered' ? null : Math.max(1, suggestedBorrowUsd || adj.safeAdditionalBorrowToHf135Usd),
          card: buildSpotShieldFeishuCard({
            at: evalAt,
            accountLabel,
            tier: 'L2',
            action: act,
            severity: 'P2',
            title,
            metrics: [
              { label: `${m.label} HF`, value: hfDisplay, sub: '触发 >1.55 + HL缺热备' },
              { label: '建议增借跨链', value: fmtUsdInt(Math.max(1, suggestedBorrowUsd || adj.safeAdditionalBorrowToHf135Usd)), sub: '借后 HF >= 1.35' },
              { label: 'HL Spot 热备率', value: `${(hcData?.spotShieldRatioPct ?? 0).toFixed(2)}%`, sub: '目标恢复至 12%' },
            ],
            detail,
            actionText: actText,
          }),
        };
      });

      if (highEval.active) {
        activeAlerts.push({
          ruleId: `tier2_hf_high_rebalance:${m.key}`,
          kind: 'tier2_lending_hf_high_rebalance',
          tier: 'L2',
          severity: 'P2',
          tone: 'opportunity',
          title: !bothOk
            ? `${m.label} 跨链增借调平提醒保持中（数据源暂不可用，L228 锁定未解除）`
            : `${m.label} HF 充裕 (> 1.55) 且 HL 侧需补热备金`,
          detail: bothOk
            ? `可安全增借上限 ${fmtUsdInt(adj.safeAdditionalBorrowToHf135Usd)} · HL Spot 热备 ${(hcData!.spotShieldRatioPct ?? 0).toFixed(2)}%`
            : '等待链上与 HyperCore 新鲜快照',
          actionText: highHfActionText,
          currentValue: mOk ? m.account!.healthFactor : highEval.snapshot.lastValue,
          triggerThreshold: SPOT_SHIELD_THRESHOLDS.lendingHighHfTrigger,
          recoverThreshold: SPOT_SHIELD_THRESHOLDS.lendingHighHfRecover,
          activeSince: highEval.snapshot.activeSince,
          heldDuringOutage: !bothOk,
        });
        if (bothOk) crossChainAdvisories.push(highHfActionText);
      }

      // 币价下跌 -> 合约空单浮盈富余（Spot 热备 > 18%）且借贷端有债务且 HF < 1.35 时的主动提回还债提示
      if (
        bothOk
        && excessProfitSweepUsd >= 500
        && m.account!.hasDebt
        && m.account!.healthFactor !== null
        && m.account!.healthFactor >= SPOT_SHIELD_THRESHOLDS.lendingLowHfTrigger
        && m.account!.healthFactor < 1.35
      ) {
        crossChainAdvisories.push(
          `币价回落致 HL Spot 热备充裕（${(hcData!.spotShieldRatioPct ?? 0).toFixed(1)}% > 18%，富余约 ${fmtUsdInt(excessProfitSweepUsd)}）：建议经 Relay / Across / CCTP 提回部分合约浮盈提前归还 ${m.label} 债务（当前 HF = ${m.account!.healthFactor.toFixed(2)}），预防继续下跌压低 HF`,
        );
      }

      let hfTone: LendingMarketHealthView['hfTone'] = 'unavailable';
      if (mOk) {
        if (!m.account!.hasDebt || m.account!.healthFactor === null) hfTone = 'no_debt';
        else if (m.account!.healthFactor < SPOT_SHIELD_THRESHOLDS.lendingLowHfTrigger || lowEval.active) hfTone = 'danger';
        else if (m.account!.healthFactor < SPOT_SHIELD_THRESHOLDS.lendingLowHfRecover) hfTone = 'watch';
        else if (m.account!.healthFactor > SPOT_SHIELD_THRESHOLDS.lendingHighHfTrigger) hfTone = 'ample';
        else hfTone = 'healthy';
      }

      lendingMarkets.push({
        protocolKey: m.key,
        chainId: m.chainId,
        label: m.label,
        status: m.status,
        errorMessage: m.errorMessage,
        blockNumber: m.blockNumber,
        blockTimestampMs: m.blockTimestampMs,
        hasPosition: mOk ? m.account!.hasPosition : false,
        hasDebt: mOk ? m.account!.hasDebt : false,
        eModeActive: mOk ? m.account!.eModeActive : false,
        eModeCategoryId: mOk ? m.account!.eModeCategoryId : 0,
        totalCollateralUsd: mOk ? m.account!.totalCollateralUsd : null,
        totalDebtUsd: mOk ? m.account!.totalDebtUsd : null,
        availableBorrowsUsd: mOk ? m.account!.availableBorrowsUsd : null,
        ltvPct: mOk ? m.account!.ltvPct : null,
        liquidationThresholdPct: mOk ? m.account!.currentLiquidationThresholdPct : null,
        healthFactor: mOk ? m.account!.healthFactor : null,
        hfTone,
        repayToRestoreHf125Usd: adj.repayToRestoreHf125Usd,
        safeAdditionalBorrowToHf135Usd: adj.safeAdditionalBorrowToHf135Usd,
        lowHfAlertActive: lowEval.active,
        highHfRebalanceAlertActive: highEval.active,
      });
    }

    let spotShieldTone: SpotShieldAccountView['hyperCore']['spotShieldTone'] = 'unavailable';
    if (hcOk && hcData) {
      if (hcData.totalShortNotionalUsd <= 0 || hcData.spotShieldRatioPct === null) spotShieldTone = 'idle';
      else if (hcData.spotShieldRatioPct < SPOT_SHIELD_THRESHOLDS.spotShieldTriggerPct || spotLowEval.active) spotShieldTone = 'danger';
      else if (hcData.spotShieldRatioPct < SPOT_SHIELD_THRESHOLDS.spotShieldRecoverPct) spotShieldTone = 'watch';
      else if (hcData.spotShieldRatioPct >= SPOT_SHIELD_THRESHOLDS.spotShieldTargetPct) spotShieldTone = 'ample';
      else spotShieldTone = 'healthy';
    }

    const allSourcesFresh = degradedReasons.length === 0;
    const hasCritical = activeAlerts.some(a => a.severity === 'P0' || a.tone === 'critical')
      || spotToPerp.urgency === 'depleted';
    const hasWarning = activeAlerts.length > 0 || spotToPerp.needed;

    const overallStatus: SpotShieldAccountView['overallStatus'] = hasCritical
      ? 'critical'
      : !allSourcesFresh
        ? 'degraded'
        : hasWarning
          ? 'warning'
          : 'healthy';

    const view: SpotShieldAccountView = {
      accountId: wallet.accountId,
      name: wallet.name,
      addressTail: wallet.addressTail,
      sources: [...wallet.sources],
      overallStatus,
      allSourcesFresh,
      degradedReasons,
      hyperCore: {
        status: hyperCore.status,
        errorMessage: hcOk ? null : redactSpotShieldText(hyperCore.message),
        snapshotTs: hyperCore.snapshotTs,
        availableSpotUsdc: hcData ? hcData.availableSpotUsdc : null,
        totalSpotUsdc: hcData ? hcData.totalSpotUsdc : null,
        perpAccountValueUsd: hcData ? hcData.perpAccountValueUsd : null,
        perpMarginUsedUsd: hcData ? hcData.perpMarginUsedUsd : null,
        perpWithdrawableUsd: hcData ? hcData.perpWithdrawableUsd : null,
        totalShortNotionalUsd: hcData ? hcData.totalShortNotionalUsd : null,
        spotShieldRatioPct: hcData ? hcData.spotShieldRatioPct : null,
        spotShieldTone,
        replenishToFloor7PctUsd,
        replenishToTarget12PctUsd,
        excessProfitSweepUsd,
        shortLegs: hcData ? hcData.shortLegs : [],
        tightestShortLeg: hcData ? hcData.tightestShortLeg : null,
      },
      spotToPerp,
      lendingMarkets,
      hypeDelta: buildConsolidatedHypeDelta(hyperLend, hyperCore),
      crossChainAdvisories,
      activeAlerts,
    };

    latestAccountViews.set(wallet.accountId, view);
    lastCheckedAtIso = new Date(evalAt).toISOString();
    return { view, dispatches };
  }

  function pruneAccounts(validAccountIds: ReadonlySet<string>): void {
    for (const id of [...trackersByAccount.keys()]) {
      if (!validAccountIds.has(id)) trackersByAccount.delete(id);
    }
    for (const id of [...latestAccountViews.keys()]) {
      if (!validAccountIds.has(id)) latestAccountViews.delete(id);
    }
  }

  function composeOverallView(
    accounts: readonly SpotShieldAccountView[],
    meta: { imported: boolean; generation: string | null },
    checkedAt: string | null,
  ): AssetSpotShieldView {
    if (!meta.imported || accounts.length === 0) {
      return {
        ...emptySpotShieldView(meta, checkedAt),
        recentDispatches: [...recentDispatches],
      };
    }
    let overallStatus: AssetSpotShieldView['overallStatus'] = 'healthy';
    if (accounts.some(a => a.overallStatus === 'critical')) overallStatus = 'critical';
    else if (accounts.some(a => a.overallStatus === 'degraded')) overallStatus = 'degraded';
    else if (accounts.some(a => a.overallStatus === 'warning')) overallStatus = 'warning';

    const activeAlertCount = accounts.reduce((sum, acc) => sum + acc.activeAlerts.length, 0);
    return {
      imported: meta.imported,
      generation: meta.generation,
      checkedAt,
      configuredAccountCount: accounts.length,
      overallStatus,
      thresholds: SPOT_SHIELD_THRESHOLDS,
      accounts,
      activeAlertCount,
      recentDispatches: [...recentDispatches],
    };
  }

  async function evaluateAll(
    wallets: readonly TrackedSpotShieldWallet[],
    meta: { imported: boolean; generation: string | null },
    signal?: AbortSignal,
  ): Promise<{ view: AssetSpotShieldView; dispatches: SpotShieldAlertDispatch[] }> {
    const startedAt = now();
    const validIds = new Set(wallets.map(w => w.accountId));
    pruneAccounts(validIds);

    if (!meta.imported || wallets.length === 0) {
      lastCheckedAtIso = new Date(startedAt).toISOString();
      return { view: composeOverallView([], meta, lastCheckedAtIso), dispatches: [] };
    }

    const allDispatches: SpotShieldAlertDispatch[] = [];
    const results = await Promise.all(
      wallets.map(wallet => evaluateWallet(wallet, undefined, signal)),
    );
    const views: SpotShieldAccountView[] = [];
    for (const res of results) {
      views.push(res.view);
      allDispatches.push(...res.dispatches);
    }
    // L049：采样时间使用本轮真实采样起点 startedAt，绝不以完成时刻延展有效期
    lastCheckedAtIso = new Date(startedAt).toISOString();
    return {
      view: composeOverallView(views, meta, lastCheckedAtIso),
      dispatches: allDispatches,
    };
  }

  function latestView(meta: { imported: boolean; generation: string | null }): AssetSpotShieldView {
    if (!meta.imported) return emptySpotShieldView(meta, null);
    return composeOverallView([...latestAccountViews.values()], meta, lastCheckedAtIso);
  }

  function exportState(): SpotShieldPersistedState {
    const rules: Record<string, AlertHysteresisSnapshot> = {};
    for (const [accId, tr] of trackersByAccount.entries()) {
      rules[`${accId}::l1Critical`] = tr.l1Critical.snapshot();
      rules[`${accId}::l1Warning`] = tr.l1Warning.snapshot();
      rules[`${accId}::spotLow`] = tr.spotLow.snapshot();
      for (const pk of PROTOCOL_KEYS) {
        rules[`${accId}::hfLow::${pk}`] = tr.hfLow[pk].snapshot();
        rules[`${accId}::hfHigh::${pk}`] = tr.hfHighRebalance[pk].snapshot();
      }
    }
    return { version: 1, rules };
  }

  function restoreState(raw: unknown): boolean {
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.rules)) return false;
    for (const [compositeKey, snapRaw] of Object.entries(raw.rules)) {
      const parsed = parseAlertHysteresisSnapshot(snapRaw);
      if (!parsed) return false;
      const parts = compositeKey.split('::');
      const accId = parts[0];
      const slot = parts[1];
      if (!accId || !slot) continue;
      const tr = getTrackers(accId);
      if (slot === 'l1Critical') tr.l1Critical.restore(parsed);
      else if (slot === 'l1Warning') tr.l1Warning.restore(parsed);
      else if (slot === 'spotLow') tr.spotLow.restore(parsed);
      else if (slot === 'hfLow' && parts[2] && (PROTOCOL_KEYS as readonly string[]).includes(parts[2])) {
        tr.hfLow[parts[2] as LendingProtocolKey].restore(parsed);
      } else if (slot === 'hfHigh' && parts[2] && (PROTOCOL_KEYS as readonly string[]).includes(parts[2])) {
        tr.hfHighRebalance[parts[2] as LendingProtocolKey].restore(parsed);
      }
    }
    return true;
  }

  return {
    evaluateWallet,
    evaluateAll,
    latestView,
    pruneAccounts,
    exportState,
    restoreState,
  };
}
