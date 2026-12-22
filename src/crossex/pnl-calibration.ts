import Decimal from '../vendor/decimal.mjs';
import type { AdlState } from './adl.ts';
import type { ExecutionRecord, PendingEvidence } from './ledger.ts';
import {
  accountDetailFor,
  accountPosFor,
  intentSymbol,
  isLegacyKoruPair,
  koreaPair,
  legacyKoruSymbol,
  ownedSymbolMap,
} from './pair.ts';
import {
  isTradingVenue,
  LEGACY_VENUES,
  type Account,
  type Job,
  type LegacyVenue,
  type Order,
  type PairConfig,
  type PositionPnlCalibration,
  type RebalanceState,
} from './types.ts';

const D = Decimal.clone({ precision: 64 });
type Dec = InstanceType<typeof D>;

const ZERO = new D(0);
const EXECUTED_AMOUNT_TOLERANCE = new D('0.001');
const FULL_ENTRY_REL_TOL = new D('0.0005');
const FULL_ENTRY_ABS_TOL = new D('0.0001');
const LINEAR_UPNL_REL_TOL = new D('0.002');
const LINEAR_UPNL_ABS_TOL = new D('1');
const MAX_BACKWARD_AMP = new D('50');
const TIME_SLACK_MS = 2_000;

const FIRST_BATCH_RE = /^(?:koru|cx)-[mrf]-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const HEDGE_BATCH_RE = /^(?:koru|cx)-[ih]-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-[0-9a-f]{16}$/;
const BALANCE_REDUCE_RE = /^(?:koru|cx)-br-/;
const BALANCE_HEDGE_RE = /^(?:koru|cx)-bh-/;
const LEGACY_SYM_SET = new Set<string>(LEGACY_VENUES.map(legacyKoruSymbol));

export interface CalibratePositionPnlInput {
  account: Account | null;
  owned: Readonly<Record<LegacyVenue, string>>;
  ownedBySymbol?: Readonly<Record<string, string>>;
  activePair?: PairConfig;
  job?: Job | null;
  rebalance?: RebalanceState;
  adl?: AdlState;
  blocked?: boolean;
  evidence?: Pick<PendingEvidence, 'pendingPositive' | 'pendingConflict' | 'pendingFill'>;
  iocEvidence?: Pick<PendingEvidence, 'pendingPositive' | 'pendingConflict' | 'pendingFill'>;
  positionIdentitiesBySymbol?: Readonly<Record<string, [string, string]>>;
  executions: readonly ExecutionRecord[];
  executionsTruncated?: boolean;
}

type BalanceKind = 'reduce' | 'hedge';

interface WindowItem {
  symbol: string;
  rowid: number;
  order: Order;
  filled: Dec;
  vwap: Dec;
  isOpen: boolean;
  balKind: BalanceKind | null;
  batchId: string | null;
}

interface UnhedgedLot {
  rowid: number;
  qty: Dec;
  vwap: Dec;
  side: 'BUY' | 'SELL';
}

function safeDec(value: string | number | null | undefined): Dec | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const dec = new D(value);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function normalizeZero(value: Dec): string {
  return value.isZero() ? '0' : value.toFixed();
}

function safeOrderSymbol(order: Partial<Pick<Order, 'venue' | 'symbol'>> | null | undefined): string | null {
  if (!order || typeof order !== 'object') return null;
  try {
    return intentSymbol(order as Pick<Order, 'venue' | 'symbol'>);
  } catch {
    return null;
  }
}

function balanceKind(text: unknown): BalanceKind | null {
  if (typeof text !== 'string') return null;
  if (BALANCE_REDUCE_RE.test(text)) return 'reduce';
  if (BALANCE_HEDGE_RE.test(text)) return 'hedge';
  return null;
}

function batchKey(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const first = text.match(FIRST_BATCH_RE);
  if (first) return first[1]!;
  const hedge = text.match(HEDGE_BATCH_RE);
  return hedge ? hedge[1]! : null;
}

function orderFillEconomics(order: Order): { filled: Dec; vwap: Dec } | null {
  if (!order.terminal) return null;
  const filled = safeDec(order.filled);
  const average = safeDec(order.average);
  if (!filled || !average || filled.lte(0) || average.lte(0)) return null;
  const fallback = filled.mul(average);
  const executed = safeDec(order.executedAmount);
  if (executed && executed.gt(0) && executed.minus(fallback).abs().lte(fallback.mul(EXECUTED_AMOUNT_TOLERANCE))) {
    return { filled, vwap: executed.div(filled) };
  }
  return { filled, vwap: average };
}

