// Entropy 单边剥头皮实盘执行器（docs/dexspread.md 第 45、49 节，R3）：
// - 使用独立的非统一 Entropy 剥头皮账户（entropy_scalp），与双腿实盘 / 下单测速完全隔离，使用 2^45..2^46-1 独立 clientId 号段；
// - 领先腿严格限定为 Binance 美股 U 本位永续，fail-closed 校验独立主钱包或子账户（地址不同于主 Entropy）、非统一账户模式（disabled/default）与 5% 实时价差保护；
// - 全部状态持久化在 store 的 state 键值中，零 SQLite 表结构变更，发单前原子落 pending 意图（L039、L084、L091、L093、L212）。
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import type { KeyVenue } from '../dex/keys.ts';
import { isSeparateHlMode, type AccountSnapshot } from './accounts.ts';
import { ENTROPY_MAX_REBATE_RATE } from './entropy-cost.ts';
import type { EntropyExecStatus } from './entropy-exec.ts';
import { LiveError, SKIP_EVENT_MS, type LiveAlert, type LiveBlock, type LiveStore } from './live.ts';
import { freshAccountAt, isAccountRecoveryBlocked, PositionMismatchTracker, type PositionMismatch } from './live-recovery.ts';
import { accountHashOf, type LiveKeys, type LiveKeysStore } from './livekeys.ts';
import { IDENTITY_MAX_GAP_BPS, checkOffHoursIsolatedLeverage, type AssetKind, type LegInfo, type LiveVenue, type MarketSpec } from './model.ts';
import { ORDER_EXPIRY_MS, cloidOf, scrub, type OrderConfirmSource, type OrderOutcome, type OrderSubmitTransport, type ResolveOutcome, type VenueOrder, type VenueTrader } from './orders.ts';
import { floorTo, limitPrice } from './plan.ts';
import { SCALP_PATH_MAX, SCALP_PATH_STEP_MS } from './scalp-stats.ts';
import {
  DEFAULT_SCALP_LIVE_CONFIG,
  DEFAULT_SCALP_TRAIL_BPS,
  defaultScalpPairParams,
  loadScalpLiveConfig,
  parseScalpLiveConfig,
  parseScalpPairKey,
  type ScalpExit,
  type ScalpLiveConfig,
  type ScalpLivePairParams,
  type ScalpPresetId,
} from './scalp.ts';

export const SCALP_LIVE_CONFIG_KEY = 'scalpLiveConfig';
export const SCALP_LIVE_RUNTIME_KEY = 'scalpLiveRuntime';
export const SCALP_LIVE_ACTIVE_KEY = 'scalpLiveActive';
export const SCALP_LIVE_HISTORY_KEY = 'scalpLiveHistory';
export const SCALP_LIVE_SUMMARY_KEY = 'scalpLiveSummary';
/** 零成交的开仓单不形成成交记录，另存最近若干笔供汇总统计（docs/dexspread.md 第 53 节）；旧版本不读这个键。 */
export const SCALP_LIVE_OPEN_MISSES_KEY = 'scalpLiveOpenMisses';
export const SCALP_OPEN_MISS_LIMIT = 100;
export const SCALP_CLIENT_ID_BASE = 2 ** 45;
export const SCALP_CLIENT_ID_MAX = 2 ** 46 - 1;
export const SCALP_TRADES_SHOWN = 50;
export const SCALP_HISTORY_LIMIT = 200;

const SCALP_ACCOUNT_FRESH_MS = 3 * 60_000;
const SCALP_POSITION_CHECK_MS = 20_000;
const SCALP_UNKNOWN_STUCK_MS = 15 * 60_000;
const SCALP_UNKNOWN_MIN_CHECKS = 3;
const SCALP_RETRY_MS = 5_000;
const SCALP_REJECT_RETRY_MS = 1_000;
const SCALP_CLOSE_MAX_TRIES = 10;
const SCALP_CLOSE_NOT_SENT_MAX_TRIES = 10;
const SCALP_NO_QUOTE_ALERT_MS = 60_000;
const SCALP_NO_QUOTE_STUCK_MS = 10 * 60_000;
const SCALP_FAIL_ALERT_MS = 60_000;
const SCALP_FAIL_STUCK_MS = 10 * 60_000;
const SCALP_RECONCILE_MS = 60_000;
const SCALP_RECONCILE_SETTLE_MS = 10_000;
const SCALP_ACCOUNT_BLIND_ALERT_MS = 10 * 60_000;
const SCALP_MAX_ALERTS = 20;

export type ScalpOrderRole = 'open' | 'close' | 'flip';
type Side = 'buy' | 'sell';

export interface ScalpQuote {
  bid: number;
  ask: number;
  at: number;
  /** 所属连续连接段的最新存活时刻（不早于 at）；用于静默 bbo 区分真断线与静默不变价。 */
  streamAt?: number;
}

export interface ScalpFeeRate {
  /** 交易所单边实扣费率（bps）。 */
  grossFeeBps: number;
  /** 返佣比例（0..ENTROPY_MAX_REBATE_RATE，如 T3 自返 0.80 + 推荐人 T4 全返 0.50 = 1.30）。 */
  rebateRate: number;
  /** 预期单边返佣（bps）。 */
  rebateBps: number;
  /** 扣减预期返佣后的单边净费率（bps；返佣超 100% 时为负值，代表净返佣收入）。 */
  netFeeBps: number;
}

export interface ScalpPendingOrder {
  accountHash: string;
  purpose: ScalpOrderRole;
  side: Side;
  qty: number;
  limit: number;
  reduceOnly: boolean;
  clientId: number;
  sentAt: number;
  expectedPrice: number;
  signalAt: number;
  leadMoveBps: number;
  leadMidAtSend?: number | null;
  priorQty?: number;
  priorSide?: Side;
  nextSide?: Side;
  nextQty?: number;
  nextPlan?: ScalpLivePosition['plan'];
  /** 已完成的非停服有效查单次数（L039：满 15m 且至少完成 SCALP_UNKNOWN_MIN_CHECKS 次有效查单后才转 stuck）。 */
  resolveAttempts?: number;
}

export interface ScalpLiveOrder {
  role: ScalpOrderRole;
  side: Side;
  clientId: number;
  qty: number;
  filledQty: number;
  expectedPrice: number;
  limitPrice: number;
  avgPrice: number | null;
  slippageBps: number | null;
  leadMoveBps: number;
  signalAt: number;
  sentAt: number;
  ackAt: number | null;
  confirmAt: number;
  confirmSource: OrderConfirmSource | 'account';
  status: string;
  prepMs?: number;
  httpMs?: number;
  totalMs?: number;
  submitTransport?: OrderSubmitTransport;
  /** 交易所同步应答明确说 IOC 到达时没有可成交的对手价（orders.ts 的 iocMiss）；v0.167.0 之前的记录没有这一项。 */
  iocMiss?: true;
  /** 发单时刻与回报时刻两腿的一档 [买一, 卖一]；取不到为 null。只在同步回报时记录（docs/dexspread.md 第 53 节）。 */
  quotes?: { sent: ScalpOrderQuotes; ack: ScalpOrderQuotes };
  /** 零成交订单从发单到回报每 100 毫秒 Entropy 的对手价（买单看卖一、卖单看买一），最多 13 格。 */
  path?: (number | null)[];
}

export interface ScalpOrderQuotes { ent: [number, number] | null; lead: [number, number] | null }

export interface ScalpOpenMiss { pairKey: string; order: ScalpLiveOrder }

export interface ScalpLivePosition {
  id: string;
  pairKey: string;
  symbol: string;
  leadVenue: 'binance' | LiveVenue;
  leadSymbol: string;
  leadMarketId: number | null;
  entropySymbol: string;
  entropyCode: string;
  entropyMarketId: number;
  accountHash: string;
  market: MarketSpec;
  side: Side;
  state: 'opening' | 'open' | 'closing' | 'stuck';
  openedAt: number;
  updatedAt: number;
  qty: number;
  entryQuote: number;
  exitQty: number;
  exitQuote: number;
  feesUsd: number;
  /** 交易所实扣手续费（美元，返佣前）；旧版本未记录。 */
  grossFeesUsd?: number;
  /** 预期返佣（美元，如 T3 自返 80% + 推荐全返 50% = 130%）；旧版本未记录。 */
  rebateUsd?: number;
  estimated: boolean;
  plan: {
    notionalUsd: number;
    limitBps: number;
    maxHoldSec: number;
    exit: ScalpExit;
    exitBps: number;
    trailBps?: number;
    followShare: number;
    windowMs: number;
    feeBps: number;
    grossFeeBps?: number;
    rebateRate?: number;
    closeSlippageBps: number;
    cooldownSec: number;
    presetId: ScalpPresetId | 'custom' | null;
  };
  bestLeadMid?: number | null;
  bestLeadAt?: number | null;
  trailTriggeredAt?: number | null;
  pending: ScalpPendingOrder | null;
  tries: number;
  closeNotSentTries?: number;
  retryAt: number;
  closeReason: string | null;
  closeSignalAt: number | null;
  noQuoteSince?: number | null;
  failSince?: number | null;
  note: string;
  orders: ScalpLiveOrder[];
}

export interface ScalpClosedTrade {
  id: string;
  pairKey: string;
  symbol: string;
  leadVenue: 'binance' | LiveVenue;
  entropySymbol: string;
  side: Side;
  openedAt: number;
  closedAt: number;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  notionalUsd: number;
  grossUsd: number;
  feesUsd: number;
  grossFeesUsd?: number;
  rebateUsd?: number;
  netBeforeRebateUsd?: number;
  netBeforeRebateBps?: number;
  netUsd: number;
  netBps: number;
  reason: string;
  estimated: boolean;
  orders: ScalpLiveOrder[];
}

export interface ScalpPairSummaryRow {
  pairKey: string;
  trades: number;
  wins: number;
  netUsd: number;
  grossUsd: number;
  feesUsd: number;
  grossFeesUsd?: number;
  rebateUsd?: number;
  netBeforeRebateUsd?: number;
}

export interface ScalpRuntimeState {
  halt: string | null;
  haltSeq: number;
  lastClientId: number;
  paused: Record<string, string>;
  errors: Record<string, number>;
  cooldown: Record<string, number>;
}

export interface ScalpSummaryStorage {
  day: number;
  dayNetUsd: number;
  dayGrossFeesUsd?: number;
  dayRebateUsd?: number;
  dayNetBeforeRebateUsd?: number;
  totals: {
    trades: number;
    wins: number;
    netUsd: number;
    grossUsd?: number;
    feesUsd?: number;
    grossFeesUsd?: number;
    rebateUsd?: number;
    netBeforeRebateUsd?: number;
  };
  byPair: Record<string, ScalpPairSummaryRow>;
}

export interface ScalpSkipStats {
  day: number;
  total: number;
  byReason: Record<string, number>;
}

export interface ScalpLiveCandidate {
  pairKey: string;
  symbol: string;
  binanceSymbol: string;
  quoteAsset: string;
  entropy: LegInfo;
  entropyCoin: string;
  kind?: AssetKind;
}

export interface ScalpLiveDeps {
  stopped?: () => boolean;
  openGate?: import('../shared/loss-gate-lease.ts').LossGateOpenGate;
  store: LiveStore;
  keys: LiveKeysStore;
  mainEntropyAddress?: () => string | null;
  xyzAddress?: () => string | null;
  now: () => number;
  monoNow?: () => number;
  log: (line: string) => void;
  trader(keys: LiveKeys): VenueTrader;
  venueProblem(): string | null;
  candidateOf(key: string): ScalpLiveCandidate | undefined;
  leadQuoteAt(binanceSymbol: string, at: number): ScalpQuote | null;
  entropyQuoteAt(leg: LegInfo, at: number): ScalpQuote | null;
  takerFeeBps(leg: LegInfo): number;
  /** 可选：返回交易所实扣、返佣比例与净费率拆分；未提供时回退 takerFeeBps（rebateRate = 0）。 */
  feeRate?(leg: LegInfo): ScalpFeeRate;
  account(): { at: number; snapshot: AccountSnapshot } | null;
  readAccount(signal: AbortSignal, accounts: LiveKeys): Promise<AccountSnapshot>;
  maxLeverage?: () => number;
  entropyExec?: () => EntropyExecStatus | null;
  signalFor(): AbortSignal;
  onOrderSent?: (info: {
    venue: 'entropy';
    address: string;
    cloid: string;
    positionId: string;
    purpose: 'open' | 'close' | 'flip';
    leg: LegInfo;
    assumedFeeBps: number;
    at: number;
  }) => void;
  onEntropyFill?: () => void;
  /** 单笔交易所实单结算落盘后的旁路遥测回调（含零成交开仓单，flip 仅按整单触发一次）；异常不阻断状态机。 */
  onOrderRecorded?: (pairKey: string, order: ScalpLiveOrder) => void;
  onConfigChanged?: (next: ScalpLiveConfig) => void;
  onFinished?: (trade: ScalpClosedTrade | null) => void;
}

type ScalpNotSentKind = 'persist' | 'stopped' | 'binding' | 'open_guard' | 'unsent';

