// 以太坊主网 CoW Protocol OrderBook HTTP 客户端（docs/apyx.md 第 6 节）。
// 使用 anySignal（L206）与有上限 JSON 读取，明确区分“明确被拒（4xx）”、“查无（404）”与“结果不确定（408/429/5xx/超时/断连）”。
import { anySignal } from '../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { APYX_CONTRACTS, COW_API_BASE, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import {
  COW_DEFAULT_APP_DATA, COW_DEFAULT_APP_DATA_HASH,
  computeAppDataHash, computeCowOrderDigest, hashCowOrderStruct, packCowOrderUid, unpackCowOrderUid,
  type CowCancellationsPayload, type CowOrderCreationPayload, type CowSigningScheme,
} from './cow-eip712.ts';
import type { ApyxCowOrderRecord } from './exec-types.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import type { FetchImpl } from './rpc.ts';
import { hexOf } from '../mev/codec.ts';
import {
  computeVaultOrderApprovalDigest,
  computeVaultV1OrderApprovalDigest,
  encodeVaultEip1271Signature,
  encodeVaultV1Eip1271Signature,
  type VaultDomainIdentity,
} from './vault-codec.ts';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_COW_BYTES = 2 * 1024 * 1024;
const ORDER_NOT_FOUND = Symbol('CoW 404');

export type CowRemoteStatus = 'open' | 'fulfilled' | 'cancelled' | 'expired' | 'presignaturePending';

export interface CowRemoteOrder {
  uid: string;
  owner: string;
  onchainUser?: string;
  receiver: string | null;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  executedSellAmount: string;
  executedBuyAmount: string;
  executedSellAmountBeforeFees: string;
  executedFeeAmount: string;
  validTo: number;
  kind: 'sell' | 'buy';
  partiallyFillable: boolean;
  feeAmount: string;
  signingScheme: string;
  signature?: string;
  sellTokenBalance: string;
  buyTokenBalance: string;
  settlementContract: string;
  appDataHash: string;
  status: CowRemoteStatus;
  creationDate: string | null;
}

export type CowApiErrorKind = 'rejected' | 'not_found' | 'rate_limited' | 'uncertain';

export class CowApiError extends Error {
  readonly kind: CowApiErrorKind;
  readonly httpStatus: number | null;
  readonly errorType: string | null;
  constructor(kind: CowApiErrorKind, message: string, options: { httpStatus?: number | null; errorType?: string | null } = {}) {
    super(message.slice(0, 240));
    this.name = 'CowApiError';
    this.kind = kind;
    this.httpStatus = options.httpStatus ?? null;
    this.errorType = options.errorType ?? null;
  }
}

export interface CowQuoteRequest {
  sellToken: string;
  buyToken: string;
  from: string;
  receiver: string;
  sellAmountBeforeFee: string;
  signingScheme: CowSigningScheme;
  priceQuality?: 'fast' | 'optimal';
  appData?: string;
  appDataHash?: string;
}

export interface CowQuoteResponse {
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  feeAmount: string;
  validTo: number;
  verified: boolean;
}

export interface CowClient {
  postOrder(payload: CowOrderCreationPayload, expectedUid: string, signal?: AbortSignal): Promise<string>;
  getOrder(orderUid: string, signal?: AbortSignal): Promise<CowRemoteOrder | null>;
  listAccountOrders(owner: string, options: { limit?: number; offset?: number }, signal?: AbortSignal): Promise<CowRemoteOrder[]>;
  cancelOrders(payload: CowCancellationsPayload, signal?: AbortSignal): Promise<void>;
  getQuote?(request: CowQuoteRequest, signal?: AbortSignal): Promise<CowQuoteResponse | null>;
}

export interface CowClientOptions {
  baseUrl?: string;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
}

const VALID_STATUSES = new Set<CowRemoteStatus>(['open', 'fulfilled', 'cancelled', 'expired', 'presignaturePending']);

