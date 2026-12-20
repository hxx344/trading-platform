// 仅消费 portfolio 的只读投影。视图会随服务版本变化，禁止直接转交子对象、事件与错误文本。
import { REGIMES, upgradeKey } from '../../src/varlighter/model.ts';
import type { Get } from './readonly.ts';

type Row = Record<string, unknown>;
const object = (v: unknown): Row => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.map(object) : [];
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const flag = (v: unknown) => typeof v === 'boolean' ? v : null;
const time = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const choice = (v: unknown, options: readonly string[]) => typeof v === 'string' && options.includes(v) ? v : null;
const pair = (v: unknown) => typeof v === 'string' ? upgradeKey(v) : null;
const age = (then: number | null, end: number | null) => then !== null && end !== null && then <= end ? end - then : null;

function freshness(at: number | null, now: number, staleAfterMs = 60_000) {
  const ageMs = age(at, now);
  return { at, ageMs, staleAfterMs, stale: ageMs === null || ageMs > staleAfterMs };
}

// 与 history-worker 的断点阈值一致。只反映采样连续性，不证明下单时两腿报价仍然有效。
const gapMs = (symbol: string) => symbol.startsWith('var:') || symbol.includes('|var:') ? 180_000 : 60_000;

async function history(symbol: string, hours: number, get: Get) {
  const source = '/api/varlighter/symbol';
  const query = source + '?symbol=' + encodeURIComponent(symbol) + '&hours=' + hours + '&points=';
  let view: Row;
  try { view = object(await get(query + '48')); }
  catch (error) {
    if (object(error).status !== 413) throw error;
    view = object(await get(query + '0'));
  }
  if (view.key !== symbol || view.hours !== hours) return { source, symbol, hours, unavailable: '配对或时间窗口与请求不符' };
  const now = Date.now(), from = time(view.from), to = time(view.to);
  const samples = count(view.samples), points = rows(view.points);
  const stats = rows(view.stats);
  // 服务端先按原始样本计算 symbolStats，才按时间格压缩 points。压缩点不能重新计算分位数或回归。
  const byRegime = REGIMES.flatMap(regime => {
    const r = stats.find(row => row.regime === regime);
    if (!r) return [];
    return [{
      regime, samples: count(r.samples), midBps: {
        p05: num(r.p05), p25: num(r.p25), median: num(r.median), p75: num(r.p75), p95: num(r.p95),
        mean: num(r.mean), std: num(r.std),
      },
      absDeviationP95Bps: num(r.deviation95), medianBookCostBps: num(r.costMedian),
      halfLifeMin: num(r.halfLifeMin), crossingsPerDay: num(r.crossingsPerDay), opportunityShare: num(r.opportunityShare),
    }];
  });
  const all = byRegime.find(row => row.regime === 'all');
  const latest = time(object(view.latest).t);
  const lastAt = time(points.at(-1)?.t) ?? (latest && from && to && latest >= from && latest <= to ? latest : null);
  return {
    source, symbol, hours, from, to, asOf: freshness(to, now),
    samples, bucket: choice(view.bucket, ['1k', '100k']), entryBps: num(object(view.effective).entryBps),
    coverage: {
      firstBucketEnd: time(points[0]?.t), lastSample: freshness(lastAt, now, gapMs(symbol)), buckets: points.length,
      markedGaps: points.length ? points.filter(p => p.gapBefore === true).length : null,
      missingStats: !all || all.midBps.median === null || samples === null || samples === 0,
      note: 'Unix 毫秒。按原始样本等权，采样间隔可变。时间格以末样本标时，首格末点不代表首条样本，未标断点也不保证全窗口连续。',
    },
    all: all ?? null, regimes: byRegime.filter(row => row.regime !== 'all' && row.samples !== 0),
    method: '中间价基差分布与盘口往返成本单位 bps。opportunityShare 是可定价样本按档位偏离窗口中位数达线的比例，1k 档可能用一档估价。AR(1) 半衰期和穿越次数跳过大于 3 分钟的间隔，半衰期为空可因样本不足或未测得回归。',
  };
}

