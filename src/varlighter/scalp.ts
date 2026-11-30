// Entropy 单边剥头皮回测（docs/dexspread.md 第 35 节）：领先腿逐笔触发、Entropy 腿吃单，平仓等反向触发或到最长持有。
// 纯函数：两条腿的逐笔数组进、成交与汇总出；读库在 scalp-worker.ts。
import { ParamsError } from './strategy.ts';
import { upgradeKey } from './model.ts';

export type ScalpExit = 'hold' | 'reverse' | 'mirror' | 'flip';
export const SCALP_EXITS: readonly ScalpExit[] = ['hold', 'reverse', 'mirror', 'flip'];
export interface ScalpParams {
  /** 开仓：领先腿 windowMs 内中间价走了不少于这么多基点。 */ triggerBps: number;
  /** 平仓：领先腿反向走了不少于这么多基点（hold 不用）。 */ exitBps: number;
  windowMs: number;
  /** 发单到撮合的毫秒数：开仓、反手与平仓都按这个延迟后的一档成交。 */ latencyMs: number;
  /** IOC 限价比信号时的对价再让多少基点（开仓与反手）。 */ limitBps: number;
  /** Entropy 同窗口已朝同方向走了「阈值 × 这个比例」以上就算已经跟上，不开（mirror、flip 平仓同理）。 */ followShare: number;
  exit: ScalpExit;
  maxHoldSec: number;
  notionalUsd: number;
  /** 每边手续费（基点）。 */ feeBps: number;
}
export const SCALP_DEFAULTS: Omit<ScalpParams, 'feeBps' | 'exitBps'> = { triggerBps: 8, windowMs: 1000, latencyMs: 700, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 1000 };
export const SCALP_HOURS_MAX = 72;
/** 回放结束时最后一行距今超过这么久就当不知道价（录制每 60 秒至少一条关键帧，第 30.2 节）。 */
export const SCALP_STALE_MS = 65_000;
export const SCALP_TRADES_SHOWN = 200;
/** 两条腿合计读入的逐笔行数上限：每行 24 字节，约 240 MB；工作线程与实盘同一个 DEX 进程，超过就拒绝、请缩短小时数。 */
export const SCALP_ROWS_MAX = 10_000_000;

const RANGES: Record<Exclude<keyof ScalpParams, 'exit'>, [min: number, max: number, label: string]> = {
  triggerBps: [0.5, 200, '开仓阈值（基点）'], exitBps: [0.5, 200, '平仓阈值（基点）'], windowMs: [100, 10_000, '判断窗口（毫秒）'], latencyMs: [0, 5000, '下单延迟（毫秒）'],
  limitBps: [0, 100, '限价余量（基点）'], followShare: [0, 1, '已跟上比例'], maxHoldSec: [1, 86_400, '最长持有（秒）'], notionalUsd: [1, 1_000_000, '每笔名义金额（美元）'], feeBps: [0, 50, '每边手续费（基点）'],
};

