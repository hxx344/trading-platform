// The token view of /api/state has cumulative legs but only the final operation per leg.
// Never treat individual operations as complete fills, or infer fees/ACK times from this source.
type Row = Record<string, unknown>;
const row = (v: unknown): Row => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const label = (v: unknown, values: string[]) => typeof v === 'string' && values.includes(v) ? v : null;
const decimal = (v: unknown) => typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v) && v.length <= 64 ? Number(v) : null;
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;

function fill(value: unknown) {
  const leg = row(value);
  const side = label(leg.orderSide, ['buy', 'sell']);
  const quote = row(leg.previewQuote);
  const ref = decimal(side === 'buy' ? quote.ask : quote.bid);
  const avg = decimal(leg.averagePrice), filled = decimal(leg.filledQuantity), planned = decimal(leg.plannedQuantity);
  const adverseBps = side && ref && filled && avg ? (avg - ref) / ref * (side === 'buy' ? 10000 : -10000) : null;
  return {
    side, attempts: count(leg.attempts),
    fillPct: filled !== null && planned ? filled / planned * 100 : null,
    adverseBps, lastOperation: label(row(leg.operation).state, ['prepared', 'sending', 'open', 'unknown', 'rejected', 'filled', 'canceled', 'not-sent', 'not-created']),
  };
}
export function jobQuality(raw: unknown) {
  const state = row(raw);
  const transport = label(state.transport, ['live', 'simulated']);
  if (!transport || !Array.isArray(state.jobs)) return { unavailable: '没有可核实的执行器任务列表或交易环境' };
  const jobs = state.jobs.map(row).map(job => ({
    createdAt: count(job.createdAt),
    market: label(job.market, ['oil', 'hynix', 'goldoil', 'native']),
    status: label(job.status, ['accepted', 'running', 'completed', 'failed', 'stopped', 'attention']),
    reason: label(job.endCode, ['price_moved', 'lead_unfilled', 'native_budget', 'native_price_rejected', 'native_quote', 'native_pre_send', 'native_not_created', 'native_non_ioc']),
    strategyPending: typeof job.strategyPending === 'boolean' ? job.strategyPending : null,
    legs: Array.isArray(job.legs) ? job.legs.map(fill) : [],
  }));
  const legs = jobs.flatMap(job => job.legs);
  const prices = legs.map(leg => leg.adverseBps).filter(n => n !== null);
  return {
    source: '/api/state', transport, jobs, legCount: legs.length, pricedLegs: prices.length,
    meanAdverseBps: prices.length ? prices.reduce((a, b) => a + b) / prices.length : null,
    attention: jobs.filter(job => job.status === 'attention').length,
    failed: jobs.filter(job => job.status === 'failed').length,
    note: '执行器最近 20 个任务及四腿关联任务，含进行中。按腿累计成交均价对预览卖一买入或买一卖出，正值为不利，按有价腿等权。仅末次操作可见，成交比例按计划量。未提供费用和确认延迟。任务状态不能证明交易所最终成交。',
  };
}
