import { randomUUID } from 'node:crypto';
import { executeAcceptedBalance, type Runtime } from './execution.ts';
import { executeAcceptedGenericBalance } from './generic-exec.ts';
import { pricePairBalance } from './pair-pricing.ts';
import { D, requireBalanceDirection, requireBalanceReady, requireOwned, requirePairBalanceReady } from './guards.ts';
import { requireExitBalance } from './conditional-exit.ts';
import { conflict, emptyEvidence, type Command, type Ledger } from './ledger.ts';
import { accountLevFor, fxRateForCoin, hasNonLegacyOwned, isLegacyKoruPair, ownedSymbolMap, pairKey, quoteCoinOf, resolvePair } from './pair.ts';
import { priceBalance } from './pricing.ts';
import { rebalancePositionVersion } from './rebalance.ts';
import type { Account, BalancePreview, Intent, PairConfig, Receipt } from './types.ts';
import type { GuardL205 } from './service-access.ts';
import type { CommandJournal } from './service-command.ts';
import type { Quote } from './market.ts';
import { discardManualBalance, legacyBalancePosition, manualBalanceBasis, verifyManualBalance } from './service-balance-position.ts';

export type BalanceItem = {
  subject: string; revision: number; view: BalancePreview; position?: string; project(account: Account): Account;
};
type BalanceOutcome = Awaited<ReturnType<typeof executeAcceptedBalance>>;

interface BalanceOptions {
  runtime: Runtime;
  balancePreviews: Map<string, BalanceItem>;
  connected(): void;
  guardL205Open: GuardL205;
  assertNotPreempted(): void;
  cmd: Command;
  journal: CommandJournal;
}

export function prepareBalance(options: BalanceOptions, s: Ledger, body: Record<string, unknown>, subject: string) {
  const { balancePreviews, runtime: { book, now } } = options;
  const item = typeof body.previewId === 'string' && balancePreviews.get(body.previewId);
  if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
    throw conflict('一键平衡预览失效，请重新预览');
  }
  const view = item.view;
  if (!s.job) throw conflict('未找到对应任务记录，请刷新核对');
  const jobPair = resolvePair(s.job.plan);
  const isGeneric = Boolean(view.pair) || !isLegacyKoruPair(jobPair) || hasNonLegacyOwned(s);
  const balance = isGeneric ? genericBalance(options, s, item, jobPair) : legacyBalance(options, s, item);
  return { ...balance, requireComplete: !isGeneric };
}

