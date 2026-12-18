// DEX 价差「下单测速」页签（#/varlighter/order-bench）不依赖 DOM 的纯函数：
// 参数校验、单笔远价 IOC 限价与 $30 上限预览、二次确认文案、账户模式与延时统计格式化。
import type {
  OrderBenchClassification,
  OrderBenchLatencyStatsView,
  OrderBenchMarketOption,
  OrderBenchMethod,
  OrderBenchReceiptView,
  OrderBenchRunStatus,
  OrderBenchVenue,
  OrderBenchVenueView,
  OrderBenchView,
} from '../../../src/varlighter/views.ts';
import { isOrderBenchRequestId } from '../../../src/dex/order-bench-receipt.ts';
import { newRequestId } from '../shared/request-ids.ts';
import { entropyAccountModeBadge, price, usd, type BenchBadgeTone } from './varlighter-form.ts';

export { entropyAccountModeBadge, type BenchBadgeTone };

export const ORDER_BENCH_VENUES: readonly OrderBenchVenue[] = ['entropy', 'lighter', 'rh'];
export const ORDER_BENCH_METHODS: readonly OrderBenchMethod[] = ['far_ioc', 'far_alo_cancel'];
export const ORDER_BENCH_METHOD_LABELS: Record<OrderBenchMethod, string> = {
  far_ioc: '远价 IOC',
  far_alo_cancel: '远价 ALO 挂撤',
};
export const ORDER_BENCH_VENUE_LABELS: Record<OrderBenchVenue, string> = {
  entropy: 'Entropy',
  lighter: 'Lighter 主网',
  rh: 'Lighter RH',
};
export const ORDER_BENCH_MAX_COUNT = 10;
export const ORDER_BENCH_MIN_INTERVAL_MS = 500;
export const ORDER_BENCH_MAX_INTERVAL_MS = 10_000;
export const ORDER_BENCH_MIN_OFFSET_BPS = 100;
export const ORDER_BENCH_MAX_OFFSET_BPS = 500;
export const ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS = 300;
export const ORDER_BENCH_MIN_CANCEL_DELAY_MS = 100;
export const ORDER_BENCH_MAX_CANCEL_DELAY_MS = 3_000;
export const ORDER_BENCH_MAX_NOTIONAL_USD = 30;
export const ORDER_BENCH_QUOTE_MAX_AGE_MS = 15_000;

const SYMBOL_RE = /^[A-Za-z0-9._-]{1,24}$/;

export interface OrderBenchForm {
  venue: OrderBenchVenue;
  probeType: OrderBenchMethod;
  cancelDelayMs: string;
  symbol: string;
  count: string;
  intervalMs: string;
  offsetBps: string;
  note: string;
}

export const DEFAULT_ORDER_BENCH_FORM: OrderBenchForm = {
  venue: 'entropy',
  probeType: 'far_ioc',
  cancelDelayMs: String(ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS),
  symbol: '',
  count: '5',
  intervalMs: '1500',
  offsetBps: '300',
  note: '',
};

export type OrderBenchPreview =
  | { ok: true; bid: number; ask: number; limit: number; qty: number; notionalUsd: number }
  | { ok: false; reason: string };

export interface OrderBenchStartBody {
  venue: OrderBenchVenue;
  symbol: string;
  probeType?: OrderBenchMethod;
  cancelDelayMs?: number;
  count: number;
  intervalMs: number;
  offsetBps: number;
  note: string;
  confirmed: true;
}

export type OrderBenchFormValidation =
  | {
      ok: true;
      body: OrderBenchStartBody;
      venueView: OrderBenchVenueView;
      market: OrderBenchMarketOption;
      preview: Extract<OrderBenchPreview, { ok: true }>;
    }
  | { ok: false; error: string };

export function parseOrderBenchView(raw: unknown): OrderBenchView {
  const value = raw as OrderBenchView | null;
  if (!value || typeof value !== 'object' || !Array.isArray(value.venues) || !Array.isArray(value.history)) {
    throw new Error('下单测速应答格式不对');
  }
  return value;
}

export function orderBenchRunConfirmed(view: Pick<OrderBenchView, 'active' | 'history'> | null, receipt: OrderBenchReceiptView): boolean {
  return receipt.status !== null && (view?.active?.id === receipt.runId || view?.history.some(run => run.id === receipt.runId) === true);
}

type StoredRequest = { id: string } | 'invalid' | 'unavailable' | null;