function parseCreateTime(raw: string | undefined): { ok: true; ms: number | null } | { ok: false; reason: string } {
  if (raw === undefined || raw === '') return { ok: true, ms: null };
  if (/^\d{13}$/.test(raw)) return { ok: true, ms: Number(raw) };
  return { ok: false, reason: '持仓创建时间格式无效，已按交易所原值展示' };
}

function unavailable(reason: string, repairCount = 0): PositionPnlCalibration {
  return { status: 'unavailable', repairCount, reason };
}

function collectAccountPositions(account: Account): Map<string, Dec> {
  const map = new Map<string, Dec>();
  for (const [sym, raw] of Object.entries(account.positionsBySymbol ?? {})) {
    const qty = safeDec(raw);
    if (qty && !qty.isZero()) map.set(sym, qty);
  }
  for (const venue of LEGACY_VENUES) {
    const sym = legacyKoruSymbol(venue);
    if (map.has(sym)) continue;
    const qty = safeDec(accountPosFor(account, sym));
    if (qty && !qty.isZero()) map.set(sym, qty);
  }
  return map;
}

function resolveEqualQtyPartner(
  sym: string,
  positions: ReadonlyMap<string, Dec>,
  ownedMap: Readonly<Record<string, string>>,
  activePair?: PairConfig,
  job?: Job | null,
): { ok: true; partner: string | null } | { ok: false; reason: string } {
  const pair = job?.plan.pair ?? activePair;
  if (pair && (pair.legA.symbol === sym || pair.legB.symbol === sym)) {
    const ratio = safeDec(pair.ratio);
    if (
      pair.ratioMode !== 'qty'
      || !ratio
      || !ratio.eq(1)
      || pair.navQtyRatio
      || pair.indexQtyRatio
      || koreaPair(pair)
      || pair.legA.side === pair.legB.side
    ) {
      return { ok: false, reason: '非等量组合暂不支持单腿盈亏校准，已按交易所原值展示' };
    }
    const other = pair.legA.symbol === sym ? pair.legB : pair.legA;
    if (!isTradingVenue(other.venue) || other.symbol === sym) {
      return { ok: false, reason: '对侧腿不可交易或合约相同，已按交易所原值展示' };
    }
    if (!isLegacyKoruPair(pair)) {
      return { ok: true, partner: other.symbol };
    }
  }
  if (LEGACY_SYM_SET.has(sym)) {
    const hasNonLegacyActive = [
      ...positions.keys(),
      ...Object.entries(ownedMap)
        .filter(([, v]) => {
          const d = safeDec(v);
          return Boolean(d && !d.isZero());
        })
        .map(([k]) => k),
    ].some(s => !LEGACY_SYM_SET.has(s));
    if (hasNonLegacyActive) {
      return { ok: false, reason: '存在非默认组合持仓，无法确定配对归属，已按交易所原值展示' };
    }
    const gateSym = legacyKoruSymbol('GATE');
    const bnSym = legacyKoruSymbol('BINANCE');
    const okxSym = legacyKoruSymbol('OKX');
    if (sym === bnSym || sym === okxSym) {
      return { ok: true, partner: gateSym };
    }
    const activeShorts = [bnSym, okxSym].filter(s => {
      const accQty = positions.get(s);
      const ownQty = safeDec(ownedMap[s]);
      return Boolean((accQty && !accQty.isZero()) || (ownQty && !ownQty.isZero()));
    });
    if (activeShorts.length > 1) {
      return { ok: false, reason: '存在多个活跃空腿，无法确定配对归属，已按交易所原值展示' };
    }
    if (activeShorts.length === 1) return { ok: true, partner: activeShorts[0]! };
    if (job?.plan.short === 'BINANCE' || job?.plan.short === 'OKX') {
      return { ok: true, partner: legacyKoruSymbol(job.plan.short) };
    }
    if (pair && isLegacyKoruPair(pair)) {
      return { ok: true, partner: pair.legB.symbol };
    }
    return { ok: true, partner: bnSym };
  }
  return { ok: false, reason: '当前合约未匹配到活跃等量配对，已按交易所原值展示' };
}

