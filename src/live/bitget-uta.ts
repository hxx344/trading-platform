// Bitget UTA V3 私有接口。只规范化有官方字段对应关系的值，保留上层的归属、状态及逐笔一致性核对。
import type { OrderRequest } from '../connector.ts';
import { cmp } from '../decimal.ts';
import { BITGET_PRODUCT_TYPE as category } from './bitget-signing.ts';
import { ShapeError, amount, createPageCursorGuard, identifier, list, record } from './values.ts';

type Row = Record<string, unknown>;
export const UTA_CLIENT_ID = /^[.A-Za-z0-9:/_-]{1,32}$/;
// 账户级接口可能同时返回中文合约。按原名隔离，不扩展交易白名单。
export function utaSymbol(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z0-9.\p{Script=Han}]{1,40}$/u.test(value)) throw new ShapeError('Bitget 统一账户合约无效');
  return value;
}
type Params = Record<string, string>;
// 仅把明确的余额、保证金、价格或数量拒绝归为未受理。重复 clientOid (25212) 仍须核单。
export const UTA_REJECTED = new Set(['25202', '25203', '25205', '25206', '25207', '25208', '25225', '25226', '25227']);
export const UTA = {
  assets: '/api/v3/account/assets', settings: '/api/v3/account/settings', positions: '/api/v3/position/current-position',
  orders: '/api/v3/trade/unfilled-orders', plans: '/api/v3/trade/unfilled-strategy-orders',
  place: '/api/v3/trade/place-order', cancel: '/api/v3/trade/cancel-order', detail: '/api/v3/trade/order-info',
  fills: '/api/v3/trade/fills', bills: '/api/v3/account/financial-records', tiers: '/api/v3/market/position-tier',
} as const;

export function checkUtaSettings(raw: unknown, uid: string, symbols: readonly string[]): Record<string, number> {
  const settings = record(raw, 'Bitget 统一账户设置');
  if (settings.uid !== uid) throw new ShapeError('Bitget 统一账户 UID 与凭据不一致');
  if (settings.accountMode !== 'unified' && settings.accountMode !== 'hybrid') throw new ShapeError('Bitget 统一账户模式无法核实，请确认升级或切换已完成');
  if (settings.holdMode !== 'one_way_mode') throw new ShapeError('Bitget 统一账户须为单向持仓');
  if (settings.accountLevel === 'isolated') throw new ShapeError('Bitget 统一账户须支持全仓');
  const leverage: Record<string, number> = {};
  if (!symbols.length) return leverage;
  // V3 下单显式指定 crossed。未单独配置的合约使用全仓，已配置的逐仓合约不能参与。
  const seen = new Set<string>();
  for (const item of list(settings.symbolConfigList, 'Bitget 统一账户合约配置')) {
    const row = record(item, '合约配置');
    if (row.category !== category) {
      if (row.category !== 'COIN-FUTURES' && row.category !== 'USDC-FUTURES') throw new ShapeError('Bitget 合约配置缺少有效类别');
      continue;
    }
    const symbol = utaSymbol(row.symbol);
    if (!symbols.includes(symbol)) continue;
    if (seen.has(symbol) || row.marginMode !== 'crossed') throw new ShapeError(`Bitget ${symbol} 必须为全仓，不能使用逐仓或重复配置`);
    seen.add(symbol);
    if (typeof row.leverage === 'string' && /^\d{1,3}(?:\.\d+)?$/.test(row.leverage) && Number(row.leverage) > 0) {
      leverage[symbol] = Number(row.leverage);
    }
  }
  return leverage;
}

function futuresRow(item: unknown): Row {
  const row = record(item, 'Bitget 统一账户合约记录');
  if (row.category !== category) throw new ShapeError('Bitget 统一账户合约类别不一致');
  utaSymbol(row.symbol);
  return row;
}

export function utaPositions(data: unknown): Row[] {
  const body = record(data, '统一账户持仓');
  // 当前仓位按类别一次返回，带续页标志的结果不能证明读全。
  if (body.cursor != null && body.cursor !== '') throw new ShapeError('Bitget 统一账户持仓仍有分页游标');
  const seen = new Set<string>();
  return list(body.list, '持仓列表', 2000).map(item => {
    const row = futuresRow(item);
    if (row.marginCoin !== 'USDT' || row.holdMode !== 'one_way_mode' || (row.posSide !== 'long' && row.posSide !== 'short')
      || (row.marginMode !== 'crossed' && row.marginMode !== 'isolated')) throw new ShapeError('Bitget 统一账户持仓模式、方向或币种不符');
    const symbol = String(row.symbol);
    if (seen.has(symbol)) throw new ShapeError('Bitget 统一账户持仓重复');
    seen.add(symbol);
    return { ...row, holdSide: row.posSide, posMode: row.holdMode, openPriceAvg: row.avgPrice, unrealizedPL: row.unrealisedPnl, uTime: row.updatedTime };
  });
}

export function utaPlace(body: Params): Params {
  return {
    category, symbol: body.symbol!, marginMode: 'crossed', qty: body.size!, side: body.side!, orderType: body.orderType!,
    ...(body.orderType === 'limit' ? { price: body.price!, timeInForce: body.force! } : {}),
    clientOid: body.clientOid!, reduceOnly: body.reduceOnly === 'YES' ? 'yes' : 'no',
  };
}

export function utaOrderId(body: Params): Params {
  return body.orderId ? { orderId: body.orderId } : { clientOid: body.clientOid! };
}

type NativeIntent = Pick<OrderRequest, 'side' | 'positionSide' | 'reduceOnly'>;

