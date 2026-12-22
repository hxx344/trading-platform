// 完整离线 OKX v5 多账户替身与并发/SMP 探针（供 OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利单测、多账户池、故障注入与浏览器验收共用）。
// - 同时提供 `fetch`（FetchLike，零网络直连）与 `startServer()`（本地 127.0.0.1 HTTP 服务）。
// - 100% 兼容一期单账户用法（默认账户属性/方法签名不变），按请求头 `OK-ACCESS-KEY` 路由多账户隔离账本与独立故障注入。
// - 严格对齐已实查 OKX 合约基准参数（OKX_KORU_VERIFIED_SPECS），实时记录全局单令牌并发与同主号反向活单（防 SMP）探针。
// - 严禁发起任何真实网络请求，遵循 L206 中止信号规范。
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { add, cmp, floorToStep, isZero, mul, sub } from '../../src/decimal.ts';
import type { FetchLike } from '../../src/live/http.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_CL_ORD_ID_RE,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruInstId,
  type OkxKoruOrderRole,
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

export interface FakeOkxAccountCredentials {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}

export interface FakeOkxCall {
  method: string;
  path: string;
  params: URLSearchParams;
  body: OkxFakeRow | null;
  headers: Record<string, string>;
  at: number;
  uid?: string;
  apiKey?: string;
}

export type FakeOkxScriptHandler = (
  call: FakeOkxCall,
) => Response | null | undefined | Promise<Response | null | undefined>;

export type FakeOkxAccountHookResult = Response | null | undefined | Promise<Response | null | undefined>;

export type FakeOkxAccountHook = (
  call: FakeOkxCall,
  account: FakeOkxAccount,
) => FakeOkxAccountHookResult;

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

export type FakeKoruIocFault =
  | false
  | true
  | number
  | 'reject'
  | 'zero'
  | 'partial'
  | 'non_ioc_live'
  | 'timeout'
  | 'http_502';

export type FakeUncertainFault =
  | false
  | true
  | 'timeout'
  | 'http_502'
  | 'network_error'
  | 'empty_ack'
  | PlaceOrderFault;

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

export interface FakeOkxAccountSpec {
  uid: string;
  /** 所属主账户 UID（多个子账户共享同一 mainUid 模拟同主号多子户）；省略默认等于 uid，显式传 null 模拟缺失 mainUid。 */
  mainUid?: string | null;
  apiKey: string;
  apiSecret?: string;
  passphrase?: string;
  /** 默认 'read_only,trade'；设为 'read_only' 可测试只读 Key 拒接（400 read_only_key_rejected）。 */
  perm?: string;
  ip?: string;
  acctLv?: '1' | '2' | '3' | '4';
  posMode?: 'net_mode' | 'long_short_mode';
  label?: string;
  ewyLeverage?: string;
  koruLeverage?: string;
  equityUsd?: string;
  availUsdt?: string;
  /** 显式覆写账户级 imr/mmr/mgnRatio；省略或 null 时按持仓与指数价自动估算（EWY IMR 2.5%/MMR 1.0%，KORU IMR 5.0%/MMR 1.25%）。 */
  imr?: string | null;
  mmr?: string | null;
  mgnRatio?: string | null;
  /** 初始 EWY 多头持仓与可选均价。 */
  ewyLong?: string;
  ewyAvgPx?: string;
  /** 初始 KORU 空头持仓与可选均价。 */
  koruShort?: string;
  koruAvgPx?: string;
  /** 初始外来活动挂单与条件单。 */
  foreignPendingOrders?: OkxFakeRow[];
  algoOrders?: OkxFakeRow[];
  /** 每号独立端点钩子（优先于默认路由响应，返回 Response 接管，返回 null/undefined 走默认逻辑）。 */
  onPlaceOrder?: FakeOkxAccountHook | null;
  onCancelOrder?: FakeOkxAccountHook | null;
  onQueryOrder?: FakeOkxAccountHook | null;
  onFills?: FakeOkxAccountHook | null;
  onBalance?: FakeOkxAccountHook | null;
  /** 每号独立便捷故障注入开关。 */
  failNextKoruIoc?: FakeKoruIocFault;
  forceUncertainOnce?: FakeUncertainFault;
  forceMarginRatio?: string | null;
  keepStaleOpenOrderOnce?: boolean | number;
}

export interface FakeOkxKoruOptions {
  nowMs?: number;
  defaultAccount?: Partial<FakeOkxAccountSpec>;
  extraAccounts?: FakeOkxAccountSpec[];
}

export type FakeOkxTimelineEventKind = 'place' | 'fill' | 'cancel' | 'settle';

export interface FakeOkxTimelineEvent {
  seq: number;
  ts: number;
  uid: string;
  mainUid: string;
  instId: string;
  side: 'buy' | 'sell';
  ordType: string;
  reduceOnly: boolean;
  clOrdId: string;
  event: FakeOkxTimelineEventKind;
}

export interface FakeOkxConcurrentOverlapEvent {
  ts: number;
  activeUids: string[];
  triggerUid: string;
  instId: string;
  clOrdId: string;
}

export interface FakeOkxSameMasterReverseOverlapEvent {
  ts: number;
  mainUid: string;
  instId: string;
  uidA: string;
  sideA: string;
  uidB: string;
  sideB: string;
}

export interface FakeOkxInternalOrder {
  row: OkxFakeRow;
  /** 挂单查询满指定次数后自动成交（用于测试 resting post_only 等待后成交）。 */
  fillAfterQueries?: number;
  queryCount: number;
  pendingFillRatio?: number;
}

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

interface LingeringPending {
  row: OkxFakeRow;
  remainingReads: number;
}

interface AccountHostBridge {
  readonly clock: number;
  readonly books: Record<OkxKoruInstId, LegBookState>;
  nextOrderId(): string;
  estimateAccountBalance(account: FakeOkxAccount): { imr: string; mmr: string; mgnRatio: string };
}

const EWY_IMR_RATE = '0.025';
const EWY_MMR_RATE = '0.01';
const KORU_IMR_RATE = '0.05';
const KORU_MMR_RATE = '0.0125';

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

function parseClOrdRole(clOrdId: string): OkxKoruOrderRole | null {
  const m = OKX_KORU_CL_ORD_ID_RE.exec(clOrdId);
  return m ? (m[3] as OkxKoruOrderRole) : null;
}

function formatRatioString(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1e18) return String(Math.trunc(value));
  return value.toFixed(4).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

function isOrderLiveState(state: unknown): boolean {
  return state === 'live' || state === 'partially_filled';
}

function isOrderTerminalState(state: unknown): boolean {
  return state === 'filled' || state === 'canceled' || state === 'mmp_canceled';
}

export class FakeOkxAccount {
  private readonly host: AccountHostBridge;
  private _mainUid: string | null | undefined;
  private readonly netPos = new Map<OkxKoruInstId, { qty: string; avgPx: string }>();
  private readonly hedgePos = new Map<string, { qty: string; avgPx: string }>(); // `${instId}:${long|short}`

  uid: string;
  credentials: FakeOkxAccountCredentials;
  acctLv: '1' | '2' | '3' | '4';
  posMode: 'net_mode' | 'long_short_mode';
  perm: string;
  ip: string;
  label: string;

  availUsdt: string;
  equityUsd: string;
  imr: string | null;
  mmr: string | null;
  mgnRatio: string | null;
  leverages: Record<OkxKoruInstId, string>;

