// Apyx apyUSD 单块原子循环贷多 Builder 私有 Bundle / 私有交易扇出与 Flashbots EIP-191 签名（R3，L206）。
// 安全铁律：
// 1) bundle / private_tx 模式若全部 Builder 失败，严格返回 acceptedCount = 0，绝不静默滑落到公开内存池（防夹子/失败 Gas）；
// 2) public_rpc 模式仅在用户显式选择时走主 RPC eth_sendRawTransaction；
// 3) 零外部运行时依赖，使用与 src/mev/codec.ts 相同的底层 keccak256 / secp256k1 签名原语，所有错误与日志绝不泄露私钥或端点凭据。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { addressOf, keccak256, signDigest } from '../aster/eip712.ts';
import { concatBytes, hexOf, isHex, toQuantity, type Hex } from '../mev/codec.ts';
import { RpcError, type RpcClient } from '../mev/rpc.ts';
import type { FetchImpl } from './rpc.ts';
import {
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validBuilderUrl,
  type FlashLoopSubmitMode,
} from './flash-loop-types.ts';

export const DEFAULT_BUILDER_TIMEOUT_MS = 4_000;
const MAX_BUILDER_RESPONSE_BYTES = 256 * 1024;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

/**
 * 标准 EIP-191 personal_sign（"\x19Ethereum Signed Message:\n" + len(msg) || msg），
 * 使用零依赖 RFC 6979 secp256k1，与 ethers.Wallet.signMessage 逐字节一致。
 */
export function eip191PersonalSign(message: string | Uint8Array, privateKey: string): Hex {
  const payload = typeof message === 'string' ? utf8(message) : message;
  const prefix = utf8(`\x19Ethereum Signed Message:\n${payload.length}`);
  const digest = keccak256(concatBytes(prefix, payload));
  return signDigest(digest, privateKey);
}

export interface FlashbotsSignatureResult {
  address: string;
  bodyHash: Hex;
  signature: Hex;
  headerValue: string;
}

/**
 * 严格按 Flashbots / Titan / Beaverbuild 规范构造 X-Flashbots-Signature：
 * 1) bodyHash = "0x" + keccak256(utf8(bodyJson)).hex()（66 字节 ASCII 十六进制串）
 * 2) signature = EIP-191 personal_sign(bodyHash, identityPrivateKey)
 * 3) headerValue = "<identityAddress>:<signature>"
 */
export function signFlashbotsBody(bodyJson: string, identityPrivateKey: string): FlashbotsSignatureResult {
  if (typeof bodyJson !== 'string') throw new TypeError('bodyJson 须为字符串');
  const address = addressOf(identityPrivateKey);
  const bodyHash = hexOf(keccak256(utf8(bodyJson)));
  const signature = eip191PersonalSign(bodyHash, identityPrivateKey);
  return {
    address,
    bodyHash,
    signature,
    headerValue: `${address}:${signature}`,
  };
}

export type BuilderSubmissionDisposition = 'accepted' | 'rejected' | 'unknown';

export interface BuilderEndpointResult {
  endpointLabel: string;
  method: string;
  targetBlockNumber: number | null;
  accepted: boolean;
  /** 严格区分受理 / 确定性拒绝 / 传输或服务端不确定（超时、断连、408/429/5xx、解析异常）。 */
  disposition: BuilderSubmissionDisposition;
  httpStatus: number | null;
  bundleHash: string | null;
  txHash: string | null;
  latencyMs: number;
  error: string | null;
}

export interface SubmitFlashLoopTxParams {
  rawTx: Hex;
  txHash: Hex;
  targetBlockNumber: number;
  submitMode: FlashLoopSubmitMode;
  builderEndpoints?: readonly string[];
  identityPrivateKey?: string;
  fallbackRpc?: RpcClient;
  replacementUuid?: string;
  /** 可选多块连续扇出跨度（1–5，默认 1 仅打 targetBlockNumber；设为 2 时同时瞄准 N 和 N+1）。 */
  blockSpan?: number;
  timeoutMs?: number;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}

export interface SubmitFlashLoopTxResult {
  ok: boolean;
  submitMode: FlashLoopSubmitMode;
  txHash: Hex;
  targetBlockNumber: number;
  acceptedCount: number;
  attemptedCount: number;
  /** 请求在发出任何网络投递前即被本地校验拦截（attemptedCount === 0），交易绝不可能在链上在途。 */
  notSent: boolean;
  /** 任一通道出现超时/断连/408/429/5xx/-32603/already known/未知错误等不确定结果时为 true，调用方须保留 inflight 走链上权威对账。 */
  hasUnknownOutcome: boolean;
  /** 未发出任何请求（notSent）或全部已发通道均命中确定性未入池拒绝白名单时为 true，可安全回退 rejected。 */
  allDeterministicRejected: boolean;
  results: BuilderEndpointResult[];
  error: string | null;
}

