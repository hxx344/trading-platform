// 以太坊主网 KyberSwap DSLO Limit Order HTTP 客户端（docs/apyx.md §13）。
// 严守 L206（anySignal）、有界 JSON 读取与显式错误分类，支持可注入 fetchImpl 与离线 mock 测试。
// 注：Vault v3 ERC-1271 明确不开放链下 CancelOrder 签名，撤单统一走短 TTL 自然过期或链上 cancelProtocolOrders / advanceProtocolNonce。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { KYBER_DSLO_CONTRACTS, KYBER_LIMIT_ORDER_API_BASE } from './contracts.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import { computeKyberOrderDigest, type KyberDsloOrder } from './kyber-eip712.ts';
import type { FetchImpl } from './rpc.ts';
import { isAddress, isHex, lower, type Hex } from '../mev/codec.ts';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_KYBER_BYTES = 2 * 1024 * 1024;

export type KyberApiErrorKind = 'rejected' | 'not_found' | 'rate_limited' | 'uncertain';

export class KyberApiError extends Error {
  readonly kind: KyberApiErrorKind;
  readonly httpStatus: number | null;
  readonly apiCode: number | null;
  constructor(
    kind: KyberApiErrorKind,
    message: string,
    options: { httpStatus?: number | null; apiCode?: number | null } = {},
  ) {
    super(message.slice(0, 240));
    this.name = 'KyberApiError';
    this.kind = kind;
    this.httpStatus = options.httpStatus ?? null;
    this.apiCode = options.apiCode ?? null;
  }
}

export interface KyberSignMessageRequest {
  chainId: string;
  makerAsset: string;
  takerAsset: string;
  maker: string;
  makingAmount: string;
  takingAmount: string;
  expiredAt: number;
  allowedSenders?: string[];
}

export interface KyberSignMessageResponse {
  order: KyberDsloOrder;
  orderHash: Hex;
  rawMessage: Record<string, unknown>;
}

export interface KyberPostOrderRequest {
  chainId: string;
  makerAsset: string;
  takerAsset: string;
  maker: string;
  receiver: string;
  allowedSenders?: string[];
  makingAmount: string;
  takingAmount: string;
  feeConfig: string;
  salt: string;
  makerAssetData: string;
  takerAssetData: string;
  getMakerAmount: string;
  getTakerAmount: string;
  predicate: string;
  interaction: string;
  expiredAt: number;
  signature: Hex;
}

export interface KyberPostOrderResponse {
  id: string;
  orderHash: Hex;
}

export type KyberRemoteOrderStatus = 'active' | 'open' | 'partially_filled' | 'filled' | 'cancelled' | 'canceled' | 'expired' | 'insufficient_funds' | string;

export interface KyberRemoteOrder {
  id: string;
  orderHash: Hex;
  maker: string;
  makerAsset: string;
  takerAsset: string;
  makingAmount: string;
  takingAmount: string;
  filledMakingAmount: string;
  filledTakingAmount: string;
  status: KyberRemoteOrderStatus;
  expiredAt: number;
  createdAt: number | null;
}

export interface KyberClient {
  requestSignMessage(req: KyberSignMessageRequest, signal?: AbortSignal): Promise<KyberSignMessageResponse>;
  postOrder(req: KyberPostOrderRequest, expectedOrderHash: Hex, signal?: AbortSignal): Promise<KyberPostOrderResponse>;
  listAccountOrders(
    maker: string,
    options?: { status?: string; page?: number; pageSize?: number },
    signal?: AbortSignal,
  ): Promise<KyberRemoteOrder[]>;
}

export interface KyberClientOptions {
  baseUrl?: string;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  domainSeparatorHex?: string;
}

function parseBigIntField(value: unknown, label: string): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string') {
    const t = value.trim();
    if (/^\d{1,78}$/.test(t)) return BigInt(t);
    if (/^0x[0-9a-fA-F]{1,64}$/.test(t)) return BigInt(t);
  }
  throw new KyberApiError('uncertain', `Kyber API 返回字段 ${label} 不是合法非负整数`);
}

function parseHexBytesField(value: unknown, label: string): Hex {
  if (value === undefined || value === null || value === '') return '0x' as Hex;
  if (typeof value === 'string' && isHex(value)) return value.toLowerCase() as Hex;
  throw new KyberApiError('uncertain', `Kyber API 返回字段 ${label} 不是合法十六进制`);
}

function parseAddrField(value: unknown, label: string): string {
  if (typeof value === 'string' && isAddress(value)) return lower(value);
  throw new KyberApiError('uncertain', `Kyber API 返回字段 ${label} 不是合法以太坊地址`);
}

