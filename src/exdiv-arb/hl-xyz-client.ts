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
}

export function createHlXyzClient(options: HlXyzClientOptions = {}): HlXyzClient {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  // 单调递增 nonce，防止同毫秒双发碰撞
  let lastNonce = 0;
  const nextNonce = (): number => {
    const t = now();
    lastNonce = t > lastNonce ? t : lastNonce + 1;
    return lastNonce;
  };

  async function postJson(url: string, body: unknown, parentSignal: AbortSignal): Promise<{ status: number; data: unknown }> {
    const combined = anySignal([parentSignal], timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: combined,
      });
      const text = await response.text();
      let data: unknown = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 200) }; }
      return { status: response.status, data };
    } finally {
      // anySignal 带 timeoutMs 时由内部 timer 自行释放，无需手动 cleanup
    }
  }

  async function info(body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const { status, data } = await postJson(HL_INFO_URL, body, signal);
    if (status < 200 || status >= 300) {
      throw new Error(`Hyperliquid info HTTP ${status}`);
    }
    return data;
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
  ): Promise<{ complete: boolean; fills: Record<string, unknown>[] }> {
    const queue: Array<[number, number]> = [[startTime, Math.max(startTime, endTime)]];
    const dedup = new Map<string, Record<string, unknown>>();
    const fallbackItems: Record<string, unknown>[] = [];
    let requests = 0;
    let complete = true;

    const recordFill = (item: Record<string, unknown>, idx: number) => {
      if (item.tid !== undefined && item.tid !== null && String(item.tid) !== '') {
        dedup.set(`tid:${String(item.tid)}`, item);
        return;
      }
      if (item.hash !== undefined || item.time !== undefined) {
        const key = `k:${String(item.hash ?? '')}|${String(item.oid ?? '')}|${String(item.cloid ?? '')}|${String(item.time ?? '')}|${String(item.coin ?? '')}|${String(item.sz ?? '')}|${String(item.px ?? '')}`;
        if (!dedup.has(key)) dedup.set(key, item);
        return;
      }
      fallbackItems.push(item);
      void idx;
    };

    while (queue.length > 0) {
      const [s, e] = queue.shift()!;
      if (requests >= HL_FILLS_MAX_REQUESTS) {
        complete = false;
        break;
      }
      requests += 1;
      const raw = await info(
        { type: 'userFillsByTime', user, startTime: s, endTime: e, aggregateByTime: false },
        signal,
      );
      if (!Array.isArray(raw)) {
        return { complete: false, fills: [] };
      }
      const rows = raw as Record<string, unknown>[];
      if (rows.length >= HL_FILLS_PAGE_LIMIT) {
        if (e > s && requests + queue.length + 2 <= HL_FILLS_MAX_REQUESTS) {
          const mid = Math.floor((s + e) / 2);
          queue.push([s, mid], [mid + 1, e]);
          continue;
        }
        complete = false;
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row && typeof row === 'object') recordFill(row, i);
      }
    }

    return { complete, fills: [...dedup.values(), ...fallbackItems] };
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
        info({ type: 'orderStatus', user, oid: params.cloid }, params.signal),
        fetchFillsBounded(user, startTime, endTime, params.signal),
      ]);
      const fillsComplete = fillsRes.complete;
      const fillsRaw = fillsRes.fills;

      const statusObj = statusRaw as { status?: unknown; order?: { order?: { coin?: unknown; oid?: unknown; origSz?: unknown; sz?: unknown; cloid?: unknown }; status?: unknown } };
      if (statusObj?.status !== 'order') {
        // 即使 orderStatus 返回 unknownOid / 索引滞后，仍扫描成交历史捞回已归属的 cloid 成交下界
        let unknownFillQty = 0n;
        let unknownFillNotional = 0;
        let unknownOidStr: string | null = null;
        for (const item of fillsRaw) {
          if (!sameClientId(item.cloid, params.cloid)) continue;
          const itemOid = orderId(item.oid);
          if (item.coin !== params.coin || (item.oid != null && !itemOid) || (unknownOidStr && itemOid && unknownOidStr !== itemOid)) {
            return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: unknownOidStr, error: 'Hyperliquid 成交编号或合约与原单不符' };
          }
          const sz = units(String(item.sz));
          const px = Number(item.px);
          if (sz <= 0n || !Number.isFinite(px) || px <= 0) {
            return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: unknownOidStr, error: 'Hyperliquid 成交明细无效' };
          }
          if (itemOid) unknownOidStr = itemOid;
          unknownFillQty += sz;
          unknownFillNotional += Number(fromUnits(sz)) * px;
        }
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
        const error = statusObj?.status === 'unknownOid' ? 'Hyperliquid 暂查无该 cloid，请结合账户实际持仓核对' : '查单结果未明';
        return {
          outcome: 'uncertain',
          filledQty: '0',
          avgPrice: null,
          remoteOrderId: null,
          ...(statusObj?.status === 'unknownOid' && fillsComplete ? { notFound: true } : {}),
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

      let fillQty = 0n;
      let fillNotional = 0;
      for (const item of fillsRaw) {
        const sameCloid = sameClientId(item.cloid, params.cloid);
        const sameOid = orderId(item.oid) === oidStr;
        // 成交可能仅返回 oid。任一编号命中就须核对其余已返回编号和合约，冲突时整组不得用于对冲。
        if (item.oid == null && item.cloid == null) throw new Error('Hyperliquid 成交缺少订单编号');
        if (!sameCloid && !sameOid) continue;
        if ((item.cloid != null && !sameCloid) || (item.oid != null && !sameOid) || item.coin !== params.coin) {
          return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: oidStr, error: 'Hyperliquid 成交编号或合约与原单不符' };
        }
        const sz = units(String(item.sz));
        const px = Number(item.px);
        if (sz <= 0n || !Number.isFinite(px) || px <= 0) throw new Error('Hyperliquid 成交明细无效');
        fillQty += sz;
        fillNotional += Number(fromUnits(sz)) * px;
      }

      const st = String(statusObj.order?.status ?? '').toLowerCase();
      if (fillQty > 0n) {
        const filledQty = fromUnits(fillQty);
        const avg = fillNotional / Number(filledQty);
        const full = fillQty === requested;
        // 只有可归属的终态才能结束核对。部分成交须能与终态剩余量逐位对上（支持全部已确认终态撤单/拒绝状态）。
        const terminal = fillsComplete && fillQty <= requested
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
    const raw = await info({ type: 'clearinghouseState', user: address, dex: 'xyz' }, signal) as {
      marginSummary?: { accountValue?: unknown };
      withdrawable?: unknown;
      assetPositions?: { position?: { coin?: unknown; szi?: unknown; entryPx?: unknown; unrealizedPnl?: unknown } }[];
    };
    const accountValueUsd = Number(raw?.marginSummary?.accountValue ?? 0);
    const withdrawableUsd = Number(raw?.withdrawable ?? 0);
    const positions: HlXyzPositionSummary[] = [];
    for (const item of raw?.assetPositions ?? []) {
      const pos = item?.position;
      const coin = typeof pos?.coin === 'string' ? pos.coin : '';
      const szi = Number(pos?.szi ?? 0);
      if (!coin || !Number.isFinite(szi) || szi === 0) continue;
      positions.push({
        coin,
        side: szi > 0 ? 'long' : 'short',
        size: stripTrailingZeros(Math.abs(szi).toFixed(8)),
        entryPrice: Number.isFinite(Number(pos?.entryPx)) ? Number(pos?.entryPx) : null,
        unrealizedPnl: Number.isFinite(Number(pos?.unrealizedPnl)) ? Number(pos?.unrealizedPnl) : null,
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