const UNCERTAIN_RPC_ERROR_RE = /\b(already known|known transaction|already imported|already exists|timeout|timed out|context deadline exceeded|deadline exceeded|eof|connection reset|rate.?limit|too many requests|internal error|service unavailable|temporarily unavailable|try again)\b/i;

const DETERMINISTIC_REJECT_RE = /\b(nonce too low|nonce too high|insufficient funds|replacement (?:transaction )?underpriced|intrinsic gas too low|gas too low|exceeds block gas limit|max fee per gas less than block base fee|fee cap less than block base fee|max priority fee per gas higher than max fee per gas|invalid sender|invalid signature|bad signature|signature verification failed|invalid x-flashbots-signature|unauthorized|forbidden|execution reverted|simulation reverted|simulation failed|bundle reverted|tx reverted|transaction reverted|evm revert|invalid transaction|invalid raw transaction|invalid bundle|oversized data|tx type not supported|chain id mismatch|invalid chain id|txs cannot be empty|block already passed|past block|block too old)\b|(?:\b(?:block number|target block)\b.*\bpast\b)|\brlp:/i;

/** 保守白名单判确定性拒绝（对照 src/apyx/wallet.ts broadcastSignedTransaction）：仅明确未入池错才标 rejected，其余一律 unknown。 */
function isDeterministicJsonRpcReject(code: unknown, message: string): boolean {
  if (typeof code === 'number') {
    if (code === -32603 || code === 408 || code === 429 || (code >= 500 && code < 600) || code === -32005) {
      return false;
    }
  }
  if (UNCERTAIN_RPC_ERROR_RE.test(message)) return false;
  if (code === -32600 || code === -32601 || code === -32602) return true;
  return DETERMINISTIC_REJECT_RE.test(message);
}

function isDeterministicHttpReject(httpStatus: number, detail: string): boolean {
  if (UNCERTAIN_RPC_ERROR_RE.test(detail)) return false;
  return httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429;
}

function summarizeSubmitFlags(results: readonly BuilderEndpointResult[]): {
  acceptedCount: number;
  hasUnknownOutcome: boolean;
  allDeterministicRejected: boolean;
} {
  const acceptedCount = results.filter(r => r.accepted).length;
  const hasUnknownOutcome = results.some(r => r.disposition === 'unknown');
  const allDeterministicRejected = results.length > 0 && results.every(r => r.disposition === 'rejected');
  return { acceptedCount, hasUnknownOutcome, allDeterministicRejected };
}

function extractBundleHash(result: unknown): string | null {
  if (typeof result === 'string' && result.trim().length > 0) return result.trim();
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.bundleHash === 'string' && rec.bundleHash.trim().length > 0) return rec.bundleHash.trim();
    if (typeof rec.hash === 'string' && rec.hash.trim().length > 0) return rec.hash.trim();
  }
  return null;
}

function extractTxHash(result: unknown, fallbackTxHash: string): string | null {
  if (typeof result === 'string' && HASH_RE.test(result.trim())) return result.trim().toLowerCase();
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.txHash === 'string' && HASH_RE.test(rec.txHash.trim())) return rec.txHash.trim().toLowerCase();
  }
  return fallbackTxHash.toLowerCase();
}

