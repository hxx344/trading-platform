// 将已有合约历史服务的单腿缓存投影到任意两腿。行情接口只读缓存，交易所请求、限频和持久化仍由 monitor 管理。
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import {
  fundingFreshUntil, fundingTotalIsFresh, fundingWindowTotal, PERPETUAL_FUNDING_REFRESH_MS,
  type FundingWindowTotal, type PerpetualFundingLeg,
} from '../vendor/perpetual-funding-history.ts';
import { listingChanged } from '../vendor/perpetual-price-history.ts';
import { settlementSchedule, settlementSlot } from '../vendor/funding-schedule.ts';
import type { FundingArbPerpetualReader } from './feed.ts';
import {
  FUNDING_ARB_WINDOW_RULES, VENUE_META_MAP, round6,
  type FundingArbHours, type FundingArbMarketSnapshot, type FundingArbSettledLegView,
  type FundingArbSettledSummaryView, type FundingArbVenueLeg, type PairSettledLookup,
} from './types.ts';

const DAY = 86_400_000;
export const SETTLED_POLL_MS = 5_000;
const BATCH_SIZE = 30;
const ACTIVE_BATCHES = 3;
const keyOf = (leg: FundingArbVenueLeg) => `${leg.venue}:${leg.contractSymbol}`;
const supported = (leg: FundingArbVenueLeg) => Boolean(VENUE_META_MAP.get(leg.venue)?.settledSupported);

interface Entry {
  key: string;
  leg: FundingArbVenueLeg;
  data?: PerpetualFundingLeg;
  serial: number;
  directUntil?: number;
}
interface Job {
  a: Entry;
  b: Entry;
  checked: number;
  due: number;
  pendingSince?: number;
  isolate?: boolean;
}

function matches(leg: FundingArbVenueLeg, data: PerpetualFundingLeg): boolean {
  return data.key === keyOf(leg) && data.exchange === leg.venue && data.symbol === leg.contractSymbol
    && leg.historyIdentity !== null && (leg.historyIdentity === undefined || leg.historyIdentity === data.identity)
    && !listingChanged(leg.listedAt, data.listedAt);
}

function sameSchedule(a: FundingArbVenueLeg, b: FundingArbVenueLeg): boolean {
  if (a.intervalHours !== b.intervalHours) return false;
  if (a.nextFundingAt === b.nextFundingAt) return true;
  if (a.nextFundingAt === null || b.nextFundingAt === null || !a.intervalHours) return false;
  // 正常滚动一个或多个完整周期无需重新登记，结算时刻平移则废弃此前的刷新期限。
  return (a.nextFundingAt - b.nextFundingAt) % Math.round(a.intervalHours * 3_600_000) === 0;
}

function annualized(total?: FundingWindowTotal): number | null {
  return total?.status === 'ready' && total.netPercent !== null
    ? round6((total.netPercent / 100) * (8760 / total.hours)) : null;
}

function missingTail(data: PerpetualFundingLeg, end: number): boolean {
  if (!data.schedule) return false;
  const slot = settlementSlot(end, data.schedule);
  // 后续记录不能替代窗口截止时应有的结算。
  for (let i = data.records.length - 1; i >= 0; i--) {
    const time = data.records[i].time;
    if (time <= end) return time < slot;
  }
  return true;
}

function isFresh(data: PerpetualFundingLeg, ts: number): boolean {
  return fundingTotalIsFresh({ asOf: data.coverage?.to ?? null, freshUntil: data.freshUntil }, ts);
}

