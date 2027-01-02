import type { EngineHooks } from './portfolio.ts';
import { autoResumeJob } from './auto-resume.ts';
import { ContractError } from '../contracts.ts';
import { type createClient, makerBase, ReadFailure } from './client.ts';
import { readCredentials } from './credentials.ts';
import { absentAfter, conflictHandoffAfter, unknownIocHandoffAfter } from './execution.ts';
import { rememberEvidence } from './evidence.ts';
import { isPairCleanlyMatched } from './generic-exec.ts';
import { active, D, isFlat, requireLeverageReady } from './guards.ts';
import { buildCrossExLocalHistory, type CrossExLocalHistoryQuery, type CrossExLocalHistorySnapshot } from './history.ts';
import { hedgeQuality } from './hedge-quality.ts';
import { conflict, makerCloseReview, venues, type ExecutionRecord, type Ledger } from './ledger.ts';
import type { MarketFeed } from './market.ts';
import {
  activeOwnedSymbols, isLegacyKoruPair, legacyKoruPair, ownedSymbolMap, pairKey, isTradingPair, parseSymbolInfo,
  quoteCoinOf, resolvePair,
} from './pair.ts';
import { calibratePositionPnl } from './pnl-calibration.ts';
import { portfolioConflictView } from './portfolio-account.ts';
import { canHandoffFlatKoru } from './portfolio-handoff.ts';
import { currentPair, reconciliationNotice } from './portfolio-risk.ts';
import { reviewBatch, reviewBlock } from './pepe-review.ts';
import { buildRebalanceView, computeRebalanceMetrics, emptyRebalanceState, observeClosePositions } from './rebalance.ts';
import { isTradingVenue, type Account, type Job, type PairConfig, type ShortVenue, type State, type Venue } from './types.ts';
import { sessionScope, repairs, fingerprint, reason, type ServiceReads, normL205Sym } from './service-access.ts';
import type { CrossExLocalSnapshot, CrossExL205Snapshot } from './service.ts';

function pendingLeverageView(pending: Ledger['leverage']): State['pendingLeverage'] {
  if (!pending) return null;
  const { venue, symbol, target, requestedAt, requestId } = pending;
  return { venue, ...(symbol && { symbol }), target, requestedAt, requestId };
}

interface ViewOptions extends ServiceReads {
  hooks: Pick<EngineHooks, 'fees' | 'historySymbols'>;
  clientFactory: typeof createClient;
  market: MarketFeed;
  dividendPosition(s: Ledger): Job['plan'] | undefined;
  adlView(account: State['account'], quotes: State['market']): State['adl'];
  readonly stopping: boolean;
  readonly working: boolean;
  readonly commanding: boolean;
  readonly held?: { uid: string };
}

type StateSnapshot = {
  quotes: State['market'];
  account: State['account'];
  accountError: string | null;
  accountFailure?: unknown;
  historyError: string | null;
  historyLoaded: boolean;
  orders: State['orders'];
  trades: State['trades'];
  ordersTruncated: boolean;
  tradesTruncated: boolean;
};

