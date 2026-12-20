// The MCP `snapshot` tool's rows (docs/mcp.md 8.5): the workbench's agent-feed format (entity, metric, label, value,
// unit, asOf, stale, status) built in the MCP server from routes the token already reads. Every row comes from the
// tables here, field by field, so a field the platform adds later never shows up by itself. No dependency on
// readonly.ts: it hands in `read`, which turns each GET into a value or a reason.
import { ANTHROPIC_LEGS, ANTHROPIC_SHARES, anthropicSharesPerUnit } from '../../src/vendor/anthropic-market.mjs';

export type SnapshotScope = 'system' | 'public';
export const SNAPSHOT_GROUPS = [
  { id: 'system.host', scope: 'system', about: '服务器：CPU、负载、内存/交换区、磁盘、开机时长' },
  { id: 'system.runtime', scope: 'system', about: '交易服务：运行时长、WAL/写等待、循环健康、进程与连线、事件循环延迟、告警数' },
  { id: 'system.crowdsec', scope: 'system', about: 'CrowdSec 拦截统计：防火墙运行态、当前封禁数、24h SSH 告警与丢弃包/字节' },
  { id: 'market.monitor', scope: 'public', about: '监控报价：原油、金油比、海力士溢价、Anthropic 各所价格与费率' },
  { id: 'market.var_screener', scope: 'public', about: 'Var 标的筛选：平台 TVL/OI/成交额、开市/匹配/稳态数、极值点差/费差/回本与历史桶' },
  { id: 'market.perpetual', scope: 'public', about: '合约价差监控：在线交易所/盘口数、资金费排行覆盖与最高年化费率' },
  { id: 'market.funding_arb', scope: 'public', about: '跨所资金费套利：在线场所、多所标的/候选对、高稳/强费差数与最优净年化' },
  { id: 'market.token_regime', scope: 'public', about: '币种阶段研判：采样开关、初筛候选、观察币与高风险/轧空数、24h 告警' },
  { id: 'market.apyx', scope: 'public', about: 'Apyx 监控：链上与实时理论 CR、apxUSD/apyUSD 折价与 STRC 标记价' },
] as const satisfies readonly { id: string; scope: SnapshotScope; about: string }[];
export type SnapshotGroupId = typeof SNAPSHOT_GROUPS[number]['id'];
export const SNAPSHOT_GROUP_IDS: readonly SnapshotGroupId[] = SNAPSHOT_GROUPS.map(group => group.id);

/** One GET: its body, or why it could not be read. `read` throws only for errors that end the whole call (a bad token). */
export type Source = { ok: true; value: unknown } | { ok: false; message: string; rateLimited?: boolean };
export type Read = (path: string) => Promise<Source>;

export type RowStatus = 'ok' | 'warn' | 'down' | 'unknown';
export interface SnapshotRow { entity: string; metric: string; label?: string; value: number | null; unit: string; asOf?: string | null; stale?: boolean; status?: RowStatus }
export interface SnapshotGroup { id: SnapshotGroupId; scope: SnapshotScope; status: 'ok' | 'partial' | 'unavailable'; message: string | null; asOf: string | null; rows: SnapshotRow[] }
/** `rateLimited`: some source was refused by the token's per-minute or concurrent limit (429); wait before calling again. */
export interface Snapshot { schemaVersion: 1; generatedAt: string; rateLimited: boolean; groups: SnapshotGroup[] }

/** A source read within this long is reused; rows (and `stale`) are still worked out at each call. */
export const SNAPSHOT_CACHE_MS = 5_000;
/** System rows describe the moment the platform answered; past this they are stale (a cached read is at most 5 s old). */
const SYSTEM_TTL_MS = 60_000;
/** A quote without its own staleAfterMs. */
const QUOTE_TTL_MS = 120_000;
const MAX_LOOPS = 50;
export const QUOTE_MARKETS = ['oil', 'goldoil', 'hynix', 'anthropic'] as const;
export const VAR_SCREENER_SNAPSHOT_PATH = '/api/var-screener/screen?limit=0&onlyOpen=1&hideStale=0';
export const FUNDING_ARB_SNAPSHOT_PATH = '/api/funding-arb/state?pageSize=10';

const SOURCES: Record<SnapshotGroupId, string[]> = {
  'system.host': ['/api/host'],
  'system.runtime': ['/api/status', '/api/host'],
  'system.crowdsec': ['/api/crowdsec'],
  'market.monitor': QUOTE_MARKETS.map(market => `/api/monitor/${market}/quote`),
  'market.var_screener': [VAR_SCREENER_SNAPSHOT_PATH],
  'market.perpetual': ['/api/monitor/perpetual/summary', '/api/monitor/perpetual/funding-ranking'],
  'market.funding_arb': [FUNDING_ARB_SNAPSHOT_PATH],
  'market.token_regime': ['/api/token-regime/state'],
  'market.apyx': ['/api/apyx'],
};
export const SNAPSHOT_PATHS = new Set(Object.values(SOURCES).flat());

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const at = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : null; }
  return null;
};
const iso = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();
const round = (value: number | null, digits = 3): number | null => value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;