  /** 若 > 0，该账户前 N 次签名请求强制返回 50102。 */
  inject50102Count = 0;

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
  foreignPendingOrders: OkxFakeRow[];
  /** 外来 7 类条件单（orders-algo-pending，含 iceberg）。 */
  algoOrders: OkxFakeRow[];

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

  /** 每号独立端点钩子。 */
  onPlaceOrder: FakeOkxAccountHook | null;
  onCancelOrder: FakeOkxAccountHook | null;
  onQueryOrder: FakeOkxAccountHook | null;
  onFills: FakeOkxAccountHook | null;
  onBalance: FakeOkxAccountHook | null;

  /** 每号独立便捷故障开关。 */
  failNextKoruIoc: FakeKoruIocFault;
  forceUncertainOnce: FakeUncertainFault;
  forceMarginRatio: string | null;
  keepStaleOpenOrderOnce: boolean | number;

  /** 该账户独立的订单与成交账本。 */
  orders = new Map<string, FakeOkxInternalOrder>(); // key: clOrdId
  fills: OkxFakeRow[] = [];
  lingeringPending: LingeringPending[] = [];
  /** 内部探针状态：该账户首腿（mo/mc）已有成交且尚未完成对应对冲（ho/hc）。 */
  inFlightHedge = false;

  constructor(host: AccountHostBridge, spec: FakeOkxAccountSpec) {
    this.host = host;
    this.uid = spec.uid;
    this._mainUid = 'mainUid' in spec ? spec.mainUid : undefined;
    this.credentials = {
      apiKey: spec.apiKey,
      apiSecret: spec.apiSecret ?? `secret-${spec.apiKey}`,
      passphrase: spec.passphrase ?? 'okx-koru-passphrase',
    };
    this.acctLv = spec.acctLv ?? '2';
    this.posMode = spec.posMode ?? 'net_mode';
    this.perm = spec.perm ?? 'read_only,trade';
    this.ip = spec.ip ?? '203.0.113.10';
    this.label = spec.label ?? `okx-acct-${spec.uid}`;
    this.availUsdt = spec.availUsdt ?? '150000';
    this.equityUsd = spec.equityUsd ?? '200000';
    this.imr = spec.imr ?? null;
    this.mmr = spec.mmr ?? null;
    this.mgnRatio = spec.mgnRatio ?? null;
    this.leverages = {
      [OKX_EWY_INST_ID]: spec.ewyLeverage ?? '40',
      [OKX_KORU_INST_ID]: spec.koruLeverage ?? '20',
    };
    this.foreignPendingOrders = spec.foreignPendingOrders ? spec.foreignPendingOrders.map(r => ({ ...r })) : [];
    this.algoOrders = spec.algoOrders ? spec.algoOrders.map(r => ({ ...r })) : [];

    this.onPlaceOrder = spec.onPlaceOrder ?? null;
    this.onCancelOrder = spec.onCancelOrder ?? null;
    this.onQueryOrder = spec.onQueryOrder ?? null;
    this.onFills = spec.onFills ?? null;
    this.onBalance = spec.onBalance ?? null;

    this.failNextKoruIoc = spec.failNextKoruIoc ?? false;
    this.forceUncertainOnce = spec.forceUncertainOnce ?? false;
    this.forceMarginRatio = spec.forceMarginRatio ?? null;
    this.keepStaleOpenOrderOnce = spec.keepStaleOpenOrderOnce ?? false;

    if (spec.ewyLong !== undefined && !isZero(spec.ewyLong)) {
      this.setPosition(OKX_EWY_INST_ID, 'long', spec.ewyLong, spec.ewyAvgPx);
    }
    if (spec.koruShort !== undefined && !isZero(spec.koruShort)) {
      this.setPosition(OKX_KORU_INST_ID, 'short', spec.koruShort, spec.koruAvgPx);
    }
  }

  get mainUid(): string | null {
    return this._mainUid === undefined ? this.uid : this._mainUid;
  }

  set mainUid(value: string | null | undefined) {
    this._mainUid = value;
  }

  /** 返回对外上报及 SMP 判定的主账号 UID（缺失时为空字符串）。 */
  get effectiveMainUid(): string {
    return this.mainUid ?? '';
  }

  get apiKey(): string {
    return this.credentials.apiKey;
  }

  set apiKey(value: string) {
    this.credentials.apiKey = value;
  }

  get apiSecret(): string {
    return this.credentials.apiSecret;
  }

  set apiSecret(value: string) {
    this.credentials.apiSecret = value;
  }

  get passphrase(): string {
    return this.credentials.passphrase;
  }

  set passphrase(value: string) {
    this.credentials.passphrase = value;
  }

  get ewyLeverage(): string {
    return this.leverages[OKX_EWY_INST_ID];
  }

  set ewyLeverage(value: string) {
    this.leverages[OKX_EWY_INST_ID] = value;
  }

  get koruLeverage(): string {
    return this.leverages[OKX_KORU_INST_ID];
  }

  set koruLeverage(value: string) {
    this.leverages[OKX_KORU_INST_ID] = value;
  }

  get foreignAlgos(): OkxFakeRow[] {
    return this.algoOrders;
  }

  set foreignAlgos(rows: OkxFakeRow[]) {
    this.algoOrders = rows;
  }

  get ewyLong(): string {
    return this.getPositionQty(OKX_EWY_INST_ID, 'long');
  }

  set ewyLong(qty: string) {
    this.setPosition(OKX_EWY_INST_ID, 'long', qty);
  }

  get koruShort(): string {
    return this.getPositionQty(OKX_KORU_INST_ID, 'short');
  }

  set koruShort(qty: string) {
    this.setPosition(OKX_KORU_INST_ID, 'short', qty);
  }

