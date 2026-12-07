// 以太坊主网多 Builder 私有 Bundle / 私有交易并发扇出与 Flashbots EIP-191 签名（R3，L206/L213/L220）。
// 安全铁律：
// 1) bundle / private_tx 模式若全部 Builder 失败，严格返回 acceptedCount = 0，绝不静默滑落到公开内存池；
// 2) 支持单笔套利 Bundle [arbTx] 与多笔 Backrun Bundle [targetTx, arbTx]；
// 3) 仅在全部已尝试通道命中确定性未入池拒绝且零不确定时判 rejected，任一通道 unknown 整体保留 unknown（L213/L220）。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { addressOf, keccak256, signDigest } from '../aster/eip712.ts';
import { concatBytes, hexOf, isHex, toQuantity, type Hex } from '../mev/codec.ts';
import { createKeepAliveFetch, type EthFetchImpl } from './http-pool.ts';
import { sanitizeEndpointLabel, sanitizeEthError, validBuilderUrl } from './endpoints.ts';

export const DEFAULT_BUILDER_TIMEOUT_MS = 4_000;
const MAX_BUILDER_RESPONSE_BYTES = 256 * 1024;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

/** 标准 EIP-191 personal_sign，使用零依赖 RFC 6979 secp256k1，与 ethers.Wallet.signMessage 逐字节一致。 */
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

/** 构造 Flashbots / Titan / Beaverbuild / Quasar / BuilderNet 通用 X-Flashbots-Signature 头。 */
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
export type EthSubmitMode = 'bundle' | 'private_tx' | 'public_rpc';

export interface BuilderEndpointResult {
  endpointLabel: string;
  method: string;
  targetBlockNumber: number | null;
  accepted: boolean;
  disposition: BuilderSubmissionDisposition;
  httpStatus: number | null;
  bundleHash: string | null;
  txHash: string | null;
  latencyMs: number;
  error: string | null;
}

export interface SubmitEthBundleParams {
  /** 按顺序打包的已签名原始交易列表：单笔套利为 [arbRawTx]，Backrun 为 [targetRawTx, arbRawTx]。 */
  txs: readonly Hex[];
  /** 我方套利交易的本地计算哈希（用于追踪与日志对账）。 */
  txHash: Hex;
  nonce?: number;
  targetBlockNumber: number;
  builderEndpoints: readonly string[];
  /** 独立 Flashbots 身份私钥（严禁复用交易热钱包私钥）。 */
  identityPrivateKey: string;
  /** 允许回滚的交易哈希（Backrun 时目标 tx 不可回滚，默认不传即全部不得回滚）。 */
  revertingTxHashes?: readonly Hex[];
  replacementUuid?: string;
  /** 连续扇出区块跨度（1–5，默认 1）。 */
  blockSpan?: number;
  timeoutMs?: number;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}

export interface SubmitEthPrivateTxParams {
  rawTx: Hex;
  txHash: Hex;
  nonce?: number;
  targetBlockNumber: number;
  builderEndpoints: readonly string[];
  identityPrivateKey?: string;
  blockSpan?: number;
  timeoutMs?: number;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}

export interface SubmitEthResult {
  ok: boolean;
  outcome: BuilderSubmissionDisposition;
  submitMode: 'bundle' | 'private_tx';
  txHash: Hex;
  nonce: number | null;
  targetBlockNumber: number;
  acceptedCount: number;
  attemptedCount: number;
  notSent: boolean;
  hasUnknownOutcome: boolean;
  allDeterministicRejected: boolean;
  results: BuilderEndpointResult[];
  error: string | null;
}

const UNCERTAIN_RPC_ERROR_RE = /\b(nonce too low|replacement (?:transaction )?underpriced|already known|known transaction|already imported|already exists|timeout|timed out|context deadline exceeded|deadline exceeded|eof|connection reset|rate.?limit|too many requests|internal error|service unavailable|temporarily unavailable|try again)\b/i;

const DETERMINISTIC_REJECT_RE = /\b(nonce too high|insufficient funds|intrinsic gas too low|gas too low|exceeds block gas limit|max fee per gas less than block base fee|fee cap less than block base fee|max priority fee per gas higher than max fee per gas|invalid sender|invalid signature|bad signature|signature verification failed|invalid x-flashbots-signature|unauthorized|forbidden|execution reverted|simulation reverted|simulation failed|bundle reverted|tx reverted|transaction reverted|evm revert|invalid transaction|invalid raw transaction|invalid bundle|oversized data|tx type not supported|chain id mismatch|invalid chain id|txs cannot be empty|block already passed|past block|block too old)\b|(?:\b(?:block number|target block)\b.*\bpast\b)|\brlp:/i;