/** A refresh keeps the original ID. No form values or credentials are stored. */
export function orderBenchRequestStore(storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  const key = 'trading-platform:order-bench:start:v1';
  function read(): StoredRequest {
    try {
      const id = storage().getItem(key);
      return id === null ? null : isOrderBenchRequestId(id) ? { id } : 'invalid';
    } catch { return 'unavailable'; }
  }
  return {
    read,
    begin() {
      if (read() !== null) return null;
      try {
        const id = newRequestId();
        storage().setItem(key, id);
        return storage().getItem(key) === id ? { id } : null;
      } catch { return null; }
    },
    clear(expected: string) {
      const current = read();
      if (expected === 'invalid' ? current !== 'invalid' : typeof current !== 'object' || current?.id !== expected) return;
      try { storage().removeItem(key); } catch { /* Keep the unresolved request visible. */ }
    },
  };
}

function roundTo(value: number, decimals: number, up: boolean): number {
  const scale = 10 ** decimals;
  return (up ? Math.ceil(value * scale - 1e-9) : Math.floor(value * scale + 1e-9)) / scale;
}

function roundHyperliquidPrice(value: number, priceDecimals: number, up: boolean): number {
  if (!(value > 0) || !Number.isFinite(value)) return value;
  const exp = Number(value.toExponential().split('e')[1]);
  const effectiveDecimals = Math.min(priceDecimals, Math.max(0, 4 - exp));
  return roundTo(value, effectiveDecimals, up);
}

function fits8Decimals(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const rounded = value.toFixed(8);
  return Math.abs(Number(rounded) - value) < 1e-12;
}

function parseIntField(raw: string, label: string, min: number, max: number): number | string {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return `${label}须为整数`;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < min || num > max) return `${label}须在 ${min} 到 ${max} 之间`;
  return num;
}

export function isFreshBenchMarket(market: OrderBenchMarketOption, extraAgeMs = 0): boolean {
  const extra = Number.isFinite(extraAgeMs) ? Math.max(0, extraAgeMs) : Infinity;
  return (
    market.bid !== null &&
    market.ask !== null &&
    market.bid > 0 &&
    market.ask > market.bid &&
    market.quoteAgeMs !== null &&
    Number.isFinite(market.quoteAgeMs) &&
    market.quoteAgeMs + extra <= ORDER_BENCH_QUOTE_MAX_AGE_MS
  );
}

/** 选出该场所默认的测速标的：优先新鲜报价的 NVDA，其次首个新鲜报价标的。 */
export function defaultBenchSymbol(venueView: OrderBenchVenueView | null, extraAgeMs = 0): string {
  if (!venueView || !venueView.markets.length) return '';
  const nvdaFresh = venueView.markets.find(m => m.symbol === 'NVDA' && isFreshBenchMarket(m, extraAgeMs));
  if (nvdaFresh) return nvdaFresh.symbol;
  const firstFresh = venueView.markets.find(m => isFreshBenchMarket(m, extraAgeMs));
  if (firstFresh) return firstFresh.symbol;
  const firstQuoted = venueView.markets.find(m => m.bid !== null && m.ask !== null && m.bid > 0 && m.ask > m.bid);
  return firstQuoted?.symbol ?? venueView.markets[0]!.symbol;
}

