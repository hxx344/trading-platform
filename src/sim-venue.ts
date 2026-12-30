// In-memory venue for offline simulation, replay and fault injection. It has no
// network code; it only models the observable behavior the executor relies on.
import { randomUUID } from 'node:crypto';
import { add, cmp, fromUnits, isMultiple, mul, sub, units } from './decimal.ts';
import { VENUE_SETTLE_ASSET, isBookSymbol, isCexVenue, type AccountBinding, type AccountSnapshot, type Instrument, type Quote, type Venue, type PositionSide } from './contracts.ts';
import { isNativeSymbol, nativeBaseOf } from './live/native-symbols.ts';
import {
  VenueError, checkOrderOwner, nativePositionAssetClass, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type LedgerEntry, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type PlaceOptions, type PnlSnapshot, type OrderRequest, type SendOptions, type StrategyAck, type StrategyReport, type StrategyRequest, type StrategyStatus, type VenueConnector,
} from './connector.ts';

export type Operation = 'instrument' | 'quote' | 'account' | 'pnl' | 'ledger' | 'native-positions' | 'account-balance' | 'place' | 'query' | 'cancel' | 'strategy-place' | 'strategy-query' | 'strategy-stop' | 'strategy-list';
/**
 * reject: definitive venue refusal. not-sent: refused before transmission.
 * lost-request: the call fails as uncertain and the venue never saw it.
 * lost-response: the venue applies it, the caller gets an uncertain failure.
 * hang-after-apply: the venue applies it and the call never answers until released.
 * read-fail: a read gives no usable answer. not-found: a query misses an order that exists (visibility lag).
 * partial: a market order fills only `filled`; the rest is canceled (IOC). A chase strategy fills only `filled` and keeps working;
 *   `filled` on any other strategy-place fault (lost-response, say) has the same effect.
 * paused: a chase strategy fills `filled` (default nothing), then the venue pauses it.
 * children-lag: a stop ends the strategy, but the next query still shows a child open; the query after that settles it.
 * wrong-id: a chase create is applied, but its answer names `strategyId` instead of the strategy it made.
 * fill-on-stop: a child fills `filled` more just before the stop ends the strategy.
 */
export type FaultMode = 'reject' | 'not-sent' | 'lost-request' | 'lost-response' | 'hang-after-apply' | 'read-fail' | 'not-found' | 'partial' | 'paused' | 'children-lag' | 'wrong-id' | 'fill-on-stop';
export interface Fault { operation: Operation; mode: FaultMode; times?: number; filled?: string; clientOrderId?: string; strategyId?: string }

interface Book { bid: string; ask: string; ageMs: number; complete: boolean; sequence: number }
interface SimOrder { request: OrderRequest; accountId: string; positionMode: 'one-way' | 'hedge'; remoteId: string; filled: string; notional: string; status: OrderReport['status']; updatedAt: number }
interface SimStrategy { id: string; accountId: string; request: StrategyRequest; filled: string; notional: string; status: StrategyStatus; childrenSettled: boolean; lagQueries: number; createdAt: number; updatedAt: number }
/** costs: the entry value (quantity × entry price) of each position, for the PnL reads; ledger: its fills' realized PnL and fees, and injected funding. */
interface SimAccount { accountId: string; positionModes: Record<string, 'one-way' | 'hedge'>; positions: Map<string, string>; positionTimes: Map<string, number>; costs: Map<string, string>; ledger: LedgerEntry[]; foreignOrders: { symbol: string; remoteId: string }[]; walletBalance: string }
/** The simulated taker fee, charged on every fill (5 bp of its value). */
const SIM_FEE_RATE = '0.0005';

const TERMINAL = new Set(['filled', 'canceled', 'rejected', 'expired']);

export class SimulatedVenue implements VenueConnector {
  readonly venue: Venue;
  readonly capabilities: ConnectorCapabilities;
  readonly instruments = new Map<string, Instrument>();
  readonly books = new Map<string, Book>();
  readonly accounts = new Map<string, SimAccount>();
  readonly orders = new Map<string, SimOrder>();
  readonly strategies = new Map<string, SimStrategy>();
  /** Requests that reached the venue's matching engine, per operation. */
  readonly arrived: Record<'place' | 'cancel' | 'strategy-place' | 'strategy-stop', number> = { place: 0, cancel: 0, 'strategy-place': 0, 'strategy-stop': 0 };
  readonly calls: Record<Operation, number> = { instrument: 0, quote: 0, account: 0, pnl: 0, ledger: 0, 'native-positions': 0, 'account-balance': 0, place: 0, query: 0, cancel: 0, 'strategy-place': 0, 'strategy-query': 0, 'strategy-stop': 0, 'strategy-list': 0 };
  connectionGeneration = 1;
  private faults: Fault[] = [];
  private hung: (() => void)[] = [];
  private nextRemote = 1;
  private readonly clock: () => number;

