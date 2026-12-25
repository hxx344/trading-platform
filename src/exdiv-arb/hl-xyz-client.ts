// Hyperliquid xyz: HIP-3 实盘交易与核账客户端（docs/exdiv-arb.md）。
// 复用 src/live/hyperliquid-signing.ts（不依赖 src/dex/* 或 src/varlighter/*），
// 严格执行 5 位有效数字 / 6 - szDecimals 价格精度、expiresAfter、cloid 查单与成交核对（L039/L093/L212）。
import { randomBytes } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { fromUnits, units } from '../decimal.ts';
import type { FetchLike } from '../live/http.ts';
import {
  cancelByCloidAction, iocOrderActionText, signL1Action,
} from '../live/hyperliquid-signing.ts';
import { sanitizeErrorText, type ExDivSide } from './types.ts';

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const HL_EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
const REQUEST_TIMEOUT_MS = 10_000;
const EXPIRES_AFTER_MS = 30_000;
const HL_INFO_429_MAX_RETRIES = 2;
const HL_INFO_429_BASE_BACKOFF_MS = 150;
const HL_INFO_429_MAX_BACKOFF_MS = 1_500;

export interface HlXyzCredentials {
  address: string;
  master?: string;
  privateKey: string;
  agent: string;
  validUntil: number;
}

export interface HlOrderSubmitParams {
  key: HlXyzCredentials;
  assetId: number;
  szDecimals: number;
  coin: string;
  side: ExDivSide;
  /** 保护限价（IOC）。 */
  price: number;
  /** 委托数量。 */
  size: number;
  reduceOnly: boolean;
  /** 仅开仓首腿使用。不能让在途委托的有效期跨过对冲缓冲起点。 */
  entryDeadline?: number;
  cloid: string;
  signal: AbortSignal;
}

export interface HlOrderResult {
  outcome: 'filled' | 'partial' | 'rejected' | 'uncertain' | 'canceled';
  filledQty: string;
  avgPrice: string | null;
  remoteOrderId: string | null;
  error: string | null;
  /** 核单明确确认交易所查无此 cloid 且完整成交历史零匹配（供上层 L039 有界计数）。 */
  notFound?: boolean;
}

const HL_TERMINAL_CANCEL_STATUSES = new Set([
  'canceled',
  'rejected',
  'ioccancelrejected',
  'badalopxrejected',
  'margincanceled',
  'reduceonlycanceled',
  'mintradentlrejected',
  'selftradecanceled',
  'siblingfilledcanceled',
  'delistedcanceled',
  'liquidatedcanceled',
  'scheduledcancel',
  'openinterestcapcanceled',
]);
const HL_FILLS_PAGE_LIMIT = 2_000;
const HL_FILLS_MAX_REQUESTS = 12;
const HL_FILLS_WINDOW_MAX_MS = 3_600_000;

export interface HlXyzPositionSummary {
  coin: string;
  side: ExDivSide;
  size: string;
  entryPrice: number | null;
  unrealizedPnl: number | null;
}

export interface HlXyzClearinghouseSummary {
  accountValueUsd: number;
  withdrawableUsd: number;
  positions: HlXyzPositionSummary[];
}

export interface HlXyzClient {
  info(body: Record<string, unknown>, signal: AbortSignal, maxBytes?: number): Promise<unknown>;
  placeIocOrder(params: HlOrderSubmitParams): Promise<HlOrderResult>;
  reconcileOrder(params: {
    key: HlXyzCredentials;
    coin: string;
    cloid: string;
    sinceMs: number;
    requestedQty: string;
    signal: AbortSignal;
  }): Promise<HlOrderResult>;
  cancelByCloid(params: {
    key: HlXyzCredentials;
    assetId: number;
    cloid: string;
    signal: AbortSignal;
  }): Promise<boolean>;
  readClearinghouse(address: string, signal: AbortSignal): Promise<HlXyzClearinghouseSummary>;
}

/** 生成 0x + 32 位小写十六进制 cloid（16 字节）。 */
export function generateHlCloid(): string {
  return `0x${randomBytes(16).toString('hex')}`;
}

function stripTrailingZeros(text: string): string {
  if (!text.includes('.')) return text;
  return text.replace(/0+$/, '').replace(/\.$/, '') || '0';
}