function legView(leg: FundingArbVenueLeg, data: PerpetualFundingLeg | undefined, end: number, running: boolean, ts: number): FundingArbSettledLegView {
  let status: FundingArbSettledLegView['status'] = data?.status ?? 'pending';
  let reason = data?.error ?? '';
  if (!supported(leg) || leg.historyIdentity === null) {
    status = 'unsupported';
    reason = leg.venue === 'variational' ? 'Variational 暂未接入已结算历史'
      : leg.venue === 'kraken' ? 'Kraken 公开历史含当前计提周期，暂不作已结算累计' : '合约身份尚未核实';
  } else if (!running) {
    status = 'error';
    reason = '合约行情监控未运行';
  } else if (status === 'ready' && !data?.records.length) {
    status = data?.backfillComplete === false ? 'pending' : 'partial';
    reason = '近 7 天暂无已结算记录';
  } else if (status === 'ready' && data?.coverage && !isFresh(data, ts)) {
    status = 'stale';
    reason = '已结算历史已过期';
  } else if (status === 'ready' && (!data?.coverage || data.coverage.from > end - 7 * DAY)) {
    status = 'partial';
    reason = '已结算历史未覆盖 7 天';
  }
  // 即使一侧暂不支持，也保留另一腿的实际累计。单腿年化仍须通过完整窗口校验。
  const stats = (hours: FundingArbHours) => {
    const from = end - hours * 3_600_000;
    const rows = data?.records.filter(r => r.time > from && r.time <= end) ?? [];
    const sum = rows.reduce((s, r) => s + r.rate, 0);
    const sumPct = rows.length ? round6(sum * 100) : null;
    const legAtEnd = data?.coverage && data.status === 'ready' && data.coverage.to >= end
      ? { ...data, coverage: { from: data.coverage.from, to: end } } : undefined;
    const full = legAtEnd && status !== 'stale' && !missingTail(legAtEnd, end)
      && fundingWindowTotal(legAtEnd, legAtEnd, hours, ts).status === 'ready';
    return { count: rows.length, sumPct, ann: full && rows.length ? round6(sum * (8760 / hours)) : null };
  };
  const d = stats(24), d3 = stats(72), d7 = stats(168);
  if (status === 'ready' && [d, d3, d7].some(s => s.ann === null)) {
    status = 'partial';
    reason = '部分窗口结算记录不完整';
  }
  return {
    venue: leg.venue, symbol: leg.contractSymbol, status, reason, asOf: data?.coverage ? end : null,
    count24h: d.count, count3d: d3.count, count7d: d7.count,
    sum24hPct: d.sumPct, sum3dPct: d3.sumPct, sum7dPct: d7.sumPct,
    ann24h: d.ann, ann3d: d3.ann, ann7d: d7.ann, fetchedAt: data?.fetchedAt ?? null,
  };
}

