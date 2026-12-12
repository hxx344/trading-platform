// 只消费服务器已经封口的事件，不在回放时访问平台、交易所或当前时刻的委托历史。
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { listSegments, readSegment } from './reference-spool.ts';
import { analyzeInventory } from './reference-inventory.ts';
import { replayReference } from './reference-replay.ts';
import type { ReferenceFill, ReferenceSample } from './reference-types.ts';

export function windowReport(dir: string, symbol: string, from: number, to: number) {
  if (![from, to].every(Number.isSafeInteger) || from < 0 || to <= from || to - from > 86_400_000
    || !/^[A-Za-z0-9._-]{1,32}$/.test(symbol)) throw Error('标的或时段无效，单次最多一天');
  const pair = 'xyz:' + symbol + '|entropy:' + symbol;
  const fills: ReferenceFill[] = [], samples: ReferenceSample[] = [], delays: number[] = [];
  const flags = new Map<string, boolean | null>(), seen = new Map<string, number>(), versions = new Set<number>();
  let unknownUpdates = 0;
  const xyzLatency: number[] = [], ioLatency: number[] = [];
  let gaps = 0, snapshots = 0, previous = -1;
  for (const name of listSegments(dir)) {
    const data = gunzipSync(readSegment(dir, name), { maxOutputLength: 3 * 1024 * 1024 });
    for (const line of data.toString('utf8').trimEnd().split('\n')) {
      const e = JSON.parse(line);
      const at = e.observedAt;
      if (!Number.isSafeInteger(at) || !Number.isSafeInteger(e.version)) throw Error('采集记录缺少时间或版本');
      if (at < from || at >= to) continue;
      if (at < previous) gaps++;
      previous = at;
      versions.add(e.version);
      if (e.kind === 'connect' || e.kind === 'disconnect' || (e.kind === 'gap' && (!e.symbol || e.symbol === pair))) {
        flags.clear(); gaps++; continue;
      }
      if (e.kind === 'sample' && e.symbol === pair) {
        if (at !== e.receivedAt || at !== e.t || !Number.isSafeInteger(e.aDepthAt) || !Number.isSafeInteger(e.bDepthAt)
          || !Number.isSafeInteger(e.aReceivedAt) || !Number.isSafeInteger(e.bReceivedAt)
          || Math.max(e.aReceivedAt, e.bReceivedAt) !== at || e.aDepthAt > e.aReceivedAt || e.bDepthAt > e.bReceivedAt) { gaps++; continue; }
        samples.push(e);
        xyzLatency.push(e.aReceivedAt - e.aDepthAt);
        ioLatency.push(e.bReceivedAt - e.bDepthAt);
        delays.push(at - Math.min(e.aDepthAt, e.bDepthAt));
        continue;
      }
      if (e.coin !== 'xyz:' + symbol && e.coin !== 'io:' + symbol) continue;
      const key = e.coin + ':' + e.oid;
      if (e.kind === 'fill' && e.isSnapshot !== false) { snapshots++; continue; }
      if (!Number.isSafeInteger(e.at) || e.at > at || at - e.at > 2000) { gaps++; continue; }
      if (e.kind === 'order') {
        if (typeof e.reduceOnly !== 'boolean') { unknownUpdates++; continue; }
        flags.set(key, flags.has(key) && flags.get(key) !== e.reduceOnly ? null : e.reduceOnly);
      } else if (e.kind === 'fill') {
        const id = e.coin + ':' + e.tid;
        if (seen.has(id)) {
          if (seen.get(id) !== e.at) gaps++;
          continue;
        }
        seen.set(id, e.at);
        // 双腿按接收时刻配对。晚到的 reduceOnly 标记不能为已发生的入场补证。
        fills.push({ ...e, at, reduceOnly: flags.get(key) ?? null });
      }
    }
  }
  const { events, summary } = analyzeInventory(fills, []);
  const stats = summary.bySymbol[symbol];
  const edges = !samples.length || samples[0].t - from > 2000 || to - samples.at(-1)!.t > 2000;
  const holes = samples.filter((s, i) => i && s.t - samples[i - 1].t > 2000).length;
  const incomplete = edges || holes > 0 || gaps > 0 || versions.size !== 1 || !stats || stats.unmatchedFills || stats.chainBreaks;
  function percentiles(values: number[]) {
    values.sort((a, b) => a - b);
    const p = (f: number) => values[Math.ceil(values.length * f) - 1] ?? null;
    return { p50: p(0.5), p95: p(0.95) };
  }
  const variants = [];
  for (const mode of ['direction', 'inventory', 'guarded'] as const) {
    for (const slipBps of [1, 3]) {
      const r = replayReference({ symbol, events, samples, funding: [], from, to, mode, clipUsd: 300,
        delayMs: 1, maxAgeMs: 2000, feeBps: 0.864, slipBps });
      const unknown = incomplete || (mode !== 'direction' && stats.orders.unknown);
      variants.push({ ...r, slipBps, netUsd: unknown ? null : r.netUsd, maxDrawdownUsd: unknown ? null : r.maxDrawdownUsd });
    }
  }
  return { symbol, from, to, versions: [...versions], snapshots, unknownUpdates, samples: samples.length, gaps, holes, edges,
    lagMs: percentiles(delays), xyzLagMs: percentiles(xyzLatency), ioLagMs: percentiles(ioLatency),
    orders: summary.orders, events: stats?.events, variants };
}

if (import.meta.main) {
  const [dir, symbol, from, to] = process.argv.slice(2);
  console.log(JSON.stringify(windowReport(resolve(dir), symbol, Number(from), Number(to))));
}