/** Rows of one source, sharing its time and freshness. */
function rows(now: number, asOf: number | null, ttlMs: number, forceStale = false) {
  const list: SnapshotRow[] = [];
  const stale = forceStale || asOf === null || asOf > now || now - asOf > ttlMs;
  return {
    list,
    add(entity: string, metric: string, label: string, value: number | null, unit: string, status?: RowStatus) {
      list.push({ entity, metric, label, value, unit, asOf: iso(asOf), stale, status: status ?? (value === null ? 'unknown' : 'ok') });
    },
  };
}

function hostRows(host: Json, now: number): SnapshotRow[] {
  const out = rows(now, at(host.generatedAt), SYSTEM_TTL_MS);
  const cpu = object(host.cpu), memory = object(host.memory), swap = object(memory?.swap);
  const load = Array.isArray(cpu?.loadAverage) ? cpu.loadAverage : [];
  out.add('host', 'cpu.usage', 'CPU 占用', num(cpu?.usagePercent), '%');
  out.add('host', 'cpu.cores', 'CPU 核数', num(cpu?.cores), 'count');
  out.add('host', 'load.1m', '1 分钟负载', num(load[0]), 'load');
  out.add('host', 'load.5m', '5 分钟负载', num(load[1]), 'load');
  out.add('host', 'load.15m', '15 分钟负载', num(load[2]), 'load');
  out.add('host', 'memory.used_percent', '内存占用', num(memory?.usedPercent), '%');
  out.add('host', 'memory.used', '已用内存', num(memory?.usedBytes), 'bytes');
  out.add('host', 'memory.available', '可用内存', num(memory?.availableBytes), 'bytes');
  out.add('host', 'memory.total', '内存总量', num(memory?.totalBytes), 'bytes');
  out.add('host', 'swap.used_percent', '交换区占用', num(swap?.usedPercent), '%');
  out.add('host', 'swap.used', '已用交换区', num(swap?.usedBytes), 'bytes');
  out.add('host', 'swap.total', '交换区总量', num(swap?.totalBytes), 'bytes');
  out.add('host', 'uptime', '开机时长', num(host.uptimeSeconds), 's');
  const names: Record<string, string> = { data: '数据目录所在磁盘', root: '系统盘' };
  for (const disk of Array.isArray(host.disks) ? host.disks : []) {
    const row = object(disk);
    const id = row?.id;
    if (typeof id !== 'string' || !Object.hasOwn(names, id)) continue;
    const name = names[id]!;
    out.add(`disk:${id}`, 'used_percent', `${name}占用`, num(row!.usedPercent), '%');
    out.add(`disk:${id}`, 'used', `${name}已用`, num(row!.usedBytes), 'bytes');
    out.add(`disk:${id}`, 'available', `${name}可用`, num(row!.availableBytes), 'bytes');
    out.add(`disk:${id}`, 'total', `${name}总量`, num(row!.totalBytes), 'bytes');
  }
  return out.list;
}

const CONNECTION_LABELS: Record<string, string> = { market: '行情服务', control: '页面控制面', streams: 'ASTER 用户推送', perpetual: '永续行情', heartbeat: '副服务器心跳' };
const CONNECTION_STATES: Record<string, { value: number | null; status: RowStatus }> = { ok: { value: 1, status: 'ok' }, warn: { value: 1, status: 'warn' }, down: { value: 0, status: 'down' }, unknown: { value: null, status: 'unknown' } };