function bigIntStr(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{1,78}$/.test(value.trim())) {
    const n = BigInt(value.trim());
    return n < (1n << 256n) ? n.toString() : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function parseRemoteOrder(raw: unknown): CowRemoteOrder | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const uid = typeof rec.uid === 'string' ? rec.uid.trim().toLowerCase() : '';
  let parts;
  try { parts = unpackCowOrderUid(uid); } catch { return null; }
  const status = typeof rec.status === 'string' ? rec.status as CowRemoteStatus : null;
  if (!status || !VALID_STATUSES.has(status)) return null;
  const sellToken = typeof rec.sellToken === 'string' ? rec.sellToken.trim().toLowerCase() : '';
  const buyToken = typeof rec.buyToken === 'string' ? rec.buyToken.trim().toLowerCase() : '';
  const owner = typeof rec.owner === 'string' ? rec.owner.trim().toLowerCase() : '';
  const onchainUser = typeof rec.onchainUser === 'string' ? rec.onchainUser.toLowerCase() : undefined;
  const receiver = rec.receiver == null ? null : typeof rec.receiver === 'string' ? rec.receiver.toLowerCase() : '';
  const settlementContract = typeof rec.settlementContract === 'string' ? rec.settlementContract.toLowerCase() : '';
  const address = /^0x[0-9a-f]{40}$/;
  if (!address.test(sellToken) || !address.test(buyToken) || owner !== parts.owner || rec.validTo !== parts.validTo
      || (receiver !== null && !address.test(receiver)) || !address.test(settlementContract)
      || (rec.onchainUser != null && (!onchainUser || !address.test(onchainUser)))) {
    return null;
  }
  const sellAmount = bigIntStr(rec.sellAmount);
  const buyAmount = bigIntStr(rec.buyAmount);
  // 禁止对已成交量静默回退为 '0'，防止 API 缺字段时将已成交单误判为零成交终态
  const executedSellAmount = bigIntStr(rec.executedSellAmount);
  const executedBuyAmount = bigIntStr(rec.executedBuyAmount);
  const executedSellAmountBeforeFees = bigIntStr(rec.executedSellAmountBeforeFees);
  const executedFeeAmount = bigIntStr(rec.executedFeeAmount);
  const feeAmount = bigIntStr(rec.feeAmount);
  if (typeof rec.appData !== 'string' || !rec.appData) return null;
  const appDataHash = /^0x[\da-f]{64}$/i.test(rec.appData) ? rec.appData.toLowerCase() : computeAppDataHash(rec.appData);
  if (rec.appDataHash !== undefined && (typeof rec.appDataHash !== 'string' || rec.appDataHash.toLowerCase() !== appDataHash)) return null;
  const validTo = typeof rec.validTo === 'number' && Number.isSafeInteger(rec.validTo) && rec.validTo > 0 ? rec.validTo : null;
  if (!sellAmount || !buyAmount || !executedSellAmount || !executedBuyAmount || !executedSellAmountBeforeFees || !executedFeeAmount || !feeAmount || validTo === null
      || (rec.kind !== 'sell' && rec.kind !== 'buy') || typeof rec.partiallyFillable !== 'boolean' || typeof rec.signingScheme !== 'string'
      || (rec.sellTokenBalance !== undefined && typeof rec.sellTokenBalance !== 'string')
      || (rec.buyTokenBalance !== undefined && typeof rec.buyTokenBalance !== 'string')) {
    return null;
  }
  return {
    uid,
    owner,
    onchainUser,
    receiver,
    sellToken,
    buyToken,
    sellAmount,
    buyAmount,
    executedSellAmount,
    executedBuyAmount,
    executedSellAmountBeforeFees,
    executedFeeAmount,
    validTo,
    kind: rec.kind,
    partiallyFillable: rec.partiallyFillable,
    signingScheme: rec.signingScheme,
    signature: typeof rec.signature === 'string' ? rec.signature.toLowerCase() : undefined,
    sellTokenBalance: rec.sellTokenBalance ?? 'erc20',
    buyTokenBalance: rec.buyTokenBalance ?? 'erc20',
    settlementContract,
    appDataHash,
    feeAmount,
    status,
    creationDate: typeof rec.creationDate === 'string' ? rec.creationDate : null,
  };
}

