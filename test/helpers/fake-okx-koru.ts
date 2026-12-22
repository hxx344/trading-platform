// 完整离线 OKX v5 替身（供 OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利单测、故障注入与浏览器验收共用）。
// - 同时提供 `fetch`（FetchLike，零网络直连）与 `startServer()`（本地 127.0.0.1 HTTP 服务）。
// - 严格对齐已实查 OKX 合约基准参数（OKX_KORU_VERIFIED_SPECS），支持丰富故障注入与精确十进制持仓/成交记账。
// - 严禁发起任何真实网络请求，遵循 L206 中止信号规范。
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { add, cmp, floorToStep, isZero, mul, sub } from '../../src/decimal.ts';
import type { FetchLike } from '../../src/live/http.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruInstId,
} from '../../src/exdiv-arb/okx-koru/types.ts';

export type OkxFakeRow = Record<string, unknown>;

export const FAKE_OKX_API_KEY = 'okx-koru-test-api-key';
export const FAKE_OKX_API_SECRET = 'okx-koru-test-api-secret';
export const FAKE_OKX_PASSPHRASE = 'okx-koru-test-passphrase';
// node --test 按文件启动进程。隔离并行套件的 Linux 账户锁，同进程仍共用一个 UID。
export const FAKE_OKX_UID = `8800${process.pid}2233`;
export const FAKE_OKX_CREDENTIALS = {
  apiKey: FAKE_OKX_API_KEY,
  apiSecret: FAKE_OKX_API_SECRET,
  passphrase: FAKE_OKX_PASSPHRASE,
} as const;

export const OKX_ALGO_ORD_TYPES = [
  'conditional',
  'oco',
  'trigger',
  'move_order_stop',
  'iceberg',
  'twap',
  'chase',
] as const;

export type OkxAlgoOrdType = typeof OKX_ALGO_ORD_TYPES[number];

export interface FakeOkxCall {
  method: string;
  path: string;
  params: URLSearchParams;
  body: OkxFakeRow | null;
  headers: Record<string, string>;
  at: number;
}

export type FakeOkxScriptHandler = (
  call: FakeOkxCall,
) => Response | null | undefined | Promise<Response | null | undefined>;

export interface PlaceOrderFault {
  instId?: OkxKoruInstId;
  ordType?: 'post_only' | 'ioc';
  kind: 'timeout' | 'http_502' | 'network_error' | 'empty_ack' | 'reject';
  sCode?: string;
  sMsg?: string;
  /** 故障前是否在远端先真实创建订单（用于测试 reconcile 查到已成交 vs 查无未创建）。 */
  createRemote?: boolean;
  remoteFillMode?: 'filled' | 'partial' | 'live' | 'canceled';
  remotePartialRatio?: number;
}

export interface IocOutcomeOverride {
  instId?: OkxKoruInstId;
  side?: 'buy' | 'sell';
  mode: 'full' | 'zero' | 'partial' | 'non_ioc_live';
  partialRatio?: number;
}

export type IndexFaultMode =
  | 'ok'
  | 'missing'
  | 'empty'
  | 'http_500'
  | { staleByMs: number }
  | { idxPx: string; tsOffsetMs?: number };

export type BookFaultMode =
  | 'ok'
  | 'empty'
  | 'crossed'
  | 'http_500'
  | { staleByMs: number };

interface LegBookState {
  bid: string;
  ask: string;
  tickSz: string;
  depthSize: string;
  tsOffsetMs: number;
}

interface LegFundingState {
  fundingRate: string;
  nextFundingRate: string;
  intervalHours: number;
  nextFundingOffsetMs: number;
}

interface InternalOrder {
  row: OkxFakeRow;
  /** 挂单查询满指定次数后自动成交（用于测试 resting post_only 等待后成交）。 */
  fillAfterQueries?: number;
  queryCount: number;
  pendingFillRatio?: number;
}

interface LingeringPending {
  row: OkxFakeRow;
  remainingReads: number;
}

