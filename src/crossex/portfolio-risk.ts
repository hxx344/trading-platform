import { pepeHedge } from './pepe.ts';
import { AdlPeerBusy, completeAccountLists, makerBase, truncatedPositionList } from './client.ts';
import { batchPositions } from './batch-positions.ts';
import { batchBelongsTo, eligibleResumeJob, isPairCleanlyMatched, matchesBatchLead } from './batch-rules.ts';
import { active, D, isFlat, requireJobWindow } from './guards.ts';
import { conflict, digest, type Ledger, type LedgerStore, type RecentExecutions } from './ledger.ts';
import { leverageConflictMessage, leverageReserveConflict, leverageSymbol } from './leverage-conflicts.ts';
import { accountDetailFor, accountPosFor, canAutoResume, closeOrderSide, fxRateForCoin, intentSymbol, isLegacyExecution,
  isLegacyKoruPair, ownedQtyFor, ownedSymbolMap, pairKey, quoteCoinOf, resolveMakerLeg, resolvePair,
  resolveRoleSpecs, signedFactor, supportsMinSpread } from './pair.ts';
import { defaultLimits, portfolioErrors as error } from './portfolio-policy.ts';
import { projectAccount } from './portfolio-account.ts';
import { isGenericChildOrder, type Account, type Intent, type PairConfig, type PortfolioRow, type PortfolioView } from './types.ts';
import type { Market } from './market.ts';
import type { Pricing } from './pricing.ts';
import { groupPnlUsd } from './portfolio-cost.ts';
import { computePortfolioEntryBasis } from './portfolio-entry.ts';

