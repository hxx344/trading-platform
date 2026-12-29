import type { Market, Quote } from '../../../src/crossex/market.ts';
import { isLegacyKoruPair } from '../../../src/crossex/pair.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import { BINANCE_PEPE } from '../../../src/live/pepe-units.ts';
import { settlementSchedule, settlementSlot } from '../../../src/vendor/funding-schedule.ts';
import { fundingFreshUntil, type PerpetualFundingLeg } from '../../../src/vendor/perpetual-funding-history.ts';
import { analyzeFundingStability, type FundingStabilityReport } from '../../../src/vendor/perpetual-funding-stability.ts';
import { isFundingHistoryReport } from '../monitor-perpetual/perpetual-funding-history-feed.ts';
import { spreadPair } from './spread-series.ts';

// CrossEx 的代码用结算币。监控指纹里的原生报价币和 Lighter 市场号须另核。
function identity(q: Quote, leg: PairConfig['legA'], key: string, coin: string, legacy: boolean, now: number) {
  if (q.venue !== leg.venue || (q.symbol !== leg.symbol && !(legacy && !q.symbol)) ||
      (q.quoteCoin && q.quoteCoin !== coin)) return null;
  const native = key.slice(key.indexOf(':') + 1);
  const spec = q.bookSpec;
  if (['LIGHTER', 'HYPERLIQUID', 'ASTER', 'DERIBIT', 'KRAKEN'].includes(leg.venue) &&
      (!spec?.native || !Number.isSafeInteger(spec.at) || spec.at > now + 1000 || now - spec.at >= 30_000)) return null;
  const marketId = leg.venue === 'LIGHTER' ? Number(spec?.native?.split(':')[1]) : null;
  if (marketId !== null && (!Number.isSafeInteger(marketId) || marketId < 0)) return null;
  if (spec?.native && spec.native !== (marketId === null ? native : native + ':' + marketId)) return null;
  const quote = leg.venue === 'HYPERLIQUID' && !['HYPE', 'PURR'].includes(native) ? 'USDT' : coin;
  return { key, quote, marketId, collateral: leg.venue === 'KRAKEN' ? 'MULTI' : coin,
    multiplier: key === 'binance:' + BINANCE_PEPE ? 1000 : 1 };
}

export function carryRequest(pair: PairConfig, market: Market, now: number) {
  if (pair.legA.venue === pair.legB.venue || pair.navQtyRatio || pair.indexQtyRatio) return null;
  const selected = spreadPair(pair);
  if (!selected?.history) return null;
  const { history, reverse, a } = selected;
  const legacy = isLegacyKoruPair(pair);
  const long = identity(reverse ? market.short : market.gate, reverse ? pair.legB : pair.legA, history.longKey, a.quote, legacy, now);
  const short = identity(reverse ? market.gate : market.short, reverse ? pair.legA : pair.legB, history.shortKey, a.quote, legacy, now);
  return long && short ? { history, long, short } : null;
}

export type CarryRequest = NonNullable<ReturnType<typeof carryRequest>>;

function matches(leg: PerpetualFundingLeg, expected: CarryRequest['long'], base: string) {
  try {
    const id = JSON.parse(leg.identity);
    return Array.isArray(id) && id.length === 8 && id[0] === leg.exchange && id[1] === leg.symbol &&
      id[2] === base && id[3] === expected.quote && id[4] === expected.marketId && id[5] === expected.multiplier &&
      (id[6] === null || id[6] === (base.startsWith('EQUITY:') ? '每股' : '每枚')) &&
      (id[7] === null || id[7] === expected.collateral);
  } catch { return false; }
}

// 不把共同截止后的结算挪进来。同一腿同秒发布多次只收一次，费率不一致则拒绝。
function settled(leg: PerpetualFundingLeg, end: number) {
  const records: PerpetualFundingLeg['records'] = [];
  for (const row of [...leg.records].sort((a, b) => a.time - b.time)) {
    if (row.time > end) break;
    const last = records.at(-1);
    if (last && Math.floor(row.time / 1000) === Math.floor(last.time / 1000)) {
      if (row.rate !== last.rate) return null;
    } else records.push(row);
  }
  const schedule = leg.schedule ?? settlementSchedule(records);
  const latest = records.at(-1)?.time;
  // 公共缺口检测覆盖两次实结之间。尾端另核各自最近应结的一期，不能把漏收当作零。
  if (!schedule || !latest || latest < settlementSlot(end, schedule)) return null;
  return { ...leg, records, schedule };
}

export type CarryPoint = { time: number; netPercent?: number };