const sameClientId = (id: unknown, cloid: string) => typeof id === 'string' && id.toLowerCase() === cloid.toLowerCase();
const orderId = (id: unknown) => typeof id === 'string' && /^[1-9]\d*$/.test(id) ? id
  : typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;

type HlFill = { row: Record<string, unknown>; tid: string | null; size: bigint; price: number; page: number };

// 仅在原单身份已核对后汇总。无 tid 的成交不能与其他页相加，保留可证实的最大单页下界。
function fillTotals(matched: HlFill[]) {
  const trades = new Map<string, HlFill>();
  const candidates = new Set<string>();
  const idsByPage = new Map<number, Set<string>>();
  const anonymous = new Map<number, Map<string, HlFill>>();
  const fingerprint = (fill: HlFill) => `${fill.size}|${fill.price}`;
  let ambiguous = false;
  for (const fill of matched) {
    if (fill.tid) {
      const ids = idsByPage.get(fill.page) ?? new Set<string>();
      ids.add(fill.tid);
      idsByPage.set(fill.page, ids);
      // 同号异量可能另有缺号的副本。任一候选与无号行相符，都不能把后者再算一次。
      candidates.add(fingerprint(fill));
      const previous = trades.get(fill.tid);
      // 同号异量只能保留较小下界。分页层已标记证据冲突，禁止据此终结。
      if (!previous || fill.size < previous.size) trades.set(fill.tid, fill);
      continue;
    }
    const page = anonymous.get(fill.page) ?? new Map<string, HlFill>();
    const key = fingerprint(fill);
    if (page.has(key)) ambiguous = true;
    page.set(key, fill);
    anonymous.set(fill.page, page);
  }
  const sum = (rows: Iterable<HlFill>) => {
    let qty = 0n, notional = 0;
    for (const row of rows) {
      qty += row.size;
      notional += Number(fromUnits(row.size)) * row.price;
    }
    return { qty, notional };
  };
  let total = sum(trades.values());
  for (const [page, unnumbered] of anonymous) {
    // 缺号副本可能落在任何子窗。先排除所有已见编号的候选，再核算这一页独立可证的下界。
    for (const key of unnumbered.keys()) if (candidates.has(key)) {
      unnumbered.delete(key);
      ambiguous = true;
    }
    const numbered = Array.from(idsByPage.get(page) ?? [], id => trades.get(id)!);
    const single = sum([...numbered, ...unnumbered.values()]);
    if (single.qty > total.qty) total = single;
  }
  return { ...total, ambiguous };
}

/**
 * 按 Hyperliquid 永续价格规则格式化限价：
 * 最多 5 位有效数字（>= 100000 时取整），且小数位数 <= max(0, 6 - szDecimals)。
 * 买单向上取整以保证 IOC 成交保护，卖单向下取整。
 */
export function formatHlPrice(price: number, szDecimals: number, side: ExDivSide): string {
  if (!Number.isFinite(price) || price <= 0) throw new RangeError('Hyperliquid 委托价格无效');
  const maxDecimals = Math.max(0, 6 - Math.max(0, Math.min(6, Math.floor(szDecimals))));
  let decimals: number;
  if (price >= 100_000) {
    decimals = 0;
  } else {
    const magnitude = Math.floor(Math.log10(price));
    const sigDecimals = Math.max(0, 4 - magnitude);
    decimals = Math.min(maxDecimals, sigDecimals);
  }
  const factor = 10 ** decimals;
  const scaled = side === 'long' ? Math.ceil(price * factor - 1e-12) : Math.floor(price * factor + 1e-12);
  const rounded = Math.max(1, scaled) / factor;
  return stripTrailingZeros(rounded.toFixed(decimals));
}

/** 按 szDecimals 向下截断委托数量（避免超额或被拒）。 */
export function formatHlSize(size: number, szDecimals: number): string {
  if (!Number.isFinite(size) || size <= 0) throw new RangeError('Hyperliquid 委托数量无效');
  const decimals = Math.max(0, Math.min(8, Math.floor(szDecimals)));
  const factor = 10 ** decimals;
  const floored = Math.floor(size * factor + 1e-12) / factor;
  if (!(floored > 0)) return '0';
  return stripTrailingZeros(floored.toFixed(decimals));
}