export const currentPair = (s: Ledger) => s.activePair ?? (s.job ? resolvePair(s.job.plan) : undefined);
export const unsettled = (s: Ledger) => Boolean(s.inBatch || s.job?.pending || s.job?.ioc || s.job?.pendingHedge ||
  s.rebalance?.pending || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending');
export const occupied = (s: Ledger) => !!(active(s) || unsettled(s) || s.leverage || s.adl?.arm ||
  s.rebalance?.config.enabled || !isFlat(s.owned, s.ownedBySymbol));
export const legs = (p: PairConfig) => [p.legA, p.legB];
const overlaps = (a: PairConfig, b: PairConfig) => legs(a).some(x => legs(b).some(y => x.symbol === y.symbol));
const fresh = (at: number, now: number) => at <= now && at > now - 6000;

// notice 保存的是上一次核仓回执。仅识别两种完整成功回执，其他警告和账本原文保持不变。
// 此处的账户必须已经按组分仓。当前读数只能提示反证，不能据此认领实仓或解除争议。
export function reconciliationNotice(s: Ledger, pair: PairConfig, account?: Account | null, disputedOrder = false, unallocated = false) {
  if (s.notice !== '实仓与账本一致' && s.notice !== '实仓与账本一致（存在残腿）') return s.notice;
  const job = s.job, batch = job?.genericRepair;
  const dispute = disputedOrder || s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict ||
    s.iocEvidence?.pendingIdentityConflict || s.rebalance?.pending?.conflict ||
    (s.inBatch && (s.hedgeVeto?.confirmedConflict || s.hedgeVeto?.hardConflict || s.hedgeVeto?.missingProgress) && s.hedgeVeto.batch === batch?.batch);
  const residual = !isPairCleanlyMatched(s, pair);
  let issue: string | undefined;
  if (account !== undefined) {
    if (!account && unallocated) {
      issue = '实仓归属待核';
    } else if (!account || account.uid !== s.binding?.uid || !completeAccountLists(account)) {
      issue = '实仓读数不可用，请刷新核对';
    } else if (legs(pair).some(l => !new D(accountPosFor(account, l.symbol)).eq(ownedQtyFor(s, l.symbol)))) {
      issue = '实仓数量与账本不符，请核对原仓';
    } else if (job && batch?.positions) {
      const saved = batch.positions, live = batchPositions(account, job, batch.batch, s.bindingVersion);
      if (live.scope !== saved.scope || (['a', 'b'] as const).some(k => saved[k] && saved[k] !== live[k])) {
        issue = '持仓身份已变化或缺失，请核对原仓';
      }
    }
  }
  const pending = unsettled(s) || job?.status === 'review';
  if (!issue && !residual && !dispute && !pending) return '上次核对时实仓与账本一致';
  const ownership = residual ? '本组账本存在残腿' :
    pair.ratioMode === 'qty' ? '本组账本两腿配比一致' : '本组账本未见未配对腿';
  const progress = batch?.target && !new D(batch.hedged).eq(batch.target) ? '对冲进度未齐。' : '';
  const order = dispute ? '原单成交有争议，请核对逐笔成交。' : pending ? '本批原单待核。' : '';
  return ownership + '，' + (issue ?? '实仓归属待核') + '。' + progress + order;
}

type Amount = InstanceType<typeof D>;
type Release = (() => void) & { renew?: () => boolean; reservationId?: string };
interface Snapshot { at: number; margin: Amount; gross: Amount; available: Amount }

type PositionObservation = {
  held: boolean;
  stateEpoch: number;
  lastHeld?: [string, string];
  segment?: Readonly<{ epoch: number; complete: boolean }>;
  epoch: number;
};
type PositionHistory = { binding: string; uid: string; legs: Map<string, PositionObservation> };
const positionHistory = new WeakMap<LedgerStore, PositionHistory>();

function observedPosition(store: LedgerStore, symbol: string) {
  const s = store.rows.get('primary')?.state, seen = positionHistory.get(store);
  if (seen && seen.binding === s?.bindingVersion && seen.uid === s.binding?.uid) return seen.legs.get(symbol);
}

export function positionEpoch(store: LedgerStore, symbol: string): number {
  return observedPosition(store, symbol)?.epoch ?? 0;
}

export function positionSeen(store: LedgerStore, symbol: string): boolean {
  return !!observedPosition(store, symbol)?.lastHeld;
}

export function positionStateEpoch(store: LedgerStore, symbol: string): number {
  return observedPosition(store, symbol)?.stateEpoch ?? 0;
}

// undefined 为未观察，null 为已见全户空仓。非空段只保留首次观察的代次与完整性，不作成交证明。
export function positionSegment(store: LedgerStore, symbol: string) {
  const leg = observedPosition(store, symbol);
  return leg && (leg.segment ?? null);
}

// 同户各组共用原始仓号。数量和价格变化不换代，空仓也不抹去上一仓号。
// 返回顺序和读取时刻可能不同，已观察到的异号即为反证，不能被迟到的旧号覆盖。
function observePositions(store: LedgerStore, binding: string, account: Account) {
  let seen = positionHistory.get(store);
  if (!seen || seen.binding !== binding || seen.uid !== account.uid) {
    seen = { binding, uid: account.uid, legs: new Map() };
    positionHistory.set(store, seen);
  }
  const active = new Set<string>();
  for (const { state } of store.rows.values()) {
    const pair = currentPair(state);
    if (pair) for (const leg of legs(pair)) active.add(leg.symbol);
  }
  for (const symbol of seen.legs.keys()) if (!active.has(symbol)) seen.legs.delete(symbol);
  const rows = makerBase(account)?.positionsBySymbol;
  const truncated = truncatedPositionList(account);
  for (const symbol of active) {
    const held = accountPosFor(account, symbol) !== '0';
    // 截断缺行不是全平证明，不能结束本段。列表中实见的非零仓号仍须保留。
    if (!held && truncated) continue;
    let leg = seen.legs.get(symbol);
    if (!leg) {
      leg = { held, stateEpoch: 0, epoch: 0 };
      seen.legs.set(symbol, leg);
    }
    if (leg.held !== held) {
      leg.held = held;
      leg.stateEpoch++;
    }
    if (!held) {
      delete leg.segment;
      continue;
    }
    // 原仓已知字段的改变或丢失都是反证。首次补齐缺项不算换号，禁止拼接两次读取建立身份。
    const [id, created] = rows?.[symbol] ?? ['', ''];
    const prior = leg.lastHeld;
    if (prior && ((prior[0] && prior[0] !== id) || (prior[1] && prior[1] !== created))) leg.epoch++;
    leg.lastHeld = [id, created];
    // 先处理跨段换号，再固定新段。即使号码与全平前相同，后续变化也属于本段反证。
    leg.segment ??= Object.freeze({
      epoch: leg.epoch,
      complete: /^[1-9]\d{0,39}$/.test(id) && /^[1-9]\d{12}$/.test(created) && Number(created) <= account.at + 1000,
    });
  }
}

function laterAccount(account: Account, previous?: Account) {
  if (!previous || account.at !== previous.at) return !previous || account.at > previous.at;
  return (makerBase(account)?.requestOrder ?? 0) >= (makerBase(previous)?.requestOrder ?? 0);
}

function portfolioReservations(store: LedgerStore) {
  const peers = (id: string) => [...store.rows].filter(([key, row]) => key !== id && occupied(row.state));
  const reservation = (id: string) => store.reservations.get(id) ?? store.rows.get(id)?.state.reservation;
  const reservedMargin = (id: string) => new D(reservation(id)?.margin ?? 0)
    .plus(store.rows.get(id)?.state.leverage?.additionalMargin ?? 0);
  const total = (except: string, field: 'margin' | 'usd') => {
    let value = new D(0);
    for (const key of new Set([...store.rows.keys(), ...store.reservations.keys()])) {
      if (key !== except) value = value.plus(field === 'margin' ? reservedMargin(key) : reservation(key)?.usd ?? '0');
    }
    return value;
  };
  return { peers, reservation, reservedMargin, total };
}

// 已观察的原始快照只能否决发单。沿用读账时的归属核验，扣除其他组合仍占用的保证金。
export function projectBalanceAccount(store: LedgerStore, id: string, account: Account) {
  const { peers, total } = portfolioReservations(store);
  return projectAccount(account, {
    self: () => store.rows.get(id)!.state,
    peers: () => peers(id).map(([, row]) => row.state),
    availableDebit: () => total(id, 'margin').toFixed(),
    observe() {},
  });
}

export function portfolioRisk(store: LedgerStore, now: () => number) {
  const prices = new Map<string, Market>();
  const running = new Map<string, PairConfig>();
  const sending = new Set<string>();
  const queued = new Set<() => void>();
  const quotes = new Map<string, Snapshot>();
  const balances = new Map<string, Account>();
  // A peer may finish between two reads. A quote based on the older balance
  // cannot consume that peer's just-released margin before a post-fill read.
  const settled = new Map<string, { at: number; amount: Amount }>();
  const holds = new Map<string, { release: Release; renewedAt: number; lost: boolean }>();
  let reservationEpoch = 0;
  let last: Account | undefined;
  const primary = () => store.rows.get('primary')!.state;
  const config = () => primary().portfolio ?? { version: 0, limits: defaultLimits, saved: [] };
  // 同一任务推进批次不改变停发目标。外部交接另行绑定每一组的严格版本。
  const version = () => Number.parseInt(digest(JSON.stringify([config().version, primary().portfolioStopEpoch,
    [...store.rows].map(([id, {state:s}]) => [id, s.job?.id, s.job?.conditionalExit?.until ?? s.job?.validUntil,
      !!s.rebalance?.config.enabled, s.adl?.arm?.since]).sort()])).slice(0, 12), 16);
  const handoffVersion = () => Number.parseInt(digest(JSON.stringify([config().version,
    [...store.rows].map(([id, row]) => [id, row.revision]).sort()])).slice(0, 12), 16);
  const { peers, reservation, reservedMargin, total } = portfolioReservations(store);
  function observe(id: string, account: Account) {
    if (account.uid !== primary().binding?.uid || !fresh(account.at, now())) return;
    observePositions(store, primary().bindingVersion, account);
    if (laterAccount(account, balances.get(id))) balances.set(id, account);
    if (laterAccount(account, last)) last = account;
  }
  function record(pair: PairConfig, m: Market) {
    if (!m.gate || !m.short || (m.gate.symbol && m.gate.symbol !== pair.legA.symbol) ||
        (m.short.symbol && m.short.symbol !== pair.legB.symbol)) return;
    const key = pairKey(pair);
    if (prices.size >= 128 && !prices.has(key)) prices.delete(prices.keys().next().value!);
    prices.set(key, m);
  }
  function priceRisk(id: string, p: Pricing, m: Market, account: Account) {
    const s = store.rows.get(id)?.state;
    const pair = s && currentPair(s);
    quotes.delete(id);
    if (!pair) return;
    record(pair, m);
    const leftPx = p.gateLimit ?? p.shortEstimate ?? m.gate.mark;
    const rightPx = p.shortLimit ?? p.shortEstimate ?? m.short.mark;
    if (!p.requiredMargin || !p.next || !leftPx || !rightPx) return;
    const a = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account.assetPrices);
    const b = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account.assetPrices);
    if (!a || !b) return;
    const left = new D(p.next).times(D.max(leftPx, m.gate.mark ?? '0')).times(a);
    const right = new D(p.nextB ?? p.next).times(D.max(rightPx, m.short.mark ?? '0')).times(b);
    quotes.set(id, { at: account.at, margin: new D(p.requiredMargin), gross: left.plus(right), available: new D(account.available) });
  }
  function mark(symbol: string, p: PairConfig) {
    const a = last && fresh(last.at, now()) ? last : undefined;
    const fx = fxRateForCoin(quoteCoinOf(symbol), a?.assetPrices);
    if (!fx) return null;
    const m = prices.get(pairKey(p));
    const q = p.legA.symbol === symbol ? m?.gate : m?.short;
    const price = q && q.mark && fresh(q.markAt, now()) ? q.mark : a && accountDetailFor(a, symbol)?.markPrice;
    if (!price || !new D(price).gt(0)) return null;
    return new D(price).times(fx);
  }
  function exposure(s: Ledger): Amount | null {
    let sum = new D(0);
    const pair = currentPair(s);
    for (const [sym, qty] of Object.entries(ownedSymbolMap(s.owned, s.ownedBySymbol))) {
      if (new D(qty).isZero()) continue;
      if (!pair || !legs(pair).some(l => l.symbol === sym)) return null;
      const price = mark(sym, pair);
      if (!price) return null;
      sum = sum.plus(price.times(qty).abs());
    }
    return sum;
  }
  function aggregate() {
    let sum = new D(0);
    for (const { state } of store.rows.values()) {
      const value = exposure(state);
      if (value === null) return null;
      sum = sum.plus(value);
    }
    return sum;
  }
  function canShare(id: string, pair: PairConfig, dividend = false) {
    for (const [, { state: s }] of peers(id)) {
      if (dividend || s.dividendPosition || (active(s) && s.job?.plan.dividendMandate)) throw conflict(error.exclusive);
      const other = currentPair(s);
      if (!other) throw conflict(error.unknown);
      if (pairKey(pair) === pairKey(other)) throw conflict(error.shared);
      if (legs(pair).some(x => legs(other).some(y => x.symbol === y.symbol && x.side !== y.side))) throw conflict(error.shared);
      if (Object.entries(ownedSymbolMap(s.owned, s.ownedBySymbol)).some(([sym, qty]) =>
        !new D(qty).isZero() && !legs(other).some(l => l.symbol === sym && new D(qty).times(signedFactor(l.side)).gt(0)))) {
        throw conflict(error.unknown);
      }
    }
  }
  // 原号已结清的残腿仍需及时处理。只用于调度，不扩大未决、预留或交接的范围。
  function currentRepair(s: Ledger) {
    const job = eligibleResumeJob(s), batch = job?.genericRepair, first = batch?.first, pair = s.activePair;
    if (!job?.autoResume?.generic || !batch || !first?.terminal || !first.id || !pair || !s.binding ||
        job.ioc || job.pendingHedge || job.hedgeCheck || s.pendingConflict || s.dividendPosition ||
        s.bindingVersion !== primary().bindingVersion || s.binding.uid !== primary().binding?.uid ||
        !batchBelongsTo(s, job, batch) || batch.pair !== pairKey(resolvePair(job.plan)) ||
        isLegacyExecution(job.plan) || !canAutoResume(job.plan)) return;
    try { requireJobWindow(job, now()); } catch { return; }
    const { makerSpec: lead } = resolveRoleSpecs(pair, resolveMakerLeg(job.plan));
    if (!matchesBatchLead(job.plan, batch, first, lead) ||
        !new D(first.filled).gt(batch.reduced) || isPairCleanlyMatched(s, pair)) return;
    return { batch, first, lead };
  }
  function enter(id: string, s: Ledger, dispatchBlocked = store.blocked.get(id)?.()) {
    const p = currentPair(s);
    if (!p) return true;
    if (running.has(id)) return false;
    for (const [other, pair] of running) if (other !== id && overlaps(pair, p)) return false;
    for (const [, { state: peer }] of peers(id)) {
      const other = currentPair(peer);
      if (!other || !overlaps(other, p) || unsettled(s)) continue;
      if (unsettled(peer)) return false;
      // 退避中也不能让另一组先挂长单。两个修复者仍按 running 互斥，不互相等待。
      if (!dispatchBlocked && s.job?.status === 'running' && s.job.plan.action === 'open' &&
          !s.job.stopRequested && currentRepair(peer)) return false;
    }
    running.set(id, p);
    return true;
  }
  function wakeQueue() { for (const notify of [...queued]) notify(); }
  const isHedge = (intent: Intent) => /^(?:cx|koru)-(?:i|h)-/.test(intent.text);
  const lostQuota = (id: string, intent: Intent) => !intent.reduceOnly && !isHedge(intent) && holds.get(id)?.lost;
  function isPendingRollback(id: string, intent: Intent) {
    if (!intent.text.startsWith('cx-br-') || !intent.reduceOnly || intent.orderType !== 'LIMIT' || intent.tif !== 'IOC') return false;
    const s = store.rows.get(id)?.state, locked = running.get(id), pending = s?.job?.pending;
    if (!s?.inBatch || !locked || !pending || s.job?.plan.action !== 'open' || s.pendingAt === null ||
        !fresh(s.pendingAt, now()) || s.pendingId || s.pendingPositive || store.blocked.get(id)?.() ||
        pending.text !== intent.text || pending.reduceOnly !== intent.reduceOnly || pending.orderType !== intent.orderType ||
        pending.tif !== intent.tif || pending.side !== intent.side || pending.venue !== intent.venue ||
        pending.symbol !== intent.symbol || pending.qty !== intent.qty || pending.price !== intent.price) return false;
    const repair = currentRepair(s);
    if (!repair) return false;
    const { batch, first, lead } = repair;
    const qty = new D(intent.qty);
    return batch.pair === pairKey(locked) && batch.reductions > 0 && isGenericChildOrder(intent.text, batch.batch) &&
      intent.venue === lead.venue && intent.symbol === lead.symbol && intent.side === closeOrderSide(lead.side) &&
      qty.gt(0) && qty.lte(new D(first.filled).minus(batch.reduced)) &&
      qty.lte(new D(ownedQtyFor(s, lead.symbol)).times(signedFactor(lead.side)));
  }
  // 行情、账户和查单不占发单名额。第一张单临发时拿到名额，批内后续对冲沿用。
  function dispatch(id: string, intent: Intent, cancelled: () => boolean): void | Promise<void> {
    if (sending.has(id) || intent.text.startsWith('cx-reb-adl-') || isHedge(intent) || isPendingRollback(id, intent)) return;
    if (lostQuota(id, intent)) throw conflict(error.unknown);
    if (sending.size < config().limits.concurrency) { sending.add(id); return; }
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        const refusal = lostQuota(id, intent) ? error.unknown : cancelled() ? error.changed : null;
        if (!refusal && sending.size >= config().limits.concurrency) return;
        queued.delete(check);
        if (refusal) { reject(conflict(refusal)); return; }
        sending.add(id);
        resolve();
      };
      queued.add(check);
      check();
    });
  }
  function settledMargin(id: string, amount: string) {
    if (!new D(amount).gt(0)) return;
    const prior = settled.get(id);
    settled.set(id, { at: now(), amount: new D(amount).plus(prior && fresh(prior.at, now()) ? prior.amount : 0) });
  }
  function release(id: string) {
    const hold = holds.get(id);
    const taken = store.reservations.get(id);
    if (taken) settledMargin(id, taken.margin);
    holds.delete(id);
    store.reservations.delete(id);
    hold?.release();
  }
  function leave(id: string) {
    running.delete(id);
    sending.delete(id);
    wakeQueue();
    quotes.delete(id);
    const state = store.rows.get(id)?.state;
    if (!state || !unsettled(state) || (state.job?.plan?.action === 'close' && !state.reservation &&
        !state.job.pending && !state.job.ioc && !state.rebalance?.pending)) release(id);
  }
  function renew(interrupt: (id: string) => void) {
    for (const [id, hold] of holds) {
      if (!hold.release.renew || hold.lost || now() - hold.renewedAt < 15_000) continue;
      try { hold.lost = !hold.release.renew(); } catch { hold.lost = true; }
      hold.renewedAt = now();
      if (hold.lost) { interrupt(id); wakeQueue(); }
    }
  }
  function reserve(id: string, pair: PairConfig, amount: number | null, take: boolean, acquire: () => Release | void, singleMargin?: string) {
    const s = store.rows.get(id)?.state;
    const peersNow = peers(id);
    canShare(id, pair, Boolean(s?.job?.plan.dividendMandate));
    if (peersNow.some(([key, {state}]) => state.leverage || store.blocked.get(key)?.() || holds.get(key)?.lost ||
        (unsettled(state) && !reservation(key) && !state.rebalance?.pending?.intent.reduceOnly && state.job?.plan.action !== 'close'))) {
      throw conflict(error.unknown);
    }
    if (!take) return acquire();
    if (!amount || !Number.isFinite(amount) || amount <= 0) throw conflict(error.unknown);
    const quote = quotes.get(id);
    const known = quote && fresh(quote.at, now()) ? quote : undefined;
    const single = singleMargin !== undefined;
    const gross = single ? new D(amount) : D.max(known?.gross ?? 0, new D(amount).times(isLegacyKoruPair(pair) ? 2 : 1));
    const margin = single ? new D(singleMargin) : D.max(known?.margin ?? gross, 0);
    if (!margin.isFinite() || margin.lte(0)) throw conflict(error.unknown);
    const { maxTotalUsd, maxPairUsd } = config().limits;
    if (+maxTotalUsd > 0 || +maxPairUsd > 0) {
      const held = s ? exposure(s) : new D(0);
      const all = aggregate();
      if (held === null || (+maxTotalUsd && all === null)) throw conflict(error.unknown);
      if ((+maxPairUsd && held.plus(gross).gt(maxPairUsd)) ||
          (+maxTotalUsd && all!.plus(total(id, 'usd')).plus(gross).gt(maxTotalUsd))) throw conflict(error.quota);
    }
    const snapshot = balances.get(id);
    let debit = total(id, 'margin');
    for (const [key, recent] of settled) {
      if (key !== id && fresh(recent.at, now()) && recent.at >= Math.min(snapshot?.at ?? 0, known?.at ?? Infinity)) {
        debit = debit.plus(recent.amount);
      }
    }
    if (peersNow.length && (!snapshot || !fresh(snapshot.at, now()) || !last || !fresh(last.at, now()) ||
      margin.plus(debit).gt(D.min(snapshot.available, last.available)) || known?.available.lt(margin))) throw conflict(error.reserve);
    if (holds.has(id)) throw conflict(error.busy);
    const releaseQuota = acquire();
    if (releaseQuota) holds.set(id, { release: releaseQuota, renewedAt: now(), lost: false });
    reservationEpoch++;
    store.reservations.set(id, { usd: gross.toFixed(), margin: margin.toFixed(), notionalUsd: amount,
      ...(releaseQuota?.reservationId ? { reservationId: releaseQuota.reservationId } : {}) });
    return () => {
      const current = store.rows.get(id)?.state;
      if (!current?.job?.pending && !current?.job?.ioc && !current?.rebalance?.pending) release(id);
    };
  }
  function guardOrder(id: string, s: Ledger, intent: Intent) {
    const p = currentPair(s);
    if (!p) throw conflict(error.changed);
    const sym = intentSymbol(intent);
    const leg = legs(p).find(x => x.symbol === sym);
    if (!leg || (intent.side === 'BUY') !== ((leg.side === 'LONG') !== intent.reduceOnly)) throw conflict(error.changed);
    if (intent.reduceOnly && new D(intent.qty).gt(new D(ownedQtyFor(s, sym)).abs())) throw conflict(error.shared);
    function blockPeer(): never {
      const pending = s.rebalance?.pending;
      if (intent.reduceOnly && pending?.adlOrderId && pending.intent.text === intent.text) {
        throw new AdlPeerBusy('其他组合正在使用共享合约，ADL 保护单未发出');
      }
      throw conflict(error.shared);
    }
    for (const [key, other] of running) if (key !== id && overlaps(other, p)) blockPeer();
    for (const [, {state}] of peers(id)) {
      const other = currentPair(state);
      if (other && overlaps(other, p) && (state.job?.pending || state.job?.ioc || state.rebalance?.pending)) blockPeer();
      if (!intent.reduceOnly && state.leverage) {
        // An unrelated adjustment must not strand the first fill of an already reserved batch.
        const target = leverageSymbol(state.leverage);
        const authorizedHedge = target && !legs(p).some(l => l.symbol === target) && isHedge(intent) &&
          s.inBatch && [s.job?.pending, s.job?.ioc].some(order => order?.text === intent.text && intentSymbol(order) === sym) &&
          new D(reservation(id)?.margin ?? 0).gt(0);
        if (!authorizedHedge) throw conflict(error.unknown);
      }
    }
    if (lostQuota(id, intent)) throw conflict(error.unknown);
  }
  function guardLeverageMargin(id: string, symbol: string) {
    // A batch already running before the account write lock can still reserve during the read.
    const epoch = reservationEpoch;
    return (shortage?: Amount) => {
      if (epoch !== reservationEpoch) throw conflict(error.changed);
      if (shortage) {
        const reason = leverageReserveConflict(symbol, shortage, peers(id).map(([key, { state }]) =>
          ({ pair: currentPair(state), reservedUsd: reservedMargin(key).toFixed() })));
        if (reason) throw conflict(reason);
      }
      for (const [key, { state }] of peers(id)) {
        const pending = state.leverage;
        const legacy = pending && pending.additionalMargin === undefined &&
          !new D(ownedQtyFor(state, leverageSymbol(pending) ?? '')).isZero();
        const unreserved = !reservation(key) && [state.job?.pending, state.job?.ioc, state.rebalance?.pending?.intent]
          .some(intent => intent && !intent.reduceOnly);
        if (legacy || unreserved) throw conflict(leverageConflictMessage(symbol, currentPair(state), 'margin'));
      }
    };
  }
  function view(): PortfolioView {
    const { limits, saved } = config();
    const groups = new Map(saved.map(pair => [pairKey(pair), pair]));
    for (const {state} of store.rows.values()) {
      const p = currentPair(state);
      if (p) groups.set(pairKey(p), p);
    }
    const nowAt = now();
    const heldCache = new Map<string, Amount>();
    const heldFor = (sym: string) => {
      let sum = heldCache.get(sym);
      if (!sum) {
        sum = new D(0);
        for (const { state } of store.rows.values()) sum = sum.plus(ownedQtyFor(state, sym));
        heldCache.set(sym, sum);
      }
      return sum;
    };
    let recentLoaded = false;
    let recentCache: RecentExecutions | null = null;
    const readRecent = () => {
      if (!recentLoaded) {
        recentLoaded = true;
        try {
          recentCache = store.readRecent?.(10_000) ?? null;
        } catch {
          recentCache = null;
        }
      }
      return recentCache;
    };
    const pairs: PortfolioRow[] = [];
    for (const [key, pair] of groups) {
      const row = [...store.rows].find(([,r]) => currentPair(r.state) && pairKey(currentPair(r.state)!) === key);
      const s = row?.[1].state;
      const m = prices.get(key);
      const at = m && Math.abs(m.gate.at - m.short.at) <= 2000 ? Math.min(m.gate.at, m.short.at) : null;
      let spreadBps: string | null = null;
      if (m && at && fresh(at, nowAt) && fresh(m.gate.at, nowAt) && fresh(m.short.at, nowAt) && supportsMinSpread(pair) &&
          quoteCoinOf(pair.legA.symbol) === quoteCoinOf(pair.legB.symbol)) {
        const buy = pair.legA.side === 'LONG' ? m.gate.ask : m.short.ask;
        const sell = pair.legA.side === 'SHORT' ? m.gate.bid : m.short.bid;
        if (buy && sell && +buy > 0 && +sell > 0) {
          const sizes = pepeHedge(pair);
          const longA = pair.legA.side === 'LONG';
          const factor = sizes ? new D(longA ? sizes.a : sizes.b).div(longA ? sizes.b : sizes.a) : 1;
          spreadBps = new D(sell).mul(factor).div(buy).minus(1).times(10000).toFixed(2);
        }
      }
      const ownedA = s ? ownedQtyFor(s, pair.legA.symbol) : '0', ownedB = s ? ownedQtyFor(s, pair.legB.symbol) : '0';
      let pnl: Amount | null = new D(0);
      for (const l of legs(pair)) {
        const qty = l === pair.legA ? ownedA : ownedB;
        if (!+qty) continue;
        const held = heldFor(l.symbol);
        const part = s && last && fresh(last.at, nowAt) && held.eq(accountPosFor(last, l.symbol))
          ? groupPnlUsd(s, last, l.symbol) : null;
        if (part == null) { pnl = null; break; }
        pnl = pnl.plus(part);
      }
      const entry = computePortfolioEntryBasis({
        pair,
        state: s,
        scope: row?.[0],
        ownedA,
        ownedB,
        heldA: heldFor(pair.legA.symbol),
        heldB: heldFor(pair.legB.symbol),
        account: last,
        now: nowAt,
        blocked: row ? Boolean(store.blocked.get(row[0])?.()) : false,
        readRecent,
      });
      pairs.push({ key, pair, saved: saved.some(p => pairKey(p) === key), revision: row?.[1].revision ?? 0,
        ownedA, ownedB, job: s?.job ?? null, residual: !!s && !isPairCleanlyMatched(s, pair), pending: !!s && unsettled(s),
        ...(s?.dividendPosition && !isFlat(s.owned, s.ownedBySymbol) && { dividendOwned: true }),
        pendingLeverage: !!s?.leverage,
        adl: !!s?.adl?.arm, rebalance: !!s?.rebalance?.config.enabled, reservedUsd: row ? reservedMargin(row[0]).toFixed() : '0',
        exposureUsd: s ? exposure(s)?.toFixed(2) ?? null : '0', pnlUsd: pnl?.toFixed(2) ?? null, spreadBps, at,
        ...(s?.costs && { realizedByCoin: s.costs.incompleteRealized ? null : s.costs.realizedByCoin,
          feesByCoin: s.costs.incompleteFees || s.costs.maker ? null : s.costs.feesByCoin }),
        ...entry,
        notice: s ? reconciliationNotice(s, pair) : null });
    }
    return { version: version(), handoffVersion: handoffVersion(), authorizationEpoch: primary().portfolioStopEpoch ?? 0,
      limits, pairs, full: store.rows.size >= 32 && !!currentPair(primary()),
      exposureUsd: aggregate()?.toFixed(2) ?? null, reservedUsd: total('', 'margin').toFixed(2) };
  }
  return { observe, config, version, record, priceRisk, reserve, guardOrder, enter, leave, renew, canShare, view, peers,
    dispatch, wakeQueue, release, handoffVersion, guardLeverageMargin, settledMargin,
    // 等待下一轮补差或回退的组暂未占用 running，仍须避免新独占写跨过该轮。
    repairing: () => [...store.rows].some(([id, { state }]) => !store.blocked.get(id)?.() && !!currentRepair(state)),
    pendingQuotas: () => [...store.rows.values()].flatMap(({state}) => {
      const q = state.reservation;
      if (!q || !state.binding || !unsettled(state)) return [];
      return [{ uid: state.binding.uid, notionalUsd: q.notionalUsd, reservationId: q.reservationId }];
    }),
    availableDebit: (id: string) => total(id, 'margin').toFixed(),
    latest: () => last, reset() { last = undefined; quotes.clear(); balances.clear(); settled.clear(); } };
}