/** V3 的详情和逐笔可能给出开平或单向买卖枚举。不能用与原单冲突的开平证据结清只减单。 */
export function checkUtaCloseSide(value: unknown, request: NativeIntent): void {
  if (!request.reduceOnly || value == null || value === '') return;
  if (value !== 'close' && value !== 'close_' + request.positionSide && value !== request.side + '_single') {
    throw new ShapeError('Bitget 统一账户交易方向与平仓请求不符');
  }
}

export function utaOrder(raw: unknown, context?: 'pending' | NativeIntent): Row {
  const row = futuresRow(raw);
  const pending = context === 'pending';
  const state = row.orderStatus === 'cancelled' ? 'canceled' : row.orderStatus === 'new' ? 'live' : row.orderStatus;
  if (state !== 'live' && state !== 'partially_filled' && (pending || (state !== 'filled' && state !== 'canceled'))) {
    throw new ShapeError('Bitget 统一账户委托状态无法识别');
  }
  const size = amount(row.qty, '委托数量'), filled = amount(row.cumExecQty, '累计成交量', 'nonnegative');
  const compared = cmp(filled, size);
  if (compared > 0 || (state === 'filled' && compared !== 0) || (state === 'live' && filled !== '0')
    || (state === 'partially_filled' && (filled === '0' || compared === 0))) throw new ShapeError('Bitget 统一账户成交量与状态冲突');
  const reduceOnly = row.reduceOnly === 'yes' ? 'YES' : row.reduceOnly === 'no' ? 'NO' : row.reduceOnly;
  if (reduceOnly !== 'YES' && reduceOnly !== 'NO') throw new ShapeError('Bitget 统一账户只减仓标记缺失');
  if (!pending) {
    if (row.marginMode !== 'crossed' || row.holdMode !== 'one_way_mode') throw new ShapeError('Bitget 统一账户委托不是单向全仓');
    const expectedSide = (row.side === 'buy') !== (reduceOnly === 'YES') ? 'long' : 'short';
    // 单向平多卖出、平空买入。只有原生只减原单可兼容按买卖方向回显的 posSide。
    const nativeClose = context?.reduceOnly === true;
    if (nativeClose) {
      if (reduceOnly !== 'YES' || row.side !== context.side || context.positionSide !== expectedSide
        || (row.side !== 'buy' && row.side !== 'sell')) throw new ShapeError('Bitget 统一账户只减仓方向与原委托不符');
      checkUtaCloseSide(row.tradeSide, context);
    }
    const orderSide = row.side === 'buy' ? 'long' : 'short';
    if (row.posSide != null && row.posSide !== '' && row.posSide !== 'net' && row.posSide !== expectedSide
      && !(nativeClose && row.posSide === orderSide)) throw new ShapeError('Bitget 统一账户委托持仓方向不符');
  }
  return { ...row, state, size, baseVolume: filled, priceAvg: row.avgPrice, reduceOnly, force: row.timeInForce,
    posMode: row.holdMode, posSide: 'net', uTime: row.updatedTime, cTime: row.createdTime };
}

function utaPlan(item: unknown): Row {
  const row = futuresRow(item);
  return { ...row, orderId: identifier(row.orderId, '策略委托编号'), size: row.qty };
}

export function utaPageParams(cursor?: string): Params {
  return { category, limit: '100', ...(cursor ? { cursor } : {}) };
}

/** 短页有游标也要续读，满页无游标不能证明读全。 */
export function utaPage(data: unknown, kind: 'orders' | 'plans' | 'fills' | 'bills') {
  const page = record(data, '统一账户分页');
  const rows: Row[] = list(page.list, '统一账户分页', 100).map(item => {
    if (kind === 'orders') return utaOrder(item, 'pending');
    if (kind === 'plans') return utaPlan(item);
    const row = futuresRow(item);
    if (kind === 'fills') {
      if (row.side !== 'buy' && row.side !== 'sell') throw new ShapeError('Bitget 统一账户成交方向无法确认');
      return { ...row, tradeId: row.execId, baseVolume: row.execQty, price: row.execPrice, cTime: row.createdTime };
    }
    return { ...row, billId: row.id, cTime: row.ts, businessType: row.type };
  });
  const next = page.cursor == null || page.cursor === '' ? undefined : identifier(page.cursor, '统一账户分页游标');
  if (!next && rows.length === 100) throw new ShapeError('Bitget 统一账户满页缺少游标');
  if (next && !rows.length) throw new ShapeError('Bitget 统一账户空页仍有游标');
  return { rows, next };
}

async function readUtaPages(
  get: (path: string, params: Params) => Promise<unknown>,
  path: string,
  kind: 'orders' | 'plans',
  label: string,
): Promise<Row[]> {
  const items: Row[] = [];
  const guard = createPageCursorGuard(`Bitget 统一账户${label}分页重复`);
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    // V3 当前策略单按类别一次返回数组。若收到分页对象则必须按游标读完，续页不能切换为数组。
    const firstPlans = kind === 'plans' && page === 0;
    const data = await get(path, firstPlans ? { category } : utaPageParams(cursor));
    if (firstPlans && Array.isArray(data)) return list(data, '统一账户策略委托', 2_000).map(utaPlan);
    const { rows, next } = utaPage(data, kind);
    items.push(...rows);
    if (!next) return items;
    guard(next, rows.length);
    cursor = next;
  }
  throw new ShapeError(`Bitget 统一账户${label}超过分页上限`);
}

export async function utaActiveOrders(get: (path: string, params: Params) => Promise<unknown>) {
  const orders = await readUtaPages(get, UTA.orders, 'orders', '挂单');
  const plans = await readUtaPages(get, UTA.plans, 'plans', '策略挂单');
  return { orders, plans };
}