/** 与服务端 computeProbeOrder 对齐的单笔探针预览计算。 */
export function previewProbeOrder(
  venue: OrderBenchVenue,
  market: OrderBenchMarketOption | null | undefined,
  offsetBpsRaw: string | number,
  extraAgeMs = 0,
): OrderBenchPreview {
  if (!market) return { ok: false, reason: '请先选择标的' };
  const label = `${ORDER_BENCH_VENUE_LABELS[venue]} ${market.symbol}`;
  if (market.sizeDecimals < 0 || market.priceDecimals < 0) {
    return { ok: false, reason: `${label} 缺少价格或数量精度，无法测速` };
  }
  const offsetBps = typeof offsetBpsRaw === 'number'
    ? offsetBpsRaw
    : Number(/^\d+$/.test(offsetBpsRaw.trim()) ? offsetBpsRaw.trim() : NaN);
  if (!Number.isInteger(offsetBps) || offsetBps < ORDER_BENCH_MIN_OFFSET_BPS || offsetBps > ORDER_BENCH_MAX_OFFSET_BPS) {
    return { ok: false, reason: `偏离买一须为 ${ORDER_BENCH_MIN_OFFSET_BPS} 到 ${ORDER_BENCH_MAX_OFFSET_BPS} 之间的整数基点` };
  }
  if (market.bid === null || market.ask === null || !(market.bid > 0) || !(market.ask > market.bid)) {
    return { ok: false, reason: `${label} 暂无有效买卖一档报价` };
  }
  const extra = Number.isFinite(extraAgeMs) ? Math.max(0, extraAgeMs) : Infinity;
  const ageMs = market.quoteAgeMs === null || !Number.isFinite(market.quoteAgeMs) ? null : market.quoteAgeMs + extra;
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs > ORDER_BENCH_QUOTE_MAX_AGE_MS) {
    return { ok: false, reason: `${label} 报价已过期或未就绪，请等待行情刷新` };
  }
  const rawLimit = market.bid * (1 - offsetBps / 10_000);
  const limit = venue === 'entropy' ? roundHyperliquidPrice(rawLimit, market.priceDecimals, false) : roundTo(rawLimit, market.priceDecimals, false);
  if (!Number.isFinite(limit) || !(limit > 0) || !(limit < market.bid) || !(limit < market.ask)) {
    return { ok: false, reason: `${label} 计算后的限价无法严格低于买卖一档，请调整偏离基点或换用其他标的` };
  }
  const targetUsd = Math.max(market.minQuote * 1.15, venue === 'entropy' ? 11.5 : 2);
  const rawQty = Math.max(targetUsd / limit, market.minBase);
  const minBaseRounded = market.minBase > 0 ? roundTo(market.minBase, market.sizeDecimals, true) : 0;
  const qty = Math.max(roundTo(rawQty, market.sizeDecimals, true), minBaseRounded);
  if (!Number.isFinite(qty) || !(qty > 0) || qty < market.minBase) {
    return { ok: false, reason: `${label} 计算后的下单数量无效` };
  }
  if (venue === 'entropy' && (!fits8Decimals(limit) || !fits8Decimals(qty))) {
    return { ok: false, reason: `Entropy ${market.symbol} 限价或数量超过 8 位小数限制` };
  }
  const notionalUsd = qty * limit;
  if (!Number.isFinite(notionalUsd) || !(notionalUsd > 0)) {
    return { ok: false, reason: '估算测速名义金额无效' };
  }
  if (market.minQuote > 0 && notionalUsd < market.minQuote) {
    return { ok: false, reason: `${label} 估算名义额低于最小金额要求` };
  }
  if (venue === 'entropy' && notionalUsd < 10) {
    return { ok: false, reason: `Entropy ${market.symbol} 估算名义额低于 10 USDC 最小限制` };
  }
  if (notionalUsd > ORDER_BENCH_MAX_NOTIONAL_USD) {
    return { ok: false, reason: `${label} 单笔最小名义约 $${notionalUsd.toFixed(2)}，超过 $${ORDER_BENCH_MAX_NOTIONAL_USD} 安全上限，请换用最小下单额更小的标的` };
  }
  return { ok: true, bid: market.bid, ask: market.ask, limit, qty, notionalUsd };
}

export function validateOrderBenchForm(
  form: OrderBenchForm,
  venueView: OrderBenchVenueView | null,
  keysProblem: string | null,
  activeRunning: boolean,
  extraAgeMs = 0,
  liveReady = true,
): OrderBenchFormValidation {
  if (activeRunning) return { ok: false, error: '已有下单测速任务正在运行，请等待完成或先停止' };
  if (!liveReady) return { ok: false, error: '当前页面数据未就绪或已离线，请等待刷新成功后再启动测速' };
  if (keysProblem) return { ok: false, error: keysProblem };
  if (!venueView) return { ok: false, error: '找不到目标场所信息' };
  if (!venueView.hasKey) return { ok: false, error: `${venueView.name} 未录入实盘下单凭据，请先到设置页录入` };
  if (venueView.venueProblem) return { ok: false, error: venueView.venueProblem };

  const probeType: OrderBenchMethod = form.probeType === 'far_alo_cancel' ? 'far_alo_cancel' : 'far_ioc';
  if (probeType === 'far_alo_cancel' && form.venue !== 'entropy') {
    return { ok: false, error: '远价 ALO 挂撤测速仅支持 Entropy 场所' };
  }
  let cancelDelayMs: number | undefined;
  if (probeType === 'far_alo_cancel') {
    const parsedDelay = parseIntField(form.cancelDelayMs, '撤单前驻留（毫秒）', ORDER_BENCH_MIN_CANCEL_DELAY_MS, ORDER_BENCH_MAX_CANCEL_DELAY_MS);
    if (typeof parsedDelay === 'string') return { ok: false, error: parsedDelay };
    cancelDelayMs = parsedDelay;
  }

  const symbol = form.symbol.trim();
  if (!SYMBOL_RE.test(symbol)) return { ok: false, error: '请选择有效的测速标的' };
  const market = venueView.markets.find(m => m.symbol === symbol)
    ?? venueView.markets.find(m => m.symbol.toUpperCase() === symbol.toUpperCase());
  if (!market) return { ok: false, error: `${venueView.name} 市场目录中找不到标的 ${symbol}` };

  const count = parseIntField(form.count, '测速次数', 1, ORDER_BENCH_MAX_COUNT);
  if (typeof count === 'string') return { ok: false, error: count };
  const intervalMs = parseIntField(form.intervalMs, '发送间隔（毫秒）', ORDER_BENCH_MIN_INTERVAL_MS, ORDER_BENCH_MAX_INTERVAL_MS);
  if (typeof intervalMs === 'string') return { ok: false, error: intervalMs };
  const offsetBps = parseIntField(form.offsetBps, '偏离买一（基点）', ORDER_BENCH_MIN_OFFSET_BPS, ORDER_BENCH_MAX_OFFSET_BPS);
  if (typeof offsetBps === 'string') return { ok: false, error: offsetBps };

  const cleanedNote = form.note.trim().replace(/[\r\n\t]+/g, ' ');
  if (cleanedNote.length > 60) return { ok: false, error: '备注最多 60 个字符' };

  const preview = previewProbeOrder(form.venue, market, offsetBps, extraAgeMs);
  if (!preview.ok) return { ok: false, error: preview.reason };

  return {
    ok: true,
    body: {
      venue: form.venue,
      symbol: market.symbol,
      ...(probeType === 'far_alo_cancel' ? { probeType, cancelDelayMs } : {}),
      count,
      intervalMs,
      offsetBps,
      note: cleanedNote,
      confirmed: true,
    },
    venueView,
    market,
    preview,
  };
}

