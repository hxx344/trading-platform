// Gate 双池保证金后台只读缓存（docs/global-risk.md 第 6 节）：
// - 独立维护「Gate 常规保证金（统一账户/经典合约）」与「Gate CrossEx 跨所全仓保证金」两个独立清算池槽位
// - GET /api/risk/overview 只同步读内存快照（0 外网阻塞）；CrossEx 活跃拉取时直接复用内存 Account 快照避免重复轮询
// - 遵守 L206（anySignal + 8s 超时，严禁 AbortSignal.any）、L207（凭据变更/吊销同步清空）、L209（401/403 立即清零数值并退避 120s）
import { anySignal } from '../any-signal.mjs';
import type { Account as CrossExAccount } from '../crossex/types.ts';
import { gateAuthHeaders } from '../vendor/gate.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { hashGateUid, maskCredentialIdentity, type GateMarginCandidate } from './credential-reuse.ts';

export const GATE_MARGIN_HOST = 'https://api.gateio.ws';
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_STALE_MS = 90_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const MODE_CACHE_TTL_MS = 600_000;
const NOT_OPENED_RECHECK_MS = 600_000;
const AUTH_BACKOFF_MS = 120_000;
const TRANSIENT_BACKOFF_FIRST_MS = 60_000;
const TRANSIENT_BACKOFF_MAX_MS = 120_000;
const CROSSEX_LIVE_SKIP_MS = 25_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

const DENIED_LABELS = new Set([
  'INVALID_CREDENTIALS',
  'INVALID_KEY',
  'INVALID_SIGNATURE',
  'IP_FORBIDDEN',
  'FORBIDDEN',
  'ACCOUNT_LOCKED',
]);

const UNIFIED_NOT_OPENED_LABELS = new Set([
  'USER_NOT_FOUND',
  'UNIFIED_ACCOUNT_NOT_EXIST',
  'ACCOUNT_NOT_FOUND',
]);

const CROSSEX_NOT_OPENED_LABELS = new Set([
  'CROSSEX_ACCOUNT_NOT_EXIST',
  'USER_NOT_FOUND',
  'ACCOUNT_NOT_FOUND',
]);

export type GateAccountModeTag =
  | 'unified-multi'
  | 'unified-portfolio'
  | 'unified-single'
  | 'classic'
  | 'crossex';

export interface GateMarginCacheItem {
  venue: 'gate' | 'gate-crossex';
  source: 'crossex' | 'asset-readonly';
  equityUsd: number | null;
  availableUsd: number | null;
  initialMarginUsd: number | null;
  maintMarginUsd: number | null;
  marginUsagePct: number | null;
  maintMarginRatePct: number | null;
  accountMode: GateAccountModeTag | null;
  reuseSource: 'crossex' | 'asset:gate' | null;
  uidMasked: string | null;
  /** 仅限后端内部与 native-spread:gate 按 UID 去重使用，严禁直接输出至 HTTP 响应。 */
  uidHash: string | null;
  stale: boolean;
  error: string | null;
  permissionDenied: boolean;
  updatedAt: number | null;
}

export interface CrossExLiveAccountSnapshot {
  account: CrossExAccount;
  bindingFingerprint: string;
  updatedAt: number;
}

export interface GateMarginCacheOptions {
  resolveCandidates: (consumerId: 'overview:gate' | 'overview:gate-crossex') => GateMarginCandidate[];
  crossExLiveAccount?: () => CrossExLiveAccountSnapshot | null;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  host?: string;
  now?: () => number;
  pollMs?: number;
  staleMs?: number;
  timeoutMs?: number;
  log?: (line: string) => void;
}

type UnifiedMode = 'multi_currency' | 'portfolio' | 'single_currency' | 'classic';

interface SlotData {
  source: 'crossex' | 'asset-readonly';
  reuseSource: 'crossex' | 'asset:gate';
  equityUsd: number | null;
  availableUsd: number | null;
  initialMarginUsd: number | null;
  maintMarginUsd: number | null;
  marginUsagePct: number | null;
  maintMarginRatePct: number | null;
  accountMode: GateAccountModeTag | null;
  uidMasked: string | null;
  uidHash: string | null;
}

interface SlotState {
  epoch: number;
  refreshEpoch: number;
  refreshAbort: AbortController | null;
  activeRevision: string | null;
  data: SlotData | null;
  updatedAt: number | null;
  error: string | null;
  permissionDenied: boolean;
  notOpened: boolean;
  notOpenedUntil: number;
  nextDueAt: number;
  consecutiveFailures: number;
  refreshing: Promise<void> | null;
}

class GateAccessDeniedError extends Error {
  readonly status: number;
  readonly label: string | null;
  constructor(message: string, status: number, label: string | null) {
    super(message);
    this.status = status;
    this.label = label;
  }
}

class GateRateLimitError extends Error {}
class GateTransientError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function parseGateNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseUid(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[0-9A-Za-z_-]{1,64}$/.test(trimmed)) return trimmed;
  }
  return null;
}

/**
 * 将 Gate 统一账户 / CrossEx 倒数口径（权益 / 保证金）统一换算为总览通用的占用/维持保证金百分比（保证金 / 权益 × 100%）。
 * - 空仓（marginUsd <= 0）直接返回 0，避免 Gate 空仓占位值（'0'、'9999.9900'、''）误报 100% 高危。
 * - 有保证金占用但权益 <= 0 时保守返回 100%。
 * - 同时取直接比值与倒数换算的较大值（保守口径），上限封顶 999.99%。
 */
