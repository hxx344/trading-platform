// Feishu alerts for the ASTER service. The notifier reads the executor's event log by sequence number and turns the
// events that need a person into messages; the messages wait in an outbox of their own database (notify.sqlite), so a
// slow or failing robot never touches the executor's database or holds up a transfer or an ADL pass. Delivery is at
// least once: the cursor and the queued messages move in one transaction, and a send whose answer is lost is retried.
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { createHmac } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { FeishuSecret } from './config.ts';
import { alertCategoryName, type AlertCategory } from './feishu-alerts.ts';
import {
  MAX_ALERT_CARD_BYTES,
  buildTextAlertsCard,
  isValidFeishuCard,
  redactCardValue,
  utf8ByteLength,
  type FeishuCard,
} from './feishu-card.ts';
import { HEDGE_TOLERANCE_BPS } from '../adl-contracts.ts';
import { cmp, sub } from '../decimal.ts';

const SEND_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const RETENTION_MS = 7 * 24 * 3_600_000, PRUNE_EVERY_MS = 3_600_000;
const EVENTS_PER_POLL = 500;
/** Messages joined into one robot post; the robot allows a few posts per second at most. */
const LINES_PER_POST = 10;
const MAX_POST_BYTES = MAX_ALERT_CARD_BYTES;
const MAX_TEXT = 1_500;

class ResponseLimitError extends Error {}

async function readBoundedJson<T>(response: Response, maxBytes: number): Promise<T> {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(merged)) as T;
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new ResponseLimitError(`飞书响应超过 ${maxBytes} 字节上限`);
    return JSON.parse(text) as T;
  }
  return await response.json() as T;
}
// v0.101.1 sends solely by next_at. Keep protected rows beyond any live quote even if the service is rolled back.
const GUARDED_LEGACY_DUE = 8_640_000_000_000_000;
/** The market alerts' own outbox (M-3b), used while secrets.json has `feishuMonitor`. */
export const MONITOR_OUTBOX_FILE = 'notify-monitor.sqlite';
/** Newest outbox messages shown on the status page. */
const STATUS_RECENT = 20;
/** Repeats of one ongoing problem are posted at most this often. */
const REPEAT_MS = 30 * 60_000;
/** A switched-on pair whose margin stays out of balance (or whose transfers stay stuck) this long is reported, as the workbench did. */
export const FAULT_AFTER_MS = 60_000;
/** While it lasts, the report is repeated this often; its end is reported once. */
export const FAULT_REPEAT_MS = 120_000;

/** jobId: the event's job (two-leg job events only); older callers leave it out. */
export interface EventRow { seq: number; type: string; at: number; json: string; jobId?: string | null }
/** What an oil job message needs, in the shape of the executor's job view. */
export interface JobSummary {
  id: string;
  /** rebalance: one hynix order levelling the two legs' notional; its one leg is the order. */
  preset: 'same-exchange' | 'cross-exchange' | 'rebalance';
  /** Absent in summaries made before rebalance jobs existed. */
  rebalance?: { method: 'reduce' | 'add' } | null;
  action: 'open' | 'close';
  status: string;
  reason: string | null;
  /** Absent in summaries made before hynix existed: oil. */
  market?: 'oil' | 'hynix' | 'goldoil' | 'native';
  /** One of the two jobs of a four-leg confirm (docs/oil.md 11); absent or null on every other job. */
  group?: { id: string; index: 0 | 1; peer: string } | null;
  legs: { venue: string; symbol: string; side: 'long' | 'short'; orderSide: 'buy' | 'sell'; plannedBarrels: string; filledBarrels: string; plannedQuantity?: string; filledQuantity?: string; averagePrice: string | null; previewQuote: { bid: string; ask: string } }[];
}
export interface PairState {
  id: string; enabled: boolean; blocked: string | null; note: string | null;
  /** The note only explains why the last check had nothing to send; the gap below decides whether that is a problem. */
  noteIdle: boolean;
  balances: { long: { available: string; receivedAt: number }; short: { available: string; receivedAt: number } } | null;
  /** The balances were read after the last settled transfer on these accounts; older ones say nothing about the margin now. */
  balancesFresh: boolean;
  threshold: string;
}

/**
 * Why the pair's margin is not in order: stuck transfers, a failed check, a gap above the threshold (strictly, as the
 * transfer rule). null: in order. 'unknown': no current balances to judge the gap by (right after a transfer settled,
 * before the next read), which neither starts nor ends a report, as the workbench did.
 */
