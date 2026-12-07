// Apyx apyUSD 单块原子循环贷多 Builder 私有 Bundle / 私有交易扇出与 Flashbots EIP-191 签名（R3，L206）。
// 安全铁律：
// 1) bundle / private_tx 模式复用 src/eth/builder-client.ts，若全部 Builder 失败严格返回 acceptedCount = 0，绝不静默滑落公开内存池；
// 2) public_rpc 模式仅在用户显式选择时走主 RPC eth_sendRawTransaction（保留多节点故障转移逐节点诊断，严守 L213/L220）；
// 3) 所有错误与日志均经脱敏处理，绝不泄露私钥或端点凭据。
import { isHex, type Hex } from '../mev/codec.ts';
import { RpcError, type RpcClient } from '../mev/rpc.ts';
import {
  cancelEthBundle,
  DEFAULT_BUILDER_TIMEOUT_MS,
  eip191PersonalSign,
  isDeterministicBuilderRpcReject,
  signFlashbotsBody,
  submitEthBundle,
  submitEthPrivateTx,
  summarizeBuilderResults,
  type BuilderEndpointResult,
  type BuilderSubmissionDisposition,
  type FlashbotsSignatureResult,
} from '../eth/builder-client.ts';
import type { FetchImpl } from './rpc.ts';
import {
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validBuilderUrl,
  type FlashLoopSubmitMode,
} from './flash-loop-types.ts';
import {
  FailoverBroadcastError,
  type FailoverEthMainnetRpc,
  type RpcBroadcastAttempt,
} from './wallet.ts';

export {
  DEFAULT_BUILDER_TIMEOUT_MS,
  eip191PersonalSign,
  signFlashbotsBody,
  type BuilderEndpointResult,
  type BuilderSubmissionDisposition,
  type FlashbotsSignatureResult,
};

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export type SubmitFlashLoopTxOutcome = BuilderSubmissionDisposition;

export interface SubmitFlashLoopTxParams {
  rawTx: Hex;
  txHash: Hex;
  /** 可选交易 nonce（透传至返回结果，便于调用方在结果不确定时按原哈希与 nonce 做链上权威对账，L213）。 */
  nonce?: number;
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
  /** 综合投递结论：accepted（至少 1 通道确认受理）/ rejected（未发出或全部已尝试通道均明确拒收且零不确定）/ unknown（任一通道超时/断连/错号/5xx 等不确定结果，须保留 inflight 走链上回执与 nonce 对账）。 */
  outcome: SubmitFlashLoopTxOutcome;
  submitMode: FlashLoopSubmitMode;
  txHash: Hex;
  nonce: number | null;
  targetBlockNumber: number;
  acceptedCount: number;
  attemptedCount: number;
  /** 请求在发出任何网络投递前即被本地校验拦截（attemptedCount === 0），交易绝不可能在链上在途。 */
  notSent: boolean;
  /** 任一通道出现超时/断连/408/429/5xx/-32603/already known/未知错误等不确定结果时为 true，调用方须保留 inflight 走链上权威对账。 */
  hasUnknownOutcome: boolean;
  /** 未发出任何请求（notSent）或全部已发通道均命中确定性未入池拒绝白名单且零不确定时为 true，可安全回退 rejected。 */
  allDeterministicRejected: boolean;
  results: BuilderEndpointResult[];
  error: string | null;
}

function mapRpcAttemptsToBuilderResults(
  attempts: readonly RpcBroadcastAttempt[],
  targetBlockNumber: number,
  normalizedHash: Hex,
): BuilderEndpointResult[] {
  return attempts.map(a => {
    const disposition: BuilderSubmissionDisposition = a.disposition === 'sent' ? 'accepted' : a.disposition;
    const accepted = disposition === 'accepted';
    return {
      endpointLabel: a.endpointLabel,
      method: 'eth_sendRawTransaction',
      targetBlockNumber,
      accepted,
      disposition,
      httpStatus: accepted || disposition === 'rejected' ? 200 : null,
      bundleHash: null,
      txHash: accepted ? normalizedHash : null,
      latencyMs: a.latencyMs,
      error: a.error,
    };
  });
}

function buildPublicRpcResult(
  normalizedHash: Hex,
  normalizedNonce: number | null,
  targetBlockNumber: number,
  results: BuilderEndpointResult[],
  error: string | null,
): SubmitFlashLoopTxResult {
  const flags = summarizeBuilderResults(results);
  return {
    ok: flags.acceptedCount > 0,
    outcome: results.length === 0 ? 'unknown' : flags.outcome,
    submitMode: 'public_rpc',
    txHash: normalizedHash,
    nonce: normalizedNonce,
    targetBlockNumber,
    acceptedCount: flags.acceptedCount,
    attemptedCount: results.length,
    notSent: false,
    hasUnknownOutcome: results.length === 0 ? true : flags.hasUnknownOutcome,
    allDeterministicRejected: results.length > 0 && flags.allDeterministicRejected,
    results,
    error: flags.acceptedCount > 0 ? null : error,
  };
}

/**
 * 按配置提交通道发送已签名交易：
 * - bundle：委托 src/eth/builder-client.ts 并发向全部 Builder 发送 eth_sendBundle（附 X-Flashbots-Signature）；全部失败绝不回落公开内存池；
 * - private_tx：委托 src/eth/builder-client.ts 并发向全部私有端点发送私有交易；绝不回落公开内存池；
 * - public_rpc：仅用户显式启用时走 fallbackRpc 的 eth_sendRawTransaction。
 */