export function computeGateRiskPct(
  marginUsd: number | null,
  equityUsd: number | null,
  reciprocalRate: number | null,
): number | null {
  if (marginUsd === null || !Number.isFinite(marginUsd)) return null;
  if (marginUsd <= 0) return 0;
  if (equityUsd === null || !Number.isFinite(equityUsd) || equityUsd <= 0) return 100;
  const direct = (marginUsd / equityUsd) * 100;
  let inv: number | null = null;
  if (reciprocalRate !== null && Number.isFinite(reciprocalRate)) {
    inv = reciprocalRate <= 0 ? 100 : 100 / reciprocalRate;
  }
  const combined = inv !== null ? Math.max(direct, inv) : direct;
  return round2(Math.min(999.99, Math.max(0, combined)));
}

function sourceTagOf(sourceId: 'crossex' | 'asset:gate'): 'crossex' | 'asset-readonly' {
  return sourceId === 'crossex' ? 'crossex' : 'asset-readonly';
}

function deniedDiagnostic(sourceId: 'crossex' | 'asset:gate', label: string | null, status: number): string {
  if (label === 'IP_FORBIDDEN') return '服务器出口 IP 不在当前复用 Gate API 白名单内';
  if (label === 'INVALID_KEY' || label === 'INVALID_CREDENTIALS' || label === 'INVALID_SIGNATURE') {
    return '当前复用的 Gate API 凭据无效或已失效，请在对应模块更新或前往设置页切换复用源';
  }
  if (label === 'ACCOUNT_LOCKED') return 'Gate 账户已锁定，请登录 Gate 核对账户状态';
  if (sourceId === 'asset:gate') {
    return `资产只读 Gate API 缺少统一账户/合约只读权限（${label ?? `HTTP ${status}`}），请在 Gate 开启只读权限或在设置页改用 CrossEx`;
  }
  return `复用 Gate API 权限不足（${label ?? `HTTP ${status}`}），请核对密钥权限或在设置页切换复用源`;
}

function createEmptySlot(): SlotState {
  return {
    epoch: 0,
    refreshEpoch: 0,
    refreshAbort: null,
    activeRevision: null,
    data: null,
    updatedAt: null,
    error: null,
    permissionDenied: false,
    notOpened: false,
    notOpenedUntil: 0,
    nextDueAt: 0,
    consecutiveFailures: 0,
    refreshing: null,
  };
}

function clearSlot(slot: SlotState): void {
  slot.activeRevision = null;
  slot.data = null;
  slot.updatedAt = null;
  slot.error = null;
  slot.permissionDenied = false;
  slot.notOpened = false;
  slot.notOpenedUntil = 0;
  slot.nextDueAt = 0;
  slot.consecutiveFailures = 0;
}