/** 核对 Vault 证书结构体编码并提取 epoch、validFrom 与 operator 签名（兼容 v2 608B 含 validFrom 与旧版 v1 576B）。 */
export function parseVaultCowCertificate(remote: CowRemoteOrder): {
  orderDigest: string;
  operatorSig: string;
  epoch: bigint;
  validFrom: number;
  certVersion: 1 | 2;
} {
  const orderDigest = unpackCowOrderUid(remote.uid).orderDigest;
  const sig = remote.signature?.toLowerCase() ?? '';
  if (remote.signingScheme === 'eip1271' && /^0x[0-9a-f]{1216}$/.test(sig)) {
    const epoch = BigInt('0x' + sig.slice(2 + 12 * 64, 2 + 13 * 64));
    const validFromBig = BigInt('0x' + sig.slice(2 + 13 * 64, 2 + 14 * 64));
    const operatorSig = '0x' + sig.slice(2 + 16 * 64, 2 + 16 * 64 + 130);
    if (epoch > 0n && validFromBig <= 0xffffffffn) {
      const validFrom = Number(validFromBig);
      const expected = encodeVaultEip1271Signature({
        sellToken: remote.sellToken,
        buyToken: remote.buyToken,
        receiver: remote.owner,
        sellAmount: BigInt(remote.sellAmount),
        buyAmount: BigInt(remote.buyAmount),
        validTo: remote.validTo,
        appData: remote.appDataHash,
      }, epoch, operatorSig, validFrom);
      if (sig === expected) return { orderDigest, operatorSig, epoch, validFrom, certVersion: 2 };
    }
  }
  if (remote.signingScheme === 'eip1271' && /^0x[0-9a-f]{1152}$/.test(sig)) {
    const epoch = BigInt('0x' + sig.slice(2 + 12 * 64, 2 + 13 * 64));
    const operatorSig = '0x' + sig.slice(2 + 15 * 64, 2 + 15 * 64 + 130);
    const expected = encodeVaultV1Eip1271Signature({
      sellToken: remote.sellToken,
      buyToken: remote.buyToken,
      receiver: remote.owner,
      sellAmount: BigInt(remote.sellAmount),
      buyAmount: BigInt(remote.buyAmount),
      validTo: remote.validTo,
      appData: remote.appDataHash,
    }, epoch, operatorSig);
    if (epoch > 0n && sig === expected) return { orderDigest, operatorSig, epoch, validFrom: 0, certVersion: 1 };
  }
  throw new CowApiError('uncertain', 'CoW 签名字节、Vault 证书条款或 epoch 无法核实');
}

/** 提取 EOA 签名或核对完整的 Vault 证书编码，返回其签署的域摘要及代次（Vault 订单须传入当前金库自定义 EIP-712 域）。 */
export function apyxCowApproval(remote: CowRemoteOrder, vaultDomain?: VaultDomainIdentity) {
  const digest = unpackCowOrderUid(remote.uid).orderDigest;
  const sig = remote.signature?.toLowerCase() ?? '';
  if (remote.signingScheme === 'eip712' && /^0x[0-9a-f]{130}$/.test(sig)) return { digest, sig, epoch: null };
  if (remote.signingScheme === 'eip1271') {
    if (!vaultDomain) throw new CowApiError('uncertain', 'Vault 订单核验缺少金库自定义 EIP-712 域配置');
    const cert = parseVaultCowCertificate(remote);
    const approvalDigest = cert.certVersion === 2
      ? computeVaultOrderApprovalDigest(
        remote.owner,
        cert.orderDigest,
        cert.epoch,
        vaultDomain.domainName,
        vaultDomain.domainVersion,
        ETH_MAINNET_CHAIN_ID,
        cert.validFrom,
      )
      : computeVaultV1OrderApprovalDigest(
        remote.owner,
        cert.orderDigest,
        cert.epoch,
        vaultDomain.domainName,
        vaultDomain.domainVersion,
        ETH_MAINNET_CHAIN_ID,
      );
    return {
      digest: hexOf(approvalDigest),
      sig: cert.operatorSig,
      epoch: cert.epoch,
    };
  }
  throw new CowApiError('uncertain', 'CoW 签名字节、Vault 证书条款或 epoch 无法核实');
}