export function createServiceViews(options: ViewOptions) {
  const { book, dir, ready, client, reads, now, connected, blocked, hooks,
    currentActivePair, market, clientFactory, dividendPosition, adlView } = options;
  const inflightStates = new Map<string, Promise<StateSnapshot>>();
  let latestAccountCache: { account: Account; bindingFingerprint: string; updatedAt: number } | null = null;
  function readRecentExecutions() { return book.recentExecutions(10_000); }

  async function fetchSnapshot(
    short: ShortVenue, viewPair: PairConfig, useGenericMarket: boolean, binding: Ledger['binding'], loadHistory: boolean,
  ): Promise<StateSnapshot> {
    let accountError: string | null = null, historyError: string | null = null, historyLoaded = false;
    let accountFailure: unknown;
    let orders: State['orders'] = [], trades: State['trades'] = [];
    let ordersTruncated = false, tradesTruncated = false;
    async function privateView(): Promise<State['account']> {
      try {
        if (!binding && !readCredentials(dir)) return null;
        const symbols = [viewPair.legA, viewPair.legB].filter(l => isTradingVenue(l.venue)).map(l => l.symbol);
        if (loadHistory) symbols.push(...hooks.historySymbols());
        const api = client(undefined, symbols), read = reads.begin(), watch = read?.watch;
        const readBindingVersion = book.state.bindingVersion;
        try {
          const accountTask = api.account(watch).then(value => {
            if (value.uid === binding?.uid) {
              rememberEvidence(watch, value.openOrders);
              if (
                binding?.fingerprint
                && book.state.bindingVersion === readBindingVersion
                && book.state.binding?.fingerprint === binding.fingerprint
                && (!latestAccountCache || latestAccountCache.bindingFingerprint !== binding.fingerprint || value.at >= latestAccountCache.updatedAt)
              ) {
                observeClosePositions(book, value);
                latestAccountCache = { account: structuredClone(value), bindingFingerprint: binding.fingerprint, updatedAt: value.at };
              }
            }
            return value;
          }).finally(watch?.openOrdersDone);
          if (!loadHistory) {
            read?.historyDone();
            try { return await accountTask; }
            catch (error) {
              accountFailure = error;
              accountError = reason(error);
              return null;
            }
          }
          const [balance, history] = await Promise.allSettled([
            accountTask,
            api.history(watch).then(value => {
              rememberEvidence(watch, value.orders, value.trades);
              return value;
            }).finally(read?.historyDone),
          ]);
          if (balance.status === 'rejected') {
            accountError = reason(balance.reason);
            if (history.status === 'fulfilled' || !(history.reason instanceof ReadFailure && history.reason.auth)) {
              accountFailure = balance.reason;
            }
          }
          if (history.status === 'fulfilled') {
            ({ orders, trades } = history.value);
            ordersTruncated = Boolean(history.value.ordersTruncated);
            tradesTruncated = Boolean(history.value.tradesTruncated);
            historyLoaded = true;
          } else historyError = reason(history.reason);
          return balance.status === 'fulfilled' ? balance.value : null;
        } finally { read?.finish(); }
      } catch (error) {
        accountError = error instanceof ContractError ? error.message : reason(error);
        if (loadHistory) {
          historyError = accountError;
          historyLoaded = false;
          ordersTruncated = false;
          tradesTruncated = false;
        }
        return null;
      }
    }
    const [quotes, account] = await Promise.all([
      useGenericMarket ? market.readPair!(viewPair, false) : market.read(short, false),
      privateView(),
    ]);
    return { quotes, account, accountError, accountFailure, historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated };
  }

  async function state(short: ShortVenue, subject = '', opts: { history?: boolean; pair?: PairConfig } = {}, retry = true): Promise<State> {
    await ready;
    const revision = book.revision;
    const { binding, bindingVersion } = book.state;
    const storedPair = book.state.activePair;
    const viewPair = opts.pair ?? (
      storedPair && (!isLegacyKoruPair(storedPair) || storedPair.legB.venue === short)
        ? storedPair
        : legacyKoruPair(short)
    );
    const useGenericMarket = !isLegacyKoruPair(viewPair) && Boolean(market.readPair);
    const hasPendingOrder = Boolean(book.state.job?.pending || book.state.job?.ioc || book.state.rebalance?.pending);
    const mustHistory = Boolean(hasPendingOrder || book.state.job?.status === 'review');
    const loadHistory = (opts.history ?? true) || mustHistory;
    const coalesce = !hasPendingOrder;
    const fetch = () => fetchSnapshot(short, viewPair, useGenericMarket, binding, loadHistory);
    let result: StateSnapshot;
    if (coalesce) {
      const key = `${useGenericMarket ? pairKey(viewPair) : short}:${loadHistory ? 1 : 0}:${revision}`;
      let inflight = inflightStates.get(key);
      if (!inflight) {
        inflight = fetch().finally(() => {
          if (inflightStates.get(key) === inflight) inflightStates.delete(key);
        });
        inflightStates.set(key, inflight);
      }
      result = await inflight;
    } else {
      result = await fetch();
    }
    const { quotes } = result;
    let { account, accountError, historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated } = result;
    if (revision !== book.revision) {
      if (retry) return state(short, subject, opts, false);
      account = null;
      orders = [];
      trades = [];
      ordersTruncated = false;
      tradesTruncated = false;
      historyLoaded = false;
      accountError = historyError = '任务或账户正在变化，等待最新现场';
    } else if (account && (account.at > now() || now() - account.at >= 6000)) {
      account = null;
      accountError = '账户现场已过期，请刷新';
    }
    const s = book.state, evidence = book.evidence;
    if (bindingVersion !== s.bindingVersion) throw conflict('连接已变化，请刷新');
    let portfolioConflict: State['portfolioConflict'];
    if (subject && binding && revision === book.revision && !account && result.accountFailure &&
        !options.stopping && !blocked() && isTradingPair(viewPair)) {
      try {
        portfolioConflict = portfolioConflictView(result.accountFailure, viewPair, binding.uid, now());
        if (portfolioConflict) connected();
      } catch { portfolioConflict = undefined; }
    }
    let leverageBlocked = blocked() ? '执行账本暂不可写' : accountError;
    if (account && !leverageBlocked) {
      try { requireLeverageReady(s, account, now()); }
      catch (error) { leverageBlocked = error instanceof ContractError ? error.message : '无法核实持仓归属'; }
    }
    const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
    const recentExecs = account && binding && account.uid === binding.uid ? readRecentExecutions() : null;
    const pnlCalibrations = recentExecs ? calibratePositionPnl({
      account,
      owned: s.owned,
      ownedBySymbol: ownedMap,
      activePair: s.activePair,
      job: s.job,
      rebalance: s.rebalance,
      adl: s.adl,
      blocked: blocked(),
      evidence,
      iocEvidence: book.iocEvidence,
      positionIdentitiesBySymbol: makerBase(account!)?.positionsBySymbol,
      executions: recentExecs.rows,
      executionsTruncated: recentExecs.truncated,
    }) : undefined;
    const rebState = { ...(s.rebalance ?? emptyRebalanceState()), daily: book.rebalanceDaily(viewPair) };
    const rebMetrics = s.binding && isTradingPair(viewPair) ? computeRebalanceMetrics({
      pair: viewPair,
      owned: s.owned,
      ownedBySymbol: ownedMap,
      account,
      market: quotes,
      config: rebState.config, daily: rebState.daily,
      now: now(),
    }) : null;
    // 仅登录页面可预热。核对当前绑定与磁盘凭据，后台读取不加入账户/交易调度，不进入本地只读快照。
    let accountFees: State['accountFees'];
    if (subject && !options.stopping && !blocked() && binding && account?.uid === binding.uid && !accountError) {
      try {
        const credentials = connected();
        accountFees = hooks.fees.view(binding.uid, bindingVersion, viewPair, async () => {
          const api = clientFactory(credentials, undefined, undefined, binding.uid);
          if ((api.readBackoff?.() ?? 0) > 0) return;
          const rates = await api.accountFees?.();
          if (options.stopping || book.state.bindingVersion !== bindingVersion) return;
          connected();
          return rates;
        });
      } catch { hooks.fees.invalidate(binding.uid, bindingVersion); }
    } else if (subject && binding && (accountError || account?.uid !== binding.uid)) {
      hooks.fees.invalidate(binding.uid, bindingVersion);
    }
    const review = reviewBatch(book);
    return {
      ...(accountFees && { accountFees }),
      sessionScope: sessionScope(subject), revision: book.revision,
      bindingVersion, leverageBlocked, pendingLeverage: pendingLeverageView(s.leverage), absentAfter: blocked() ? null : absentAfter(s),
      conflictHandoffAfter: blocked() ? null : conflictHandoffAfter(s),
      unknownIocHandoffAfter: blocked() ? null : unknownIocHandoffAfter(s),
      pendingId: evidence.pendingId, pendingFill: evidence.pendingFill,
      pendingPositive: evidence.pendingPositive, pendingConflict: evidence.pendingConflict,
      iocId: book.iocEvidence?.pendingId, iocFill: book.iocEvidence?.pendingFill,
      iocConflict: book.iocEvidence?.pendingConflict, iocPositive: book.iocEvidence?.pendingPositive,
      now: now(), configured: Boolean(binding), market: quotes, account, accountError,
      ...(portfolioConflict && { portfolioConflict }),
      historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated,
      ...(recentExecs && historyLoaded && !blocked()
        ? { historyRepairBatches: repairs(recentExecs.groups, orders),
            hedgeQuality: hedgeQuality(recentExecs, bindingVersion, s.bindingExecFloor) } : {}),
      owned: s.owned, ownedBySymbol: ownedMap,
      ...(pnlCalibrations ? { pnlCalibrations } : {}),
      activePair: viewPair, ownedPair: s.activePair,
      adl: adlView(account, quotes),
      rebalance: buildRebalanceView(rebState, rebMetrics),
      job: s.job, autoRecovering: !blocked() && Boolean(autoResumeJob(s)),
      reviewBatch: review,
      reviewBlock: review === 'unsettled' ? reviewBlock(book) : undefined,
      ...(!blocked() && canHandoffFlatKoru(book) && {
        flatKoruHandoff: true as const, ...(!s.koruHistoryMissing && { flatKoruBalance: true as const }),
      }),
      ...(makerCloseReview(s.closeReview) && { balanceCloseReview: true }),
      notice: blocked() ? '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对'
        : reconciliationNotice(s, currentPair(s) ?? viewPair, account, review === 'precision' || review === 'pepe', !!portfolioConflict),
    };
  }

  /** Pure synchronous local state snapshot for read-only tokens and daily reports (0 external HTTP calls). */
  function readonlyState(): CrossExLocalSnapshot {
    const s = book.state, evidence = book.evidence;
    const activePair = !s.activePair && !active(s) && !new D(s.owned.OKX).isZero() ? legacyKoruPair('OKX') : currentActivePair();
    const ownedBySymbol = ownedSymbolMap(s.owned, s.ownedBySymbol);
    const quotes = new Set(Object.keys(ownedBySymbol).filter(sym => !new D(ownedBySymbol[sym]!).isZero()).map(quoteCoinOf));
    const prices = latestAccountCache?.account.assetPrices;
    const needsRates = prices && [...quotes].some(coin => coin && prices[coin] !== undefined && (coin !== 'USDT' || prices[coin] !== '1'));
    const cached = needsRates ? latestAccount()?.account : null;
    const quoteRates = cached?.assetPrices ? {
      at: cached.at,
      assetPrices: Object.fromEntries(Object.entries(cached.assetPrices).filter(([coin]) => quotes.has(coin))),
    } : undefined;
    const isBlocked = blocked();
    const lockMissing = Boolean(s.binding) && (!options.held || options.held.uid !== s.binding!.uid);
    const leverageBlocked = isBlocked
      ? '执行账本暂不可写'
      : lockMissing
        ? '未取得本机 CrossEx 账户锁'
        : s.leverage
          ? `存在待核实杠杆变更（${s.leverage.venue} -> ${s.leverage.target}x）`
          : null;
    return {
      now: now(),
      revision: book.revision,
      configured: Boolean(s.binding),
      bindingVersion: s.bindingVersion,
      accountUid: s.binding?.uid ?? null,
      ledgerBlocked: isBlocked,
      working: options.working,
      commanding: options.commanding,
      inBatch: s.inBatch,
      leverageBlocked,
      pendingLeverage: pendingLeverageView(s.leverage),
      absentAfter: isBlocked ? null : absentAfter(s),
      conflictHandoffAfter: isBlocked ? null : conflictHandoffAfter(s),
      unknownIocHandoffAfter: isBlocked ? null : unknownIocHandoffAfter(s),
      pendingId: evidence.pendingId,
      pendingFill: evidence.pendingFill,
      pendingPositive: evidence.pendingPositive,
      pendingConflict: evidence.pendingConflict,
      pendingTrades: Object.keys(evidence.pendingTrades),
      iocId: book.iocEvidence?.pendingId ?? null,
      iocFill: book.iocEvidence?.pendingFill ?? null,
      iocPositive: Boolean(book.iocEvidence?.pendingPositive),
      iocConflict: Boolean(book.iocEvidence?.pendingConflict),
      owned: s.owned,
      ownedBySymbol,
      activePair,
      residualOwned: !isPairCleanlyMatched(s, activePair),
      quoteRates,
      ...(dividendPosition(s) ? { dividendPosition: dividendPosition(s) } : {}),
      rebalance: buildRebalanceView(s.rebalance, null),
      job: s.job,
      notice: isBlocked ? '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对' : reconciliationNotice(s, activePair),
    };
  }
  function localHistoryInput() {
    if (blocked()) return { rows: [] as ExecutionRecord[], lastOrders: book.state.job?.lastOrders ?? [], truncated: true };
    const { rows, truncated } = book.recentExecutions(5000);
    return { rows, lastOrders: book.state.job?.lastOrders ?? [], truncated };
  }
  function readonlyLocalHistory(query: CrossExLocalHistoryQuery): CrossExLocalHistorySnapshot {
    const pair = currentActivePair();
    return buildCrossExLocalHistory([localHistoryInput()], query, now(), pair ? pairKey(pair) : null);
  }
  /** 纯本地同步只读 L205 占用声明（供平台级 L205 仲裁器查询，0 外网请求）。 */
  function l205Claims(): CrossExL205Snapshot {
    const s = book.state;
    const isBlocked = blocked();
    const uid = s.binding?.uid ?? null;
    const lockMissing = Boolean(uid) && (!options.held || options.held.uid !== uid);
    const hasBusy = isBlocked || options.working || options.commanding || active(s) || Boolean(s.leverage) || !isFlat(s.owned, s.ownedBySymbol);
    const activeVenues = new Set<Venue>();
    const activeSyms = new Set<string>();
    if (hasBusy && uid) {
      for (const venue of venues) {
        if (!new D(s.owned[venue]).isZero()) {
          activeVenues.add(venue);
          activeSyms.add('KORUUSDT');
        }
      }
      for (const sym of activeOwnedSymbols(s)) {
        const info = parseSymbolInfo(sym);
        if (info) {
          activeVenues.add(info.venue);
          activeSyms.add(`${info.base}${info.quote}`);
        }
      }
      if (s.job?.plan) {
        const p = resolvePair(s.job.plan);
        activeVenues.add(p.legA.venue);
        activeVenues.add(p.legB.venue);
        activeSyms.add(normL205Sym(p.legA.symbol));
        activeSyms.add(normL205Sym(p.legB.symbol));
      }
      if (s.rebalance?.pending?.intent.symbol) {
        activeVenues.add(s.rebalance.pending.intent.venue);
        activeSyms.add(normL205Sym(s.rebalance.pending.intent.symbol));
      }
      if (s.leverage?.venue) {
        activeVenues.add(s.leverage.venue);
        activeSyms.add(s.leverage.symbol ? normL205Sym(s.leverage.symbol) : 'KORUUSDT');
      }
      if (activeVenues.size === 0) activeVenues.add('GATE');
      if (activeSyms.size === 0) activeSyms.add('KORUUSDT');
    }
    const symsList = [...activeSyms].sort();
    const reasonText = isBlocked
      ? 'CrossEx 执行账本不可写，无法确认持仓与在途委托（fail-closed）'
      : lockMissing
        ? 'CrossEx 未取得本机同 UID 账户锁，状态未核实（fail-closed）'
        : hasBusy
          ? `CrossEx 持有 ${symsList.join('/')} 仓位、进行中任务或待核实操作（L205 隔离）`
          : null;
    return {
      configured: Boolean(uid),
      uid,
      blocked: isBlocked,
      lockMissing,
      busy: hasBusy,
      venues: [...activeVenues],
      symbol: symsList[0] ?? 'KORUUSDT',
      symbols: symsList,
      reason: reasonText,
    };
  }
  /** 纯只读返回最近一次匹配当前绑定指纹的 CrossEx 内存账户快照（供总览保证金复用，0 外网请求，遵守 L207）。 */
  function latestAccount(): { account: Account; bindingFingerprint: string; updatedAt: number } | null {
    const binding = book.state.binding;
    if (!binding || !latestAccountCache || latestAccountCache.bindingFingerprint !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      latestAccountCache = null;
      return null;
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    return latestAccountCache;
  }
  /** 仅限进程内受白名单管控的跨模块只读复用调用：每次实时复检磁盘凭据与绑定指纹（遵守 L207）。 */
  function readCredentialsForReuse(): { apiKey: string; apiSecret: string; uid: string; revision: string } | null {
    const binding = book.state.binding;
    if (!binding) return null;
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      latestAccountCache = null;
      return null;
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    return { apiKey: creds.key, apiSecret: creds.secret, uid: binding.uid, revision: binding.fingerprint };
  }

  return {
    state, readonlyState, localHistoryInput, readonlyLocalHistory, l205Claims, latestAccount, readCredentialsForReuse,
    clearAccount() { latestAccountCache = null; },
  };
}