// 只传固定原因或类别。实盘停止、交易所拒绝等消息可能带原始错误、用户输入或账号。
const fixedReasons = new Set([
  '已暂停', '未启用', '规格未确认', '自动配置的样本不足', '当前时段不开仓', '本时段基线样本不足（全天基线不开仓）',
  '冷却中', '手续费未知', '预期净利不足', '往返成本已达止损线', '同一腿已在另一配对持仓', '持仓数已满',
  '名义合计将超上限', '当日亏损已达上限', '这个服务没有开启实盘', '带 Var 腿的配对不上实盘', '还没有样本',
  '等待双边 L2 完整盘口', '自适应参数未就绪', '基线预热中', '基线样本不足', '实盘总开关未开', '这个配对没有开实盘',
  '拿到报价时信号已消失', '缺少判断时刻的一档', '缺少决策或逐腿报价时间证据', '报价过旧',
  '有一条腿已被别的实盘持仓占用', '该档位缺少可成交价格（100k 档需要两腿的完整盘口）',
  '双腿并发 IOC 均未成交，放弃', '凭据已不在，没有下单', '开仓计划不完整，没有下单',
]);
const reasonGroups = [
  '实盘已停止', '这个配对的实盘已暂停', '开仓自动暂停', '还没有录入凭据', '账户读数不够新',
  '实盘持仓已到上限', '当日已实现亏损达到上限', '此刻没有报价', '已越过限价',
  '第一腿没有成交', '第二腿没有成交', '对冲腿没有成交', '意图过期', '手续费未知', '盘口深度不足',
];
function reason(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (fixedReasons.has(value)) return value;
  if (value.includes('可用余额') && value.includes('不足')) return '可用余额不足';
  if (value.startsWith('实时价差偏离') && value.includes('低于入场阈值')) return '实时价差偏离低于入场阈值';
  if (value.startsWith('实时预期净利') && value.includes('不足')) return '实时预期净利不足';
  return reasonGroups.find(item => value.includes(item)) ?? '其他原因（原文已省略）';
}

async function diagnose(symbol: string, get: Get) {
  const source = '/api/varlighter/state';
  let state: Row;
  try { state = object(await get(source)); }
  catch (error) {
    if (object(error).status !== 413) throw error;
    // 总览没有分页。超限时保留单配对配置，明确缺失引擎门禁，不能用曲线点猜测拦截条件。
    const detail = object(await get('/api/varlighter/symbol?symbol=' + encodeURIComponent(symbol) + '&hours=1&points=0'));
    const effective = detail.key === symbol ? object(detail.effective) : {};
    return {
      source: '/api/varlighter/symbol', symbol, unavailable: '总览超限，缺少实时拦截条件，仅列出单配对参数',
      asOf: freshness(time(detail.to), Date.now()), enabled: flag(effective.enabled), entryBps: num(effective.entryBps),
      exitBps: num(effective.exitBps), stopBps: num(effective.stopBps),
    };
  }
  const now = Date.now(), asOf = freshness(time(state.now), now);
  const row = rows(state.rows).find(r => r.key === symbol);
  if (!row) {
    const orphan = rows(state.orphans).find(r => r.key === symbol);
    return { source, symbol, asOf, unavailable: orphan ? '配对已脱离当前目录' : '总览缺少该配对，无法判断开仓条件' };
  }
  const gate = object(row.gate), last = object(gate.last), trading = object(state.trading);
  const global = object(object(state.settings).global), baseline = object(row.baseline);
  const sample = freshness(time(row.sampleAt), now, gapMs(symbol));
  const blocker = reason(gate.blocker);
  const status = blocker ? 'blocked'
    : row.position && typeof row.position === 'object' ? 'has_position'
    : row.enabled === false && row.arb !== true ? 'disabled'
    : gate.blocker !== null ? 'unknown'
    : gate.reached === true ? 'reached'
    : gate.reached === false ? 'waiting' : 'unknown';
  return {
    source, symbol, asOf, sample, status, blocker, attention: flag(gate.attention), reached: flag(gate.reached),
    lastBlocked: gate.last ? { at: time(last.at), reason: reason(last.reason) } : null,
    enabled: flag(row.enabled), adaptive: row.arb === true, adaptiveReady: flag(row.arbReady),
    liveOn: flag(trading.on), liveSelected: Array.isArray(trading.pairs) ? trading.pairs.includes(symbol) : null,
    eligible: flag(row.eligible), paused: flag(global.paused), cooldownUntil: time(row.cooldownUntil),
    positionState: choice(object(row.position).state, ['opening', 'open', 'closing', 'stuck']),
    regime: choice(row.regime, REGIMES), baselineSamples: count(baseline.samples), minSamples: count(global.minSamples),
    baselineWarming: row.baselineWarming === true, autoPending: flag(row.autoPending), maxQuoteAgeSec: num(global.maxQuoteAgeSec),
    directions: Array.isArray(row.directions) ? ['a_rich', 'a_cheap'].filter(dir => (row.directions as unknown[]).includes(dir)) : null,
    entryBps: num(row.entryBps), entryRichBps: num(row.entryBpsRich), entryCheapBps: num(row.entryBpsCheap),
    deviationBps: num(gate.deviation), expectedNetBps: num(gate.expectedNetBps), minNetBps: num(global.minNetBps),
    bookCostBps: num(row.cost), roundTripFeeBps: num(row.feeCost), estimated: flag(row.estimated),
    note: 'status 按总览快照，blocker 为引擎返回的首个拦截条件，lastBlocked 是上次到线受阻。样本时效按采集断点判断，与逐腿报价时效不同。样本过期或缺失时无法据此判断当前状态。到线不代表已下单。时间为 Unix 毫秒。',
  };
}

