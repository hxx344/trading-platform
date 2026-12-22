// OKX v5 私有交易与账户客户端（专供除息套利 OKX 原生 1:3 Maker-Taker 使用，不改动 src/live/okx.ts）。
// 复用 src/vendor/okx.mjs 签名、src/live/http.ts 边界请求、src/live/permissions.ts 权限/IP/模式校验与 anySignal（L206）。
import { anySignal } from '../../any-signal.mjs';
import { VenueError } from '../../connector.ts';
import { cmp, isZero, sub } from '../../decimal.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from '../../live/http.ts';
import { OKX_DENIED_CODES, OKX_USER_ID, OkxAccountDenied, maskOkx } from '../../live/okx-account.ts';
import { okxAccountProblem, okxIpProblem, okxPermissionProblem } from '../../live/permissions.ts';
import {
  ShapeError,
  amount,
  cashAmount,
  checkedOrderId,
  createPageCursorGuard,
  describe,
  hedgeClose,
  identifier,
  list,
  millis,
  optionalCash,
  optionalMillis,
  optionalPositiveCash,
  optionalPrice,
  record,
  validCredentials,
  validPassphrase,
  type LiveCredentials,
} from '../../live/values.ts';
import { okxAuthHeaders } from '../../vendor/okx.mjs';
import { sanitizeErrorText } from '../types.ts';
import {
  OKX_EWY_INST_ID,
  OKX_KORU_INST_ID,
  type OkxKoruInstId,
  type OkxOrderFillEvidence,
  type OkxPosMode,
} from './types.ts';

const DEFAULT_BASE_URL = 'https://www.okx.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const REQUEST_EXPIRY_MS = 35_000;
const CLOCK_SYNC_TTL_MS = 600_000;
const CLOCK_JUMP_MS = 1_000;
const MAX_CLOCK_OFFSET_MS = 300_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

const TIMESTAMP_CODE = '50102';
const NOT_FOUND_CODE = '51603';
const ALREADY_CLOSED_CANCEL_CODE = '51400';
const POST_ONLY_TAKER_CANCEL = '31';

const TARGET_INST_IDS = new Set<string>([OKX_EWY_INST_ID, OKX_KORU_INST_ID]);

/** 7 类 OKX 条件/策略委托类型，逐项拉取防止遗漏外来活动策略单。 */
const ALGO_ORD_TYPES = [
  'conditional',
  'oco',
  'trigger',
  'move_order_stop',
  'iceberg',
  'twap',
  'chase',
] as const;

/**
 * 明确证明写请求未执行的 OKX 错误码（不含 51016 clOrdId 重复，51016 必须留在 uncertain 查原单）。
 */
const KNOWN_WRITE_REJECTIONS = new Set([
  '50011',
  '50101', '50103', '50104', '50105', '50106', '50107', '50108', '50109',
  '50110', '50111', '50113', '50114', '50119', '50120', '50124', '50125', '50138',
  '51000', '51001', '51004', '51005', '51006', '51007', '51008', '51010',
  '51015', '51020', '51023', '51119', '51120', '51121', '51122', '51131',
  '51169', '51201', '51202',
]);

/** 明确的非 IOC 自动撤单原因码（14 为 IOC 未全成，15/27/43 为价格保护）。 */
const NON_IOC_CANCEL_SOURCES = new Set([
  '1', '2', '3', '4', '6', '7', '9', '10', '17', '20', '21', '22', '23',
  '32', '33', '36', '37', '38', '39', '44', '46',
]);

export type OkxKoruClientErrorKind = 'not-sent' | 'rejected' | 'uncertain' | 'read-failed';

export class OkxKoruClientError extends Error {
  readonly kind: OkxKoruClientErrorKind;
  readonly code?: string;
  constructor(kind: OkxKoruClientErrorKind, message: string, code?: string) {
    super(message);
    this.name = 'OkxKoruClientError';
    this.kind = kind;
    if (code !== undefined) this.code = code;
  }
}

/** OKX 密钥为只读权限（缺少 trade 权限），供账户池精准映射为 400 read_only_key_rejected。 */
export class OkxReadOnlyKeyError extends OkxAccountDenied {
  readonly code = 'read_only_key_rejected' as const;
  constructor(message: string) {
    super(message);
    this.name = 'OkxReadOnlyKeyError';
  }
}

export interface OkxAccountConfigInfo {
  uid: string;
  mainUid: string | null;
  posMode: OkxPosMode;
  acctLv: string;
  warnings: string[];
}

export interface OkxBalanceInfo {
  equityUsd: string | null;
  availUsdt: string | null;
  usdtEquity: string | null;
  imUsd: string | null;
  mmUsd: string | null;
  mgnRatio: string | null;
  fetchedAt: number;
}

export interface OkxLeverageInfo {
  ewyLeverage: string | null;
  koruLeverage: string | null;
  fetchedAt: number;
}

export interface OkxRemotePosition {
  instId: OkxKoruInstId;
  mgnMode: 'cross' | 'isolated';
  posSide: 'net' | 'long' | 'short';
  side: 'long' | 'short';
  qty: string;
  avgPx: string | null;
  markPx: string | null;
  upl: string | null;
  lever: string | null;
  uTime: number | null;
}

export interface OkxRemotePendingOrder {
  ordId: string;
  clOrdId: string;
  instId: OkxKoruInstId;
  tdMode: string;
  side: 'buy' | 'sell';
  posSide: 'net' | 'long' | 'short';
  ordType: string;
  px: string;
  sz: string;
  accFillSz: string;
  uTime: number;
  reduceOnly: boolean;
  state: string;
}

export interface OkxRemoteAlgoOrder {
  algoId: string;
  instId: OkxKoruInstId;
  ordType: string;
  side: string;
  posSide: string;
  sz: string;
  state: string;
}

export interface OkxRemoteOrderDetail {
  ordId: string;
  clOrdId: string;
  instId: OkxKoruInstId;
  tdMode: string;
  side: 'buy' | 'sell';
  posSide: 'net' | 'long' | 'short';
  ordType: string;
  px: string;
  sz: string;
  accFillSz: string;
  avgPx: string | null;
  fee: string;
  feeCcy: string | null;
  reduceOnly: boolean;
  state: 'live' | 'partially_filled' | 'filled' | 'canceled' | 'mmp_canceled';
  status: 'working' | 'partially_filled' | 'filled' | 'canceled' | 'expired';
  terminal: boolean;
  cancelSource: string | null;
  postOnlyCanceled: boolean;
  nonIocCanceled: boolean;
  cTime: number;
  uTime: number;
}