/** The /api/status half of system.runtime. */
function statusRows(status: Json, now: number): SnapshotRow[] {
  const health = object(status.health);
  const healthAt = at(health?.now);
  const service = rows(now, healthAt, SYSTEM_TTL_MS);
  const startedAt = at(health?.startedAt);
  service.add('service', 'uptime', '交易服务运行时长', healthAt !== null && startedAt !== null && healthAt >= startedAt ? round((healthAt - startedAt) / 1000, 0) : null, 's');
  const retired = health?.retired;
  service.add('service', 'retired', '已交出执行权（1 为是）', typeof retired === 'boolean' ? retired ? 1 : 0 : null, 'bool', typeof retired === 'boolean' ? retired ? 'down' : 'ok' : 'unknown');
  service.add('service', 'wal.size', '数据库 WAL 大小', num(health?.walBytes), 'bytes');
  service.add('service', 'wal.limit', '数据库 WAL 上限', num(health?.walLimitBytes), 'bytes');
  const writes = object(health?.writes);
  service.add('service', 'writes.busy', '写入遇忙次数', num(writes?.busy), 'count');
  service.add('service', 'writes.max_wait', '写入最长等待', num(writes?.maxWaitMs), 'ms');
  service.add('service', 'writes.max_hold', '写入最长占用', num(writes?.maxHoldMs), 'ms');
  for (const loop of (Array.isArray(health?.loops) ? health.loops : []).slice(0, MAX_LOOPS)) {
    const row = object(loop);
    if (typeof row?.name !== 'string' || !row.name) continue;
    const name = row.name.slice(0, 40);
    const failures = num(row.failures), lastOk = at(row.lastOkAt);
    service.add(`loop:${name}`, 'failures', `${name}：连续失败次数`, failures, 'count', failures === null ? 'unknown' : failures > 0 ? 'warn' : 'ok');
    service.add(`loop:${name}`, 'since_ok', `${name}：距上次成功`, healthAt !== null && lastOk !== null && healthAt >= lastOk ? round((healthAt - lastOk) / 1000, 0) : null, 's');
  }
  const dependencies = object(status.dependencies);
  const list = [...service.list];
  for (const [id, label] of [['market', '行情服务进程'], ['control', '页面控制面进程']] as const) {
    const row = object(dependencies?.[id]);
    if (!row) continue;
    const checked = rows(now, at(row.checkedAt), SYSTEM_TTL_MS);
    const ok = row.ok;
    checked.add(`process:${id}`, 'up', `${label}可连接（1 为是）`, ok === true ? 1 : ok === false ? 0 : null, 'bool', ok === true ? 'ok' : ok === false ? 'down' : 'unknown');
    // Only the market process's restarts are counted (its instance id); the control process's 0 is not a measurement.
    if (id === 'market') checked.add(`process:${id}`, 'restarts', `${label}本次启动以来重启次数`, num(row.restarts), 'count');
    list.push(...checked.list);
  }
  if (dependencies && Array.isArray(dependencies.incidents)) {
    const open = dependencies.incidents.length;
    const incidents = rows(now, healthAt, SYSTEM_TTL_MS);
    incidents.add('service', 'incidents.open', '未恢复的依赖告警', open, 'count', open > 0 ? 'warn' : 'ok');
    list.push(...incidents.list);
  }
  return list;
}

/** The /api/host half of system.runtime: the trading process and its connections. */
function hostProcessRows(host: Json, now: number): SnapshotRow[] {
  const hostAt = at(host.generatedAt);
  const proc = rows(now, hostAt, SYSTEM_TTL_MS);
  const serviceProcess = object(host.process), delay = object(serviceProcess?.loopDelayMs);
  proc.add('process:trading', 'rss', '交易服务常驻内存', num(serviceProcess?.rssBytes), 'bytes');
  proc.add('process:trading', 'heap_used', '交易服务堆内存', num(serviceProcess?.heapUsedBytes), 'bytes');
  proc.add('process:trading', 'uptime', '交易服务进程运行时长', num(serviceProcess?.uptimeSeconds), 's');
  proc.add('process:trading', 'loop_delay.mean', '事件循环延迟（平均）', num(delay?.mean), 'ms');
  proc.add('process:trading', 'loop_delay.p99', '事件循环延迟（p99）', num(delay?.p99), 'ms');
  proc.add('process:trading', 'loop_delay.max', '事件循环延迟（最大）', num(delay?.max), 'ms');
  for (const connection of Array.isArray(host.connections) ? host.connections : []) {
    const row = object(connection);
    const id = row?.id;
    if (typeof id !== 'string' || !Object.hasOwn(CONNECTION_LABELS, id)) continue;
    const state = typeof row!.state === 'string' && Object.hasOwn(CONNECTION_STATES, row!.state) ? CONNECTION_STATES[row!.state]! : CONNECTION_STATES.unknown!;
    proc.add(`connection:${id}`, 'state', `${CONNECTION_LABELS[id]}连线（1 为连通，0 为断开）`, state.value, 'bool', state.status);
  }
  return proc.list;
}

