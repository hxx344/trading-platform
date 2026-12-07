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
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_RAW_ERROR_SNIPPET_CHARS = 240;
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
  sanitizeError?: (error: unknown) => string;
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
  sanitizeError?: (error: unknown) => string;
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

export type FlashbotsJsonRpcResponse =
  | {
      kind: 'ok';
      httpStatus: number;
      result: unknown;
      latencyMs: number;
    }
  | {
      kind: 'http_error';
      httpStatus: number;
      detail: string;
      latencyMs: number;
    }
  | {
      kind: 'rpc_error';
      httpStatus: number;
      code: unknown;
      message: string;
      latencyMs: number;
    }
  | {
      kind: 'transport_error';
      httpStatus: null;
      error: unknown;
      latencyMs: number;
    };

async function readErrorBodyTextLimited(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!res.body || typeof res.body.getReader !== 'function') return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
      if (done) { finished = true; break; }
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
      if (total >= maxBytes) break;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (total === 0) return '';
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged).trim();
}

/**
 * 统一 Flashbots EIP-191 签名 JSON-RPC POST 传输原语（供 Builder 与 MEV-Share 复用，严守 L206/L213）：
 * 仅负责序列化/签名/超时/HTTP 与 JSON-RPC 信封解析，将确定性拒收 vs unknown 分类留给各协议调用方。
 */
export async function postFlashbotsJsonRpc(params: {
  url: string;
  method: string;
  rpcParams: readonly unknown[];
  identityPrivateKey?: string;
  prebuiltBodyJson?: string;
  prebuiltSignatureHeader?: string;
  maxResponseBytes: number;
  invalidBodyMessage: string;
  defaultRpcErrorMessage: string;
  timeoutMs: number;
  fetchImpl: EthFetchImpl;
  signal?: AbortSignal;
  now: () => number;
}): Promise<FlashbotsJsonRpcResponse> {
  const startedAt = params.now();
  const signal = anySignal([params.signal], params.timeoutMs);
  const elapsed = () => Math.max(0, params.now() - startedAt);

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
        const rawErrText = await readErrorBodyTextLimited(res, MAX_ERROR_BODY_BYTES, signal);
        if (rawErrText) {
          let extracted = '';
          try {
            const errBody = JSON.parse(rawErrText) as { error?: { message?: unknown } | string; message?: unknown } | string;
            if (typeof errBody === 'string') {
              extracted = errBody.trim();
            } else if (errBody && typeof errBody === 'object' && !Array.isArray(errBody)) {
              if (errBody.error && typeof errBody.error === 'object' && typeof errBody.error.message === 'string') {
                extracted = errBody.error.message.trim();
              } else if (typeof errBody.error === 'string') {
                extracted = errBody.error.trim();
              } else if (typeof errBody.message === 'string') {
                extracted = errBody.message.trim();
              }
            }
          } catch {
            extracted = rawErrText.slice(0, MAX_RAW_ERROR_SNIPPET_CHARS);
          }
          if (extracted) detail = `HTTP ${httpStatus}: ${extracted}`;
        }
      } catch (err) {
        await res.body?.cancel().catch(() => undefined);
        if (signal.aborted || (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429)) {
          throw err;
        }
      }
      return { kind: 'http_error', httpStatus, detail, latencyMs: elapsed() };
    }

    const body = await readJsonResponse(res, { maxBytes: params.maxResponseBytes, signal }) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(params.invalidBodyMessage);
    }
    if (body.error && typeof body.error === 'object') {
      const errObj = body.error as { code?: unknown; message?: unknown };
      const message = typeof errObj.message === 'string' ? errObj.message : params.defaultRpcErrorMessage;
      return { kind: 'rpc_error', httpStatus, code: errObj.code, message, latencyMs: elapsed() };
    }
    return { kind: 'ok', httpStatus, result: body.result, latencyMs: elapsed() };
  } catch (error) {
    return { kind: 'transport_error', httpStatus: null, error, latencyMs: elapsed() };
  }
}

