// 通用双腿跨所全仓定价与执行模块（覆盖非 legacy KORU 1:1 组合，如 BN KORU 空 + HL/Gate/BN/OKX EWY 多 1:3 等已开放交易的永续）。
// 严格保留资金安全底线：发单前落盘意图、按原号核对、平仓强制 reduceOnly、FX 折算缺失 fail-closed、未知结果禁盲重发。
import { evaluateExit, negativeFunding, requireExitOwnership, requireExitWindow, requireRemainingIdentity } from './conditional-exit.ts';
import { EXIT_DAY } from './exit-conditions.ts';
import { pepeHedge, pepeOpeningIssue } from './pepe.ts';
import { validAsterQuote } from './aster-rules.ts';
import { recordFirstLegResult, rejectPause } from './entry-rejects.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from './limit-orders.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import type Decimal from '../vendor/decimal.mjs';
import { AccountDataError, CancelReplyError, cleanMakerFields, cleanMakerReport, completeOpenOrderList, confirmedRouterFailure, confirmedRuleIssue, inspectAuxiliary, isFatalOrderRejection, LIGHTER_ORDER_LIMIT, LIGHTER_ORDER_LIMIT_MESSAGE, makerBase, OrderEvidence, OrderRejected, paramConflict, pooledRow, POST_ONLY_REJECTION, primaryAssetLimits, projectAccountEvidence, pushedOrder, ReadFailure } from './client.ts';
import { executionRead, InvalidOpenProtection, type Quote, type Tier } from './market.ts';
import { executionReason, finishOpenCheck, logCheck, openReadCheck, readBatchInputs, waitForOpen } from './open-retry.ts';
import { koruWaitRisk, onlyMarketIssues, quoteErrors, riskHeld } from './pricing.ts';
import { currentMarks, driftLimitPct } from './korea.ts';
import { capturePush, disputedFirstMessage, hasPrivateRead, hasUnboundPendingCandidate, rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, matchedPairPositions, requireCurrent, requireJobWindow, requireOwned, requirePlan, requireTradingPair } from './guards.ts';
import { conflict, emptyEvidence, type Book, type Ledger } from './ledger.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountPosFor,
  accountRisksFor,
  canAutoResume,
  closeOrderSide,
  formatLegShort,
  fxRateForCoin,
  hasContinuousReprice,
  makerSpreadNeedsFx,
  intentSymbol,
  hasLimitOnlyLeg,
  limitOnlyVenue,
  pairModeIssue,
  koreaPair,
  isLegacyKoruPair,
  isLegacyExecution,
  splitOpenPlan,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap,
  pairKey,
  quoteCoinOf,
  resolveMakerLeg,
  resolvePair,
  resolveRoleSpecs,
  setOwnedSymbol,
  signedFactor,
  usesGenericMarketHedge,
} from './pair.ts';
import {
  computeLegATargetQty,
  computeLegBTargetQty,
  computePairPricing,
  estimatePairBatchUsd,
  pairWaitRisk,
  pickTierForNotional,
  qtyForPairAmount,
  requiredMarginForGenericLeg,
  requiredMarginForGenericMarketLeg,
  walkBook,
} from './pair-pricing.ts';
export { computeLegATargetQty, computeLegBTargetQty, computePairPricing, estimatePairBatchUsd, pickTierForNotional, qtyForPairAmount };
import { readAccountAfterSettled, type SettledOrder } from './rpi.ts';
import { isGenericChildOrder, isGenericFirstText, isMakerMode, isMakerTif, isMarketOrder, MAKER_MODES, MAKER_TTL_MS, type Account, type BalancePreview, type CrossExClient, type Intent, type Job, type Order, type PairConfig } from './types.ts';

const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);

// PEPE 双 FOK 换盘和重启补齐都要遵守首腿已成交价格对应的最低价差。
function pepeSecondLimit(sizes: NonNullable<ReturnType<typeof pepeHedge>>, aFirst: boolean, first: Order,
  buy: boolean, spreadBps: string, tick: string, limit: Decimal) {
  const anchor = new D(first.average ?? first.price).mul(aFirst ? sizes.b : sizes.a).div(aFirst ? sizes.a : sizes.b);
  const ratio = new D(1).plus(new D(spreadBps).div(10_000));
  if (!anchor.gt(0) || ratio.lt(0)) throw conflict('首腿成交价或价差无效');
  if (ratio.isZero()) return limit;
  return buy ? D.min(limit, down(anchor.div(ratio), tick)) : D.max(limit, up(anchor.times(ratio), tick));
}
const isGenericHedgeText = (text: string) => /^cx-[ih]-/.test(text);
const MAX_CANCEL_ATTEMPTS = 3;
const GENERIC_REPOST_MS = 500;
export const MAX_GENERIC_REPRICES = 8;
export const MAX_GENERIC_REPAIR_SLICES = 6;
export const MAX_ROUTER_FAILURES = 3;
const STRICT_DECIMAL = /^-?\d{1,30}(?:\.\d{1,36})?$/;
const STRICT_NONNEG = /^\d{1,30}(?:\.\d{1,36})?$/;
const STRICT_STAMP = /^\d{13}$/;

// Capture the same book used to decide the limit. A mismatched or incomplete
// quote only omits this statistic, never changes an intent or its guard.
function hedgeReference(intent: Intent, q: Quote, now: number) {
  if (!isGenericHedgeText(intent.text) || q.symbol !== intent.symbol || q.venue !== intent.venue ||
      q.halted || q.error || !Number.isSafeInteger(q.at) || now < q.at || now - q.at >= 6000 ||
      typeof q.ask !== 'string' || typeof q.bid !== 'string' || !STRICT_NONNEG.test(q.ask) || !STRICT_NONNEG.test(q.bid) ||
      !new D(q.ask).gt(q.bid) || !new D(q.bid).gt(0)) return;
  const buy = intent.side === 'BUY', px = buy ? q.ask : q.bid;
  const top = (buy ? q.asks : q.bids)[0];
  if (top && STRICT_NONNEG.test(top[0]) && STRICT_NONNEG.test(top[1]) &&
      new D(top[0]).eq(px) && new D(top[1]).gt(0)) return { text: intent.text, px };
}

// Only a complete, fresh, unchanged position push for one of this pair's two
// legs can be ignored while resting. Any missing, malformed, changed or foreign
// frame fails closed and triggers cancellation + full account verification.
function isHarmlessGenericPositionPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  ownedMap: Readonly<Record<string, string>>,
  uid: string | undefined,
  now: number,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  if (typeof data.symbol !== 'string') return false;
  const leg = data.symbol === pair.legA.symbol ? pair.legA : data.symbol === pair.legB.symbol ? pair.legB : undefined;
  if (!leg) return false;
  if (data.exchange_type != null && data.exchange_type !== leg.venue) return false;
  if (data.business_type != null && data.business_type !== 'FUTURE') return false;
  if (data.margin_mode !== 'CROSS' || data.position_side !== 'NONE') return false;
  if (data.position_mode != null && data.position_mode !== 'SINGLE') return false;
  if (data.isolated_margin != null && (typeof data.isolated_margin !== 'string' ||
      !STRICT_DECIMAL.test(data.isolated_margin) || !new D(data.isolated_margin).isZero())) return false;
  const expectedLev = accountLevFor(account, leg.symbol);
  if (!expectedLev || typeof data.leverage !== 'string' || !STRICT_NONNEG.test(data.leverage) ||
      !new D(data.leverage).eq(expectedLev)) return false;
  if (typeof data.max_leverage !== 'string' || !STRICT_NONNEG.test(data.max_leverage)) return false;
  const maxLev = new D(data.max_leverage);
  if (maxLev.lt(expectedLev)) return false;
  const knownMaxLev = accountMaxLevFor(account, leg.symbol);
  if (knownMaxLev === null || (knownMaxLev !== undefined && maxLev.lt(knownMaxLev))) return false;
  if (typeof data.position_qty !== 'string' || !STRICT_DECIMAL.test(data.position_qty)) return false;
  const qty = new D(data.position_qty);
  if (!qty.eq(ownedMap[leg.symbol] ?? '0')) return false;
  if (typeof data.update_time !== 'string' || !STRICT_STAMP.test(data.update_time)) return false;
  if (typeof data.create_time !== 'string' || !STRICT_STAMP.test(data.create_time)) return false;
  const updateAt = Number(data.update_time), createdAt = Number(data.create_time);
  if (createdAt > updateAt || updateAt > now + 1000 || now - updateAt >= 6000) return false;
  if (qty.isZero()) {
    return typeof data.position_value === 'string' && STRICT_DECIMAL.test(data.position_value) &&
      new D(data.position_value).isZero();
  }
  const idPair = makerBase(account)?.positionsBySymbol[leg.symbol];
  return Boolean(idPair?.[0] && idPair?.[1]) && typeof data.position_id === 'string' &&
    data.position_id === idPair![0] && data.create_time === idPair![1];
}

function isHarmlessGenericAssetPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  requiredMargin: string | null | undefined,
  uid: string | undefined,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  const meta = makerBase(account);
  if (!meta?.genericSingleUsdt) return false;
  if (data.coin === 'USDT') {
    if (requiredMargin == null || !STRICT_NONNEG.test(requiredMargin)) return false;
    if (data.exchange_type != null && data.exchange_type !== 'CROSSEX') return false;
    if (pooledRow(data)) return false;
    const readDec = (field: string): Decimal | undefined | null => {
      if (data[field] == null) return undefined;
      if (typeof data[field] !== 'string' || !STRICT_DECIMAL.test(data[field])) return null;
      return new D(data[field]);
    };
    const readNonNeg = (field: string): Decimal | undefined | null => {
      if (data[field] == null) return undefined;
      if (typeof data[field] !== 'string' || !STRICT_NONNEG.test(data[field])) return null;
      return new D(data[field]);
    };
    const price = readNonNeg('price');
    if (price === null || (price !== undefined && !price.eq(1))) return false;
    for (const field of ['liability', 'borrowing_initial_margin', 'borrowing_maintenance_margin'] as const) {
      const value = readNonNeg(field);
      if (value === null || (value !== undefined && !value.isZero())) return false;
    }
    const { conflicts, balanceLimit, equityLimit } = primaryAssetLimits(data);
    if (conflicts.length) return false;
    const avail = readNonNeg('available_balance');
    if (!avail) return false;
    // Preserve other portfolio groups' reserved margin debit and account ceiling when checking raw WS USDT balance.
    const portfolioDebit = D.max(0, new D(meta.rawAvailable).minus(account.available));
    const rawUsdtAvail = meta.assets.get('CROSSEX/USDT')?.available;
    const availOffset = rawUsdtAvail !== undefined
      ? D.max(portfolioDebit, new D(rawUsdtAvail).minus(account.available))
      : portfolioDebit;
    const need = new D(requiredMargin);
    const effectiveAvail = avail.minus(availOffset);
    if (effectiveAvail.lte(0) || effectiveAvail.lt(need)) return false;
    if (balanceLimit !== undefined) {
      const effectiveBal = new D(balanceLimit).minus(availOffset);
      if (effectiveBal.lte(0) || effectiveBal.lt(need)) return false;
    }
    const eqRaw = readDec('equity');
    if (eqRaw === null) return false;
    const effectiveEquity = eqRaw ?? (equityLimit !== undefined ? new D(equityLimit) : undefined);
    if (data.upnl != null && effectiveEquity === undefined) return false;
    if (effectiveEquity !== undefined && effectiveEquity.lte(0)) return false;
    const im = readNonNeg('futures_initial_margin');
    const mm = readNonNeg('futures_maintenance_margin');
    if (im === null || mm === null) return false;
    if (im !== undefined && mm !== undefined && mm.gt(im)) return false;
    const eqFloor = effectiveEquity ?? new D(meta.equityLimit);
    if (eqFloor.lte(0)) return false;
    const effectiveIm = im ?? new D(account.initialMargin);
    const effectiveMm = mm ?? new D(meta.maintenanceFloor);
    if (eqFloor.lte(effectiveMm)) return false;
    const free = eqFloor.minus(effectiveIm).minus(portfolioDebit);
    if (free.lte(0) || free.lt(need)) return false;
    return true;
  }
  if (typeof data.coin !== 'string') return false;
  if (data.coin === quoteCoinOf(pair.legA.symbol) || data.coin === quoteCoinOf(pair.legB.symbol)) return false;
  return inspectAuxiliary(data, uid) === undefined;
}

function isHarmlessGenericCloseAssetPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  uid: string | undefined,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  if (makerSpreadNeedsFx(pair) || quoteCoinOf(pair.legA.symbol) !== quoteCoinOf(pair.legB.symbol)) {
    if (typeof data.coin !== 'string' || !/^[A-Z0-9]{1,20}$/.test(data.coin)) return false;
    if (data.coin === quoteCoinOf(pair.legA.symbol) || data.coin === quoteCoinOf(pair.legB.symbol)) return false;
  }
  return true;
}

function sameTiers(a?: readonly Tier[], b?: readonly Tier[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.min !== y.min || x.max !== y.max || x.leverage !== y.leverage ||
        x.maintenance !== y.maintenance || x.deduction !== y.deduction) return false;
  }
  return true;
}

function isHarmlessSettledOrderEcho(
  data: Record<string, unknown>,
  job: Job,
  uid: string | undefined,
  now: number,
  settledFirst?: Order,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || data.user_id !== uid) return false;
  if (typeof data.order_id !== 'string' || !data.order_id) return false;
  const matchRef = (o: Order) => o.terminal && o.id === data.order_id &&
    (data.text == null || data.text === o.text) &&
    (data.client_order_id == null || data.client_order_id === '' || data.client_order_id === o.text);
  const firstMatch = settledFirst && matchRef(settledFirst) ? settledFirst : undefined;
  const prior = firstMatch ?? job.lastOrders.find(matchRef);
  if (!prior) return false;
  if (!firstMatch && (prior.filled !== '0' || prior.status !== 'CANCELLED')) return false;
  if (data.symbol !== intentSymbol(prior) || data.side !== prior.side) return false;
  try {
    const watch = { uid, intent: prior, orderId: prior.id, record() {} };
    const pushed = pushedOrder(data, watch);
    const sameAvg = (pushed.average == null && prior.average == null) ||
      (pushed.average != null && prior.average != null && new D(pushed.average).eq(prior.average));
    return cleanMakerReport(pushed) && pushed.terminal && pushed.status === prior.status &&
      new D(pushed.filled).eq(prior.filled) && sameAvg && pushed.at <= prior.at &&
      pushed.at <= now + 1000 && now - pushed.at < 6000;
  } catch {
    return false;
  }
}

type SeenTradeFact = { filled: string; price: string; at: number };
const STRICT_TRADE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

function isHarmlessSettledTradeEcho(
  data: Record<string, unknown>,
  settledFirst: Order,
  uid: string | undefined,
  now: number,
  seenTrades: Map<string, SeenTradeFact>,
  incompleteTrades: boolean,
): boolean {
  if (incompleteTrades) return false;
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || data.user_id !== uid) return false;
  if (typeof data.order_id !== 'string' || data.order_id !== settledFirst.id) return false;
  if (data.symbol !== intentSymbol(settledFirst) || data.side !== settledFirst.side) return false;
  if (data.position_mode != null && data.position_mode !== '' && data.position_mode !== 'SINGLE') return false;
  if (paramConflict(data, settledFirst, true)) return false;
  if (typeof data.transaction_id !== 'string' || !STRICT_TRADE_ID.test(data.transaction_id)) return false;
  if (typeof data.price !== 'string' || !STRICT_NONNEG.test(data.price)) return false;
  const tradePrice = new D(data.price);
  if (!tradePrice.gt(0)) return false;
  if (!isMarketOrder(settledFirst)) {
    if (settledFirst.side === 'BUY' ? tradePrice.gt(settledFirst.price) : tradePrice.lt(settledFirst.price)) return false;
  }
  if (typeof data.qty !== 'string' || !STRICT_NONNEG.test(data.qty)) return false;
  const tradeQty = new D(data.qty);
  if (!tradeQty.gt(0) || tradeQty.gt(settledFirst.filled)) return false;
  if (typeof data.create_time !== 'string' || !STRICT_STAMP.test(data.create_time)) return false;
  const createAt = Number(data.create_time);
  const existing = seenTrades.get(data.transaction_id);
  if (createAt > now + 1000 || now - createAt >= 6000 ||
      (createAt > settledFirst.at && !(existing && settledFirst.status === 'CANCELLED' && createAt === settledFirst.at + 1))) return false;
  if (existing) {
    return new D(existing.filled).eq(tradeQty) && new D(existing.price).eq(tradePrice) && existing.at === createAt;
  }
  let total = tradeQty;
  for (const fact of seenTrades.values()) total = total.plus(fact.filled);
  if (total.gt(settledFirst.filled)) return false;
  seenTrades.set(data.transaction_id, { filled: tradeQty.toFixed(), price: tradePrice.toFixed(), at: createAt });
  return true;
}

function fillableWithinLimit(levels: readonly [string, string][], limit: Decimal, buy: boolean): Decimal {
  let total = new D(0);
  for (const [px, sz] of levels) {
    if (buy ? new D(px).gt(limit) : new D(px).lt(limit)) break;
    total = total.plus(sz);
  }
  return total;
}

type HedgeGuardContext = {
  account: Account | null;
  ownedMap: Readonly<Record<string, string>>;
  firstOrder: Order;
  requiredMargin: string | null;
  seenTrades: Map<string, SeenTradeFact>;
  incompleteTrades: boolean;
};

function classifyPostFirstPush(
  channel: string,
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  uid: string | undefined,
  closing: boolean,
  requiredMargin: string | null | undefined,
  pushNow: number,
  ctx?: HedgeGuardContext | null,
  job?: Job | null,
): 'critical' | 'foreign' | 'harmless' {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || typeof data.user_id !== 'string' || data.user_id !== uid) {
    return 'critical';
  }
  if (channel === 'order') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx && job && isHarmlessSettledOrderEcho(data, job, uid, pushNow, ctx.firstOrder) ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'usertrades') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx && isHarmlessSettledTradeEcho(data, ctx.firstOrder, uid, pushNow, ctx.seenTrades, ctx.incompleteTrades)
        ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'position') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx?.account && isHarmlessGenericPositionPush(data, ctx.account, pair, ctx.ownedMap, uid, pushNow)
        ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'asset') {
    const acc = ctx?.account ?? account;
    const req = ctx?.requiredMargin ?? requiredMargin;
    const harmless = closing
      ? isHarmlessGenericCloseAssetPush(data, acc, pair, uid)
      : isHarmlessGenericAssetPush(data, acc, pair, req, uid);
    return harmless ? 'harmless' : 'critical';
  }
  return 'critical';
}

function samePairPositionIdentity(
  nextMeta: ReturnType<typeof makerBase>,
  prevMeta: ReturnType<typeof makerBase>,
  next: Account,
  prev: Account,
  pair: PairConfig,
): boolean {
  if (!nextMeta || !prevMeta) {
    const anyHeld = [pair.legA, pair.legB].some(leg =>
      !new D(accountPosFor(prev, leg.symbol)).isZero() || !new D(accountPosFor(next, leg.symbol)).isZero());
    if (anyHeld && (!prev.positionVersion || !next.positionVersion)) return false;
    return next.positionVersion === prev.positionVersion;
  }
  for (const leg of [pair.legA, pair.legB]) {
    const prevHeld = !new D(accountPosFor(prev, leg.symbol)).isZero();
    const nextHeld = !new D(accountPosFor(next, leg.symbol)).isZero();
    const a = prevMeta.positionsBySymbol[leg.symbol] ?? null;
    const b = nextMeta.positionsBySymbol[leg.symbol] ?? null;
    if ((prevHeld && (!a?.[0] || !a?.[1])) || (nextHeld && (!b?.[0] || !b?.[1]))) return false;
    if ((a?.[0] ?? null) !== (b?.[0] ?? null) || (a?.[1] ?? null) !== (b?.[1] ?? null)) return false;
  }
  return true;
}

