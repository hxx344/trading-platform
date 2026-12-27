// 除息套利双腿执行引擎（docs/exdiv-arb.md）。
// 覆盖监控、Shadow 模拟盘、手动双腿实盘（Preview → Confirm → 幂等提交）、自动规则建仓/平仓，
// 严格遵循 L039/L084/L093/L095/L205/L212（写前落盘、按 Leg 1 实际成交比例对冲、不确定态不盲目重发、异常态保留 L205 锁）。
import { createCrossDesk, type CrossBridge } from './cross-desk.ts';
import { createHash, randomUUID } from 'node:crypto';
import { accountKey, ContractError, exactKeys, positionOf, type AccountBinding, type AccountSnapshot } from '../contracts.ts';
import { add, cmp, floorToStep, fromUnits, min, sub, units } from '../decimal.ts';
import { VenueError, type AccountBalanceSnapshot, type OrderRequest, type VenueConnector } from '../connector.ts';
import { createBinanceConnector } from '../live/binance.ts';
import type { FetchLike } from '../live/http.ts';
import type { LiveCredentials } from '../live/values.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import type { ExDivAccountsManager } from './accounts.ts';
import { autoEntryTerms, computeNyCutoffUtcMs, normalizeExemptSymbols, nyseMarketCloseInfo, parseEventInput } from './calendar.ts';
import { formatHlPrice, formatHlSize, generateHlCloid, type HlXyzClient } from './hl-xyz-client.ts';
import {
  computeKoruMonitorView, createKoruHoldingsFetcher, evaluateKoruMonitorAlerts, koruFundingMetrics,
  isValidKoruHoldingsSnapshot, KORU_EVENT_ID, KORU_EX_DATE,
} from './koru-monitor.ts';
import { requireHlSizeDecimals, type ExDivMarketFeed } from './market-feed.ts';
import { binanceDividendWindow, computeEventPricing, openBlockReason } from './pricing.ts';
import type { ExDivStore, TradeRequestRecord } from './store.ts';
import {
  effectiveLegQuoteAt, sanitizeErrorText, type ExDivAutoRule, type ExDivEvent, type ExDivEventQuote, type ExDivEventRowView,
  type ExDivJob, type ExDivJobLeg, type ExDivLegQuote, type ExDivMode, type ExDivPosition,
  type ExDivPreview, type ExDivRebalancePreview, type ExDivSettings, type ExDivSide, type ExDivStateView,
  type ExDivVenue, type KoruHoldingsSnapshot, type KoruMonitorView, type KoruPositionCheck,
  type KoruRebalanceConfig, type KoruRebalanceOutcome, type PendingExDivAlertHandoff,
} from './types.ts';

const KORU_HOLDINGS_META_KEY = 'koru_holdings_cache';
const KORU_EXTRA_BINANCE_SYMBOLS = ['KORUUSDT', 'EWYUSDT'] as const;

const PREVIEW_TTL_MS = 20_000;
const LEG2_MAX_ATTEMPTS = 2;
/** 查单连续确认「查无此单」（Binance -2013 / HL unknownOid 且零成交证据）后配合实仓核对收敛的阈值（L039）。 */
const NOT_FOUND_CONVERGE_CHECKS = 3;
const NOT_FOUND_CONVERGE_WINDOW_MS = 120_000;
/** 两次计入有界「查无」的最小间隔（ms），防短时间连点/连查刷满阈值（P0-1）。 */
const NOT_FOUND_MIN_SPACING_MS = 5_000;
const AUTO_RULE_LOG_THROTTLE_MS = 60_000;
const AUTO_RULE_STATUS_THROTTLE_MS = 30_000;
/**
 * 首腿发出后的核单与对冲腿的总时限。这段不跟随页面请求或调度循环的取消信号：
 * 关页、反代超时或停机都不能让已成交的首腿丢掉对冲（L084/L095）。
 */
/** 首腿发出后每个阶段（首腿核单、对冲腿发单、对冲腿核单）各自的时限，前一阶段的耗时不占后一阶段的额度。 */
const SETTLE_TIMEOUT_MS = 15_000;

/** 校验依据只保存在执行进程，不接收客户端回传的账户、持仓或盘口参数。 */
interface CheckedPreview {
  preview: ExDivPreview;
  event: ExDivEvent;
  settingsRevision: number;
  quoteValidUntil: number;
  autoQuote?: ExDivEventQuote;
  positionHash: string | null;
  accounts: Partial<Record<ExDivVenue, string>>;
  leg1Quote: Pick<ExDivLegQuote, 'stepSize' | 'szDecimals' | 'bids' | 'asks'>;
  leg2Quote: Pick<ExDivLegQuote, 'stepSize' | 'tickSize' | 'bid' | 'ask' | 'minQty' | 'minNotional' | 'szDecimals' | 'bids' | 'asks'>;
  leg1IndexPrice?: number;
  leg2IndexPrice?: number;
}

interface CheckedRebalancePreview {
  preview: ExDivRebalancePreview;
  event: ExDivEvent;
  settingsRevision: number;
  configRevision: number;
  quoteValidUntil: number;
  positionHash: string;
  accounts: Partial<Record<ExDivVenue, string>>;
  ewyQuote: ExDivLegQuote;
  koruStepSize: string | null;
  ewyStepSize: string | null;
  positionCheck: KoruPositionCheck;
}

interface OpeningCheck {
  checked: CheckedPreview;
  rule?: ExDivAutoRule;
}

function tradingTerms(event: ExDivEvent): string {
  const { path, cutoffUtcMs, leg1, leg2 } = event;
  const leg = (l: typeof leg1) => [l.venue, l.symbol, l.openSide, l.notionalRatio];
  return JSON.stringify([path, event.exDate, cutoffUtcMs, leg(leg1), leg(leg2)]);
}

function needsEntryReview(event: ExDivEvent, rule: ExDivAutoRule): boolean {
  if (event.path === 'C' && (!rule.entryTerms || event.binanceDividendUsd === undefined)) return true;
  return rule.entryTerms !== undefined && rule.entryTerms !== autoEntryTerms(event);
}

function checkOpenWindow(event: ExDivEvent, at: number): void {
  const reason = openBlockReason(event, at);
  if (reason) throw new ContractError(409, 'entry_blocked', reason);
}

/** 旧版允许编辑已开仓的事件，退出和查盘口一律还原该仓自己的交易腿。 */
function exitEvent(event: ExDivEvent, pos: ExDivPosition): ExDivEvent {
  return {
    ...event, path: pos.path, name: pos.eventName,
    leg1: { ...event.leg1, venue: pos.leg1Venue, symbol: pos.leg1Symbol, openSide: pos.leg1Side },
    leg2: { ...event.leg2, venue: pos.leg2Venue, symbol: pos.leg2Symbol, openSide: pos.leg2Side },
  };
}

interface Leg2Summary {
  legs: ExDivJobLeg[];
  last: ExDivJobLeg | undefined;
  targetQty: string;
  totalFilledQty: string;
  avgPrice: number | null;
  hasUncertain: boolean;
  allZeroTerminal: boolean;
  fullyFilled: boolean;
}

function summarizeLeg2(legs: readonly ExDivJobLeg[]): Leg2Summary {
  const leg2s = legs.filter(l => l.legIndex === 2);
  const first = leg2s[0];
  const last = leg2s[leg2s.length - 1];
  const targetQty = first?.requestedQty ?? '0';
  let totalFilledQty = '0';
  let weightedSum = 0;
  let weightedQty = 0;
  for (const l of leg2s) {
    if (units(l.filledQty) <= 0n) continue;
    totalFilledQty = add(totalFilledQty, l.filledQty);
    const q = Number(l.filledQty);
    const px = l.avgPrice !== null ? Number(l.avgPrice) : NaN;
    if (Number.isFinite(q) && q > 0 && Number.isFinite(px) && px > 0) {
      weightedSum += q * px;
      weightedQty += q;
    }
  }
  const hasUncertain = leg2s.some(l => l.status === 'uncertain' || l.status === 'submitted');
  const allZeroTerminal = leg2s.every(
    l => (l.status === 'pending' || l.status === 'canceled' || l.status === 'rejected') && units(l.filledQty) === 0n,
  );
  const fullyFilled = !hasUncertain
    && leg2s.length > 0
    && units(targetQty) > 0n
    && units(totalFilledQty) > 0n
    && cmp(totalFilledQty, targetQty) === 0
    && leg2s.some(l => l.status === 'filled' || l.status === 'partial');
  return {
    legs: leg2s,
    last,
    targetQty,
    totalFilledQty,
    avgPrice: weightedQty > 0 ? weightedSum / weightedQty : null,
    hasUncertain,
    allZeroTerminal,
    fullyFilled,
  };
}

function isBoundedNotFoundLeg(leg: ExDivJobLeg, job: ExDivJob, at: number): boolean {
  const sentAt = leg.lastSentAt ?? job.createdAt;
  const firstAt = leg.firstNotFoundAt ?? null;
  const lastAt = leg.lastNotFoundAt ?? null;
  return leg.status === 'uncertain'
    && units(leg.filledQty) === 0n
    && leg.remoteOrderId === null
    && (leg.notFoundChecks ?? 0) >= NOT_FOUND_CONVERGE_CHECKS
    && at - sentAt >= NOT_FOUND_CONVERGE_WINDOW_MS
    && firstAt !== null
    && lastAt !== null
    && lastAt - firstAt >= NOT_FOUND_MIN_SPACING_MS;
}

/** L039 查无收敛实仓校验：仅允许 <= step/2 绝对步长容差，严禁任何百分比容差或硬编码默认步长（P0-1）。 */
function matchesStrictHalfStep(expected: string, actual: string, stepText: string | null): boolean {
  const stepNorm = normalizePositiveDecimal(stepText);
  if (!stepNorm) return false;
  let expU: bigint;
  let actU: bigint;
  try {
    expU = units(expected);
    actU = units(actual);
  } catch {
    return false;
  }
  if (expU === 0n) return actU === 0n;
  if (actU <= 0n) return false;
  const diff = actU >= expU ? actU - expU : expU - actU;
  return diff * 2n <= units(stepNorm);
}

function belowMinQty(qty: string, minQtyText: string | null | undefined): boolean {
  const minNorm = normalizePositiveDecimal(minQtyText);
  if (!minNorm) return false;
  try {
    return cmp(qty, minNorm) < 0;
  } catch {
    return false;
  }
}

/** 按 L2 盘口与保护限价模拟 IOC 滑点与部分成交（P2-6）。 */
function simulateShadowIocFill(params: {
  levels: readonly { price: number; size: number }[];
  side: ExDivSide;
  requestedQty: string;
  limitPrice: number;
  fallbackPrice: number;
  stepSize: string | null;
  szDecimals: number | null;
  venue: ExDivVenue;
}): { filledQty: string; avgPrice: number; status: 'filled' | 'partial' | 'canceled' } {
  const reqNum = Number(params.requestedQty);
  if (!(reqNum > 0)) return { filledQty: '0', avgPrice: params.fallbackPrice, status: 'canceled' };
  const validLevels = params.levels.filter(l => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.size) && l.size > 0);
  if (validLevels.length === 0) {
    return { filledQty: params.requestedQty, avgPrice: params.fallbackPrice, status: 'filled' };
  }
  const walk = (targetQty: number): { filled: number; notional: number } => {
    let rem = targetQty;
    let filled = 0;
    let notional = 0;
    for (const lvl of validLevels) {
      const withinLimit = params.side === 'long'
        ? lvl.price <= params.limitPrice + 1e-12
        : lvl.price >= params.limitPrice - 1e-12;
      if (!withinLimit) continue;
      const take = Math.min(rem, lvl.size);
      if (take > 0) {
        filled += take;
        notional += take * lvl.price;
        rem -= take;
        if (rem <= 1e-12) break;
      }
    }
    return { filled, notional };
  };
  const firstPass = walk(reqNum);
  if (!(firstPass.filled > 0)) {
    return { filledQty: '0', avgPrice: params.fallbackPrice, status: 'canceled' };
  }
  if (reqNum - firstPass.filled <= 1e-12) {
    return { filledQty: params.requestedQty, avgPrice: firstPass.notional / firstPass.filled, status: 'filled' };
  }
  const quantized = params.venue === 'hyperliquid-xyz'
    ? formatHlSize(firstPass.filled, requireHlSizeDecimals(params.szDecimals))
    : (normalizePositiveDecimal(params.stepSize) ? floorStep(firstPass.filled, params.stepSize) : '0');
  if (units(quantized) <= 0n) {
    return { filledQty: '0', avgPrice: params.fallbackPrice, status: 'canceled' };
  }
  const clamped = cmp(quantized, params.requestedQty) >= 0 ? params.requestedQty : quantized;
  const secondPass = walk(Number(clamped));
  const avgPrice = secondPass.filled > 0 ? secondPass.notional / secondPass.filled : (firstPass.notional / firstPass.filled);
  return {
    filledQty: clamped,
    avgPrice,
    status: cmp(clamped, params.requestedQty) === 0 ? 'filled' : 'partial',
  };
}

function remainingAfterClose(job: ExDivJob, l1?: ExDivJobLeg, _l2?: ExDivJobLeg) {
  if (!job.closeStart) return {};
  const l2Sum = summarizeLeg2(job.legs);
  return {
    leg1Qty: sub(job.closeStart.leg1Qty, l1?.filledQty ?? '0'),
    leg2Qty: sub(job.closeStart.leg2Qty, l2Sum.totalFilledQty),
  };
}

type RebalanceStart = NonNullable<ExDivJob['rebalanceStart']>;

const round2 = (v: number): number => Math.round(v * 100) / 100;

/** 严格按 rebalanceStart + 全部 leg2 累计成交重算 EWY 持仓、均价与已实现盈亏（绝对幂等，不触碰 KORU 腿与初始基准）。 */
function applyRebalanceFills(
  pos: ExDivPosition,
  start: RebalanceStart,
  legs: readonly ExDivJobLeg[],
  t: number,
  options?: { bumpRevision?: boolean },
): { position: ExDivPosition; totalFilledQty: string; totalFilledNum: number; avgFillPrice: number | null } {
  let filledTotal = '0';
  let weightedSum = 0;
  let weightedQty = 0;
  for (const leg of legs) {
    if (leg.legIndex !== 2) continue;
    if (units(leg.filledQty) <= 0n) continue;
    filledTotal = add(filledTotal, leg.filledQty);
    const q = Number(leg.filledQty);
    const px = Number(leg.avgPrice ?? leg.limitPrice);
    if (Number.isFinite(q) && q > 0 && Number.isFinite(px) && px > 0) {
      weightedSum += q * px;
      weightedQty += q;
    }
  }
  const totalFilledNum = Number(filledTotal);
  const avgFillPrice = weightedQty > 0 ? weightedSum / weightedQty : null;

  let nextQty = start.ewyQtyBefore;
  let nextEntryPrice = start.ewyEntryPriceBefore;
  let nextRealizedPnl: number | null = pos.realizedPnlUsd;

  if (units(filledTotal) > 0n) {
    if (start.side === 'long') {
      nextQty = add(start.ewyQtyBefore, filledTotal);
      const qBefore = Number(start.ewyQtyBefore);
      const qAfter = Number(nextQty);
      if (qAfter > 0 && avgFillPrice !== null) {
        nextEntryPrice = (qBefore * start.ewyEntryPriceBefore + totalFilledNum * avgFillPrice) / qAfter;
      }
      nextRealizedPnl = pos.realizedPnlUsd;
    } else {
      nextQty = cmp(start.ewyQtyBefore, filledTotal) > 0 ? sub(start.ewyQtyBefore, filledTotal) : '0';
      nextEntryPrice = start.ewyEntryPriceBefore;
      const fillPx = avgFillPrice ?? start.ewyEntryPriceBefore;
      nextRealizedPnl = round2(start.realizedPnlBefore + (fillPx - start.ewyEntryPriceBefore) * totalFilledNum);
    }
  } else {
    nextQty = start.ewyQtyBefore;
    nextEntryPrice = start.ewyEntryPriceBefore;
    nextRealizedPnl = start.realizedPnlBefore === 0 && pos.realizedPnlUsd === null ? null : start.realizedPnlBefore;
  }

  return {
    position: {
      ...pos,
      ...(options?.bumpRevision ? { revision: (pos.revision ?? 0) + 1 } : {}),
      leg2Qty: nextQty,
      leg2EntryPrice: nextEntryPrice,
      realizedPnlUsd: nextRealizedPnl,
      updatedAt: t,
    },
    totalFilledQty: filledTotal,
    totalFilledNum,
    avgFillPrice,
  };
}

function isKoruEwyLiveOpen(p: ExDivPosition): boolean {
  return p.mode === 'live'
    && p.status === 'open'
    && p.leg1Venue === 'binance' && p.leg1Symbol === 'KORUUSDT' && p.leg1Side === 'short'
    && p.leg2Venue === 'binance' && p.leg2Symbol === 'EWYUSDT' && p.leg2Side === 'long';
}

function parseAvailableMarginUsd(balance: AccountBalanceSnapshot | null): number | null {
  if (!balance) return null;
  const raw = balance.available ?? balance.usdt?.available ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? round2(n) : null;
}

function oppositeSide(side: ExDivSide): ExDivSide {
  return side === 'long' ? 'short' : 'long';
}

export interface LegFillOutcome {
  status: 'filled' | 'partial' | 'rejected' | 'uncertain' | 'canceled';
  filledQty: string;
  avgPrice: string | null;
  remoteOrderId: string | null;
  error: string | null;
  /** 查单明确确认交易所查无此单（Binance -2013 / HL unknownOid 且零成交证据），用于 L039 有界计数。 */
  notFound?: boolean;
}

export interface ExDivBinanceAdapter {
  placeIoc(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    reduceOnly: boolean;
    clientOrderId: string;
    signal: AbortSignal;
    /** 每次实际提交订单前同步调用，包含校时后的重发。 */
    beforeSend: () => void;
  }): Promise<LegFillOutcome>;
  queryOrder(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string | null;
    reduceOnly: boolean;
    clientOrderId: string;
    remoteOrderId: string | null;
    signal: AbortSignal;
  }): Promise<LegFillOutcome>;
  readAccountSnapshot?(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    symbols: readonly string[];
    signal: AbortSignal;
  }): Promise<AccountSnapshot>;
  readAccountBalance?(params: {
    binding: AccountBinding;
    credentials: LiveCredentials;
    signal: AbortSignal;
  }): Promise<AccountBalanceSnapshot | null>;
}

export interface ExDivL205QuotaLeg {
  readonly venue: 'binance' | 'hl-xyz';
  readonly accountKey: string;
  readonly symbol: string;
  readonly notionalUsd: number;
}

export interface ExDivL205QuotaCheck {
  readonly action: 'open' | 'close';
  readonly stage: 'preview' | 'confirm';
  readonly moduleNotionalUsd: number;
  readonly legs: readonly ExDivL205QuotaLeg[];
}

