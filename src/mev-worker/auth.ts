// 主平台 ↔ 远端 MEV Worker 的 HMAC-SHA256 请求签名与防重放校验（±60s 时间窗 + 120s 有界 Nonce 集）。
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { MEV_WORKER_HEADERS, MEV_WORKER_PROTOCOL_VERSION } from './protocol.ts';

export const WORKER_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_NONCE_CACHE = 4_096;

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
  now?: () => number;
}) {
  if (!validWorkerToken(options.token)) throw new Error('controlToken 须为 32–256 位字母、数字、- 或 _');
  const maxSkewMs = options.maxSkewMs ?? 60_000;
  const replayWindowMs = options.replayWindowMs ?? 120_000;
  const now = options.now ?? Date.now;
  const seenNonces = new Map<string, number>();

  function prune(currentMs: number): void {
    const cutoff = currentMs - replayWindowMs;
    for (const [nonce, ts] of seenNonces) {
      if (ts < cutoff) seenNonces.delete(nonce);
      else break;
    }
    while (seenNonces.size > MAX_NONCE_CACHE) {
      const oldest = seenNonces.keys().next().value;
      if (oldest === undefined) break;
      seenNonces.delete(oldest);
    }
  }

  function verify(req: {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: string | Uint8Array;
  }): VerifyWorkerRequestResult {
    const header = (name: string): string => {
      const val = req.headers[name];
      return Array.isArray(val) ? String(val[0] ?? '') : String(val ?? '');
    };
    const proto = header(MEV_WORKER_HEADERS.protocol).trim();
    if (proto !== String(MEV_WORKER_PROTOCOL_VERSION)) {
      return { ok: false, status: 400, code: 'protocol_mismatch', message: `不支持的控制协议版本（需要 v${MEV_WORKER_PROTOCOL_VERSION}）` };
    }
    const tsRaw = header(MEV_WORKER_HEADERS.timestamp).trim();
    const ts = Number(tsRaw);
    const currentMs = now();
    if (!Number.isSafeInteger(ts) || Math.abs(currentMs - ts) > maxSkewMs) {
      return { ok: false, status: 403, code: 'timestamp_skew', message: '请求时间戳无效或与节点机偏差超过 60 秒' };
    }
    const nonce = header(MEV_WORKER_HEADERS.nonce).trim();
    if (!NONCE_RE.test(nonce)) {
      return { ok: false, status: 403, code: 'invalid_nonce', message: '请求缺少有效的防重放随机数' };
    }
    const sigHex = header(MEV_WORKER_HEADERS.signature).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sigHex)) {
      return { ok: false, status: 403, code: 'invalid_signature', message: '请求签名格式无效' };
    }
    const subject = header(MEV_WORKER_HEADERS.tradeSubject).trim();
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
    seenNonces.set(nonce, currentMs);
    return { ok: true, status: 200, code: 'ok', message: '' };
  }

  return { verify };
}
