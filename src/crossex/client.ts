// Gate CrossEx REST v1.0.10. Fixed host, paths and instruments; no redirects or order retries.
import { VenueError } from '../connector.ts';
import { exchange, isRecord, type HttpReply } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { gateAuthHeaders } from '../vendor/gate.mjs';
import { validateCredentials } from './credentials.ts';
import { parseTiers } from './market.ts';
import type { Account, Credentials, CrossExClient, Intent, Order, Trade, Venue } from './types.ts';

const HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4/crossex/';
const VENUES: Venue[] = ['GATE', 'BINANCE', 'OKX'];
const symbol = (venue: Venue) => `${venue}_FUTURE_KORU_USDT`;
const FINISHED = new Set(['FILLED', 'FAIL', 'REJECT', 'CANCELLED']);
const PENDING = new Set(['NEW', 'OPEN', 'PARTIALLY_FILLED']);
const HISTORY_LIMIT = 100;
const DENIED = new Set(['INVALID_KEY', 'INVALID_CREDENTIALS', 'INVALID_SIGNATURE', 'IP_FORBIDDEN',
  'READ_ONLY', 'FORBIDDEN', 'REQUEST_EXPIRED', 'ACCOUNT_LOCKED']);
// Explicit validation/risk refusals only. In particular, duplicate text does not rule out a fill.
const REFUSED = new Set([
  'COMMON_PARAM_BIND_ERROR', 'COMMON_MISSING_PARAM_ERROR', 'TRADE_REBASE_TASK_STARTED',
  'TRADE_INVALID_TIME_IN_FORCE', 'TRADE_INVALID_ORDER_QTY', 'TRADE_INVALID_LIMIT_PRICE',
  'TRADE_INVALID_POSITION_SIDE', 'TRADE_ORDER_LOT_SIZE_ERROR', 'TRADE_ORDER_TICK_SIZE_ERROR',
  'TRADE_ORDER_QUANTITY_MIN_ERROR', 'TRADE_ORDER_QUANTITY_MAX_ERROR', 'TRADE_ORDER_AMOUNT_MIN_ERROR',
  'TRADE_MAX_ORDERS_ERROR', 'TRADE_EXCEED_MAX_NOTIONAL', 'TRADE_POSITION_EXCEED_MAX_NOTIONAL_LIMIT',
  'TRADE_INSUFFICIENT_AVAILABLE_ERROR', 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR',
  'TRADE_REDUCE_ONLY_POSITION_QTY_ERROR', 'TRADE_REDUCE_ONLY_SIDE_ERROR',
  'TRADE_REDUCE_ONLY_CANNOT_PLACE_IN_THIS_PRICE', 'TRADE_DELIST_OPEN_PROHIBITED_ERROR',
  'TRADE_LEVERAGE_MARGIN_OPEN_ERROR', 'RISK_CHECK_MARKET_FORBIDDEN',
  'TRADE_SET_LEVERAGE_ERROR', 'TRADE_SET_LEVERAGE_EXCEED_LIMIT_ERROR', 'TRADE_APPEND_BALANCE_ERROR',
  'TRADE_NOT_SUPPORT_SYMBOLS_ERROR',
]);

export class OrderRejected extends Error {}

type Row = Record<string, unknown>;
function check(valid: unknown, message = 'CrossEx 返回数据缺失或异常，无法确认结果'): asserts valid {
  if (!valid) throw new Error(message);
}

function amount(value: unknown, sign: 'any' | 'positive' | 'nonnegative' = 'any'): string {
  check(typeof value === 'string' && /^-?\d{1,30}(?:\.\d{1,36})?$/.test(value), 'CrossEx 返回的金额、价格或数量无效');
  const n = new Decimal(value);
  check(sign === 'any' || (sign === 'positive' ? n.gt(0) : n.gte(0)));
  return n.toFixed();
}
const cmp = (x: string, y: string) => new Decimal(x).cmp(y);

function id(value: unknown): string {
  check(typeof value === 'string' && /^[1-9]\d{0,39}$/.test(value));
  return value;
}

function timestamp(value: unknown): number {
  check(typeof value === 'string' && /^\d{13}$/.test(value));
  return Number(value);
}

function rows(raw: unknown, max: number): Row[] {
  check(Array.isArray(raw) && raw.length <= max && raw.every(isRecord), 'CrossEx 列表不完整或格式异常');
  return raw;
}