function quoteRows(market: typeof QUOTE_MARKETS[number], quote: Json, now: number): SnapshotRow[] {
  const ttl = num(quote.staleAfterMs) ?? QUOTE_TTL_MS;
  const out = rows(now, at(quote.fetchedAt), ttl, quote.status !== 'live');
  const entity = `monitor:${market}`;
  const leg = (name: string) => object(quote[name]);
  if (market === 'oil') {
    const brent = num(leg('brent')?.markPx), wti = num(leg('wti')?.markPx);
    out.add(entity, 'brent.price', 'Brent 标记价', brent, 'USDT');
    out.add(entity, 'wti.price', 'WTI 标记价', wti, 'USDT');
    out.add(entity, 'spread', 'Brent − WTI 价差', brent !== null && wti !== null ? round(brent - wti, 6) : null, 'USDT');
    out.add(entity, 'brent.funding', 'Brent 资金费率（每期，期长见 brent.funding_interval）', num(leg('brent')?.fundingRate), 'ratio');
    out.add(entity, 'brent.funding_interval', 'Brent 资金费结算间隔', num(leg('brent')?.fundingIntervalHours), 'h');
    out.add(entity, 'wti.funding', 'WTI 资金费率（每期，期长见 wti.funding_interval）', num(leg('wti')?.fundingRate), 'ratio');
    out.add(entity, 'wti.funding_interval', 'WTI 资金费结算间隔', num(leg('wti')?.fundingIntervalHours), 'h');
  } else if (market === 'goldoil') {
    const ratio = object(quote.ratio);
    out.add(entity, 'xau.price', '黄金标记价', num(leg('xau')?.price), 'USDT');
    out.add(entity, 'cl.price', 'WTI 标记价', num(leg('cl')?.price), 'USDT');
    out.add(entity, 'bz.price', 'Brent 标记价', num(leg('bz')?.price), 'USDT');
    out.add(entity, 'ratio.cl', '金油比（XAU ÷ WTI）', num(ratio?.cl), 'bbl/oz');
    out.add(entity, 'ratio.bz', '金油比（XAU ÷ Brent）', num(ratio?.bz), 'bbl/oz');
  } else if (market === 'hynix') {
    // M-2h: main Hynix quote is Binance USDT contracts (SKHYUSDT / SKHYNIXUSDT); only legacy/Hyperliquid quotes are USD.
    const unit = quote.source === 'Hyperliquid' ? 'USD' : 'USDT';
    out.add(entity, 'adr.price', '海力士 ADR 价格', num(quote.adr), unit);
    out.add(entity, 'ordinary.price', '海力士本股价格', num(quote.ordinary), unit);
    out.add(entity, 'equivalent', '本股折算 ADR 价格', num(quote.equivalent), unit);
    out.add(entity, 'spread', 'ADR − 折算价', num(quote.spread), unit);
    out.add(entity, 'premium', 'ADR 溢价', num(quote.premium), '%');
  } else {
    const rawShares = object(quote.shares);
    const customDiluted = num(rawShares?.diluted);
    const customOutstanding = num(rawShares?.outstanding) ?? ANTHROPIC_SHARES.outstanding;
    const configuredShares = customDiluted !== null
      ? { outstanding: Math.min(customOutstanding, customDiluted), diluted: customDiluted }
      : null;
    for (const [name, label, unit, period] of [['binance', 'Binance', 'USDT', '每期'], ['xyz', 'Hyperliquid xyz', 'USD', '每小时'], ['io', 'Hyperliquid io', 'USD', '每小时'], ['rh', 'RH Lighter', 'USD', '每期']] as const) {
      const shares = (configuredShares ? anthropicSharesPerUnit(name, configuredShares) : null) ?? ANTHROPIC_LEGS[name].sharesPerUnit;
      const price = num(leg(name)?.markPx);
      out.add(entity, `${name}.price`, `Anthropic ${label} 标记价（每单位 ${shares} 股，各场所口径不同，比较用 per_share）`, price, unit);
      out.add(entity, `${name}.per_share`, `Anthropic ${label} 折合每股价格`, price === null ? null : round(price / shares, 6), unit);
      out.add(entity, `${name}.funding`, `Anthropic ${label} 资金费率（${period}）`, num(leg(name)?.fundingRate), 'ratio');
    }
  }
  return out.list;
}

