// 主平台 ↔ 远端 MEV Worker 的 HMAC-SHA256 请求签名与防重放校验（±60s 时间窗 + 120s 有界 Nonce 集）。
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { MEV_WORKER_HEADERS, MEV_WORKER_PROTOCOL_VERSION } from './protocol.ts';

export const WORKER_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_NONCE_CACHE = 4_096;
const MAX_TRADE_SUBJECT_LEN = 128;

export function validWorkerToken(value: unknown): value is string {
  return typeof value === 'string' && WORKER_TOKEN_RE.test(value);
}

function bodySha256Hex(body: string | Uint8Array): string {
  return createHash('sha256').update(body).digest('hex');
}

export function signWorkerRequest(params: {
  protocolVersion?: number;
  method: string;
  path: string;
  timestampMs: number;
  nonce: string;
  tradeSubject?: string;
  body: string | Uint8Array;
  token: string;
}): string {
  const proto = params.protocolVersion ?? MEV_WORKER_PROTOCOL_VERSION;
  const subject = params.tradeSubject ?? '';
  const payload = `${proto}\n${params.method.toUpperCase()}\n${params.path}\n${params.timestampMs}\n${params.nonce}\n${subject}\n${bodySha256Hex(params.body)}`;
  return createHmac('sha256', params.token).update(payload).digest('hex');
}

export function buildWorkerAuthHeaders(params: {
  method: string;
  path: string;
  body: string | Uint8Array;
  token: string;
  nonce: string;
  timestampMs: number;
  tradeSubject?: string;
}): Record<string, string> {
  const sig = signWorkerRequest(params);
  return {
    [MEV_WORKER_HEADERS.protocol]: String(MEV_WORKER_PROTOCOL_VERSION),
    [MEV_WORKER_HEADERS.timestamp]: String(params.timestampMs),
    [MEV_WORKER_HEADERS.nonce]: params.nonce,
    [MEV_WORKER_HEADERS.signature]: sig,
    ...(params.tradeSubject ? { [MEV_WORKER_HEADERS.tradeSubject]: params.tradeSubject } : {}),
  };
}

export interface VerifyWorkerRequestResult {
  ok: boolean;
  status: number;
  code: string;
  message: string;
}

export function createWorkerAuthVerifier(options: {
  token: string;
  maxSkewMs?: number;
  replayWindowMs?: number;
  maxNonceCache?: number;
  now?: () => number;
}) {
  if (!validWorkerToken(options.token)) throw new Error('controlToken 须为 32–256 位字母、数字、- 或 _');
  const maxSkewMs = options.maxSkewMs ?? 60_000;
  // 防重放有效窗口必须覆盖 ±maxSkewMs 全区间，防止未来偏移时间戳请求在过期前被移出缓存重放。
  const effectiveWindowMs = Math.max(options.replayWindowMs ?? 120_000, 2 * maxSkewMs + 1_000);
  const maxNonceCache = Math.max(1, Math.floor(options.maxNonceCache ?? MAX_NONCE_CACHE));
  const now = options.now ?? Date.now;
  // key = nonce, value = 绝对失效时刻 expiresAtMs
  const seenNonces = new Map<string, number>();

  function prune(currentMs: number): void {
    for (const [nonce, expiresAt] of seenNonces) {
      if (expiresAt <= currentMs) seenNonces.delete(nonce);
    }
  }

  function verify(req: {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: string | Uint8Array;
  }): VerifyWorkerRequestResult {
    const singleHeader = (name: string): string | null => {
      const val = req.headers[name];
      if (Array.isArray(val)) return val.length > 1 ? null : String(val[0] ?? '');
      return String(val ?? '');
    };
    const protoRaw = singleHeader(MEV_WORKER_HEADERS.protocol);
    const tsHeader = singleHeader(MEV_WORKER_HEADERS.timestamp);
    const nonceHeader = singleHeader(MEV_WORKER_HEADERS.nonce);
    const sigHeader = singleHeader(MEV_WORKER_HEADERS.signature);
    const subjectHeader = singleHeader(MEV_WORKER_HEADERS.tradeSubject);
    if (protoRaw === null || tsHeader === null || nonceHeader === null || sigHeader === null || subjectHeader === null) {
      return { ok: false, status: 400, code: 'duplicate_header', message: '鉴权请求头不可重复传输多个值' };
    }
    const proto = protoRaw.trim();
    if (proto !== String(MEV_WORKER_PROTOCOL_VERSION)) {
      return { ok: false, status: 400, code: 'protocol_mismatch', message: `不支持的控制协议版本（需要 v${MEV_WORKER_PROTOCOL_VERSION}）` };
    }
    const tsRaw = tsHeader.trim();
    const ts = Number(tsRaw);
    const currentMs = now();
    if (!Number.isSafeInteger(ts) || Math.abs(currentMs - ts) > maxSkewMs) {
      return { ok: false, status: 403, code: 'timestamp_skew', message: '请求时间戳无效或与节点机偏差超过允许范围' };
    }
    const nonce = nonceHeader.trim();
    if (!NONCE_RE.test(nonce)) {
      return { ok: false, status: 403, code: 'invalid_nonce', message: '请求缺少有效的防重放随机数' };
    }
    const sigHex = sigHeader.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sigHex)) {
      return { ok: false, status: 403, code: 'invalid_signature', message: '请求签名格式无效' };
    }
    const subject = subjectHeader.trim();
    if (subject.length > MAX_TRADE_SUBJECT_LEN || /[\r\n\0]/.test(subject)) {
      return { ok: false, status: 400, code: 'invalid_trade_subject', message: '会话标识格式无效或超过 128 字符上限' };
    }
    const expectedHex = signWorkerRequest({
      protocolVersion: MEV_WORKER_PROTOCOL_VERSION,
      method: req.method,
      path: req.path,
      timestampMs: ts,
      nonce,
      tradeSubject: subject,
      body: req.body,
      token: options.token,
    });
    const a = Buffer.from(sigHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, status: 403, code: 'bad_signature', message: '请求 HMAC 签名核验失败' };
    }
    prune(currentMs);
    if (seenNonces.has(nonce)) {
      return { ok: false, status: 403, code: 'replayed_nonce', message: '检测到重放请求' };
    }
    if (seenNonces.size >= maxNonceCache) {
      return { ok: false, status: 503, code: 'nonce_cache_full', message: '防重放缓存已满，拒绝淘汰仍在有效期内的随机数' };
    }
    seenNonces.set(nonce, Math.max(currentMs, ts) + effectiveWindowMs);
    return { ok: true, status: 200, code: 'ok', message: '' };
  }

  return { verify };
}