export class RepairDepthError extends ContractError {
  readonly depth: import('./types.ts').RepairDepth;
  constructor(depth: import('./types.ts').RepairDepth) {
    super(409, 'precondition_failed', '自动修复保护价内深度不足');
    this.depth = depth;
  }
}

// Written with the first intent. The starting positions and confirmed fills
// are independent of the display tail and survive lost replies and restarts.
export interface GenericRepair {
  batch: string;
  binding: string;
  until: number;
  pair: string;
  beforeA: string;
  beforeB: string;
  beforeDone: string;
  maxA: string;
  maxB: string;
  first?: Order;
  target?: string;
  hedged: string;
  reduced: string;
  reductions: number;
  priorReductions: number;
  /** 首轮对冲与平仓修复同用 cx-i-。只有随意图落盘的本单预扣可以退回。 */
  pendingReduction?: string;
  reductionRefusals?: number;
  /** 仅用于本张未决单的查单间隔，不能给任务的恢复/只减额度退款。 */
  pendingChecks?: number;
  residualChecks?: number;
  slices?: number;
  /** 核零拒单按本批累计，进度变化和重启均不退款。每笔只允许下一张对冲消耗一次。 */
  routerRejects?: { text: string; id: string; qty: string; hedged: string }[];
  shrinkNext?: true;
}

function sameSymbolPositions(
  account: Account,
  expectedMap: Readonly<Record<string, string>>,
): boolean {
  const allSyms = new Set([...Object.keys(expectedMap), ...Object.keys(account.positionsBySymbol ?? {})]);
  for (const sym of allSyms) {
    if (!new D(accountPosFor(account, sym)).eq(expectedMap[sym] ?? '0')) return false;
  }
  return true;
}

interface PositionHint {
  live: () => boolean;
  ready?: boolean;
  wake?: () => void;
}

/** 复用 L234 刚结清挂单滞留重读 + L054 持仓滞后有界等待（异动外部仓位 0 重试立即中止）。 */
export async function readAccountAfterGenericSettled(
  runtime: Runtime,
  api: CrossExClient,
  settled: readonly SettledOrder[],
  beforeOwnedMap: Readonly<Record<string, string>>,
  delays: readonly number[] = [250, 500, 750],
  deadlineMs = 3000,
  hint?: PositionHint,
): Promise<Account> {
  const { book, now, pause } = runtime;
  const deadline = now() + deadlineMs;
  let account = await readAccountAfterSettled(runtime, api, settled);
  const expectedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
  let afterWake: { planned: number; saved: number; readAt: number } | undefined;
  const canWake = () => hint?.live() && !runtime.stopping() && !(api.readBackoff?.() ?? 0);
  for (const [i, delay] of delays.entries()) {
    const current = now();
    const binding = book.state.binding;
    if (!binding || account.uid !== binding.uid || account.openOrders.length > 0
      || current - account.at < 0 || current - account.at >= 6000
      || !sameSymbolPositions(account, beforeOwnedMap)
      || sameSymbolPositions(account, expectedMap)) {
      break;
    }
    // 抢读省下的等待只补一次，原定复查时点则逐轮保留到末次。
    // 后续读取或限频造成越窗时，已发起的补读可以覆盖较早的时点。
    let due = current + delay;
    if (afterWake) {
      afterWake.planned += delay;
      due += afterWake.saved;
      afterWake.saved = 0;
      if (due > deadline) {
        if (afterWake.readAt >= afterWake.planned) continue;
        due = Math.max(current, afterWake.planned);
      }
    }
    if (due > deadline || runtime.stopping()) break;
    if (hint && !afterWake && i + 1 < delays.length && due + delays[i + 1] <= deadline && canWake()) {
      if (!hint.ready) {
        await new Promise<void>((resolve, reject) => {
          hint.wake = () => { if (canWake()) resolve(); };
          void pause(delay).then(resolve, reject);
        }).finally(() => { hint.wake = undefined; });
      }
      if (hint.ready && canWake()) {
        const at = now();
        afterWake = { planned: due, saved: Math.max(0, due - at), readAt: at };
      } else if (hint.ready && now() < due) await pause(due - now());
    } else if (due > current) await pause(due - current);
    if (hint) {
      // 并行读取可能刚触发限频，重读不能用掉窗口外的时间。
      const backoff = api.readBackoff?.() ?? 0;
      if (runtime.stopping() || now() + backoff > deadline) break;
      if (backoff > 0) await pause(backoff);
      const readAt = now();
      if (readAt > deadline || (api.readBackoff?.() ?? 0) > 0) break;
      if (afterWake) afterWake.readAt = readAt;
    }
    if (runtime.stopping()) break;
    account = await readAccountAfterSettled(runtime, api, settled);
  }
  return account;
}

export function isPairCleanlyMatched(s: Ledger, pair: PairConfig, settledOrder?: Order): boolean {
  const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
  if (pair.ratioMode === 'qty') {
    return matchedPairPositions(ownedMap, pair, { allowRatioDrift: false });
  }
  if (!matchedPairPositions(ownedMap, pair, { allowRatioDrift: true })) return false;
  if (new D(ownedMap[pair.legA.symbol] ?? '0').isZero() && new D(ownedMap[pair.legB.symbol] ?? '0').isZero()) {
    return true;
  }
  if (s.job?.hedgeCheck && koreaPair(pair)) return false;
  const batch = s.job?.genericRepair;
  if (batch?.first) {
    const first = new D(batch.first.filled), remaining = first.minus(batch.reduced);
    if (!remaining.isZero() && (!batch.target || !remaining.times(batch.target).eq(first.times(batch.hedged)))) return false;
  }
  const ref = settledOrder ?? s.job?.lastOrders[0];
  if (ref) {
    if (isGenericHedgeText(ref.text)) return new D(ref.filled).eq(ref.qty);
    if (isGenericFirstText(ref.text) && new D(ref.filled).gt(0)) return false;
  }
  return true;
}

function pauseLighterLimit(job: Job, code?: string) {
  if (code !== LIGHTER_ORDER_LIMIT) return;
  delete job.autoResume;
  if (job.status === 'running') job.status = 'paused';
  job.nextAt = null;
  job.message = LIGHTER_ORDER_LIMIT_MESSAGE;
}

function confirmedMakerCancel(order: Order, receipts?: MakerReceipts) {
  return !!receipts && !receipts.uncertain && receipts.accepted === order.id && receipts.cancelled === order.id &&
    order.status === 'CANCELLED' && order.makerZero === 'cancel';
}

function sameRestingZero(previous: Order, current: Order) {
  return ['NEW', 'OPEN'].includes(previous.status) && previous.status === current.status &&
    previous.id === current.id && previous.text === current.text && previous.at === current.at &&
    previous.venue === current.venue && intentSymbol(previous) === intentSymbol(current) &&
    previous.tif === current.tif && previous.side === current.side && previous.reduceOnly === current.reduceOnly &&
    (current.orderType ?? 'LIMIT') === 'LIMIT' && new D(previous.price).eq(current.price) &&
    new D(previous.qty).eq(current.qty) && previous.filled === '0' && current.filled === '0' &&
    previous.average === null && current.average === null;
}

function applyGenericTerminal(s: Ledger, order: Order, now: number, repricing = false, receipts?: MakerReceipts) {
  const job = s.job!;
  const pair = resolvePair(job.plan);
  const sym = intentSymbol(order);
  const filled = new D(order.filled);
  // Decide in the terminal transaction. Recovery without the original receipts
  // still consumes the bounded budget, even if the plan allows continuous repricing.
  if (repricing && filled.isZero() && isMakerTif(order.tif) && isGenericFirstText(order.text) && order.status === 'CANCELLED') {
    const continuous = order.tif === 'POC' && order.text.startsWith('cx-m-') &&
      receipts?.live() && confirmedMakerCancel(order, receipts) && hasContinuousReprice(job);
    job.chaseCount = continuous ? 0 : (job.chaseCount ?? 0) + 1;
    if (job.chaseCount > MAX_GENERIC_REPRICES) {
      delete job.autoResume;
      // markRestart can grant a running task a new recovery even without a saved grant.
      if (job.status === 'running') job.status = 'paused';
      job.nextAt = null;
      job.message = '连续追价已达上限，请复核';
    }
  }
  const repair = job.genericRepair;
  const first = isGenericFirstText(order.text) && (!repair || order.text.slice(5) === repair.batch);
  const child = !!repair && isGenericChildOrder(order.text, repair.batch);
  const rollback = child && order.text.startsWith('cx-br-');
  const charged = child && repair?.pendingReduction === order.text;
  const partialRepair = child && filled.gt(0) && filled.lt(order.qty);
  if ((child || first) && filled.gt(0)) {
    // 单批也用本次已结首腿的批号核对迟到逐笔，不建立任何恢复授权。
    if (first) s.hedgeVeto = { batch: order.text.slice(5) };
    const trades = Object.entries(s.pendingTrades).flatMap(([id, { tradeId, filled, tradePrice, at }]) =>
      filled && tradeId && new D(filled).gt(0) ? [[id, { filled, tradePrice, at }]] : []);
    if (trades.length) {
      const veto = s.hedgeVeto ??= { batch: repair!.batch };
      (veto.trades ??= {})[order.text] = Object.fromEntries(trades);
    }
  }
  if (repair) {
    if (charged) {
      delete repair.pendingReduction;
      delete repair.reductionRefusals;
    }
    if (first) {
      if (filled.gt(0)) repair.first = order;
      else delete job.genericRepair;
    } else if (rollback) {
      repair.reduced = new D(repair.reduced).plus(filled).toFixed();
      if (partialRepair) {
        repair.slices = (repair.slices ?? 0) + 1;
        repair.reductions = Math.max(0, repair.reductions - 1);
      }
    } else if (child) {
      repair.hedged = new D(repair.hedged).plus(filled).toFixed();
      if (confirmedRouterFailure(order) && s.pendingRouterOutcome === 'busy' &&
          job.autoResume?.generic && job.autoResume.until === repair.until && job.validUntil === repair.until &&
          now < repair.until && !job.stopRequested && !job.conditionalExit && canAutoResume(job.plan) &&
          !isLegacyExecution(job.plan) && repair.binding === s.bindingVersion && new D(repair.reduced).isZero()) {
        (repair.routerRejects ??= []).push({ text: order.text, id: order.id, qty: order.qty, hedged: repair.hedged });
        repair.shrinkNext = true;
      }
      // A fully filled child can still leave this batch short. Charge it
      // exactly once, including on a restart that only resolves the old ID.
      if (partialRepair || (filled.gt(0) && repair.target && new D(repair.hedged).lt(repair.target))) {
        repair.slices = (repair.slices ?? 0) + 1;
        if (charged && order.reduceOnly && job.plan.action === 'close' && order.text.startsWith('cx-i-')) {
          repair.reductions = Math.max(0, repair.reductions - 1);
        }
      }
    } else if (/^cx-b[rh]-/.test(order.text) && filled.isZero()) {
      // Zero-fill manual balance keeps existing genericRepair batch context intact.
    } else {
      // Another workflow settled this position. It cannot grant a new repair.
      delete job.genericRepair;
    }
  }
  if (filled.gt(0)) {
    const prev = new D(ownedQtyFor(s, sym));
    const delta = order.side === 'BUY' ? filled : filled.neg();
    setOwnedSymbol(s, sym, prev.plus(delta).toFixed());
    if (job.hedgeCheck && isGenericFirstText(order.text)) job.hedgeCheck.firstAt ??= Math.min(now, order.at);
    if (sym === pair.legA.symbol) {
      const manualBalanceReduce = /^cx-br-/.test(order.text) && !rollback;
      const manualBalanceHedge = /^cx-bh-/.test(order.text);
      const subFromDone = rollback
        || (manualBalanceReduce && job.plan.action === 'open')
        || (manualBalanceHedge && job.plan.action === 'close');
      job.done = D.max(0, new D(job.done).plus(subFromDone ? filled.neg() : filled)).toFixed();
    }
    if (rollback && job.autoResume) {
      job.autoResume.done = job.done;
      // 只按回减后已配平的净进度重置。分片暂时多出的首腿不能解除原地回退熔断。
      const advanced = new D(job.done).gt(repair!.beforeDone) && isPairCleanlyMatched(s, pair, order);
      job.autoResume.reduces = advanced ? 0 : repair!.priorReductions + 1;
      job.autoResume.lastReductionAt = now;
    }
    if (isGenericHedgeText(order.text) && (!repair || new D(repair.hedged).eq(filled))) {
      job.batches += 1;
    }
  }
  job.pending = null;
  Object.assign(s, emptyEvidence());
  s.pendingAt = null;
  job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
  if (isGenericFirstText(order.text)) recordFirstLegResult(job, order);
  if (filled.isZero()) pauseLighterLimit(job, order.rejectionCode);
  job.updatedAt = now;
}

interface MakerReceipts {
  live: () => boolean;
  accepted?: string;
  acceptedAt?: number;
  cancelled?: string;
  uncertain?: boolean;
}

// A complete push is a hint to re-read the original order, never a settlement.
interface OrderEvents {
  live: () => boolean;
  terminal?: Order;
  wake?: () => void;
}

// 补差、回退与重启核对共用同一原号监听。先采证，再用完整终态提前唤醒一次查询。
function watchPendingOrder(runtime: Runtime, jobId: string, pendingText: string) {
  const { book, link, now } = runtime;
  if (!link || link.notify || link.lost || !link.ws.alive || link.job !== jobId ||
      link.binding !== book.state.bindingVersion || link.ws.uid !== book.state.binding?.uid ||
      book.state.job?.plan.dividendMandate) return;
  let streamLost = false;
  const current = () => book.state.job?.id === jobId && book.state.job.pending?.text === pendingText &&
    book.state.bindingVersion === link.binding && book.state.binding?.uid === link.ws.uid;
  const events: OrderEvents = {
    live: () => !streamLost && runtime.link === link && link.ws.alive && current(),
  };
  const notify: NonNullable<(typeof link)['notify']> = (channel, data) => {
    if (!current() || (channel !== 'usertrades' && channel !== 'order')) return;
    try { capturePush(book, data, channel === 'usertrades'); }
    catch { streamLost = true; return; }
    if (channel !== 'order' || data.order_id !== book.evidence.pendingId || events.terminal ||
        !events.live() || book.evidence.pendingConflict) return;
    try {
      const pushed = pushedOrder(data, watchEvidence(book)!);
      if (pushed.terminal && cleanMakerReport(pushed) && book.state.pendingAt !== null &&
          pushed.at >= book.state.pendingAt - 1000 && pushed.at <= now() + 1000 && now() - pushed.at < 6000) {
        events.terminal = pushed;
        events.wake?.();
      }
    } catch { /* 残缺帧仍是反证，不能提前查询。 */ }
  };
  const lost = () => { streamLost = true; };
  link.notify = notify;
  link.lost = lost;
  return { events, detach() {
    if (link.notify === notify) link.notify = undefined;
    if (link.lost === lost) link.lost = undefined;
  } };
}