export interface ExDivEngineOptions {
  crossEx?: CrossBridge;
  store: ExDivStore;
  feed: ExDivMarketFeed;
  accounts: ExDivAccountsManager;
  hlClient: HlXyzClient;
  /** 可注入 Binance 执行适配（单测/替身用）；默认使用 createBinanceConnector({ nativeSpreads: true, allowTradfiPerpetual: true })。 */
  binanceAdapter?: ExDivBinanceAdapter;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** 首腿发出后各阶段的时限（毫秒），测试可注入。 */
  settleTimeoutMs?: number;
  /** 本地外部冲突检查（使用 oil 共享 Binance 账户时调用，返回冲突说明数组）。 */
  externalOilConflicts?: (symbols: readonly string[], action?: 'open' | 'close') => string[];
  /** 平台级 L205 跨策略名义配额仲裁（实盘开仓预览只读校验、确认原子预留并返回释放回调；平仓豁免）。 */
  checkL205Quota?: (input: ExDivL205QuotaCheck) => (() => void) | void;
  /** 平台亏损熔断；CrossEx 自动规则在生成预览前读取，下单前的最终检查仍由 CrossEx 完成。 */
  openGate?: () => { message: string } | null;
  /** 远端 Binance L205 冲突检查（检查账户远端持仓与挂单，排除本模块自有在持合约；读取失败时返回阻塞原因 fail-closed）。 */
  remoteOilConflicts?: (symbols: readonly string[], ownLiveSymbols: ReadonlySet<string>, signal: AbortSignal) => Promise<string[]>;
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  /** 可选按稳定 deliveryKey 幂等入队（对接 Feishu notifier.notifyOnce，用于可靠告警交接）。 */
  notifyOnce?: (deliveryKey: string, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => boolean | void;
  log?: (line: string) => void;
}

const SCIENTIFIC_DEC_RE = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;
const PLAIN_DEC_RE = /^\d+(?:\.\d+)?$/;
const STRICT_NONNEG_DECIMAL_RE = /^\d+(?:\.\d{1,18})?$/;

/** 将正小数或科学计数法字符串（如 "1e-5"、"2.5e-4"）归一化为纯十进制串；非法或 <= 0 返回 null。 */
export function normalizePositiveDecimal(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number'
    ? (Number.isFinite(raw) && raw > 0 ? raw.toString() : '')
    : raw.trim();
  if (!text) return null;
  let plain: string;
  if (PLAIN_DEC_RE.test(text)) {
    plain = text;
  } else {
    const m = SCIENTIFIC_DEC_RE.exec(text);
    if (!m) return null;
    const intPart = m[1]!;
    const fracPart = m[2] ?? '';
    const exp = Number(m[3]!);
    if (!Number.isSafeInteger(exp) || exp < -18 || exp > 40) return null;
    const digits = intPart + fracPart;
    const pointPos = intPart.length + exp;
    if (pointPos <= 0) {
      plain = `0.${'0'.repeat(-pointPos)}${digits}`;
    } else if (pointPos >= digits.length) {
      plain = digits + '0'.repeat(pointPos - digits.length);
    } else {
      plain = `${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
    }
  }
  if (plain.includes('.')) {
    const [intP, fracP = ''] = plain.split('.');
    const trimmedFrac = fracP.slice(0, 18).replace(/0+$/, '');
    plain = trimmedFrac ? `${intP}.${trimmedFrac}` : intP!;
  }
  try {
    const u = units(plain);
    return u > 0n ? fromUnits(u) : null;
  } catch {
    return null;
  }
}

function numberToDecimalUnits(value: number): bigint | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const norm = normalizePositiveDecimal(value.toPrecision(15));
  return norm ? units(norm) : null;
}

function requirePositiveRule(raw: string | null | undefined, symbol: string, field: 'stepSize' | 'tickSize'): string {
  const norm = normalizePositiveDecimal(raw);
  if (!norm) {
    throw new ContractError(503, 'missing_symbol_rule', `${symbol || '合约'} 缺少有效的交易所精度规则（${field}），拒绝估算并下单`);
  }
  return norm;
}

export function floorStep(value: number, stepText: string | null, symbol = ''): string {
  const stepNorm = requirePositiveRule(stepText, symbol, 'stepSize');
  const valUnits = numberToDecimalUnits(value);
  if (valUnits === null || valUnits <= 0n) return '0';
  const stepUnits = units(stepNorm);
  const steps = valUnits / stepUnits;
  return steps <= 0n ? '0' : fromUnits(steps * stepUnits);
}

export function roundTick(value: number, tickText: string | null, side: ExDivSide, symbol = ''): string {
  const tickNorm = requirePositiveRule(tickText, symbol, 'tickSize');
  const valUnits = numberToDecimalUnits(value);
  if (valUnits === null || valUnits <= 0n) {
    throw new ContractError(400, 'invalid_price', `${symbol || '合约'} 委托保护价格无效`);
  }
  const tickUnits = units(tickNorm);
  const steps = side === 'long'
    ? (valUnits + tickUnits - 1n) / tickUnits
    : valUnits / tickUnits;
  const clamped = steps < 1n ? 1n : steps;
  return fromUnits(clamped * tickUnits);
}

function parseStrictNonNegDecimal(raw: unknown): { text: string; scaled: bigint } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_NONNEG_DECIMAL_RE.test(trimmed)) return null;
  try {
    const scaled = units(trimmed);
    return scaled >= 0n ? { text: fromUnits(scaled), scaled } : null;
  } catch {
    return null;
  }
}

function protectivePrice(bid: number, ask: number, side: ExDivSide, maxSlippageBp: number): number {
  const slip = Math.max(5, maxSlippageBp) / 10_000;
  return side === 'long' ? ask * (1 + slip) : bid * (1 - slip);
}

function makeBinanceClientOrderId(jobId: string, legIndex: 1 | 2, attempt = 1): string {
  const compact = jobId.replace(/[^a-zA-Z0-9]/g, '').slice(-16);
  return `exd${compact}L${legIndex}A${attempt}`.slice(0, 36);
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 32);
}

function strictFiniteNumber(v: unknown, fallback: number, min: number, max: number, label: string, code: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ContractError(400, code, `${label}须为 ${min}–${max} 之间的有效数字`);
  }
  return v;
}

export function createDefaultBinanceAdapter(fetchImpl?: FetchLike, now: () => number = Date.now): ExDivBinanceAdapter {
  // 按 (accountId, accountMode, credsHash) 缓存不可变 connector 实例，彻底消除共享可变凭据闭包导致的跨账户并发竞态（BP0-2）
  const connectors = new Map<string, VenueConnector>();
  function connectorFor(binding: AccountBinding, credentials: LiveCredentials): VenueConnector {
    const keyHash = createHash('sha256').update(`${credentials.apiKey}\0${credentials.apiSecret}`).digest('hex').slice(0, 16);
    const key = `${binding.accountId}:${binding.accountMode}:${keyHash}`;
    let conn = connectors.get(key);
    if (!conn) {
      if (connectors.size >= 16) {
        const firstKey = connectors.keys().next().value;
        if (firstKey !== undefined) connectors.delete(firstKey);
      }
      const immutableCreds: LiveCredentials = { apiKey: credentials.apiKey, apiSecret: credentials.apiSecret };
      conn = createBinanceConnector({
        nativeSpreads: true,
        allowTradfiPerpetual: true,
        credentials: () => immutableCreds,
        ...(fetchImpl ? { fetchImpl } : {}),
        now,
      });
      connectors.set(key, conn);
    }
    return conn;
  }

  function mapReport(report: { status: string; filledQuantity: string; averagePrice: string | null; remoteId: string | null }): LegFillOutcome {
    const parsed = parseStrictNonNegDecimal(report.filledQuantity);
    if (!parsed) {
      return {
        status: 'uncertain',
        filledQty: '0',
        avgPrice: report.averagePrice,
        remoteOrderId: report.remoteId,
        error: `Binance 回报成交数量缺失或格式无效：${sanitizeErrorText(report.filledQuantity)}`,
      };
    }
    if (report.status === 'filled') {
      return { status: 'filled', filledQty: parsed.text, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: null };
    }
    if (parsed.scaled > 0n && (report.status === 'canceled' || report.status === 'expired')) {
      return { status: 'partial', filledQty: parsed.text, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: null };
    }
    if (report.status === 'rejected' && parsed.scaled === 0n) {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: report.remoteId, error: 'Binance 拒单（rejected）' };
    }
    if ((report.status === 'canceled' || report.status === 'expired') && parsed.scaled === 0n) {
      return { status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: report.remoteId, error: 'IOC 未成交已撤销' };
    }
    return { status: 'uncertain', filledQty: parsed.text, avgPrice: report.averagePrice, remoteOrderId: report.remoteId, error: `订单状态未终结：${report.status}` };
  }

  return {
    async placeIoc(params) {
      const connector = connectorFor(params.binding, params.credentials);
      const positionSide = params.reduceOnly ? (params.side === 'long' ? 'short' : 'long') : params.side;
      const order: OrderRequest = {
        symbol: params.symbol,
        side: params.side === 'long' ? 'buy' : 'sell',
        positionSide,
        type: 'limit',
        timeInForce: 'ioc',
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
      };
      try {
        const report = await connector.place(params.binding, order, { signal: params.signal, beforeSend: params.beforeSend });
        return mapReport(report);
      } catch (err) {
        // 明确未送达（not-sent）或交易所明确拒单（rejected）视为未成交；其余网络/超时/读异常一律 uncertain（L039/L212）
        if (err instanceof VenueError && (err.kind === 'not-sent' || err.kind === 'rejected')) {
          return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: sanitizeErrorText(err) };
        }
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: sanitizeErrorText(err) };
      }
    },
    async queryOrder(params) {
      const connector = connectorFor(params.binding, params.credentials);
      const positionSide = params.reduceOnly ? (params.side === 'long' ? 'short' : 'long') : params.side;
      const order: OrderRequest = {
        symbol: params.symbol,
        side: params.side === 'long' ? 'buy' : 'sell',
        positionSide,
        type: 'limit',
        timeInForce: 'ioc',
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
      };
      try {
        const report = await connector.query(params.binding, order, {
          signal: params.signal,
          ...(params.remoteOrderId ? { remoteId: params.remoteOrderId } : {}),
        });
        if (!report) {
          // L093/L212: Binance -2013（查无此单）在订单在途或索引延迟期间无法证明未成交，保持 uncertain 待核对持仓（带 notFound 标记供有界计数）
          return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: 'Binance 暂未查到该委托（可能仍在途或索引延迟），请核对账户持仓' };
        }
        return mapReport(report);
      } catch (err) {
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: params.remoteOrderId, error: sanitizeErrorText(err) };
      }
    },
    async readAccountSnapshot(params) {
      const connector = connectorFor(params.binding, params.credentials);
      return await connector.account(params.binding, params.symbols, { signal: params.signal });
    },
    async readAccountBalance(params) {
      const connector = connectorFor(params.binding, params.credentials);
      if (!connector.accountBalance) return null;
      return await connector.accountBalance(params.binding, { signal: params.signal });
    },
  };
}

export function createExDivEngine(options: ExDivEngineOptions) {
  return buildEngine(options, options.crossEx ?? (() => undefined));
}

/** 历史状态机离线回放，强制注入替身，不构造原生发单客户端。服务入口只用 createExDivEngine。 */
export function createExDivReplay(options: ExDivEngineOptions) {
  return buildEngine({ ...options, binanceAdapter: options.binanceAdapter ?? {
    async placeIoc() { throw Error('回放缺少成交记录'); },
    async queryOrder() { throw Error('回放缺少委托记录'); },
  } });
}

function buildEngine(options: ExDivEngineOptions, bridge?: CrossBridge) {
  const { store, feed, accounts, hlClient } = options;
  const now = options.now ?? Date.now;
  const settleTimeoutMs = options.settleTimeoutMs ?? SETTLE_TIMEOUT_MS;
  const log = options.log ?? (() => {});
  const notifyRaw = options.notify ?? (() => {});
  // P1-9: 隔离非可靠告警回调异常，禁止拖垮启动恢复或将已成交实盘请求转为 500
  const notify: NonNullable<ExDivEngineOptions['notify']> = (category, text) => {
    try {
      const result: unknown = notifyRaw(category, text);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(err => {
          log(`除息套利告警发送异常（${category}）：${sanitizeErrorText(err)}`);
        });
      }
    } catch (err) {
      log(`除息套利告警发送异常（${category}）：${sanitizeErrorText(err)}`);
    }
  };
  const binance = options.binanceAdapter ?? createDefaultBinanceAdapter(options.fetchImpl, now);

  const cross = bridge && createCrossDesk(store, bridge, now, (key, text, expiresAt) => {
    const nowMs = now();
    if (nowMs < expiresAt && !store.wasAlertSentRecently(key, 4 * 3600000, nowMs)) {
      handoffDedupAlert({ category: 'exdiv-arb-progress', key, text, nowMs, expiresAt, opportunityGated: true });
    }
  }, options.fetchImpl, options.openGate);
  const nativeDisabled = () => new ContractError(409, 'crossex_only', '实盘仅可通过 CrossEx，旧实仓请按原单核对并人工交接');
  const previews = new Map<string, CheckedPreview>();
  const rebalancePreviews = new Map<string, CheckedRebalancePreview>();
  const interrupted = new Map<string, ExDivJob>();
  const pendingConfirmations = new Map<string, { subject: string; action: string; hash: string; result: Promise<unknown> }>();
  const busyPositions = new Set<string>();
  const autoRuleLogThrottle = new Map<string, { error: string; at: number }>();
  let autoRebalanceRunning = false;
  let lastRefreshAt: number | null = null;
  let lastRefreshError: string | null = null;

  function loadPersistedKoruHoldings(): KoruHoldingsSnapshot | null {
    try {
      const raw = store.getMeta(KORU_HOLDINGS_META_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isValidKoruHoldingsSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  const koruFetcher = createKoruHoldingsFetcher({
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now,
    initialSnapshot: loadPersistedKoruHoldings(),
    onSnapshot: snap => {
      try {
        store.setMeta(KORU_HOLDINGS_META_KEY, JSON.stringify(snap));
      } catch (err) {
        log(`保存 KORU 持仓缓存失败：${sanitizeErrorText(err)}`);
      }
    },
  });

  function resolveKoruBinanceQuotes(): { koruQuote: ExDivLegQuote | null; ewyQuote: ExDivLegQuote | null } {
    let koruQuote = feed.getCachedBinanceQuote?.('KORUUSDT') ?? null;
    let ewyQuote = feed.getCachedBinanceQuote?.('EWYUSDT') ?? null;
    if (!koruQuote || !ewyQuote) {
      const fallback = feed.getCachedQuote(KORU_EVENT_ID);
      if (!koruQuote && fallback?.leg1?.venue === 'binance' && fallback.leg1.symbol === 'KORUUSDT') {
        koruQuote = fallback.leg1;
      }
      if (!ewyQuote && fallback?.leg2?.venue === 'binance' && fallback.leg2.symbol === 'EWYUSDT') {
        ewyQuote = fallback.leg2;
      }
    }
    return { koruQuote, ewyQuote };
  }

  function buildKoruMonitorView(
    settings: ExDivSettings,
    activePositions: readonly ExDivPosition[],
    nowMs: number,
    overrideQuotes?: { koruQuote: ExDivLegQuote | null; ewyQuote: ExDivLegQuote | null },
  ): KoruMonitorView {
    const fetcherState = koruFetcher.state();
    const { koruQuote, ewyQuote } = overrideQuotes ?? resolveKoruBinanceQuotes();
    return computeKoruMonitorView({
      holdings: fetcherState.snapshot,
      holdingsStale: fetcherState.isStale(nowMs),
      lastAttemptAt: fetcherState.lastAttemptAt,
      lastError: fetcherState.lastError,
      koruQuote,
      ewyQuote,
      positions: activePositions,
      maxQuoteAgeMs: settings.maxQuoteAgeMs,
      nowMs,
      rebalanceConfig: store.getKoruRebalanceConfig(),
    });
  }

  function mergeOpenPositionIntoPrimary(primary: ExDivPosition, incoming: ExDivPosition, evtRatio: number): ExDivPosition {
    const mergedLeg1Qty = add(primary.leg1Qty, incoming.leg1Qty);
    const mergedLeg2Qty = add(primary.leg2Qty, incoming.leg2Qty);
    const q1Old = Number(primary.leg1Qty);
    const q1Add = Number(incoming.leg1Qty);
    const q1Total = Number(mergedLeg1Qty);
    const q2Old = Number(primary.leg2Qty);
    const q2Add = Number(incoming.leg2Qty);
    const q2Total = Number(mergedLeg2Qty);
    const leg1EntryPrice = q1Total > 0
      ? (q1Old * primary.leg1EntryPrice + q1Add * incoming.leg1EntryPrice) / q1Total
      : incoming.leg1EntryPrice;
    const leg2EntryPrice = q2Total > 0
      ? (q2Old * primary.leg2EntryPrice + q2Add * incoming.leg2EntryPrice) / q2Total
      : incoming.leg2EntryPrice;
    const baseInitLeg2 = primary.initialLeg2NotionalUsd ?? round2(primary.notionalLeg1Usd * evtRatio);
    const addInitLeg2 = incoming.initialLeg2NotionalUsd ?? round2(q2Add * incoming.leg2EntryPrice);
    const estimatedPnlUsd = primary.estimatedPnlUsd !== null || incoming.estimatedPnlUsd !== null
      ? round2((primary.estimatedPnlUsd ?? 0) + (incoming.estimatedPnlUsd ?? 0))
      : null;
    return {
      ...primary,
      revision: (primary.revision ?? 0) + 1,
      leg1Qty: mergedLeg1Qty,
      leg1EntryPrice,
      leg2Qty: mergedLeg2Qty,
      leg2EntryPrice,
      notionalLeg1Usd: round2(q1Total * leg1EntryPrice),
      initialLeg2NotionalUsd: round2(baseInitLeg2 + addInitLeg2),
      mergedSlices: (primary.mergedSlices ?? 1) + 1,
      estimatedPnlUsd,
      updatedAt: incoming.updatedAt,
    };
  }

  function finishJob(job: ExDivJob, position: ExDivPosition | null): ExDivPosition | null {
    let finalPos = position;
    let finalJob = job;
    store.transaction(() => {
      if (job.action === 'open' && job.status === 'completed' && position && position.status === 'open') {
        const existing = store.findOpenPositionForMerge({
          eventId: position.eventId,
          mode: position.mode,
          path: position.path,
          leg1Venue: position.leg1Venue,
          leg1Symbol: position.leg1Symbol,
          leg1Side: position.leg1Side,
          leg2Venue: position.leg2Venue,
          leg2Symbol: position.leg2Symbol,
          leg2Side: position.leg2Side,
          shadowDividend: position.shadowDividend,
          excludePositionId: position.id,
        });
        if (existing) {
          const evtRatio = store.getEvent(existing.eventId)?.leg2.notionalRatio ?? 3;
          finalPos = mergeOpenPositionIntoPrimary(existing, position, evtRatio);
          finalJob = { ...job, positionId: existing.id };
        }
      }
      if (finalPos) store.upsertPosition(finalPos);
      store.upsertJob(finalJob);
      store.finishJobRequest(finalJob, finalPos);
    });
    if (finalJob !== job) {
      job.positionId = finalJob.positionId;
    }
    return finalPos;
  }

  /**
   * 启动崩溃恢复（BP0-6 / L039 / L095）：扫描上次退出前残留的 pending/running 任务与 closing 持仓，
   * 坚持「只查不发」原则全部转为 attention 并保留 L205 锁，补齐可核单/可解除入口。
   */
  function recoverInFlight(startup: boolean): number {
    if (!startup && !interrupted.size) return 0;
    const t = now();
    const inFlight = startup ? store.listInFlightJobs() : [...interrupted.keys()].map(id => store.getJob(id));
    let recovered = 0;
    for (const persisted of inFlight) {
      if (!persisted) continue;
      if (persisted.status !== 'running' && persisted.status !== 'pending') {
        interrupted.delete(persisted.id);
        continue;
      }
      // 任务是否已结算以库为准。回报写入失败时，尽量连同尚在内存的原号与成交证据一起补写。
      const legs = (interrupted.get(persisted.id) ?? persisted).legs.map(leg =>
        leg.status === 'submitted' ? { ...leg, status: 'uncertain' as const } : leg);
      const job = { ...persisted, legs };
      if (job.action === 'rebalance') {
        const reason = 'EWY 调仓任务中断，已停止后续拆单并转人工核对，请先点击「核单」或核对交易所后处理';
        const existingPos = job.positionId ? store.getPosition(job.positionId) : null;
        const updatedPos: ExDivPosition | null = existingPos
          ? (job.rebalanceStart
              ? { ...applyRebalanceFills(existingPos, job.rebalanceStart, job.legs, t, { bumpRevision: true }).position, status: 'attention', attentionReason: reason, updatedAt: t }
              : { ...existingPos, revision: (existingPos.revision ?? 0) + 1, status: 'attention', attentionReason: reason, updatedAt: t })
          : null;
        const updatedJob: ExDivJob = {
          ...job,
          status: 'attention',
          positionId: updatedPos?.id ?? job.positionId,
          message: reason,
          updatedAt: t,
        };
        store.transaction(() => {
          if (updatedPos) store.upsertPosition(updatedPos);
          store.upsertJob(updatedJob);
          store.finishJobRequest(updatedJob, updatedPos);
          const prevState = store.getKoruRebalanceState();
          store.saveKoruRebalanceState({
            ...prevState,
            lastAutoNyDate: job.rebalanceStart?.nyDate ?? prevState.lastAutoNyDate,
            lastAutoOutcome: 'attention',
            lastAutoJobId: updatedJob.id,
            lastAutoAt: t,
            lastAutoMessage: reason,
          });
        });
        interrupted.delete(job.id);
        recovered++;
        continue;
      }
      const reason = '双腿任务中断，已停止发单并转人工核对，请先点击「核单」或核对交易所后「解除异常」';
      const event = store.getEvent(job.eventId);
      const l1 = job.legs.find(l => l.legIndex === 1);
      const l2Sum = summarizeLeg2(job.legs);
      const l2 = l2Sum.last;
      const existingPos = job.positionId ? store.getPosition(job.positionId) : null;
      const updatedPos: ExDivPosition = existingPos
        ? { ...existingPos, ...remainingAfterClose(job, l1, l2), status: 'attention', attentionReason: reason, updatedAt: t }
        : {
            id: `exp-${randomUUID().slice(0, 12)}`,
            eventId: job.eventId,
            eventName: event?.name ?? job.eventId,
            path: event?.path ?? 'B',
            mode: job.mode,
            status: 'attention',
            leg1Venue: l1?.venue ?? event?.leg1.venue ?? 'binance',
            leg1Symbol: l1?.symbol ?? event?.leg1.symbol ?? '',
            leg1Side: l1?.side ?? event?.leg1.openSide ?? 'short',
            leg1Qty: l1?.filledQty ?? '0',
            leg1EntryPrice: Number(l1?.avgPrice ?? l1?.limitPrice ?? 0),
            leg1ClosePrice: null,
            leg2Venue: l2?.venue ?? event?.leg2.venue ?? 'binance',
            leg2Symbol: l2?.symbol ?? event?.leg2.symbol ?? '',
            leg2Side: l2?.side ?? event?.leg2.openSide ?? 'short',
            leg2Qty: l2Sum.totalFilledQty,
            leg2EntryPrice: l2Sum.avgPrice ?? Number(l2?.avgPrice ?? l2?.limitPrice ?? 0),
            leg2ClosePrice: null,
            notionalLeg1Usd: job.notionalLeg1Usd,
            estimatedPnlUsd: null,
            realizedPnlUsd: null,
            attentionReason: reason,
            openedAt: job.createdAt,
            closedAt: null,
            updatedAt: t,
          };
      const updatedJob: ExDivJob = {
        ...job,
        status: 'attention',
        positionId: updatedPos.id,
        message: reason,
        updatedAt: t,
      };
      finishJob(updatedJob, updatedPos);
      interrupted.delete(job.id);
      recovered++;
    }
    // 防御孤立的 closing 持仓（对应任务已被清理或状态异常）
    for (const pos of startup ? store.listActivePositions() : []) {
      if (cross && pos.mode === 'live' && pos.status === 'open') {
        store.upsertPosition({ ...pos, status: 'attention', updatedAt: t,
          attentionReason: '旧账户实仓仅保留原单核对，请在原账户核清成交、挂单和仓位后人工交接' });
        recovered++;
      } else if (pos.status === 'closing') {
        store.upsertPosition({
          ...pos,
          status: 'attention',
          attentionReason: '平仓持仓在服务重启前处于 closing 状态，已转人工核对并保留合约锁',
          updatedAt: t,
        });
        recovered++;
      }
    }
    if (recovered > 0) {
      const msg = `【除息套利${startup ? '重启恢复' : '执行中断'}】检测到 ${recovered} 笔未收敛在途任务/平仓持仓，已全部转为人工核对并保持 L205 锁定`;
      log(msg);
      notify('exdiv-arb-fault', msg);
    }
    return recovered;
  }

  recoverInFlight(true);

  // 每个场所同一时间只允许一个账户。旧库的账户来源和凭据写入已有活跃保护，
  // 首次升级只为占用中的场所补记当前绑定；后续重启不得用新账户覆盖旧归属。
  for (const venue of activeVenues()) {
    if (store.getAccountKey(venue) !== null) continue;
    const key = venue === 'binance' ? resolveBn()?.key : resolveXyz()?.key;
    if (key) store.saveAccountKey(venue, key);
  }

  function prunePreviews(): void {
    const t = now();
    for (const [id, p] of previews) {
      if (p.preview.expiresAt <= t) previews.delete(id);
    }
    for (const [id, p] of rebalancePreviews) {
      if (p.preview.expiresAt <= t) rebalancePreviews.delete(id);
    }
  }

  /** 返回本模块当前所有活跃实盘持仓与在途实盘任务占用的 Binance 合约集合（不限 oil/dedicated）。 */
  function ownLiveBinanceSymbols(): Set<string> {
    const out = new Set<string>();
    for (const pos of store.listActivePositions()) {
      if (pos.mode !== 'live') continue;
      if (pos.leg1Venue === 'binance') out.add(pos.leg1Symbol);
      if (pos.leg2Venue === 'binance') out.add(pos.leg2Symbol);
    }
    for (const job of store.listInFlightJobs()) {
      if (job.mode !== 'live') continue;
      for (const leg of job.legs) {
        if (leg.venue === 'binance') out.add(leg.symbol);
      }
    }
    return out;
  }

  /** 返回本模块当前占用共享 Binance 账户的合约集合（含活跃实盘持仓、在途实盘任务和待人工核对异常）。 */
  function busyBinanceSymbols(): Set<string> {
    const settings = store.getSettings();
    if (settings.binanceSource !== 'oil') return new Set<string>();
    return ownLiveBinanceSymbols();
  }

  /** 返回本模块正在占用共享 oil Binance 的阻塞原因（供设置页停用 oil 检查）。 */
  function oilSwitchBlockers(): string[] {
    const settings = store.getSettings();
    if (settings.binanceSource !== 'oil') return [];
    const blockers: string[] = [];
    const liveActive = store.listActivePositions().filter(p => p.mode === 'live');
    if (liveActive.length > 0) {
      blockers.push(`除息套利存在 ${liveActive.length} 笔复用主服务 Binance 的实盘持仓或待核对异常`);
    }
    const liveInFlight = store.listInFlightJobs().filter(j => j.mode === 'live');
    if (liveInFlight.length > 0) {
      blockers.push(`除息套利存在 ${liveInFlight.length} 笔复用主服务 Binance 的在途/未决实盘任务`);
    }
    if (cross) return blockers;
    const armedLiveRules = store.listAutoRules().filter(r => r.enabled && r.mode === 'live');
    if (armedLiveRules.length > 0 && settings.mode === 'live') {
      blockers.push(`除息套利存在 ${armedLiveRules.length} 条启用中的实盘自动规则`);
    }
    if (settings.mode === 'live' && store.getKoruRebalanceConfig().enabled) {
      blockers.push('除息套利已启用 KORU/EWY 实盘自动调仓');
    }
    return blockers;
  }

  /** 凭据变更守卫：活跃实盘持仓或未决实盘任务依赖对应独立账户时禁止覆盖或删除（BP1-3）。 */
  function activeLiveAccountGuard(target: 'binance-dedicated' | 'hl-xyz'): string | null {
    const settings = store.getSettings();
    const livePos = store.listActivePositions().filter(p => p.mode === 'live');
    const liveJobs = store.listInFlightJobs().filter(j => j.mode === 'live');
    if (target === 'binance-dedicated') {
      if (settings.binanceSource !== 'dedicated') return null;
      if (livePos.length > 0 || liveJobs.length > 0) {
        return '存在使用独立 Binance 子账号的活跃实盘持仓或未决任务，请先平仓/核对后再修改或移除凭据';
      }
      return null;
    }
    const hasHlPos = livePos.some(p => p.leg1Venue === 'hyperliquid-xyz' || p.leg2Venue === 'hyperliquid-xyz');
    const hasHlJob = liveJobs.some(j => j.legs.some(l => l.venue === 'hyperliquid-xyz'));
    if (hasHlPos || hasHlJob) {
      return '存在使用 Hyperliquid xyz 的活跃实盘持仓或未决任务，请先平仓/核对后再修改或移除凭据';
    }
    return null;
  }

  function usesOilBinance(): boolean {
    return store.getSettings().binanceSource === 'oil';
  }

  /** P1-8: 校验待恢复录入的 HL (address, master) 是否与活跃持仓/任务锁定的原交易账户一致。 */
  function matchesActiveHlAccount(candidate: { address: string; master?: string }): boolean {
    const storedKey = store.getAccountKey('hyperliquid-xyz');
    if (!storedKey) return false;
    const candidateKey = hashPayload([candidate.address.toLowerCase(), candidate.master?.toLowerCase() ?? null]);
    return candidateKey === storedKey;
  }

  function hasHlSymbolOverlap(pos: ExDivPosition, ignoreJobIds?: ReadonlySet<string>): boolean {
    const hlSymbols = new Set<string>();
    if (pos.leg1Venue === 'hyperliquid-xyz') hlSymbols.add(pos.leg1Symbol);
    if (pos.leg2Venue === 'hyperliquid-xyz') hlSymbols.add(pos.leg2Symbol);
    if (hlSymbols.size === 0) return false;
    const overlapsPos = (p: ExDivPosition) =>
      (p.leg1Venue === 'hyperliquid-xyz' && hlSymbols.has(p.leg1Symbol))
      || (p.leg2Venue === 'hyperliquid-xyz' && hlSymbols.has(p.leg2Symbol));
    if (store.listActivePositions().some(p => p.mode === 'live' && p.id !== pos.id && overlapsPos(p))) {
      return true;
    }
    return store.listInFlightJobs().some(j => {
      if (j.mode !== 'live' || ignoreJobIds?.has(j.id)) return false;
      if (j.legs.some(l => l.venue === 'hyperliquid-xyz' && hlSymbols.has(l.symbol))) return true;
      if (j.positionId) {
        const jp = store.getPosition(j.positionId);
        if (jp && overlapsPos(jp)) return true;
      }
      const je = store.getEvent(j.eventId);
      return Boolean(je && ((je.leg1.venue === 'hyperliquid-xyz' && hlSymbols.has(je.leg1.symbol))
        || (je.leg2.venue === 'hyperliquid-xyz' && hlSymbols.has(je.leg2.symbol))));
    });
  }

  type ExclusiveBinanceConflict = {
    code: 'shared_binance_symbol' | 'external_conflict';
    reason: string;
  };

  /**
   * 校验目标实盘仓位的 Binance 合约在全账户内唯一归属，防止共享币安合约（如路径 A + 路径 C 共用 EWYUSDT、
   * 多笔路径 B 同合约、在途任务或外部 oil 占用）导致按全账户实仓同步/恢复/调仓出现双计、误复活或误标 attention。
   */
  function checkExclusiveBinancePosition(
    pos: ExDivPosition,
    ignoreJobIds?: ReadonlySet<string>,
    action: 'open' | 'close' = 'open',
  ): ExclusiveBinanceConflict | null {
    const bnSymbols = new Set<string>();
    if (pos.leg1Venue === 'binance') bnSymbols.add(pos.leg1Symbol);
    if (pos.leg2Venue === 'binance') bnSymbols.add(pos.leg2Symbol);
    if (bnSymbols.size === 0) return null;

    const overlapsPos = (p: ExDivPosition) =>
      (p.leg1Venue === 'binance' && bnSymbols.has(p.leg1Symbol))
      || (p.leg2Venue === 'binance' && bnSymbols.has(p.leg2Symbol));

    const otherActive = store.listActivePositions().filter(p => p.mode === 'live' && p.id !== pos.id && overlapsPos(p));
    if (otherActive.length > 0) {
      const syms = new Set<string>();
      for (const p of otherActive) {
        if (p.leg1Venue === 'binance' && bnSymbols.has(p.leg1Symbol)) syms.add(p.leg1Symbol);
        if (p.leg2Venue === 'binance' && bnSymbols.has(p.leg2Symbol)) syms.add(p.leg2Symbol);
      }
      return {
        code: 'shared_binance_symbol',
        reason: `存在其他占用同一币安合约（${[...syms].join('/')}）的活跃实盘仓位（共 ${otherActive.length} 笔），全账户实仓无法唯一归属该仓位`,
      };
    }

    const inFlightOverlap = store.listInFlightJobs().filter(j => {
      if (j.mode !== 'live') return false;
      if (ignoreJobIds?.has(j.id)) return false;
      if (j.legs.some(l => l.venue === 'binance' && bnSymbols.has(l.symbol))) return true;
      if (j.positionId) {
        const jp = store.getPosition(j.positionId);
        if (jp && overlapsPos(jp)) return true;
      }
      const je = store.getEvent(j.eventId);
      if (je && ((je.leg1.venue === 'binance' && bnSymbols.has(je.leg1.symbol))
        || (je.leg2.venue === 'binance' && bnSymbols.has(je.leg2.symbol)))) {
        return true;
      }
      return false;
    });
    if (inFlightOverlap.length > 0) {
      return {
        code: 'shared_binance_symbol',
        reason: `存在 ${inFlightOverlap.length} 笔占用同一币安合约（${[...bnSymbols].join('/')}）的在途或未决实盘任务，全账户实仓无法唯一归属该仓位`,
      };
    }

    if (usesOilBinance()) {
      const ext = options.externalOilConflicts?.([...bnSymbols], action) ?? [];
      if (ext.length > 0) {
        return {
          code: 'external_conflict',
          reason: `共享 Binance 账户冲突（L205 隔离）：${ext.join('；')}`,
        };
      }
    }
    return null;
  }

  function idempotentReplay(requestId: string, subject: string, operation: string, payloadHash?: string): unknown | null {
    const existing = store.getTradeRequestAnySubject(requestId);
    if (!existing) return null;
    if (existing.subject !== subject || existing.operation !== operation) {
      throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
    }
    if (payloadHash && existing.payloadHash && existing.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该请求编号对应不同请求参数，拒绝复用，请刷新后重试');
    }
    if (existing.state === 'rejected') {
      let msg = '该请求此前已被拒绝';
      try {
        const parsed = JSON.parse(existing.responseJson) as { message?: string };
        if (parsed.message) msg = parsed.message;
      } catch { /* ignore */ }
      throw new ContractError(409, existing.rejectionCode ?? 'precondition_failed', msg);
    }
    return JSON.parse(existing.responseJson);
  }

  function recordAccepted(requestId: string, subject: string, operation: string, kind: string, id: string, value: unknown, payloadHash: string | null = null): void {
    store.saveTradeRequest({
      requestId,
      subject,
      operation,
      state: 'accepted',
      rejectionCode: null,
      referenceKind: kind,
      referenceId: id,
      payloadHash,
      responseJson: JSON.stringify(value),
      acceptedAt: now(),
    });
  }

  function recordRejected(requestId: string, subject: string, operation: string, code: TradeRequestRejectionCode, message: string, payloadHash: string | null = null): void {
    store.saveTradeRequest({
      requestId,
      subject,
      operation,
      state: 'rejected',
      rejectionCode: code,
      referenceKind: 'rejected',
      referenceId: requestId,
      payloadHash,
      responseJson: JSON.stringify({ code, message }),
      acceptedAt: now(),
    });
  }

  function mapRejectionCode(err: ContractError): TradeRequestRejectionCode {
    if (err.status === 400) return 'invalid_request';
    return 'precondition_failed';
  }

  function recordIfDeterministicContractError(requestId: string, subject: string, operation: string, payloadHash: string | null, err: unknown): void {
    if (err instanceof ContractError && err.status >= 400 && err.status < 500
      && err.code !== 'request_reused' && err.code !== 'position_busy') {
      recordRejected(requestId, subject, operation, mapRejectionCode(err), err.message, payloadHash);
    }
  }

  function computeRows(): ExDivEventRowView[] {
    const settings = store.getSettings();
    const events = store.listEvents();
    const rulesByEvent = new Map(store.listAutoRules().map(r => [r.eventId, r]));
    const activePositions = store.listActivePositions();
    const t = now();
    return events.map(event => {
      const quote = feed.getCachedQuote(event.id);
      const autoRule = rulesByEvent.get(event.id) ?? null;
      const pricing = computeEventPricing(event, quote, {
        nowMs: t,
        notionalLeg1Usd: settings.defaultNotionalUsd,
        binanceTakerFeeBp: settings.binanceTakerFeeBp,
        hlTakerFeeBp: settings.hlTakerFeeBp,
        maxQuoteAgeMs: settings.maxQuoteAgeMs,
        exitHoldMinutes: autoRule?.exitAfterCutoffMinutes ?? settings.defaultExitHoldMinutes,
        entryLeadMinutes: autoRule?.entryLeadMinutes ?? 180,
      });
      const openPos = activePositions.filter(p => p.eventId === event.id && p.status !== 'closed');
      return {
        event,
        quote,
        pricing,
        autoRule,
        entryTerms: autoEntryTerms(event),
        activeModes: [...new Set(openPos.map(p => p.mode))],
        autoEntryNeedsReview: !!autoRule?.enabled && needsEntryReview(event, autoRule),
        openPositionCount: openPos.length,
        openNotionalLeg1Usd: Math.round(openPos.reduce((s, p) => s + p.notionalLeg1Usd, 0) * 100) / 100,
      };
    });
  }

  function overviewState() {
    const activePositions = store.listActivePositions();
    const attentionCount = activePositions.filter(p => p.status === 'attention').length;
    return {
      positions: activePositions,
      attentionCount,
      autoRules: store.listAutoRules(),
      recentJobs: store.listInFlightJobs(),
      koruRebalance: {
        config: store.getKoruRebalanceConfig(),
      },
    };
  }

  function stateView(options?: { readonly?: boolean }): ExDivStateView {
    if (!options?.readonly) recoverInFlight(false);
    const t = now();
    const settings = store.getSettings();
    const activePositions = store.listActivePositions();
    const positionsMap = new Map<string, ExDivPosition>();
    for (const p of store.listPositions(100)) positionsMap.set(p.id, p);
    for (const p of activePositions) positionsMap.set(p.id, p);
    const positions = [...positionsMap.values()].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.openedAt - a.openedAt));
    const attentionCount = activePositions.filter(p => p.status === 'attention').length;
    const recentJobsMap = new Map<string, ExDivJob>();
    for (const j of store.listJobs(40)) recentJobsMap.set(j.id, j);
    for (const j of store.listInFlightJobs()) recentJobsMap.set(j.id, j);
    const recentJobs = [...recentJobsMap.values()].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
    return {
      now: t,
      settings,
      accounts: accounts.view(settings.binanceSource),
      ...(cross && !options?.readonly ? { cross: cross.view() } : {}),
      events: computeRows(),
      positions,
      recentJobs,
      busySymbols: [...busyBinanceSymbols()].sort(),
      attentionCount,
      lastRefreshAt,
      lastRefreshError,
      koruMonitor: buildKoruMonitorView(settings, activePositions, t),
      koruRebalance: {
        config: store.getKoruRebalanceConfig(),
        state: store.getKoruRebalanceState(),
      },
    };
  }

  async function refreshQuotes(signal: AbortSignal): Promise<ExDivStateView> {
    try {
      const events = store.listEvents();
      await feed.refreshEvents(events, signal, KORU_EXTRA_BINANCE_SYMBOLS);
      lastRefreshAt = now();
      lastRefreshError = null;
    } catch (err) {
      lastRefreshError = sanitizeErrorText(err);
      log(`除息套利行情刷新失败：${lastRefreshError}`);
    }
    return stateView();
  }

  async function refreshKoruHoldings(signal: AbortSignal, opts?: { force?: boolean }): Promise<void> {
    try {
      await koruFetcher.refresh(signal, opts);
    } catch (err) {
      if (!signal.aborted) {
        log(`KORU.csv 持仓刷新失败：${sanitizeErrorText(err)}`);
      }
    }
  }

  function saveSettings(raw: unknown, requestId: string, subject: string): ExDivSettings {
    const pHash = hashPayload(raw);
    const replayed = idempotentReplay(requestId, subject, 'settings', pHash);
    if (replayed) return replayed as ExDivSettings;

    try {
      return store.transaction(() => {
        const replayedInTx = idempotentReplay(requestId, subject, 'settings', pHash);
        if (replayedInTx) return replayedInTx as ExDivSettings;
        const body = exactKeys(raw, ['expectedRevision', 'settings']);
        const current = store.getSettings();
        if (typeof body.expectedRevision !== 'number' || body.expectedRevision !== current.revision) {
          throw new ContractError(409, 'revision_conflict', `配置版本已变更（当前 v${current.revision}），请刷新后重试`);
        }
        if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
          throw new ContractError(400, 'invalid_settings', '设置内容须为对象');
        }
        const patch = body.settings as Partial<ExDivSettings>;
        const mode: ExDivMode = patch.mode ?? current.mode;
        if (mode !== 'monitor' && mode !== 'shadow' && mode !== 'live') {
          throw new ContractError(400, 'invalid_mode', '运行模式须为 monitor、shadow 或 live');
        }
        const binanceSource = patch.binanceSource ?? current.binanceSource;
        if (binanceSource !== 'oil' && binanceSource !== 'dedicated') {
          throw new ContractError(400, 'invalid_binance_source', 'Binance 账户来源须为 oil 或 dedicated');
        }
        if (binanceSource !== current.binanceSource) {
          const liveBusy = store.listActivePositions().some(p => p.mode === 'live') || store.listInFlightJobs().some(j => j.mode === 'live');
          if (liveBusy) {
            throw new ContractError(409, 'live_busy', '存在活跃实盘持仓或未决实盘任务时不能切换 Binance 账户来源');
          }
        }

        const num = (v: unknown, fallback: number, min: number, max: number, label: string): number =>
          strictFiniteNumber(v, fallback, min, max, label, 'invalid_setting_value');

        const next: ExDivSettings = {
          crossFeeBp: num(patch.crossFeeBp, current.crossFeeBp ?? 7.5, 0, 100, 'CrossEx 单边费率'),
          stressBp: num(patch.stressBp, current.stressBp ?? 30, 1, 5000, '失败压力损失'),
          minRewardRisk: num(patch.minRewardRisk, current.minRewardRisk ?? 1, 0, 100, '最低盈亏比'),
          rebalanceBudgetBp: num(patch.rebalanceBudgetBp, current.rebalanceBudgetBp ?? 5, 0, 500, '调仓预算'),
          mode,
          binanceSource,
          defaultNotionalUsd: num(patch.defaultNotionalUsd, current.defaultNotionalUsd, 10, 100_000, '默认参考名义金额'),
          maxSingleNotionalUsd: num(patch.maxSingleNotionalUsd, current.maxSingleNotionalUsd, 10, 200_000, '单次上限金额'),
          maxSlippageBp: num(patch.maxSlippageBp, current.maxSlippageBp, 5, 300, '最大滑点保护'),
          maxQuoteAgeMs: num(patch.maxQuoteAgeMs, current.maxQuoteAgeMs, 3_000, 120_000, '行情新鲜度上限'),
          binanceTakerFeeBp: num(patch.binanceTakerFeeBp, current.binanceTakerFeeBp, 0, 50, 'Binance 手续费'),
          hlTakerFeeBp: num(patch.hlTakerFeeBp, current.hlTakerFeeBp, 0, 50, 'Hyperliquid 手续费'),
          alertMinNetYieldBp: num(patch.alertMinNetYieldBp, current.alertMinNetYieldBp, 0, 5_000, '机会告警阈值'),
          alertOpportunityEnabled: typeof patch.alertOpportunityEnabled === 'boolean' ? patch.alertOpportunityEnabled : current.alertOpportunityEnabled,
          defaultExitHoldMinutes: num(patch.defaultExitHoldMinutes, current.defaultExitHoldMinutes, 0, 1440, '除息后默认持有分钟'),
          exemptSymbols: patch.exemptSymbols === undefined ? current.exemptSymbols : normalizeExemptSymbols(patch.exemptSymbols),
          revision: current.revision + 1,
          updatedAt: now(),
        };
        store.saveSettings(next);
        recordAccepted(requestId, subject, 'settings', 'settings', String(next.revision), next, pHash);
        return next;
      });
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'settings', pHash, err);
      throw err;
    }
  }

  function saveKoruRebalanceConfig(raw: unknown, requestId: string, subject: string): KoruRebalanceConfig {
    const pHash = hashPayload(raw);
    const replayed = idempotentReplay(requestId, subject, 'koru-rebalance-config', pHash);
    if (replayed) return replayed as KoruRebalanceConfig;

    try {
      return store.transaction(() => {
        const replayedInTx = idempotentReplay(requestId, subject, 'koru-rebalance-config', pHash);
        if (replayedInTx) return replayedInTx as KoruRebalanceConfig;
        const body = exactKeys(raw, ['expectedRevision', 'config']);
        const current = store.getKoruRebalanceConfig();
        if (typeof body.expectedRevision !== 'number' || body.expectedRevision !== current.revision) {
          throw new ContractError(409, 'revision_conflict', `调仓配置版本已变更（当前 v${current.revision}），请刷新后重试`);
        }
        if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
          throw new ContractError(400, 'invalid_rebalance_config', '调仓配置须为对象');
        }
        const patch = body.config as Partial<KoruRebalanceConfig>;
        if (cross && patch.enabled !== false) throw nativeDisabled();
        const num = (v: unknown, fallback: number, minVal: number, maxVal: number, label: string): number =>
          strictFiniteNumber(v, fallback, minVal, maxVal, label, 'invalid_rebalance_config');
        const int = (v: unknown, fallback: number, minVal: number, maxVal: number, label: string): number => {
          const val = num(v, fallback, minVal, maxVal, label);
          if (!Number.isSafeInteger(val)) {
            throw new ContractError(400, 'invalid_rebalance_config', `${label}须为整数`);
          }
          return val;
        };

        const windowStartBeforeCloseMin = int(patch.windowStartBeforeCloseMin, current.windowStartBeforeCloseMin, 5, 60, '窗口开始分钟');
        const windowEndBeforeCloseMin = int(patch.windowEndBeforeCloseMin, current.windowEndBeforeCloseMin, 1, 30, '窗口结束分钟');
        if (windowStartBeforeCloseMin <= windowEndBeforeCloseMin) {
          throw new ContractError(400, 'invalid_rebalance_config', '收盘前开始分钟必须严格大于结束分钟');
        }

        const next: KoruRebalanceConfig = {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
          windowStartBeforeCloseMin,
          windowEndBeforeCloseMin,
          minDriftPct: num(patch.minDriftPct, current.minDriftPct, 0.5, 20, '最小偏离比例'),
          minDeltaUsd: num(patch.minDeltaUsd, current.minDeltaUsd, 10, 10_000, '最小调仓金额'),
          forceDeltaUsd: num(patch.forceDeltaUsd, current.forceDeltaUsd, 50, 100_000, '强制调仓金额'),
          maxOrderNotionalUsd: num(patch.maxOrderNotionalUsd, current.maxOrderNotionalUsd, 20, 50_000, '单笔拆单上限'),
          maxSlicesPerRound: int(patch.maxSlicesPerRound, current.maxSlicesPerRound, 1, 20, '单轮最大拆单数'),
          maxEwyNotionalUsd: num(patch.maxEwyNotionalUsd, current.maxEwyNotionalUsd, 0, 2_000_000, 'EWY 绝对名义上限'),
          maxEwyMultiplierOfBase: num(patch.maxEwyMultiplierOfBase, current.maxEwyMultiplierOfBase, 1.0, 3.0, 'EWY 初始基准倍数上限'),
          minAvailableMarginUsd: num(patch.minAvailableMarginUsd, current.minAvailableMarginUsd, 0, 1_000_000, '可用保证金底线'),
          pauseAddAboveDiscountRealizedPct: num(patch.pauseAddAboveDiscountRealizedPct, current.pauseAddAboveDiscountRealizedPct, 0, 100, '贴水兑现暂停加多阈值'),
          pauseAddAboveDailyFundingBp: num(patch.pauseAddAboveDailyFundingBp, current.pauseAddAboveDailyFundingBp, 0, 500, '日化合成资金费暂停加多阈值'),
          positionMismatchTolerancePct: num(patch.positionMismatchTolerancePct, current.positionMismatchTolerancePct, 0.1, 10, '实仓核对容差'),
          revision: current.revision + 1,
          updatedAt: now(),
        };
        store.saveKoruRebalanceConfig(next);
        recordAccepted(requestId, subject, 'koru-rebalance-config', 'koru-rebalance-config', String(next.revision), next, pHash);
        return next;
      });
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'koru-rebalance-config', pHash, err);
      throw err;
    }
  }

  function guardEventChange(eventId: string): void {
    const active = bridge?.()?.readonlyState();
    if (active?.dividendPosition?.dividendMandate?.eventId === eventId ||
      active?.job?.plan.dividendMandate?.eventId === eventId && (active.job.status !== 'completed' &&
      active.job.status !== 'stopped' || Object.values(active.ownedBySymbol ?? {}).some(q => Number(q) !== 0))) {
      throw new ContractError(409, 'event_has_positions', 'CrossEx 仍有该事件的任务或持仓，不能改变交易依据');
    }
    if (store.listActivePositions().some(p => p.eventId === eventId) || store.listInFlightJobs().some(j => j.eventId === eventId)) {
      throw new ContractError(409, 'event_has_positions', '该事件仍有活跃持仓或未决任务，不能删除或更换交易腿、路径、配比和切价时刻');
    }
  }

  function upsertEvent(raw: unknown): ExDivEvent {
    const parsed = parseEventInput(raw, now(), new Set(store.getSettings().exemptSymbols));
    const existing = store.getEvent(parsed.id);
    if (existing && existing.exDate === parsed.exDate && (raw as { cutoffUtcMs?: number }).cutoffUtcMs === undefined) {
      parsed.cutoffUtcMs = existing.cutoffUtcMs;
    }
    const state = bridge?.()?.readonlyState();
    if (!existing || tradingTerms(parsed) !== tradingTerms(existing) || (cross &&
      (parsed.enabled !== existing.enabled || autoEntryTerms(parsed) !== autoEntryTerms(existing)) &&
      (state?.dividendPosition ?? state?.job?.plan)?.dividendMandate?.eventId === parsed.id)) guardEventChange(parsed.id);
    const saved: ExDivEvent = {
      ...parsed,
      builtin: existing?.builtin ?? false,
      createdAt: existing?.createdAt ?? parsed.createdAt,
      updatedAt: existing ? Math.max(now(), existing.updatedAt + 1) : now(),
    };
    store.upsertEvent(saved);
    return saved;
  }

  function deleteEvent(eventId: string): { deleted: boolean } {
    guardEventChange(eventId);
    autoRuleLogThrottle.delete(eventId);
    return { deleted: store.deleteEvent(eventId) };
  }

  function saveAutoRule(raw: unknown, requestId: string, subject: string): ExDivAutoRule {
    const pHash = hashPayload(raw);
    const replayed = idempotentReplay(requestId, subject, 'auto-rule', pHash);
    if (replayed) return replayed as ExDivAutoRule;

    try {
      return store.transaction(() => {
        const replayedInTx = idempotentReplay(requestId, subject, 'auto-rule', pHash);
        if (replayedInTx) return replayedInTx as ExDivAutoRule;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new ContractError(400, 'invalid_rule', '自动规则参数须为对象');
        }
        const body = raw as Partial<ExDivAutoRule> & { expectedEntryTerms?: string };
        const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : '';
        const event = store.getEvent(eventId);
        if (!event) throw new ContractError(404, 'event_not_found', '找不到对应的除息事件');

        const mode = body.mode === 'live' ? 'live' : 'shadow';
        const enabled = Boolean(body.enabled);
        if (enabled && body.expectedEntryTerms !== autoEntryTerms(event)) {
          throw new ContractError(409, 'event_changed', '除息条件已变化，请重新核对交易腿、日期和公告金额后保存规则');
        }
        const num = (v: unknown, def: number, min: number, max: number, label: string): number =>
          strictFiniteNumber(v, def, min, max, label, 'invalid_rule_value');

        const settings = store.getSettings();
        // 停用规则（含全局急停）不受收紧后的 maxSingleNotionalUsd 开仓上限阻拦，避免已启规则无法停用
        const maxSliceLimit = enabled ? settings.maxSingleNotionalUsd : 200_000;
        const maxTotalLimit = enabled ? settings.maxSingleNotionalUsd * 10 : 2_000_000;
        const defaultSlice = Math.min(settings.defaultNotionalUsd, maxSliceLimit);
        const sliceNotionalUsd = num(body.sliceNotionalUsd, defaultSlice, 10, maxSliceLimit, '单批名义金额');
        const sliceCooldownSeconds = Math.round(num(body.sliceCooldownSeconds, 0, 0, 86_400, '分批建仓冷却秒数'));
        const maxTotalNotionalUsd = num(body.maxTotalNotionalUsd, sliceNotionalUsd, sliceNotionalUsd, maxTotalLimit, '总目标名义金额');
        const entryLeadMinutes = num(body.entryLeadMinutes, 180, 10, 4320, '提前建仓窗口');
        const entryStopBeforeMinutes = num(body.entryStopBeforeMinutes, 5, 1, Math.max(1, entryLeadMinutes - 1), '停止新开仓缓冲');
        const minNetYieldBp = num(body.minNetYieldBp, 40, -500, 10_000, '最低净收益门槛');
        const maxNegFundingBp = num(body.maxNegFundingBp, 50, 0, 1_000, '最大负资金费容忍');
        const exitAfterCutoffMinutes = num(body.exitAfterCutoffMinutes, settings.defaultExitHoldMinutes, 1, 1440, '除息后平仓延迟');
        // 停用不要求旧页面先刷新，也不可把旧标的豁免确认写回当前条件。
        const confirmUnverifiedExemption = enabled && mode === 'live' && event.exemptionStatus === 'unverified'
          && body.confirmUnverifiedExemption === true;

        if (enabled && (event.path === 'C' || event.path === 'A' && event.leg1.dividendUsd === 0)) {
          // 已过窗口仍允许为已有仓位保存退出规则，但禁止用待核金额启用新开仓。
          const window = binanceDividendWindow(event);
          if (!store.listActivePositions().some(p => p.eventId === eventId && p.mode === mode)) {
            checkOpenWindow(event, now());
            if (window && event.cutoffUtcMs - entryLeadMinutes * 60_000 >= window.entryDeadline) {
              throw new ContractError(400, 'invalid_rule_value', '建仓窗口须在币安只减仓前至少 20 秒开始');
            }
          }
        }
        if (enabled && mode === 'live' && event.exemptionStatus === 'unverified' && !confirmUnverifiedExemption) {
          throw new ContractError(400, 'unverified_exemption_required', '该标的不在当前 Binance 豁免名单中，启用实盘自动规则前必须勾选“我已人工核实豁免规则”');
        }

        const existing = store.getAutoRuleByEvent(eventId);
        const rule: ExDivAutoRule = {
          ...(enabled && mode === 'live' && cross ? { crossAuthorization: cross.authorize(event, body.crossAuthorization) } : {}),
          id: existing?.id ?? `rule-${randomUUID().slice(0, 8)}`,
          eventId,
          enabled,
          mode,
          entryTerms: autoEntryTerms(event),
          entryLeadMinutes,
          entryStopBeforeMinutes,
          minNetYieldBp,
          maxNegFundingBp,
          sliceNotionalUsd,
          sliceCooldownSeconds,
          maxTotalNotionalUsd,
          exitAfterCutoffMinutes,
          confirmUnverifiedExemption,
          lastEvaluatedAt: existing?.lastEvaluatedAt ?? null,
          lastAction: existing?.lastAction ?? null,
          lastError: null,
          updatedAt: existing ? Math.max(now(), existing.updatedAt + 1) : now(),
        };
        store.upsertAutoRule(rule);
        recordAccepted(requestId, subject, 'auto-rule', 'auto-rule', rule.id, rule, pHash);
        return rule;
      });
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'auto-rule', pHash, err);
      throw err;
    }
  }

  function deleteAutoRule(eventId: string): { deleted: boolean } {
    autoRuleLogThrottle.delete(eventId);
    return { deleted: store.deleteAutoRuleByEvent(eventId) };
  }

  function activeVenues(): Set<ExDivVenue> {
    const venues = new Set<ExDivVenue>();
    for (const pos of store.listActivePositions()) {
      if (pos.mode === 'live') venues.add(pos.leg1Venue).add(pos.leg2Venue);
    }
    for (const job of store.listInFlightJobs()) {
      if (job.mode === 'live') for (const leg of job.legs) venues.add(leg.venue);
    }
    return venues;
  }

  function resolveBn() {
    const source = store.getSettings().binanceSource;
    const bn = accounts.resolveBinance(source);
    if (!bn) return null;
    const { accountId, accountMode, environment } = bn.binding;
    return { ...bn, key: hashPayload([source, accountId, accountMode, environment, bn.credentials.apiKey]) };
  }

  function resolveXyz() {
    const hl = accounts.resolveHl();
    return hl ? { credentials: hl, key: hashPayload([hl.address, hl.master ?? null]) } : null;
  }

  function resolveXyzForRead() {
    const hl = accounts.resolveHlForRead ? accounts.resolveHlForRead() : accounts.resolveHl();
    return hl ? { credentials: hl, key: hashPayload([hl.address, hl.master ?? null]) } : null;
  }

  function accountMismatch(): ContractError {
    return new ContractError(409, 'account_changed', '交易账户与预览或原持仓不符，请恢复原账户并重新预览或核单');
  }

  function liveAccountKeys(event: ExDivEvent, mode: 'shadow' | 'live'): CheckedPreview['accounts'] {
    if (mode !== 'live') return {};
    const settings = store.getSettings();
    if (settings.mode !== 'live') {
      throw new ContractError(409, 'mode_not_live', '当前模块运行模式不是「实盘」，请先在账户与设置中切换到实盘模式');
    }
    const bn = resolveBn();
    if (!bn) {
      throw new ContractError(409, 'binance_not_ready', settings.binanceSource === 'oil'
        ? '未检测到可用的主服务 Binance 账户，请配置 oil Binance 或录入独立 Binance 子账号'
        : '未配置独立 Binance 子账号凭据');
    }
    const keys: CheckedPreview['accounts'] = { binance: bn.key };
    if (event.leg1.venue === 'hyperliquid-xyz') {
      const hl = resolveXyz();
      if (!hl) {
        throw new ContractError(409, 'hl_not_ready', '路径 C 需要先在账户设置中录入并验证 Hyperliquid xyz: API 钱包凭据（或授权已过期）');
      }
      keys['hyperliquid-xyz'] = hl.key;
    }
    for (const venue of activeVenues()) {
      if (keys[venue] && keys[venue] !== store.getAccountKey(venue)) throw accountMismatch();
    }
    return keys;
  }

  /** 不依赖进程内锁。对同事件及交叉占用任一腿的未决任务，远端“自有”豁免不能作为准入证明。 */
  function checkUnsettled(event: ExDivEvent, mode: 'shadow' | 'live'): void {
    const overlaps = (venue: ExDivVenue, symbol: string) =>
      [event.leg1, event.leg2].some(l => l.venue === venue && l.symbol === symbol);
    if (store.listInFlightJobs().some(j => j.mode === mode
      && (j.eventId === event.id || j.legs.some(l => overlaps(l.venue, l.symbol))))
      || store.listActivePositions().some(p => p.mode === mode && p.status !== 'open'
        && (p.eventId === event.id || overlaps(p.leg1Venue, p.leg1Symbol) || overlaps(p.leg2Venue, p.leg2Symbol)))) {
      throw new ContractError(409, 'event_busy', '该事件或相关合约已有未结任务或异常仓位，请先核对原任务');
    }
  }

  function checkSharedBinance(event: ExDivEvent, action: 'open' | 'close' = 'open'): string[] {
    const symbols = [event.leg1, event.leg2].filter(l => l.venue === 'binance').map(l => l.symbol);
    const conflicts = options.externalOilConflicts?.(symbols, action) ?? [];
    if (conflicts.length) {
      throw new ContractError(409, 'l205_conflict', `共享 Binance 账户冲突（L205 隔离）：${conflicts.join('；')}`);
    }
    return symbols;
  }

  function buildLiveQuotaLegs(event: ExDivEvent, leg1NotionalUsd: number, leg2NotionalUsd: number): ExDivL205QuotaLeg[] {
    const bn = resolveBn();
    const hl = resolveXyz();
    const bnAcc = bn ? accountKey(bn.binding) : '*';
    const hlAcc = hl ? `hl-xyz:mainnet:${(hl.credentials.master ?? hl.credentials.address).toLowerCase()}` : '*';
    const toLeg = (spec: ExDivEvent['leg1'], notionalUsd: number): ExDivL205QuotaLeg => (
      spec.venue === 'hyperliquid-xyz'
        ? { venue: 'hl-xyz', accountKey: hlAcc, symbol: spec.symbol, notionalUsd }
        : { venue: 'binance', accountKey: bnAcc, symbol: spec.symbol, notionalUsd }
    );
    return [
      toLeg(event.leg1, leg1NotionalUsd),
      toLeg(event.leg2, leg2NotionalUsd),
    ];
  }

  async function checkLivePrerequisites(event: ExDivEvent, mode: 'shadow' | 'live', action: 'open' | 'close', signal: AbortSignal) {
    checkUnsettled(event, mode);
    const keys = liveAccountKeys(event, mode);
    if (mode !== 'live') return keys;
    const settings = store.getSettings();
    if (settings.binanceSource === 'oil') {
      const bnSyms = checkSharedBinance(event, action);
      // 仅实盘开仓做远端 Binance 持仓/挂单核查（平仓减险不因远端自有持仓被拦截，L084/L205）
      if (action === 'open' && options.remoteOilConflicts && bnSyms.length > 0) {
        let remoteConflicts: string[];
        try {
          remoteConflicts = await options.remoteOilConflicts(bnSyms, ownLiveBinanceSymbols(), signal);
        } catch (err) {
          // P1-6: 远端读错按瞬态 503 fail-closed，避免写入 trade_requests 4xx 永久毒化原请求号
          if (err instanceof ContractError) throw err;
          throw new ContractError(503, 'l205_store_unavailable', `共享 Binance 远端冲突核查失败（fail-closed）：${sanitizeErrorText(err)}`);
        }
        if (remoteConflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `共享 Binance 远端冲突（L205 隔离）：${remoteConflicts.join('；')}`);
        }
      }
    }
    return keys;
  }

  function autoEntryCheck(event: ExDivEvent, quote: ExDivEventQuote | null, rule: ExDivAutoRule,
    settings: ExDivSettings, at: number, notionalLeg1Usd: number) {
    const pricing = computeEventPricing(event, quote, {
      nowMs: at, notionalLeg1Usd, binanceTakerFeeBp: settings.binanceTakerFeeBp,
      hlTakerFeeBp: settings.hlTakerFeeBp, maxQuoteAgeMs: settings.maxQuoteAgeMs,
      exitHoldMinutes: rule.exitAfterCutoffMinutes, entryLeadMinutes: rule.entryLeadMinutes,
    });
    const negative = (leg: ExDivLegQuote | null | undefined) => leg ? Math.max(0, -leg.fundingRate * 10_000) : NaN;
    const funding = Math.max(negative(quote?.leg1), event.leg2.openSide === 'short' ? negative(quote?.leg2) : 0);
    const inWindow = pricing.msToCutoff <= rule.entryLeadMinutes * 60_000
      && pricing.msToCutoff >= rule.entryStopBeforeMinutes * 60_000;
    const problem = !inWindow ? '已超出开仓窗口'
      : !pricing.executable ? pricing.blockReasons.join('；')
      : needsEntryReview(event, rule) ? '事件条件已变化，请核对并重新保存自动规则'
      : !(funding <= rule.maxNegFundingBp) ? `做空腿负资金费 ${funding.toFixed(1)} bp 超出上限 ${rule.maxNegFundingBp} bp 或不可用`
      : !(pricing.netYieldLeg1Bp >= rule.minNetYieldBp) ? '净收益未达到开仓门槛'
      : null;
    return { pricing, problem, inWindow };
  }

  async function buildPreview(params: {
    action: 'open' | 'close';
    autoOpen?: ExDivAutoRule;
    autoCloseFallback?: boolean;
    eventId?: string;
    positionId?: string;
    notionalLeg1Usd?: number;
    mode?: 'shadow' | 'live';
    signal: AbortSignal;
  }): Promise<CheckedPreview> {
    recoverInFlight(false);
    prunePreviews();
    const settings = store.getSettings();
    let event: ExDivEvent | null = null;
    let position: ExDivPosition | null = null;
    let mode: 'shadow' | 'live' = params.mode ?? (settings.mode === 'live' ? 'live' : 'shadow');
    let notionalLeg1Usd: number;

    if (params.action === 'close') {
      if (!params.positionId) throw new ContractError(400, 'missing_position', '缺少待平仓持仓编号');
      position = store.getPosition(params.positionId);
      if (!position) throw new ContractError(404, 'position_not_found', '找不到对应持仓');
      if (position.status !== 'open') throw new ContractError(409, 'position_not_open', `当前持仓状态为 ${position.status}，不能发起普通平仓`);
      event = store.getEvent(position.eventId);
      if (!event) throw new ContractError(404, 'event_not_found', '找不到持仓对应的除息事件');
      event = exitEvent(event, position);
      mode = position.mode;
      notionalLeg1Usd = position.notionalLeg1Usd;
    } else {
      if (!params.eventId) throw new ContractError(400, 'missing_event', '缺少除息事件编号');
      event = store.getEvent(params.eventId);
      if (!event) throw new ContractError(404, 'event_not_found', '找不到对应的除息事件');
      checkOpenWindow(event, now());
      notionalLeg1Usd = Number(params.notionalLeg1Usd ?? settings.defaultNotionalUsd);
      if (!Number.isFinite(notionalLeg1Usd) || notionalLeg1Usd < 10 || notionalLeg1Usd > settings.maxSingleNotionalUsd) {
        throw new ContractError(400, 'invalid_notional', `Leg 1 名义金额须在 10–${settings.maxSingleNotionalUsd} USD 之间`);
      }
    }

    if (cross && mode === 'live') throw nativeDisabled();
    const accountKeys = await checkLivePrerequisites(event, mode, params.action, params.signal);

    const quote = await feed.fetchEventQuote(event, params.signal);
    const pricing = computeEventPricing(event, quote, {
      nowMs: now(),
      notionalLeg1Usd,
      binanceTakerFeeBp: settings.binanceTakerFeeBp,
      hlTakerFeeBp: settings.hlTakerFeeBp,
      maxQuoteAgeMs: settings.maxQuoteAgeMs,
      exitHoldMinutes: params.autoOpen?.exitAfterCutoffMinutes ?? settings.defaultExitHoldMinutes,
    });
    if (!quote.leg1 || !quote.leg2) {
      throw new ContractError(503, 'quote_unavailable', quote.error ?? '双腿盘口行情暂不可用');
    }
    if (quote.leg1.symbol !== event.leg1.symbol || quote.leg1.venue !== event.leg1.venue
      || quote.leg2.symbol !== event.leg2.symbol || quote.leg2.venue !== event.leg2.venue) {
      throw new ContractError(409, 'quote_mismatch', '双腿盘口与本次委托的交易合约不符，请重新预览');
    }

    if (params.action === 'open' && !pricing.executable) {
      throw new ContractError(409, 'entry_blocked', pricing.blockReasons.join('；'));
    }

    const leg1Side: ExDivSide = params.action === 'open' ? event.leg1.openSide : (event.leg1.openSide === 'long' ? 'short' : 'long');
    const leg2Side: ExDivSide = params.action === 'open' ? event.leg2.openSide : (event.leg2.openSide === 'long' ? 'short' : 'long');
    const leg1Ref = leg1Side === 'long' ? quote.leg1.ask : quote.leg1.bid;
    const leg2Ref = leg2Side === 'long' ? quote.leg2.ask : quote.leg2.bid;
    const leg1Prot = protectivePrice(quote.leg1.bid, quote.leg1.ask, leg1Side, settings.maxSlippageBp);
    const leg2Prot = protectivePrice(quote.leg2.bid, quote.leg2.ask, leg2Side, settings.maxSlippageBp);
    const leg1Limit = event.leg1.venue === 'hyperliquid-xyz'
      ? formatHlPrice(leg1Prot, requireHlSizeDecimals(quote.leg1.szDecimals), leg1Side)
      : roundTick(leg1Prot, quote.leg1.tickSize, leg1Side, event.leg1.symbol);
    const leg2Limit = roundTick(leg2Prot, quote.leg2.tickSize, leg2Side, event.leg2.symbol);
    // P1-7: 做空保护限价低于买一，按实际保守委托价核验 minNotional，避免盘口通过而交易所拒单
    const leg1LimitNum = Number(leg1Limit);
    const leg2LimitNum = Number(leg2Limit);
    const leg1MinNotionalPx = leg1Side === 'short' ? Math.min(leg1Ref, leg1LimitNum) : leg1Ref;
    const leg2MinNotionalPx = leg2Side === 'short' ? Math.min(leg2Ref, leg2LimitNum) : leg2Ref;

    let leg1Qty: string;
    let leg2Qty: string;
    let leg1IndexPrice: number | undefined;
    let leg2IndexPrice: number | undefined;
    let usePathAIndexRatio = false;

    if (params.action === 'close' && position) {
      const leg2Step = requirePositiveRule(quote.leg2.stepSize, event.leg2.symbol, 'stepSize');
      const leg1Step = event.leg1.venue === 'hyperliquid-xyz'
        ? fromUnits(10n ** BigInt(18 - requireHlSizeDecimals(quote.leg1.szDecimals)))
        : requirePositiveRule(quote.leg1.stepSize, event.leg1.symbol, 'stepSize');
      const fullLeg1Notional = Number(position.leg1Qty) * leg1Ref;
      const reqNotional = params.notionalLeg1Usd;
      if (reqNotional !== undefined) {
        if (!Number.isFinite(reqNotional) || reqNotional < 10) {
          throw new ContractError(400, 'invalid_notional', '分批平仓 Leg 1 名义金额须至少为 10 USD');
        }
      }
      if (reqNotional === undefined || reqNotional >= fullLeg1Notional - 1e-6) {
        leg1Qty = position.leg1Qty;
        leg2Qty = position.leg2Qty;
      } else {
        const ceilUnitsToStep = (valU: bigint, stepU: bigint): bigint => ((valU + stepU - 1n) / stepU) * stepU;
        let candidateLeg1 = event.leg1.venue === 'hyperliquid-xyz'
          ? formatHlSize(reqNotional / leg1Ref, requireHlSizeDecimals(quote.leg1.szDecimals))
          : floorStep(reqNotional / leg1Ref, quote.leg1.stepSize, event.leg1.symbol);
        if (cmp(candidateLeg1, position.leg1Qty) > 0) candidateLeg1 = position.leg1Qty;
        // P1-7: 手动分批平仓目标量按步长/minQty 取整后归零或不足最小下单量时必须拒单，严禁静默放大为 100% 全平；
        // L084 / P1-2: 除息后自动减险平仓（autoCloseFallback）退回最小可平量或全平，防止被拆单下限永久死锁。
        if (units(candidateLeg1) <= 0n || (cmp(candidateLeg1, position.leg1Qty) < 0 && belowMinQty(candidateLeg1, quote.leg1.minQty))) {
          if (!params.autoCloseFallback) {
            throw new ContractError(400, 'qty_too_small', `分批平仓金额 $${reqNotional} 按 ${event.leg1.symbol} 步长或最小数量取整后过小，请增大分批金额或直接发起全平`);
          }
          const step1U = units(leg1Step);
          const min1Norm = normalizePositiveDecimal(quote.leg1.minQty);
          const min1U = min1Norm ? units(min1Norm) : step1U;
          const floorValid1U = ceilUnitsToStep(min1U > step1U ? min1U : step1U, step1U);
          candidateLeg1 = floorValid1U >= units(position.leg1Qty) ? position.leg1Qty : fromUnits(floorValid1U);
        }
        let candidateLeg2 = floorToStep(
          fromUnits(units(position.leg2Qty) * units(candidateLeg1) / units(position.leg1Qty)),
          leg2Step,
        );
        if (cmp(candidateLeg2, position.leg2Qty) > 0) candidateLeg2 = position.leg2Qty;
        if (units(candidateLeg2) <= 0n || (cmp(candidateLeg2, position.leg2Qty) < 0 && belowMinQty(candidateLeg2, quote.leg2.minQty))) {
          if (!params.autoCloseFallback) {
            throw new ContractError(400, 'qty_too_small', `分批平仓金额 $${reqNotional} 折算 ${event.leg2.symbol} 数量为 0 或低于最小下单数量，请增大分批金额或直接发起全平`);
          }
          const step1U = units(leg1Step);
          const step2U = units(leg2Step);
          const min2Norm = normalizePositiveDecimal(quote.leg2.minQty);
          const min2U = min2Norm ? units(min2Norm) : step2U;
          const floorValid2U = ceilUnitsToStep(min2U > step2U ? min2U : step2U, step2U);
          const pos1U = units(position.leg1Qty);
          const pos2U = units(position.leg2Qty);
          const needed1U = pos2U > 0n ? (floorValid2U * pos1U + pos2U - 1n) / pos2U : pos1U;
          const raised1U = ceilUnitsToStep(needed1U, step1U);
          if (raised1U >= pos1U) {
            candidateLeg1 = position.leg1Qty;
            candidateLeg2 = position.leg2Qty;
          } else {
            candidateLeg1 = fromUnits(raised1U);
            candidateLeg2 = floorToStep(fromUnits(pos2U * raised1U / pos1U), leg2Step);
            if (cmp(candidateLeg2, position.leg2Qty) > 0) candidateLeg2 = position.leg2Qty;
            if (units(candidateLeg2) <= 0n || (cmp(candidateLeg2, position.leg2Qty) < 0 && belowMinQty(candidateLeg2, quote.leg2.minQty))) {
              candidateLeg1 = position.leg1Qty;
              candidateLeg2 = position.leg2Qty;
            }
          }
        }
        if (params.autoCloseFallback && (cmp(candidateLeg1, position.leg1Qty) >= 0 || cmp(candidateLeg2, position.leg2Qty) >= 0)) {
          leg1Qty = position.leg1Qty;
          leg2Qty = position.leg2Qty;
        } else {
          const rem1 = sub(position.leg1Qty, candidateLeg1);
          const rem2 = sub(position.leg2Qty, candidateLeg2);
          const leg1RemTooSmall = units(rem1) === 0n
            || belowMinQty(rem1, quote.leg1.minQty)
            || (quote.leg1.minNotional !== null && quote.leg1.minNotional > 0 && Number(rem1) * leg1MinNotionalPx < quote.leg1.minNotional);
          const leg2RemTooSmall = units(rem2) === 0n
            || belowMinQty(rem2, quote.leg2.minQty)
            || (quote.leg2.minNotional !== null && quote.leg2.minNotional > 0 && Number(rem2) * leg2MinNotionalPx < quote.leg2.minNotional);
          if (leg1RemTooSmall || leg2RemTooSmall) {
            // 残余防尘守卫（L227）：若拆单后会留下无法再平的零头，则优先归并全平（整仓在合理上限内）或回退保底残余
            if (fullLeg1Notional <= Math.max(settings.maxSingleNotionalUsd, reqNotional * 1.5)) {
              leg1Qty = position.leg1Qty;
              leg2Qty = position.leg2Qty;
            } else {
              const reserve1Usd = Math.max(quote.leg1.minNotional ?? 0, Number(normalizePositiveDecimal(quote.leg1.minQty) ?? '0') * leg1Ref, 10) * 1.1;
              const reserve2Usd = Math.max(quote.leg2.minNotional ?? 0, Number(normalizePositiveDecimal(quote.leg2.minQty) ?? '0') * leg2Ref, 10) * 1.1;
              const maxNotionalKeep1 = fullLeg1Notional - reserve1Usd;
              const fullLeg2Notional = Number(position.leg2Qty) * leg2Ref;
              const maxRatioKeep2 = fullLeg2Notional > 0 ? Math.max(0, (fullLeg2Notional - reserve2Usd) / fullLeg2Notional) : 0;
              const safeNotional = Math.min(reqNotional, maxNotionalKeep1, fullLeg1Notional * maxRatioKeep2);
              const shrunkLeg1 = safeNotional > 0
                ? (event.leg1.venue === 'hyperliquid-xyz'
                  ? formatHlSize(safeNotional / leg1Ref, requireHlSizeDecimals(quote.leg1.szDecimals))
                  : floorStep(safeNotional / leg1Ref, quote.leg1.stepSize, event.leg1.symbol))
                : '0';
              const shrunkLeg2 = units(shrunkLeg1) > 0n
                ? floorToStep(fromUnits(units(position.leg2Qty) * units(shrunkLeg1) / units(position.leg1Qty)), leg2Step)
                : '0';
              if (units(shrunkLeg1) > 0n && units(shrunkLeg2) > 0n
                && !belowMinQty(shrunkLeg1, quote.leg1.minQty) && !belowMinQty(shrunkLeg2, quote.leg2.minQty)
                && cmp(shrunkLeg1, position.leg1Qty) < 0 && cmp(shrunkLeg2, position.leg2Qty) < 0) {
                leg1Qty = shrunkLeg1;
                leg2Qty = shrunkLeg2;
              } else if (params.autoCloseFallback) {
                leg1Qty = position.leg1Qty;
                leg2Qty = position.leg2Qty;
              } else {
                throw new ContractError(400, 'qty_too_small', '该分批平仓金额无法在不遗留不可平零头的前提下拆分，请调整分批金额或直接发起全平');
              }
            }
          } else {
            leg1Qty = candidateLeg1;
            leg2Qty = candidateLeg2;
          }
        }
      }
    } else {
      leg1Qty = event.leg1.venue === 'hyperliquid-xyz'
        ? formatHlSize(notionalLeg1Usd / leg1Ref, requireHlSizeDecimals(quote.leg1.szDecimals))
        : floorStep(notionalLeg1Usd / leg1Ref, quote.leg1.stepSize, event.leg1.symbol);

      leg1IndexPrice = event.path === 'A'
        && typeof quote.leg1.indexPrice === 'number' && Number.isFinite(quote.leg1.indexPrice) && quote.leg1.indexPrice > 0
        ? quote.leg1.indexPrice
        : undefined;
      leg2IndexPrice = event.path === 'A'
        && typeof quote.leg2.indexPrice === 'number' && Number.isFinite(quote.leg2.indexPrice) && quote.leg2.indexPrice > 0
        ? quote.leg2.indexPrice
        : undefined;
      usePathAIndexRatio = event.path === 'A' && leg1IndexPrice !== undefined && leg2IndexPrice !== undefined;

      // 路径 B/C 按首腿取整后的实际名义金额计算二腿数量，与实盘成交后的比例对冲口径严格一致（#43 P1-6）
      const roundedLeg1Notional = Number(leg1Qty) * leg1Ref;
      const targetLeg2Notional = roundedLeg1Notional * event.leg2.notionalRatio;
      leg2Qty = usePathAIndexRatio
        ? floorStep((Number(leg1Qty) * leg1IndexPrice! * event.leg2.notionalRatio) / leg2IndexPrice!, quote.leg2.stepSize, event.leg2.symbol)
        : floorStep(targetLeg2Notional / leg2Ref, quote.leg2.stepSize, event.leg2.symbol);
    }

    if (Number(leg1Qty) <= 0 || Number(leg2Qty) <= 0) {
      throw new ContractError(400, 'qty_too_small', '按交易所数量步长取整后委托数量为 0，请增大名义金额');
    }
    const leg1ActualNotional = Number(leg1Qty) * leg1Ref;
    const leg2ActualNotional = Number(leg2Qty) * leg2Ref;
    if (params.action === 'open') {
      if (belowMinQty(leg1Qty, quote.leg1.minQty)) {
        throw new ContractError(400, 'qty_too_small', `${event.leg1.symbol} 委托数量 ${leg1Qty} 低于最小下单数量 ${quote.leg1.minQty}`);
      }
      if (belowMinQty(leg2Qty, quote.leg2.minQty)) {
        throw new ContractError(400, 'qty_too_small', `${event.leg2.symbol} 委托数量 ${leg2Qty} 低于最小下单数量 ${quote.leg2.minQty}`);
      }
      const leg1OrderNotional = Number(leg1Qty) * leg1MinNotionalPx;
      const leg2OrderNotional = Number(leg2Qty) * leg2MinNotionalPx;
      if (quote.leg1.minNotional && leg1OrderNotional < quote.leg1.minNotional) {
        throw new ContractError(400, 'below_min_notional', `${event.leg1.symbol} 低于最小名义金额 $${quote.leg1.minNotional}`);
      }
      if (quote.leg2.minNotional && leg2OrderNotional < quote.leg2.minNotional) {
        throw new ContractError(400, 'below_min_notional', `${event.leg2.symbol} 低于最小名义金额 $${quote.leg2.minNotional}`);
      }
      if (mode === 'live' && options.checkL205Quota) {
        options.checkL205Quota({
          action: 'open',
          stage: 'preview',
          moduleNotionalUsd: Math.max(leg1ActualNotional, leg2ActualNotional),
          legs: buildLiveQuotaLegs(event, leg1ActualNotional, leg2ActualNotional),
        });
      }
    }

    const createdAt = now();
    const preview: ExDivPreview = {
      previewId: `prv-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      action: params.action,
      mode,
      positionId: position?.id ?? null,
      notionalLeg1Usd: Math.round(leg1ActualNotional * 100) / 100,
      leg1: {
        venue: event.leg1.venue,
        symbol: event.leg1.symbol,
        side: leg1Side,
        quantity: leg1Qty,
        limitPrice: leg1Limit,
        referencePrice: leg1Ref,
        notionalUsd: Math.round(leg1ActualNotional * 100) / 100,
      },
      leg2: {
        venue: event.leg2.venue,
        symbol: event.leg2.symbol,
        side: leg2Side,
        quantity: leg2Qty,
        limitPrice: leg2Limit,
        referencePrice: leg2Ref,
        notionalUsd: Math.round(leg2ActualNotional * 100) / 100,
      },
      pricing,
      exemptionWarning: event.exemptionStatus === 'unverified'
        ? `注意：${event.leg1.symbol} / ${event.leg2.symbol} 不在当前 Binance 豁免名单中，实盘下单前请先人工确认是否会被扣收特殊分红资金费。`
        : null,
      requiresUnverifiedConfirm: params.action === 'open' && mode === 'live' && event.exemptionStatus === 'unverified',
      crossSettlementWarning: event.path === 'C'
        ? '路径 C 为跨所套利：Hyperliquid xyz 保证金为 USDC（独立于主盘），Binance 为 USDT；大幅单边行情下存在跨所保证金割裂与基差扩大风险。'
        : null,
      createdAt,
      expiresAt: createdAt + PREVIEW_TTL_MS,
    };
    const { stepSize, tickSize, bid, ask, minQty, minNotional, szDecimals, bids, asks } = quote.leg2;
    return {
      preview, event, accounts: accountKeys, positionHash: position ? hashPayload(position) : null,
      quoteValidUntil: Math.min(effectiveLegQuoteAt(quote.leg1), effectiveLegQuoteAt(quote.leg2)) + settings.maxQuoteAgeMs,
      settingsRevision: settings.revision, ...(params.autoOpen ? { autoQuote: quote } : {}),
      leg1Quote: {
        stepSize: quote.leg1.stepSize,
        szDecimals: quote.leg1.szDecimals,
        bids: quote.leg1.bids,
        asks: quote.leg1.asks,
      },
      leg2Quote: { stepSize, tickSize, bid, ask, minQty, minNotional, szDecimals, bids, asks },
      ...(usePathAIndexRatio ? { leg1IndexPrice, leg2IndexPrice } : {}),
    };
  }

  async function submitOneLeg(params: {
    venue: ExDivVenue;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    reduceOnly: boolean;
    clientOrderId: string;
    signal: AbortSignal;
    expectedHlDecimals?: number | null;
    opening?: OpeningCheck;
    extraBeforeSend?: () => string | null;
    /** 全部前置只读/账户/合约校验通过后、真正发出网络下单前的最后同步落盘回调（防未发单误落 submitted → attention）。 */
    onBeforeNetworkSend?: () => void;
  }): Promise<LegFillOutcome> {
    // 只有新开仓首腿受截止限制。首腿已有成交时仍须继续核单并对冲。
    const reject = (error: string): LegFillOutcome => ({
      status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error,
    });
    if (cross) return reject(nativeDisabled().message);
    const openingBlockReason = (): string | null => {
      if (!params.opening) return null;
      const { checked, rule } = params.opening;
      const { event, preview } = checked;
      const current = store.getEvent(event.id);
      const settings = store.getSettings();
      if (settings.revision !== checked.settingsRevision) return '首腿发送前开仓设置已变化';
      if (!current || autoEntryTerms(current) !== autoEntryTerms(event) || current.exemptionStatus !== event.exemptionStatus) {
        return '首腿发送前除息条件或豁免已变化';
      }
      const active = rule && store.getAutoRuleByEvent(event.id);
      const at = now();
      const reason = openBlockReason(current, at);
      if (reason) return reason;
      if (at >= preview.expiresAt) return '首腿发送前开仓预览已过期';
      if (!(at <= checked.quoteValidUntil)) return '首腿发送前双腿盘口行情已过期';
      if (rule) {
        if (!current.enabled || !active?.enabled || active.id !== rule.id || active.updatedAt !== rule.updatedAt) {
          return '首腿发送前自动规则已变化';
        }
        const { problem } = autoEntryCheck(current, checked.autoQuote ?? null, active, settings, at, preview.notionalLeg1Usd);
        if (problem !== null) return `首腿发送前暂缓开仓：${problem}`;
      }
      return null;
    };
    const combinedBlockReason = (): string | null => openingBlockReason() ?? params.extraBeforeSend?.() ?? null;
    if (params.signal.aborted) return reject('委托发送前已取消');
    if (params.venue === 'binance') {
      const resolved = resolveBn();
      if (!resolved) {
        return reject('Binance 账户凭据不可用');
      }
      if (resolved.key !== store.getAccountKey('binance')) throw accountMismatch();
      const reason = combinedBlockReason();
      if (reason) return reject(reason);
      const { credentialVersion } = resolved.binding;
      const { apiSecret } = resolved.credentials;
      params.onBeforeNetworkSend?.();
      return await binance.placeIoc({
        binding: resolved.binding,
        credentials: resolved.credentials,
        symbol: params.symbol,
        side: params.side,
        quantity: params.quantity,
        limitPrice: params.limitPrice,
        reduceOnly: params.reduceOnly,
        clientOrderId: params.clientOrderId,
        signal: params.signal,
        beforeSend() {
          // 持仓模式读取、时间戳拒绝后的校时均可能让出执行权。对冲和平仓也要核对账户，但不受开仓时限约束。
          const current = resolveBn();
          if (current?.key !== resolved.key || store.getAccountKey('binance') !== resolved.key
            || current.binding.credentialVersion !== credentialVersion || current.credentials.apiSecret !== apiSecret) {
            throw accountMismatch();
          }
          const blocked = combinedBlockReason();
          if (blocked) throw new Error(blocked);
        },
      });
    }
    const hlPreCheck = resolveXyz();
    if (!hlPreCheck) {
      return reject('Hyperliquid xyz 凭据不可用或已过期');
    }
    if (hlPreCheck.key !== store.getAccountKey('hyperliquid-xyz')) throw accountMismatch();
    const preReason = combinedBlockReason();
    if (preReason) return reject(preReason);
    let asset: { assetId: number; szDecimals: number };
    try {
      asset = await feed.resolveHlXyzAsset(params.symbol, params.signal);
      const decimals = requireHlSizeDecimals(asset.szDecimals);
      if (decimals !== params.expectedHlDecimals
        || units(formatHlSize(Number(params.quantity), decimals)) !== units(params.quantity)
        || units(formatHlPrice(Number(params.limitPrice), decimals, params.side)) !== units(params.limitPrice)) {
        return reject('Hyperliquid 数量精度已变化，请重新预览（未发单）');
      }
    } catch (err) {
      return reject(`Hyperliquid 合约信息获取失败（未发单）：${sanitizeErrorText(err)}`);
    }
    if (params.signal.aborted) return reject('委托发送前已取消');
    const hlKey = resolveXyz();
    if (!hlKey) {
      return reject('Hyperliquid xyz 凭据不可用或已过期');
    }
    if (hlKey.key !== store.getAccountKey('hyperliquid-xyz')) throw accountMismatch();
    const reason = combinedBlockReason();
    if (reason) return reject(reason);
    params.onBeforeNetworkSend?.();
    const res = await hlClient.placeIocOrder({
      key: hlKey.credentials,
      assetId: asset.assetId,
      szDecimals: asset.szDecimals,
      coin: params.symbol,
      side: params.side,
      price: Number(params.limitPrice),
      size: Number(params.quantity),
      reduceOnly: params.reduceOnly,
      cloid: params.clientOrderId,
      entryDeadline: params.opening ? binanceDividendWindow(params.opening.checked.event)?.entryDeadline : undefined,
      signal: params.signal,
    });
    return {
      status: res.outcome,
      filledQty: res.filledQty,
      avgPrice: res.avgPrice,
      remoteOrderId: res.remoteOrderId,
      error: res.error,
    };
  }

  function applyReport(leg: ExDivJobLeg, report: LegFillOutcome): ExDivJobLeg['status'] {
    // 查无、异常数量和换号均不能抹掉先前可归属的成交，也不能据此确认零成交。
    const orderConflict = leg.remoteOrderId && report.remoteOrderId && leg.remoteOrderId !== report.remoteOrderId;
    const filled = units(report.filledQty);
    const requested = units(leg.requestedQty);
    if (orderConflict || filled < units(leg.filledQty) || filled > requested) {
      leg.status = 'uncertain';
      leg.error = '委托编号或累计成交量与已知回报冲突，请核对原单';
      leg.notFoundChecks = 0;
      leg.firstNotFoundAt = null;
      leg.lastNotFoundAt = null;
    } else {
      const invalid = (report.status === 'filled' && filled !== requested)
        || (report.status === 'partial' && filled <= 0n)
        || ((report.status === 'rejected' || report.status === 'canceled') && filled !== 0n);
      leg.status = invalid ? 'uncertain' : report.status;
      leg.filledQty = report.filledQty;
      leg.avgPrice = report.avgPrice ?? leg.avgPrice;
      leg.remoteOrderId = report.remoteOrderId ?? leg.remoteOrderId;
      leg.error = invalid ? '委托状态与累计成交量不符，请核对原单' : report.error;
      if (leg.status === 'uncertain' && report.notFound === true && units(leg.filledQty) === 0n && leg.remoteOrderId === null) {
        const t = now();
        const prevChecks = leg.notFoundChecks ?? 0;
        const prevAt = leg.lastNotFoundAt ?? null;
        if (prevChecks === 0 || prevAt === null) {
          leg.notFoundChecks = 1;
          leg.firstNotFoundAt = leg.firstNotFoundAt ?? t;
          leg.lastNotFoundAt = t;
        } else if (t - prevAt >= NOT_FOUND_MIN_SPACING_MS) {
          leg.notFoundChecks = prevChecks + 1;
          leg.firstNotFoundAt = leg.firstNotFoundAt ?? prevAt;
          leg.lastNotFoundAt = t;
        }
      } else {
        leg.notFoundChecks = 0;
        leg.firstNotFoundAt = null;
        leg.lastNotFoundAt = null;
      }
    }
    leg.updatedAt = now();
    store.upsertJobLeg(leg);
    return leg.status;
  }

  /** `sendSignal` 只管这一笔发不发；发出后的核单另起时限，调用方取消或前面阶段耗时都不会让结果停在「不确定」。 */
  async function sendLeg(leg: ExDivJobLeg, job: ExDivJob, sendSignal: AbortSignal, expectedHlDecimals: number | null, opening?: OpeningCheck): Promise<void> {
    const result = await submitOneLeg({
      ...leg,
      quantity: leg.requestedQty,
      signal: sendSignal,
      expectedHlDecimals,
      opening,
      onBeforeNetworkSend() {
        const sendAt = now();
        leg.status = 'submitted';
        leg.lastSentAt = sendAt;
        leg.updatedAt = sendAt;
        store.upsertJobLeg(leg);
      },
    });
    if (applyReport(leg, result) === 'uncertain') {
      applyReport(leg, await queryLegStatus(leg, leg.lastSentAt ?? job.createdAt, AbortSignal.timeout(settleTimeoutMs)));
    }
  }

  // 进行中的双腿与单腿调仓执行；停机时先等它们收敛再关库。
  const executing = new Set<Promise<unknown>>();
  function trackExecuting<T>(run: Promise<T>): Promise<T> {
    const tracked = run.then(() => undefined, () => undefined);
    executing.add(tracked);
    void tracked.then(() => { executing.delete(tracked); });
    return run;
  }
  function executePreview(params: Parameters<typeof runPreview>[0]): ReturnType<typeof runPreview> {
    return trackExecuting(runPreview(params));
  }

  function cooldownRemainingSec(eventId: string, mode: 'shadow' | 'live', cooldownSec: number | undefined, at: number): number {
    if (!cooldownSec || !(cooldownSec > 0)) return 0;
    const lastAt = store.lastCompletedOpenAt(eventId, mode);
    if (lastAt === null) return 0;
    const waitMs = cooldownSec * 1000 - (at - lastAt);
    return waitMs > 0 ? Math.ceil(waitMs / 1000) : 0;
  }

  async function runPreview(params: {
    checked: CheckedPreview;
    requestId: string;
    subject: string;
    autoRule?: ExDivAutoRule;
    confirmUnverifiedExemption: boolean;
    payloadHash?: string | null;
    signal: AbortSignal;
  }): Promise<{ job: ExDivJob; position: ExDivPosition | null }> {
    const { checked, requestId, subject, autoRule, confirmUnverifiedExemption, signal } = params;
    const { preview, event } = checked;
    const pHash = params.payloadHash ?? null;
    const operation = preview.action;
    const replayed = idempotentReplay(requestId, subject, operation, pHash ?? undefined);
    if (replayed) return replayed as { job: ExDivJob; position: ExDivPosition | null };

    // P1-10: 统一先校 preview.expiresAt 与 quoteValidUntil，消除 Shadow/Live 在 maxQuoteAgeMs < 20s 时的语义分裂
    const preAt = now();
    if (preAt >= preview.expiresAt) {
      throw new ContractError(409, 'preview_expired', '预览已过期，请重新预览');
    }
    if (preAt > checked.quoteValidUntil) {
      throw new ContractError(409, 'quote_stale', '双腿盘口行情已过期，请重新预览');
    }

    await checkLivePrerequisites(event, preview.mode, operation, signal);


    const createdAt = now();
    const jobId = `exj-${randomUUID().slice(0, 12)}`;
    const leg1ClientId = preview.leg1.venue === 'hyperliquid-xyz'
      ? generateHlCloid()
      : makeBinanceClientOrderId(jobId, 1, 1);
    const leg2ClientId = makeBinanceClientOrderId(jobId, 2, 1);

    const leg1: ExDivJobLeg = {
      id: `${jobId}-1`,
      jobId,
      legIndex: 1,
      venue: preview.leg1.venue,
      symbol: preview.leg1.symbol,
      side: preview.leg1.side,
      reduceOnly: preview.action === 'close',
      clientOrderId: leg1ClientId,
      remoteOrderId: null,
      requestedQty: preview.leg1.quantity,
      filledQty: '0',
      limitPrice: preview.leg1.limitPrice,
      avgPrice: null,
      feeUsd: null,
      status: 'pending',
      error: null,
      updatedAt: createdAt,
    };
    const leg2: ExDivJobLeg = {
      id: `${jobId}-2`,
      jobId,
      legIndex: 2,
      venue: preview.leg2.venue,
      symbol: preview.leg2.symbol,
      side: preview.leg2.side,
      reduceOnly: preview.action === 'close',
      clientOrderId: leg2ClientId,
      remoteOrderId: null,
      requestedQty: preview.leg2.quantity,
      filledQty: '0',
      limitPrice: preview.leg2.limitPrice,
      avgPrice: null,
      feeUsd: null,
      status: 'pending',
      error: null,
      updatedAt: createdAt,
    };

    // 远端检查后，在同一写事务内核对未决风险、账户、持仓版本及额度，并锁定原请求号。
    let releaseL205Quota: (() => void) | undefined;
    let job: ExDivJob;
    let existingPos: ExDivPosition | null;
    try {
      const txOut = store.transaction(() => {
        if (store.getTradeRequestAnySubject(requestId)) {
          throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
        }
        const current = store.getEvent(event.id);
        if (!current) throw new ContractError(404, 'event_not_found', '除息事件不存在');
        const settings = store.getSettings();
        const txAt = now();
        if (txAt >= preview.expiresAt) throw new ContractError(409, 'preview_expired', '预览已过期，请重新预览');
        if (txAt > checked.quoteValidUntil) throw new ContractError(409, 'quote_stale', '双腿盘口行情已过期，请重新预览');
        if (operation === 'open') {
          if (tradingTerms(current) !== tradingTerms(event) || current.updatedAt !== event.updatedAt) {
            throw new ContractError(409, 'event_changed', '除息事件已修改，请重新预览');
          }
          checkOpenWindow(current, now());
          if (store.listActivePositions().some(p => p.mode === preview.mode && p.eventId === event.id
            && tradingTerms(exitEvent(current, p)) !== tradingTerms(current))) {
            throw new ContractError(409, 'event_changed', '该事件与历史持仓的交易腿不一致，请先核实原持仓');
          }
          if (preview.mode === 'live' && (preview.requiresUnverifiedConfirm || current.exemptionStatus === 'unverified')
            && !confirmUnverifiedExemption) {
            throw new ContractError(400, 'unverified_exemption_required', '该标的不在当前 Binance 豁免名单中，请勾选确认后再提交实盘委托');
          }
        }
        if (operation === 'open' && settings.revision !== checked.settingsRevision) {
          throw new ContractError(409, 'settings_changed', '开仓设置已变更，请重新预览');
        }
        checkUnsettled(event, preview.mode);
        const keys = liveAccountKeys(event, preview.mode);
        if (hashPayload(keys) !== hashPayload(checked.accounts)) throw accountMismatch();
        for (const venue of Object.keys(keys) as ExDivVenue[]) {
          if (store.getAccountKey(venue) !== keys[venue]) store.saveAccountKey(venue, keys[venue]!);
        }

        const loadedPos = preview.positionId ? store.getPosition(preview.positionId) : null;
        if (operation === 'close') {
          if (!loadedPos || loadedPos.status !== 'open') {
            throw new ContractError(409, 'position_not_open', '该持仓已不在可平仓状态');
          }
          if (hashPayload(loadedPos) !== checked.positionHash) {
            throw new ContractError(409, 'position_changed', '持仓版本、交易身份或剩余数量已变更，请重新预览');
          }
          loadedPos.revision = (loadedPos.revision ?? 0) + 1;
        }
        if (autoRule) {
          const active = store.getAutoRuleByEvent(event.id);
          if (!current.enabled || !active?.enabled || active.id !== autoRule.id || active.updatedAt !== autoRule.updatedAt
            || active.mode !== preview.mode || settings.mode === 'monitor') {
            throw new ContractError(409, 'rule_changed', '自动规则已变更或停用，本次不发单');
          }
          if (operation === 'open') {
            const entry = autoEntryCheck(current, checked.autoQuote ?? null, active, settings, now(), preview.notionalLeg1Usd);
            if (entry.problem !== null) throw new ContractError(409, 'entry_changed', `暂缓开仓：${entry.problem}`);
            const waitSec = cooldownRemainingSec(event.id, preview.mode, active.sliceCooldownSeconds, now());
            if (waitSec > 0) {
              throw new ContractError(409, 'cooldown_active', `分批建仓冷却中（还剩 ${waitSec}s），本次不发单`);
            }
            preview.pricing = entry.pricing;
            const used = store.listActivePositions().filter(p => p.eventId === event.id && p.mode === preview.mode)
              .reduce((sum, p) => sum + p.notionalLeg1Usd, 0);
            if (Math.round((used + preview.notionalLeg1Usd) * 100) > Math.round(active.maxTotalNotionalUsd * 100)) {
              throw new ContractError(409, 'target_exceeded', '自动规则剩余额度不足，本次不发单');
            }
          }
        }
        // 远端查询让出过执行权，本地互斥检查与写入意图之间不得再异步等待。
        if (preview.mode === 'live' && settings.binanceSource === 'oil') checkSharedBinance(event, operation);
        if (operation === 'open' && preview.mode === 'live' && options.checkL205Quota) {
          const releaseFn = options.checkL205Quota({
            action: 'open',
            stage: 'confirm',
            moduleNotionalUsd: Math.max(preview.leg1.notionalUsd, preview.leg2.notionalUsd),
            legs: buildLiveQuotaLegs(event, preview.leg1.notionalUsd, preview.leg2.notionalUsd),
          });
          if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
        }
        const createdJob: ExDivJob = {
          id: jobId, requestId, eventId: event.id, positionId: loadedPos?.id ?? null,
          action: operation, mode: preview.mode, source: autoRule ? 'auto' : 'manual', status: 'running',
          notionalLeg1Usd: preview.notionalLeg1Usd, message: null, legs: [leg1, leg2], createdAt, updatedAt: createdAt,
          ...(operation === 'open' && checked.leg2IndexPrice !== undefined ? { openLeg2IndexPrice: checked.leg2IndexPrice } : {}),
          ...(loadedPos ? { closeStart: { leg1Qty: loadedPos.leg1Qty, leg2Qty: loadedPos.leg2Qty } } : {}),
        };
        store.upsertJob(createdJob);
        const closing = loadedPos ? { ...loadedPos, status: 'closing' as const, updatedAt: createdAt } : null;
        if (closing) store.upsertPosition(closing);
        recordAccepted(requestId, subject, operation, 'job', createdJob.id, { job: createdJob, position: closing }, pHash);
        return { job: createdJob, existingPos: loadedPos };
      });
      job = txOut.job;
      existingPos = txOut.existingPos;
    } catch (err) {
      if (releaseL205Quota) {
        try { releaseL205Quota(); } catch { /* best effort */ }
      }
      throw err;
    }

    try {
      // === Shadow 模式：零网络、按 L2 盘口与保护限价模拟滑点及部分成交（P2-6） ===
      if (preview.mode === 'shadow') {
        const t = now();
        const marketClosedTag = nyseMarketCloseInfo(t).isTradingDay ? '' : '（美股休市日模拟）';
        const sim1 = simulateShadowIocFill({
          levels: leg1.side === 'long' ? checked.leg1Quote.asks : checked.leg1Quote.bids,
          side: leg1.side,
          requestedQty: leg1.requestedQty,
          limitPrice: Number(leg1.limitPrice),
          fallbackPrice: preview.leg1.referencePrice,
          stepSize: checked.leg1Quote.stepSize,
          szDecimals: checked.leg1Quote.szDecimals,
          venue: leg1.venue,
        });
        leg1.status = sim1.status;
        leg1.filledQty = sim1.filledQty;
        leg1.avgPrice = units(sim1.filledQty) > 0n ? String(sim1.avgPrice) : null;
        leg1.updatedAt = t;

        if (units(sim1.filledQty) <= 0n) {
          leg1.error = '模拟盘 L2 保护价内深度不足，首腿未成交';
          job.status = 'failed';
          job.message = `模拟盘首腿 ${leg1.symbol} 在保护限价 ${leg1.limitPrice} 内无可用深度，未发送对冲腿${marketClosedTag}`;
          job.updatedAt = t;
          const restored = existingPos ? { ...existingPos, status: 'open' as const, updatedAt: t } : null;
          finishJob(job, restored);
          return { job, position: restored };
        }

        const sim1FillNum = Number(sim1.filledQty);
        const sim1FillPx = sim1.avgPrice;
        let simLeg2Target = leg2.requestedQty;
        if (sim1.status === 'partial') {
          const leg2Step = normalizePositiveDecimal(checked.leg2Quote.stepSize);
          if (leg2Step) {
            simLeg2Target = existingPos
              ? floorToStep(fromUnits(units(existingPos.leg2Qty) * units(sim1.filledQty) / units(existingPos.leg1Qty)), leg2Step)
              : event.path === 'A' && checked.leg1IndexPrice && checked.leg2IndexPrice
                ? floorStep((sim1FillNum * checked.leg1IndexPrice * event.leg2.notionalRatio) / checked.leg2IndexPrice, leg2Step, leg2.symbol)
                : floorStep((sim1FillNum * sim1FillPx * event.leg2.notionalRatio) / preview.leg2.referencePrice, leg2Step, leg2.symbol);
          }
        }
        leg2.requestedQty = simLeg2Target;

        const sim2 = units(simLeg2Target) > 0n
          ? simulateShadowIocFill({
              levels: leg2.side === 'long' ? checked.leg2Quote.asks : checked.leg2Quote.bids,
              side: leg2.side,
              requestedQty: simLeg2Target,
              limitPrice: Number(leg2.limitPrice),
              fallbackPrice: preview.leg2.referencePrice,
              stepSize: checked.leg2Quote.stepSize,
              szDecimals: checked.leg2Quote.szDecimals,
              venue: leg2.venue,
            })
          : { filledQty: '0', avgPrice: preview.leg2.referencePrice, status: 'canceled' as const };
        leg2.status = sim2.status;
        leg2.filledQty = sim2.filledQty;
        leg2.avgPrice = units(sim2.filledQty) > 0n ? String(sim2.avgPrice) : null;
        leg2.updatedAt = t;

        const sim2FillNum = Number(sim2.filledQty);
        const sim2FillPx = sim2.avgPrice;
        if (units(simLeg2Target) <= 0n || sim2.status !== 'filled' || !(sim2FillNum > 0)) {
          const reason = `模拟盘首腿 ${leg1.symbol} 成交 ${leg1.filledQty}@${sim1FillPx.toFixed(4)}，但对冲腿 ${leg2.symbol} 在保护限价 ${leg2.limitPrice} 内仅成交 ${leg2.filledQty}/${simLeg2Target}，已转人工核对${marketClosedTag}`;
          const pos = attentionPosition(job, event, existingPos, preview, leg1, leg2, reason, t);
          job.status = 'attention';
          job.positionId = pos.id;
          job.message = reason;
          job.updatedAt = t;
          finishJob(job, pos);
          return { job, position: pos };
        }

        job.status = 'completed';
        job.message = `模拟盘${preview.action === 'open' ? (sim1.status === 'partial' ? '双腿部分建仓' : '双腿建仓') : '双腿平仓'}完成${marketClosedTag}`;
        job.updatedAt = t;

        let position: ExDivPosition;
        if (preview.action === 'open') {
          position = {
            id: `exp-${randomUUID().slice(0, 12)}`,
            eventId: event.id,
            eventName: event.name,
            path: event.path,
            mode: 'shadow',
            shadowDividend: preview.pricing.binanceWindow && event.binanceDividendUsd !== undefined
              ? { settlement: preview.pricing.binanceWindow.settlement, usd: event.binanceDividendUsd } : undefined,
            status: 'open',
            leg1Venue: preview.leg1.venue,
            leg1Symbol: preview.leg1.symbol,
            leg1Side: preview.leg1.side,
            leg1Qty: leg1.filledQty,
            leg1EntryPrice: sim1FillPx,
            leg1ClosePrice: null,
            leg2Venue: preview.leg2.venue,
            leg2Symbol: preview.leg2.symbol,
            leg2Side: preview.leg2.side,
            leg2Qty: leg2.filledQty,
            leg2EntryPrice: sim2FillPx,
            leg2ClosePrice: null,
            notionalLeg1Usd: round2(sim1FillNum * sim1FillPx),
            initialLeg2NotionalUsd: round2(sim2FillNum * (checked.leg2IndexPrice ?? sim2FillPx)),
            mergedSlices: 1,
            estimatedPnlUsd: scaleExpectedPnlUsd(preview.pricing.expectedPnlUsd, leg1.filledQty, leg1.requestedQty),
            realizedPnlUsd: null,
            attentionReason: null,
            openedAt: t,
            closedAt: null,
            updatedAt: t,
          };
          job.positionId = position.id;
        } else {
          const p = existingPos!;
          const leg1Sign = p.leg1Side === 'long' ? 1 : -1;
          const leg2Sign = p.leg2Side === 'long' ? 1 : -1;
          const filled1Num = sim1FillNum;
          const filled2Num = sim2FillNum;
          const leg1Pnl = leg1Sign * (sim1FillPx - p.leg1EntryPrice) * filled1Num;
          const leg2Pnl = leg2Sign * (sim2FillPx - p.leg2EntryPrice) * filled2Num;
          const d = p.shadowDividend;
          const divCash = p.path === 'C' && d && p.openedAt < d.settlement && t >= d.settlement
            ? d.usd * filled2Num : 0;
          const partRealized = Math.round((leg1Pnl + leg2Pnl + divCash) * 100) / 100;
          const rem1Text = sub(p.leg1Qty, leg1.filledQty);
          const rem2Text = sub(p.leg2Qty, leg2.filledQty);
          const fullyClosed = rem1Text === '0' && rem2Text === '0';
          if (fullyClosed) {
            position = {
              ...p,
              status: 'closed',
              leg1ClosePrice: sim1FillPx,
              leg2ClosePrice: sim2FillPx,
              realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
              closedAt: t,
              updatedAt: t,
            };
          } else {
            const scaledInitLeg2 = p.initialLeg2NotionalUsd !== undefined && Number(p.leg1Qty) > 0
              ? round2(p.initialLeg2NotionalUsd * (Number(rem1Text) / Number(p.leg1Qty)))
              : p.initialLeg2NotionalUsd;
            job.message = `模拟盘双腿部分平仓（剩余 ${leg1.symbol} ${rem1Text} / ${leg2.symbol} ${rem2Text}）${marketClosedTag}`;
            position = {
              ...p,
              status: 'open',
              leg1Qty: rem1Text,
              leg2Qty: rem2Text,
              notionalLeg1Usd: round2(Number(rem1Text) * p.leg1EntryPrice),
              ...(scaledInitLeg2 !== undefined ? { initialLeg2NotionalUsd: scaledInitLeg2 } : {}),
              realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
              updatedAt: t,
            };
          }
        }
        const persistedPos = finishJob(job, position) ?? position;
        return { job, position: persistedPos };
      }

      // === Live 模式：严格先 Leg 1 → 核实成交 → 按实际成交比例发 Leg 2 ===
      // 首腿发送前被取消是干净的「未发送」；一旦发出，核单与对冲腿改用各自的时限，不再跟随调用方的信号。
      await sendLeg(leg1, job, signal, checked.leg1Quote.szDecimals, operation === 'open' ? { checked, rule: autoRule } : undefined);
      const filled1 = Number(leg1.filledQty);

      // Leg 1 确认零成交（rejected / canceled）：未形成敞口，安全失败退出
      if ((leg1.status === 'rejected' || leg1.status === 'canceled') && !(filled1 > 0)) {
        const t = now();
        job.status = 'failed';
        job.message = `首腿 ${leg1.symbol} 未成交（${leg1.error ?? leg1.status}），未发送对冲腿，无裸露敞口`;
        job.updatedAt = t;
        const position = existingPos ? { ...existingPos, status: 'open' as const, updatedAt: t } : null;
        finishJob(job, position);
        return { job, position };
      }

      // Leg 1 状态仍不确定：绝不盲目重发或对冲，转人工核对并保留 L205 锁
      if (leg1.status === 'uncertain') {
        const t = now();
        const reason = `首腿 ${leg1.symbol} 委托状态不确定（${leg1.error ?? '网络超时'}），已停止发送对冲腿并锁定合约，请核对交易所成交后在页面执行「核单」或「解除异常」`;
        const pos = attentionPosition(job, event, existingPos, preview, leg1, leg2, reason, t);
        job.status = 'attention';
        job.positionId = pos.id;
        job.message = reason;
        job.updatedAt = t;
        finishJob(job, pos);
        notify('exdiv-arb-fault', `【除息套利需人工核对】${event.name}（${preview.action === 'open' ? '开仓' : '平仓'}）：${reason}`);
        return { job, position: pos };
      }

      // Leg 1 已成交（全成或部分成交）：按实际成交比例计算 Leg 2 数量！
      const leg1FillPrice = Number(leg1.avgPrice ?? preview.leg1.referencePrice);
      // 平仓使用这次预览的合约步长，按本仓精确剩余量向下取整。事件缓存可能已被刷新。
      const { stepSize, tickSize, bid, ask, minNotional: leg2MinNotional } = checked.leg2Quote;
      const leg2Step = requirePositiveRule(stepSize, leg2.symbol, 'stepSize');
      const adjustedLeg2Qty = existingPos
        ? floorToStep(fromUnits(units(existingPos.leg2Qty) * units(leg1.filledQty) / units(existingPos.leg1Qty)), leg2Step)
        : event.path === 'A' && checked.leg1IndexPrice && checked.leg2IndexPrice
          ? floorStep((filled1 * checked.leg1IndexPrice * event.leg2.notionalRatio) / checked.leg2IndexPrice, leg2Step, leg2.symbol)
          : floorStep((filled1 * leg1FillPrice * event.leg2.notionalRatio) / preview.leg2.referencePrice, leg2Step, leg2.symbol);

      if (!(Number(adjustedLeg2Qty) > 0)) {
        const t = now();
        const reason = `首腿 ${leg1.symbol} 已成交 ${leg1.filledQty}，但按比例换算对冲腿 ${leg2.symbol} 数量低于最小步长，已转人工处理`;
        const pos = attentionPosition(job, event, existingPos, preview, leg1, leg2, reason, t);
        job.status = 'attention';
        job.positionId = pos.id;
        job.message = reason;
        job.updatedAt = t;
        finishJob(job, pos);
        notify('exdiv-arb-fault', `【除息套利对冲数量过小】${event.name}：${reason}`);
        return { job, position: pos };
      }

      leg2.requestedQty = adjustedLeg2Qty;
      let activeLeg2: ExDivJobLeg = leg2;
      const settings = store.getSettings();
      // 对冲腿的时限从首腿确认成交后起算，首腿下单与核单再慢也不占用它。
      const hedgeSignal = AbortSignal.timeout(settleTimeoutMs);

      for (let attempt = 1; attempt <= LEG2_MAX_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          // 仅对明确 rejected、带 remoteOrderId 的零成交 IOC canceled，或已确认部分成交的剩余量发补单；保留上一笔 attempt 原记录不覆盖（BP0-3/L084/L095/#43 P1-5）
          const sumBefore = summarizeLeg2(job.legs);
          const remainingRaw = cmp(adjustedLeg2Qty, sumBefore.totalFilledQty) > 0
            ? sub(adjustedLeg2Qty, sumBefore.totalFilledQty)
            : '0';
          const remainingQty = floorToStep(remainingRaw, leg2Step);
          if (units(remainingQty) <= 0n) break;
          let retryBid = bid;
          let retryAsk = ask;
          try {
            if (feed.fetchBinanceQuote) {
              const latestQ = await feed.fetchBinanceQuote(leg2.symbol, hedgeSignal);
              if (latestQ.bid > 0 && latestQ.ask >= latestQ.bid) {
                retryBid = latestQ.bid;
                retryAsk = latestQ.ask;
              }
            }
          } catch { /* 行情刷新失败时沿用预览盘口加宽保护价 */ }
          const widened = protectivePrice(
            retryBid,
            retryAsk,
            leg2.side,
            Math.min(300, Math.max(settings.maxSlippageBp, settings.maxSlippageBp * 1.5)),
          );
          const retryLimitPrice = roundTick(widened, tickSize, leg2.side, leg2.symbol);
          const refRetry = leg2.side === 'long' ? retryAsk : retryBid;
          const retryMinNotionalPx = leg2.side === 'short' ? Math.min(refRetry, Number(retryLimitPrice)) : refRetry;
          if (!leg2.reduceOnly && (belowMinQty(remainingQty, checked.leg2Quote.minQty)
            || (leg2MinNotional && Number(remainingQty) * retryMinNotionalPx < leg2MinNotional))) {
            break;
          }
          const retryLeg: ExDivJobLeg = {
            ...leg2,
            id: `${jobId}-2-a${attempt}`,
            clientOrderId: makeBinanceClientOrderId(jobId, 2, attempt),
            remoteOrderId: null,
            requestedQty: remainingQty,
            filledQty: '0',
            avgPrice: null,
            limitPrice: retryLimitPrice,
            status: 'pending',
            error: null,
            updatedAt: now(),
          };
          job.legs.push(retryLeg);
          store.upsertJobLeg(retryLeg);
          activeLeg2 = retryLeg;
        }

        await sendLeg(activeLeg2, job, hedgeSignal, checked.leg2Quote.szDecimals);
        const sumAfter = summarizeLeg2(job.legs);
        if (sumAfter.fullyFilled) break;
        const canZeroRetry = activeLeg2.status === 'rejected'
          || (activeLeg2.status === 'canceled' && activeLeg2.remoteOrderId !== null && Number(activeLeg2.filledQty) === 0);
        const canPartialFollowUp = activeLeg2.status === 'partial'
          && cmp(adjustedLeg2Qty, sumAfter.totalFilledQty) > 0;
        if (!canZeroRetry && !canPartialFollowUp) {
          break;
        }
      }

      const leg2Summary = summarizeLeg2(job.legs);
      const totalLeg2FilledText = leg2Summary.totalFilledQty;
      const filled2 = Number(totalLeg2FilledText);
      const t = now();

      // 检查 Leg 2 是否完整对冲（含多次部分成交合计达标）
      if (!leg2Summary.fullyFilled || !(filled2 > 0) || leg1.status === 'partial') {
        const partialOk = filled2 > 0 && leg2Summary.fullyFilled && leg1.status === 'partial';
        if (!partialOk) {
          const reason = `首腿 ${leg1.symbol} 已成交 ${leg1.filledQty}（均价 ${leg1.avgPrice ?? preview.leg1.referencePrice}），但对冲腿 ${activeLeg2.symbol} 状态为 ${activeLeg2.status}（累计成交 ${totalLeg2FilledText}/${adjustedLeg2Qty}，${activeLeg2.error ?? '需核对'}），已转人工并保持合约锁定`;
          const pos = attentionPosition(job, event, existingPos, preview, leg1, activeLeg2, reason, t);
          job.status = 'attention';
          job.positionId = pos.id;
          job.message = reason;
          job.updatedAt = t;
          finishJob(job, pos);
          notify('exdiv-arb-fault', `【除息套利对冲异常需人工介入】${event.name}：${reason}`);
          return { job, position: pos };
        }
      }

      // 两腿均按比例成交完成
      const leg2FillPrice = leg2Summary.avgPrice ?? Number(activeLeg2.avgPrice ?? preview.leg2.referencePrice);
      let position: ExDivPosition;
      let completionLabel = preview.action === 'open' ? '双腿建仓完成' : '双腿平仓完成';
      if (preview.action === 'open') {
        position = {
          id: `exp-${randomUUID().slice(0, 12)}`,
          eventId: event.id,
          eventName: event.name,
          path: event.path,
          mode: 'live',
          status: 'open',
          leg1Venue: leg1.venue,
          leg1Symbol: leg1.symbol,
          leg1Side: leg1.side,
          leg1Qty: leg1.filledQty,
          leg1EntryPrice: leg1FillPrice,
          leg1ClosePrice: null,
          leg2Venue: activeLeg2.venue,
          leg2Symbol: activeLeg2.symbol,
          leg2Side: activeLeg2.side,
          leg2Qty: totalLeg2FilledText,
          leg2EntryPrice: leg2FillPrice,
          leg2ClosePrice: null,
          notionalLeg1Usd: Math.round(filled1 * leg1FillPrice * 100) / 100,
          initialLeg2NotionalUsd: round2(filled2 * (checked.leg2IndexPrice ?? leg2FillPrice)),
          mergedSlices: 1,
          estimatedPnlUsd: scaleExpectedPnlUsd(preview.pricing.expectedPnlUsd, leg1.filledQty, leg1.requestedQty),
          realizedPnlUsd: null,
          attentionReason: null,
          openedAt: t,
          closedAt: null,
          updatedAt: t,
        };
        job.positionId = position.id;
      } else {
        const p = existingPos!;
        const leg1Sign = p.leg1Side === 'long' ? 1 : -1;
        const leg2Sign = p.leg2Side === 'long' ? 1 : -1;
        const partRealized = Math.round((
          leg1Sign * (leg1FillPrice - p.leg1EntryPrice) * filled1
          + leg2Sign * (leg2FillPrice - p.leg2EntryPrice) * filled2
        ) * 100) / 100;
        const rem1Text = sub(p.leg1Qty, leg1.filledQty);
        const rem2Text = sub(p.leg2Qty, totalLeg2FilledText);
        const leg1Zero = rem1Text === '0';
        const leg2Zero = rem2Text === '0';
        const fullyClosed = leg1Zero && leg2Zero;
        if (fullyClosed) {
          position = {
            ...p,
            status: 'closed',
            leg1ClosePrice: leg1FillPrice,
            leg2ClosePrice: leg2FillPrice,
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
            closedAt: t,
            updatedAt: t,
          };
        } else if (leg1Zero !== leg2Zero) {
          // 单腿已清零而另一腿残留零头（避免回落 open 后因 previewClose 拒零而死锁），转人工核对并保留 L205 锁
          const reason = `部分平仓后单腿已清零而另一腿仍有残余敞口（剩余 ${leg1.symbol} ${rem1Text} / ${activeLeg2.symbol} ${rem2Text}），已转人工核对并保持 L205 锁定`;
          position = {
            ...p,
            status: 'attention',
            leg1Qty: rem1Text,
            leg2Qty: rem2Text,
            notionalLeg1Usd: Math.round(Number(rem1Text) * p.leg1EntryPrice * 100) / 100,
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
            attentionReason: reason,
            updatedAt: t,
          };
          job.status = 'attention';
          job.message = reason;
          job.updatedAt = t;
          finishJob(job, position);
          notify('exdiv-arb-fault', `【除息套利平仓残余敞口需人工核对】${event.name}：${reason}`);
          return { job, position };
        } else {
          // BP0-5: 双腿均有剩余时严禁标 closed 或释放 L205 锁；扣减剩余数量保持 open 等待继续平仓
          completionLabel = `双腿部分平仓（剩余 ${leg1.symbol} ${rem1Text} / ${activeLeg2.symbol} ${rem2Text}，保持持仓与 L205 锁）`;
          const scaledInitLeg2 = p.initialLeg2NotionalUsd !== undefined && Number(p.leg1Qty) > 0
            ? round2(p.initialLeg2NotionalUsd * (Number(rem1Text) / Number(p.leg1Qty)))
            : p.initialLeg2NotionalUsd;
          position = {
            ...p,
            status: 'open',
            leg1Qty: rem1Text,
            leg2Qty: rem2Text,
            notionalLeg1Usd: Math.round(Number(rem1Text) * p.leg1EntryPrice * 100) / 100,
            ...(scaledInitLeg2 !== undefined ? { initialLeg2NotionalUsd: scaledInitLeg2 } : {}),
            realizedPnlUsd: Math.round(((p.realizedPnlUsd ?? 0) + partRealized) * 100) / 100,
            updatedAt: t,
          };
        }
      }
      job.status = 'completed';
      job.message = `实盘${completionLabel}：${leg1.symbol} ${leg1.filledQty}@${leg1FillPrice}，${activeLeg2.symbol} ${totalLeg2FilledText}@${leg2FillPrice}`;
      job.updatedAt = t;
      const persistedPos = finishJob(job, position) ?? position;
      notify('exdiv-arb-progress', `【除息套利${preview.action === 'open' ? '建仓' : '平仓'}完成】${event.name}：${job.message}`);
      return { job, position: persistedPos };
    } catch (err) {
      interrupted.set(job.id, job);
      try {
        recoverInFlight(false);
      } catch (recoveryError) {
        // 持续故障时不重发。已提交的 running 意图保持占用，下一轮用原号和已知回报再收敛。
        log(`除息套利任务 ${job.id} 暂未恢复：${sanitizeErrorText(recoveryError)}`);
      }
      throw err;
    } finally {
      if (releaseL205Quota) {
        try { releaseL205Quota(); } catch { /* best effort */ }
      }
    }
  }

