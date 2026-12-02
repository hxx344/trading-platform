// Entropy 单边剥头皮实盘执行器（docs/dexspread.md 第 45 节，R3）：
// - 与双腿实盘 live.ts、下单测速 order-bench.ts 共享 Entropy 账户与连接器，使用 2^45..2^46-1 独立 clientId 号段；
// - 同一个 Entropy 合约同一时刻只允许一个配对启用或持仓，且与双腿实盘 / 测速互斥；
// - 全部状态持久化在 store 的 state 键值中，零 SQLite 表结构变更，发单前原子落 pending 意图（L039、L084、L091、L093、L212）。
import type { AccountSnapshot } from './accounts.ts';
import type { EntropyExecStatus } from './entropy-exec.ts';
import { LiveError, SKIP_EVENT_MS, type LiveAlert, type LiveBlock, type LiveStore } from './live.ts';
import { accountHashOf, type LiveKeys, type LiveKeysStore } from './livekeys.ts';
import { VENUE_NAMES, hyperliquidCoinOf, isLive, type LegInfo, type LiveVenue, type MarketSpec, type PairInfo } from './model.ts';
import { ORDER_EXPIRY_MS, cloidOf, scrub, type OrderConfirmSource, type OrderOutcome, type OrderSubmitTransport, type ResolveOutcome, type VenueOrder, type VenueTrader } from './orders.ts';
import { floorTo, limitPrice } from './plan.ts';
import {
  DEFAULT_SCALP_LIVE_CONFIG,
  defaultScalpPairParams,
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
export const SCALP_CLIENT_ID_BASE = 2 ** 45;
export const SCALP_CLIENT_ID_MAX = 2 ** 46 - 1;
export const SCALP_TRADES_SHOWN = 50;
export const SCALP_HISTORY_LIMIT = 200;

const SCALP_ACCOUNT_FRESH_MS = 3 * 60_000;
const SCALP_POSITION_CHECK_MS = 20_000;
const SCALP_UNKNOWN_STUCK_MS = 15 * 60_000;
const SCALP_RETRY_MS = 5_000;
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
  priorQty?: number;
  priorSide?: Side;
  nextSide?: Side;
  nextQty?: number;
  nextPlan?: ScalpLivePosition['plan'];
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
}

export interface ScalpLivePosition {
  id: string;
  pairKey: string;
  symbol: string;
  leadVenue: LiveVenue;
  leadSymbol: string;
  leadMarketId: number;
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
  estimated: boolean;
  plan: {
    notionalUsd: number;
    limitBps: number;
    maxHoldSec: number;
    exit: ScalpExit;
    exitBps: number;
    followShare: number;
    windowMs: number;
    feeBps: number;
    closeSlippageBps: number;
    cooldownSec: number;
    presetId: ScalpPresetId | 'custom' | null;
  };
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
  leadVenue: LiveVenue;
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
  totals: { trades: number; wins: number; netUsd: number };
  byPair: Record<string, ScalpPairSummaryRow>;
}

export interface ScalpSkipStats {
  day: number;
  total: number;
  byReason: Record<string, number>;
}

export interface ScalpLiveDeps {
  stopped?: () => boolean;
  store: LiveStore;
  keys: LiveKeysStore;
  now: () => number;
  monoNow?: () => number;
  log: (line: string) => void;
  trader(venue: LiveVenue, keys: LiveKeys): VenueTrader;
  venueProblem(venue: 'entropy'): string | null;
  pairOf(key: string): PairInfo | undefined;
  quoteAt(leg: LegInfo, at: number): { bid: number; ask: number; at: number } | null;
  takerFeeBps(leg: LegInfo): number;
  account(venue: 'entropy'): { at: number; snapshot: AccountSnapshot } | null;
  readAccount(venue: 'entropy', signal: AbortSignal, accounts: LiveKeys): Promise<AccountSnapshot>;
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
  onConfigChanged?: (next: ScalpLiveConfig) => void;
  onFinished?: (trade: ScalpClosedTrade | null) => void;
  externalBlock?: (venue: 'entropy', symbol: string) => { reason: string; attention: boolean } | null;
  otherExpectedEntropy?: (entropySymbol: string) => number;
  otherCommittedEntropy?: (readAt: number) => number;
}

class ScalpNotSentError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const opposite = (side: Side): Side => (side === 'buy' ? 'sell' : 'buy');
const dayStart = (time: number) => Math.floor(time / 86_400_000) * 86_400_000;
const fmt = (value: number, digits: number) => (Number.isFinite(value) ? value.toFixed(digits) : '-');
const message = (error: unknown) => (error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200));
const stepOf = (market: MarketSpec) => 10 ** -(market.sizeDecimals ?? 0);
const remainingOf = (position: Pick<ScalpLivePosition, 'qty' | 'exitQty'>) => Math.max(0, position.qty - position.exitQty);
const normalizeHlCoin = (symbol: string): string => symbol.replace(/^io:/i, '').toUpperCase();
const entropyCoinOf = (leg: LegInfo) => leg.market.coin ?? hyperliquidCoinOf('entropy', leg.symbol);

function pairLegs(pair: PairInfo): { lead: LegInfo & { venue: LiveVenue }; entropy: LegInfo; coin: string } | null {
  const ent = pair.a.venue === 'entropy' ? pair.a : pair.b.venue === 'entropy' ? pair.b : null;
  const lead = ent === pair.a ? pair.b : pair.a;
  if (!ent || lead.venue === 'entropy' || !isLive(lead.venue)) return null;
  return { lead: lead as LegInfo & { venue: LiveVenue }, entropy: ent, coin: entropyCoinOf(ent) };
}