  constructor(venue: Venue, clock: () => number, { requestValidityMs = 5000, clientOrderId = venue !== 'variational' }: { requestValidityMs?: number; clientOrderId?: boolean } = {}) {
    this.venue = venue; this.clock = clock;
    this.capabilities = {
      transport: 'simulated',
      clientOrderId,
      queryByClientOrderId: clientOrderId,
      cancelByClientOrderId: clientOrderId,
      maxClientOrderIdLength: clientOrderId ? 36 : 0,
      requestValidityMs,
      ...(venue === 'bybit' ? { chase: true as const } : isCexVenue(venue) || venue === 'bitget' ? { postOnly: true as const } : {}),
      ...(venue === 'variational' || venue === 'lighter' || venue === 'rh-lighter' ? { cancelable: false } : {}),
    };
  }

  listInstrument(instrument: Omit<Instrument, 'venue'>, book: { bid: string; ask: string }): void {
    this.instruments.set(instrument.symbol, { ...instrument, venue: this.venue });
    this.books.set(instrument.symbol, { ...book, ageMs: 0, complete: true, sequence: 1 });
  }
  setBook(symbol: string, change: Partial<Omit<Book, 'sequence'>>): void {
    const book = this.books.get(symbol);
    if (!book) throw new Error(`unknown symbol ${symbol}`);
    Object.assign(book, change); book.sequence++;
  }
  openAccount(accountId: string, positionModes: Record<string, 'one-way' | 'hedge'>, walletBalance = '10000'): void {
    this.accounts.set(accountId, { accountId, positionModes, positions: new Map(), positionTimes: new Map(), costs: new Map(), ledger: [], foreignOrders: [], walletBalance });
  }
  setPositionMode(accountId: string, symbol: string, mode: 'one-way' | 'hedge'): void {
    this.requireAccount(accountId).positionModes[symbol] = mode;
  }
  setBalance(accountId: string, walletBalance: string): void { this.requireAccount(accountId).walletBalance = walletBalance; }
  setPosition(accountId: string, symbol: string, side: PositionSide, quantity: string, entryPrice?: string): void {
    const account = this.requireAccount(accountId), key = `${symbol}:${side}`;
    account.positions.set(key, quantity);
    account.positionTimes.set(key, this.clock());
    if (entryPrice !== undefined) account.costs.set(key, cmp(quantity, '0') > 0 ? mul(quantity, entryPrice) : '0');
  }
  position(accountId: string, symbol: string, side: PositionSide): string { return this.requireAccount(accountId).positions.get(`${symbol}:${side}`) ?? '0'; }
  /** A ledger row of the account as the venue would book it (a funding settlement, say); time defaults to now. */
  addLedger(accountId: string, entry: Omit<LedgerEntry, 'id' | 'time'> & { time?: number }): void {
    const account = this.requireAccount(accountId);
    account.ledger.push({ id: `sim-${this.nextRemote++}`, time: entry.time ?? this.clock(), symbol: entry.symbol, kind: entry.kind, amount: entry.amount });
  }
  addForeignOrder(accountId: string, symbol: string): void { this.requireAccount(accountId).foreignOrders.push({ symbol, remoteId: `foreign-${this.nextRemote++}` }); }
  inject(fault: Fault): void { this.faults.push({ times: 1, ...fault }); }
  clearFaults(): void { this.faults = []; }
  /** Lets every hung call answer (the caller may already have given up on it). */
  releaseHung(): void { const waiting = this.hung; this.hung = []; for (const release of waiting) release(); }
  /** Fill part of a resting limit order, as a counterparty would. */
  fillResting(clientOrderId: string, quantity: string): void {
    const order = this.orders.get(clientOrderId);
    if (!order || TERMINAL.has(order.status)) throw new Error('order not resting');
    this.fill(order, quantity, order.request.limitPrice as string);
  }
  /** Fill part of a working chase strategy at the current taker price, as its children would. */
  fillStrategy(strategyId: string, quantity: string): void {
    const strategy = this.strategies.get(strategyId), book = strategy && this.books.get(strategy.request.symbol);
    if (!strategy || !book || strategy.status !== 'working') throw new Error('strategy not working');
    this.strategyFill(strategy, quantity, strategy.request.side === 'buy' ? book.ask : book.bid);
  }
  /** A strategy this executor did not create (another tool or a person); it never moves positions here. */
  addForeignStrategy(accountId: string, request: StrategyRequest, { status = 'working', createdAt = this.clock() }: { status?: StrategyStatus; createdAt?: number } = {}): string {
    this.requireAccount(accountId);
    const id = randomUUID();
    this.strategies.set(id, { id, accountId, request: { ...request }, filled: '0', notional: '0', status, childrenSettled: status === 'terminal', lagQueries: 0, createdAt, updatedAt: createdAt });
    return id;
  }
  strategiesOf(accountId: string): StrategyReport[] {
    return [...this.strategies.values()].filter(item => item.accountId === accountId).map(item => this.strategyReport(item));
  }