export function isDeterministicBuilderRpcReject(code: unknown, message: string): boolean {
  if (typeof code === 'number') {
    if (code === -32603 || code === 408 || code === 429 || (code >= 500 && code < 600) || code === -32005) {
      return false;
    }
  }
  if (UNCERTAIN_RPC_ERROR_RE.test(message)) return false;
  if (code === -32600 || code === -32601 || code === -32602) return true;
  return DETERMINISTIC_REJECT_RE.test(message);
}

export function isDeterministicBuilderHttpReject(httpStatus: number, detail: string): boolean {
  if (UNCERTAIN_RPC_ERROR_RE.test(detail)) return false;
  return httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429;
}

export function summarizeBuilderResults(results: readonly BuilderEndpointResult[]): {
  acceptedCount: number;
  hasUnknownOutcome: boolean;
  allDeterministicRejected: boolean;
  outcome: BuilderSubmissionDisposition;
} {
  const acceptedCount = results.filter(r => r.accepted && r.disposition === 'accepted').length;
  const hasUnknownOutcome = results.some(r => r.disposition === 'unknown');
  const allDeterministicRejected = results.length > 0 && !hasUnknownOutcome && results.every(r => r.disposition === 'rejected');
  const outcome: BuilderSubmissionDisposition = acceptedCount > 0
    ? 'accepted'
    : allDeterministicRejected
      ? 'rejected'
      : 'unknown';
  return { acceptedCount, hasUnknownOutcome, allDeterministicRejected, outcome };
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

function extractExplicitTxHash(result: unknown): string | null {
  if (typeof result === 'string' && HASH_RE.test(result.trim())) return result.trim().toLowerCase();
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.txHash === 'string' && HASH_RE.test(rec.txHash.trim())) return rec.txHash.trim().toLowerCase();
  }
  return null;
}

async function postBuilderJsonRpc(params: {
  url: string;
  method: string;
  rpcParams: readonly unknown[];
  targetBlockNumber: number | null;
  identityPrivateKey?: string;
  requireSignature: boolean;
  prebuiltBodyJson?: string;
  prebuiltSignatureHeader?: string;
  fallbackTxHash: string;
  timeoutMs: number;
  fetchImpl: EthFetchImpl;
  signal?: AbortSignal;
  now: () => number;
}): Promise<BuilderEndpointResult> {
  const endpointLabel = sanitizeEndpointLabel(params.url);
  const startedAt = params.now();
  const signal = anySignal([params.signal], params.timeoutMs);

  if (!params.prebuiltSignatureHeader && !params.identityPrivateKey && params.requireSignature) {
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
    const bodyJson = params.prebuiltBodyJson ?? JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: params.method,
      params: params.rpcParams,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (params.prebuiltSignatureHeader) {
      headers['X-Flashbots-Signature'] = params.prebuiltSignatureHeader;
    } else if (params.identityPrivateKey) {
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
        disposition: isDeterministicBuilderHttpReject(httpStatus, detail) ? 'rejected' : 'unknown',
        httpStatus,
        bundleHash: null,
        txHash: null,
        latencyMs: Math.max(0, params.now() - startedAt),
        error: sanitizeEthError(detail),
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
      const deterministicReject = isDeterministicBuilderRpcReject(errObj.code, msg);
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
        error: sanitizeEthError(`${codePrefix}${msg}`),
      };
    }
    if (body.result === undefined || body.result === null) {
      throw new Error('Builder JSON-RPC 应答缺少 result');
    }

    const isBundle = params.method === 'eth_sendBundle' || params.method === 'eth_cancelBundle';
    const expectedHash = params.fallbackTxHash.toLowerCase();
    if (!isBundle) {
      const echoed = extractExplicitTxHash(body.result);
      if (echoed && echoed !== expectedHash) {
        return {
          endpointLabel,
          method: params.method,
          targetBlockNumber: params.targetBlockNumber,
          accepted: false,
          disposition: 'unknown',
          httpStatus,
          bundleHash: null,
          txHash: null,
          latencyMs: Math.max(0, params.now() - startedAt),
          error: '私有节点回显 txHash 与本地签名哈希不一致（按原哈希继续链上核对）',
        };
      }
      const isPrivateAccepted = body.result === true
        || (typeof body.result === 'string' && body.result.trim().length > 0)
        || echoed === expectedHash;
      if (!isPrivateAccepted) {
        return {
          endpointLabel,
          method: params.method,
          targetBlockNumber: params.targetBlockNumber,
          accepted: false,
          disposition: 'unknown',
          httpStatus,
          bundleHash: null,
          txHash: null,
          latencyMs: Math.max(0, params.now() - startedAt),
          error: '私有交易端点返回未确认结果（按不确定状态保留链上核对）',
        };
      }
    }

    return {
      endpointLabel,
      method: params.method,
      targetBlockNumber: params.targetBlockNumber,
      accepted: true,
      disposition: 'accepted',
      httpStatus,
      bundleHash: params.method === 'eth_sendBundle' ? extractBundleHash(body.result) : null,
      txHash: expectedHash,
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
      error: sanitizeEthError(error),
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
    return {
      method: 'eth_sendPrivateTransaction',
      rpcParams: [{ tx: rawTx }],
      requireSignature: false,
    };
  }
  return {
    method: 'eth_sendPrivateRawTransaction',
    rpcParams: [rawTx],
    requireSignature: false,
  };
}