function parseOrderFromSignMessage(raw: unknown, domainSeparatorHex?: string): KyberSignMessageResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new KyberApiError('uncertain', 'Kyber sign-message 返回体不是 JSON 对象');
  }
  const root = raw as Record<string, unknown>;
  const container = (root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? root.data
    : root) as Record<string, unknown>;
  const msg = (container.message && typeof container.message === 'object' && !Array.isArray(container.message)
    ? container.message
    : container) as Record<string, unknown>;

  const domain = container.domain as Record<string, unknown> | undefined;
  if (domain && typeof domain === 'object') {
    if (domain.verifyingContract !== undefined) {
      const vc = parseAddrField(domain.verifyingContract, 'domain.verifyingContract');
      if (vc !== KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
        throw new KyberApiError('uncertain', `Kyber sign-message verifyingContract 不匹配白名单：${vc}`);
      }
    }
    if (domain.chainId !== undefined && Number(domain.chainId) !== 1) {
      throw new KyberApiError('uncertain', `Kyber sign-message chainId 非主网：${String(domain.chainId)}`);
    }
  }

  const order: KyberDsloOrder = {
    salt: parseBigIntField(msg.salt, 'salt'),
    makerAsset: parseAddrField(msg.makerAsset, 'makerAsset'),
    takerAsset: parseAddrField(msg.takerAsset, 'takerAsset'),
    maker: parseAddrField(msg.maker, 'maker'),
    receiver: parseAddrField(msg.receiver ?? '0x0000000000000000000000000000000000000000', 'receiver'),
    allowedSender: parseAddrField(msg.allowedSender ?? '0x0000000000000000000000000000000000000000', 'allowedSender'),
    makingAmount: parseBigIntField(msg.makingAmount, 'makingAmount'),
    takingAmount: parseBigIntField(msg.takingAmount, 'takingAmount'),
    feeConfig: parseBigIntField(msg.feeConfig ?? 0n, 'feeConfig'),
    makerAssetData: parseHexBytesField(msg.makerAssetData, 'makerAssetData'),
    takerAssetData: parseHexBytesField(msg.takerAssetData, 'takerAssetData'),
    getMakerAmount: parseHexBytesField(msg.getMakerAmount, 'getMakerAmount'),
    getTakerAmount: parseHexBytesField(msg.getTakerAmount, 'getTakerAmount'),
    predicate: parseHexBytesField(msg.predicate, 'predicate'),
    interaction: parseHexBytesField(msg.interaction, 'interaction'),
  };
  const orderHash = computeKyberOrderDigest(order, domainSeparatorHex);
  return { order, orderHash, rawMessage: msg };
}

function parseRemoteOrder(raw: unknown): KyberRemoteOrder | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const hashRaw = typeof r.orderHash === 'string' ? r.orderHash : typeof r.hash === 'string' ? r.hash : '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(hashRaw)) return null;
  const maker = typeof r.maker === 'string' && isAddress(r.maker) ? lower(r.maker) : '';
  const makerAsset = typeof r.makerAsset === 'string' && isAddress(r.makerAsset) ? lower(r.makerAsset) : '';
  const takerAsset = typeof r.takerAsset === 'string' && isAddress(r.takerAsset) ? lower(r.takerAsset) : '';
  if (!maker || !makerAsset || !takerAsset) return null;
  try {
    const makingAmount = parseBigIntField(r.makingAmount, 'makingAmount').toString();
    const takingAmount = parseBigIntField(r.takingAmount, 'takingAmount').toString();
    const filledMakingAmount = parseBigIntField(r.filledMakingAmount ?? '0', 'filledMakingAmount').toString();
    const filledTakingAmount = parseBigIntField(r.filledTakingAmount ?? '0', 'filledTakingAmount').toString();
    const expiredAt = Number(r.expiredAt ?? 0);
    if (!Number.isSafeInteger(expiredAt) || expiredAt < 0) return null;
    const createdAt = r.createdAt !== undefined && r.createdAt !== null && Number.isFinite(Number(r.createdAt))
      ? Number(r.createdAt)
      : null;
    return {
      id: String(r.id ?? hashRaw).slice(0, 128),
      orderHash: hashRaw.toLowerCase() as Hex,
      maker,
      makerAsset,
      takerAsset,
      makingAmount,
      takingAmount,
      filledMakingAmount,
      filledTakingAmount,
      status: typeof r.status === 'string' ? r.status.trim().toLowerCase() : 'unknown',
      expiredAt,
      createdAt,
    };
  } catch {
    return null;
  }
}