export async function submitFlashLoopTransaction(params: SubmitFlashLoopTxParams): Promise<SubmitFlashLoopTxResult> {
  const now = params.now ?? Date.now;
  const timeoutMs = params.timeoutMs ?? DEFAULT_BUILDER_TIMEOUT_MS;
  const blockSpan = params.blockSpan ?? 1;
  const normalizedNonce = typeof params.nonce === 'number' && Number.isSafeInteger(params.nonce) && params.nonce >= 0
    ? params.nonce
    : null;

  const emptyFailure = (txHash: Hex, error: string): SubmitFlashLoopTxResult => ({
    ok: false,
    outcome: 'rejected',
    submitMode: params.submitMode,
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
    const failoverRpc = params.fallbackRpc as Partial<FailoverEthMainnetRpc>;
    if (typeof failoverRpc.broadcastRawTransaction === 'function') {
      try {
        const br = await failoverRpc.broadcastRawTransaction(params.rawTx, normalizedHash, timeoutMs);
        const results = mapRpcAttemptsToBuilderResults(br.attempts, params.targetBlockNumber, normalizedHash);
        return buildPublicRpcResult(
          normalizedHash,
          normalizedNonce,
          params.targetBlockNumber,
          results,
          br.error ?? 'public_rpc 多节点广播未获确认',
        );
      } catch (error) {
        const msg = sanitizeFlashLoopError(error);
        return buildPublicRpcResult(normalizedHash, normalizedNonce, params.targetBlockNumber, [{
          endpointLabel: 'public-rpc',
          method: 'eth_sendRawTransaction',
          targetBlockNumber: params.targetBlockNumber,
          accepted: false,
          disposition: 'unknown',
          httpStatus: null,
          bundleHash: null,
          txHash: null,
          latencyMs: Math.max(0, now() - startedAt),
          error: msg,
        }], msg);
      }
    }
    try {
      const rpcResult = await params.fallbackRpc.request('eth_sendRawTransaction', [params.rawTx], timeoutMs);
      const echoedHash = typeof rpcResult === 'string' && HASH_RE.test(rpcResult.trim())
        ? rpcResult.trim().toLowerCase()
        : null;
      // L213 / P0-2：强校验 public_rpc 节点回显 txHash 与本地签名哈希一致，绝不采信错号回显
      if (!echoedHash || echoedHash !== normalizedHash) {
        const msg = echoedHash
          ? 'public_rpc 节点回显 txHash 与本地签名哈希不一致（L213：按原哈希保留在途并走链上权威对账）'
          : 'public_rpc 节点返回非 32 字节 txHash（L213：按原哈希保留在途并走链上权威对账）';
        return buildPublicRpcResult(normalizedHash, normalizedNonce, params.targetBlockNumber, [{
          endpointLabel: 'public-rpc',
          method: 'eth_sendRawTransaction',
          targetBlockNumber: params.targetBlockNumber,
          accepted: false,
          disposition: 'unknown',
          httpStatus: 200,
          bundleHash: null,
          txHash: null,
          latencyMs: Math.max(0, now() - startedAt),
          error: msg,
        }], msg);
      }
      return buildPublicRpcResult(normalizedHash, normalizedNonce, params.targetBlockNumber, [{
        endpointLabel: 'public-rpc',
        method: 'eth_sendRawTransaction',
        targetBlockNumber: params.targetBlockNumber,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: null,
        txHash: normalizedHash,
        latencyMs: Math.max(0, now() - startedAt),
        error: null,
      }], null);
    } catch (error) {
      if (error instanceof FailoverBroadcastError) {
        const results = mapRpcAttemptsToBuilderResults(error.attempts, params.targetBlockNumber, normalizedHash);
        return buildPublicRpcResult(
          normalizedHash,
          normalizedNonce,
          params.targetBlockNumber,
          results,
          sanitizeFlashLoopError(error),
        );
      }
      const msg = sanitizeFlashLoopError(error);
      const deterministicReject = error instanceof RpcError && isDeterministicBuilderRpcReject(error.code, error.message);
      return buildPublicRpcResult(normalizedHash, normalizedNonce, params.targetBlockNumber, [{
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
      }], msg);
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
    return submitEthBundle({
      txs: [params.rawTx],
      txHash: normalizedHash,
      nonce: params.nonce,
      targetBlockNumber: params.targetBlockNumber,
      builderEndpoints: endpoints,
      identityPrivateKey: params.identityPrivateKey,
      replacementUuid: params.replacementUuid,
      blockSpan,
      timeoutMs,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
      now,
      sanitizeError: sanitizeFlashLoopError,
    });
  }

  return submitEthPrivateTx({
    rawTx: params.rawTx,
    txHash: normalizedHash,
    nonce: params.nonce,
    targetBlockNumber: params.targetBlockNumber,
    builderEndpoints: endpoints,
    identityPrivateKey: params.identityPrivateKey,
    blockSpan,
    timeoutMs,
    fetchImpl: params.fetchImpl,
    signal: params.signal,
    now,
    sanitizeError: sanitizeFlashLoopError,
  });
}

/** 取消已发送的带 replacementUuid 的 Bundle（支持 Titan / Flashbots Relay / BuilderNet）。 */
export async function cancelFlashLoopBundle(params: {
  replacementUuid: string;
  builderEndpoints: readonly string[];
  identityPrivateKey: string;
  timeoutMs?: number;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<BuilderEndpointResult[]> {
  return cancelEthBundle({
    ...params,
    sanitizeError: sanitizeFlashLoopError,
  });
}