export interface OkxPlaceOrderParams {
  instId: OkxKoruInstId;
  clOrdId: string;
  side: 'buy' | 'sell';
  posMode: OkxPosMode;
  posSide: 'net' | 'long' | 'short';
  ordType: 'post_only' | 'ioc';
  px: string;
  sz: string;
  reduceOnly: boolean;
}

export type OkxPlaceOrderResult =
  | { kind: 'accepted'; ordId: string; clOrdId: string; ts: number }
  | { kind: 'rejected'; code: string; message: string; postOnlyRejected: boolean }
  | { kind: 'not_sent'; message: string }
  | { kind: 'uncertain'; code?: string; message: string };

export type OkxCancelOrderResult =
  | { kind: 'accepted'; ordId: string; clOrdId: string }
  | { kind: 'already_closed'; code: string; message: string }
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'not_sent'; message: string }
  | { kind: 'uncertain'; code?: string; message: string };

export interface OkxKoruClientOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  monotonic?: () => number;
  timeoutMs?: number;
}

export interface OkxKoruClient {
  verifyCredentials(creds: LiveCredentials, signal: AbortSignal): Promise<OkxAccountConfigInfo>;
  readAccountConfig(creds: LiveCredentials, signal: AbortSignal): Promise<OkxAccountConfigInfo>;
  readBalance(creds: LiveCredentials, signal: AbortSignal): Promise<OkxBalanceInfo>;
  readLeverageInfo(creds: LiveCredentials, signal: AbortSignal): Promise<OkxLeverageInfo>;
  readPositions(creds: LiveCredentials, posMode: OkxPosMode, signal: AbortSignal): Promise<OkxRemotePosition[]>;
  readPendingOrders(creds: LiveCredentials, signal: AbortSignal): Promise<{ orders: OkxRemotePendingOrder[]; algos: OkxRemoteAlgoOrder[] }>;
  placeOrder(
    creds: LiveCredentials,
    params: OkxPlaceOrderParams,
    options: { signal: AbortSignal; beforeSend?: () => void },
  ): Promise<OkxPlaceOrderResult>;
  queryOrder(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId?: string | null; clOrdId?: string | null },
    signal: AbortSignal,
  ): Promise<OkxRemoteOrderDetail | null>;
  cancelOrder(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId?: string | null; clOrdId?: string | null },
    options: { signal: AbortSignal; beforeSend?: () => void },
  ): Promise<OkxCancelOrderResult>;
  readOrderFills(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId: string },
    signal: AbortSignal,
  ): Promise<OkxOrderFillEvidence[]>;
}

type ClassifiedFailure = {
  kind: 'timestamp' | 'not-found' | 'already-closed' | 'rejected' | 'unknown';
  message: string;
  code?: string;
};

function classifyReply(reply: HttpReply): ClassifiedFailure | null {
  const data = isRecord(reply.data) ? reply.data : null;
  const code = typeof data?.code === 'string' && /^\d{1,8}$/.test(data.code) ? data.code : undefined;
  if (reply.status >= 200 && reply.status < 300 && code === '0') return null;
  const row = Array.isArray(data?.data) && data.data.length === 1 && isRecord(data.data[0]) ? data.data[0] : null;
  const inner = code === '1' && typeof row?.sCode === 'string' && /^\d{1,8}$/.test(row.sCode) && row.sCode !== '0'
    ? row.sCode
    : undefined;
  const effective = inner ?? code;
  const text = inner ? row?.sMsg : data?.msg;
  const cleanText = typeof text === 'string' && text
    ? `：${text.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 140)}`
    : '';
  const message = `OKX HTTP ${reply.status}${effective === undefined ? '' : ` 错误码 ${effective}`}${cleanText}`;
  if (reply.status >= 500 || effective === undefined) return { kind: 'unknown', message, code: effective };
  if (effective === TIMESTAMP_CODE) return { kind: 'timestamp', message, code: effective };
  if (effective === NOT_FOUND_CODE) return { kind: 'not-found', message, code: effective };
  if (effective === ALREADY_CLOSED_CANCEL_CODE) return { kind: 'already-closed', message, code: effective };
  return {
    kind: KNOWN_WRITE_REJECTIONS.has(effective) ? 'rejected' : 'unknown',
    message,
    code: effective,
  };
}

/** 严密核对写请求拒单应答未夹带有效 ordId 或其他订单回显（L039）。 */
function isWriteRefusal(data: unknown, expectedCode: string | undefined, clOrdId: unknown): boolean {
  if (!expectedCode || !isRecord(data)) return false;
  if (!Object.entries(data).every(([key, value]) =>
    key === 'data' || (['code', 'msg', 'inTime', 'outTime'].includes(key) && typeof value === 'string'))) {
    return false;
  }
  const rows = data.data;
  if (data.code === expectedCode) return rows == null || (Array.isArray(rows) && rows.length === 0);
  if (data.code !== '1' || !Array.isArray(rows) || rows.length !== 1 || !isRecord(rows[0])) return false;
  return rows[0].sCode === expectedCode && Object.entries(rows[0]).every(([key, value]) =>
    (key === 'clOrdId' && (value === '' || value === clOrdId))
    || (key === 'ordId' && (value === '' || value === null || value === undefined))
    || (['sCode', 'sMsg', 'tag', 'ts', 'subCode'].includes(key) && typeof value === 'string'));
}

function assertValidCreds(creds: LiveCredentials): LiveCredentials & { passphrase: string } {
  if (!validCredentials(creds) || !validPassphrase(creds.passphrase)) {
    throw new OkxAccountDenied('OKX 凭据不完整或格式无效（须有 API Key、Secret 与 8–128 位 Passphrase）');
  }
  return creds as LiveCredentials & { passphrase: string };
}

function parseSide(value: unknown): 'buy' | 'sell' {
  if (value === 'buy' || value === 'sell') return value;
  throw new ShapeError('委托方向无效');
}

function parsePosSide(value: unknown): 'net' | 'long' | 'short' {
  if (value === 'net' || value === 'long' || value === 'short') return value;
  throw new ShapeError('仓位方向无效');
}