/** 历史核对不重新执行签单时的 TTL 检查；有效期和显式 receiver 均已签入 UID。 */
export function verifyApyxCowOrder(
  remote: CowRemoteOrder, owner: string, scheme: CowSigningScheme, local?: ApyxCowOrderRecord,
): void {
  const wallet = owner.toLowerCase();
  const usdc = APYX_CONTRACTS.usdc.toLowerCase();
  const apx = APYX_CONTRACTS.apxUsd.toLowerCase();
  const apy = APYX_CONTRACTS.apyUsd.toLowerCase();
  const buyBase = remote.sellToken === usdc && (remote.buyToken === apx || remote.buyToken === apy);
  const sellBase = (remote.sellToken === apx || remote.sellToken === apy) && remote.buyToken === usdc;
  if ((!buyBase && !sellBase)
      || remote.owner !== wallet || remote.receiver !== wallet || remote.signingScheme !== scheme
      || remote.settlementContract !== COW_CONTRACTS.settlement.toLowerCase()
      || remote.kind !== 'sell' || remote.partiallyFillable !== false || BigInt(remote.feeAmount) !== 0n
      || remote.sellTokenBalance !== 'erc20' || remote.buyTokenBalance !== 'erc20') {
    throw new CowApiError('uncertain', 'CoW 回报的交易对、交易主体、收款地址或签名条款不一致');
  }
  const sellAmount = BigInt(remote.sellAmount);
  const buyAmount = BigInt(remote.buyAmount);
  if (sellAmount <= 0n || buyAmount <= 0n) throw new CowApiError('uncertain', 'CoW 签名数量无效');
  const digest = computeCowOrderDigest(hashCowOrderStruct({ ...remote, receiver: wallet, sellAmount, buyAmount }));
  if (remote.uid !== packCowOrderUid(digest, wallet, remote.validTo)) {
    throw new CowApiError('uncertain', 'CoW 回报签名字段与订单 UID 摘要不一致');
  }
  if (local?.walletMode === 'vault' && local.vaultEpoch !== null && parseVaultCowCertificate(remote).epoch.toString() !== local.vaultEpoch) {
    throw new CowApiError('uncertain', 'CoW 回报 Vault 签名 epoch 与本地下单意图不一致');
  }
  if (local && (remote.uid !== local.orderUid || remote.validTo !== local.validTo || local.mode !== 'live'
      || local.signingScheme !== scheme || (local.walletMode === 'vault' && local.vaultAddress?.toLowerCase() !== wallet)
      || (local.walletMode === 'eoa' && (local.vaultAddress !== null || (local.operatorAddress !== null && local.operatorAddress.toLowerCase() !== wallet)))
      || local.side !== (buyBase ? 'buy_apx' : 'sell_apx') || local.sellToken.toLowerCase() !== remote.sellToken
      || local.buyToken.toLowerCase() !== remote.buyToken || sellAmount !== BigInt(local.sellAmountRaw) || buyAmount !== BigInt(local.buyAmountRaw))) {
    throw new CowApiError('uncertain', 'CoW 回报的身份、有效期或签名数量与本地订单意图不一致');
  }
}

/** GPv2 FOK sell 的 sellAmount 全额划出，executedBuyAmount 为实际到账。动态 executedFee 已反映在收付中。 */
export function verifyApyxCowExecution(remote: CowRemoteOrder): void {
  const sold = BigInt(remote.executedSellAmount);
  const bought = BigInt(remote.executedBuyAmount);
  // BeforeFees 只扣除旧式签名手续费。Apyx 签名 feeAmount=0，与现代动态执行费是两个独立字段。
  if (BigInt(remote.executedFeeAmount) !== 0n || BigInt(remote.executedSellAmountBeforeFees) !== sold) {
    throw new CowApiError('uncertain', 'CoW 累计卖量与签名手续费口径不一致');
  }
  if (remote.status === 'fulfilled') {
    if (sold !== BigInt(remote.sellAmount) || bought < BigInt(remote.buyAmount)) {
      throw new CowApiError('uncertain', 'CoW 已成交回报不满足 FOK 全额卖出或最低买入量');
    }
  } else if (sold !== 0n || bought !== 0n || remote.status === 'presignaturePending') {
    throw new CowApiError('uncertain', 'CoW 状态与 FOK 成交量或签名方式不一致');
  }
}

async function readErrorBody(response: Response, signal: AbortSignal): Promise<{ errorType: string | null; description: string | null }> {
  try {
    const data = await readJsonResponse(response, { maxBytes: 32 * 1024, signal }) as { errorType?: unknown; description?: unknown };
    return {
      errorType: typeof data?.errorType === 'string' ? data.errorType.slice(0, 64) : null,
      description: typeof data?.description === 'string' ? data.description.slice(0, 160) : null,
    };
  } catch {
    return { errorType: null, description: null };
  }
}