function emptySummary(day: number): ScalpSummaryStorage {
  return { day, dayNetUsd: 0, totals: { trades: 0, wins: 0, netUsd: 0 }, byPair: {} };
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
  const day = typeof raw.day === 'number' && Number.isFinite(raw.day) ? raw.day : today;
  const dayNetUsd = day === today && typeof raw.dayNetUsd === 'number' && Number.isFinite(raw.dayNetUsd) ? raw.dayNetUsd : 0;
  const totalsObj = raw.totals;
  const totals = {
    trades: typeof totalsObj.trades === 'number' && Number.isFinite(totalsObj.trades) ? totalsObj.trades : 0,
    wins: typeof totalsObj.wins === 'number' && Number.isFinite(totalsObj.wins) ? totalsObj.wins : 0,
    netUsd: typeof totalsObj.netUsd === 'number' && Number.isFinite(totalsObj.netUsd) ? totalsObj.netUsd : 0,
  };
  const byPair: Record<string, ScalpPairSummaryRow> = {};
  if (isObject(raw.byPair)) {
    for (const [key, item] of Object.entries(raw.byPair)) {
      if (!isObject(item)) continue;
      if (typeof item.trades === 'number' && typeof item.wins === 'number' && typeof item.netUsd === 'number') {
        byPair[key] = {
          pairKey: key,
          trades: item.trades,
          wins: item.wins,
          netUsd: item.netUsd,
          grossUsd: typeof item.grossUsd === 'number' ? item.grossUsd : item.netUsd,
          feesUsd: typeof item.feesUsd === 'number' ? item.feesUsd : 0,
        };
      }
    }
  }
  return { day: today, dayNetUsd, totals, byPair };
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
  const netUsd = grossUsd - position.feesUsd;
  const entryPrice = position.entryQuote / position.qty;
  const exitPrice = position.exitQuote / position.exitQty;
  const notionalUsd = usedEntryQuote > 0 ? usedEntryQuote : position.plan.notionalUsd;
  const netBps = notionalUsd > 0 ? (netUsd / notionalUsd) * 10_000 : 0;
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
    netUsd,
    netBps,
    reason,
    estimated: position.estimated,
    orders: position.orders,
  };
}