  setPosition(instId: OkxKoruInstId, side: 'long' | 'short', qty: string, avgPx?: string): void {
    const px = avgPx ?? (instId === OKX_EWY_INST_ID ? this.host.books[OKX_EWY_INST_ID].bid : this.host.books[OKX_KORU_INST_ID].bid);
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

  getPositionAbsQty(instId: OkxKoruInstId): string {
    if (this.posMode === 'net_mode') {
      const entry = this.netPos.get(instId);
      if (!entry) return '0';
      return cmp(entry.qty, '0') < 0 ? sub('0', entry.qty) : entry.qty;
    }
    const longQty = this.hedgePos.get(`${instId}:long`)?.qty ?? '0';
    const shortQty = this.hedgePos.get(`${instId}:short`)?.qty ?? '0';
    return add(longQty, shortQty);
  }

  getEstimatedBalance(): { imr: string; mmr: string; mgnRatio: string } {
    return this.host.estimateAccountBalance(this);
  }

  applyPositionFill(instId: OkxKoruInstId, side: 'buy' | 'sell', posSide: string, fillSz: string, fillPx: string): void {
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

  addForeignOrder(instId: OkxKoruInstId, clOrdId = 'manualForeignOrd1', side: 'buy' | 'sell' = 'buy', sz = '10'): void {
    const ordId = this.host.nextOrderId();
    this.foreignPendingOrders.push({
      instType: 'SWAP',
      instId,
      ordId,
      clOrdId,
      side,
      posSide: this.posMode === 'net_mode' ? 'net' : side === 'buy' ? 'long' : 'short',
      ordType: 'limit',
      tdMode: 'cross',
      px: instId === OKX_EWY_INST_ID ? this.host.books[OKX_EWY_INST_ID].bid : this.host.books[OKX_KORU_INST_ID].bid,
      sz,
      accFillSz: '0',
      reduceOnly: 'false',
      state: 'live',
      cTime: String(this.host.clock),
      uTime: String(this.host.clock),
    });
  }

  addForeignAlgo(instId: OkxKoruInstId, ordType: OkxAlgoOrdType, algoId?: string): void {
    this.algoOrders.push({
      instType: 'SWAP',
      instId,
      algoId: algoId ?? this.host.nextOrderId(),
      ordType,
      side: 'sell',
      posSide: this.posMode === 'net_mode' ? 'net' : 'long',
      tdMode: 'cross',
      sz: '5',
      state: 'live',
      cTime: String(this.host.clock),
      uTime: String(this.host.clock),
    });
  }

  findOrder(instId: string | null, ordId: string | null, clOrdId: string | null): FakeOkxInternalOrder | undefined {
    let found: FakeOkxInternalOrder | undefined;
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

  matchFault(body: OkxFakeRow): PlaceOrderFault | null {
    const idx = this.placeOrderFaultQueue.findIndex(f =>
      (!f.instId || f.instId === body.instId) && (!f.ordType || f.ordType === body.ordType),
    );
    if (idx < 0) return null;
    return this.placeOrderFaultQueue.splice(idx, 1)[0]!;
  }

  matchIocOutcome(instId: OkxKoruInstId, side: 'buy' | 'sell'): IocOutcomeOverride | null {
    const idx = this.iocOutcomeQueue.findIndex(item =>
      (!item.instId || item.instId === instId) && (!item.side || item.side === side),
    );
    if (idx < 0) return null;
    return this.iocOutcomeQueue.splice(idx, 1)[0]!;
  }

  hasLiveOrders(): boolean {
    for (const entry of this.orders.values()) {
      if (isOrderLiveState(entry.row.state)) return true;
    }
    return false;
  }

  listLiveOrders(): OkxFakeRow[] {
    const rows: OkxFakeRow[] = [];
    for (const entry of this.orders.values()) {
      if (isOrderLiveState(entry.row.state)) rows.push(entry.row);
    }
    return rows;
  }

  buildPositionRows(filterInst: string | null): OkxFakeRow[] {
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
          lever: this.leverages[instId] ?? '40',
          ccy: 'USDT',
          uTime: String(this.host.clock),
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
          lever: this.leverages[instId] ?? '40',
          ccy: 'USDT',
          uTime: String(this.host.clock),
        });
      }
    }
    return rows;
  }

  enqueueLingeringPending(row: OkxFakeRow, reads: number): void {
    if (reads <= 0) return;
    const ordId = String(row.ordId);
    const existing = this.lingeringPending.find(item => String(item.row.ordId) === ordId);
    if (existing) {
      existing.remainingReads = Math.max(existing.remainingReads, reads);
      existing.row = { ...row, state: this.pendingLagState };
      return;
    }
    this.lingeringPending.push({
      row: { ...row, state: this.pendingLagState },
      remainingReads: reads,
    });
  }

  consumeKeepStaleOpenOrderOnce(row: OkxFakeRow): void {
    const cfg = this.keepStaleOpenOrderOnce;
    if (cfg === false || cfg === 0) return;
    const reads = cfg === true ? 1 : cfg;
    this.keepStaleOpenOrderOnce = false;
    if (reads > 0) {
      this.enqueueLingeringPending(row, reads);
    }
  }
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
  verifySignature = true;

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

  private readonly accountsList: FakeOkxAccount[] = [];
  private readonly defaultAccount: FakeOkxAccount;
  private readonly hostBridge: AccountHostBridge;

  private nextOrdId = 900_000_000_000_000_001n;
  private nextBillId = 800_000_000_000_000_001n;
  private nextTradeId = 700_000_000_001n;

  calls: FakeOkxCall[] = [];
  private readonly scripts = new Map<string, FakeOkxScriptHandler[]>();

  /** 全局单令牌并发与 SMP 探针状态（对外通过只读 getter 暴露）。 */
  private _timeline: FakeOkxTimelineEvent[] = [];
  private _timelineSeq = 0;
  private _maxConcurrentActiveUids = 0;
  private _concurrentOverlapEvents: FakeOkxConcurrentOverlapEvent[] = [];
  private _sameMasterReverseOverlapEvents: FakeOkxSameMasterReverseOverlapEvent[] = [];

  constructor(
    nowMsOrOptions: number | FakeOkxKoruOptions = Date.UTC(2026, 11, 22, 16, 0, 0),
    extraOptions?: Omit<FakeOkxKoruOptions, 'nowMs'>,
  ) {
    const opts: FakeOkxKoruOptions = typeof nowMsOrOptions === 'number'
      ? { nowMs: nowMsOrOptions, ...extraOptions }
      : nowMsOrOptions;
    this.clock = opts.nowMs ?? Date.UTC(2026, 11, 22, 16, 0, 0);

    const self = this;
    this.hostBridge = {
      get clock(): number { return self.clock; },
      get books(): Record<OkxKoruInstId, LegBookState> { return self.books; },
      nextOrderId(): string { return String(self.nextOrdId++); },
      estimateAccountBalance(account: FakeOkxAccount): { imr: string; mmr: string; mgnRatio: string } {
        return self.estimateAccountBalance(account);
      },
    };

    const defaultSpec: FakeOkxAccountSpec = {
      uid: FAKE_OKX_UID,
      apiKey: FAKE_OKX_API_KEY,
      apiSecret: FAKE_OKX_API_SECRET,
      passphrase: FAKE_OKX_PASSPHRASE,
      perm: 'read_only,trade',
      ip: '203.0.113.10',
      acctLv: '2',
      posMode: 'net_mode',
      label: 'okx-koru-dedicated',
      ewyLeverage: '40',
      koruLeverage: '20',
      equityUsd: '200000',
      availUsdt: '150000',
      ...opts.defaultAccount,
    };
    this.defaultAccount = this.addAccount(defaultSpec);

    if (opts.extraAccounts) {
      for (const spec of opts.extraAccounts) {
        this.addAccount(spec);
      }
    }
  }

  // ==================== 多账户池管理 API ====================

  addAccount(spec: FakeOkxAccountSpec): FakeOkxAccount {
    if (this.accountsList.some(a => a.apiKey === spec.apiKey)) {
      throw new Error(`FakeOkxKoru: duplicate apiKey ${spec.apiKey}`);
    }
    const account = new FakeOkxAccount(this.hostBridge, spec);
    this.accountsList.push(account);
    return account;
  }

  getAccount(uidOrApiKey: string): FakeOkxAccount | undefined {
    const byKey = this.accountsList.find(a => a.apiKey === uidOrApiKey);
    if (byKey) return byKey;
    return this.accountsList.find(a => a.uid === uidOrApiKey);
  }

  listAccounts(): FakeOkxAccount[] {
    return [...this.accountsList];
  }

  // ==================== 全局单令牌并发与 SMP 探针只读视图 ====================

  get timeline(): readonly FakeOkxTimelineEvent[] {
    return this._timeline;
  }

  get maxConcurrentActiveUids(): number {
    return this._maxConcurrentActiveUids;
  }

  get concurrentOverlapEvents(): readonly FakeOkxConcurrentOverlapEvent[] {
    return this._concurrentOverlapEvents;
  }

  get sameMasterReverseOverlapEvents(): readonly FakeOkxSameMasterReverseOverlapEvent[] {
    return this._sameMasterReverseOverlapEvents;
  }

  resetProbes(): void {
    this._timeline = [];
    this._timelineSeq = 0;
    this._maxConcurrentActiveUids = 0;
    this._concurrentOverlapEvents = [];
    this._sameMasterReverseOverlapEvents = [];
    for (const account of this.accountsList) {
      account.inFlightHedge = false;
    }
  }

  // ==================== 一期单账户完全兼容代理属性 ====================

  get credentials(): FakeOkxAccountCredentials { return this.defaultAccount.credentials; }
  set credentials(value: FakeOkxAccountCredentials) { this.defaultAccount.credentials = value; }

  get uid(): string { return this.defaultAccount.uid; }
  set uid(value: string) { this.defaultAccount.uid = value; }

  get mainUid(): string | null { return this.defaultAccount.mainUid; }
  set mainUid(value: string | null | undefined) { this.defaultAccount.mainUid = value; }

  get acctLv(): '1' | '2' | '3' | '4' { return this.defaultAccount.acctLv; }
  set acctLv(value: '1' | '2' | '3' | '4') { this.defaultAccount.acctLv = value; }

  get posMode(): 'net_mode' | 'long_short_mode' { return this.defaultAccount.posMode; }
  set posMode(value: 'net_mode' | 'long_short_mode') { this.defaultAccount.posMode = value; }

  get perm(): string { return this.defaultAccount.perm; }
  set perm(value: string) { this.defaultAccount.perm = value; }

  get ip(): string { return this.defaultAccount.ip; }
  set ip(value: string) { this.defaultAccount.ip = value; }

  get label(): string { return this.defaultAccount.label; }
  set label(value: string) { this.defaultAccount.label = value; }

  get availUsdt(): string { return this.defaultAccount.availUsdt; }
  set availUsdt(value: string) { this.defaultAccount.availUsdt = value; }

  get equityUsd(): string { return this.defaultAccount.equityUsd; }
  set equityUsd(value: string) { this.defaultAccount.equityUsd = value; }

  get imr(): string | null { return this.defaultAccount.imr; }
  set imr(value: string | null) { this.defaultAccount.imr = value; }

  get mmr(): string | null { return this.defaultAccount.mmr; }
  set mmr(value: string | null) { this.defaultAccount.mmr = value; }

  get mgnRatio(): string | null { return this.defaultAccount.mgnRatio; }
  set mgnRatio(value: string | null) { this.defaultAccount.mgnRatio = value; }

  get leverages(): Record<OkxKoruInstId, string> { return this.defaultAccount.leverages; }
  set leverages(value: Record<OkxKoruInstId, string>) { this.defaultAccount.leverages = value; }

  get ewyLeverage(): string { return this.defaultAccount.ewyLeverage; }
  set ewyLeverage(value: string) { this.defaultAccount.ewyLeverage = value; }

  get koruLeverage(): string { return this.defaultAccount.koruLeverage; }
  set koruLeverage(value: string) { this.defaultAccount.koruLeverage = value; }

  get ewyLong(): string { return this.defaultAccount.ewyLong; }
  set ewyLong(value: string) { this.defaultAccount.ewyLong = value; }

  get koruShort(): string { return this.defaultAccount.koruShort; }
  set koruShort(value: string) { this.defaultAccount.koruShort = value; }

  get postOnlyRejectCount(): number { return this.defaultAccount.postOnlyRejectCount; }
  set postOnlyRejectCount(value: number) { this.defaultAccount.postOnlyRejectCount = value; }

  get bookDriftTicksOnPostOnlyReject(): number { return this.defaultAccount.bookDriftTicksOnPostOnlyReject; }
  set bookDriftTicksOnPostOnlyReject(value: number) { this.defaultAccount.bookDriftTicksOnPostOnlyReject = value; }

  get postOnlyRejectSCode(): string | null { return this.defaultAccount.postOnlyRejectSCode; }
  set postOnlyRejectSCode(value: string | null) { this.defaultAccount.postOnlyRejectSCode = value; }

  get postOnlyRejectedTotal(): number { return this.defaultAccount.postOnlyRejectedTotal; }
  set postOnlyRejectedTotal(value: number) { this.defaultAccount.postOnlyRejectedTotal = value; }

  get ewyFillMode(): 'full' | 'rest' | 'partial_rest' { return this.defaultAccount.ewyFillMode; }
  set ewyFillMode(value: 'full' | 'rest' | 'partial_rest') { this.defaultAccount.ewyFillMode = value; }

  get ewyPartialRatio(): number { return this.defaultAccount.ewyPartialRatio; }
  set ewyPartialRatio(value: number) { this.defaultAccount.ewyPartialRatio = value; }

  get ewyPartialCount(): number { return this.defaultAccount.ewyPartialCount; }
  set ewyPartialCount(value: number) { this.defaultAccount.ewyPartialCount = value; }

  get ewyFillAfterQueries(): number { return this.defaultAccount.ewyFillAfterQueries; }
  set ewyFillAfterQueries(value: number) { this.defaultAccount.ewyFillAfterQueries = value; }

  get koruIocMode(): 'full' | 'partial' | 'zero' | 'non_ioc_live' { return this.defaultAccount.koruIocMode; }
  set koruIocMode(value: 'full' | 'partial' | 'zero' | 'non_ioc_live') { this.defaultAccount.koruIocMode = value; }

  get koruIocPartialRatio(): number { return this.defaultAccount.koruIocPartialRatio; }
  set koruIocPartialRatio(value: number) { this.defaultAccount.koruIocPartialRatio = value; }

  get koruIocPartialCount(): number { return this.defaultAccount.koruIocPartialCount; }
  set koruIocPartialCount(value: number) { this.defaultAccount.koruIocPartialCount = value; }

  get iocOutcomeQueue(): IocOutcomeOverride[] { return this.defaultAccount.iocOutcomeQueue; }
  set iocOutcomeQueue(value: IocOutcomeOverride[]) { this.defaultAccount.iocOutcomeQueue = value; }

  get pendingLagReads(): number { return this.defaultAccount.pendingLagReads; }
  set pendingLagReads(value: number) { this.defaultAccount.pendingLagReads = value; }

  get pendingLagState(): 'live' | 'partially_filled' { return this.defaultAccount.pendingLagState; }
  set pendingLagState(value: 'live' | 'partially_filled') { this.defaultAccount.pendingLagState = value; }

  get foreignPendingOrders(): OkxFakeRow[] { return this.defaultAccount.foreignPendingOrders; }
  set foreignPendingOrders(value: OkxFakeRow[]) { this.defaultAccount.foreignPendingOrders = value; }

  get foreignAlgos(): OkxFakeRow[] { return this.defaultAccount.algoOrders; }
  set foreignAlgos(value: OkxFakeRow[]) { this.defaultAccount.algoOrders = value; }

  get algoOrders(): OkxFakeRow[] { return this.defaultAccount.algoOrders; }
  set algoOrders(value: OkxFakeRow[]) { this.defaultAccount.algoOrders = value; }

  get placeOrderFaultQueue(): PlaceOrderFault[] { return this.defaultAccount.placeOrderFaultQueue; }
  set placeOrderFaultQueue(value: PlaceOrderFault[]) { this.defaultAccount.placeOrderFaultQueue = value; }

  get forceNotFoundClOrdIds(): Set<string> { return this.defaultAccount.forceNotFoundClOrdIds; }
  set forceNotFoundClOrdIds(value: Set<string>) { this.defaultAccount.forceNotFoundClOrdIds = value; }

  get fillsPageSize(): number { return this.defaultAccount.fillsPageSize; }
  set fillsPageSize(value: number) { this.defaultAccount.fillsPageSize = value; }

  get duplicateFillTradeId(): boolean { return this.defaultAccount.duplicateFillTradeId; }
  set duplicateFillTradeId(value: boolean) { this.defaultAccount.duplicateFillTradeId = value; }

  get positionsOverride(): OkxFakeRow[] | null { return this.defaultAccount.positionsOverride; }
  set positionsOverride(value: OkxFakeRow[] | null) { this.defaultAccount.positionsOverride = value; }

  get positionsEmptyReads(): number { return this.defaultAccount.positionsEmptyReads; }
  set positionsEmptyReads(value: number) { this.defaultAccount.positionsEmptyReads = value; }

  get positionsLagUntilOrderQuery(): boolean { return this.defaultAccount.positionsLagUntilOrderQuery; }
  set positionsLagUntilOrderQuery(value: boolean) { this.defaultAccount.positionsLagUntilOrderQuery = value; }

  get orders(): Map<string, FakeOkxInternalOrder> { return this.defaultAccount.orders; }
  set orders(value: Map<string, FakeOkxInternalOrder>) { this.defaultAccount.orders = value; }

  get fills(): OkxFakeRow[] { return this.defaultAccount.fills; }
  set fills(value: OkxFakeRow[]) { this.defaultAccount.fills = value; }

  get onPlaceOrder(): FakeOkxAccountHook | null { return this.defaultAccount.onPlaceOrder; }
  set onPlaceOrder(value: FakeOkxAccountHook | null) { this.defaultAccount.onPlaceOrder = value; }

  get onCancelOrder(): FakeOkxAccountHook | null { return this.defaultAccount.onCancelOrder; }
  set onCancelOrder(value: FakeOkxAccountHook | null) { this.defaultAccount.onCancelOrder = value; }

  get onQueryOrder(): FakeOkxAccountHook | null { return this.defaultAccount.onQueryOrder; }
  set onQueryOrder(value: FakeOkxAccountHook | null) { this.defaultAccount.onQueryOrder = value; }

  get onFills(): FakeOkxAccountHook | null { return this.defaultAccount.onFills; }
  set onFills(value: FakeOkxAccountHook | null) { this.defaultAccount.onFills = value; }

  get onBalance(): FakeOkxAccountHook | null { return this.defaultAccount.onBalance; }
  set onBalance(value: FakeOkxAccountHook | null) { this.defaultAccount.onBalance = value; }

  get failNextKoruIoc(): FakeKoruIocFault { return this.defaultAccount.failNextKoruIoc; }
  set failNextKoruIoc(value: FakeKoruIocFault) { this.defaultAccount.failNextKoruIoc = value; }

  get forceUncertainOnce(): FakeUncertainFault { return this.defaultAccount.forceUncertainOnce; }
  set forceUncertainOnce(value: FakeUncertainFault) { this.defaultAccount.forceUncertainOnce = value; }

  get forceMarginRatio(): string | null { return this.defaultAccount.forceMarginRatio; }
  set forceMarginRatio(value: string | null) { this.defaultAccount.forceMarginRatio = value; }

  get keepStaleOpenOrderOnce(): boolean | number { return this.defaultAccount.keepStaleOpenOrderOnce; }
  set keepStaleOpenOrderOnce(value: boolean | number) { this.defaultAccount.keepStaleOpenOrderOnce = value; }

  // ==================== 一期兼容辅助方法 ====================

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
    this.defaultAccount.setPosition(instId, side, qty, avgPx);
  }

  getPositionQty(instId: OkxKoruInstId, side: 'long' | 'short'): string {
    return this.defaultAccount.getPositionQty(instId, side);
  }

  addForeignOrder(instId: OkxKoruInstId, clOrdId = 'manualForeignOrd1', side: 'buy' | 'sell' = 'buy', sz = '10'): void {
    this.defaultAccount.addForeignOrder(instId, clOrdId, side, sz);
  }

  addForeignAlgo(instId: OkxKoruInstId, ordType: OkxAlgoOrdType, algoId?: string): void {
    this.defaultAccount.addForeignAlgo(instId, ordType, algoId);
  }

  // ==================== 内部估算、记账与探针 ====================

  private currentIndexPx(uly: string, fallbackInstId: OkxKoruInstId): string {
    const fault = this.indexFaults[uly];
    if (typeof fault === 'object' && 'idxPx' in fault && fault.idxPx) {
      return fault.idxPx;
    }
    return this.indexes[uly]?.idxPx || this.books[fallbackInstId].bid;
  }

  private estimateAccountBalance(account: FakeOkxAccount): { imr: string; mmr: string; mgnRatio: string } {
    const ewyQty = account.getPositionAbsQty(OKX_EWY_INST_ID);
    const koruQty = account.getPositionAbsQty(OKX_KORU_INST_ID);
    const ewyPx = this.currentIndexPx(OKX_EWY_ULY, OKX_EWY_INST_ID);
    const koruPx = this.currentIndexPx(OKX_KORU_ULY, OKX_KORU_INST_ID);

    const ewyNotional = isZero(ewyQty) ? '0' : mul(ewyQty, ewyPx);
    const koruNotional = isZero(koruQty) ? '0' : mul(koruQty, koruPx);

    const autoImr = add(mul(ewyNotional, EWY_IMR_RATE), mul(koruNotional, KORU_IMR_RATE));
    const autoMmr = add(mul(ewyNotional, EWY_MMR_RATE), mul(koruNotional, KORU_MMR_RATE));

    const imr = account.imr !== null ? account.imr : autoImr;
    const mmr = account.mmr !== null ? account.mmr : autoMmr;

    let mgnRatio: string;
    if (account.forceMarginRatio !== null) {
      mgnRatio = account.forceMarginRatio;
    } else if (account.mgnRatio !== null) {
      mgnRatio = account.mgnRatio;
    } else {
      const mmNum = Number(mmr);
      const eqNum = Number(account.equityUsd);
      mgnRatio = Number.isFinite(mmNum) && mmNum > 0 && Number.isFinite(eqNum) && eqNum > 0
        ? formatRatioString(eqNum / mmNum)
        : '';
    }

    return { imr, mmr, mgnRatio };
  }

  private appendTimeline(
    account: FakeOkxAccount,
    info: { instId: string; side: 'buy' | 'sell'; ordType: string; reduceOnly: boolean; clOrdId: string },
    event: FakeOkxTimelineEventKind,
  ): void {
    this._timelineSeq += 1;
    this._timeline.push({
      seq: this._timelineSeq,
      ts: this.clock,
      uid: account.uid,
      mainUid: account.effectiveMainUid,
      instId: info.instId,
      side: info.side,
      ordType: info.ordType,
      reduceOnly: info.reduceOnly,
      clOrdId: info.clOrdId,
      event,
    });
  }

  private checkProbesOnPlace(
    triggerAccount: FakeOkxAccount,
    instId: OkxKoruInstId,
    side: 'buy' | 'sell',
    clOrdId: string,
  ): void {
    const activeUids = new Set<string>([triggerAccount.uid]);
    for (const other of this.accountsList) {
      if (other.uid === triggerAccount.uid) continue;
      if (other.hasLiveOrders() || other.inFlightHedge) {
        activeUids.add(other.uid);
      }
    }
    if (activeUids.size > this._maxConcurrentActiveUids) {
      this._maxConcurrentActiveUids = activeUids.size;
    }
    if (activeUids.size > 1) {
      this._concurrentOverlapEvents.push({
        ts: this.clock,
        activeUids: [...activeUids].sort(),
        triggerUid: triggerAccount.uid,
        instId,
        clOrdId,
      });
    }

    const triggerMainUid = triggerAccount.effectiveMainUid;
    if (triggerMainUid !== '') {
      const seenReversePairs = new Set<string>();
      for (const other of this.accountsList) {
        if (other.uid === triggerAccount.uid) continue;
        if (other.effectiveMainUid !== triggerMainUid) continue;
        for (const liveOrder of other.listLiveOrders()) {
          if (liveOrder.instId !== instId) continue;
          const otherSide = liveOrder.side === 'sell' ? 'sell' : 'buy';
          if (otherSide === side) continue;
          const pairKey = `${other.uid}:${otherSide}`;
          if (seenReversePairs.has(pairKey)) continue;
          seenReversePairs.add(pairKey);
          this._sameMasterReverseOverlapEvents.push({
            ts: this.clock,
            mainUid: triggerMainUid,
            instId,
            uidA: other.uid,
            sideA: otherSide,
            uidB: triggerAccount.uid,
            sideB: side,
          });
        }
      }
    }
  }

  private updateInFlightHedgeAfterEvent(account: FakeOkxAccount, clOrdId: string, filledSz: string): void {
    const role = parseClOrdRole(clOrdId);
    if (role === 'mo' || role === 'mc') {
      if (!isZero(filledSz)) {
        account.inFlightHedge = true;
      }
    } else if (role === 'ho' || role === 'hc' || role === 'rh' || role === 'rr') {
      account.inFlightHedge = false;
    }
  }

  private recordFill(account: FakeOkxAccount, order: OkxFakeRow, fillSz: string, fillPx: string, feeRateBp: number): void {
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
    account.fills.push(fillRow);
    if (account.duplicateFillTradeId) {
      // 同一 tradeId 以新 billId 再次出现，用于测试 readOrderFills 去重
      account.fills.push({ ...fillRow, billId: String(this.nextBillId++) });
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

  private findAccountByApiKey(apiKey: string | null): FakeOkxAccount | undefined {
    if (!apiKey) return undefined;
    return this.accountsList.find(a => a.apiKey === apiKey);
  }

  private resolveAndAuthAccount(
    headers: Headers,
    method: string,
    requestPath: string,
    bodyText: string,
  ): { account: FakeOkxAccount; error?: undefined } | { account?: undefined; error: Response } {
    const key = headers.get('OK-ACCESS-KEY');
    if (!this.verifySignature) {
      const account = this.findAccountByApiKey(key) ?? this.defaultAccount;
      return { account };
    }
    const sign = headers.get('OK-ACCESS-SIGN');
    const ts = headers.get('OK-ACCESS-TIMESTAMP');
    const pass = headers.get('OK-ACCESS-PASSPHRASE');
    if (!key) return { error: failEnvelope('50103', 'Missing OK-ACCESS-KEY', 401) };
    if (!pass) return { error: failEnvelope('50104', 'Missing OK-ACCESS-PASSPHRASE', 401) };
    if (!sign) return { error: failEnvelope('50106', 'Missing OK-ACCESS-SIGN', 401) };
    if (!ts) return { error: failEnvelope('50107', 'Missing OK-ACCESS-TIMESTAMP', 401) };

    const account = this.findAccountByApiKey(key);
    if (!account) return { error: failEnvelope('50111', 'Invalid OK-ACCESS-KEY', 401) };
    if (pass !== account.passphrase) return { error: failEnvelope('50105', 'Invalid OK-ACCESS-PASSPHRASE', 401) };
    const expectedSign = createHmac('sha256', account.apiSecret)
      .update(ts + method + requestPath + bodyText)
      .digest('base64');
    if (sign !== expectedSign) return { error: failEnvelope('50113', 'Invalid sign', 401) };

    if (this.inject50102Count > 0) {
      this.inject50102Count -= 1;
      return { error: failEnvelope('50102', 'Timestamp request expired', 401) };
    }
    if (account.inject50102Count > 0) {
      account.inject50102Count -= 1;
      return { error: failEnvelope('50102', 'Timestamp request expired', 401) };
    }
    const parsedTs = Date.parse(ts);
    if (!Number.isFinite(parsedTs) || Math.abs(parsedTs - (this.clock + this.serverClockSkewMs)) > 30_000) {
      return { error: failEnvelope('50102', 'Timestamp request expired', 401) };
    }
    if (method === 'POST') {
      const expTime = headers.get('expTime');
      if (expTime && /^\d{13}$/.test(expTime) && this.clock + this.serverClockSkewMs > Number(expTime)) {
        return { error: failOrderRow('59999', 'Request expired') };
      }
    }
    return { account };
  }

  private executePlaceOrderFault(account: FakeOkxAccount, body: OkxFakeRow, fault: PlaceOrderFault): Response {
    const clOrdId = String(body.clOrdId ?? '');
    if (fault.createRemote) {
      this.createOrderInternal(account, body, {
        fillMode: fault.remoteFillMode ?? 'filled',
        ...(fault.remotePartialRatio !== undefined ? { partialRatio: fault.remotePartialRatio } : {}),
      });
    } else {
      const role = parseClOrdRole(clOrdId);
      if (role === 'ho' || role === 'hc' || role === 'rh' || role === 'rr') {
        account.inFlightHedge = false;
      }
    }
    if (fault.kind === 'http_502') return failEnvelope('50000', 'Bad Gateway', 502);
    if (fault.kind === 'network_error') throw new TypeError('socket hang up');
    if (fault.kind === 'timeout') throw new DOMException('request timeout', 'AbortError');
    if (fault.kind === 'empty_ack') return okResponse([]);
    return failOrderRow(fault.sCode ?? '51008', fault.sMsg ?? 'Insufficient balance', clOrdId);
  }

  private createOrderInternal(
    account: FakeOkxAccount,
    body: OkxFakeRow,
    override?: {
      fillMode?: 'filled' | 'partial' | 'live' | 'canceled';
      partialRatio?: number;
      iocOutcome?: IocOutcomeOverride;
    },
  ): Response {
    const instId = String(body.instId) as OkxKoruInstId;
    const clOrdId = String(body.clOrdId ?? '');
    if (!clOrdId) return failOrderRow('51000', 'Missing clOrdId');
    if (account.orders.has(clOrdId)) return failOrderRow('51016', 'Duplicated clOrdId', clOrdId);

    const side: 'buy' | 'sell' = body.side === 'sell' ? 'sell' : 'buy';
    const ordType: 'ioc' | 'post_only' = body.ordType === 'ioc' ? 'ioc' : 'post_only';
    const posSide = typeof body.posSide === 'string' && body.posSide
      ? body.posSide
      : (account.posMode === 'net_mode' ? 'net' : 'long');
    const sz = String(body.sz ?? '0');
    const px = String(body.px ?? '0');
    const reduceOnly = body.reduceOnly === true || body.reduceOnly === 'true';

    // 校验模式一致性（真实 OKX 校验）
    if (account.posMode === 'net_mode' && posSide !== 'net') {
      return failOrderRow('51000', 'Parameter posSide error in net_mode', clOrdId);
    }
    if (account.posMode === 'long_short_mode' && posSide === 'net') {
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
      if (account.postOnlyRejectCount > 0) {
        account.postOnlyRejectCount -= 1;
        account.postOnlyRejectedTotal += 1;
        if (account.bookDriftTicksOnPostOnlyReject > 0) {
          this.driftBook(instId, side, account.bookDriftTicksOnPostOnlyReject);
        }
        if (account.postOnlyRejectSCode) {
          return failOrderRow(account.postOnlyRejectSCode, 'Post only order rejected', clOrdId);
        }
        state = 'canceled';
        accFillSz = '0';
        cancelSource = '31';
      } else if (account.ewyFillMode === 'rest') {
        state = 'live';
        accFillSz = '0';
        fillAfterQueries = account.ewyFillAfterQueries;
      } else if (account.ewyFillMode === 'partial_rest' && account.ewyPartialCount > 0) {
        account.ewyPartialCount -= 1;
        accFillSz = floorToStep((Number(sz) * account.ewyPartialRatio).toFixed(6), lotSz);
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
      const queuedIoc = override?.iocOutcome ?? account.matchIocOutcome(instId, side);
      if (queuedIoc) {
        if (queuedIoc.mode === 'non_ioc_live') {
          state = 'live';
          accFillSz = '0';
        } else if (queuedIoc.mode === 'zero') {
          state = 'canceled';
          accFillSz = '0';
          cancelSource = '14';
        } else if (queuedIoc.mode === 'partial') {
          const ratio = queuedIoc.partialRatio ?? account.koruIocPartialRatio;
          accFillSz = floorToStep((Number(sz) * ratio).toFixed(6), lotSz);
          if (isZero(accFillSz) && cmp(sz, lotSz) >= 0) accFillSz = lotSz;
          state = cmp(accFillSz, sz) >= 0 ? 'filled' : 'canceled';
          cancelSource = state === 'canceled' ? '14' : '';
        } else {
          state = 'filled';
          accFillSz = sz;
        }
      } else if (account.koruIocMode === 'non_ioc_live') {
        state = 'live';
        accFillSz = '0';
      } else if (account.koruIocMode === 'zero') {
        state = 'canceled';
        accFillSz = '0';
        cancelSource = '14';
      } else if (account.koruIocMode === 'partial' && account.koruIocPartialCount > 0) {
        account.koruIocPartialCount -= 1;
        accFillSz = floorToStep((Number(sz) * account.koruIocPartialRatio).toFixed(6), lotSz);
        if (isZero(accFillSz) && cmp(sz, lotSz) >= 0) accFillSz = lotSz;
        state = cmp(accFillSz, sz) >= 0 ? 'filled' : 'canceled';
        cancelSource = state === 'canceled' ? '14' : '';
      } else {
        state = 'filled';
        accFillSz = sz;
      }
    }

    // 探针核验（在订单进入撮合时点立即检查并发活单/在途对冲与同主号反向活单 SMP）
    this.checkProbesOnPlace(account, instId, side, clOrdId);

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

    account.orders.set(clOrdId, { row, queryCount: 0, ...(fillAfterQueries > 0 ? { fillAfterQueries } : {}) });

    const timelineMeta = { instId, side, ordType, reduceOnly, clOrdId };
    this.appendTimeline(account, timelineMeta, 'place');

    if (!isZero(accFillSz)) {
      account.applyPositionFill(instId, side, posSide, accFillSz, execPx);
      this.recordFill(account, row, accFillSz, execPx, ordType === 'post_only' ? 2 : 5);
      this.appendTimeline(account, timelineMeta, 'fill');
    }
    if (state === 'canceled' || state === 'mmp_canceled') {
      this.appendTimeline(account, timelineMeta, 'cancel');
    }
    if (isOrderTerminalState(state)) {
      this.appendTimeline(account, timelineMeta, 'settle');
      account.consumeKeepStaleOpenOrderOnce(row);
    }

    this.updateInFlightHedgeAfterEvent(account, clOrdId, accFillSz);

    return okResponse([{ clOrdId, ordId, tag: '', ts: String(this.clock), sCode: '0', sMsg: 'Order placed' }]);
  }

  private matchAccountShortcutFault(
    account: FakeOkxAccount,
    body: OkxFakeRow,
  ): { fault?: PlaceOrderFault; iocOutcome?: IocOutcomeOverride } | null {
    // 1. forceUncertainOnce
    const unc = account.forceUncertainOnce;
    if (unc !== false) {
      if (typeof unc === 'object') {
        const matches = (!unc.instId || unc.instId === body.instId) && (!unc.ordType || unc.ordType === body.ordType);
        if (matches) {
          account.forceUncertainOnce = false;
          return { fault: unc };
        }
      } else {
        account.forceUncertainOnce = false;
        return { fault: { kind: unc === true ? 'timeout' : unc } };
      }
    }

    // 2. failNextKoruIoc（仅针对 KORU IOC 单生效）
    const koruFault = account.failNextKoruIoc;
    if (
      koruFault !== false
      && koruFault !== 0
      && body.instId === OKX_KORU_INST_ID
      && body.ordType === 'ioc'
    ) {
      if (typeof koruFault === 'number') {
        account.failNextKoruIoc = koruFault > 1 ? koruFault - 1 : false;
        return { iocOutcome: { instId: OKX_KORU_INST_ID, mode: 'zero' } };
      }
      account.failNextKoruIoc = false;
      if (koruFault === true || koruFault === 'reject') {
        return {
          fault: {
            instId: OKX_KORU_INST_ID,
            ordType: 'ioc',
            kind: 'reject',
            sCode: '51008',
            sMsg: 'Injected KORU IOC failure',
          },
        };
      }
      if (koruFault === 'timeout' || koruFault === 'http_502') {
        return { fault: { instId: OKX_KORU_INST_ID, ordType: 'ioc', kind: koruFault } };
      }
      return { iocOutcome: { instId: OKX_KORU_INST_ID, mode: koruFault } };
    }

    return null;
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
    const reqApiKey = headers.get('OK-ACCESS-KEY');
    const preMatchedAccount = this.findAccountByApiKey(reqApiKey);
    const call: FakeOkxCall = {
      method,
      path: parsed.pathname,
      params: parsed.searchParams,
      body: parsedBody,
      headers: headerRecord,
      at: this.clock,
      ...(reqApiKey ? { apiKey: reqApiKey } : {}),
      ...(preMatchedAccount ? { uid: preMatchedAccount.uid } : {}),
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

    // 公开端点（全池共享市场行情）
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

    // 私有端点按 OK-ACCESS-KEY 路由并签名核验
    const auth = this.resolveAndAuthAccount(headers, method, `${parsed.pathname}${parsed.search}`, bodyText);
    if (auth.error) return auth.error;
    const account = auth.account;
    call.uid = account.uid;
    call.apiKey = account.apiKey;

    switch (route) {
      case 'GET /api/v5/account/config':
        return okResponse([{
          uid: account.uid,
          mainUid: account.effectiveMainUid,
          acctLv: account.acctLv,
          posMode: account.posMode,
          perm: account.perm,
          ip: account.ip,
          label: account.label,
          level: 'Lv1',
        }]);

      case 'GET /api/v5/account/balance': {
        if (account.onBalance) {
          const hooked = await account.onBalance(call, account);
          if (hooked) return hooked;
        }
        const { imr, mmr, mgnRatio } = this.estimateAccountBalance(account);
        return okResponse([{
          totalEq: account.equityUsd,
          imr,
          mmr,
          mgnRatio,
          uTime: String(this.clock),
          details: [{
            ccy: 'USDT',
            eq: account.equityUsd,
            cashBal: account.equityUsd,
            availEq: account.availUsdt,
            availBal: account.availUsdt,
            upl: '0',
          }],
        }]);
      }

      case 'GET /api/v5/account/leverage-info': {
        const instIds = (p.get('instId') ?? `${OKX_EWY_INST_ID},${OKX_KORU_INST_ID}`).split(',').filter(Boolean) as OkxKoruInstId[];
        const mgnMode = p.get('mgnMode') ?? 'cross';
        const rows: OkxFakeRow[] = [];
        for (const id of instIds) {
          const lever = account.leverages[id] ?? (id === OKX_EWY_INST_ID ? '40' : '20');
          if (account.posMode === 'net_mode') {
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
        if (account.positionsEmptyReads > 0) {
          account.positionsEmptyReads -= 1;
          return okResponse([]);
        }
        if (account.positionsLagUntilOrderQuery) {
          return okResponse([]);
        }
        if (account.positionsOverride !== null) {
          return okResponse(
            filterInst
              ? account.positionsOverride.filter(r => r.instId === filterInst)
              : account.positionsOverride,
          );
        }
        return okResponse(account.buildPositionRows(filterInst));
      }

      case 'GET /api/v5/trade/orders-pending': {
        const filterInst = p.get('instId');
        const after = p.get('after');
        const limit = Math.max(1, Number(p.get('limit') ?? 100));
        const rows: OkxFakeRow[] = [];
        const seenOrdIds = new Set<string>();

        for (const entry of account.orders.values()) {
          if (!isOrderLiveState(entry.row.state)) continue;
          if (filterInst && entry.row.instId !== filterInst) continue;
          rows.push({ ...entry.row });
          seenOrdIds.add(String(entry.row.ordId));
        }

        // L234：撤单/结清后的滞留本单
        const nextLingering: LingeringPending[] = [];
        for (const item of account.lingeringPending) {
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
        account.lingeringPending = nextLingering;

        // 外来活动挂单
        for (const foreign of account.foreignPendingOrders) {
          if (filterInst && foreign.instId !== filterInst) continue;
          if (!seenOrdIds.has(String(foreign.ordId))) {
            rows.push({ ...foreign });
            seenOrdIds.add(String(foreign.ordId));
          }
        }

        const filtered = after
          ? rows.filter(r => /^\d+$/.test(String(r.ordId)) && BigInt(String(r.ordId)) < BigInt(after))
          : rows;
        return okResponse(filtered.slice(0, limit));
      }

      case 'GET /api/v5/trade/orders-algo-pending': {
        const filterInst = p.get('instId');
        const ordTypeParam = p.get('ordType') ?? '';
        const allowedTypes = new Set(ordTypeParam.split(',').map(s => s.trim()).filter(Boolean));
        const after = p.get('after');
        const limit = Math.max(1, Number(p.get('limit') ?? 100));
        const rows = account.algoOrders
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
        if (account.onQueryOrder) {
          const hooked = await account.onQueryOrder(call, account);
          if (hooked) return hooked;
        }
        const instId = p.get('instId');
        const ordId = p.get('ordId');
        const clOrdId = p.get('clOrdId');
        if (clOrdId && account.forceNotFoundClOrdIds.has(clOrdId)) {
          return failEnvelope('51603', 'Order does not exist');
        }
        const found = account.findOrder(instId, ordId, clOrdId);
        if (!found) return failEnvelope('51603', 'Order does not exist');
        if (account.positionsLagUntilOrderQuery) {
          account.positionsLagUntilOrderQuery = false;
        }
        found.queryCount += 1;
        if (
          found.fillAfterQueries
          && found.row.state === 'live'
          && found.queryCount >= found.fillAfterQueries
        ) {
          const sz = String(found.row.sz);
          const px = String(found.row.px);
          const feeRateBp = found.row.ordType === 'post_only' ? 2 : 5;
          found.row.state = 'filled';
          found.row.accFillSz = sz;
          found.row.fillPx = px;
          found.row.avgPx = px;
          found.row.fee = (-(Number(sz) * Number(px) * feeRateBp) / 10_000).toFixed(6);
          found.row.uTime = String(this.clock);
          account.applyPositionFill(
            found.row.instId as OkxKoruInstId,
            found.row.side as 'buy' | 'sell',
            String(found.row.posSide),
            sz,
            px,
          );
          this.recordFill(account, found.row, sz, px, feeRateBp);

          const meta = {
            instId: String(found.row.instId),
            side: (found.row.side === 'sell' ? 'sell' : 'buy') as 'buy' | 'sell',
            ordType: String(found.row.ordType),
            reduceOnly: found.row.reduceOnly === true || found.row.reduceOnly === 'true',
            clOrdId: String(found.row.clOrdId),
          };
          this.appendTimeline(account, meta, 'fill');
          this.appendTimeline(account, meta, 'settle');
          this.updateInFlightHedgeAfterEvent(account, meta.clOrdId, sz);
          account.consumeKeepStaleOpenOrderOnce(found.row);
        }
        return okResponse([{ ...found.row }]);
      }

      case 'POST /api/v5/trade/order': {
        if (account.onPlaceOrder) {
          const hooked = await account.onPlaceOrder(call, account);
          if (hooked) return hooked;
        }
        const body = parsedBody ?? {};
        const shortcut = this.matchAccountShortcutFault(account, body);
        if (shortcut?.fault) {
          return this.executePlaceOrderFault(account, body, shortcut.fault);
        }
        if (shortcut?.iocOutcome) {
          return this.createOrderInternal(account, body, { iocOutcome: shortcut.iocOutcome });
        }
        const fault = account.matchFault(body);
        if (fault) {
          return this.executePlaceOrderFault(account, body, fault);
        }
        return this.createOrderInternal(account, body);
      }

      case 'POST /api/v5/trade/cancel-order': {
        if (account.onCancelOrder) {
          const hooked = await account.onCancelOrder(call, account);
          if (hooked) return hooked;
        }
        const body = parsedBody ?? {};
        const found = account.findOrder(
          typeof body.instId === 'string' ? body.instId : null,
          typeof body.ordId === 'string' ? body.ordId : null,
          typeof body.clOrdId === 'string' ? body.clOrdId : null,
        );
        if (!found) return failOrderRow('51603', 'Order does not exist', String(body.clOrdId ?? ''));
        if (!isOrderLiveState(found.row.state)) {
          return failOrderRow('51400', 'Order cancellation failed as the order has been filled or canceled', String(found.row.clOrdId));
        }
        found.row.state = 'canceled';
        found.row.cancelSource = '1';
        found.row.uTime = String(this.clock);

        const meta = {
          instId: String(found.row.instId),
          side: (found.row.side === 'sell' ? 'sell' : 'buy') as 'buy' | 'sell',
          ordType: String(found.row.ordType),
          reduceOnly: found.row.reduceOnly === true || found.row.reduceOnly === 'true',
          clOrdId: String(found.row.clOrdId),
        };
        this.appendTimeline(account, meta, 'cancel');
        this.appendTimeline(account, meta, 'settle');

        if (account.pendingLagReads > 0) {
          account.enqueueLingeringPending(found.row, account.pendingLagReads);
        }
        account.consumeKeepStaleOpenOrderOnce(found.row);

        return okResponse([{
          clOrdId: found.row.clOrdId,
          ordId: found.row.ordId,
          sCode: '0',
          sMsg: '',
        }]);
      }

      case 'GET /api/v5/trade/fills': {
        if (account.onFills) {
          const hooked = await account.onFills(call, account);
          if (hooked) return hooked;
        }
        const instId = p.get('instId');
        const ordId = p.get('ordId');
        const after = p.get('after');
        const reqLimit = Math.max(1, Number(p.get('limit') ?? 100));
        const limit = Math.min(reqLimit, account.fillsPageSize);
        const filtered = account.fills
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

export function createFakeOkxKoru(
  nowMsOrOptions?: number | FakeOkxKoruOptions,
  extraOptions?: Omit<FakeOkxKoruOptions, 'nowMs'>,
): FakeOkxKoru {
  return new FakeOkxKoru(nowMsOrOptions, extraOptions);
}