function varScreenerRows(view: Json, now: number): SnapshotRow[] {
  const rest = object(view.rest);
  const ttl = num(rest?.staleAfterMs) ?? QUOTE_TTL_MS;
  const out = rows(now, at(rest?.at), ttl, rest?.stale === true);
  const entity = 'var_screener';
  const platform = object(view.platform);
  const summary = object(view.summary);
  const ws = object(view.marketStatusWs);
  const fh = object(view.fundingHistory);
  const topGap = object(object(summary?.topFundingGap)?.gap);
  const fastest = object(object(summary?.fastestPayback)?.payback);
  out.add(entity, 'platform.tvl', 'Variational 平台 TVL', num(platform?.tvlUsd), 'USD');
  out.add(entity, 'platform.volume_24h', 'Variational 24h 成交额', num(platform?.totalVolume24hUsd), 'USD');
  out.add(entity, 'platform.open_interest', 'Variational 平台总 OI', num(platform?.totalOpenInterestUsd), 'USD');
  out.add(entity, 'platform.markets', 'Variational 市场总数', num(platform?.numMarkets), 'count');
  out.add(entity, 'items.total', '筛选器标的总数', num(summary?.totalItems), 'count');
  out.add(entity, 'items.open', '当前开市标的数', num(summary?.openCount), 'count');
  out.add(entity, 'items.matched_external', '已匹配他所资金费标的数', num(summary?.matchedExternalCount), 'count');
  out.add(entity, 'items.stable', '资费高稳/较稳标的数', num(summary?.stableCount), 'count');
  out.add(entity, 'spread.min', '最低点差', round(num(summary?.minSpreadBps), 2), 'bps');
  out.add(entity, 'spread.median', '中位点差', round(num(summary?.medianSpreadBps), 2), 'bps');
  out.add(entity, 'oi.median', '中位 OI', round(num(summary?.medianOiUsd), 2), 'USD');
  out.add(entity, 'funding_gap.top', '当前最大跨所年化费差', round(num(topGap?.absGapAnnualized), 4), 'ratio');
  out.add(entity, 'payback.fastest', '最快点差回本耗时', round(num(fastest?.hours), 2), 'h');
  const wsOpen = ws?.state === 'open';
  out.add(entity, 'ws.market_status', '开休市 WS 已连接（1 为是）', ws ? (wsOpen ? 1 : 0) : null, 'bool', !ws ? 'unknown' : wsOpen ? 'ok' : 'warn');
  if (fh) out.add(entity, 'history.buckets', '历史资金费已累计 15m 桶数', num(fh.bucketCount), 'count');
  return out.list;
}

function perpetualSummaryRows(summary: Json, now: number): SnapshotRow[] {
  const ttl = num(summary.staleAfterMs) ?? QUOTE_TTL_MS;
  const asOf = at(summary.quoteUpdatedAt) ?? at(summary.updatedAt);
  const out = rows(now, asOf, ttl, summary.status !== 'live');
  const entity = 'monitor:perpetual';
  const live = num(summary.liveExchangeCount);
  const total = num(summary.exchangeCount);
  out.add(entity, 'exchanges.live', '盘口新鲜的交易所数', live, 'count', live !== null && total !== null && live < total ? 'warn' : undefined);
  out.add(entity, 'exchanges.online', '在线交易所数', num(summary.onlineExchangeCount), 'count');
  out.add(entity, 'exchanges.total', '配置交易所总数', total, 'count');
  out.add(entity, 'bases.total', '可见标的数量', num(summary.baseCount), 'count');
  out.add(entity, 'quotes.total', '全量合约报价数', num(summary.quoteCount), 'count');
  return out.list;
}

function fundingRankingRows(ranking: Json, now: number): SnapshotRow[] {
  const out = rows(now, at(ranking.generatedAt), QUOTE_TTL_MS, ranking.status !== 'live' && ranking.status !== 'partial');
  const entity = 'monitor:perpetual';
  const cov = object(ranking.coverage);
  let topAbsApr: number | null = null;
  if (Object.hasOwn(ranking, 'topAbsApr')) {
    const fullTop = num(ranking.topAbsApr);
    topAbsApr = fullTop !== null ? Math.abs(fullTop) : null;
  } else {
    const list = Array.isArray(ranking.rows) ? ranking.rows : [];
    for (const entry of list) {
      const apr = num(object(entry)?.annualizedRate);
      if (apr !== null && (topAbsApr === null || Math.abs(apr) > topAbsApr)) topAbsApr = Math.abs(apr);
    }
  }
  out.add(entity, 'funding_ranking.venues_online', '资金费排行在线交易所数', num(cov?.onlineVenues), 'count');
  out.add(entity, 'funding_ranking.eligible', '资金费排行有效合约数', num(cov?.eligible), 'count');
  out.add(entity, 'funding_ranking.top_abs_apr', '资金费排行最高绝对年化费率', round(topAbsApr, 4), 'ratio');
  return out.list;
}