function okResponse(data: unknown[]): Response {
  return new Response(JSON.stringify({ code: '0', msg: '', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function failEnvelope(code: string, msg = 'error', status = 200): Response {
  return new Response(JSON.stringify({ code, msg, data: [] }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function failOrderRow(sCode: string, sMsg = 'refused', clOrdId = '', status = 200): Response {
  return new Response(
    JSON.stringify({
      code: '1',
      msg: 'All operations failed',
      data: [{ clOrdId, ordId: '', sCode, sMsg, tag: '' }],
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}

function makeInstrumentRow(instId: OkxKoruInstId): OkxFakeRow {
  const spec = OKX_KORU_VERIFIED_SPECS[instId];
  return {
    instType: 'SWAP',
    instId: spec.instId,
    uly: spec.uly,
    ctType: 'linear',
    settleCcy: 'USDT',
    ctValCcy: spec.symbol.replace(/USDT$/, ''),
    ctVal: spec.ctVal,
    ctMult: spec.ctMult,
    lotSz: spec.lotSz,
    minSz: spec.minSz,
    tickSz: spec.tickSz,
    lever: spec.lever,
    maxMktSz: spec.maxMktSz,
    maxLmtSz: instId === OKX_EWY_INST_ID ? '200000' : '500000',
    maxLmtAmt: spec.maxLmtAmt,
    maxMktAmt: '1000000',
    groupId: spec.groupId,
    instCategory: spec.instCategory,
    ruleType: 'normal',
    expTime: '',
    state: 'live',
  };
}

export interface FakeOkxKoruServer {
  server: Server;
  port: number;
  baseUrl: string;
  close(): Promise<void>;
}

export class FakeOkxKoru {
  clock: number;
  serverClockSkewMs = 0;
  /** 若 > 0，前 N 次签名请求强制返回 50102（模拟瞬时时钟偏移），客户端校时后自愈。 */
  inject50102Count = 0;

  credentials = {
    apiKey: FAKE_OKX_API_KEY,
    apiSecret: FAKE_OKX_API_SECRET,
    passphrase: FAKE_OKX_PASSPHRASE,
  };
  verifySignature = true;

  uid = FAKE_OKX_UID;
  acctLv: '1' | '2' | '3' | '4' = '2';
  posMode: 'net_mode' | 'long_short_mode' = 'net_mode';
  perm = 'read_only,trade';
  ip = '203.0.113.10';
  label = 'okx-koru-dedicated';

  availUsdt = '150000';
  equityUsd = '200000';
  leverages: Record<OkxKoruInstId, string> = {
    [OKX_EWY_INST_ID]: '5',
    [OKX_KORU_INST_ID]: '5',
  };

  instruments: Record<OkxKoruInstId, OkxFakeRow> = {
    [OKX_EWY_INST_ID]: makeInstrumentRow(OKX_EWY_INST_ID),
    [OKX_KORU_INST_ID]: makeInstrumentRow(OKX_KORU_INST_ID),
  };

  books: Record<OkxKoruInstId, LegBookState> = {
    [OKX_EWY_INST_ID]: { bid: '118.48', ask: '118.50', tickSz: '0.01', depthSize: '500', tsOffsetMs: -150 },
    [OKX_KORU_INST_ID]: { bid: '42.680', ask: '42.700', tickSz: '0.001', depthSize: '500', tsOffsetMs: -150 },
  };

  indexes: Record<string, { idxPx: string; tsOffsetMs: number }> = {
    [OKX_EWY_ULY]: { idxPx: '118.49', tsOffsetMs: -200 },
    [OKX_KORU_ULY]: { idxPx: '42.900', tsOffsetMs: -200 },
  };

  funding: Record<OkxKoruInstId, LegFundingState> = {
    [OKX_EWY_INST_ID]: { fundingRate: '0.0001', nextFundingRate: '0.0001', intervalHours: 8, nextFundingOffsetMs: 4 * 3_600_000 },
    [OKX_KORU_INST_ID]: { fundingRate: '-0.0001', nextFundingRate: '-0.0001', intervalHours: 8, nextFundingOffsetMs: 4 * 3_600_000 },
  };

  indexFaults: Record<string, IndexFaultMode> = {
    [OKX_EWY_ULY]: 'ok',
    [OKX_KORU_ULY]: 'ok',
  };

  bookFaults: Record<OkxKoruInstId, BookFaultMode> = {
    [OKX_EWY_INST_ID]: 'ok',
    [OKX_KORU_INST_ID]: 'ok',
  };

  /** Post-Only 立即拒单/撤单（cancelSource='31'）剩余次数。 */
  postOnlyRejectCount = 0;
  /** 每次 Post-Only 拒单时，将 EWY 买一/卖一沿方向漂移指定 tick 数（用于测试有界追价重挂）。 */
  bookDriftTicksOnPostOnlyReject = 0;
  /** 若设值，Post-Only 拒单直接以该 sCode 在下单响应阶段拒绝。 */
  postOnlyRejectSCode: string | null = null;
  postOnlyRejectedTotal = 0;

  /** EWY Post-Only 成交行为：full（立刻满成）、rest（挂单等待）、partial_rest（先部分成交后静候撤单）。 */
  ewyFillMode: 'full' | 'rest' | 'partial_rest' = 'full';
  /** ewyFillMode='partial_rest' 时首腿部分成交比例，默认 0.4。 */
  ewyPartialRatio = 0.4;
  /** ewyFillMode='partial_rest' 仅对前 N 笔生效（默认 Infinity）。 */
  ewyPartialCount = Number.POSITIVE_INFINITY;
  /** ewyFillMode='rest' 时，在第 N 次 queryOrder 自动成交（0 表示持续挂单直到撤单）。 */
  ewyFillAfterQueries = 0;

  /** KORU IOC 成交行为：full、partial、zero、non_ioc_live。 */
  koruIocMode: 'full' | 'partial' | 'zero' | 'non_ioc_live' = 'full';
  koruIocPartialRatio = 0.5;
  /** koruIocMode='partial' 仅对前 N 笔生效（默认 Infinity，之后恢复满成）。 */
  koruIocPartialCount = Number.POSITIVE_INFINITY;
  /** 定向单次 IOC 成交结果注入队列（按匹配顺序消费，优先于 koruIocMode，供 B-P1-3 尾单测试）。 */
  iocOutcomeQueue: IocOutcomeOverride[] = [];

  /** L234：撤单/结清后该订单在 GET /api/v5/trade/orders-pending 中短暂滞留的读次数（Infinity 表示持续滞留）。 */
  pendingLagReads = 0;
  /** 滞留行在 orders-pending 中呈现的状态（默认 'live'，可改 'partially_filled'）。 */
  pendingLagState: 'live' | 'partially_filled' = 'live';

  /** 外来非 ek1... 活动挂单。 */
  foreignPendingOrders: OkxFakeRow[] = [];
  /** 外来 7 类条件单（orders-algo-pending，含 iceberg）。 */
  foreignAlgos: OkxFakeRow[] = [];

  /** 发单故障注入队列（按匹配顺序消费）。 */
  placeOrderFaultQueue: PlaceOrderFault[] = [];
  /** 强制 GET /api/v5/trade/order 返回 51603 的 clOrdId 集合。 */
  forceNotFoundClOrdIds = new Set<string>();

  /** fills 分页测试配置。 */
  fillsPageSize = 100;
  /** 若为 true，额外写入一条同 tradeId 的重复成交记录以测试去重。 */
  duplicateFillTradeId = false;

  /** 可选直接覆盖 /api/v5/account/positions 返回行（用于异常形态或外来仓位注入）。 */
  positionsOverride: OkxFakeRow[] | null = null;
  /** B-P0-2 / L091 辅助开关：前 N 次 GET /api/v5/account/positions 返回滞后空仓 []。 */
  positionsEmptyReads = 0;
  /** B-P0-2 / L091 辅助开关：在 GET /api/v5/trade/order 首次查到订单前，GET /api/v5/account/positions 持续返回滞后空仓 []。 */
  positionsLagUntilOrderQuery = false;

  /** 内部状态（精确十进制持仓与全量订单/成交账本）。 */
  private netPos = new Map<OkxKoruInstId, { qty: string; avgPx: string }>();
  private hedgePos = new Map<string, { qty: string; avgPx: string }>(); // `${instId}:${long|short}`
  orders = new Map<string, InternalOrder>(); // key: clOrdId
  fills: OkxFakeRow[] = [];
  private lingeringPending: LingeringPending[] = [];
  private nextOrdId = 900_000_000_000_000_001n;
  private nextBillId = 800_000_000_000_000_001n;
  private nextTradeId = 700_000_000_001n;

  calls: FakeOkxCall[] = [];
  private scripts = new Map<string, FakeOkxScriptHandler[]>();

  constructor(nowMs = Date.UTC(2026, 11, 22, 16, 0, 0)) {
    this.clock = nowMs;
  }

  script(route: string, handler: FakeOkxScriptHandler): void {
    const queue = this.scripts.get(route) ?? [];
    queue.push(handler);
    this.scripts.set(route, queue);
  }

  count(route: string): number {
    return this.calls.filter(c => `${c.method} ${c.path}` === route).length;
  }

  callsFor(route: string): FakeOkxCall[] {
    return this.calls.filter(c => `${c.method} ${c.path}` === route);
  }

  setPosition(instId: OkxKoruInstId, side: 'long' | 'short', qty: string, avgPx?: string): void {
    const px = avgPx ?? (instId === OKX_EWY_INST_ID ? this.books[OKX_EWY_INST_ID].bid : this.books[OKX_KORU_INST_ID].bid);
    if (this.posMode === 'net_mode') {
      const signed = side === 'long' ? qty : isZero(qty) ? '0' : sub('0', qty);
      if (isZero(signed)) this.netPos.delete(instId);
      else this.netPos.set(instId, { qty: signed, avgPx: px });
    } else {
      const key = `${instId}:${side}`;
      if (isZero(qty)) this.hedgePos.delete(key);
      else this.hedgePos.set(key, { qty, avgPx: px });
    }
  }

  getPositionQty(instId: OkxKoruInstId, side: 'long' | 'short'): string {
    if (this.posMode === 'net_mode') {
      const entry = this.netPos.get(instId);
      if (!entry) return '0';
      const c = cmp(entry.qty, '0');
      if (side === 'long') return c > 0 ? entry.qty : '0';
      return c < 0 ? sub('0', entry.qty) : '0';
    }
    return this.hedgePos.get(`${instId}:${side}`)?.qty ?? '0';
  }

  addForeignOrder(instId: OkxKoruInstId, clOrdId = 'manualForeignOrd1', side: 'buy' | 'sell' = 'buy', sz = '10'): void {
    const ordId = String(this.nextOrdId++);
    this.foreignPendingOrders.push({
      instType: 'SWAP',
      instId,
      ordId,
      clOrdId,
      side,
      posSide: this.posMode === 'net_mode' ? 'net' : side === 'buy' ? 'long' : 'short',
      ordType: 'limit',
      tdMode: 'cross',
      px: instId === OKX_EWY_INST_ID ? this.books[OKX_EWY_INST_ID].bid : this.books[OKX_KORU_INST_ID].bid,
      sz,
      accFillSz: '0',
      reduceOnly: 'false',
      state: 'live',
      cTime: String(this.clock),
      uTime: String(this.clock),
    });
  }

  addForeignAlgo(instId: OkxKoruInstId, ordType: OkxAlgoOrdType, algoId?: string): void {
    this.foreignAlgos.push({
      instType: 'SWAP',
      instId,
      algoId: algoId ?? String(this.nextOrdId++),
      ordType,
      side: 'sell',
      posSide: this.posMode === 'net_mode' ? 'net' : 'long',
      tdMode: 'cross',
      sz: '5',
      state: 'live',
      cTime: String(this.clock),
      uTime: String(this.clock),
    });
  }

  private applyPositionFill(instId: OkxKoruInstId, side: 'buy' | 'sell', posSide: string, fillSz: string, fillPx: string): void {
    if (isZero(fillSz)) return;
    if (this.posMode === 'net_mode' || posSide === 'net') {
      const prev = this.netPos.get(instId);
      const delta = side === 'buy' ? fillSz : sub('0', fillSz);
      const next = prev ? add(prev.qty, delta) : delta;
      if (isZero(next)) this.netPos.delete(instId);
      else this.netPos.set(instId, { qty: next, avgPx: fillPx });
    } else {
      const pSide = posSide === 'short' ? 'short' : 'long';
      const key = `${instId}:${pSide}`;
      const prev = this.hedgePos.get(key);
      const increasing = (pSide === 'long' && side === 'buy') || (pSide === 'short' && side === 'sell');
      const cur = prev?.qty ?? '0';
      const next = increasing ? add(cur, fillSz) : sub(cur, fillSz);
      if (cmp(next, '0') <= 0) this.hedgePos.delete(key);
      else this.hedgePos.set(key, { qty: next, avgPx: fillPx });
    }
  }

  private recordFill(order: OkxFakeRow, fillSz: string, fillPx: string, feeRateBp: number): void {
    if (isZero(fillSz)) return;
    const tradeId = String(this.nextTradeId++);
    const billId = String(this.nextBillId++);
    const notional = Number(fillSz) * Number(fillPx);
    const fee = (-(notional * feeRateBp) / 10_000).toFixed(6);
    const fillRow: OkxFakeRow = {
      instType: 'SWAP',
      instId: order.instId,
      tradeId,
      ordId: order.ordId,
      clOrdId: order.clOrdId,
      billId,
      fillPx,
      fillSz,
      side: order.side,
      posSide: order.posSide,
      execType: order.ordType === 'post_only' ? 'M' : 'T',
      feeCcy: 'USDT',
      fee,
      ts: String(this.clock),
    };
    this.fills.push(fillRow);
    if (this.duplicateFillTradeId) {
      // 同一 tradeId 以新 billId 再次出现，用于测试 readOrderFills 去重
      this.fills.push({ ...fillRow, billId: String(this.nextBillId++) });
    }
  }

  private buildBookLevels(instId: OkxKoruInstId): { asks: string[][]; bids: string[][] } {
    const b = this.books[instId];
    const asks: string[][] = [];
    const bids: string[][] = [];
    for (let i = 0; i < 20; i++) {
      const step = mul(b.tickSz, String(i));
      const askPx = add(b.ask, step);
      const bidPx = sub(b.bid, step);
      asks.push([askPx, b.depthSize, '0', '3']);
      if (cmp(bidPx, '0') > 0) {
        bids.push([bidPx, b.depthSize, '0', '3']);
      }
    }
    return { asks, bids };
  }

  private driftBook(instId: OkxKoruInstId, side: 'buy' | 'sell', ticks: number): void {
    if (ticks <= 0) return;
    const b = this.books[instId];
    const delta = mul(b.tickSz, String(ticks));
    if (side === 'buy') {
      b.bid = add(b.bid, delta);
      b.ask = add(b.ask, delta);
    } else {
      b.bid = sub(b.bid, delta);
      b.ask = sub(b.ask, delta);
    }
  }

  private checkAuth(headers: Headers, method: string, requestPath: string, bodyText: string): Response | null {
    if (!this.verifySignature) return null;
    const key = headers.get('OK-ACCESS-KEY');
    const sign = headers.get('OK-ACCESS-SIGN');
    const ts = headers.get('OK-ACCESS-TIMESTAMP');
    const pass = headers.get('OK-ACCESS-PASSPHRASE');
    if (!key) return failEnvelope('50103', 'Missing OK-ACCESS-KEY', 401);
    if (!pass) return failEnvelope('50104', 'Missing OK-ACCESS-PASSPHRASE', 401);
    if (!sign) return failEnvelope('50106', 'Missing OK-ACCESS-SIGN', 401);
    if (!ts) return failEnvelope('50107', 'Missing OK-ACCESS-TIMESTAMP', 401);
    if (key !== this.credentials.apiKey) return failEnvelope('50111', 'Invalid OK-ACCESS-KEY', 401);
    if (pass !== this.credentials.passphrase) return failEnvelope('50105', 'Invalid OK-ACCESS-PASSPHRASE', 401);
    const expectedSign = createHmac('sha256', this.credentials.apiSecret)
      .update(ts + method + requestPath + bodyText)
      .digest('base64');
    if (sign !== expectedSign) return failEnvelope('50113', 'Invalid sign', 401);
    if (this.inject50102Count > 0) {
      this.inject50102Count -= 1;
      return failEnvelope('50102', 'Timestamp request expired', 401);
    }
    const parsedTs = Date.parse(ts);
    if (!Number.isFinite(parsedTs) || Math.abs(parsedTs - (this.clock + this.serverClockSkewMs)) > 30_000) {
      return failEnvelope('50102', 'Timestamp request expired', 401);
    }
    if (method === 'POST') {
      const expTime = headers.get('expTime');
      if (expTime && /^\d{13}$/.test(expTime) && this.clock + this.serverClockSkewMs > Number(expTime)) {
        return failOrderRow('59999', 'Request expired');
      }
    }
    return null;
  }

  private createOrderInternal(
    body: OkxFakeRow,
    override?: { fillMode?: 'filled' | 'partial' | 'live' | 'canceled'; partialRatio?: number },
  ): Response {
    const instId = String(body.instId) as OkxKoruInstId;
    const clOrdId = String(body.clOrdId ?? '');
    if (!clOrdId) return failOrderRow('51000', 'Missing clOrdId');
    if (this.orders.has(clOrdId)) return failOrderRow('51016', 'Duplicated clOrdId', clOrdId);

    const side = body.side === 'sell' ? 'sell' : 'buy';
    const ordType = body.ordType === 'ioc' ? 'ioc' : 'post_only';
    const posSide = typeof body.posSide === 'string' && body.posSide ? body.posSide : (this.posMode === 'net_mode' ? 'net' : 'long');
    const sz = String(body.sz ?? '0');
    const px = String(body.px ?? '0');
    const reduceOnly = body.reduceOnly === true || body.reduceOnly === 'true';

    // 校验模式一致性（真实 OKX 校验）
    if (this.posMode === 'net_mode' && posSide !== 'net') {
      return failOrderRow('51000', 'Parameter posSide error in net_mode', clOrdId);
    }
    if (this.posMode === 'long_short_mode' && posSide === 'net') {
      return failOrderRow('51000', 'Parameter posSide error in long_short_mode', clOrdId);
    }

    const spec = OKX_KORU_VERIFIED_SPECS[instId];
    const lotSz = spec?.lotSz ?? '0.01';
    const ordId = String(this.nextOrdId++);

    let state = 'filled';
    let accFillSz = sz;
    let cancelSource = '';
    let fillAfterQueries = 0;

    if (override?.fillMode) {
      if (override.fillMode === 'filled') {
        state = 'filled';
        accFillSz = sz;
      } else if (override.fillMode === 'partial') {
        const ratio = override.partialRatio ?? 0.5;
        accFillSz = floorToStep((Number(sz) * ratio).toFixed(6), lotSz);
        if (isZero(accFillSz)) accFillSz = lotSz;
        state = ordType === 'ioc' ? 'canceled' : 'partially_filled';
        cancelSource = ordType === 'ioc' ? '14' : '';
      } else if (override.fillMode === 'live') {
        state = 'live';
        accFillSz = '0';
      } else {
        state = 'canceled';
        accFillSz = '0';
        cancelSource = '1';
      }
    } else if (ordType === 'post_only') {
      if (this.postOnlyRejectCount > 0) {
        this.postOnlyRejectCount -= 1;
        this.postOnlyRejectedTotal += 1;
        if (this.bookDriftTicksOnPostOnlyReject > 0) {
          this.driftBook(instId, side, this.bookDriftTicksOnPostOnlyReject);
        }
        if (this.postOnlyRejectSCode) {
          return failOrderRow(this.postOnlyRejectSCode, 'Post only order rejected', clOrdId);
        }
        state = 'canceled';
        accFillSz = '0';
        cancelSource = '31';
      } else if (this.ewyFillMode === 'rest') {
        state = 'live';
        accFillSz = '0';
        fillAfterQueries = this.ewyFillAfterQueries;
      } else if (this.ewyFillMode === 'partial_rest' && this.ewyPartialCount > 0) {
        this.ewyPartialCount -= 1;
        accFillSz = floorToStep((Number(sz) * this.ewyPartialRatio).toFixed(6), lotSz);
        if (isZero(accFillSz) || cmp(accFillSz, sz) >= 0) {
          accFillSz = cmp(sz, lotSz) > 0 ? sub(sz, lotSz) : sz;
        }
        state = cmp(accFillSz, sz) >= 0 ? 'filled' : 'partially_filled';
      } else {
        state = 'filled';
        accFillSz = sz;
      }
    } else {
      // IOC order (KORU hedge / repair / rebalance IOC)
      const queuedIoc = this.matchIocOutcome(instId, side);
      if (queuedIoc) {
        if (queuedIoc.mode === 'non_ioc_live') {
          state = 'live';
          accFillSz = '0';
        } else if (queuedIoc.mode === 'zero') {
          state = 'canceled';
          accFillSz = '0';
          cancelSource = '14';
        } else if (queuedIoc.mode === 'partial') {
          const ratio = queuedIoc.partialRatio ?? this.koruIocPartialRatio;
          accFillSz = floorToStep((Number(sz) * ratio).toFixed(6), lotSz);
          if (isZero(accFillSz) && cmp(sz, lotSz) >= 0) accFillSz = lotSz;
          state = cmp(accFillSz, sz) >= 0 ? 'filled' : 'canceled';
          cancelSource = state === 'canceled' ? '14' : '';
        } else {
          state = 'filled';
          accFillSz = sz;
        }
      } else if (this.koruIocMode === 'non_ioc_live') {
        state = 'live';
        accFillSz = '0';
      } else if (this.koruIocMode === 'zero') {
        state = 'canceled';
        accFillSz = '0';
        cancelSource = '14';
      } else if (this.koruIocMode === 'partial' && this.koruIocPartialCount > 0) {
        this.koruIocPartialCount -= 1;
        accFillSz = floorToStep((Number(sz) * this.koruIocPartialRatio).toFixed(6), lotSz);
        if (isZero(accFillSz) && cmp(sz, lotSz) >= 0) accFillSz = lotSz;
        state = cmp(accFillSz, sz) >= 0 ? 'filled' : 'canceled';
        cancelSource = state === 'canceled' ? '14' : '';
      } else {
        state = 'filled';
        accFillSz = sz;
      }
    }

    const execPx = ordType === 'ioc'
      ? (side === 'sell' ? this.books[instId]?.bid ?? px : this.books[instId]?.ask ?? px)
      : px;

    const row: OkxFakeRow = {
      instType: 'SWAP',
      instId,
      ordId,
      clOrdId,
      tag: '',
      px,
      sz,
      ordType,
      side,
      posSide,
      tdMode: String(body.tdMode ?? 'cross'),
      accFillSz,
      fillPx: isZero(accFillSz) ? '' : execPx,
      avgPx: isZero(accFillSz) ? '' : execPx,
      fee: isZero(accFillSz)
        ? '0'
        : (-(Number(accFillSz) * Number(execPx) * (ordType === 'post_only' ? 2 : 5)) / 10_000).toFixed(6),
      feeCcy: 'USDT',
      state,
      reduceOnly: String(reduceOnly),
      cancelSource,
      cTime: String(this.clock),
      uTime: String(this.clock),
    };

    this.orders.set(clOrdId, { row, queryCount: 0, ...(fillAfterQueries > 0 ? { fillAfterQueries } : {}) });
    if (!isZero(accFillSz)) {
      this.applyPositionFill(instId, side, posSide, accFillSz, execPx);
      this.recordFill(row, accFillSz, execPx, ordType === 'post_only' ? 2 : 5);
    }

    return okResponse([{ clOrdId, ordId, tag: '', ts: String(this.clock), sCode: '0', sMsg: 'Order placed' }]);
  }

  private findOrder(instId: string | null, ordId: string | null, clOrdId: string | null): InternalOrder | undefined {
    let found: InternalOrder | undefined;
    if (ordId) {
      for (const entry of this.orders.values()) {
        if (entry.row.ordId === ordId) {
          found = entry;
          break;
        }
      }
    } else if (clOrdId) {
      found = this.orders.get(clOrdId);
    }
    if (!found) return undefined;
    if (instId && found.row.instId !== instId) return undefined;
    return found;
  }

  private matchFault(body: OkxFakeRow): PlaceOrderFault | null {
    const idx = this.placeOrderFaultQueue.findIndex(f =>
      (!f.instId || f.instId === body.instId) && (!f.ordType || f.ordType === body.ordType),
    );
    if (idx < 0) return null;
    return this.placeOrderFaultQueue.splice(idx, 1)[0]!;
  }

  private matchIocOutcome(instId: OkxKoruInstId, side: 'buy' | 'sell'): IocOutcomeOverride | null {
    const idx = this.iocOutcomeQueue.findIndex(item =>
      (!item.instId || item.instId === instId) && (!item.side || item.side === side),
    );
    if (idx < 0) return null;
    return this.iocOutcomeQueue.splice(idx, 1)[0]!;
  }

  fetch: FetchLike = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const headerRecord: Record<string, string> = {};
    headers.forEach((v, k) => { headerRecord[k] = v; });
    const bodyText = typeof init.body === 'string' ? init.body : '';
    let parsedBody: OkxFakeRow | null = null;
    if (bodyText) {
      try { parsedBody = JSON.parse(bodyText) as OkxFakeRow; } catch { parsedBody = null; }
    }
    const call: FakeOkxCall = {
      method,
      path: parsed.pathname,
      params: parsed.searchParams,
      body: parsedBody,
      headers: headerRecord,
      at: this.clock,
    };
    this.calls.push(call);
    const route = `${method} ${parsed.pathname}`;

    const scriptQueue = this.scripts.get(route);
    if (scriptQueue && scriptQueue.length > 0) {
      const handler = scriptQueue.shift()!;
      const scripted = await handler(call);
      if (scripted) return scripted;
    }

    const p = parsed.searchParams;

    // 公开端点
    if (parsed.pathname.startsWith('/api/v5/public/') || parsed.pathname.startsWith('/api/v5/market/')) {
      if (parsed.pathname === '/api/v5/public/time') {
        return okResponse([{ ts: String(this.clock + this.serverClockSkewMs) }]);
      }
      if (parsed.pathname === '/api/v5/public/instruments') {
        const instId = p.get('instId') as OkxKoruInstId | null;
        if (instId) {
          const row = this.instruments[instId];
          return okResponse(row ? [row] : []);
        }
        return okResponse(Object.values(this.instruments));
      }
      if (parsed.pathname === '/api/v5/market/books') {
        const instId = p.get('instId') as OkxKoruInstId;
        const fault = this.bookFaults[instId] ?? 'ok';
        if (fault === 'http_500') return failEnvelope('50000', 'Internal error', 502);
        if (fault === 'empty') return okResponse([{ asks: [], bids: [], ts: String(this.clock) }]);
        const levels = this.buildBookLevels(instId);
        if (fault === 'crossed') {
          levels.bids[0] = [add(this.books[instId].ask, '0.10'), '100', '0', '1'];
        }
        const tsOffset = typeof fault === 'object' ? -fault.staleByMs : (this.books[instId]?.tsOffsetMs ?? -150);
        return okResponse([{ ...levels, ts: String(this.clock + tsOffset) }]);
      }
      if (parsed.pathname === '/api/v5/market/index-tickers') {
        const instId = p.get('instId') ?? '';
        const fault = this.indexFaults[instId] ?? 'ok';
        if (fault === 'http_500') return failEnvelope('50000', 'Index error', 502);
        if (fault === 'empty') return okResponse([]);
        if (fault === 'missing') return okResponse([{ instId, idxPx: '', ts: String(this.clock) }]);
        const base = this.indexes[instId];
        if (!base) return okResponse([]);
        let idxPx = base.idxPx;
        let tsOffset = base.tsOffsetMs;
        if (typeof fault === 'object') {
          if ('staleByMs' in fault) tsOffset = -fault.staleByMs;
          else {
            idxPx = fault.idxPx;
            if (fault.tsOffsetMs !== undefined) tsOffset = fault.tsOffsetMs;
          }
        }
        return okResponse([{
          instId,
          idxPx,
          high24h: idxPx,
          low24h: idxPx,
          open24h: idxPx,
          sodUtc0: idxPx,
          sodUtc8: idxPx,
          ts: String(this.clock + tsOffset),
        }]);
      }
      if (parsed.pathname === '/api/v5/public/funding-rate') {
        const instId = p.get('instId') as OkxKoruInstId;
        const f = this.funding[instId];
        if (!f) return okResponse([]);
        const fundingTime = this.clock + f.nextFundingOffsetMs;
        const nextFundingTime = fundingTime + f.intervalHours * 3_600_000;
        return okResponse([{
          instType: 'SWAP',
          instId,
          fundingRate: f.fundingRate,
          nextFundingRate: f.nextFundingRate,
          fundingTime: String(fundingTime),
          nextFundingTime: String(nextFundingTime),
          method: 'current_period',
          ts: String(this.clock),
        }]);
      }
      return failEnvelope('50000', `unknown public route ${route}`, 404);
    }

    // 私有端点签名核验
    const authFail = this.checkAuth(headers, method, `${parsed.pathname}${parsed.search}`, bodyText);
    if (authFail) return authFail;

    switch (route) {
      case 'GET /api/v5/account/config':
        return okResponse([{
          uid: this.uid,
          mainUid: this.uid,
          acctLv: this.acctLv,
          posMode: this.posMode,
          perm: this.perm,
          ip: this.ip,
          label: this.label,
          level: 'Lv1',
        }]);

      case 'GET /api/v5/account/balance':
        return okResponse([{
          totalEq: this.equityUsd,
          imr: '1000',
          mmr: '100',
          uTime: String(this.clock),
          details: [{
            ccy: 'USDT',
            eq: this.equityUsd,
            cashBal: this.equityUsd,
            availEq: this.availUsdt,
            availBal: this.availUsdt,
            upl: '0',
          }],
        }]);

      case 'GET /api/v5/account/leverage-info': {
        const instIds = (p.get('instId') ?? `${OKX_EWY_INST_ID},${OKX_KORU_INST_ID}`).split(',').filter(Boolean) as OkxKoruInstId[];
        const mgnMode = p.get('mgnMode') ?? 'cross';
        const rows: OkxFakeRow[] = [];
        for (const id of instIds) {
          const lever = this.leverages[id] ?? '5';
          if (this.posMode === 'net_mode') {
            rows.push({ instId: id, mgnMode, posSide: 'net', lever });
          } else {
            rows.push({ instId: id, mgnMode, posSide: 'long', lever });
            rows.push({ instId: id, mgnMode, posSide: 'short', lever });
          }
        }
        return okResponse(rows);
      }

      case 'GET /api/v5/account/positions': {
        const filterInst = p.get('instId');
        if (this.positionsEmptyReads > 0) {
          this.positionsEmptyReads -= 1;
          return okResponse([]);
        }
        if (this.positionsLagUntilOrderQuery) {
          return okResponse([]);
        }
        if (this.positionsOverride !== null) {
          return okResponse(
            filterInst
              ? this.positionsOverride.filter(r => r.instId === filterInst)
              : this.positionsOverride,
          );
        }
        const rows: OkxFakeRow[] = [];
        if (this.posMode === 'net_mode') {
          for (const [instId, entry] of this.netPos.entries()) {
            if (filterInst && instId !== filterInst) continue;
            if (isZero(entry.qty)) continue;
            rows.push({
              instType: 'SWAP',
              instId,
              mgnMode: 'cross',
              posSide: 'net',
              pos: entry.qty,
              avgPx: entry.avgPx,
              markPx: entry.avgPx,
              upl: '0',
              lever: this.leverages[instId] ?? '5',
              ccy: 'USDT',
              uTime: String(this.clock),
            });
          }
        } else {
          for (const [key, entry] of this.hedgePos.entries()) {
            const [instId, side] = key.split(':') as [OkxKoruInstId, 'long' | 'short'];
            if (filterInst && instId !== filterInst) continue;
            if (isZero(entry.qty)) continue;
            rows.push({
              instType: 'SWAP',
              instId,
              mgnMode: 'cross',
              posSide: side,
              pos: entry.qty,
              avgPx: entry.avgPx,
              markPx: entry.avgPx,
              upl: '0',
              lever: this.leverages[instId] ?? '5',
              ccy: 'USDT',
              uTime: String(this.clock),
            });
          }
        }
        return okResponse(rows);
      }

      case 'GET /api/v5/trade/orders-pending': {
        const filterInst = p.get('instId');
        const rows: OkxFakeRow[] = [];
        const seenOrdIds = new Set<string>();

        for (const entry of this.orders.values()) {
          const st = String(entry.row.state);
          if (st !== 'live' && st !== 'partially_filled') continue;
          if (filterInst && entry.row.instId !== filterInst) continue;
          rows.push({ ...entry.row });
          seenOrdIds.add(String(entry.row.ordId));
        }
        // L234：撤单/结清后的滞留本单
        const nextLingering: LingeringPending[] = [];
        for (const item of this.lingeringPending) {
          if (item.remainingReads <= 0) continue;
          if (!filterInst || item.row.instId === filterInst) {
            if (!seenOrdIds.has(String(item.row.ordId))) {
              rows.push({ ...item.row });
              seenOrdIds.add(String(item.row.ordId));
            }
            item.remainingReads = Number.isFinite(item.remainingReads) ? item.remainingReads - 1 : item.remainingReads;
          }
          if (item.remainingReads > 0) nextLingering.push(item);
        }
        this.lingeringPending = nextLingering;

        // 外来活动挂单
        for (const foreign of this.foreignPendingOrders) {
          if (filterInst && foreign.instId !== filterInst) continue;
          if (!seenOrdIds.has(String(foreign.ordId))) {
            rows.push({ ...foreign });
            seenOrdIds.add(String(foreign.ordId));
          }
        }
        return okResponse(rows);
      }

      case 'GET /api/v5/trade/orders-algo-pending': {
        const filterInst = p.get('instId');
        const ordTypeParam = p.get('ordType') ?? '';
        const allowedTypes = new Set(ordTypeParam.split(',').map(s => s.trim()).filter(Boolean));
        const after = p.get('after');
        const limit = Math.max(1, Number(p.get('limit') ?? 100));
        const rows = this.foreignAlgos
          .filter(row => (!filterInst || row.instId === filterInst))
          .filter(row => allowedTypes.size === 0 || allowedTypes.has(String(row.ordType)))
          .filter(row => !after || BigInt(String(row.algoId)) < BigInt(after))
          .sort((a, b) => {
            const ba = BigInt(String(a.algoId));
            const bb = BigInt(String(b.algoId));
            return bb > ba ? 1 : bb < ba ? -1 : 0;
          });
        return okResponse(rows.slice(0, limit));
      }

      case 'GET /api/v5/trade/order': {
        const instId = p.get('instId');
        const ordId = p.get('ordId');
        const clOrdId = p.get('clOrdId');
        if (clOrdId && this.forceNotFoundClOrdIds.has(clOrdId)) {
          return failEnvelope('51603', 'Order does not exist');
        }
        const found = this.findOrder(instId, ordId, clOrdId);
        if (!found) return failEnvelope('51603', 'Order does not exist');
        if (this.positionsLagUntilOrderQuery) {
          this.positionsLagUntilOrderQuery = false;
        }
        found.queryCount += 1;
        if (
          found.fillAfterQueries
          && found.row.state === 'live'
          && found.queryCount >= found.fillAfterQueries
        ) {
          const sz = String(found.row.sz);
          const px = String(found.row.px);
          found.row.state = 'filled';
          found.row.accFillSz = sz;
          found.row.fillPx = px;
          found.row.avgPx = px;
          found.row.uTime = String(this.clock);
          this.applyPositionFill(
            found.row.instId as OkxKoruInstId,
            found.row.side as 'buy' | 'sell',
            String(found.row.posSide),
            sz,
            px,
          );
          this.recordFill(found.row, sz, px, found.row.ordType === 'post_only' ? 2 : 5);
        }
        return okResponse([{ ...found.row }]);
      }

      case 'POST /api/v5/trade/order': {
        const body = parsedBody ?? {};
        const fault = this.matchFault(body);
        if (fault) {
          if (fault.createRemote) {
            this.createOrderInternal(body, {
              fillMode: fault.remoteFillMode ?? 'filled',
              ...(fault.remotePartialRatio !== undefined ? { partialRatio: fault.remotePartialRatio } : {}),
            });
          }
          if (fault.kind === 'http_502') return failEnvelope('50000', 'Bad Gateway', 502);
          if (fault.kind === 'network_error') throw new TypeError('socket hang up');
          if (fault.kind === 'timeout') throw new DOMException('request timeout', 'AbortError');
          if (fault.kind === 'empty_ack') return okResponse([]);
          if (fault.kind === 'reject') {
            return failOrderRow(fault.sCode ?? '51008', fault.sMsg ?? 'Insufficient balance', String(body.clOrdId ?? ''));
          }
        }
        return this.createOrderInternal(body);
      }

      case 'POST /api/v5/trade/cancel-order': {
        const body = parsedBody ?? {};
        const found = this.findOrder(
          typeof body.instId === 'string' ? body.instId : null,
          typeof body.ordId === 'string' ? body.ordId : null,
          typeof body.clOrdId === 'string' ? body.clOrdId : null,
        );
        if (!found) return failOrderRow('51603', 'Order does not exist', String(body.clOrdId ?? ''));
        const st = String(found.row.state);
        if (st !== 'live' && st !== 'partially_filled') {
          return failOrderRow('51400', 'Order cancellation failed as the order has been filled or canceled', String(found.row.clOrdId));
        }
        found.row.state = 'canceled';
        found.row.cancelSource = '1';
        found.row.uTime = String(this.clock);
        if (this.pendingLagReads > 0) {
          this.lingeringPending.push({
            row: { ...found.row, state: this.pendingLagState },
            remainingReads: this.pendingLagReads,
          });
        }
        return okResponse([{
          clOrdId: found.row.clOrdId,
          ordId: found.row.ordId,
          sCode: '0',
          sMsg: '',
        }]);
      }

      case 'GET /api/v5/trade/fills': {
        const instId = p.get('instId');
        const ordId = p.get('ordId');
        const after = p.get('after');
        const reqLimit = Math.max(1, Number(p.get('limit') ?? 100));
        const limit = Math.min(reqLimit, this.fillsPageSize);
        const filtered = this.fills
          .filter(f => (!instId || f.instId === instId))
          .filter(f => (!ordId || f.ordId === ordId))
          .filter(f => (!after || BigInt(String(f.billId)) < BigInt(after)))
          .sort((a, b) => {
            const ba = BigInt(String(a.billId));
            const bb = BigInt(String(b.billId));
            return bb > ba ? 1 : bb < ba ? -1 : 0;
          });
        return okResponse(filtered.slice(0, limit));
      }

      default:
        return failEnvelope('50000', `unknown private route ${route}`, 404);
    }
  };

  async startServer(): Promise<FakeOkxKoruServer> {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        const bodyText = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers[k] = v;
          else if (Array.isArray(v)) headers[k] = v.join(', ');
        }
        const url = `http://127.0.0.1${req.url ?? '/'}`;
        const reply = await this.fetch(url, {
          method: req.method ?? 'GET',
          headers,
          ...(bodyText !== undefined && (req.method === 'POST' || req.method === 'PUT') ? { body: bodyText } : {}),
        });
        const text = await reply.text();
        res.writeHead(reply.status, {
          'content-type': reply.headers.get('content-type') ?? 'application/json',
        });
        res.end(text);
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: '50000', msg: err instanceof Error ? err.message : 'fake error', data: [] }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return {
      server,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      async close() {
        await new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      },
    };
  }
}