function extractSymbolWindow(
  sym: string,
  qNow: Dec,
  createdMs: number | null,
  executions: readonly ExecutionRecord[],
): { ok: true; window: WindowItem[]; fullHistory: boolean } | { ok: false; reason: string } {
  const dir = qNow.gt(0) ? 1 : -1;
  const symRows: ExecutionRecord[] = [];
  for (const row of executions) {
    if (safeOrderSymbol(row.order) !== sym) continue;
    const filled = safeDec(row.order.filled);
    if (!filled || filled.isZero()) continue;
    symRows.push(row);
  }
  let q = qNow;
  let fullHistory = false;
  const reversed: WindowItem[] = [];
  for (let i = symRows.length - 1; i >= 0; i--) {
    const row = symRows[i]!;
    if (typeof row.order.at !== 'number' || !Number.isFinite(row.order.at)) {
      return { ok: false, reason: '持仓历史成交缺少有效时间戳，已按交易所原值展示' };
    }
    if (createdMs !== null && row.order.at < createdMs - TIME_SLACK_MS) {
      break;
    }
    if (row.order.side !== 'BUY' && row.order.side !== 'SELL') {
      return { ok: false, reason: '持仓历史成交缺少有效方向，已按交易所原值展示' };
    }
    const econ = orderFillEconomics(row.order);
    if (!econ) {
      return { ok: false, reason: '持仓历史成交缺少有效均价或尚未终态，已按交易所原值展示' };
    }
    const dq = row.order.side === 'BUY' ? econ.filled : econ.filled.neg();
    const isOpen = dq.mul(dir).gt(0);
    if (isOpen && row.order.reduceOnly) {
      return { ok: false, reason: '持仓历史中加仓委托带有只减标记，已按交易所原值展示' };
    }
    if (!isOpen && !row.order.reduceOnly) {
      return { ok: false, reason: '持仓历史中减仓委托缺少只减标记，已按交易所原值展示' };
    }
    const qPrev = q.minus(dq);
    if (qPrev.mul(dir).lt(0)) {
      return { ok: false, reason: '持仓历史出现跨零翻转，已按交易所原值展示' };
    }
    reversed.push({
      symbol: sym,
      rowid: row.rowid,
      order: row.order,
      filled: econ.filled,
      vwap: econ.vwap,
      isOpen,
      balKind: balanceKind(row.order.text),
      batchId: batchKey(row.order.text),
    });
    q = qPrev;
    if (q.isZero()) {
      fullHistory = true;
      break;
    }
  }
  reversed.reverse();
  return { ok: true, window: reversed, fullHistory };
}

function hasInFlightActivity(
  symbols: ReadonlySet<string>,
  input: CalibratePositionPnlInput,
): boolean {
  const { account, job, rebalance, evidence, iocEvidence } = input;
  const pendingSym = safeOrderSymbol(job?.pending);
  if (job?.pending && pendingSym && symbols.has(pendingSym)) {
    const makerFilled = safeDec(job.makerFilled);
    const pendingFill = safeDec(evidence?.pendingFill);
    if (
      (makerFilled && makerFilled.gt(0))
      || (pendingFill && pendingFill.gt(0))
      || evidence?.pendingPositive
      || evidence?.pendingConflict
    ) {
      return true;
    }
  }
  const iocSym = safeOrderSymbol(job?.ioc);
  if (job?.ioc && iocSym && symbols.has(iocSym)) {
    const iocFill = safeDec(iocEvidence?.pendingFill);
    if ((iocFill && iocFill.gt(0)) || iocEvidence?.pendingPositive || iocEvidence?.pendingConflict) {
      return true;
    }
  }
  const rebSym = rebalance?.pending ? (rebalance.pending.intent.symbol ?? safeOrderSymbol(rebalance.pending.intent)) : null;
  if (rebSym && symbols.has(rebSym)) {
    return true;
  }
  for (const openOrder of account?.openOrders ?? []) {
    const openSym = safeOrderSymbol(openOrder);
    if (!openSym || !symbols.has(openSym)) continue;
    const filled = safeDec(openOrder.filled);
    if (filled && filled.gt(0)) return true;
  }
  return false;
}