async function resolvePendingOrder(
  runtime: Runtime,
  client: CrossExClient,
  opts?: {
    waitMs?: number;
    cancelBy?: number;
    refreshCancelBy?: (deadline: number, canWake: () => boolean) => Promise<number | null>;
    cancelNow?: boolean;
    repricing?: () => boolean;
    shouldStop?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
    pollSleep?: (ms: number) => Promise<void>;
    receipts?: MakerReceipts;
    events?: OrderEvents;
    onBeforeSettle?: (pendingTrades: Record<string, { tradeId?: string; orderId?: string; filled?: string; tradePrice?: string; at?: number }>, terminal: Order) => void;
  },
): Promise<Order> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const jobId = book.state.job?.id;
  const waitMs = opts?.waitMs ?? 0;
  const interruptibleSleep = opts?.sleep ?? runtime.pause;
  const pollSleep = opts?.pollSleep ?? runtime.pause;
  const events = opts?.events;
  const canExpedite = () => events?.live() && !book.evidence.pendingConflict &&
    !book.evidence.pendingIdentityConflict && !(client.readBackoff?.() ?? 0);
  const terminalSeen = () => events?.terminal?.text === watch.intent.text && events.terminal.id === watch.orderId;
  let consumed = false;
  const waitForTerminal = async (ms: number, sleep = pollSleep) => {
    if (!events || consumed || !canExpedite()) return sleep(ms);
    if (terminalSeen()) { consumed = true; return; }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        if (!terminalSeen() || !canExpedite()) return;
        consumed = true;
        resolve();
      };
      events.wake = wake;
      void sleep(ms).then(resolve, reject);
    }).finally(() => { events.wake = undefined; });
  };
  const tryCancel = async (orderId: string) => {
    if (!orderId || !runtime.cancelMaker || book.evidence.pendingId !== orderId || book.evidence.pendingIdentityConflict ||
        book.state.job?.id !== jobId || book.state.job?.pending?.text !== watch.intent.text || book.state.binding?.uid !== watch.uid) {
      return 'skip' as const;
    }
    try {
      await runtime.cancelMaker(watch.intent, orderId);
      if (opts?.receipts) opts.receipts.cancelled = orderId;
      return 'sent' as const;
    } catch (error) {
      if (opts?.receipts) opts.receipts.uncertain = true;
      if (error instanceof CancelReplyError && (error.reason === 'timeout' || error.reason === 'network') &&
          !book.evidence.pendingIdentityConflict) return 'transient' as const;
      if (error instanceof OrderEvidence || error instanceof ContractError || book.evidence.pendingIdentityConflict) {
        return 'fatal' as const;
      }
      return 'transient' as const;
    }
  };
  if (waitMs > 0) {
    const from = !opts?.cancelNow && (book.state.job?.hedgeCheck || runtime.link) ? book.state.pendingAt ?? now() : now();
    const hardDeadline = from + waitMs;
    let liveCancelBy = opts?.cancelBy ?? Infinity;
    const authorizedUntil = opts?.cancelNow ? Infinity : book.state.job?.validUntil ?? Infinity;
    const currentDeadline = () => Math.min(hardDeadline, liveCancelBy, authorizedUntil);
    let cancelAttempts = 0;
    let cancelNextAt = 0;
    let cancelDeadline = Infinity;
    // 查单与重撤共享首撤起算的三秒，慢响应和后续重撤均不能延长窗口。
    const cancel = async (id: string) => {
      const at = now();
      if (!cancelAttempts) cancelDeadline = Math.min(currentDeadline(), at) + 3000;
      cancelAttempts++;
      cancelNextAt = at + 1000;
      const status = await tryCancel(id);
      if (status === 'fatal') cancelAttempts = MAX_CANCEL_ATTEMPTS;
      return status;
    };
    let nextRefreshAt = 0;
    let resting: Order | undefined;
    let deferredOpen = false;
    const korea = book.state.job && koreaPair(resolvePair(book.state.job.plan));
    const streamed = korea || !!runtime.link;
    while (true) {
      let checkedRefresh = false;
      if (opts?.refreshCancelBy && liveCancelBy < hardDeadline && resting && !cancelAttempts &&
          !terminalSeen() && now() < currentDeadline() &&
          !book.evidence.pendingPositive && !book.evidence.pendingIdentityConflict && !book.evidence.pendingConflict &&
          !opts?.cancelNow && !runtime.stopping() && !opts?.shouldStop?.() && !book.state.job?.stopRequested &&
          book.state.job?.status === 'running' && canExpedite() && now() >= liveCancelBy - 2000 && now() >= nextRefreshAt) {
        nextRefreshAt = now() + 1000;
        checkedRefresh = true;
        const extended = await opts.refreshCancelBy(currentDeadline(), () => terminalSeen() && !!canExpedite());
        const maxUntil = book.state.job?.validUntil ?? Infinity;
        if (now() < currentDeadline() && extended !== null && extended > liveCancelBy) {
          liveCancelBy = Math.min(extended, hardDeadline, maxUntil);
        }
      }
      const deadline = currentDeadline();
      // 成交推送可能领先查询。仅按已绑定的原号撤余，仍等终态核账后才对冲。
      const known = book.evidence.pendingId;
      // A clean full fill needs a lookup before a redundant cancellation.
      // If the read is inconclusive the normal stopNow path still cancels.
      const full = terminalSeen() && events?.terminal?.status === 'FILLED' && canExpedite();
      if (streamed && known && !book.evidence.pendingIdentityConflict && !cancelAttempts &&
          (now() >= deadline || (!full && (book.evidence.pendingPositive ||
            (resting?.id === known && opts?.shouldStop?.() && (checkedRefresh || canExpedite())))))) {
        await cancel(known);
      }
      if (cancelAttempts) {
        const limited = client.readBackoff?.() ?? 0;
        if (now() + limited >= cancelDeadline) break;
        if (limited > 0) {
          // 私有推送不能提前解除限频。等待后再次核实截止和最新退避。
          await pollSleep(limited);
          continue;
        }
      }
      let order: Order | null = null;
      let lookupFailed = false, staleCopy = false;
      // A lookup starting after the frame already covers it, even if the
      // original wake was suppressed by rate limiting or another interruption.
      if (terminalSeen()) consumed = true;
      try {
        try {
          order = await client.lookup(watch.intent, watch.orderId, watch);
        } catch (error) {
          if (error instanceof OrderEvidence) {
            if (!error.unrelated) watch.record([{}]);
            throw error;
          }
          if (error instanceof ContractError) throw error;
          lookupFailed = true;
        }
        if (!order && opts?.receipts) opts.receipts.uncertain = true;
        if (order) {
          rememberEvidence(watch, [order]);
          if (order.terminal) {
            const terminal = order;
            await runtime.reads.settle(watch.intent.text, () => {
              validateReport(book, terminal);
              opts?.onBeforeSettle?.(book.evidence.pendingTrades, terminal);
              // A recovered maker has lost the in-memory reason for its cancellation.
              const repricing = opts?.repricing?.() ?? Boolean(opts?.cancelNow);
              book.update(s => applyGenericTerminal(s, terminal, now(), repricing, opts?.receipts), undefined, terminal);
            });
            return terminal;
          }
          const latest = events?.terminal;
          // Discard only a copy of the original live order superseded by a
          // matching cancellation. Neither report settles the pending order.
          if (latest && terminalSeen() && canExpedite() && confirmedMakerCancel(latest, opts?.receipts) &&
              cleanMakerReport(order) && resting && sameRestingZero(resting, order) &&
              latest.filled === '0' && latest.at > order.at && now() - latest.at < 6000 &&
              book.state.pendingAt !== null && order.at >= book.state.pendingAt - 1000 &&
              !book.evidence.pendingOrderRegressed) {
            validateReport(book, latest);
            staleCopy = true;
          } else {
            const verdict = validateReport(book, order, 'pending', {
              cancelLaggingOpen: streamed || Boolean(book.state.job && splitOpenPlan(book.state.job.plan) && isMakerMode(book.state.job.plan.mode)),
              deferOlderOpen: !deferredOpen && !!canExpedite() && isMakerTif(watch.intent.tif) && cleanMakerReport(order)
                && book.state.pendingAt !== null && order.at >= book.state.pendingAt - 1000 && order.at <= now() + 1000,
            });
            if (verdict === 'reread') {
              deferredOpen = true;
              order = null;
              book.update(s => logCheck(s.job!, now(), '挂单查询时间落后于已见证据', '丢弃旧活单，按原号再查'));
            } else resting = { ...order };
          }
        }
      } catch (error) {
        // The fill may have arrived while lookup or settlement was pending.
        // Recheck the current binding and original order before protecting it.
        const report = events?.terminal;
        if (!cancelAttempts && report?.status === 'FILLED' && terminalSeen() && (!known || known === report.id) &&
            book.state.job?.id === jobId && book.state.job?.pending?.text === watch.intent.text &&
            book.state.binding?.uid === watch.uid) await tryCancel(report.id);
        throw error;
      }
      const partial = Boolean(streamed && book.evidence.pendingPositive);
      const stopNow = partial || Boolean(opts?.cancelNow)
        || runtime.stopping()
        || Boolean(opts?.shouldStop?.())
        || Boolean(book.state.job?.stopRequested)
        || book.state.job?.status !== 'running'
        || now() >= deadline;
      const knownId = order?.id ?? book.evidence.pendingId;
      if (stopNow && !staleCopy && knownId && cancelAttempts < MAX_CANCEL_ATTEMPTS && now() >= cancelNextAt &&
          (!cancelAttempts || (!(client.readBackoff?.() ?? 0) && now() < cancelDeadline)) &&
          book.evidence.pendingId === knownId && !book.evidence.pendingIdentityConflict) {
        const cancelRes = await cancel(knownId);
        if (cancelRes === 'sent' && cancelAttempts === 1 && order && now() < Math.min(deadline, cancelDeadline) &&
            (canExpedite() || (opts?.cancelNow && !runtime.stopping() && !book.state.job?.stopRequested &&
              !(client.readBackoff?.() ?? 0)))) {
          // One immediate REST confirmation after cancelling a verified live
          // order. A stale reply then falls back to the normal bounded waits.
          continue;
        }
      }
      const stopAt = Math.min(deadline + 3000, cancelDeadline);
      if (now() >= stopAt) {
        // 超时前若已知挂单号且尚未尝试撤单，必补一次撤单避免留裸挂单
        const finalId = book.evidence.pendingId;
        if (finalId && cancelAttempts === 0 && !book.evidence.pendingIdentityConflict) {
          cancelAttempts++;
          await tryCancel(finalId);
        }
        break;
      }
      const backoff = lookupFailed || !cancelAttempts ? 500 : 250;
      const waitStepMs = Math.min(backoff, Math.max(0, (streamed && !stopNow ? deadline : stopAt) - now()));
      // Stop, network failure and ordinary book noise must not spin the poller (#88).
      if (lookupFailed) await pollSleep(waitStepMs);
      else await waitForTerminal(waitStepMs, stopNow ? pollSleep : interruptibleSleep);
    }
    throw conflict('委托结果未确认，请按原编号核对，未重发');
  }
  let lookupFailed = false;
  let finalPollAt = 0;
  for (let i = 0; i < 3; i++) {
    if (i === 1) {
      finalPollAt = now() + 750;
      if (lookupFailed) await pollSleep(250);
      else await waitForTerminal(250);
    }
    // An early second lookup must not also bring the last fallback forward.
    if (i === 2) await pollSleep(consumed ? Math.max(500, Math.min(750, finalPollAt - now())) : 500);
    let order: Order | null = null;
    try {
      order = await client.lookup(watch.intent, watch.orderId, watch);
    } catch (error) {
      if (error instanceof OrderEvidence) {
        if (!error.unrelated) watch.record([{}]);
        throw error;
      }
      if (error instanceof ContractError) throw error;
      lookupFailed = true;
      continue;
    }
    if (!order) continue;
    rememberEvidence(watch, [order]);
    if (order.terminal) {
      await runtime.reads.settle(watch.intent.text, () => {
        const s = book.state, repair = s.job?.genericRepair;
        if (repair && isGenericChildOrder(order.text) &&
            (!isGenericChildOrder(order.text, repair.batch) || book.hasBatchHedgeId(repair.batch, order) ||
              (confirmedRouterFailure(order) && (s.pendingRouterOutcome !== 'busy' || s.pendingAt === null ||
                order.at < s.pendingAt - 1000 || order.at > now() + 1000 || s.pendingIdentityConflict ||
                s.pendingOrderRegressed || s.pendingPositive)))) {
          watch.record([{ conflict: true }]);
        }
        validateReport(book, order);
        opts?.onBeforeSettle?.(book.evidence.pendingTrades, order);
        const ref = book.state.hedgeReference;
        const execution = ref?.text === order.text && isGenericHedgeText(order.text)
          ? { ...order, hedgeReferencePx: ref.px } : order;
        book.update(s => applyGenericTerminal(s, order, now()), undefined, execution);
      });
      return order;
    }
    validateReport(book, order, 'pending', { cancelLaggingOpen: terminalSeen() });
  }
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

async function submitAndWait(
  runtime: Runtime,
  intent: Intent,
  guard: () => void,
  opts?: { waitMs?: number; cancelBy?: number; refreshCancelBy?: (deadline: number, canWake: () => boolean) => Promise<number | null>; shouldStop?: () => boolean; sleep?: (ms: number) => Promise<void>;
    firstCheck?: Job['hedgeCheck']; receipts?: MakerReceipts; events?: OrderEvents; start?: GenericRepair; secondTarget?: string;
    reduction?: boolean; repricing?: () => boolean; hedgeQuote?: Quote;
    onBeforeSettle?: (pendingTrades: Record<string, { tradeId?: string; orderId?: string; filled?: string; tradePrice?: string; at?: number }>, terminal: Order) => void },
): Promise<Order> {
  const { book, now, client } = runtime;
  // P2-28: 先校验连接与构造客户端再落盘 pending，避免凭据/锁失效造成确定未发单被误留 pending。
  const readApi = client();
  const guarded = () => {
    const cur = book.state.job;
    if (!cur || cur.pending?.text !== intent.text) throw conflict('委托状态已变化，拒绝发单');
    if ((cur.plan.exit || cur.conditionalExit) && !intent.reduceOnly) throw conflict('条件退出仅允许只减委托');
    guard();
  };
  const placeApi = client(guarded);
  guard();
  const shrinking = intent.text.startsWith('cx-i-') && book.state.job?.genericRepair?.shrinkNext;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    s.job!.updatedAt = now();
    Object.assign(s, emptyEvidence());
    s.pendingAt = now();
    if (opts?.hedgeQuote) s.hedgeReference = hedgeReference(intent, opts.hedgeQuote, s.pendingAt);
    if (opts?.start) {
      s.job!.genericRepair = opts.start;
      // 新挂单与前一批可能同量、主腿进度也可能不变。只清本批补差计数。
      const auto = s.job!.autoResume;
      if (auto?.generic && isMakerTif(intent.tif)) {
        auto.tries = 0;
        delete auto.residual;
        delete auto.residualAt;
      }
    } else if (isGenericFirstText(intent.text)) delete s.job!.genericRepair;
    if (s.job!.genericRepair) {
      s.job!.genericRepair.pendingChecks = 0;
      delete s.job!.genericRepair.shrinkNext;
      if (opts?.secondTarget) s.job!.genericRepair.target = opts.secondTarget;
      if (opts?.reduction) {
        s.job!.genericRepair.reductions++;
        s.job!.genericRepair.pendingReduction = intent.text;
      }
    }
    if (opts?.firstCheck) s.job!.hedgeCheck = { ...opts.firstCheck, firstAt: s.pendingAt };
  });
  const watch = watchEvidence(book)!;
  try {
    const link = runtime.link;
    const ws = link && link.job === book.state.job?.id && link.binding === book.state.bindingVersion && link.ws.alive
      && link.ws.uid === book.state.binding?.uid && !book.state.job?.plan.dividendMandate &&
      (isMakerTif(intent.tif) || intent.tif === 'IOC') ? link.ws : undefined;
    // 私有下单回执可能先于订阅帧报告满成。仅本次完整回执可让首次查单排在撤余前。
    const events = opts?.events;
    if (ws && events && isMakerTif(intent.tif) && isGenericFirstText(intent.text)) {
      watch.observeFilledAck = report => {
        if (!events.terminal && events.live() && !opts.shouldStop?.() && !book.evidence.pendingOrderRegressed &&
            book.state.pendingAt !== null && report.at >= book.state.pendingAt - 1000 &&
            report.at <= now() + 1000 && now() - report.at < 6000) events.terminal = report;
      };
    }
    const orderId = await placeApi.place(intent, watch, ws, book.state.job?.plan.dividendMandate?.nativeA);
    watch.record([{ orderId }]);
    if (opts?.receipts) {
      opts.receipts.accepted = orderId;
      opts.receipts.acceptedAt = now();
    }
  } catch (error) {
    if (error instanceof OrderRejected) {
      await runtime.reads.settle(intent.text, () => {
        if (book.evidence.orderEvidence || book.evidence.pendingId || book.evidence.pendingPositive ||
            hasUnboundPendingCandidate(book.evidence, book.state.pendingAt) ||
            book.evidence.pendingIdentityConflict || book.evidence.pendingConflict) {
          if (!book.evidence.pendingConflict) watch.record([{ conflict: true }]);
          throw conflict('委托拒绝与已见证据不符，保留原号');
        }
        book.update(s => {
          s.job!.pending = null;
          if (opts?.firstCheck) delete s.job!.hedgeCheck;
          if (opts?.start) delete s.job!.genericRepair;
          const repair = s.job!.genericRepair;
          if (repair?.first && isGenericChildOrder(intent.text, repair.batch)) {
            const veto = s.hedgeVeto ??= { batch: repair.batch };
            (veto.refused ??= []).push(intent.text);
            if (repair.pendingReduction === intent.text) {
              delete repair.pendingReduction;
              repair.reductions = Math.max(0, repair.reductions - 1);
              repair.reductionRefusals = (repair.reductionRefusals ?? 0) + 1;
            }
          }
          if (shrinking) {
            // No verified new exchange order exists to derive another size.
            // Never silently re-expand to the original amount on the next tick.
            const j = s.job!;
            delete j.autoResume;
            j.status = 'review';
            j.nextAt = null;
            j.message = '缩量补差未获受理，已停止自动恢复，请核对原单及持仓';
          }
          pauseLighterLimit(s.job!, error.code);
          Object.assign(s, emptyEvidence());
          s.pendingAt = null;
          s.job!.updatedAt = now();
        });
      });
      throw error;
    }
    // 结果未知：绝不重发，按原号有界核对
    if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
    return await resolvePendingOrder(runtime, readApi, opts);
  }
  return await resolvePendingOrder(runtime, readApi, opts);
}

// 首轮和恢复共用同一收尾检查。核仓期间出现新的读取或反证时不能清掉原批索引。
function hedgeCloseFence(book: Book, wasGranted?: boolean) {
  const { job, bindingVersion } = book.state, revision = book.revision;
  if (!job?.genericRepair?.first) return;
  const batch = job.genericRepair.batch;
  const check = () => {
    const s = book.state;
    if (book.blocked || book.revision !== revision || hasPrivateRead(book) ||
        s.bindingVersion !== bindingVersion || s.job?.id !== job.id || s.job.genericRepair?.batch !== batch ||
        (wasGranted && !s.job.autoResume?.generic)) {
      throw conflict('自动修复期间账本已变化');
    }
  };
  return { jobId: job.id, check };
}