export function marginProblem(pair: PairState): string | null | 'unknown' {
  if (pair.blocked) return pair.blocked;
  if (pair.note && !pair.noteIdle) return pair.note;
  const gap = pair.balancesFresh ? marginGap(pair) : null;
  if (gap === null) return 'unknown';
  return cmp(gap, pair.threshold) > 0 ? `两侧可用余额差 ${gap} USD1 超过划转门槛 ${pair.threshold} USD1${pair.note ? `；${pair.note}` : ''}` : null;
}
function marginGap(pair: PairState): string | null {
  if (!pair.balances) return null;
  try { const delta = sub(pair.balances.long.available, pair.balances.short.available); return cmp(delta, '0') < 0 ? sub('0', delta) : delta; }
  catch { return null; }
}
const balanceLine = (pair: PairState): string => {
  const gap = marginGap(pair);
  if (!pair.balances || gap === null) return '两侧可用余额尚未读取';
  const readAt = new Date(Math.min(pair.balances.long.receivedAt, pair.balances.short.receivedAt) + 8 * 3600_000).toISOString().slice(11, 19);
  return `两侧可用余额 多 ${clip(pair.balances.long.available, 40)} / 空 ${clip(pair.balances.short.available, 40)} USD1，差额 ${gap} USD1，划转门槛 ${clip(pair.threshold, 40)} USD1（${readAt} 读取${pair.balancesFresh ? '' : '，早于最近一笔划转结算'}）`;
};
export const lasted = (ms: number): string => ms < 120_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 60_000)} 分钟`;
export interface NotifierOptions {
  file: string;
  /** Reads events after a sequence number, oldest first. */
  events(after: number, limit: number): EventRow[];
  latestSeq(): number;
  pairs(): PairState[];
  /** The pair an ADL incident belongs to, or null when it cannot be read. */
  incidentPair(id: string): string | null;
  /** An oil job's view for its messages, or null when it cannot be read; absent where the service runs no jobs. */
  job?(id: string): JobSummary | null;
  feishu: FeishuSecret | null;
  /** The page's switch of a category (feishu-alerts.ts); a message of one switched off is logged and not queued. Absent: all on. */
  alertEnabled?(category: AlertCategory): boolean;
  now?: () => number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
  /** Recheck the exact queued opportunity against current account evidence. Return its quote deadline in ms. */
  chainArbNotificationExpiry?: (key: string, text: string) => number | null;
}

const short = (value: unknown): string => typeof value === 'string' ? value.slice(0, 8) : '?';
const clip = (value: unknown, length = 300): string => redactDiagnostic(typeof value === 'string' ? value : JSON.stringify(value ?? '')).slice(0, length);
/** Residuals left by a completed ADL incident (inside the 0.5 % tolerance or below one lot): they are not hedged, so they are listed. */
const residualNote = (value: unknown): string => {
  if (!Array.isArray(value) || value.length === 0) return '';
  const items = value.slice(0, 5).map(item => {
    const row = (item ?? {}) as Record<string, unknown>;
    return `${clip(row.symbol, 64)} 多出${row.direction === 'long' ? '多' : row.direction === 'short' ? '空' : '?'}仓 ${clip(row.quantity, 32)}`;
  });
  return `剩余残差（偏差在 ${HEDGE_TOLERANCE_BPS / 100}% 容差内或不足一手，记为完成）：${items.join('、')}${value.length > 5 ? ` 等 ${value.length} 个合约` : ''}`;
};
const SETTLE_TEXT: Record<string, string> = {
  late_receipt_confirmed: '核对流水后确认已执行', nonce_expired_no_receipt: '请求过期且两侧流水都没有，确认未执行',
  nonce_expired_partial_receipt: '只在一侧流水找到记录，结果存疑', nonce_expired_ambiguous_receipt: '流水中有多条可能对应的记录，结果存疑',
  nonce_expired_unreadable: '流水无法完整读取，结果存疑', identity_changed: '配对账户已更换，按存疑处理',
};

/** The transfer settings as the settings page names them; the two times are shown in seconds. */
const CONFIG_FIELDS: readonly { key: string; label: string; unit: string; seconds?: true }[] = [
  { key: 'threshold', label: '差额门槛', unit: ' USD1' }, { key: 'minTransfer', label: '最小划转额', unit: ' USD1' }, { key: 'maxTransfer', label: '单次划转上限', unit: ' USD1' },
  { key: 'bufferRatio', label: '现金保留比例', unit: '' }, { key: 'longReserve', label: '多侧固定保留额', unit: ' USD1' }, { key: 'shortReserve', label: '空侧固定保留额', unit: ' USD1' },
  { key: 'cooldownMs', label: '划转冷却', unit: ' 秒', seconds: true }, { key: 'checkIntervalMs', label: '检查间隔', unit: ' 秒', seconds: true },
];
/** "label before → after unit" for each changed setting; the event carries no account. */
function configChanges(before: unknown, after: unknown): string {
  const old = (before ?? {}) as Record<string, unknown>, next = (after ?? {}) as Record<string, unknown>;
  const shown = (value: unknown, seconds?: true): string => seconds ? (typeof value === 'number' ? String(value / 1000) : '?') : clip(value, 40);
  const lines = CONFIG_FIELDS.filter(field => JSON.stringify(old[field.key]) !== JSON.stringify(next[field.key]))
    .map(field => `${field.label} ${shown(old[field.key], field.seconds)} → ${shown(next[field.key], field.seconds)}${field.unit}`);
  return lines.length ? lines.join('；') : '没有字段变化';
}

const VENUE_TEXT: Record<string, string> = { binance: 'Binance', bybit: 'Bybit' };
const JOB_TITLES: Record<string, string> = { accepted: '原油任务已确认', completed: '原油任务完成', attention: '原油任务转人工', failed: '原油任务失败', stopped: '原油任务已停止' };
/** Prices to at most 4 decimals, truncated: messages are read, not reconciled. */
const price = (value: string): string => {
  const [whole, fraction = ''] = value.split('.');
  const shown = fraction ? `${whole}.${fraction.slice(0, 4).replace(/0+$/, '')}`.replace(/\.$/, '') : whole!;
  return shown === '-0' ? '0' : shown;
};
const minus = (left: string, right: string): string | null => { try { return price(sub(left, right)); } catch { return null; } };
/**
 * One line per oil job state: venue, contracts and sides, barrels, then the fills' average prices and their spread (USDT per
 * barrel) once filled, or the preview's executable spread when the job was confirmed. Same venue: BZ − CL; across venues:
 * first leg's venue − second leg's venue.
 */
export function describeJob(summary: JobSummary | null, jobId: string, status: string, reason: string | null): string {
  const text = describePairJob(summary, jobId, status, reason);
  return summary?.group ? `${text}（四腿，另一交易所任务 ${short(summary.group.peer)}）` : text;
}
function describePairJob(summary: JobSummary | null, jobId: string, status: string, reason: string | null): string {
  if (summary?.market === 'hynix') return describeHynixJob(summary, jobId, status, reason);
  if (summary?.market === 'goldoil') return describeGoldOilJob(summary, jobId, status, reason);
  const tail = reason ? `：${clip(reason, 240)}` : '';
  // Without the job's details its market is unknown: the title names no product rather than a wrong one.
  if (!summary || summary.legs.length !== 2) return `【${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const title = JOB_TITLES[status] ?? `原油任务${status}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  if (summary.market === 'native') {
    const unit = a.symbol.slice(0, -4), title = (JOB_TITLES[status] ?? status).replace('原油', '原生跨所');
    const legs = [a, b].map(leg => `${VENUE_TEXT[leg.venue] ?? leg.venue} ${sideText(leg.side)} ${clip(leg.filledBarrels, 24)} / ${clip(leg.plannedBarrels, 24)} ${unit}`);
    return `【${title}】${a.symbol} ${action} · ${legs.join('、')} · 任务 ${short(jobId)}${tail}`;
  }
  const same = summary.preset === 'same-exchange';
  const bz = same ? (a.symbol === 'BZUSDT' ? a : b) : null, cl = same ? (a.symbol === 'BZUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${bz!.side === 'long' ? '做多价差' : '做空价差'}（${sideText(bz!.side)} BZUSDT、${sideText(cl!.side)} CLUSDT）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const spreadName = same ? 'BZ−CL' : `${VENUE_TEXT[a.venue] ?? a.venue}−${VENUE_TEXT[b.venue] ?? b.venue}`;
  const [high, low] = same ? [bz!, cl!] : [a, b];
  let numbers: string;
  if (status === 'accepted') {
    // The book side each leg trades against at the preview: a buy lifts the ask, a sell hits the bid.
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const spread = minus(at(high), at(low));
    numbers = `每腿 ${clip(a.plannedBarrels, 24)} 桶；预览可成交价 ${high.symbol === low.symbol ? VENUE_TEXT[high.venue] : high.symbol} ${price(at(high))} / ${high.symbol === low.symbol ? VENUE_TEXT[low.venue] : low.symbol} ${price(at(low))}${spread === null ? '' : `，价差 ${spreadName} ${spread} USDT/桶`}`;
  } else {
    const label = (leg: typeof a) => same ? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
    const fills = [high, low].map(leg => `${label(leg)} ${clip(leg.filledBarrels, 24)} 桶${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const spread = high.averagePrice && low.averagePrice ? minus(high.averagePrice, low.averagePrice) : null;
    numbers = `计划每腿 ${clip(a.plannedBarrels, 24)} 桶；成交 ${fills}${spread === null ? '' : `；成交价差 ${spreadName} ${spread} USDT/桶`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/** gold ÷ oil, three decimals; null when either price is missing or not positive (docs/goldoil.md 2). */
const goldOilRatio = (gold: string | null | undefined, oil: string | null | undefined): string | null => {
  const g = Number(gold), o = Number(oil);
  return gold && oil && g > 0 && o > 0 ? (g / o).toFixed(3) : null;
};
/**
 * One line per gold-oil job state (docs/goldoil.md): venue, contracts and sides with the ratio direction (long the ratio is
 * long gold, short oil), each leg's quantity, then the fills' average prices and the ratio gold ÷ oil they make; across
 * venues the price difference of gold.
 */
function describeGoldOilJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  const title = `金油${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  if (summary.legs.length !== 2) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  const same = summary.preset === 'same-exchange';
  const gold = same ? (a.symbol === 'XAUUSDT' ? a : b) : null, oil = same ? (a.symbol === 'XAUUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${gold!.side === 'long' ? '做多金油比' : '做空金油比'}（${sideText(gold!.side)} XAUUSDT、${sideText(oil!.side)} ${oil!.symbol}）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const label = (leg: typeof a) => same ? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
  let numbers: string;
  if (status === 'accepted') {
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const legsText = [a, b].map(leg => `${label(leg)} ${clip(leg.plannedQuantity ?? leg.plannedBarrels, 24)} 可成交价 ${price(at(leg))}`).join('、');
    const value = same ? goldOilRatio(at(gold!), at(oil!)) : minus(at(a), at(b));
    numbers = `计划 ${legsText}${value === null ? '' : same ? `，金油比 ${value}` : `，价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  } else {
    const fills = [a, b].map(leg => `${label(leg)} ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const value = same ? goldOilRatio(gold!.averagePrice, oil!.averagePrice) : a.averagePrice && b.averagePrice ? minus(a.averagePrice, b.averagePrice) : null;
    numbers = `成交 ${fills}${value === null ? '' : same ? `；成交金油比 ${value}` : `；成交价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

const HYNIX_NAMES: Record<string, string> = { SKHYUSDT: 'ADR', SKHYNIXUSDT: '正股' };
/** (adr × 10 ÷ ordinary − 1) × 100, two decimals; null when either price is missing or not positive. */
const premium = (adr: string | null | undefined, ordinary: string | null | undefined): string | null => {
  const a = Number(adr), o = Number(ordinary);
  return adr && ordinary && a > 0 && o > 0 ? ((a * 10 / o - 1) * 100).toFixed(2) : null;
};
/**
 * One line per hynix job state (docs/hynix.md): venue, contracts and sides, each leg's quantity, then the fills' average
 * prices and the ADR premium over a tenth of the ordinary share; across venues the price difference of the one contract.
 */
function describeHynixJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  if (summary.preset === 'rebalance') return describeRebalanceJob(summary, jobId, status, reason);
  const title = `海力士${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  if (summary.legs.length !== 2) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const [a, b] = summary.legs as [JobSummary['legs'][0], JobSummary['legs'][0]];
  const sideText = (side: string) => side === 'long' ? '多' : '空';
  const action = summary.action === 'open' ? '开仓' : '平仓';
  const same = summary.preset === 'same-exchange';
  const adr = same ? (a.symbol === 'SKHYUSDT' ? a : b) : null, ordinary = same ? (a.symbol === 'SKHYUSDT' ? b : a) : null;
  const where = same
    ? `${VENUE_TEXT[a.venue] ?? a.venue} 同所 ${action} ${adr!.side === 'long' ? '做多溢价' : '做空溢价'}（${sideText(adr!.side)} SKHYUSDT、${sideText(ordinary!.side)} SKHYNIXUSDT）`
    : `${a.symbol} 跨所 ${action}（${VENUE_TEXT[a.venue] ?? a.venue} ${sideText(a.side)}、${VENUE_TEXT[b.venue] ?? b.venue} ${sideText(b.side)}）`;
  const label = (leg: typeof a) => same ? HYNIX_NAMES[leg.symbol] ?? leg.symbol : VENUE_TEXT[leg.venue] ?? leg.venue;
  let numbers: string;
  if (status === 'accepted') {
    const at = (leg: typeof a) => leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid;
    const legsText = [a, b].map(leg => `${label(leg)} ${clip(leg.plannedQuantity ?? leg.plannedBarrels, 24)} 可成交价 ${price(at(leg))}`).join('、');
    const value = same ? premium(at(adr!), at(ordinary!)) : minus(at(a), at(b));
    numbers = `计划 ${legsText}${value === null ? '' : same ? `，溢价 ${value}%` : `，价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  } else {
    const fills = [a, b].map(leg => `${label(leg)} ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`).join('、');
    const value = same ? premium(adr!.averagePrice, ordinary!.averagePrice) : a.averagePrice && b.averagePrice ? minus(a.averagePrice, b.averagePrice) : null;
    numbers = `成交 ${fills}${value === null ? '' : same ? `；成交溢价 ${value}%` : `；成交价差 ${label(a)}−${label(b)} ${value} USDT`}`;
  }
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/** A hynix rebalance (docs/hynix.md 7.3): one order on one contract, so venue, contract, which way, quantity and its fill. */
function describeRebalanceJob(summary: JobSummary, jobId: string, status: string, reason: string | null): string {
  const title = `海力士调平${(JOB_TITLES[status] ?? `原油任务${status}`).replace(/^原油/, '')}`;
  const tail = reason ? `：${clip(reason, 240)}` : '';
  const leg = summary.legs[0];
  if (!leg || summary.legs.length !== 1) return `【${title}】任务 ${short(jobId)}（详情读取失败）${tail}`;
  const reduce = (summary.rebalance?.method ?? (summary.action === 'close' ? 'reduce' : 'add')) === 'reduce';
  const where = `${VENUE_TEXT[leg.venue] ?? leg.venue} ${reduce ? '减仓调平' : '加仓调平'} ${HYNIX_NAMES[leg.symbol] ?? leg.symbol}（${leg.symbol}）${leg.side === 'long' ? '多头' : '空头'}`;
  const planned = clip(leg.plannedQuantity ?? leg.plannedBarrels, 24);
  const numbers = status === 'accepted'
    ? `计划 ${planned}，可成交价 ${price(leg.orderSide === 'buy' ? leg.previewQuote.ask : leg.previewQuote.bid)}`
    : `计划 ${planned}，成交 ${clip(leg.filledQuantity ?? leg.filledBarrels, 24)}${leg.averagePrice ? ` 均价 ${price(leg.averagePrice)}` : ''}`;
  return `【${title}】${where}，${numbers}（任务 ${short(jobId)}）${tail}`;
}

/** The alert category of each event type that makes a message; job events and a completed ADL choose theirs below. */
export const EVENT_CATEGORIES: Readonly<Record<string, AlertCategory>> = {
  'transfer-sent': 'transfer-fault', 'transfer-recovered': 'transfer-fault', 'transfer-settled': 'transfer-fault', 'transfer-settle-failed': 'transfer-fault', 'transfer-tick-failed': 'transfer-fault',
  'transfer-pair-config': 'transfer-audit', 'transfer-pair-switched': 'transfer-audit',
  'adl-incident-opened': 'adl-fault', 'adl-incident-blocked': 'adl-fault', 'adl-incident-halted': 'adl-fault', 'adl-batch-stuck': 'adl-fault', 'adl-batch-verified-unknown': 'adl-fault',
  'adl-pair-failed': 'adl-fault', 'adl-tick-failed': 'adl-fault', 'adl-push-dropped': 'adl-fault',
  'adl-incident-completed': 'adl-done', 'adl-incident-restarted': 'adl-done',
  'job-accepted': 'job-fault', 'job-finished': 'job-fault',
  'four-leg-unbalanced': 'job-fault', 'operation-mismatch': 'job-fault', 'strategy-identity-mismatch': 'job-fault', 'four-leg-deviation': 'job-fault', 'four-leg-halted': 'job-fault',
};
/** A job's confirmation and its ordinary ends go by product; anything else, or a job whose details cannot be read, is a fault. */
function jobCategory(summary: JobSummary | null, status: string): AlertCategory {
  if (!summary || !['accepted', 'completed', 'stopped'].includes(status)) return 'job-fault';
  if (summary.market === 'hynix') return summary.preset === 'rebalance' ? 'job-hynix-rebalance' : 'job-hynix';
  return summary.market === 'goldoil' ? 'job-goldoil' : summary.market === 'native' ? 'job-native' : 'job-oil';
}

/**
 * A message for the event, with a key that suppresses repeats of an ongoing problem (repeatKey), or one that lets a message
 * out only once ever (onceKey: one per job and state), or null for routine events. Each carries its alert category.
 */
export function describeEvent(row: EventRow, incidentPair: (id: string) => string | null, job?: (id: string) => JobSummary | null): { text: string; category: AlertCategory; repeatKey?: string; onceKey?: string } | null {
  const message = eventMessage(row, incidentPair, job);
  // An event type added without a category is treated as a service fault rather than left to a progress switch.
  return message && { ...message, category: message.category ?? EVENT_CATEGORIES[row.type] ?? 'service-fault' };
}
function eventMessage(row: EventRow, incidentPair: (id: string) => string | null, job?: (id: string) => JobSummary | null): { text: string; category?: AlertCategory; repeatKey?: string; onceKey?: string } | null {
  let detail: Record<string, unknown>;
  try { detail = JSON.parse(row.json) as Record<string, unknown>; } catch { detail = {}; }
  const pair = typeof detail.pair === 'string' ? detail.pair : typeof detail.incident === 'string' ? incidentPair(detail.incident) ?? '?' : '?';
  switch (row.type) {
    case 'transfer-sent':
      if (detail.state === 'unknown') return { text: `【划转结果未知】配对 ${pair} 划转 ${short(detail.transfer)} 结果未知，不会重发；原请求过期后核对两侧流水自动结算，期间该配对暂停划转` };
      if (detail.state === 'rejected') return { text: `【划转被拒】配对 ${pair} 划转 ${short(detail.transfer)} 被交易所拒绝`, repeatKey: `rejected:${pair}` };
      return null;
    case 'transfer-recovered':
      return detail.state === 'unknown' ? { text: `【划转结果未知】配对 ${pair} 划转 ${short(detail.transfer)} 在上次停止时正在发送，结果未知，不会重发；原请求过期后核对两侧流水自动结算` } : null;
    case 'transfer-settled':
      if (detail.basis === 'acknowledged' || typeof detail.basis !== 'string') return null;
      return { text: `【未知划转已结算】配对 ${pair} 划转 ${short(detail.transfer)}：${SETTLE_TEXT[detail.basis] ?? detail.basis}${detail.basis.includes('partial') || detail.basis.includes('ambiguous') || detail.basis.includes('unreadable') ? '，请人工核对两侧余额' : ''}` };
    case 'transfer-settle-failed':
      return { text: `【划转结算失败】配对 ${pair} 划转 ${short(detail.transfer)} 已连续 ${clip(detail.failures, 8)} 次无法结算：${clip(detail.reason)}`, repeatKey: `settle:${clip(detail.transfer, 64)}` };
    case 'transfer-tick-failed':
      return { text: `【划转循环出错】${clip(detail.reason)}`, repeatKey: `transfer-tick:${clip(detail.reason, 80)}` };
    case 'transfer-pair-config':
      return { text: `【划转参数已修改】配对 ${pair}：${configChanges(detail.before, detail.after)}` };
    case 'transfer-pair-switched':
      return { text: `【配对${detail.enabled ? '已启用' : '已停用'}】配对 ${pair}${detail.enabled ? '：本平台开始负责保证金平衡与 ADL 应急处理' : '：划转与新的 ADL 检测都已停止（未结束的 ADL 事件仍会处理完）；停用期间发生的 ADL 不会被处理'}` };
    case 'adl-incident-opened':
      return { text: `【ADL】配对 ${pair} 检测到两侧不一致：${Array.isArray(detail.symbols) ? detail.symbols.map(String).join('、') : '?'}，开始处理（事件 ${short(detail.incident)}）` };
    case 'adl-incident-blocked':
      return { text: `【ADL 受阻】配对 ${pair}：${clip(detail.reason)}`, repeatKey: `adl-blocked:${clip(detail.incident, 64)}` };
    case 'adl-incident-halted':
      return { text: `【ADL 已暂停，需人工处理】配对 ${pair}：${clip(detail.reason)}；处理后在页面重新开始` };
    case 'adl-incident-completed':
      return { text: `【ADL 已平衡】配对 ${pair} 事件 ${short(detail.incident)} ${residualNote(detail.residuals) || '两侧已一致'}${Number(detail.unknown) > 0 ? `；有 ${clip(detail.unknown, 8)} 笔减仓单结果未知，进入观察期` : ''}`, ...(Number(detail.unknown) > 0 ? { category: 'adl-fault' as const } : {}) };
    case 'adl-incident-restarted':
      return { text: `【ADL 重新开始】配对 ${pair} 事件 ${short(detail.incident)} 已由人工重新开始` };
    case 'adl-batch-stuck':
    case 'adl-batch-verified-unknown':
      return { text: `【ADL 减仓单结果未知】配对 ${pair} 批次 ${short(detail.batch)}，不会重发；按新现场继续核对`, repeatKey: `batch:${clip(detail.batch, 64)}` };
    case 'adl-pair-failed':
      return { text: `【ADL 读取失败】配对 ${pair}：${clip(detail.reason)}`, repeatKey: `adl-pair:${pair}:${clip(detail.reason, 80)}` };
    case 'job-accepted':
    case 'job-finished': {
      if (!job || typeof row.jobId !== 'string') return null;
      const status = row.type === 'job-accepted' ? 'accepted' : typeof detail.status === 'string' ? detail.status : '?';
      let summary: JobSummary | null;
      try { summary = job(row.jobId); } catch { summary = null; }
      return { text: describeJob(summary, row.jobId, status, row.type === 'job-finished' && typeof detail.reason === 'string' ? detail.reason : null), category: jobCategory(summary, status), onceKey: `job:${row.jobId}:${status}` };
    }
    case 'four-leg-unbalanced':
      // Written once both jobs of a four-leg group are over (docs/oil.md 11.3); one message per group.
      return { text: `【四腿成交不等】四腿组 ${short(detail.group)}（任务 ${short(row.jobId)} 与 ${short(detail.peer)}）：${Array.isArray(detail.details) ? detail.details.map(item => clip(item)).join('；') : '?'}${detail.attention ? '；有任务需人工处理，委托仍在核对，成交以结束时为准' : '（以两个任务结束时为准）'}；请到交易所核对两所敞口`, onceKey: `four-leg:${clip(detail.group, 64)}` };
    // Two-leg jobs that stopped short of a decision: nothing finishes them, so without these a person hears nothing.
    case 'operation-mismatch':
      return { text: `【委托待人工核对】任务 ${short(row.jobId)}：查无原委托，但当前持仓或挂单与已知成交不一致，委托保留为待核对；请在交易页核对持仓后处理`, onceKey: `operation-mismatch:${clip(detail.op, 64)}` };
    case 'strategy-identity-mismatch':
      return { text: `【追价策略身份不一致】任务 ${short(row.jobId)}：策略编号 ${clip(detail.strategyId, 40)} 的查询回报与本委托身份不一致，${detail.verified ? '不再对其发送停止，任务转人工处理' : '该委托按结果未知处理，需人工核对'}`, onceKey: `strategy-mismatch:${clip(detail.op, 64)}` };
    case 'four-leg-deviation':
      return { text: `【四腿首腿偏离计划】任务 ${short(row.jobId)}：${clip(detail.reason)}；另一交易所的任务随之暂停新首腿`, onceKey: `four-leg-deviation:${clip(row.jobId, 64)}` };
    case 'four-leg-halted':
      return { text: `【四腿另一任务已暂停】任务 ${short(row.jobId)}（因任务 ${short(detail.by)}：${clip(detail.reason)}）：不再发送新的首腿，撤销首腿挂单，已成交部分照常对冲`, onceKey: `four-leg-halted:${clip(row.jobId, 64)}` };
    case 'adl-tick-failed':
      return { text: `【ADL 循环出错】${clip(detail.reason)}`, repeatKey: `adl-tick:${clip(detail.reason, 80)}` };
    case 'adl-push-dropped':
      return { text: `【ADL 推送丢弃】${Number(detail.overflow) > 0 ? `用户推送积压，丢弃 ${clip(detail.overflow, 8)} 条` : ''}${Number(detail.overflow) > 0 && Number(detail.invalid) > 0 ? '；' : ''}${Number(detail.invalid) > 0 ? `${clip(detail.invalid, 8)} 条 ADL 成交推送格式无效` : ''}；改由历史扫描补齐`, repeatKey: 'push-dropped' };
    default:
      return null;
  }
}

/** Feishu custom robot signature: base64 HMAC-SHA256 keyed by "timestamp\nsecret" over an empty message. */
export const feishuSign = (timestampSeconds: number, secret: string): string => createHmac('sha256', `${timestampSeconds}\n${secret}`).update('').digest('base64');

/**
 * One signed post to a custom robot (10-second timeout, no retry here: the caller decides). Throws on an HTTP error or a
 * non-zero robot code, with both in the message.
 */
export async function sendFeishu(feishu: FeishuSecret, message: Record<string, unknown>, { fetchImpl = (url, init) => fetch(url, init), now = Date.now, opportunityReceipt = false, signal }: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number; opportunityReceipt?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const timestamp = Math.floor(now() / 1000);
  const body = { ...(feishu.secret ? { timestamp: String(timestamp), sign: feishuSign(timestamp, feishu.secret) } : {}), ...message };
  let response: Response;
  try {
    const reqSignal = signal ? anySignal([signal], SEND_TIMEOUT_MS) : AbortSignal.timeout(SEND_TIMEOUT_MS);
    response = await fetchImpl(feishu.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      ...(opportunityReceipt ? { redirect: 'error' } : {}), signal: reqSignal });
  } catch (error) {
    if (opportunityReceipt) throw Object.assign(new Error('飞书连接失败或超时'), { uncertain: true });
    throw new Error(redactDiagnostic(error instanceof Error ? error.message : String(error)));
  }
  let answer: { code?: unknown; StatusCode?: unknown; msg?: unknown } = {};
  try {
    answer = await readBoundedJson<typeof answer>(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseLimitError) throw error;
    /* judged by status below */
  }
  const code = answer?.code ?? answer?.StatusCode;
  if (opportunityReceipt) {
    if (!response.ok) throw Object.assign(new Error(`飞书返回 HTTP ${response.status}`), { uncertain: response.status >= 500 });
    if (!Number.isInteger(code)) throw Object.assign(new Error('飞书未返回可确认的业务状态码'), { uncertain: true });
    if (code !== 0) throw new Error(`飞书拒绝本次提醒（业务码 ${String(code)}）`);
    return;
  }
  if (response.ok && !Number.isInteger(code)) throw new Error('飞书未返回可确认的业务状态码');
  if (!response.ok || code !== 0) throw new Error(`飞书返回 HTTP ${response.status}${Number.isInteger(code) ? ` code ${code}` : ''}${typeof answer?.msg === 'string' ? ` ${redactDiagnostic(answer.msg).slice(0, 80)}` : ''}`);
}

export function createNotifier({ file, events, latestSeq, pairs, incidentPair, job, feishu, alertEnabled, now = Date.now, fetchImpl = (url, init) => fetch(url, init), log = line => process.stderr.write(`${line}\n`), chainArbNotificationExpiry }: NotifierOptions) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE;
    CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, text TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, sent_at INTEGER, last_error TEXT, repeat_key TEXT, guarded_due_at INTEGER, card_json TEXT);
    CREATE INDEX IF NOT EXISTS outbox_due ON outbox(sent_at, next_at);
    CREATE TABLE IF NOT EXISTS repeats (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS once (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS outbox_created ON outbox(created_at);
    CREATE INDEX IF NOT EXISTS repeats_at ON repeats(at);
    CREATE INDEX IF NOT EXISTS once_at ON once(at);`);
  // A fresh outbox starts at the current end of the log: history from before the notifier existed is not replayed.
  if (!db.prepare('SELECT 1 FROM cursor').get()) db.prepare('INSERT INTO cursor(id, seq) VALUES (1, ?)').run(latestSeq());
  const tx = <T>(operation: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  // Older outboxes retained only the rendered message. Those opportunities have no matching account proof.
  tx(() => {
    const existing = db.prepare("SELECT name FROM pragma_table_info('outbox')").all().map(row => row.name);
    if (!existing.includes('repeat_key')) db.exec('ALTER TABLE outbox ADD COLUMN repeat_key TEXT');
    if (!existing.includes('guarded_due_at')) db.exec('ALTER TABLE outbox ADD COLUMN guarded_due_at INTEGER');
    if (!existing.includes('card_json')) db.exec('ALTER TABLE outbox ADD COLUMN card_json TEXT');
    // Check on every open: a prior version may have run in between two starts of this one.
    db.exec(`DELETE FROM outbox WHERE sent_at IS NULL AND (repeat_key GLOB 'chain-arb:*' OR
      (repeat_key IS NULL AND text GLOB '【链上折价套利】*'))`);
    db.prepare("UPDATE outbox SET guarded_due_at = next_at, next_at = ? WHERE sent_at IS NULL AND repeat_key GLOB 'chain-arb-deposit:*' AND guarded_due_at IS NULL").run(GUARDED_LEGACY_DUE);
    db.exec('CREATE INDEX IF NOT EXISTS outbox_current_due ON outbox(COALESCE(guarded_due_at, next_at)) WHERE sent_at IS NULL');
  });
  const stmtCache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let prepared = stmtCache.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      if (stmtCache.size < 64) stmtCache.set(sql, prepared);
    }
    return prepared;
  };
  /** The queued message's id, or null without a robot (the text is only logged then). */
  const insert = (text: string, at: number, repeatKey: string | null = null, category?: AlertCategory, card: FeishuCard | null = null): number | null => {
    text = redactDiagnostic(text);
    // Switched off on the page: the line still reaches the log tab, nothing is queued.
    if (category && alertEnabled && !alertEnabled(category)) { log(`告警：${text}（「${alertCategoryName(category)}」的飞书通知已关闭，未发送）`); return null; }
    let cardJson: string | null = null;
    if (card) {
      const safeCard = redactCardValue(card, redactDiagnostic);
      if (isValidFeishuCard(safeCard, MAX_POST_BYTES)) {
        cardJson = JSON.stringify(safeCard);
      } else {
        log(`告警卡片结构无效或超过 ${MAX_POST_BYTES} 字节上限，已回落通用卡片格式`);
      }
    }
    // Logged once the row is in (a rolled-back insert would otherwise read as an alert that went out).
    const guarded = repeatKey !== null || text.startsWith('【链上折价套利】');
    const id = feishu ? Number(stmt('INSERT INTO outbox(created_at, text, next_at, repeat_key, guarded_due_at, card_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(at, text.slice(0, MAX_TEXT), guarded ? GUARDED_LEGACY_DUE : at, repeatKey, guarded ? at : null, cardJson).lastInsertRowid) : null;
    log(`告警：${text}`);
    return id;
  };
  /** False when the same ongoing problem was already posted within REPEAT_MS. */
  const fresh = (key: string, at: number): boolean => {
    const last = stmt('SELECT at FROM repeats WHERE key = ?').get(key) as { at: number } | undefined;
    if (last && at - last.at < REPEAT_MS) return false;
    stmt('INSERT INTO repeats(key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at').run(key, at);
    return true;
  };
  /** False when a message with this key was already queued (kept for the outbox retention period). */
  const first = (key: string, at: number): boolean => Number(stmt('INSERT OR IGNORE INTO once(key, at) VALUES (?, ?)').run(key, at).changes) > 0;
  /**
   * In memory, per switched-on pair out of order: since when it waits (restarted by a confirmed transfer), when the trouble
   * first began, when it was last reported, and the reason for a first report that could not be queued.
   */
  const stuck = new Map<string, { since: number; began: number; sentAt: number | null; missed: string | null }>();
  // Keep the observed recovery until handoff, even if the next reading is unknown or another incident starts.
  const recoveries = new Map<string, { text: string; additional: number }>();
  let progressSeq = latestSeq();

  function observeProgress(rows: readonly EventRow[], at: number): void {
    for (const row of rows) {
      if (row.seq <= progressSeq) continue;
      progressSeq = row.seq;
      if (row.type !== 'transfer-settled') continue;
      let detail: { pair?: unknown; state?: unknown } = {};
      try { detail = JSON.parse(row.json) as typeof detail; } catch { continue; }
      const entry = detail?.state === 'confirmed' && typeof detail.pair === 'string' ? stuck.get(detail.pair) : undefined;
      if (entry) entry.since = Math.max(entry.since, Math.min(at, row.at));
    }
  }

  function pollEvents(at: number): void {
    for (;;) {
      const after = (stmt('SELECT seq FROM cursor WHERE id = 1').get() as { seq: number }).seq;
      const rows = events(after, EVENTS_PER_POLL);
      if (!rows.length) break;
      observeProgress(rows, at);
      tx(() => {
        for (const row of rows) {
          const message = describeEvent(row, incidentPair, job);
          if (message && (!message.repeatKey || fresh(message.repeatKey, at)) && (!message.onceKey || first(message.onceKey, at))) insert(message.text, at, null, message.category);
        }
        stmt('UPDATE cursor SET seq = ? WHERE id = 1').run(rows.at(-1)!.seq);
      });
      if (rows.length < EVENTS_PER_POLL) break;
    }
  }

  function pollMargins(at: number, progressKnown: boolean): void {
    const seen = new Set<string>();
    for (const pair of pairs()) {
      if (!pair.enabled) continue;
      seen.add(pair.id);
      const problem = marginProblem(pair);
      const entry = stuck.get(pair.id);
      // Each post counts once its row is queued: a failed insert leaves the entry as it was for the next poll, and the
      // other pairs are still checked this round.
      const queued = (text: string): boolean => {
        try { tx(() => insert(text, at, null, 'margin')); return true; }
        catch (error) { log(`保证金平衡告警未能入队，下一轮重试：${error instanceof Error ? redactDiagnostic(error.message).slice(0, 160) : redactDiagnostic(String(error))}`); return false; }
      };
      const pending = recoveries.get(pair.id);
      if (pending && queued(pending.additional ? `${pending.text}。等待入队期间另有 ${pending.additional} 次异常已恢复` : pending.text)) recoveries.delete(pair.id);
      if (problem === 'unknown') continue;
      if (!problem) {
        if (entry && (entry.sentAt !== null || entry.missed !== null)) {
          const text = entry.sentAt !== null
            ? `【保证金平衡恢复】配对 ${pair.id}，异常共约 ${lasted(at - entry.began)}：${balanceLine(pair)}`
            : `【保证金平衡异常（已恢复）】配对 ${pair.id}，此前${entry.missed}。首报未能入队，现已恢复：${balanceLine(pair)}`;
          const previous = recoveries.get(pair.id);
          if (previous) previous.additional++;
          else if (!queued(text)) recoveries.set(pair.id, { text, additional: 0 });
        }
        stuck.delete(pair.id);
        continue;
      }
      if (!entry) { stuck.set(pair.id, { since: at, began: at, sentAt: null, missed: null }); continue; }
      if (!progressKnown || at - entry.since < FAULT_AFTER_MS) continue;
      if (entry.sentAt === null) {
        if (!recoveries.has(pair.id) && queued(`【保证金平衡异常】配对 ${pair.id} 已持续 ${lasted(at - entry.began)}：${clip(problem)}。${balanceLine(pair)}。持续 ${FAULT_AFTER_MS / 1000} 秒告警，未恢复每 ${FAULT_REPEAT_MS / 1000} 秒重复提醒，恢复后通知一次`)) {
          entry.sentAt = at;
          entry.missed = null;
        } else {
          entry.missed ??= clip(problem);
        }
      } else if (at - entry.sentAt >= FAULT_REPEAT_MS) {
        if (queued(`【保证金平衡仍异常】配对 ${pair.id} 已持续 ${lasted(at - entry.began)}：${clip(problem)}。${balanceLine(pair)}`)) entry.sentAt = at;
      }
    }
    for (const id of [...stuck.keys()]) if (!seen.has(id)) stuck.delete(id);
    for (const id of recoveries.keys()) if (!seen.has(id)) recoveries.delete(id);
  }

  function catchUpProgress(at: number): boolean {
    // The outbox cursor may be stuck several pages behind a confirmed transfer. The normal path shares its reads.
    const end = latestSeq();
    if (!stuck.size) progressSeq = end;
    while (progressSeq < end) {
      const rows = events(progressSeq, EVENTS_PER_POLL);
      if (!rows.length) return false;
      observeProgress(rows, at);
    }
    return true;
  }

  function poll(): void {
    const at = now();
    try { pollEvents(at); }
    catch (error) {
      let progressKnown = false;
      try { progressKnown = catchUpProgress(at); } catch { /* report the event error after observing balances */ }
      pollMargins(at, progressKnown);
      throw error;
    }
    pollMargins(at, true);
  }

  /**
   * Queues a message that does not come from the event log (start, stop, lost lease, market alerts); its outbox id, null
   * without a robot or when its category is switched off. Messages with a setting of their own name no category.
   */
  function notify(text: string, category?: AlertCategory): number | null { return tx(() => insert(text, now(), null, category)); }
  /** Queues a pre-built Feishu Card 2.0 alert while keeping a concise human-readable `text` for logs, status page and rollback. */
  function notifyCard(text: string, card: FeishuCard, category?: AlertCategory): number | null { return tx(() => insert(text, now(), null, category, card)); }
  function notifyRepeating(key: string, text: string): void {
    const guarded = key.startsWith('chain-arb-deposit:') || key.startsWith('chain-arb:');
    tx(() => { const at = now(); if (fresh(key, at)) insert(text, at, guarded ? key : null); });
  }
  /** Like notify, once per key while the key is kept (the outbox retention period); false when already sent, true when queued (or only logged without a robot). */
  function notifyOnce(key: string, text: string, category?: AlertCategory): boolean { return tx(() => { const at = now(); if (!first(key, at)) return false; insert(text, at, null, category); return true; }); }

  async function postCard(card: FeishuCard): Promise<void> {
    if (!feishu) return;
    await sendFeishu(feishu, { msg_type: 'interactive', card }, { fetchImpl, now });
  }

  let sending = false, pruneAt = 0;
  const expireOutbox = db.prepare('DELETE FROM outbox WHERE created_at < ?');
  const expireRepeats = db.prepare('DELETE FROM repeats WHERE at < ?');
  const expireOnce = db.prepare('DELETE FROM once WHERE at < ?');
  /** Sends what is due, oldest first, as Feishu Card 2.0 messages (custom cards sent solo, plain rows grouped per post). */
  async function flush(): Promise<void> {
    if (sending) return;
    sending = true;
    try {
      const at = now();
      // Kept to the retention also without a robot (an outbox left after its robot was removed). Once an hour, and on the
      // first flush after a start: the retention is seven days, and each DELETE scans its table. A clock set back by
      // more than the interval prunes at once instead of waiting for the old time to come round again.
      if (at >= pruneAt || at < pruneAt - PRUNE_EVERY_MS) {
        const cutoff = at - RETENTION_MS;
        expireOutbox.run(cutoff);
        expireRepeats.run(cutoff);
        expireOnce.run(cutoff);
        pruneAt = at + PRUNE_EVERY_MS;
      }
      if (!feishu) return;
      const due = stmt('SELECT id, text, attempts, repeat_key AS key, created_at AS created, card_json AS cardJson FROM outbox WHERE sent_at IS NULL AND COALESCE(guarded_due_at, next_at) <= ? ORDER BY id LIMIT ?').all(at, LINES_PER_POST) as { id: number; text: string; attempts: number; key: string | null; created: number; cardJson: string | null }[];
      if (!due.length) return;
      // Old versions can still have produced rows after a downgrade. Keyless chain-arb alerts and legacy keys never post.
      const candidates = due.map(row => {
        let deadline = 0;
        if (row.key === null && !row.text.startsWith('【链上折价套利】')) deadline = Infinity;
        else {
          try {
            const expires = row.key?.startsWith('chain-arb-deposit:') && chainArbNotificationExpiry?.(row.key, row.text);
            deadline = typeof expires === 'number' && Number.isSafeInteger(expires) ? expires : 0;
          } catch { deadline = 0; }
        }
        return { row, deadline };
      });
      // A later account check or earlier batch post may have used the last milliseconds of an earlier quote.
      for (let offset = 0; offset < candidates.length;) {
        const batchNow = now();
        while (offset < candidates.length && candidates[offset]!.deadline <= batchNow) offset++;
        if (offset >= candidates.length) break;
        const batch: typeof due = [];
        let card: FeishuCard;
        const first = candidates[offset]!;
        if (first.row.cardJson !== null) {
          batch.push(first.row);
          offset++;
          let parsedCard: FeishuCard | null = null;
          try {
            const raw = JSON.parse(first.row.cardJson) as unknown;
            const safe = redactCardValue(raw, redactDiagnostic);
            if (isValidFeishuCard(safe, MAX_POST_BYTES)) parsedCard = safe;
          } catch { /* fall back to generic card from row.text */ }
          if (parsedCard) {
            card = parsedCard;
          } else {
            log(`告警卡片 #${first.row.id} 载荷损坏或超限，已回落通用卡片格式发送`);
            card = buildTextAlertsCard(
              [{ text: first.row.text, createdAt: first.row.created }],
              batchNow,
              { redact: redactDiagnostic, maxBytes: MAX_POST_BYTES, clampSingle: true },
            );
          }
        } else {
          const textItems: { text: string; createdAt: number }[] = [];
          let builtCard: FeishuCard | null = null;
          while (offset < candidates.length) {
            const item = candidates[offset]!;
            if (item.deadline <= batchNow) { offset++; continue; }
            if (item.row.cardJson !== null) break;
            const nextItems = [...textItems, { text: item.row.text, createdAt: item.row.created }];
            const candidateCard = buildTextAlertsCard(nextItems, batchNow, {
              redact: redactDiagnostic,
              maxBytes: MAX_POST_BYTES,
              clampSingle: nextItems.length === 1,
            });
            if (batch.length > 0 && utf8ByteLength(JSON.stringify(candidateCard)) > MAX_POST_BYTES) break;
            batch.push(item.row);
            textItems.push({ text: item.row.text, createdAt: item.row.created });
            builtCard = candidateCard;
            offset++;
          }
          card = builtCard!;
        }
        try {
          await postCard(card);
          tx(() => { for (const row of batch) stmt('UPDATE outbox SET sent_at = ?, last_error = NULL WHERE id = ?').run(now(), row.id); });
        } catch (error) {
          const reason = error instanceof Error ? redactDiagnostic(error.message).slice(0, 200) : '未知错误';
          log(`飞书发送失败：${reason}`);
          tx(() => {
            for (const row of batch) {
              const dueColumn = row.key === null ? 'next_at' : 'guarded_due_at';
              stmt(`UPDATE outbox SET attempts = attempts + 1, ${dueColumn} = ?, last_error = ? WHERE id = ?`)
                .run(now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** row.attempts), reason, row.id);
            }
          });
          break;
        }
      }
      const finalNow = now();
      if (candidates.some(item => item.deadline <= finalNow)) {
        tx(() => { for (const { row, deadline } of candidates) {
          if (deadline > finalNow) continue;
          const removed = stmt('DELETE FROM outbox WHERE id = ? AND sent_at IS NULL').run(row.id);
          if (removed.changes > 0 && row.key) stmt('DELETE FROM repeats WHERE key = ? AND at = ?').run(row.key, row.created);
        } });
      }
    } finally { sending = false; }
  }

  return {
    poll, notify, notifyCard, notifyOnce, notifyRepeating, flush,
    pending: (): number => (stmt('SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL').get() as { n: number }).n,
    /** For the status page: the outbox's counts, its last delivery and failure, and its newest messages. */
    status() {
      const counts = stmt('SELECT COUNT(*) AS pending, COALESCE(SUM(attempts > 0), 0) AS retrying FROM outbox WHERE sent_at IS NULL').get() as { pending: number; retrying: number };
      const sent = stmt('SELECT MAX(sent_at) AS at FROM outbox').get() as { at: number | null };
      const failed = stmt('SELECT last_error AS error, COALESCE(guarded_due_at, next_at) AS nextAt FROM outbox WHERE sent_at IS NULL AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1').get() as { error: string; nextAt: number } | undefined;
      const recent = (stmt(`SELECT id, created_at AS createdAt, text, attempts, COALESCE(guarded_due_at, next_at) AS nextAt, sent_at AS sentAt, last_error AS lastError FROM outbox ORDER BY id DESC LIMIT ${STATUS_RECENT}`).all() as unknown as
        { id: number; createdAt: number; text: string; attempts: number; nextAt: number; sentAt: number | null; lastError: string | null }[]);
      return { configured: feishu !== null, pending: counts.pending, retrying: counts.retrying, lastSentAt: sent.at, lastError: failed ? redactDiagnostic(failed.error) : null, nextRetryAt: failed?.nextAt ?? null, retentionMs: RETENTION_MS, recent: recent.map(row => ({ ...row, text: redactDiagnostic(row.text), lastError: row.lastError && redactDiagnostic(row.lastError) })) };
    },
    /** Delivery of queued messages by id (market alert history); an id missing from the result has left the outbox (retention). */
    delivery(ids: readonly number[]): Map<number, { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number }> {
      const result = new Map<number, { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number }>();
      const read = stmt('SELECT sent_at AS sentAt, attempts, last_error AS lastError, COALESCE(guarded_due_at, next_at) AS nextAt FROM outbox WHERE id = ?');
      for (const id of ids) {
        const row = read.get(id) as { sentAt: number | null; attempts: number; lastError: string | null; nextAt: number } | undefined;
        if (row) result.set(id, { sentAt: row.sentAt, attempts: row.attempts, lastError: row.lastError && redactDiagnostic(row.lastError), nextAt: row.nextAt });
      }
      return result;
    },
    close: (): void => { stmtCache.clear(); db.close(); },
  };
}
export type Notifier = ReturnType<typeof createNotifier>;