const UNCERTAIN_RPC_ERROR_RE = /\b(nonce\s+too\s+low|replacement\s+(?:transaction\s+)?underpriced|already\s+known|known\s+transaction|already\s+imported|already\s+exists|already\s+submitted|duplicat(?:e|ed|es|ing)|busy|overload\w*|timeout|timed\s+out|context\s+deadline\s+exceeded|deadline\s+exceeded|eof|connection\s+reset|econnreset|rate.?limit\w*|too\s+many\s+requests|internal\s+error|service\s+unavailable|bad\s+gateway|gateway\s+timeout|temporar(?:ily|y)|try\s+again)\b/i;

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
  sanitizeError: (error: unknown) => string;
}): Promise<BuilderEndpointResult> {
  const endpointLabel = sanitizeEndpointLabel(params.url);
  const makeResult = (
    disposition: BuilderSubmissionDisposition,
    httpStatus: number | null,
    latencyMs: number,
    error: string | null,
    extra: { bundleHash?: string | null; txHash?: string | null } = {},
  ): BuilderEndpointResult => ({
    endpointLabel,
    method: params.method,
    targetBlockNumber: params.targetBlockNumber,
    accepted: disposition === 'accepted',
    disposition,
    httpStatus,
    bundleHash: extra.bundleHash ?? null,
    txHash: extra.txHash ?? null,
    latencyMs,
    error,
  });

  if (!params.prebuiltSignatureHeader && !params.identityPrivateKey && params.requireSignature) {
    return makeResult('rejected', null, 0, '该 Builder 端点强制要求 X-Flashbots-Signature，缺少 identityPrivateKey');
  }

  const resp = await postFlashbotsJsonRpc({
    url: params.url,
    method: params.method,
    rpcParams: params.rpcParams,
    identityPrivateKey: params.identityPrivateKey,
    prebuiltBodyJson: params.prebuiltBodyJson,
    prebuiltSignatureHeader: params.prebuiltSignatureHeader,
    maxResponseBytes: MAX_BUILDER_RESPONSE_BYTES,
    invalidBodyMessage: 'Builder JSON-RPC 应答格式无效',
    defaultRpcErrorMessage: 'Builder 拒绝请求',
    timeoutMs: params.timeoutMs,
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    now: params.now,
  });

  if (resp.kind === 'http_error') {
    const disposition = isDeterministicBuilderHttpReject(resp.httpStatus, resp.detail) ? 'rejected' : 'unknown';
    return makeResult(disposition, resp.httpStatus, resp.latencyMs, params.sanitizeError(resp.detail));
  }
  if (resp.kind === 'rpc_error') {
    const codePrefix = typeof resp.code === 'number' ? `[${resp.code}] ` : '';
    const disposition = isDeterministicBuilderRpcReject(resp.code, resp.message) ? 'rejected' : 'unknown';
    return makeResult(disposition, resp.httpStatus, resp.latencyMs, params.sanitizeError(`${codePrefix}${resp.message}`));
  }
  if (resp.kind === 'transport_error') {
    return makeResult('unknown', null, resp.latencyMs, params.sanitizeError(resp.error));
  }
  if (resp.result === undefined) {
    return makeResult('unknown', null, resp.latencyMs, params.sanitizeError(new Error('Builder JSON-RPC 应答缺少 result')));
  }

  const isBundle = params.method === 'eth_sendBundle' || params.method === 'eth_cancelBundle';
  const expectedHash = params.fallbackTxHash.toLowerCase();
  if (isBundle) {
    if (resp.result === null) {
      return makeResult('unknown', null, resp.latencyMs, params.sanitizeError(new Error('Builder JSON-RPC 应答缺少 result')));
    }
    return makeResult('accepted', resp.httpStatus, resp.latencyMs, null, {
      bundleHash: params.method === 'eth_sendBundle' ? extractBundleHash(resp.result) : null,
      txHash: expectedHash,
    });
  }

  const echoed = extractExplicitTxHash(resp.result);
  if (echoed && echoed !== expectedHash) {
    return makeResult('unknown', resp.httpStatus, resp.latencyMs, '私有节点回显 txHash 与本地签名哈希不一致（L213：按原哈希继续链上核对）');
  }
  const isPrivateAccepted = resp.result === true
    || (typeof resp.result === 'string' && resp.result.trim().length > 0)
    || echoed === expectedHash;
  if (!isPrivateAccepted) {
    const resultTag = resp.result === null
      ? 'null'
      : typeof resp.result === 'boolean'
        ? String(resp.result)
        : typeof resp.result === 'string'
          ? 'empty_string'
          : typeof resp.result;
    return makeResult(
      'unknown',
      resp.httpStatus,
      resp.latencyMs,
      `私有交易端点返回未确认结果（result=${resultTag}，L213：按不确定状态保留链上核对）`,
    );
  }
  return makeResult('accepted', resp.httpStatus, resp.latencyMs, null, { txHash: expectedHash });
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

function normalizeNonce(nonce: number | undefined): number | null {
  return typeof nonce === 'number' && Number.isSafeInteger(nonce) && nonce >= 0 ? nonce : null;
}

function buildLocalBuilderFail(
  submitMode: 'bundle' | 'private_tx',
  txHash: Hex,
  nonce: number | null,
  targetBlockNumber: number,
  error: string,
): SubmitEthResult {
  return {
    ok: false,
    outcome: 'rejected',
    submitMode,
    txHash,
    nonce,
    targetBlockNumber,
    acceptedCount: 0,
    attemptedCount: 0,
    notSent: true,
    hasUnknownOutcome: false,
    allDeterministicRejected: true,
    results: [],
    error,
  };
}

function buildSubmitEthResult(
  submitMode: 'bundle' | 'private_tx',
  txHash: Hex,
  nonce: number | null,
  targetBlockNumber: number,
  results: BuilderEndpointResult[],
  allFailedMessage: string,
): SubmitEthResult {
  const flags = summarizeBuilderResults(results);
  return {
    ok: flags.acceptedCount > 0,
    outcome: flags.outcome,
    submitMode,
    txHash,
    nonce,
    targetBlockNumber,
    acceptedCount: flags.acceptedCount,
    attemptedCount: results.length,
    notSent: false,
    hasUnknownOutcome: flags.hasUnknownOutcome,
    allDeterministicRejected: flags.allDeterministicRejected,
    results,
    error: flags.acceptedCount > 0 ? null : allFailedMessage,
  };
}

function validateCommonBuilderInputs(
  submitMode: 'bundle' | 'private_tx',
  params: {
    txHash: Hex;
    targetBlockNumber: number;
    blockSpan: number;
    builderEndpoints: readonly string[];
  },
  normalizedNonce: number | null,
): { ok: true; normalizedHash: Hex; endpoints: string[] } | { ok: false; fail: SubmitEthResult } {
  const failLocal = (txHash: Hex, error: string) => ({
    ok: false as const,
    fail: buildLocalBuilderFail(submitMode, txHash, normalizedNonce, params.targetBlockNumber, error),
  });
  if (!HASH_RE.test(params.txHash)) return failLocal(params.txHash, 'txHash 格式无效');
  const normalizedHash = params.txHash.toLowerCase();
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) {
    return failLocal(normalizedHash, 'targetBlockNumber 须为正整数');
  }
  if (!Number.isSafeInteger(params.blockSpan) || params.blockSpan < 1 || params.blockSpan > 5) {
    return failLocal(normalizedHash, 'blockSpan 须为 1 至 5 的整数');
  }
  const endpoints = params.builderEndpoints.map(u => u.trim()).filter(Boolean);
  if (endpoints.length === 0) {
    return failLocal(normalizedHash, `${submitMode} 模式未配置任何 Builder 端点`);
  }
  for (const url of endpoints) {
    if (!validBuilderUrl(url)) {
      return failLocal(normalizedHash, `Builder 端点不合法（仅允许纯净源站 https://<host>）：${sanitizeEndpointLabel(url)}`);
    }
  }
  return { ok: true, normalizedHash, endpoints };
}