/** Check identity before filtering out other contracts on a mixed account. */
function koru(row: Row, uid: string | undefined): Venue | undefined {
  check(typeof row.symbol === 'string' && /^[A-Z]+_[A-Z]+_\S+_[A-Z0-9]+$/.test(row.symbol));
  if (row.user_id != null) check(!uid || id(row.user_id) === uid, 'CrossEx 账户与请求不一致');
  const venue = VENUES.find(v => symbol(v) === row.symbol);
  if (venue) {
    check(row.exchange_type == null || row.exchange_type === venue);
    check(row.business_type == null || row.business_type === 'FUTURE');
  }
  return venue;
}

function parseOrder(row: Row, venue: Venue): Order {
  const { state, side, reduce_only } = row;
  const text = row.text ?? row.client_order_id;
  check(typeof text === 'string' && /^[A-Za-z0-9_-]{0,128}$/.test(text));
  check(row.client_order_id == null || text === row.client_order_id);
  check(typeof state === 'string' && (FINISHED.has(state) || PENDING.has(state)));
  check(side === 'BUY' || side === 'SELL');
  check(reduce_only === 'true' || reduce_only === 'false');
  const qty = amount(row.qty, 'positive');
  const filled = amount(row.executed_qty, 'nonnegative');
  const average = filled === '0' ? null : amount(row.executed_avg_price, 'positive');
  check(cmp(filled, qty) <= 0 && (state !== 'FILLED' || qty === filled));
  check((state !== 'FAIL' && state !== 'REJECT') || filled === '0');
  check(state !== 'PARTIALLY_FILLED' || (filled !== '0' && filled !== qty));
  // Never settle a zero fill while the same report contains positive execution evidence.
  if (row.executed_amount != null) check((amount(row.executed_amount, 'nonnegative') === '0') === (filled === '0'));
  if (row.last_executed_qty != null) check(cmp(amount(row.last_executed_qty, 'nonnegative'), filled) <= 0);
  if (average === null && row.executed_avg_price != null) check(amount(row.executed_avg_price) === '0');
  return {
    venue, side, text, id: id(row.order_id), qty, filled, average,
    price: amount(row.price, 'nonnegative'), reduceOnly: reduce_only === 'true',
    status: state, terminal: FINISHED.has(state), at: timestamp(row.update_time),
  };
}

function parseTrade(row: Row, venue: Venue): Trade {
  const { side } = row;
  check(side === 'BUY' || side === 'SELL');
  return {
    id: id(row.transaction_id), venue, side, qty: amount(row.qty, 'positive'),
    price: amount(row.price, 'positive'), at: timestamp(row.create_time),
  };
}

function readList<T extends Order | Trade>(raw: unknown, uid: string | undefined, max: number,
  parse: (row: Row, venue: Venue) => T): T[] {
  const records: T[] = [];
  const seen = new Set<string>();
  for (const row of rows(raw, max)) {
    const venue = koru(row, uid);
    if (!venue) continue;
    const record = parse(row, venue);
    check(!seen.has(record.id));
    seen.add(record.id);
    records.push(record);
  }
  return records.sort((a, b) => b.at - a.at);
}