export interface ScalpRequest { symbol: string; hours: number; params: ScalpParams }
/** 页面请求 { mode: 'scalp', symbol, hours, params? }；params 缺的字段用默认值，feeBps 缺省用 defaultFeeBps（Entropy 腿的吃单费率，未知时必须给）。 */
export function scalpRequest(body: unknown, defaultFeeBps: (symbol: string) => number | null): ScalpRequest {
  const fail = (message: string): never => { throw new ParamsError(message); };
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return fail('回测请求格式无效');
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).find(key => !['mode', 'symbol', 'hours', 'params'].includes(key));
  if (unknown) fail(`回测请求包含未知字段 ${unknown.slice(0, 40)}`);
  const symbol = typeof raw.symbol === 'string' ? upgradeKey(raw.symbol) : null;
  if (!symbol) return fail('配对键无效（应为「场所:代码|场所:代码」，如 lighter:SNDK|entropy:SNDK）');
  const hours = raw.hours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > SCALP_HOURS_MAX) fail(`剥头皮回测时长须为 1 到 ${SCALP_HOURS_MAX} 小时的整数`);
  if (raw.params !== undefined && (raw.params === null || typeof raw.params !== 'object' || Array.isArray(raw.params))) fail('回测参数须为对象');
  const given = (raw.params ?? {}) as Record<string, unknown>;
  const extra = Object.keys(given).find(key => !(key in RANGES) && key !== 'exit');
  if (extra) fail(`回测参数包含未知字段 ${extra.slice(0, 40)}`);
  const exit = given.exit === undefined ? SCALP_DEFAULTS.exit : given.exit;
  if (!SCALP_EXITS.includes(exit as ScalpExit)) fail('平仓方式须为 hold、reverse、mirror 或 flip');
  const pick = (key: Exclude<keyof ScalpParams, 'exit'>, fallback: number | null): number => {
    const [min, max, label] = RANGES[key], value = given[key] === undefined ? fallback : given[key];
    if (value === null) return fail(`${label}未知，请填写`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${label}须在 ${min} 到 ${max} 之间`);
    return value as number;
  };
  const triggerBps = pick('triggerBps', SCALP_DEFAULTS.triggerBps);
  const params: ScalpParams = {
    triggerBps, exitBps: pick('exitBps', triggerBps), windowMs: pick('windowMs', SCALP_DEFAULTS.windowMs), latencyMs: pick('latencyMs', SCALP_DEFAULTS.latencyMs),
    limitBps: pick('limitBps', SCALP_DEFAULTS.limitBps), followShare: pick('followShare', SCALP_DEFAULTS.followShare), exit: exit as ScalpExit,
    maxHoldSec: pick('maxHoldSec', SCALP_DEFAULTS.maxHoldSec), notionalUsd: pick('notionalUsd', SCALP_DEFAULTS.notionalUsd), feeBps: pick('feeBps', defaultFeeBps(symbol)),
  };
  return { symbol, hours: hours as number, params };
}

/** 一条腿的逐笔：t 为本机接收毫秒（升序），买卖价 NaN 为断点。 */
export interface ScalpLeg { t: Float64Array; bid: Float64Array; ask: Float64Array; n: number }

export type ScalpHow = 'reverse' | 'flip' | 'timeout' | 'end';
export interface ScalpTrade { openedAt: number; closedAt: number; side: 'long' | 'short'; entry: number; exit: number; netBps: number; netUsd: number; how: ScalpHow }
export interface ScalpSummary {
  sent: number; filled: number; flipSent: number; flipFilled: number;
  trades: number; wins: number; winRate: number | null; avgNetBps: number | null; /** 每笔均值的标准误。 */ stdErrBps: number | null;
  medianHoldMs: number | null; netUsd: number; maxDrawdownUsd: number;
  byHow: Record<ScalpHow, { trades: number; netUsd: number }>;
  halves: [{ trades: number; netUsd: number }, { trades: number; netUsd: number }];
  /** 去掉最好 5 笔后的净盈亏。 */ withoutTop5Usd: number; bestBps: number | null; worstBps: number | null;
  /** 领先腿有逐笔、但因任一腿价格不知道而没判断的次数。 */ unknown: number;
  /** 期末持仓没找到可用一档、没能平掉。 */ unclosed: boolean;
}
export interface ScalpResult {
  symbol: string; from: number; to: number; params: ScalpParams;
  lead: { leg: string; rows: number; firstAt: number | null; lastAt: number | null };
  entropy: { leg: string; rows: number; firstAt: number | null; lastAt: number | null };
  trades: ScalpTrade[]; equity: { t: number; net: number }[]; summary: ScalpSummary;
}

function indexAt(leg: ScalpLeg, at: number): number {
  let lo = 0, hi = leg.n - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (leg.t[mid]! <= at) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  return found;
}
/** at 时刻的一档；不知道（还没有行、断点、断点之前的那段、最后一行太旧）为 null。 */
export function scalpTop(leg: ScalpLeg, at: number): { bid: number; ask: number; mid: number } | null {
  const i = indexAt(leg, at);
  if (i < 0) return null;
  const bid = leg.bid[i]!, ask = leg.ask[i]!;
  if (Number.isNaN(bid) || Number.isNaN(ask)) return null;
  if (i + 1 < leg.n ? Number.isNaN(leg.bid[i + 1]!) : at - leg.t[i]! > SCALP_STALE_MS) return null;
  return { bid, ask, mid: (bid + ask) / 2 };
}

export function runScalp(symbol: string, legs: { lead: string; entropy: string }, lead: ScalpLeg, ent: ScalpLeg, from: number, to: number, p: ScalpParams): ScalpResult {
  const trades: ScalpTrade[] = [];
  let sent = 0, filled = 0, flipSent = 0, flipFilled = 0, unknown = 0, unclosed = false;
  let pos: { dir: number; px: number; at: number } | null = null, busyUntil = -Infinity;
  const hold = p.maxHoldSec * 1000, usd = (bps: number) => bps * p.notionalUsd / 10_000;
  const record = (closedAt: number, out: number, how: ScalpHow) => {
    const position = pos!, netBps = position.dir * (out - position.px) / position.px * 10_000 - 2 * p.feeBps;
    trades.push({ openedAt: position.at, closedAt, side: position.dir > 0 ? 'long' : 'short', entry: position.px, exit: out, netBps, netUsd: usd(netBps), how });
  };
  /** 吃单平仓：latencyMs 后按对价成交，不设限价；那一刻不知道价就不平，下一行再试。 */
  const close = (t: number, how: ScalpHow): boolean => {
    const fill = scalpTop(ent, t + p.latencyMs);
    if (!fill || !pos) return false;
    record(t + p.latencyMs, pos.dir > 0 ? fill.bid : fill.ask, how);
    pos = null; busyUntil = t + p.latencyMs;
    return true;
  };
  /** IOC：限价 = 信号时对价 ± limitBps，latencyMs 后对价不越过限价按那一刻的对价成交；返回成交价或 null。 */
  const ioc = (t: number, dir: number, signal: { bid: number; ask: number }): number | null => {
    busyUntil = t + p.latencyMs;
    const fill = scalpTop(ent, t + p.latencyMs);
    if (!fill) return null;
    const limit = dir > 0 ? signal.ask * (1 + p.limitBps / 10_000) : signal.bid * (1 - p.limitBps / 10_000);
    const px = dir > 0 ? fill.ask : fill.bid;
    return (dir > 0 ? px > limit : px < limit) ? null : px;
  };
  const start = indexAt(lead, from) + 1;
  for (let i = Math.max(0, start); i < lead.n; i++) {
    const t = lead.t[i]!;
    if (t > to) break;
    if (t < busyUntil) continue;
    if (t > to - p.latencyMs) continue; // 撮合会落在回放区间之外（to 之后没有数据）：不再开、平或反手，持仓留到期末平
    if (pos && t - pos.at >= hold) { close(t, 'timeout'); continue; }
    const a1 = scalpTop(lead, t), a0 = scalpTop(lead, t - p.windowMs), e1 = scalpTop(ent, t), e0 = scalpTop(ent, t - p.windowMs);
    if (!a1 || !a0 || !e1 || !e0) { unknown++; continue; }
    const move = (a1.mid - a0.mid) / a0.mid * 10_000, dir = Math.sign(move);
    if (dir === 0) continue;
    const followed = (e1.mid - e0.mid) / e0.mid * 10_000 * dir;
    if (pos) {
      if (p.exit === 'hold' || dir !== -pos.dir || Math.abs(move) < p.exitBps) continue;
      const mirror = followed < p.exitBps * p.followShare;
      if (p.exit === 'reverse' || (p.exit === 'mirror' && mirror)) { close(t, 'reverse'); continue; }
      if (p.exit !== 'flip' || !mirror) continue;
      flipSent++;
      const px = ioc(t, dir, e1);
      if (px === null) continue;
      flipFilled++;
      record(t + p.latencyMs, px, 'flip');
      pos = { dir, px, at: t + p.latencyMs };
      continue;
    }
    if (Math.abs(move) < p.triggerBps || followed >= p.triggerBps * p.followShare) continue;
    sent++;
    const px = ioc(t, dir, e1);
    if (px === null) continue;
    filled++;
    pos = { dir, px, at: t + p.latencyMs };
  }
  const open = pos as { dir: number; px: number; at: number } | null;
  if (open) {
    // 回放结束：按 to 时刻的一档平掉（「期末」），取价规则同 scalpTop；不知道价就记为没能平掉。
    const fill = scalpTop(ent, to);
    if (fill) record(Math.max(to, open.at), open.dir > 0 ? fill.bid : fill.ask, 'end');
    else unclosed = true;
  }
  const equity: { t: number; net: number }[] = [];
  let cumulative = 0, peak = 0, maxDrawdown = 0;
  for (const trade of trades) { cumulative += trade.netUsd; peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative); equity.push({ t: trade.closedAt, net: cumulative }); }
  const count = trades.length, sumBps = trades.reduce((sum, trade) => sum + trade.netBps, 0), mean = count ? sumBps / count : null;
  const variance = count > 1 && mean !== null ? trades.reduce((sum, trade) => sum + (trade.netBps - mean) ** 2, 0) / (count - 1) : null;
  const holds = trades.map(trade => trade.closedAt - trade.openedAt).sort((a, b) => a - b);
  const byNet = trades.map(trade => trade.netUsd).sort((a, b) => b - a);
  const byHow = { reverse: { trades: 0, netUsd: 0 }, flip: { trades: 0, netUsd: 0 }, timeout: { trades: 0, netUsd: 0 }, end: { trades: 0, netUsd: 0 } };
  for (const trade of trades) { byHow[trade.how].trades++; byHow[trade.how].netUsd += trade.netUsd; }
  const middle = from + (to - from) / 2, halves: ScalpSummary['halves'] = [{ trades: 0, netUsd: 0 }, { trades: 0, netUsd: 0 }];
  for (const trade of trades) { const half = halves[trade.closedAt < middle ? 0 : 1]; half.trades++; half.netUsd += trade.netUsd; }
  const wins = trades.filter(trade => trade.netBps > 0).length, netUsd = trades.reduce((sum, trade) => sum + trade.netUsd, 0);
  const bps = trades.map(trade => trade.netBps);
  const range = (leg: ScalpLeg) => ({ rows: leg.n, firstAt: leg.n ? leg.t[0]! : null, lastAt: leg.n ? leg.t[leg.n - 1]! : null });
  return {
    symbol, from, to, params: p, lead: { leg: legs.lead, ...range(lead) }, entropy: { leg: legs.entropy, ...range(ent) }, trades, equity,
    summary: {
      sent, filled, flipSent, flipFilled, trades: count, wins, winRate: count ? wins / count : null, avgNetBps: mean,
      stdErrBps: variance === null ? null : Math.sqrt(variance / count), medianHoldMs: holds.length ? holds[holds.length >> 1]! : null,
      netUsd, maxDrawdownUsd: maxDrawdown, byHow, halves, withoutTop5Usd: netUsd - byNet.slice(0, 5).reduce((sum, value) => sum + value, 0),
      bestBps: count ? bps.reduce((a, b) => Math.max(a, b)) : null, worstBps: count ? bps.reduce((a, b) => Math.min(a, b)) : null, unknown, unclosed,
    },
  };
}
