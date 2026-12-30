import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { quantityForBarrels } from '../barrels.ts';
import { accountKey, decimalField, exactKeys, integer, oneOf, orderSideOf, positionOf, reject, text, VENUES, VENUE_NAMES,
  VENUE_SETTLE_ASSET, type AccountBinding, type Action, type Instrument, type Venue } from '../contracts.ts';
import type { NativePositionRow, VenueConnector } from '../connector.ts';
import { bandEdge, cmp, isZero, mul, sub } from '../decimal.ts';
import { matchesNativePositionSize, nativePositionBase, type createNativePortfolio, type NativePortfolioView, type NativeUnmatchedPosition } from '../dual-leg/native-portfolio.ts';
import { jobNotional, type createExecutorCore, type NativeSingleOrder, type NativeSinglePlan, type NativeSinglePreview, type PlannedLeg, type SendEvidence } from '../legs/executor.ts';
import { binanceDemand } from '../legs/binance-capacity.ts';
import { isNativeSymbol, nativeVenueSymbol } from '../live/native-symbols.ts';
import { nativePairSupported } from '../live/pepe-units.ts';
import type { Store } from '../store.ts';
import type { NativeDepth } from './execution-depth.ts';

type Core = ReturnType<typeof createExecutorCore>;
type Positions = ReturnType<ReturnType<typeof createNativePortfolio>['boundPositions']>;
type Context = {
  db: Store['db'];
  executor: Pick<Core['executor'], 'assertWriter' | 'budgets' | 'generation'>;
  pair: Core['pairExecution'];
  connectors: Map<Venue, VenueConnector>;
  depth?: NativeDepth;
  view(): NativePortfolioView;
  positions(): Positions;
  ready(bound: Positions): boolean;
  checkOwnership(symbol: string, venues: Venue[], action: Action): void;
};

function parse(input: unknown): NativeSingleOrder {
  const request = exactKeys(input, ['single']);
  const row = exactKeys(request.single, ['method', 'baselineId', 'source', 'target', 'quantity', 'slippageBps']);
  return {
    method: oneOf(row.method, ['reduce', 'add'] as const, '单腿操作'),
    baselineId: text(row.baselineId, '单腿持仓基线', /^[0-9a-f]{64}$/),
    source: oneOf(row.source, VENUES, '未配平场所'), target: oneOf(row.target, VENUES, '委托场所'),
    quantity: decimalField(row.quantity, '单腿标的数量'), slippageBps: integer(row.slippageBps, 1, 1000, '价格保护基点'),
  };
}
const changed = (): never => reject('native_single_changed', '单腿归属、账户或缺口已变化，请刷新持仓后重新带入', 409);
const opposite = (side: 'long' | 'short') => side === 'long' ? 'short' : 'long';
const sameInstrument = (a: Instrument, b: Instrument) => JSON.stringify(a) === JSON.stringify(b);

