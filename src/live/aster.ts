// Aster 实盘连接器（docs/native-spread.md《Aster 与 Bitget 场所》）：原生跨所的 USDT 永续，1:1 加密合约与已核对的股票 / ETF 合约。
// 单向持仓，只发 IOC 限价单与市价单（newOrderRespType=RESULT，应答即最终状态），按客户订单号查单与撤单。签名、请求额度与应答分类
// 共用 src/live/aster-client.ts（与 ASTER 模块共享出口 IP 的额度时由调用方传入同一个 AsterClient）。
// 应答分类：发送前的任何失败是 not-sent；交易所明确拒绝的错误码是 rejected；超时、断线、5xx、限流、读不懂的应答一律 uncertain，
// 不重发（L039）。查单只有 -2013 才算查无，「查无」不等于未送达，由执行器按请求有效期与次数判断（L093、L212）。
import { OrderOwnerConflict, VenueError, checkOrderOwner, verifyZeroFillCancellation, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport, type OrderRequest, type OrderStatus, type PlaceOptions, type SendOptions, type VenueConnector } from '../connector.ts';
import { parseQuote, type AccountBinding, type AccountSnapshot, type Instrument, type OpenOrder, type Position, type PositionSide, type Quote } from '../contracts.ts';
import { cmp, isMultiple, isZero, mul, sub } from '../decimal.ts';
import { verifyAsterAccount, AsterAccountDenied, type AsterKey } from './aster-account.ts';
import { AsterClient, CANCEL_UNKNOWN_ORDER_CODE, POST_ONLY_REJECT_CODE, RequestBudget, UNWIND_ORDER_REJECTIONS, classify, type Failure } from './aster-client.ts';
import { ASTER_NATIVE_DEFAULT_LIMIT, asterContractRule, asterInstrument, asterListsEquity, createAsterMarket, type AsterContract, type AsterMarket } from './aster-market.ts';
import type { FetchLike } from './http.ts';
import { isDedicatedCommodityBase, isNativeSymbol, verifiedEquityBase } from './native-symbols.ts';
import { PreflightError } from './permissions.ts';
import { ShapeError, amount, cashAmount, checkedOrderId, describe, firstTimestamp, identifier, isPlainCodeMsgRefusal, list, millis, optionalCash, optionalMillis, optionalPositiveCash, optionalPrice, record } from './values.ts';

