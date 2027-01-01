import { randomUUID } from 'node:crypto';
import type { EngineHooks } from './portfolio.ts';
import { exactSecretKeys } from '../contracts.ts';
import type { Runtime } from './execution.ts';
import { accountWithKoruVeto } from './evidence.ts';
import { computePairPricing } from './generic-exec.ts';
import { pricePairBalance } from './pair-pricing.ts';
import { hasAsterLeg } from './aster-rules.ts';
import {
  active, D, isFlat, parseBalanceStrategy, parsePlan, parseShort, parseSlippageBps, requireBalanceDirection,
  requireBalanceReady, requireOwned, requirePairBalanceReady, requirePlan, requireTradingPair, residualInfo,
} from './guards.ts';
import { EXIT_DAY } from './exit-conditions.ts';
import { requireExitBalance, requireExitOwnership } from './conditional-exit.ts';
import { conflict, type Ledger } from './ledger.ts';
import type { Market } from './market.ts';
import {
  accountLevFor, fxRateForCoin, hasNonLegacyOwned, koreaPair, isLegacyExecution, canRestoreClose, isLegacyKoruPair,
  limitOnlyVenue, ownedQtyFor, ownedSymbolMap, pairKey, parsePairConfig, isTradingPair, quoteCoinOf,
  residualInfoForPair, resolvePair,
} from './pair.ts';
import { priceBalance, pricePlan } from './pricing.ts';
import { assertRebalancePreviewReady, computeRebalanceMetrics, emptyRebalanceState, rebalancePositionVersion } from './rebalance.ts';
import type { BalancePreview, Job, PairConfig, Preview, RebalancePreview } from './types.ts';
import type { GuardL205, ServiceClient } from './service-access.ts';
import type { BalanceItem } from './service-balance.ts';
import { balanceEpochs, legacyBalancePosition, observeManualBalance, verifyManualBalance } from './service-balance-position.ts';
import { projectBalanceAccount } from './portfolio-risk.ts';

interface PreviewOptions {
  ready: Promise<void>;
  runtime: Pick<Runtime, 'book' | 'now' | 'market' | 'positionEpoch' | 'positionStateEpoch' | 'positionSegment' | 'latestAccount'>;
  hooks: Pick<EngineHooks, 'id' | 'store'>;
  client: ServiceClient;
  guardL205Open: GuardL205;
  currentActivePair(): PairConfig;
  dividendPosition(s?: Ledger): Job['plan'] | undefined;
  checkDividend: NonNullable<Runtime['checkDividend']>;
  blocked(): boolean;
  readonly busy: boolean;
  readonly killFence: number;
  readonly openPauseFence: number;
}