class ScalpNotSentError extends Error {
  readonly kind: ScalpNotSentKind;
  constructor(message: string, kind: ScalpNotSentKind = 'unsent') {
    super(message);
    this.kind = kind;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const opposite = (side: Side): Side => (side === 'buy' ? 'sell' : 'buy');
const dayStart = (time: number) => Math.floor(time / 86_400_000) * 86_400_000;
const fmt = (value: number, digits: number) => (Number.isFinite(value) ? value.toFixed(digits) : '-');
const message = (error: unknown) => (error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200));
const stepOf = (market: MarketSpec) => 10 ** -(market.sizeDecimals ?? 0);
const remainingOf = (position: Pick<ScalpLivePosition, 'qty' | 'exitQty'>) => Math.max(0, position.qty - position.exitQty);
const normalizeHlCoin = (symbol: string): string => symbol.replace(/^io:/i, '').toUpperCase();
const sameHlAddress = (left?: string, right?: string): boolean => Boolean(left && right && left.toLowerCase() === right.toLowerCase());
const isLegacyPosition = (position: Pick<ScalpLivePosition, 'pairKey' | 'leadVenue'>): boolean =>
  parseScalpPairKey(position.pairKey) === null || position.leadVenue !== 'binance';

function priceGapBpsOf(lead: { bid: number; ask: number }, ent: { bid: number; ask: number }): number | null {
  const leadMid = (lead.bid + lead.ask) / 2;
  const entMid = (ent.bid + ent.ask) / 2;
  if (!(leadMid > 0 && entMid > 0)) return null;
  const denom = Math.min(leadMid, entMid);
  return (Math.abs(leadMid - entMid) / denom) * 10_000;
}

function emptySummary(day: number): ScalpSummaryStorage {
  return {
    day,
    dayNetUsd: 0,
    dayGrossFeesUsd: 0,
    dayRebateUsd: 0,
    dayNetBeforeRebateUsd: 0,
    totals: { trades: 0, wins: 0, netUsd: 0, grossUsd: 0, feesUsd: 0, grossFeesUsd: 0, rebateUsd: 0, netBeforeRebateUsd: 0 },
    byPair: {},
  };
}

function normalizeRuntime(raw: unknown): ScalpRuntimeState {
  const obj = isObject(raw) ? raw : {};
  const lastRaw = Number(obj.lastClientId);
  const lastClientId = Number.isSafeInteger(lastRaw) && lastRaw >= SCALP_CLIENT_ID_BASE && lastRaw <= SCALP_CLIENT_ID_MAX ? lastRaw : SCALP_CLIENT_ID_BASE;
  const paused: Record<string, string> = {};
  if (isObject(obj.paused)) for (const [k, v] of Object.entries(obj.paused)) if (typeof v === 'string' && v) paused[k] = v;
  const errors: Record<string, number> = {};
  if (isObject(obj.errors)) for (const [k, v] of Object.entries(obj.errors)) if (typeof v === 'number' && Number.isInteger(v) && v > 0) errors[k] = v;
  const cooldown: Record<string, number> = {};
  if (isObject(obj.cooldown)) for (const [k, v] of Object.entries(obj.cooldown)) if (typeof v === 'number' && Number.isFinite(v) && v > 0) cooldown[k] = v;
  return {
    halt: typeof obj.halt === 'string' && obj.halt ? obj.halt : null,
    haltSeq: typeof obj.haltSeq === 'number' && Number.isInteger(obj.haltSeq) && obj.haltSeq >= 0 ? obj.haltSeq : 0,
    lastClientId,
    paused,
    errors,
    cooldown,
  };
}

function normalizeSummary(raw: unknown, today: number): ScalpSummaryStorage {
  if (!isObject(raw) || !isObject(raw.totals)) return emptySummary(today);
  const finiteNum = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const day = finiteNum(raw.day) ?? today;
  // NTP 跨 UTC 午夜小幅回拨（today < day）时保留当日累计亏损与原 day，仅当真正跨入新一日（today > day）才清零。
  const rolledForward = today > day;
  const effectiveDay = rolledForward ? today : day;
  const dayNetUsd = rolledForward ? 0 : (finiteNum(raw.dayNetUsd) ?? 0);
  const dayGrossFeesUsd = rolledForward ? 0 : (finiteNum(raw.dayGrossFeesUsd) ?? 0);
  const dayRebateUsd = rolledForward ? 0 : (finiteNum(raw.dayRebateUsd) ?? 0);
  const dayNetBeforeRebateUsd = rolledForward ? 0 : (finiteNum(raw.dayNetBeforeRebateUsd) ?? (dayNetUsd - dayRebateUsd));
  const byPair: Record<string, ScalpPairSummaryRow> = {};
  if (isObject(raw.byPair)) {
    for (const [key, item] of Object.entries(raw.byPair)) {
      if (!isObject(item)) continue;
      if (typeof item.trades === 'number' && typeof item.wins === 'number' && typeof item.netUsd === 'number') {
        const feesUsd = finiteNum(item.feesUsd) ?? 0;
        const grossUsd = finiteNum(item.grossUsd) ?? item.netUsd;
        const rebateUsd = finiteNum(item.rebateUsd) ?? 0;
        byPair[key] = {
          pairKey: key,
          trades: item.trades,
          wins: item.wins,
          netUsd: item.netUsd,
          grossUsd,
          feesUsd,
          grossFeesUsd: finiteNum(item.grossFeesUsd) ?? feesUsd,
          rebateUsd,
          netBeforeRebateUsd: finiteNum(item.netBeforeRebateUsd) ?? (item.netUsd - rebateUsd),
        };
      }
    }
  }
  const sumByPair = (pick: (row: ScalpPairSummaryRow) => number) =>
    Object.values(byPair).reduce((sum, row) => sum + pick(row), 0);
  const totalsObj = raw.totals;
  const totalNetUsd = finiteNum(totalsObj.netUsd) ?? 0;
  const totalRebateUsd = finiteNum(totalsObj.rebateUsd) ?? sumByPair(row => row.rebateUsd ?? 0);
  const totals = {
    trades: finiteNum(totalsObj.trades) ?? 0,
    wins: finiteNum(totalsObj.wins) ?? 0,
    netUsd: totalNetUsd,
    grossUsd: finiteNum(totalsObj.grossUsd) ?? sumByPair(row => row.grossUsd),
    feesUsd: finiteNum(totalsObj.feesUsd) ?? sumByPair(row => row.feesUsd),
    grossFeesUsd: finiteNum(totalsObj.grossFeesUsd) ?? sumByPair(row => row.grossFeesUsd ?? row.feesUsd),
    rebateUsd: totalRebateUsd,
    netBeforeRebateUsd: finiteNum(totalsObj.netBeforeRebateUsd) ?? (totalNetUsd - totalRebateUsd),
  };
  return { day: effectiveDay, dayNetUsd, dayGrossFeesUsd, dayRebateUsd, dayNetBeforeRebateUsd, totals, byPair };
}

function skipBucket(reason: string): string {
  if (reason.includes('可用余额')) return '可用余额不足';
  if (reason.includes('越过限价') || reason.includes('限价')) return '价格已越过限价';
  if (reason.includes('行情过旧') || reason.includes('没有有效盘口')) return '行情不可用';
  if (reason.includes('growthMode')) return '非 growthMode 合约';
  if (reason.includes('冷却')) return '配对冷却中';
  return reason.replace(/\s*-?\d+(?:\.\d+)?/g, '').trim().slice(0, 48) || reason.slice(0, 48);
}

function closedTradeOf(position: ScalpLivePosition, closedAt: number, reason: string): ScalpClosedTrade | null {
  if (position.qty <= 0 || position.exitQty <= 0) return null;
  const dir = position.side === 'buy' ? 1 : -1;
  const matchedFraction = Math.min(1, position.exitQty / position.qty);
  const usedEntryQuote = position.entryQuote * matchedFraction;
  const grossUsd = dir * (position.exitQuote - usedEntryQuote);
  const grossFeesUsd = position.grossFeesUsd ?? position.feesUsd;
  const rebateUsd = position.rebateUsd ?? 0;
  const netUsd = grossUsd - position.feesUsd;
  const netBeforeRebateUsd = grossUsd - grossFeesUsd;
  const entryPrice = position.entryQuote / position.qty;
  const exitPrice = position.exitQuote / position.exitQty;
  const notionalUsd = usedEntryQuote > 0 ? usedEntryQuote : position.plan.notionalUsd;
  const netBps = notionalUsd > 0 ? (netUsd / notionalUsd) * 10_000 : 0;
  const netBeforeRebateBps = notionalUsd > 0 ? (netBeforeRebateUsd / notionalUsd) * 10_000 : 0;
  return {
    id: position.id,
    pairKey: position.pairKey,
    symbol: position.symbol,
    leadVenue: position.leadVenue,
    entropySymbol: position.entropySymbol,
    side: position.side,
    openedAt: position.openedAt,
    closedAt,
    qty: position.exitQty,
    entryPrice,
    exitPrice,
    notionalUsd,
    grossUsd,
    feesUsd: position.feesUsd,
    grossFeesUsd,
    rebateUsd,
    netBeforeRebateUsd,
    netBeforeRebateBps,
    netUsd,
    netBps,
    reason,
    estimated: position.estimated,
    orders: position.orders,
  };
}

export function createScalpTrader(deps: ScalpLiveDeps) {
  const { store, now, log } = deps;

  const loadedConfig = loadScalpLiveConfig(store.state<unknown>(SCALP_LIVE_CONFIG_KEY));
  let config: ScalpLiveConfig = loadedConfig.config;

  let runtime: ScalpRuntimeState = normalizeRuntime(store.state<unknown>(SCALP_LIVE_RUNTIME_KEY));
  const isScalpLivePosition = (item: unknown): item is ScalpLivePosition =>
    isObject(item)
    && typeof item.id === 'string'
    && typeof item.pairKey === 'string'
    && typeof item.symbol === 'string'
    && (item.side === 'buy' || item.side === 'sell')
    && (item.state === 'opening' || item.state === 'open' || item.state === 'closing' || item.state === 'stuck')
    && typeof item.qty === 'number'
    && isObject(item.plan)
    && isObject(item.market)
    && Array.isArray(item.orders);
  const active = new Map<string, ScalpLivePosition>();
  const savedActive = store.state<unknown>(SCALP_LIVE_ACTIVE_KEY);
  if (Array.isArray(savedActive)) {
    for (const item of savedActive) {
      if (isScalpLivePosition(item)) {
        active.set(item.id, item);
      }
    }
  }
  let history: ScalpClosedTrade[] = (() => {
    const raw = store.state<unknown>(SCALP_LIVE_HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is ScalpClosedTrade => isObject(item) && typeof item.id === 'string' && typeof item.netUsd === 'number').slice(0, SCALP_HISTORY_LIMIT);
  })();
  let summary: ScalpSummaryStorage = normalizeSummary(store.state<unknown>(SCALP_LIVE_SUMMARY_KEY), dayStart(now()));
  let openMisses: ScalpOpenMiss[] = (() => {
    const raw = store.state<unknown>(SCALP_LIVE_OPEN_MISSES_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is ScalpOpenMiss => isObject(item) && typeof item.pairKey === 'string' && isObject(item.order) && typeof item.order.clientId === 'number').slice(0, SCALP_OPEN_MISS_LIMIT);
  })();

  for (const position of active.values()) {
    if (position.pending && position.pending.clientId > runtime.lastClientId && position.pending.clientId <= SCALP_CLIENT_ID_MAX) {
      runtime.lastClientId = position.pending.clientId;
    }
  }

  let busy = false;
  let reschedule = false;
  let scheduled = false;
  const busyClosePulses = new Map<string, number>();
  const idleWaiters: (() => void)[] = [];
  const flushIdleWaiters = () => {
    if (!busy && !reschedule && !scheduled) {
      while (idleWaiters.length) idleWaiters.shift()!();
    }
  };
  const finishCycle = () => {
    busy = false;
    if (reschedule && !deps.stopped?.()) {
      reschedule = false;
      if (!scheduled) {
        scheduled = true;
        const timer = setImmediate(() => {
          scheduled = false;
          if (!deps.stopped?.()) void drive(); else flushIdleWaiters();
        });
        timer.unref?.();
      }
      return;
    }
    reschedule = false;
    flushIdleWaiters();
  };
  let posSeq = 0;
  // persistDirty（dirtyKeys）仅记录真实落盘失败或未提交撤单意图；deferredActiveDirty 仅供 trail 热路径极值延迟落盘，不触发 hasDirty() 阻断开仓。
  // openMisses 只是统计用的旁路记录：随下一次状态写盘一起落库，不计入 hasDirty，写不进去不挡发单。
  const dirtyKeys = { runtime: false, active: false, history: false, summary: false, openMisses: false };
  let deferredActiveDirty = false;
  const hasDirty = () => dirtyKeys.runtime || dirtyKeys.active || dirtyKeys.history || dirtyKeys.summary;
  let nextReconcileAt = now() + SCALP_RECONCILE_MS;
  let lastOperationAt = now();
  const mismatches = new PositionMismatchTracker();
  let blindSince: number | null = null;
  let lastSkip: { at: number; pairKey: string; reason: string } | null = null;
  let skipStats: ScalpSkipStats = { day: dayStart(now()), total: 0, byReason: {} };
  const lastSkipEvent = new Map<string, { at: number; reason: string }>();
  const alerts: LiveAlert[] = [];

  const activeList = () => [...active.values()].sort((a, b) => a.openedAt - b.openedAt);
  const saveStateDirect = (key: string, value: unknown, at: number) => {
    if (store.saveLiveState) store.saveLiveState(key, value, at);
    else store.setState(key, value, at);
  };
  const event = (symbol: string | null, text: string, at = now()) => {
    try { store.event(at, 'scalp', symbol, text); } catch { /* 告警与事件写盘失败不阻断执行 */ }
  };
  const alert = (key: string, text: string) => {
    if (alerts.some(item => item.key === key)) return;
    alerts.push({ key, text });
    if (alerts.length > SCALP_MAX_ALERTS) alerts.splice(0, alerts.length - SCALP_MAX_ALERTS);
  };
  const rollSummaryDay = (time: number) => {
    const today = dayStart(time);
    if (today > summary.day) {
      summary = { ...summary, day: today, dayNetUsd: 0, dayGrossFeesUsd: 0, dayRebateUsd: 0, dayNetBeforeRebateUsd: 0 };
    }
  };
  const feeRateOf = (leg: LegInfo): ScalpFeeRate => {
    const custom = deps.feeRate?.(leg);
    if (custom) {
      const gross = Number.isFinite(custom.grossFeeBps) ? custom.grossFeeBps : 0;
      const rate = Number.isFinite(custom.rebateRate) ? Math.min(ENTROPY_MAX_REBATE_RATE, Math.max(0, custom.rebateRate)) : 0;
      const rebate = gross > 0 ? gross * rate : 0;
      return { grossFeeBps: gross, rebateRate: rate, rebateBps: rebate, netFeeBps: gross - rebate };
    }
    const raw = deps.takerFeeBps(leg);
    const net = Number.isFinite(raw) ? raw : 0;
    return { grossFeeBps: net, rebateRate: 0, rebateBps: 0, netFeeBps: net };
  };
  const persistState = (keys: { runtime?: boolean; active?: boolean; history?: boolean; summary?: boolean }, at = now(), command?: DexCommandWrite, reference = 'scalp/runtime'): boolean => {
    const req = {
      runtime: Boolean(keys.runtime || dirtyKeys.runtime),
      active: Boolean(keys.active || dirtyKeys.active || deferredActiveDirty),
      history: Boolean(keys.history || dirtyKeys.history),
      summary: Boolean(keys.summary || dirtyKeys.summary),
    };
    if (!command && !req.runtime && !req.active && !req.history && !req.summary) return true;
    const withOpenMisses = dirtyKeys.openMisses;
    const write = () => {
      if (withOpenMisses) saveStateDirect(SCALP_LIVE_OPEN_MISSES_KEY, openMisses, at);
      if (req.runtime) saveStateDirect(SCALP_LIVE_RUNTIME_KEY, runtime, at);
      if (req.active) saveStateDirect(SCALP_LIVE_ACTIVE_KEY, activeList(), at);
      if (req.history) saveStateDirect(SCALP_LIVE_HISTORY_KEY, history, at);
      if (req.summary) saveStateDirect(SCALP_LIVE_SUMMARY_KEY, summary, at);
    };
    const clearDirty = () => {
      if (req.runtime) dirtyKeys.runtime = false;
      if (req.active) {
        dirtyKeys.active = false;
        deferredActiveDirty = false;
      }
      if (req.history) dirtyKeys.history = false;
      if (req.summary) dirtyKeys.summary = false;
      if (withOpenMisses) dirtyKeys.openMisses = false;
    };
    try {
      if (command) writeDexChange(command, reference, () => store.writeLiveTransaction(write));
      else store.writeLiveTransaction(write);
      clearDirty();
      return true;
    } catch (error) {
      if (req.runtime) dirtyKeys.runtime = true;
      if (req.active) {
        dirtyKeys.active = true;
        deferredActiveDirty = false;
      }
      if (req.history) dirtyKeys.history = true;
      if (req.summary) dirtyKeys.summary = true;
      log(`varlighter: 单边剥头皮状态写盘失败：${message(error)}`);
      return false;
    }
  };
  const persistActive = () => persistState({ active: true });
  const persistRuntime = () => persistState({ runtime: true });

  if (loadedConfig.droppedPairs.length > 0 || loadedConfig.limitsInvalid || loadedConfig.forcedOff) {
    const time = now();
    try {
      store.writeLiveTransaction(() => saveStateDirect(SCALP_LIVE_CONFIG_KEY, config, time));
    } catch (error) {
      log(`varlighter: 清理旧版剥头皮配置写盘失败：${message(error)}`);
    }
    const reasons: string[] = [];
    if (loadedConfig.droppedPairs.length > 0) reasons.push(`已自动移除升级前旧领先源配对：${loadedConfig.droppedPairs.slice(0, 6).join('、')}`);
    if (loadedConfig.limitsInvalid) reasons.push('持久化风控限额 limits 损坏，已重置为默认值并禁止带默认限额自动运行');
    const detail = `${reasons.join('；') || '配置异常已修复'}${loadedConfig.forcedOff ? '；总开关已自动关闭' : ''}`;
    log(`varlighter: ${detail}`);
    event(null, detail, time);
    if (loadedConfig.forcedOff) {
      alert(
        loadedConfig.limitsInvalid ? 'scalp-invalid-limits' : 'scalp-legacy-config',
        loadedConfig.limitsInvalid
          ? '【Entropy 剥头皮】持久化风控限额损坏，已自动关闭总开关，请核对限额后重新开启'
          : '【Entropy 剥头皮】升级前旧领先源配置已清理并关闭总开关，请核对 Binance 配对与独立账户后重新开启',
      );
    }
  }

  const legacyActive = [...active.values()].filter(isLegacyPosition);
  if (legacyActive.length > 0) {
    const time = now();
    let changed = false;
    for (const pos of legacyActive) {
      if (pos.state !== 'stuck') {
        pos.state = 'stuck';
        pos.note = '升级前旧领先源/主账户遗留持仓，请核对原 Entropy 账户后人工结清';
        pos.updatedAt = time;
        changed = true;
      }
    }
    const reason = '检测到升级前旧版剥头皮持仓，已停止自动运行；请核对原 Entropy 账户后人工结清（DISMISS）';
    if (runtime.halt !== reason) {
      runtime = { ...runtime, halt: reason.slice(0, 220), haltSeq: runtime.haltSeq + 1 };
      changed = true;
    }
    if (changed) persistState({ active: true, runtime: true }, time);
    alert(`scalp-legacy-pos:${runtime.haltSeq}`, `【Entropy 剥头皮停机】${reason}`);
  }

  const skip = (pairKey: string, reason: string) => {
    const time = now(), today = dayStart(time);
    if (skipStats.day !== today) skipStats = { day: today, total: 0, byReason: {} };
    const bucket = skipBucket(reason);
    skipStats.total++;
    skipStats.byReason[bucket] = (skipStats.byReason[bucket] ?? 0) + 1;
    lastSkip = { at: time, pairKey, reason };
    const prev = lastSkipEvent.get(pairKey);
    if (!prev || prev.reason !== reason || time - prev.at >= SKIP_EVENT_MS) {
      lastSkipEvent.set(pairKey, { at: time, reason });
      event(pairKey, `剥头皮开仓跳过：${reason}`, time);
    }
  };

  const selfExpectedEntropy = (entropySymbol: string): number => {
    const target = normalizeHlCoin(entropySymbol);
    let total = 0;
    for (const pos of active.values()) {
      if (isLegacyPosition(pos)) continue;
      if (normalizeHlCoin(pos.entropySymbol) === target) {
        total += (pos.side === 'buy' ? 1 : -1) * remainingOf(pos);
      }
    }
    return total;
  };

  const expectedOnExchange = (entropySymbol: string): number => selfExpectedEntropy(entropySymbol);

  const actualOnExchange = (snapshot: AccountSnapshot, entropySymbol: string): number => {
    const target = normalizeHlCoin(entropySymbol);
    return snapshot.positions
      .filter(item => normalizeHlCoin(item.symbol) === target)
      .reduce((sum, item) => sum + item.size, 0);
  };

  const latestConfirmedAtForCoin = (entropySymbol: string): number => {
    const target = normalizeHlCoin(entropySymbol);
    let latest = -Infinity;
    for (const pos of active.values()) {
      if (isLegacyPosition(pos) || normalizeHlCoin(pos.entropySymbol) !== target) continue;
      if (pos.updatedAt > latest) latest = pos.updatedAt;
      for (const ord of pos.orders) {
        if (ord.confirmAt > latest) latest = ord.confirmAt;
      }
    }
    for (const trade of history) {
      if (normalizeHlCoin(trade.entropySymbol) !== target) continue;
      if (trade.closedAt > latest) latest = trade.closedAt;
    }
    return latest;
  };

  const isPositionReflected = (pos: ScalpLivePosition, readAt: number): boolean => {
    let latestOpen = -Infinity;
    for (const order of pos.orders) {
      if ((order.role === 'open' || order.role === 'flip') && order.confirmAt > latestOpen) latestOpen = order.confirmAt;
    }
    return latestOpen > -Infinity ? latestOpen < readAt : pos.state !== 'opening' && pos.openedAt < readAt;
  };

  const selfCommittedSince = (readAt: number, draft?: ScalpLivePosition): number => {
    let used = 0;
    for (const pos of active.values()) {
      if (pos === draft || isLegacyPosition(pos)) continue;
      if (pos.state !== 'opening' && pos.qty <= 0) continue;
      if (!isPositionReflected(pos, readAt) && pos.plan.notionalUsd > 0) used += pos.plan.notionalUsd;
    }
    return used;
  };

  function halt(reason: string): void {
    const same = runtime.halt === reason;
    if (!same) {
      runtime.halt = reason.slice(0, 220);
      runtime.haltSeq += 1;
      persistRuntime();
      event(null, `单边剥头皮实盘已停止：${runtime.halt}`);
    }
    alert(`scalp-halt:${runtime.haltSeq}:${runtime.halt}`, `【Entropy 剥头皮实盘已停止】${runtime.halt}`);
  }

  function stuck(position: ScalpLivePosition, reason: string): void {
    position.state = 'stuck';
    position.note = reason.slice(0, 200);
    position.updatedAt = now();
    persistActive();
    event(position.pairKey, `剥头皮持仓需要人工处理：${position.note}`);
    alert(`scalp-stuck:${position.id}`, `【Entropy 剥头皮持仓卡住】${position.pairKey} 需要人工核对：${position.note}`);
    halt(`${position.pairKey} 需要人工处理：${position.note}`);
  }

  function bindingProblem(position: ScalpLivePosition, keys: LiveKeys): string | null {
    if (isLegacyPosition(position)) return '升级前旧领先源/主账户遗留持仓，请核对原 Entropy 账户后人工结清';
    if (!keys.entropy_scalp) return 'Entropy 剥头皮专用凭据已移除，无法继续操作';
    if (accountHashOf('entropy_scalp', keys) !== position.accountHash) {
      return 'Entropy 剥头皮原账户指纹与当前凭据不符，请核对原账户持仓后人工结清';
    }
    const cand = deps.candidateOf(position.pairKey);
    if (cand && (cand.entropyCoin !== position.entropySymbol || cand.entropy.market.id !== position.entropyMarketId)) {
      return '当前目录中的配对与原持仓合约不符，请核对后人工结清';
    }
    if (position.pending && position.pending.accountHash !== position.accountHash) {
      return '在途订单缺少原账户归属，请核对自编号后人工结清';
    }
    return null;
  }

  function legForPosition(position: ScalpLivePosition): LegInfo {
    const cand = deps.candidateOf(position.pairKey);
    if (cand && cand.entropyCoin === position.entropySymbol) return cand.entropy;
    return { venue: 'entropy', symbol: position.entropyCode, market: position.market };
  }

  function minOrderProblem(market: MarketSpec, qty: number, expectedPrice: number): string | null {
    const step = stepOf(market);
    const minBase = Math.max(step, market.minBase || 0);
    if (!(qty >= minBase - step / 2)) return `折算数量 ${qty} 低于合约最小下单手数 ${minBase}`;
    const minQuote = Math.max(10, market.minQuote || 0);
    if (qty * expectedPrice < minQuote) return `取整后下单额 ${fmt(qty * expectedPrice, 2)} 美元低于合约最小名义 ${minQuote} 美元`;
    return null;
  }

  function openGate(candidate: ScalpLiveCandidate, pairCfg: ScalpLivePairParams, draft?: ScalpLivePosition, signedNotionalUsd?: number): LiveBlock | null {
    const wait = (reason: string): LiveBlock => ({ reason, attention: false });
    const act = (reason: string): LiveBlock => ({ reason, attention: true });
    const lossBlock = deps.openGate?.();
    if (lossBlock) return wait(lossBlock.message);
    if (!config.on) return wait('剥头皮总开关未开');
    if (!pairCfg.enabled) return wait('该配对未启用剥头皮');
    if (runtime.halt) return act(`剥头皮已停止：${runtime.halt}`);
    if (hasDirty()) return act('剥头皮账本或状态尚未完成落盘，暂不开新仓');
    if (runtime.paused[candidate.pairKey]) return act(`该配对已自动暂停：${runtime.paused[candidate.pairKey]}`);
    if (config.limits.requireGrowthMode && candidate.entropy.market.growthMode !== 'enabled') {
      return wait('Entropy 合约未开启 growthMode（10× 费率），禁止开仓');
    }
    const cd = runtime.cooldown[candidate.pairKey] ?? 0;
    const time = now();
    if (cd > time) return wait(`冷却中（剩 ${Math.ceil((cd - time) / 1000)} 秒）`);
    const otherActive = [...active.values()].filter(pos => pos !== draft && !isLegacyPosition(pos));
    if (!draft && otherActive.some(pos => pos.pairKey === candidate.pairKey)) return wait('该配对已有持仓');
    if (otherActive.some(pos => normalizeHlCoin(pos.entropySymbol) === normalizeHlCoin(candidate.entropyCoin))) {
      return wait(`Entropy 合约 ${candidate.entropyCoin} 已被另一笔剥头皮持仓占用`);
    }
    if (otherActive.length >= config.limits.maxOpen) return wait(`同时持有已达上限 ${config.limits.maxOpen} 笔`);
    if (signedNotionalUsd !== undefined && Number.isFinite(signedNotionalUsd) && signedNotionalUsd > pairCfg.notionalUsd * 1.001) {
      return act(`已签名委托名义 ${fmt(signedNotionalUsd, 0)} 美元超过最新单笔名义上限 ${fmt(pairCfg.notionalUsd, 0)} 美元`);
    }
    const effectiveNotional = signedNotionalUsd !== undefined && Number.isFinite(signedNotionalUsd) && signedNotionalUsd > 0
      ? Math.max(pairCfg.notionalUsd, signedNotionalUsd)
      : pairCfg.notionalUsd;
    const usedNotional = otherActive.reduce((sum, pos) => sum + pos.plan.notionalUsd, 0);
    if (usedNotional + effectiveNotional > config.limits.maxNotionalUsd) {
      return wait(`总名义将达 ${fmt(usedNotional + effectiveNotional, 0)} 美元，超过上限 ${fmt(config.limits.maxNotionalUsd, 0)}`);
    }
    const { keys, problem } = deps.keys.read();
    if (problem) return act(problem);
    if (!keys.entropy_scalp) return act('尚未录入 Entropy 剥头皮专用凭据');
    if (
      sameHlAddress(keys.entropy?.address, keys.entropy_scalp.address)
      || sameHlAddress(deps.mainEntropyAddress?.() ?? undefined, keys.entropy_scalp.address)
    ) {
      return act('剥头皮账户地址不能与主 Entropy 账户相同，请改用独立主钱包或子账户');
    }
    if (
      sameHlAddress(keys.xyz?.address, keys.entropy_scalp.address)
      || sameHlAddress(deps.xyzAddress?.() ?? undefined, keys.entropy_scalp.address)
    ) {
      return act('剥头皮账户地址不能与 XYZ 账户相同，请改用独立主钱包或子账户');
    }
    const venueProb = deps.venueProblem();
    if (venueProb) return act(venueProb);
    const read = deps.account();
    if (!read || !freshAccountAt(read.at, time, SCALP_ACCOUNT_FRESH_MS)) return act('Entropy 剥头皮账户读数不够新');
    if (!read.snapshot.accountMode) return act('剥头皮账户模式尚未确认，禁止开仓（须为非统一账户）');
    if (!isSeparateHlMode(read.snapshot.accountMode)) {
      return act(`剥头皮账户当前为 ${read.snapshot.accountMode}（非独立模式），请先切换为非统一账户后再开仓`);
    }
    if (!draft) {
      const targetCoin = normalizeHlCoin(candidate.entropyCoin);
      const targetStep = stepOf(candidate.entropy.market);
      const targetWant = expectedOnExchange(candidate.entropyCoin);
      const targetHave = actualOnExchange(read.snapshot, candidate.entropyCoin);
      if (Math.abs(targetHave - targetWant) > targetStep / 2) {
        if (latestConfirmedAtForCoin(candidate.entropyCoin) > read.at) {
          return wait(`Entropy ${candidate.entropyCoin} 上一笔成交尚未反映到最新账户快照，等待账户刷新后再开新仓`);
        }
        return act(`Entropy 剥头皮账户在 ${candidate.entropyCoin} 存在未记录实仓或账实不符（记录期望 ${fmt(targetWant, 6)}、账户实际 ${fmt(targetHave, 6)}），禁止开新仓`);
      }
      for (const item of read.snapshot.positions) {
        if (!(Math.abs(item.size) > 1e-6)) continue;
        const itemCoin = normalizeHlCoin(item.symbol);
        if (itemCoin === targetCoin) continue;
        const want = expectedOnExchange(item.symbol);
        const have = actualOnExchange(read.snapshot, item.symbol);
        let itemStep = 1e-6;
        for (const pos of otherActive) {
          if (normalizeHlCoin(pos.entropySymbol) === itemCoin) { itemStep = stepOf(pos.market); break; }
        }
        if (Math.abs(have - want) > itemStep / 2 && read.at >= latestConfirmedAtForCoin(item.symbol)) {
          return act(`Entropy 剥头皮账户在 ${item.symbol} 存在未记录实仓或账实不符（记录期望 ${fmt(want, 6)}、账户实际 ${fmt(have, 6)}），禁止开新仓`);
        }
      }
    }
    if (candidate.entropy.market.onlyIsolated) {
      const targetCoin = normalizeHlCoin(candidate.entropyCoin);
      const snapPos = read.snapshot.positions.find(p => normalizeHlCoin(p.symbol) === targetCoin);
      const configuredLev = deps.maxLeverage?.();
      const baseLev = typeof configuredLev === 'number' && Number.isFinite(configuredLev) && configuredLev > 0
        ? configuredLev
        : (candidate.entropy.market.maxLeverage && candidate.entropy.market.maxLeverage > 0 ? candidate.entropy.market.maxLeverage : 1);
      const effLev = snapPos?.leverage !== null && snapPos?.leverage !== undefined && Number.isFinite(snapPos.leverage) && snapPos.leverage > 0
        ? Math.max(snapPos.leverage, baseLev)
        : baseLev;
      const isoCheck = checkOffHoursIsolatedLeverage({
        onlyIsolated: true,
        kind: candidate.kind ?? 'equity',
        ts: time,
        leverage: effLev,
        reduceOnly: false,
      });
      if (!isoCheck.allowed) {
        return wait(`Entropy ${candidate.entropyCoin}：${isoCheck.reason ?? '休市逐仓杠杆超过安全上限'}`);
      }
    }
    const committed = selfCommittedSince(read.at, draft);
    const avail = Math.max(0, read.snapshot.available - committed);
    // L054：仅当原持仓 draft 最新开仓确认严格早于账户快照时刻（已反映进余额）才允许按增量保证金放行 flip，否则按全额名义校验。
    if (draft && draft.state === 'open' && draft.qty > 0 && isPositionReflected(draft, read.at)) {
      const heldNotional = draft.entryQuote > 0 ? remainingOf(draft) * (draft.entryQuote / draft.qty) : draft.plan.notionalUsd;
      const incremental = Math.max(2, effectiveNotional - heldNotional);
      if (avail * 0.95 < Math.max(effectiveNotional * 0.05 + 2, incremental)) {
        return act(`Entropy 剥头皮账户可用余额 ${fmt(avail, 2)} 不足反手所需增量保证金`);
      }
    } else if (avail * 0.95 < effectiveNotional) {
      return act(`Entropy 剥头皮账户可用余额 ${fmt(avail, 2)}（含 5% 缓冲上限 ${fmt(avail * 0.95, 2)}）不足单笔名义 ${fmt(effectiveNotional, 0)}`);
    }
    rollSummaryDay(time);
    if (summary.dayNetUsd <= -config.limits.dailyLossUsd) {
      return act(`当日剥头皮亏损 ${fmt(-summary.dayNetUsd, 2)} 美元已达上限 ${fmt(config.limits.dailyLossUsd, 0)}`);
    }
    if (pairCfg.notionalUsd < Math.max(10, candidate.entropy.market.minQuote)) {
      return act(`单笔名义低于合约最小名义 ${Math.max(10, candidate.entropy.market.minQuote)} 美元`);
    }
    return null;
  }

  // 和本次订单结算或在途状态一起落盘，重启后按原编号核对不会重复计错。
  function recordOrderError(pairKey: string, why: string): void {
    const next = (runtime.errors[pairKey] ?? 0) + 1;
    runtime.errors[pairKey] = next;
    dirtyKeys.runtime = true;
    if (next >= config.limits.maxConsecutiveErrors && !runtime.paused[pairKey]) {
      runtime.paused[pairKey] = `连续 ${next} 次下单失败或状态不明（${why}）`;
      alert(`scalp-pause:${pairKey}`, `【Entropy 剥头皮暂停】${pairKey} ${runtime.paused[pairKey]}`);
      event(pairKey, `剥头皮已自动暂停：${runtime.paused[pairKey]}`);
    }
  }

  function resetOrderError(pairKey: string): void {
    if (runtime.errors[pairKey]) {
      delete runtime.errors[pairKey];
      dirtyKeys.runtime = true;
    }
  }

  function recordClosed(
    position: ScalpLivePosition,
    reason: string,
    confirmAt: number,
    nextOpen?: ScalpLivePosition,
    opts?: { abortOnSaveFail?: boolean; command?: DexCommandWrite },
  ): boolean {
    const trade = closedTradeOf(position, confirmAt, reason);
    const pairCfg = config.pairs[position.pairKey];
    const cdMs = pairCfg ? pairCfg.cooldownSec * 1000 : position.plan.cooldownSec * 1000;
    const nextRuntime: ScalpRuntimeState = {
      ...runtime,
      cooldown: Object.fromEntries(
        Object.entries({ ...runtime.cooldown, ...(nextOpen || cdMs <= 0 ? {} : { [position.pairKey]: confirmAt + cdMs }) })
          .filter(([, until]) => until > confirmAt),
      ),
    };
    active.delete(position.id);
    if (nextOpen) active.set(nextOpen.id, nextOpen);
    if (trade) {
      const tradeGrossFees = trade.grossFeesUsd ?? trade.feesUsd;
      const tradeRebate = trade.rebateUsd ?? 0;
      const tradeNetBeforeRebate = trade.netBeforeRebateUsd ?? trade.netUsd;
      rollSummaryDay(confirmAt);
      summary = {
        day: summary.day,
        dayNetUsd: summary.dayNetUsd + trade.netUsd,
        dayGrossFeesUsd: (summary.dayGrossFeesUsd ?? 0) + tradeGrossFees,
        dayRebateUsd: (summary.dayRebateUsd ?? 0) + tradeRebate,
        dayNetBeforeRebateUsd: (summary.dayNetBeforeRebateUsd ?? summary.dayNetUsd) + tradeNetBeforeRebate,
        totals: {
          trades: summary.totals.trades + 1,
          wins: summary.totals.wins + (trade.netUsd > 0 ? 1 : 0),
          netUsd: summary.totals.netUsd + trade.netUsd,
          grossUsd: (summary.totals.grossUsd ?? 0) + trade.grossUsd,
          feesUsd: (summary.totals.feesUsd ?? 0) + trade.feesUsd,
          grossFeesUsd: (summary.totals.grossFeesUsd ?? summary.totals.feesUsd ?? 0) + tradeGrossFees,
          rebateUsd: (summary.totals.rebateUsd ?? 0) + tradeRebate,
          netBeforeRebateUsd: (summary.totals.netBeforeRebateUsd ?? summary.totals.netUsd) + tradeNetBeforeRebate,
        },
        byPair: { ...summary.byPair },
      };
      const prevRow = summary.byPair[trade.pairKey] ?? {
        pairKey: trade.pairKey, trades: 0, wins: 0, netUsd: 0, grossUsd: 0, feesUsd: 0,
        grossFeesUsd: 0, rebateUsd: 0, netBeforeRebateUsd: 0,
      };
      summary.byPair[trade.pairKey] = {
        pairKey: trade.pairKey,
        trades: prevRow.trades + 1,
        wins: prevRow.wins + (trade.netUsd > 0 ? 1 : 0),
        netUsd: prevRow.netUsd + trade.netUsd,
        grossUsd: prevRow.grossUsd + trade.grossUsd,
        feesUsd: prevRow.feesUsd + trade.feesUsd,
        grossFeesUsd: (prevRow.grossFeesUsd ?? prevRow.feesUsd) + tradeGrossFees,
        rebateUsd: (prevRow.rebateUsd ?? 0) + tradeRebate,
        netBeforeRebateUsd: (prevRow.netBeforeRebateUsd ?? prevRow.netUsd) + tradeNetBeforeRebate,
      };
      history = [trade, ...history].slice(0, SCALP_HISTORY_LIMIT);
    }
    runtime = nextRuntime;
    const persisted = persistState({ runtime: true, active: true, history: Boolean(trade), summary: Boolean(trade) }, confirmAt, opts?.command, position.id);
    if (!persisted && opts?.abortOnSaveFail) return false;
    lastOperationAt = confirmAt;
    if (trade) {
      event(trade.pairKey, `剥头皮成交结束（${reason}）：${trade.side === 'buy' ? '多' : '空'} 净 ${fmt(trade.netUsd, 2)} 美元（${fmt(trade.netBps, 1)} bps）`, confirmAt);
      if (summary.dayNetUsd <= -config.limits.dailyLossUsd) {
        alert(`scalp-loss:${summary.day}`, `【Entropy 剥头皮】当日净亏损 ${fmt(-summary.dayNetUsd, 2)} 美元已达上限 ${fmt(config.limits.dailyLossUsd, 0)} 美元，已停止开新仓`);
      }
    } else if (reason === 'dismissed') {
      event(position.pairKey, '已人工结清卡住持仓（按已记录成交结算）', confirmAt);
    } else if (position.orders.length) {
      event(position.pairKey, `剥头皮开仓未成交（${reason}）`, confirmAt);
    }
    try { deps.onFinished?.(trade); } catch (error) { log(`varlighter: 剥头皮平仓收尾回调失败：${message(error)}`); }
    return persisted;
  }

  function orderTelemetry(position: ScalpLivePosition, pending: ScalpPendingOrder, leg: LegInfo, ackAt: number, zeroFill: boolean): Pick<ScalpLiveOrder, 'quotes' | 'path'> {
    const pair = (top: { bid: number; ask: number } | null): [number, number] | null =>
      top && Number.isFinite(top.bid) && Number.isFinite(top.ask) ? [top.bid, top.ask] : null;
    const at = (time: number): ScalpOrderQuotes => ({
      ent: pair(deps.entropyQuoteAt(leg, time)),
      lead: position.leadVenue === 'binance' ? pair(deps.leadQuoteAt(position.leadSymbol, time)) : null,
    });
    const quotes = { sent: at(pending.sentAt), ack: at(ackAt) };
    if (!zeroFill) return { quotes };
    const path: (number | null)[] = [];
    for (let i = 0; i < SCALP_PATH_MAX; i++) {
      const time = pending.sentAt + i * SCALP_PATH_STEP_MS;
      if (time > ackAt) break;
      const top = pair(deps.entropyQuoteAt(leg, time));
      path.push(top ? (pending.side === 'buy' ? top[1] : top[0]) : null);
    }
    return { quotes, path };
  }

  function applyOutcome(
    position: ScalpLivePosition,
    pending: ScalpPendingOrder,
    outcome: Extract<OrderOutcome, { kind: 'done' }>,
    leg: LegInfo,
    fallbackSource: OrderConfirmSource | 'account',
    prePlaceMs = 0,
  ): void {
    const filled = Math.max(0, Math.min(outcome.filledQty, pending.qty));
    const step = stepOf(position.market);
    const tol = step / 2;
    const price = outcome.avgPrice ?? pending.limit;
    const confirmAt = outcome.confirmAt ?? now();
    const fee = feeRateOf(leg);
    const fillNotional = filled * price;
    const grossFee = fillNotional * (fee.grossFeeBps / 10_000);
    const rebateFee = fillNotional * (fee.rebateBps / 10_000);
    const netFee = grossFee - rebateFee;
    const addFees = (target: ScalpLivePosition, addGross: number, addRebate: number) => {
      const prevGross = target.grossFeesUsd ?? target.feesUsd;
      const prevRebate = target.rebateUsd ?? 0;
      const nextGross = prevGross + addGross;
      const nextRebate = prevRebate + addRebate;
      target.grossFeesUsd = nextGross;
      target.rebateUsd = nextRebate;
      target.feesUsd = nextGross - nextRebate;
    };
    const slippageBps = filled > 0 && outcome.avgPrice !== null && Number.isFinite(outcome.avgPrice) && pending.expectedPrice > 0
      ? ((pending.side === 'buy' ? outcome.avgPrice - pending.expectedPrice : pending.expectedPrice - outcome.avgPrice) / pending.expectedPrice) * 10_000
      : null;
    // 只读行情历史的旁路记录：在成交量与价格都已确定之后取，任何异常都不影响入账。
    let telemetry: Pick<ScalpLiveOrder, 'quotes' | 'path'> = {};
    if (fallbackSource === 'sync' && typeof outcome.ackAt === 'number' && Number.isFinite(outcome.ackAt)) {
      try { telemetry = orderTelemetry(position, pending, leg, outcome.ackAt, filled <= tol); } catch { telemetry = {}; }
    }
    const makeOrderRecord = (role: ScalpOrderRole, qty: number, filledQty: number): ScalpLiveOrder => ({
      role,
      side: pending.side,
      clientId: pending.clientId,
      qty,
      filledQty,
      expectedPrice: pending.expectedPrice,
      limitPrice: pending.limit,
      avgPrice: outcome.avgPrice,
      slippageBps,
      leadMoveBps: pending.leadMoveBps,
      signalAt: pending.signalAt,
      sentAt: pending.sentAt,
      ackAt: outcome.ackAt ?? null,
      confirmAt,
      confirmSource: outcome.confirmSource ?? fallbackSource,
      status: outcome.note,
      ...(outcome.prepMs !== undefined && { prepMs: outcome.prepMs + prePlaceMs }),
      ...(outcome.httpMs !== undefined && { httpMs: outcome.httpMs }),
      ...(outcome.totalMs !== undefined && { totalMs: outcome.totalMs + prePlaceMs }),
      ...(outcome.submitTransport !== undefined && { submitTransport: outcome.submitTransport }),
      ...(outcome.iocMiss === true && filledQty <= tol && { iocMiss: true as const }),
      ...telemetry,
    });

    const pushOrder = (orders: ScalpLiveOrder[], item: ScalpLiveOrder) => {
      orders.push(item);
      if (orders.length > 40) orders.splice(0, orders.length - 40);
    };

    if (filled > tol) {
      try { deps.onEntropyFill?.(); } catch { /* ignore */ }
    }
    if (outcome.rejected) {
      recordOrderError(position.pairKey, outcome.note);
      if (pending.purpose === 'open') runtime.cooldown[position.pairKey] = confirmAt + SCALP_REJECT_RETRY_MS;
    } else if (filled > tol || fallbackSource === 'sync') {
      resetOrderError(position.pairKey);
    }
    position.pending = null;
    position.updatedAt = confirmAt;
    lastOperationAt = confirmAt;

    const canonical = makeOrderRecord(pending.purpose, pending.qty, filled <= tol ? 0 : filled);
    const emitTelemetry = () => {
      if (!deps.onOrderRecorded) return;
      try { deps.onOrderRecorded(position.pairKey, canonical); }
      catch (error) { log(`varlighter: 剥头皮订单遥测回调失败：${message(error)}`); }
    };

    const settle = () => {
      if (pending.purpose === 'open') {
        const openRecord = makeOrderRecord('open', pending.qty, filled);
        pushOrder(position.orders, openRecord);
        if (filled <= tol) {
          openMisses = [{ pairKey: position.pairKey, order: openRecord }, ...openMisses].slice(0, SCALP_OPEN_MISS_LIMIT);
          dirtyKeys.openMisses = true;
          recordClosed(position, 'not_filled', confirmAt);
          return;
        }
        position.state = 'open';
        // 事后经 REST/账户恢复的成交不得把 openedAt 重置为当前恢复时刻，以免静默延后 maxHoldSec 超时保护。
        position.openedAt = fallbackSource === 'sync' ? confirmAt : pending.sentAt;
        position.qty = filled;
        position.entryQuote = filled * price;
        position.grossFeesUsd = grossFee;
        position.rebateUsd = rebateFee;
        position.feesUsd = netFee;
        if (outcome.avgPrice === null) position.estimated = true;
        position.retryAt = 0;
        initTrailPeak(position, outcome.ackAt ?? confirmAt, pending.leadMidAtSend ?? null);
        persistActive();
        return;
      }

      if (pending.purpose === 'close') {
        pushOrder(position.orders, makeOrderRecord('close', pending.qty, filled));
        if (filled > tol) {
          position.exitQty += filled;
          position.exitQuote += filled * price;
          addFees(position, grossFee, rebateFee);
          if (outcome.avgPrice === null) position.estimated = true;
        }
        const remaining = remainingOf(position);
        if (remaining < step - tol) {
          recordClosed(position, position.closeReason ?? 'close', confirmAt);
          return;
        }
        position.state = 'closing';
        position.retryAt = confirmAt + SCALP_RETRY_MS;
        persistActive();
        return;
      }

      // flip 4 分支结算：先结清原持仓，再决定是否建新反向持仓
      const priorRem = pending.priorQty ?? remainingOf(position);
      if (filled <= tol) {
        pushOrder(position.orders, makeOrderRecord('flip', pending.qty, 0));
        position.state = 'open';
        position.closeReason = null;
        position.closeSignalAt = null;
        // IOC 正常没对上：下一条领先腿行情即可重新判断（与回测一致，见 docs/dexspread.md 第 52 节）。
        // 交易所拒单、没有受理（限流、保证金等）或查单得到的零成交仍等 1 秒，不让拒单按下单往返的节奏连发。
        position.retryAt = outcome.iocMiss === true ? 0 : confirmAt + SCALP_REJECT_RETRY_MS;
        persistActive();
        return;
      }
      if (filled < priorRem - tol) {
        pushOrder(position.orders, makeOrderRecord('flip', pending.qty, filled));
        position.exitQty += filled;
        position.exitQuote += filled * price;
        addFees(position, grossFee, rebateFee);
        if (outcome.avgPrice === null) position.estimated = true;
        position.state = 'open';
        position.closeReason = null;
        position.closeSignalAt = null;
        position.retryAt = 0; // 有成交即已撮合、余量按 IOC 撤销：下一条领先腿行情即可重新判断（见 docs/dexspread.md 第 52 节）
        persistActive();
        return;
      }
      const closeFill = Math.min(filled, priorRem);
      const newFill = Math.max(0, filled - closeFill);
      const closeShare = closeFill / filled;
      const closeGrossFee = grossFee * closeShare;
      const newGrossFee = grossFee - closeGrossFee;
      const closeRebateFee = rebateFee * closeShare;
      const newRebateFee = rebateFee - closeRebateFee;
      pushOrder(position.orders, makeOrderRecord('flip', closeFill, closeFill));
      position.exitQty += closeFill;
      position.exitQuote += closeFill * price;
      addFees(position, closeGrossFee, closeRebateFee);
      if (outcome.avgPrice === null) position.estimated = true;
      position.closeReason = 'flip';

      if (newFill <= tol) {
        recordClosed(position, 'flip', confirmAt);
        return;
      }
      const nextPlan = pending.nextPlan ?? position.plan;
      const nextPos: ScalpLivePosition = {
        id: `scalp-${confirmAt}-${++posSeq}`,
        pairKey: position.pairKey,
        symbol: position.symbol,
        leadVenue: position.leadVenue,
        leadSymbol: position.leadSymbol,
        leadMarketId: position.leadMarketId,
        entropySymbol: position.entropySymbol,
        entropyCode: position.entropyCode,
        entropyMarketId: position.entropyMarketId,
        accountHash: position.accountHash,
        market: position.market,
        side: pending.nextSide ?? opposite(position.side),
        state: 'open',
        openedAt: fallbackSource === 'sync' ? confirmAt : pending.sentAt,
        updatedAt: confirmAt,
        qty: newFill,
        entryQuote: newFill * price,
        exitQty: 0,
        exitQuote: 0,
        feesUsd: newGrossFee - newRebateFee,
        grossFeesUsd: newGrossFee,
        rebateUsd: newRebateFee,
        estimated: outcome.avgPrice === null,
        plan: nextPlan,
        pending: null,
        tries: 0,
        retryAt: 0,
        closeReason: null,
        closeSignalAt: null,
        note: '',
        orders: [makeOrderRecord('flip', pending.nextQty ?? newFill, newFill)],
      };
      initTrailPeak(nextPos, outcome.ackAt ?? confirmAt, pending.leadMidAtSend ?? null);
      recordClosed(position, 'flip', confirmAt, nextPos);
    };
    settle();
    emitTelemetry();
  }

  function sane(outcome: ResolveOutcome, pending: ScalpPendingOrder, market: MarketSpec): ResolveOutcome | { kind: 'unknown'; reason: string } {
    if (outcome.kind === 'done' && !(outcome.filledQty >= 0 && outcome.filledQty <= pending.qty + stepOf(market) / 2)) {
      return { kind: 'unknown', reason: '回报成交量超过委托量' };
    }
    return outcome;
  }

  async function sendOrder(
    position: ScalpLivePosition,
    orderInput: Omit<ScalpPendingOrder, 'clientId' | 'sentAt' | 'accountHash'>,
    leg: LegInfo,
    beforeCommit?: () => void,
    rollback?: () => void,
    openGuard?: () => string | null,
  ): Promise<boolean> {
    const tPrepStart = deps.monoNow?.();
    const keys = deps.keys.read().keys;
    const binding = bindingProblem(position, keys);
    if (binding) {
      stuck(position, binding);
      return false;
    }
    if (deps.stopped?.()) throw new ScalpNotSentError('服务正在停止', 'stopped');
    const at = now();
    const nextId = Math.max(runtime.lastClientId + 1, SCALP_CLIENT_ID_BASE);
    if (nextId > SCALP_CLIENT_ID_MAX) {
      stuck(position, '剥头皮自编号已达到 2^46 上限');
      return false;
    }
    const prevLastId = runtime.lastClientId;
    const prevPending = position.pending;
    const prevUpdated = position.updatedAt;
    const prevState = position.state;
    const prevCloseReason = position.closeReason;
    const prevCloseSignal = position.closeSignalAt;
    const hadInActive = active.has(position.id);

    runtime.lastClientId = nextId;
    const pending: ScalpPendingOrder = { ...orderInput, accountHash: position.accountHash, clientId: nextId, sentAt: at };
    beforeCommit?.();
    position.pending = pending;
    position.updatedAt = at;
    active.set(position.id, position);

    const flushHistory = dirtyKeys.history;
    const flushSummary = dirtyKeys.summary;
    const flushOpenMisses = dirtyKeys.openMisses;
    try {
      store.writeLiveTransaction(() => {
        if (flushOpenMisses) saveStateDirect(SCALP_LIVE_OPEN_MISSES_KEY, openMisses, at);
        saveStateDirect(SCALP_LIVE_RUNTIME_KEY, runtime, at);
        saveStateDirect(SCALP_LIVE_ACTIVE_KEY, activeList(), at);
        if (flushHistory) saveStateDirect(SCALP_LIVE_HISTORY_KEY, history, at);
        if (flushSummary) saveStateDirect(SCALP_LIVE_SUMMARY_KEY, summary, at);
      });
      dirtyKeys.runtime = false;
      dirtyKeys.active = false;
      deferredActiveDirty = false;
      if (flushHistory) dirtyKeys.history = false;
      if (flushSummary) dirtyKeys.summary = false;
      if (flushOpenMisses) dirtyKeys.openMisses = false;
    } catch (error) {
      runtime.lastClientId = prevLastId;
      position.pending = prevPending;
      position.updatedAt = prevUpdated;
      position.state = prevState;
      position.closeReason = prevCloseReason;
      position.closeSignalAt = prevCloseSignal;
      rollback?.();
      if (!hadInActive) active.delete(position.id);
      throw new ScalpNotSentError(`保存剥头皮下单意图失败：${message(error)}`, 'persist');
    }

    let beforeSendFailed = false;
    let beforeSendKind: ScalpNotSentKind = 'unsent';
    const venueOrder: VenueOrder = {
      market: leg.market,
      side: pending.side,
      qty: pending.qty,
      limit: pending.limit,
      reduceOnly: pending.reduceOnly,
      clientId: pending.clientId,
      verifyIdentity: true,
      beforeSend() {
        const currentKeys = deps.keys.read().keys;
        if (bindingProblem(position, currentKeys) || currentKeys.entropy_scalp?.privateKey !== keys.entropy_scalp?.privateKey || currentKeys.entropy_scalp?.master !== keys.entropy_scalp?.master) {
          beforeSendFailed = true;
          beforeSendKind = 'binding';
          throw new Error('发送前 Entropy 剥头皮凭据已变化');
        }
        if (deps.stopped?.()) {
          beforeSendFailed = true;
          beforeSendKind = 'stopped';
          throw new Error('服务正在停止');
        }
        if (openGuard) {
          const problem = openGuard();
          if (problem) {
            beforeSendFailed = true;
            beforeSendKind = 'open_guard';
            throw new Error(problem);
          }
        }
      },
    };

    const linkOrder = () => {
      if (!deps.onOrderSent) return;
      try {
        deps.onOrderSent({
          venue: 'entropy',
          address: keys.entropy_scalp!.address,
          cloid: cloidOf(pending.clientId),
          positionId: position.id,
          purpose: pending.purpose,
          leg,
          assumedFeeBps: feeRateOf(leg).netFeeBps,
          at: pending.sentAt,
        });
      } catch (error) {
        log(`varlighter: 剥头皮保存 Entropy 订单关联失败：${message(error)}`);
      }
    };
    const abortUnsent = (reason: string, kind: ScalpNotSentKind): never => {
      position.pending = null;
      if (prevState === 'open' && pending.purpose === 'flip') {
        position.state = 'open';
        position.closeReason = null;
        position.closeSignalAt = null;
      } else {
        position.state = prevState;
      }
      rollback?.();
      if (!hadInActive) active.delete(position.id);
      // The caller commits this withdrawal with its stop, retry or risk-limit decision.
      dirtyKeys.active = true;
      throw new ScalpNotSentError(reason, kind);
    };

    const tSendStart = deps.monoNow?.();
    const prePlaceMs = tPrepStart !== undefined && tSendStart !== undefined
      ? Math.max(0, Math.round(tSendStart - tPrepStart))
      : 0;
    const placePromise = deps.trader(keys).place(venueOrder, deps.signalFor);

    let rawOutcome: ResolveOutcome;
    try {
      rawOutcome = sane(await placePromise, pending, position.market);
    } catch (error) {
      const reason = scrub(message(error));
      if (beforeSendFailed) abortUnsent(reason, beforeSendKind);
      linkOrder();
      log(`varlighter: 剥头皮 ${position.pairKey} 下单异常（按结果未知处理）：${reason}`);
      recordOrderError(position.pairKey, reason);
      position.retryAt = now() + 2_000;
      persistActive();
      return false;
    }

    if (
      beforeSendFailed
      || (rawOutcome.kind === 'done' && rawOutcome.filledQty <= stepOf(position.market) / 2 && rawOutcome.note.startsWith('没有发出：'))
    ) {
      const reason = rawOutcome.kind === 'done' ? rawOutcome.note.replace(/^没有发出：/, '') : '发送前检查未通过';
      abortUnsent(scrub(reason), beforeSendFailed ? beforeSendKind : 'unsent');
    }

    linkOrder();

    if (rawOutcome.kind === 'unknown' || rawOutcome.kind === 'absent') {
      const reason = rawOutcome.kind === 'unknown' ? rawOutcome.reason : '连接器回报订单不存在';
      log(`varlighter: 剥头皮 ${position.pairKey} 订单状态不明：${reason}`);
      recordOrderError(position.pairKey, reason);
      position.retryAt = now() + 2_000;
      persistActive();
      return false;
    }

    applyOutcome(position, pending, rawOutcome, leg, 'sync', prePlaceMs);
    return true;
  }

  async function resolvePending(position: ScalpLivePosition): Promise<void> {
    const pending = position.pending;
    if (!pending) return;
    const keys = deps.keys.read().keys;
    const binding = bindingProblem(position, keys);
    if (binding) {
      stuck(position, binding);
      return;
    }
    const leg = legForPosition(position);
    const age = now() - pending.sentAt;
    let queried: ResolveOutcome;
    try {
      queried = sane(await deps.trader(keys).resolve({
        market: position.market,
        side: pending.side,
        qty: pending.qty,
        limit: pending.limit,
        reduceOnly: pending.reduceOnly,
        clientId: pending.clientId,
        verifyIdentity: true,
      }, pending.sentAt, deps.signalFor), pending, position.market);
    } catch (error) {
      if (deps.stopped?.()) return;
      queried = { kind: 'unknown', reason: `查单失败：${scrub(message(error))}` };
    }
    if (deps.stopped?.()) return;

    const queryNote = queried.kind === 'done' ? '' : (queried.kind === 'unknown' ? queried.reason : '查无此单');
    let outcome: OrderOutcome = queried.kind === 'done' ? queried : { kind: 'unknown', reason: queryNote };
    if (queried.kind !== 'done' && !isAccountRecoveryBlocked(queried) && age >= Math.max(SCALP_POSITION_CHECK_MS, ORDER_EXPIRY_MS.entropy)) {
      try {
        const snapshot = await deps.readAccount(deps.signalFor(), keys);
        if (deps.stopped?.()) return;
        const tol = stepOf(position.market) / 2;
        const delta = (actualOnExchange(snapshot, position.entropySymbol) - expectedOnExchange(position.entropySymbol)) * (pending.side === 'buy' ? 1 : -1);
        if (delta > tol && delta <= pending.qty + tol) {
          if (queried.kind === 'absent') {
            outcome = { kind: 'unknown', reason: `交易所查无此单但账户持仓出现变化，禁止按持仓差额结单（${queryNote}）` };
          } else {
            outcome = { kind: 'done', filledQty: Math.min(pending.qty, delta), avgPrice: null, note: '按账户持仓核对', confirmAt: now() };
          }
        } else if (Math.abs(delta) <= tol) {
          if (now() - pending.sentAt >= ORDER_EXPIRY_MS.entropy && queried.kind === 'absent') {
            outcome = { kind: 'done', filledQty: 0, avgPrice: null, note: '查无此单且账户持仓无变化', confirmAt: now() };
          } else {
            outcome = { kind: 'unknown', reason: `账户持仓暂未变化，继续核对（${queryNote}）` };
          }
        } else {
          outcome = { kind: 'unknown', reason: '账户持仓与记录不匹配' };
        }
      } catch (error) {
        if (deps.stopped?.()) return;
        outcome = { kind: 'unknown', reason: `读账户失败：${scrub(message(error))}` };
      }
    }

    if (deps.stopped?.()) return;
    const postBinding = bindingProblem(position, deps.keys.read().keys);
    if (postBinding) {
      stuck(position, postBinding);
      return;
    }

    if (outcome.kind === 'unknown') {
      pending.resolveAttempts = (pending.resolveAttempts ?? 0) + 1;
      if (age >= SCALP_UNKNOWN_STUCK_MS && pending.resolveAttempts >= SCALP_UNKNOWN_MIN_CHECKS) {
        stuck(position, `Entropy 订单状态长期未确认（已有效核对 ${pending.resolveAttempts} 次：${outcome.reason}）`);
        return;
      }
      position.retryAt = now() + SCALP_RETRY_MS;
      persistActive();
      return;
    }

    applyOutcome(position, pending, outcome, leg, queried.kind === 'done' ? (outcome.confirmSource ?? 'rest') : 'account');
  }

  function noteCloseFail(position: ScalpLivePosition, err: Error, kind: string): void {
    position.closeNotSentTries = (position.closeNotSentTries ?? 0) + 1;
    if (position.closeNotSentTries >= SCALP_CLOSE_NOT_SENT_MAX_TRIES) {
      stuck(position, `${kind}连续 ${position.closeNotSentTries} 次未能提交：${err.message}`);
      return;
    }
    const since = (position.failSince ??= now());
    if (now() - since >= SCALP_FAIL_STUCK_MS) {
      stuck(position, `${kind}长时间无法落库或提交：${err.message}`);
      return;
    }
    if (now() - since >= SCALP_FAIL_ALERT_MS) {
      alert(`scalp-fail:${position.id}`, `【Entropy 剥头皮】${position.pairKey} ${kind}暂无法提交（${err.message}）`);
    }
    position.retryAt = now() + SCALP_RETRY_MS;
    persistActive();
  }

  async function sendCloseOrder(position: ScalpLivePosition, leg: LegInfo): Promise<void> {
    const time = now();
    const step = stepOf(position.market);
    const remaining = remainingOf(position);
    const qty = floorTo(remaining, position.market.sizeDecimals ?? 0);
    if (qty < step - step / 2) {
      recordClosed(position, position.closeReason ?? 'close', time);
      return;
    }
    const quote = deps.entropyQuoteAt(leg, time);
    if (!quote || !(quote.bid > 0 && quote.ask >= quote.bid)) {
      const since = (position.noQuoteSince ??= time);
      if (time - since >= SCALP_NO_QUOTE_STUCK_MS) {
        stuck(position, 'Entropy 长期没有有效盘口，剩余持仓无法平掉');
        return;
      }
      if (time - since >= SCALP_NO_QUOTE_ALERT_MS) {
        alert(`scalp-noquote:${position.id}`, `【Entropy 剥头皮】${position.pairKey} 平仓取不到盘口，已等 ${Math.round((time - since) / 1000)} 秒`);
      }
      position.retryAt = time + SCALP_RETRY_MS;
      persistActive();
      return;
    }
    position.noQuoteSince = null;
    if (position.tries >= SCALP_CLOSE_MAX_TRIES) {
      stuck(position, `连续 ${position.tries} 次平仓仍未平完剩余 ${fmt(remaining, 6)}`);
      return;
    }
    const side = opposite(position.side);
    const expectedPrice = side === 'buy' ? quote.ask : quote.bid;
    const slippageBps = config.pairs[position.pairKey]?.closeSlippageBps ?? position.plan.closeSlippageBps;
    const [limit] = limitPrice(leg, side, expectedPrice, slippageBps);
    const prevTries = position.tries;
    const prevFailSince = position.failSince;
    const prevCloseNotSentTries = position.closeNotSentTries ?? 0;
    try {
      await sendOrder(
        position,
        {
          purpose: 'close',
          side,
          qty,
          limit,
          reduceOnly: true,
          expectedPrice,
          signalAt: position.closeSignalAt ?? time,
          leadMoveBps: 0,
        },
        leg,
        () => {
          position.state = 'closing';
          position.tries += 1;
          position.failSince = null;
          position.closeNotSentTries = 0;
        },
        () => {
          position.tries = prevTries;
          position.failSince = prevFailSince;
          position.closeNotSentTries = prevCloseNotSentTries;
        },
      );
    } catch (error) {
      if (error instanceof ScalpNotSentError) {
        if (error.kind === 'stopped' || deps.stopped?.()) {
          persistState({});
          return;
        }
        noteCloseFail(position, error, '平仓单');
        return;
      }
      throw error;
    }
  }

  async function advancePosition(position: ScalpLivePosition): Promise<void> {
    if (position.state === 'stuck') return;
    if (position.pending) {
      if (now() < position.retryAt) return;
      await resolvePending(position);
      return;
    }
    if (position.state === 'opening') {
      // 无在途 pending 的未建仓草稿（崩溃遗留），安全移除
      active.delete(position.id);
      persistActive();
      return;
    }
    const time = now();
    if (position.state === 'open') {
      const holdMs = position.plan.maxHoldSec * 1000;
      if (time - position.openedAt >= holdMs) {
        busyClosePulses.delete(position.id);
        position.state = 'closing';
        position.closeReason = 'timeout';
        position.closeSignalAt = time;
        position.retryAt = 0;
      } else if (position.plan.exit === 'trail' && time >= position.retryAt) {
        if (!updateAndCheckTrail(position, time)) return;
        busyClosePulses.delete(position.id);
        position.state = 'closing';
        position.closeReason = 'trail';
        position.closeSignalAt = position.trailTriggeredAt ?? time;
        position.retryAt = 0;
      } else if (!isLegacyPosition(position) && time >= position.retryAt && busyClosePulses.has(position.id)) {
        const pulseAt = busyClosePulses.get(position.id)!;
        busyClosePulses.delete(position.id);
        const cand = deps.candidateOf(position.pairKey);
        const effCfg = config.pairs[position.pairKey] ?? defaultScalpPairParams(position.pairKey);
        const sig = cand ? evalPairSignal(cand, effCfg, position, time) : null;
        if (sig && sig.kind === 'flip' && cand) {
          await executeSignal(cand, effCfg, position, sig, pulseAt);
          return;
        }
        position.state = 'closing';
        position.closeReason = 'reverse';
        position.closeSignalAt = pulseAt;
        position.retryAt = 0;
      } else {
        return;
      }
    }
    if (position.state === 'closing' && time >= position.retryAt) {
      await sendCloseOrder(position, legForPosition(position));
    }
  }

  function validLeadMidAt(symbol: string, at: number): number | null {
    const top = deps.leadQuoteAt(symbol, at);
    if (!top || !(top.bid > 0 && top.ask >= top.bid)) return null;
    const mid = (top.bid + top.ask) / 2;
    return Number.isFinite(mid) && mid > 0 ? mid : null;
  }

  function initTrailPeak(position: ScalpLivePosition, at: number, fallbackLeadMid: number | null): void {
    if (position.plan.exit !== 'trail') return;
    const mid = validLeadMidAt(position.leadSymbol, at)
      ?? (typeof fallbackLeadMid === 'number' && Number.isFinite(fallbackLeadMid) && fallbackLeadMid > 0 ? fallbackLeadMid : null);
    if (mid === null) return;
    position.bestLeadMid = mid;
    position.bestLeadAt = at;
  }

  function updateAndCheckTrail(position: ScalpLivePosition, at: number): boolean {
    if (isLegacyPosition(position) || position.plan.exit !== 'trail') return false;
    if (typeof position.trailTriggeredAt === 'number' && Number.isFinite(position.trailTriggeredAt)) return true;
    const top = deps.leadQuoteAt(position.leadSymbol, at);
    if (!top || !(top.bid > 0 && top.ask >= top.bid)) return false;
    const freshAt = top.streamAt !== undefined ? Math.max(top.at, top.streamAt) : top.at;
    if (position.bestLeadMid === undefined || position.bestLeadMid === null || !(position.bestLeadMid > 0)) {
      if (at - freshAt > config.limits.maxQuoteAgeSec * 1000) return false;
    }
    const mid = (top.bid + top.ask) / 2;
    if (!Number.isFinite(mid) || !(mid > 0)) return false;
    const curBest = typeof position.bestLeadMid === 'number' && Number.isFinite(position.bestLeadMid) && position.bestLeadMid > 0
      ? position.bestLeadMid
      : null;
    if (curBest === null) {
      position.bestLeadMid = mid;
      position.bestLeadAt = at;
      deferredActiveDirty = true;
      return false;
    }
    const dir = position.side === 'buy' ? 1 : -1;
    const improved = dir > 0 ? mid > curBest : mid < curBest;
    const peak = improved ? mid : curBest;
    if (improved) {
      position.bestLeadMid = peak;
      position.bestLeadAt = at;
      deferredActiveDirty = true;
    }
    const trailBps = position.plan.trailBps ?? DEFAULT_SCALP_TRAIL_BPS;
    const pullbackBps = dir * ((peak - mid) / peak) * 10_000;
    if (pullbackBps >= trailBps) {
      position.trailTriggeredAt = at;
      deferredActiveDirty = true;
      return true;
    }
    return false;
  }

  function reconcile(): void {
    const time = now();
    if (time < nextReconcileAt) return;
    nextReconcileAt = time + SCALP_RECONCILE_MS;
    const positions = [...active.values()].filter(pos => !isLegacyPosition(pos));
    if (positions.some(pos => pos.state === 'opening' || pos.state === 'closing' || pos.pending !== null)) {
      mismatches.reset();
      return;
    }
    const checks = new Map<string, { coin: string; step: number }>();
    for (const pos of positions) {
      checks.set(normalizeHlCoin(pos.entropySymbol), { coin: pos.entropySymbol, step: stepOf(pos.market) });
    }
    if (config.on && !runtime.halt) {
      for (const [key, cfg] of Object.entries(config.pairs)) {
        if (!cfg.enabled) continue;
        const cand = deps.candidateOf(key);
        if (cand && !checks.has(normalizeHlCoin(cand.entropyCoin))) {
          checks.set(normalizeHlCoin(cand.entropyCoin), { coin: cand.entropyCoin, step: stepOf(cand.entropy.market) });
        }
      }
    }
    const keys = deps.keys.read().keys;
    if (!keys.entropy_scalp) {
      if (!checks.size) {
        mismatches.reset();
        blindSince = null;
      }
      return;
    }
    const read = deps.account();
    if (!read || !freshAccountAt(read.at, time, SCALP_ACCOUNT_FRESH_MS)) {
      if (!checks.size) {
        mismatches.reset();
        blindSince = null;
        return;
      }
      blindSince ??= time;
      if (positions.length && time - blindSince >= SCALP_ACCOUNT_BLIND_ALERT_MS) {
        alert(`scalp-blind:${Math.floor(blindSince / 60_000)}`, '【Entropy 剥头皮】剥头皮专用账户超过 10 分钟读不到，有实盘持仓无法对账');
      }
      return;
    }
    // 对专用 entropy_scalp 账户同时扫描已禁用/未配置合约上的外部或残余非零持仓，防止野仓失察。
    for (const item of read.snapshot.positions) {
      if (!(Math.abs(item.size) > 1e-6)) continue;
      const coin = normalizeHlCoin(item.symbol);
      if (!checks.has(coin)) {
        checks.set(coin, { coin: item.symbol, step: 1e-6 });
      }
    }
    if (!checks.size) {
      mismatches.reset();
      blindSince = null;
      return;
    }
    if (read.at < lastOperationAt + SCALP_RECONCILE_SETTLE_MS) return;
    blindSince = null;
    const problems: PositionMismatch[] = [];
    const accountHash = accountHashOf('entropy_scalp', keys);
    for (const [coin, item] of checks) {
      const want = expectedOnExchange(item.coin);
      const have = actualOnExchange(read.snapshot, item.coin);
      if (Math.abs(want - have) > item.step / 2) {
        problems.push({
          key: `${accountHash}:${coin}`, at: read.at,
          text: `Entropy ${item.coin} 记录期望 ${fmt(want, 6)}、账户实际 ${fmt(have, 6)}`,
        });
      }
    }
    const confirmed = mismatches.confirm(problems);
    if (confirmed.length) halt(`Entropy 账户净持仓与剥头皮记录对不上：${confirmed.join('；')}`);
  }

  async function drive(): Promise<void> {
    if (busy) {
      reschedule = true;
      return;
    }
    busy = true;
    try {
      if (hasDirty() || deferredActiveDirty) persistState({});
      for (const position of [...active.values()]) {
        if (deps.stopped?.()) return;
        try {
          await advancePosition(position);
        } catch (error) {
          position.retryAt = now() + SCALP_RETRY_MS;
          log(`varlighter: 剥头皮 ${position.pairKey} 推进失败：${message(error)}`);
        }
      }
      try { reconcile(); } catch (error) { log(`varlighter: 剥头皮对账失败：${message(error)}`); }
    } finally {
      finishCycle();
    }
  }

  function kick(): void {
    void drive();
  }

  function evalPairSignal(candidate: ScalpLiveCandidate, cfg: ScalpLivePairParams, position: ScalpLivePosition | undefined, time: number): {
    kind: 'open' | 'close' | 'flip';
    side: Side;
    entTop: ScalpQuote;
    moveBps: number;
    leadMid: number;
  } | null {
    const maxAgeMs = config.limits.maxQuoteAgeSec * 1000;
    const winMs = position ? position.plan.windowMs : cfg.windowMs;
    const a1 = deps.leadQuoteAt(candidate.binanceSymbol, time);
    const e1 = deps.entropyQuoteAt(candidate.entropy, time);
    if (!a1 || !e1 || !(a1.bid > 0 && a1.ask >= a1.bid && e1.bid > 0 && e1.ask >= e1.bid)) return null;
    // 用连接段存活时刻 streamAt（未提供时回退 at）判新鲜度，避免 Hyperliquid bbo 静默不变价被误判过旧；
    // 已有持仓时绝不因行情年龄静默拦掉风控减仓/反向平仓（L084），仅开新仓与反手新开受其约束。
    const leadFreshAt = a1.streamAt !== undefined ? Math.max(a1.at, a1.streamAt) : a1.at;
    const entFreshAt = e1.streamAt !== undefined ? Math.max(e1.at, e1.streamAt) : e1.at;
    const quoteStale = time - leadFreshAt > maxAgeMs || time - entFreshAt > maxAgeMs;
    if (!position && quoteStale) {
      skip(candidate.pairKey, '一档行情已超过有效期');
      return null;
    }
    const gapBps = priceGapBpsOf(a1, e1);
    const a0 = deps.leadQuoteAt(candidate.binanceSymbol, time - winMs);
    const e0 = deps.entropyQuoteAt(candidate.entropy, time - winMs);
    if (!a0 || !e0 || !(a0.bid > 0 && a0.ask >= a0.bid && e0.bid > 0 && e0.ask >= e0.bid)) return null;

    const aMid1 = (a1.bid + a1.ask) / 2, aMid0 = (a0.bid + a0.ask) / 2;
    const eMid1 = (e1.bid + e1.ask) / 2, eMid0 = (e0.bid + e0.ask) / 2;
    if (!(aMid0 > 0 && eMid0 > 0)) return null;

    const moveBps = ((aMid1 - aMid0) / aMid0) * 10_000;
    const dir = Math.sign(moveBps);
    if (dir === 0) return null;
    const side: Side = dir > 0 ? 'buy' : 'sell';
    const followedBps = (((eMid1 - eMid0) / eMid0) * 10_000) * dir;

    if (position) {
      const plan = position.plan;
      if (plan.exit === 'hold' || plan.exit === 'trail') return null;
      if (side === position.side) return null;
      if (Math.abs(moveBps) < plan.exitBps) return null;
      const mirror = followedBps < plan.exitBps * plan.followShare;
      if (plan.exit === 'reverse') return { kind: 'close', side, entTop: e1, moveBps, leadMid: aMid1 };
      if (plan.exit === 'mirror') return mirror ? { kind: 'close', side, entTop: e1, moveBps, leadMid: aMid1 } : null;
      if (!mirror) return null;
      // flip：若新开条件此时不允许开新仓（含行情超期或实时价差超 5%），自动降级为只减仓平掉原持仓（不拦风控降险）
      if (quoteStale || gapBps === null || gapBps > IDENTITY_MAX_GAP_BPS) {
        return { kind: 'close', side, entTop: e1, moveBps, leadMid: aMid1 };
      }
      const gate = openGate(candidate, cfg, position);
      return gate ? { kind: 'close', side, entTop: e1, moveBps, leadMid: aMid1 } : { kind: 'flip', side, entTop: e1, moveBps, leadMid: aMid1 };
    }

    if (gapBps === null || gapBps > IDENTITY_MAX_GAP_BPS) {
      skip(candidate.pairKey, `Binance 与 Entropy 价差 ${gapBps === null ? '未知' : fmt(gapBps, 0)} bps 超过 5% 保护阈值`);
      return null;
    }
    if (Math.abs(moveBps) < cfg.triggerBps) return null;
    if (followedBps >= cfg.triggerBps * cfg.followShare) return null;
    return { kind: 'open', side, entTop: e1, moveBps, leadMid: aMid1 };
  }

  /** Binance 仅挂单量变化、最优买卖价未变时的轻量心跳：不评估信号，仅在持仓到期时唤醒平仓。 */
  function onLeadHeartbeat(pairKey: string, at = now()): void {
    if (deps.stopped?.()) return;
    const position = [...active.values()].find(pos => pos.pairKey === pairKey);
    if (!position || isLegacyPosition(position) || position.state !== 'open' || position.pending !== null || at < position.retryAt) return;
    if (at - position.openedAt < position.plan.maxHoldSec * 1000) return;
    if (busy) { reschedule = true; return; }
    kick();
  }

  /** 行情流领先腿一档推进热路径：完全同步筛选，确定发单才进入异步执行。 */
  function onLeadTick(candidate: ScalpLiveCandidate, at = now()): void {
    if (deps.stopped?.()) return;
    const position = [...active.values()].find(pos => pos.pairKey === candidate.pairKey);
    if (busy) {
      if (
        position
        && !isLegacyPosition(position)
        && position.state === 'open'
        && position.pending === null
      ) {
        if (at - position.openedAt >= position.plan.maxHoldSec * 1000) {
          reschedule = true;
        } else if (position.plan.exit === 'trail' && at >= position.retryAt && updateAndCheckTrail(position, at)) {
          reschedule = true;
        } else if (at >= position.retryAt) {
          const effCfg = config.pairs[candidate.pairKey] ?? defaultScalpPairParams(candidate.pairKey);
          const sig = evalPairSignal(candidate, effCfg, position, at);
          if (sig && (sig.kind === 'close' || sig.kind === 'flip')) {
            if (!busyClosePulses.has(position.id)) busyClosePulses.set(position.id, at);
            reschedule = true;
          }
        }
      }
      return;
    }
    if (!position && runtime.halt) return;
    if (position && (isLegacyPosition(position) || position.state !== 'open' || position.pending !== null || at < position.retryAt)) return;
    const cfg = config.pairs[candidate.pairKey];
    if (!position && (!config.on || !cfg?.enabled)) return;
    if (position && at - position.openedAt >= position.plan.maxHoldSec * 1000) {
      kick();
      return;
    }
    if (position && position.plan.exit === 'trail') {
      if (!updateAndCheckTrail(position, at)) return;
      busy = true;
      void (async () => {
        try {
          position.state = 'closing';
          position.closeReason = 'trail';
          position.closeSignalAt = at;
          position.retryAt = 0;
          await sendCloseOrder(position, candidate.entropy);
        } catch (error) {
          log(`varlighter: 剥头皮 ${candidate.pairKey} trail 平仓执行失败：${message(error)}`);
        } finally {
          finishCycle();
        }
      })();
      return;
    }
    const effCfg = cfg ?? defaultScalpPairParams(candidate.pairKey);
    const signal = evalPairSignal(candidate, effCfg, position, at);
    if (!signal) return;

    if (!position) {
      const gate = openGate(candidate, effCfg);
      if (gate) {
        skip(candidate.pairKey, gate.reason);
        return;
      }
    }

    busy = true;
    void (async () => {
      try {
        await executeSignal(candidate, effCfg, position, signal, at);
      } catch (error) {
        log(`varlighter: 剥头皮 ${candidate.pairKey} 信号执行失败：${message(error)}`);
      } finally {
        finishCycle();
      }
    })();
  }

  async function executeSignal(
    candidate: ScalpLiveCandidate,
    cfg: ScalpLivePairParams,
    position: ScalpLivePosition | undefined,
    signal: { kind: 'open' | 'close' | 'flip'; side: Side; entTop: ScalpQuote; moveBps: number; leadMid: number },
    signalAt: number,
  ): Promise<void> {
    const entLeg = candidate.entropy;
    const step = stepOf(entLeg.market);
    const fee = feeRateOf(entLeg);
    const feeBps = fee.netFeeBps;
    const gapGuardProblem = (): string | null => {
      const checkAt = now();
      const maxAgeMs = config.limits.maxQuoteAgeSec * 1000;
      const leadTop = deps.leadQuoteAt(candidate.binanceSymbol, checkAt);
      const entTop = deps.entropyQuoteAt(entLeg, checkAt);
      if (!leadTop || !entTop || !(leadTop.bid > 0 && leadTop.ask >= leadTop.bid && entTop.bid > 0 && entTop.ask >= entTop.bid)) {
        return 'Binance 或 Entropy 实时报价暂不可用，已阻止开新仓';
      }
      const leadFreshAt = leadTop.streamAt !== undefined ? Math.max(leadTop.at, leadTop.streamAt) : leadTop.at;
      const entFreshAt = entTop.streamAt !== undefined ? Math.max(entTop.at, entTop.streamAt) : entTop.at;
      if (checkAt - leadFreshAt > maxAgeMs || checkAt - entFreshAt > maxAgeMs) {
        return 'Binance 或 Entropy 实时报价已超过新鲜度阈值，已阻止开新仓';
      }
      const gapBps = priceGapBpsOf(leadTop, entTop);
      if (gapBps === null || gapBps > IDENTITY_MAX_GAP_BPS) {
        return `Binance 与 Entropy 价差 ${gapBps === null ? '未知' : fmt(gapBps, 0)} bps 超过 5% 保护阈值`;
      }
      return null;
    };

    if (!position && signal.kind === 'open') {
      const gate = openGate(candidate, cfg);
      if (gate) {
        skip(candidate.pairKey, gate.reason);
        return;
      }
      const expectedPrice = signal.side === 'buy' ? signal.entTop.ask : signal.entTop.bid;
      const qty = floorTo(cfg.notionalUsd / expectedPrice, entLeg.market.sizeDecimals ?? 0);
      const sizeProb = minOrderProblem(entLeg.market, qty, expectedPrice);
      if (sizeProb) {
        skip(candidate.pairKey, sizeProb);
        return;
      }
      const signedNotional = qty * expectedPrice;
      const [limit] = limitPrice(entLeg, signal.side, expectedPrice, cfg.limitBps);
      const keys = deps.keys.read().keys;
      const accountHash = accountHashOf('entropy_scalp', keys);
      if (!accountHash) {
        skip(candidate.pairKey, 'Entropy 剥头皮专用凭据已移除');
        return;
      }
      const fresh: ScalpLivePosition = {
        id: `scalp-${signalAt}-${++posSeq}`,
        pairKey: candidate.pairKey,
        symbol: candidate.symbol,
        leadVenue: 'binance',
        leadSymbol: candidate.binanceSymbol,
        leadMarketId: null,
        entropySymbol: candidate.entropyCoin,
        entropyCode: entLeg.symbol,
        entropyMarketId: entLeg.market.id,
        accountHash,
        market: entLeg.market,
        side: signal.side,
        state: 'opening',
        openedAt: signalAt,
        updatedAt: signalAt,
        qty: 0,
        entryQuote: 0,
        exitQty: 0,
        exitQuote: 0,
        feesUsd: 0,
        estimated: false,
        plan: {
          notionalUsd: cfg.notionalUsd,
          limitBps: cfg.limitBps,
          maxHoldSec: cfg.maxHoldSec,
          exit: cfg.exit,
          exitBps: cfg.exitBps,
          ...(cfg.trailBps !== undefined ? { trailBps: cfg.trailBps } : {}),
          followShare: cfg.followShare,
          windowMs: cfg.windowMs,
          feeBps,
          grossFeeBps: fee.grossFeeBps,
          rebateRate: fee.rebateRate,
          closeSlippageBps: cfg.closeSlippageBps,
          cooldownSec: cfg.cooldownSec,
          presetId: cfg.presetId,
        },
        pending: null,
        tries: 0,
        retryAt: 0,
        closeReason: null,
        closeSignalAt: null,
        note: '',
        orders: [],
      };
      try {
        await sendOrder(
          fresh,
          {
            purpose: 'open',
            side: signal.side,
            qty,
            limit,
            reduceOnly: false,
            expectedPrice,
            signalAt,
            leadMoveBps: signal.moveBps,
            leadMidAtSend: signal.leadMid,
          },
          entLeg,
          undefined,
          undefined,
          () => {
            const latestCfg = config.pairs[candidate.pairKey];
            if (!latestCfg) return '该配对已从剥头皮配置中移除';
            return openGate(candidate, latestCfg, fresh, signedNotional)?.reason ?? gapGuardProblem();
          },
        );
      } catch (error) {
        if (error instanceof ScalpNotSentError) {
          const stopping = error.kind === 'stopped' || deps.stopped?.();
          if (!stopping && (error.kind === 'unsent' || error.kind === 'persist')) {
            recordOrderError(candidate.pairKey, error.message);
            runtime.cooldown[candidate.pairKey] = now() + SCALP_REJECT_RETRY_MS;
          }
          persistState({});
          if (!stopping) skip(candidate.pairKey, error.message);
          return;
        }
        throw error;
      }
      return;
    }

    if (position && signal.kind === 'close') {
      position.state = 'closing';
      position.closeReason = 'reverse';
      position.closeSignalAt = signalAt;
      position.retryAt = 0;
      await sendCloseOrder(position, entLeg);
      return;
    }

    if (position && signal.kind === 'flip') {
      const priorRem = remainingOf(position);
      const expectedPrice = signal.side === 'buy' ? signal.entTop.ask : signal.entTop.bid;
      const nextQty = floorTo(cfg.notionalUsd / expectedPrice, entLeg.market.sizeDecimals ?? 0);
      const totalQty = floorTo(priorRem + nextQty, entLeg.market.sizeDecimals ?? 0);
      const nextSizeProb = minOrderProblem(entLeg.market, nextQty, expectedPrice);
      if (nextSizeProb || totalQty < priorRem) {
        position.state = 'closing';
        position.closeReason = 'reverse';
        position.closeSignalAt = signalAt;
        position.retryAt = 0;
        await sendCloseOrder(position, entLeg);
        return;
      }
      const signedFlipNotional = nextQty * expectedPrice;
      const [limit] = limitPrice(entLeg, signal.side, expectedPrice, cfg.limitBps);
      const nextPlan: ScalpLivePosition['plan'] = {
        notionalUsd: cfg.notionalUsd,
        limitBps: cfg.limitBps,
        maxHoldSec: cfg.maxHoldSec,
        exit: cfg.exit,
        exitBps: cfg.exitBps,
        ...(cfg.trailBps !== undefined ? { trailBps: cfg.trailBps } : {}),
        followShare: cfg.followShare,
        windowMs: cfg.windowMs,
        feeBps,
        grossFeeBps: fee.grossFeeBps,
        rebateRate: fee.rebateRate,
        closeSlippageBps: cfg.closeSlippageBps,
        cooldownSec: cfg.cooldownSec,
        presetId: cfg.presetId,
      };
      const prevTries = position.tries;
      try {
        await sendOrder(
          position,
          {
            purpose: 'flip',
            side: signal.side,
            qty: totalQty,
            limit,
            reduceOnly: false,
            expectedPrice,
            signalAt,
            leadMoveBps: signal.moveBps,
            leadMidAtSend: signal.leadMid,
            priorQty: priorRem,
            priorSide: position.side,
            nextSide: signal.side,
            nextQty,
            nextPlan,
          },
          entLeg,
          () => {
            position.closeReason = 'flip';
            position.closeSignalAt = signalAt;
          },
          () => {
            position.tries = prevTries;
          },
          () => {
            const latestCfg = config.pairs[candidate.pairKey];
            if (!latestCfg) return '该配对已从剥头皮配置中移除';
            return openGate(candidate, latestCfg, position, signedFlipNotional)?.reason ?? gapGuardProblem();
          },
        );
      } catch (error) {
        if (error instanceof ScalpNotSentError) {
          if (error.kind === 'stopped' || deps.stopped?.()) {
            persistState({});
            return;
          }
          if (error.kind === 'binding') {
            stuck(position, error.message);
            return;
          }
          if (error.kind === 'open_guard') {
            log(`varlighter: 剥头皮 ${position.pairKey} 反手新开在发单前被拦（${error.message}），自动降级为只减仓平仓`);
            skip(position.pairKey, `反手转平仓：${error.message}`);
            position.state = 'closing';
            position.closeReason = 'reverse';
            position.closeSignalAt = signalAt;
            position.retryAt = 0;
            persistActive();
            await sendCloseOrder(position, entLeg);
            return;
          }
          log(`varlighter: 剥头皮 ${position.pairKey} 反手委托未发出：${error.message}`);
          recordOrderError(position.pairKey, error.message);
          position.retryAt = now() + SCALP_REJECT_RETRY_MS;
          persistActive();
          return;
        }
        throw error;
      }
    }
  }

  function updateConfig(
    body: unknown,
    knownCandidate: (key: string) => ScalpLiveCandidate | undefined,
    command?: DexCommandWrite,
  ): ScalpLiveConfig {
    let next: ScalpLiveConfig;
    try {
      next = parseScalpLiveConfig(body, config);
    } catch (error) {
      throw new LiveError('invalid_params', error instanceof Error ? error.message : String(error), 400);
    }
    for (const [key, cfg] of Object.entries(next.pairs)) {
      if (!cfg.enabled || config.pairs[key]?.enabled) continue;
      const cand = knownCandidate(key);
      if (!cand) throw new LiveError('invalid_params', `配对 ${key} 不在当前 Binance 美股永续 ↔ Entropy 目录中`, 400);
    }
    const time = now();
    const save = () => saveStateDirect(SCALP_LIVE_CONFIG_KEY, next, time);
    try {
      writeDexChange(command, command?.requestId ?? 'scalp/config', () => store.writeLiveTransaction(save), next);
    } catch (error) {
      throw new LiveError('storage_unavailable', `保存剥头皮配置失败：${message(error)}`, 503);
    }
    config = next;
    const enabledCount = Object.values(next.pairs).filter(p => p.enabled).length;
    event(null, `剥头皮实盘配置已更新：总开关${next.on ? '开' : '关'}，已启用 ${enabledCount} 个配对（同时持有上限 ${next.limits.maxOpen} 笔、总名义 ${fmt(next.limits.maxNotionalUsd, 0)} 美元、日亏上限 ${fmt(next.limits.dailyLossUsd, 0)} 美元）`, time);
    deps.onConfigChanged?.(next);
    return next;
  }

  function manualClose(body: unknown, command?: DexCommandWrite): { ok: true } {
    const id = isObject(body) && typeof body.id === 'string' ? body.id : null;
    const position = id ? (active.get(id) ?? (command ? undefined : [...active.values()].find(item => item.pairKey === id))) : undefined;
    if (!position) throw new LiveError('not_found', '没有这笔剥头皮持仓', 404);
    if (busy || scheduled || position.state !== 'open' || position.pending) {
      throw new LiveError('busy', position.state === 'stuck' ? '该持仓已卡住，请人工结清' : '该持仓正在开仓或平仓中', 409);
    }
    const time = now();
    const prevState = position.state, prevReason = position.closeReason, prevSignal = position.closeSignalAt, prevRetry = position.retryAt;
    const wasActiveDirty = dirtyKeys.active;
    const wasDeferredDirty = deferredActiveDirty;
    position.state = 'closing';
    position.closeReason = 'manual';
    position.closeSignalAt = time;
    position.retryAt = 0;
    const rollbackClose = () => {
      position.state = prevState;
      position.closeReason = prevReason;
      position.closeSignalAt = prevSignal;
      position.retryAt = prevRetry;
      dirtyKeys.active = wasActiveDirty;
      deferredActiveDirty = wasDeferredDirty;
    };
    try {
      if (!persistState({ active: true }, time, command, position.id)) {
        rollbackClose();
        throw new LiveError('storage_unavailable', '保存剥头皮平仓指令失败', 503);
      }
    } catch (error) {
      rollbackClose();
      throw error;
    }
    kick();
    return { ok: true };
  }

  function dismiss(body: unknown, command?: DexCommandWrite): { ok: true } {
    const id = isObject(body) && typeof body.id === 'string' ? body.id : null;
    const confirm = isObject(body) && body.confirm === 'DISMISS';
    const position = id && confirm ? active.get(id) : undefined;
    if (!position) throw new LiveError('not_found', '没有这笔卡住的剥头皮持仓（需要确认文字 DISMISS）', 404);
    if (position.state !== 'stuck') throw new LiveError('busy', '只有需要人工处理的持仓才能结束', 409);
    const time = now();
    const hadPending = position.pending;
    const prevRuntime = runtime;
    const prevSummary = summary;
    const prevHistory = history;
    const prevLastOp = lastOperationAt;
    const prevDirty = { ...dirtyKeys };
    const prevDeferredDirty = deferredActiveDirty;
    const rollbackDismiss = () => {
      active.set(position.id, position);
      runtime = prevRuntime;
      summary = prevSummary;
      history = prevHistory;
      lastOperationAt = prevLastOp;
      Object.assign(dirtyKeys, prevDirty);
      deferredActiveDirty = prevDeferredDirty;
    };
    try {
      const committed = recordClosed(position, 'dismissed', time, undefined, { abortOnSaveFail: true, command });
      if (!committed) {
        rollbackDismiss();
        throw new LiveError('storage_unavailable', '保存人工结清状态失败，未改变持仓记录', 503);
      }
    } catch (error) {
      rollbackDismiss();
      throw error;
    }
    if (hadPending) {
      event(position.pairKey, `人工结清卡住持仓（遗留未决单 #${hadPending.clientId}，已在交易所确认）`, time);
    }
    return { ok: true };
  }

  function resume(bodyOrCommand?: unknown, maybeCommand?: DexCommandWrite): { ok: true } {
    const isCommandWrite = (v: unknown): v is DexCommandWrite =>
      typeof v === 'function' || (isObject(v) && typeof v.requestId === 'string' && typeof v.operation === 'string');
    const command = maybeCommand ?? (isCommandWrite(bodyOrCommand) ? bodyOrCommand : undefined);
    const body = isCommandWrite(bodyOrCommand) ? null : (bodyOrCommand ?? null);
    if (body !== null && body !== undefined) {
      if (!isObject(body)) {
        throw new LiveError('invalid_params', '恢复请求参数格式无效', 400);
      }
      const rawSeq = body.expectedHaltSeq !== undefined ? body.expectedHaltSeq : body.haltSeq;
      if (rawSeq !== undefined) {
        if (typeof rawSeq !== 'number' || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
          throw new LiveError('invalid_params', 'expectedHaltSeq 须为非负整数', 400);
        }
        if (rawSeq !== runtime.haltSeq) {
          throw new LiveError('conflict', `停机序号已变化（期望 ${rawSeq}，当前 ${runtime.haltSeq}），请刷新确认最新停机原因后再恢复`, 409);
        }
      }
    }
    const positions = [...active.values()];
    if (positions.some(pos => pos.state === 'stuck')) {
      throw new LiveError('busy', '还有需要人工处理的剥头皮持仓，请先人工核对并结清', 409);
    }
    if (positions.some(pos => pos.pending !== null)) {
      throw new LiveError('busy', '还有在途订单正在核对，请等待原单确认后再恢复', 409);
    }
    const time = now();
    const { keys, problem } = deps.keys.read();
    if (problem) {
      throw new LiveError('keys_unavailable', `凭据状态异常，无法核验账户持仓：${problem}`, 409);
    }
    if (keys.entropy_scalp) {
      const read = deps.account();
      if (!read || !freshAccountAt(read.at, time, SCALP_ACCOUNT_FRESH_MS)) {
        throw new LiveError('account_stale', 'Entropy 剥头皮账户快照缺失或已过期，请先刷新账户确认账实一致后再恢复', 409);
      }
      const checks = new Map<string, { coin: string; step: number }>();
      for (const pos of positions) {
        if (isLegacyPosition(pos)) continue;
        checks.set(normalizeHlCoin(pos.entropySymbol), { coin: pos.entropySymbol, step: stepOf(pos.market) });
      }
      for (const key of Object.keys(config.pairs)) {
        const cand = deps.candidateOf(key);
        if (cand && !checks.has(normalizeHlCoin(cand.entropyCoin))) {
          checks.set(normalizeHlCoin(cand.entropyCoin), { coin: cand.entropyCoin, step: stepOf(cand.entropy.market) });
        }
      }
      for (const item of read.snapshot.positions) {
        if (!(Math.abs(item.size) > 1e-6)) continue;
        const coin = normalizeHlCoin(item.symbol);
        if (!checks.has(coin)) {
          checks.set(coin, { coin: item.symbol, step: 1e-6 });
        }
      }
      for (const [, item] of checks) {
        const want = expectedOnExchange(item.coin);
        const have = actualOnExchange(read.snapshot, item.coin);
        if (Math.abs(want - have) > item.step / 2) {
          throw new LiveError(
            'position_mismatch',
            `Entropy ${item.coin} 账户净持仓与剥头皮记录不一致（记录期望 ${fmt(want, 6)}、账户实际 ${fmt(have, 6)}），请先核清实仓后再恢复`,
            409,
          );
        }
      }
    }
    const prevRuntime = runtime;
    const prevDirtyRuntime = dirtyKeys.runtime;
    runtime = { ...runtime, halt: null, paused: {}, errors: {} };
    const rollbackResume = () => {
      runtime = prevRuntime;
      dirtyKeys.runtime = prevDirtyRuntime;
    };
    try {
      if (!persistState({ runtime: true }, time, command)) {
        rollbackResume();
        throw new LiveError('storage_unavailable', '保存恢复状态失败', 503);
      }
    } catch (error) {
      rollbackResume();
      throw error;
    }
    mismatches.reset();
    nextReconcileAt = time;
    lastOperationAt = time;
    event(null, '剥头皮实盘已恢复', time);
    return { ok: true };
  }

  function ordersExpected(): boolean {
    if ([...active.values()].some(pos => !isLegacyPosition(pos))) return true;
    return config.on && Object.values(config.pairs).some(cfg => cfg.enabled);
  }

  function pairBlocker(candidate: ScalpLiveCandidate): LiveBlock | null {
    const cfg = config.pairs[candidate.pairKey] ?? defaultScalpPairParams(candidate.pairKey);
    const gate = openGate(candidate, cfg);
    if (gate) return gate;
    const time = now();
    const leadTop = deps.leadQuoteAt(candidate.binanceSymbol, time);
    const entTop = deps.entropyQuoteAt(candidate.entropy, time);
    if (leadTop && entTop) {
      const gapBps = priceGapBpsOf(leadTop, entTop);
      if (gapBps !== null && gapBps > IDENTITY_MAX_GAP_BPS) {
        return { reason: `Binance 与 Entropy 价差 ${fmt(gapBps, 0)} bps 超过 5% 保护阈值`, attention: true };
      }
    }
    return null;
  }

  function stateView() {
    const time = now();
    rollSummaryDay(time);
    const today = dayStart(time);
    if (skipStats.day !== today) skipStats = { day: today, total: 0, byReason: {} };
    return {
      now: time,
      config,
      halt: runtime.halt,
      haltSeq: runtime.haltSeq,
      paused: { ...runtime.paused },
      cooldown: Object.fromEntries(Object.entries(runtime.cooldown).filter(([, until]) => until > time)),
      errors: { ...runtime.errors },
      positions: activeList(),
      trades: history.slice(0, SCALP_TRADES_SHOWN),
      todayNetUsd: summary.dayNetUsd,
      todayGrossFeesUsd: summary.dayGrossFeesUsd ?? 0,
      todayRebateUsd: summary.dayRebateUsd ?? 0,
      todayNetBeforeRebateUsd: summary.dayNetBeforeRebateUsd ?? summary.dayNetUsd,
      totals: { ...summary.totals },
      byPair: Object.values(summary.byPair).sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd)),
      lastSkip,
      skipStats: { ...skipStats, byReason: { ...skipStats.byReason } },
      entropyExec: deps.entropyExec?.() ?? null,
    };
  }

  return {
    tick: kick,
    drive,
    onLeadTick,
    onLeadHeartbeat,
    config: () => config,
    halt: () => runtime.halt,
    active: activeList,
    positionStatus: (id: string) => active.get(id)?.state ?? (history.some(trade => trade.id === id) ? 'closed' : undefined),
    updateConfig,
    manualClose,
    dismiss,
    resume,
    pairBlocker,
    ordersExpected,
    alerts: (): LiveAlert[] => [...alerts],
    venueInUse: (venue: KeyVenue) => venue === 'entropy_scalp' && [...active.values()].some(pos => !isLegacyPosition(pos)),
    isBusy: () => busy || reschedule || scheduled,
    idle: (): Promise<void> => (!busy && !reschedule && !scheduled ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))),
    view: stateView,
    /** 全部成交历史（最多 SCALP_HISTORY_LIMIT 笔），只读，供汇总统计。 */
    history: (): readonly ScalpClosedTrade[] => history,
    /** 最近零成交的开仓单（最多 SCALP_OPEN_MISS_LIMIT 笔，新的在前）。 */
    openMisses: (): readonly ScalpOpenMiss[] => openMisses,
  };
}

export type ScalpTrader = ReturnType<typeof createScalpTrader>;