function parseBoolFlag(value: unknown): boolean {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false' || value === '' || value === undefined || value === null) return false;
  throw new ShapeError('reduceOnly 字段格式无效');
}

function isTargetInstId(value: unknown): value is OkxKoruInstId {
  return typeof value === 'string' && TARGET_INST_IDS.has(value);
}

function parseOptionalMainUid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return OKX_USER_ID.test(trimmed) ? trimmed : null;
}

function isReadOnlyOkxPerm(perm: unknown): boolean {
  if (typeof perm !== 'string') return false;
  const granted = perm
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  return granted.includes('read_only') && !granted.includes('trade') && !granted.includes('withdraw');
}

function optionalBalanceMetric(value: unknown, name: string): string | null {
  try {
    return optionalCash(value, name);
  } catch {
    return null;
  }
}

export function createOkxKoruClient(options: OkxKoruClientOptions = {}): OkxKoruClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (options.now ? options.now : () => performance.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let clockOffset = 0;
  let clockSynced: { at: number; mono: number } | null = null;

  async function syncClock(signal: AbortSignal): Promise<void> {
    const before = now();
    const combined = anySignal([signal], timeoutMs);
    const reply = await exchange(
      fetchImpl,
      timeoutMs,
      { url: `${baseUrl}/api/v5/public/time`, method: 'GET', maxBytes: 4_096 },
      { signal: combined },
    );
    const after = now();
    const afterMono = monotonic();
    const failure = classifyReply(reply);
    let ts: unknown;
    try {
      if (!failure) {
        ts = record(list(record(reply.data, '服务器时间').data, '服务器时间', 1)[0], '服务器时间').ts;
      }
    } catch {
      ts = undefined;
    }
    if (typeof ts !== 'string' || !/^\d{1,16}$/.test(ts) || after - before > 5_000) {
      throw new OkxKoruClientError('read-failed', 'OKX 服务器时间读取失败');
    }
    const next = Math.round(Number(ts) - (before + after) / 2);
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_CLOCK_OFFSET_MS) {
      throw new OkxKoruClientError('read-failed', `本机时钟与 OKX 相差 ${next} 毫秒，超过允许上限`);
    }
    clockOffset = next;
    clockSynced = { at: after, mono: afterMono };
  }

  function needsClockResync(): boolean {
    if (!clockSynced) return true;
    const elapsed = now() - clockSynced.at;
    const elapsedMono = monotonic() - clockSynced.mono;
    return elapsedMono > CLOCK_SYNC_TTL_MS || Math.abs(elapsed - elapsedMono) > CLOCK_JUMP_MS;
  }

  async function signedGet(
    creds: LiveCredentials,
    path: string,
    params: Record<string, string>,
    signal: AbortSignal,
    allowNotFound = false,
  ): Promise<unknown[] | null> {
    const valid = assertValidCreds(creds);
    const qs = new URLSearchParams(params).toString();
    const requestPath = `${path}${qs ? `?${qs}` : ''}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      let headers: Record<string, string>;
      try {
        const signedAt = now() + clockOffset;
        headers = okxAuthHeaders(valid, {
          timestamp: new Date(signedAt).toISOString(),
          method: 'GET',
          requestPath,
          body: '',
        });
      } catch (err) {
        throw new OkxKoruClientError('read-failed', `OKX 请求签名失败：${describe(err)}`);
      }
      const combined = anySignal([signal], timeoutMs);
      let reply: HttpReply;
      try {
        reply = await exchange(
          fetchImpl,
          timeoutMs,
          { url: `${baseUrl}${requestPath}`, method: 'GET', headers },
          { signal: combined },
        );
      } catch (err) {
        throw new OkxKoruClientError('read-failed', sanitizeErrorText(err));
      }
      const failure = classifyReply(reply);
      if (!failure) {
        try {
          return list(record(reply.data, '应答').data, '应答数据');
        } catch (err) {
          throw new OkxKoruClientError('read-failed', `OKX 应答无法使用：${describe(err)}`);
        }
      }
      if (failure.kind === 'timestamp' && attempt === 0) {
        await syncClock(signal);
        continue;
      }
      if (failure.kind === 'not-found' && allowNotFound) {
        return null;
      }
      throw new OkxKoruClientError('read-failed', failure.message, failure.code);
    }
    throw new OkxKoruClientError('read-failed', 'OKX 请求重试次数耗尽');
  }

  type SignedPostOutcome =
    | { kind: 'ok'; data: unknown[] }
    | { kind: 'rejected'; code: string; message: string }
    | { kind: 'already_closed'; code: string; message: string }
    | { kind: 'not_sent'; message: string }
    | { kind: 'uncertain'; code?: string; message: string };

  async function signedPost(
    creds: LiveCredentials,
    path: string,
    payload: Record<string, unknown>,
    options: { signal: AbortSignal; beforeSend?: () => void; expectedClOrdId?: string },
  ): Promise<SignedPostOutcome> {
    let valid: LiveCredentials & { passphrase: string };
    try {
      valid = assertValidCreds(creds);
    } catch (err) {
      return { kind: 'not_sent', message: sanitizeErrorText(err) };
    }
    const { signal, beforeSend, expectedClOrdId } = options;
    if (signal.aborted) {
      return { kind: 'not_sent', message: '请求已取消，未发送' };
    }

    if (needsClockResync()) {
      try {
        await syncClock(signal);
      } catch (err) {
        return { kind: 'not_sent', message: `OKX 时钟同步失败，未发送：${sanitizeErrorText(err)}` };
      }
    }

    const body = JSON.stringify(payload);
    for (let attempt = 0; attempt < 2; attempt++) {
      let headers: Record<string, string>;
      try {
        const signedAt = now() + clockOffset;
        headers = {
          ...okxAuthHeaders(valid, {
            timestamp: new Date(signedAt).toISOString(),
            method: 'POST',
            requestPath: path,
            body,
          }),
          'Content-Type': 'application/json',
          expTime: String(signedAt + REQUEST_EXPIRY_MS),
        };
      } catch (err) {
        return attempt === 0
          ? { kind: 'not_sent', message: `OKX 签名失败，未发送：${describe(err)}` }
          : { kind: 'rejected', code: TIMESTAMP_CODE, message: `OKX 50102 后重签失败：${describe(err)}` };
      }

      const combined = anySignal([signal], timeoutMs);
      let reply: HttpReply;
      try {
        reply = await exchange(
          fetchImpl,
          timeoutMs,
          { url: `${baseUrl}${path}`, method: 'POST', headers, body },
          { signal: combined, beforeSend: beforeSend ?? (() => {}) },
        );
      } catch (err) {
        if (err instanceof VenueError && err.kind === 'not-sent') {
          return attempt === 0
            ? { kind: 'not_sent', message: sanitizeErrorText(err) }
            : { kind: 'rejected', code: TIMESTAMP_CODE, message: `OKX 50102 后发送前守卫拒绝未重发：${sanitizeErrorText(err)}` };
        }
        // 超时、5xx、网络异常、解析异常：绝不重试，直接返回 uncertain！
        return { kind: 'uncertain', message: sanitizeErrorText(err) };
      }

      const failure = classifyReply(reply);
      if (!failure) {
        try {
          return { kind: 'ok', data: list(record(reply.data, '应答').data, '应答数据') };
        } catch (err) {
          return { kind: 'uncertain', message: `OKX 写应答格式无法确认：${describe(err)}` };
        }
      }

      const clOrdId = expectedClOrdId ?? payload.clOrdId;
      if (failure.kind === 'timestamp' && attempt === 0) {
        if (!isWriteRefusal(reply.data, TIMESTAMP_CODE, clOrdId)) {
          return { kind: 'uncertain', code: TIMESTAMP_CODE, message: 'OKX 50102 拒单回报与委托信息冲突' };
        }
        try {
          await syncClock(signal);
        } catch (err) {
          return { kind: 'rejected', code: TIMESTAMP_CODE, message: `${failure.message}；时钟同步失败：${sanitizeErrorText(err)}` };
        }
        continue;
      }

      if (failure.kind === 'already-closed') {
        if (isWriteRefusal(reply.data, ALREADY_CLOSED_CANCEL_CODE, clOrdId)) {
          return { kind: 'already_closed', code: ALREADY_CLOSED_CANCEL_CODE, message: failure.message };
        }
        return { kind: 'uncertain', code: ALREADY_CLOSED_CANCEL_CODE, message: failure.message };
      }

      if (failure.kind === 'rejected' || failure.kind === 'timestamp') {
        const expectedCode = failure.kind === 'timestamp' ? TIMESTAMP_CODE : failure.code;
        if (!isWriteRefusal(reply.data, expectedCode, clOrdId)) {
          return { kind: 'uncertain', code: expectedCode, message: 'OKX 拒单回报与委托信息冲突，按未决处理' };
        }
        return { kind: 'rejected', code: expectedCode ?? 'rejected', message: failure.message };
      }

      return { kind: 'uncertain', code: failure.code, message: failure.message };
    }
    return { kind: 'uncertain', message: 'OKX 写请求状态未明' };
  }

  async function verifyCredentials(creds: LiveCredentials, signal: AbortSignal): Promise<OkxAccountConfigInfo> {
    const valid = assertValidCreds(creds);
    const requestPath = '/api/v5/account/config';
    let localOffset = clockOffset;

    for (let attempt = 0; attempt < 2; attempt++) {
      let headers: Record<string, string>;
      try {
        headers = okxAuthHeaders(valid, {
          timestamp: new Date(now() + localOffset).toISOString(),
          method: 'GET',
          requestPath,
          body: '',
        });
      } catch {
        throw new OkxAccountDenied('OKX 凭据签名失败，请核对 API Key、Secret 与 Passphrase');
      }

      const combined = anySignal([signal], timeoutMs);
      let reply: HttpReply;
      try {
        reply = await exchange(
          fetchImpl,
          timeoutMs,
          { url: `${baseUrl}${requestPath}`, method: 'GET', headers },
          { signal: combined },
        );
      } catch {
        throw new Error('暂时无法向 OKX 核实账户配置');
      }

      const root = isRecord(reply.data) ? reply.data : null;
      const code = typeof root?.code === 'string' && /^\d{1,8}$/.test(root.code) ? root.code : null;
      if (reply.status >= 200 && reply.status < 300 && code === '0') {
        const data = root?.data;
        const row = Array.isArray(data) && data.length === 1 && isRecord(data[0]) ? data[0] : null;
        if (!row) throw new Error('暂时无法向 OKX 核实账户配置');
        const uid = typeof row.uid === 'string' ? row.uid.trim() : '';
        if (!OKX_USER_ID.test(uid)) throw new Error('暂时无法向 OKX 核实账户 UID');
        const mainUid = parseOptionalMainUid(row.mainUid);
        const permProblem = okxPermissionProblem(row.perm);
        if (permProblem) {
          if (isReadOnlyOkxPerm(row.perm)) {
            throw new OkxReadOnlyKeyError(`OKX 密钥为只读权限（缺少交易权限），严禁用于交易：${permProblem}`);
          }
          throw new OkxAccountDenied(`OKX 密钥权限或 IP 不符合要求：${permProblem}`);
        }
        const ipProblem = okxIpProblem(row.ip);
        if (ipProblem) throw new OkxAccountDenied(`OKX 密钥权限或 IP 不符合要求：${ipProblem}`);
        const accountProblem = okxAccountProblem(row.acctLv, row.posMode);
        if (accountProblem) throw new OkxAccountDenied(accountProblem);
        const posMode: OkxPosMode = row.posMode === 'net_mode' ? 'one-way' : 'hedge';
        return {
          uid,
          mainUid,
          posMode,
          acctLv: String(row.acctLv),
          warnings: [],
        };
      }

      if (code === TIMESTAMP_CODE && attempt === 0) {
        try {
          await syncClock(signal);
          localOffset = clockOffset;
        } catch (err) {
          throw new Error(`暂时无法向 OKX 同步服务器时间：${sanitizeErrorText(err)}`);
        }
        continue;
      }

      const denied = code !== null && reply.status < 500 && reply.status !== 429 && Object.hasOwn(OKX_DENIED_CODES, code)
        ? OKX_DENIED_CODES[code]
        : undefined;
      if (denied !== undefined) {
        throw new OkxAccountDenied(`OKX 拒绝了这组凭据：${denied}`);
      }
      throw new Error(`暂时无法向 OKX 核实账户配置（HTTP ${reply.status}${code ? `，错误码 ${code}` : ''}）`);
    }
    throw new Error('暂时无法向 OKX 核实账户配置');
  }

  async function readAccountConfig(creds: LiveCredentials, signal: AbortSignal): Promise<OkxAccountConfigInfo> {
    const data = await signedGet(creds, '/api/v5/account/config', {}, signal);
    if (!data || data.length !== 1) throw new OkxKoruClientError('read-failed', 'OKX 账户配置不是单条记录');
    const row = record(data[0], '账户配置');
    const uid = identifier(row.uid, 'OKX UID');
    if (!OKX_USER_ID.test(uid)) throw new OkxKoruClientError('read-failed', `OKX UID 格式无效（${maskOkx(uid) ?? '***'}）`);
    const mainUid = parseOptionalMainUid(row.mainUid);
    const permProblem = okxPermissionProblem(row.perm);
    if (permProblem) {
      if (isReadOnlyOkxPerm(row.perm)) {
        throw new OkxKoruClientError(
          'read-failed',
          `OKX 密钥为只读权限（缺少交易权限），严禁用于交易：${permProblem}`,
          'read_only_key_rejected',
        );
      }
      throw new OkxKoruClientError('read-failed', `OKX 密钥权限或 IP 不符合要求：${permProblem}`);
    }
    const ipProblem = okxIpProblem(row.ip);
    if (ipProblem) throw new OkxKoruClientError('read-failed', `OKX 密钥权限或 IP 不符合要求：${ipProblem}`);
    const accountProblem = okxAccountProblem(row.acctLv, row.posMode);
    if (accountProblem) throw new OkxKoruClientError('read-failed', accountProblem);
    return {
      uid,
      mainUid,
      posMode: row.posMode === 'net_mode' ? 'one-way' : 'hedge',
      acctLv: String(row.acctLv),
      warnings: [],
    };
  }

  async function readBalance(creds: LiveCredentials, signal: AbortSignal): Promise<OkxBalanceInfo> {
    const data = await signedGet(creds, '/api/v5/account/balance', { ccy: 'USDT' }, signal);
    if (!data || data.length !== 1) throw new OkxKoruClientError('read-failed', 'OKX 账户余额应答不是单条记录');
    try {
      const acct = record(data[0], '账户余额');
      const equityUsd = optionalCash(acct.totalEq, '账户总权益');
      const imUsd = optionalBalanceMetric(acct.imr, '初始保证金');
      const mmUsd = optionalBalanceMetric(acct.mmr, '维持保证金');
      const mgnRatio = optionalBalanceMetric(acct.mgnRatio, '保证金率');
      const details = Array.isArray(acct.details) ? acct.details.map(item => record(item, '币种余额')) : [];
      const usdt = details.find(item => item.ccy === 'USDT');
      const availEq = optionalCash(usdt?.availEq, 'USDT 可用权益');
      const availBal = optionalCash(usdt?.availBal, 'USDT 可用余额');
      const usdtEquity = optionalCash(usdt?.eq, 'USDT 权益');
      return {
        equityUsd,
        availUsdt: availEq ?? availBal,
        usdtEquity,
        imUsd,
        mmUsd,
        mgnRatio,
        fetchedAt: now(),
      };
    } catch (err) {
      throw new OkxKoruClientError('read-failed', `OKX 余额数据解析失败：${describe(err)}`);
    }
  }

  async function readLeverageInfo(creds: LiveCredentials, signal: AbortSignal): Promise<OkxLeverageInfo> {
    const data = await signedGet(
      creds,
      '/api/v5/account/leverage-info',
      { instId: `${OKX_EWY_INST_ID},${OKX_KORU_INST_ID}`, mgnMode: 'cross' },
      signal,
    );
    let ewyLeverage: string | null = null;
    let koruLeverage: string | null = null;
    try {
      for (const item of data ?? []) {
        const row = record(item, '杠杆信息');
        const lever = optionalPositiveCash(row.lever, '杠杆倍数');
        if (!lever) continue;
        if (row.instId === OKX_EWY_INST_ID) {
          if (row.posSide === 'long' || row.posSide === 'net' || ewyLeverage === null) ewyLeverage = lever;
        } else if (row.instId === OKX_KORU_INST_ID) {
          if (row.posSide === 'short' || row.posSide === 'net' || koruLeverage === null) koruLeverage = lever;
        }
      }
    } catch (err) {
      throw new OkxKoruClientError('read-failed', `OKX 杠杆信息解析失败：${describe(err)}`);
    }
    return { ewyLeverage, koruLeverage, fetchedAt: now() };
  }

  async function readPositions(creds: LiveCredentials, posMode: OkxPosMode, signal: AbortSignal): Promise<OkxRemotePosition[]> {
    const data = await signedGet(creds, '/api/v5/account/positions', { instType: 'SWAP' }, signal);
    const out: OkxRemotePosition[] = [];
    const seen = new Set<string>();
    try {
      for (const item of data ?? []) {
        const row = record(item, '持仓');
        if (!isTargetInstId(row.instId)) continue;
        if (row.instType !== undefined && row.instType !== 'SWAP') {
          throw new ShapeError('持仓合约类型不是 SWAP');
        }
        if (row.mgnMode !== 'cross' && row.mgnMode !== 'isolated') {
          throw new ShapeError('持仓保证金模式无法识别');
        }
        const posSide = parsePosSide(row.posSide);
        if ((posSide === 'net') !== (posMode === 'one-way')) {
          throw new ShapeError('持仓方向与账户持仓模式不一致');
        }
        if (row.ccy !== undefined && row.ccy !== '' && row.ccy !== 'USDT') {
          throw new ShapeError('持仓保证金币种不是 USDT');
        }
        const signedPos = cashAmount(row.pos, '持仓数量');
        if (posSide !== 'net' && cmp(signedPos, '0') < 0) {
          throw new ShapeError('双向持仓数量为负');
        }
        if (isZero(signedPos)) continue;
        const side: 'long' | 'short' = posSide === 'net'
          ? (cmp(signedPos, '0') > 0 ? 'long' : 'short')
          : posSide;
        const qty = cmp(signedPos, '0') < 0 ? sub('0', signedPos) : signedPos;
        const key = `${row.instId}:${side}:${row.mgnMode}`;
        if (seen.has(key)) throw new ShapeError('同一方向和保证金模式的持仓重复');
        seen.add(key);
        out.push({
          instId: row.instId,
          mgnMode: row.mgnMode,
          posSide,
          side,
          qty,
          avgPx: optionalPrice(row.avgPx, '开仓均价'),
          markPx: optionalPrice(row.markPx, '标记价格'),
          upl: optionalCash(row.upl, '未实现盈亏'),
          lever: optionalPositiveCash(row.lever, '杠杆倍数'),
          uTime: optionalMillis(row.uTime, '持仓更新时间'),
        });
      }
      return out;
    } catch (err) {
      if (err instanceof OkxKoruClientError) throw err;
      throw new OkxKoruClientError('read-failed', `OKX 持仓解析失败：${describe(err)}`);
    }
  }

  async function readPendingOrders(
    creds: LiveCredentials,
    signal: AbortSignal,
  ): Promise<{ orders: OkxRemotePendingOrder[]; algos: OkxRemoteAlgoOrder[] }> {
    const orders: OkxRemotePendingOrder[] = [];
    const seenOrders = new Set<string>();
    const orderCursorGuard = createPageCursorGuard('活动挂单分页游标重复');

    try {
      let after = '';
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new ShapeError(`活动挂单超过 ${MAX_PAGES} 页`);
        const data = await signedGet(
          creds,
          '/api/v5/trade/orders-pending',
          { instType: 'SWAP', limit: String(PAGE_SIZE), ...(after ? { after } : {}) },
          signal,
        );
        const rows = list(data, '活动挂单', PAGE_SIZE);
        for (const item of rows) {
          const row = record(item, '活动挂单');
          const ordId = identifier(row.ordId, '交易所订单号');
          if (seenOrders.has(ordId)) throw new ShapeError('活动挂单重复');
          seenOrders.add(ordId);
          if (!isTargetInstId(row.instId)) continue;
          const clOrdId = typeof row.clOrdId === 'string' ? row.clOrdId : '';
          orders.push({
            ordId,
            clOrdId,
            instId: row.instId,
            tdMode: typeof row.tdMode === 'string' ? row.tdMode : '',
            side: parseSide(row.side),
            posSide: parsePosSide(row.posSide),
            ordType: typeof row.ordType === 'string' ? row.ordType : '',
            px: row.px === '' || row.px === undefined || row.px === null ? '0' : amount(row.px, '挂单价格', 'nonnegative'),
            sz: amount(row.sz, '挂单数量', 'positive'),
            accFillSz: row.accFillSz === '' || row.accFillSz === undefined || row.accFillSz === null
              ? '0'
              : amount(row.accFillSz, '累计成交数量', 'nonnegative'),
            uTime: millis(row.uTime || row.cTime, '挂单更新时间'),
            reduceOnly: parseBoolFlag(row.reduceOnly),
            state: typeof row.state === 'string' ? row.state : '',
          });
        }
        if (rows.length < PAGE_SIZE) break;
        const nextAfter = identifier(record(rows.at(-1), '活动挂单').ordId, '活动挂单分页编号');
        orderCursorGuard(nextAfter, rows.length);
        after = nextAfter;
      }

      const algos: OkxRemoteAlgoOrder[] = [];
      const seenAlgos = new Set<string>();
      for (const ordType of ALGO_ORD_TYPES) {
        const algoCursorGuard = createPageCursorGuard(`条件单(${ordType})分页游标重复`);
        let algoAfter = '';
        for (let page = 0; ; page++) {
          if (page >= MAX_PAGES) throw new ShapeError(`条件单(${ordType})超过 ${MAX_PAGES} 页`);
          const data = await signedGet(
            creds,
            '/api/v5/trade/orders-algo-pending',
            { instType: 'SWAP', ordType, limit: String(PAGE_SIZE), ...(algoAfter ? { after: algoAfter } : {}) },
            signal,
          );
          const rows = list(data, '条件单', PAGE_SIZE);
          for (const item of rows) {
            const row = record(item, '条件单');
            const algoId = identifier(row.algoId, '策略委托编号');
            if (seenAlgos.has(algoId)) continue;
            seenAlgos.add(algoId);
            if (!isTargetInstId(row.instId)) continue;
            algos.push({
              algoId,
              instId: row.instId,
              ordType: typeof row.ordType === 'string' ? row.ordType : ordType,
              side: typeof row.side === 'string' ? row.side : '',
              posSide: typeof row.posSide === 'string' ? row.posSide : '',
              sz: typeof row.sz === 'string' ? row.sz : '0',
              state: typeof row.state === 'string' ? row.state : '',
            });
          }
          if (rows.length < PAGE_SIZE) break;
          const nextAfter = identifier(record(rows.at(-1), '条件单').algoId, '条件单分页编号');
          algoCursorGuard(nextAfter, rows.length);
          algoAfter = nextAfter;
        }
      }

      return { orders, algos };
    } catch (err) {
      if (err instanceof OkxKoruClientError) throw err;
      throw new OkxKoruClientError('read-failed', `OKX 活动挂单读取失败：${describe(err)}`);
    }
  }

  async function placeOrder(
    creds: LiveCredentials,
    params: OkxPlaceOrderParams,
    callOpts: { signal: AbortSignal; beforeSend?: () => void },
  ): Promise<OkxPlaceOrderResult> {
    if (!isTargetInstId(params.instId)) {
      return { kind: 'not_sent', message: `不允许的合约：${String(params.instId)}` };
    }
    if (!/^[A-Za-z0-9]{1,32}$/.test(params.clOrdId)) {
      return { kind: 'not_sent', message: 'clOrdId 格式无效' };
    }
    try {
      amount(params.px, '委托价格', 'positive');
      amount(params.sz, '委托数量', 'positive');
    } catch (err) {
      return { kind: 'not_sent', message: `委托价格或数量无效：${describe(err)}` };
    }
    if (params.posMode === 'one-way' && params.posSide !== 'net') {
      return { kind: 'not_sent', message: '单向持仓模式 posSide 必须为 net' };
    }
    if (params.posMode === 'hedge') {
      if (params.posSide !== 'long' && params.posSide !== 'short') {
        return { kind: 'not_sent', message: '双向持仓模式 posSide 必须为 long 或 short' };
      }
      if (hedgeClose(params.side, params.posSide) !== params.reduceOnly) {
        return { kind: 'not_sent', message: '双向持仓模式下方向与只减仓意图不一致' };
      }
    }

    const body: Record<string, unknown> = {
      instId: params.instId,
      tdMode: 'cross',
      clOrdId: params.clOrdId,
      side: params.side,
      posSide: params.posSide,
      ordType: params.ordType,
      px: params.px,
      sz: params.sz,
      ...(params.posMode === 'one-way' ? { reduceOnly: params.reduceOnly } : {}),
    };

    const res = await signedPost(creds, '/api/v5/trade/order', body, {
      signal: callOpts.signal,
      beforeSend: callOpts.beforeSend,
      expectedClOrdId: params.clOrdId,
    });

    if (res.kind === 'not_sent') return res;
    if (res.kind === 'uncertain') return res;
    if (res.kind === 'already_closed') {
      return { kind: 'uncertain', code: res.code, message: res.message };
    }
    if (res.kind === 'rejected') {
      const postOnlyRejected = params.ordType === 'post_only' && (res.code === '51006' || res.message.includes('post_only'));
      return { kind: 'rejected', code: res.code, message: res.message, postOnlyRejected };
    }

    // 解析下单回执
    try {
      if (res.data.length !== 1) throw new ShapeError('下单回执不是单条记录');
      const row = record(res.data[0], '下单回执');
      if (row.sCode !== '0') {
        const sCode = typeof row.sCode === 'string' ? row.sCode : '';
        const sMsg = typeof row.sMsg === 'string' ? row.sMsg : '';
        if (sCode && KNOWN_WRITE_REJECTIONS.has(sCode) && (row.ordId === '' || row.ordId === undefined || row.ordId === null)) {
          return {
            kind: 'rejected',
            code: sCode,
            message: `OKX 下单被拒（${sCode}）：${sMsg.slice(0, 120)}`,
            postOnlyRejected: params.ordType === 'post_only' && (sCode === '51006' || sMsg.toLowerCase().includes('post')),
          };
        }
        return { kind: 'uncertain', code: sCode || undefined, message: `OKX 下单回执状态异常（sCode=${sCode}）` };
      }
      const ordId = checkedOrderId(row.ordId);
      if (row.clOrdId !== params.clOrdId) {
        throw new ShapeError('下单回执 clOrdId 与请求不一致');
      }
      const ts = optionalMillis(row.ts, '回执时间') ?? now();
      return { kind: 'accepted', ordId, clOrdId: params.clOrdId, ts };
    } catch (err) {
      return { kind: 'uncertain', message: `OKX 下单回执无法解析：${describe(err)}` };
    }
  }

  async function queryOrder(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId?: string | null; clOrdId?: string | null },
    signal: AbortSignal,
  ): Promise<OkxRemoteOrderDetail | null> {
    if (!params.ordId && !params.clOrdId) {
      throw new OkxKoruClientError('read-failed', '查单必须提供 ordId 或 clOrdId');
    }
    const query: Record<string, string> = {
      instId: params.instId,
      ...(params.ordId ? { ordId: params.ordId } : { clOrdId: params.clOrdId! }),
    };
    const data = await signedGet(creds, '/api/v5/trade/order', query, signal, true);
    if (data === null) return null; // 51603
    if (data.length === 0) throw new OkxKoruClientError('read-failed', 'OKX 查单应答成功但没有委托记录（L093）');
    if (data.length > 1) throw new OkxKoruClientError('read-failed', 'OKX 同一单号返回了多笔委托');

    try {
      const row = record(data[0], '委托详情');
      if (row.instId !== params.instId) throw new ShapeError('委托详情合约与请求不一致');
      const ordId = checkedOrderId(row.ordId, params.ordId ?? undefined);
      const clOrdId = typeof row.clOrdId === 'string' ? row.clOrdId : '';
      if (params.clOrdId && clOrdId !== params.clOrdId) {
        throw new ShapeError('委托详情 clOrdId 与请求不一致');
      }
      const side = parseSide(row.side);
      const posSide = parsePosSide(row.posSide);
      const ordType = typeof row.ordType === 'string' ? row.ordType : '';
      const tdMode = typeof row.tdMode === 'string' ? row.tdMode : '';
      const px = row.px === '' || row.px === undefined || row.px === null ? '0' : amount(row.px, '委托价格', 'nonnegative');
      const sz = amount(row.sz, '委托数量', 'positive');
      const accFillSz = row.accFillSz === '' || row.accFillSz === undefined || row.accFillSz === null
        ? '0'
        : amount(row.accFillSz, '成交数量', 'nonnegative');
      if (cmp(accFillSz, sz) > 0) throw new ShapeError('成交数量大于委托数量');
      const avgPx = isZero(accFillSz) ? null : optionalPrice(row.avgPx, '成交均价');
      if (!isZero(accFillSz) && avgPx === null) throw new ShapeError('有成交但缺少成交均价');
      const fee = row.fee === undefined || row.fee === null || row.fee === '' ? '0' : cashAmount(row.fee, '手续费');
      const feeCcy = typeof row.feeCcy === 'string' && row.feeCcy ? row.feeCcy : null;
      const reduceOnly = parseBoolFlag(row.reduceOnly);

      const rawState = row.state;
      if (
        rawState !== 'live'
        && rawState !== 'partially_filled'
        && rawState !== 'filled'
        && rawState !== 'canceled'
        && rawState !== 'mmp_canceled'
      ) {
        throw new ShapeError(`无法识别的委托状态：${String(rawState).slice(0, 32)}`);
      }
      if (rawState === 'filled' && cmp(accFillSz, sz) !== 0) {
        throw new ShapeError('filled 状态但累计成交量小于委托量');
      }

      const cancelSource = typeof row.cancelSource === 'string' && row.cancelSource !== '' ? row.cancelSource : null;
      const postOnlyCanceled = rawState === 'canceled'
        && ordType === 'post_only'
        && isZero(accFillSz)
        && cancelSource === POST_ONLY_TAKER_CANCEL;
      const nonIocCanceled = rawState === 'mmp_canceled'
        || (cancelSource !== null && NON_IOC_CANCEL_SOURCES.has(cancelSource));

      const terminal = rawState === 'filled' || rawState === 'canceled' || rawState === 'mmp_canceled';
      const status: OkxRemoteOrderDetail['status'] = rawState === 'live'
        ? 'working'
        : rawState === 'partially_filled'
          ? 'partially_filled'
          : rawState === 'filled'
            ? 'filled'
            : postOnlyCanceled
              ? 'expired'
              : 'canceled';

      const cTime = millis(row.cTime || row.uTime, '委托创建时间');
      const uTime = millis(row.uTime || row.cTime, '委托更新时间');

      return {
        ordId,
        clOrdId,
        instId: params.instId,
        tdMode,
        side,
        posSide,
        ordType,
        px,
        sz,
        accFillSz,
        avgPx,
        fee,
        feeCcy,
        reduceOnly,
        state: rawState,
        status,
        terminal,
        cancelSource,
        postOnlyCanceled,
        nonIocCanceled,
        cTime,
        uTime,
      };
    } catch (err) {
      if (err instanceof OkxKoruClientError) throw err;
      throw new OkxKoruClientError('read-failed', `OKX 委托详情解析失败：${describe(err)}`);
    }
  }

  async function cancelOrder(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId?: string | null; clOrdId?: string | null },
    callOpts: { signal: AbortSignal; beforeSend?: () => void },
  ): Promise<OkxCancelOrderResult> {
    if (!params.ordId && !params.clOrdId) {
      return { kind: 'not_sent', message: '撤单必须提供 ordId 或 clOrdId' };
    }
    const body: Record<string, unknown> = {
      instId: params.instId,
      ...(params.ordId ? { ordId: params.ordId } : { clOrdId: params.clOrdId }),
    };
    const res = await signedPost(creds, '/api/v5/trade/cancel-order', body, {
      signal: callOpts.signal,
      beforeSend: callOpts.beforeSend,
      expectedClOrdId: params.clOrdId ?? undefined,
    });
    if (res.kind !== 'ok') return res;

    try {
      if (res.data.length !== 1) throw new ShapeError('撤单回执不是单条记录');
      const row = record(res.data[0], '撤单回执');
      if (row.sCode === ALREADY_CLOSED_CANCEL_CODE) {
        return { kind: 'already_closed', code: ALREADY_CLOSED_CANCEL_CODE, message: String(row.sMsg ?? '订单已终态') };
      }
      if (row.sCode !== '0') {
        const sCode = typeof row.sCode === 'string' ? row.sCode : '';
        return { kind: 'uncertain', code: sCode || undefined, message: `OKX 撤单回执异常（sCode=${sCode}）` };
      }
      const ordId = checkedOrderId(row.ordId, params.ordId ?? undefined);
      const clOrdId = typeof row.clOrdId === 'string' ? row.clOrdId : (params.clOrdId ?? '');
      return { kind: 'accepted', ordId, clOrdId };
    } catch (err) {
      return { kind: 'uncertain', message: `OKX 撤单回执解析失败：${describe(err)}` };
    }
  }

  async function readOrderFills(
    creds: LiveCredentials,
    params: { instId: OkxKoruInstId; ordId: string },
    signal: AbortSignal,
  ): Promise<OkxOrderFillEvidence[]> {
    const byTradeId = new Map<string, OkxOrderFillEvidence>();
    const seenBillIds = new Set<string>();
    const cursorGuard = createPageCursorGuard('成交分页游标重复，无法确认读全');
    let after = '';
    let prevBillIdNum: bigint | null = null;

    try {
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES) throw new ShapeError(`成交明细超过 ${MAX_PAGES} 页上限`);
        const data = await signedGet(
          creds,
          '/api/v5/trade/fills',
          {
            instType: 'SWAP',
            instId: params.instId,
            ordId: params.ordId,
            limit: String(PAGE_SIZE),
            ...(after ? { after } : {}),
          },
          signal,
        );
        const rows = list(data, '成交明细', PAGE_SIZE);
        let lastBillId: string | null = null;
        for (const item of rows) {
          const row = record(item, '成交明细');
          if (row.instId !== params.instId) throw new ShapeError('成交明细合约与请求不一致');
          const ordId = checkedOrderId(row.ordId, params.ordId);
          const tradeId = identifier(row.tradeId, '成交编号');
          const billId = identifier(row.billId, '成交分页编号 billId');
          if (!/^\d{1,30}$/.test(billId)) {
            throw new ShapeError(`成交分页编号 billId 格式无效：${billId.slice(0, 32)}`);
          }
          if (seenBillIds.has(billId)) {
            throw new ShapeError(`成交分页编号 billId(${billId}) 重复`);
          }
          const curBillNum = BigInt(billId);
          if (prevBillIdNum !== null && curBillNum >= prevBillIdNum) {
            throw new ShapeError(`成交分页编号 billId 未严格逐行递减（${billId} >= ${prevBillIdNum}）`);
          }
          seenBillIds.add(billId);
          prevBillIdNum = curBillNum;
          lastBillId = billId;

          const side = parseSide(row.side);
          const fillSz = amount(row.fillSz, '成交数量', 'positive');
          const fillPx = amount(row.fillPx, '成交价格', 'positive');
          const fee = row.fee === undefined || row.fee === null || row.fee === '' ? '0' : cashAmount(row.fee, '成交手续费');
          const ts = millis(row.ts ?? row.fillTime, '成交时间');

          const existing = byTradeId.get(tradeId);
          if (existing) {
            if (existing.ordId !== ordId || cmp(existing.fillSz, fillSz) !== 0 || cmp(existing.fillPx, fillPx) !== 0) {
              throw new ShapeError(`同一 tradeId(${tradeId}) 出现不一致的成交记录`);
            }
          } else {
            byTradeId.set(tradeId, {
              tradeId,
              ordId,
              instId: params.instId,
              side,
              fillSz,
              fillPx,
              fee,
              ts,
            });
          }
        }

        if (rows.length < PAGE_SIZE) break;
        if (!lastBillId) throw new ShapeError('成交分页缺少 billId 游标');
        cursorGuard(lastBillId, rows.length);
        after = lastBillId;
      }

      return [...byTradeId.values()].sort((a, b) => a.ts - b.ts || a.tradeId.localeCompare(b.tradeId));
    } catch (err) {
      if (err instanceof OkxKoruClientError) throw err;
      throw new OkxKoruClientError('read-failed', `OKX 成交明细读取失败：${describe(err)}`);
    }
  }

  return {
    verifyCredentials,
    readAccountConfig,
    readBalance,
    readLeverageInfo,
    readPositions,
    readPendingOrders,
    placeOrder,
    queryOrder,
    cancelOrder,
    readOrderFills,
  };
}