export function createSettledHistory(
  source: () => FundingArbPerpetualReader | null | undefined,
  now: () => number,
  stop: AbortSignal,
) {
  let entries = new Map<string, Entry>();
  let jobs = new Map<string, Job>();
  let visible = new Set<string>();
  let watched = new Set<string>();
  let serial = 0;
  let polling = false;
  let nextPoll = 0;

  // 每轮仅保留仍在线的代表合约。合约换代或结算周期改变后，旧的在途读取不得写入新条目。
  function sync(snapshot: FundingArbMarketSnapshot, watchlist: readonly { assetKey: string }[]) {
    watched = new Set(watchlist.map(row => row.assetKey));
    const current = new Map<string, Entry>();
    const work = new Map<string, Job>();
    for (const legs of snapshot.byAsset.values()) {
      if (legs.length < 2) continue;
      const groups = new Map<string, Entry[]>();
      for (const leg of legs) {
        if (!supported(leg) || !leg.monitorBase || leg.historyIdentity === null) continue;
        const key = keyOf(leg);
        const old = entries.get(key);
        const entry = old && old.leg.assetKey === leg.assetKey && old.leg.monitorBase === leg.monitorBase
          && old.leg.quoteCurrency === leg.quoteCurrency && old.leg.historyIdentity === leg.historyIdentity
          && old.leg.listedAt === leg.listedAt && sameSchedule(old.leg, leg)
          ? old : { key, leg, serial: 0 };
        entry.leg = leg;
        current.set(key, entry);
        const group = groups.get(leg.monitorBase) ?? [];
        group.push(entry);
        groups.set(leg.monitorBase, group);
      }
      // 只注册覆盖全部合约所需的最少配对，C(n, 2) 个方向组合在本地复用这些腿。
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        for (let i = 0; i < group.length; i += 2) {
          const a = group[i], b = group[i + 1] ?? group[0];
          const key = a.key + '\0' + b.key;
          const old = jobs.get(key);
          work.set(key, old?.a === a && old.b === b ? old : { a, b, checked: 0, due: 0 });
        }
      }
    }
    entries = current;
    jobs = work;
  }

  // 计算一次后按两腿数据对象复用，换新任一腿即失效。读取时仍要检查两侧中较早的时效截止点。
  const totals = new WeakMap<PerpetualFundingLeg, WeakMap<PerpetualFundingLeg, Map<number, FundingWindowTotal>>>();
  function total(a: PerpetualFundingLeg | undefined, b: PerpetualFundingLeg | undefined, hours: FundingArbHours, ts: number, through?: number) {
    if (!a || !b || a.status !== 'ready' || b.status !== 'ready' || !a.coverage || !b.coverage
      || a.coverage.to > ts + 5_000 || b.coverage.to > ts + 5_000) return;
    // 通用窗口检查识别两次结算之间的缺口。共同截止点已到而末笔仍未发布时也要等待。
    const end = Math.min(a.coverage.to, b.coverage.to);
    if (through !== undefined && through < end) {
      if (missingTail(a, through) || missingTail(b, through)) return;
      // 只收窄统计范围，保留原始回补的有效期限。非标准截止的比较不写入常规窗口缓存。
      const clipped = { ...a, coverage: { from: a.coverage.from, to: through }, freshUntil: fundingFreshUntil(a, b) };
      return fundingWindowTotal(clipped, b, hours, ts);
    }
    let shorts = totals.get(a);
    if (!shorts) totals.set(a, shorts = new WeakMap());
    let windows = shorts.get(b);
    if (!windows) shorts.set(b, windows = new Map());
    let result = windows.get(hours);
    if (!result) {
      if (missingTail(a, end) || missingTail(b, end)) return;
      result = fundingWindowTotal(a, b, hours, ts);
      windows.set(hours, result);
    }
    return fundingTotalIsFresh(result, ts) ? result : undefined;
  }

  function lookup(ts: number): PairSettledLookup {
    if (stop.aborted || !source()?.running()) return () => null;
    return (long, short, window, through) => {
      const a = entries.get(keyOf(long)), b = entries.get(keyOf(short));
      if (a?.leg !== long || b?.leg !== short) return null;
      const t = total(a.data, b.data, FUNDING_ARB_WINDOW_RULES[window].hours, ts, through);
      const ann = annualized(t);
      return ann === null || t?.asOf == null ? null : { ann, asOf: t.asOf };
    };
  }

  async function readBatch(perp: FundingArbPerpetualReader, batch: Pick<Job, 'a' | 'b'>[], signal?: AbortSignal) {
    const id = ++serial;
    const requested = new Set(batch.flatMap(job => [job.a, job.b]));
    for (const entry of requested) entry.serial = id;
    const pairs = batch.map(({ a, b }) => ({ base: a.leg.monitorBase, longKey: a.key, shortKey: b.key }));
    // fundingHistory 仅登记合约并返回本地缓存，绝不等待实际交易所回补。
    const life = anySignal([stop, signal], 2_000);
    const report = await untilAborted(perp.fundingHistory!({ pairs }), life).catch(error => {
      if (!signal?.aborted) {
        for (const entry of requested) if (entry.serial === id) entry.data = undefined;
      }
      throw error;
    });
    if (stop.aborted || !perp.running()) return;
    for (const entry of requested) {
      if (entry.serial !== id || entries.get(entry.key) !== entry) continue;
      const data = report.legs[entry.key];
      entry.directUntil = undefined;
      if (!data || !matches(entry.leg, data)) {
        entry.data = undefined;
        continue;
      }
      const old = entry.data;
      if (old && old.cacheUpdatedAt && old.cacheUpdatedAt === data.cacheUpdatedAt && old.status === data.status
        && old.freshUntil === data.freshUntil && old.listedAt === data.listedAt && old.error === data.error
        && old.coverage?.from === data.coverage?.from && old.coverage?.to === data.coverage?.to
        && old.schedule?.anchor === data.schedule?.anchor && old.schedule?.interval === data.schedule?.interval) continue;
      // 共享服务保有 32 天；这里仅保留最长窗口、前置锚点和识别历史周期所需的记录。
      const from = (data.coverage?.to ?? 0) - 9 * DAY;
      entry.data = { ...data, records: data.records.filter(r => r.time >= from) };
    }
  }

  function planNext(job: Job, ts: number) {
    const next = (entry: Entry) => {
      const data = entry.data;
      if (data?.status === 'unsupported') return ts + 3_600_000;
      if (!data || data.status === 'error' || data.error) return ts + 60_000;
      if (!data.coverage || data.status === 'pending' || (data.backfillComplete === false
        && data.coverage.to - data.coverage.from < 8 * DAY)) return 0;
      const due = Math.min(data.nextRefreshAt ?? ts + PERPETUAL_FUNDING_REFRESH_MS, data.freshUntil ?? Infinity);
      return due <= ts ? 0 : due;
    };
    const due = Math.min(next(job.a), next(job.b));
    if (!due && ts - (job.pendingSince ?? ts) < 180_000) {
      job.pendingSince ??= ts;
      job.due = ts + SETTLED_POLL_MS;
    } else {
      job.pendingSince = undefined;
      job.due = due || ts + 60_000;
    }
  }

  // 限制等待回补的活跃配对，避免逐对登记挤出共享服务的 500 腿缓存。
  // 优先刷新已登记的批次，新增配额的一半留给全市场轮转。
  async function poll() {
    const ts = now();
    if (polling || stop.aborted || ts < nextPoll) return;
    const perp = source();
    if (!perp?.running() || !perp.fundingHistory) return;
    const pending: Job[] = [], fresh: Job[] = [], isolated: Job[] = [];
    let active = 0;
    for (const job of jobs.values()) {
      if (job.pendingSince !== undefined) active++;
      if (job.due <= ts) {
        if (job.isolate) isolated.push(job);
        else (job.pendingSince !== undefined ? pending : fresh).push(job);
      }
    }
    const oldest = (a: Job, b: Job) => a.checked - b.checked;
    const priority = (job: Job) => watched.has(job.a.leg.assetKey) ? 2 : visible.has(job.a.leg.assetKey) ? 1 : 0;
    const batch = pending.sort(oldest).slice(0, fresh.length && active < BATCH_SIZE * ACTIVE_BATCHES ? 20 : BATCH_SIZE);
    const room = Math.min(BATCH_SIZE - batch.length, BATCH_SIZE * ACTIVE_BATCHES - active);
    if (room > 0) {
      fresh.sort(oldest);
      const top = fresh.filter(priority).sort((a, b) => priority(b) - priority(a)).slice(0, Math.ceil(room / 2));
      const chosen = new Set(top);
      batch.push(...top, ...fresh.filter(job => !chosen.has(job)).slice(0, room - top.length));
    }
    if (!batch.length && !isolated.length) return;
    polling = true;
    nextPoll = ts + SETTLED_POLL_MS;
    async function refresh(group: Job[], reader: FundingArbPerpetualReader) {
      if (!group.length || stop.aborted) return;
      try {
        await readBatch(reader, group);
        for (const job of group) {
          job.checked = ts;
          job.isolate = false;
          planNext(job, ts);
        }
      } catch (error) {
        // 任一合约过期会使整批校验返回 400。后续每轮额外单查一对，避免长期拖累同批合约。
        for (const job of group) {
          job.checked = ts;
          job.pendingSince = undefined;
          job.isolate = (error as { status?: number })?.status === 400;
          job.due = ts + (job.isolate && group.length > 1 ? SETTLED_POLL_MS : 60_000);
        }
      }
    }
    try {
      await refresh(batch, perp);
      await refresh(isolated.sort(oldest).slice(0, 1), perp);
    } finally {
      polling = false;
    }
  }

  // 仅详情页在没有同 base 辅助腿或没有批量读取器时才直接查询单腿。
  async function direct(perp: FundingArbPerpetualReader, entry: Entry, signal?: AbortSignal) {
    const ts = now();
    if ((entry.directUntil ?? 0) > ts) return;
    const id = entry.serial = ++serial;
    const leg = entry.leg;
    const combined = anySignal([stop, signal], 8_000);
    const from = ts - 8 * DAY, mid = ts - 4 * DAY;
    const read = (start: number, end: number) => perp.legFunding!(leg.venue, leg.contractSymbol,
      { from: start, to: end }, combined, leg.historyIdentity ?? undefined, leg.listedAt);
    let result;
    try {
      if (!perp.legFunding) throw Object.assign(Error(), { code: 'UNSUPPORTED' });
      result = await untilAborted(Promise.all([read(from, mid), read(mid + 1, ts)]), combined);
    } catch (error) {
      if (stop.aborted || signal?.aborted || entry.serial !== id || entries.get(entry.key) !== entry) return;
      const unsupported = (error as { code?: string })?.code === 'UNSUPPORTED';
      entry.directUntil = ts + (unsupported ? PERPETUAL_FUNDING_REFRESH_MS : 60_000);
      entry.data = {
        key: entry.key, exchange: leg.venue, symbol: leg.contractSymbol, identity: leg.historyIdentity ?? entry.key,
        status: unsupported ? 'unsupported' : 'error', coverage: null, records: [], fetchedAt: null,
        error: unsupported ? '该合约暂不支持单腿已结算查询' : '单腿已结算历史读取失败，稍后重试',
      };
      return;
    }
    const [older, newer] = result;
    if (combined.aborted || !perp.running() || entry.serial !== id || entries.get(entry.key) !== entry) return;
    const records = [...older, ...newer].filter(r => r.time >= (leg.listedAt ?? 0)).sort((a, b) => a.time - b.time);
    entry.directUntil = ts + PERPETUAL_FUNDING_REFRESH_MS;
    entry.data = {
      key: entry.key, exchange: leg.venue, symbol: leg.contractSymbol, identity: leg.historyIdentity ?? entry.key,
      listedAt: leg.listedAt, coverage: { from: Math.max(from, leg.listedAt ?? 0), to: ts }, records,
      schedule: settlementSchedule(records, leg.intervalHours, (leg.nextFundingAt ?? 0) > ts ? leg.nextFundingAt : null),
      status: 'ready', error: '', fetchedAt: ts, freshUntil: entry.directUntil,
    };
  }

  async function detail(long: FundingArbVenueLeg, short: FundingArbVenueLeg, signal?: AbortSignal): Promise<FundingArbSettledSummaryView> {
    const perp = source();
    const a = entries.get(keyOf(long)), b = entries.get(keyOf(short));
    let failed = false;
    if (perp?.running() && !stop.aborted) {
      const batch: Pick<Job, 'a' | 'b'>[] = [];
      const singles: Entry[] = [];
      for (const entry of [a, b]) {
        if (!entry || batch.some(pair => pair.b === entry)) continue;
        const helper = [a, b].find(other => other && other !== entry && other.leg.monitorBase === entry.leg.monitorBase)
          ?? [...entries.values()].find(other => other !== entry && other.leg.assetKey === entry.leg.assetKey && other.leg.monitorBase === entry.leg.monitorBase);
        if (helper && perp.fundingHistory) batch.push({ a: entry, b: helper });
        else singles.push(entry);
      }
      const reads = singles.map(entry => direct(perp, entry, signal));
      if (batch.length) reads.push(readBatch(perp, batch, signal));
      const results = await Promise.allSettled(reads);
      failed = results.some(result => result.status === 'rejected');
    }
    const ts = now();
    const running = !!perp?.running() && !stop.aborted;
    const left = running && a?.leg === long ? a.data : undefined;
    const right = running && b?.leg === short ? b.data : undefined;
    // 异常腿可能保留很早的 coverage，不能据此截掉另一腿最近的有效结算。
    const end = left?.status === 'ready' && right?.status === 'ready' && left.coverage && right.coverage
      && isFresh(left, ts) && isFresh(right, ts) ? Math.min(left.coverage.to, right.coverage.to) : null;
    const longView = legView(long, left, end ?? left?.coverage?.to ?? ts, running, ts);
    const shortView = legView(short, right, end ?? right?.coverage?.to ?? ts, running, ts);
    const d = total(left, right, 24, ts), d3 = total(left, right, 72, ts), d7 = total(left, right, 168, ts);
    const views = [longView, shortView];
    let status: FundingArbSettledSummaryView['status'] = 'ready';
    let note = '按双腿共同截止时间累计实际结算费率，净收益为空腿减多腿。';
    if (!running) {
      status = 'unavailable';
      note = '行情监控永续采集未运行，暂无法核验交易所已结算资金费。';
    } else if (failed || views.some(v => v.status === 'error')) {
      status = 'partial';
      note = '已结算历史读取失败，仅保留可用数据。';
    } else if (views.some(v => v.status === 'unsupported')) {
      status = views.every(v => v.status === 'unsupported') ? 'unsupported' : 'partial';
      note = '部分场所暂不支持已结算历史，组合均值参考本地采样。';
    } else if (views.some(v => v.status === 'pending')) {
      status = 'pending';
      note = '交易所已结算历史正在后台回补。';
    } else if ([d, d3, d7].some(t => t?.status !== 'ready')) {
      status = 'partial';
      note = '仅对覆盖完整、无缺口且未过期的窗口计算净年化。';
    }
    return {
      status, note, long: longView, short: shortView,
      net24hPct: d?.netPercent ?? null, net3dPct: d3?.netPercent ?? null, net7dPct: d7?.netPercent ?? null,
      netAnn24h: annualized(d), netAnn3d: annualized(d3), netAnn7d: annualized(d7),
    };
  }

  return {
    sync, poll, lookup, detail,
    prioritize(rows: readonly { assetKey: string }[]) {
      visible = new Set(rows.map(row => row.assetKey));
    },
  };
}