function parseAccount(at: number, uid: string | undefined, account: unknown, positions: unknown,
  open: unknown, leverage: unknown): Account {
  check(isRecord(account) && isRecord(leverage));
  const user = id(account.user_id);
  check(!uid || user === uid, 'CrossEx 账户发生变化，请人工核对');
  // The API marks both mode fields optional. Either confirms cross-exchange, neither may contradict it.
  check(account.position_mode === 'SINGLE' &&
    (account.account_mode === 'CROSS_EXCHANGE' || account.exchange_type === 'CROSSEX') &&
    (account.account_mode == null || account.account_mode === 'CROSS_EXCHANGE') &&
    (account.exchange_type == null || account.exchange_type === 'CROSSEX'),
    '请先在 CrossEx 确认跨所全仓和单向持仓模式');
  const initial = amount(account.initial_margin, 'nonnegative');
  const maintenance = amount(account.maintenance_margin, 'nonnegative');
  const imRate = amount(account.initial_margin_rate);
  const mmRate = amount(account.maintenance_margin_rate);
  const result: Account = {
    at, uid: user, equity: amount(account.margin_balance), available: amount(account.available_margin),
    leverage: {
      GATE: amount(leverage[symbol('GATE')], 'positive'),
      BINANCE: amount(leverage[symbol('BINANCE')], 'positive'),
      OKX: amount(leverage[symbol('OKX')], 'positive'),
    },
    openBlocked: maintenance !== '0' && cmp(mmRate, '1') <= 0 ? '维持保证金率不高于 100%，禁止开仓'
      : initial !== '0' && cmp(imRate, '1') < 0 ? '初始保证金率低于 100%，禁止开仓' : null,
    positions: { GATE: '0', BINANCE: '0', OKX: '0' }, risks: {},
    // No page/limit parameters. Refuse a saturated list before filtering for KORU.
    openOrders: readList(open, user, 999, parseOrder),
  };
  check(result.openOrders.every(order => !order.terminal), 'CrossEx 挂单与终态矛盾');
  const seen = new Set<Venue>();
  for (const row of rows(positions, 9999)) {
    const venue = koru(row, user);
    if (!venue) continue;
    check(!seen.has(venue), '同一 CrossEx 合约返回多条持仓');
    seen.add(venue);
    check((row.margin_mode == null || row.margin_mode === 'CROSS') &&
      (row.isolated_margin == null || amount(row.isolated_margin) === '0'), 'CrossEx 持仓并非全仓');
    check(row.leverage == null || amount(row.leverage) === result.leverage[venue], '持仓与实时杠杆不一致，请重新核对');
    const qty = amount(row.position_qty);
    if (qty === '0' && row.position_value != null) check(amount(row.position_value) === '0');
    const side = row.position_side;
    check(side === 'NONE' || side === 'SHORT' || (side === 'LONG' && !qty.startsWith('-')));
    result.positions[venue] = side === 'SHORT' && !qty.startsWith('-') && qty !== '0' ? `-${qty}` : qty;
    if (row.risk_limits !== undefined) {
      const [limit] = rows(row.risk_limits, 1);
      if (limit) {
        check(limit.symbol === row.symbol);
        try { result.risks[venue] = parseTiers(limit.tiers); }
        catch { throw new Error('CrossEx 持仓专属风险档位无效'); }
      }
    }
  }
  return result;
}

function validIntent(intent: Intent): void {
  check(VENUES.includes(intent.venue) && typeof intent.reduceOnly === 'boolean');
  const buy = (intent.venue === 'GATE') !== intent.reduceOnly;
  check(intent.side === (buy ? 'BUY' : 'SELL'));
  check(typeof intent.text === 'string' && /^[a-z0-9_-]{1,63}$/.test(intent.text));
  amount(intent.qty, 'positive');
  amount(intent.price, 'positive');
}

function matchOrder(raw: unknown, intent: Intent, uid?: string, orderId?: string | null): Order {
  check(isRecord(raw) && koru(raw, uid) === intent.venue);
  check(!uid || raw.user_id === uid, 'CrossEx 委托账户不一致');
  check(raw.type === 'LIMIT' && raw.time_in_force === 'FOK' && raw.position_side === 'NONE');
  const order = parseOrder(raw, intent.venue);
  check((orderId == null || order.id === orderId) && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    order.qty === amount(intent.qty) && order.price === amount(intent.price), 'CrossEx 委托回报与原请求不一致');
  if (order.average) {
    const diff = cmp(order.average, order.price);
    check(order.side === 'BUY' ? diff <= 0 : diff >= 0, 'CrossEx 回报均价越过委托限价');
  }
  return order;
}