function hasUnrecordedWindowEvent(
  symbols: ReadonlySet<string>,
  floorAt: number,
  input: CalibratePositionPnlInput,
): string | null {
  const { adl, rebalance } = input;
  if (adl) {
    if (adl.incident && symbols.has(adl.incident.symbol) && adl.incident.at >= floorAt) {
      return '本轮持仓包含 ADL 事件，已按交易所原值展示';
    }
    for (const order of adl.seen) {
      if (symbols.has(order.symbol) && order.at >= floorAt) {
        return '本轮持仓包含 ADL 减仓记录，已按交易所原值展示';
      }
    }
  }
  if (rebalance) {
    if (typeof rebalance.lastAutoAt === 'number' && Number.isFinite(rebalance.lastAutoAt) && rebalance.lastAutoAt >= floorAt) {
      return '本轮持仓包含调仓记录，已按交易所原值展示';
    }
    const last = rebalance.lastResult;
    if (last && typeof last.at === 'number' && Number.isFinite(last.at) && last.at >= floorAt) {
      return '本轮持仓包含调仓记录，已按交易所原值展示';
    }
  }
  return null;
}

function stackTotal(stack: readonly UnhedgedLot[]): Dec {
  let sum = ZERO;
  for (const lot of stack) sum = sum.plus(lot.qty);
  return sum;
}

function popLifo(stack: UnhedgedLot[], amount: Dec): UnhedgedLot[] | null {
  let remaining = amount;
  const popped: UnhedgedLot[] = [];
  while (remaining.gt(0)) {
    const top = stack[stack.length - 1];
    if (!top) return null;
    if (top.qty.lte(remaining)) {
      popped.push(stack.pop()!);
      remaining = remaining.minus(top.qty);
    } else {
      top.qty = top.qty.minus(remaining);
      popped.push({ rowid: top.rowid, qty: remaining, vwap: top.vwap, side: top.side });
      remaining = ZERO;
    }
  }
  return popped;
}

function allocateUnhedgedByBatch(
  sym: string,
  partnerSym: string,
  symWindow: readonly WindowItem[],
  partnerWindow: readonly WindowItem[],
  executions: readonly ExecutionRecord[],
): { ok: true; unhedgedByRowid: Map<number, Dec> } | { ok: false; reason: string } {
  const neededBatches = new Set<string>();
  const windowRowids = new Set<number>();
  for (const item of symWindow) {
    windowRowids.add(item.rowid);
    if (item.balKind !== null) continue;
    if (!item.batchId) {
      return { ok: false, reason: '存在无法归属批次的历史委托，已按交易所原值展示' };
    }
    neededBatches.add(`${item.batchId}:${item.order.reduceOnly ? 'close' : 'open'}`);
  }
  for (const item of partnerWindow) {
    windowRowids.add(item.rowid);
    if (item.balKind !== null) continue;
    if (!item.batchId) {
      return { ok: false, reason: '对侧存在无法归属批次的历史委托，已按交易所原值展示' };
    }
    neededBatches.add(`${item.batchId}:${item.order.reduceOnly ? 'close' : 'open'}`);
  }

  type BatchOrder = { rowid: number; filled: Dec; side: 'BUY' | 'SELL' };
  const groups = new Map<string, { symItems: BatchOrder[]; partnerItems: BatchOrder[] }>();
  for (const row of executions) {
    const rowSym = safeOrderSymbol(row.order);
    if (rowSym !== sym && rowSym !== partnerSym) continue;
    if (balanceKind(row.order.text) !== null) continue;
    const bid = batchKey(row.order.text);
    if (!bid) continue;
    const key = `${bid}:${row.order.reduceOnly ? 'close' : 'open'}`;
    if (!neededBatches.has(key)) continue;
    const filled = safeDec(row.order.filled);
    if (!filled || filled.lte(0)) continue;
    if (!row.order.terminal) {
      return { ok: false, reason: '关联批次存在未终态历史委托，已按交易所原值展示' };
    }
    let group = groups.get(key);
    if (!group) { group = { symItems: [], partnerItems: [] }; groups.set(key, group); }
    const entry: BatchOrder = { rowid: row.rowid, filled, side: row.order.side };
    if (rowSym === sym) group.symItems.push(entry);
    else group.partnerItems.push(entry);
  }

  const unhedgedByRowid = new Map<number, Dec>();
  for (const { symItems, partnerItems } of groups.values()) {
    if (symItems.length && partnerItems.length) {
      const symSide = symItems[0]!.side;
      const partnerSide = partnerItems[0]!.side;
      if (
        symItems.some(i => i.side !== symSide)
        || partnerItems.some(i => i.side !== partnerSide)
        || symSide === partnerSide
      ) {
        return { ok: false, reason: '同批次双腿成交方向冲突，已按交易所原值展示' };
      }
    }
    const symTotal = symItems.reduce((acc, i) => acc.plus(i.filled), ZERO);
    const partnerTotal = partnerItems.reduce((acc, i) => acc.plus(i.filled), ZERO);
    const matched = D.min(symTotal, partnerTotal);
    let rem = matched;
    for (const item of symItems) {
      const take = D.min(item.filled, rem);
      rem = rem.minus(take);
      if (windowRowids.has(item.rowid)) unhedgedByRowid.set(item.rowid, item.filled.minus(take));
    }
    rem = matched;
    for (const item of partnerItems) {
      const take = D.min(item.filled, rem);
      rem = rem.minus(take);
      if (windowRowids.has(item.rowid)) unhedgedByRowid.set(item.rowid, item.filled.minus(take));
    }
  }
  return { ok: true, unhedgedByRowid };
}