export function orderBenchConfirmText(
  venueName: string,
  market: OrderBenchMarketOption,
  body: OrderBenchStartBody,
  preview: Extract<OrderBenchPreview, { ok: true }>,
): string {
  const notePart = body.note ? `；备注「${body.note}」` : '';
  if (body.probeType === 'far_alo_cancel') {
    const delay = body.cancelDelayMs ?? ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS;
    return `将在 ${venueName}（${market.symbol}）按 ${body.intervalMs} ms 间隔发送 ${body.count} 笔真实远价 Buy ALO（Post-Only）挂单，挂入簿驻留 ${delay} ms 后按自编号撤单并核对链上时间戳（买一折让 ${body.offsetBps} 基点，当前参考限价 ${price(preview.limit)}、数量 ${price(preview.qty)}、名义约 ${usd(preview.notionalUsd)}，单笔上限 $${ORDER_BENCH_MAX_NOTIONAL_USD}${notePart}）。若发生意外成交或撤单结果未知会立即中止并告警。确认启动？`;
  }
  return `将在 ${venueName}（${market.symbol}）按 ${body.intervalMs} ms 间隔发送 ${body.count} 笔真实远价 Buy IOC 探针（买一折让 ${body.offsetBps} 基点，当前参考限价 ${price(preview.limit)}、数量 ${price(preview.qty)}、名义约 ${usd(preview.notionalUsd)}，单笔上限 $${ORDER_BENCH_MAX_NOTIONAL_USD}${notePart}）。设计为零成交，若发生意外成交或结果未知会立即中止并告警。确认启动？`;
}

export function benchMethodLabel(method: OrderBenchMethod | undefined): string {
  return method === 'far_alo_cancel' ? ORDER_BENCH_METHOD_LABELS.far_alo_cancel : ORDER_BENCH_METHOD_LABELS.far_ioc;
}

export function entropyAccountModeShort(mode: string | null): string {
  if (!mode) return '待探测';
  if (mode === 'unifiedAccount') return '统一账户';
  if (mode === 'default' || mode === 'disabled') return '手动分账';
  if (mode === 'portfolioMargin') return '组合保证金';
  if (mode === 'dexAbstraction') return '旧版 DEX 抽象';
  return mode;
}

export function benchClassificationBadge(c: OrderBenchClassification): { tone: BenchBadgeTone; label: string } {
  switch (c) {
    case 'ok': return { tone: 'ok', label: '正常（零成交）' };
    case 'rejected': return { tone: 'warn', label: '前置拒绝' };
    case 'filled': return { tone: 'bad', label: '意外成交' };
    case 'unknown': return { tone: 'bad', label: '结果未知' };
  }
}

export function benchStatusBadge(status: OrderBenchRunStatus): { tone: BenchBadgeTone; label: string } {
  switch (status) {
    case 'running': return { tone: 'info', label: '测速中' };
    case 'completed': return { tone: 'ok', label: '已完成' };
    case 'stopped': return { tone: 'warn', label: '已停止' };
    case 'aborted': return { tone: 'bad', label: '已中止' };
  }
}

export function formatBenchMs(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
}

export function formatSignedBenchMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  return `${rounded} ms`;
}

export function formatBenchStats(stats: OrderBenchLatencyStatsView | null): string {
  if (!stats) return '—';
  return `P50 ${stats.p50} / P90 ${stats.p90} ms（${stats.min}–${stats.max}）`;
}