/** 通用双腿批次执行（支持双 FOK 及普通 Maker/RPI + IOC）。 */
export async function executePairBatch(runtime: Runtime): Promise<{ retryAfterMs?: number }> {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  if (job.pending || job.ioc) {
    book.update(s => {
      s.inBatch = true;
      s.job!.status = 'review';
      s.job!.message = '存在未决委托，请先核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  }
  const jobId = job.id;
  const entryFence = runtime.killFence?.() ?? 0;
  const preempted = () => (runtime.killFence?.() ?? 0) !== entryFence;
  let stopSignal = false;
  let wakeWait: (() => void) | undefined;
  const wakePending = () => {
    const fn = wakeWait;
    wakeWait = undefined;
    fn?.();
  };
  const sleepInterruptible = (ms: number) => {
    if (ms <= 0 || stopSignal || preempted() || runtime.stopping()) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (wakeWait === done) wakeWait = undefined;
        resolve();
      };
      wakeWait = done;
      void runtime.pause(ms).then(done, done);
    });
  };
  const prevStopMaker = runtime.stopMaker;
  const myStopMaker = () => {
    stopSignal = true;
    wakePending();
    prevStopMaker?.();
  };
  runtime.stopMaker = myStopMaker;

  const wantStopped = () => runtime.stopping() || preempted() || Boolean(book.state.job?.stopRequested);
  const notRunning = () => wantStopped() || stopSignal || book.state.job?.id !== jobId || book.state.job?.status !== 'running';

  let releaseQuota: (() => void) | void = undefined;
  let firstLegFilled = false;
  const pair = resolvePair(job.plan);
  const { legA, legB } = pair;
  const opening = job.plan.action === 'open';
  const closing = !opening;
  const legacyPair = isLegacyKoruPair(pair);
  const waitForMarket = (reason: string, settled = false) => splitOpenPlan(job.plan) && !notRunning() &&
    waitForOpen(runtime, job, entryFence, reason, settled);
  const korea = koreaPair(pair);
  let detach: (() => void) | undefined;
  const conditional = !!(job.plan.exit || job.conditionalExit);
  const checkWindow = (account?: Account) => conditional
    ? requireExitWindow(book.state, now(), account) : requireJobWindow(book.state.job!, now());
  const waitForExit = (message: string, fundingCheckAt?: number) => {
    if (notRunning()) return;
    book.update(s => {
      const current = s.job!, at = now();
      current.message = message;
      current.updatedAt = at;
      current.nextAt = Math.min(current.validUntil, at + Math.max(5000, current.plan.intervalSec * 1000));
      if (fundingCheckAt) current.conditionalExit!.fundingCheckAt = fundingCheckAt;
    });
  };
  const recoveryHint = legacyPair ? '请核对并使用一键平衡' : '请核对持仓并改用调仓对齐或手动平仓';

  try {
    try {
      requireTradingPair(pair);
      checkWindow();
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = executionReason(error, '本次确认已满 24 小时，已暂停');
        finishOpenCheck(s.job!, '中止，' + s.job!.message);
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    let initialLink: Runtime['link'];
    let initialVersion: number | undefined;
    const prePushes: Array<{ channel: string; data: Record<string, unknown>; at: number }> = [];
    let preLost = false;
    let preOverflow = false;
    let preFlushed = false;
    let api: CrossExClient;
    let freshMarket: Awaited<ReturnType<NonNullable<typeof market.readPair>>>;
    let account: Account;
    // Both initial orders use reduceOnly: closing. Keep full data for conditional and special plans.
    const execution = conditional ? undefined : executionRead(job.plan, closing);
    const readPairMarket = () => market.readPair ? market.readPair(pair, true,
      !!job.plan.exit?.negativePeriods && !job.conditionalExit?.trigger && !firstLegFilled, execution) : market.read(job.plan.short, true);
    try {
      if (!job.plan.dividendMandate && isMakerMode(job.plan.mode)) {
        await runtime.prepareMaker?.();
        initialLink = runtime.link;
        initialVersion = initialLink?.version;
        // Buffer private WS pushes during readBatchInputs so harmless routine
        // position/asset ticks do not bump link.version and false-pause the batch.
        if (initialLink && !initialLink.notify) {
          const capturedLink = initialLink;
          capturedLink.notify = (channel, data, at) => {
            if (prePushes.length >= 64) { preOverflow = true; return; }
            prePushes.push({ channel, data, at });
          };
          capturedLink.lost = () => { preLost = true; };
          detach = () => {
            if (!preFlushed && (preOverflow || prePushes.length > 0)) capturedLink.version++;
            if (capturedLink.notify) capturedLink.notify = undefined;
            if (capturedLink.lost) capturedLink.lost = undefined;
          };
        }
      }
      api = client();
      [freshMarket, account] = await readBatchInputs(job, readPairMarket(), api.account(undefined, openReadCheck(runtime)), book.state);
    } catch (error) {
      if (conditional && !job.conditionalExit?.trigger && error instanceof ReadFailure && error.transient) {
        waitForExit('等待条件退出 · 账户或行情暂不可用');
        return {};
      }
      if (error instanceof ReadFailure && error.transient && waitForMarket(executionReason(error, '账户或行情读取暂时失败'))) return {};
      if (book.state.job?.id === jobId) {
        book.update(s => {
          s.inBatch = false;
          s.job!.status = wantStopped() ? 'stopped' : 'paused';
          s.job!.message = executionReason(error, '账户或盘口读取失败，已暂停');
          finishOpenCheck(s.job!, '中止，' + s.job!.message);
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
      }
      return {};
    }

    if (book.state.job?.id !== jobId) return {};
    if (wantStopped()) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = 'stopped';
        s.job!.message = '任务已停止或被急停抢占，未发单';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }
    if (book.state.job.status !== 'running' || stopSignal) {
      book.update(s => {
        s.inBatch = false;
        if (s.job!.status === 'running') s.job!.status = 'paused';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    try {
      checkWindow(account);
      requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
      if (job.plan.dividendMandate) {
        if (!runtime.checkDividend || (opening && !new D(job.done).isZero())) throw conflict('除息授权不可用或已执行');
        runtime.checkDividend(job.plan, freshMarket, account);
      }
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = executionReason(error, '账户或持仓条件未满足，已暂停');
        finishOpenCheck(s.job!, '中止，' + s.job!.message);
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    if (job.openRetry?.checkAt !== undefined) book.update(s => finishOpenCheck(s.job!, '通过，账户和持仓已核实，继续试算'));
    const ownedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    const plan = job.exitTriggered && closing ? { ...job.plan, korea: { maxNakedUsd: job.plan.korea?.maxNakedUsd } } : job.plan;
    let pricing = computePairPricing(freshMarket, plan, account, ownedMap, now(), job.done);
    try {
      checkWindow(account);
      const checkExitBooks = () => {
        if ([freshMarket.gate, freshMarket.short].some((q, i) => {
          const leg = i ? legB : legA;
          return q.symbol !== leg.symbol || q.venue !== leg.venue || q.halted;
        })) throw conflict('条件退出行情与所选合约不符');
      };
      if (conditional) checkExitBooks();
      if (conditional && !job.conditionalExit?.trigger) {
        if (onlyMarketIssues(pricing) && !pricing.waitForSpread) {
          waitForExit('等待条件退出 · ' + pricing.errors[0]);
          return {};
        }
        if (!pricing.errors.length || pricing.waitForSpread) {
          if (!runtime.portfolioScope || !job.plan.exit || !job.conditionalExit) throw conflict('条件退出授权缺失');
          const revision = book.revision;
          const check = () => {
            if (book.revision !== revision || notRunning() || book.blocked || now() >= pricing.expiresAt ||
                market.isBookCurrent?.(freshMarket.gate) === false || market.isBookCurrent?.(freshMarket.short) === false) {
              throw conflict('条件退出核对期间账户或盘口已变化');
            }
          };
          const decision = await evaluateExit(book, runtime.portfolioScope, account, freshMarket, pricing, api, now, check);
          if (notRunning() || book.revision !== revision) return {};
          checkWindow(account);
          if (!decision.reason || now() >= pricing.expiresAt) {
            waitForExit(decision.message ?? '条件退出核对时盘口已过期，等待新报价', decision.fundingCheckAt);
            return {};
          }
          if (decision.history) {
            // Funding pagination may outlive the private position snapshot. Rebind the
            // trigger and the first order to the same post-read positions and books.
            try {
              [freshMarket, account] = await readBatchInputs(job, readPairMarket(), api.account(undefined, openReadCheck(runtime)), book.state);
            } catch (err) {
              if (notRunning() || book.revision !== revision) return {};
              throw err;
            }
            if (notRunning() || book.revision !== revision) return {};
            checkWindow(account);
            requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
            requireExitOwnership(book, runtime.portfolioScope, pair, account);
            checkExitBooks();
            pricing = computePairPricing(freshMarket, plan, account, ownedMap, now(), job.done);
            if ((pricing.errors.length && !pricing.waitForSpread) || now() >= pricing.expiresAt ||
                !negativeFunding(decision.history, freshMarket, account, pair, job.plan.exit.negativePeriods!, now())) {
              waitForExit('查账后的资金费、账户或盘口待核', decision.fundingCheckAt);
              return {};
            }
          }
          check();
          const at = now(), reason = decision.reason;
          book.update(s => {
            const current = s.job!, grant = current.conditionalExit!;
            grant.trigger = { at, reason };
            current.validUntil = Math.min(grant.until, at + EXIT_DAY);
            current.updatedAt = at;
            current.message = '条件退出已触发 · ' + reason;
          });
        }
      }
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = error instanceof Error ? error.message : '本次确认已满 24 小时，已暂停';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    if (pricing.waitForSpread) {
      book.update(s => {
        s.inBatch = false;
        if (wantStopped()) {
          s.job!.status = 'stopped';
          s.job!.nextAt = null;
        } else if (s.job!.status === 'paused' || stopSignal) {
          s.job!.status = 'paused';
          s.job!.nextAt = null;
        } else {
          s.job!.message = pricing.errors[0] ?? '当前价差未达目标，等待下一轮复查';
          s.job!.nextAt = now() + job.plan.intervalSec * 1000;
        }
        s.job!.updatedAt = now();
      });
      return book.state.job?.status === 'running' ? { retryAfterMs: job.plan.intervalSec * 1000 } : {};
    }
    const makerMode = isMakerMode(job.plan.mode);
    const makerLeg = resolveMakerLeg(job.plan);
    const marketHedge = usesGenericMarketHedge(plan);
    const readyFirstLimit = makerLeg === 'A' ? pricing.gateLimit : pricing.shortLimit;
    const readySecondQuote = marketHedge
      ? pricing.shortEstimate
      : (makerLeg === 'A' ? pricing.shortLimit : pricing.gateLimit);
    if (pricing.errors.length || !readyFirstLimit || !readySecondQuote) {
      const risk = splitOpenPlan(plan) && onlyMarketIssues(pricing)
        ? (legacyPair
          ? koruWaitRisk(freshMarket, plan, account, job.done, job.startOwned)
          : pairWaitRisk(freshMarket, plan, account, ownedMap, job.done))
        : undefined;
      if (!risk && onlyMarketIssues(pricing) && waitForMarket(pricing.errors[0])) return {};
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = risk ?? pricing.errors[0] ?? '报价或账户条件未满足，已暂停';
        const tail = pricing.tailMinimum, current = s.job!;
        if (tail && current.status === 'paused' && current.autoResume && canAutoResume(current.plan) &&
            current.done === job.done && !current.pending && !current.ioc && !current.pendingHedge &&
            !current.genericRepair && !current.hedgeCheck && !s.rebalance?.pending && isPairCleanlyMatched(s, pair)) {
          delete current.autoResume;
          current.message = `两腿已配平，已完成 ${current.done}/${plan.qty}，${tail.leg} 腿剩余 ${tail.qty} 低于当前最小量 ${tail.minimum}，已暂停自动续跑`;
        }
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    if (notRunning()) {
      if (book.state.job?.id === jobId) {
        book.update(s => {
          s.inBatch = false;
          s.job!.status = wantStopped() ? 'stopped' : 'paused';
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
      }
      return {};
    }

    // L205 配额检查与预留（仅开仓）
    if (opening && runtime.checkL205BeforeOpen) {
      try {
        runtime.priceRisk?.(pricing, freshMarket, account);
        const fxAStr = fxRateForCoin(quoteCoinOf(legA.symbol), account.assetPrices);
        const fxBStr = fxRateForCoin(quoteCoinOf(legB.symbol), account.assetPrices);
        const totalEstUsd = estimatePairBatchUsd(pair, pricing.next, freshMarket.gate.mark, freshMarket.short.mark, fxAStr, fxBStr);
        if (totalEstUsd === null) throw conflict('L205 配额预留名义金额须为正有限数');
        releaseQuota = runtime.checkL205BeforeOpen(job.plan, totalEstUsd, true);
      } catch (error) {
        book.update(s => {
          s.inBatch = false;
          s.job!.status = wantStopped() ? 'stopped' : 'paused';
          s.job!.message = error instanceof Error ? error.message : 'L205 配额或隔离检查未通过，已暂停';
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
        return {};
      }
    }

    const batchId = randomUUID();
    const { makerSpec: firstLeg, hedgeSpec: secondLeg } = resolveRoleSpecs(pair, makerLeg);
    const firstQty = makerLeg === 'A' ? pricing.next : pricing.nextB!;
    const plannedFirst = new D(firstQty);
    const plannedSecond = new D(makerLeg === 'A' ? pricing.nextB! : pricing.next);
    const preOwnedMap = { ...ownedMap };
    const preOwnedFirst = new D(preOwnedMap[firstLeg.symbol] ?? '0').abs();
    const preOwnedSecond = new D(preOwnedMap[secondLeg.symbol] ?? '0').abs();
    const firstLimit = readyFirstLimit;
    const firstSide = opening ? openOrderSide(firstLeg.side) : closeOrderSide(firstLeg.side);
    const secondSide = opening ? openOrderSide(secondLeg.side) : closeOrderSide(secondLeg.side);
    const firstLabel = formatLegShort(firstLeg);
    const secondLabel = formatLegShort(secondLeg);
    const intentFirst: Intent = {
      venue: firstLeg.venue,
      symbol: firstLeg.symbol,
      side: firstSide,
      qty: firstQty,
      price: firstLimit,
      reduceOnly: closing,
      orderType: 'LIMIT',
      tif: makerMode ? MAKER_MODES[job.plan.mode as 'maker' | 'rpi'].tif : 'FOK',
      text: makerMode ? `cx-${job.plan.mode === 'rpi' ? 'r' : 'm'}-${batchId}` : `cx-f-${batchId}`,
    };

    let reprice = false, streamLost = preLost;
    let currentAccount = account;
    let currentMarket = freshMarket;
    let currentPricing = pricing;
    let liveCancelBy = opening && (korea ? plan.korea : (makerMode && !plan.dividendMandate ? runtime.link : undefined))
      ? pricing.expiresAt : Infinity;
    // 任一腿交易规则授权被撤销就沿原号撤查。盘口流可能已经撤盘，不能只依赖下一帧。
    const ruleRevoked = () => makerMode && [currentMarket.gate, currentMarket.short].some(q =>
      (q.venue === 'ASTER' || (q.venue === 'HYPERLIQUID' && q.rule?.hlMaxNotional)) && market.isBookCurrent?.(q) === false);
    const link = makerMode && !plan.dividendMandate ? runtime.link : undefined;
    preFlushed = true;
    if (link && (preOverflow || prePushes.length > 0)) {
      const uid = book.state.binding?.uid;
      const pushNow = now();
      const preDirty = preOverflow || prePushes.some(({ channel, data }) => {
        if (channel === 'position') {
          return !isHarmlessGenericPositionPush(data, currentAccount, pair, ownedMap, uid, pushNow);
        }
        if (channel === 'asset') {
          return opening
            ? !isHarmlessGenericAssetPush(data, currentAccount, pair, currentPricing.requiredMargin, uid)
            : !isHarmlessGenericCloseAssetPush(data, currentAccount, pair, uid);
        }
        if (channel === 'order') {
          return !isHarmlessSettledOrderEcho(data, job, uid, pushNow);
        }
        return true;
      });
      if (preDirty) link.version++;
    }
    const observing = () => !streamLost && !!link && link === runtime.link && link.ws.alive &&
      link.job === jobId && link.binding === book.state.bindingVersion && link.ws.uid === book.state.binding?.uid &&
      link.version === initialVersion;
    const live = () => !notRunning() && observing();
    const events: OrderEvents | undefined = link ? { live } : undefined;
    const positionHint: PositionHint | undefined = link && !korea ? {
      live: () => live() && !book.blocked && !book.state.job?.pending && !book.state.job?.ioc &&
        !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict,
    } : undefined;
    let accountChanges = 0;
    let foreignAccountChanges = 0;
    let hedgeGuardCtx: HedgeGuardContext | null = null;
    if (link) {
      link.prices.track(market, job.plan, freshMarket);
      link.notify = (channel, data) => {
        if (book.state.job?.id !== jobId || book.state.bindingVersion !== link.binding) return;
        const activePending = book.state.job.pending;
        // 仅提示重读。照常记录账户变化，并在核仓后做原有的临发复核。
        if (channel === 'position' && positionHint && !positionHint.ready && positionHint.live() &&
            hedgeGuardCtx && !hedgeGuardCtx.account && data.symbol === firstLeg.symbol && !(api.readBackoff?.() ?? 0) &&
            typeof data.update_time === 'string' && Number(data.update_time) >= hedgeGuardCtx.firstOrder.at &&
            isHarmlessGenericPositionPush(data, currentAccount, pair, hedgeGuardCtx.ownedMap, book.state.binding?.uid, now())) {
          positionHint.ready = true;
          positionHint.wake?.();
        }
        if (activePending?.text !== intentFirst.text) {
          const refsPending = !!activePending && (
            !isGenericHedgeText(activePending.text) ||
            data.text === activePending.text ||
            data.client_order_id === activePending.text ||
            (book.evidence.pendingId != null && data.order_id === book.evidence.pendingId)
          );
          if (refsPending) {
            accountChanges++;
          } else {
            const kind = classifyPostFirstPush(
              channel, data, currentAccount, pair, book.state.binding?.uid, closing,
              currentPricing.requiredMargin, now(), hedgeGuardCtx, book.state.job,
            );
            if (kind === 'critical') accountChanges++;
            else if (kind === 'foreign') foreignAccountChanges++;
          }
        }
        if (!book.state.job.pending) return;
        const pending = book.state.job.pending;
        if (channel === 'position' || channel === 'asset') {
          if (pending.text === intentFirst.text) {
            const uid = book.state.binding?.uid;
            const harmless = channel === 'position'
              ? isHarmlessGenericPositionPush(data, currentAccount, pair, ownedMap, uid, now())
              : opening
                ? isHarmlessGenericAssetPush(data, currentAccount, pair, currentPricing.requiredMargin, uid)
                : isHarmlessGenericCloseAssetPush(data, currentAccount, pair, uid);
            if (!harmless) {
              reprice = true;
              wakePending();
            }
          }
          return;
        }
        if (channel !== 'usertrades' && channel !== 'order') return;
        if (data.text !== pending.text && (!book.evidence.pendingId || data.order_id !== book.evidence.pendingId)) {
          reprice = true;
          wakePending();
        }
        try { capturePush(book, data, channel === 'usertrades'); }
        catch { streamLost = true; }
        if (events && channel === 'order' && data.order_id === book.evidence.pendingId &&
            events.terminal?.text !== pending.text && live() && !book.evidence.pendingConflict) {
          try {
            const order = pushedOrder(data, watchEvidence(book)!);
            if (order.terminal && cleanMakerReport(order) && book.state.pendingAt !== null &&
                order.at >= book.state.pendingAt - 1000 && order.at <= now() + 1000 && now() - order.at < 6000) {
              events.terminal = order;
              events.wake?.();
            }
          } catch { /* Incomplete frames still count as evidence, never as fast confirmation. */ }
        }
        if (book.evidence.pendingPositive || book.evidence.pendingConflict || streamLost) wakePending();
      };
      link.lost = () => { streamLost = true; accountChanges++; wakePending(); };
      const unsubscribe = link.prices.onUpdate(event => {
        if (event === 'disconnect') { streamLost = true; wakePending(); return; }
        if ((event !== firstLeg.venue && (korea || event !== secondLeg.venue)) ||
            book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive) return;
        if (ruleRevoked()) { wakePending(); return; }
        const snap = link.prices.snapshot(job.plan);
        if (!snap) return;
        if (!korea) {
          // The quote may be clamped by the opposite leg's spread target.
          // Recompute that bound instead of blindly chasing the raw top.
          const current = computePairPricing(snap, plan, currentAccount, ownedMap, now(), job.done);
          const limit = makerLeg === 'A' ? current.gateLimit : current.shortLimit;
          if (current.errors.length || current.waitForSpread || !limit || !new D(limit).eq(firstLimit)) {
            reprice = true;
            wakePending();
          }
          return;
        }
        const quote = makerLeg === 'A' ? snap.gate : snap.short;
        const top = firstSide === 'BUY' ? quote.bid : quote.ask;
        if (top && !new D(top).eq(firstLimit)) { reprice = true; wakePending(); }
      });
      detach = () => { unsubscribe(); link.notify = undefined; link.lost = undefined; };
    }
    const refreshCancelBy = opening && !korea && link && market.protectionPair && !plan.dividendMandate
      ? async (deadline: number, canWake: () => boolean): Promise<number | null> => {
        if (!live() || reprice || notRunning() || ruleRevoked() ||
            book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive ||
            book.evidence.pendingConflict || book.evidence.pendingIdentityConflict || (api.readBackoff?.() ?? 0) > 0) {
          return null;
        }
        let ok: boolean;
        let nextAcc: Account;
        // 在启动两个读取前先安装唤醒。推送、停发或旧截止先到时，立刻按原号
        // 撤查。读取本身仍受原 HTTP 超时约束，晚到的结果不得改动共享快照。
        let active = true;
        const refreshActive = () => active && now() < deadline && live() && !reprice &&
          book.state.job?.pending?.text === intentFirst.text && !book.evidence.pendingPositive &&
          !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict;
        let interrupt!: () => void;
        const interrupted = new Promise<null>(resolve => {
          interrupt = () => { active = false; resolve(null); };
        });
        // 仅终态提示要再查一次限频。正成交、风险和停止仍直接中断保活。
        const wakeTerminal = () => { if (canWake()) interrupt(); };
        wakeWait = interrupt;
        if (events) events.wake = wakeTerminal;
        const timer = setTimeout(interrupt, Math.max(0, deadline - now()));
        try {
          const refreshed = await Promise.race([
            interrupted,
            Promise.all([
              link.prices.refreshProtection(market, plan, refreshActive),
              api.account(undefined, openReadCheck(runtime), { refreshActive }),
            ]),
          ]);
          if (!refreshed || !refreshActive()) return null;
          [ok, nextAcc] = refreshed;
        } catch (error) {
          if (error instanceof InvalidOpenProtection || error instanceof AccountDataError || error instanceof ContractError) {
            reprice = true;
            wakePending();
          }
          return null;
        } finally {
          active = false;
          clearTimeout(timer);
          if (wakeWait === interrupt) wakeWait = undefined;
          if (events?.wake === wakeTerminal) events.wake = undefined;
        }
        if (!ok || !live() || reprice || notRunning() || ruleRevoked() ||
            book.state.job?.pending?.text !== intentFirst.text || book.evidence.pendingPositive ||
            book.evidence.pendingConflict || book.evidence.pendingIdentityConflict || (api.readBackoff?.() ?? 0) > 0) {
          return null;
        }
        const t = now();
        if (nextAcc.uid !== book.state.binding?.uid || nextAcc.openBlocked ||
            !Number.isSafeInteger(nextAcc.at) || t - nextAcc.at < 0 || t - nextAcc.at >= 6000) {
          reprice = true;
          wakePending();
          return null;
        }
        if (!completeOpenOrderList(nextAcc.openOrders)) {
          reprice = true;
          wakePending();
          return null;
        }
        // 挂单已离场（成交或撤单）时不延长有效期也不抢发多余撤单，直接交给紧随其后的 lookup 读取终态。
        if (nextAcc.openOrders.length === 0) return null;
        if (!sameSymbolPositions(nextAcc, ownedMap) || nextAcc.positionVersion !== currentAccount.positionVersion) {
          reprice = true;
          wakePending();
          return null;
        }
        const own = nextAcc.openOrders.length === 1 ? nextAcc.openOrders[0]! : undefined;
        const sameOwn = Boolean(
          own && cleanMakerReport(own) && book.evidence.pendingId && own.id === book.evidence.pendingId &&
          own.text === intentFirst.text && intentSymbol(own) === firstLeg.symbol && own.venue === firstLeg.venue &&
          own.side === intentFirst.side && own.tif === intentFirst.tif && own.reduceOnly === intentFirst.reduceOnly &&
          (own.orderType ?? 'LIMIT') === 'LIMIT' && new D(own.price).eq(intentFirst.price) &&
          new D(own.qty).eq(intentFirst.qty) && own.filled === '0' && own.average === null &&
          !own.rejection && !own.rejectionCode && !own.terminal && ['NEW', 'OPEN'].includes(own.status),
        );
        if (!sameOwn) {
          reprice = true;
          wakePending();
          return null;
        }
        const cleanAcc: Account = { ...nextAcc, openOrders: [] };
        try {
          projectAccountEvidence(nextAcc, cleanAcc);
          requireJobWindow(book.state.job!, t);
          requirePlan(book.state, cleanAcc, plan, t, job.done, job.startOwned ?? '0');
        } catch {
          reprice = true;
          wakePending();
          return null;
        }
        if (accountMaxLevFor(cleanAcc, legA.symbol) === null || accountMaxLevFor(cleanAcc, legB.symbol) === null) {
          reprice = true;
          wakePending();
          return null;
        }
        const nextSnap = link.prices.snapshot(plan);
        if (!nextSnap) return null;
        if (market.isBookCurrent?.(nextSnap.gate) === false || market.isBookCurrent?.(nextSnap.short) === false) {
          reprice = true;
          wakePending();
          return null;
        }
        const nextPricing = computePairPricing(nextSnap, plan, cleanAcc, ownedMap, t, job.done);
        const nextLimit = makerLeg === 'A' ? nextPricing.gateLimit : nextPricing.shortLimit;
        if (nextPricing.errors.length || nextPricing.waitForSpread || !nextLimit ||
            !new D(nextLimit).eq(firstLimit) || nextPricing.next !== pricing.next ||
            nextPricing.nextB !== pricing.nextB || !nextPricing.requiredMargin ||
            (pricing.requiredMargin && new D(nextPricing.requiredMargin).gt(pricing.requiredMargin))) {
          reprice = true;
          wakePending();
          return null;
        }
        if (now() >= deadline) return null;
        try {
          runtime.priceRisk?.(nextPricing, nextSnap, cleanAcc);
          runtime.checkL205BeforeOpen?.(plan, null, false);
        } catch {
          reprice = true;
          wakePending();
          return null;
        }
        const nextDeadline = Math.min(nextPricing.expiresAt, book.state.job!.validUntil);
        if (now() >= deadline || nextDeadline <= liveCancelBy) return null;
        currentAccount = cleanAcc;
        currentMarket = nextSnap;
        currentPricing = nextPricing;
        liveCancelBy = nextDeadline;
        return nextDeadline;
      }
      : undefined;
    if (korea && closing && (plan.korea?.exitDiscountBps != null || plan.korea?.takeProfitUsd != null)) {
      book.update(s => { s.job!.exitTriggered = true; });
    }
    let orderFirst: Order;
    let quoteExpired = false;
    const seenFirstTrades = new Map<string, SeenTradeFact>();
    let incompleteFirstTrades = false;
    const receipts: MakerReceipts | undefined = makerMode && (splitOpenPlan(job.plan) || hasContinuousReprice(job))
      ? { live } : undefined;
    try {
      orderFirst = await submitAndWait(runtime, intentFirst, () => {
        if (notRunning() || streamLost || reprice || (link && (link !== initialLink || runtime.link !== link ||
            link.version !== initialVersion || !link.ws.alive || link.binding !== book.state.bindingVersion ||
            link.ws.uid !== book.state.binding?.uid)) || (initialLink && !link)) {
          throw conflict('任务已暂停、停止或被急停抢占，取消发单');
        }
        if (conditional) requireExitWindow(book.state, now(), account, true);
        requireJobWindow(book.state.job!, now());
        requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
        if (job.plan.dividendMandate) runtime.checkDividend!(job.plan, freshMarket, account);
        quoteExpired = now() >= pricing.expiresAt;
        if (quoteExpired || market.isBookCurrent?.(freshMarket.gate) === false
          || market.isBookCurrent?.(freshMarket.short) === false) throw conflict('首腿发送条件失效');
      }, {
        receipts, events,
        onBeforeSettle(pendingTrades, terminal) {
          for (const fact of Object.values(pendingTrades)) {
            if (!fact.tradeId || !STRICT_TRADE_ID.test(fact.tradeId) || !fact.filled || !fact.tradePrice ||
                fact.at == null || (fact.orderId && fact.orderId !== terminal.id)) {
              incompleteFirstTrades = true;
              continue;
            }
            const prev = seenFirstTrades.get(fact.tradeId);
            if (prev) {
              if (!new D(prev.filled).eq(fact.filled) || !new D(prev.price).eq(fact.tradePrice) || prev.at !== fact.at) {
                incompleteFirstTrades = true;
              }
            } else {
              seenFirstTrades.set(fact.tradeId, { filled: fact.filled, price: fact.tradePrice, at: fact.at });
            }
          }
        },
        start: job.autoResume?.generic === true && job.autoResume.until === job.validUntil && canAutoResume(plan) ? {
          batch: batchId, binding: book.state.bindingVersion, until: job.validUntil, pair: pairKey(pair),
          beforeA: ownedMap[legA.symbol] ?? '0', beforeB: ownedMap[legB.symbol] ?? '0', beforeDone: job.done,
          maxA: pricing.next, maxB: pricing.nextB!, hedged: '0', reduced: '0', reductions: 0,
          priorReductions: job.autoResume.done === job.done ? job.autoResume.reduces ?? 0 : 0,
        } : undefined,
        ...(makerMode ? { waitMs: Math.min(MAKER_TTL_MS, (job.plan.korea?.maxNakedSec ?? 45) * 1000) } : {}),
        cancelBy: conditional ? book.state.job!.validUntil : opening && (korea ? plan.korea : link) ? pricing.expiresAt : undefined,
        refreshCancelBy,
        repricing: () => {
          if (opening && (korea ? plan.korea : link) && !notRunning() && now() >= liveCancelBy) reprice = true;
          return reprice;
        },
        firstCheck: korea ? { beforeA: ownedMap[legA.symbol] ?? '0', beforeB: ownedMap[legB.symbol] ?? '0',
          maxA: pricing.next, targetB: pricing.nextB! } : undefined,
        shouldStop: () => notRunning() || reprice || streamLost || ruleRevoked(),
        sleep: sleepInterruptible,
      });
    } catch (error) {
      if (quoteExpired && (error instanceof OrderRejected || error instanceof ContractError) &&
          waitForMarket('临发盘口已过期', error instanceof OrderRejected)) return {};
      if (error instanceof OrderRejected && error.marketMiss && waitForMarket(error.message, true)) return {};
      if (!book.state.job?.pending && !book.state.inBatch) {
        // 发单前守卫或客户端构造失败（未落盘 pending）-> 按当前控制态暂停/停止，绝不误入 review 或翻回 running
        book.update(s => {
          s.inBatch = false;
          s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = executionReason(error, '发送前校验未通过，已暂停');
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
        return {};
      }
      if (error instanceof OrderRejected && !book.state.job?.pending) {
        book.update(s => {
          const stopped = wantStopped();
          const paused = s.job!.status === 'paused' || stopSignal || splitOpenPlan(job.plan) || isFatalOrderRejection(error.message);
          const nextStatus = stopped ? 'stopped' : paused ? 'paused' : 'running';
          s.inBatch = false;
          s.job!.status = nextStatus;
          s.job!.message = error.message;
          s.job!.nextAt = nextStatus === 'running' ? now() + job.plan.intervalSec * 1000 : null;
          s.job!.updatedAt = now();
        });
        return {};
      }
      book.update(s => {
        s.job!.status = 'review';
        s.job!.message = executionReason(error, `${firstLabel} 结果待核对，已停止追加`);
        logCheck(s.job!, now(), s.job!.message, '首腿待核，按原号复查');
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    const filledFirst = new D(orderFirst.filled);
    if (filledFirst.isZero()) {
      // 到期先撤后查可能直接读到终态。仅在零成交核清后允许重新定价。
      const confirmed = receipts && !receipts.uncertain && receipts.accepted === orderFirst.id;
      if (confirmed && orderFirst.status === 'REJECT' && orderFirst.makerZero === 'touch' &&
          waitForMarket(POST_ONLY_REJECTION, true)) return {};
      const normalCancel = confirmedMakerCancel(orderFirst, receipts);
      book.update(s => {
        const stopped = wantStopped();
        const paused = s.job!.status === 'paused' || stopSignal || streamLost ||
          (!!receipts && !normalCancel);
        if (korea) delete s.job!.hedgeCheck;
        if ((korea || link) && !reprice) s.job!.chaseCount = 0;
        const nextStatus = stopped ? 'stopped' : paused ? 'paused' : 'running';
        s.inBatch = false;
        s.job!.status = nextStatus;
        s.job!.message = nextStatus === 'running'
          ? `${firstLabel} 未成交（${orderFirst.status}），等待下一批`
          : `${firstLabel} 未成交（${orderFirst.status}），任务已${nextStatus === 'stopped' ? '停止' : '暂停'}`;
        if (orderFirst.rejectionCode === LIGHTER_ORDER_LIMIT) s.job!.message = LIGHTER_ORDER_LIMIT_MESSAGE;
        else if (streamLost) s.job!.message = 'WS 中断，已核清撤单，请重新确认';
        else if (reprice && nextStatus === 'running') s.job!.message = '盘口变化，已核清撤单，等待重挂';
        else if (reprice && nextStatus === 'paused' && (s.job!.chaseCount ?? 0) > MAX_GENERIC_REPRICES) {
          s.job!.message = '连续追价已达上限，请复核';
        }
        if (nextStatus === 'paused') s.job!.message = rejectPause(s.job!) ?? s.job!.message;
        const at = now();
        let delay = reprice ? GENERIC_REPOST_MS : job.plan.intervalSec * 1000;
        if (reprice && normalCancel && receipts?.acceptedAt !== undefined && receipts.live() && hasContinuousReprice(s.job!)) {
          // Count time already spent resting and confirming cancellation. Keep
          // the full gap between orders even on an instantaneous round trip.
          delay = Math.max(0, GENERIC_REPOST_MS - Math.max(0, at - receipts.acceptedAt), api.readBackoff?.() ?? 0);
        }
        s.job!.nextAt = nextStatus === 'running' ? at + delay : null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    firstLegFilled = true;
    const settledFirst: SettledOrder = { order: orderFirst, settledAt: now() };
    const postFirstOwnedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    hedgeGuardCtx = {
      account: null,
      ownedMap: postFirstOwnedMap,
      firstOrder: orderFirst,
      requiredMargin: currentPricing.requiredMargin,
      seenTrades: seenFirstTrades,
      incompleteTrades: incompleteFirstTrades,
    };

    // 首腿/挂单腿已成交 -> 实时读取最新盘口与汇率，复用 L234/L054 滞后重试，严格校验时效、限额、杠杆、档位与保证金后计算对冲腿数量
    const staleAt = (at: number, ref: number, ttl: number) =>
      !Number.isSafeInteger(at) || at <= 0 || at > ref + 1000 || ref >= at + ttl;
    const marketReadAt = now();
    const parallel = observing();
    const quotes = readPairMarket();
    if (!parallel) await quotes;
    const beforeReads = accountChanges;
    const beforeForeign = foreignAccountChanges;
    const [prices, owner] = await Promise.allSettled([
      quotes, readAccountAfterGenericSettled(runtime, api, [settledFirst], preOwnedMap, undefined, undefined, positionHint),
    ]);
    if (owner.status === 'rejected') throw owner.reason;
    if (prices.status === 'rejected') throw prices.reason;
    let hedgeMarket = prices.value;
    let hedgeAcc = owner.value;
    let hedgeMeta = makerBase(hedgeAcc);
    hedgeGuardCtx.account = hedgeAcc;
    const verifiedChanges = accountChanges;
    let verifiedForeign = foreignAccountChanges;
    const recheckAccount = async () => {
      // Re-read after the quote, retaining the stricter available margin while refreshing the verified snapshot clock.
      requireOwned(book.state, hedgeAcc, now());
      if ((api.readBackoff?.() ?? 0) > 0) throw conflict('接口限频，等待复核对冲前账户');
      const version = accountChanges;
      const seenForeign = foreignAccountChanges;
      const watching = observing();
      if (version !== verifiedChanges) throw conflict('对冲前账户或风险条件变化，请复核持仓');
      const next = await api.account(undefined, openReadCheck(runtime));
      const nextMeta = makerBase(next);
      const legCheckChanged = [firstLeg.symbol, secondLeg.symbol].some(key =>
        accountLevFor(next, key) !== accountLevFor(hedgeAcc, key)
        || accountMaxLevFor(next, key) !== accountMaxLevFor(hedgeAcc, key)
        || next.peerPositionsBySymbol?.[key] !== hedgeAcc.peerPositionsBySymbol?.[key]
        || !sameTiers(accountRisksFor(next, key), accountRisksFor(hedgeAcc, key)));
      const fxChanged = opening && [firstLeg, secondLeg].some(leg => {
        const coin = quoteCoinOf(leg.symbol);
        const prevFx = fxRateForCoin(coin, hedgeAcc.assetPrices);
        const nextFx = fxRateForCoin(coin, next.assetPrices);
        return !prevFx || !nextFx || !new D(prevFx).eq(nextFx);
      });
      const coinMissing = opening && [firstLeg, secondLeg].some(leg => {
        const coin = quoteCoinOf(leg.symbol);
        const rule = leg.symbol === pair.legA.symbol ? hedgeMarket.gate.rule : hedgeMarket.short.rule;
        return coin && coin !== 'USDT' && rule?.supportCross === false && next.assetCoins?.length && !next.assetCoins.includes(coin);
      });
      if (version !== accountChanges || (watching && !observing()) || !samePairPositionIdentity(nextMeta, hedgeMeta, next, hedgeAcc, pair) ||
          (opening && (hedgeAcc.openBlocked || next.openBlocked || legCheckChanged || fxChanged || coinMissing))) {
        throw conflict('对冲前账户或风险条件变化，请复核持仓');
      }
      requireOwned(book.state, next, now());
      hedgeMeta = nextMeta;
      const tightened: Account = {
        ...next,
        at: next.at,
        available: D.min(next.available, hedgeAcc.available).toFixed(),
      };
      projectAccountEvidence(next, tightened);
      hedgeAcc = tightened;
      verifiedForeign = seenForeign;
      if (hedgeGuardCtx) hedgeGuardCtx.account = hedgeAcc;
    };
    // With no private stream the account must follow the *last* quote.
    // Coalesce a disconnect and an already due refresh into one account read.
    const observed = observing();
    const refreshFirst = !observed && now() - marketReadAt > 2000;
    if (!refreshFirst && (beforeReads !== verifiedChanges || (opening && beforeForeign !== verifiedForeign) || (parallel && !observed))) {
      await recheckAccount();
    }
    if (refreshFirst || now() - marketReadAt > 2000) {
      hedgeMarket = await readPairMarket();
      if (!observed) {
        await recheckAccount();
      }
    }
    const tCheck = now();
    const failHedge = (msg: string, targetQty?: Decimal) => {
      book.update(s => {
        s.inBatch = false;
        if (targetQty?.gt(0) && s.job?.genericRepair && !s.job.genericRepair.target) {
          s.job.genericRepair.target = targetQty.toFixed();
        }
        s.job!.status = 'review';
        s.job!.message = msg;
        logCheck(s.job!, now(), msg, '首腿已成交，等待核对对冲量');
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    };
    try {
      requireCurrent(hedgeAcc, tCheck);
      requireOwned(book.state, hedgeAcc, tCheck);
      if (conditional) requireRemainingIdentity(book.state, pair, account, hedgeAcc);
    } catch (error) {
      const detail = error instanceof ContractError ? error.message : '对冲前账户快照已过期或持仓不符';
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`);
    }
    if (opening && plan.dividendMandate && wantStopped()) return failHedge('已急停，首腿已成交，请核对并处理残腿');
    if (korea && (!currentMarks(hedgeMarket, tCheck) || preempted() || runtime.stopping())) {
      return failHedge('首腿已成交，急停或标记价不同步，请核实并修复持仓');
    }
    const qFirstAfter = makerLeg === 'A' ? hedgeMarket.gate : hedgeMarket.short;
    const qSecondAfter = makerLeg === 'A' ? hedgeMarket.short : hedgeMarket.gate;
    const fxFirst = fxRateForCoin(quoteCoinOf(firstLeg.symbol), hedgeAcc.assetPrices);
    const fxSecond = fxRateForCoin(quoteCoinOf(secondLeg.symbol), hedgeAcc.assetPrices);
    const ruleSecond = qSecondAfter.rule;
    const markFirst = qFirstAfter.mark;
    const markSecond = qSecondAfter.mark;
    const sizes = pepeHedge(pair);
    if ((conditional || sizes || hasLimitOnlyLeg(pair)) && (qSecondAfter.symbol !== secondLeg.symbol || qSecondAfter.venue !== secondLeg.venue ||
        qFirstAfter.symbol !== firstLeg.symbol || qFirstAfter.venue !== firstLeg.venue || qSecondAfter.error || qSecondAfter.halted)) {
      return failHedge('首腿已成交，对冲盘口或合约不可用，请核对持仓');
    }
    if (!ruleSecond || !markFirst || !markSecond || !new D(markFirst).gt(0) || !new D(markSecond).gt(0) ||
        !qSecondAfter.bid || !qSecondAfter.ask ||
        staleAt(qFirstAfter.markAt, tCheck, 12_000) ||
        staleAt(qSecondAfter.at, tCheck, 6000) ||
        staleAt(qSecondAfter.ruleAt, tCheck, 30_000) ||
        staleAt(qSecondAfter.markAt, tCheck, 12_000) ||
        (opening && (!fxFirst || !fxSecond || hedgeAcc.openBlocked || qSecondAfter.capacityError || staleAt(qSecondAfter.capacityAt, tCheck, 6000)))) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿行情/规则/容量/风控未满足（${hedgeAcc.openBlocked ?? qSecondAfter.capacityError ?? '数据过期'}），${recoveryHint}`);
    }

    let qtySecond: Decimal;
    let rawQtySecond: Decimal;
    let cappedByRemaining = false;
    const remainingA = D.max(0, new D(job.plan.qty).minus(book.state.job!.done));
    if (closing) {
      if (new D(ownedQtyFor(book.state, firstLeg.symbol)).isZero()) {
        qtySecond = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
      } else if (pair.ratioMode === 'notional') {
        // P0-5: notional 平仓按挂单前实仓比例（或批次计划比例）折算，绝不因漂移放大超平
        if (preOwnedFirst.gt(0) && preOwnedSecond.gt(0)) {
          qtySecond = (makerLeg === 'B' || plan.dividendMandate) && filledFirst.eq(plannedFirst)
            ? plannedSecond : down(preOwnedSecond.times(filledFirst).div(preOwnedFirst), ruleSecond.step);
        } else if (plannedFirst.gt(0) && plannedSecond.gt(0)) {
          qtySecond = down(plannedSecond.times(filledFirst).div(plannedFirst), ruleSecond.step);
        } else {
          qtySecond = new D(0);
        }
      } else {
        qtySecond = makerLeg === 'A'
          ? computeLegBTargetQty(pair, filledFirst, new D(orderFirst.average ?? markFirst), new D(markSecond), new D(fxFirst ?? '1'), new D(fxSecond ?? '1'), ruleSecond.step)
          : computeLegATargetQty(pair, filledFirst, new D(markSecond), new D(orderFirst.average ?? markFirst), new D(fxSecond ?? '1'), new D(fxFirst ?? '1'), ruleSecond.step);
      }
      rawQtySecond = qtySecond;
      const ownedSecondAbs = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
      qtySecond = D.min(qtySecond, ownedSecondAbs);
      if (secondLeg.symbol === legA.symbol) {
        qtySecond = D.min(qtySecond, down(remainingA, ruleSecond.step));
      }
    } else {
      const anchor = orderFirst.average ?? markFirst;
      rawQtySecond = makerLeg === 'A'
        ? computeLegBTargetQty(pair, filledFirst, new D(anchor), new D(markSecond), new D(fxFirst!), new D(fxSecond!), ruleSecond.step)
        : computeLegATargetQty(pair, filledFirst, new D(markSecond), new D(anchor), new D(fxSecond!), new D(fxFirst!), ruleSecond.step);
      if (korea && rawQtySecond.gt(0)) {
        // 成交均价跨步长、按标记价衡量偏离超过 2% 时，按当前标记价纠偏。
        const intended = filledFirst.mul(markFirst).times(makerLeg === 'A' ? 3 : 1);
        const actual = rawQtySecond.mul(markSecond).times(makerLeg === 'A' ? 1 : 3);
        if (actual.minus(intended).abs().mul(100).gt(intended.mul(driftLimitPct))) {
          if (pair.indexQtyRatio) return failHedge('已确认指数配比与当前标记价偏离超过 2%，首腿已成交，请人工核对');
          rawQtySecond = down(intended.div(markSecond).div(makerLeg === 'A' ? 1 : 3), ruleSecond.step);
        }
      }
      // 除息 FOK 以发单前核定的整批配比为准。普通名义配比也不能因首腿成交价变化重算整批。
      qtySecond = plan.dividendMandate && filledFirst.eq(plannedFirst) && pair.ratioMode === 'notional' &&
        !pair.indexQtyRatio && !pair.navQtyRatio ? plannedSecond : rawQtySecond;
      // P0-5: makerLeg === 'B' 开仓对冲腿严格受 plan.qty - job.done 上界保护，不得越权超开
      if (secondLeg.symbol === legA.symbol) {
        const maxAllowedA = down(D.min(remainingA, pricing.next), ruleSecond.step);
        if (qtySecond.gt(maxAllowedA)) {
          qtySecond = maxAllowedA;
          cappedByRemaining = true;
        }
      }
    }

    const levelsSecond = secondSide === 'BUY' ? qSecondAfter.asks : qSecondAfter.bids;
    const bestPxSecond = new D(secondSide === 'BUY' ? qSecondAfter.ask : qSecondAfter.bid);
    let intentSecond: Intent;
    let checkSecondLegRisk: (acc: Account) => string | null = () => null;

    if (marketHedge) {
      if (firstLeg.venue === 'HYPERLIQUID' && !plan.dividendMandate && !mainHyperliquidQuote(qFirstAfter)) {
        return failHedge('首腿已成交，Hyperliquid 主盘交易规格不可用，请核对持仓', qtySecond);
      }
      if (firstLeg.venue === 'ASTER' && !validAsterQuote(qFirstAfter)) {
        return failHedge('首腿已成交，Aster 交易规格不可用，请核对持仓', qtySecond);
      }
      if (!new D(ruleSecond.maxMarket).gt(0)) {
        return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿不支持市价单或缺少市价上限，请人工核对`, qtySecond);
      }
      const depthSecond = walkBook(levelsSecond, qtySecond);
      if (!depthSecond) {
        return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿可见盘口深度不足以覆盖市价对冲 ${qtySecond.toFixed()}，${recoveryHint}`, qtySecond);
      }
      const estLastSecond = depthSecond.last;
      const minPxSecond = D.min(new D(markSecond), bestPxSecond, estLastSecond);
      const minSecond = opening && ruleSecond.minNotional !== null
        ? D.max(ruleSecond.min, new D(ruleSecond.minNotional).div(minPxSecond))
        : new D(ruleSecond.min);
      if (!qtySecond.gt(0) || qtySecond.lt(minSecond) || qtySecond.gt(ruleSecond.maxMarket) || !qtySecond.mod(ruleSecond.step).isZero()) {
        return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿市价目标量 ${qtySecond.toFixed()} 不符合规则（最小 ${minSecond.toFixed()}，市价上限 ${ruleSecond.maxMarket}，步长 ${ruleSecond.step}），请人工核对`, qtySecond);
      }
      checkSecondLegRisk = (acc: Account): string | null => {
        if (!opening) return null;
        const liveFxSecond = fxRateForCoin(quoteCoinOf(secondLeg.symbol), acc.assetPrices);
        if (!liveFxSecond) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿计价币折 USD 汇率缺失，${recoveryHint}`;
        }
        const expectedLevSecond = makerLeg === 'A'
          ? (job.plan.legBLeverage ?? job.plan.shortLeverage)
          : (job.plan.legALeverage ?? job.plan.gateLeverage);
        const liveLevSecond = accountLevFor(acc, secondLeg.symbol);
        if (!liveLevSecond || !new D(liveLevSecond).gt(0) || !new D(liveLevSecond).eq(expectedLevSecond)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿实时杠杆（${liveLevSecond ?? '缺失'}×）与计划（${expectedLevSecond}×）不符，${recoveryHint}`;
        }
        const tiersSecond = accountRisksFor(acc, secondLeg.symbol) ?? ruleSecond.tiers;
        if (!tiersSecond?.length) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿风险档位缺失，${recoveryHint}`;
        }
        const existingSecond = riskHeld(acc, secondLeg.symbol, new D(ownedQtyFor(book.state, secondLeg.symbol)).abs());
        const posMaxSecond = existingSecond.gt(0) ? accountMaxLevFor(acc, secondLeg.symbol) : undefined;
        if (posMaxSecond === null) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿持仓杠杆上限无效，${recoveryHint}`;
        }
        const markSecondDec = new D(markSecond);
        const fxSecondDec = new D(liveFxSecond);
        // 市价单不传限价：实发保证金与 BUY 侧档位/容量基于吃单末档额外保留不超过 50 bp 冲击缓冲，避免 200 bp 挂单前容限虚增保证金误拦。
        const postMarketSlipBps = D.min(job.plan.slippageBps, '50');
        const worstPxSecond = D.max(
          markSecondDec,
          bestPxSecond,
          secondSide === 'BUY' ? estLastSecond.times(new D(1).plus(postMarketSlipBps.div(10_000))) : estLastSecond,
        );
        const baseNotionalUsd = existingSecond.plus(qtySecond).times(markSecondDec).times(fxSecondDec);
        const worstNotionalUsd = existingSecond.times(markSecondDec).plus(qtySecond.times(worstPxSecond)).times(fxSecondDec);
        const tierBase = pickTierForNotional(tiersSecond, baseNotionalUsd);
        const tierWorst = pickTierForNotional(tiersSecond, worstNotionalUsd);
        if (!tierBase || !tierWorst) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿开仓后名义额超出风险档位上限，${recoveryHint}`;
        }
        const maxLevSecond = posMaxSecond
          ? D.min(tierBase.maxLeverage, tierWorst.maxLeverage, posMaxSecond)
          : D.min(tierBase.maxLeverage, tierWorst.maxLeverage);
        if (new D(liveLevSecond).gt(maxLevSecond)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿杠杆 ${liveLevSecond}× 超过目标档位上限 ${maxLevSecond.toFixed()}×，${recoveryHint}`;
        }
        if (qSecondAfter.capacity !== null && qtySecond.times(worstPxSecond).times(fxSecondDec).gt(qSecondAfter.capacity)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿剩余开仓容量不足（${qSecondAfter.capacity}），请人工核对`;
        }
        const needSecond = requiredMarginForGenericMarketLeg({
          side: secondSide,
          markUsd: markSecondDec.times(fxSecondDec),
          bestUsd: bestPxSecond.times(fxSecondDec),
          refUsd: estLastSecond.times(fxSecondDec),
          shares: qtySecond,
          held: existingSecond,
          leverage: new D(liveLevSecond),
          tiers: tiersSecond,
          feeBps: job.plan.feeBps,
          slippageBps: postMarketSlipBps.toFixed(),
        });
        if (hedgeGuardCtx && needSecond) hedgeGuardCtx.requiredMargin = needSecond.toFixed();
        if (!needSecond || new D(acc.available).lt(needSecond)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿市价开仓可用保证金不足（需约 ${needSecond ? needSecond.toFixed(2) : '—'}，当前 ${new D(acc.available).toFixed(2)}），${recoveryHint}`;
        }
        return null;
      };
      const riskIssue = checkSecondLegRisk(hedgeAcc);
      if (riskIssue) return failHedge(riskIssue, qtySecond);
      intentSecond = {
        venue: secondLeg.venue,
        symbol: secondLeg.symbol,
        side: secondSide,
        qty: qtySecond.toFixed(),
        price: '',
        reduceOnly: closing,
        orderType: 'MARKET',
        tif: 'IOC',
        text: `cx-i-${batchId}-${randomBytes(8).toString('hex')}`,
      };
    } else {
      const slip = new D(job.plan.slippageBps).div(10_000);
      let limitSecond = secondSide === 'BUY'
        ? down(new D(qSecondAfter.ask).times(new D(1).plus(slip)), ruleSecond.tick)
        : up(new D(qSecondAfter.bid).times(new D(1).minus(slip)), ruleSecond.tick);
      if (opening && plan.dividendMandate) {
        if (filledFirst.eq(plannedFirst) && !qtySecond.eq(plannedSecond)) {
          return failHedge('对冲数量与本批预览不符，首腿已成交，请人工核对', qtySecond);
        }
        const bound = plan.dividendMandate.confirmed;
        if (bound && qtySecond.gt(bound.qtyB)) return failHedge('对冲数量超过确认预览，首腿已成交，请人工核对', qtySecond);
        const price = pricing.shortLimit!;
        limitSecond = secondSide === 'BUY' ? D.min(limitSecond, price) : D.max(limitSecond, price);
        if (!limitSecond.mod(ruleSecond.tick).isZero()) return failHedge('对冲价格步长变化，首腿已成交，请人工核对', qtySecond);
      }
      if (sizes && !makerMode) {
        const bound = makerLeg === 'A' ? pricing.shortLimit : pricing.gateLimit;
        if (!bound || !new D(bound).mod(ruleSecond.tick).isZero()) return failHedge('对冲价格步长变化，首腿已成交，请人工核对', qtySecond);
        limitSecond = secondSide === 'BUY' ? D.min(limitSecond, bound) : D.max(limitSecond, bound);
        limitSecond = pepeSecondLimit(sizes, makerLeg === 'A', orderFirst, secondSide === 'BUY', plan.spreadBps, ruleSecond.tick, limitSecond);
      }
      if (firstLeg.venue === 'HYPERLIQUID' && !plan.dividendMandate && !mainHyperliquidQuote(qFirstAfter)) {
        return failHedge('首腿已成交，Hyperliquid 主盘交易规格不可用，请核对持仓', qtySecond);
      }
      if (firstLeg.venue === 'ASTER' && !validAsterQuote(qFirstAfter)) {
        return failHedge('首腿已成交，Aster 交易规格不可用，请核对持仓', qtySecond);
      }
      limitSecond = inwardPrice(qSecondAfter, limitSecond, secondSide === 'BUY');
      const minPxSecond = secondSide === 'BUY' ? D.min(limitSecond, new D(qSecondAfter.ask)) : limitSecond;
      const limitIssue = limitOrderIssue(qSecondAfter, qtySecond.toFixed(), limitSecond.toFixed(), closing, secondSide);
      if (limitIssue) return failHedge(`${firstLabel} 已成交，${limitIssue}，请核对持仓`, qtySecond);
      const minSecond = opening && ruleSecond.minNotional !== null
        ? D.max(ruleSecond.min, new D(ruleSecond.minNotional).div(minPxSecond))
        : new D(ruleSecond.min);
      if (!qtySecond.gt(0) || qtySecond.lt(minSecond) || qtySecond.gt(ruleSecond.maxLimit) || !qtySecond.mod(ruleSecond.step).isZero()) {
        return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿目标量 ${qtySecond.toFixed()} 不符合规则（最小 ${minSecond.toFixed()}，上限 ${ruleSecond.maxLimit}，步长 ${ruleSecond.step}），请人工核对`, qtySecond);
      }

      // P0-5: 开仓对冲腿补齐与 computePairPricing 同口径的 liveLev / tiers / positionMaxLeverage / capacity / available 校验
      checkSecondLegRisk = (acc: Account): string | null => {
        if (!opening) return null;
        const liveFxSecond = fxRateForCoin(quoteCoinOf(secondLeg.symbol), acc.assetPrices);
        if (!liveFxSecond) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿计价币折 USD 汇率缺失，${recoveryHint}`;
        }
        const expectedLevSecond = makerLeg === 'A'
          ? (job.plan.legBLeverage ?? job.plan.shortLeverage)
          : (job.plan.legALeverage ?? job.plan.gateLeverage);
        const liveLevSecond = accountLevFor(acc, secondLeg.symbol);
        if (!liveLevSecond || !new D(liveLevSecond).gt(0) || !new D(liveLevSecond).eq(expectedLevSecond)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿实时杠杆（${liveLevSecond ?? '缺失'}×）与计划（${expectedLevSecond}×）不符，${recoveryHint}`;
        }
        const tiersSecond = accountRisksFor(acc, secondLeg.symbol) ?? ruleSecond.tiers;
        if (!tiersSecond?.length) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿风险档位缺失，${recoveryHint}`;
        }
        const existingSecond = riskHeld(acc, secondLeg.symbol, new D(ownedQtyFor(book.state, secondLeg.symbol)).abs());
        const posMaxSecond = existingSecond.gt(0) ? accountMaxLevFor(acc, secondLeg.symbol) : undefined;
        if (posMaxSecond === null) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿持仓杠杆上限无效，${recoveryHint}`;
        }
        const markSecondDec = new D(markSecond);
        const fxSecondDec = new D(liveFxSecond);
        const worstPxSecond = D.max(markSecondDec, limitSecond, secondSide === 'SELL' ? new D(qSecondAfter.bid!) : new D(0));
        const baseNotionalUsd = existingSecond.plus(qtySecond).times(markSecondDec).times(fxSecondDec);
        const worstNotionalUsd = existingSecond.times(markSecondDec).plus(qtySecond.times(worstPxSecond)).times(fxSecondDec);
        const tierBase = pickTierForNotional(tiersSecond, baseNotionalUsd);
        const tierWorst = pickTierForNotional(tiersSecond, worstNotionalUsd);
        if (!tierBase || !tierWorst) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿开仓后名义额超出风险档位上限，${recoveryHint}`;
        }
        const maxLevSecond = posMaxSecond
          ? D.min(tierBase.maxLeverage, tierWorst.maxLeverage, posMaxSecond)
          : D.min(tierBase.maxLeverage, tierWorst.maxLeverage);
        if (new D(liveLevSecond).gt(maxLevSecond)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿杠杆 ${liveLevSecond}× 超过目标档位上限 ${maxLevSecond.toFixed()}×，${recoveryHint}`;
        }
        if (qSecondAfter.capacity !== null && qtySecond.times(worstPxSecond).times(fxSecondDec).gt(qSecondAfter.capacity)) {
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿剩余开仓容量不足（${qSecondAfter.capacity}），请人工核对`;
        }
        const needSecond = requiredMarginForGenericLeg({
          side: secondSide,
          markUsd: markSecondDec.times(fxSecondDec),
          limitUsd: limitSecond.times(fxSecondDec),
          shares: qtySecond,
          held: existingSecond,
          leverage: new D(liveLevSecond),
          tiers: tiersSecond,
          feeBps: job.plan.feeBps,
        });
        if (hedgeGuardCtx && needSecond) hedgeGuardCtx.requiredMargin = needSecond.toFixed();
        if (!needSecond || new D(acc.available).lt(needSecond)) {
          const slipNote = new D(job.plan.slippageBps).gt(0) ? `，含 ${job.plan.slippageBps} bp 限价缓冲` : '';
          return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿可用保证金不足（需约 ${needSecond ? needSecond.toFixed(2) : '—'}${slipNote}，当前 ${new D(acc.available).toFixed(2)}），${recoveryHint}`;
        }
        return null;
      };
      const riskIssue = checkSecondLegRisk(hedgeAcc);
      if (riskIssue) return failHedge(riskIssue, qtySecond);

      let remSecond = qtySecond, worstSecond: Decimal | null = null;
      let visibleWithinLimit = new D(0);
      const topBookPx = levelsSecond[0]?.[0] ? new D(levelsSecond[0][0]) : null;
      const topWithinLimit = !!topBookPx && (secondSide === 'BUY'
        ? bestPxSecond.lte(limitSecond) && topBookPx.lte(limitSecond)
        : bestPxSecond.gte(limitSecond) && topBookPx.gte(limitSecond));
      for (const [px, sz] of levelsSecond) {
        const pxDec = new D(px);
        if (secondSide === 'BUY' ? pxDec.lte(limitSecond) : pxDec.gte(limitSecond)) {
          visibleWithinLimit = visibleWithinLimit.plus(sz);
        }
        if (!remSecond.isZero()) {
          const take = D.min(remSecond, sz);
          remSecond = remSecond.minus(take);
          if (remSecond.isZero()) worstSecond = pxDec;
        }
      }
      const fullWithinLimit = Boolean(worstSecond && (secondSide === 'BUY' ? worstSecond.lte(limitSecond) : worstSecond.gte(limitSecond)));
      // 普通 Maker/RPI 数量配比的 LIMIT/IOC 受交易所限价保护且支持部分成交，对手一档未越界且按步长取整后的可见深度覆盖最小量时允许先吃可见深度降敞口。
      const allowPartialIoc = makerMode && pair.ratioMode === 'qty' && !sizes && !plan.dividendMandate && !korea;
      if (!fullWithinLimit && (!allowPartialIoc || !topWithinLimit || down(visibleWithinLimit, ruleSecond.step).lt(up(minSecond, ruleSecond.step)))) {
        const topBreachPx = !topBookPx ? '空盘'
          : (secondSide === 'BUY' ? topBookPx.gt(limitSecond) : topBookPx.lt(limitSecond))
            ? topBookPx.toFixed() : bestPxSecond.toFixed();
        const detail = !topWithinLimit
          ? `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（对手一档 ${topBreachPx} 已越界）`
          : !worstSecond
            ? `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（可见 ${visibleWithinLimit.toFixed()} / 需 ${qtySecond.toFixed()}）`
            : `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（末档 ${worstSecond.toFixed()} 越界）`;
        return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`, qtySecond);
      }
      intentSecond = {
        venue: secondLeg.venue,
        symbol: secondLeg.symbol,
        side: secondSide,
        qty: qtySecond.toFixed(),
        price: limitSecond.toFixed(),
        reduceOnly: closing,
        orderType: 'LIMIT',
        tif: makerMode ? 'IOC' : 'FOK',
        text: `${makerMode ? 'cx-i-' : 'cx-h-'}${batchId}-${randomBytes(8).toString('hex')}`,
      };
    }

    const beforeSecondOwned = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    // 首腿成交后只用本轮对冲所需的新证据。无关合约推送在开仓时有界复核账户，平仓直接忽略。
    const computeHedgeExpiresAt = () => Math.min(
      hedgeAcc.at + 6000, qFirstAfter.markAt + 12_000, qSecondAfter.markAt + 12_000,
      qSecondAfter.at + 6000, qSecondAfter.ruleAt + 30_000, opening ? qSecondAfter.capacityAt + 6000 : Infinity,
    );
    let hedgeExpiresAt = computeHedgeExpiresAt();
    if (opening && accountChanges === verifiedChanges && foreignAccountChanges !== verifiedForeign) {
      for (let retry = 0; retry < 2 && accountChanges === verifiedChanges && foreignAccountChanges !== verifiedForeign; retry++) {
        if (now() >= hedgeExpiresAt || (observed && !observing())) break;
        try {
          await recheckAccount();
        } catch (error) {
          const detail = error instanceof ContractError ? error.message : '对冲前账户复核失败';
          return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`, qtySecond);
        }
        hedgeExpiresAt = computeHedgeExpiresAt();
        const refreshedIssue = checkSecondLegRisk(hedgeAcc);
        if (refreshedIssue) return failHedge(refreshedIssue, qtySecond);
      }
    }
    // 首腿按原号结算后，其他组合已返回的反证必须在临发和关账前生效。
    const requireUndisputedFirst = () => {
      if (book.blocked || book.hedgeDisputed(orderFirst.text)) throw conflict('首腿原号与已见证据冲突，请人工核对原单及持仓');
    };
    const orderSecond = await submitAndWait(runtime, intentSecond, () => {
      if (conditional) requireRemainingIdentity(book.state, pair, account, hedgeAcc);
      if (book.state.job?.id !== jobId || (opening && plan.dividendMandate && wantStopped()) || (korea && (preempted() || runtime.stopping()))) throw conflict('任务已变化，拒绝发对冲单');
      requireUndisputedFirst();
      const abortReason = accountChanges !== verifiedChanges ? '对冲前收到未预期账户或委托推送'
        : (opening && foreignAccountChanges !== verifiedForeign) ? '对冲前收到无关合约推送且复核未完成'
        : (observed && !observing()) ? '私有 WS 流已中断'
        : now() >= hedgeExpiresAt ? '对冲前行情或账户快照已超时'
        : market.isBookCurrent?.(qSecondAfter) === false ? '对冲腿盘口或交易规格已撤销'
        : (orderFirst.average == null && pair.ratioMode === 'notional' && market.isMarkCurrent?.(qFirstAfter) === false) ? '首腿标记价规格已撤销'
        : null;
      if (abortReason) {
        throw conflict(`对冲前行情或账户已过期（${abortReason}），${recoveryHint}`);
      }
    }, { secondTarget: qtySecond.toFixed(), events, hedgeQuote: qSecondAfter });
    const settledSecond: SettledOrder = { order: orderSecond, settledAt: now() };
    const fence = hedgeCloseFence(book, job.autoResume?.generic);
    if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.check);
    const afterAcc = await readAccountAfterGenericSettled(runtime, api, [settledFirst, settledSecond], beforeSecondOwned);
    requireOwned(book.state, afterAcc, now());
    if (conditional) requireRemainingIdentity(book.state, pair, account, afterAcc);

    const doneAfter = new D(book.state.job!.done);
    const bothFlatAfterClose = closing
      && new D(ownedQtyFor(book.state, legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, legB.symbol)).isZero();
    const a = new D(ownedQtyFor(book.state, legA.symbol)).abs();
    const b = new D(ownedQtyFor(book.state, legB.symbol)).abs();
    const check = book.state.job!.hedgeCheck;
    const afterMarket = korea && opening ? await readPairMarket() : hedgeMarket;
    const target = a.mul(afterMarket.gate.mark ?? 0).mul(pair.ratio);
    const drift = korea && opening && (!currentMarks(afterMarket, now()) ||
      b.mul(afterMarket.short.mark ?? 0).minus(target).abs().mul(100).gt(target.mul(driftLimitPct)));
    const delayed = korea && job.plan.korea?.maxNakedSec && check?.firstAt && now() - check.firstAt > job.plan.korea.maxNakedSec * 1000;
    const fullyMatched = korea
      ? !drift && !delayed && !!check && a.minus(new D(check.beforeA).abs()).abs().lte(check.maxA)
        && b.minus(new D(check.beforeB).abs()).abs().eq(makerLeg === 'B' ? filledFirst : orderSecond.filled)
        && matchedPairPositions(ownedSymbolMap(book.state.owned, book.state.ownedBySymbol), pair)
      : isPairCleanlyMatched(book.state, pair, orderSecond);
    const hedgeOk = new D(orderSecond.filled).eq(intentSecond.qty) && fullyMatched && !cappedByRemaining;
    fence?.check();
    requireUndisputedFirst();
    book.update(s => {
      s.inBatch = false;
      s.job!.updatedAt = now();
      if (hedgeOk) delete s.job!.genericRepair;
      if (korea && hedgeOk) delete s.job!.hedgeCheck;
      if ((korea || link) && hedgeOk) s.job!.chaseCount = 0;
      if (!hedgeOk) {
        s.job!.status = 'review';
        s.job!.message = delayed ? '对冲超时，请核对委托和持仓' : drift && !cappedByRemaining ? '实际名义偏离超过 2%，请核对并对齐' : cappedByRemaining
          ? `${firstLabel} 成交 ${orderFirst.filled}，${secondLabel} 按剩余授权上限封顶对冲 ${orderSecond.filled}（原需 ${rawQtySecond.toFixed()}），请核对持仓或调仓对齐`
          : `${firstLabel} 成交 ${orderFirst.filled}，${secondLabel} 成交 ${orderSecond.filled}/${intentSecond.qty}，请核对持仓或用一键对齐`;
        s.job!.nextAt = null;
      } else if (doneAfter.gte(job.plan.qty) || bothFlatAfterClose) {
        delete s.job!.openRetry;
        s.job!.status = 'completed';
        s.job!.message = '双腿计划已完成并核对一致';
        s.job!.nextAt = null;
      } else if (wantStopped()) {
        s.job!.status = 'stopped';
        s.job!.message = '本批已核清，任务已停止';
        s.job!.nextAt = null;
      } else if (s.job!.status === 'paused' || stopSignal || streamLost) {
        s.job!.status = 'paused';
        s.job!.message = streamLost ? 'WS 中断，本批对冲已核实，后续批次已暂停' : `本批已完成（${firstLabel} ${orderFirst.filled} / ${secondLabel} ${orderSecond.filled}），任务已暂停`;
        s.job!.nextAt = null;
      } else {
        delete s.job!.openRetry;
        s.job!.status = 'running';
        s.job!.message = `本批已完成（${firstLabel} ${orderFirst.filled} / ${secondLabel} ${orderSecond.filled}），等待下一批`;
        s.job!.nextAt = now() + job.plan.intervalSec * 1000;
      }
    });
    return book.state.job?.status === 'running' ? { retryAfterMs: job.plan.intervalSec * 1000 } : {};
  } catch (error) {
    const firstDispute = disputedFirstMessage(book);
    book.update(s => {
      // P2-21: 首腿已成交后对冲腿遇 OrderRejected 不得误清 inBatch，须经对账核清残腿
      if (error instanceof OrderRejected && !s.job?.pending && !firstLegFilled) s.inBatch = false;
      s.job!.status = 'review';
      s.job!.message = firstDispute ?? executionReason(error, '执行出现异常，请核对订单与持仓');
      logCheck(s.job!, now(), s.job!.message, '本批待核，核清前不重发');
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  } finally {
    detach?.();
    if (runtime.stopMaker === myStopMaker) runtime.stopMaker = prevStopMaker;
    wakePending();
    if (releaseQuota && !book.state.job?.pending && !book.state.job?.ioc) {
      releaseQuota();
    }
  }
}

/**
 * Only a batch whose first order reached a verified terminal state can be
 * repaired. A fresh account is a veto, never the source of a fill quantity.
 * Return undefined when the batch cannot be attributed, so the caller hands
 * it off instead of exhausting retries on a permanent ambiguity.
 */
export async function repairGenericResidual(runtime: Runtime, authorize: () => void, reduce: boolean, maxReductions: number) {
  const { book, client, market, now } = runtime;
  const s = book.state, job = s.job, batch = job?.genericRepair, first = batch?.first;
  if (job?.autoResume?.generic !== true || !batch || !first?.terminal || !s.activePair || !s.binding ||
      job.stopRequested || job.conditionalExit || isLegacyExecution(job.plan) || runtime.stopping() ||
      !canAutoResume(job.plan) || batch.binding !== s.bindingVersion || batch.until !== job.validUntil ||
      job.autoResume.until !== batch.until || batch.pair !== pairKey(s.activePair) || s.inBatch ||
      job.pending || job.ioc || job.pendingHedge || job.hedgeCheck || s.rebalance?.pending || s.dividendPosition ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict ||
      s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending') return;
  const { plan } = job, pair = resolvePair(plan);
  if (book.hedgeDisputed(first.text)) return;
  requireTradingPair(pair);
  if (pairModeIssue(pair, plan.mode, plan.makerLeg)) return;
  const opening = plan.action === 'open', maker = resolveMakerLeg(plan), aFirst = maker === 'A';
  const { makerSpec: lead, hedgeSpec: other } = resolveRoleSpecs(pair, maker);
  const { legA, legB } = pair;
  const base = ownedSymbolMap(s.owned, s.ownedBySymbol);
  base[legA.symbol] = batch.beforeA;
  base[legB.symbol] = batch.beforeB;
  const filled = new D(first.filled), remaining = filled.minus(batch.reduced), hedged = new D(batch.hedged);
  const firstMax = new D(aFirst ? batch.maxA : batch.maxB);
  const maxOther = new D(aFirst ? batch.maxB : batch.maxA);
  const prefix = plan.mode === 'maker' ? 'cx-m-' : plan.mode === 'rpi' ? 'cx-r-' : 'cx-f-';
  if (!matchedPairPositions(base, pair) || pairKey(pair) !== batch.pair || intentSymbol(first) !== lead.symbol ||
      first.text !== prefix + batch.batch || first.venue !== lead.venue || !first.id ||
      first.side !== (opening ? openOrderSide(lead.side) : closeOrderSide(lead.side)) || first.reduceOnly === opening ||
      !filled.gt(0) || filled.gt(firstMax) || !firstMax.eq(first.qty) || hedged.lt(0) || !remaining.gt(0) ||
      remaining.gt(filled) || (!opening && !remaining.eq(filled)) || new D(batch.beforeDone).plus(batch.maxA).gt(plan.qty) ||
      new D(batch.maxA).gt(plan.slice) || (opening && !new D(batch.beforeA).abs().eq(new D(job.startOwned ?? '0').plus(batch.beforeDone)))) return;
  const deltaA = aFirst ? remaining : hedged, deltaB = aFirst ? hedged : remaining;
  const expectedA = new D(batch.beforeA).abs().plus(opening ? deltaA : deltaA.neg());
  const expectedB = new D(batch.beforeB).abs().plus(opening ? deltaB : deltaB.neg());
  if (expectedA.lt(0) || expectedB.lt(0) || !expectedA.times(signedFactor(legA.side)).eq(ownedQtyFor(s, legA.symbol)) ||
      !expectedB.times(signedFactor(legB.side)).eq(ownedQtyFor(s, legB.symbol)) ||
      !new D(batch.beforeDone).plus(deltaA).eq(job.done)) return;

  // For notional pairs never invent a missing partial-fill ratio after restart.
  const target = pair.ratioMode === 'qty'
    ? (aFirst ? filled.times(pair.ratio) : filled.div(pair.ratio))
    : batch.target ? new D(batch.target) : filled.eq(firstMax) ? maxOther : null;
  const rollback = opening && (reduce || !remaining.eq(filled));
  const add = opening && !rollback;
  const rejects = batch.routerRejects;
  if (!rollback && (rejects?.length ?? 0) >= MAX_ROUTER_FAILURES) return;
  if (add && pepeOpeningIssue(pair)) return;
  if ((!add && (batch.reductions >= maxReductions || (batch.reductionRefusals ?? 0) >= maxReductions)) ||
      (opening && batch.priorReductions >= maxReductions)) return;
  if ((batch.slices ?? 0) >= MAX_GENERIC_REPAIR_SLICES) {
    throw new ContractError(409, 'repair_slices_exhausted', '自动修复分片次数已达上限，请复核持仓');
  }
  if (!target?.gt(0) && !(rollback && hedged.isZero())) {
    if (add && hedged.isZero()) throw conflict('未取得部分成交的对冲数量');
    return;
  }
  const rollbackGap = () => hedged.isZero() ? remaining : remaining.minus(filled.times(hedged).div(target!));
  const gap = rollback ? rollbackGap() : target!.minus(hedged);
  const leg = rollback ? lead : other;
  if (!gap.gt(0) || (!add && gap.gt(new D(ownedQtyFor(s, leg.symbol)).abs())) ||
      (!rollback && leg.symbol === legA.symbol && new D(job.done).plus(gap).gt(plan.qty)) ||
      (rollback && !hedged.isZero() && !remaining.minus(gap).times(target!).eq(filled.times(hedged)))) return;
  if (add && (target!.gt(maxOther) || s.leverage)) throw conflict('自动补齐超出原批次或杠杆待核对');
  const side = add ? openOrderSide(leg.side) : closeOrderSide(leg.side);
  let rejected: Order | undefined;
  if (!rollback && batch.shrinkNext) {
    const prev = rejects?.at(-1);
    // Read by the full original text, job, scope and binding, not lastOrders.
    // A repair has to leave room for a final legal order under both limits.
    if (!prev || !batch.target || !target!.eq(batch.target) || target!.gt(maxOther) || s.leverage ||
        !hedged.eq(prev.hedged) || (batch.slices ?? 0) + 1 >= MAX_GENERIC_REPAIR_SLICES ||
        (!opening && batch.reductions + 1 >= maxReductions)) return;
    rejected = book.currentMakerExecution('text', prev.text);
    if (!rejected || rejected.id !== prev.id || rejected.text !== prev.text || !isGenericHedgeText(prev.text) ||
        !prev.text.slice(5).startsWith(batch.batch + '-') || rejected.status !== 'FAIL' || !rejected.terminal ||
        rejected.filled !== '0' || rejected.average !== null || rejected.qty !== prev.qty || gap.lt(prev.qty) ||
        rejected.side !== side || rejected.venue !== leg.venue || intentSymbol(rejected) !== leg.symbol ||
        rejected.reduceOnly !== !add || (rejected.orderType ?? 'LIMIT') !== 'LIMIT' ||
        (rejected.tif ?? 'FOK') !== (prev.text.startsWith('cx-i-') ? 'IOC' : 'FOK')) return;
  }
  const api = client(), revision = book.revision;
  if (hasPrivateRead(book)) await runtime.reads.settleJob(job.id, authorize);
  authorize();
  const [quotes, account] = await Promise.all([
    // Repair can reduce an opening leg. Match the actual intent below (reduceOnly: !add).
    market.readPair ? market.readPair(pair, true, false, executionRead(plan, !add)) : market.read(plan.short, true),
    api.account(),
  ]);
  authorize();
  if (book.revision !== revision) throw conflict('自动修复期间账本已变化');
  requireOwned(s, account, now());
  const q = leg.symbol === legA.symbol ? quotes.gate : quotes.short;
  if (q.symbol !== leg.symbol || q.venue !== leg.venue) return;
  const buy = side === 'BUY';
  const rule = q.rule;
  if (!rule || q.halted || quoteErrors(q, now(), add).length ||
      !new D(q.ask!).gt(q.bid!) || !new D(q.bid!).gt(0) || !new D(q.mark!).gt(0) ||
      gap.gt(rule.maxLimit)) {
    throw conflict('自动修复的合约、行情或数量规则不符');
  }
  const leadQuote = aFirst ? quotes.gate : quotes.short;
  // 只在核清原单、归属和规则后判断零头。沿用原目标精确反算，只减不检查开仓最低名义额。
  const untradeable = (size: Decimal, spec: typeof rule) => size.lt(spec.min) || !size.mod(spec.step).isZero();
  const belowMinimum = (reason: string): never => {
    if (!add) throw new ContractError(409, 'repair_dust', '只减零头 ' + gap.toFixed() + ' 不满足合约最小量或步长');
    const back = rollbackGap();
    if (leadQuote.venue === lead.venue && leadQuote.symbol === lead.symbol && leadQuote.rule &&
        !leadQuote.halted && !quoteErrors(leadQuote, now(), false).length && back.gt(0) &&
        untradeable(back, leadQuote.rule)) {
      throw new ContractError(409, 'repair_dust', reason + '，只减零头 ' + back.toFixed() + ' 也不满足合约最小量或步长');
    }
    throw conflict(reason);
  };
  if (untradeable(gap, rule)) belowMinimum('自动修复的数量规则不符（最小量或步长）');
  const slip = new D(plan.slippageBps).div(10_000);
  let limit = buy ? down(new D(q.ask!).times(slip.plus(1)), rule.tick)
    : up(new D(q.bid!).times(new D(1).minus(slip)), rule.tick);
  const sizes = pepeHedge(pair);
  // 与首轮一致，Maker/RPI 成交后按新盘和滑点减险。双 FOK 保留首腿成交锚价。
  if (sizes && !rollback && !isMakerMode(plan.mode)) {
    limit = pepeSecondLimit(sizes, aFirst, first, buy, plan.spreadBps, rule.tick, limit);
  }
  limit = inwardPrice(q, limit, buy);
  const qty = rejected ? down(new D(rejected.qty).div(2), rule.step) : gap;
  if (rejected) {
    const minPx = D.min(limit, buy ? q.ask! : q.bid!);
    if (!qty.gt(0) || !qty.lt(rejected.qty) || [qty, gap.minus(qty)].some(size =>
      size.lt(rule.min) || size.gt(rule.maxLimit) || !size.mod(rule.step).isZero() ||
      (add && rule.minNotional !== null && size.times(minPx).lt(rule.minNotional)) ||
      limitOrderIssue(q, size.toFixed(), limit.toFixed(), !add, side))) return;
  }
  let expires = account.at + 6000;
  let reserve: number | undefined;
  let singleMargin: string | undefined;
  if (add) {
    // Current holdings already include the first fill and any partial hedge.
    // Verify the original ratio, but price only the missing increment.
    if ((lead.venue === 'HYPERLIQUID' && !mainHyperliquidQuote(leadQuote)) ||
        (lead.venue === 'ASTER' && !validAsterQuote(leadQuote)) ||
        account.openBlocked || quotes.gate.symbol !== legA.symbol || quotes.short.symbol !== legB.symbol ||
        quotes.gate.venue !== legA.venue || quotes.short.venue !== legB.venue ||
        !leadQuote.rule || leadQuote.halted || quoteErrors(leadQuote, now(), false).length ||
        !new D(leadQuote.mark!).gt(0) || !new D(leadQuote.ask!).gt(leadQuote.bid!) || !new D(leadQuote.bid!).gt(0) ||
        Math.abs(quotes.gate.at - quotes.short.at) > 2000 ||
        (plan.mode === 'rpi' && leadQuote.rule.supportRpi !== true) ||
        !new D(accountLevFor(account, legA.symbol) ?? '0').eq(plan.legALeverage ?? plan.gateLeverage) ||
        !new D(accountLevFor(account, legB.symbol) ?? '0').eq(plan.legBLeverage ?? plan.shortLeverage)) {
      throw conflict('自动补齐时账户、合约、行情或杠杆已变化');
    }
    const leadCoin = quoteCoinOf(lead.symbol), coin = quoteCoinOf(other.symbol);
    const leadFx = fxRateForCoin(leadCoin, account.assetPrices), fx = fxRateForCoin(coin, account.assetPrices);
    const missingCoin = (c: string | null) => c && c !== 'USDT' && account.assetCoins?.length && !account.assetCoins.includes(c);
    if (!leadFx || !fx || (rule.supportCross === false && missingCoin(coin)) ||
        (leadQuote.rule.supportCross === false && missingCoin(leadCoin))) {
      throw conflict('自动补齐缺少计价币汇率或保证金币种');
    }
    const leadHeld = riskHeld(account, lead.symbol, new D(ownedQtyFor(s, lead.symbol)).abs());
    const leadMax = accountMaxLevFor(account, lead.symbol);
    const leadTier = pickTierForNotional(accountRisksFor(account, lead.symbol) ?? leadQuote.rule.tiers,
      leadHeld.times(leadQuote.mark!).times(leadFx));
    const leadLeverage = new D(accountLevFor(account, lead.symbol)!);
    if (!leadTier || leadMax === null || !leadLeverage.gt(0) ||
        leadLeverage.gt(D.min(leadTier.maxLeverage, leadMax ?? Infinity))) {
      throw conflict('自动补齐时首腿持仓杠杆超限');
    }
    const wholeA = aFirst ? filled : target!, wholeB = aFirst ? target! : filled;
    if (rule.minNotional !== null && qty.times(D.min(limit, buy ? q.ask! : q.bid!)).lt(rule.minNotional)) {
      belowMinimum('自动补齐数量低于最小名义额');
    }
    const expected = computeLegBTargetQty(pair, wholeA, new D(quotes.gate.mark!), new D(quotes.short.mark!),
      new D(aFirst ? leadFx : fx), new D(aFirst ? fx : leadFx), quotes.short.rule!.step);
    if (!wholeA.mod(quotes.gate.rule!.step).isZero() || !expected.eq(wholeB)) {
      throw conflict('自动补齐时原批次配比已变化');
    }
    const held = riskHeld(account, leg.symbol, new D(ownedQtyFor(s, leg.symbol)).abs());
    const leverage = new D(accountLevFor(account, leg.symbol)!);
    const maxLev = held.gt(0) ? accountMaxLevFor(account, leg.symbol) : undefined;
    const tiers = accountRisksFor(account, leg.symbol) ?? rule.tiers;
    const markUsd = new D(q.mark!).times(fx);
    const increment = qty.times(D.max(limit, q.mark!, q.bid!)).times(fx);
    const baseTier = pickTierForNotional(tiers, held.plus(qty).times(markUsd));
    const worstTier = pickTierForNotional(tiers, held.times(markUsd).plus(increment));
    if (!baseTier || !worstTier || maxLev === null || !leverage.gt(0) ||
        leverage.gt(D.min(baseTier.maxLeverage, worstTier.maxLeverage, maxLev ?? Infinity))) {
      throw conflict('自动补齐超出持仓或风险档位杠杆上限');
    }
    if (q.capacity !== null && increment.gt(q.capacity)) throw conflict('自动补齐剩余开仓容量不足');
    reserve = Number(increment.toFixed(2, D.ROUND_UP));
    if (!runtime.checkL205BeforeOpen || !Number.isFinite(reserve) || reserve <= 0) throw conflict('自动补齐额度无法核实');
    const needed = requiredMarginForGenericLeg({
      side, shares: qty, markUsd, limitUsd: limit.times(fx), held, leverage, tiers, feeBps: plan.feeBps,
    });
    singleMargin = needed?.toFixed() ?? String(reserve);
    if (new D(account.available).lt(singleMargin)) throw conflict('自动补齐可用保证金不足');
    expires = Math.min(expires, q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, q.capacityAt + 6000,
      leadQuote.at + 6000, leadQuote.ruleAt + 30_000, leadQuote.markAt + 12_000);
    runtime.priceRisk?.({
      errors: [], waitForSpread: false, expiresAt: expires, batches: 1, step: rule.step,
      next: aFirst ? '0' : qty.toFixed(), nextB: aFirst ? qty.toFixed() : '0',
      gateLimit: aFirst ? first.price : limit.toFixed(), shortLimit: aFirst ? limit.toFixed() : first.price,
      requiredMargin: singleMargin, shortEstimate: null, worstBps: null, open: null, close: null,
      gate: null, short: null, orderIM: null, positionIM: null, positionMM: null,
      roundTripFee: null, roundTripPnl: null, dividendPnl: '0',
    }, quotes, account);
  }
  const fillable = down(fillableWithinLimit(buy ? q.asks : q.bids, limit, buy), rule.step);
  const minFill = add && rule.minNotional !== null
    ? D.max(rule.min, new D(rule.minNotional).div(D.min(limit, buy ? q.ask! : q.bid!)))
    : new D(rule.min);
  if (!limit.gt(0) || !fillable.gt(0) || fillable.lt(D.min(qty, minFill))) {
    throw new RepairDepthError({
      symbol: leg.symbol, side, bookAt: q.at, best: buy ? q.ask! : q.bid!, limit: limit.toFixed(),
      requested: qty.toFixed(), fillable: fillable.toFixed(), minimum: D.min(qty, up(minFill, rule.step)).toFixed(),
    });
  }
  const issue = limitOrderIssue(q, qty.toFixed(), limit.toFixed(), !add, side);
  if (issue) throw conflict(issue);
  // 全场所残腿修复统一发限价 IOC：允许保护价内部分成交并按原批次剩余量续补（有独立分片上限 MAX_GENERIC_REPAIR_SLICES）。
  const intent: Intent = {
    venue: leg.venue, symbol: leg.symbol, side, qty: qty.toFixed(), price: limit.toFixed(), reduceOnly: !add,
    orderType: 'LIMIT', tif: 'IOC',
    text: (rollback ? 'cx-br-' : 'cx-i-') + batch.batch + '-' + randomBytes(8).toString('hex'),
  };
  const release = add ? runtime.checkL205BeforeOpen!(plan, reserve!, true, singleMargin, 'hedge') : undefined;
  try {
    const stream = watchPendingOrder(runtime, job.id, intent.text);
    const order = await submitAndWait(runtime, intent, () => {
      authorize();
      const cur = book.state;
      if (cur.job?.genericRepair?.batch !== batch.batch || cur.job.id !== job.id || cur.bindingVersion !== batch.binding ||
          cur.job.validUntil !== batch.until || cur.job.autoResume?.until !== batch.until || cur.job.autoResume.generic !== true ||
          hasPrivateRead(book) || cur.pendingId || cur.pendingPositive || cur.pendingConflict || cur.pendingIdentityConflict ||
          (rejected && (cur.leverage || cur.job.genericRepair.hedged !== batch.hedged ||
            cur.job.genericRepair.reduced !== batch.reduced || cur.job.genericRepair.target !== batch.target ||
            cur.job.genericRepair.slices !== batch.slices || cur.job.genericRepair.routerRejects?.at(-1)?.text !== rejected.text)) ||
          (cur.job.pending && cur.job.pending.text !== intent.text) || cur.job.ioc || cur.rebalance?.pending ||
          now() >= expires || (api.readBackoff?.() ?? 0) > 0 || quoteErrors(q, now(), add).length ||
          (add ? [quotes.gate, quotes.short] : [q]).some(v => market.isBookCurrent?.(v) === false || market.isMarkCurrent?.(v) === false)) {
        throw conflict('单腿修复条件已变化');
      }
      requireJobWindow(cur.job, now());
      requireOwned(cur, account, now());
    }, { events: stream?.events, secondTarget: rollback ? undefined : target!.toFixed(),
      reduction: !add, hedgeQuote: rollback ? undefined : q }).finally(stream?.detach);
    const after = await readAccountAfterGenericSettled(runtime, api, [{ order, settledAt: now() }],
      ownedSymbolMap(s.owned, s.ownedBySymbol));
    authorize();
    requireOwned(book.state, after, now());
    book.update(d => { d.inBatch = false; });
    if (!new D(order.filled).gt(0)) throw conflict('自动修复委托未成交，继续复核');
    if (!new D(order.filled).eq(gap)) {
      return rollback ? 'partial_reduced' as const : 'partial_hedged' as const;
    }
    return rollback ? 'reduced' as const : 'hedged' as const;
  } finally {
    if (release && !book.state.job?.pending && !book.state.job?.ioc) release();
  }
}

export async function executeAcceptedGenericBalance(
  runtime: Runtime,
  preview: BalancePreview,
  intent: Intent,
  beforeOwnedMap: Readonly<Record<string, string>>,
  guardDispatch: () => void,
  onRejected?: (message: string) => void,
): Promise<
  | { status: 'rejected'; message: string; ruleIssue?: string }
  | { status: 'pending'; message: string }
  | { status: 'done'; matched: boolean; message: string; ruleIssue?: string }
> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const api = runtime.client(guardDispatch);
  const pair = preview.pair!;
  let id: string | undefined;
  try {
    const link = runtime.link;
    const ws = link && link.job === book.state.job?.id && link.binding === book.state.bindingVersion && link.ws.alive
      && link.ws.uid === book.state.binding?.uid && !book.state.job?.plan.dividendMandate &&
      intent.tif === 'IOC' ? link.ws : undefined;
    id = await api.place(intent, watch, ws);
  } catch (error) {
    if (book.blocked || book.state.job?.pending?.text !== intent.text) {
      return { status: 'pending', message: '一键平衡委托状态待核对，已保留原号' };
    }
    if (error instanceof OrderRejected) {
      let rejected = false;
      try {
        await runtime.reads.settle(intent.text, () => {
          if (book.evidence.orderEvidence || book.evidence.pendingId || book.evidence.pendingPositive ||
              hasUnboundPendingCandidate(book.evidence, book.state.pendingAt) ||
              book.evidence.pendingIdentityConflict || book.evidence.pendingConflict) {
            throw conflict('委托拒绝与已见证据不符，保留原号');
          }
          onRejected?.(error.message);
          rejected = true;
        });
      } catch {
        book.update(s => {
          s.job!.status = 'review';
          s.job!.message = '一键平衡拒绝与已见证据不符，保留原号，请核对订单与持仓';
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
        return { status: 'pending', message: '一键平衡拒绝与已见证据不符，保留原号' };
      }
      if (rejected) return { status: 'rejected', message: error.message, ruleIssue: confirmedRuleIssue(error) };
    }
    if (error instanceof OrderEvidence) {
      if (!error.unrelated) watch.record([{}]);
      book.update(s => {
        s.job!.status = 'review';
        s.job!.message = '一键平衡受理回执无法匹配，保留原号，请核对订单与持仓';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return { status: 'pending', message: '一键平衡受理回执无法匹配，保留原号' };
    }
  }
  if (book.blocked || book.state.job?.pending?.text !== intent.text) {
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  if (id && watch.orderId && watch.orderId !== id) {
    watch.record([{ conflict: true }]);
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = '一键平衡受理号与已见委托不符，保留原号，请核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  if (id) watch.record([{ orderId: id }]);
  let order: Order;
  try {
    order = await resolvePendingOrder(runtime, runtime.client());
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '一键平衡结果未确认，请按原编号核对，未重发';
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = reason + '。请核对实际持仓和未决委托';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: reason };
  }
  if (new D(order.filled).isZero()) {
    const msg = '一键平衡 ' + (intent.tif ?? 'FOK') + ' 未成交（' + (order.rejection ?? order.status) + '），仓位无变化，可刷新后重试或调高滑点';
    book.update(s => {
      s.inBatch = false;
      s.job!.status = 'review';
      s.job!.message = msg;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'done', matched: false, message: msg, ruleIssue: confirmedRuleIssue(order) };
  }
  try {
    const post = await readAccountAfterGenericSettled(runtime, runtime.client(), [{ order, settledAt: now() }], beforeOwnedMap);
    requireOwned(book.state, post, now());
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '一键平衡成交后持仓暂未能核实';
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = reason + '。请核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: reason };
  }
  const actionLabel = preview.strategy === 'reduce' ? '只减平仓 ' : '补齐缺失腿 ';
  if (isPairCleanlyMatched(book.state, pair, order)) {
    const bothFlatAfterClose = book.state.job?.plan.action === 'close'
      && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero();
    const doneAfter = new D(book.state.job?.done ?? '0');
    const finished = Boolean(book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
    const msg = '双腿已一键平衡并核实持仓（' + actionLabel + order.filled + '）';
    book.update(s => {
      s.inBatch = false;
      delete s.job!.genericRepair;
      const keepStopped = Boolean(s.job!.stopRequested) || s.job!.status === 'stopped';
      s.job!.status = finished ? 'completed' : keepStopped ? 'stopped' : 'paused';
      s.job!.message = msg;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'done', matched: true, message: msg };
  }
  const msg = '已执行一键平衡（' + actionLabel + order.filled + '），仍有剩余残腿，可继续一键平衡';
  book.update(s => {
    s.inBatch = false;
    s.job!.status = 'review';
    s.job!.message = msg;
    s.job!.nextAt = null;
    s.job!.updatedAt = now();
  });
  return { status: 'done', matched: false, message: msg };
}

export async function reconcileGenericPending(runtime: Runtime): Promise<string> {
  return (await reconcileGenericAccount(runtime)).message;
}

// 允许原号核清二腿，但仓位相等不能消除本批首腿已存的争议。
function checkRecoveredBatch(book: Book, fence: ReturnType<typeof hedgeCloseFence>) {
  const message = disputedFirstMessage(book);
  if (message) throw conflict(message);
  fence?.check();
}

// Only this reconciliation pass may use the post-settlement account to
// transition back to running. Every actual order gets a fresh preflight.
export async function reconcileGenericAccount(runtime: Runtime) {
  const { book, client, now } = runtime;
  const api = client();
  const wasGranted = book.state.job?.autoResume?.generic;
  if (book.state.job?.pending) {
    const beforeOwned = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    const canAutoCancel = isMakerTif(book.state.job.pending.tif)
      && !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict;
    const stream = watchPendingOrder(runtime, book.state.job.id, book.state.job.pending.text);
    const events = stream?.events;
    let order: Order;
    try {
      order = await resolvePendingOrder(runtime, api, canAutoCancel
        ? { waitMs: 5000, cancelNow: true, events }
        : events ? { events } : undefined);
    } finally {
      stream?.detach();
    }
    const fence = hedgeCloseFence(book, wasGranted);
    if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.check);
    const acc = await readAccountAfterGenericSettled(runtime, api, [{ order, settledAt: now() }], beforeOwned);
    checkRecoveredBatch(book, fence);
    requireOwned(book.state, acc, now());
    const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
    const isMatched = !pair || isPairCleanlyMatched(book.state, pair, order);
    const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
    const bothFlatAfterClose = Boolean(
      book.state.job && pair && book.state.job.plan.action === 'close'
      && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
    );
    const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
    book.update(s => {
      s.inBatch = false;
      if (isMatched) delete s.job!.genericRepair;
      const keepStopped = Boolean(s.job!.stopRequested) || s.job!.status === 'stopped';
      s.job!.status = finished ? 'completed' : isMatched ? (keepStopped ? 'stopped' : 'paused') : 'review';
      s.job!.message = finished
        ? `已核清委托 ${order.id}（成交 ${order.filled}），双腿计划已完成`
        : isMatched
          ? (keepStopped
            ? `已核清委托 ${order.id}（成交 ${order.filled}），任务已停止`
            : `已核清委托 ${order.id}（成交 ${order.filled}），请核对两腿持仓后决定继续或对齐`)
          : `已核清委托 ${order.id}（成交 ${order.filled}），当前存在残腿，请对齐或平仓`;
      if (s.job!.status === 'paused') s.job!.message = rejectPause(s.job!) ?? s.job!.message;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { message: `已核清 ${order.id}`, account: acc, revision: book.revision };
  }
  const fence = hedgeCloseFence(book, wasGranted);
  if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.check);
  const acc = await api.account();
  checkRecoveredBatch(book, fence);
  requireOwned(book.state, acc, now());
  const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
  const isMatched = !pair || isPairCleanlyMatched(book.state, pair);
  const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
  const bothFlatAfterClose = Boolean(
    book.state.job && pair && book.state.job.plan.action === 'close'
    && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
    && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
  );
  const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
  book.update(s => {
    s.inBatch = false;
    if (s.job && isMatched) delete s.job.genericRepair;
    if (s.job && s.job.status === 'review') {
      const keepStopped = Boolean(s.job.stopRequested);
      s.job.status = finished ? 'completed' : isMatched ? (keepStopped ? 'stopped' : 'paused') : 'review';
      s.job.message = finished
        ? '实仓与账本一致，双腿计划已完成'
        : isMatched
          ? (keepStopped ? '实仓与账本一致，任务已停止' : '实仓与账本一致，已解除待核状态')
          : '实仓与账本一致，但存在残腿，请对齐或平仓';
      if (s.job.status === 'paused') s.job.message = rejectPause(s.job) ?? s.job.message;
      s.job.nextAt = null;
      s.job.updatedAt = now();
    }
  });
  return { message: isMatched ? '实仓与账本一致' : '实仓与账本一致（存在残腿）', account: acc, revision: book.revision };
}

export function describeLegSign(side: 'LONG' | 'SHORT'): 1 | -1 {
  return signedFactor(side);
}
export type { Book };