async function postBuilderJsonRpc(params: {
  url: string;
  method: string;
  rpcParams: readonly unknown[];
  targetBlockNumber: number | null;
  identityPrivateKey?: string;
  requireSignature: boolean;
  fallbackTxHash: string;
  timeoutMs: number;
  fetchImpl: FetchImpl;
  signal?: AbortSignal;
  now: () => number;
}): Promise<BuilderEndpointResult> {
  const endpointLabel = sanitizeEndpointLabel(params.url);
  const startedAt = params.now();
  const signal = anySignal([params.signal], params.timeoutMs);

  if (!params.identityPrivateKey && params.requireSignature) {
    return {
      endpointLabel,
      method: params.method,
      targetBlockNumber: params.targetBlockNumber,
      accepted: false,
      disposition: 'rejected',
      httpStatus: null,
      bundleHash: null,
      txHash: null,
      latencyMs: Math.max(0, params.now() - startedAt),
      error: '该 Builder 端点强制要求 X-Flashbots-Signature，缺少 identityPrivateKey',
    };
  }

  try {
    const bodyJson = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: params.method,
      params: params.rpcParams,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (params.identityPrivateKey) {
      headers['X-Flashbots-Signature'] = signFlashbotsBody(bodyJson, params.identityPrivateKey).headerValue;
    }

    const res = await params.fetchImpl(params.url, {
      method: 'POST',
      headers,
      body: bodyJson,
      signal,
      redirect: 'error',
    });

    const httpStatus = res.status;
    if (!res.ok) {
      let detail = `HTTP ${httpStatus}`;
      try {
        const errBody = await readJsonResponse(res, { maxBytes: 16 * 1024, signal }) as { error?: { message?: unknown } };
        if (typeof errBody?.error?.message === 'string' && errBody.error.message.trim()) {
          detail = `HTTP ${httpStatus}: ${errBody.error.message.trim()}`;
        }
      } catch {
        await res.body?.cancel().catch(() => undefined);
      }
      return {
        endpointLabel,
        method: params.method,
        targetBlockNumber: params.targetBlockNumber,
        accepted: false,
        disposition: isDeterministicHttpReject(httpStatus, detail) ? 'rejected' : 'unknown',
        httpStatus,
        bundleHash: null,
        txHash: null,
        latencyMs: Math.max(0, params.now() - startedAt),
        error: sanitizeFlashLoopError(detail),
      };
    }

    const body = await readJsonResponse(res, { maxBytes: MAX_BUILDER_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Builder JSON-RPC 应答格式无效');
    }
    if (body.error && typeof body.error === 'object') {
      const errObj = body.error as { code?: unknown; message?: unknown };
      const msg = typeof errObj.message === 'string' ? errObj.message : 'Builder 拒绝请求';
      const codePrefix = typeof errObj.code === 'number' ? `[${errObj.code}] ` : '';
      const deterministicReject = isDeterministicJsonRpcReject(errObj.code, msg);
      return {
        endpointLabel,
        method: params.method,
        targetBlockNumber: params.targetBlockNumber,
        accepted: false,
        disposition: deterministicReject ? 'rejected' : 'unknown',
        httpStatus,
        bundleHash: null,
        txHash: null,
        latencyMs: Math.max(0, params.now() - startedAt),
        error: sanitizeFlashLoopError(`${codePrefix}${msg}`),
      };
    }
    if (body.result === undefined) {
      throw new Error('Builder JSON-RPC 应答缺少 result');
    }

    const isBundle = params.method === 'eth_sendBundle';
    return {
      endpointLabel,
      method: params.method,
      targetBlockNumber: params.targetBlockNumber,
      accepted: true,
      disposition: 'accepted',
      httpStatus,
      bundleHash: isBundle ? extractBundleHash(body.result) : null,
      txHash: isBundle ? params.fallbackTxHash.toLowerCase() : extractTxHash(body.result, params.fallbackTxHash),
      latencyMs: Math.max(0, params.now() - startedAt),
      error: null,
    };
  } catch (error) {
    return {
      endpointLabel,
      method: params.method,
      targetBlockNumber: params.targetBlockNumber,
      accepted: false,
      disposition: 'unknown',
      httpStatus: null,
      bundleHash: null,
      txHash: null,
      latencyMs: Math.max(0, params.now() - startedAt),
      error: sanitizeFlashLoopError(error),
    };
  }
}

function privateTxCallForEndpoint(
  url: string,
  rawTx: Hex,
  maxBlockNumber: number,
): { method: string; rpcParams: readonly unknown[]; requireSignature: boolean } {
  const host = sanitizeEndpointLabel(url).toLowerCase();
  if (host === 'relay.flashbots.net' || host.endsWith('.relay.flashbots.net')) {
    return {
      method: 'eth_sendPrivateTransaction',
      rpcParams: [{ tx: rawTx, maxBlockNumber: toQuantity(maxBlockNumber) }],
      requireSignature: true,
    };
  }
  if (host.includes('titanbuilder.xyz')) {
    // 主网实证：Titan eth_sendPrivateTransaction 仅接收 [{ tx }]，不接受 maxBlockNumber
    return {
      method: 'eth_sendPrivateTransaction',
      rpcParams: [{ tx: rawTx }],
      requireSignature: false,
    };
  }
  // Beaverbuild / Flashbots Protect / 兼容私有 RPC
  return {
    method: 'eth_sendPrivateRawTransaction',
    rpcParams: [rawTx],
    requireSignature: false,
  };
}

/**
 * 按配置提交通道发送已签名交易：
 * - bundle：并发向全部配置的 Builder 发送 eth_sendBundle（附 X-Flashbots-Signature）；全部失败直接返回 acceptedCount = 0，绝不回落公开内存池；
 * - private_tx：并发向全部配置的私有端点发送 eth_sendPrivateTransaction / eth_sendPrivateRawTransaction；绝不回落公开内存池；
 * - public_rpc：仅用户显式启用时走 fallbackRpc 的 eth_sendRawTransaction。
 */
export async function submitFlashLoopTransaction(params: SubmitFlashLoopTxParams): Promise<SubmitFlashLoopTxResult> {
  const now = params.now ?? Date.now;
  const fetchImpl: FetchImpl = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;

  const emptyFailure = (txHash: Hex, error: string): SubmitFlashLoopTxResult => ({
    ok: false,
    submitMode: params.submitMode,
    txHash,
    targetBlockNumber: params.targetBlockNumber,
    acceptedCount: 0,
    attemptedCount: 0,
    notSent: true,
    hasUnknownOutcome: false,
    allDeterministicRejected: true,
    results: [],
    error,
  });

  if (!isHex(params.rawTx) || params.rawTx.length < 10) {
    return emptyFailure(params.txHash, 'rawTx 须为有效的十六进制已签名交易');
  }
  if (!HASH_RE.test(params.txHash)) {
    return emptyFailure(params.txHash, 'txHash 格式无效');
  }
  const normalizedHash = params.txHash.toLowerCase();
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) {
    return emptyFailure(normalizedHash, 'targetBlockNumber 须为正整数');
  }
  if (!Number.isSafeInteger(blockSpan) || blockSpan < 1 || blockSpan > 5) {
    return emptyFailure(normalizedHash, 'blockSpan 须为 1 至 5 的整数');
  }

  if (params.submitMode === 'public_rpc') {
    if (!params.fallbackRpc) {
      return emptyFailure(normalizedHash, 'public_rpc 模式缺少 fallbackRpc');
    }
    const startedAt = now();
    try {
      const rpcResult = await params.fallbackRpc.request('eth_sendRawTransaction', [params.rawTx], timeoutMs);
      const returnedHash = typeof rpcResult === 'string' && HASH_RE.test(rpcResult)
        ? rpcResult.toLowerCase()
        : normalizedHash;
      const entry: BuilderEndpointResult = {
        endpointLabel: 'public-rpc',
        method: 'eth_sendRawTransaction',
        targetBlockNumber: params.targetBlockNumber,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: null,
        txHash: returnedHash,
        latencyMs: Math.max(0, now() - startedAt),
        error: null,
      };
      return {
        ok: true,
        submitMode: 'public_rpc',
        txHash: returnedHash,
        targetBlockNumber: params.targetBlockNumber,
        acceptedCount: 1,
        attemptedCount: 1,
        notSent: false,
        hasUnknownOutcome: false,
        allDeterministicRejected: false,
        results: [entry],
        error: null,
      };
    } catch (error) {
      const msg = sanitizeFlashLoopError(error);
      const deterministicReject = error instanceof RpcError && isDeterministicJsonRpcReject(error.code, error.message);
      const entry: BuilderEndpointResult = {
        endpointLabel: 'public-rpc',
        method: 'eth_sendRawTransaction',
        targetBlockNumber: params.targetBlockNumber,
        accepted: false,
        disposition: deterministicReject ? 'rejected' : 'unknown',
        httpStatus: deterministicReject ? 200 : null,
        bundleHash: null,
        txHash: null,
        latencyMs: Math.max(0, now() - startedAt),
        error: msg,
      };
      const flags = summarizeSubmitFlags([entry]);
      return {
        ok: false,
        submitMode: 'public_rpc',
        txHash: normalizedHash,
        targetBlockNumber: params.targetBlockNumber,
        acceptedCount: flags.acceptedCount,
        attemptedCount: 1,
        notSent: false,
        hasUnknownOutcome: flags.hasUnknownOutcome,
        allDeterministicRejected: flags.allDeterministicRejected,
        results: [entry],
        error: msg,
      };
    }
  }

  // bundle 与 private_tx 模式：严禁使用 fallbackRpc！
  const endpoints = (params.builderEndpoints ?? []).map(u => u.trim()).filter(Boolean);
  if (endpoints.length === 0) {
    return emptyFailure(normalizedHash, `${params.submitMode} 模式未配置任何 Builder 端点`);
  }
  for (const url of endpoints) {
    if (!validBuilderUrl(url)) {
      return emptyFailure(normalizedHash, `Builder 端点不合法（仅允许纯净源站 https://<host>）：${sanitizeEndpointLabel(url)}`);
    }
  }

  if (params.submitMode === 'bundle') {
    if (!params.identityPrivateKey) {
      return emptyFailure(normalizedHash, 'bundle 模式缺少 identityPrivateKey，无法签发 X-Flashbots-Signature');
    }
    try {
      addressOf(params.identityPrivateKey);
    } catch {
      return emptyFailure(normalizedHash, 'identityPrivateKey 格式无效');
    }

    const tasks: Array<Promise<BuilderEndpointResult>> = [];
    for (let offset = 0; offset < blockSpan; offset++) {
      const blockNum = params.targetBlockNumber + offset;
      const bundleParam: Record<string, unknown> = {
        txs: [params.rawTx],
        blockNumber: toQuantity(blockNum),
      };
      if (params.replacementUuid) bundleParam.replacementUuid = params.replacementUuid;
      for (const url of endpoints) {
        tasks.push(postBuilderJsonRpc({
          url,
          method: 'eth_sendBundle',
          rpcParams: [bundleParam],
          targetBlockNumber: blockNum,
          identityPrivateKey: params.identityPrivateKey,
          requireSignature: true,
          fallbackTxHash: normalizedHash,
          timeoutMs,
          fetchImpl,
          signal: params.signal,
          now,
        }));
      }
    }

    const results = await Promise.all(tasks);
    const flags = summarizeSubmitFlags(results);
    return {
      ok: flags.acceptedCount > 0,
      submitMode: 'bundle',
      txHash: normalizedHash,
      targetBlockNumber: params.targetBlockNumber,
      acceptedCount: flags.acceptedCount,
      attemptedCount: results.length,
      notSent: false,
      hasUnknownOutcome: flags.hasUnknownOutcome,
      allDeterministicRejected: flags.allDeterministicRejected,
      results,
      error: flags.acceptedCount > 0
        ? null
        : `全部 ${results.length} 次私有 Bundle 投递均失败（已拒绝滑落公开内存池）`,
    };
  }

  // private_tx 模式
  if (params.identityPrivateKey) {
    try {
      addressOf(params.identityPrivateKey);
    } catch {
      return emptyFailure(normalizedHash, 'identityPrivateKey 格式无效');
    }
  }
  const maxBlockNumber = params.targetBlockNumber + blockSpan - 1;
  const results = await Promise.all(endpoints.map(url => {
    const call = privateTxCallForEndpoint(url, params.rawTx, maxBlockNumber);
    return postBuilderJsonRpc({
      url,
      method: call.method,
      rpcParams: call.rpcParams,
      targetBlockNumber: params.targetBlockNumber,
      identityPrivateKey: params.identityPrivateKey,
      requireSignature: call.requireSignature,
      fallbackTxHash: normalizedHash,
      timeoutMs,
      fetchImpl,
      signal: params.signal,
      now,
    });
  }));
  const flags = summarizeSubmitFlags(results);
  return {
    ok: flags.acceptedCount > 0,
    submitMode: 'private_tx',
    txHash: normalizedHash,
    targetBlockNumber: params.targetBlockNumber,
    acceptedCount: flags.acceptedCount,
    attemptedCount: results.length,
    notSent: false,
    hasUnknownOutcome: flags.hasUnknownOutcome,
    allDeterministicRejected: flags.allDeterministicRejected,
    results,
    error: flags.acceptedCount > 0
      ? null
      : `全部 ${results.length} 个私有交易端点投递均失败（已拒绝滑落公开内存池）`,
  };
}

/** 取消已发送的带 replacementUuid 的 Bundle（支持 Titan / Flashbots Relay）。 */
export async function cancelFlashLoopBundle(params: {
  replacementUuid: string;
  builderEndpoints: readonly string[];
  identityPrivateKey: string;
  timeoutMs?: number;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<BuilderEndpointResult[]> {
  const now = params.now ?? Date.now;
  const fetchImpl: FetchImpl = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const endpoints = params.builderEndpoints.map(u => u.trim()).filter(validBuilderUrl);
  if (endpoints.length === 0 || !params.replacementUuid) return [];
  return Promise.all(endpoints.map(url => postBuilderJsonRpc({
    url,
    method: 'eth_cancelBundle',
    rpcParams: [{ replacementUuid: params.replacementUuid }],
    targetBlockNumber: null,
    identityPrivateKey: params.identityPrivateKey,
    requireSignature: true,
    fallbackTxHash: '0x' + '0'.repeat(64),
    timeoutMs,
    fetchImpl,
    signal: params.signal,
    now,
  })));
}
