import { accountKey, ContractError, exactKeys, oneOf, reject, text, UUID, VENUES, type AccountBinding, type Action, type Environment, type Quote, type Venue } from '../contracts.ts';
import { anySignal } from '../any-signal.mjs';
import type { VenueConnector } from '../connector.ts';
import { PEPE_SYMBOL, manualStoredQuantity } from '../live/pepe-units.ts';
import { nativeVenueSymbol } from '../live/native-symbols.ts';
import { add, cmp, mul } from '../decimal.ts';
import { createNativePortfolio, emptyNativePortfolioView, matchesNativePositionSize, maskAccountId, type NativePortfolioAccountsSnapshot } from '../dual-leg/native-portfolio.ts';
import { commandResolution, commandDigest as digest, readCommandReceipt } from '../legs/command-receipts.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import type { IncreasePosition, Pair } from '../legs/pair-policy.ts';
import { WriterLostError, type createExecutorCore, type FourLegPreview, type PairPreview, type Preview, type Job } from '../legs/executor.ts';
import { nativeIntent, nativeMakerLeadIsShort, NATIVE_PORTFOLIO_READ_MS, parseNativeTicket, type NativePair, type NativeTicket } from '../native-contracts.ts';
import type { Store } from '../store.ts';
import type { createNativeRules as CreateNativeRules } from './rules.ts';
import type { NativeOpenBudget } from './execution.ts';
import type { Rule } from './records.ts';
import { initialLadderQuantity, quantityGrid, sizeLadder } from './ladder.ts';
import { timedInputs, timedQuantity } from './timed.ts';
import { mailbox, type LoopContext } from './wakeup.ts';
import type { NativeDepth } from './execution-depth.ts';
import { dynamicPair, protectNativePlan, protectedExecution, triggerBands } from './execution-price.ts';
import { createNativeAdlGuard, type NativeAdlTriggerInput } from './adl-guard.ts';
import { createNativeSingleOrder } from './single-order.ts';

type Core = ReturnType<typeof createExecutorCore>;
const VAR_PREVIEW_TIMEOUT_MS = 55_000;