function genericBalance(options: BalanceOptions, s: Ledger, item: BalanceItem, jobPair: PairConfig) {
  const { runtime, balancePreviews, connected, guardL205Open, assertNotPreempted } = options;
  const { book, market, now } = runtime;
  const { view } = item;
  if (!view.pair || pairKey(view.pair) !== pairKey(jobPair) || !view.symbol) {
    throw conflict('一键平衡预览与当前组合不匹配，请重新预览');
  }
  if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
  connected();
  const targetLeg = view.symbol === view.pair.legA.symbol ? view.pair.legA : view.pair.legB;
  const readTarget = async () => {
    if (market.readQuoteBySymbol) {
      return await market.readQuoteBySymbol(view.symbol!, targetLeg.side, { fresh: true, capacity: !view.reduceOnly, funding: false });
    }
    const snap = market.readPair ? await market.readPair(view.pair!, true) : await market.read(view.shortVenue, true);
    return view.symbol === view.pair!.legA.symbol ? snap.gate : snap.short;
  };
  const price = (targetQuote: Quote, account: Account) => {
    assertNotPreempted();
    if (book.revision !== item.revision) throw conflict('账户或任务已变化，请重新预览');
    if (!view.account.positionVersion || view.account.positionVersion !== rebalancePositionVersion(account, view.pair!)) {
      throw conflict('持仓身份已变化，请重新预览一键平衡');
    }
    const pairSymbols = [view.pair!.legA.symbol, view.pair!.legB.symbol] as const;
    const startEpochs = pairSymbols.map(sym => [runtime.positionEpoch?.(sym), runtime.positionStateEpoch?.(sym)] as const);
    const info = requirePairBalanceReady(book.state, account, now(), view.strategy, view.pair!);
    requireExitBalance(book.state, view.pair!, account);
    const spec = view.strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
    if (spec.symbol !== view.symbol || spec.venue !== view.venue || spec.side !== view.side
      || spec.reduceOnly !== view.reduceOnly || info.residualQty !== view.residualQty) {
      throw conflict('残腿持仓已变化，请重新预览一键平衡');
    }
    const feeBps = book.state.job!.plan.feeBps;
    const priceNow = (snapshot: Account = account) => {
      if (!view.reduceOnly && !new D(accountLevFor(snapshot, view.symbol!) ?? '0').eq(accountLevFor(view.account, view.symbol!) ?? '-1')) {
        throw conflict('目标腿杠杆已变化，请重新预览一键平衡');
      }
      return pricePairBalance(targetQuote, {
        leg: targetLeg, strategy: view.strategy, side: view.side, reduceOnly: view.reduceOnly,
        qty: spec.qty, slippageBps: view.slippageBps, feeBps, tif: view.tif,
      }, now(), snapshot);
    };
    const freshPricing = priceNow(account);
    if (freshPricing.errors.length || freshPricing.qty !== view.qty || !freshPricing.worstPrice || !freshPricing.limitPrice) {
      throw conflict(freshPricing.errors.join('；') || '盘口条件已变化，请重新预览一键平衡');
    }
    const actualLimit = view.side === 'BUY'
      ? D.min(view.limitPrice, freshPricing.limitPrice).toFixed()
      : D.max(view.limitPrice, freshPricing.limitPrice).toFixed();
    const priceExceeded = view.side === 'BUY'
      ? new D(freshPricing.worstPrice).gt(actualLimit)
      : new D(freshPricing.worstPrice).lt(actualLimit);
    if (view.tif === 'FOK' && priceExceeded) throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
    if (view.tif === 'IOC' && targetQuote.rule) {
      const buying = view.side === 'BUY';
      const levels = buying ? targetQuote.asks : targetQuote.bids;
      const limDec = new D(actualLimit);
      let fillable = new D(0);
      for (const [px, sz] of levels) {
        if (buying ? new D(px).gt(limDec) : new D(px).lt(limDec)) break;
        fillable = fillable.plus(sz);
      }
      const usable = fillable.div(targetQuote.rule.step).floor().times(targetQuote.rule.step);
      const minRaw = !view.reduceOnly && targetQuote.rule.minNotional !== null && targetQuote.ask
        ? D.max(targetQuote.rule.min, new D(targetQuote.rule.minNotional).div(buying ? D.min(limDec, targetQuote.ask) : limDec))
        : new D(targetQuote.rule.min);
      const minOrder = minRaw.div(targetQuote.rule.step).ceil().times(targetQuote.rule.step);
      if (!usable.gt(0) || usable.lt(D.min(view.qty, minOrder))) {
        throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
      }
    }
    let releaseL205Quota: (() => void) | undefined;
    if (!view.reduceOnly) {
      const fx = fxRateForCoin(quoteCoinOf(view.symbol) ?? 'USDT', account.assetPrices);
      if (!fx) throw conflict('缺少计价币折 USD 汇率，请重新预览');
      const est = Number(new D(view.qty).times(D.max(actualLimit, targetQuote.mark ?? 0, targetQuote.bid ?? 0)).times(fx).toFixed(2, D.ROUND_UP));
      const releaseFn = guardL205Open(view.shortVenue, Number.isFinite(est) && est > 0 ? est : null, true,
        view.pair, freshPricing.requiredMargin ?? String(est), 'hedge');
      if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
    }
    const jobId = book.state.job!.id;
    const at = now();
    const intent: Intent = {
      orderType: 'LIMIT',
      tif: view.tif,
      fillTick: targetQuote.rule?.tick,
      venue: view.venue,
      symbol: view.symbol,
      side: view.side,
      qty: view.qty,
      price: actualLimit,
      reduceOnly: view.reduceOnly,
      text: (view.strategy === 'reduce' ? 'cx-br-' : 'cx-bh-') + randomUUID(),
    };
    const beforeOwnedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    balancePreviews.delete(view.previewId);
    const guardDispatch = () => {
      if (view.expiresAt <= now()) throw conflict('一键平衡预览失效，请重新预览');
      if (pairSymbols.some((sym, i) => runtime.positionEpoch?.(sym) !== startEpochs[i]![0]
        || runtime.positionStateEpoch?.(sym) !== startEpochs[i]![1])) {
        throw conflict('持仓身份已变化，请重新预览一键平衡');
      }
      const rawLatest = runtime.latestAccount?.();
      const latest = rawLatest && rawLatest.uid === account.uid && rawLatest.at >= account.at
        ? item.project(rawLatest) : undefined;
      if (latest && latest.positionVersion !== account.positionVersion) {
        throw conflict('持仓身份已变化，请重新预览一键平衡');
      }
      requireBalanceDirection(book.state, intent.reduceOnly === true);
      requireExitBalance(book.state, view.pair!, latest ?? account);
      requireOwned(book.state, account, now());
      if (latest) requireOwned(book.state, latest, now());
      for (const snapshot of latest ? new Set([account, latest]) : [account]) {
        const current = priceNow(snapshot);
        if (market.isBookCurrent?.(targetQuote) === false || current.errors.length
          || current.qty !== freshPricing.qty || current.limitPrice !== freshPricing.limitPrice
          || new D(current.requiredMargin ?? '0').gt(freshPricing.requiredMargin ?? '0')) {
          throw conflict('盘口条件已变化，请重新预览一键平衡');
        }
      }
    };
    return pendingBalance(options, {
      jobId, at, intent, item, releaseL205Quota, checkMarket: guardDispatch, generic: true,
      send: (guard, reject) => executeAcceptedGenericBalance(runtime, view, intent, beforeOwnedMap, guard, reject),
    });
  };
  return { readTarget, price };
}