function calibrateSingleSymbol(
  sym: string,
  qNow: Dec,
  positions: ReadonlyMap<string, Dec>,
  ownedMap: Readonly<Record<string, string>>,
  input: CalibratePositionPnlInput,
): PositionPnlCalibration | undefined {
  const { account, positionIdentitiesBySymbol, executions } = input;
  if (!account) return undefined;

  const createdParsed = parseCreateTime(positionIdentitiesBySymbol?.[sym]?.[1]);
  const createdMs = createdParsed.ok ? createdParsed.ms : null;

  // Quick pre-scan: even if create_time is invalid, only report unavailable if this symbol has balance orders.
  const hasAnyBalanceOrder = executions.some(
    row => safeOrderSymbol(row.order) === sym && balanceKind(row.order?.text) !== null && (safeDec(row.order?.filled)?.gt(0) ?? false),
  );
  if (!hasAnyBalanceOrder) return undefined;
  if (!createdParsed.ok) return unavailable(createdParsed.reason);

  const symExtract = extractSymbolWindow(sym, qNow, createdMs, executions);
  if (!symExtract.ok) return unavailable(symExtract.reason);
  const { window: symWindow, fullHistory } = symExtract;

  const balanceOrdersInWindow = symWindow.filter(item => item.balKind !== null);
  if (balanceOrdersInWindow.length === 0) return undefined;

  if (input.executionsTruncated) {
    return unavailable('本地成交记录已截断，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  if (input.blocked) {
    return unavailable('执行账本暂不可写，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  const partnerRes = resolveEqualQtyPartner(sym, positions, ownedMap, input.activePair, input.job);
  if (!partnerRes.ok || !partnerRes.partner) {
    return unavailable(partnerRes.ok ? '未找到等量配对腿，已按交易所原值展示' : partnerRes.reason, balanceOrdersInWindow.length);
  }
  const partnerSym = partnerRes.partner;

  // Verify account real positions match owned ledger on both legs of the pair.
  const ownSymQty = safeDec(ownedMap[sym]) ?? ZERO;
  if (!ownSymQty.eq(qNow)) {
    return unavailable('实仓与本模块记录不一致，已按交易所原值展示', balanceOrdersInWindow.length);
  }
  const partnerAccQty = positions.get(partnerSym) ?? ZERO;
  const partnerOwnQty = safeDec(ownedMap[partnerSym]) ?? ZERO;
  if (!partnerOwnQty.eq(partnerAccQty)) {
    return unavailable('对侧实仓与本模块记录不一致，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  const pairSyms = new Set<string>([sym, partnerSym]);
  if (hasInFlightActivity(pairSyms, input)) {
    return unavailable('存在在途成交或待核委托，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  const symFirstAt = symWindow[0]!.order.at;
  const windowFloorAt = createdMs !== null
    ? createdMs - TIME_SLACK_MS
    : fullHistory && typeof symFirstAt === 'number' && Number.isFinite(symFirstAt)
      ? symFirstAt - TIME_SLACK_MS
      : Number.NEGATIVE_INFINITY;
  const unrecordedReason = hasUnrecordedWindowEvent(pairSyms, windowFloorAt, input);
  if (unrecordedReason) {
    return unavailable(unrecordedReason, balanceOrdersInWindow.length);
  }

  const detail = accountDetailFor(account, sym);
  const entryNow = safeDec(detail?.entryPrice);
  const uNow = safeDec(detail?.unrealizedPnl);
  if (!entryNow || entryNow.lte(0) || !uNow) {
    return unavailable('交易所持仓均价或浮盈字段缺失，已按交易所原值展示', balanceOrdersInWindow.length);
  }
  const markNow = safeDec(detail?.markPrice);
  if (!markNow || markNow.lte(0)) {
    return unavailable('交易所持仓标记价缺失，无法校验线性浮盈口径，已按交易所原值展示', balanceOrdersInWindow.length);
  }
  const expectedU = qNow.mul(markNow.minus(entryNow));
  const tol = D.max(LINEAR_UPNL_ABS_TOL, qNow.abs().mul(markNow).mul(LINEAR_UPNL_REL_TOL));
  if (uNow.minus(expectedU).abs().gt(tol)) {
    return unavailable('合约浮盈口径与线性公式不符，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  let partnerWindow: WindowItem[] = [];
  if (!partnerAccQty.isZero()) {
    const partnerCreatedParsed = parseCreateTime(positionIdentitiesBySymbol?.[partnerSym]?.[1]);
    if (!partnerCreatedParsed.ok) return unavailable(partnerCreatedParsed.reason, balanceOrdersInWindow.length);
    const partnerExtract = extractSymbolWindow(partnerSym, partnerAccQty, partnerCreatedParsed.ms, executions);
    if (!partnerExtract.ok) return unavailable('对侧' + partnerExtract.reason, balanceOrdersInWindow.length);
    partnerWindow = partnerExtract.window;
  }

  // Ensure partnerWindow covers every filled partner execution occurring during sym's lifecycle.
  const symFirstRowid = symWindow[0]!.rowid;
  const partnerWindowRowids = new Set(partnerWindow.map(item => item.rowid));
  const missingPartnerFill = executions.some(row => {
    if (row.rowid < symFirstRowid || partnerWindowRowids.has(row.rowid)) return false;
    if (safeOrderSymbol(row.order) !== partnerSym) return false;
    const filled = safeDec(row.order.filled);
    return !filled || filled.gt(0);
  });
  if (missingPartnerFill) {
    return unavailable('对侧生命周期不完整，无法核验跨腿平衡归属，已按交易所原值展示', balanceOrdersInWindow.length);
  }

  const batchAlloc = allocateUnhedgedByBatch(sym, partnerSym, symWindow, partnerWindow, executions);
  if (!batchAlloc.ok) return unavailable(batchAlloc.reason, balanceOrdersInWindow.length);
  const { unhedgedByRowid } = batchAlloc;

  const timeline = [...symWindow, ...partnerWindow].sort((a, b) => a.rowid - b.rowid);
  const unhedgedOpen: Record<string, UnhedgedLot[]> = { [sym]: [], [partnerSym]: [] };
  const unhedgedClose: Record<string, UnhedgedLot[]> = { [sym]: [], [partnerSym]: [] };
  const cancelQtyByRowid = new Map<number, Dec>();
  let repairCount = 0;
  let cancelledQty = ZERO;
  let repairRealizedPnl = ZERO;

  for (const item of timeline) {
    const leg = item.symbol;
    const other = leg === sym ? partnerSym : sym;
    if (item.balKind === null) {
      const rem = unhedgedByRowid.get(item.rowid) ?? ZERO;
      if (rem.gt(0)) {
        const targetStack = item.isOpen ? unhedgedOpen[leg]! : unhedgedClose[leg]!;
        targetStack.push({ rowid: item.rowid, qty: rem, vwap: item.vwap, side: item.order.side });
      }
      continue;
    }

    if ((item.balKind === 'reduce') !== !item.isOpen) {
      return unavailable('单腿平衡委托方向与只减标记矛盾，已按交易所原值展示', balanceOrdersInWindow.length);
    }
    const ownStack = item.balKind === 'reduce' ? unhedgedOpen[leg]! : unhedgedClose[leg]!;
    const oppStack = item.balKind === 'reduce' ? unhedgedClose[other]! : unhedgedOpen[other]!;
    const ownAvail = stackTotal(ownStack);
    const oppAvail = stackTotal(oppStack);

    if (ownAvail.gt(0) && oppAvail.gt(0)) {
      return unavailable('单腿平衡归属存在歧义，已按交易所原值展示', balanceOrdersInWindow.length);
    }
    if (ownAvail.gte(item.filled)) {
      const popped = popLifo(ownStack, item.filled);
      if (!popped) return unavailable('单腿平衡匹配失败，已按交易所原值展示', balanceOrdersInWindow.length);
      for (const lot of popped) {
        if (item.order.side === lot.side) {
          return unavailable('单腿平衡与前置单腿方向冲突，已按交易所原值展示', balanceOrdersInWindow.length);
        }
      }
      if (leg === sym) {
        cancelQtyByRowid.set(item.rowid, (cancelQtyByRowid.get(item.rowid) ?? ZERO).plus(item.filled));
        repairCount += 1;
        cancelledQty = cancelledQty.plus(item.filled);
        for (const lot of popped) {
          cancelQtyByRowid.set(lot.rowid, (cancelQtyByRowid.get(lot.rowid) ?? ZERO).plus(lot.qty));
          const sellPx = item.order.side === 'SELL' ? item.vwap : lot.vwap;
          const buyPx = item.order.side === 'BUY' ? item.vwap : lot.vwap;
          repairRealizedPnl = repairRealizedPnl.plus(lot.qty.mul(sellPx.minus(buyPx)));
        }
      }
    } else if (ownAvail.isZero() && oppAvail.gte(item.filled)) {
      // Catch-up balance on opposite leg (Case 2 / Case 3): no MWA distortion on `leg`.
      const popped = popLifo(oppStack, item.filled);
      if (!popped) return unavailable('对侧单腿平衡匹配失败，已按交易所原值展示', balanceOrdersInWindow.length);
      for (const lot of popped) {
        if (item.order.side === lot.side) {
          return unavailable('对侧单腿平衡与前置单腿方向冲突，已按交易所原值展示', balanceOrdersInWindow.length);
        }
      }
    } else {
      return unavailable(
        leg === sym
          ? '单腿平衡缺少对应的前置单腿记录，已按交易所原值展示'
          : '对侧单腿平衡记录不完整，已按交易所原值展示',
        balanceOrdersInWindow.length,
      );
    }
  }

  // All balance orders on `sym` were catch-up legs (Case 2 / Case 3), zero self-cancelling distortion.
  if (repairCount === 0) return undefined;

  const absQNow = qNow.abs();
  let calibratedEntry: Dec;
  let mode: 'full' | 'reverse';

  if (fullHistory) {
    // Mode A: Full-cycle verification from 0 -> Q_now against raw exchange entry price.
    let simQ = ZERO;
    let simE = ZERO;
    for (const item of symWindow) {
      if (item.isOpen) {
        const nextQ = simQ.plus(item.filled);
        simE = simQ.isZero() ? item.vwap : simQ.mul(simE).plus(item.filled.mul(item.vwap)).div(nextQ);
        simQ = nextQ;
      } else {
        simQ = simQ.minus(item.filled);
        if (simQ.lte(0)) return unavailable('完整历史复算触零，已按交易所原值展示', repairCount);
      }
    }
    const entryTol = D.max(FULL_ENTRY_ABS_TOL, entryNow.mul(FULL_ENTRY_REL_TOL));
    if (!simQ.eq(absQNow) || simE.minus(entryNow).abs().gt(entryTol)) {
      return unavailable('本地成交复算均价与交易所不符，可能含外部成交，已按交易所原值展示', repairCount);
    }

    let calQ = ZERO;
    let calE = ZERO;
    for (const item of symWindow) {
      const cancelled = cancelQtyByRowid.get(item.rowid) ?? ZERO;
      const eff = item.filled.minus(cancelled);
      if (eff.lt(0)) return unavailable('单腿抵消数量异常，已按交易所原值展示', repairCount);
      if (eff.isZero()) continue;
      if (item.isOpen) {
        const nextQ = calQ.plus(eff);
        calE = calQ.isZero() ? item.vwap : calQ.mul(calE).plus(eff.mul(item.vwap)).div(nextQ);
        calQ = nextQ;
      } else {
        calQ = calQ.minus(eff);
        if (calQ.lte(0)) return unavailable('正向校准重放触零，已按交易所原值展示', repairCount);
      }
    }
    if (!calQ.eq(absQNow) || calE.lte(0)) {
      return unavailable('完整校准重放结果异常，已按交易所原值展示', repairCount);
    }
    calibratedEntry = calE;
    mode = 'full';
  } else {
    // Mode B: Partial-history backward inversion to the earliest cancelled event, then forward calibrated replay.
    const earliestIdx = symWindow.findIndex(item => (cancelQtyByRowid.get(item.rowid) ?? ZERO).gt(0));
    if (earliestIdx < 0) return undefined;

    let invQ = absQNow;
    let invE = entryNow;
    let backAmp = new D(1);
    for (let i = symWindow.length - 1; i >= earliestIdx; i--) {
      const item = symWindow[i]!;
      if (item.isOpen) {
        const prevQ = invQ.minus(item.filled);
        if (prevQ.lte(0)) {
          return unavailable('存量仓位倒推触零，无法唯一还原单腿前均价，已按交易所原值展示', repairCount);
        }
        const prevE = invQ.mul(invE).minus(item.filled.mul(item.vwap)).div(prevQ);
        if (prevE.lte(0)) {
          return unavailable('存量仓位倒推均价异常，已按交易所原值展示', repairCount);
        }
        backAmp = backAmp.mul(invQ.div(prevQ));
        if (backAmp.gt(MAX_BACKWARD_AMP)) {
          return unavailable('存量仓位倒推误差放大超限，已按交易所原值展示', repairCount);
        }
        invQ = prevQ;
        invE = prevE;
      } else {
        invQ = invQ.plus(item.filled);
      }
    }

    let calQ = invQ;
    let calE = invE;
    for (let i = earliestIdx; i < symWindow.length; i++) {
      const item = symWindow[i]!;
      const cancelled = cancelQtyByRowid.get(item.rowid) ?? ZERO;
      const eff = item.filled.minus(cancelled);
      if (eff.lt(0)) return unavailable('单腿抵消数量异常，已按交易所原值展示', repairCount);
      if (eff.isZero()) continue;
      if (item.isOpen) {
        const nextQ = calQ.plus(eff);
        calE = calQ.mul(calE).plus(eff.mul(item.vwap)).div(nextQ);
        calQ = nextQ;
      } else {
        calQ = calQ.minus(eff);
        if (calQ.lte(0)) return unavailable('正向校准重放触零，已按交易所原值展示', repairCount);
      }
    }
    if (!calQ.eq(absQNow) || calE.lte(0)) {
      return unavailable('存量校准重放结果异常，已按交易所原值展示', repairCount);
    }
    calibratedEntry = calE;
    mode = 'reverse';
  }

  // Exact uPnL shift preserving exchange internal mark precision:
  // Long (qNow > 0): (M - E_adj) - (M - E_now) = E_now - E_adj  => qNow * (E_now - E_adj)
  // Short (qNow < 0): (E_adj - M) - (E_now - M) = E_adj - E_now => qNow * (E_now - E_adj)
  const pnlDelta = qNow.mul(entryNow.minus(calibratedEntry));
  const calibratedUpnl = uNow.plus(pnlDelta);

  return {
    status: 'adjusted',
    entryPrice: normalizeZero(calibratedEntry.toDecimalPlaces(12)),
    unrealizedPnl: normalizeZero(calibratedUpnl.toDecimalPlaces(8)),
    pnlDelta: normalizeZero(pnlDelta.toDecimalPlaces(8)),
    repairRealizedPnl: normalizeZero(repairRealizedPnl.toDecimalPlaces(8)),
    repairCount,
    cancelledQty: normalizeZero(cancelledQty),
    mode,
  };
}

export function calibratePositionPnl(input: CalibratePositionPnlInput): Record<string, PositionPnlCalibration> | undefined {
  const { account } = input;
  if (!account) return undefined;
  const positions = collectAccountPositions(account);
  if (positions.size === 0) return undefined;
  const ownedMap = ownedSymbolMap(input.owned, input.ownedBySymbol);

  let result: Record<string, PositionPnlCalibration> | undefined;
  for (const [sym, qNow] of positions) {
    const cal = calibrateSingleSymbol(sym, qNow, positions, ownedMap, input);
    if (!cal) continue;
    result ??= {};
    result[sym] = cal;
  }
  return result;
}