export function createKyberClient(options: KyberClientOptions = {}): KyberClient {
  const baseUrl = (options.baseUrl ?? KYBER_LIMIT_ORDER_API_BASE).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? createKeepAliveFetch();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const domainSeparatorHex = options.domainSeparatorHex;

  async function requestJson(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(new Error('Kyber API 请求超时')), timeoutMs);
    handle.unref?.();
    const merged = anySignal(signal ? [signal, timer.signal] : [timer.signal]);
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      let body: string | undefined;
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(init.body);
      }
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        body,
        signal: merged,
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        let apiCode: number | null = null;
        try {
          const errJson = await readJsonResponse(res, { maxBytes: 64 * 1024 }) as Record<string, unknown>;
          if (typeof errJson?.message === 'string') msg = errJson.message;
          if (typeof errJson?.code === 'number') apiCode = errJson.code;
        } catch { /* ignore body parse error */ }
        if (res.status === 404) {
          throw new KyberApiError('not_found', msg, { httpStatus: 404, apiCode });
        }
        if (res.status === 429) {
          throw new KyberApiError('rate_limited', msg, { httpStatus: 429, apiCode });
        }
        if (res.status === 408 || res.status >= 500) {
          throw new KyberApiError('uncertain', msg, { httpStatus: res.status, apiCode });
        }
        throw new KyberApiError('rejected', msg, { httpStatus: res.status, apiCode });
      }
      return await readJsonResponse(res, { maxBytes: MAX_KYBER_BYTES });
    } catch (error) {
      if (error instanceof KyberApiError) throw error;
      if (error instanceof ExchangeResponseError) {
        throw new KyberApiError('uncertain', error.message, { httpStatus: null });
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new KyberApiError('uncertain', msg);
    } finally {
      clearTimeout(handle);
    }
  }

  return {
    async requestSignMessage(req, signal) {
      const json = await requestJson('/write/api/v1/orders/sign-message', { method: 'POST', body: req }, signal);
      return parseOrderFromSignMessage(json, domainSeparatorHex);
    },

    async postOrder(req, expectedOrderHash, signal) {
      const json = await requestJson('/write/api/v1/orders', { method: 'POST', body: req }, signal);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new KyberApiError('uncertain', 'Kyber 提交订单返回体无效');
      }
      const root = json as Record<string, unknown>;
      const data = (root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? root.data
        : root) as Record<string, unknown>;
      const retHash = typeof data.orderHash === 'string'
        ? data.orderHash.toLowerCase()
        : typeof data.hash === 'string'
          ? data.hash.toLowerCase()
          : expectedOrderHash.toLowerCase();
      if (retHash !== expectedOrderHash.toLowerCase()) {
        throw new KyberApiError('uncertain', `Kyber 返回 orderHash 与本地签名摘要不一致（${retHash} != ${expectedOrderHash}）`);
      }
      const id = String(data.id ?? retHash).slice(0, 128);
      return { id, orderHash: expectedOrderHash.toLowerCase() as Hex };
    },

    async listAccountOrders(maker, opts = {}, signal) {
      if (!isAddress(maker)) throw new TypeError('maker 地址无效');
      const qs = new URLSearchParams({
        chainId: '1',
        maker: lower(maker),
        page: String(Math.max(1, opts.page ?? 1)),
        pageSize: String(Math.min(100, Math.max(1, opts.pageSize ?? 50))),
      });
      if (opts.status) qs.set('status', opts.status);
      const json = await requestJson(`/read-ks/api/v1/orders?${qs.toString()}`, { method: 'GET' }, signal);
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new KyberApiError('uncertain', 'Kyber 订单列表返回体无效');
      }
      const root = json as Record<string, unknown>;
      const data = (root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? root.data
        : root) as Record<string, unknown>;
      const list = Array.isArray(data.orders) ? data.orders : Array.isArray(root.orders) ? root.orders : null;
      // P1-D22（L093）：缺失 orders 数组或含不可解析订单行必须 fail-closed 报错，严禁静默丢行假报空列表
      if (list === null) {
        throw new KyberApiError('uncertain', 'Kyber 订单列表返回缺少 orders 数组');
      }
      const out: KyberRemoteOrder[] = [];
      for (const item of list) {
        const parsed = parseRemoteOrder(item);
        if (!parsed) {
          throw new KyberApiError('uncertain', 'Kyber 订单列表包含无法解析的订单记录');
        }
        out.push(parsed);
      }
      return out;
    },
  };
}