export function createServicePreviews(options: PreviewOptions) {
  const { ready, runtime: { book, now, market }, hooks, client, guardL205Open, currentActivePair,
    dividendPosition, checkDividend, blocked } = options;
  const previews = new Map<string, { subject: string; revision: number; view: Preview; asterMarket?: Market }>();
  const balancePreviews = new Map<string, BalanceItem>();
  const balanceReads = new Map<string, symbol>();
  const rebalancePreviews = new Map<string, { subject: string; revision: number; view: RebalancePreview; positionVersion?: string }>();
  const rebalanceReads = new Map<string, symbol>();

  const balancePosition = (account: BalancePreview['account'], short: BalancePreview['shortVenue']) =>
    legacyBalancePosition(book.state, account, short, options.runtime.latestAccount?.(),
      options.runtime.positionEpoch, options.runtime.positionStateEpoch);

  function saveBalance(view: BalancePreview, subject: string, revision: number, fence: number, generation: symbol, position?: string) {
    if (generation !== balanceReads.get(subject)) throw conflict('一键平衡预览失效，请重新预览');
    if (!view.pair && position !== balancePosition(view.account, view.shortVenue)) {
      throw conflict('持仓身份已变化，请重新预览一键平衡');
    }
    if (balancePreviews.size >= 32) throw conflict('预览较多，请稍后重试');
    if (fence !== options.killFence) throw conflict('账户或任务有变更，请重新预览');
    balancePreviews.set(view.previewId, { subject, revision, view: structuredClone(view), position,
      project: account => projectBalanceAccount(hooks.store, hooks.id, account) });
    return view;
  }

  async function preview(raw: unknown, subject: string, mandate?: Job['plan']['dividendMandate']): Promise<Preview> {
    const fence = options.killFence;
    const pauseFence = options.openPauseFence;
    await ready;
    if (blocked() || active(book.state) || options.busy) throw conflict('请先停止或核对当前任务');
    const revision = book.revision, plan = parsePlan(raw, mandate);
    const pair = resolvePair(plan);
    if (mandate) {
      plan.dividendMandate = mandate;
      if (mandate.navQtyRatio) pair.navQtyRatio = mandate.navQtyRatio;
      if (mandate.indexQtyRatio) pair.indexQtyRatio = mandate.indexQtyRatio;
      pair.id = 'exdiv';
    }
    const isLegacyPair = isLegacyKoruPair(pair);
    const isLegacy = isLegacyExecution(plan);
    const [quotes, account] = await Promise.all([
      !isLegacyPair && market.readPair ? market.readPair(pair, true) : market.read(plan.short, true),
      client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
    ]);
    if (book.revision !== revision || options.busy) throw conflict('账户或任务有变更，请重新预览');
    if (mandate) {
      plan.legALeverage = accountLevFor(account, pair.legA.symbol) ?? '1';
      plan.legBLeverage = accountLevFor(account, pair.legB.symbol) ?? '1';
      checkDividend(plan, quotes, account);
    }
    requirePlan(book.state, account, plan, now());
    if (plan.exit) requireExitOwnership(book, hooks.id, pair, account);
    plan.capital = account.available;
    if (plan.action === 'close') {
      if (isLegacyPair) {
        plan.gateLeverage = account.leverage.GATE;
        plan.shortLeverage = account.leverage[plan.short];
      } else {
        plan.legALeverage = accountLevFor(account, pair.legA.symbol) ?? plan.legALeverage ?? plan.gateLeverage;
        plan.legBLeverage = accountLevFor(account, pair.legB.symbol) ?? plan.legBLeverage ?? plan.shortLeverage;
      }
    }
    const ownedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    const base = plan.action === 'open' ? (isLegacy ? book.state.owned.GATE : ownedQtyFor(book.state, pair.legA.symbol)) : '0';
    const pricing = isLegacy
      ? pricePlan(quotes, plan, now(), account, '0', base)
      : computePairPricing(quotes, plan, account, ownedMap, now(), '0');
    if (pricing.errors.length && (mandate || !pricing.waitForSpread)) throw conflict(pricing.errors.join('；'));
    if (mandate && !mandate.token && plan.action === 'open') {
      if (!pricing.gateLimit || !pricing.shortLimit || !pricing.nextB) throw conflict('预览失效，请重新核对账户和计划');
      mandate.confirmed = { limitA: pricing.gateLimit, limitB: pricing.shortLimit, qtyB: pricing.nextB };
    }
    if (fence !== options.killFence || ((plan.action === 'open' || canRestoreClose(plan)) && pauseFence !== options.openPauseFence)) {
      throw conflict('账户或任务有变更，请重新预览');
    }
    const previewAt = now();
    const view: Preview = { plan, pricing, account, previewId: randomUUID(), expiresAt: previewAt + 30_000,
      ...(plan.exit && { exitUntil: previewAt + plan.exit.days * EXIT_DAY }) };
    for (const [id, item] of previews) if (item.subject === subject || item.view.expiresAt <= now()) previews.delete(id);
    if (previews.size >= 32) throw conflict('预览较多，请稍后重试');
    // 规则版本按原对象核对，只保存在服务内，预览返回值不携带该引用。
    previews.set(view.previewId, { subject, revision, view: structuredClone(view), asterMarket: hasAsterLeg(pair) ? quotes : undefined });
    return view;
  }

  async function rebalancePreview(raw: unknown, subject: string): Promise<RebalancePreview> {
    await ready;
    if (blocked() || active(book.state) || options.busy) throw conflict('存在在途任务或待核委托，暂不能预览调仓');
    if (dividendPosition()?.dividendMandate?.navQtyRatio) throw conflict('净值配平仅能由除息计划授权');
    const generation = Symbol();
    rebalanceReads.set(subject, generation);
    try { return await loadRebalancePreview(raw, subject, generation); }
    finally { if (rebalanceReads.get(subject) === generation) rebalanceReads.delete(subject); }
  }

  async function loadRebalancePreview(raw: unknown, subject: string, generation: symbol): Promise<RebalancePreview> {
    for (const [id, item] of rebalancePreviews) {
      if (item.subject === subject || item.view.expiresAt <= now()) rebalancePreviews.delete(id);
    }
    const body = exactSecretKeys(raw ?? {}, [], ['pair', 'repair']);
    const pair = body.pair !== undefined ? parsePairConfig(body.pair) : currentActivePair();
    const repair = body.repair;
    if (!isFlat(book.state.owned, book.state.ownedBySymbol) && book.state.activePair &&
        pairKey(pair) !== pairKey(book.state.activePair)) throw conflict('仅允许修复原组合归属');
    if (repair !== undefined && ((repair !== 'reduce' && repair !== 'hedge') || !koreaPair(pair)
      || !book.state.activePair || pairKey(pair) !== pairKey(book.state.activePair))) throw conflict('仅允许修复原组合归属');
    const revision = book.revision;
    requireTradingPair(pair);
    const readPairMarket = () => !isLegacyKoruPair(pair) && market.readPair
      ? market.readPair(pair, true)
      : market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
    const [quotes, account] = await Promise.all([
      readPairMarket(),
      client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
    ]);
    if (book.revision !== revision || options.busy) throw conflict('账户或持仓已变更，请重新预览');
    requireOwned(book.state, account, now());
    const rebState = { ...(book.state.rebalance ?? emptyRebalanceState()), daily: book.rebalanceDaily(pair) };
    const metrics = computeRebalanceMetrics({
      pair,
      owned: book.state.owned,
      ownedBySymbol: book.state.ownedBySymbol,
      account,
      market: quotes,
      config: rebState.config, daily: rebState.daily, repair,
      now: now(),
    });
    assertRebalancePreviewReady(metrics, Boolean(book.state.leverage));
    if (!metrics.reduceOnly) {
      const est = metrics.estimatedNotionalUsd ? Number(metrics.estimatedNotionalUsd) : null;
      try {
        guardL205Open(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
          est !== null && Number.isFinite(est) && est > 0 ? est : null, false, pair, undefined,
          metrics.repair === 'hedge' ? 'hedge' : 'new-risk');
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== 'loss_breaker_open') throw err;
      }
    }
    const view: RebalancePreview = {
      previewId: randomUUID(),
      expiresAt: now() + 30_000,
      revision,
      metrics,
    };
    if (generation !== rebalanceReads.get(subject)) throw conflict('调仓预览已失效，请重新预览');
    if (rebalancePreviews.size >= 32) throw conflict('预览较多，请稍后重试');
    rebalancePreviews.set(view.previewId, { subject, revision, view: structuredClone(view), positionVersion: rebalancePositionVersion(account, pair) });
    return view;
  }

  async function balancePreview(raw: unknown, subject: string): Promise<BalancePreview> {
    const fence = options.killFence;
    await ready;
    if (blocked() || options.busy) throw conflict('请先等待当前操作或恢复账本');
    const generation = Symbol();
    balanceReads.set(subject, generation);
    for (const [id, item] of balancePreviews) if (item.subject === subject || item.view.expiresAt <= now()) balancePreviews.delete(id);
    try { return await loadBalancePreview(raw, subject, fence, generation); }
    finally { if (balanceReads.get(subject) === generation) balanceReads.delete(subject); }
  }

  async function loadBalancePreview(raw: unknown, subject: string, fence: number, generation: symbol): Promise<BalancePreview> {
    const body = exactSecretKeys(raw, ['strategy', 'slippageBps'], ['short', 'pair']);
    const strategy = parseBalanceStrategy(body.strategy);
    const slippageBps = parseSlippageBps(body.slippageBps);
    const fallbackShort = body.short !== undefined ? parseShort(body.short) : undefined;
    const requestedPair = body.pair !== undefined ? parsePairConfig(body.pair) : undefined;
    const revision = book.revision, s = book.state;
    if (!s.job) throw conflict('未找到对应任务记录，请刷新核对');
    requireBalanceDirection(s, strategy === 'reduce');
    const jobPair = resolvePair(s.job.plan);
    if (requestedPair && pairKey(requestedPair) !== pairKey(jobPair)) {
      throw conflict('当前组合与任务组合不一致，请刷新核对');
    }
    const isLegacy = isLegacyKoruPair(jobPair) && !hasNonLegacyOwned(s);
    if (!isLegacy) {
      if (!isTradingPair(jobPair)) throw conflict('当前组合仅限查看，不支持一键平衡');
      if (jobPair.ratioMode !== 'qty') throw conflict('名义配比组合请使用调仓卡片对齐');
      if (dividendPosition(s)) throw conflict('除息持仓请走除息流程处理');
      if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
      if (s.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
      if (s.job.pending || s.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
      if (strategy === 'hedge' && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
      const localInfo = residualInfoForPair(ownedSymbolMap(s.owned, s.ownedBySymbol), jobPair);
      if (localInfo.kind === 'abnormal') throw conflict(localInfo.reason);
      if (localInfo.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
      const orderSpec = strategy === 'reduce' ? localInfo.reduceOrder : localInfo.hedgeOrder;
      const targetLeg = strategy === 'reduce' ? localInfo.excessLeg : localInfo.missingLeg;
      const tif: 'FOK' | 'IOC' = limitOnlyVenue(targetLeg.venue) ? 'IOC' : 'FOK';
      const readTarget = async () => {
        if (market.readQuoteBySymbol) {
          return await market.readQuoteBySymbol(targetLeg.symbol, targetLeg.side, { fresh: true, capacity: !orderSpec.reduceOnly, funding: false });
        }
        const snap = market.readPair ? await market.readPair(jobPair, true) : await market.read(jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
        return targetLeg.symbol === jobPair.legA.symbol ? snap.gate : snap.short;
      };
      const [targetQuote, account] = await Promise.all([readTarget(), client().account()]);
      if (book.revision !== revision || options.busy) throw conflict('账户或任务有变更，请重新预览');
      rebalancePositionVersion(account, jobPair);
      const info = requirePairBalanceReady(book.state, account, now(), strategy, jobPair);
      requireExitBalance(book.state, jobPair, account);
      const spec = strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
      if (spec.symbol !== orderSpec.symbol || spec.venue !== orderSpec.venue || spec.side !== orderSpec.side) {
        throw conflict('残腿方向已变化，请重新预览');
      }
      const bp = pricePairBalance(targetQuote, {
        leg: strategy === 'reduce' ? info.excessLeg : info.missingLeg,
        strategy, side: spec.side, reduceOnly: spec.reduceOnly, qty: spec.qty,
        slippageBps, feeBps: book.state.job!.plan.feeBps, tif,
      }, now(), account);
      if (bp.errors.length || !bp.qty || !bp.limitPrice || !bp.worstPrice || !bp.estimatedNotional) {
        throw conflict(bp.errors.join('；') || '无法生成一键平衡报价');
      }
      const quoteCoin = quoteCoinOf(spec.symbol) ?? 'USDT';
      const fx = fxRateForCoin(quoteCoin, account.assetPrices) ?? '1';
      if (strategy === 'hedge') {
        const est = Number(new D(bp.estimatedNotional).times(fx).toFixed(2));
        guardL205Open(jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', Number.isFinite(est) && est > 0 ? est : null, false, jobPair, undefined, 'hedge');
      }
      const view: BalancePreview = {
        previewId: randomUUID(),
        expiresAt: now() + 30_000,
        revision,
        strategy,
        venue: spec.venue,
        symbol: spec.symbol,
        side: spec.side,
        qty: bp.qty,
        reduceOnly: spec.reduceOnly,
        tif,
        limitPrice: bp.limitPrice,
        worstPrice: bp.worstPrice,
        slippageBps,
        estimatedNotional: bp.estimatedNotional,
        quoteCoin,
        requiredMargin: bp.requiredMargin,
        residualSide: info.residualSide,
        residualVenue: info.excessLeg.venue,
        residualSymbol: info.excessLeg.symbol,
        shortVenue: jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
        pair: jobPair,
        residualQty: info.residualQty,
        account,
      };
      return saveBalance(view, subject, revision, fence, generation);
    }
    if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
    if (s.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
    if (s.job.pending || s.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
    if (s.koruHistoryMissing) throw conflict('本批拒单原号记录缺失，请人工核对并在外部全平后交接');
    if (strategy === 'hedge' && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
    const localInfo = residualInfo(s.owned, s.job.plan.short ?? fallbackShort);
    if (localInfo.kind === 'abnormal') throw conflict(localInfo.reason);
    if (localInfo.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
    const orderSpec = strategy === 'reduce' ? localInfo.reduceOrder : localInfo.hedgeOrder;
    const readTarget = async () => {
      if (market.readQuote) {
        return await market.readQuote(orderSpec.venue, { fresh: true, capacity: !orderSpec.reduceOnly, funding: false });
      }
      const snap = await market.read(localInfo.shortVenue, true);
      return orderSpec.venue === 'GATE' ? snap.gate : snap.short;
    };
    // 取价和读账都可能晚到。先固定双腿，再于返回及保存时各核对一次。
    const start = balanceEpochs(options.runtime, localInfo.shortVenue);
    const readAccount = async () => {
      const account = await accountWithKoruVeto(book, client(), undefined, { requireComplete: true });
      observeManualBalance(options.runtime, account);
      const current = balanceEpochs(options.runtime, localInfo.shortVenue);
      if (current.some((leg, i) => leg.identity !== start[i].identity || leg.state !== start[i].state)) {
        throw conflict('持仓身份已变化，请重新预览一键平衡');
      }
      return { account, position: balancePosition(account, localInfo.shortVenue) };
    };
    const [targetQuote, { account, position }] = await Promise.all([readTarget(), readAccount()]);
    if (book.revision !== revision || options.busy) throw conflict('账户或任务有变更，请重新预览');
    const info = requireBalanceReady(book.state, account, now(), strategy, fallbackShort);
    verifyManualBalance(options.runtime, account);
    requireExitBalance(book.state, jobPair, account);
    const spec = strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
    if (spec.venue !== orderSpec.venue) throw conflict('残腿方向已变化，请重新预览');
    const bp = priceBalance(targetQuote, {
      strategy, side: spec.side, reduceOnly: spec.reduceOnly, qty: info.residualQty,
      slippageBps, feeBps: book.state.job!.plan.feeBps,
    }, now(), account);
    if (bp.errors.length || !bp.qty || !bp.limitPrice || !bp.worstPrice || !bp.estimatedNotional) {
      throw conflict(bp.errors.join('；') || '无法生成一键平衡报价');
    }
    if (strategy === 'hedge') {
      const est = Number(new D(bp.estimatedNotional).toFixed(2));
      guardL205Open(info.shortVenue, Number.isFinite(est) && est > 0 ? est : null, false, undefined, undefined, 'hedge');
    }
    const view: BalancePreview = {
      previewId: randomUUID(),
      expiresAt: now() + 30_000,
      revision,
      strategy,
      venue: spec.venue,
      side: spec.side,
      qty: bp.qty,
      reduceOnly: spec.reduceOnly,
      tif: 'FOK',
      limitPrice: bp.limitPrice,
      worstPrice: bp.worstPrice,
      slippageBps,
      estimatedNotional: bp.estimatedNotional,
      requiredMargin: bp.requiredMargin,
      residualSide: info.residualSide,
      residualVenue: info.excessVenue,
      shortVenue: info.shortVenue,
      residualQty: info.residualQty,
      account,
    };
    return saveBalance(view, subject, revision, fence, generation, position);
  }

  function clearPreviews() {
    previews.clear();
    rebalanceReads.clear();
    rebalancePreviews.clear();
    balanceReads.clear();
    balancePreviews.clear();
  }
  function clearOpenPreviews() {
    for (const [id, p] of previews) if (p.view.plan.action === 'open' || canRestoreClose(p.view.plan)) previews.delete(id);
  }
  return {
    preview, balancePreview, rebalancePreview, previews, balancePreviews, rebalancePreviews, clearPreviews, clearOpenPreviews,
    hasPreview: () => [previews, balancePreviews, rebalancePreviews].some(cache =>
      [...cache.values()].some(item => item.revision === book.revision && item.view.expiresAt > now())),
    previewFor: (id: string) => previews.get(id)?.view ?? balancePreviews.get(id)?.view ?? rebalancePreviews.get(id)?.view,
  };
}