export function createScalpTrader(deps: ScalpLiveDeps) {
  const { store, now, log } = deps;

  let config: ScalpLiveConfig = (() => {
    const saved = store.state<unknown>(SCALP_LIVE_CONFIG_KEY);
    if (!saved) return DEFAULT_SCALP_LIVE_CONFIG;
    try {
      return parseScalpLiveConfig(saved, DEFAULT_SCALP_LIVE_CONFIG);
    } catch (error) {
      log(`varlighter: 单边剥头皮配置无效，已回退默认：${message(error)}`);
      return DEFAULT_SCALP_LIVE_CONFIG;
    }
  })();

  let runtime: ScalpRuntimeState = normalizeRuntime(store.state<unknown>(SCALP_LIVE_RUNTIME_KEY));
  const active = new Map<string, ScalpLivePosition>();
  const savedActive = store.state<unknown>(SCALP_LIVE_ACTIVE_KEY);
  if (Array.isArray(savedActive)) {
    for (const item of savedActive) {
      if (isObject(item) && typeof item.id === 'string' && typeof item.pairKey === 'string') {
        active.set(item.id, item as unknown as ScalpLivePosition);
      }
    }
  }
  let history: ScalpClosedTrade[] = (() => {
    const raw = store.state<unknown>(SCALP_LIVE_HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is ScalpClosedTrade => isObject(item) && typeof item.id === 'string' && typeof item.netUsd === 'number').slice(0, SCALP_HISTORY_LIMIT);
  })();
  let summary: ScalpSummaryStorage = normalizeSummary(store.state<unknown>(SCALP_LIVE_SUMMARY_KEY), dayStart(now()));

  for (const position of active.values()) {
    if (position.pending && position.pending.clientId > runtime.lastClientId && position.pending.clientId <= SCALP_CLIENT_ID_MAX) {
      runtime.lastClientId = position.pending.clientId;
    }
  }

  let busy = false;
  let reschedule = false;
  const idleWaiters: (() => void)[] = [];
  const flushIdleWaiters = () => {
    if (!busy && !reschedule) {
      while (idleWaiters.length) idleWaiters.shift()!();
    }
  };
  let posSeq = 0;
  const dirtyKeys = { runtime: false, active: false, history: false, summary: false };
  const hasDirty = () => dirtyKeys.runtime || dirtyKeys.active || dirtyKeys.history || dirtyKeys.summary;
  let nextReconcileAt = now() + SCALP_RECONCILE_MS;
  let lastOperationAt = now();
  let mismatchStreak = 0;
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
    if (summary.day !== today) summary = { ...summary, day: today, dayNetUsd: 0 };
  };
  const persistState = (keys: { runtime?: boolean; active?: boolean; history?: boolean; summary?: boolean }, at = now()): boolean => {
    const req = {
      runtime: Boolean(keys.runtime || dirtyKeys.runtime),
      active: Boolean(keys.active || dirtyKeys.active),
      history: Boolean(keys.history || dirtyKeys.history),
      summary: Boolean(keys.summary || dirtyKeys.summary),
    };
    if (!req.runtime && !req.active && !req.history && !req.summary) return true;
    try {
      store.writeLiveTransaction(() => {
        if (req.runtime) saveStateDirect(SCALP_LIVE_RUNTIME_KEY, runtime, at);
        if (req.active) saveStateDirect(SCALP_LIVE_ACTIVE_KEY, activeList(), at);
        if (req.history) saveStateDirect(SCALP_LIVE_HISTORY_KEY, history, at);
        if (req.summary) saveStateDirect(SCALP_LIVE_SUMMARY_KEY, summary, at);
      });
      if (req.runtime) dirtyKeys.runtime = false;
      if (req.active) dirtyKeys.active = false;
      if (req.history) dirtyKeys.history = false;
      if (req.summary) dirtyKeys.summary = false;
      return true;
    } catch (error) {
      if (req.runtime) dirtyKeys.runtime = true;
      if (req.active) dirtyKeys.active = true;
      if (req.history) dirtyKeys.history = true;
      if (req.summary) dirtyKeys.summary = true;
      log(`varlighter: 单边剥头皮状态写盘失败：${message(error)}`);
      return false;
    }
  };
  const persistActive = () => persistState({ active: true });
  const persistRuntime = () => persistState({ runtime: true });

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
      if (normalizeHlCoin(pos.entropySymbol) === target) {
        total += (pos.side === 'buy' ? 1 : -1) * remainingOf(pos);
      }
    }
    return total;
  };

  const expectedOnExchange = (entropySymbol: string): number =>
    selfExpectedEntropy(entropySymbol) + (deps.otherExpectedEntropy?.(entropySymbol) ?? 0);

  const actualOnExchange = (snapshot: AccountSnapshot, entropySymbol: string): number => {
    const target = normalizeHlCoin(entropySymbol);
    return snapshot.positions
      .filter(item => normalizeHlCoin(item.symbol) === target)
      .reduce((sum, item) => sum + item.size, 0);
  };

  const selfCommittedSince = (readAt: number, draft?: ScalpLivePosition): number => {
    let used = 0;
    for (const pos of active.values()) {
      if (pos === draft) continue;
      if (pos.state !== 'opening' && pos.qty <= 0) continue;
      let latestOpen = -Infinity;
      for (const order of pos.orders) {
        if ((order.role === 'open' || order.role === 'flip') && order.confirmAt > latestOpen) latestOpen = order.confirmAt;
      }
      const reflected = latestOpen > -Infinity ? latestOpen < readAt : pos.state !== 'opening' && pos.openedAt < readAt;
      if (!reflected && pos.plan.notionalUsd > 0) used += pos.plan.notionalUsd;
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
    if (!keys.entropy) return 'Entropy 凭据已移除，无法继续操作';
    if (accountHashOf('entropy', keys) !== position.accountHash) {
      return 'Entropy 原账户指纹与当前凭据不符，请核对原账户持仓后人工结清';
    }
    const pair = deps.pairOf(position.pairKey);
    if (pair) {
      const legs = pairLegs(pair);
      if (!legs || legs.coin !== position.entropySymbol || legs.entropy.market.id !== position.entropyMarketId) {
        return '当前目录中的配对与原持仓合约不符，请核对后人工结清';
      }
    }
    if (position.pending && position.pending.accountHash !== position.accountHash) {
      return '在途订单缺少原账户归属，请核对自编号后人工结清';
    }
    return null;
  }

  function legForPosition(position: ScalpLivePosition): LegInfo {
    const livePair = deps.pairOf(position.pairKey);
    const liveLegs = livePair ? pairLegs(livePair) : null;
    if (liveLegs && liveLegs.coin === position.entropySymbol) return liveLegs.entropy;
    return { venue: 'entropy', symbol: position.entropyCode, market: position.market };
  }

  function openGate(pair: PairInfo, pairCfg: ScalpLivePairParams, draft?: ScalpLivePosition): LiveBlock | null {
    const wait = (reason: string): LiveBlock => ({ reason, attention: false });
    const act = (reason: string): LiveBlock => ({ reason, attention: true });
    if (!config.on) return wait('剥头皮总开关未开');
    if (!pairCfg.enabled) return wait('该配对未启用剥头皮');
    if (runtime.halt) return act(`剥头皮已停止：${runtime.halt}`);
    if (runtime.paused[pair.key]) return act(`该配对已自动暂停：${runtime.paused[pair.key]}`);
    const legs = pairLegs(pair);
    if (!legs) return wait('配对不是实时行情流 + Entropy 组合');
    if (pair.identity === 'mismatch') return act('两腿标的身份不一致，禁止实盘');
    if (config.limits.requireGrowthMode && legs.entropy.market.growthMode === 'disabled') {
      return wait('Entropy 合约未开启 growthMode（10× 费率），禁止开仓');
    }
    const cd = runtime.cooldown[pair.key] ?? 0;
    const time = now();
    if (cd > time) return wait(`冷却中（剩 ${Math.ceil((cd - time) / 1000)} 秒）`);
    const otherActive = [...active.values()].filter(pos => pos !== draft);
    if (!draft && otherActive.some(pos => pos.pairKey === pair.key)) return wait('该配对已有持仓');
    if (otherActive.some(pos => normalizeHlCoin(pos.entropySymbol) === normalizeHlCoin(legs.coin))) {
      return wait(`Entropy 合约 ${legs.coin} 已被另一笔剥头皮持仓占用`);
    }
    if (otherActive.length >= config.limits.maxOpen) return wait(`同时持有已达上限 ${config.limits.maxOpen} 笔`);
    const usedNotional = otherActive.reduce((sum, pos) => sum + pos.plan.notionalUsd, 0);
    if (usedNotional + pairCfg.notionalUsd > config.limits.maxNotionalUsd) {
      return wait(`总名义将达 ${fmt(usedNotional + pairCfg.notionalUsd, 0)} 美元，超过上限 ${fmt(config.limits.maxNotionalUsd, 0)}`);
    }
    const ext = deps.externalBlock?.('entropy', legs.entropy.symbol);
    if (ext) return ext.attention ? act(ext.reason) : wait(ext.reason);
    const { keys, problem } = deps.keys.read();
    if (problem) return act(problem);
    if (!keys.entropy) return act('尚未录入 Entropy 凭据');
    const venueProb = deps.venueProblem('entropy');
    if (venueProb) return act(venueProb);
    const read = deps.account('entropy');
    if (!read || time - read.at > SCALP_ACCOUNT_FRESH_MS) return act('Entropy 账户读数不够新');
    const committed = selfCommittedSince(read.at, draft) + (deps.otherCommittedEntropy?.(read.at) ?? 0);
    const avail = Math.max(0, read.snapshot.available - committed);
    if (draft && draft.state === 'open' && draft.qty > 0) {
      const heldNotional = draft.entryQuote > 0 ? remainingOf(draft) * (draft.entryQuote / draft.qty) : draft.plan.notionalUsd;
      const incremental = Math.max(2, pairCfg.notionalUsd - heldNotional);
      if (avail * 0.95 < Math.max(pairCfg.notionalUsd * 0.05 + 2, incremental)) {
        return act(`Entropy 可用余额 ${fmt(avail, 2)} 不足反手所需增量保证金`);
      }
    } else if (avail * 0.95 < pairCfg.notionalUsd) {
      return act(`Entropy 可用余额 ${fmt(avail, 2)}（含 5% 缓冲上限 ${fmt(avail * 0.95, 2)}）不足单笔名义 ${fmt(pairCfg.notionalUsd, 0)}`);
    }
    rollSummaryDay(time);
    if (summary.dayNetUsd <= -config.limits.dailyLossUsd) {
      return act(`当日剥头皮亏损 ${fmt(-summary.dayNetUsd, 2)} 美元已达上限 ${fmt(config.limits.dailyLossUsd, 0)}`);
    }
    if (pairCfg.notionalUsd < Math.max(10, legs.entropy.market.minQuote)) {
      return act(`单笔名义低于合约最小名义 ${Math.max(10, legs.entropy.market.minQuote)} 美元`);
    }
    return null;
  }

  function recordOrderError(pairKey: string, why: string): void {
    const next = (runtime.errors[pairKey] ?? 0) + 1;
    runtime.errors[pairKey] = next;
    if (next >= config.limits.maxConsecutiveErrors) {
      runtime.paused[pairKey] = `连续 ${next} 次下单异常或状态不明（${why}）`;
      persistRuntime();
      alert(`scalp-pause:${pairKey}`, `【Entropy 剥头皮暂停】${pairKey} ${runtime.paused[pairKey]}`);
      event(pairKey, `剥头皮已自动暂停：${runtime.paused[pairKey]}`);
    } else {
      persistRuntime();
    }
  }

  function resetOrderError(pairKey: string): void {
    if (runtime.errors[pairKey]) {
      delete runtime.errors[pairKey];
      persistRuntime();
    }
  }

  function recordClosed(
    position: ScalpLivePosition,
    reason: string,
    confirmAt: number,
    nextOpen?: ScalpLivePosition,
    opts?: { abortOnSaveFail?: boolean },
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
      rollSummaryDay(confirmAt);
      summary = {
        day: summary.day,
        dayNetUsd: summary.dayNetUsd + trade.netUsd,
        totals: {
          trades: summary.totals.trades + 1,
          wins: summary.totals.wins + (trade.netUsd > 0 ? 1 : 0),
          netUsd: summary.totals.netUsd + trade.netUsd,
        },
        byPair: { ...summary.byPair },
      };
      const prevRow = summary.byPair[trade.pairKey] ?? { pairKey: trade.pairKey, trades: 0, wins: 0, netUsd: 0, grossUsd: 0, feesUsd: 0 };
      summary.byPair[trade.pairKey] = {
        pairKey: trade.pairKey,
        trades: prevRow.trades + 1,
        wins: prevRow.wins + (trade.netUsd > 0 ? 1 : 0),
        netUsd: prevRow.netUsd + trade.netUsd,
        grossUsd: prevRow.grossUsd + trade.grossUsd,
        feesUsd: prevRow.feesUsd + trade.feesUsd,
      };
      history = [trade, ...history].slice(0, SCALP_HISTORY_LIMIT);
    }
    runtime = nextRuntime;
    const persisted = persistState({ runtime: true, active: true, history: Boolean(trade), summary: Boolean(trade) }, confirmAt);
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
    const feeRate = deps.takerFeeBps(leg) / 10_000;
    const totalFee = filled * price * feeRate;
    const slippageBps = filled > 0 && pending.expectedPrice > 0
      ? ((pending.side === 'buy' ? price - pending.expectedPrice : pending.expectedPrice - price) / pending.expectedPrice) * 10_000
      : null;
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
    });

    const pushOrder = (orders: ScalpLiveOrder[], item: ScalpLiveOrder) => {
      orders.push(item);
      if (orders.length > 40) orders.splice(0, orders.length - 40);
    };

    if (filled > tol) {
      try { deps.onEntropyFill?.(); } catch { /* ignore */ }
    }
    resetOrderError(position.pairKey);
    position.pending = null;
    position.updatedAt = confirmAt;
    lastOperationAt = confirmAt;

    if (pending.purpose === 'open') {
      pushOrder(position.orders, makeOrderRecord('open', pending.qty, filled));
      if (filled <= tol) {
        recordClosed(position, 'not_filled', confirmAt);
        return;
      }
      position.state = 'open';
      position.openedAt = confirmAt;
      position.qty = filled;
      position.entryQuote = filled * price;
      position.feesUsd = totalFee;
      if (outcome.avgPrice === null) position.estimated = true;
      position.retryAt = 0;
      persistActive();
      return;
    }

    if (pending.purpose === 'close') {
      pushOrder(position.orders, makeOrderRecord('close', pending.qty, filled));
      if (filled > tol) {
        position.exitQty += filled;
        position.exitQuote += filled * price;
        position.feesUsd += totalFee;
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
      position.retryAt = confirmAt + 1_000;
      persistActive();
      return;
    }
    if (filled < priorRem - tol) {
      pushOrder(position.orders, makeOrderRecord('flip', pending.qty, filled));
      position.exitQty += filled;
      position.exitQuote += filled * price;
      position.feesUsd += totalFee;
      if (outcome.avgPrice === null) position.estimated = true;
      position.state = 'open';
      position.closeReason = null;
      position.closeSignalAt = null;
      position.retryAt = confirmAt + 1_000;
      persistActive();
      return;
    }
    const closeFill = Math.min(filled, priorRem);
    const newFill = Math.max(0, filled - closeFill);
    const closeFee = totalFee * (closeFill / filled);
    const newFee = totalFee - closeFee;
    pushOrder(position.orders, makeOrderRecord('flip', closeFill, closeFill));
    position.exitQty += closeFill;
    position.exitQuote += closeFill * price;
    position.feesUsd += closeFee;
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
      openedAt: confirmAt,
      updatedAt: confirmAt,
      qty: newFill,
      entryQuote: newFill * price,
      exitQty: 0,
      exitQuote: 0,
      feesUsd: newFee,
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
    recordClosed(position, 'flip', confirmAt, nextPos);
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
    if (deps.stopped?.()) throw new ScalpNotSentError('服务正在停止');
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

    try {
      store.writeLiveTransaction(() => {
        saveStateDirect(SCALP_LIVE_RUNTIME_KEY, runtime, at);
        saveStateDirect(SCALP_LIVE_ACTIVE_KEY, activeList(), at);
      });
    } catch (error) {
      runtime.lastClientId = prevLastId;
      position.pending = prevPending;
      position.updatedAt = prevUpdated;
      position.state = prevState;
      position.closeReason = prevCloseReason;
      position.closeSignalAt = prevCloseSignal;
      rollback?.();
      if (!hadInActive) active.delete(position.id);
      throw new ScalpNotSentError(`保存剥头皮下单意图失败：${message(error)}`);
    }

    let beforeSendFailed = false;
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
        if (bindingProblem(position, currentKeys) || currentKeys.entropy?.privateKey !== keys.entropy?.privateKey) {
          beforeSendFailed = true;
          throw new Error('发送前 Entropy 凭据已变化');
        }
        if (deps.stopped?.()) {
          beforeSendFailed = true;
          throw new Error('服务正在停止');
        }
        if (openGuard) {
          const problem = openGuard();
          if (problem) {
            beforeSendFailed = true;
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
          address: keys.entropy!.address,
          cloid: cloidOf(pending.clientId),
          positionId: position.id,
          purpose: pending.purpose,
          leg,
          assumedFeeBps: deps.takerFeeBps(leg),
          at: pending.sentAt,
        });
      } catch (error) {
        log(`varlighter: 剥头皮保存 Entropy 订单关联失败：${message(error)}`);
      }
    };
    const abortUnsent = (reason: string): never => {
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
      persistActive();
      throw new ScalpNotSentError(reason);
    };

    const tSendStart = deps.monoNow?.();
    const prePlaceMs = tPrepStart !== undefined && tSendStart !== undefined
      ? Math.max(0, Math.round(tSendStart - tPrepStart))
      : 0;
    const placePromise = deps.trader('entropy', keys).place(venueOrder, deps.signalFor);

    let rawOutcome: ResolveOutcome;
    try {
      rawOutcome = sane(await placePromise, pending, position.market);
    } catch (error) {
      const reason = scrub(message(error));
      if (beforeSendFailed) abortUnsent(reason);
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
      abortUnsent(scrub(reason));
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
      queried = sane(await deps.trader('entropy', keys).resolve({
        market: position.market,
        side: pending.side,
        qty: pending.qty,
        limit: pending.limit,
        reduceOnly: pending.reduceOnly,
        clientId: pending.clientId,
        verifyIdentity: true,
      }, pending.sentAt, deps.signalFor), pending, position.market);
    } catch (error) {
      queried = { kind: 'unknown', reason: `查单失败：${scrub(message(error))}` };
    }

    const queryNote = queried.kind === 'done' ? '' : (queried.kind === 'unknown' ? queried.reason : '查无此单');
    let outcome: OrderOutcome = queried.kind === 'done' ? queried : { kind: 'unknown', reason: queryNote };
    if (outcome.kind === 'unknown' && age >= SCALP_POSITION_CHECK_MS) {
      try {
        const snapshot = await deps.readAccount('entropy', deps.signalFor(), keys);
        const tol = stepOf(position.market) / 2;
        const delta = (actualOnExchange(snapshot, position.entropySymbol) - expectedOnExchange(position.entropySymbol)) * (pending.side === 'buy' ? 1 : -1);
        if (delta > tol && delta <= pending.qty + tol) {
          outcome = { kind: 'done', filledQty: Math.min(pending.qty, delta), avgPrice: null, note: '按账户持仓核对', confirmAt: now() };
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
        outcome = { kind: 'unknown', reason: `读账户失败：${scrub(message(error))}` };
      }
    }

    const postBinding = bindingProblem(position, deps.keys.read().keys);
    if (postBinding) {
      stuck(position, postBinding);
      return;
    }

    if (outcome.kind === 'unknown') {
      if (age >= SCALP_UNKNOWN_STUCK_MS) {
        stuck(position, `Entropy 订单状态长期未确认（${outcome.reason}）`);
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
    const quote = deps.quoteAt(leg, time);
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
        if (deps.stopped?.()) return;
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
      if (time - position.openedAt < holdMs) return;
      if (runtime.halt) return;
      position.state = 'closing';
      position.closeReason = 'timeout';
      position.closeSignalAt = time;
      position.retryAt = 0;
    }
    if (position.state === 'closing' && time >= position.retryAt) {
      await sendCloseOrder(position, legForPosition(position));
    }
  }

  function reconcile(): void {
    const time = now();
    if (time < nextReconcileAt) return;
    nextReconcileAt = time + SCALP_RECONCILE_MS;
    const positions = [...active.values()];
    if (positions.some(pos => pos.state === 'opening' || pos.state === 'closing' || pos.pending !== null)) {
      mismatchStreak = 0;
      return;
    }
    const checks = new Map<string, { coin: string; step: number }>();
    for (const pos of positions) {
      checks.set(normalizeHlCoin(pos.entropySymbol), { coin: pos.entropySymbol, step: stepOf(pos.market) });
    }
    if (config.on && !runtime.halt) {
      for (const [key, cfg] of Object.entries(config.pairs)) {
        if (!cfg.enabled) continue;
        const pair = deps.pairOf(key);
        const legs = pair ? pairLegs(pair) : null;
        if (legs && !checks.has(normalizeHlCoin(legs.coin))) {
          checks.set(normalizeHlCoin(legs.coin), { coin: legs.coin, step: stepOf(legs.entropy.market) });
        }
      }
    }
    if (!checks.size) {
      mismatchStreak = 0;
      blindSince = null;
      return;
    }
    const keys = deps.keys.read().keys;
    if (!keys.entropy) return;
    const read = deps.account('entropy');
    if (!read || time - read.at > SCALP_ACCOUNT_FRESH_MS) {
      blindSince ??= time;
      if (positions.length && time - blindSince >= SCALP_ACCOUNT_BLIND_ALERT_MS) {
        alert(`scalp-blind:${Math.floor(blindSince / 60_000)}`, '【Entropy 剥头皮】Entropy 账户超过 10 分钟读不到，有实盘持仓无法对账');
      }
      return;
    }
    if (read.at < lastOperationAt + SCALP_RECONCILE_SETTLE_MS) return;
    blindSince = null;
    const problems: string[] = [];
    for (const item of checks.values()) {
      const want = expectedOnExchange(item.coin);
      const have = actualOnExchange(read.snapshot, item.coin);
      if (Math.abs(want - have) > item.step / 2) {
        problems.push(`Entropy ${item.coin} 记录期望 ${fmt(want, 6)}、账户实际 ${fmt(have, 6)}`);
      }
    }
    if (!problems.length) {
      mismatchStreak = 0;
      return;
    }
    if (++mismatchStreak >= 2) {
      halt(`Entropy 账户净持仓与剥头皮记录对不上：${problems.join('；')}`);
    }
  }

  async function drive(): Promise<void> {
    if (busy) {
      reschedule = true;
      return;
    }
    busy = true;
    try {
      if (hasDirty()) persistState({});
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
      busy = false;
      if (reschedule && !deps.stopped?.()) {
        reschedule = false;
        const timer = setImmediate(() => { if (!deps.stopped?.()) void drive(); else flushIdleWaiters(); });
        timer.unref?.();
      } else {
        reschedule = false;
        flushIdleWaiters();
      }
    }
  }

  function kick(): void {
    void drive();
  }

  function evalPairSignal(pair: PairInfo, cfg: ScalpLivePairParams, position: ScalpLivePosition | undefined, time: number): {
    kind: 'open' | 'close' | 'flip';
    side: Side;
    entTop: { bid: number; ask: number; at: number };
    moveBps: number;
  } | null {
    const legs = pairLegs(pair);
    if (!legs) return null;
    const maxAgeMs = config.limits.maxQuoteAgeSec * 1000;
    const winMs = position ? position.plan.windowMs : cfg.windowMs;
    const a1 = deps.quoteAt(legs.lead, time);
    const e1 = deps.quoteAt(legs.entropy, time);
    if (!a1 || !e1 || !(a1.bid > 0 && a1.ask >= a1.bid && e1.bid > 0 && e1.ask >= e1.bid)) return null;
    if (time - a1.at > maxAgeMs || time - e1.at > maxAgeMs) {
      if (!position) skip(pair.key, '一档行情已超过有效期');
      return null;
    }
    const a0 = deps.quoteAt(legs.lead, time - winMs);
    const e0 = deps.quoteAt(legs.entropy, time - winMs);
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
      if (plan.exit === 'hold') return null;
      if (side === position.side) return null;
      if (Math.abs(moveBps) < plan.exitBps) return null;
      const mirror = followedBps < plan.exitBps * plan.followShare;
      if (plan.exit === 'reverse') return { kind: 'close', side, entTop: e1, moveBps };
      if (plan.exit === 'mirror') return mirror ? { kind: 'close', side, entTop: e1, moveBps } : null;
      if (!mirror) return null;
      // flip：若新开条件此时不允许开新仓，自动降级为只减仓平掉原持仓（不拦风控降险）
      const gate = openGate(pair, cfg, position);
      return gate ? { kind: 'close', side, entTop: e1, moveBps } : { kind: 'flip', side, entTop: e1, moveBps };
    }

    if (Math.abs(moveBps) < cfg.triggerBps) return null;
    if (followedBps >= cfg.triggerBps * cfg.followShare) return null;
    return { kind: 'open', side, entTop: e1, moveBps };
  }

  /** 行情流领先腿一档推进热路径：完全同步筛选，确定发单才进入异步执行。 */
  function onLeadTick(pair: PairInfo, at = now()): void {
    if (deps.stopped?.() || busy || runtime.halt) return;
    const legs = pairLegs(pair);
    if (!legs) return;
    const position = [...active.values()].find(pos => pos.pairKey === pair.key);
    if (position && (position.state !== 'open' || position.pending !== null || at < position.retryAt)) return;
    const cfg = config.pairs[pair.key];
    if (!position && (!config.on || !cfg?.enabled)) return;
    if (position && at - position.openedAt >= position.plan.maxHoldSec * 1000) {
      kick();
      return;
    }
    const effCfg = cfg ?? defaultScalpPairParams(pair.key);
    const signal = evalPairSignal(pair, effCfg, position, at);
    if (!signal) return;

    if (!position) {
      const gate = openGate(pair, effCfg);
      if (gate) {
        skip(pair.key, gate.reason);
        return;
      }
    }

    busy = true;
    void (async () => {
      try {
        await executeSignal(pair, effCfg, position, signal, at);
      } catch (error) {
        log(`varlighter: 剥头皮 ${pair.key} 信号执行失败：${message(error)}`);
      } finally {
        busy = false;
        if (reschedule && !deps.stopped?.()) {
          reschedule = false;
          const timer = setImmediate(() => { if (!deps.stopped?.()) void drive(); else flushIdleWaiters(); });
          timer.unref?.();
        } else {
          reschedule = false;
          flushIdleWaiters();
        }
      }
    })();
  }

  async function executeSignal(
    pair: PairInfo,
    cfg: ScalpLivePairParams,
    position: ScalpLivePosition | undefined,
    signal: { kind: 'open' | 'close' | 'flip'; side: Side; entTop: { bid: number; ask: number; at: number }; moveBps: number },
    signalAt: number,
  ): Promise<void> {
    const legs = pairLegs(pair);
    if (!legs) return;
    const entLeg = legs.entropy;
    const step = stepOf(entLeg.market);
    const feeBps = deps.takerFeeBps(entLeg);

    if (!position && signal.kind === 'open') {
      const gate = openGate(pair, cfg);
      if (gate) {
        skip(pair.key, gate.reason);
        return;
      }
      const expectedPrice = signal.side === 'buy' ? signal.entTop.ask : signal.entTop.bid;
      const qty = floorTo(cfg.notionalUsd / expectedPrice, entLeg.market.sizeDecimals ?? 0);
      if (!(qty >= step)) {
        skip(pair.key, '折算数量低于最小下单步长');
        return;
      }
      const [limit] = limitPrice(entLeg, signal.side, expectedPrice, cfg.limitBps);
      const keys = deps.keys.read().keys;
      const accountHash = accountHashOf('entropy', keys);
      if (!accountHash) {
        skip(pair.key, 'Entropy 凭据已移除');
        return;
      }
      const fresh: ScalpLivePosition = {
        id: `scalp-${signalAt}-${++posSeq}`,
        pairKey: pair.key,
        symbol: pair.symbol,
        leadVenue: legs.lead.venue,
        leadSymbol: legs.lead.symbol,
        leadMarketId: legs.lead.market.id,
        entropySymbol: legs.coin,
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
          followShare: cfg.followShare,
          windowMs: cfg.windowMs,
          feeBps,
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
          },
          entLeg,
          undefined,
          undefined,
          () => {
            const latestCfg = config.pairs[pair.key];
            if (!latestCfg) return '该配对已从剥头皮配置中移除';
            return openGate(pair, latestCfg, fresh)?.reason ?? null;
          },
        );
      } catch (error) {
        if (error instanceof ScalpNotSentError) {
          skip(pair.key, error.message);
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
      if (nextQty < step || totalQty < priorRem) {
        position.state = 'closing';
        position.closeReason = 'reverse';
        position.closeSignalAt = signalAt;
        position.retryAt = 0;
        await sendCloseOrder(position, entLeg);
        return;
      }
      const [limit] = limitPrice(entLeg, signal.side, expectedPrice, cfg.limitBps);
      const nextPlan: ScalpLivePosition['plan'] = {
        notionalUsd: cfg.notionalUsd,
        limitBps: cfg.limitBps,
        maxHoldSec: cfg.maxHoldSec,
        exit: cfg.exit,
        exitBps: cfg.exitBps,
        followShare: cfg.followShare,
        windowMs: cfg.windowMs,
        feeBps,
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
            const latestCfg = config.pairs[pair.key];
            if (!latestCfg) return '该配对已从剥头皮配置中移除';
            return openGate(pair, latestCfg, position)?.reason ?? null;
          },
        );
      } catch (error) {
        if (error instanceof ScalpNotSentError) {
          position.retryAt = now() + 1_000;
          persistActive();
          return;
        }
        throw error;
      }
    }
  }

  function updateConfig(
    body: unknown,
    knownPair: (key: string) => PairInfo | undefined,
    externalPairConflict?: (entropySymbol: string, pairKey: string) => string | null,
  ): ScalpLiveConfig {
    let next: ScalpLiveConfig;
    try {
      next = parseScalpLiveConfig(body, config);
    } catch (error) {
      throw new LiveError('invalid_params', error instanceof Error ? error.message : String(error), 400);
    }
    for (const [key, cfg] of Object.entries(next.pairs)) {
      if (!cfg.enabled) continue;
      const pair = knownPair(key);
      if (!pair) throw new LiveError('invalid_params', `配对 ${key} 不在当前目录中`, 400);
      if (pair.identity === 'mismatch') throw new LiveError('invalid_params', `配对 ${key} 身份不一致，不能启用实盘`, 400);
      const parsed = parseScalpPairKey(key)!;
      const conflict = externalPairConflict?.(parsed.entropy.symbol, key);
      if (conflict) throw new LiveError('conflict', conflict, 409);
    }
    const time = now();
    const save = () => saveStateDirect(SCALP_LIVE_CONFIG_KEY, next, time);
    try {
      store.writeLiveTransaction(save);
    } catch (error) {
      throw new LiveError('storage_unavailable', `保存剥头皮配置失败：${message(error)}`, 503);
    }
    config = next;
    const enabledCount = Object.values(next.pairs).filter(p => p.enabled).length;
    event(null, `剥头皮实盘配置已更新：总开关${next.on ? '开' : '关'}，已启用 ${enabledCount} 个配对（同时持有上限 ${next.limits.maxOpen} 笔、总名义 ${fmt(next.limits.maxNotionalUsd, 0)} 美元、日亏上限 ${fmt(next.limits.dailyLossUsd, 0)} 美元）`, time);
    deps.onConfigChanged?.(next);
    return next;
  }

  function manualClose(body: unknown): { ok: true } {
    const id = isObject(body) && typeof body.id === 'string' ? body.id : null;
    const position = id ? (active.get(id) ?? [...active.values()].find(item => item.pairKey === id)) : undefined;
    if (!position) throw new LiveError('not_found', '没有这笔剥头皮持仓', 404);
    if (busy || position.state !== 'open' || position.pending) {
      throw new LiveError('busy', position.state === 'stuck' ? '该持仓已卡住，请人工结清' : '该持仓正在开仓或平仓中', 409);
    }
    const time = now();
    const prevState = position.state, prevReason = position.closeReason, prevSignal = position.closeSignalAt, prevRetry = position.retryAt;
    const wasActiveDirty = dirtyKeys.active;
    position.state = 'closing';
    position.closeReason = 'manual';
    position.closeSignalAt = time;
    position.retryAt = 0;
    if (!persistActive()) {
      position.state = prevState;
      position.closeReason = prevReason;
      position.closeSignalAt = prevSignal;
      position.retryAt = prevRetry;
      dirtyKeys.active = wasActiveDirty;
      throw new LiveError('storage_unavailable', '保存剥头皮平仓指令失败', 503);
    }
    kick();
    return { ok: true };
  }

  function dismiss(body: unknown): { ok: true } {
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
    const committed = recordClosed(position, 'dismissed', time, undefined, { abortOnSaveFail: true });
    if (!committed) {
      active.set(position.id, position);
      runtime = prevRuntime;
      summary = prevSummary;
      history = prevHistory;
      lastOperationAt = prevLastOp;
      Object.assign(dirtyKeys, prevDirty);
      throw new LiveError('storage_unavailable', '保存人工结清状态失败，未改变持仓记录', 503);
    }
    if (hadPending) {
      event(position.pairKey, `人工结清卡住持仓（遗留未决单 #${hadPending.clientId}，已在交易所确认）`, time);
    }
    return { ok: true };
  }

  function resume(): { ok: true } {
    const positions = [...active.values()];
    if (positions.some(pos => pos.state === 'stuck')) {
      throw new LiveError('busy', '还有需要人工处理的剥头皮持仓，请先人工核对并结清', 409);
    }
    if (runtime.halt && positions.some(pos => pos.pending && now() - pos.pending.sentAt >= SCALP_UNKNOWN_STUCK_MS)) {
      throw new LiveError('busy', '还有超时订单正在核对，请稍后再恢复', 409);
    }
    const time = now();
    const prevRuntime = runtime;
    const prevDirtyRuntime = dirtyKeys.runtime;
    runtime = { ...runtime, halt: null, paused: {}, errors: {} };
    if (!persistRuntime()) {
      runtime = prevRuntime;
      dirtyKeys.runtime = prevDirtyRuntime;
      throw new LiveError('storage_unavailable', '保存恢复状态失败', 503);
    }
    mismatchStreak = 0;
    nextReconcileAt = time + SCALP_RECONCILE_MS;
    lastOperationAt = time;
    event(null, '剥头皮实盘已恢复', time);
    return { ok: true };
  }

  function liveBlock(venue: LiveVenue, symbol: string): LiveBlock | null {
    if (venue !== 'entropy') return null;
    const target = normalizeHlCoin(symbol);
    const activeMatch = [...active.values()].find(pos => normalizeHlCoin(pos.entropySymbol) === target);
    if (activeMatch) {
      return {
        reason: `单边剥头皮在 Entropy ${target} 还有实盘持仓（${activeMatch.pairKey}）`,
        attention: activeMatch.state === 'stuck',
      };
    }
    if (config.on) {
      for (const [key, cfg] of Object.entries(config.pairs)) {
        if (!cfg.enabled) continue;
        const parsed = parseScalpPairKey(key);
        if (parsed && normalizeHlCoin(parsed.entropy.symbol) === target) {
          return { reason: `单边剥头皮已启用 ${target}（${key}），禁止跨模块同合约开仓或测速`, attention: false };
        }
      }
    }
    return null;
  }

  function ordersExpected(): boolean {
    if (active.size > 0) return true;
    return config.on && Object.values(config.pairs).some(cfg => cfg.enabled);
  }

  function pairBlocker(pair: PairInfo): LiveBlock | null {
    const cfg = config.pairs[pair.key] ?? defaultScalpPairParams(pair.key);
    return openGate(pair, cfg);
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
      paused: { ...runtime.paused },
      cooldown: Object.fromEntries(Object.entries(runtime.cooldown).filter(([, until]) => until > time)),
      errors: { ...runtime.errors },
      positions: activeList(),
      trades: history.slice(0, SCALP_TRADES_SHOWN),
      todayNetUsd: summary.dayNetUsd,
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
    config: () => config,
    active: activeList,
    updateConfig,
    manualClose,
    dismiss,
    resume,
    liveBlock,
    pairBlocker,
    ordersExpected,
    expectedEntropy: selfExpectedEntropy,
    committedEntropy: selfCommittedSince,
    alerts: (): LiveAlert[] => [...alerts],
    venueInUse: (venue: LiveVenue) => venue === 'entropy' && active.size > 0,
    isBusy: () => busy || reschedule,
    idle: (): Promise<void> => (!busy && !reschedule ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))),
    view: stateView,
  };
}

export type ScalpTrader = ReturnType<typeof createScalpTrader>;