function legacyBalance(options: BalanceOptions, s: Ledger, item: BalanceItem) {
  const { runtime, balancePreviews, connected, guardL205Open, assertNotPreempted } = options;
  const { book, market, now } = runtime;
  const { view } = item;
  if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
  connected();
  // 一次确认只消费一次，核仓中断或身份失效后换请求号也不能沿用原授权。
  balancePreviews.delete(view.previewId);
  const checkPosition = (account: Account) => {
    if (view.expiresAt <= now()) throw conflict('一键平衡预览失效，请重新预览');
    const latest = runtime.latestAccount?.();
    if (!latest || !item.position ||
        legacyBalancePosition(book.state, account, view.shortVenue, latest, runtime.positionEpoch,
          runtime.positionStateEpoch) !== item.position) {
      throw conflict('持仓身份已变化，请重新预览一键平衡');
    }
    requireBalanceDirection(book.state, view.reduceOnly);
    requireExitBalance(book.state, resolvePair(book.state.job!.plan), account);
    return latest;
  };
  const readTarget = async () => {
    if (market.readQuote) {
      return await market.readQuote(view.venue, { fresh: true, capacity: !view.reduceOnly, funding: false });
    }
    const snap = await market.read(view.shortVenue, true);
    return view.venue === 'GATE' ? snap.gate : snap.short;
  };
  const price = (targetQuote: Quote, account: Account) => {
    assertNotPreempted();
    if (book.revision !== item.revision) throw conflict('账户或任务已变化，请重新预览');
    const raw = checkPosition(account);
    const info = requireBalanceReady(book.state, account, now(), view.strategy, view.shortVenue);
    verifyManualBalance(runtime, account);
    const spec = view.strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
    if (spec.venue !== view.venue || spec.side !== view.side || spec.reduceOnly !== view.reduceOnly || info.residualQty !== view.residualQty) {
      throw conflict('残腿持仓已变化，请重新预览一键平衡');
    }
    const feeBps = book.state.job!.plan.feeBps;
    const priceNow = (snapshot: Account) => {
      if (!view.reduceOnly && !new D(snapshot.leverage[spec.venue]).eq(view.account.leverage[spec.venue])) {
        throw conflict('目标腿杠杆已变化，请重新预览一键平衡');
      }
      return priceBalance(targetQuote, {
        strategy: view.strategy, side: view.side, reduceOnly: view.reduceOnly, qty: view.residualQty,
        slippageBps: view.slippageBps, feeBps,
      }, now(), snapshot);
    };
    const freshPricing = priceNow(account);
    if (freshPricing.errors.length || freshPricing.qty !== view.qty || !freshPricing.worstPrice || !freshPricing.limitPrice) {
      throw conflict(freshPricing.errors.join('；') || '盘口条件已变化，请重新预览一键平衡');
    }
    const actualLimit = view.side === 'BUY'
      ? D.min(view.limitPrice, freshPricing.limitPrice).toFixed()
      : D.max(view.limitPrice, freshPricing.limitPrice).toFixed();
    const priceExceeded = view.side === 'BUY'
      ? new D(freshPricing.worstPrice).gt(actualLimit)
      : new D(freshPricing.worstPrice).lt(actualLimit);
    if (priceExceeded) throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
    let releaseL205Quota: (() => void) | undefined;
    if (!view.reduceOnly) {
      const est = Number(new D(view.qty).times(D.max(actualLimit, targetQuote.mark ?? 0, targetQuote.bid ?? 0)).toFixed(2, D.ROUND_UP));
      const releaseFn = guardL205Open(view.shortVenue, Number.isFinite(est) && est > 0 ? est : null, true,
        undefined, freshPricing.requiredMargin ?? String(est), 'hedge');
      if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
    }
    const jobId = book.state.job!.id;
    const at = now();
    const intent: Intent = {
      tif: 'FOK',
      fillTick: targetQuote.rule?.tick,
      venue: view.venue,
      side: view.side,
      qty: view.qty,
      price: actualLimit,
      reduceOnly: view.reduceOnly,
      text: (view.strategy === 'reduce' ? 'koru-br-' : 'koru-bh-') + randomUUID(),
    };
    const beforeBalance = { ...book.state.owned };
    const guardDispatch = () => {
      const latest = item.project(checkPosition(account));
      requireOwned(book.state, account, now());
      requireOwned(book.state, latest, now());
      // 旧报价和授权仍须有效。排队期间的新读数只能收紧保护，不能追加预留或替代确认读数。
      for (const snapshot of new Set([account, latest])) {
        const current = priceNow(snapshot);
        if (market.isBookCurrent?.(targetQuote) === false || current.errors.length
          || current.qty !== freshPricing.qty || current.limitPrice !== freshPricing.limitPrice
          || new D(current.requiredMargin ?? '0').gt(freshPricing.requiredMargin ?? '0')) {
          throw conflict('盘口条件已变化，请重新预览一键平衡');
        }
      }
    };
    return pendingBalance(options, {
      jobId, at, intent, item, releaseL205Quota, checkMarket: guardDispatch, generic: false,
      basis: () => manualBalanceBasis(runtime, intent, account, raw),
      send: (guard, reject) => executeAcceptedBalance(runtime, view, intent, beforeBalance, guard, reject, 'manual'),
    });
  };
  return { readTarget, price };
}