/** The UI carries a process-local opaque snapshot identity, never the unmasked UID or authority over a quantity. */
export function createNativeSingleOrder({ db, executor, pair, connectors, depth, view, positions, ready, checkOwnership }: Context) {
  const key = randomBytes(32);
  const { now, singleOrderChecks: checks } = pair;
  const { budgets } = executor;
  // A previous manual hand-off can release the lock before the venue reports a final outcome.
  const unresolved = db.prepare(`SELECT 1 FROM operations o JOIN jobs j ON j.id=o.job_id
    WHERE j.status='attention' AND json_extract(j.json,'$.market')='native' AND json_extract(j.json,'$.acknowledgedAt') IS NOT NULL
      AND json_extract(o.json,'$.nativeManualAt') IS NULL
      AND (o.settled=0 OR json_extract(o.json,'$.nativePositionPending')=1)
      AND json_extract(j.json,'$.legs[' || o.leg || '].accountKey')=?
      AND json_extract(j.json,'$.legs[' || o.leg || '].symbol')=? LIMIT 1`);
  function supported(venue: Venue) {
    const cap = connectors.get(venue)?.capabilities;
    return !!(cap?.clientOrderId && cap.queryByClientOrderId && cap.cancelable !== false && cap.maxClientOrderIdLength >= checks.clientIdLength);
  }
  const available = (binding: AccountBinding) => pair.venueAvailable(binding.venue)
    && connectors.get(binding.venue)?.matchesBinding?.(binding) !== false;
  // Use the same identity for the displayed residual and for direct, all-account reads.
  // Mark price, PnL and notional change without a trade and do not identify a position.
  function baseline(item: NativeUnmatchedPosition, bindings: AccountBinding[], positions: (NativePositionRow[] | null)[]) {
    const identity = bindings.map((binding, index) => {
      const rows = positions[index] ?? changed();
      return rows.filter(row => cmp(row.quantity, '0') !== 0 && relatedRow(row, binding.venue, item))
        .map(row => [row.symbol, row.venueSymbol, nativePositionBase(row), row.side, row.quantity, row.contracts,
          row.contractSize, row.marginMode, row.assetClass, row.tradableNative, row.quoteCurrency, row.entryPrice, row.updatedAt, row.leverage]);
    });
    return createHmac('sha256', key).update(JSON.stringify([bindings, item.symbol, identity])).digest('hex');
  }
  function describe(portfolio: NativePortfolioView, bound: Positions, occupied: ReadonlySet<string>) {
    if (!portfolio.unmatched.length) return;
    const complete = portfolio.summary.complete && ready(bound) && bound.length === VENUES.filter(pair.boundAccount).length
      && bound.every(slot => available(slot.binding) && slot.startedAt <= now()
        && now() - slot.startedAt <= 2 * portfolio.readEveryMs + portfolio.timeoutMs);
    const bindings = bound.map(slot => slot.binding);
    const lock = db.prepare('SELECT job_id FROM locks WHERE resource=?');
    for (const item of portfolio.unmatched) {
      const deny = (reason: string) => { item.single = { baselineId: '', targets: [], reduce: false, reason }; };
      if (item.manual || item.manualStale) { deny('请先核实并取消手动保留标记'); continue; }
      if (item.ruleId || occupied.has(item.symbol)) { deny('同合约由自动规则占用'); continue; }
      if (bindings.some(b => unresolved.get(accountKey(b), item.symbol))) { deny('原委托尚未核清，请手动刷新持仓以复核原单与仓位'); continue; }
      if (!complete) { deny('等待全部执行账户刷新持仓'); continue; }
      const rows = related(portfolio, item);
      const source = rows.find(row => row.venue === item.venue);
      const peer = rows.find(row => row.venue !== item.venue);
      if (!source || !isNativeSymbol(item.symbol) || rows.some(row => !row.tradableNative || row.assetClass === 'other'
        || row.assetClass !== item.assetClass || row.symbol !== item.symbol || row.venueSymbol !== nativeVenueSymbol(row.venue, item.symbol)
        || row.quoteCurrency !== VENUE_SETTLE_ASSET[row.venue] || row.venue === 'okx' && row.marginMode !== row.accountMode)) {
        deny('合约身份、交易能力或保证金模式不符'); continue;
      }
      if (rows.length !== (peer ? 2 : 1) || source.side !== item.side || source.ruleId || peer?.ruleId
        || peer?.side === item.side || cmp(sub(source.quantity, peer?.quantity ?? '0'), item.quantity) !== 0) {
        deny('同标的多仓或配对归属不唯一'); continue;
      }
      const targets = bindings.map(b => b.venue).filter(v => v !== item.venue && supported(v)
        && (!peer || v === peer.venue) && nativePairSupported(item.symbol, item.venue, v));
      const baselineId = baseline(item, bindings, bound.map(slot => slot.positions.data));
      const busy = bindings.some(b => !!lock.get(accountKey(b) + ':' + item.symbol));
      item.single = { baselineId, targets, reduce: supported(item.venue), ...(busy ? { reason: '该合约仍有在途或待核任务' } : {}) };
    }
  }
  function relatedRow(row: NativePositionRow, venue: Venue, item: NativeUnmatchedPosition) {
    return row.symbol === item.symbol || nativePositionBase(row) === item.base || row.venueSymbol === nativeVenueSymbol(venue, item.symbol);
  }
  function related(portfolio: NativePortfolioView, item: NativeUnmatchedPosition) {
    return portfolio.legs.filter(row => relatedRow(row, row.venue, item));
  }

  // Called after each await, in the confirmation transaction and again from the connector's synchronous beforeSend.
  function resolve(order: NativeSingleOrder, jobId?: string) {
    executor.assertWriter();
    if (pair.draining || pair.closed) reject('shutting_down', '服务正在停止', 503);
    const portfolio = view();
    const item = portfolio.unmatched.find(row => row.venue === order.source && row.single?.baselineId === order.baselineId) ?? changed();
    const { symbol } = item;
    const add = order.method === 'add';
    if (!item.single || (add ? !item.single.targets.includes(order.target) : order.target !== order.source || !item.single.reduce)) {
      return reject('native_single_target', '请选择支持原号核单的已绑定场所，补齐须在另一侧开反向仓', 409);
    }
    if (cmp(order.quantity, item.quantity) > 0) reject('native_single_quantity', '数量超过当前未配平缺口', 409);
    const rows = related(portfolio, item);
    const venues = [...new Set([order.target, ...rows.map(row => row.venue)])];
    const lock = db.prepare('SELECT job_id FROM locks WHERE resource=?');
    const mark = db.prepare('SELECT 1 FROM native_manual_positions WHERE account_key=? AND venue_symbol IN (?,?)');
    const bound = positions();
    for (const { binding } of bound) {
      const key = accountKey(binding);
      if (unresolved.get(key, symbol)) reject('symbol_locked', '原委托尚未核清，请先核对原单', 409);
      if (mark.get(key, symbol, nativeVenueSymbol(binding.venue, symbol))) reject('native_manual', '同合约存在手动保留标记，请先核实', 409);
      const held = lock.get(key + ':' + symbol);
      if (held && held.job_id !== jobId) reject('symbol_locked', '同合约仍有在途或待核任务', 409);
      if (jobId && venues.includes(binding.venue) && held?.job_id !== jobId) changed();
    }
    const action = add ? 'open' as const : 'close' as const;
    checkOwnership(symbol, venues, action);
    const legs = venues.map(venue => {
      const row = rows.find(r => r.venue === venue);
      const binding = bound.find(b => b.binding.venue === venue)?.binding ?? changed();
      const original = bound.find(b => b.binding.venue === venue)?.positions.data?.find(p => p.symbol === symbol && cmp(p.quantity, '0') > 0);
      if (row && (!original?.tradableNative || cmp(original.quantity, row.quantity) !== 0 || original.side !== row.side)) changed();
      return { binding, row, side: venue === order.source ? item.side : opposite(item.side) };
    });
    return { symbol, item, action, venues, legs, bound };
  }
  function verifyOwner(leg: PlannedLeg, plan: NativeSinglePlan, jobId?: string) {
    const context = resolve(plan.single, jobId);
    const [target, peer] = context.legs;
    if (!target || plan.method !== plan.single.method || accountKey(target.binding) !== leg.accountKey
      || target.binding.credentialVersion !== leg.credentialVersion || target.binding.accountMode !== leg.accountMode
      || target.side !== leg.side || leg.symbol !== context.symbol || leg.venue !== plan.single.target
      || leg.reduceOnly !== (context.action === 'close') || leg.orderSide !== orderSideOf(context.action, target.side)
      || cmp(mul(leg.quantity, leg.instrument.contractSize), plan.single.quantity) !== 0
      || (peer ? accountKey(peer.binding) !== plan.peer?.accountKey : !!plan.peer)) changed();
    return context;
  }
  async function inspect(order: NativeSingleOrder, prior?: { leg: PlannedLeg; plan: NativeSinglePlan; jobId: string }, signal?: AbortSignal) {
    const { symbol, item, action, venues, legs, bound } = resolve(order, prior?.jobId);
    const checkBinance = action === 'open' && order.target === 'binance'
      && (legs[0]!.binding.environment === 'mainnet' || connectors.get('binance')?.binanceLeverage);
    const [accounts, quote, risk, snapshots] = await Promise.all([
      Promise.all(legs.map(async ({ binding, row, side }) => {
        const [instrument, snapshot] = await Promise.all([
          pair.readInstrument(binding.venue, symbol, signal, true), checks.readPairAccount(binding, symbol, signal, true),
        ]);
        return { binding, row, side, instrument, snapshot };
      })),
      pair.readExecutionQuote(order.target, symbol, order.quantity, signal, venues),
      checkBinance ? checks.readBinanceCapacity(legs[0]!.binding, symbol, signal) : undefined,
      // An unselected venue can already have hedged the residual. Read full positions
      // so that alternate contracts on the same underlying are also visible.
      Promise.all(bound.map(slot => checks.readNativePositions(slot.binding, signal))),
    ]);
    signal?.throwIfAborted();
    if (baseline(item, bound.map(slot => slot.binding), snapshots.map(snapshot => snapshot.positions)) !== order.baselineId) changed();
    const maxAge = prior ? budgets.sendQuoteMaxAgeMs : budgets.previewQuoteMaxAgeMs;
    const accountsValidUntil = Math.min(...accounts.map(r => r.snapshot.receivedAt), ...snapshots.map(s => s.receivedAt)) + maxAge;
    const target = accounts[0]!, peer = accounts[1];
    const { side, binding, instrument } = target;
    const quantity = quantityForBarrels(order.quantity, instrument) ?? reject('native_step', '标的数量不符合委托合约的数量步长', 409);
    const orderSide = orderSideOf(action, side);
    const at = now();
    for (const read of accounts) {
      const { snapshot, row, side, instrument } = read;
      checks.checkAccountFresh(snapshot, at, maxAge);
      if ((instrument.assetClass ?? 'crypto') !== item.assetClass || (row && !matchesNativePositionSize(instrument, row.contractSize))) changed();
      const { baseline } = checks.checkLegAccount({ venue: read.binding.venue, symbol, side, quantity: read === target ? quantity : '0' }, snapshot, action);
      if (cmp(mul(baseline, instrument.contractSize), row?.quantity ?? '0') !== 0 || !isZero(positionOf(snapshot, symbol, opposite(side)))) changed();
    }
    const book = depth?.owns(quote) ? depth.latest(quote) : quote;
    checks.checkBook(book, at, maxAge);
    const priceBound = prior ? prior.leg.priceBound ?? changed() : orderSide === 'buy'
      ? bandEdge(book.ask, order.slippageBps, 'up', instrument.tickSize)
      : bandEdge(book.bid, order.slippageBps, 'down', instrument.tickSize);
    const leg: PlannedLeg = {
      index: 0, venue: order.target, symbol, side, orderSide, quantity, orderType: 'market', limitPrice: null, priceBound,
      reduceOnly: action === 'close', accountKey: accountKey(binding), accountId: binding.accountId, credentialVersion: binding.credentialVersion,
      accountMode: binding.accountMode, positionMode: target.snapshot.positionModes[symbol]!, baseline: positionOf(target.snapshot, symbol, side),
      nativeLead: { tif: 'ioc', automatic: false }, instrument, quote: { bid: book.bid, ask: book.ask, receivedAt: book.receivedAt,
        connectionGeneration: book.connectionGeneration, sequence: book.sequence },
    };
    const plan: NativeSinglePlan = { method: order.method, single: order,
      ...(risk ? { binance: { leverage: risk.config.leverage, isolated: risk.config.isolated } } : {}),
      ...(peer ? { peer: { accountKey: accountKey(peer.binding), positionMode: peer.snapshot.positionModes[symbol]!, instrument: peer.instrument } } : {}) };
    if (prior) {
      verifyOwner(prior.leg, prior.plan, prior.jobId);
      if (!sameInstrument(instrument, prior.leg.instrument) || leg.positionMode !== prior.leg.positionMode
        || cmp(leg.baseline, prior.leg.baseline) !== 0 || JSON.stringify(prior.plan.peer) !== JSON.stringify(plan.peer)
        || JSON.stringify(prior.plan.binance) !== JSON.stringify(plan.binance)) changed();
    }
    function verify() {
      const current = prior ? verifyOwner(prior.leg, prior.plan, prior.jobId) : resolve(order);
      // Do not combine direct reads with a new or partially refreshed portfolio during signing.
      if (current.bound.some((slot, i) => slot.positions !== bound[i]?.positions)) changed();
      if (now() > accountsValidUntil) reject('venue_read_failed', '单腿账户或原生持仓快照已过期', 409);
      const latest = depth?.owns(book) ? depth.latest(book) : book;
      checks.checkBook(latest, now(), maxAge);
      const worst = depth?.sweep(latest, orderSide, order.quantity)?.worst ?? (orderSide === 'buy' ? latest.ask : latest.bid);
      if (orderSide === 'buy' ? cmp(worst, priceBound) > 0 : cmp(worst, priceBound) < 0) reject('price_moved', '单腿可成交价超出保护限价', 409);
      checks.checkQuantity(leg, instrument, latest, action);
      if (risk) {
        const demand = binanceDemand(leg, risk.config, latest.ask, leg.baseline, leg.quantity);
        if (now() > risk.at + maxAge || cmp(risk.config.maxNotional, demand.required) < 0) {
          reject('binance_capacity', 'Binance 持仓上限读取已过期或额度不足，单腿补齐不调整杠杆', 409);
        }
      }
      if (prior) {
        if (action === 'open' && cmp(jobNotional([{ ...leg, quote: latest }]), jobNotional([prior.leg])) > 0) {
          reject('native_budget', '当前名义金额超过已占额度，请重新预览', 409);
        }
      }
    }
    verify();
    const evidence: SendEvidence = { books: [book], execution: { limit: priceBound, verify }, accountsValidUntil };
    return { action, leg, plan, evidence };
  }
  async function preview(input: unknown, session: string, signal?: AbortSignal) {
    const order = parse(input);
    const { leg, action, plan } = await inspect(order, undefined, signal);
    verifyOwner(leg, plan);
    const notional = jobNotional([leg]);
    checks.checkNotional(notional, action);
    checks.checkExternalConflict?.({ market: 'native', action, stage: 'preview', legs: [{ venue: leg.venue, accountKey: leg.accountKey, symbol: leg.symbol }], notionalUsd: Number(notional) });
    const value: NativeSinglePreview = {
      id: randomUUID(), expiresAt: now() + budgets.previewTtlMs, writerGeneration: executor.generation,
      intent: { market: 'native', preset: 'single', timeoutMs: 30_000, single: order }, legs: [leg], rebalance: plan, notional,
      notes: [`${VENUE_NAMES[leg.venue]} ${leg.symbol} ${leg.reduceOnly ? '只减仓' : '补齐开仓'}，只发一笔 IOC 限价单，剩余数量不补发。`],
    };
    return pair.storePreview(value, session);
  }
  return { describe, preview, confirm: verifyOwner, async guard(leg: PlannedLeg, plan: NativeSinglePlan, jobId: string) {
    return (await inspect(plan.single, { leg, plan, jobId })).evidence;
  } };
}