function crowdsecRows(view: Json, now: number): SnapshotRow[] {
  const state = typeof view.state === 'string' ? view.state : 'unknown';
  const snap = object(view.snapshot);
  const asOf = at(snap?.sampledAt) ?? at(view.now);
  const out = rows(now, asOf, 10 * 60_000, state !== 'ok');
  const firewalls = Array.isArray(snap?.firewalls) ? snap.firewalls.map(object).filter((f): f is Json => f !== null) : [];
  const sum = (vals: (number | null)[]) => {
    const ok = vals.filter((n): n is number => n !== null);
    return ok.length > 0 ? ok.reduce((a, b) => a + b, 0) : null;
  };
  const pullOk = firewalls.length === 0
    ? null
    : firewalls.every(f => {
        const lp = num(f.lastPull);
        return lp !== null && lp <= now && now - lp <= 180_000;
      });
  const activeBans = sum(firewalls.flatMap(f =>
    Array.isArray(f.sources) ? f.sources.map(s => num(object(s)?.active)) : [],
  ));
  const droppedPackets = sum(firewalls.flatMap(f =>
    Array.isArray(f.hours) ? f.hours.map(h => num(object(h)?.packets)) : [],
  ));
  const droppedBytes = sum(firewalls.flatMap(f =>
    Array.isArray(f.hours) ? f.hours.map(h => num(object(h)?.bytes)) : [],
  ));
  const activity = object(snap?.activity);
  out.add('crowdsec', 'firewall.running', 'CrowdSec 防火墙拉取正常（1 为是）', pullOk === null ? null : (pullOk ? 1 : 0), 'bool', pullOk === true ? 'ok' : pullOk === false ? 'warn' : 'unknown');
  out.add('crowdsec', 'firewall.active_bans', '当前封禁条目数', activeBans, 'count');
  out.add('crowdsec', 'firewall.dropped_packets', '近 24h 拦截数据包数', droppedPackets, 'count');
  out.add('crowdsec', 'firewall.dropped_bytes', '近 24h 拦截字节数', droppedBytes, 'bytes');
  out.add('crowdsec', 'alerts.ssh_24h', '近 24h SSH 告警数', num(snap?.sshAlerts), 'count');
  out.add('crowdsec', 'activity.local_bans', '本机活跃封禁决策数', Array.isArray(activity?.bans) ? activity.bans.length : null, 'count');
  out.add('crowdsec', 'activity.alerts_24h', '近 24h 本地告警明细数', Array.isArray(activity?.alerts) ? activity.alerts.length : null, 'count');
  return out.list;
}

function fundingArbRows(view: Json, now: number): SnapshotRow[] {
  const asOf = at(view.capturedAt) ?? at(view.generatedAt);
  const venues = Array.isArray(view.venues) ? view.venues : [];
  const onlineVenues = venues.filter(v => object(v)?.ok === true).length;
  const kpi = object(view.kpi);
  const out = rows(now, asOf, 3 * 60_000, view.capturedAt === null);
  const entity = 'funding_arb';
  out.add(entity, 'venues.online', '资金费套利在线场所数', venues.length > 0 ? onlineVenues : null, 'count', venues.length > 0 && onlineVenues < venues.length ? 'warn' : undefined);
  out.add(entity, 'venues.total', '资金费套利场所总数', venues.length > 0 ? venues.length : null, 'count');
  out.add(entity, 'assets.multi_venue', '多所覆盖标的数', num(kpi?.multiVenueAssets), 'count');
  out.add(entity, 'pairs.total', '候选套利对总数', num(kpi?.totalCandidatePairs), 'count');
  out.add(entity, 'pairs.high_stability', '高稳定度套利对数', num(kpi?.highStabilityPairs), 'count');
  out.add(entity, 'pairs.strong_gap', '强费差套利对数（≥30% 年化）', num(kpi?.strongGapPairs), 'count');
  out.add(entity, 'best.net_ann', '当前最优净年化费差', round(num(kpi?.bestNetAnn), 4), 'ratio');
  return out.list;
}

function tokenRegimeRows(view: Json, now: number): SnapshotRow[] {
  const kpis = object(view.kpis);
  const enabled = view.samplingEnabled;
  const hasSources = Array.isArray(view.sources);
  const hasLastPoll = Object.hasOwn(view, 'lastPollAt');
  let asOf: number | null;
  let upstreamUnhealthy = false;
  if (hasSources || hasLastPoll) {
    const sourcesList = hasSources
      ? (view.sources as unknown[]).map(object).filter((s): s is Json => s !== null)
      : [];
    const upstream = sourcesList.filter(s => s.key === 'monitor_perpetual' || s.key === 'bulk_perp');
    const pollItem = sourcesList.find(s => s.key === 'poll');
    const dexItem = sourcesList.find(s => s.key === 'dexscreener');
    const times: number[] = [];
    const pollAt = at(view.lastPollAt);
    if (pollAt !== null) times.push(pollAt);
    for (const s of upstream) {
      const t = at(s.at);
      if (t !== null) times.push(t);
    }
    const dexAt = at(dexItem?.at);
    if (dexAt !== null) times.push(dexAt);
    asOf = times.length > 0 ? Math.max(...times) : null;
    const anyUpstreamOk = upstream.some(s => s.ok === true);
    const allUpstreamFailed = upstream.length > 0 && !anyUpstreamOk;
    const neverPolled = upstream.length === 0 && pollAt === null;
    upstreamUnhealthy = neverPolled || allUpstreamFailed || pollItem?.ok === false
      || (dexItem?.ok === false && dexItem?.degraded === true && upstream.every(s => s.degraded === true));
  } else {
    asOf = at(view.generatedAt);
  }
  const out = rows(now, asOf, 5 * 60_000, enabled === false || upstreamUnhealthy);
  const entity = 'token_regime';
  out.add(entity, 'sampling.enabled', '币种阶段采样已开启（1 为是）', typeof enabled === 'boolean' ? (enabled ? 1 : 0) : null, 'bool', enabled === true ? 'ok' : enabled === false ? 'warn' : 'unknown');
  out.add(entity, 'radar.candidates', '初筛雷达候选数', num(kpis?.radarCandidateCount), 'count');
  out.add(entity, 'watchlist.count', '观察币数量', num(kpis?.watchedCount), 'count');
  const riskCount = num(kpis?.highRiskOrSqueezeCount);
  out.add(entity, 'watchlist.high_risk_or_squeeze', '派发预警或轧空吸筹币数', riskCount, 'count', riskCount !== null && riskCount > 0 ? 'warn' : undefined);
  out.add(entity, 'alerts.24h', '近 24h 阶段异动告警数', num(kpis?.alerts24hCount), 'count');
  return out.list;
}