export function createClient(credentials: Credentials, fetchImpl: typeof fetch = fetch, beforeSubmit?: () => void,
  expectedUid?: string): CrossExClient {
  const { key, secret } = validateCredentials(credentials);
  let uid = expectedUid;
  async function request(path: string, query = '', payload?: Row): Promise<HttpReply> {
    const method = payload ? 'POST' : 'GET';
    const body = payload ? JSON.stringify(payload) : undefined;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = gateAuthHeaders({ apiKey: key, apiSecret: secret }, { method, path: PREFIX + path, query, body, timestamp });
    try {
      return await exchange(fetchImpl, 6000, {
        url: HOST + PREFIX + path + (query ? '?' + query : ''), method, body,
        headers: { ...signed, Accept: 'application/json', 'Content-Type': 'application/json' },
      }, {
        signal: new AbortController().signal,
        beforeSend: payload ? () => {
          const result: unknown = beforeSubmit?.();
          if (result !== undefined) {
            void Promise.resolve(result).catch(() => {});
            throw new Error();
          }
        } : undefined,
      });
    } catch (error) {
      if (payload && error instanceof VenueError && error.kind === 'not-sent') {
        throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
      }
      throw new Error(payload ? 'CrossEx 写入结果未知，请按原请求核对' : 'CrossEx 读取超时或连接异常');
    }
  }

  function dataOf({ data, status }: HttpReply, write = false): unknown {
    if (status === 200 || (write && status === 202)) return data;
    if (!write && (status === 401 || status === 403)) throw new Error('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单');
    throw new Error(write ? 'CrossEx 写入结果未知，请按原请求核对' : 'CrossEx 查询失败，请检查账户与权限');
  }
  const get = async (path: string, query?: string) => dataOf(await request(path, query));
  async function post(path: 'orders' | 'positions/leverage', payload: Row) {
    const reply = await request(path, '', payload);
    const error = reply.data;
    if ([400, 401, 403, 422].includes(reply.status) && isRecord(error) && !('order_id' in error) &&
        typeof error.label === 'string') {
      if (DENIED.has(error.label)) throw new OrderRejected('CrossEx 拒绝授权，请检查密钥、交易权限与时间');
      if (REFUSED.has(error.label)) throw new OrderRejected(path === 'orders'
        ? 'CrossEx 拒绝委托，请核对合约限制、持仓和可用保证金'
        : 'CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金');
    }
    return dataOf(reply, true);
  }
  async function readLeverage() {
    const symbols = VENUES.map(symbol);
    const result = await get('positions/leverage', 'symbols=' + symbols.join(','));
    check(isRecord(result));
    // A missing map entry is not proof that the account uses the contract default.
    await Promise.all(symbols.filter(k => !Object.hasOwn(result, k)).map(async k => {
      const single = await get('positions/leverage', 'symbols=' + k);
      check(isRecord(single) && Object.hasOwn(single, k), '未取得 CrossEx 合约实时杠杆，请核对账户设置');
      result[k] = single[k];
    }));
    return result;
  }

  return {
    async account() {
      const at = Date.now();
      const values = await Promise.all([
        get('accounts'), get('positions'), get('open_orders'), readLeverage(),
      ]);
      const account = parseAccount(at, uid, ...values);
      uid = account.uid;
      return account;
    },
    async history() {
      // A bounded display window only. An absent row here cannot settle an outstanding order.
      const query = 'page=1&limit=' + HISTORY_LIMIT;
      const [orders, trades] = await Promise.all([get('history_orders', query), get('history_trades', query)]);
      return {
        orders: readList(orders, uid, HISTORY_LIMIT, parseOrder),
        trades: readList(trades, uid, HISTORY_LIMIT, parseTrade),
      };
    },
    async place(intent) {
      try { validIntent(intent); }
      catch { throw new OrderRejected('CrossEx 委托参数不合法，委托未发出'); }
      const { side, qty, price, venue, text, reduceOnly } = intent;
      const result = await post('orders', {
        symbol: symbol(venue), text, side, qty, price, type: 'LIMIT', time_in_force: 'FOK',
        position_side: 'NONE', reduce_only: String(reduceOnly),
      });
      check(isRecord(result) && result.text === text);
      return id(result.order_id);
    },
    async lookup(intent, orderId) {
      validIntent(intent);
      const { status, data } = await request('orders/' + (orderId == null ? intent.text : id(orderId)));
      if ([400, 404, 422].includes(status) && isRecord(data) && data.label === 'TRADE_ORDER_NOT_FOUND_ERROR') {
        // Gate can stop resolving a completed order by text. Only positive, unique evidence counts.
        const query = 'text=' + intent.text + (orderId == null ? '' : '&order_id=' + orderId);
        const [row] = rows(await get('history_orders', query), 1);
        return row ? matchOrder(row, intent, uid, orderId) : null;
      }
      return matchOrder(dataOf({ status, data }), intent, uid, orderId);
    },
    async setLeverage(venue, leverage) {
      if (!VENUES.includes(venue) || typeof leverage !== 'string' || !/^[1-9]\d{0,2}$/.test(leverage)) {
        throw new OrderRejected('CrossEx 杠杆参数无效');
      }
      const result = await post('positions/leverage', { symbol: symbol(venue), leverage });
      check(isRecord(result) && result.symbol === symbol(venue) && amount(result.leverage) === leverage,
        'CrossEx 杠杆变更回执与请求不符，请核对实时杠杆');
    },
  };
}