  function scaleExpectedPnlUsd(expectedPnlUsd: number | null, filledQtyText: string, requestedQtyText: string): number | null {
    if (expectedPnlUsd === null || !Number.isFinite(expectedPnlUsd)) return null;
    if (cmp(filledQtyText, requestedQtyText) >= 0) return expectedPnlUsd;
    const req = Number(requestedQtyText);
    const fill = Number(filledQtyText);
    if (!(req > 0) || !(fill > 0)) return 0;
    return round2(expectedPnlUsd * (fill / req));
  }

  function attentionPosition(
    job: ExDivJob,
    event: ExDivEvent,
    existingPos: ExDivPosition | null,
    preview: ExDivPreview,
    leg1: ExDivJobLeg,
    leg2: ExDivJobLeg,
    reason: string,
    t: number,
  ): ExDivPosition {
    if (existingPos) {
      return { ...existingPos, ...remainingAfterClose(job, leg1, leg2), status: 'attention', attentionReason: reason, updatedAt: t };
    }
    const leg2Sum = summarizeLeg2(job.legs);
    const leg1EntryPrice = Number(leg1.avgPrice ?? preview.leg1.referencePrice);
    const confirmedFill1 = Number(leg1.filledQty);
    const actualNotionalLeg1 = confirmedFill1 > 0 && Number.isFinite(leg1EntryPrice) && leg1EntryPrice > 0
      ? round2(confirmedFill1 * leg1EntryPrice)
      : preview.notionalLeg1Usd;
    const scaledPnl = confirmedFill1 > 0
      ? scaleExpectedPnlUsd(preview.pricing.expectedPnlUsd, leg1.filledQty, leg1.requestedQty)
      : preview.pricing.expectedPnlUsd;
    return {
      id: `exp-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      eventName: event.name,
      path: event.path,
      mode: preview.mode,
      status: 'attention',
      leg1Venue: leg1.venue,
      leg1Symbol: leg1.symbol,
      leg1Side: leg1.side,
      leg1Qty: leg1.filledQty,
      leg1EntryPrice,
      leg1ClosePrice: null,
      leg2Venue: leg2.venue,
      leg2Symbol: leg2.symbol,
      leg2Side: leg2.side,
      leg2Qty: leg2Sum.totalFilledQty,
      leg2EntryPrice: leg2Sum.avgPrice ?? Number(leg2.avgPrice ?? preview.leg2.referencePrice),
      leg2ClosePrice: null,
      notionalLeg1Usd: actualNotionalLeg1,
      estimatedPnlUsd: scaledPnl,
      realizedPnlUsd: null,
      attentionReason: reason,
      openedAt: t,
      closedAt: null,
      updatedAt: t,
    };
  }

  async function queryLegStatus(leg: ExDivJobLeg, sinceMs: number, signal: AbortSignal): Promise<LegFillOutcome> {
    if (leg.venue === 'binance') {
      const resolved = resolveBn();
      if (!resolved) return { status: 'uncertain', filledQty: leg.filledQty, avgPrice: leg.avgPrice, remoteOrderId: leg.remoteOrderId, error: 'Binance 凭据不可用' };
      if (resolved.key !== store.getAccountKey('binance')) throw accountMismatch();
      return await binance.queryOrder({
        binding: resolved.binding,
        credentials: resolved.credentials,
        symbol: leg.symbol,
        side: leg.side,
        quantity: leg.requestedQty,
        limitPrice: leg.limitPrice,
        reduceOnly: leg.reduceOnly,
        clientOrderId: leg.clientOrderId,
        remoteOrderId: leg.remoteOrderId,
        signal,
      });
    }
    // /info 查单无需签名，授权过期期间仍允许核对在途或异常委托（#43 P1-4）
    const hlKey = resolveXyzForRead();
    if (!hlKey) return { status: 'uncertain', filledQty: leg.filledQty, avgPrice: leg.avgPrice, remoteOrderId: leg.remoteOrderId, error: 'Hyperliquid 凭据不可用' };
    if (hlKey.key !== store.getAccountKey('hyperliquid-xyz')) throw accountMismatch();
    const res = await hlClient.reconcileOrder({
      key: hlKey.credentials,
      coin: leg.symbol,
      cloid: leg.clientOrderId,
      sinceMs,
      requestedQty: leg.requestedQty,
      signal,
    });
    return {
      status: res.outcome,
      filledQty: res.filledQty,
      avgPrice: res.avgPrice,
      remoteOrderId: res.remoteOrderId,
      ...(res.notFound ? { notFound: true } : {}),
      error: res.error,
    };
  }

  type RemotePositionCheckResult =
    | { ok: true; check: KoruPositionCheck; remoteLeg1QtyText: string; remoteLeg2QtyText: string; snapshot: AccountSnapshot }
    | { ok: false; kind: 'read_failed' | 'mismatch'; check: KoruPositionCheck; reason: string };

  async function resolveBinanceStepSize(symbol: string, signal: AbortSignal): Promise<string | null> {
    const cached = feed.getCachedBinanceQuote?.(symbol);
    const fromCache = normalizePositiveDecimal(cached?.stepSize);
    if (fromCache) return fromCache;
    try {
      const rule = await feed.resolveBinanceRule(symbol, signal);
      return normalizePositiveDecimal(rule?.stepSize);
    } catch {
      return null;
    }
  }

  async function checkBinanceRemotePosition(params: {
    pos: ExDivPosition;
    tolPct: number;
    leg1StepSize: string | null;
    leg2StepSize: string | null;
    strictHalfStep?: boolean;
    signal: AbortSignal;
  }): Promise<RemotePositionCheckResult> {
    const { pos, tolPct, leg1StepSize, leg2StepSize, strictHalfStep, signal } = params;
    const local1 = Number(pos.leg1Qty);
    const local2 = Number(pos.leg2Qty);
    if (!(Number.isFinite(local1) && local1 > 0 && Number.isFinite(local2) && local2 > 0)) {
      const reason = `本地持仓双腿数量无效（${pos.leg1Symbol}=${pos.leg1Qty}，${pos.leg2Symbol}=${pos.leg2Qty}），拒绝按全账户实仓匹配`;
      return {
        ok: false,
        kind: 'mismatch',
        reason,
        check: {
          checkedAt: now(), ok: false,
          localKoruShortQty: Number.isFinite(local1) ? local1 : 0,
          remoteKoruShortQty: 0,
          localEwyLongQty: Number.isFinite(local2) ? local2 : 0,
          remoteEwyLongQty: 0,
          availableMarginUsd: null,
          reason,
        },
      };
    }
    if (strictHalfStep && (!normalizePositiveDecimal(leg1StepSize) || !normalizePositiveDecimal(leg2StepSize))) {
      const reason = `缺少有效的交易所数量步长规则（${pos.leg1Symbol}/${pos.leg2Symbol}），按 fail-closed 拒绝查无收敛`;
      return {
        ok: false,
        kind: 'read_failed',
        reason,
        check: {
          checkedAt: now(), ok: false, localKoruShortQty: local1, remoteKoruShortQty: 0,
          localEwyLongQty: local2, remoteEwyLongQty: 0, availableMarginUsd: null, reason,
        },
      };
    }
    const resolved = resolveBn();
    if (!resolved) {
      const reason = 'Binance 账户凭据不可用，无法执行发单前实仓核对';
      return {
        ok: false,
        kind: 'read_failed',
        reason,
        check: {
          checkedAt: now(), ok: false, localKoruShortQty: local1, remoteKoruShortQty: 0,
          localEwyLongQty: local2, remoteEwyLongQty: 0, availableMarginUsd: null, reason,
        },
      };
    }
    const storedKey = store.getAccountKey('binance');
    if (storedKey !== null && resolved.key !== storedKey) {
      throw accountMismatch();
    }
    if (!binance.readAccountSnapshot) {
      const reason = 'Binance 实仓快照查询适配未就绪，按 fail-closed 停止调仓';
      return {
        ok: false,
        kind: 'read_failed',
        reason,
        check: {
          checkedAt: now(), ok: false, localKoruShortQty: local1, remoteKoruShortQty: 0,
          localEwyLongQty: local2, remoteEwyLongQty: 0, availableMarginUsd: null, reason,
        },
      };
    }
    let snapshot: AccountSnapshot;
    try {
      snapshot = await binance.readAccountSnapshot({
        binding: resolved.binding,
        credentials: resolved.credentials,
        symbols: [pos.leg1Symbol, pos.leg2Symbol],
        signal,
      });
    } catch (err) {
      const reason = `读取币安实仓失败：${sanitizeErrorText(err)}`;
      return {
        ok: false,
        kind: 'read_failed',
        reason,
        check: {
          checkedAt: now(), ok: false, localKoruShortQty: local1, remoteKoruShortQty: 0,
          localEwyLongQty: local2, remoteEwyLongQty: 0, availableMarginUsd: null, reason,
        },
      };
    }

    const remoteLeg1QtyText = positionOf(snapshot, pos.leg1Symbol, pos.leg1Side);
    const remoteLeg1RevText = positionOf(snapshot, pos.leg1Symbol, oppositeSide(pos.leg1Side));
    const remoteLeg2QtyText = positionOf(snapshot, pos.leg2Symbol, pos.leg2Side);
    const remoteLeg2RevText = positionOf(snapshot, pos.leg2Symbol, oppositeSide(pos.leg2Side));
    const remote1 = Number(remoteLeg1QtyText);
    const remote2 = Number(remoteLeg2QtyText);
    const checkedAt = now();

    const problems: string[] = [];
    const activeOrders = snapshot.openOrders.filter(o => o.symbol === pos.leg1Symbol || o.symbol === pos.leg2Symbol);
    if (activeOrders.length > 0) {
      problems.push(`远端存在 ${activeOrders.length} 笔活动挂单（${[...new Set(activeOrders.map(o => o.symbol))].join('/')}）`);
    }
    if (units(remoteLeg1RevText) > 0n) {
      problems.push(`${pos.leg1Symbol} 存在反向持仓 ${remoteLeg1RevText}`);
    }
    if (units(remoteLeg2RevText) > 0n) {
      problems.push(`${pos.leg2Symbol} 存在反向持仓 ${remoteLeg2RevText}`);
    }
    if (strictHalfStep) {
      if (!matchesStrictHalfStep(pos.leg1Qty, remoteLeg1QtyText, leg1StepSize)) {
        problems.push(`${pos.leg1Symbol} 本地 ${pos.leg1Qty} vs 币安实仓 ${remoteLeg1QtyText} 超出严格半步长容差`);
      }
      if (!matchesStrictHalfStep(pos.leg2Qty, remoteLeg2QtyText, leg2StepSize)) {
        problems.push(`${pos.leg2Symbol} 本地 ${pos.leg2Qty} vs 币安实仓 ${remoteLeg2QtyText} 超出严格半步长容差`);
      }
    } else {
      const step1 = Number(leg1StepSize ?? '0.01') || 0.01;
      const step2 = Number(leg2StepSize ?? '0.01') || 0.01;
      const tol1 = Math.max(local1 * (tolPct / 100), 2 * step1);
      const tol2 = Math.max(local2 * (tolPct / 100), 2 * step2);
      if (!(remote1 > 0) || Math.abs(remote1 - local1) > tol1 + 1e-12) {
        problems.push(`${pos.leg1Symbol} 本地 ${pos.leg1Qty} vs 币安实仓 ${remoteLeg1QtyText} 超出容差 ${tolPct}%`);
      }
      if (!(remote2 > 0) || Math.abs(remote2 - local2) > tol2 + 1e-12) {
        problems.push(`${pos.leg2Symbol} 本地 ${pos.leg2Qty} vs 币安实仓 ${remoteLeg2QtyText} 超出容差 ${tolPct}%`);
      }
    }

    if (problems.length > 0) {
      const reason = `发单前币安实仓交叉核对异常：${problems.join('；')}`;
      return {
        ok: false,
        kind: 'mismatch',
        reason,
        check: {
          checkedAt, ok: false, localKoruShortQty: local1, remoteKoruShortQty: remote1,
          localEwyLongQty: local2, remoteEwyLongQty: remote2, availableMarginUsd: null, reason,
        },
      };
    }

    return {
      ok: true,
      remoteLeg1QtyText,
      remoteLeg2QtyText,
      snapshot,
      check: {
        checkedAt, ok: true, localKoruShortQty: local1, remoteKoruShortQty: remote1,
        localEwyLongQty: local2, remoteEwyLongQty: remote2, availableMarginUsd: null, reason: null,
      },
    };
  }

  function markMismatchAttention(
    pos: ExDivPosition,
    expectedPositionHash: string,
    check: KoruPositionCheck,
    reason: string,
    t: number,
  ): { position: ExDivPosition; marked: boolean } {
    let updatedPos = pos;
    let marked = false;
    store.transaction(() => {
      const latest = store.getPosition(pos.id);
      if (!latest || latest.status !== 'open' || hashPayload(latest) !== expectedPositionHash) {
        if (latest) updatedPos = latest;
        return;
      }
      // 并发期间若已有重叠在途实盘任务或其他共享币安合约实盘仓位，视为陈旧快照，静默放弃绝不误标 attention
      if (checkExclusiveBinancePosition(latest, undefined, 'close')
        || store.listInFlightJobs().some(j => j.mode === 'live' && j.positionId === latest.id)) {
        updatedPos = latest;
        return;
      }
      updatedPos = {
        ...latest,
        revision: (latest.revision ?? 0) + 1,
        status: 'attention',
        attentionReason: reason,
        updatedAt: t,
      };
      store.upsertPosition(updatedPos);
      const prevState = store.getKoruRebalanceState();
      store.saveKoruRebalanceState({
        ...prevState,
        lastAutoOutcome: 'blocked_mismatch',
        lastAutoAt: t,
        lastAutoMessage: reason,
        lastPositionCheck: check,
      });
      marked = true;
    });
    if (marked) {
      notify('exdiv-arb-fault', `【KORU/EWY 调仓实仓核对异常，已零发单停机并锁定】${reason}；请在核清币安持仓/挂单后执行「核单」或「按币安实仓同步并恢复」。`);
    }
    return { position: updatedPos, marked };
  }

  function resolveKoruPositionEvent(pos: ExDivPosition): ExDivEvent {
    const stored = store.getEvent(pos.eventId) ?? store.getEvent(KORU_EVENT_ID);
    if (stored) return exitEvent(stored, pos);
    const t = now();
    return {
      id: pos.eventId,
      path: 'A',
      name: pos.eventName,
      issuer: 'Direxion',
      exDate: KORU_EX_DATE,
      cutoffUtcMs: computeNyCutoffUtcMs(KORU_EX_DATE),
      leg1: { venue: 'binance', symbol: 'KORUUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
      leg2: { venue: 'binance', symbol: 'EWYUSDT', openSide: 'long', dividendUsd: 0, notionalRatio: 3 },
      exemptionStatus: 'verified',
      notes: '',
      builtin: true,
      enabled: true,
      createdAt: pos.openedAt,
      updatedAt: t,
    };
  }

  function findSingleLiveKoruPosition(requestedId?: string, action: 'open' | 'close' = 'open'): {
    pos: ExDivPosition;
    multiError: boolean;
    conflict: ExclusiveBinanceConflict | null;
  } | null {
    const liveOpen = store.listActivePositions().filter(isKoruEwyLiveOpen);
    if (liveOpen.length > 1) {
      return { pos: liveOpen[0]!, multiError: true, conflict: null };
    }
    if (requestedId) {
      const target = store.getPosition(requestedId);
      if (!target) throw new ContractError(404, 'position_not_found', '找不到对应持仓');
      if (!isKoruEwyLiveOpen(target)) {
        throw new ContractError(409, 'invalid_rebalance_position', '仅支持处于 open 状态的实盘 KORUUSDT 空 / EWYUSDT 多组合仓位发起单腿调仓');
      }
      return { pos: target, multiError: false, conflict: checkExclusiveBinancePosition(target, undefined, action) };
    }
    if (liveOpen.length === 0) return null;
    const only = liveOpen[0]!;
    return { pos: only, multiError: false, conflict: checkExclusiveBinancePosition(only, undefined, action) };
  }

  async function readAvailableMarginForAdd(signal: AbortSignal): Promise<number | null> {
    const resolved = resolveBn();
    if (!resolved || !binance.readAccountBalance) return null;
    try {
      const bal = await binance.readAccountBalance({
        binding: resolved.binding,
        credentials: resolved.credentials,
        signal,
      });
      return parseAvailableMarginUsd(bal);
    } catch {
      return null;
    }
  }

  function fundingPauseReason(cost: number | null, threshold: number): string | null {
    if (threshold <= 0) return null;
    if (cost === null || !Number.isFinite(cost)) return '资金费周期或费率缺失、无效或过期，无法核实日化合成资金费成本';
    return cost >= threshold ? `日化合成资金费成本 ${cost.toFixed(1)} bp 达到暂停加多阈值 ${threshold} bp` : null;
  }

  async function runRebalanceSlices(params: {
    source: 'auto' | 'manual';
    pos: ExDivPosition;
    event: ExDivEvent;
    nyDate: string;
    side: ExDivSide;
    reduceOnly: boolean;
    targetDeltaQty: string;
    cappedAtUsd: number | null;
    koruIndexPrice: number;
    ewyIndexPrice: number;
    initialEwyQuote: ExDivLegQuote;
    initialKoruQuote?: ExDivLegQuote;
    quoteValidUntil: number;
    previewExpiresAt?: number;
    positionCheck: KoruPositionCheck;
    requestId: string;
    subject: string;
    payloadHash: string | null;
    expectedAccounts: Partial<Record<ExDivVenue, string>>;
    expectedPositionHash: string;
    expectedSettingsRevision: number;
    expectedConfigRevision: number;
    signal: AbortSignal;
  }): Promise<{ job: ExDivJob; position: ExDivPosition; outcome: KoruRebalanceOutcome }> {
    const {
      source, pos, event, nyDate, side, reduceOnly, targetDeltaQty, cappedAtUsd,
      koruIndexPrice, ewyIndexPrice, initialEwyQuote, quoteValidUntil, previewExpiresAt, positionCheck,
      requestId, subject, payloadHash, expectedAccounts, expectedPositionHash,
      expectedSettingsRevision, expectedConfigRevision, signal,
    } = params;

    const jobId = `exj-${randomUUID().slice(0, 12)}`;

    // 同步准入事务（全部远端核对完成之后执行，L205/L229）
    let releaseL205Quota: (() => void) | undefined;
    let job: ExDivJob;
    let acceptedPos: ExDivPosition;
    let config: KoruRebalanceConfig;
    let settings: ExDivSettings;
    try {
      const txOut = store.transaction(() => {
        if (store.getTradeRequestAnySubject(requestId)) {
          throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
        }
        const createdAt = now();
        if (previewExpiresAt !== undefined && createdAt >= previewExpiresAt) {
          throw new ContractError(409, 'preview_expired', '调仓预览已过期，请重新预览');
        }
        if (createdAt > quoteValidUntil) {
          throw new ContractError(409, 'quote_stale', '双腿盘口行情已过期，请重新预览');
        }
        const curSettings = store.getSettings();
        const curConfig = store.getKoruRebalanceConfig();
        if (curSettings.mode !== 'live') {
          throw new ContractError(409, 'mode_not_live', '当前模块运行模式不是「实盘」');
        }
        if (source === 'auto' && !curConfig.enabled) {
          throw new ContractError(409, 'auto_disabled', 'KORU 自动调仓开关已关闭');
        }
        if (curSettings.revision !== expectedSettingsRevision) {
          throw new ContractError(409, 'settings_changed', '除息套利设置已变更，请重新预览');
        }
        if (curConfig.revision !== expectedConfigRevision) {
          throw new ContractError(409, 'config_changed', 'KORU 调仓配置已变更，请重新预览');
        }
        const liveOpen = store.listActivePositions().filter(isKoruEwyLiveOpen);
        if (liveOpen.length > 1) {
          throw new ContractError(409, 'multiple_open_positions', '存在多条活跃实盘 KORU/EWY 仓位，拒绝单腿调仓，请先平仓归并');
        }
        const latestPos = store.getPosition(pos.id);
        if (!latestPos || !isKoruEwyLiveOpen(latestPos)) {
          throw new ContractError(409, 'position_not_open', '该持仓已不在可调仓的 open 状态');
        }
        if (hashPayload(latestPos) !== expectedPositionHash) {
          throw new ContractError(409, 'position_changed', '持仓版本或数量已变更，请重新预览');
        }
        const l205Action: 'open' | 'close' = reduceOnly ? 'close' : 'open';
        const exclusiveConflict = checkExclusiveBinancePosition(latestPos, undefined, l205Action);
        if (exclusiveConflict) {
          throw new ContractError(
            409,
            exclusiveConflict.code === 'external_conflict' ? 'external_conflict' : 'multiple_open_positions',
            exclusiveConflict.reason,
          );
        }
        checkUnsettled(event, 'live');
        const keys = liveAccountKeys(event, 'live');
        if (hashPayload(keys) !== hashPayload(expectedAccounts)) throw accountMismatch();
        for (const venue of Object.keys(keys) as ExDivVenue[]) {
          if (store.getAccountKey(venue) !== keys[venue]) store.saveAccountKey(venue, keys[venue]!);
        }
        if (curSettings.binanceSource === 'oil') checkSharedBinance(event, l205Action);
        if (!reduceOnly && options.checkL205Quota) {
          const bn = resolveBn();
          const bnAcc = bn ? accountKey(bn.binding) : '*';
          const quotaNotionalUsd = round2(Math.max(
            Number(targetDeltaQty) * ewyIndexPrice,
            Number(targetDeltaQty) * initialEwyQuote.ask,
          ));
          const releaseFn = options.checkL205Quota({
            action: 'open',
            stage: 'confirm',
            moduleNotionalUsd: quotaNotionalUsd,
            legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'EWYUSDT', notionalUsd: quotaNotionalUsd }],
          });
          if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
        }

        const bumpedPos: ExDivPosition = {
          ...latestPos,
          revision: (latestPos.revision ?? 0) + 1,
          updatedAt: createdAt,
        };
        const rebalanceStart: RebalanceStart = {
          positionId: bumpedPos.id,
          side,
          ewyQtyBefore: bumpedPos.leg2Qty,
          ewyEntryPriceBefore: bumpedPos.leg2EntryPrice,
          realizedPnlBefore: bumpedPos.realizedPnlUsd ?? 0,
          targetDeltaQty,
          nyDate,
          cappedAtUsd,
        };
        const newJob: ExDivJob = {
          id: jobId,
          requestId,
          eventId: event.id,
          positionId: bumpedPos.id,
          action: 'rebalance',
          mode: 'live',
          source,
          status: 'running',
          notionalLeg1Usd: bumpedPos.notionalLeg1Usd,
          message: null,
          rebalanceStart,
          legs: [],
          createdAt,
          updatedAt: createdAt,
        };
        store.upsertPosition(bumpedPos);
        store.upsertJob(newJob);
        const prevState = store.getKoruRebalanceState();
        store.saveKoruRebalanceState({ ...prevState, lastPositionCheck: positionCheck });
        recordAccepted(requestId, subject, 'rebalance', 'job', newJob.id, { job: newJob, position: bumpedPos }, payloadHash);
        return { job: newJob, acceptedPos: bumpedPos, config: curConfig, settings: curSettings };
      });
      job = txOut.job;
      acceptedPos = txOut.acceptedPos;
      config = txOut.config;
      settings = txOut.settings;
    } catch (err) {
      if (releaseL205Quota) {
        try { releaseL205Quota(); } catch { /* best effort */ }
      }
      throw err;
    }

    const rebalanceStart = job.rebalanceStart!;
    const guardFunding = source === 'auto' && !reduceOnly && config.pauseAddAboveDailyFundingBp > 0;
    let currentKoruQuote = params.initialKoruQuote ?? null;
    let currentEwyQuote = initialEwyQuote;
    const rebalanceSliceBlockReason = (slice: number, sliceQuoteValidUntil: number | null): string | null => {
      if (signal.aborted) return '收到停机或取消信号，停止后续拆单';
      const curSettings = store.getSettings();
      const curConfig = store.getKoruRebalanceConfig();
      if (curSettings.mode !== 'live') {
        return `模块已切出实盘模式（当前 ${curSettings.mode}），停止后续拆单`;
      }
      if (source === 'auto' && !curConfig.enabled) {
        return 'KORU 自动调仓开关已关闭，停止后续拆单';
      }
      if (!reduceOnly && (curSettings.revision !== expectedSettingsRevision || curConfig.revision !== expectedConfigRevision)) {
        return '调仓期间设置或自动调仓配置版本已变更，停止后续加多拆单';
      }
      const at = now();
      if (slice === 1 && previewExpiresAt !== undefined && at >= previewExpiresAt) {
        return '调仓预览已过期，停止发单';
      }
      if (sliceQuoteValidUntil === null) return null; // 刷新前只查运行状态和授权
      if (!(at <= sliceQuoteValidUntil)) {
        return `第 ${slice} 笔 EWYUSDT 盘口行情已过期，停止后续拆单`;
      }
      if (guardFunding) {
        const funding = koruFundingMetrics(currentKoruQuote, currentEwyQuote, at);
        const reason = fundingPauseReason(funding.dailySyntheticFundingCostBp, config.pauseAddAboveDailyFundingBp);
        if (reason) return `第 ${slice} 笔${reason}，停止后续加多拆单`;
      }
      return null;
    };

    try {
      let filledSoFar = '0';
      let stoppedReason: string | null = null;
      let marginStopped = false;
      let latestAvailMargin: number | null = positionCheck.availableMarginUsd;

      for (let slice = 1; slice <= config.maxSlicesPerRound; slice++) {
        const remainingQty = cmp(targetDeltaQty, filledSoFar) > 0 ? sub(targetDeltaQty, filledSoFar) : '0';
        if (units(remainingQty) <= 0n) break;

        let sliceQuoteValidUntil = quoteValidUntil;
        if (slice === 1) {
          const preBlock = rebalanceSliceBlockReason(1, sliceQuoteValidUntil);
          if (preBlock) {
            stoppedReason = preBlock;
            break;
          }
        } else {
          const preRefreshBlock = rebalanceSliceBlockReason(slice, null);
          if (preRefreshBlock) {
            stoppedReason = preRefreshBlock;
            break;
          }
          try {
            if (!guardFunding && feed.fetchBinanceQuote) {
              currentEwyQuote = await feed.fetchBinanceQuote('EWYUSDT', signal);
            } else {
              const refreshed = await feed.fetchEventQuote(event, signal);
              if (!refreshed.leg2 || refreshed.leg2.symbol !== 'EWYUSDT') {
                throw new Error(refreshed.error ?? 'EWYUSDT 盘口缺失');
              }
              if (guardFunding) {
                if (refreshed.stale || refreshed.error || refreshed.leg1?.symbol !== 'KORUUSDT'
                  || refreshed.leg1.venue !== 'binance' || refreshed.leg2.venue !== 'binance') {
                  throw new Error(refreshed.error ?? '无法核实双腿资金费');
                }
                currentKoruQuote = refreshed.leg1;
              }
              currentEwyQuote = refreshed.leg2;
            }
          } catch (err) {
            stoppedReason = `第 ${slice} 笔刷新 EWYUSDT 盘口失败（${sanitizeErrorText(err)}），停止后续拆单`;
            break;
          }
          const curSettings = store.getSettings();
          const curEwyAt = effectiveLegQuoteAt(currentEwyQuote);
          const curNow = now();
          sliceQuoteValidUntil = curEwyAt + curSettings.maxQuoteAgeMs;
          if (guardFunding && currentKoruQuote) {
            const koruAt = effectiveLegQuoteAt(currentKoruQuote);
            sliceQuoteValidUntil = Math.min(sliceQuoteValidUntil, koruAt + curSettings.maxQuoteAgeMs);
            if (koruAt > curNow + 5_000) {
              stoppedReason = `第 ${slice} 笔 KORUUSDT 时间超前，停止后续拆单`;
              break;
            }
          }
          if (curNow > sliceQuoteValidUntil || curNow - curEwyAt < -5_000 || !(currentEwyQuote.bid > 0) || !(currentEwyQuote.ask >= currentEwyQuote.bid)) {
            stoppedReason = `第 ${slice} 笔 EWYUSDT 盘口已过期、时间超前或倒挂，停止后续拆单`;
            break;
          }
          if (!reduceOnly) {
            const avail = await readAvailableMarginForAdd(signal);
            latestAvailMargin = avail;
            if (avail === null || avail < config.minAvailableMarginUsd) {
              marginStopped = true;
              stoppedReason = avail === null
                ? `第 ${slice} 笔发单前可用保证金读取失败，停止后续拆单`
                : `第 ${slice} 笔发单前可用保证金 $${avail.toFixed(2)} 低于底线 $${config.minAvailableMarginUsd}，停止后续拆单`;
              break;
            }
          }
          const postRefreshBlock = rebalanceSliceBlockReason(slice, sliceQuoteValidUntil);
          if (postRefreshBlock) {
            stoppedReason = postRefreshBlock;
            break;
          }
        }

        const ewyStep = normalizePositiveDecimal(currentEwyQuote.stepSize);
        const ewyTick = normalizePositiveDecimal(currentEwyQuote.tickSize);
        if (!ewyStep || !ewyTick) {
          stoppedReason = `第 ${slice} 笔缺少有效的 EWYUSDT 精度规则，停止后续拆单`;
          break;
        }
        const refPrice = side === 'long' ? currentEwyQuote.ask : currentEwyQuote.bid;
        const protPrice = protectivePrice(currentEwyQuote.bid, currentEwyQuote.ask, side, settings.maxSlippageBp);
        const limitPrice = roundTick(protPrice, ewyTick, side, 'EWYUSDT');
        const sliceCapUsd = Math.min(config.maxOrderNotionalUsd, settings.maxSingleNotionalUsd);
        let sliceMaxQty = floorStep(sliceCapUsd / refPrice, ewyStep, 'EWYUSDT');

        // 结合保护价带内的盘口深度上限，避免吃穿薄盘口
        const book = side === 'long' ? currentEwyQuote.asks : currentEwyQuote.bids;
        let bandQtyNum = 0;
        for (const lvl of book) {
          if (side === 'long' ? lvl.price <= protPrice + 1e-12 : lvl.price >= protPrice - 1e-12) {
            bandQtyNum += lvl.size;
          }
        }
        if (bandQtyNum > 0) {
          const depthCapQty = floorStep(bandQtyNum, ewyStep, 'EWYUSDT');
          if (units(depthCapQty) > 0n && cmp(depthCapQty, sliceMaxQty) < 0) {
            sliceMaxQty = depthCapQty;
          }
        }

        const sliceQty = cmp(remainingQty, sliceMaxQty) > 0 ? sliceMaxQty : remainingQty;
        if (units(sliceQty) <= 0n || (!reduceOnly && belowMinQty(sliceQty, currentEwyQuote.minQty))) {
          stoppedReason = '剩余调仓量低于最小步长或最小下单数量，停止后续拆单';
          break;
        }
        if (!reduceOnly && currentEwyQuote.minNotional && Number(sliceQty) * refPrice < currentEwyQuote.minNotional) {
          stoppedReason = `剩余调仓名义金额低于最小下单额 $${currentEwyQuote.minNotional}，停止后续拆单`;
          break;
        }

        const leg: ExDivJobLeg = {
          id: `${jobId}-2-s${slice}`,
          jobId,
          legIndex: 2,
          venue: 'binance',
          symbol: 'EWYUSDT',
          side,
          reduceOnly,
          clientOrderId: makeBinanceClientOrderId(jobId, 2, slice),
          remoteOrderId: null,
          requestedQty: sliceQty,
          filledQty: '0',
          limitPrice,
          avgPrice: null,
          feeUsd: null,
          status: 'pending',
          error: null,
          updatedAt: now(),
        };
        job.legs.push(leg);
        store.upsertJobLeg(leg);

        const result = await submitOneLeg({
          ...leg,
          quantity: leg.requestedQty,
          signal,
          extraBeforeSend: () => rebalanceSliceBlockReason(slice, sliceQuoteValidUntil),
          onBeforeNetworkSend() {
            const sendAt = now();
            leg.status = 'submitted';
            leg.lastSentAt = sendAt;
            leg.updatedAt = sendAt;
            store.upsertJobLeg(leg);
          },
        });
        let st = applyReport(leg, result);
        if (st === 'uncertain') {
          st = applyReport(leg, await queryLegStatus(leg, leg.lastSentAt ?? job.createdAt, AbortSignal.timeout(settleTimeoutMs)));
        }

        if (st === 'uncertain') {
          const t = now();
          const curPos = store.getPosition(pos.id) ?? acceptedPos;
          const { position: appliedPos, totalFilledQty } = applyRebalanceFills(curPos, rebalanceStart, job.legs, t, { bumpRevision: true });
          const reason = `EWY 调仓第 ${slice} 笔委托状态不确定（${leg.error ?? '网络超时'}，已确认成交 ${totalFilledQty}/${targetDeltaQty}），已停止后续拆单并锁定合约，请先在页面执行「核单」`;
          const attentionPos: ExDivPosition = {
            ...appliedPos,
            status: 'attention',
            attentionReason: reason,
            updatedAt: t,
          };
          job.status = 'attention';
          job.message = reason;
          job.updatedAt = t;
          store.transaction(() => {
            store.upsertPosition(attentionPos);
            store.upsertJob(job);
            store.finishJobRequest(job, attentionPos);
            const prevState = store.getKoruRebalanceState();
            store.saveKoruRebalanceState({
              ...prevState,
              lastAutoNyDate: nyDate,
              lastAutoOutcome: 'attention',
              lastAutoJobId: job.id,
              lastAutoAt: t,
              lastAutoMessage: reason,
              lastPositionCheck: { ...positionCheck, availableMarginUsd: latestAvailMargin },
            });
          });
          notify('exdiv-arb-fault', `【KORU/EWY 调仓异常需人工核对】${reason}`);
          return { job, position: attentionPos, outcome: 'attention' };
        }

        if (units(leg.filledQty) > 0n) {
          filledSoFar = add(filledSoFar, leg.filledQty);
        }
        if ((st === 'rejected' || st === 'canceled') && units(leg.filledQty) === 0n) {
          stoppedReason = `第 ${slice} 笔未成交（${leg.error ?? st}），停止后续拆单`;
          break;
        }
      }

      const t = now();
      const curPos = store.getPosition(pos.id) ?? acceptedPos;
      const { position: settledPos, totalFilledQty, avgFillPrice } = applyRebalanceFills(curPos, rebalanceStart, job.legs, t, { bumpRevision: true });

      if (units(totalFilledQty) > 0n) {
        const fullyFilled = cmp(totalFilledQty, targetDeltaQty) >= 0;
        if (!fullyFilled && stoppedReason === null) {
          stoppedReason = `已达单轮最大拆单上限（${config.maxSlicesPerRound} 笔），停止后续拆单`;
        }
        const outcome: KoruRebalanceOutcome = cappedAtUsd !== null
          ? 'partial_capped'
          : !fullyFilled
            ? 'partial_stopped'
            : 'completed';
        const targetAfter = 3 * Number(settledPos.leg1Qty) * koruIndexPrice;
        const currentAfter = Number(settledPos.leg2Qty) * ewyIndexPrice;
        const remainDriftPct = targetAfter > 0 ? ((targetAfter - currentAfter) / targetAfter) * 100 : 0;
        const dirLabel = side === 'long' ? '加多' : '减多';
        const capNote = cappedAtUsd !== null ? `（受 EWY 上限 $${cappedAtUsd.toFixed(2)} 截断）` : '';
        const stopNote = stoppedReason ? `；${stoppedReason}` : '';
        const finalPos: ExDivPosition = { ...settledPos, status: 'open', updatedAt: t };
        job.status = 'completed';
        job.message = `EWYUSDT ${dirLabel}成交 ${totalFilledQty}/${targetDeltaQty} 股${avgFillPrice !== null ? `（均价 $${avgFillPrice.toFixed(4)}）` : ''}${capNote}，剩余偏离 ${remainDriftPct >= 0 ? '+' : ''}${remainDriftPct.toFixed(2)}%${stopNote}`;
        job.updatedAt = t;

        store.transaction(() => {
          store.upsertPosition(finalPos);
          store.upsertJob(job);
          store.finishJobRequest(job, finalPos);
          const prevState = store.getKoruRebalanceState();
          // 仅完整对冲 completed 才锁定当日 lastAutoNyDate；partial_capped / partial_stopped 保留当日续调能力并按 lastBlockedCheck 节流（#43 P1-8）
          store.saveKoruRebalanceState({
            ...prevState,
            ...(source === 'auto' ? {
              ...(outcome === 'completed'
                ? { lastAutoNyDate: nyDate, zeroFillAttempts: null, lastBlockedCheck: null }
                : {
                    zeroFillAttempts: null,
                    lastBlockedCheck: {
                      nyDate,
                      outcome: marginStopped ? 'blocked_margin' : outcome,
                      at: t,
                      configRevision: config.revision,
                    },
                  }),
              lastAutoOutcome: outcome,
              lastAutoJobId: job.id,
              lastAutoAt: t,
              lastAutoMessage: job.message,
            } : {}),
            lastPositionCheck: { ...positionCheck, availableMarginUsd: latestAvailMargin },
          });
        });

        notify('exdiv-arb-progress', `【KORU/EWY ${source === 'auto' ? '自动' : '手动'}调仓完成 · ${nyDate}】${job.message}`);
        if (outcome === 'partial_capped' && source === 'auto') {
          const capKey = `koru:rebalance-blocked:${nyDate}:partial_capped`;
          if (!store.wasAlertSentRecently(capKey, 24 * 3_600_000, t)) {
            handoffDedupAlert({
              category: 'exdiv-arb-fault',
              key: capKey,
              text: `【KORU/EWY 自动加多已触顶 · ${nyDate}】EWYUSDT 已受名义上限 $${cappedAtUsd!.toFixed(2)} 截断（剩余偏离 ${remainDriftPct >= 0 ? '+' : ''}${remainDriftPct.toFixed(2)}%）；如需继续对冲，请补充保证金/调高 EWY 上限，或手动减空/止盈 KORUUSDT。`,
              nowMs: t,
              expiresAt: t + 24 * 3_600_000,
              opportunityGated: false,
            });
          }
        } else if (outcome === 'partial_stopped' && source === 'auto') {
          const stopKey = `koru:rebalance-blocked:${nyDate}:partial_stopped`;
          if (!store.wasAlertSentRecently(stopKey, 24 * 3_600_000, t)) {
            handoffDedupAlert({
              category: 'exdiv-arb-fault',
              key: stopKey,
              text: `【KORU/EWY 自动调仓部分停止 · ${nyDate}】${job.message}；剩余偏离尚未收口，请核对保证金、单轮拆单上限或盘口流动性。`,
              nowMs: t,
              expiresAt: t + 24 * 3_600_000,
              opportunityGated: false,
            });
          }
        }
        return { job, position: finalPos, outcome };
      }

      // 全零成交：仓位保持 open，不锁死 lastAutoNyDate
      const openPos: ExDivPosition = { ...curPos, status: 'open', updatedAt: t };
      job.status = 'failed';
      job.message = stoppedReason ?? 'EWY 调仓全部未成交，仓位保持 open';
      job.updatedAt = t;
      const failOutcome: KoruRebalanceOutcome = marginStopped ? 'blocked_margin' : 'failed';
      store.transaction(() => {
        store.upsertPosition(openPos);
        store.upsertJob(job);
        store.finishJobRequest(job, openPos);
        if (source === 'auto') {
          const prevState = store.getKoruRebalanceState();
          const prevCount = prevState.zeroFillAttempts?.nyDate === nyDate ? prevState.zeroFillAttempts.count : 0;
          store.saveKoruRebalanceState({
            ...prevState,
            ...(marginStopped
              ? { lastBlockedCheck: { nyDate, outcome: 'blocked_margin', at: t, configRevision: config.revision } }
              : { zeroFillAttempts: { nyDate, count: prevCount + 1, lastAt: t } }),
            lastAutoOutcome: failOutcome,
            lastAutoJobId: job.id,
            lastAutoAt: t,
            lastAutoMessage: job.message,
            lastPositionCheck: { ...positionCheck, availableMarginUsd: latestAvailMargin },
          });
        }
      });
      return { job, position: openPos, outcome: failOutcome };
    } catch (err) {
      interrupted.set(job.id, job);
      try {
        recoverInFlight(false);
      } catch (recoveryError) {
        log(`KORU/EWY 调仓任务 ${job.id} 暂未恢复：${sanitizeErrorText(recoveryError)}`);
      }
      throw err;
    } finally {
      if (releaseL205Quota) {
        try { releaseL205Quota(); } catch { /* best effort */ }
      }
    }
  }

  async function previewRebalance(body: unknown, signal: AbortSignal): Promise<ExDivRebalancePreview> {
    if (cross) throw nativeDisabled();
    recoverInFlight(false);
    prunePreviews();
    const parsed = exactKeys(body ?? {}, [], ['positionId']);
    const requestedId = typeof parsed.positionId === 'string' && parsed.positionId.trim() ? parsed.positionId.trim() : undefined;
    const settings = store.getSettings();
    const config = store.getKoruRebalanceConfig();
    if (settings.mode !== 'live') {
      throw new ContractError(409, 'mode_not_live', '当前模块运行模式不是「实盘」，无法预览实盘 EWY 调仓');
    }
    // P1-5: 方向未明前按减险口径先查真实同标的冲突；确认涨市加多后再按 open 口径执行完整 L205 检查
    const found = findSingleLiveKoruPosition(requestedId, 'close');
    if (!found) {
      throw new ContractError(404, 'position_not_found', '当前没有活跃的实盘 KORUUSDT 空 / EWYUSDT 多持仓');
    }
    if (found.multiError) {
      throw new ContractError(409, 'multiple_open_positions', '存在多条活跃实盘 KORU/EWY 仓位，按 fail-closed 拒绝单腿调仓，请先平仓归并');
    }
    if (found.conflict) {
      throw new ContractError(
        409,
        found.conflict.code === 'external_conflict' ? 'external_conflict' : 'multiple_open_positions',
        found.conflict.reason,
      );
    }
    const pos = found.pos;
    const event = resolveKoruPositionEvent(pos);
    checkUnsettled(event, 'live');
    const keys = liveAccountKeys(event, 'live');
    if (settings.binanceSource === 'oil') checkSharedBinance(event, 'close');

    const quote = await feed.fetchEventQuote(event, signal);
    const t = now();
    const koruQ = quote.leg1;
    const ewyQ = quote.leg2;
    const koruIdx = koruQ && typeof koruQ.indexPrice === 'number' && Number.isFinite(koruQ.indexPrice) && koruQ.indexPrice > 0
      ? koruQ.indexPrice : null;
    const ewyIdx = ewyQ && typeof ewyQ.indexPrice === 'number' && Number.isFinite(ewyQ.indexPrice) && ewyQ.indexPrice > 0
      ? ewyQ.indexPrice : null;
    if (!koruQ || !ewyQ || koruQ.symbol !== 'KORUUSDT' || ewyQ.symbol !== 'EWYUSDT'
      || quote.stale
      || t - effectiveLegQuoteAt(koruQ) > settings.maxQuoteAgeMs
      || t - effectiveLegQuoteAt(koruQ) < -5_000
      || t - effectiveLegQuoteAt(ewyQ) > settings.maxQuoteAgeMs
      || t - effectiveLegQuoteAt(ewyQ) < -5_000
      || koruIdx === null || ewyIdx === null
      || !(koruQ.bid > 0) || !(koruQ.ask >= koruQ.bid)
      || !(ewyQ.bid > 0) || !(ewyQ.ask >= ewyQ.bid)) {
      throw new ContractError(409, 'index_unavailable', '缺少双腿新鲜币安指数价或 EWYUSDT 盘口，按严格指数价规则拒绝调仓');
    }

    const localKoru = Number(pos.leg1Qty);
    const localEwy = Number(pos.leg2Qty);
    const targetEwyNotionalUsd = 3 * localKoru * koruIdx;
    const currentEwyNotionalUsd = localEwy * ewyIdx;
    const rawDeltaUsd = targetEwyNotionalUsd - currentEwyNotionalUsd;
    const driftPct = targetEwyNotionalUsd > 0 ? (rawDeltaUsd / targetEwyNotionalUsd) * 100 : 0;
    if (Math.abs(rawDeltaUsd) < 1e-6) {
      throw new ContractError(409, 'rebalance_hold', '当前 EWY 指数敞口已与 3×KORU 平衡，无需调仓');
    }

    // 手动预览：实仓交叉核对失败时零副作用返回错误（不标仓位 attention）
    const remoteCheck = await checkBinanceRemotePosition({
      pos,
      tolPct: config.positionMismatchTolerancePct,
      leg1StepSize: koruQ.stepSize,
      leg2StepSize: ewyQ.stepSize,
      signal,
    });
    if (!remoteCheck.ok) {
      if (remoteCheck.kind === 'read_failed') {
        throw new ContractError(503, 'remote_position_unavailable', remoteCheck.reason);
      }
      throw new ContractError(409, 'position_mismatch', remoteCheck.reason);
    }

    const isAdd = rawDeltaUsd > 0;
    if (isAdd) {
      // P1-5: 确认涨市加多方向后，按严格 open 口径执行完整 L205 检查
      const openConflict = checkExclusiveBinancePosition(pos, undefined, 'open');
      if (openConflict) {
        throw new ContractError(
          409,
          openConflict.code === 'external_conflict' ? 'external_conflict' : 'multiple_open_positions',
          openConflict.reason,
        );
      }
      if (settings.binanceSource === 'oil') checkSharedBinance(event, 'open');
    }
    const side: ExDivSide = isAdd ? 'long' : 'short';
    const reduceOnly = !isAdd;
    const ewyStep = requirePositiveRule(ewyQ.stepSize, 'EWYUSDT', 'stepSize');
    const refPrice = side === 'long' ? ewyQ.ask : ewyQ.bid;
    const protPrice = protectivePrice(ewyQ.bid, ewyQ.ask, side, settings.maxSlippageBp);
    const limitPrice = roundTick(protPrice, ewyQ.tickSize, side, 'EWYUSDT');
    const warnings: string[] = [];

    const needRebalance =
      (Math.abs(rawDeltaUsd) >= config.minDeltaUsd && Math.abs(driftPct) >= config.minDriftPct)
      || Math.abs(rawDeltaUsd) >= config.forceDeltaUsd;
    if (!needRebalance) {
      warnings.push(`当前偏离（${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(2)}%，$${Math.abs(rawDeltaUsd).toFixed(2)}）在自动死区范围内，手动模式仍允许继续调整`);
    }

    let plannedQty = '0';
    let plannedDeltaUsd = 0;
    let cappedAtUsd: number | null = null;
    let effectiveCapUsd: number | null = null;
    let availableMarginUsd: number | null = null;

    if (!isAdd) {
      // 跌市减多：跳过加多护栏，严格钳制剩余 leg2Qty >= stepSize 防清零或反向开空
      const desiredQty = floorStep(Math.abs(rawDeltaUsd) / ewyIdx, ewyStep);
      const safeBase = min(pos.leg2Qty, remoteCheck.remoteLeg2QtyText);
      const maxReduceRaw = cmp(safeBase, ewyStep) > 0 ? sub(safeBase, ewyStep) : '0';
      const maxReduceQty = floorToStep(maxReduceRaw, ewyStep);
      plannedQty = cmp(desiredQty, maxReduceQty) > 0 ? maxReduceQty : desiredQty;
      if (units(plannedQty) <= 0n) {
        throw new ContractError(409, 'rebalance_hold', '可减多 EWY 股数不足最小步长（须至少保留 1 个步长防清零或反手开空）');
      }
      if (cmp(desiredQty, maxReduceQty) > 0) {
        warnings.push(`减多数量已钳制为 ${plannedQty} 股，至少保留 1 个步长（${ewyStep}）防清零或反手开空`);
      }
      plannedDeltaUsd = -round2(Number(plannedQty) * ewyIdx);
      availableMarginUsd = await readAvailableMarginForAdd(signal);
    } else {
      // 涨市加多：贴水/资金费仅警示；可用保证金与 EWY 名义上限为硬拦
      const koruView = buildKoruMonitorView(settings, store.listActivePositions(), now(), { koruQuote: koruQ, ewyQuote: ewyQ });
      if (config.pauseAddAboveDiscountRealizedPct > 0
        && !koruView.holdingsStale
        && koruView.market.discountRealizedPct !== null
        && koruView.market.discountRealizedPct >= config.pauseAddAboveDiscountRealizedPct) {
        warnings.push(`警示：当前贴水已兑现 ${koruView.market.discountRealizedPct.toFixed(1)}%（≥ 自动暂停阈值 ${config.pauseAddAboveDiscountRealizedPct}%），请评估是否改为止盈减空 KORU`);
      }
      const fundingWarning = fundingPauseReason(koruView.market.dailySyntheticFundingCostBp, config.pauseAddAboveDailyFundingBp);
      if (fundingWarning) warnings.push(`警示：${fundingWarning}，请核对资金费后再加多`);
      availableMarginUsd = await readAvailableMarginForAdd(signal);
      if (availableMarginUsd === null) {
        throw new ContractError(409, 'insufficient_margin', '无法读取币安可用保证金余额，按安全底线拒绝加多 EWY');
      }
      if (availableMarginUsd < config.minAvailableMarginUsd) {
        throw new ContractError(409, 'insufficient_margin', `币安可用保证金 $${availableMarginUsd.toFixed(2)} 低于底线 $${config.minAvailableMarginUsd}，禁止加多 EWY`);
      }
      const baseNotional = pos.initialLeg2NotionalUsd ?? (pos.notionalLeg1Usd * 3);
      const multCap = baseNotional * config.maxEwyMultiplierOfBase;
      effectiveCapUsd = round2(config.maxEwyNotionalUsd > 0 ? Math.min(config.maxEwyNotionalUsd, multCap) : multCap);
      const headroomUsd = effectiveCapUsd - currentEwyNotionalUsd;
      if (headroomUsd < config.minDeltaUsd) {
        throw new ContractError(409, 'ewy_cap_reached', `EWY 当前名义 $${currentEwyNotionalUsd.toFixed(2)} 已接近或达到上限 $${effectiveCapUsd.toFixed(2)}（剩余额度 $${Math.max(0, headroomUsd).toFixed(2)}），请补充保证金/调高上限或手动减空 KORU`);
      }
      let targetAddUsd = rawDeltaUsd;
      if (targetAddUsd > headroomUsd) {
        targetAddUsd = headroomUsd;
        cappedAtUsd = effectiveCapUsd;
        warnings.push(`本次加多已受 EWY 名义上限 $${effectiveCapUsd.toFixed(2)} 截断（原始缺口 $${rawDeltaUsd.toFixed(2)} → 计划 $${targetAddUsd.toFixed(2)}）`);
      }
      plannedQty = floorStep(targetAddUsd / ewyIdx, ewyStep, 'EWYUSDT');
      if (units(plannedQty) <= 0n || belowMinQty(plannedQty, ewyQ.minQty)) {
        throw new ContractError(400, 'qty_too_small', '按 EWY 步长取整后委托数量为 0 或低于最小下单数量');
      }
      if (ewyQ.minNotional && Number(plannedQty) * refPrice < ewyQ.minNotional) {
        throw new ContractError(400, 'below_min_notional', `EWYUSDT 委托金额低于最小下单额 $${ewyQ.minNotional}`);
      }
      plannedDeltaUsd = round2(Number(plannedQty) * ewyIdx);
      if (options.checkL205Quota) {
        const bn = resolveBn();
        const bnAcc = bn ? accountKey(bn.binding) : '*';
        const quotaNotionalUsd = round2(Math.max(plannedDeltaUsd, Number(plannedQty) * refPrice));
        options.checkL205Quota({
          action: 'open',
          stage: 'preview',
          moduleNotionalUsd: quotaNotionalUsd,
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'EWYUSDT', notionalUsd: quotaNotionalUsd }],
        });
      }
    }

    const sliceCapUsd = Math.min(config.maxOrderNotionalUsd, settings.maxSingleNotionalUsd);
    const estimatedSlices = Math.min(config.maxSlicesPerRound, Math.max(1, Math.ceil(Math.abs(plannedDeltaUsd) / sliceCapUsd)));
    const closeInfo = nyseMarketCloseInfo(t);
    const createdAt = now();
    const preview: ExDivRebalancePreview = {
      previewId: `rprv-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      positionId: pos.id,
      mode: 'live',
      nyDate: closeInfo.nyDate,
      side,
      reduceOnly,
      koruIndexPrice: koruIdx,
      ewyIndexPrice: ewyIdx,
      localKoruShortQty: remoteCheck.check.localKoruShortQty,
      remoteKoruShortQty: remoteCheck.check.remoteKoruShortQty,
      localEwyLongQty: remoteCheck.check.localEwyLongQty,
      remoteEwyLongQty: remoteCheck.check.remoteEwyLongQty,
      targetEwyNotionalUsd: round2(targetEwyNotionalUsd),
      currentEwyNotionalUsd: round2(currentEwyNotionalUsd),
      rawDeltaUsd: round2(rawDeltaUsd),
      plannedDeltaUsd,
      plannedQty,
      cappedAtUsd,
      effectiveCapUsd,
      availableMarginUsd,
      estimatedSlices,
      maxOrderNotionalUsd: sliceCapUsd,
      limitPrice,
      referencePrice: refPrice,
      driftPct: round2(driftPct),
      warnings,
      createdAt,
      expiresAt: createdAt + PREVIEW_TTL_MS,
    };
    const quoteValidUntil = Math.min(effectiveLegQuoteAt(koruQ), effectiveLegQuoteAt(ewyQ)) + settings.maxQuoteAgeMs;
    if (createdAt > quoteValidUntil) {
      throw new ContractError(409, 'index_unavailable', '缺少双腿新鲜币安指数价或 EWYUSDT 盘口，按严格指数价规则拒绝调仓');
    }
    rebalancePreviews.set(preview.previewId, {
      preview,
      event,
      settingsRevision: settings.revision,
      configRevision: config.revision,
      quoteValidUntil,
      positionHash: hashPayload(pos),
      accounts: keys,
      ewyQuote: ewyQ,
      koruStepSize: koruQ.stepSize,
      ewyStepSize: ewyQ.stepSize,
      positionCheck: { ...remoteCheck.check, availableMarginUsd },
    });
    return structuredClone(preview);
  }