export interface AsterConnectorOptions {
  /** 当前可用的凭据；null 表示未配置、已移除或与别的 ASTER 模块共用。每次调用都重新取，连接器不留私钥。 */
  credentials: () => AsterKey | null;
  market?: AsterMarket;
  /** 与 ASTER 模块共用的客户端（共享出口 IP 的请求额度）；不传时用 market 的客户端，再没有就自建。 */
  client?: AsterClient;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * 执行器据此判断「未送达」：v3 的 nonce 只在交易所时钟前后 60 秒内受理，再加上时钟偏差与排队的余量。
 */
export const ASTER_NATIVE_REQUEST_VALIDITY_MS = 120_000;
/** 官方 v3 文档的 newClientOrderId 规则。 */
const CLIENT_ID = /^[.A-Z:/a-z0-9_-]{1,36}$/;
const ORDER_ID = /^\d{1,30}$/;
/** 下单与撤单的明确拒绝：拆单用的集合（含只减仓、最小名义金额）加上持仓方向不符（-4061）与价格上限/下限保护（-4016/-4024）。 */
const NATIVE_ORDER_REJECTIONS: ReadonlySet<number> = new Set([...UNWIND_ORDER_REJECTIONS, -4061, -4016, -4024]);
const TERMINAL: Record<string, OrderStatus> = { FILLED: 'filled', CANCELED: 'canceled', EXPIRED: 'expired', EXPIRED_IN_MATCH: 'expired', REJECTED: 'rejected' };
const WORKING: Record<string, OrderStatus> = { NEW: 'new', PENDING_NEW: 'new', PARTIALLY_FILLED: 'partially-filled' };
/** 超过这么多个合约就一次读全部活动委托（权重 40），否则逐个合约读（各 1）。 */
const PER_SYMBOL_ORDER_READS = 10;
const positionSideOf = (side: 'buy' | 'sell', reduceOnly: boolean): PositionSide => (side === 'buy') !== reduceOnly ? 'long' : 'short';
const absolute = (value: string): string => cmp(value, '0') < 0 ? sub('0', value) : value;

export function createAsterConnector(options: AsterConnectorOptions): VenueConnector {
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 15_000) throw new Error('Aster 连接器单次请求超时须在 100–15000 毫秒之间');
  const client = options.client ?? options.market?.client ?? new AsterClient({
    budget: new RequestBudget({ limitPerMinute: ASTER_NATIVE_DEFAULT_LIMIT, now }), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), timeoutMs,
  });
  const market = options.market ?? createAsterMarket({ client, now });

  function credentialsOf(binding: AccountBinding, mutation: boolean): AsterKey {
    const fail = (message: string): never => { throw new VenueError(mutation ? 'not-sent' : 'read-failed', message); };
    if (binding.venue !== 'aster' || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way') fail('Aster 实盘连接器只接受 mainnet 单向持仓的 Aster 账户');
    let key: AsterKey | null;
    try { key = options.credentials(); } catch { return fail('Aster 凭据不可用'); }
    if (!key) return fail('Aster 账户未配置、已移除或与 ASTER 其他模块共用');
    if (key.user !== binding.accountId || key.credentialVersion !== binding.credentialVersion) fail('Aster 账户已更换，与本次操作绑定的账户不一致');
    return key;
  }

  const assertReadKey = (binding: AccountBinding, key: AsterKey, signal: AbortSignal) => (): void => {
    const current = credentialsOf(binding, false);
    if (current.privateKey !== key.privateKey || current.signer !== key.signer || current.user !== key.user || signal.aborted) {
      throw new VenueError('read-failed', 'Aster 读取期间账户已更换、移除或请求已取消');
    }
  };

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Aster 应答无法使用：${error.message}`);
      throw error;
    }
  }

  /** 签名读取；-2013 返回 null，其余失败都是读取失败。 */
  async function signedRead(key: AsterKey, path: string, params: Record<string, string>, weight: number, signal: AbortSignal, beforeRead?: () => void): Promise<unknown> {
    beforeRead?.();
    const reply = await client.signed(key, { method: 'GET', path, params, weight, priority: 'normal', withUser: true }, { signal });
    const failure = classify(reply, NATIVE_ORDER_REJECTIONS, client.requestBudget, path);
    if (failure?.kind === 'not-found' && isPlainCodeMsgRefusal(reply.data, { clientOrderId: params.origClientOrderId, symbol: params.symbol })) return null;
    if (failure) throw new VenueError('read-failed', failure.message);
    if (reply.data === null) throw new VenueError('read-failed', 'Aster 读取成功但应答为空，无法确认结果');
    return reply.data;
  }

  /** 下单与撤单：发送前最后一刻再核对一次凭据文件（L207）。返回应答与分类，由调用方决定含义。 */
  async function signedWrite(binding: AccountBinding, key: AsterKey, method: 'POST' | 'DELETE', params: Record<string, string>, label: string, { signal, beforeSend }: SendOptions): Promise<{ data: unknown; failure: Failure | null }> {
    const reply = await client.signed(key, { method, path: '/fapi/v3/order', params, weight: 1, priority: 'normal', withUser: true }, {
      signal,
      beforeSend: () => {
        const current = credentialsOf(binding, true);
        if (current.privateKey !== key.privateKey || current.signer !== key.signer) throw new Error('Aster 凭据已更换');
        beforeSend();
      },
    });
    return { data: reply.data, failure: classify(reply, NATIVE_ORDER_REJECTIONS, client.requestBudget, label) };
  }

  /** 委托回报须与请求逐项一致；读不懂或对不上时，读取记 read-failed，写入的应答记 uncertain。 */
  function orderReport(value: unknown, request: OrderRequest, kind: 'uncertain' | 'read-failed', remoteId?: string | null): OrderReport {
    try {
      const row = record(value, '委托回报');
      if (row.symbol !== request.symbol) throw new ShapeError('委托回报合约与请求不一致');
      const id = checkedOrderId(row.orderId, remoteId);
      checkOrderOwner(id, row.clientOrderId, remoteId, request.clientOrderId, kind, CLIENT_ID);
      if (row.clientOrderId !== request.clientOrderId) throw new ShapeError('委托回报的客户订单号与请求不一致');
      const side = row.side === 'BUY' ? 'buy' : row.side === 'SELL' ? 'sell' : null;
      if (side !== request.side) throw new ShapeError('委托回报方向与请求不一致');
      if (row.type !== (request.type === 'market' ? 'MARKET' : 'LIMIT')) throw new ShapeError('委托回报类型与请求不一致');
      const expectedTif = request.timeInForce === 'gtx' ? 'GTX' : 'IOC';
      if (request.type === 'limit' && (row.timeInForce !== expectedTif || request.limitPrice === null || cmp(amount(row.price, '委托价格'), request.limitPrice) !== 0)) throw new ShapeError('委托回报的价格或有效方式与请求不一致');
      if (row.positionSide !== 'BOTH') throw new ShapeError('委托回报不是单向持仓');
      if (row.reduceOnly !== request.reduceOnly) throw new ShapeError('委托回报只减仓标记与请求不一致');
      const quantity = amount(row.origQty, '委托数量'), filledQuantity = amount(row.executedQty, '成交数量', 'nonnegative');
      if (cmp(quantity, request.quantity) !== 0) throw new ShapeError('委托回报数量与请求不一致');
      if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('成交数量超过委托数量');
      const state = typeof row.status === 'string' ? row.status : '';
      const status = TERMINAL[state] ?? WORKING[state];
      if (!status) throw new ShapeError(`委托状态 ${state.slice(0, 32) || '缺失'} 无法识别`);
      if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('全部成交的委托成交数量不足');
      if ((status === 'new' || status === 'rejected') && !isZero(filledQuantity)) throw new ShapeError('未成交状态带有成交数量');
      const averagePrice = isZero(filledQuantity) ? null : optionalPrice(row.avgPrice, '成交均价');
      if (!isZero(filledQuantity) && averagePrice === null) throw new ShapeError('有成交但没有成交均价');
      return {
        clientOrderId: request.clientOrderId, remoteId: id, symbol: request.symbol, side, quantity, filledQuantity, averagePrice,
        status, terminal: Object.hasOwn(TERMINAL, state), updatedAt: millis(firstTimestamp(row.updateTime, row.time), '委托更新时间'),
        // EXPIRED_IN_MATCH 是自成交保护，普通 IOC 到期为 EXPIRED。
        ...(state === 'EXPIRED_IN_MATCH' && isZero(filledQuantity) ? { reasonCode: 'non_ioc' as const } : {}),
      };
    } catch (error) {
      if (error instanceof ShapeError) throw new VenueError(kind, `Aster 委托回报无法使用：${error.message}`);
      throw error;
    }
  }

  const lookupParams = (request: OrderRequest, remoteId?: string | null): Record<string, string> =>
    remoteId != null && ORDER_ID.test(remoteId) ? { symbol: request.symbol, orderId: remoteId } : { symbol: request.symbol, origClientOrderId: request.clientOrderId };

  async function findOrder(binding: AccountBinding, key: AsterKey, request: OrderRequest, signal: AbortSignal, kind: 'read-failed' | 'uncertain', remoteId?: string | null): Promise<OrderReport | null> {
    const beforeRead = assertReadKey(binding, key, signal);
    let row: unknown;
    try {
      row = await signedRead(key, '/fapi/v3/order', lookupParams(request, remoteId), 1, signal, beforeRead);
      beforeRead();
    }
    catch (error) {
      if (kind === 'uncertain' && error instanceof VenueError && error.kind === 'read-failed') throw new VenueError('uncertain', error.message);
      throw error;
    }
    return row === null ? null : orderReport(row, request, kind, remoteId);
  }

  async function openOrders(key: AsterKey, symbols: readonly string[], signal: AbortSignal, beforeRead?: () => void): Promise<Record<string, unknown>[]> {
    const wanted = new Set(symbols);
    const batches = symbols.length > PER_SYMBOL_ORDER_READS ? [null] : symbols;
    const rows: Record<string, unknown>[] = [];
    for (const symbol of batches) {
      const answer = await signedRead(key, '/fapi/v3/openOrders', symbol === null ? {} : { symbol }, symbol === null ? 40 : 1, signal, beforeRead);
      for (const item of list(answer, '活动委托', 10_000)) {
        const row = record(item, '活动委托');
        if (typeof row.symbol !== 'string') throw new ShapeError('活动委托缺少合约');
        if (symbol !== null && row.symbol !== symbol) throw new ShapeError('活动委托的合约与请求不一致');
        if (wanted.has(row.symbol)) rows.push(row);
      }
    }
    return rows;
  }

  const capabilities: ConnectorCapabilities = {
    // 执行器的 34 位客户订单号原样作为 newClientOrderId（上限 36）。
    transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36,
    postOnly: true, requestValidityMs: ASTER_NATIVE_REQUEST_VALIDITY_MS,
  };

  const connector: VenueConnector = {
    venue: 'aster',
    capabilities,
    available: () => { try { return options.credentials() !== null; } catch { return false; } },
    matchesBinding: (binding: AccountBinding) => {
      try { const key = options.credentials(); return key !== null && key.user === binding.accountId && key.credentialVersion === binding.credentialVersion; } catch { return false; }
    },

    preflight: async (binding: AccountBinding, { signal }: CallOptions) => {
      const key = credentialsOf(binding, false);
      try { await verifyAsterAccount(client, key, signal); }
      catch (error) {
        if (error instanceof AsterAccountDenied) throw new PreflightError(error.message);
        throw new VenueError('read-failed', describe(error));
      }
    },

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => asterInstrument(await market.contract(symbol, signal))),

    quote: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Quote> => {
      if (!isNativeSymbol(symbol)) throw new VenueError('read-failed', `${symbol} 在 Aster 没有已核对的 1:1 永续合约`);
      const book = await market.book(symbol, signal, 5);
      return parseQuote({ venue: 'aster', symbol, bid: book.bids[0]!.price, ask: book.asks[0]!.price, sourceTime: book.sourceTime, receivedAt: book.receivedAt, connectionGeneration: 0, sequence: null, complete: true }, 'aster', symbol);
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol)) || new Set(symbols).size !== symbols.length) throw new VenueError('read-failed', '账户快照的合约无效');
      const wanted = new Set(symbols);
      // 快照的时效取开始取样的时刻；先委托后持仓：两次读取之间成交的委托，仍会出现在后读的持仓里。
      const startedAt = now();
      const orders = await openOrders(key, symbols, signal, beforeRead);
      const account = record(await signedRead(key, '/fapi/v3/accountWithJoinMargin', {}, 5, signal, beforeRead), '账户信息');
      const risk = list(await signedRead(key, '/fapi/v3/positionRisk', {}, 5, signal, beforeRead), '持仓风险', 10_000);
      beforeRead();
      const project = (rows: unknown[], name: string): Map<string, string> => {
        const out = new Map<string, string>();
        for (const item of rows) {
          const row = record(item, name);
          // 只要出现 LONG/SHORT 双向持仓行（即使零仓），账户就不是单向持仓（P1-3）。
          if (row.positionSide === 'LONG' || row.positionSide === 'SHORT') {
            throw new ShapeError('账户不是单向持仓');
          }
          if (typeof row.symbol !== 'string' || !wanted.has(row.symbol)) continue;
          const size = cashAmount(row.positionAmt, `${name}数量`);
          if (row.positionSide !== 'BOTH') {
            throw new ShapeError('账户不是单向持仓');
          }
          if (out.has(row.symbol)) throw new ShapeError(`${name}重复`);
          out.set(row.symbol, size);
        }
        return out;
      };
      const own = project(list(account.positions ?? [], '账户持仓', 10_000), '账户持仓'), seen = project(risk, '持仓');
      // 账户接口与持仓接口的非零仓位须一致，否则成交还没在两边落定。
      const nonzero = (map: Map<string, string>) => [...map].filter(([, size]) => !isZero(size));
      const a = nonzero(own), b = nonzero(seen);
      if (a.length !== b.length || b.some(([symbol, size]) => own.get(symbol) === undefined || cmp(own.get(symbol)!, size) !== 0)) throw new ShapeError('账户与持仓接口的非零仓位尚未同步');
      const positions: Position[] = b.map(([symbol, size]) => ({ symbol, side: cmp(size, '0') > 0 ? 'long' : 'short', quantity: absolute(size) }));
      const ids = new Set<string>();
      const openOrderRows: OpenOrder[] = orders.map(row => {
        const remoteId = identifier(row.orderId, '交易所订单号');
        if (ids.has(remoteId)) throw new ShapeError('活动委托重复');
        ids.add(remoteId);
        return { symbol: row.symbol as string, clientOrderId: typeof row.clientOrderId === 'string' && row.clientOrderId ? row.clientOrderId : null, remoteId };
      });
      const positionModes: Record<string, 'one-way'> = {};
      for (const symbol of symbols) positionModes[symbol] = 'one-way';
      return { venue: 'aster', accountId: key.user, positionModes, positions, openOrders: openOrderRows, receivedAt: startedAt };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode, expectedAssetClass }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Aster 委托未发送：${message}`); };
      if (!CLIENT_ID.test(request.clientOrderId)) refuse('客户订单号格式无效');
      if (!isNativeSymbol(request.symbol)) refuse(`${request.symbol} 不是可执行合约`);
      try { amount(request.quantity, '数量'); if (request.limitPrice !== null) amount(request.limitPrice, '限价'); } catch { refuse('数量或价格无效'); }
      if (request.type === 'market'
        ? request.limitPrice !== null || (request.timeInForce !== undefined && request.timeInForce !== 'ioc')
        : request.limitPrice === null || (request.timeInForce !== 'ioc' && request.timeInForce !== 'gtx')) {
        refuse('只支持 IOC 或 GTX 只挂单：限价单须带价格并标明 IOC/GTX，市价单不带价格');
      }
      if (positionMode !== undefined && positionMode !== 'one-way') refuse('持仓模式与已确认的委托不一致');
      if (positionSideOf(request.side, request.reduceOnly) !== request.positionSide) refuse('仓位方向与买卖方向、只减仓标记不一致');
      const key = credentialsOf(binding, true);
      let contract: AsterContract;
      try {
        contract = await market.contract(request.symbol, signal);
        if (expectedAssetClass !== undefined && contract.assetClass !== expectedAssetClass) throw new ShapeError('合约类别与预览时不一致');
        if (!isMultiple(request.quantity, contract.quantityStep) || cmp(request.quantity, contract.minQuantity) < 0) throw new ShapeError('数量不是数量步长的整数倍或低于最小数量');
        if (cmp(request.quantity, request.type === 'market' ? contract.maxMarketQuantity : contract.maxQuantity) > 0) throw new ShapeError('数量超过单笔上限');
        if (request.type === 'limit') {
          const price = request.limitPrice!;
          if (!isMultiple(price, contract.tickSize) || cmp(price, contract.minPrice) < 0 || (!isZero(contract.maxPrice) && cmp(price, contract.maxPrice) > 0)) throw new ShapeError('限价不是价格步长的整数倍或超出价格上下限');
        }
      } catch (error) { return refuse(describe(error)); }
      const params: Record<string, string> = {
        symbol: request.symbol, side: request.side === 'buy' ? 'BUY' : 'SELL', positionSide: 'BOTH', type: request.type === 'market' ? 'MARKET' : 'LIMIT',
        quantity: request.quantity, ...(request.type === 'limit' ? { price: request.limitPrice!, timeInForce: request.timeInForce === 'gtx' ? 'GTX' : 'IOC' } : {}),
        reduceOnly: String(request.reduceOnly), newClientOrderId: request.clientOrderId, newOrderRespType: 'RESULT',
      };
      const { data, failure } = await signedWrite(binding, key, 'POST', params, '下单', { signal, beforeSend });
      if (failure?.kind === 'rejected') {
        if (!isPlainCodeMsgRefusal(data, { clientOrderId: request.clientOrderId, symbol: request.symbol })) {
          throw new VenueError('uncertain', 'Aster 拒单回报与委托信息冲突');
        }
        const priceMoved = failure.code === -4016 || failure.code === -4024 || failure.code === POST_ONLY_REJECT_CODE;
        throw new VenueError('rejected', `Aster 拒绝委托：${failure.message}`, priceMoved ? { reasonCode: 'price_moved' } : undefined);
      }
      if (failure) throw new VenueError('uncertain', `Aster 委托结果未知：${failure.message}`);
      return orderReport(data, request, 'uncertain');
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId }: OrderLookupOptions): Promise<OrderReport | null> {
      if (!isNativeSymbol(request.symbol) || !CLIENT_ID.test(request.clientOrderId)) throw new VenueError('read-failed', 'Aster 查单：合约或客户订单号无效');
      return findOrder(binding, credentialsOf(binding, false), request, signal, 'read-failed', remoteId);
    },

    async cancel(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, remoteId, onCancelEvidence }: SendOptions & OrderLookupOptions): Promise<OrderReport> {
      if (!isNativeSymbol(request.symbol) || !CLIENT_ID.test(request.clientOrderId)) throw new VenueError('not-sent', 'Aster 撤单未发送：合约或客户订单号无效');
      const key = credentialsOf(binding, true);
      const { data, failure } = await signedWrite(binding, key, 'DELETE', lookupParams(request, remoteId), '撤单', { signal, beforeSend });
      if (!failure) {
        const receipt = orderReport(data, request, 'uncertain', remoteId);
        return verifyZeroFillCancellation(receipt, id => connector.query(binding, request, { signal, remoteId: id }), onCancelEvidence);
      }
      // -2011 与其余明确拒绝只说明撤单没被受理（委托可能已成交或已撤，也可能还在）；结局以查单为准。
      if (failure.kind !== 'rejected' && failure.code !== CANCEL_UNKNOWN_ORDER_CODE) throw new VenueError('uncertain', `Aster 撤单结果未知：${failure.message}`);
      if (!isPlainCodeMsgRefusal(data, { clientOrderId: request.clientOrderId, symbol: request.symbol })) {
        throw new VenueError('uncertain', 'Aster 撤单拒单回报与委托信息冲突');
      }
      let report: OrderReport | null;
      try { report = await findOrder(binding, key, request, signal, 'uncertain', remoteId); }
      catch (error) {
        if (error instanceof OrderOwnerConflict) throw error;
        throw new VenueError('uncertain', `Aster 撤单被拒，委托回报读取失败：${describe(error)}`);
      }
      if (report === null) throw new VenueError('uncertain', 'Aster 撤单被拒，但查不到该委托');
      if (!report.terminal) throw new VenueError('rejected', `Aster 拒绝撤单：${failure.message}`);
      return report;
    },

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      let wanted: Set<string> | null = null;
      if (symbols !== undefined) {
        if (symbols.length === 0 || symbols.some(symbol => !isNativeSymbol(symbol))) throw new VenueError('read-failed', '原生持仓的合约无效');
        wanted = new Set(symbols);
      }
      const startedAt = now();
      const [risk, catalog] = await Promise.all([signedRead(key, '/fapi/v3/positionRisk', {}, 5, signal, beforeRead), market.catalog(signal)]);
      beforeRead();
      const positions: NativePositionRow[] = [];
      const seen = new Set<string>();
      for (const item of list(risk, '持仓风险', 10_000)) {
        const row = record(item, '持仓');
        const venueSymbol = typeof row.symbol === 'string' ? row.symbol : '';
        if (!/^[A-Z0-9]{2,30}$/.test(venueSymbol)) throw new ShapeError('持仓合约名无效');
        const positionSide = row.positionSide;
        if (positionSide !== 'BOTH' && positionSide !== 'LONG' && positionSide !== 'SHORT') throw new ShapeError('持仓方向无效');
        if (seen.has(`${venueSymbol}:${positionSide}`)) throw new ShapeError('持仓记录重复');
        seen.add(`${venueSymbol}:${positionSide}`);
        const size = cashAmount(row.positionAmt, '持仓数量');
        if (isZero(size)) continue;
        const long = cmp(size, '0') > 0;
        if ((positionSide === 'LONG' && !long) || (positionSide === 'SHORT' && long)) throw new ShapeError('持仓数量符号与方向不一致');
        // 只列 USDT 计价的合约；USD1 等其他计价的仓位不进原生跨所。
        if (!venueSymbol.endsWith('USDT')) continue;
        const meta = catalog.get(venueSymbol);
        const metaBase = typeof meta?.baseAsset === 'string' && meta.baseAsset ? meta.baseAsset.toUpperCase() : venueSymbol.slice(0, -4);
        if (!metaBase || metaBase === 'USDT' || isDedicatedCommodityBase(metaBase)) continue;
        const equityTicker = verifiedEquityBase('aster', venueSymbol);
        const canonicalBase = equityTicker ?? metaBase, symbol = `${canonicalBase}USDT`;
        let tradableClass: 'crypto' | 'equity' | null = null;
        try { tradableClass = symbol === venueSymbol ? asterContractRule(venueSymbol, meta).assetClass : null; } catch { tradableClass = null; }
        const tradableNative = tradableClass !== null;
        if (wanted && (!tradableNative || !wanted.has(symbol))) continue;
        const quantity = absolute(size);
        const markPrice = optionalPositiveCash(row.markPrice, '标记价格');
        const rawNotional = optionalCash(row.notional, '持仓名义价值');
        const notional = rawNotional !== null && !isZero(rawNotional) ? absolute(rawNotional) : markPrice ? mul(quantity, markPrice) : null;
        const marginType = typeof row.marginType === 'string' ? row.marginType.toLowerCase() : '';
        positions.push({
          symbol, venueSymbol, canonicalBase,
          assetClass: tradableClass ?? (equityTicker || (meta && asterListsEquity(meta)) ? 'equity' : 'other'), tradableNative,
          side: long ? 'long' : 'short', quantity, contracts: quantity, contractSize: '1',
          entryPrice: optionalPositiveCash(row.entryPrice, '开仓均价'), markPrice, notional,
          unrealizedPnl: optionalCash(row.unRealizedProfit ?? row.unrealizedProfit, '未实现盈亏'),
          leverage: optionalPositiveCash(row.leverage, '杠杆倍数'), liquidationPrice: optionalPositiveCash(row.liquidationPrice, '强平价'),
          updatedAt: optionalMillis(row.updateTime, '持仓更新时间'),
          quoteCurrency: 'USDT', marginMode: marginType === 'cross' || marginType === 'crossed' ? 'cross' : marginType === 'isolated' ? 'isolated' : null,
        });
      }
      return { venue: 'aster', accountId: key.user, positions, receivedAt: startedAt };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const key = credentialsOf(binding, false);
      const beforeRead = assertReadKey(binding, key, signal);
      const startedAt = now();
      const info = record(await signedRead(key, '/fapi/v3/accountWithJoinMargin', {}, 5, signal, beforeRead), '账户余额');
      beforeRead();
      const assets = list(info.assets ?? [], '资产列表', 1_000).map(item => record(item, '资产'));
      const usdtRows = assets.filter(row => row.asset === 'USDT');
      if (usdtRows.length > 1) throw new ShapeError('USDT 资产重复');
      const usdt = usdtRows[0];
      return {
        venue: 'aster', accountId: key.user, currency: 'USDT',
        equity: cashAmount(info.totalMarginBalance, '账户权益'), available: optionalCash(info.availableBalance, '可用余额'),
        walletBalance: optionalCash(info.totalWalletBalance, '钱包余额'), unrealizedPnl: optionalCash(info.totalUnrealizedProfit, '未实现盈亏'),
        initialMargin: optionalCash(info.totalInitialMargin, '已用保证金'), maintMargin: optionalCash(info.totalMaintMargin, '维持保证金'),
        usdt: usdt ? {
          equity: optionalCash(usdt.marginBalance, 'USDT 保证金余额'), walletBalance: optionalCash(usdt.walletBalance, 'USDT 钱包余额'),
          available: optionalCash(usdt.availableBalance, 'USDT 可用余额'), unrealizedPnl: optionalCash(usdt.unrealizedProfit, 'USDT 未实现盈亏'),
        } : null,
        receivedAt: startedAt,
      };
    }),
  };
  return connector;
}