export function createCowClient(options: CowClientOptions = {}): CowClient {
  const baseUrl = (options.baseUrl ?? COW_API_BASE).replace(/\/+$/, '');
  const fetchImpl = createKeepAliveFetch(options.fetchImpl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function requestJson(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: unknown | undefined,
    signal?: AbortSignal,
    allowNotFound = false,
  ): Promise<unknown> {
    const reqSignal = anySignal([signal], timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
        ? `CoW API 请求超时（${timeoutMs}ms）`
        : 'CoW API 网络连接失败';
      throw new CowApiError('uncertain', msg);
    }

    if (allowNotFound && response.status === 404) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return ORDER_NOT_FOUND;
    }

    if (!response.ok) {
      const errInfo = await readErrorBody(response, reqSignal);
      const suffix = [errInfo.errorType, errInfo.description].filter(Boolean).join(': ');
      if (method === 'POST' && errInfo.errorType === 'DuplicatedOrder') {
        throw new CowApiError('uncertain', 'CoW 相同 UID 的订单已经存在，等待核单（DuplicatedOrder）', { httpStatus: response.status, errorType: errInfo.errorType });
      }
      if (response.status === 429) {
        throw new CowApiError('rate_limited', `CoW API 限流（HTTP 429）${suffix ? ` ${suffix}` : ''}`, { httpStatus: 429, errorType: errInfo.errorType });
      }
      if (response.status === 408 || response.status >= 500) {
        throw new CowApiError('uncertain', `CoW API 服务异常（HTTP ${response.status}）${suffix ? ` ${suffix}` : ''}`, { httpStatus: response.status, errorType: errInfo.errorType });
      }
      if (response.status === 404) {
        throw new CowApiError('not_found', `CoW API 未找到对象（HTTP 404）${suffix ? ` ${suffix}` : ''}`, { httpStatus: 404, errorType: errInfo.errorType });
      }
      throw new CowApiError('rejected', `CoW API 拒绝请求（HTTP ${response.status}）${suffix ? ` ${suffix}` : ''}`, { httpStatus: response.status, errorType: errInfo.errorType });
    }

    if (response.status === 204) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return undefined;
    }
    try {
      return await readJsonResponse(response, { maxBytes: MAX_COW_BYTES, signal: reqSignal });
    } catch (error) {
      if (signal?.aborted) throw error;
      const msg = error instanceof ExchangeResponseError && error.code === 'response_limit'
        ? 'CoW API 响应超过大小上限'
        : 'CoW API 响应 JSON 解析失败';
      throw new CowApiError('uncertain', msg, { httpStatus: response.status });
    }
  }

  return {
    async postOrder(payload, expectedUid, signal): Promise<string> {
      const expected = expectedUid.toLowerCase();
      const result = await requestJson('POST', '/api/v1/orders', payload, signal);
      if (typeof result !== 'string') {
        throw new CowApiError('uncertain', 'CoW 建单返回格式无效（非 orderUid 字符串）');
      }
      const returned = result.trim().toLowerCase();
      if (returned !== expected) {
        throw new CowApiError('uncertain', 'CoW 建单返回的 orderUid 与本地签名摘要不一致，需查单核对');
      }
      return returned;
    },

    async getOrder(orderUid, signal): Promise<CowRemoteOrder | null> {
      const normalized = orderUid.toLowerCase();
      unpackCowOrderUid(normalized);
      const raw = await requestJson('GET', `/api/v1/orders/${encodeURIComponent(normalized)}`, undefined, signal, true);
      if (raw === ORDER_NOT_FOUND) return null;
      const parsed = parseRemoteOrder(raw);
      if (!parsed || parsed.uid !== normalized) {
        throw new CowApiError('uncertain', 'CoW 查单返回结构异常或 orderUid 不匹配');
      }
      const scheme = parsed.signingScheme;
      if (scheme !== 'eip712' && scheme !== 'eip1271') throw new CowApiError('uncertain', 'CoW 查单签名方式不属于 Apyx');
      verifyApyxCowOrder(parsed, parsed.owner, scheme);
      verifyApyxCowExecution(parsed);
      return parsed;
    },

    async listAccountOrders(owner, { limit = 50, offset = 0 } = {}, signal): Promise<CowRemoteOrder[]> {
      const normalized = owner.trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(normalized)) throw new Error('无效的钱包地址');
      const clampedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      const clampedOffset = Math.max(0, Math.trunc(offset));
      const raw = await requestJson(
        'GET',
        `/api/v1/account/${normalized}/orders?limit=${clampedLimit}&offset=${clampedOffset}`,
        undefined,
        signal,
      );
      if (!Array.isArray(raw)) {
        throw new CowApiError('uncertain', 'CoW 账户订单列表返回非数组');
      }
      const orders: CowRemoteOrder[] = [];
      for (const item of raw) {
        const parsed = parseRemoteOrder(item);
        if (!parsed || (parsed.owner !== normalized && parsed.onchainUser !== normalized)) {
          throw new CowApiError('uncertain', 'CoW 账户订单列表包含结构或交易主体不一致的记录');
        }
        orders.push(parsed);
      }
      return orders;
    },

    async cancelOrders(payload, signal): Promise<void> {
      // CoW OrderBook DELETE /api/v1/orders 仅支持 ECDSA（eip712/ethsign），Vault eip1271 订单必须走链上作废。
      if ((payload as { signingScheme?: unknown }).signingScheme !== 'eip712') {
        throw new CowApiError('rejected', 'CoW 链下撤单仅支持 EOA eip712，Vault eip1271 订单须链上作废');
      }
      await requestJson('DELETE', '/api/v1/orders', payload, signal);
    },

    async getQuote(req, signal): Promise<CowQuoteResponse | null> {
      const sellToken = req.sellToken.trim().toLowerCase();
      const buyToken = req.buyToken.trim().toLowerCase();
      const from = req.from.trim().toLowerCase();
      const receiver = req.receiver.trim().toLowerCase();
      const addrRe = /^0x[0-9a-f]{40}$/;
      if (!addrRe.test(sellToken) || !addrRe.test(buyToken) || !addrRe.test(from) || !addrRe.test(receiver)) {
        throw new Error('CoW quote 请求地址格式无效');
      }
      if (!/^\d{1,78}$/.test(req.sellAmountBeforeFee) || BigInt(req.sellAmountBeforeFee) <= 0n) {
        throw new Error('CoW quote sellAmountBeforeFee 须为正整数');
      }
      const appData = req.appData ?? COW_DEFAULT_APP_DATA;
      const appDataHash = (req.appDataHash ?? computeAppDataHash(appData)).toLowerCase();
      let raw: unknown;
      try {
        raw = await requestJson('POST', '/api/v1/quote', {
          sellToken,
          buyToken,
          from,
          receiver,
          sellAmountBeforeFee: req.sellAmountBeforeFee,
          kind: 'sell',
          sellTokenBalance: 'erc20',
          buyTokenBalance: 'erc20',
          partiallyFillable: false,
          signingScheme: req.signingScheme,
          priceQuality: req.priceQuality ?? 'fast',
          appData,
          appDataHash,
        }, signal, true);
      } catch (error) {
        if (error instanceof CowApiError && (error.kind === 'not_found' || error.kind === 'rejected')) {
          return null;
        }
        throw error;
      }
      if (raw === ORDER_NOT_FOUND || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const root = raw as Record<string, unknown>;
      const q = root.quote;
      if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
      const qr = q as Record<string, unknown>;
      const qSellToken = typeof qr.sellToken === 'string' ? qr.sellToken.trim().toLowerCase() : '';
      const qBuyToken = typeof qr.buyToken === 'string' ? qr.buyToken.trim().toLowerCase() : '';
      const qSell = bigIntStr(qr.sellAmount);
      const qBuy = bigIntStr(qr.buyAmount);
      const qFee = bigIntStr(qr.feeAmount);
      const qValidTo = typeof qr.validTo === 'number' && Number.isSafeInteger(qr.validTo) && qr.validTo > 0 ? qr.validTo : null;
      if (qSellToken !== sellToken || qBuyToken !== buyToken || !qSell || !qBuy || !qFee || qValidTo === null) return null;
      if (BigInt(qSell) <= 0n || BigInt(qBuy) <= 0n) return null;
      return {
        sellToken: qSellToken,
        buyToken: qBuyToken,
        sellAmount: qSell,
        buyAmount: qBuy,
        feeAmount: qFee,
        validTo: qValidTo,
        verified: root.verified === true,
      };
    },
  };
}