/** 并发向全部 Builder 端点扇出 eth_sendBundle（支持单笔套利与多笔 Backrun Bundle）；全部失败绝不滑落公开内存池。 */
export async function submitEthBundle(params: SubmitEthBundleParams): Promise<SubmitEthResult> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;
  const normalizedNonce = typeof params.nonce === 'number' && Number.isSafeInteger(params.nonce) && params.nonce >= 0
    ? params.nonce
    : null;

  const failLocal = (txHash: Hex, error: string): SubmitEthResult => ({
    ok: false,
    outcome: 'rejected',
    submitMode: 'bundle',
    txHash,
    nonce: normalizedNonce,
    targetBlockNumber: params.targetBlockNumber,
    acceptedCount: 0,
    attemptedCount: 0,
    notSent: true,
    hasUnknownOutcome: false,
    allDeterministicRejected: true,
    results: [],
    error,
  });

  if (!Array.isArray(params.txs) || params.txs.length === 0 || params.txs.some(raw => !isHex(raw) || raw.length < 10)) {
    return failLocal(params.txHash, 'txs 须为非空的有效已签名十六进制交易列表');
  }
  if (!HASH_RE.test(params.txHash)) {
    return failLocal(params.txHash, 'txHash 格式无效');
  }
  const normalizedHash = params.txHash.toLowerCase();
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) {
    return failLocal(normalizedHash, 'targetBlockNumber 须为正整数');
  }
  if (!Number.isSafeInteger(blockSpan) || blockSpan < 1 || blockSpan > 5) {
    return failLocal(normalizedHash, 'blockSpan 须为 1 至 5 的整数');
  }
  const endpoints = params.builderEndpoints.map(u => u.trim()).filter(Boolean);
  if (endpoints.length === 0) {
    return failLocal(normalizedHash, 'bundle 模式未配置任何 Builder 端点');
  }
  for (const url of endpoints) {
    if (!validBuilderUrl(url)) {
      return failLocal(normalizedHash, `Builder 端点不合法（仅允许纯净源站 https://<host>）：${sanitizeEndpointLabel(url)}`);
    }
  }
  try {
    addressOf(params.identityPrivateKey);
  } catch {
    return failLocal(normalizedHash, 'identityPrivateKey 格式无效');
  }

  const tasks: Array<Promise<BuilderEndpointResult>> = [];
  for (let offset = 0; offset < blockSpan; offset++) {
    const blockNum = params.targetBlockNumber + offset;
    const bundleParam: Record<string, unknown> = {
      txs: params.txs.map(tx => tx.toLowerCase()),
      blockNumber: toQuantity(blockNum),
    };
    if (params.revertingTxHashes?.length) bundleParam.revertingTxHashes = params.revertingTxHashes.map(h => h.toLowerCase());
    if (params.replacementUuid) bundleParam.replacementUuid = params.replacementUuid;
    const prebuiltBodyJson = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_sendBundle',
      params: [bundleParam],
    });
    const prebuiltSignatureHeader = signFlashbotsBody(prebuiltBodyJson, params.identityPrivateKey).headerValue;
    for (const url of endpoints) {
      tasks.push(postBuilderJsonRpc({
        url,
        method: 'eth_sendBundle',
        rpcParams: [bundleParam],
        targetBlockNumber: blockNum,
        identityPrivateKey: params.identityPrivateKey,
        requireSignature: true,
        prebuiltBodyJson,
        prebuiltSignatureHeader,
        fallbackTxHash: normalizedHash,
        timeoutMs,
        fetchImpl,
        signal: params.signal,
        now,
      }));
    }
  }

  const results = await Promise.all(tasks);
  const flags = summarizeBuilderResults(results);
  return {
    ok: flags.acceptedCount > 0,
    outcome: flags.outcome,
    submitMode: 'bundle',
    txHash: normalizedHash,
    nonce: normalizedNonce,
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

/** 并发向全部私有端点扇出单笔私有交易；全部失败绝不滑落公开内存池。 */
export async function submitEthPrivateTx(params: SubmitEthPrivateTxParams): Promise<SubmitEthResult> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;
  const normalizedNonce = typeof params.nonce === 'number' && Number.isSafeInteger(params.nonce) && params.nonce >= 0
    ? params.nonce
    : null;

  const failLocal = (txHash: Hex, error: string): SubmitEthResult => ({
    ok: false,
    outcome: 'rejected',
    submitMode: 'private_tx',
    txHash,
    nonce: normalizedNonce,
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
    return failLocal(params.txHash, 'rawTx 须为有效的十六进制已签名交易');
  }
  if (!HASH_RE.test(params.txHash)) {
    return failLocal(params.txHash, 'txHash 格式无效');
  }
  const normalizedHash = params.txHash.toLowerCase();
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) {
    return failLocal(normalizedHash, 'targetBlockNumber 须为正整数');
  }
  if (!Number.isSafeInteger(blockSpan) || blockSpan < 1 || blockSpan > 5) {
    return failLocal(normalizedHash, 'blockSpan 须为 1 至 5 的整数');
  }
  const endpoints = params.builderEndpoints.map(u => u.trim()).filter(Boolean);
  if (endpoints.length === 0) {
    return failLocal(normalizedHash, 'private_tx 模式未配置任何 Builder 端点');
  }
  for (const url of endpoints) {
    if (!validBuilderUrl(url)) {
      return failLocal(normalizedHash, `Builder 端点不合法（仅允许纯净源站 https://<host>）：${sanitizeEndpointLabel(url)}`);
    }
  }
  if (params.identityPrivateKey) {
    try { addressOf(params.identityPrivateKey); } catch { return failLocal(normalizedHash, 'identityPrivateKey 格式无效'); }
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
  const flags = summarizeBuilderResults(results);
  return {
    ok: flags.acceptedCount > 0,
    outcome: flags.outcome,
    submitMode: 'private_tx',
    txHash: normalizedHash,
    nonce: normalizedNonce,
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

/** 取消已发送的带 replacementUuid 的 Bundle。 */
export async function cancelEthBundle(params: {
  replacementUuid: string;
  builderEndpoints: readonly string[];
  identityPrivateKey: string;
  timeoutMs?: number;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<BuilderEndpointResult[]> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const endpoints = params.builderEndpoints.map(u => u.trim()).filter(validBuilderUrl);
  if (endpoints.length === 0 || !params.replacementUuid) return [];
  const prebuiltBodyJson = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_cancelBundle',
    params: [{ replacementUuid: params.replacementUuid }],
  });
  const prebuiltSignatureHeader = signFlashbotsBody(prebuiltBodyJson, params.identityPrivateKey).headerValue;
  return Promise.all(endpoints.map(url => postBuilderJsonRpc({
    url,
    method: 'eth_cancelBundle',
    rpcParams: [{ replacementUuid: params.replacementUuid }],
    targetBlockNumber: null,
    identityPrivateKey: params.identityPrivateKey,
    requireSignature: true,
    prebuiltBodyJson,
    prebuiltSignatureHeader,
    fallbackTxHash: '0x' + '0'.repeat(64),
    timeoutMs,
    fetchImpl,
    signal: params.signal,
    now,
  })));
}