  private requireAccount(accountId: string): SimAccount {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`unknown account ${accountId}`);
    return account;
  }
  private takeFault(operation: Operation, clientOrderId?: string): Fault | null {
    const index = this.faults.findIndex(fault => fault.operation === operation && (!fault.clientOrderId || fault.clientOrderId === clientOrderId));
    if (index < 0) return null;
    const fault = this.faults[index];
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) this.faults.splice(index, 1);
    return fault;
  }
  private enter(operation: Operation, signal: AbortSignal): void {
    this.calls[operation]++;
    if (signal.aborted) throw new VenueError(['place', 'cancel', 'strategy-place', 'strategy-stop'].includes(operation) ? 'not-sent' : 'read-failed', '请求已取消');
  }
  private requireChase(kind: 'not-sent' | 'read-failed'): void {
    if (!this.capabilities.chase) throw new VenueError(kind, '模拟交易所不支持原生追价策略');
  }
  private strategyReport(strategy: SimStrategy): StrategyReport {
    const { request, filled } = strategy;
    return { strategyId: strategy.id, symbol: request.symbol, side: request.side, positionSide: request.positionSide, reduceOnly: request.reduceOnly, quantity: request.quantity, filledQuantity: filled,
      averagePrice: cmp(filled, '0') === 0 ? null : averagePrice(strategy.notional, filled), status: strategy.status, maxChasePrice: request.maxChasePrice, childrenSettled: strategy.childrenSettled, createdAt: strategy.createdAt, updatedAt: strategy.updatedAt };
  }
  private strategyFill(strategy: SimStrategy, quantity: string, price: string): void {
    const account = this.requireAccount(strategy.accountId), key = `${strategy.request.symbol}:${strategy.request.positionSide}`;
    const current = account.positions.get(key) ?? '0';
    const opening = (strategy.request.side === 'buy') === (strategy.request.positionSide === 'long');
    this.book(account, strategy.request.symbol, strategy.request.positionSide, opening, current, quantity, price);
    account.positions.set(key, opening ? add(current, quantity) : sub(current, quantity));
    strategy.filled = add(strategy.filled, quantity); strategy.notional = add(strategy.notional, mul(quantity, price));
    if (cmp(strategy.filled, strategy.request.quantity) === 0) { strategy.status = 'terminal'; strategy.childrenSettled = true; }
    strategy.updatedAt = this.clock();
  }
  /** Moves the position's entry value and books the fill's fee and, on a close, its realized PnL at the average entry. */
  private book(account: SimAccount, symbol: string, side: PositionSide, opening: boolean, current: string, quantity: string, price: string): void {
    const key = `${symbol}:${side}`, cost = account.costs.get(key) ?? '0', value = mul(quantity, price), time = this.clock();
    account.positionTimes.set(key, time);
    account.ledger.push({ id: `sim-${this.nextRemote++}`, time, symbol, kind: 'fee', amount: sub('0', mul(value, SIM_FEE_RATE)) });
    if (opening) { account.costs.set(key, add(cost, value)); return; }
    const entryValue = cmp(current, '0') > 0 ? mul(averagePrice(cost, current), quantity) : '0';
    account.costs.set(key, sub(cost, entryValue));
    account.ledger.push({ id: `sim-${this.nextRemote++}`, time, symbol, kind: 'realized', amount: side === 'long' ? sub(value, entryValue) : sub(entryValue, value) });
  }
  private readFault(operation: Operation): void {
    const fault = this.takeFault(operation);
    if (fault?.mode === 'read-fail') throw new VenueError('read-failed', `模拟${operation}读取失败`);
  }
  private report(order: SimOrder): OrderReport {
    const filled = order.filled;
    return { clientOrderId: order.request.clientOrderId, remoteId: order.remoteId, symbol: order.request.symbol, side: order.request.side, quantity: order.request.quantity,
      filledQuantity: filled, averagePrice: cmp(filled, '0') === 0 ? null : averagePrice(order.notional, filled), status: order.status, terminal: TERMINAL.has(order.status), updatedAt: order.updatedAt };
  }
  private fill(order: SimOrder, quantity: string, price: string): void {
    const account = this.requireAccount(order.accountId), key = `${order.request.symbol}:${order.request.positionSide}`;
    const current = account.positions.get(key) ?? '0';
    const opening = (order.request.side === 'buy') === (order.request.positionSide === 'long');
    this.book(account, order.request.symbol, order.request.positionSide, opening, current, quantity, price);
    account.positions.set(key, opening ? add(current, quantity) : sub(current, quantity));
    order.filled = add(order.filled, quantity); order.notional = add(order.notional, mul(quantity, price));
    order.status = cmp(order.filled, order.request.quantity) === 0 ? 'filled' : 'partially-filled';
    order.updatedAt = this.clock();
  }
  private async answer<T>(apply: () => T, fault: Fault | null): Promise<T> {
    if (fault?.mode === 'lost-request') throw new VenueError('uncertain', '模拟请求超时（未到达交易所）');
    const value = apply();
    if (fault?.mode === 'lost-response') throw new VenueError('uncertain', '模拟回报丢失（交易所已处理）');
    if (fault?.mode === 'hang-after-apply') await new Promise<void>(resolve => this.hung.push(resolve));
    return value;
  }

  async instrument(symbol: string, { signal }: CallOptions): Promise<Instrument> {
    this.enter('instrument', signal); this.readFault('instrument');
    const instrument = this.instruments.get(symbol);
    if (!instrument) throw new VenueError('read-failed', `模拟交易所未上架 ${symbol}`);
    return { ...instrument };
  }
  async quote(symbol: string, { signal }: CallOptions): Promise<Quote> {
    this.enter('quote', signal); this.readFault('quote');
    const book = this.books.get(symbol);
    if (!book) throw new VenueError('read-failed', `模拟交易所无 ${symbol} 盘口`);
    const receivedAt = this.clock() - book.ageMs;
    return { venue: this.venue, symbol, bid: book.bid, ask: book.ask, sourceTime: receivedAt, receivedAt, connectionGeneration: this.connectionGeneration, sequence: book.sequence, complete: book.complete };
  }
  async account(binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions): Promise<AccountSnapshot> {
    this.enter('account', signal); this.readFault('account');
    const account = this.requireAccount(binding.accountId), wanted = new Set(symbols.filter(symbol => isBookSymbol(this.venue, symbol)));
    const positions = [...account.positions].flatMap(([key, quantity]) => {
      const [symbol, side] = key.split(':') as [string, PositionSide];
      return wanted.has(symbol) && cmp(quantity, '0') > 0 ? [{ symbol, side, quantity }] : [];
    });
    // A working strategy, or an ended one whose child is not settled, shows its child as an order without a client id.
    const children = [...this.strategies.values()].filter(item => item.accountId === account.accountId && (item.status === 'working' || (item.status === 'terminal' && !item.childrenSettled)))
      .map(item => ({ symbol: item.request.symbol, clientOrderId: null, remoteId: `child-${item.id.slice(0, 8)}` }));
    const openOrders = [...[...this.orders.values()].filter(order => order.accountId === account.accountId && !TERMINAL.has(order.status)).map(order => ({ symbol: order.request.symbol, clientOrderId: this.capabilities.clientOrderId ? order.request.clientOrderId : null, remoteId: order.remoteId })),
      ...account.foreignOrders.map(order => ({ symbol: order.symbol, clientOrderId: null, remoteId: order.remoteId })), ...children].filter(order => wanted.has(order.symbol));
    const positionModes = Object.fromEntries(Object.entries(account.positionModes).filter(([symbol]) => wanted.has(symbol)));
    return { venue: this.venue, accountId: account.accountId, positionModes, positions, openOrders, receivedAt: this.clock() };
  }
  /** Marks at the book's mid price; unrealized PnL against the average entry. */
  async pnlPositions(binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions): Promise<PnlSnapshot> {
    this.enter('pnl', signal); this.readFault('pnl');
    const account = this.requireAccount(binding.accountId), wanted = new Set(symbols);
    const positions = [...account.positions].flatMap(([key, quantity]) => {
      const [symbol, side] = key.split(':') as [string, PositionSide];
      if (!wanted.has(symbol) || cmp(quantity, '0') <= 0) return [];
      const book = this.books.get(symbol), cost = account.costs.get(key) ?? '0';
      const mark = book ? averagePrice(add(book.bid, book.ask), '2') : null, value = mark === null ? cost : mul(quantity, mark);
      return [{ symbol, side, quantity, entryPrice: cmp(cost, '0') > 0 ? averagePrice(cost, quantity) : null, markPrice: mark, unrealizedPnl: side === 'long' ? sub(value, cost) : sub(cost, value) }];
    });
    return { venue: this.venue, accountId: account.accountId, positions, receivedAt: this.clock() };
  }
  async ledger(binding: AccountBinding, symbol: string, window: { from: number; to: number }, { signal }: CallOptions): Promise<LedgerEntry[]> {
    this.enter('ledger', signal); this.readFault('ledger');
    return this.requireAccount(binding.accountId).ledger.filter(entry => entry.symbol === symbol && entry.time >= window.from && entry.time <= window.to).map(entry => ({ ...entry }));
  }
  async nativePositions(binding: AccountBinding, { signal, symbols }: NativePositionsOptions): Promise<NativePositionsSnapshot> {
    this.enter('native-positions', signal); this.readFault('native-positions');
    const account = this.requireAccount(binding.accountId);
    const wanted: (symbol: string) => boolean = symbols ? (() => { const set = new Set(symbols); return sym => set.has(sym); })() : isNativeSymbol;
    const quoteCurrency = VENUE_SETTLE_ASSET[this.venue];
    const marginMode: 'cross' | 'isolated' | null = this.venue === 'variational' ? null : binding.accountMode === 'isolated' ? 'isolated' : 'cross';
    const positions: NativePositionRow[] = [...account.positions].flatMap(([key, contracts]) => {
      const [symbol, side] = key.split(':') as [string, PositionSide];
      if (!wanted(symbol) || cmp(contracts, '0') <= 0) return [];
      const contractSize = this.instruments.get(symbol)?.contractSize ?? '1';
      const quantity = mul(contracts, contractSize);
      const book = this.books.get(symbol), cost = account.costs.get(key) ?? '0';
      const mark = book ? averagePrice(add(book.bid, book.ask), '2') : null;
      const entry = cmp(cost, '0') > 0 ? averagePrice(cost, contracts) : null;
      const entryCost = mul(cost, contractSize);
      const value = mark === null ? entryCost : mul(quantity, mark);
      return [{
        symbol,
        venueSymbol: symbol,
        canonicalBase: nativeBaseOf(symbol) ?? symbol.replace(/USDT$/, ''),
        assetClass: nativePositionAssetClass(this.instruments.get(symbol)?.assetClass),
        tradableNative: isNativeSymbol(symbol),
        side,
        quantity,
        contracts,
        contractSize,
        entryPrice: entry,
        markPrice: mark,
        notional: cmp(value, '0') > 0 ? value : null,
        unrealizedPnl: mark === null || cmp(cost, '0') <= 0 ? '0' : side === 'long' ? sub(value, entryCost) : sub(entryCost, value),
        leverage: null,
        liquidationPrice: null,
        updatedAt: account.positionTimes.get(key) ?? null,
        quoteCurrency,
        marginMode,
      }];
    });
    return { venue: this.venue, accountId: account.accountId, positions, receivedAt: this.clock() };
  }
  async accountBalance(binding: AccountBinding, { signal }: CallOptions): Promise<AccountBalanceSnapshot> {
    this.enter('account-balance', signal); this.readFault('account-balance');
    const account = this.requireAccount(binding.accountId);
    let upl = '0', notional = '0';
    for (const [key, contracts] of account.positions) {
      if (cmp(contracts, '0') <= 0) continue;
      const [symbol, side] = key.split(':') as [string, PositionSide];
      const contractSize = this.instruments.get(symbol)?.contractSize ?? '1';
      const quantity = mul(contracts, contractSize), book = this.books.get(symbol), cost = account.costs.get(key) ?? '0';
      const mark = book ? averagePrice(add(book.bid, book.ask), '2') : null;
      const entryCost = mul(cost, contractSize), value = mark === null ? entryCost : mul(quantity, mark);
      notional = add(notional, value);
      if (mark !== null && cmp(cost, '0') > 0) upl = add(upl, side === 'long' ? sub(value, entryCost) : sub(entryCost, value));
    }
    const equity = add(account.walletBalance, upl);
    const initialMargin = mul(notional, '0.1'), maintMargin = mul(notional, '0.005');
    const free = sub(equity, initialMargin), available = cmp(free, '0') > 0 ? free : '0';
    const settle = VENUE_SETTLE_ASSET[this.venue];
    const currency: AccountBalanceSnapshot['currency'] = settle === 'USDG'
      ? 'USDG'
      : settle === 'USDC'
        ? 'USDC'
        : this.venue === 'bybit' || binding.accountMode === 'portfolio-margin' || binding.accountMode === 'unified'
          ? 'USD'
          : 'USDT';
    return {
      venue: this.venue, accountId: account.accountId, currency,
      equity, available: this.venue === 'variational' ? null : available,
      walletBalance: this.venue === 'variational' ? null : account.walletBalance,
      unrealizedPnl: upl, initialMargin, maintMargin,
      usdt: currency === 'USD' ? { equity, walletBalance: account.walletBalance, available: this.venue === 'bybit' ? null : available, unrealizedPnl: upl } : null,
      receivedAt: this.clock(),
    };
  }
  async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode }: PlaceOptions): Promise<OrderReport> {
    this.enter('place', signal);
    const account = this.requireAccount(binding.accountId), mode = account.positionModes[request.symbol];
    if (positionMode !== undefined && positionMode !== mode) throw new VenueError('not-sent', '模拟持仓模式与委托不一致');
    try { beforeSend(); } catch (error) { throw new VenueError('not-sent', `发送前守卫拒绝：${(error as Error).message}`); }
    const fault = this.takeFault('place', request.clientOrderId);
    if (fault?.mode === 'not-sent') throw new VenueError('not-sent', '模拟本地限流，未发送');
    if (fault?.mode === 'reject') { this.arrived.place++; throw new VenueError('rejected', '模拟交易所拒绝委托'); }
    return this.answer(() => {
      this.arrived.place++;
      const existing = this.orders.get(request.clientOrderId);
      if (existing) throw new VenueError('rejected', '客户订单号重复');
      const instrument = this.instruments.get(request.symbol), book = this.books.get(request.symbol);
      if (!instrument || !book || !isMultiple(request.quantity, instrument.quantityStep)) throw new VenueError('rejected', '数量或合约无效');
      if (request.reduceOnly && cmp(request.quantity, account.positions.get(`${request.symbol}:${request.positionSide}`) ?? '0') > 0) throw new VenueError('rejected', '只减仓数量超过持仓');
      // An opening order below the minimum notional is refused, like Binance -4164 and Bybit 110094.
      const pricedAt = request.type === 'market' ? (request.side === 'buy' ? book.ask : book.bid) : request.limitPrice as string;
      if (!request.reduceOnly && cmp(mul(mul(request.quantity, pricedAt), instrument.contractSize), instrument.minNotional) < 0) throw new VenueError('rejected', '名义金额低于交易所最小值');
      const crossing = request.type === 'market' || (request.side === 'buy' ? cmp(request.limitPrice as string, book.ask) >= 0 : cmp(request.limitPrice as string, book.bid) <= 0);
      // Post-only that would take liquidity is refused like Binance -5022 and never recorded.
      if (request.timeInForce === 'gtx' && (!this.capabilities.postOnly || crossing)) throw new VenueError('rejected', '只挂单会立即成交，交易所拒绝');
      const order: SimOrder = { request: { ...request }, accountId: account.accountId, positionMode: mode, remoteId: `${this.venue}-${this.nextRemote++}`, filled: '0', notional: '0', status: 'new', updatedAt: this.clock() };
      this.orders.set(request.clientOrderId, order);
      const takerPrice = request.side === 'buy' ? book.ask : book.bid;
      if (crossing) {
        const quantity = fault?.mode === 'partial' ? fault.filled ?? '0' : request.quantity;
        if (cmp(quantity, '0') > 0 && (request.timeInForce !== 'fok' || cmp(quantity, request.quantity) === 0)) this.fill(order, quantity, takerPrice);
      }
      if ((request.type === 'market' || request.timeInForce === 'ioc' || request.timeInForce === 'fok') && order.status !== 'filled') { order.status = 'canceled'; order.updatedAt = this.clock(); }
      return this.report(order);
    }, fault);
  }
  private findOrder(binding: AccountBinding, request: OrderRequest, { remoteId, positionMode }: OrderLookupOptions, kind: 'read-failed' | 'uncertain'): SimOrder | undefined {
    let order: SimOrder | undefined;
    if (!this.capabilities.clientOrderId) {
      if (remoteId == null) return undefined;
      order = [...this.orders.values()].find(item => item.remoteId === remoteId);
      if (!order || order.accountId !== binding.accountId || order.request.symbol !== request.symbol) return undefined;
      if (positionMode !== undefined && order.positionMode !== positionMode) throw new VenueError(kind, '模拟委托回报持仓模式不一致');
      return order;
    }
    order = this.orders.get(request.clientOrderId);
    if (remoteId != null && order?.remoteId !== remoteId) order = [...this.orders.values()].find(item => item.remoteId === remoteId);
    if (!order || order.accountId !== binding.accountId || order.request.symbol !== request.symbol) return;
    checkOrderOwner(order.remoteId, order.request.clientOrderId, remoteId, request.clientOrderId, kind);
    if (order.request.clientOrderId !== request.clientOrderId) throw new VenueError(kind, '模拟委托回报客户订单号与原委托不一致');
    if (positionMode !== undefined && order.positionMode !== positionMode) throw new VenueError(kind, '模拟委托回报持仓模式不一致');
    return order;
  }
  async query(binding: AccountBinding, request: OrderRequest, options: OrderLookupOptions): Promise<OrderReport | null> {
    this.enter('query', options.signal);
    const fault = this.takeFault('query', request.clientOrderId);
    if (fault?.mode === 'read-fail') throw new VenueError('read-failed', '模拟查询失败');
    if (fault?.mode === 'not-found') return null;
    const order = this.findOrder(binding, request, options, 'read-failed');
    return order ? this.report(order) : null;
  }
  async cancel(binding: AccountBinding, request: OrderRequest, options: SendOptions & OrderLookupOptions): Promise<OrderReport> {
    this.enter('cancel', options.signal);
    try { options.beforeSend(); } catch (error) { throw new VenueError('not-sent', `发送前守卫拒绝：${(error as Error).message}`); }
    const fault = this.takeFault('cancel', request.clientOrderId);
    if (fault?.mode === 'not-sent') throw new VenueError('not-sent', '模拟本地限流，未发送');
    if (fault?.mode === 'reject') { this.arrived.cancel++; throw new VenueError('rejected', '模拟交易所拒绝撤单'); }
    return this.answer(() => {
      this.arrived.cancel++;
      const order = this.findOrder(binding, request, options, 'uncertain');
      if (!order) throw new VenueError('rejected', '委托不存在');
      if (!TERMINAL.has(order.status)) { order.status = 'canceled'; order.updatedAt = this.clock(); }
      return this.report(order);
    }, fault);
  }

  async placeChase(binding: AccountBinding, request: StrategyRequest, { signal, beforeSend }: SendOptions): Promise<StrategyAck> {
    this.enter('strategy-place', signal); this.requireChase('not-sent');
    try { beforeSend(); } catch (error) { throw new VenueError('not-sent', `发送前守卫拒绝：${(error as Error).message}`); }
    const fault = this.takeFault('strategy-place');
    if (fault?.mode === 'not-sent') throw new VenueError('not-sent', '模拟本地限流，未发送');
    if (fault?.mode === 'reject') { this.arrived['strategy-place']++; throw new VenueError('rejected', '模拟交易所拒绝追价策略'); }
    return this.answer(() => {
      this.arrived['strategy-place']++;
      const account = this.requireAccount(binding.accountId), instrument = this.instruments.get(request.symbol), book = this.books.get(request.symbol);
      if (!instrument || !book || !isMultiple(request.quantity, instrument.quantityStep) || !isMultiple(request.maxChasePrice, instrument.tickSize)) throw new VenueError('rejected', '数量、价格或合约无效');
      if (request.reduceOnly && cmp(request.quantity, account.positions.get(`${request.symbol}:${request.positionSide}`) ?? '0') > 0) throw new VenueError('rejected', '只减仓数量超过持仓');
      const at = this.clock(), strategy: SimStrategy = { id: randomUUID(), accountId: account.accountId, request: { ...request }, filled: '0', notional: '0', status: 'working', childrenSettled: false, lagQueries: 0, createdAt: at, updatedAt: at };
      this.strategies.set(strategy.id, strategy);
      const price = request.side === 'buy' ? book.ask : book.bid;
      const reachable = request.side === 'buy' ? cmp(price, request.maxChasePrice) <= 0 : cmp(price, request.maxChasePrice) >= 0;
      const quantity = fault?.filled ?? (fault?.mode === 'paused' ? '0' : request.quantity);
      if (reachable && cmp(quantity, '0') > 0) this.strategyFill(strategy, quantity, price);
      if (fault?.mode === 'paused' && strategy.status === 'working') strategy.status = 'paused';
      return { strategyId: fault?.mode === 'wrong-id' && fault.strategyId ? fault.strategyId : strategy.id };
    }, fault);
  }
  async queryStrategy(binding: AccountBinding, strategyId: string, { signal }: CallOptions): Promise<StrategyReport | null> {
    this.enter('strategy-query', signal); this.requireChase('read-failed');
    const fault = this.takeFault('strategy-query');
    if (fault?.mode === 'read-fail') throw new VenueError('read-failed', '模拟策略查询失败');
    const strategy = this.strategies.get(strategyId);
    if (fault?.mode === 'hang-after-apply') await new Promise<void>(resolve => this.hung.push(resolve));
    if (!strategy || strategy.accountId !== binding.accountId || fault?.mode === 'not-found') return null;
    if (strategy.status === 'terminal' && !strategy.childrenSettled) {
      if (strategy.lagQueries > 0) strategy.lagQueries--;
      else { strategy.childrenSettled = true; strategy.updatedAt = this.clock(); }
    }
    return this.strategyReport(strategy);
  }
  async stopStrategy(binding: AccountBinding, strategyId: string, { signal, beforeSend }: SendOptions): Promise<StrategyAck> {
    this.enter('strategy-stop', signal); this.requireChase('not-sent');
    try { beforeSend(); } catch (error) { throw new VenueError('not-sent', `发送前守卫拒绝：${(error as Error).message}`); }
    const fault = this.takeFault('strategy-stop');
    if (fault?.mode === 'not-sent') throw new VenueError('not-sent', '模拟本地限流，未发送');
    if (fault?.mode === 'reject') { this.arrived['strategy-stop']++; throw new VenueError('rejected', '模拟交易所拒绝停止策略'); }
    return this.answer(() => {
      this.arrived['strategy-stop']++;
      const strategy = this.strategies.get(strategyId);
      if (!strategy || strategy.accountId !== binding.accountId) throw new VenueError('rejected', '策略不存在');
      if (strategy.status !== 'terminal') {
        const book = this.books.get(strategy.request.symbol);
        if (fault?.mode === 'fill-on-stop' && fault.filled && book) this.strategyFill(strategy, fault.filled, strategy.request.side === 'buy' ? book.ask : book.bid);
      }
      if (strategy.status !== 'terminal') {
        const lag = fault?.mode === 'children-lag';
        Object.assign(strategy, { status: 'terminal', childrenSettled: !lag, lagQueries: lag ? 1 : 0, updatedAt: this.clock() });
      }
      return { strategyId: strategy.id };
    }, fault);
  }
  async listStrategies(binding: AccountBinding, symbol: string, { from, to }: { from: number; to: number }, { signal }: CallOptions): Promise<StrategyReport[]> {
    this.enter('strategy-list', signal); this.requireChase('read-failed'); this.readFault('strategy-list');
    return [...this.strategies.values()].filter(item => item.accountId === binding.accountId && item.request.symbol === symbol && (item.status !== 'terminal' || (item.createdAt >= from && item.createdAt <= to)))
      .map(item => this.strategyReport(item));
  }
}

/** Truncated at 18 digits; the venue's own average is display data, fills stay as quantity and notional. */
const averagePrice = (notional: string, filled: string): string => fromUnits(units(notional) * 10n ** 18n / units(filled));