export interface HlXyzClientOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  /** 可注入退避等待（单测用），默认使用定时器。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createHlXyzClient(options: HlXyzClientOptions = {}): HlXyzClient {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;

  // 单调递增 nonce，防止同毫秒双发碰撞
  let lastNonce = 0;
  const nextNonce = (): number => {
    const t = now();
    lastNonce = t > lastNonce ? t : lastNonce + 1;
    return lastNonce;
  };

  async function postJson(url: string, body: unknown, parentSignal: AbortSignal): Promise<{ status: number; data: unknown; retryAfterMs: number | null }> {
    const combined = anySignal([parentSignal], timeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: combined,
    });
    const retryAfterHeader = response.headers?.get?.('retry-after');
    let retryAfterMs: number | null = null;
    if (retryAfterHeader) {
      const secs = Number(retryAfterHeader.trim());
      if (Number.isFinite(secs) && secs >= 0) {
        retryAfterMs = Math.min(HL_INFO_429_MAX_BACKOFF_MS, Math.round(secs * 1_000));
      }
    }
    const text = await response.text();
    const isOk = response.status >= 200 && response.status < 300;
    let data: unknown;
    try {
      if (!text.trim()) {
        throw new Error('空响应体');
      }
      data = JSON.parse(text);
    } catch (parseErr) {
      if (isOk) {
        // P0-2: 2xx 响应体非有效 JSON 立即抛错，绝不返回 status=200 { raw } 导致上游误判空仓
        throw new Error(`Hyperliquid 响应体非有效 JSON（HTTP ${response.status}）：${sanitizeErrorText(parseErr)}`);
      }
      // 非 2xx（如 429 网关纯文本限流 / 502 HTML）保留 HTTP 状态码供 info() 429 退避或写路径转 uncertain
      data = { raw: text.slice(0, 200) };
    }
    return { status: response.status, data, retryAfterMs };
  }

  async function info(body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    // P2-7: 只读 /info 遭遇 HTTP 429 限流执行有界指数退避 + 随机抖动（写接口绝不自动重试）
    for (let attempt = 0; ; attempt++) {
      const { status, data, retryAfterMs } = await postJson(HL_INFO_URL, body, signal);
      if (status >= 200 && status < 300) return data;
      if (status === 429 && attempt < HL_INFO_429_MAX_RETRIES && !signal.aborted) {
        const expDelay = Math.min(HL_INFO_429_MAX_BACKOFF_MS, HL_INFO_429_BASE_BACKOFF_MS * (2 ** attempt));
        const jitter = Math.floor(Math.random() * Math.max(25, Math.floor(expDelay * 0.35)));
        const waitMs = Math.min(HL_INFO_429_MAX_BACKOFF_MS, Math.max(retryAfterMs ?? 0, expDelay + jitter));
        await sleep(waitMs, signal);
        continue;
      }
      throw new Error(`Hyperliquid info HTTP ${status}`);
    }
  }

  async function placeIocOrder(params: HlOrderSubmitParams): Promise<HlOrderResult> {
    if (params.signal.aborted) {
      return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '委托发送前已取消' };
    }
    if (now() >= params.key.validUntil) {
      return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid API 钱包授权已过期' };
    }
    const priceText = formatHlPrice(params.price, params.szDecimals, params.side);
    const sizeText = formatHlSize(params.size, params.szDecimals);
    if (sizeText === '0') {
      return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '按合约精度截断后委托数量为 0' };
    }

    const action = iocOrderActionText({
      asset: params.assetId,
      isBuy: params.side === 'long',
      price: priceText,
      size: sizeText,
      reduceOnly: params.reduceOnly,
      cloid: params.cloid,
    });
    const nonce = nextNonce();
    const expiresAfter = Math.min(Math.max(now(), nonce) + EXPIRES_AFTER_MS, (params.entryDeadline ?? Infinity) - 1);
    const vaultAddress = params.key.master ? params.key.address : undefined;
    const signature = signL1Action(action, nonce, params.key.privateKey, true, vaultAddress, expiresAfter);
    const payload: Record<string, unknown> = {
      action,
      nonce,
      signature,
      expiresAfter,
      ...(vaultAddress ? { vaultAddress } : {}),
    };

    try {
      if (params.signal.aborted) {
        return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '委托发送前已取消' };
      }
      if (now() >= expiresAfter) {
        return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '已到开仓截止，未发送首腿' };
      }
      const { status, data } = await postJson(HL_EXCHANGE_URL, payload, params.signal);
      if (status >= 500 || status === 429) {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: `Hyperliquid HTTP ${status}` };
      }
      if (!data || typeof data !== 'object') {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: `Hyperliquid 返回格式异常（HTTP ${status}）` };
      }
      const root = data as { status?: unknown; response?: unknown };
      if (root.status === 'err') {
        const msg = sanitizeErrorText(typeof root.response === 'string' ? root.response : JSON.stringify(root.response));
        // 明确业务拒绝，未进入撮合
        return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: msg || 'Hyperliquid 拒单' };
      }
      if (root.status !== 'ok' || !root.response || typeof root.response !== 'object') {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid 响应状态未知' };
      }
      const statuses = ((root.response as { data?: { statuses?: unknown[] } }).data?.statuses) ?? [];
      const first = statuses[0] as Record<string, unknown> | undefined;
      if (!first || typeof first !== 'object') {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid 未返回子单状态' };
      }
      if (typeof first.error === 'string') {
        if (first.filled != null || first.resting != null) {
          return {
            outcome: 'uncertain',
            filledQty: '0',
            avgPrice: null,
            remoteOrderId: null,
            error: `Hyperliquid 回执同时包含错误与成交/挂单字段：${sanitizeErrorText(first.error)}`,
          };
        }
        return { outcome: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: sanitizeErrorText(first.error) };
      }
      if (first.filled && typeof first.filled === 'object') {
        const filled = first.filled as { totalSz?: unknown; avgPx?: unknown; oid?: unknown; cloid?: unknown; coin?: unknown };
        const remoteOrderId = orderId(filled.oid);
        if ((filled.cloid != null && !sameClientId(filled.cloid, params.cloid)) || (filled.coin != null && filled.coin !== params.coin)
          || (filled.oid != null && !remoteOrderId)) {
          return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid 成交回执编号或合约与原单不符' };
        }
        const qty = units(String(filled.totalSz));
        const requested = units(sizeText);
        if (qty <= 0n || qty > requested) {
          return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId, error: 'Hyperliquid 成交数量与委托不符' };
        }
        const rawAvgPx = typeof filled.avgPx === 'string'
          ? filled.avgPx.trim()
          : typeof filled.avgPx === 'number' && Number.isFinite(filled.avgPx)
            ? String(filled.avgPx)
            : '';
        const avgPxNum = rawAvgPx ? Number(rawAvgPx) : NaN;
        if (!Number.isFinite(avgPxNum) || !(avgPxNum > 0)) {
          return {
            outcome: 'uncertain',
            filledQty: fromUnits(qty),
            avgPrice: null,
            remoteOrderId,
            error: 'Hyperliquid 成交回执缺少有效成交均价',
          };
        }
        return {
          outcome: qty === requested ? 'filled' : 'partial',
          filledQty: fromUnits(qty),
          avgPrice: rawAvgPx,
          remoteOrderId,
          error: null,
        };
      }
      if (first.resting && typeof first.resting === 'object') {
        // IOC 不应 resting；若意外返回 resting，记为 uncertain 交由核对/撤单处理
        const resting = first.resting as { oid?: unknown };
        return {
          outcome: 'uncertain',
          filledQty: '0',
          avgPrice: null,
          remoteOrderId: resting.oid !== undefined ? String(resting.oid) : null,
          error: 'IOC 委托意外返回挂单态，需核对',
        };
      }
      return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid 委托回执结构未识别' };
    } catch (err) {
      return {
        outcome: 'uncertain',
        filledQty: '0',
        avgPrice: null,
        remoteOrderId: null,
        error: `Hyperliquid 下单通信不确定：${sanitizeErrorText(err)}`,
      };
    }
  }

  async function fetchFillsBounded(
    user: string,
    startTime: number,
    endTime: number,
    signal: AbortSignal,
  ): Promise<{ complete: boolean; fills: HlFill[] }> {
    // 只有当前满页自己的后代短页才能证实它未截漏，不能借用兄弟窗的回报。
    type Window = [number, number, Set<string>[]];
    const queue: Window[] = [[startTime, Math.max(startTime, endTime), []]];
    const seen = new Map<string, string>();
    const unconfirmed: Set<string>[] = [];
    const fills: HlFill[] = [];
    let requests = 0;
    let complete = true;

    while (queue.length > 0) {
      const [s, e, ancestors] = queue.shift()!;
      if (requests >= HL_FILLS_MAX_REQUESTS) {
        complete = false;
        break;
      }
      requests += 1;
      const raw = await info(
        { type: 'userFillsByTime', user, startTime: s, endTime: e, aggregateByTime: false },
        signal,
      ).catch(() => null);
      if (!Array.isArray(raw)) {
        complete = false;
        if (signal.aborted) break;
        continue;
      }
      // 先读满页再拆窗。子窗可能漏掉父页可见的记录，不能用它的空结果覆盖原证据。
      const full = raw.length >= HL_FILLS_PAGE_LIMIT;
      const pending = new Set<string>();
      for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { complete = false; continue; }
        const row = item as Record<string, unknown>;
        const tid = orderId(row.tid), oid = orderId(row.oid);
        const cloid = typeof row.cloid === 'string' ? row.cloid.trim().toLowerCase() : '';
        if (typeof row.coin !== 'string' || !row.coin.trim() || row.coin.trim() !== row.coin || (row.oid != null && !oid)
          || (row.cloid != null && (!cloid || String(row.cloid).toLowerCase() !== cloid)) || (!oid && !cloid)) complete = false;
        if (!oid && !cloid) continue;
        if ((typeof row.sz !== 'string' && typeof row.sz !== 'number') ||
          (typeof row.px !== 'string' && typeof row.px !== 'number')) { complete = false; continue; }
        let size: bigint, price: bigint;
        try { size = units(String(row.sz)); price = units(String(row.px)); }
        catch { complete = false; continue; }
        if (size <= 0n || price <= 0n) { complete = false; continue; }
        if (tid) {
          const key = JSON.stringify([oid, cloid, row.coin, String(size), String(price), row.time, row.hash, row.side]);
          const previous = seen.get(tid);
          if (full) pending.add(tid);
          else for (const ancestor of ancestors) ancestor.delete(tid);
          // 保留每一页出现过的编号，跨页只在核对归属后汇总去重。
          if (previous === undefined) seen.set(tid, key);
          else if (previous !== key) complete = false;
        } else if (row.tid != null || full || requests > 1) complete = false;
        fills.push({ row, tid, size, price: Number(row.px), page: requests });
      }
      if (full) {
        if (e > s && requests + queue.length + 2 <= HL_FILLS_MAX_REQUESTS) {
          const mid = Math.floor((s + e) / 2);
          unconfirmed.push(pending);
          const parents = [...ancestors, pending];
          queue.push([s, mid, parents], [mid + 1, e, parents]);
          continue;
        }
        complete = false;
      }
    }

    return { complete: complete && unconfirmed.every(ids => !ids.size), fills };
  }

  async function reconcileOrder(params: {
    key: HlXyzCredentials;
    coin: string;
    cloid: string;
    sinceMs: number;
    requestedQty: string;
    signal: AbortSignal;
  }): Promise<HlOrderResult> {
    // L039/L093/L212: 同时核对 orderStatus 与有界 userFillsByTime，绝不凭单次 unknownOid 断言零成交或丢弃已知成交
    const user = params.key.address;
    const startTime = Math.max(0, params.sinceMs - 60_000);
    const endTime = Math.min(Math.max(now(), params.sinceMs) + 60_000, params.sinceMs + HL_FILLS_WINDOW_MAX_MS);
    try {
      const [statusRaw, fillsRes] = await Promise.all([
        info({ type: 'orderStatus', user, oid: params.cloid }, params.signal).catch(() => null),
        fetchFillsBounded(user, startTime, endTime, params.signal),
      ]);
      const fillsComplete = fillsRes.complete;
      const matched: HlFill[] = [];

      const statusObj = statusRaw as { status?: unknown; order?: { order?: { coin?: unknown; oid?: unknown; origSz?: unknown; sz?: unknown; cloid?: unknown }; status?: unknown } };
      if (statusObj?.status !== 'order') {
        // 即使 orderStatus 返回 unknownOid / 索引滞后，仍扫描成交历史捞回已归属的 cloid 成交下界
        let unknownOidStr: string | null = null;
        let hasUnattributedCoinFill = false;
        let hasMalformedFill = false;
        for (const fill of fillsRes.fills) {
          const item = fill.row;
          const itemCoin = typeof item.coin === 'string' && item.coin.trim() ? item.coin.trim() : null;
          const itemCloid = typeof item.cloid === 'string' && item.cloid.trim() ? item.cloid.trim() : null;
          if (!itemCoin) {
            hasMalformedFill = true;
            continue;
          }
          if (!itemCloid) {
            // P0-2: 同标的且时间窗内存在无 cloid 成交，无法排除归属本单，一律禁止判查无
            if (itemCoin === params.coin) {
              hasUnattributedCoinFill = true;
            }
            continue;
          }
          if (!sameClientId(itemCloid, params.cloid)) continue;
          const itemOid = orderId(item.oid);
          if (itemCoin !== params.coin || (item.oid != null && !itemOid) || (unknownOidStr && itemOid && unknownOidStr !== itemOid)) {
            return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: unknownOidStr, error: 'Hyperliquid 成交编号或合约与原单不符' };
          }
          if (itemOid) unknownOidStr = itemOid;
          matched.push(fill);
        }
        const { qty: unknownFillQty, notional: unknownFillNotional } = fillTotals(matched);
        if (unknownFillQty > 0n) {
          const filledQty = fromUnits(unknownFillQty);
          const avg = unknownFillNotional / Number(filledQty);
          return {
            outcome: 'uncertain',
            filledQty,
            avgPrice: stripTrailingZeros(avg.toFixed(6)),
            remoteOrderId: unknownOidStr,
            error: 'Hyperliquid orderStatus 暂查无此单，但成交历史已检出该 cloid 成交，请核对持仓',
          };
        }
        if (hasMalformedFill) {
          return {
            outcome: 'uncertain',
            filledQty: '0',
            avgPrice: null,
            remoteOrderId: null,
            error: 'Hyperliquid 成交历史中存在缺少有效合约字段的损坏条目，无法确认查无此单',
          };
        }
        if (hasUnattributedCoinFill) {
          return {
            outcome: 'uncertain',
            filledQty: '0',
            avgPrice: null,
            remoteOrderId: null,
            error: `Hyperliquid 成交历史中存在 ${params.coin} 无 cloid 成交，无法排除归属本单，请人工核对`,
          };
        }
        let openOrdersClean = false;
        if (statusObj?.status === 'unknownOid' && fillsComplete) {
          // P0-2: unknownOid 时同步核查 frontendOpenOrders，活动挂单中若存在原 cloid 或同标的未结挂单均禁止判查无
          const openOrdersRaw = await info({ type: 'frontendOpenOrders', user, dex: 'xyz' }, params.signal);
          if (!Array.isArray(openOrdersRaw)) {
            return {
              outcome: 'uncertain',
              filledQty: '0',
              avgPrice: null,
              remoteOrderId: null,
              error: 'Hyperliquid 活动挂单列表返回格式异常，暂无法确认查无此单',
            };
          }
          for (const rawOrd of openOrdersRaw) {
            const ord = rawOrd && typeof rawOrd === 'object' ? rawOrd as Record<string, unknown> : null;
            if (!ord) {
              return {
                outcome: 'uncertain',
                filledQty: '0',
                avgPrice: null,
                remoteOrderId: null,
                error: 'Hyperliquid 活动挂单记录损坏，暂无法确认查无此单',
              };
            }
            if (sameClientId(ord.cloid, params.cloid)) {
              return {
                outcome: 'uncertain',
                filledQty: '0',
                avgPrice: null,
                remoteOrderId: orderId(ord.oid),
                error: 'Hyperliquid 活动挂单中仍存在该 cloid 委托，请先撤单或核对',
              };
            }
            const ordCoin = typeof ord.coin === 'string' && ord.coin.trim() ? ord.coin.trim() : null;
            if (!ordCoin) {
              return {
                outcome: 'uncertain',
                filledQty: '0',
                avgPrice: null,
                remoteOrderId: null,
                error: 'Hyperliquid 活动挂单缺少有效合约字段，暂无法确认查无此单',
              };
            }
            if (ordCoin === params.coin) {
              return {
                outcome: 'uncertain',
                filledQty: '0',
                avgPrice: null,
                remoteOrderId: null,
                error: `Hyperliquid 活动挂单中存在同标的 ${params.coin} 未结挂单，无法确认查无此单`,
              };
            }
          }
          openOrdersClean = true;
        }
        const error = statusObj?.status === 'unknownOid' ? 'Hyperliquid 暂查无该 cloid，请结合账户实际持仓核对' : '查单结果未明';
        return {
          outcome: 'uncertain',
          filledQty: '0',
          avgPrice: null,
          remoteOrderId: null,
          ...(statusObj?.status === 'unknownOid' && fillsComplete && openOrdersClean ? { notFound: true } : {}),
          error,
        };
      }
      const orderInfo = statusObj.order?.order;
      const oidStr = orderId(orderInfo?.oid);
      // 即使返回零成交，终态也须来自原始委托，不能仅凭请求中指定过 cloid 就信任回包。
      if (!orderInfo || !sameClientId(orderInfo.cloid, params.cloid) || orderInfo.coin !== params.coin || !oidStr) {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'Hyperliquid 订单编号或合约与原单不符' };
      }
      const requested = units(params.requestedQty);
      const original = units(String(orderInfo.origSz));
      const remaining = orderInfo.sz == null ? null : units(String(orderInfo.sz));
      if (requested <= 0n || original !== requested || (remaining !== null && (remaining < 0n || remaining > original))) {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: oidStr, error: 'Hyperliquid 原委托量或剩余量与原单不符' };
      }

      for (const fill of fillsRes.fills) {
        const item = fill.row;
        const sameCloid = sameClientId(item.cloid, params.cloid);
        const sameOid = orderId(item.oid) === oidStr;
        // 成交可能仅返回 oid。任一编号命中就须核对其余已返回编号和合约，冲突时整组不得用于对冲。
        if (!sameCloid && !sameOid) continue;
        if ((item.cloid != null && !sameCloid) || (item.oid != null && !sameOid) || item.coin !== params.coin) {
          return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: oidStr, error: 'Hyperliquid 成交编号或合约与原单不符' };
        }
        matched.push(fill);
      }

      const { qty: fillQty, notional: fillNotional, ambiguous } = fillTotals(matched);
      const st = String(statusObj.order?.status ?? '').toLowerCase();
      if (fillQty > 0n) {
        const filledQty = fromUnits(fillQty);
        const avg = fillNotional / Number(filledQty);
        const full = fillQty === requested;
        // 只有可归属的终态才能结束核对。部分成交须能与终态剩余量逐位对上（支持全部已确认终态撤单/拒绝状态）。
        const terminal = fillsComplete && !ambiguous && fillQty <= requested
          && (full
            ? st === 'filled' && (remaining === null || remaining === 0n)
            : HL_TERMINAL_CANCEL_STATUSES.has(st) && remaining === original - fillQty);
        return {
          outcome: terminal ? (full ? 'filled' : 'partial') : 'uncertain',
          filledQty,
          avgPrice: stripTrailingZeros(avg.toFixed(6)),
          remoteOrderId: oidStr,
          error: terminal ? null : 'Hyperliquid 成交历史截断、委托未终结或累计数量与原单不符',
        };
      }

      if (!fillsComplete) {
        return {
          outcome: 'uncertain',
          filledQty: '0',
          avgPrice: null,
          remoteOrderId: oidStr,
          error: 'Hyperliquid 成交历史返回异常或达到单页上限，暂无法证明零成交',
        };
      }

      if (remaining !== null && remaining < original) {
        const implied = fromUnits(original - remaining);
        return { outcome: 'uncertain', filledQty: implied, avgPrice: null, remoteOrderId: oidStr, error: `订单状态 ${st} 显示存在成交（${implied}），但成交明细尚未同步` };
      }
      if (remaining === original && HL_TERMINAL_CANCEL_STATUSES.has(st)) {
        return { outcome: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: oidStr, error: `交易所状态：${st}` };
      }
      return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: oidStr, error: `订单状态 ${st} 与成交明细尚无法相互印证` };
    } catch (err) {
      return {
        outcome: 'uncertain',
        filledQty: '0',
        avgPrice: null,
        remoteOrderId: null,
        error: `Hyperliquid 核单失败：${sanitizeErrorText(err)}`,
      };
    }
  }

  async function cancelByCloid(params: {
    key: HlXyzCredentials;
    assetId: number;
    cloid: string;
    signal: AbortSignal;
  }): Promise<boolean> {
    const action = cancelByCloidAction(params.assetId, params.cloid);
    const nonce = nextNonce();
    const expiresAfter = Math.max(now(), nonce) + EXPIRES_AFTER_MS;
    const vaultAddress = params.key.master ? params.key.address : undefined;
    const signature = signL1Action(action, nonce, params.key.privateKey, true, vaultAddress, expiresAfter);
    const payload: Record<string, unknown> = {
      action,
      nonce,
      signature,
      expiresAfter,
      ...(vaultAddress ? { vaultAddress } : {}),
    };
    try {
      const { status, data } = await postJson(HL_EXCHANGE_URL, payload, params.signal);
      return status >= 200 && status < 300 && (data as { status?: unknown })?.status === 'ok';
    } catch {
      return false;
    }
  }

  async function readClearinghouse(address: string, signal: AbortSignal): Promise<HlXyzClearinghouseSummary> {
    const raw = await info({ type: 'clearinghouseState', user: address, dex: 'xyz' }, signal);
    // P0-2: 强校验 clearinghouseState 响应结构与 assetPositions 数组，杜绝损坏/畸形响应被静默当作空仓
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Hyperliquid clearinghouseState 返回格式异常');
    }
    const obj = raw as {
      marginSummary?: { accountValue?: unknown };
      withdrawable?: unknown;
      assetPositions?: unknown;
    };
    if (!Array.isArray(obj.assetPositions)) {
      throw new Error('Hyperliquid clearinghouseState 缺少 assetPositions 数组');
    }
    const accountValueUsd = Number(obj.marginSummary?.accountValue ?? 0);
    const withdrawableUsd = Number(obj.withdrawable ?? 0);
    const positions: HlXyzPositionSummary[] = [];
    for (const item of obj.assetPositions) {
      if (!item || typeof item !== 'object') {
        throw new Error('Hyperliquid clearinghouseState 持仓条目结构无效');
      }
      const pos = (item as { position?: unknown }).position;
      if (!pos || typeof pos !== 'object') {
        throw new Error('Hyperliquid clearinghouseState 持仓缺少 position 字段');
      }
      const p = pos as { coin?: unknown; szi?: unknown; entryPx?: unknown; unrealizedPnl?: unknown };
      const coin = typeof p.coin === 'string' ? p.coin.trim() : '';
      const rawSzi = p.szi;
      const validSziInput = (typeof rawSzi === 'number' && Number.isFinite(rawSzi))
        || (typeof rawSzi === 'string' && rawSzi.trim() !== '' && Number.isFinite(Number(rawSzi)));
      const szi = validSziInput ? Number(rawSzi) : NaN;
      if (!coin || !Number.isFinite(szi)) {
        throw new Error('Hyperliquid clearinghouseState 持仓合约或数量无效');
      }
      if (szi === 0) continue;
      positions.push({
        coin,
        side: szi > 0 ? 'long' : 'short',
        size: stripTrailingZeros(Math.abs(szi).toFixed(8)),
        entryPrice: Number.isFinite(Number(p.entryPx)) ? Number(p.entryPx) : null,
        unrealizedPnl: Number.isFinite(Number(p.unrealizedPnl)) ? Number(p.unrealizedPnl) : null,
      });
    }
    return {
      accountValueUsd: Number.isFinite(accountValueUsd) ? accountValueUsd : 0,
      withdrawableUsd: Number.isFinite(withdrawableUsd) ? withdrawableUsd : 0,
      positions,
    };
  }

  return { info, placeIocOrder, reconcileOrder, cancelByCloid, readClearinghouse };
}