/** 分位数用最近秩。缺失值、逆序时刻和非数值不进入分母。 */
function distribution(values: (number | null)[]) {
  const sorted = values.filter(v => v !== null).sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n, missing: values.length - n, mean: n ? num(sorted.reduce((a, b) => a + b) / n) : null,
    p50: sorted[Math.ceil(n * .5) - 1] ?? null, p95: sorted[Math.ceil(n * .95) - 1] ?? null,
  };
}

// A single L2 fill may be split across closes and a reversal, with different roles and quantities.
// Only use the token projection's alias for in-memory comparison. Never return the key.
function orderKey(order: Row) {
  const { venue, leg, clientId, sentAt } = order;
  return typeof venue === 'string' && (leg === 'a' || leg === 'b') && typeof clientId === 'string'
    && /^(?:acct|addr|tx)-[a-f0-9]{8}$/.test(clientId) && time(sentAt) ? JSON.stringify([venue, leg, clientId, sentAt]) : null;
}
function uniqueOrders(records: Row[]) {
  const seen = new Set<string>();
  let unidentified = 0;
  const orders = records.filter(order => {
    const key = orderKey(order);
    if (!key) { unidentified++; return true; }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { orders, unidentified, duplicates: records.length - orders.length };
}

function executionQuality(view: Row, symbol: string | null, limit: number) {
  const header = {
    source: '/api/varlighter/live', mode: 'live', symbol, limit, asOf: freshness(time(view.now), Date.now()),
  };
  if (!Array.isArray(view.trades)) return { ...header, unavailable: '缺少已结束持仓窗口' };
  // live 分别提供最新的已结束持仓和更早补齐的有成交持仓。不能把补齐项并入失败统计。
  const matches = (p: Row) => p.state === 'closed' && pair(p.symbol) !== null && (symbol === null || pair(p.symbol) === symbol);
  const traded = (p: Row) => (num(object(p.a).qty) ?? 0) > 0 || (num(object(p.b).qty) ?? 0) > 0;
  const closed = rows(view.trades).slice(0, 50).filter(matches);
  const recent = closed.slice(0, limit);
  const positions = [...closed, ...rows(view.tradedMore).slice(0, 50).filter(matches)].filter(traded).slice(0, limit);
  const failures = recent.filter(p => p.closeReason === 'not_filled' || p.singleLeg === true || p.closeReason === 'single_leg');
  const filledOrders = (p: Row) => rows(p.orders).filter(order => order.notSent !== true && (num(order.filledQty) ?? 0) > 0);
  const filled = positions.flatMap(filledOrders);
  const { orders, unidentified, duplicates } = uniqueOrders(filled);
  const attempted = uniqueOrders(recent.flatMap(p => rows(p.orders)));
  const attempts = attempted.orders;
  const slipped = orders.map(order => (num(order.avgPrice) ?? 0) > 0 ? num(order.slippageBps) : null);
  const fees = positions.map(p => {
    const a = num(object(p.a).feesUsd), b = num(object(p.b).feesUsd);
    return a === null || b === null ? null : num(a + b);
  });
  const known = fees.filter(f => f !== null);
  // A reversal can be both closeB and openB. Select the role before de-duplicating.
  const hedges = uniqueOrders(filled.filter(order => order.role === 'openB')).orders;
  const confirm = (order: Row) => age(time(order.sentAt), time(order.confirmAt));
  const sequential = positions.filter(p => p.openMode === undefined || p.openMode === 'sequential');
  const pairs = new Set<string>();
  const confirmGap = sequential.flatMap(p => {
    const entries = filledOrders(p);
    const first = entries.find(order => order.role === 'openA'), hedge = entries.find(order => order.role === 'openB');
    if (!first || !hedge) return [];
    if (orderKey(first) && orderKey(hedge)) {
      const k = JSON.stringify([orderKey(first), orderKey(hedge)]);
      if (pairs.has(k)) return [];
      pairs.add(k);
    }
    return [age(time(first.confirmAt), time(hedge.confirmAt))];
  });
  return {
    ...header, window: '全局最近 50 笔已结束持仓与最近至多 50 笔有成交持仓分别筛选配对、取 limit。仅 DEX 双腿实盘，不含模拟盘和未结束委托。时间为 Unix 毫秒。',
    closed: {
      n: recent.length, newestAt: time(recent[0]?.closedAt), oldestAt: time(recent.at(-1)?.closedAt),
      notFilled: recent.filter(p => p.closeReason === 'not_filled').length,
      singleLeg: recent.filter(p => p.singleLeg === true || p.closeReason === 'single_leg').length,
      missingOrders: recent.filter(p => !rows(p.orders).length).length,
      unidentifiedRows: attempted.unidentified, duplicateRows: attempted.duplicates,
      notSentOrders: attempts.length ? attempts.filter(order => order.notSent === true).length : null,
      sentUnfilledOrders: attempts.length ? attempts.filter(order => order.notSent !== true && order.filledQty === 0).length : null,
      recentFailures: failures.slice(0, 5).map(p => ({
        symbol: pair(p.symbol), at: time(p.closedAt), type: p.closeReason === 'not_filled' ? 'not_filled' : 'single_leg',
        reason: reason(p.note), explicitlyNotSent: rows(p.orders).length ? rows(p.orders).some(order => order.notSent === true) : null,
      })),
    },
    traded: {
      n: positions.length, newestAt: time(positions[0]?.closedAt), oldestAt: time(positions.at(-1)?.closedAt),
      missingOrders: positions.filter(p => !rows(p.orders).length).length, observedFilledOrders: orders.length,
      unidentifiedRows: unidentified, duplicateRows: duplicates,
      estimatedFeesUsd: { knownPositions: known.length, missing: fees.length - known.length, subtotal: known.length ? num(known.reduce((a, b) => a + b)) : null },
      adverseSlippageBps: distribution(slipped), sentToConfirmedMs: distribution(orders.map(confirm)),
      hedgeSentToConfirmedMs: distribution(hedges.map(confirm)), sequentialFirstToHedgeConfirmedMs: distribution(confirmGap),
    },
    note: '双腿手续费按引擎费率估算，仅汇总两腿费用齐全的持仓。订单按场所、腿、脱敏编号和发单时间去重，缺标识的 unidentifiedRows 只能逐行计数。逆向滑点仅计有实际均价的样本，等权，正值为不利。openB 是对冲角色，延迟按发单到确认，顺序开仓另计首腿确认到首笔对冲成交确认。分位数用最近秩。缺少记录不代表没有成交或失败。',
  };
}

export async function dexAnalysis(
  view: 'spread_history' | 'execution_quality' | 'diagnose',
  args: { symbol?: string; hours?: number; limit?: number },
  get: Get,
): Promise<unknown> {
  const symbol = pair(args.symbol);
  if (!symbol && (args.symbol !== undefined || view !== 'execution_quality')) throw new Error('需要有效的 DEX 配对键');
  if (view === 'execution_quality') return executionQuality(object(await get('/api/varlighter/live')), symbol, args.limit ?? 50);
  return view === 'spread_history' ? history(symbol!, args.hours ?? 24, get) : diagnose(symbol!, get);
}