/** 并发向全部 Builder 端点扇出 eth_sendBundle（支持单笔套利与多笔 Backrun Bundle）；全部失败绝不滑落公开内存池。 */
export async function submitEthBundle(params: SubmitEthBundleParams): Promise<SubmitEthResult> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const sanitizeError = params.sanitizeError ?? sanitizeEthError;
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;
  const normalizedNonce = normalizeNonce(params.nonce);

  if (!Array.isArray(params.txs) || params.txs.length === 0 || params.txs.some(raw => !isHex(raw) || raw.length < 10)) {
    return buildLocalBuilderFail('bundle', params.txHash, normalizedNonce, params.targetBlockNumber, 'txs 须为非空的有效已签名十六进制交易列表');
  }
  const validated = validateCommonBuilderInputs('bundle', {
    txHash: params.txHash,
    targetBlockNumber: params.targetBlockNumber,
    blockSpan,
    builderEndpoints: params.builderEndpoints,
  }, normalizedNonce);
  if (!validated.ok) return validated.fail;
  const { normalizedHash, endpoints } = validated;

  try {
    addressOf(params.identityPrivateKey);
  } catch {
    return buildLocalBuilderFail('bundle', normalizedHash, normalizedNonce, params.targetBlockNumber, 'identityPrivateKey 格式无效');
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
        sanitizeError,
      }));
    }
  }

  const results = await Promise.all(tasks);
  return buildSubmitEthResult(
    'bundle',
    normalizedHash,
    normalizedNonce,
    params.targetBlockNumber,
    results,
    `全部 ${results.length} 次私有 Bundle 投递均失败（已拒绝滑落公开内存池）`,
  );
}