// 这两所固定按 UTC 整点结算。通用算法允许变频，连续漏掉奇数小时可能被解释成改为两小时一期。
// 同一小时多条也不能填补别的小时。保留原始毫秒归属，只检验本窗口中每个应结槽位。
function hourlyCoverage(leg: PerpetualFundingLeg) {
  if (leg.exchange !== 'hyperliquid' && leg.exchange !== 'lighter') return () => true;
  const hour = 3_600_000;
  const slots = new Map<number, number>();
  for (const { time } of leg.records) {
    const index = Math.floor(time / hour);
    slots.set(index, slots.has(index) ? Infinity : time);
  }
  return (to: number, count: number) => {
    if (count !== 24) return false;
    const last = Math.floor(to / hour);
    for (let i = 0; i < 24; i++) {
      if ((slots.get(last - i) ?? Infinity) > to) return false;
    }
    return true;
  };
}

function curve(report: Pick<FundingStabilityReport, 'daily' | 'cumulative'>): CarryPoint[] {
  if (report.cumulative.length) {
    // 两腿同秒结算有毫秒抖动。汇总仍按原始时刻，图上只在较晚一笔落点，避免虚假尖峰。
    return report.cumulative.filter((p, i, rows) => !i || i === rows.length - 1 ||
      Math.floor(p.time / 1000) !== Math.floor(rows[i + 1].time / 1000));
  }
  // 不完整窗口仅画完整日的分段累计。缺日放置空点，下一段从零重新起算。
  const rows: CarryPoint[] = [];
  let sum = 0;
  for (const day of report.daily) {
    if (day.netPercent === null) {
      rows.push({ time: (day.from + day.to) / 2 });
      sum = 0;
      continue;
    }
    if (rows.at(-1)?.netPercent == null) rows.push({ time: day.from, netPercent: 0 });
    sum += day.netPercent;
    rows.push({ time: day.to, netPercent: sum });
  }
  return rows;
}

export function readCarryHistory(raw: unknown, request: CarryRequest, now: number) {
  const invalid = '无法核对历史合约或结算记录';
  if (!Number.isSafeInteger(now) || !isFundingHistoryReport(raw) || Object.keys(raw.legs).length !== 2) return invalid;
  const long = raw.legs[request.long.key], short = raw.legs[request.short.key];
  if (!long || !short || !matches(long, request.long, request.history.base) ||
      !matches(short, request.short, request.history.base)) return invalid;
  const legs = [long, short];
  if (raw.generatedAt > now + 5000 || legs.some(l => (l.fetchedAt ?? 0) > raw.generatedAt ||
      (l.coverage && l.coverage.to > raw.generatedAt) || l.records.some(r => r.time > now))) return '历史时间超前，等待重新核对';
  if (legs.some(l => l.status === 'unsupported')) return '当前合约不支持历史结算';
  if (raw.storageError || legs.some(l => l.error || l.status === 'error')) return '历史结算更新失败，请稍后重试';
  if (legs.some(l => l.status === 'pending') || !long.coverage || !short.coverage) return '正在采集两腿历史结算';
  if (legs.some(l => !l.fetchedAt || l.coverage!.to > l.fetchedAt || (l.schedule && l.schedule.interval < 60_000))) return invalid;
  const end = Math.min(long.coverage.to, short.coverage.to);
  if (end > now) return '历史截止时间超前，等待重新核对';
  const buy = settled(long, end), sell = settled(short, end);
  if (!buy || !sell) return '结算频次、同秒记录或末期结算待核';
  const report = analyzeFundingStability(buy, sell, 30, now);
  const longCovered = hourlyCoverage(buy), shortCovered = hourlyCoverage(sell);
  const daily = report.daily.map(day => longCovered(day.to, day.longCount) && shortCovered(day.to, day.shortCount)
    ? day : { ...day, netPercent: null });
  const validDays = daily.filter(day => day.netPercent !== null).length;
  const complete = validDays === 30;
  const month = {
    from: report.from, status: validDays < report.validDays ? 'partial' : report.status,
    reason: validDays < report.validDays ? '逐小时结算记录缺失或重复' : report.reason,
    validDays, daily, total: { longCount: report.total.longCount, shortCount: report.total.shortCount,
      netPercent: complete ? report.total.netPercent : null },
    positiveRatio: complete ? report.positiveRatio : null, positiveDays: complete ? report.positiveDays : null,
    longestNegativeDays: complete ? report.longestNegativeDays : null,
    meanDayPercent: complete ? report.meanDayPercent : null,
  };
  const weekPercent = daily.slice(-7).every(day => day.netPercent !== null)
    ? analyzeFundingStability(buy, sell, 7, now).total.netPercent : null;
  return {
    end, freshUntil: fundingFreshUntil(buy, sell), month, rows: curve({ daily, cumulative: complete ? report.cumulative : [] }),
    dayPercent: daily.at(-1)?.netPercent ?? null, weekPercent,
    backfilling: legs.some(l => l.backfillComplete === false),
  };
}

export type CarryHistory = Exclude<ReturnType<typeof readCarryHistory>, string>;