export function createGateMarginCache(options: GateMarginCacheOptions) {
  const {
    resolveCandidates,
    crossExLiveAccount,
    fetchImpl = (url, init) => fetch(url, init),
    host = GATE_MARGIN_HOST,
    now = Date.now,
    pollMs = DEFAULT_POLL_MS,
    staleMs = DEFAULT_STALE_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    log,
  } = options;

  const slots: Record<'gate' | 'gate-crossex', SlotState> = {
    gate: createEmptySlot(),
    'gate-crossex': createEmptySlot(),
  };

  // unified_mode 探测缓存，按 cred.revision 键控，凭据变化即时失效且受容量上限保护
  const MAX_MODE_CACHE = 32;
  const modeCache = new Map<string, { mode: UnifiedMode; expiresAt: number }>();

  function setModeCache(revision: string, mode: UnifiedMode): void {
    const at = now();
    if (modeCache.size >= MAX_MODE_CACHE) {
      for (const [key, entry] of modeCache) {
        if (entry.expiresAt <= at) modeCache.delete(key);
      }
      while (modeCache.size >= MAX_MODE_CACHE) {
        const oldest = modeCache.keys().next().value;
        if (oldest === undefined) break;
        modeCache.delete(oldest);
      }
    }
    modeCache.set(revision, { mode, expiresAt: at + MODE_CACHE_TTL_MS });
  }

  let closed = false;
  let stopping = false;
  let stopController = new AbortController();
  let wakeup: (() => void) | null = null;

  function wake(): void {
    const fn = wakeup;
    wakeup = null;
    fn?.();
  }

  async function signedGet(
    cred: GateMarginCandidate,
    path: string,
    extraSignals: readonly (AbortSignal | undefined)[] = [],
  ): Promise<{ status: number; data: unknown; label: string | null }> {
    const signals: AbortSignal[] = [stopController.signal];
    for (const s of extraSignals) if (s) signals.push(s);
    const signal = anySignal(signals, timeoutMs);
    const timestamp = String(Math.floor(now() / 1000));
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...gateAuthHeaders({ apiKey: cred.apiKey, apiSecret: cred.apiSecret }, {
        method: 'GET',
        path,
        query: '',
        body: '',
        timestamp,
      }),
    };

    let response: Response;
    try {
      response = await fetchImpl(`${host}${path}`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal,
      });
    } catch {
      throw new GateTransientError(signal.aborted ? 'Gate 保证金查询超时（8 秒）' : 'Gate 保证金查询网络异常');
    }

    if (response.redirected || (response.status >= 300 && response.status <= 399)) {
      void response.body?.cancel().catch(() => {});
      throw new GateTransientError(`Gate 接口返回异常重定向（HTTP ${response.status}）`);
    }

    let data: unknown = null;
    try {
      data = await readJsonResponse(response, {
        maxBytes: response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BYTES,
        signal,
      });
    } catch {
      if (response.ok) throw new GateTransientError('Gate 保证金响应格式无效或超限');
      data = null;
    }

    const label = isObj(data) && typeof data.label === 'string' && /^[A-Z0-9_]{1,64}$/.test(data.label)
      ? data.label
      : null;

    if (response.status === 429 || label === 'TOO_MANY_REQUESTS') {
      throw new GateRateLimitError('Gate 保证金查询触发限流（HTTP 429）');
    }
    return { status: response.status, data, label };
  }

  function isDeniedResponse(status: number, label: string | null): boolean {
    return status === 401 || status === 403 || (label !== null && DENIED_LABELS.has(label));
  }

  async function probeUnifiedMode(
    cred: GateMarginCandidate,
    signals: readonly (AbortSignal | undefined)[],
    canCache: () => boolean,
  ): Promise<UnifiedMode> {
    const cached = modeCache.get(cred.revision);
    if (cached && cached.expiresAt > now()) return cached.mode;

    const reply = await signedGet(cred, '/api/v4/unified/unified_mode', signals);
    if (reply.status === 200 && isObj(reply.data) && typeof reply.data.mode === 'string' && reply.data.mode.trim()) {
      const rawMode = reply.data.mode.trim();
      const mode: UnifiedMode = rawMode === 'classic'
        ? 'classic'
        : rawMode === 'single_currency'
          ? 'single_currency'
          : rawMode === 'portfolio'
            ? 'portfolio'
            : 'multi_currency';
      if (canCache()) setModeCache(cred.revision, mode);
      return mode;
    }
    if (reply.status === 404 || (reply.status === 400 && reply.label !== null && UNIFIED_NOT_OPENED_LABELS.has(reply.label))) {
      if (canCache()) setModeCache(cred.revision, 'classic');
      return 'classic';
    }
    if (isDeniedResponse(reply.status, reply.label)) {
      throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, reply.label, reply.status), reply.status, reply.label);
    }
    throw new GateTransientError(`Gate 账户模式探测失败（HTTP ${reply.status}${reply.label ? ` · ${reply.label}` : ''}）`);
  }

  function parseUnifiedAccount(cred: GateMarginCandidate, data: Record<string, unknown>, modeTag: GateAccountModeTag): SlotData {
    const equity = parseGateNum(data.total_margin_balance)
      ?? parseGateNum(data.unified_account_total_equity)
      ?? parseGateNum(data.unified_account_total);
    const available = parseGateNum(data.total_available_margin);
    const initialMargin = parseGateNum(data.total_initial_margin);
    const maintMargin = parseGateNum(data.total_maintenance_margin);
    const imRateRecip = parseGateNum(data.total_initial_margin_rate);
    const mmRateRecip = parseGateNum(data.total_maintenance_margin_rate);
    const uid = parseUid(data.user_id) ?? cred.uidHint;

    return {
      source: sourceTagOf(cred.sourceId),
      reuseSource: cred.sourceId,
      equityUsd: equity !== null ? round2(equity) : null,
      availableUsd: available !== null ? round2(available) : null,
      initialMarginUsd: initialMargin !== null ? round2(initialMargin) : null,
      maintMarginUsd: maintMargin !== null ? round2(maintMargin) : null,
      marginUsagePct: computeGateRiskPct(initialMargin, equity, imRateRecip),
      maintMarginRatePct: computeGateRiskPct(maintMargin, equity, mmRateRecip),
      accountMode: modeTag,
      uidMasked: maskCredentialIdentity(uid) ?? cred.uidMasked,
      uidHash: hashGateUid(uid),
    };
  }

  function parseClassicFuturesAccount(
    cred: GateMarginCandidate,
    data: Record<string, unknown>,
    modeTag: 'classic' | 'unified-single',
  ): SlotData {
    const wallet = parseGateNum(data.total);
    const upnl = parseGateNum(data.unrealised_pnl);
    const crossBal = parseGateNum(data.cross_margin_balance);
    // 经典逐仓仓位下 cross_margin_balance / cross_initial_margin / cross_maintenance_margin 可返回 "0"，
    // 总权益须优先 wallet+upnl，保证金占用与维持保证金不得被 "0" 短路遮蔽（L228）。
    const walletEquity = wallet !== null && upnl !== null ? wallet + upnl : wallet;
    const equity = walletEquity ?? crossBal;
    const available = parseGateNum(data.available);
    const posMargin = parseGateNum(data.position_margin);
    const orderMargin = parseGateNum(data.order_margin);
    const crossInit = parseGateNum(data.cross_initial_margin);
    const posOrderMargin = posMargin !== null && orderMargin !== null
      ? posMargin + orderMargin
      : posMargin ?? orderMargin;
    const initialMargin = crossInit !== null && posOrderMargin !== null
      ? Math.max(crossInit, posOrderMargin)
      : crossInit ?? posOrderMargin;
    const crossMaint = parseGateNum(data.cross_maintenance_margin);
    const rawMaint = parseGateNum(data.maintenance_margin);
    let maintMargin: number | null;
    if (crossMaint !== null && rawMaint !== null) {
      maintMargin = Math.max(crossMaint, rawMaint);
    } else if (rawMaint !== null) {
      maintMargin = rawMaint;
    } else if (crossMaint !== null) {
      const isolatedOnly = crossMaint === 0 && (crossInit ?? 0) <= 0 && (posOrderMargin ?? 0) > 0;
      maintMargin = isolatedOnly ? null : crossMaint;
    } else {
      maintMargin = null;
    }
    let marginUsagePct = computeGateRiskPct(initialMargin, equity, null);
    if (marginUsagePct === null && equity !== null && equity > 0 && available !== null) {
      marginUsagePct = round2(Math.min(999.99, Math.max(0, ((equity - available) / equity) * 100)));
    }
    const maintMarginRatePct = computeGateRiskPct(maintMargin, equity, null);
    const uid = parseUid(data.user) ?? cred.uidHint;

    return {
      source: sourceTagOf(cred.sourceId),
      reuseSource: cred.sourceId,
      equityUsd: equity !== null ? round2(equity) : null,
      availableUsd: available !== null ? round2(available) : null,
      initialMarginUsd: initialMargin !== null ? round2(initialMargin) : null,
      maintMarginUsd: maintMargin !== null ? round2(maintMargin) : null,
      marginUsagePct,
      maintMarginRatePct,
      accountMode: modeTag,
      uidMasked: maskCredentialIdentity(uid) ?? cred.uidMasked,
      uidHash: hashGateUid(uid),
    };
  }

  async function fetchGateRegular(
    cred: GateMarginCandidate,
    signals: readonly (AbortSignal | undefined)[],
    canCache: () => boolean,
  ): Promise<SlotData> {
    let mode: UnifiedMode;
    try {
      mode = await probeUnifiedMode(cred, signals, canCache);
    } catch (error) {
      // 仅对 FORBIDDEN（可能缺少统一账户权限但具备经典合约只读权限）回退尝试一次经典合约接口；无效密钥/IP 白名单直接拒绝
      if (error instanceof GateAccessDeniedError && (error.label === 'FORBIDDEN' || (error.status === 403 && error.label === null))) {
        const fut = await signedGet(cred, '/api/v4/futures/usdt/accounts', signals);
        if (fut.status === 200 && isObj(fut.data)) {
          if (canCache()) setModeCache(cred.revision, 'classic');
          return parseClassicFuturesAccount(cred, fut.data, 'classic');
        }
        if (isDeniedResponse(fut.status, fut.label)) {
          throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, fut.label, fut.status), fut.status, fut.label);
        }
        throw error;
      }
      throw error;
    }

    if (mode === 'multi_currency' || mode === 'portfolio') {
      const reply = await signedGet(cred, '/api/v4/unified/accounts', signals);
      if (reply.status === 200 && isObj(reply.data)) {
        return parseUnifiedAccount(cred, reply.data, mode === 'portfolio' ? 'unified-portfolio' : 'unified-multi');
      }
      if (isDeniedResponse(reply.status, reply.label)) {
        throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, reply.label, reply.status), reply.status, reply.label);
      }
      throw new GateTransientError(`Gate 统一账户保证金读取失败（HTTP ${reply.status}${reply.label ? ` · ${reply.label}` : ''}）`);
    }

    const futReply = await signedGet(cred, '/api/v4/futures/usdt/accounts', signals);
    if (futReply.status === 200 && isObj(futReply.data)) {
      return parseClassicFuturesAccount(cred, futReply.data, mode === 'single_currency' ? 'unified-single' : 'classic');
    }
    if (mode === 'single_currency' && (futReply.status === 404 || (futReply.status === 400 && futReply.label === 'USER_NOT_FOUND'))) {
      const uniReply = await signedGet(cred, '/api/v4/unified/accounts', signals);
      if (uniReply.status === 200 && isObj(uniReply.data)) {
        return parseUnifiedAccount(cred, uniReply.data, 'unified-single');
      }
      if (isDeniedResponse(uniReply.status, uniReply.label)) {
        throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, uniReply.label, uniReply.status), uniReply.status, uniReply.label);
      }
      throw new GateTransientError(`Gate 单币种统一账户保证金读取失败（HTTP ${uniReply.status}${uniReply.label ? ` · ${uniReply.label}` : ''}）`);
    }
    if (isDeniedResponse(futReply.status, futReply.label)) {
      throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, futReply.label, futReply.status), futReply.status, futReply.label);
    }
    throw new GateTransientError(`Gate 经典合约保证金读取失败（HTTP ${futReply.status}${futReply.label ? ` · ${futReply.label}` : ''}）`);
  }

  async function fetchGateCrossEx(
    cred: GateMarginCandidate,
    signals: readonly (AbortSignal | undefined)[],
  ): Promise<{ kind: 'ok'; data: SlotData } | { kind: 'not_opened' }> {
    const reply = await signedGet(cred, '/api/v4/crossex/accounts', signals);
    if (reply.status === 404 || (reply.label !== null && CROSSEX_NOT_OPENED_LABELS.has(reply.label))) {
      return { kind: 'not_opened' };
    }
    if (reply.status === 200 && isObj(reply.data)) {
      const d = reply.data;
      const equity = parseGateNum(d.margin_balance);
      const available = parseGateNum(d.available_margin);
      const initialMargin = parseGateNum(d.initial_margin);
      const maintMargin = parseGateNum(d.maintenance_margin);
      const imRateRecip = parseGateNum(d.initial_margin_rate);
      const mmRateRecip = parseGateNum(d.maintenance_margin_rate);
      const uid = parseUid(d.user_id) ?? cred.uidHint;
      return {
        kind: 'ok',
        data: {
          source: sourceTagOf(cred.sourceId),
          reuseSource: cred.sourceId,
          equityUsd: equity !== null ? round2(equity) : null,
          availableUsd: available !== null ? round2(available) : null,
          initialMarginUsd: initialMargin !== null ? round2(initialMargin) : null,
          maintMarginUsd: maintMargin !== null ? round2(maintMargin) : null,
          marginUsagePct: computeGateRiskPct(initialMargin, equity, imRateRecip),
          maintMarginRatePct: computeGateRiskPct(maintMargin, equity, mmRateRecip),
          accountMode: 'crossex',
          uidMasked: maskCredentialIdentity(uid) ?? cred.uidMasked,
          uidHash: hashGateUid(uid),
        },
      };
    }
    if (isDeniedResponse(reply.status, reply.label)) {
      throw new GateAccessDeniedError(deniedDiagnostic(cred.sourceId, reply.label, reply.status), reply.status, reply.label);
    }
    throw new GateTransientError(`Gate CrossEx 保证金读取失败（HTTP ${reply.status}${reply.label ? ` · ${reply.label}` : ''}）`);
  }

  function syncCrossExLiveItem(candidates: readonly GateMarginCandidate[]): GateMarginCacheItem | null {
    if (!crossExLiveAccount) return null;
    const crossCandidate = candidates.find(c => c.sourceId === 'crossex');
    if (!crossCandidate) return null;
    let live: CrossExLiveAccountSnapshot | null = null;
    try { live = crossExLiveAccount(); } catch { return null; }
    if (!live) return null;
    if (crossCandidate.revision !== `crossex:${live.bindingFingerprint}`) return null;
    const at = now();
    if (at - live.updatedAt > staleMs) return null;

    const acc = live.account;
    const equity = parseGateNum(acc.equity);
    const available = parseGateNum(acc.available);
    const initialMargin = parseGateNum(acc.initialMargin);
    const maintMargin = parseGateNum(acc.maintenanceMargin);
    const imRateRecip = parseGateNum(acc.initialMarginRate);
    const mmRateRecip = parseGateNum(acc.maintenanceMarginRate);
    const uid = parseUid(acc.uid) ?? crossCandidate.uidHint;
    return {
      venue: 'gate-crossex',
      source: 'crossex',
      equityUsd: equity !== null ? round2(equity) : null,
      availableUsd: available !== null ? round2(available) : null,
      initialMarginUsd: initialMargin !== null ? round2(initialMargin) : null,
      maintMarginUsd: maintMargin !== null ? round2(maintMargin) : null,
      marginUsagePct: computeGateRiskPct(initialMargin, equity, imRateRecip),
      maintMarginRatePct: computeGateRiskPct(maintMargin, equity, mmRateRecip),
      accountMode: 'crossex',
      reuseSource: 'crossex',
      uidMasked: maskCredentialIdentity(uid) ?? crossCandidate.uidMasked,
      uidHash: hashGateUid(uid),
      stale: false,
      error: null,
      permissionDenied: false,
      updatedAt: live.updatedAt,
    };
  }

  function promoteCrossExLiveRecovery(
    slot: SlotState,
    candidates: readonly GateMarginCandidate[],
    liveItem: GateMarginCacheItem,
  ): void {
    if (!slot.permissionDenied && !slot.notOpened) return;
    const crossCandidate = candidates.find(c => c.sourceId === 'crossex');
    if (crossCandidate) slot.activeRevision = crossCandidate.revision;
    slot.data = {
      source: liveItem.source,
      reuseSource: liveItem.reuseSource ?? 'crossex',
      equityUsd: liveItem.equityUsd,
      availableUsd: liveItem.availableUsd,
      initialMarginUsd: liveItem.initialMarginUsd,
      maintMarginUsd: liveItem.maintMarginUsd,
      marginUsagePct: liveItem.marginUsagePct,
      maintMarginRatePct: liveItem.maintMarginRatePct,
      accountMode: liveItem.accountMode,
      uidMasked: liveItem.uidMasked,
      uidHash: liveItem.uidHash,
    };
    slot.updatedAt = liveItem.updatedAt;
    slot.error = null;
    slot.permissionDenied = false;
    slot.notOpened = false;
    slot.notOpenedUntil = 0;
    slot.consecutiveFailures = 0;
    slot.nextDueAt = liveItem.updatedAt !== null ? liveItem.updatedAt + pollMs : 0;
  }

  function reconcileSlotRevision(slot: SlotState, candidates: readonly GateMarginCandidate[]): void {
    if (candidates.length === 0) {
      clearSlot(slot);
      return;
    }
    const validRevs = new Set(candidates.map(c => c.revision));
    if (slot.activeRevision && !validRevs.has(slot.activeRevision)) {
      modeCache.delete(slot.activeRevision);
      clearSlot(slot);
    }
  }

  async function refreshSlot(
    slotKey: 'gate' | 'gate-crossex',
    optionsArg: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<void> {
    const slot = slots[slotKey];
    if (slot.refreshing && slot.refreshEpoch === slot.epoch) return slot.refreshing;

    const consumerId = slotKey === 'gate' ? 'overview:gate' : 'overview:gate-crossex';
    const candidates = resolveCandidates(consumerId);
    reconcileSlotRevision(slot, candidates);
    if (candidates.length === 0) return;

    const at = now();
    if (!optionsArg.force) {
      if (slot.notOpened && at < slot.notOpenedUntil) return;
      if (at < slot.nextDueAt) return;
      if (slotKey === 'gate-crossex') {
        const liveItem = syncCrossExLiveItem(candidates);
        const liveCanSkip = liveItem && liveItem.updatedAt !== null && at - liveItem.updatedAt < CROSSEX_LIVE_SKIP_MS
          && (!slot.permissionDenied || (slot.updatedAt !== null && liveItem.updatedAt > slot.updatedAt));
        if (liveCanSkip) {
          promoteCrossExLiveRecovery(slot, candidates, liveItem);
          slot.nextDueAt = liveItem.updatedAt! + pollMs;
          return;
        }
      }
    }

    const runEpoch = slot.epoch;
    const slotAbort = new AbortController();
    const requestSignals: readonly (AbortSignal | undefined)[] = [slotAbort.signal, optionsArg.signal];
    const isCurrentEpoch = () => !stopping && !closed && slot.epoch === runEpoch && !slotAbort.signal.aborted && !optionsArg.signal?.aborted;

    const work = (async () => {
      let lastDenied: { err: GateAccessDeniedError; cred: GateMarginCandidate } | null = null;
      let lastTransient: { err: Error; cred: GateMarginCandidate } | null = null;
      let sawNotOpened: GateMarginCandidate | null = null;
      const deniedRevisions = new Set<string>();
      const notOpenedRevisions = new Set<string>();

      for (const cred of candidates) {
        if (!isCurrentEpoch()) return;
        const startedAt = now();
        try {
          if (slotKey === 'gate') {
            const data = await fetchGateRegular(cred, requestSignals, () => isCurrentEpoch() && resolveCandidates(consumerId).some(c => c.revision === cred.revision));
            if (!isCurrentEpoch()) return;
            // L207: 再次核对当前候选集合仍包含此凭据版本，避免写入已吊销凭据的结果
            const currentCandidates = resolveCandidates(consumerId);
            if (!currentCandidates.some(c => c.revision === cred.revision)) {
              reconcileSlotRevision(slot, currentCandidates);
              return;
            }
            slot.activeRevision = cred.revision;
            slot.data = data;
            // L049: 源时间以采样起点为准，不以完成时间虚增新鲜度
            slot.updatedAt = startedAt;
            slot.error = null;
            slot.permissionDenied = false;
            slot.notOpened = false;
            slot.notOpenedUntil = 0;
            slot.consecutiveFailures = 0;
            slot.nextDueAt = startedAt + pollMs;
            return;
          }

          const res = await fetchGateCrossEx(cred, requestSignals);
          if (!isCurrentEpoch()) return;
          const currentCandidates = resolveCandidates(consumerId);
          if (!currentCandidates.some(c => c.revision === cred.revision)) {
            reconcileSlotRevision(slot, currentCandidates);
            return;
          }
          if (res.kind === 'not_opened') {
            sawNotOpened = cred;
            notOpenedRevisions.add(cred.revision);
            continue;
          }
          slot.activeRevision = cred.revision;
          slot.data = res.data;
          // L049: 源时间以采样起点为准，不以完成时间虚增新鲜度
          slot.updatedAt = startedAt;
          slot.error = null;
          slot.permissionDenied = false;
          slot.notOpened = false;
          slot.notOpenedUntil = 0;
          slot.consecutiveFailures = 0;
          slot.nextDueAt = startedAt + pollMs;
          return;
        } catch (error) {
          if (!isCurrentEpoch()) return;
          if (error instanceof GateAccessDeniedError) {
            lastDenied = { err: error, cred };
            deniedRevisions.add(cred.revision);
            continue;
          }
          lastTransient = { err: error instanceof Error ? error : new GateTransientError('Gate 保证金查询异常'), cred };
          // 若是瞬时/限流错误，仅当当前主凭据已持有有效非拒权快照时才停留在主凭据，否则允许 auto 继续尝试备选源
          const hasValidSlot = Boolean(slot.data && !slot.permissionDenied && slot.updatedAt !== null);
          if (slot.activeRevision === cred.revision && hasValidSlot) break;
        }
      }

      if (!isCurrentEpoch()) return;
      const doneAt = now();
      const latestCandidates = resolveCandidates(consumerId);
      reconcileSlotRevision(slot, latestCandidates);
      if (latestCandidates.length === 0) return;

      // L209/L228: 若任一候选（如主源 crossex）返回明确 401/403 拒权，不得被备选源未开通 404 吞成 10 分钟隐卡
      if (sawNotOpened && !lastDenied && !lastTransient) {
        if (!latestCandidates.some(c => c.revision === sawNotOpened.revision)) return;
        slot.activeRevision = sawNotOpened.revision;
        slot.data = null;
        slot.updatedAt = doneAt;
        slot.error = null;
        slot.permissionDenied = false;
        slot.notOpened = true;
        slot.notOpenedUntil = doneAt + NOT_OPENED_RECHECK_MS;
        slot.consecutiveFailures = 0;
        slot.nextDueAt = slot.notOpenedUntil;
        return;
      }

      if (lastDenied && !lastTransient) {
        if (!latestCandidates.some(c => c.revision === lastDenied.cred.revision)) return;
        // L209: 权限拒绝立即清零所有数值字段，严禁残留旧保证金读数
        slot.activeRevision = lastDenied.cred.revision;
        slot.data = {
          source: sourceTagOf(lastDenied.cred.sourceId),
          reuseSource: lastDenied.cred.sourceId,
          equityUsd: null,
          availableUsd: null,
          initialMarginUsd: null,
          maintMarginUsd: null,
          marginUsagePct: null,
          maintMarginRatePct: null,
          accountMode: slotKey === 'gate-crossex' ? 'crossex' : null,
          uidMasked: lastDenied.cred.uidMasked,
          uidHash: hashGateUid(lastDenied.cred.uidHint),
        };
        slot.updatedAt = doneAt;
        slot.error = lastDenied.err.message;
        slot.permissionDenied = true;
        slot.notOpened = false;
        slot.consecutiveFailures += 1;
        slot.nextDueAt = doneAt + AUTH_BACKOFF_MS;
        return;
      }

      if (lastTransient) {
        if (!latestCandidates.some(c => c.revision === lastTransient.cred.revision)) return;
        slot.consecutiveFailures += 1;
        const backoff = slot.consecutiveFailures >= 2 ? TRANSIENT_BACKOFF_MAX_MS : TRANSIENT_BACKOFF_FIRST_MS;
        slot.nextDueAt = doneAt + backoff;
        // L209: 仅当槽位存在同版本有效快照（非拒权/非冷启动空壳）且未在本轮被拒/未开通时，才允许保留旧数值
        const activeRev = slot.activeRevision;
        const activeStillValid = Boolean(activeRev && latestCandidates.some(c => c.revision === activeRev));
        const hasValidSnapshot = Boolean(slot.data && !slot.permissionDenied && slot.updatedAt !== null);
        const canRetainPrevious = Boolean(
          hasValidSnapshot
          && activeStillValid
          && !deniedRevisions.has(activeRev!)
          && !notOpenedRevisions.has(activeRev!),
        );
        if (canRetainPrevious) {
          slot.error = lastTransient.err.message;
          slot.permissionDenied = false;
        } else if (lastDenied && latestCandidates.some(c => c.revision === lastDenied.cred.revision)) {
          // L209: 本轮任一候选遭遇 401/403 拒绝且备选源遇瞬态失败（含冷启动与连续多轮），
          // 必须清空全数值字段、保留被拒主源 activeRevision 供 L207 失效，并写入 doneAt 阻断旧 liveSnap 覆写
          slot.activeRevision = lastDenied.cred.revision;
          slot.data = {
            source: sourceTagOf(lastDenied.cred.sourceId),
            reuseSource: lastDenied.cred.sourceId,
            equityUsd: null,
            availableUsd: null,
            initialMarginUsd: null,
            maintMarginUsd: null,
            marginUsagePct: null,
            maintMarginRatePct: null,
            accountMode: slotKey === 'gate-crossex' ? 'crossex' : null,
            uidMasked: lastDenied.cred.uidMasked,
            uidHash: hashGateUid(lastDenied.cred.uidHint),
          };
          slot.updatedAt = doneAt;
          slot.error = `${lastDenied.err.message}；备选源亦失败：${lastTransient.err.message}`;
          slot.permissionDenied = true;
          slot.notOpened = false;
        } else if (slot.permissionDenied && activeStillValid && !notOpenedRevisions.has(activeRev!)) {
          // L209: 既有权限拒绝态在重试时遇到 429/5xx 瞬态失败，绝不可清除 permissionDenied 或抹掉原拒权时间戳
          slot.notOpened = false;
          const prevErr = slot.error ?? '复用 Gate API 权限不足';
          const baseErr = prevErr.split('；重试暂遇异常：')[0] ?? prevErr;
          slot.error = `${baseErr}；重试暂遇异常：${lastTransient.err.message}`;
        } else {
          slot.activeRevision = lastTransient.cred.revision;
          slot.data = {
            source: sourceTagOf(lastTransient.cred.sourceId),
            reuseSource: lastTransient.cred.sourceId,
            equityUsd: null,
            availableUsd: null,
            initialMarginUsd: null,
            maintMarginUsd: null,
            marginUsagePct: null,
            maintMarginRatePct: null,
            accountMode: slotKey === 'gate-crossex' ? 'crossex' : null,
            uidMasked: lastTransient.cred.uidMasked,
            uidHash: hashGateUid(lastTransient.cred.uidHint),
          };
          slot.updatedAt = null;
          slot.error = lastTransient.err.message;
          slot.permissionDenied = false;
          slot.notOpened = false;
        }
        log?.(`Gate ${slotKey} 保证金缓存刷新失败：${lastTransient.err.message}`);
      }
    })().finally(() => {
      if (slot.refreshEpoch === runEpoch) {
        slot.refreshing = null;
        slot.refreshAbort = null;
      }
    });

    slot.refreshEpoch = runEpoch;
    slot.refreshAbort = slotAbort;
    slot.refreshing = work;
    return work;
  }

  async function refreshOnce(signal?: AbortSignal, force = false): Promise<void> {
    await Promise.all([
      refreshSlot('gate', { force, signal }),
      refreshSlot('gate-crossex', { force, signal }),
    ]);
  }

  function snapshot(): { items: GateMarginCacheItem[] } {
    const items: GateMarginCacheItem[] = [];
    const at = now();

    for (const slotKey of ['gate', 'gate-crossex'] as const) {
      const consumerId = slotKey === 'gate' ? 'overview:gate' : 'overview:gate-crossex';
      const slot = slots[slotKey];
      const candidates = resolveCandidates(consumerId);
      reconcileSlotRevision(slot, candidates);
      if (candidates.length === 0) continue;

      if (slotKey === 'gate-crossex') {
        const liveItem = syncCrossExLiveItem(candidates);
        // L209: 权限拒绝态仅允许严格晚于拒绝时刻的新来源证据恢复，绝不回退展示旧内存快照
        const liveCanOverride = Boolean(
          liveItem
          && liveItem.updatedAt !== null
          && (slot.permissionDenied
            ? (slot.updatedAt !== null && liveItem.updatedAt > slot.updatedAt)
            : (slot.updatedAt === null || liveItem.updatedAt >= slot.updatedAt)),
        );
        if (liveItem && liveCanOverride) {
          promoteCrossExLiveRecovery(slot, candidates, liveItem);
          items.push(liveItem);
          continue;
        }
      }

      if (slot.notOpened) continue;
      if (!slot.data) {
        // 首次冷启动尚未拉到时，异步触发后台刷新但不阻塞当前 snapshot()
        if (!stopping && !slot.refreshing && at >= slot.nextDueAt) {
          void refreshSlot(slotKey).catch(() => {});
        }
        continue;
      }

      const stale = slot.permissionDenied
        ? false
        : slot.updatedAt === null || at - slot.updatedAt > staleMs;
      items.push({
        venue: slotKey,
        source: slot.data.source,
        equityUsd: slot.data.equityUsd,
        availableUsd: slot.data.availableUsd,
        initialMarginUsd: slot.data.initialMarginUsd,
        maintMarginUsd: slot.data.maintMarginUsd,
        marginUsagePct: slot.data.marginUsagePct,
        maintMarginRatePct: slot.data.maintMarginRatePct,
        accountMode: slot.data.accountMode,
        reuseSource: slot.data.reuseSource,
        uidMasked: slot.data.uidMasked,
        uidHash: slot.data.uidHash,
        stale,
        error: slot.error,
        permissionDenied: slot.permissionDenied,
        updatedAt: slot.updatedAt,
      });
    }

    return { items };
  }

  function scheduleRefresh(): void {
    // 配置变更后递增代次并中止旧在途请求（L089），重置退避并立刻唤醒后台循环
    for (const slotKey of ['gate', 'gate-crossex'] as const) {
      const slot = slots[slotKey];
      slot.epoch += 1;
      const prevAbort = slot.refreshAbort;
      slot.refreshAbort = null;
      slot.refreshing = null;
      prevAbort?.abort();
      slot.nextDueAt = 0;
      slot.notOpenedUntil = 0;
    }
    modeCache.clear();
    wake();
  }

  function nextWaitMs(): number {
    const at = now();
    let earliest = at + pollMs;
    for (const slotKey of ['gate', 'gate-crossex'] as const) {
      const consumerId = slotKey === 'gate' ? 'overview:gate' : 'overview:gate-crossex';
      const candidates = resolveCandidates(consumerId);
      reconcileSlotRevision(slots[slotKey], candidates);
      if (candidates.length === 0) continue;
      const due = slots[slotKey].nextDueAt;
      if (due <= at) return 200;
      if (due < earliest) earliest = due;
    }
    return Math.max(500, Math.min(pollMs, earliest - at));
  }

  async function run(ctx: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
    if (closed || ctx.stopped()) return;
    stopping = false;
    stopController = new AbortController();
    while (!ctx.stopped() && !stopping && !closed) {
      try {
        await refreshOnce(stopController.signal, false);
      } catch {
        // 单槽异常已在内部消化，绝不拖垮后台循环
      }
      if (ctx.stopped() || stopping || closed) break;
      const delay = nextWaitMs();
      await Promise.race([
        ctx.pause(delay),
        new Promise<void>(resolve => { wakeup = resolve; }),
      ]);
      wakeup = null;
    }
  }

  function beginStop(): void {
    stopping = true;
    stopController.abort();
    for (const slotKey of ['gate', 'gate-crossex'] as const) {
      const slot = slots[slotKey];
      slot.epoch += 1;
      const prevAbort = slot.refreshAbort;
      slot.refreshAbort = null;
      prevAbort?.abort();
    }
    wake();
  }

  function close(): void {
    closed = true;
    beginStop();
    clearSlot(slots.gate);
    clearSlot(slots['gate-crossex']);
    modeCache.clear();
  }

  return {
    snapshot,
    refreshOnce,
    scheduleRefresh,
    run,
    beginStop,
    close,
  };
}

export type GateMarginCache = ReturnType<typeof createGateMarginCache>;