/** 并发向全部私有端点扇出单笔私有交易；全部失败绝不滑落公开内存池。 */
export async function submitEthPrivateTx(params: SubmitEthPrivateTxParams): Promise<SubmitEthResult> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const sanitizeError = params.sanitizeError ?? sanitizeEthError;
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;
  const normalizedNonce = normalizeNonce(params.nonce);

  if (!isHex(params.rawTx) || params.rawTx.length < 10) {
    return buildLocalBuilderFail('private_tx', params.txHash, normalizedNonce, params.targetBlockNumber, 'rawTx 须为有效的十六进制已签名交易');
  }
  const validated = validateCommonBuilderInputs('private_tx', {
    txHash: params.txHash,
    targetBlockNumber: params.targetBlockNumber,
    blockSpan,
    builderEndpoints: params.builderEndpoints,
  }, normalizedNonce);
  if (!validated.ok) return validated.fail;
  const { normalizedHash, endpoints } = validated;

  if (params.identityPrivateKey) {
    try {
      addressOf(params.identityPrivateKey);
    } catch {
      return buildLocalBuilderFail('private_tx', normalizedHash, normalizedNonce, params.targetBlockNumber, 'identityPrivateKey 格式无效');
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
      sanitizeError,
    });
  }));
  return buildSubmitEthResult(
    'private_tx',
    normalizedHash,
    normalizedNonce,
    params.targetBlockNumber,
    results,
    `全部 ${results.length} 个私有交易端点投递均失败（已拒绝滑落公开内存池）`,
  );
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
  sanitizeError?: (error: unknown) => string;
}): Promise<BuilderEndpointResult[]> {
  const now = params.now ?? Date.now;
  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const sanitizeError = params.sanitizeError ?? sanitizeEthError;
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
    sanitizeError,
  })));
}