export function createNativeExecution({ db, connectors, environment, executor, pairExecution, createNativeRules, nativeDepth, checkExternalNativeConflict }: {
  nativeDepth?: NativeDepth;
  db: Store['db'];
  connectors: readonly VenueConnector[];
  environment: Environment;
  executor: Pick<Core['executor'], 'assertWriter' | 'budgets' | 'confirmedJob' | 'generation' | 'jobView' | 'publicPreview' | 'recentJobs' | 'recentJobStatuses' | 'retired' | 'unregisterAccount'>;
  pairExecution: Core['pairExecution'];
  createNativeRules?: typeof CreateNativeRules;
  checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[], action?: Action) => void;
}) {
  const { assertWriter, confirmedJob, jobView, publicPreview, unregisterAccount: rawUnregisterAccount } = executor;
  const { now, currentPreview, confirmInTransaction, planPair, storePreview, readPairQuotes, checkPairBooks } = pairExecution;
  const pendingHandoffBySymbolStmt = db.prepare(`SELECT 1 FROM operations o JOIN jobs j ON j.id = o.job_id
    WHERE j.status = 'attention'
      AND (
        NOT json_valid(j.json)
        OR NOT json_valid(o.json)
        OR (
          json_extract(j.json, '$.market') = 'native'
          AND json_extract(j.json, '$.acknowledgedAt') IS NOT NULL
          AND json_extract(o.json, '$.nativeManualAt') IS NULL
          AND (o.settled = 0 OR json_extract(o.json, '$.nativePositionPending') = 1)
          AND json_extract(j.json, '$.legs[' || o.leg || '].accountKey') = ?
          AND json_extract(j.json, '$.legs[' || o.leg || '].symbol') = ?
        )
      )
    LIMIT 1`);
  const pendingHandoffByAccountStmt = db.prepare(`SELECT 1 FROM operations o JOIN jobs j ON j.id = o.job_id
    WHERE j.status = 'attention'
      AND (
        NOT json_valid(j.json)
        OR NOT json_valid(o.json)
        OR (
          json_extract(j.json, '$.market') = 'native'
          AND json_extract(j.json, '$.acknowledgedAt') IS NOT NULL
          AND json_extract(o.json, '$.nativeManualAt') IS NULL
          AND (o.settled = 0 OR json_extract(o.json, '$.nativePositionPending') = 1)
          AND EXISTS (
            SELECT 1 FROM json_each(j.json, '$.legs') l
            WHERE (
              json_extract(l.value, '$.index') = o.leg
              OR (json_extract(l.value, '$.index') IS NULL AND l.key = o.leg)
            )
            AND (
              json_extract(l.value, '$.accountKey') = ?
              OR (json_extract(l.value, '$.accountKey') IS NULL AND json_extract(l.value, '$.venue') = ?)
            )
          )
        )
      )
    LIMIT 1`);
  const hasPendingHandoffForLeg = (accKey: string, symbol: string): boolean => {
    try { return Boolean(pendingHandoffBySymbolStmt.get(accKey, symbol)); }
    catch { return true; }
  };
  const hasPendingHandoffForAccount = (accKey: string, venue: Venue): boolean => {
    try { return Boolean(pendingHandoffByAccountStmt.get(accKey, venue)); }
    catch { return true; }
  };
  const guardPendingHandoff = (symbol: string, venues: readonly Venue[]): void => {
    for (const venue of venues) {
      const binding = pairExecution.boundAccount(venue);
      if (binding && hasPendingHandoffForLeg(accountKey(binding), symbol)) {
        reject('native_order_pending', '前次人工接管仍有待核对的原委托或持仓，请先刷新核实或确认人工处理后再发起新委托', 409);
      }
    }
  };
  const nativeSpreads = !!createNativeRules;
  let nativePortfolioDirty = false;
  const rulesWake = mailbox(), jobsWake = mailbox();
  let listening = false;

  let nativeRules: ReturnType<typeof CreateNativeRules> | undefined, nativeError: string | null = null;
  let nativePortfolio: ReturnType<typeof createNativePortfolio> | undefined;
  let adlGuard: ReturnType<typeof createNativeAdlGuard> | undefined;
  let manualTable = false;
  const byVenue = new Map(connectors.map(connector => [connector.venue, connector]));
  // Keep a bound account whose connector disappeared so its failed reads are visible in the portfolio.
  const activeNativeBindings = () => VENUES.map(pairExecution.boundAccount)
    .filter((binding): binding is AccountBinding => binding !== undefined && byVenue.get(binding.venue)?.available?.() !== false);
  const requireNative = () => nativeRules ?? reject('native_unavailable', nativeError ?? '请在设置中导入原油执行账户或配置 Variational 会话以启用原生跨所套利', 503);
  async function prepareNative(ticket: NativeTicket, session: string, bounds?: [string, string], budget?: NativeOpenBudget, onQuoteRead?: () => void, threshold?: string, requireFok?: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    assertWriter();
    if (pairExecution.draining) reject('shutting_down', '服务正在停止', 503);
    checkExternalNativeConflict?.(ticket.symbol, [ticket.longVenue, ticket.shortVenue], ticket.action);
    adlGuard?.guardPair(ticket.symbol, [ticket.longVenue, ticket.shortVenue]);
    guardPendingHandoff(ticket.symbol, [ticket.longVenue, ticket.shortVenue]);
    requireNative().guard(ticket, session);
    if (!pairExecution.venueAvailable(ticket.longVenue) || !pairExecution.venueAvailable(ticket.shortVenue)) {
      reject('account_missing', '请先配置并连接两家交易所的执行账户', 409);
    }
    const automation = ticket.automation;
    const jointThreshold = bounds && (dynamicPair(ticket) || (ticket.firstLegMaker && (ticket.increase || ticket.makerLeadSide))) ? threshold : undefined;
    if (bounds && jointThreshold !== undefined && dynamicPair(ticket)) bounds = triggerBands(ticket, bounds, budget?.cap);
    let pair!: Awaited<ReturnType<typeof planPair>>;
    if (automation?.ladder) {
      const ladder = automation.ladder;
      if (ladder.sizing || ticket.quantity !== '0') reject('native_ladder', '请由执行服务根据最新行情换算梯度数量');
      const requests = [ticket.longVenue, ticket.shortVenue].map(venue => ({ venue, symbol: ticket.symbol }));
      const sizeFromFresh = async () => {
        const [instruments, quotes] = await Promise.all([
          Promise.all(requests.map(leg => pairExecution.readInstrument(leg.venue, leg.symbol, signal))),
          readPairQuotes(requests, leg => pairExecution.readQuote(leg.venue, leg.symbol, undefined, signal)),
        ]);
        const books = [quotes[0]!, quotes[1]!] as const;
        checkPairBooks(books);
        return { sizing: sizeLadder([instruments[0]!, instruments[1]!], books, ticket.slippageBps), books };
      };
      const first = await sizeFromFresh();
      const initialStep = first.sizing.step;
      let currentLadder = { ...ladder, sizing: first.sizing };
      ticket = { ...ticket, quantity: initialLadderQuantity(currentLadder, first.books), automation: { ...automation, ladder: currentLadder } };
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        try {
          pair = await planPair(nativeIntent(ticket, bounds), onQuoteRead, signal);
        } catch (error) {
          if (attempt < 3 && error instanceof ContractError && (error.code === 'quantity_range' || error.code === 'min_notional')) {
            const refreshed = await sizeFromFresh();
            if (refreshed.sizing.step !== initialStep) {
              reject('native_instrument', '换算期间两所数量步长发生变化，请重新预览', 409);
            }
            currentLadder = { ...ladder, sizing: refreshed.sizing };
            ticket = { ...ticket, quantity: initialLadderQuantity(currentLadder, refreshed.books), automation: { ...automation, ladder: currentLadder } };
            continue;
          }
          throw error;
        }
        const [long, short] = pair.plan.legs;
        const current = sizeLadder([long.instrument, short.instrument], pair.quoteEvidence, ticket.slippageBps);
        const sizing = currentLadder.sizing;
        if (current.step !== initialStep) {
          reject('native_instrument', '换算期间两所数量步长发生变化，请重新预览', 409);
        }
        if (current.minQuantity === sizing.minQuantity && current.maxQuantity === sizing.maxQuantity &&
          current.longMinimum === sizing.longMinimum && current.shortMinimum === sizing.shortMinimum) break;
        if (attempt >= 3) reject('native_instrument', '换算期间两所数量限制发生变化，请重新预览', 409);
        currentLadder = { ...ladder, sizing: current };
        ticket = { ...ticket, quantity: initialLadderQuantity(currentLadder, pair.quoteEvidence), automation: { ...automation, ladder: currentLadder } };
      }
    } else if (automation?.timed) {
      const timed = automation.timed;
      if (ticket.quantity !== '0') reject('native_timed', '请由执行服务换算分时首批数量');
      const readGrid = async () => quantityGrid(await Promise.all([
        pairExecution.readInstrument(ticket.longVenue, ticket.symbol, signal),
        pairExecution.readInstrument(ticket.shortVenue, ticket.symbol, signal),
      ]));
      const firstGrid = await readGrid();
      ticket = { ...ticket, quantity: timedQuantity(timed, firstGrid, timed.totalQuantity) };
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        try {
          pair = await planPair(nativeIntent(ticket, bounds), onQuoteRead, signal);
        } catch (error) {
          if (attempt < 3 && error instanceof ContractError && (error.code === 'quantity_range' || error.code === 'min_notional')) {
            const nextGrid = await readGrid();
            if (nextGrid.step !== firstGrid.step) reject('native_instrument', '换算期间两所数量步长发生变化，请重新预览', 409);
            ticket = { ...ticket, quantity: timedQuantity(timed, nextGrid, timed.totalQuantity) };
            continue;
          }
          throw error;
        }
        const { grid, books } = timedInputs(ticket, pair.plan.legs, pair.quoteEvidence);
        if (grid.step !== firstGrid.step) reject('native_instrument', '换算期间两所数量步长发生变化，请重新预览', 409);
        const quantity = timedQuantity(timed, grid, timed.totalQuantity, ticket.action === 'open' ? books : undefined);
        if (quantity === ticket.quantity) break;
        if (attempt >= 3) reject('native_timed', '首批询价时最小下单量变化，请重新预览', 409);
        ticket = { ...ticket, quantity };
      }
    } else {
      // Obtain a fresh quote for the exact first order, including size-dependent RFQs.
      pair = await planPair(nativeIntent(ticket, bounds), onQuoteRead, signal);
    }
    signal?.throwIfAborted();
    protectNativePlan(pair.plan, pair.quoteEvidence, !!bounds, jointThreshold, requireFok);
    // A fresh interactive preview can authorize the change. Automatic re-previews only inherit the original rule's grant.
    const binance = pair.plan.legs.find(leg => leg.venue === 'binance' && leg.binanceOpposite !== undefined);
    if (binance && (!bounds || budget?.binanceAutoLower === true)) binance.binanceAutoLower = true;
    if (bounds && nativeDepth?.owns(pair.quoteEvidence[0])) {
      protectedExecution({ action: ticket.action, legs: pair.plan.legs }, pair.quoteEvidence, nativeDepth);
    }
    if (budget && ticket.action === 'open') {
      pair.plan.nativeOpenCap = budget.cap;
      if (budget.floor) pair.plan.nativeOpenFloor = budget.floor;
    }
    checkExternalNativeConflict?.(ticket.symbol, [ticket.longVenue, ticket.shortVenue], ticket.action);
    adlGuard?.guardPair(ticket.symbol, [ticket.longVenue, ticket.shortVenue]);
    guardPendingHandoff(ticket.symbol, [ticket.longVenue, ticket.shortVenue]);
    const owner = requireNative().guard(ticket, session);
    checkPepeManual(ticket);
    checkIncrease(pair.plan, owner);
    storePreview(pair.plan, session);
    return pair;
  }
  if (createNativeRules) {
    nativePortfolio = createNativePortfolio({
      connectors,
      accounts: activeNativeBindings,
      now,
      timeoutMs: executor.budgets.callTimeoutMs,
    });
    try {
      // Like the store's read indexes, older versions can open the same database unchanged.
      db.exec("CREATE INDEX IF NOT EXISTS read_native_jobs_created ON jobs(created_at) WHERE json_extract(json,'$.market')='native'");
      const hooks = {
        now, fence: pairExecution.fence, confirmInTransaction, confirmedJob, job: jobView, checkBooks: checkPairBooks,
        prepareNativePause: pairExecution.prepareNativePause,
        boundVenues: () => activeNativeBindings().map(binding => binding.venue),
        checkMaintenance({ ticket, principals }: Rule) {
          if (pairExecution.draining || pairExecution.closed) reject('shutting_down', '服务正在停止', 503);
          const venues = [ticket.longVenue, ticket.shortVenue];
          checkExternalNativeConflict?.(ticket.symbol, venues, ticket.action);
          adlGuard?.guardPair(ticket.symbol, venues);
          guardPendingHandoff(ticket.symbol, venues);
          checkPepeManual(ticket);
          if (nativeMakerLeadIsShort(ticket)) venues.reverse();
          for (const [index, venue] of venues.entries()) {
            const binding = pairExecution.boundAccount(venue), original = principals[index];
            if (!binding || !original || !pairExecution.venueAvailable(venue) || accountKey(binding) !== original.accountKey ||
              binding.credentialVersion < original.credentialVersion || binding.accountMode !== original.accountMode) {
              reject('native_binding', '原生规则的原账户未连接或绑定已变化，请核对', 409);
            }
          }
        },
        async preview(...args: Parameters<typeof prepareNative>) {
          const { plan, quoteEvidence } = await prepareNative(...args);
          return { ...plan, quoteEvidence };
        },
        async instruments(pair: NativePair) {
          assertWriter();
          const [long, short] = await Promise.all([
            pairExecution.readInstrument(pair.longVenue, pair.symbol),
            pairExecution.readInstrument(pair.shortVenue, pair.symbol),
          ]);
          return [long, short] as const;
        },
        async books(pair: NativeTicket, quantity: string): Promise<[Quote, Quote]> {
          assertWriter();
          const [long, short] = await readPairQuotes([{ venue: pair.longVenue, symbol: pair.symbol, quantity }, { venue: pair.shortVenue, symbol: pair.symbol, quantity }],
            pair.automation?.openStrategy === 'sustained-30s' ? undefined : item => pairExecution.readExecutionQuote(
              item.venue, item.symbol, quantity, undefined, [pair.longVenue, pair.shortVenue]));
          const books: [Quote, Quote] = [long!, short!];
          checkPairBooks(books);
          return books;
        },
      };
      nativeRules = createNativeRules(db, hooks);
    } catch { nativeError = '原生规则库无法打开，请检查执行服务的数据目录'; }
    // Keep manual-mark table initialization isolated so a failure here never takes down native trading rules.
    try {
      // Manual single-leg marks live in a module-only table that older versions simply ignore.
      db.exec(`CREATE TABLE IF NOT EXISTS native_manual_positions (
        account_key TEXT NOT NULL, venue_symbol TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('long','short')),
        margin_mode TEXT NOT NULL DEFAULT '', quantity TEXT NOT NULL, session TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (account_key, venue_symbol, side, margin_mode))`);
      manualTable = true;
    } catch (error) {
      manualTable = false;
      process.stderr.write(`原生跨所手动持仓标记表初始化失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}\n`);
    }
    adlGuard = createNativeAdlGuard({
      db,
      connectors,
      boundAccount: pairExecution.boundAccount,
      assertWriter,
      fence: pairExecution.fence,
      now,
      callTimeoutMs: executor.budgets.callTimeoutMs,
      maxAgeMs: executor.budgets.sendQuoteMaxAgeMs,
      futureToleranceMs: executor.budgets.futureToleranceMs,
      currentPositions: () => nativePortfolio!.boundPositions(),
      checkConflict: (symbol, venues) => checkExternalNativeConflict?.(symbol, venues, 'close'),
      pauseOwnedRule: (pair, reason) => nativeRules?.pauseForAdl(pair, reason) ?? null,
    });
  }
  /** Marks of currently bound accounts only; rows of a replaced account never apply. */
  function manualMarks(): Map<string, string> {
    const marks = new Map<string, string>();
    if (!manualTable) return marks;
    const bindings = new Map(activeNativeBindings().map(binding => [accountKey(binding), binding]));
    if (!bindings.size) return marks;
    for (const row of db.prepare('SELECT account_key,venue_symbol,side,margin_mode,quantity FROM native_manual_positions').all()) {
      const binding = bindings.get(String(row.account_key));
      if (!binding) continue;
      marks.set(`${binding.venue}:${maskAccountId(binding.accountId)}:${String(row.venue_symbol)}:${String(row.side)}:${String(row.margin_mode)}`,
        String(row.quantity));
    }
    return marks;
  }
  /**
   * Tighten or drop manual marks under the single-writer fence.
   * When every bound account's position read is complete and error-free, judge against unmatched remainders (so closing a
   * manual leg alongside a paired leg clears the mark, and reductions tighten the confirmed cap instead of leaving slack
   * that could hide a future residual). When some account failed to read, only prune/tighten error-free accounts against
   * their own gross position so temporary read errors never wipe valid marks.
   */
  function pruneManualMarks() {
    if (!manualTable || !nativePortfolio || !nativeRules || nativeError
      || pairExecution.draining || pairExecution.closed || !pairExecution.held || executor.retired) return;
    try {
      pairExecution.fence(() => {
        const rows = db.prepare('SELECT account_key,venue_symbol,side,margin_mode,quantity FROM native_manual_positions').all();
        if (!rows.length) return;
        const bound = nativePortfolio!.boundPositions();
        if (!bound.length) return;
        const remove = db.prepare('DELETE FROM native_manual_positions WHERE account_key=? AND venue_symbol=? AND side=? AND margin_mode=?');
        const tighten = db.prepare('UPDATE native_manual_positions SET quantity=? WHERE account_key=? AND venue_symbol=? AND side=? AND margin_mode=?');
        const allComplete = bound.every(({ positions }) => positions.data !== null && !positions.error);
        if (allComplete) {
          const view = nativePortfolio!.view(nativeRules!.view(), [], manualMarks());
          const byKey = new Map(bound.map(({ binding }) => [accountKey(binding), { venue: binding.venue, masked: maskAccountId(binding.accountId) }]));
          for (const row of rows) {
            const key = String(row.account_key);
            const acc = byKey.get(key);
            if (!acc) continue;
            const venueSymbol = String(row.venue_symbol), side = String(row.side), mode = String(row.margin_mode), storedQty = String(row.quantity);
            const leg = view.unmatched.find(item => item.venue === acc.venue && item.accountId === acc.masked
              && item.venueSymbol === venueSymbol && item.side === side && (item.marginMode ?? '') === mode);
            if (!leg || leg.ruleId !== null || cmp(leg.quantity, '0') <= 0) {
              remove.run(key, venueSymbol, side, mode);
            } else {
              const remaining = leg.tradableNative ? manualStoredQuantity(acc.venue, venueSymbol, leg.quantity) : leg.quantity;
              if (cmp(remaining, storedQty) < 0) tighten.run(remaining, key, venueSymbol, side, mode);
            }
          }
          return;
        }
        for (const { binding, positions } of bound) {
          if (positions.data === null || positions.error) continue;
          const key = accountKey(binding);
          for (const row of rows) {
            if (row.account_key !== key) continue;
            const venueSymbol = String(row.venue_symbol), side = String(row.side), mode = String(row.margin_mode), storedQty = String(row.quantity);
            let gross = '0';
            for (const position of positions.data) {
              if ((position.venueSymbol ?? position.symbol) === venueSymbol
                && position.side === side && (position.marginMode ?? '') === mode && cmp(position.quantity, '0') > 0) {
                gross = add(gross, position.tradableNative ? manualStoredQuantity(binding.venue, venueSymbol, position.quantity) : position.quantity);
              }
            }
            if (cmp(gross, '0') <= 0) remove.run(key, venueSymbol, side, mode);
            else if (cmp(gross, storedQty) < 0) tighten.run(gross, key, venueSymbol, side, mode);
          }
        }
      });
    } catch (error) {
      if (error instanceof WriterLostError) return;
      throw error;
    }
  }
  const single = createNativeSingleOrder({
    db, executor, pair: pairExecution, connectors: byVenue, depth: nativeDepth,
    view: () => portfolioView(requireNative().view(), activeNativeBindings().map(binding => binding.venue)),
    positions: () => nativePortfolio?.boundPositions() ?? [],
    ready: bound => !!(manualTable && adlGuard?.enabled && adlGuard.portfolioReady(bound)),
    checkOwnership(symbol, venues, action) {
      checkExternalNativeConflict?.(symbol, venues, action);
      adlGuard?.guardPair(symbol, venues);
    },
  });
  function portfolioView(rules: ReturnType<ReturnType<typeof CreateNativeRules>['view']>, activeVenues: Venue[]) {
    if (!nativePortfolio) return emptyNativePortfolioView(now());
    const view = nativePortfolio.view(rules, activeVenues, manualMarks());
    adlGuard?.describePairs(nativePortfolio.boundPositions(), view.pairs);
    single.describe(view, nativePortfolio.boundPositions(), new Set(rules.filter(r => r.phase !== 'ended').map(r => r.ticket.symbol)));
    return view;
  }

  // 分时规则可从非零底仓启动。预览和受理之间也可能新增手动标记，受理事务内须再查一次。
  function checkPepeManual(ticket: NativeTicket) {
    if (!ticket.automation || ticket.symbol !== PEPE_SYMBOL || (ticket.longVenue !== 'binance' && ticket.shortVenue !== 'binance')) return;
    if (!manualTable) reject('native_unavailable', '手动持仓标记表不可用，无法核对 PEPE 自动规则', 503);
    const mark = db.prepare('SELECT 1 FROM native_manual_positions WHERE account_key=? AND side=? AND venue_symbol IN (?,?)');
    for (const side of ['long', 'short'] as const) {
      const venue = ticket[`${side}Venue`], binding = pairExecution.boundAccount(venue);
      if (binding && mark.get(accountKey(binding), side, nativeVenueSymbol(venue, ticket.symbol), ticket.symbol)) {
        reject('native_manual', 'PEPE 同方向仓位已标记为手动，不能由自动规则接管', 409);
      }
    }
  }

  /** 从配对带入的增量不能因换绑、平仓、仓量变化或重新配对而退化成普通开仓。 */
  function checkIncrease(plan: PairPreview, owner?: Rule) {
    const ticket = plan.intent.native;
    if (!ticket?.increase) return;
    const { baselineId, held } = ticket.increase;
    // 仅执行器内部带触发价的二次预览可使用本规则的底仓，网页不能指定规则身份。
    const batch = plan.legs[0].nativeLead?.automatic === true;
    if (batch) {
      if (!owner || owner.phase !== 'waiting' || owner.stopping || owner.pending || !owner.positionVerified
        || !owner.ticket.automation.timed || owner.ticket.action !== 'open' || owner.ticket.increase?.baselineId !== baselineId
        || owner.ticket.increase.held !== held || owner.ticket.firstLegMaker !== ticket.firstLegMaker
        || owner.ticket.makerLeadSide !== ticket.makerLeadSide) {
        reject('native_increase_changed', '加仓计划归属或首腿已变化，请核实原计划', 409);
      }
      if (!adlGuard?.portfolioReady()) reject('venue_read_failed', '等待完整持仓刷新，再核对配对加仓', 409);
      if (!adlGuard?.uniquePair(ticket)) reject('native_increase_changed', '加仓配对已不再唯一，请核对持仓', 409);
    }
    const expected = batch ? add(held, owner!.held) : held;
    const view = portfolioView(requireNative().view(), activeNativeBindings().map(binding => binding.venue));
    const pair = view.pairs.find(p => (batch ? p.ruleId === owner!.id : p.increaseBaselineId === baselineId) && p.symbol === ticket.symbol
      && p.longVenue === ticket.longVenue && p.shortVenue === ticket.shortVenue);
    if (!pair || cmp(pair.matchedQuantity, expected) !== 0 || plan.legs.some(leg =>
      cmp(pair[leg.side].totalQuantity, expected) !== 0 || cmp(mul(leg.baseline, leg.instrument.contractSize), expected) !== 0
      || (leg.instrument.assetClass ?? 'crypto') !== pair.assetClass
      || !matchesNativePositionSize(leg.instrument, pair[leg.side].contractSize))) {
      reject('native_increase_changed', '配对账户、持仓或监控状态已变化，请刷新持仓后重新带入加仓', 409);
    }
  }

  function nativeOverviewStateView() {
    const activeVenues = [...byVenue.keys()].filter(venue => nativeRules && pairExecution.boundAccount(venue) && pairExecution.venueAvailable(venue));
    const rules = nativeRules?.view() ?? [];
    return {
      venues: activeVenues, error: nativeError,
      transport: environment === 'mainnet' ? 'live' as const : 'simulated' as const, rules,
      jobs: executor.recentJobStatuses(20, 'native'),
      portfolio: portfolioView(rules, activeVenues),
      adl: adlGuard?.view() ?? { enabled: false, pendingReviewCount: 0, incidents: [] },
    };
  }
  function nativeStateView() {
    const jobs = executor.recentJobs(20, 'native');
    const activeVenues = [...byVenue.keys()].filter(venue => nativeRules && pairExecution.boundAccount(venue) && pairExecution.venueAvailable(venue));
    const rules = nativeRules?.view() ?? [];
    return {
      venues: activeVenues, error: nativeError,
      transport: environment === 'mainnet' ? 'live' as const : 'simulated' as const, rules,
      jobs: jobs.map(job => {
        const waiting = rules.some(rule => !rule.stopping && rule.lastJob === job.id && (rule.phase === 'waiting' || rule.phase === 'holding') &&
          rule.paused !== 'all' && !(rule.paused === 'open' && (job.action === 'open' || rule.phase === 'waiting')));
        return waiting ? { ...job, ruleWaiting: true } : job;
      }),
      portfolio: portfolioView(rules, activeVenues),
      adl: adlGuard?.view() ?? { enabled: false, pendingReviewCount: 0, incidents: [] },
    };
  }
  function startNative(input: unknown, session: string) {
    const result = requireNative().start(input, session, id => {
      const plan = currentPreview(id, session);
      if (plan.rebalance || plan.intent.market !== 'native' || !plan.intent.native?.automation) return reject('native_preview', '请先预览自动规则', 409);
      checkExternalNativeConflict?.(plan.intent.native.symbol, [plan.intent.native.longVenue, plan.intent.native.shortVenue], plan.intent.action);
      adlGuard?.guardPair(plan.intent.native.symbol, [plan.intent.native.longVenue, plan.intent.native.shortVenue]);
      guardPendingHandoff(plan.intent.native.symbol, [plan.intent.native.longVenue, plan.intent.native.shortVenue]);
      pairExecution.checkPreviewLegs(plan.legs);
      checkPepeManual(plan.intent.native);
      checkIncrease(plan);
      return plan as PairPreview;
    });
    if (listening && !result.duplicate) rulesWake.push(result.rule.id);
    return result;
  }
  /** Read-only resolution. An old tab may have outlived its login, its preview, or command retention. */
  function nativeRequestStatus(input: unknown, session: string) {
    const body = exactKeys(input, ['kind', 'requestId', 'previewId']);
    if (body.kind !== 'manual' && body.kind !== 'auto') reject('native_request', '请求类型无效');
    const previewId = text(body.previewId, '预览编号', UUID), requestId = text(body.requestId, '请求编号', UUID);
    if (body.kind === 'auto') {
      const prior = requireNative().requestStatus(previewId, requestId, session);
      if (prior) return prior;
    } else {
      const prior = readCommandReceipt(db, requestId);
      if (prior) {
        if (!prior.refusal_code && prior.session === session && prior.kind === 'confirm' && prior.digest === digest({ kind: 'confirm', previewId, confirmLive: true })
          && pairExecution.recordedMarket(String(prior.job_id)) === 'native') return { state: 'accepted', id: String(prior.job_id) };
        return { state: 'unknown' };
      }
    }
    const row = db.prepare('SELECT session,expires_at,consumed_job,json FROM previews WHERE id=?').get(previewId);
    if (!row || row.session !== session || row.consumed_job) return { state: 'unknown' };
    const plan: Preview | FourLegPreview = JSON.parse(String(row.json));
    if ('fourLeg' in plan || (plan.rebalance ? !('single' in plan.rebalance) || body.kind !== 'manual'
      : !plan.intent.native || !!plan.intent.native.automation !== (body.kind === 'auto'))) return { state: 'unknown' };
    // A restart may follow an independent journal restore. A missing acceptance from another writer cannot prove refusal.
    if (plan.writerGeneration !== executor.generation) return { state: 'unknown' };
    if (Number(row.expires_at) <= now()) return { state: 'expired' };
    return { state: 'available', preview: publicPreview(plan) };
  }
  function nativeTradeRequestStatus(operation: string, requestId: string, session: string): TradeRequestResolution {
    const prior = readCommandReceipt(db, requestId, { kind: operation, session });
    if (!prior && nativeError) return { state: 'unavailable' };
    if (!prior) return { state: 'unknown' };
    if (operation === 'native-pause' || operation === 'native-rule-control') {
      return commandResolution(prior, operation, () => ({ accepted: true, requestId }));
    }
    return commandResolution(prior, 'native-rule', () => nativeRules?.readPublic(prior.job_id));
  }
  const api = {
    unregisterAccount(venue: Venue): boolean {
      const blocked = pairExecution.fence(() => {
        const current = db.prepare('SELECT account_key FROM accounts WHERE venue = ? AND environment = ?')
          .get(venue, environment) as { account_key: string } | undefined;
        return Boolean(current && hasPendingHandoffForAccount(current.account_key, venue));
      });
      if (blocked) return false;
      return rawUnregisterAccount(venue);
    },
    nativeTradeRequestStatus,
    nativeConfigured: () => nativeSpreads,
    nativeRequestStatus,
    nativeState: () => nativeStateView(),
    // Private identity for background latches only. Never include in a view or HTTP response.
    nativeRiskAccounts: () => nativePortfolio?.riskAccounts(VENUES.map(pairExecution.boundAccount)
      .filter((binding): binding is AccountBinding => binding !== undefined)) ?? [],
    nativeOverviewState: () => nativeOverviewStateView(),
    nativePortfolioAccounts: (): NativePortfolioAccountsSnapshot => nativePortfolio
      ? nativePortfolio.accountsSnapshot()
      : { readEveryMs: NATIVE_PORTFOLIO_READ_MS, timeoutMs: executor.budgets.callTimeoutMs, accounts: [] },
    refreshNativePortfolio: async (options: { minIntervalMs?: number } = {}) => {
      assertWriter();
      if (pairExecution.draining) reject('shutting_down', '服务正在停止', 503);
      const portfolio = nativePortfolio;
      if (!nativeSpreads || !portfolio) return reject('native_unavailable', nativeError ?? '请在设置中导入原油执行账户或配置 Variational 会话以启用原生跨所套利', 503);
      const round = pairExecution.invalidateHandoff();
      await portfolio.refresh({ minIntervalMs: options.minIntervalMs ?? 0 });
      if (portfolio.boundPositions().every(s => s.positions.data && !s.positions.error)) {
        try { await pairExecution.recheckNativeHandoff(round); }
        catch (error) {
          if (!(error instanceof WriterLostError)) throw error;
          return nativeStateView();
        }
      }
      if (!pairExecution.draining && !pairExecution.closed && pairExecution.held && !executor.retired) {
        pruneManualMarks();
        if (adlGuard) {
          try { await adlGuard.inspectPortfolio(portfolio.boundPositions()); }
          catch (error) { if (!(error instanceof WriterLostError)) throw error; }
        }
      }
      return nativeStateView();
    },
    /** Confirm (or withdraw) that one unmatched leg is held on purpose. Raw account IDs never leave the server. */
    markNativeManual(input: unknown, session: string) {
      assertWriter();
      if (pairExecution.draining || pairExecution.closed) reject('shutting_down', '服务正在停止', 503);
      if (!nativeSpreads || !nativePortfolio || !nativeRules || nativeError || !manualTable) {
        return reject('native_unavailable', nativeError ?? (manualTable ? '请在设置中导入原油执行账户或配置 Variational 会话以启用原生跨所套利' : '手动持仓标记表不可用，请检查执行服务的数据目录'), 503);
      }
      const body = exactKeys(input, ['venue', 'accountId', 'venueSymbol', 'side', 'manual'], ['marginMode']);
      const venue = oneOf(body.venue, VENUES, '交易所');
      const side = oneOf(body.side, ['long', 'short'] as const, '方向');
      const venueSymbol = text(body.venueSymbol, '合约', /^[^\x00-\x1f\x7f]{1,80}$/);
      const accountId = text(body.accountId, '账户', /^[\x21-\x7e]{1,80}$/);
      const marginMode = body.marginMode === undefined || body.marginMode === null ? null : oneOf(body.marginMode, ['cross', 'isolated'] as const, '保证金模式');
      if (typeof body.manual !== 'boolean') reject('invalid_value', '标记状态无效');
      const mode = marginMode ?? '';
      pairExecution.fence(() => {
        if (pairExecution.draining || pairExecution.closed) reject('shutting_down', '服务正在停止', 503);
        const binding = activeNativeBindings().find(item => item.venue === venue);
        if (!binding || maskAccountId(binding.accountId) !== accountId) return reject('native_account_changed', '执行账户已变更，请刷新后重新核对', 409);
        const key = accountKey(binding);
        if (body.manual) {
          const view = nativePortfolio!.view(nativeRules!.view(), [], manualMarks());
          if (!view.summary.complete) return reject('native_portfolio_incomplete', '部分账户持仓尚未同步完成或读取失败，请等待同步完整后再标记手动持仓', 409);
          const leg = view.unmatched.find(item => item.venue === venue && item.accountId === accountId && item.venueSymbol === venueSymbol
            && item.side === side && (item.marginMode ?? '') === mode);
          if (!leg || leg.ruleId !== null) return reject('native_manual', leg ? '该单腿由自动规则占用，不能标记为手动持仓' : '该单腿已不在未配平列表中，请刷新后重新核对', 409);
          db.prepare(`INSERT INTO native_manual_positions(account_key,venue_symbol,side,margin_mode,quantity,session,created_at) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(account_key,venue_symbol,side,margin_mode) DO UPDATE SET quantity=excluded.quantity,session=excluded.session,created_at=excluded.created_at`)
            .run(key, venueSymbol, side, mode, leg.tradableNative ? manualStoredQuantity(venue, venueSymbol, leg.quantity) : leg.quantity, session, now());
        } else {
          db.prepare('DELETE FROM native_manual_positions WHERE account_key=? AND venue_symbol=? AND side=? AND margin_mode=?').run(key, venueSymbol, side, mode);
        }
      });
      return nativeStateView();
    },
    async nativePreview(input: unknown, session: string, requestSignal?: AbortSignal) {
      if (input && typeof input === 'object' && Object.hasOwn(input, 'single')) {
        return publicPreview(await single.preview(input, session, requestSignal));
      }
      const ticket = parseNativeTicket(input);
      const hasVar = ticket.longVenue === 'variational' || ticket.shortVenue === 'variational';
      const deadline = hasVar ? new AbortController() : null;
      const timer = deadline && setTimeout(() => deadline.abort(new DOMException('原生配对预览已超时', 'TimeoutError')), VAR_PREVIEW_TIMEOUT_MS);
      timer?.unref();
      const signal = deadline ? anySignal(requestSignal ? [deadline.signal, requestSignal] : [deadline.signal]) : requestSignal;
      try {
        return publicPreview((await prepareNative(ticket, session, undefined, undefined, undefined, undefined, undefined, signal)).plan);
      } catch (error) {
        if (deadline?.signal.aborted) return reject('native_preview_timeout', '等待两所的账户和报价超时，请重新预览', 504);
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        deadline?.abort();
      }
    },
    startNative,
    pauseNative: (input: unknown, session: string) => requireNative().pause(input, session),
    previewNativeControl: (input: unknown, session: string) => requireNative().previewControl(input, session),
    confirmNativeControl: (input: unknown, session: string) => requireNative().confirmControl(input, session),
    stopNative: (id: string, request?: { requestId: string; session: string; closeOnly?: true }) => requireNative().stop(id, request),
    evaluateNativeAdl: async (trigger: NativeAdlTriggerInput) => {
      assertWriter();
      if (pairExecution.draining || pairExecution.closed) reject('shutting_down', '服务正在停止', 503);
      if (!adlGuard) return reject('native_unavailable', nativeError ?? '原生跨所 ADL 守护尚未初始化', 503);
      return adlGuard.evaluateAndGuard(trigger);
    },
    acknowledgeNativeAdl: (input: unknown) => {
      assertWriter();
      if (pairExecution.draining || pairExecution.closed) reject('shutting_down', '服务正在停止', 503);
      if (!adlGuard) return reject('native_unavailable', nativeError ?? '原生跨所 ADL 守护尚未初始化', 503);
      adlGuard.acknowledge(input);
      return nativeStateView();
    },
    tickNative: () => pairExecution.draining || !pairExecution.held || executor.retired ? Promise.resolve() : nativeRules?.tick(undefined, listening) ?? Promise.resolve(),
    async nativeLoop(context: LoopContext) {
      if (listening) return;
      listening = true;
      pairExecution.onNativeDispatch(jobsWake.push);
      const jobsLoop = (async () => {
        while (!context.stopped() && !executor.retired && !pairExecution.closed) {
          await jobsWake.wait(context, 30_000);
          for (const id of jobsWake.drain()) {
            if (context.stopped() || executor.retired || pairExecution.closed) return;
            try { await pairExecution.advanceNative(id); }
            catch (error) {
              if (error instanceof WriterLostError) return;
              process.stderr.write('原生跨所任务快速推进未完成，按原单继续核对\n');
            }
          }
        }
      })();
      const rulesLoop = (async () => {
        let regularAt = 0;
        let schedule: { id: string; pending?: string; symbol: string; watching: boolean; due: number }[] = [];
        const last = new Map<string, number>();
        nativeDepth?.listen(symbol => {
          if (!nativeDepth.hot(symbol)) return;
          const now = performance.now();
          for (const rule of schedule) {
            if (rule.watching && rule.symbol === symbol && rule.due <= now && now - (last.get(rule.id) ?? -Infinity) >= 100) {
              rulesWake.push(rule.id);
            }
          }
        });
        while (!context.stopped() && nativeRules && !executor.retired && !pairExecution.closed) {
          const started = performance.now();
          const regular = started >= regularAt;
          const targets = rulesWake.drain();
          for (const rule of schedule) {
            if (rule.pending && targets.has(rule.pending) || rule.due > 0 && rule.due <= started) targets.add(rule.id);
          }
          try {
            if (!pairExecution.draining && pairExecution.held && (regular || targets.size)) {
              for (const r of schedule) if (regular || targets.has(r.id)) last.set(r.id, started);
              await nativeRules.tick(regular ? undefined : targets);
              if (context.stopped() || executor.retired || pairExecution.closed) break;
              const current = performance.now();
              schedule = nativeRules.schedule().map(r => ({ ...r, due: r.delay ? current + r.delay : 0 }));
              for (const rule of schedule) if (!last.has(rule.id)) last.set(rule.id, started);
              for (const id of last.keys()) if (!schedule.some(r => r.id === id)) last.delete(id);
            }
            if (regular) regularAt = performance.now() + nativeRules.nextPollDelayMs(performance.now() - started);
          } catch {
            process.stderr.write('原生跨所规则轮询失败，等待下轮核对\n');
            await context.pause(5_000);
            continue;
          }
          const due = schedule.filter(r => r.due > 0).map(r => r.due);
          await rulesWake.wait(context, pairExecution.draining ? 5_000 : Math.max(1, Math.min(regularAt, ...due) - performance.now()));
        }
      })();
      const portfolioLoop = (async () => {
        let lastRead = -Infinity;
        while (!context.stopped() && nativePortfolio && !executor.retired) {
          if (!pairExecution.draining && pairExecution.held) {
            const current = performance.now();
            if (nativePortfolioDirty || current - lastRead >= NATIVE_PORTFOLIO_READ_MS) {
              nativePortfolioDirty = false;
              lastRead = current;
              try {
                await nativePortfolio.refresh();
                pairExecution.checkHandoffPosition((binding, symbol, side) => {
                  const slot = nativePortfolio?.boundPositions().find(s => accountKey(s.binding) === accountKey(binding));
                  if (!slot || slot.binding.credentialVersion !== binding.credentialVersion || slot.binding.accountMode !== binding.accountMode
                    || !slot.positions.data || slot.positions.error) return null;
                  const rows = slot.positions.data.filter(row => row.symbol === symbol);
                  if (!rows.length) return '0';
                  return rows.length === 1 && rows[0]!.side === side ? rows[0]!.contracts : null;
                });
                if (!pairExecution.draining && !pairExecution.closed && pairExecution.held && !executor.retired) {
                  pruneManualMarks();
                  if (adlGuard) {
                    try { await adlGuard.inspectPortfolio(nativePortfolio.boundPositions()); }
                    catch (error) { if (!(error instanceof WriterLostError)) throw error; }
                  }
                }
              }
              catch (error) { if (!context.stopped()) process.stderr.write(`原生跨所仓位与资产读取失败：${error instanceof Error ? error.message : '未知错误'}\n`); }
            }
          }
          await context.pause(500);
        }
      })();
      try { await Promise.all([jobsLoop, rulesLoop, portfolioLoop]); }
      finally { listening = false; pairExecution.onNativeDispatch(); nativeDepth?.listen(); }
    },
  };
  return {
    api,
    single,
    checkIncreaseOwnership(legs: PairPreview['legs'], increase?: Pair<IncreasePosition>) {
      if (!legs[0].nativeIncrease) return;
      const bound = nativePortfolio?.boundPositions();
      if (legs[0].nativeLead?.automatic && !adlGuard?.portfolioReady(bound)) {
        reject('venue_read_failed', '等待完整持仓刷新，再核对配对加仓', 409);
      }
      const long = legs[0].side === 'long' ? legs[0] : legs[1], short = legs[0] === long ? legs[1] : legs[0];
      if (!increase || !bound || !adlGuard?.uniquePair({ symbol: long.symbol, longVenue: long.venue, shortVenue: short.venue }, bound)) {
        return reject('native_increase_changed', '配对持仓归属已变化或正在刷新，请重新核仓后再加仓', 409);
      }
      for (const leg of legs) {
        const slot = bound.find(item => accountKey(item.binding) === leg.accountKey);
        const row = slot?.positions.data?.find(p => p.symbol === leg.symbol && p.side === leg.side && cmp(p.quantity, '0') > 0);
        const { quantity, lastFillAt } = increase[leg.index];
        const expected = mul(quantity, leg.instrument.contractSize);
        // A portfolio poll that began before our own fill may still show the previous
        // amount. The separate per-leg account read must always match exactly.
        const beforeFill = lastFillAt !== null && slot && slot.startedAt < lastFillAt;
        if (!row || !matchesNativePositionSize(leg.instrument, row.contractSize)
          || (row.assetClass ?? 'crypto') !== (leg.instrument.assetClass ?? 'crypto')
          || cmp(row.quantity, expected) > 0 || cmp(row.quantity, beforeFill ? mul(leg.baseline, leg.instrument.contractSize) : expected) < 0) {
          reject('native_increase_changed', '加仓前持仓数量或合约已变化，请核对两腿', 409);
        }
      }
    },
    checkManualOwnership(plan: PairPreview, session: string) {
      const ticket = plan.intent.native;
      if (!ticket) return;
      if (ticket.automation) reject('native_preview', '自动规则预览只能用于启动规则', 409);
      checkExternalNativeConflict?.(ticket.symbol, [ticket.longVenue, ticket.shortVenue], ticket.action);
      adlGuard?.guardPair(ticket.symbol, [ticket.longVenue, ticket.shortVenue]);
      const owner = requireNative().guard(ticket, session);
      checkIncrease(plan, owner);
    },
    accountChanged() { pairExecution.invalidateHandoff(); nativePortfolioDirty = true; },
    jobFinalized(job: Job) {
      if (job.market !== 'native') return;
      nativePortfolio?.invalidatePositions();
      adlGuard?.noteLocalJobSettled(job.legs.map(leg => ({ accountKey: leg.accountKey, symbol: leg.symbol })));
      nativePortfolioDirty = true;
      if (listening && job.legs[0].nativeLead?.automatic) rulesWake.push(job.id);
    },
    sendingStopped() { nativeRules?.resetOpenObservations(); },
    close() {
      nativeRules?.close();
      nativePortfolio?.close();
    },
  };
}