function apyxRows(view: Json, now: number): SnapshotRow[] {
  const ttl = num(view.staleAfterMs) ?? QUOTE_TTL_MS;
  const out = rows(now, at(view.generatedAt), ttl, view.stale === true);
  const protocol = object(view.protocol);
  const ratios = object(view.ratios);
  const strc = object(view.strc);
  const entity = 'apyx';
  out.add(entity, 'cr.capped', '链上 Capped CR', round(num(protocol?.cappedCr), 6), 'ratio');
  out.add(entity, 'cr.estimated_live', '全天候实时理论 CR', round(num(protocol?.estimatedLiveCr), 6), 'ratio');
  out.add(entity, 'apx.to_cr', 'apxUSD / Capped CR', round(num(ratios?.apxToCr), 6), 'ratio');
  out.add(entity, 'apx.to_cr_discount', 'apxUSD 相对 CR 折价', round(num(ratios?.apxToCrDiscountPct), 3), '%');
  out.add(entity, 'apy.to_official_nav_discount', 'apyUSD 相对官方净值折价', round(num(ratios?.apyToOfficialNavDiscountPct), 3), '%');
  out.add(entity, 'strc.price', 'STRC 永续标记价', round(num(strc?.markPrice), 4), 'USD');
  return out.list;
}

const latest = (list: readonly SnapshotRow[]): string | null => list.reduce<string | null>((best, row) => row.asOf !== undefined && row.asOf !== null && (best === null || row.asOf > best) ? row.asOf : best, null);
/** ok with every source read, partial with some, unavailable with none; `message` gives each source that was missing. */
const group = (id: SnapshotGroupId, scope: SnapshotScope, list: SnapshotRow[], missing: readonly string[], compact = false): SnapshotGroup => {
  const groupAsOf = latest(list);
  return {
    id,
    scope,
    status: missing.length === 0 ? 'ok' : list.length ? 'partial' : 'unavailable',
    message: missing.length ? missing.join('；') : null,
    asOf: groupAsOf,
    rows: compact
      ? list.map(({ label: _omit, asOf, stale, status, ...rest }) => ({
          ...rest,
          ...(asOf !== groupAsOf ? { asOf } : {}),
          ...(stale ? { stale } : {}),
          ...(status !== 'ok' ? { status } : {}),
        }))
      : list,
  };
};

/**
 * The snapshot builder: one per platform connection. Each GET is reused for SNAPSHOT_CACHE_MS after it settles (one read
 * in flight per path). All needed sources are fetched concurrently (bounded by the caller's transport semaphore), and a
 * group whose sources cannot be read comes back `partial` or `unavailable` while the others still answer.
 */