interface BalanceDispatch {
  jobId: string;
  at: number;
  intent: Intent;
  item: BalanceItem;
  releaseL205Quota?: () => void;
  checkMarket(): void;
  basis?(): ReturnType<typeof manualBalanceBasis>;
  send(guard: () => void, reject: (msg: string) => void): Promise<BalanceOutcome>;
  generic: boolean;
}

// 两种委托都先落原号再发单。只有通用双腿在明确未发时同步撤销 inBatch。
function pendingBalance(
  { runtime: { book, now }, cmd, journal, assertNotPreempted }: BalanceOptions,
  { jobId, at, intent, item, releaseL205Quota, checkMarket, send, generic, basis }: BalanceDispatch,
) {
  const pendingReceipt: Receipt = { message: '一键平衡委托已受理，结果待核对', jobId };
  let acceptedBalance = false;
  function dispatch() {
    journal.accept(pendingReceipt, draft => {
      draft.inBatch = true;
      draft.job!.pending = intent;
      if (basis) draft.job!.manualBalance = basis();
      draft.pendingAt = at;
      Object.assign(draft, emptyEvidence());
      draft.job!.message = '核对一键平衡 ' + intent.venue + ' 委托';
      draft.job!.updatedAt = at;
    });
    acceptedBalance = true;
    const guardDispatch = () => {
      assertNotPreempted();
      const cur = book.state.job;
      if (!cur || cur.id !== jobId || cur.pending?.text !== intent.text || book.revision !== item.revision + 1) {
        throw conflict('一键平衡状态已变化，拒绝重复发单');
      }
      checkMarket();
    };
    return send(guardDispatch, msg => {
      book.rejectAccepted(cmd.requestId, msg, draft => {
        if (generic) draft.inBatch = false;
        discardManualBalance(draft.job!, intent.text);
        draft.job!.pending = null;
        draft.pendingAt = null;
        Object.assign(draft, emptyEvidence());
        draft.job!.message = msg;
        draft.job!.updatedAt = now();
      });
      journal.rejected();
    });
  }
  function release() {
    if (releaseL205Quota && (!acceptedBalance || (!book.state.job?.pending && !book.state.job?.ioc) || journal.alreadyRecorded)) {
      try { releaseL205Quota(); } catch { /* best effort */ }
    }
  }
  return { jobId, dispatch, release };
}