  async function executeRebalance(body: unknown, requestId: string, subject: string, signal: AbortSignal) {
    if (cross) throw nativeDisabled();
    const hash = hashPayload(body);
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== hash || pending.action !== 'rebalance') {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result;
    }
    const replayed = idempotentReplay(requestId, subject, 'rebalance', hash);
    if (replayed) return replayed;

    try {
      const parsed = exactKeys(body, ['requestId', 'previewId']);
      prunePreviews();
      const previewId = typeof parsed.previewId === 'string' ? parsed.previewId : '';
      const checked = rebalancePreviews.get(previewId);
      if (!checked) {
        throw new ContractError(409, 'preview_expired', '调仓预览已过期或不存在，请重新预览后再确认');
      }
      rebalancePreviews.delete(previewId);

      const run = trackExecuting((async () => {
        const entryAt = now();
        if (entryAt >= checked.preview.expiresAt) {
          throw new ContractError(409, 'preview_expired', '调仓预览已过期，请重新预览');
        }
        if (entryAt > checked.quoteValidUntil) {
          throw new ContractError(409, 'quote_stale', '双腿盘口行情已过期，请重新预览');
        }
        const settings = store.getSettings();
        const config = store.getKoruRebalanceConfig();
        if (settings.mode !== 'live') {
          throw new ContractError(409, 'mode_not_live', '当前模块运行模式不是「实盘」');
        }
        if (settings.revision !== checked.settingsRevision) {
          throw new ContractError(409, 'settings_changed', '除息套利设置已变更，请重新预览');
        }
        if (config.revision !== checked.configRevision) {
          throw new ContractError(409, 'config_changed', 'KORU 调仓配置已变更，请重新预览');
        }
        const pos = store.getPosition(checked.preview.positionId);
        if (!pos || !isKoruEwyLiveOpen(pos)) {
          throw new ContractError(409, 'position_not_open', '该持仓已不在可调仓的 open 状态');
        }
        if (hashPayload(pos) !== checked.positionHash) {
          throw new ContractError(409, 'position_changed', '持仓版本或数量已变更，请重新预览');
        }
        const l205Action: 'open' | 'close' = checked.preview.reduceOnly ? 'close' : 'open';
        const exclusiveConflict = checkExclusiveBinancePosition(pos, undefined, l205Action);
        if (exclusiveConflict) {
          throw new ContractError(
            409,
            exclusiveConflict.code === 'external_conflict' ? 'external_conflict' : 'multiple_open_positions',
            exclusiveConflict.reason,
          );
        }
        checkUnsettled(checked.event, 'live');
        const keys = liveAccountKeys(checked.event, 'live');
        if (hashPayload(keys) !== hashPayload(checked.accounts)) throw accountMismatch();
        if (settings.binanceSource === 'oil') checkSharedBinance(checked.event, l205Action);

        // 手动确认发单前必须再次执行币安实仓交叉核对；失配时零发单、立即标 attention 并告警
        const remoteCheck = await checkBinanceRemotePosition({
          pos,
          tolPct: config.positionMismatchTolerancePct,
          leg1StepSize: checked.koruStepSize,
          leg2StepSize: checked.ewyStepSize,
          signal,
        });
        if (!remoteCheck.ok) {
          if (remoteCheck.kind === 'read_failed') {
            const prevState = store.getKoruRebalanceState();
            store.saveKoruRebalanceState({ ...prevState, lastPositionCheck: remoteCheck.check });
            throw new ContractError(503, 'remote_position_unavailable', remoteCheck.reason);
          }
          const markedRes = markMismatchAttention(pos, checked.positionHash, remoteCheck.check, remoteCheck.reason, now());
          if (!markedRes.marked) {
            throw new ContractError(409, 'position_changed', '实仓核对期间持仓或任务状态已变更，请刷新后重试');
          }
          throw new ContractError(409, 'position_mismatch', remoteCheck.reason);
        }

        const postCheckAt = now();
        if (postCheckAt >= checked.preview.expiresAt) {
          throw new ContractError(409, 'preview_expired', '调仓预览已过期，请重新预览');
        }
        if (postCheckAt > checked.quoteValidUntil) {
          throw new ContractError(409, 'quote_stale', '双腿盘口行情已过期，请重新预览');
        }

        let availMargin = checked.positionCheck.availableMarginUsd;
        if (!checked.preview.reduceOnly) {
          availMargin = await readAvailableMarginForAdd(signal);
          if (availMargin === null || availMargin < config.minAvailableMarginUsd) {
            throw new ContractError(
              409,
              'insufficient_margin',
              availMargin === null
                ? '确认发单前无法读取币安可用保证金，已停止加多'
                : `确认发单前币安可用保证金 $${availMargin.toFixed(2)} 低于底线 $${config.minAvailableMarginUsd}，已停止加多`,
            );
          }
        }

        const res = await runRebalanceSlices({
          source: 'manual',
          pos,
          event: checked.event,
          nyDate: checked.preview.nyDate,
          side: checked.preview.side,
          reduceOnly: checked.preview.reduceOnly,
          targetDeltaQty: checked.preview.plannedQty,
          cappedAtUsd: checked.preview.cappedAtUsd,
          koruIndexPrice: checked.preview.koruIndexPrice,
          ewyIndexPrice: checked.preview.ewyIndexPrice,
          initialEwyQuote: checked.ewyQuote,
          quoteValidUntil: checked.quoteValidUntil,
          previewExpiresAt: checked.preview.expiresAt,
          positionCheck: { ...remoteCheck.check, availableMarginUsd: availMargin },
          requestId,
          subject,
          payloadHash: hash,
          expectedAccounts: checked.accounts,
          expectedPositionHash: checked.positionHash,
          expectedSettingsRevision: checked.settingsRevision,
          expectedConfigRevision: checked.configRevision,
          signal,
        });
        return { job: res.job, position: res.position };
      })());

      pendingConfirmations.set(requestId, { subject, hash, action: 'rebalance', result: run });
      return await run;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'rebalance', hash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  async function evaluateKoruAutoRebalance(
    signal: AbortSignal,
  ): Promise<{ outcome: KoruRebalanceOutcome | 'skipped'; job?: ExDivJob; position?: ExDivPosition; message?: string }> {
    if (cross) return { outcome: 'skipped', message: 'crossex_only' };
    if (autoRebalanceRunning) return { outcome: 'skipped', message: 'rebalance_in_progress' };
    autoRebalanceRunning = true;
    try {
      return await trackExecuting((async (): Promise<{ outcome: KoruRebalanceOutcome | 'skipped'; job?: ExDivJob; position?: ExDivPosition; message?: string }> => {
        recoverInFlight(false);
        const settings = store.getSettings();
        const failedAlertKeys = flushPendingAlertHandoffs(now(), settings.alertOpportunityEnabled);
        const config = store.getKoruRebalanceConfig();
        if (!config.enabled || settings.mode !== 'live') {
          return { outcome: 'skipped', message: 'disabled_or_not_live' };
        }
        const t = now();
        if (t >= computeNyCutoffUtcMs(KORU_EX_DATE)) {
          return { outcome: 'skipped', message: 'past_cutoff' };
        }
        const closeInfo = nyseMarketCloseInfo(t);
        if (!closeInfo.isTradingDay || closeInfo.closeUtcMs === null) {
          return { outcome: 'skipped', message: 'not_trading_day' };
        }
        const inWindow = t >= closeInfo.closeUtcMs - config.windowStartBeforeCloseMin * 60_000
          && t <= closeInfo.closeUtcMs - config.windowEndBeforeCloseMin * 60_000;
        if (!inWindow) {
          return { outcome: 'skipped', message: 'outside_close_window' };
        }
        const nyDate = closeInfo.nyDate;
        const state = store.getKoruRebalanceState();
        if (state.lastAutoNyDate === nyDate) {
          return { outcome: 'skipped', message: 'already_done_today' };
        }
        if (state.zeroFillAttempts && state.zeroFillAttempts.nyDate === nyDate) {
          if (state.zeroFillAttempts.count >= 2 || t - state.zeroFillAttempts.lastAt < 60_000) {
            return { outcome: 'skipped', message: 'zero_fill_throttled' };
          }
        }
        if (state.lastBlockedCheck
          && state.lastBlockedCheck.nyDate === nyDate
          && state.lastBlockedCheck.configRevision === config.revision
          && t - state.lastBlockedCheck.at < 60_000) {
          return { outcome: 'skipped', message: 'blocked_throttled' };
        }

        const liveOpen = store.listActivePositions().filter(isKoruEwyLiveOpen);
        if (liveOpen.length === 0) {
          return { outcome: 'skipped', message: 'no_position' };
        }
        if (liveOpen.length > 1) {
          const msg = `检测到 ${liveOpen.length} 条活跃实盘 KORU/EWY 仓位，按 fail-closed 暂停自动单腿调仓，请先平仓归并`;
          store.saveKoruRebalanceState({
            ...state,
            lastAutoOutcome: 'blocked_multi_pos',
            lastAutoAt: t,
            lastAutoMessage: msg,
            lastBlockedCheck: { nyDate, outcome: 'blocked_multi_pos', at: t, configRevision: config.revision },
          });
          return { outcome: 'blocked_multi_pos', message: msg };
        }

        const pos = liveOpen[0]!;
        const exclusiveConflict = checkExclusiveBinancePosition(pos, undefined, 'close');
        if (exclusiveConflict) {
          const outcome: KoruRebalanceOutcome = exclusiveConflict.code === 'external_conflict' ? 'blocked_l205' : 'blocked_multi_pos';
          store.saveKoruRebalanceState({
            ...state,
            lastAutoOutcome: outcome,
            lastAutoAt: t,
            lastAutoMessage: exclusiveConflict.reason,
            lastBlockedCheck: { nyDate, outcome, at: t, configRevision: config.revision },
          });
          return { outcome, message: exclusiveConflict.reason };
        }
        const event = resolveKoruPositionEvent(pos);
        try {
          checkUnsettled(event, 'live');
        } catch {
          return { outcome: 'skipped', message: 'unsettled_busy' };
        }

        let keys: Partial<Record<ExDivVenue, string>>;
        try {
          keys = liveAccountKeys(event, 'live');
        } catch (err) {
          log(`KORU 自动调仓账户检查未通过：${sanitizeErrorText(err)}`);
          return { outcome: 'skipped', message: sanitizeErrorText(err) };
        }

        let quote: ExDivEventQuote;
        try {
          quote = await feed.fetchEventQuote(event, signal);
        } catch (err) {
          const msg = `获取 KORU/EWY 盘口失败：${sanitizeErrorText(err)}`;
          store.saveKoruRebalanceState({ ...store.getKoruRebalanceState(), lastAutoOutcome: 'skipped_index', lastAutoAt: t, lastAutoMessage: msg });
          return { outcome: 'skipped_index', message: msg };
        }
        const qt = now();
        const koruQ = quote.leg1;
        const ewyQ = quote.leg2;
        const koruIdx = koruQ && typeof koruQ.indexPrice === 'number' && Number.isFinite(koruQ.indexPrice) && koruQ.indexPrice > 0
          ? koruQ.indexPrice : null;
        const ewyIdx = ewyQ && typeof ewyQ.indexPrice === 'number' && Number.isFinite(ewyQ.indexPrice) && ewyQ.indexPrice > 0
          ? ewyQ.indexPrice : null;
        if (!koruQ || !ewyQ || koruQ.symbol !== 'KORUUSDT' || ewyQ.symbol !== 'EWYUSDT'
          || quote.stale
          || qt - effectiveLegQuoteAt(koruQ) > settings.maxQuoteAgeMs
          || qt - effectiveLegQuoteAt(koruQ) < -5_000
          || qt - effectiveLegQuoteAt(ewyQ) > settings.maxQuoteAgeMs
          || qt - effectiveLegQuoteAt(ewyQ) < -5_000
          || koruIdx === null || ewyIdx === null
          || !(koruQ.bid > 0) || !(koruQ.ask >= koruQ.bid)
          || !(ewyQ.bid > 0) || !(ewyQ.ask >= ewyQ.bid)) {
          const msg = '缺少双腿新鲜币安指数价或 EWYUSDT 盘口，本轮跳过自动调仓';
          store.saveKoruRebalanceState({ ...store.getKoruRebalanceState(), lastAutoOutcome: 'skipped_index', lastAutoAt: qt, lastAutoMessage: msg });
          return { outcome: 'skipped_index', message: msg };
        }

        const localKoru = Number(pos.leg1Qty);
        const localEwy = Number(pos.leg2Qty);
        const targetEwyNotionalUsd = 3 * localKoru * koruIdx;
        const currentEwyNotionalUsd = localEwy * ewyIdx;
        const rawDeltaUsd = targetEwyNotionalUsd - currentEwyNotionalUsd;
        const driftPct = targetEwyNotionalUsd > 0 ? (rawDeltaUsd / targetEwyNotionalUsd) * 100 : 0;
        const needRebalance =
          (Math.abs(rawDeltaUsd) >= config.minDeltaUsd && Math.abs(driftPct) >= config.minDriftPct)
          || Math.abs(rawDeltaUsd) >= config.forceDeltaUsd;
        if (!needRebalance) {
          const msg = `敞口偏离 ${driftPct >= 0 ? '+' : ''}${driftPct.toFixed(2)}%（$${rawDeltaUsd.toFixed(2)}）在死区内，无需调仓`;
          store.saveKoruRebalanceState({ ...store.getKoruRebalanceState(), lastAutoOutcome: 'skipped_hold', lastAutoAt: qt, lastAutoMessage: msg });
          return { outcome: 'skipped_hold', message: msg };
        }

        // 发单前强制币安实仓交叉核对（先记录仓位哈希防并发修改误标 attention）
        const expectedPosHash = hashPayload(pos);
        const quoteValidUntil = Math.min(effectiveLegQuoteAt(koruQ), effectiveLegQuoteAt(ewyQ)) + settings.maxQuoteAgeMs;
        const remoteCheck = await checkBinanceRemotePosition({
          pos,
          tolPct: config.positionMismatchTolerancePct,
          leg1StepSize: koruQ.stepSize,
          leg2StepSize: ewyQ.stepSize,
          signal,
        });
        if (!remoteCheck.ok) {
          if (remoteCheck.kind === 'read_failed') {
            store.saveKoruRebalanceState({
              ...store.getKoruRebalanceState(),
              lastAutoAt: now(),
              lastAutoMessage: remoteCheck.reason,
              lastPositionCheck: remoteCheck.check,
            });
            return { outcome: 'skipped', message: remoteCheck.reason };
          }
          const markedRes = markMismatchAttention(pos, expectedPosHash, remoteCheck.check, remoteCheck.reason, now());
          if (!markedRes.marked) {
            return { outcome: 'skipped', message: 'position_changed_during_check' };
          }
          return { outcome: 'blocked_mismatch', position: markedRes.position, message: remoteCheck.reason };
        }

        const isAdd = rawDeltaUsd > 0;
        if (isAdd) {
          // P1-5: 确认自动涨市加多后，按 open 口径补检完整 L205（减多则豁免无关模块故障）
          const openConflict = checkExclusiveBinancePosition(pos, undefined, 'open');
          if (openConflict) {
            const bt = now();
            const outcome: KoruRebalanceOutcome = openConflict.code === 'external_conflict' ? 'blocked_l205' : 'blocked_multi_pos';
            store.saveKoruRebalanceState({
              ...store.getKoruRebalanceState(),
              lastAutoOutcome: outcome,
              lastAutoAt: bt,
              lastAutoMessage: openConflict.reason,
              lastBlockedCheck: { nyDate, outcome, at: bt, configRevision: config.revision },
            });
            return { outcome, message: openConflict.reason };
          }
          if (settings.binanceSource === 'oil') {
            try {
              checkSharedBinance(event, 'open');
            } catch (err) {
              if (err instanceof ContractError) {
                const bt = now();
                store.saveKoruRebalanceState({
                  ...store.getKoruRebalanceState(),
                  lastAutoOutcome: 'blocked_l205',
                  lastAutoAt: bt,
                  lastAutoMessage: err.message,
                  lastBlockedCheck: { nyDate, outcome: 'blocked_l205', at: bt, configRevision: config.revision },
                });
                return { outcome: 'blocked_l205', message: err.message };
              }
              throw err;
            }
          }
        }
        const side: ExDivSide = isAdd ? 'long' : 'short';
        const reduceOnly = !isAdd;
        const ewyStep = normalizePositiveDecimal(ewyQ.stepSize);
        const ewyTick = normalizePositiveDecimal(ewyQ.tickSize);
        if (!ewyStep || !ewyTick) {
          const msg = '缺少有效的 EWYUSDT 交易所精度规则，本轮跳过自动调仓';
          store.saveKoruRebalanceState({ ...store.getKoruRebalanceState(), lastAutoOutcome: 'skipped_index', lastAutoAt: now(), lastAutoMessage: msg });
          return { outcome: 'skipped_index', message: msg };
        }
        let targetDeltaQty = '0';
        let cappedAtUsd: number | null = null;
        let effectiveCapUsd: number | null = null;
        let availableMarginUsd: number | null = null;

        const recordGuardrailBlock = (outcome: KoruRebalanceOutcome, msg: string, avail: number | null) => {
          const bt = now();
          store.saveKoruRebalanceState({
            ...store.getKoruRebalanceState(),
            lastAutoOutcome: outcome,
            lastAutoAt: bt,
            lastAutoMessage: msg,
            lastPositionCheck: { ...remoteCheck.check, availableMarginUsd: avail },
            lastBlockedCheck: { nyDate, outcome, at: bt, configRevision: config.revision },
          });
          const dedupKey = `koru:rebalance-blocked:${nyDate}:${outcome}`;
          if (!store.wasAlertSentRecently(dedupKey, 24 * 3_600_000, bt)) {
            handoffDedupAlert({
              category: 'exdiv-arb-fault',
              key: dedupKey,
              text: `【KORU/EWY 自动加多护栏拦截 · ${nyDate}】${msg}；本次未发单且不锁仓，请视情况补充保证金、调高 EWY 上限，或手动减空/止盈 KORUUSDT。`,
              nowMs: bt,
              expiresAt: bt + 24 * 3_600_000,
              opportunityGated: false,
              failedInCurrentTick: failedAlertKeys,
            });
          }
          return { outcome, message: msg };
        };

        if (!isAdd) {
          // 减多永远放行，跳过全部加多护栏，严格钳制防清零/反手开空
          const desiredQty = floorStep(Math.abs(rawDeltaUsd) / ewyIdx, ewyStep);
          const safeBase = min(pos.leg2Qty, remoteCheck.remoteLeg2QtyText);
          const maxReduceRaw = cmp(safeBase, ewyStep) > 0 ? sub(safeBase, ewyStep) : '0';
          const maxReduceQty = floorToStep(maxReduceRaw, ewyStep);
          targetDeltaQty = cmp(desiredQty, maxReduceQty) > 0 ? maxReduceQty : desiredQty;
          if (units(targetDeltaQty) <= 0n) {
            const msg = '可减多 EWY 股数不足最小步长（须至少保留 1 个步长），本轮保持持有';
            store.saveKoruRebalanceState({
              ...store.getKoruRebalanceState(),
              lastAutoOutcome: 'skipped_hold',
              lastAutoAt: now(),
              lastAutoMessage: msg,
              lastPositionCheck: remoteCheck.check,
            });
            return { outcome: 'skipped_hold', message: msg };
          }
        } else {
          // 加多三道硬护栏
          const koruView = buildKoruMonitorView(settings, store.listActivePositions(), now(), { koruQuote: koruQ, ewyQuote: ewyQ });
          if (config.pauseAddAboveDiscountRealizedPct > 0
            && !koruView.holdingsStale
            && koruView.market.discountRealizedPct !== null
            && koruView.market.discountRealizedPct >= config.pauseAddAboveDiscountRealizedPct) {
            return recordGuardrailBlock(
              'blocked_discount',
              `贴水兑现进度 ${koruView.market.discountRealizedPct.toFixed(1)}% 达到暂停加多阈值 ${config.pauseAddAboveDiscountRealizedPct}%`,
              null,
            );
          }
          const fundingBlock = fundingPauseReason(koruView.market.dailySyntheticFundingCostBp, config.pauseAddAboveDailyFundingBp);
          if (fundingBlock) return recordGuardrailBlock('blocked_funding', fundingBlock, null);
          availableMarginUsd = await readAvailableMarginForAdd(signal);
          if (availableMarginUsd === null || availableMarginUsd < config.minAvailableMarginUsd) {
            const msg = availableMarginUsd === null
              ? '无法读取币安可用保证金余额，暂停自动加多 EWY'
              : `币安可用保证金 $${availableMarginUsd.toFixed(2)} 低于底线 $${config.minAvailableMarginUsd}，暂停自动加多 EWY`;
            return recordGuardrailBlock('blocked_margin', msg, availableMarginUsd);
          }

          const baseNotional = pos.initialLeg2NotionalUsd ?? (pos.notionalLeg1Usd * 3);
          const multCap = baseNotional * config.maxEwyMultiplierOfBase;
          effectiveCapUsd = round2(config.maxEwyNotionalUsd > 0 ? Math.min(config.maxEwyNotionalUsd, multCap) : multCap);
          const headroomUsd = effectiveCapUsd - currentEwyNotionalUsd;
          if (headroomUsd < config.minDeltaUsd) {
            return recordGuardrailBlock(
              'blocked_cap',
              `EWY 当前名义 $${currentEwyNotionalUsd.toFixed(2)} 已达上限 $${effectiveCapUsd.toFixed(2)}（剩余额度 $${Math.max(0, headroomUsd).toFixed(2)}）`,
              availableMarginUsd,
            );
          }
          let targetAddUsd = rawDeltaUsd;
          if (targetAddUsd > headroomUsd) {
            targetAddUsd = headroomUsd;
            cappedAtUsd = effectiveCapUsd;
          }
          targetDeltaQty = floorStep(targetAddUsd / ewyIdx, ewyStep);
          const refPrice = ewyQ.ask;
          if (units(targetDeltaQty) <= 0n || belowMinQty(targetDeltaQty, ewyQ.minQty)
            || (ewyQ.minNotional && Number(targetDeltaQty) * refPrice < ewyQ.minNotional)) {
            if (cappedAtUsd !== null) {
              return recordGuardrailBlock('blocked_cap', `EWY 上限剩余额度不足最小下单量（上限 $${effectiveCapUsd.toFixed(2)}）`, availableMarginUsd);
            }
            const msg = 'EWY 目标加多数量低于最小下单量，本轮保持持有';
            store.saveKoruRebalanceState({
              ...store.getKoruRebalanceState(),
              lastAutoOutcome: 'skipped_hold',
              lastAutoAt: now(),
              lastAutoMessage: msg,
              lastPositionCheck: { ...remoteCheck.check, availableMarginUsd },
            });
            return { outcome: 'skipped_hold', message: msg };
          }
        }

        try {
          const res = await runRebalanceSlices({
            source: 'auto',
            pos,
            event,
            nyDate,
            side,
            reduceOnly,
            targetDeltaQty,
            cappedAtUsd,
            koruIndexPrice: koruIdx,
            ewyIndexPrice: ewyIdx,
            initialEwyQuote: ewyQ,
            initialKoruQuote: koruQ,
            quoteValidUntil,
            positionCheck: { ...remoteCheck.check, availableMarginUsd },
            requestId: randomUUID(),
            subject: 'auto-rebalance',
            payloadHash: null,
            expectedAccounts: keys,
            expectedPositionHash: expectedPosHash,
            expectedSettingsRevision: settings.revision,
            expectedConfigRevision: config.revision,
            signal,
          });
          return { outcome: res.outcome, job: res.job, position: res.position, message: res.job.message ?? undefined };
        } catch (err) {
          if (err instanceof ContractError) {
            const ct = now();
            if (err.code === 'quote_stale' || err.code === 'preview_expired') {
              store.saveKoruRebalanceState({
                ...store.getKoruRebalanceState(),
                lastAutoOutcome: 'skipped_index',
                lastAutoAt: ct,
                lastAutoMessage: err.message,
              });
              return { outcome: 'skipped_index', message: err.message };
            }
            if (err.code === 'external_conflict' || err.code === 'multiple_open_positions'
              || err.code === 'shared_binance_symbol' || err.code.startsWith('l205_')) {
              const outcome: KoruRebalanceOutcome = (err.code === 'external_conflict' || err.code.startsWith('l205_'))
                ? 'blocked_l205'
                : 'blocked_multi_pos';
              store.saveKoruRebalanceState({
                ...store.getKoruRebalanceState(),
                lastAutoOutcome: outcome,
                lastAutoAt: ct,
                lastAutoMessage: err.message,
                lastBlockedCheck: { nyDate, outcome, at: ct, configRevision: config.revision },
              });
              return { outcome, message: err.message };
            }
            return { outcome: 'skipped', message: err.message };
          }
          throw err;
        }
      })());
    } finally {
      autoRebalanceRunning = false;
    }
  }

  async function syncPositionFromRemote(positionId: string, requestId: string, subject: string, signal: AbortSignal): Promise<ExDivPosition> {
    const pHash = hashPayload({ positionId });
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== pHash || pending.action !== 'sync-remote') {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result as Promise<ExDivPosition>;
    }
    const replayed = idempotentReplay(requestId, subject, 'sync-remote', pHash);
    if (replayed) return replayed as ExDivPosition;

    try {
      const run = (async (): Promise<ExDivPosition> => {
        const pos = store.getPosition(positionId);
        if (!pos) throw new ContractError(404, 'position_not_found', '持仓不存在');
        if (pos.mode !== 'live') {
          throw new ContractError(409, 'not_live', '只有实盘持仓支持按币安实仓同步恢复');
        }
        if (pos.status !== 'attention') {
          throw new ContractError(409, 'not_attention', '只有处于「待人工核对」状态的持仓才能按实仓同步恢复');
        }
        if (pos.leg1Venue !== 'binance' || pos.leg2Venue !== 'binance') {
          throw new ContractError(409, 'unsupported_venue', '仅双腿均为 Binance 的实盘持仓支持按币安实仓同步恢复');
        }
        if (busyPositions.has(positionId)) {
          throw new ContractError(409, 'position_busy', '该持仓正在核单或处理中，请稍候');
        }
        const canSettleJobOnRemoteSync = (j: ExDivJob, at: number): boolean =>
          j.positionId === positionId
          && j.status === 'attention'
          && j.legs.every(l => (l.status !== 'submitted' && l.status !== 'uncertain') || isBoundedNotFoundLeg(l, j, at));
        const preInFlightForPos = store.listInFlightJobs().filter(j => j.positionId === positionId);
        const preCheckAt = now();
        if (preInFlightForPos.some(j => !canSettleJobOnRemoteSync(j, preCheckAt))) {
          throw new ContractError(409, 'unsettled_job', '该持仓仍存在未决或尚未核清的异常任务，请先点击「核单」收口后再同步实仓');
        }
        const settleablePreIds = new Set(preInFlightForPos.map(j => j.id));
        const exclusiveConflict = checkExclusiveBinancePosition(pos, settleablePreIds, 'close');
        if (exclusiveConflict) {
          throw new ContractError(409, exclusiveConflict.code, exclusiveConflict.reason);
        }
        const resolved = resolveBn();
        if (!resolved) {
          throw new ContractError(409, 'binance_not_ready', 'Binance 账户凭据不可用');
        }
        const storedKey = store.getAccountKey('binance');
        if (storedKey !== null && resolved.key !== storedKey) throw accountMismatch();
        if (!binance.readAccountSnapshot) {
          throw new ContractError(503, 'remote_position_unavailable', 'Binance 实仓查询适配未就绪');
        }
        const prePosHash = hashPayload(pos);
        const preBnKey = resolved.key;

        busyPositions.add(positionId);
        try {
          const snapshot = await binance.readAccountSnapshot({
            binding: resolved.binding,
            credentials: resolved.credentials,
            symbols: [pos.leg1Symbol, pos.leg2Symbol],
            signal,
          });
          const activeOrders = snapshot.openOrders.filter(o => o.symbol === pos.leg1Symbol || o.symbol === pos.leg2Symbol);
          if (activeOrders.length > 0) {
            throw new ContractError(409, 'remote_open_orders', `币安远端仍有 ${activeOrders.length} 笔活动挂单，请先撤单后再同步`);
          }
          const rev1 = positionOf(snapshot, pos.leg1Symbol, oppositeSide(pos.leg1Side));
          const rev2 = positionOf(snapshot, pos.leg2Symbol, oppositeSide(pos.leg2Side));
          if (units(rev1) > 0n || units(rev2) > 0n) {
            throw new ContractError(409, 'remote_reverse_position', `币安远端存在反向持仓（${pos.leg1Symbol} ${rev1} / ${pos.leg2Symbol} ${rev2}），拒绝同步`);
          }
          const remote1 = positionOf(snapshot, pos.leg1Symbol, pos.leg1Side);
          const remote2 = positionOf(snapshot, pos.leg2Symbol, pos.leg2Side);
          if (units(remote1) <= 0n || units(remote2) <= 0n) {
            throw new ContractError(409, 'remote_position_missing', `币安远端缺少有效双腿持仓（${pos.leg1Symbol}=${remote1}, ${pos.leg2Symbol}=${remote2}），若已清仓请使用「解除异常」`);
          }

          return store.transaction(() => {
            if (store.getTradeRequestAnySubject(requestId)) {
              throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
            }
            const latest = store.getPosition(positionId);
            if (!latest || latest.status !== 'attention') {
              throw new ContractError(409, 'not_attention', '持仓状态已变化，不再处于待人工核对状态');
            }
            if (hashPayload(latest) !== prePosHash) {
              throw new ContractError(409, 'position_changed', '同步期间持仓版本或数量已变更，请刷新后重试');
            }
            const t = now();
            const txInFlightForPos = store.listInFlightJobs().filter(j => j.positionId === positionId);
            if (txInFlightForPos.some(j => !canSettleJobOnRemoteSync(j, t))) {
              throw new ContractError(409, 'unsettled_job', '该持仓存在未决任务，请先核单');
            }
            const settleableTxIds = new Set(txInFlightForPos.map(j => j.id));
            const txConflict = checkExclusiveBinancePosition(latest, settleableTxIds, 'close');
            if (txConflict) {
              throw new ContractError(409, txConflict.code, txConflict.reason);
            }
            const latestBn = resolveBn();
            if (!latestBn || latestBn.key !== preBnKey || (store.getAccountKey('binance') !== null && latestBn.key !== store.getAccountKey('binance'))) {
              throw accountMismatch();
            }
            const oldLeg1Num = Number(latest.leg1Qty);
            const leg1Changed = cmp(remote1, latest.leg1Qty) !== 0;
            const nextInitialLeg2NotionalUsd = leg1Changed
              ? (latest.initialLeg2NotionalUsd !== undefined && oldLeg1Num > 0
                  ? round2(latest.initialLeg2NotionalUsd * (Number(remote1) / oldLeg1Num))
                  : round2(Number(remote2) * latest.leg2EntryPrice))
              : latest.initialLeg2NotionalUsd;
            const next: ExDivPosition = {
              ...latest,
              status: cross ? 'attention' : 'open',
              leg1Qty: remote1,
              leg2Qty: remote2,
              notionalLeg1Usd: round2(Number(remote1) * latest.leg1EntryPrice),
              ...(nextInitialLeg2NotionalUsd !== undefined ? { initialLeg2NotionalUsd: nextInitialLeg2NotionalUsd } : {}),
              revision: (latest.revision ?? 0) + 1,
              attentionReason: cross ? '已同步旧账户持仓，仍需原账户核对交接' : null,
              updatedAt: t,
            };
            store.upsertPosition(next);
            for (const j of txInFlightForPos) {
              const settledLegs = j.legs.map(l => (isBoundedNotFoundLeg(l, j, t)
                ? { ...l, status: 'canceled' as const, error: '已按币安实仓同步确认未成交', updatedAt: t }
                : l));
              store.upsertJob({
                ...j,
                legs: settledLegs,
                status: 'failed',
                message: '已按币安实仓同步恢复持仓，原异常任务收口',
                updatedAt: t,
              });
            }
            if (latest.leg1Symbol === 'KORUUSDT' && latest.leg2Symbol === 'EWYUSDT') {
              const prevState = store.getKoruRebalanceState();
              store.saveKoruRebalanceState({
                ...prevState,
                lastPositionCheck: {
                  checkedAt: t,
                  ok: true,
                  localKoruShortQty: Number(remote1),
                  remoteKoruShortQty: Number(remote1),
                  localEwyLongQty: Number(remote2),
                  remoteEwyLongQty: Number(remote2),
                  availableMarginUsd: prevState.lastPositionCheck?.availableMarginUsd ?? null,
                  reason: '已按币安实仓同步并恢复 open',
                },
              });
            }
            recordAccepted(requestId, subject, 'sync-remote', 'position', next.id, next, pHash);
            return next;
          });
        } finally {
          busyPositions.delete(positionId);
        }
      })();
      pendingConfirmations.set(requestId, { subject, hash: pHash, action: 'sync-remote', result: run });
      return await run;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'sync-remote', pHash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  async function reconcilePosition(positionId: string, requestId: string, subject: string, signal: AbortSignal): Promise<ExDivPosition> {
    const pHash = hashPayload({ positionId });
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== pHash || pending.action !== 'reconcile') {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result as Promise<ExDivPosition>;
    }
    const replayed = idempotentReplay(requestId, subject, 'reconcile', pHash);
    if (replayed) return replayed as ExDivPosition;

    try {
      const run = (async (): Promise<ExDivPosition> => {
        const pos = store.getPosition(positionId);
        if (!pos) throw new ContractError(404, 'position_not_found', '持仓不存在');
        if (pos.status !== 'attention') {
          throw new ContractError(409, 'not_attention', '当前持仓不处于待核对异常状态，无需查单核对');
        }
        if (busyPositions.has(positionId)) {
          throw new ContractError(409, 'position_busy', '该持仓正在核单或解除中，请稍候');
        }
        busyPositions.add(positionId);
        try {
          const prePosHash = hashPayload(pos);
          const usesBn = pos.mode === 'live' && (pos.leg1Venue === 'binance' || pos.leg2Venue === 'binance');
          const usesHl = pos.mode === 'live' && (pos.leg1Venue === 'hyperliquid-xyz' || pos.leg2Venue === 'hyperliquid-xyz');
          const preBnKey = usesBn ? (resolveBn()?.key ?? null) : null;
          const preHlKey = usesHl ? (resolveXyzForRead()?.key ?? null) : null;
          const relatedJob = store.findLatestJobForPosition(positionId);
          if (!relatedJob || (relatedJob.status !== 'attention' && relatedJob.status !== 'running' && relatedJob.status !== 'pending')) {
            // 无未决异常任务（如实仓核对失配标 attention）：重查币安实仓，若已恢复容差内且无挂单且币安合约唯一归属则自动回 open
            if (cross && pos.mode === 'live') throw nativeDisabled();
            if (pos.mode === 'live' && pos.leg1Venue === 'binance' && pos.leg2Venue === 'binance' && binance.readAccountSnapshot) {
              const preConflict = checkExclusiveBinancePosition(pos, undefined, 'close');
              if (preConflict) {
                return store.transaction(() => {
                  if (store.getTradeRequestAnySubject(requestId)) {
                    throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
                  }
                  const latestPos = store.getPosition(positionId);
                  if (!latestPos || latestPos.status !== 'attention') {
                    const out = latestPos ?? pos;
                    recordAccepted(requestId, subject, 'reconcile', 'position', out.id, out, pHash);
                    return out;
                  }
                  const kept: ExDivPosition = {
                    ...latestPos,
                    attentionReason: `无法按币安实仓自动恢复：${preConflict.reason}；请先平仓/核清冲突合约或人工处置`,
                    updatedAt: now(),
                  };
                  store.upsertPosition(kept);
                  recordAccepted(requestId, subject, 'reconcile', 'position', kept.id, kept, pHash);
                  return kept;
                });
              }
              const cfg = store.getKoruRebalanceConfig();
              const [step1, step2] = await Promise.all([
                resolveBinanceStepSize(pos.leg1Symbol, signal),
                resolveBinanceStepSize(pos.leg2Symbol, signal),
              ]);
              const remoteCheck = await checkBinanceRemotePosition({
                pos,
                tolPct: cfg.positionMismatchTolerancePct,
                leg1StepSize: step1,
                leg2StepSize: step2,
                signal,
              });
              return store.transaction(() => {
                if (store.getTradeRequestAnySubject(requestId)) {
                  throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
                }
                const latestPos = store.getPosition(positionId);
                if (!latestPos || latestPos.status !== 'attention') {
                  const out = latestPos ?? pos;
                  recordAccepted(requestId, subject, 'reconcile', 'position', out.id, out, pHash);
                  return out;
                }
                if (hashPayload(latestPos) !== prePosHash) {
                  throw new ContractError(409, 'position_changed', '核单期间持仓版本或数量已变更，请刷新后重试');
                }
                const latestJobNow = store.findLatestJobForPosition(positionId);
                if (latestJobNow && (latestJobNow.status === 'attention' || latestJobNow.status === 'running' || latestJobNow.status === 'pending')) {
                  throw new ContractError(409, 'position_changed', '核单期间出现新的未决任务，请刷新后重试');
                }
                const curBn = resolveBn();
                const storedBnKey = store.getAccountKey('binance');
                if ((preBnKey !== null && (!curBn || curBn.key !== preBnKey))
                  || (storedBnKey !== null && curBn !== null && curBn.key !== storedBnKey)) {
                  throw accountMismatch();
                }
                const t = now();
                const isKoruPos = latestPos.leg1Symbol === 'KORUUSDT' && latestPos.leg2Symbol === 'EWYUSDT';
                const txConflict = checkExclusiveBinancePosition(latestPos, undefined, 'close');
                if (txConflict) {
                  const kept: ExDivPosition = {
                    ...latestPos,
                    attentionReason: `无法按币安实仓自动恢复：${txConflict.reason}；请先平仓/核清冲突合约或人工处置`,
                    updatedAt: t,
                  };
                  store.upsertPosition(kept);
                  recordAccepted(requestId, subject, 'reconcile', 'position', kept.id, kept, pHash);
                  return kept;
                }
                if (remoteCheck.ok) {
                  const restored: ExDivPosition = {
                    ...latestPos,
                    status: 'open',
                    attentionReason: null,
                    revision: (latestPos.revision ?? 0) + 1,
                    updatedAt: t,
                  };
                  store.upsertPosition(restored);
                  if (isKoruPos) {
                    const prevState = store.getKoruRebalanceState();
                    store.saveKoruRebalanceState({ ...prevState, lastPositionCheck: remoteCheck.check });
                  }
                  recordAccepted(requestId, subject, 'reconcile', 'position', restored.id, restored, pHash);
                  return restored;
                }
                if (isKoruPos) {
                  const prevState = store.getKoruRebalanceState();
                  store.saveKoruRebalanceState({ ...prevState, lastPositionCheck: remoteCheck.check });
                }
                recordAccepted(requestId, subject, 'reconcile', 'position', latestPos.id, latestPos, pHash);
                return latestPos;
              });
            }
            return store.transaction(() => {
              if (store.getTradeRequestAnySubject(requestId)) {
                throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
              }
              const latestPos = store.getPosition(positionId) ?? pos;
              recordAccepted(requestId, subject, 'reconcile', 'position', latestPos.id, latestPos, pHash);
              return latestPos;
            });
          }

          const preJobId = relatedJob.id;
          const preJobUpdatedAt = relatedJob.updatedAt;
          const preJobStatus = relatedJob.status;

          for (const leg of relatedJob.legs) {
            if (leg.status === 'uncertain' || leg.status === 'submitted') {
              applyReport(leg, await queryLegStatus(leg, leg.lastSentAt ?? relatedJob.createdAt, signal));
            }
          }

          // L039 有界收敛（#43 P1-1 / #48 P0-1, P0-2, P0-3）：当全部未决腿均满足「间隔连续 >=3 次确认查无此单 + 单腿已过有效期」时，
          // 叠加交易所实仓（严格 <= step/2 绝对容差，禁用百分比容差）与零挂单校验；确认无冲突后方可收敛为 canceled。
          const boundedNotFoundVerifiedIds = new Set<string>();
          const stillUncertain = relatedJob.legs.filter(l => l.status === 'uncertain' || l.status === 'submitted');
          // L084：只减意图和实际子单须一致。两次独占检查共用原任务的动作，不能按核单入口一律放宽。
          const reduction = relatedJob.action === 'close' || (relatedJob.action === 'rebalance'
            && relatedJob.rebalanceStart?.side === 'short' && pos.leg2Side === 'long');
          const recoveryAction = reduction && relatedJob.legs.every(l => l.reduceOnly === true) ? 'close' : 'open';
          const checkTime = now();
          if (pos.mode === 'live' && stillUncertain.length > 0 && stillUncertain.every(l => isBoundedNotFoundLeg(l, relatedJob, checkTime))) {
            const ownJobSet = new Set([relatedJob.id]);
            if (relatedJob.action === 'rebalance' && relatedJob.rebalanceStart
              && !checkExclusiveBinancePosition(pos, ownJobSet, recoveryAction) && binance.readAccountSnapshot) {
              const [step1, step2] = await Promise.all([
                resolveBinanceStepSize(pos.leg1Symbol, signal),
                resolveBinanceStepSize(pos.leg2Symbol, signal),
              ]);
              const expectedPos = applyRebalanceFills(pos, relatedJob.rebalanceStart, relatedJob.legs, checkTime).position;
              const remoteCheck = await checkBinanceRemotePosition({
                pos: expectedPos,
                tolPct: 0,
                leg1StepSize: step1,
                leg2StepSize: step2,
                strictHalfStep: true,
                signal,
              });
              if (remoteCheck.ok) {
                for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
              }
            } else if (relatedJob.action !== 'rebalance' && pos.leg1Venue === 'binance' && pos.leg2Venue === 'binance'
              && !checkExclusiveBinancePosition(pos, ownJobSet, recoveryAction) && binance.readAccountSnapshot) {
              // L091：冷目录可能阻塞，等规则就绪后再核对原账户和最终实仓。
              const [step1, step2] = await Promise.all([
                resolveBinanceStepSize(pos.leg1Symbol, signal),
                resolveBinanceStepSize(pos.leg2Symbol, signal),
              ]);
              const resolved = resolveBn();
              const storedBnKey = store.getAccountKey('binance');
              if (resolved && resolved.key === preBnKey && (storedBnKey === null || resolved.key === storedBnKey)) {
                try {
                  const snapshot = await binance.readAccountSnapshot({
                    binding: resolved.binding,
                    credentials: resolved.credentials,
                    symbols: [pos.leg1Symbol, pos.leg2Symbol],
                    signal,
                  });
                  const activeOrders = snapshot.openOrders.filter(o => o.symbol === pos.leg1Symbol || o.symbol === pos.leg2Symbol);
                  const rev1 = positionOf(snapshot, pos.leg1Symbol, oppositeSide(pos.leg1Side));
                  const rev2 = positionOf(snapshot, pos.leg2Symbol, oppositeSide(pos.leg2Side));
                  if (step1 && step2 && activeOrders.length === 0 && units(rev1) === 0n && units(rev2) === 0n) {
                    const rem1Remote = positionOf(snapshot, pos.leg1Symbol, pos.leg1Side);
                    const rem2Remote = positionOf(snapshot, pos.leg2Symbol, pos.leg2Side);
                    const l1Check = relatedJob.legs.find(l => l.legIndex === 1);
                    const l2SumCheck = summarizeLeg2(relatedJob.legs);
                    if (relatedJob.action === 'open') {
                      if (units(l1Check?.filledQty ?? '0') === 0n && units(l2SumCheck.totalFilledQty) === 0n) {
                        if (units(rem1Remote) === 0n && units(rem2Remote) === 0n) {
                          for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
                        }
                      } else if (stillUncertain.every(l => l.legIndex === 2)
                        && matchesStrictHalfStep(l1Check?.filledQty ?? '0', rem1Remote, step1)
                        && matchesStrictHalfStep(l2SumCheck.totalFilledQty, rem2Remote, step2)) {
                        for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
                      }
                    } else if (relatedJob.action === 'close' && relatedJob.closeStart) {
                      const expectedRem1 = sub(relatedJob.closeStart.leg1Qty, l1Check?.filledQty ?? '0');
                      const expectedRem2 = sub(relatedJob.closeStart.leg2Qty, l2SumCheck.totalFilledQty);
                      if (matchesStrictHalfStep(expectedRem1, rem1Remote, step1)
                        && matchesStrictHalfStep(expectedRem2, rem2Remote, step2)) {
                        for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
                      }
                    }
                  }
                } catch {
                  // 远端实仓读取失败则保持 uncertain（fail-closed）
                }
              }
            } else if (relatedJob.action !== 'rebalance' && pos.leg1Venue === 'hyperliquid-xyz'
              && stillUncertain.every(l => l.legIndex === 1)) {
              const hlKey = resolveXyzForRead();
              if (hlKey && hlKey.key === store.getAccountKey('hyperliquid-xyz') && !hasHlSymbolOverlap(pos, ownJobSet)) {
                try {
                  // L091: wait for the catalog before acquiring the final account evidence.
                  const asset = await feed.resolveHlXyzAsset(pos.leg1Symbol, signal);
                  requireHlSizeDecimals(asset.szDecimals);
                  const [ch, openOrdersRaw] = await Promise.all([
                    hlClient.readClearinghouse(hlKey.credentials.address, signal),
                    hlClient.info({ type: 'frontendOpenOrders', user: hlKey.credentials.address, dex: 'xyz' }, signal),
                  ]);
                  const openOrdersValid = Array.isArray(openOrdersRaw)
                    && !(openOrdersRaw as Record<string, unknown>[]).some(o => {
                      if (!o || typeof o !== 'object') return true;
                      const coin = typeof o.coin === 'string' ? o.coin.trim() : '';
                      if (!coin) return true;
                      const cloid = typeof o.cloid === 'string' ? o.cloid.toLowerCase() : '';
                      return coin === pos.leg1Symbol
                        || stillUncertain.some(l => cloid !== '' && cloid === l.clientOrderId.toLowerCase());
                    });
                  const matched = ch.positions.find(p => p.coin === pos.leg1Symbol);
                  const sameSideQty = matched && matched.side === pos.leg1Side ? matched.size : '0';
                  const revSideQty = matched && matched.side !== pos.leg1Side ? matched.size : '0';
                  if (openOrdersValid && units(revSideQty) === 0n) {
                    if (relatedJob.action === 'open' && units(sameSideQty) === 0n) {
                      for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
                    } else if (relatedJob.action === 'close' && relatedJob.closeStart
                      // Old intents do not store their original step. Today's step may be coarser.
                      && units(relatedJob.closeStart.leg1Qty) === units(sameSideQty)) {
                      for (const l of stillUncertain) boundedNotFoundVerifiedIds.add(l.id);
                    }
                  }
                } catch {
                  // 远端 HL 持仓或挂单读取失败保持 uncertain（fail-closed）
                }
              }
            }
          }

          return store.transaction(() => {
            if (store.getTradeRequestAnySubject(requestId)) {
              throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
            }
            // L091 / P0-3: 异步查单与实仓核对返回后，在写事务内重新核验持仓版本、关联任务、磁盘凭据与 L205 独占状态
            const latestPos = store.getPosition(positionId);
            if (!latestPos || latestPos.status !== 'attention') {
              const out = latestPos ?? pos;
              recordAccepted(requestId, subject, 'reconcile', 'position', out.id, out, pHash);
              return out;
            }
            if (hashPayload(latestPos) !== prePosHash) {
              throw new ContractError(409, 'position_changed', '核单期间持仓版本或数量已变更，请刷新后重试');
            }
            const latestJob = store.findLatestJobForPosition(positionId);
            if (!latestJob || latestJob.id !== preJobId || latestJob.updatedAt !== preJobUpdatedAt || latestJob.status !== preJobStatus) {
              throw new ContractError(409, 'position_changed', '核单期间关联任务状态已变更，请刷新后重试');
            }
            if (usesBn) {
              const curBn = resolveBn();
              const storedBnKey = store.getAccountKey('binance');
              if ((preBnKey !== null && (!curBn || curBn.key !== preBnKey))
                || (boundedNotFoundVerifiedIds.size > 0 && !curBn)
                || (storedBnKey !== null && curBn !== null && curBn.key !== storedBnKey)) {
                throw accountMismatch();
              }
            }
            if (usesHl) {
              const curHl = resolveXyzForRead();
              const storedHlKey = store.getAccountKey('hyperliquid-xyz');
              if ((preHlKey !== null && (!curHl || curHl.key !== preHlKey))
                || (boundedNotFoundVerifiedIds.size > 0 && !curHl)
                || (storedHlKey !== null && curHl !== null && curHl.key !== storedHlKey)) {
                throw accountMismatch();
              }
            }

            const t = now();
            if (boundedNotFoundVerifiedIds.size > 0) {
              const ownJobSet = new Set([relatedJob.id]);
              const bnOverlap = usesBn && checkExclusiveBinancePosition(latestPos, ownJobSet, recoveryAction) !== null;
              const hlOverlap = usesHl && hasHlSymbolOverlap(latestPos, ownJobSet);
              if (bnOverlap || hlOverlap) {
                boundedNotFoundVerifiedIds.clear();
              }
            }
            if (boundedNotFoundVerifiedIds.size > 0) {
              for (const leg of relatedJob.legs) {
                if (boundedNotFoundVerifiedIds.has(leg.id) && isBoundedNotFoundLeg(leg, relatedJob, t)) {
                  leg.status = 'canceled';
                  leg.error = '连续 3 次查无此单且已过有效期，经实仓核对确认未成交';
                  leg.updatedAt = t;
                  store.upsertJobLeg(leg);
                }
              }
            }

            if (relatedJob.action === 'rebalance') {
              const start = relatedJob.rebalanceStart;
              if (!start || start.positionId !== latestPos.id
                || relatedJob.eventId !== latestPos.eventId || relatedJob.mode !== latestPos.mode
                || relatedJob.legs.some(leg => leg.legIndex !== 2 || leg.venue !== latestPos.leg2Venue || leg.symbol !== latestPos.leg2Symbol || leg.side !== start.side)) {
                throw new ContractError(409, 'position_changed', '原调仓任务与持仓归属不一致，请人工核对');
              }
              const { position: appliedPos, totalFilledQty } = applyRebalanceFills(latestPos, start, relatedJob.legs, t, { bumpRevision: true });
              const allTerminal = relatedJob.legs.every(l => l.status !== 'uncertain' && l.status !== 'submitted' && l.status !== 'pending');
              let updatedPos: ExDivPosition;
              if (allTerminal && units(appliedPos.leg2Qty) > 0n) {
                relatedJob.status = units(totalFilledQty) > 0n ? 'completed' : 'failed';
                relatedJob.message = units(totalFilledQty) > 0n
                  ? `经查单核实 EWY 调仓累计成交 ${totalFilledQty} 股，已恢复持仓`
                  : '经查单核实 EWY 调仓未成交，已恢复持仓';
                updatedPos = { ...appliedPos, status: 'open', attentionReason: null, updatedAt: t };
              } else {
                const uncertainCount = relatedJob.legs.filter(l => l.status === 'uncertain' || l.status === 'submitted').length;
                updatedPos = {
                  ...appliedPos,
                  status: 'attention',
                  attentionReason: allTerminal
                    ? '核单后 EWY 剩余持仓为 0，请核对交易所实仓后人工处置'
                    : `EWY 调仓核单仍有 ${uncertainCount} 笔未决（累计已确认成交 ${totalFilledQty} 股），请稍后重试核单或人工处置`,
                  updatedAt: t,
                };
              }
              relatedJob.updatedAt = t;
              store.upsertPosition(updatedPos);
              store.upsertJob(relatedJob);
              recordAccepted(requestId, subject, 'reconcile', 'position', updatedPos.id, updatedPos, pHash);
              return updatedPos;
            }

            const l1 = relatedJob.legs.find(l => l.legIndex === 1);
            const l2Sum = summarizeLeg2(relatedJob.legs);
            const l2 = l2Sum.last;
            const closing = relatedJob.action === 'close';
            if (relatedJob.eventId !== latestPos.eventId || relatedJob.mode !== latestPos.mode
              || relatedJob.legs.some(leg => {
                const first = leg.legIndex === 1;
                const openSide = first ? latestPos.leg1Side : latestPos.leg2Side;
                return leg.venue !== (first ? latestPos.leg1Venue : latestPos.leg2Venue)
                  || leg.symbol !== (first ? latestPos.leg1Symbol : latestPos.leg2Symbol)
                  || leg.reduceOnly !== closing || (closing ? leg.side === openSide : leg.side !== openSide);
              })) {
              throw new ContractError(409, 'position_changed', '原任务与持仓归属不一致，请人工核对');
            }
            let updatedPos: ExDivPosition = { ...latestPos, ...remainingAfterClose(relatedJob, l1, l2), updatedAt: t };
            const l1FilledNum = l1 ? Number(l1.filledQty) : 0;
            const l2FilledNum = Number(l2Sum.totalFilledQty);
            const l1PriceNum = l1?.avgPrice ? Number(l1.avgPrice) : null;
            const l2PriceNum = l2Sum.avgPrice ?? (l2?.avgPrice ? Number(l2.avgPrice) : null);
            const start = relatedJob.closeStart ?? latestPos;
            const fullExit = l1 && l2Sum.legs.length > 0 && cmp(start.leg1Qty, l1.filledQty) === 0 && cmp(start.leg2Qty, l2Sum.totalFilledQty) === 0;
            const partialExit = relatedJob.closeStart && l1 && (l1.status === 'partial' || l1.status === 'filled')
              && units(updatedPos.leg1Qty) > 0n && units(updatedPos.leg2Qty) > 0n;
            if (l1 && l2 && (l1.status === 'filled' || l1.status === 'partial') && l2Sum.fullyFilled
              && (!closing || fullExit || partialExit)) {
              relatedJob.status = 'completed';
              relatedJob.message = '经查单核实两腿均已成交';
              if (relatedJob.action === 'open') {
                const p1 = l1PriceNum ?? updatedPos.leg1EntryPrice;
                const p2 = l2PriceNum ?? updatedPos.leg2EntryPrice;
                const addedInitialLeg2 = round2(l2FilledNum * (relatedJob.openLeg2IndexPrice ?? p2));
                const resolvedOpenPos: ExDivPosition = {
                  ...updatedPos,
                  status: 'open',
                  leg1Qty: l1.filledQty,
                  leg2Qty: l2Sum.totalFilledQty,
                  leg1EntryPrice: p1,
                  leg2EntryPrice: p2,
                  notionalLeg1Usd: round2(l1FilledNum * p1),
                  initialLeg2NotionalUsd: addedInitialLeg2,
                  mergedSlices: 1,
                  revision: (latestPos.revision ?? 0) + 1,
                  attentionReason: null,
                  updatedAt: t,
                };
                const primary = store.findOpenPositionForMerge({
                  eventId: latestPos.eventId,
                  mode: latestPos.mode,
                  path: latestPos.path,
                  leg1Venue: latestPos.leg1Venue,
                  leg1Symbol: latestPos.leg1Symbol,
                  leg1Side: latestPos.leg1Side,
                  leg2Venue: latestPos.leg2Venue,
                  leg2Symbol: latestPos.leg2Symbol,
                  leg2Side: latestPos.leg2Side,
                  shadowDividend: latestPos.shadowDividend,
                  excludePositionId: latestPos.id,
                });
                if (primary) {
                  const evtRatio = store.getEvent(primary.eventId)?.leg2.notionalRatio ?? 3;
                  const mergedPrimary = mergeOpenPositionIntoPrimary(primary, resolvedOpenPos, evtRatio);
                  const closedTempPos: ExDivPosition = {
                    ...latestPos,
                    status: 'closed',
                    leg1Qty: '0',
                    leg2Qty: '0',
                    notionalLeg1Usd: 0,
                    attentionReason: null,
                    closedAt: t,
                    updatedAt: t,
                    revision: (latestPos.revision ?? 0) + 1,
                  };
                  relatedJob.positionId = mergedPrimary.id;
                  relatedJob.updatedAt = t;
                  store.upsertPosition(mergedPrimary);
                  store.upsertPosition(closedTempPos);
                  store.upsertJob(relatedJob);
                  recordAccepted(requestId, subject, 'reconcile', 'position', mergedPrimary.id, mergedPrimary, pHash);
                  return mergedPrimary;
                }
                relatedJob.updatedAt = t;
                store.upsertPosition(resolvedOpenPos);
                store.upsertJob(relatedJob);
                recordAccepted(requestId, subject, 'reconcile', 'position', resolvedOpenPos.id, resolvedOpenPos, pHash);
                return resolvedOpenPos;
              } else {
                const c1 = l1PriceNum ?? updatedPos.leg1EntryPrice;
                const c2 = l2PriceNum ?? updatedPos.leg2EntryPrice;
                const s1 = updatedPos.leg1Side === 'long' ? 1 : -1;
                const s2 = updatedPos.leg2Side === 'long' ? 1 : -1;
                const realized = Math.round((
                  (updatedPos.realizedPnlUsd ?? 0)
                  + s1 * (c1 - updatedPos.leg1EntryPrice) * l1FilledNum
                  + s2 * (c2 - updatedPos.leg2EntryPrice) * l2FilledNum
                ) * 100) / 100;
                const preLeg1Num = Number(start.leg1Qty);
                const scaledInitLeg2 = !fullExit && updatedPos.initialLeg2NotionalUsd !== undefined && preLeg1Num > 0
                  ? round2(updatedPos.initialLeg2NotionalUsd * (Number(updatedPos.leg1Qty) / preLeg1Num))
                  : updatedPos.initialLeg2NotionalUsd;
                updatedPos = {
                  ...updatedPos,
                  ...(fullExit ? {
                    status: 'closed' as const,
                    leg1ClosePrice: c1, leg2ClosePrice: c2, closedAt: t,
                  } : {
                    status: 'open' as const,
                    notionalLeg1Usd: Math.round(Number(updatedPos.leg1Qty) * updatedPos.leg1EntryPrice * 100) / 100,
                    ...(scaledInitLeg2 !== undefined ? { initialLeg2NotionalUsd: scaledInitLeg2 } : {}),
                  }),
                  realizedPnlUsd: realized,
                  attentionReason: null,
                };
              }
            } else if (l1 && (l1.status === 'canceled' || l1.status === 'rejected') && l1FilledNum === 0
              && l2Sum.allZeroTerminal) {
              relatedJob.status = 'failed';
              relatedJob.message = '经查单核实两腿均未成交，已解除异常锁定';
              updatedPos = {
                ...updatedPos,
                status: relatedJob.action === 'open' ? 'closed' : 'open',
                attentionReason: null,
                ...(relatedJob.action === 'open' ? { closedAt: t, realizedPnlUsd: 0 } : {}),
              };
            } else {
              // 同步已核实的部分/单腿成交数量与均价，避免页面展示 0 掩盖真实裸露敞口（BP1-5）
              if (relatedJob.action === 'open') {
                if (l1 && l1FilledNum > 0) {
                  updatedPos.leg1Qty = l1.filledQty;
                  if (l1PriceNum !== null) updatedPos.leg1EntryPrice = l1PriceNum;
                  updatedPos.notionalLeg1Usd = Math.round(l1FilledNum * updatedPos.leg1EntryPrice * 100) / 100;
                }
                if (l2FilledNum > 0) {
                  updatedPos.leg2Qty = l2Sum.totalFilledQty;
                  if (l2PriceNum !== null) updatedPos.leg2EntryPrice = l2PriceNum;
                }
              }
              updatedPos.attentionReason = `最新查单结果：Leg1=${l1?.status ?? 'unknown'}(${l1?.filledQty ?? '0'})，Leg2=${l2?.status ?? 'unknown'}(${l2Sum.totalFilledQty})；若已在交易所手工平仓/补对冲，请点击「按币安实仓同步」或「解除异常」`;
            }
            if (cross && updatedPos.mode === 'live' && updatedPos.status === 'open') {
              updatedPos.status = 'attention';
              updatedPos.attentionReason = '原单已核实，旧实仓需在原账户核对交接';
            }
            relatedJob.updatedAt = t;
            store.upsertPosition(updatedPos);
            store.upsertJob(relatedJob);
            recordAccepted(requestId, subject, 'reconcile', 'position', updatedPos.id, updatedPos, pHash);
            return updatedPos;
          });
        } finally {
          busyPositions.delete(positionId);
        }
      })();
      pendingConfirmations.set(requestId, { subject, hash: pHash, action: 'reconcile', result: run });
      return await run;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, 'reconcile', pHash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  function hasUnsettledJobForDismiss(posId: string, at: number): boolean {
    const jobs = store.listInFlightJobs().filter(j => j.positionId === posId);
    return jobs.some(j =>
      j.status !== 'attention'
      || j.legs.some(l => (l.status === 'submitted' || l.status === 'uncertain') && !isBoundedNotFoundLeg(l, j, at)),
    );
  }

  function commitDismissPosition(
    positionId: string,
    requestId: string,
    subject: string,
    pHash: string,
    note: string | undefined,
    expectedPosHash?: string,
  ): ExDivPosition {
    return store.transaction(() => {
      const replayedInTx = idempotentReplay(requestId, subject, 'dismiss', pHash);
      if (replayedInTx) return replayedInTx as ExDivPosition;
      if (store.getTradeRequestAnySubject(requestId)) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      const pos = store.getPosition(positionId);
      if (!pos) throw new ContractError(404, 'position_not_found', '持仓不存在');
      if (pos.status !== 'attention') {
        throw new ContractError(409, 'not_attention', '只有处于「待人工核对」状态的记录才能执行解除异常');
      }
      if (expectedPosHash !== undefined && hashPayload(pos) !== expectedPosHash) {
        throw new ContractError(409, 'position_changed', '核验期间持仓记录已变更，请刷新后重试');
      }
      const t = now();
      if (pos.mode === 'live' && hasUnsettledJobForDismiss(pos.id, t)) {
        throw new ContractError(409, 'unsettled_job', '该实盘持仓仍存在未核清的在途委托，请先点击「核单」确认委托终态后再解除异常');
      }
      const updated: ExDivPosition = {
        ...pos,
        status: 'closed',
        attentionReason: note ? `已人工解除：${sanitizeErrorText(note, 120)}` : '已由人工确认处理并解除锁定',
        closedAt: t,
        updatedAt: t,
      };
      const jobs = store.listInFlightJobs().filter(j => j.positionId === pos.id);
      store.upsertPosition(updated);
      for (const j of jobs) {
        store.upsertJob({ ...j, status: 'failed', message: updated.attentionReason, updatedAt: t });
      }
      recordAccepted(requestId, subject, 'dismiss', 'position', updated.id, updated, pHash);
      return updated;
    });
  }

  function dismissPosition(
    positionId: string,
    requestId: string,
    subject: string,
    note?: string,
    signal?: AbortSignal,
  ): ExDivPosition | Promise<ExDivPosition> {
    const pHash = hashPayload({ positionId, note: note ?? null });
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== pHash || pending.action !== 'dismiss') {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result as Promise<ExDivPosition>;
    }
    const replayed = idempotentReplay(requestId, subject, 'dismiss', pHash);
    if (replayed) return replayed as ExDivPosition;

    const prePos = store.getPosition(positionId);
    if (!prePos) {
      const err = new ContractError(404, 'position_not_found', '持仓不存在');
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }
    if (busyPositions.has(positionId)) {
      const err = new ContractError(409, 'position_busy', '该持仓正在核单中，请稍候再解除异常');
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }
    if (prePos.status !== 'attention') {
      const err = new ContractError(409, 'not_attention', '只有处于「待人工核对」状态的记录才能执行解除异常');
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }
    if (prePos.mode === 'live' && hasUnsettledJobForDismiss(prePos.id, now())) {
      const err = new ContractError(409, 'unsettled_job', '该实盘持仓仍存在未核清的在途委托，请先点击「核单」确认委托终态后再解除异常');
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }

    const hasBnLeg = prePos.leg1Venue === 'binance' || prePos.leg2Venue === 'binance';
    const hasHlLeg = prePos.leg1Venue === 'hyperliquid-xyz' || prePos.leg2Venue === 'hyperliquid-xyz';
    const needsRemoteVerify = prePos.mode === 'live' && (
      (hasBnLeg && (Boolean(binance.readAccountSnapshot) || signal !== undefined))
      || (hasHlLeg && (Boolean(hlClient) || signal !== undefined))
    );

    if (!needsRemoteVerify) {
      try {
        return commitDismissPosition(positionId, requestId, subject, pHash, note);
      } catch (err) {
        recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
        throw err;
      }
    }

    const effSignal = signal ?? AbortSignal.timeout(15_000);
    const prePosHash = hashPayload(prePos);
    const run = (async (): Promise<ExDivPosition> => {
      busyPositions.add(positionId);
      try {
        if (hasBnLeg) {
          const resolved = resolveBn();
          if (!resolved) {
            throw new ContractError(409, 'binance_not_ready', 'Binance 账户凭据不可用，无法核实远端实仓与挂单');
          }
          const storedKey = store.getAccountKey('binance');
          if (storedKey !== null && resolved.key !== storedKey) throw accountMismatch();
          if (!binance.readAccountSnapshot) {
            throw new ContractError(503, 'remote_position_unavailable', 'Binance 实仓查询适配未就绪，拒绝盲目解除实盘异常');
          }
          const bnLegs = [
            ...(prePos.leg1Venue === 'binance' ? [{ symbol: prePos.leg1Symbol, side: prePos.leg1Side }] : []),
            ...(prePos.leg2Venue === 'binance' ? [{ symbol: prePos.leg2Symbol, side: prePos.leg2Side }] : []),
          ];
          const bnSymbols = [...new Set(bnLegs.map(l => l.symbol))];
          const snapshot = await binance.readAccountSnapshot({
            binding: resolved.binding,
            credentials: resolved.credentials,
            symbols: bnSymbols,
            signal: effSignal,
          });
          const activeOrders = snapshot.openOrders.filter(o => bnSymbols.includes(o.symbol));
          if (activeOrders.length > 0) {
            throw new ContractError(409, 'remote_open_orders', `币安远端仍有 ${activeOrders.length} 笔活动挂单，请先撤单后再解除异常`);
          }
          for (const leg of bnLegs) {
            const remQty = positionOf(snapshot, leg.symbol, leg.side);
            if (units(remQty) > 0n) {
              throw new ContractError(
                409,
                'remote_position_exists',
                `币安远端仍持有 ${leg.symbol}（${leg.side} ${remQty}）实仓，请先平仓或使用「按实仓同步」后再解除异常`,
              );
            }
          }
        }
        if (hasHlLeg) {
          const hl = resolveXyz();
          if (!hl) {
            throw new ContractError(409, 'hl_not_ready', 'Hyperliquid 账户凭据不可用，无法核实远端实仓与挂单');
          }
          const userAddr = (hl.credentials.master ?? hl.credentials.address).toLowerCase();
          const storedHl = store.getAccountKey('hyperliquid-xyz');
          if (storedHl !== null && storedHl.toLowerCase() !== userAddr) throw accountMismatch();
          const hlLegs = [
            ...(prePos.leg1Venue === 'hyperliquid-xyz' ? [{ symbol: prePos.leg1Symbol, side: prePos.leg1Side }] : []),
            ...(prePos.leg2Venue === 'hyperliquid-xyz' ? [{ symbol: prePos.leg2Symbol, side: prePos.leg2Side }] : []),
          ];
          const normalizeHlCoin = (sym: string) => sym.trim().toUpperCase().replace(/^XYZ:/, '');
          const hlCoins = new Set(hlLegs.map(l => normalizeHlCoin(l.symbol)));
          const [ch, rawOpen] = await Promise.all([
            hlClient.readClearinghouse(userAddr, effSignal),
            hlClient.info({ type: 'frontendOpenOrders', user: userAddr, dex: 'xyz' }, effSignal),
          ]);
          if (!Array.isArray(rawOpen)) {
            throw new ContractError(503, 'remote_position_unavailable', 'Hyperliquid 活动挂单返回格式异常，拒绝盲目解除实盘异常');
          }
          const openHit = rawOpen.filter(item => {
            const coin = typeof (item as { coin?: unknown })?.coin === 'string'
              ? normalizeHlCoin((item as { coin: string }).coin)
              : '';
            return coin !== '' && hlCoins.has(coin);
          });
          if (openHit.length > 0) {
            throw new ContractError(409, 'remote_open_orders', `Hyperliquid 远端仍有 ${openHit.length} 笔活动挂单，请先撤单后再解除异常`);
          }
          for (const leg of hlLegs) {
            const targetCoin = normalizeHlCoin(leg.symbol);
            const hitPos = ch.positions.find(p => normalizeHlCoin(p.coin) === targetCoin && p.side === leg.side && units(p.size) > 0n);
            if (hitPos) {
              throw new ContractError(
                409,
                'remote_position_exists',
                `Hyperliquid 远端仍持有 ${leg.symbol}（${leg.side} ${hitPos.size}）实仓，请先平仓后再解除异常`,
              );
            }
          }
        }
        return commitDismissPosition(positionId, requestId, subject, pHash, note, prePosHash);
      } finally {
        busyPositions.delete(positionId);
      }
    })();

    pendingConfirmations.set(requestId, { subject, hash: pHash, action: 'dismiss', result: run });
    return run.catch(err => {
      recordIfDeterministicContractError(requestId, subject, 'dismiss', pHash, err);
      throw err;
    }).finally(() => {
      pendingConfirmations.delete(requestId);
    });
  }

  async function evaluateAutoRules(signal: AbortSignal): Promise<void> {
    recoverInFlight(false);
    const rules = store.listAutoRules().filter(r => r.enabled && (!cross || r.mode === 'shadow'));
    if (!rules.length) return;

    for (const rule of rules) {
      // P1-11: 每条规则前刷新最新设置与当前时间，避免慢规则导致后续规则误判报价年龄与冷却
      const curSettings = store.getSettings();
      const ruleNow = now();
      const event = store.getEvent(rule.eventId);
      if (!event || !event.enabled) continue;
      if (rule.mode === 'live' && curSettings.mode !== 'live') continue;
      if (rule.mode === 'shadow' && curSettings.mode === 'monitor') continue;

      const effectiveSliceCap = Math.min(rule.sliceNotionalUsd, curSettings.maxSingleNotionalUsd);
      const quote = feed.getCachedQuote(event.id);
      const { inWindow, problem } = autoEntryCheck(event, quote, rule, curSettings, ruleNow, effectiveSliceCap);

      const activeForEvent = store.listActivePositions().filter(p => p.eventId === event.id && p.mode === rule.mode);
      const openPositions = activeForEvent.filter(p => p.status === 'open');
      const hasAttention = activeForEvent.some(p => p.status === 'attention' || p.status === 'closing');
      let lastAction: string | null = rule.lastAction;
      let lastError: string | null = null;

      try {
        // 1. 除息切价后延迟自动平仓
        const exitTimeMs = event.cutoffUtcMs + rule.exitAfterCutoffMinutes * 60_000;
        if (ruleNow >= exitTimeMs && openPositions.length > 0 && !hasAttention) {
          let completedCount = 0;
          let attentionCount = 0;
          // L084 / P1-2: 自动减险平仓不受全局开仓上限 maxSingleNotionalUsd 压低，且分批遇 qty_too_small 退回最小可平量或全平
          const closeSliceCap = rule.sliceNotionalUsd;
          for (const pos of openPositions) {
            const needSliceClose = closeSliceCap >= 10 && pos.notionalLeg1Usd > closeSliceCap + 1e-6;
            const checked = await buildPreview({
              action: 'close',
              positionId: pos.id,
              ...(needSliceClose ? { notionalLeg1Usd: closeSliceCap, autoCloseFallback: true } : {}),
              signal,
            });
            const res = await executePreview({
              checked,
              requestId: randomUUID(),
              subject: 'auto-scheduler',
              autoRule: rule,
              confirmUnverifiedExemption: rule.confirmUnverifiedExemption,
              signal,
            });
            if (res.job.status === 'completed') completedCount++;
            else if (res.job.status === 'attention') {
              attentionCount++;
              lastError = res.job.message;
              break;
            } else {
              lastError = res.job.message;
            }
          }
          lastAction = attentionCount > 0
            ? `自动平仓转人工核对（已完成 ${completedCount} 笔）`
            : completedCount > 0
              ? `已在除息后自动平仓 ${completedCount} 笔`
              : '自动平仓未成交，等待下一轮重试';
        }
        // 2. 除息切价前窗口内满足净收益门槛自动分批建仓
        else if (!hasAttention && inWindow) {
          const openNotional = openPositions.reduce((s, p) => s + p.notionalLeg1Usd, 0);
          const remaining = rule.maxTotalNotionalUsd - openNotional;
          const waitSec = cooldownRemainingSec(event.id, rule.mode, rule.sliceCooldownSeconds, ruleNow);
          if (problem !== null) {
            lastAction = `暂缓开仓：${problem}`;
          } else if (waitSec > 0) {
            lastAction = `分批建仓冷却中（还剩 ${waitSec}s）`;
          } else if (remaining >= 10) {
            // P1-11: 按最新全局 maxSingleNotionalUsd 钳制单批名义金额，避免收紧上限后既有规则 400 卡死
            const slice = Math.min(effectiveSliceCap, remaining);
            if (slice >= 10) {
              const checked = await buildPreview({
                action: 'open',
                autoOpen: rule,
                eventId: event.id,
                notionalLeg1Usd: slice,
                mode: rule.mode,
                signal,
              });
              const res = await executePreview({
                checked,
                requestId: randomUUID(),
                subject: 'auto-scheduler',
                autoRule: rule,
                confirmUnverifiedExemption: rule.confirmUnverifiedExemption,
                signal,
              });
              if (res.job.status === 'completed') {
                lastAction = `已自动建仓 $${slice.toFixed(0)}（净收益 ${checked.preview.pricing.netYieldLeg1Bp.toFixed(1)} bp）`;
              } else if (res.job.status === 'attention') {
                lastAction = '自动建仓转人工核对，已锁定合约';
                lastError = res.job.message;
              } else {
                lastAction = '自动建仓未成交，等待下一轮检查';
                lastError = res.job.message;
              }
            }
          }
        }
        autoRuleLogThrottle.delete(event.id);
      } catch (err) {
        lastError = sanitizeErrorText(err);
        // P2-8: 相同自动规则错误日志按 60s 限频，防止持续受阻刷爆日志
        const logAt = now();
        const prevLog = autoRuleLogThrottle.get(event.id);
        if (!prevLog || prevLog.error !== lastError || logAt < prevLog.at || logAt - prevLog.at >= AUTO_RULE_LOG_THROTTLE_MS) {
          autoRuleLogThrottle.set(event.id, { error: lastError, at: logAt });
          log(`除息套利自动规则（${event.name}）执行异常：${lastError}`);
        }
      }

      // BP1-1 / L089 / P2-8: 仅更新运行状态字段，且相同受阻状态在 30s 内免重复写 SQLite
      const evalAt = now();
      const unchanged = lastAction === rule.lastAction
        && lastError === rule.lastError
        && rule.lastEvaluatedAt !== null
        && evalAt >= rule.lastEvaluatedAt
        && evalAt - rule.lastEvaluatedAt < AUTO_RULE_STATUS_THROTTLE_MS;
      if (!unchanged) {
        store.updateAutoRuleStatus(event.id, {
          lastEvaluatedAt: evalAt,
          lastAction,
          lastError,
        });
      }
    }
  }

  function deliverPendingHandoff(rec: PendingExDivAlertHandoff, nowMs: number): boolean {
    try {
      if (options.notifyOnce) {
        options.notifyOnce(rec.deliveryKey, rec.category, rec.text);
      } else {
        // 保留原始 notifyRaw 抛错语义，确保可靠告警交接（#240）检测失败并保留待交接记录
        notifyRaw(rec.category, rec.text);
      }
    } catch (err) {
      log(`除息套利告警入队失败（保留待交接，未写冷却 ${rec.key}）：${sanitizeErrorText(err)}`);
      return false;
    }
    try {
      store.acknowledgeAlertHandoff(rec.deliveryKey, [rec.key, ...rec.extraKeys], nowMs);
      return true;
    } catch (err) {
      log(`除息套利告警冷却落盘失败（保留待交接以便幂等确认 ${rec.key}）：${sanitizeErrorText(err)}`);
      return false;
    }
  }

  function flushPendingAlertHandoffs(nowMs: number, alertOpportunityEnabled: boolean): Set<string> {
    const failedKeys = new Set<string>();
    let pending: PendingExDivAlertHandoff[];
    try {
      pending = store.listPendingAlertHandoffs();
    } catch (err) {
      log(`读取除息套利待交接告警失败：${sanitizeErrorText(err)}`);
      return failedKeys;
    }
    if (pending.length === 0) return failedKeys;
    const discardKeys: string[] = [];
    const active: PendingExDivAlertHandoff[] = [];
    for (const rec of pending) {
      // 过期报价绝不重放。仅保留幂等交接号，直到下一次重新达标或冷却结束。
      if (cross && rec.key.startsWith('cx-opp:')) {
        if (nowMs >= rec.createdAt + 4 * 3600000) discardKeys.push(rec.deliveryKey);
        continue;
      }
      if ((cross && rec.key.startsWith('opp:')) || nowMs >= rec.expiresAt || (rec.opportunityGated && !alertOpportunityEnabled)) {
        discardKeys.push(rec.deliveryKey);
      } else {
        active.push(rec);
      }
    }
    if (discardKeys.length > 0) {
      try {
        store.discardPendingAlertHandoffs(discardKeys);
      } catch (err) {
        log(`清理失效除息套利待交接告警失败：${sanitizeErrorText(err)}`);
      }
    }
    for (const rec of active) {
      if (!deliverPendingHandoff(rec, nowMs)) {
        failedKeys.add(rec.deliveryKey);
      }
    }
    return failedKeys;
  }

  function handoffDedupAlert(params: {
    category: 'exdiv-arb-fault' | 'exdiv-arb-progress';
    key: string;
    extraKeys?: readonly string[];
    text: string;
    nowMs: number;
    expiresAt: number;
    opportunityGated: boolean;
    failedInCurrentTick?: ReadonlySet<string>;
  }): boolean {
    const extraKeys = [...new Set((params.extraKeys ?? []).filter(k => k && k !== params.key))];
    const candidate: PendingExDivAlertHandoff = {
      deliveryKey: `exdiv:${params.key}:${params.nowMs}:${randomUUID().slice(0, 8)}`,
      category: params.category,
      key: params.key,
      extraKeys,
      text: params.text,
      createdAt: params.nowMs,
      expiresAt: params.expiresAt,
      opportunityGated: params.opportunityGated,
    };
    let staged: { record: PendingExDivAlertHandoff; created: boolean };
    try {
      staged = store.stagePendingAlertHandoff(candidate);
    } catch (err) {
      log(`除息套利告警待交接落盘失败（跳过发送 ${params.key}）：${sanitizeErrorText(err)}`);
      return false;
    }
    if (!staged.created && params.failedInCurrentTick?.has(staged.record.deliveryKey)) {
      return false;
    }
    return deliverPendingHandoff(staged.record, params.nowMs);
  }

  function evaluateOpportunityAlerts(): void {
    const settings = store.getSettings();
    const t = now();
    const failedKeys = flushPendingAlertHandoffs(t, settings.alertOpportunityEnabled);
    if (cross || !settings.alertOpportunityEnabled) return;
    for (const row of computeRows()) {
      if (!row.event.enabled || !row.pricing.executable) continue;
      if (row.pricing.msToCutoff <= 0 || row.pricing.msToCutoff > 48 * 3_600_000) continue;
      if (row.pricing.netYieldLeg1Bp < settings.alertMinNetYieldBp) continue;
      const dedupKey = `opp:${row.event.id}:${row.event.exDate}`;
      if (store.wasAlertSentRecently(dedupKey, 4 * 3_600_000, t)) continue;
      const hrs = (row.pricing.msToCutoff / 3_600_000).toFixed(1);
      handoffDedupAlert({
        category: 'exdiv-arb-progress',
        key: dedupKey,
        text: `【除息套利机会 · 路径 ${row.event.path}】${row.event.name}（除息日 ${row.event.exDate}，距切价 ${hrs}h）：预估净收益 +${row.pricing.netYieldLeg1Bp.toFixed(1)} bp（参考 $${row.pricing.notionalLeg1Usd} 约 +$${row.pricing.expectedPnlUsd.toFixed(2)}）${row.event.exemptionStatus === 'unverified' ? ' [注意：豁免未核实]' : ''}`,
        nowMs: t,
        expiresAt: row.event.cutoffUtcMs,
        opportunityGated: true,
        failedInCurrentTick: failedKeys,
      });
    }
  }

  function evaluateKoruAlerts(): void {
    const settings = store.getSettings();
    const t = now();
    const failedKeys = flushPendingAlertHandoffs(t, settings.alertOpportunityEnabled);
    const view = buildKoruMonitorView(settings, store.listActivePositions(), t);
    evaluateKoruMonitorAlerts({
      view,
      alertOpportunityEnabled: settings.alertOpportunityEnabled,
      settingsMode: settings.mode,
      nowMs: t,
      wasAlertSentRecently: (key, cooldownMs, ts) => store.wasAlertSentRecently(key, cooldownMs, ts),
      markAlertSent: (key, ts) => store.markAlertSent(key, ts),
      notify,
      emitAlert: alert => handoffDedupAlert({
        category: alert.category,
        key: alert.key,
        extraKeys: alert.extraKeys,
        text: alert.text,
        nowMs: t,
        expiresAt: alert.expiresAt,
        opportunityGated: true,
        failedInCurrentTick: failedKeys,
      }),
    });
  }

  function rememberPreview(checked: CheckedPreview): ExDivPreview {
    previews.set(checked.preview.previewId, checked);
    return structuredClone(checked.preview);
  }

  async function confirmPreview(action: 'open' | 'close', body: unknown, requestId: string, subject: string, signal: AbortSignal) {
    const hash = hashPayload(body);
    const pending = pendingConfirmations.get(requestId);
    if (pending) {
      if (pending.subject !== subject || pending.hash !== hash || pending.action !== action) {
        throw new ContractError(409, 'request_reused', '该请求编号已被其他操作占用，请刷新后重试');
      }
      return pending.result;
    }
    const replayed = idempotentReplay(requestId, subject, action, hash);
    if (replayed) return replayed;
    try {
      const parsed = exactKeys(body, ['requestId', 'previewId'], action === 'open' ? ['confirmUnverifiedExemption'] : []);
      prunePreviews();
      const previewId = typeof parsed.previewId === 'string' ? parsed.previewId : '';
      const checked = previews.get(previewId);
      if (!checked || checked.preview.action !== action) {
        throw new ContractError(409, 'preview_expired', '预览已过期或不存在，请重新预览后再确认提交');
      }
      previews.delete(previewId);
      const result = executePreview({
        checked, requestId, subject, signal, payloadHash: hash,
        confirmUnverifiedExemption: parsed.confirmUnverifiedExemption === true,
      });
      pendingConfirmations.set(requestId, { subject, hash, action, result });
      return await result;
    } catch (err) {
      recordIfDeterministicContractError(requestId, subject, action, hash, err);
      throw err;
    } finally {
      pendingConfirmations.delete(requestId);
    }
  }

  /** 供工作台底栏自动导入持仓使用的轻量只读摘要（零定价/任务计算、基于 listActivePositions 无 100 条截断）。 */
  function heldPositionsSummary() {
    const settings = store.getSettings();
    const acc = accounts.view(settings.binanceSource);
    return {
      liveReady: settings.mode === 'live' && (cross ? !!bridge?.()?.readonlyState().configured : acc.activeBinanceReady || acc.activeHlReady),
      positions: store.listActivePositions().map(p => ({
        mode: p.mode,
        status: p.status,
        leg1Venue: p.leg1Venue,
        leg1Symbol: p.leg1Symbol,
        leg1Qty: p.leg1Qty,
        leg2Venue: p.leg2Venue,
        leg2Symbol: p.leg2Symbol,
        leg2Qty: p.leg2Qty,
      })),
    };
  }

  return {
    cross,
    stateView,
    overviewState,
    dailyRealized: store.dailyRealized,
    heldPositionsSummary,
    refreshQuotes,
    refreshKoruHoldings,
    saveSettings,
    saveKoruRebalanceConfig,
    upsertEvent,
    deleteEvent,
    saveAutoRule,
    deleteAutoRule,
    previewOpen: (body: unknown, signal: AbortSignal) => {
      const parsed = exactKeys(body, ['eventId'], ['notionalLeg1Usd', 'mode']);
      return buildPreview({
        action: 'open',
        eventId: typeof parsed.eventId === 'string' ? parsed.eventId : undefined,
        notionalLeg1Usd: parsed.notionalLeg1Usd !== undefined ? Number(parsed.notionalLeg1Usd) : undefined,
        mode: parsed.mode === 'live' || parsed.mode === 'shadow' ? parsed.mode : undefined,
        signal,
      }).then(rememberPreview);
    },
    previewClose: (body: unknown, signal: AbortSignal) => {
      const parsed = exactKeys(body, ['positionId'], ['notionalLeg1Usd']);
      return buildPreview({
        action: 'close',
        positionId: typeof parsed.positionId === 'string' ? parsed.positionId : undefined,
        ...(parsed.notionalLeg1Usd !== undefined ? { notionalLeg1Usd: Number(parsed.notionalLeg1Usd) } : {}),
        signal,
      }).then(rememberPreview);
    },
    previewRebalance,
    executeOpen: (body: unknown, requestId: string, subject: string, signal: AbortSignal) =>
      confirmPreview('open', body, requestId, subject, signal),
    executeClose: (body: unknown, requestId: string, subject: string, signal: AbortSignal) =>
      confirmPreview('close', body, requestId, subject, signal),
    executeRebalance,
    reconcilePosition,
    syncPositionFromRemote,
    dismissPosition,
    /** 等进行中的双腿与单腿调仓执行全部收敛（成功、失败或转人工都算）。 */
    async settled(): Promise<void> { while (executing.size) await Promise.all([...executing]); },
    evaluateAutoRules,
    evaluateKoruAutoRebalance,
    evaluateOpportunityAlerts,
    evaluateKoruAlerts,
    busyBinanceSymbols,
    oilSwitchBlockers,
    activeLiveAccountGuard,
    matchesActiveHlAccount,
    usesOilBinance,
    tradeRequest(requestId: string, subject: string): TradeRequestRecord | null {
      return store.getTradeRequest(requestId, subject);
    },
    accounts,
  };
}

export type ExDivEngine = ReturnType<typeof createExDivEngine>;