export function createSnapshot(read: Read, now: () => number = Date.now, ttl = (_sources: number) => SNAPSHOT_CACHE_MS) {
  // `at` is stamped when the read settles: a read still pending is always shared, however long it takes.
  const cache = new Map<string, { at: number | null; value: Promise<Source> }>();
  const cached = (path: string, reuseMs: number): Promise<Source> => {
    const hit = cache.get(path);
    if (hit && (hit.at === null || now() >= hit.at && now() - hit.at < reuseMs)) return hit.value;
    const value = read(path);
    const entry: { at: number | null; value: Promise<Source> } = { at: null, value };
    cache.set(path, entry);
    value.then(answer => {
      entry.at = now();
      if (!answer.ok && answer.rateLimited && cache.get(path) === entry) cache.delete(path);
    }, () => { if (cache.get(path) === entry) cache.delete(path); });
    return value;
  };
  return async (ids: readonly SnapshotGroupId[], { compact = false }: { compact?: boolean } = {}): Promise<Snapshot> => {
    const selected = SNAPSHOT_GROUPS.filter(item => ids.includes(item.id));
    // Take one timestamp after all sources settle, including a slow unrelated group.
    const paths = new Set(selected.flatMap(({ id }) => SOURCES[id]));
    const reuseMs = ttl(paths.size);
    const results = new Map(await Promise.all([...paths].map(async path => [path, await cached(path, reuseMs)] as const)));
    const finished = now();
    const rateLimited = [...results.values()].some(answer => !answer.ok && answer.rateLimited);
    const groups = selected.map(({ id, scope }) => {
      const sources = SOURCES[id].map(path => results.get(path)!);
      const first = sources[0];
      if (id === 'system.host') {
        const host = first;
        const value = host.ok ? object(host.value) : null;
        return !host.ok
          ? group(id, scope, [], [host.message], compact)
          : !value
            ? group(id, scope, [], ['/api/host 的应答不是对象'], compact)
            : group(id, scope, hostRows(value, finished), [], compact);
      }
      if (id === 'system.runtime') {
        const [statusAns, hostAns] = sources;
        const list: SnapshotRow[] = [], missing: string[] = [];
        for (const [path, answer, build] of [
          ['/api/status', statusAns, statusRows],
          ['/api/host', hostAns, hostProcessRows],
        ] as const) {
          const value = answer.ok ? object(answer.value) : null;
          if (!answer.ok) missing.push(answer.message);
          else if (!value) missing.push(`${path} 的应答不是对象`);
          else list.push(...build(value, finished));
        }
        return group(id, scope, list, missing, compact);
      }
      if (id === 'system.crowdsec') {
        const answer = first;
        const value = answer.ok ? object(answer.value) : null;
        return !answer.ok
          ? group(id, scope, [], [answer.message], compact)
          : !value
            ? group(id, scope, [], ['/api/crowdsec 的应答不是对象'], compact)
            : group(id, scope, crowdsecRows(value, finished), [], compact);
      }
      if (id === 'market.funding_arb') {
        const answer = first;
        const value = answer.ok ? object(answer.value) : null;
        return !answer.ok
          ? group(id, scope, [], [answer.message], compact)
          : !value
            ? group(id, scope, [], ['/api/funding-arb/state 的应答不是对象'], compact)
            : group(id, scope, fundingArbRows(value, finished), [], compact);
      }
      if (id === 'market.token_regime') {
        const answer = first;
        const value = answer.ok ? object(answer.value) : null;
        return !answer.ok
          ? group(id, scope, [], [answer.message], compact)
          : !value
            ? group(id, scope, [], ['/api/token-regime/state 的应答不是对象'], compact)
            : group(id, scope, tokenRegimeRows(value, finished), [], compact);
      }
      if (id === 'market.apyx') {
        const answer = first;
        const value = answer.ok ? object(answer.value) : null;
        return !answer.ok
          ? group(id, scope, [], [answer.message], compact)
          : !value
            ? group(id, scope, [], ['/api/apyx 的应答不是对象'], compact)
            : group(id, scope, apyxRows(value, finished), [], compact);
      }
      if (id === 'market.monitor') {
        const answers = QUOTE_MARKETS.map((market, index) => [market, sources[index]] as const);
        const list: SnapshotRow[] = [], missing: string[] = [];
        for (const [market, quote] of answers) {
          const value = quote.ok ? object(quote.value) : null;
          if (!quote.ok) missing.push(`${market}：${quote.message}`);
          else if (!value) missing.push(`${market}：应答不是对象`);
          else list.push(...quoteRows(market, value, finished));
        }
        return group(id, scope, list, missing, compact);
      }
      if (id === 'market.var_screener') {
        const answer = first;
        const value = answer.ok ? object(answer.value) : null;
        return !answer.ok
          ? group(id, scope, [], [answer.message], compact)
          : !value
            ? group(id, scope, [], ['/api/var-screener/screen 的应答不是对象'], compact)
            : group(id, scope, varScreenerRows(value, finished), [], compact);
      }
      // market.perpetual
      const [summaryAns, rankAns] = sources;
      const list: SnapshotRow[] = [], missing: string[] = [];
      for (const [label, answer, build] of [
        ['summary', summaryAns, perpetualSummaryRows],
        ['funding_ranking', rankAns, fundingRankingRows],
      ] as const) {
        const value = answer.ok ? object(answer.value) : null;
        if (!answer.ok) missing.push(`${label}：${answer.message}`);
        else if (!value) missing.push(`${label}：应答不是对象`);
        else list.push(...build(value, finished));
      }
      return group(id, scope, list, missing, compact);
    });
    return { schemaVersion: 1, generatedAt: new Date(finished).toISOString(), rateLimited, groups };
  };
}
