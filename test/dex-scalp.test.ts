// Entropy 单边剥头皮回测（docs/dexspread.md 第 35 节）：取价规则、开平仓与反手、参数校验、工作线程读录制库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { varLighterViews } from '../src/dex/host.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { DEFAULT_SCALP_TRAIL_BPS, SCALP_HOURS_MAX, SCALP_SRC_AHEAD_MS, SCALP_SRC_ROWS_MIN, SCALP_STALE_MS, exchangeAxis, loadScalpLiveConfig, runScalp, scalpRequest, scalpTop, type ScalpLeg, type ScalpParams } from '../src/varlighter/scalp.ts';
import { readLeg, scalpJob, type ScalpJob } from '../src/varlighter/scalp-worker.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { TICK_SEQ, openTickStore } from '../src/varlighter/tick-store.ts';
import type { ScalpView } from '../src/varlighter/views.ts';

const T0 = 1_700_000_000_000;
const fix = (value: number) => Math.round(value * 1e6) / 1e6;
type Row = [t: number, mid: number | null];
/** 逐笔：每行 [时刻（相对 T0）, 中间价]，买卖价各差 0.01；中间价为 null 是断点。 */
function leg(rows: readonly Row[]): ScalpLeg {
  const n = rows.length, out: ScalpLeg = { t: new Float64Array(n), bid: new Float64Array(n), ask: new Float64Array(n), n };
  rows.forEach(([t, mid], i) => { out.t[i] = T0 + t; out.bid[i] = mid === null ? Number.NaN : fix(mid - 0.01); out.ask[i] = mid === null ? Number.NaN : fix(mid + 0.01); });
  return out;
}
const P: ScalpParams = { triggerBps: 8, exitBps: 8, windowMs: 1000, latencyMs: 700, limitBps: 2, followShare: 0.5, exit: 'reverse', maxHoldSec: 300, notionalUsd: 1000, feeBps: 0.2 };
// 领先腿 10s 时涨 10 基点，40s 时跌 12 基点；Entropy 11s 才跟上涨、41s 才跟下跌。
const LEAD: Row[] = [[0, 100], [10_000, 100.1], [40_000, 99.98], [60_000, 99.98]];
const ENT: Row[] = [[0, 100], [11_000, 100.1], [41_000, 99.98], [60_000, 99.98]];
const run = (over: Partial<ScalpParams>, lead = LEAD, ent = ENT, to = 70_000) => runScalp('lighter:X|entropy:X', { lead: 'lighter:X', entropy: 'entropy:X' }, leg(lead), leg(ent), T0, T0 + to, { ...P, ...over });
const near = (actual: number, expected: number, label: string) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} ≠ ${expected}`);

test('取价：断点、断点之前那一段、最后一行太旧都算不知道', () => {
  const l = leg([[0, 100], [1_000, 101], [2_000, null], [3_000, 102]]);
  assert.equal(scalpTop(l, T0 - 1), null, '第一行之前');
  assert.deepEqual(scalpTop(l, T0 + 500), { bid: 99.99, ask: 100.01, mid: 100 });
  assert.equal(scalpTop(l, T0 + 1_500), null, '下一行是断点：这一段不知道');
  assert.equal(scalpTop(l, T0 + 2_500), null, '断点本身');
  assert.equal(scalpTop(l, T0 + 3_000)!.mid, 102);
  assert.equal(scalpTop(l, T0 + 3_000 + SCALP_STALE_MS)!.mid, 102);
  assert.equal(scalpTop(l, T0 + 3_001 + SCALP_STALE_MS), null, '最后一行超过 65 秒');
});

test('反向触发就平：按延迟后的对价开平，扣两边手续费', () => {
  const r = run({});
  assert.equal(r.summary.sent, 1); assert.equal(r.summary.filled, 1); assert.equal(r.trades.length, 1);
  const [trade] = r.trades;
  assert.deepEqual([trade!.side, trade!.how, trade!.openedAt, trade!.closedAt, trade!.entry, trade!.exit], ['long', 'reverse', T0 + 10_700, T0 + 40_700, 100.01, 100.09]);
  near(trade!.netBps, (100.09 - 100.01) / 100.01 * 1e4 - 0.4, '每笔基点');
  near(r.summary.netUsd, trade!.netBps / 10, '名义 1000 美元');
  assert.deepEqual(r.summary.byHow.reverse, { trades: 1, netUsd: r.summary.netUsd });
  assert.equal(r.summary.halves[0].trades + r.summary.halves[1].trades, 1);
  assert.equal(r.equity.length, 1);
});

test('Entropy 已经跟上就不开；mirror 要求 Entropy 没跟上才平', () => {
  // Entropy 与领先腿同时涨：已跟上，不开。
  assert.equal(run({}, LEAD, [[0, 100], [10_000, 100.1], [40_000, 99.98], [60_000, 99.98]]).summary.sent, 0);
  // 下跌时 Entropy 已跟：mirror 不平，到期末按回放终点 to 的一档平掉。
  const r = run({ exit: 'mirror' }, LEAD, [[0, 100], [11_000, 100.1], [40_000, 99.98], [60_000, 99.98]]);
  assert.deepEqual(r.trades.map(trade => trade.how), ['end']);
  assert.deepEqual([r.trades[0]!.closedAt, r.trades[0]!.exit], [T0 + 70_000, 99.97]);
  // 终点前 latencyMs 内的信号不再处理（撮合会落在 to 之后），持仓留到期末。
  assert.deepEqual(run({}, LEAD, ENT, 40_500).trades.map(trade => [trade.how, trade.closedAt]), [['end', T0 + 40_500]]);
});

test('IOC 没成交：撮合时对价越过限价', () => {
  const jumped: Row[] = [[0, 100], [10_500, 100.1], [41_000, 99.98], [60_000, 99.98]];
  const r = run({}, LEAD, jumped, 30_000);
  assert.deepEqual([r.summary.sent, r.summary.filled, r.trades.length], [1, 0, 0]);
  // 限价放宽到越过的幅度就成交。
  assert.equal(run({ limitBps: 10 }, LEAD, jumped, 30_000).summary.filled, 1);
});

test('反手：2 倍 IOC 成交则平旧开新，期末按回放终点的一档平', () => {
  const r = run({ exit: 'flip' });
  assert.deepEqual(r.trades.map(trade => [trade.how, trade.side]), [['flip', 'long'], ['end', 'short']]);
  assert.deepEqual([r.summary.flipSent, r.summary.flipFilled], [1, 1]);
  assert.equal(r.trades[1]!.entry, 100.09); assert.equal(r.trades[1]!.exit, 99.99);
  near(r.summary.withoutTop5Usd, 0, '只有两笔');
});

test('固定持有与最长持有：到时吃单平', () => {
  const r = run({ exit: 'hold', maxHoldSec: 5 });
  assert.deepEqual(r.trades.map(trade => [trade.how, trade.closedAt]), [['timeout', T0 + 40_700]], '持有期满后下一条领先腿逐笔时平');
});

test('不知道价的时刻不判断，计入 unknown', () => {
  const r = run({}, [[0, 100], [9_500, null], [10_000, 100.1], [40_000, 99.98], [60_000, 99.98]], ENT, 30_000);
  assert.equal(r.summary.sent, 0, '窗口起点落在断点之前那一段');
  assert.ok(r.summary.unknown >= 1);
  const gone = run({}, LEAD, [[0, 100], [11_000, 100.1], [12_000, null]], 70_000);
  assert.equal(gone.trades.length, 0); assert.equal(gone.summary.unclosed, true, '期末 Entropy 是断点：没能平掉');
});

test('参数：缺省补默认、平仓阈值随开仓阈值、手续费未知必须给、越界与未知字段被拒', () => {
  const fee = () => 0.25;
  const request = scalpRequest({ mode: 'scalp', symbol: 'binance:SNDKUSDT|entropy:SNDK', hours: 24, params: { triggerBps: 5 } }, fee);
  assert.deepEqual(request, { symbol: 'binance:SNDKUSDT|entropy:SNDK', hours: 24, params: { triggerBps: 5, exitBps: 5, windowMs: 1000, latencyMs: 700, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 1000, feeBps: 0.25, fillClock: 'exchange' } });
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { fillClock: 'local' } }, fee).params.fillClock, 'local');
  assert.throws(() => scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { fillClock: 'block' } }, fee), /撮合取价须为/);
  assert.throws(() => scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { fillClock: 1 } }, fee), /撮合取价须为/);
  const bad: [unknown, RegExp][] = [
    [{ mode: 'scalp', symbol: 'x', hours: 1 }, /配对键无效/], [{ mode: 'scalp', symbol: 'lighter:SNDK|entropy:SNDK', hours: 1 }, /仅支持 Binance/],
    [{ mode: 'scalp', symbol: 'rh:NVDA|entropy:NVDA', hours: 1 }, /仅支持 Binance/], [{ mode: 'scalp', symbol: 'var:NVDA|entropy:NVDA', hours: 1 }, /仅支持 Binance/],
    [{ mode: 'scalp', symbol: 'binance:NVDAUSDT|xyz:NVDA', hours: 1 }, /仅支持 Binance/],
    [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: SCALP_HOURS_MAX + 1 }, /1 到 72 小时/],
    [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, extra: 1 }, /未知字段 extra/], [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { foo: 1 } }, /未知字段 foo/],
    [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { exit: 'x' } }, /平仓方式/], [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { latencyMs: -1 } }, /下单延迟/],
    [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { followShare: 2 } }, /已跟上比例/],
    [{ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { trailBps: 0.2 } }, /回撤止盈阈值/],
    [null, /格式无效/],
  ];
  for (const [body, message] of bad) assert.throws(() => scalpRequest(body, fee), message);
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { exit: 'trail' } }, fee).params.trailBps, DEFAULT_SCALP_TRAIL_BPS);
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { exit: 'trail', trailBps: 5 } }, fee).params.trailBps, 5);
  assert.throws(() => scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1 }, () => null), /每边手续费（基点）未知/);
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { feeBps: 0 } }, () => null).params.feeBps, 0);
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { feeBps: -0.2592 } }, () => null).params.feeBps, -0.2592);
  assert.equal(scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { feeBps: -50 } }, () => null).params.feeBps, -50);
  assert.throws(() => scalpRequest({ mode: 'scalp', symbol: 'binance:AUSDT|entropy:A', hours: 1, params: { feeBps: -50.1 } }, () => null), /每边手续费（基点）须在 -50 到 50 之间/);
  // 负 feeBps（返佣超过实扣）在回测中按往返净返佣加回每笔 netBps
  const zeroFee = run({ feeBps: 0 });
  const negFee = run({ feeBps: -0.2592 });
  assert.equal(negFee.trades.length, zeroFee.trades.length);
  assert.ok(negFee.trades.length > 0);
  near(negFee.trades[0]!.netBps - zeroFee.trades[0]!.netBps, 0.5184, '负手续费往返加回 +0.5184 bps');
});

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send() { /* 不需要 */ }
  close() { this.readyState = 3; }
}

test('工作线程读录制库：按腿键与时段读逐笔，经同一个回测接口返回', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-scalp-'));
  const tickFile = path.join(dir, 'ticks.sqlite'), store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const engine = createVarLighterEngine({ store, tickStoreFile: tickFile, connect: () => new FakeSocket(), now: () => T0 + 70_000 });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const views = varLighterViews({ engine, error: null });
  const body = { mode: 'scalp', symbol: 'binance:SNDKUSDT|entropy:SNDK', hours: 1, params: { feeBps: 0.2, exit: 'reverse' } };
  const empty = await views.backtest(body) as ScalpView;
  assert.deepEqual([empty.lead.rows, empty.entropy.rows, empty.summary.trades, empty.summary.avgNetBps], [0, 0, 0, null], '还没录到东西：空结果，不报错');

  const ticks = openTickStore(tickFile);
  const rowsOf = (key: string, rows: Row[]) => rows.map(([at, mid]) => [key, (T0 + at) * TICK_SEQ, mid === null ? null : fix(mid - 0.01), mid === null ? null : fix(mid + 0.01)] as [string, number, number | null, number | null]);
  ticks.appendTicks([...rowsOf('binance:SNDKUSDT', LEAD), ...rowsOf('entropy:SNDK', ENT), ...rowsOf('binance:OTHERUSDT', [[10_000, 1]])]);
  ticks.close();

  const db = new DatabaseSync(tickFile, { readOnly: true });
  try {
    const read = readLeg(db, 'binance:SNDKUSDT', T0 + 5_000, T0 + 40_000);
    assert.deepEqual([...read.t], [T0 + 10_000, T0 + 40_000], '只读时段内、这条腿的行');
    assert.equal(readLeg(db, 'rh:SNDK', T0, T0 + 70_000).n, 0, '没录过的腿');
  } finally { db.close(); }

  const view = await views.backtest(body) as ScalpView;
  assert.equal(view.mode, 'scalp');
  assert.deepEqual([view.lead.leg, view.entropy.leg, view.lead.rows, view.entropy.rows], ['binance:SNDKUSDT', 'entropy:SNDK', 4, 4]);
  assert.deepEqual(view.trades.map(trade => [trade.side, trade.how, trade.entry, trade.exit]), [['long', 'reverse', 100.01, 100.09]]);
  assert.equal(view.truncated, false);
  // 严格拒绝非 Binance 领先配对（不再允许 entropy|lighter 或 lighter|rh 或 var|entropy）。
  await assert.rejects(Promise.resolve().then(() => views.backtest({ ...body, symbol: 'entropy:SNDK|lighter:SNDK' })), /仅支持 Binance/);
  await assert.rejects(Promise.resolve().then(() => views.backtest({ ...body, symbol: 'lighter:SNDK|rh:SNDK' })), /仅支持 Binance/);
  await assert.rejects(Promise.resolve().then(() => views.backtest({ ...body, symbol: 'var:SNDK|entropy:SNDK' })), /仅支持 Binance/);
  // 不带手续费：先报配对不对，而不是「手续费未知」。
  await assert.rejects(Promise.resolve().then(() => views.backtest({ mode: 'scalp', symbol: 'lighter:SNDK|rh:SNDK', hours: 1 })), /仅支持 Binance/);

  // 两条腿合计行数超过上限：拒绝并提示缩短，不读入内存。
  const job: ScalpJob = { file: tickFile, symbol: 'binance:SNDKUSDT|entropy:SNDK', leadLeg: 'binance:SNDKUSDT', entropyLeg: 'entropy:SNDK', from: T0, to: T0 + 70_000, params: { ...P } };
  assert.deepEqual(scalpJob(job, 7), { rejected: { code: 'range_too_large', message: '所选时段两条腿共 1 万行逐笔，超过 0.0007 万行上限，请缩短小时数', status: 400 } });
  assert.equal((scalpJob(job, 8) as ScalpView).summary.trades, 1);
  // 库文件在、表还没建（录制线程刚建好文件）：按暂时读不了答 503。
  const bare = path.join(dir, 'bare.sqlite'), raw = new DatabaseSync(bare);
  raw.exec('PRAGMA user_version = 1'); raw.close();
  assert.deepEqual(scalpJob({ ...job, file: bare }), { rejected: { code: 'ticks_unavailable', message: '逐笔录制库还没建好，稍后重试', status: 503 } });
});

test('trail 退出：多空双边单向追踪成交后领先峰值、忽略小回撤并在达阈值/超时/期末平仓', () => {
  // 多头：10s 领先涨 +12bp 触发做多，latency=500ms 成交在 10.5s（此时领先已走高到 100.16）；
  // 随后 11s 领先推高至 100.25（新高），11.5s 小回撤 3bp 不平，12s 再创新高 100.30（peak 绝不放宽），
  // 13s 自 100.30 回撤 7bp（100.22979 < 100.30*(1-6bp)）触发 trail，并于 13.5s 吃单平仓。
  const longLead: Row[] = [
    [0, 100],
    [10_000, 100.12],
    [10_500, 100.16],
    [11_000, 100.25],
    [11_500, 100.22],
    [12_000, 100.30],
    [13_000, 100.22],
    [20_000, 100.22],
  ];
  // 刻意在持仓期省略 Entropy 中间行，验证 trail 判断不依赖持仓期 Entropy a0/e0 连续报价。
  const longEnt: Row[] = [[0, 100], [10_500, 100.01], [13_500, 100.21], [25_000, 100.21]];
  const longRes = run({ exit: 'trail', trailBps: 6, triggerBps: 8, latencyMs: 500, windowMs: 1000, maxHoldSec: 30 }, longLead, longEnt, 30_000);
  assert.equal(longRes.trades.length, 1);
  assert.deepEqual([longRes.trades[0]!.side, longRes.trades[0]!.how, longRes.trades[0]!.openedAt, longRes.trades[0]!.closedAt], ['long', 'trail', T0 + 10_500, T0 + 13_500]);
  assert.deepEqual(longRes.summary.byHow.trail, { trades: 1, netUsd: longRes.summary.netUsd });

  // 验证 peak 使用的是成交时刻 10.5s 的领先价（100.16）而非信号时刻（100.12）：
  // 10.8s 领先回落到 100.09（距 100.16 回撤 6.99bp >= 6bp，距 100.12 仅 3bp），必须能按 100.16 峰值触发平仓。
  const peakInitLead: Row[] = [[0, 100], [10_000, 100.12], [10_500, 100.16], [10_800, 100.09], [20_000, 100.09]];
  const peakInitEnt: Row[] = [[0, 100], [10_500, 100.01], [11_300, 100.08], [20_000, 100.08]];
  const peakInitRes = run({ exit: 'trail', trailBps: 6, triggerBps: 8, latencyMs: 500, windowMs: 1000, maxHoldSec: 30 }, peakInitLead, peakInitEnt, 25_000);
  assert.deepEqual([peakInitRes.trades[0]!.how, peakInitRes.trades[0]!.closedAt], ['trail', T0 + 11_300]);

  // 空头：跌 12bp 开空，持续追踪更低 trough，反弹 >= trailBps 时平仓。
  const shortLead: Row[] = [[0, 100], [10_000, 99.88], [10_500, 99.85], [11_000, 99.70], [11_500, 99.74], [12_000, 99.80], [20_000, 99.80]];
  const shortEnt: Row[] = [[0, 100], [10_500, 99.99], [12_500, 99.82], [25_000, 99.82]];
  const shortRes = run({ exit: 'trail', trailBps: 6, triggerBps: 8, latencyMs: 500, windowMs: 1000, maxHoldSec: 30 }, shortLead, shortEnt, 30_000);
  assert.deepEqual([shortRes.trades[0]!.side, shortRes.trades[0]!.how, shortRes.trades[0]!.closedAt], ['short', 'trail', T0 + 12_500]);

  // 一直横盘不回撤则由 maxHoldSec 兜底超时平仓；期间遇到领先断点时计入 unknown 不损坏峰值也不误平。
  const flatLead: Row[] = [[0, 100], [10_000, 100.12], [10_500, 100.15], [12_000, null], [13_000, 100.15], [16_000, 100.14], [25_000, 100.14]];
  const flatEnt: Row[] = [[0, 100], [10_500, 100.01], [16_500, 100.12], [25_000, 100.12]];
  const timeoutRes = run({ exit: 'trail', trailBps: 6, triggerBps: 8, latencyMs: 500, windowMs: 1000, maxHoldSec: 5 }, flatLead, flatEnt, 25_000);
  assert.deepEqual([timeoutRes.trades[0]!.how, timeoutRes.trades[0]!.closedAt], ['timeout', T0 + 16_500]);
  assert.ok(timeoutRes.summary.unknown >= 1);

  // 开仓撮合时刻 10.5s 恰好落在领先断点，应回退信号时刻领先价 100.12 作为初始峰值，且直到回放终点未回撤则按 end 期末平仓。
  const fallbackEndLead: Row[] = [[0, 100], [10_000, 100.12], [10_300, 100.12], [10_500, null], [12_000, 100.07], [20_000, 100.07]];
  const fallbackEndEnt: Row[] = [[0, 100], [10_500, 100.01], [20_000, 100.06]];
  const fallbackEndRes = run({ exit: 'trail', trailBps: 6, triggerBps: 8, latencyMs: 500, windowMs: 1000, maxHoldSec: 60 }, fallbackEndLead, fallbackEndEnt, 20_000);
  assert.deepEqual([fallbackEndRes.trades[0]!.how, fallbackEndRes.trades[0]!.closedAt], ['end', T0 + 20_000]);
});

// ---- 按交易所时间取撮合价（docs/dexspread.md 第 64 节）----
const NO = Number.NaN;
/** 给一条腿加上交易所时间轴：src 为每行的交易所时刻（相对 T0），null 表示这一行没有。 */
function withAxis(base: ScalpLeg, src: readonly (number | null)[]): ScalpLeg {
  const axis = exchangeAxis(base.t, Float64Array.from(src, value => value === null ? NO : T0 + value), base.n, 1);
  return axis.x ? { ...base, x: axis.x, srcRows: axis.srcRows, lagMs: axis.lagMs } : { ...base, srcRows: axis.srcRows, lagMs: null };
}

test('交易所时间轴：有来源时间的行用它，没有的行按滞后中位数估，时间轴不回退，一行都没有时为空', () => {
  const t = Float64Array.from([1_000, 2_000, 3_000, 3_100, 4_000, 5_000]);
  // 滞后 300、100、250 → 中位 250；第 2 行没有来源时间按 2_000 − 250；第 4 行的来源时间比上一行早，取上一行的值。
  const axis = exchangeAxis(t, Float64Array.from([700, NO, 2_900, 2_850, NO, NO]), 6, 1);
  assert.deepEqual([axis.srcRows, axis.lagMs], [3, 250]);
  assert.deepEqual([...axis.x!], [700, 1_750, 2_900, 2_900, 3_750, 4_750]);
  const none = { x: null, srcRows: 0, lagMs: null };
  assert.deepEqual(exchangeAxis(t, Float64Array.from([NO, NO, NO, NO, NO, NO]), 6, 1), none);
  assert.deepEqual(exchangeAxis(new Float64Array(0), new Float64Array(0), 0, 1), none);
  // 只看前 n 行：后面的不计。
  assert.deepEqual(exchangeAxis(t, Float64Array.from([NO, NO, 2_900, NO, NO, NO]), 2, 1), none);
  // 带来源时间的行不到下限：不建轴，行数如实回报（缺省下限 SCALP_SRC_ROWS_MIN）。
  assert.deepEqual(exchangeAxis(t, Float64Array.from([700, NO, 2_900, 2_850, NO, NO]), 6), { x: null, srcRows: 3, lagMs: null });
  assert.deepEqual(exchangeAxis(t, Float64Array.from([700, NO, 2_900, 2_850, NO, NO]), 6, 4), { x: null, srcRows: 3, lagMs: null });
  assert.ok(SCALP_SRC_ROWS_MIN > 3);
  // 来源时间超前本机时刻太多的行当作没有：否则不回退的时间轴会把后面的行都钉在它的时刻上。
  const ahead = exchangeAxis(t, Float64Array.from([700, 2_000 + SCALP_SRC_AHEAD_MS + 1, 2_900, 2_850, NO, 5_000 + SCALP_SRC_AHEAD_MS]), 6, 1);
  assert.deepEqual([ahead.srcRows, ahead.lagMs, [...ahead.x!]], [4, 250, [700, 1_750, 2_900, 2_900, 3_750, 5_000 + SCALP_SRC_AHEAD_MS]]);
});

test('按交易所时间取价：断点、断点之前那一段、最后一行太旧的规则换到交易所时间轴上', () => {
  // 本机 0s、1s 有价，2s 断点，3s 恢复；每行的交易所时间早 300 毫秒，断点行没有来源时间。
  const l = withAxis(leg([[0, 100], [1_000, 101], [2_000, null], [3_000, 102]]), [-300, 700, null, 2_700]);
  assert.deepEqual([...l.x!].map(value => value - T0), [-300, 700, 1_700, 2_700]);
  assert.equal(scalpTop(l, T0 - 301, l.x), null, '第一行的交易所时间之前');
  assert.equal(scalpTop(l, T0 + 699, l.x)!.mid, 100);
  assert.equal(scalpTop(l, T0 + 700, l.x), null, '下一行是断点：这一段不知道');
  assert.equal(scalpTop(l, T0 + 1_700, l.x), null, '断点本身');
  assert.equal(scalpTop(l, T0 + 2_699, l.x), null);
  assert.equal(scalpTop(l, T0 + 2_700, l.x)!.mid, 102, '本机 3s 才收到的行，交易所时间 2.7s 起就算数');
  assert.equal(scalpTop(l, T0 + 2_700, l.t), null, '本机时间轴上 2.7s 还在断点里');
  assert.equal(scalpTop(l, T0 + 2_700 + SCALP_STALE_MS, l.x)!.mid, 102);
  assert.equal(scalpTop(l, T0 + 2_700 + SCALP_STALE_MS + 1, l.x), null, '最后一行太旧按交易所时间算');
});

test('按交易所时间取撮合价：行情晚到时本机口径以为能成交的 IOC，实际撮合时对价已越过限价', () => {
  // 领先腿 10s 涨 10 基点；Entropy 链上 10.6s 就跟上了，本机 10.9s 才收到（滞后 300 毫秒）。700 毫秒延迟的单 10.7s 撮合。
  const ent = leg([[0, 100], [10_900, 100.1], [41_000, 99.98], [60_000, 99.98]]);
  const stamped = withAxis(ent, [-300, 10_600, 40_700, 59_700]);
  assert.deepEqual([stamped.srcRows, stamped.lagMs], [4, 300]);
  const go = (entLeg: ScalpLeg, over: Partial<ScalpParams>) => runScalp('binance:XUSDT|entropy:X', { lead: 'binance:XUSDT', entropy: 'entropy:X' }, leg(LEAD), entLeg, T0, T0 + 70_000, { ...P, ...over });
  const local = go(stamped, { fillClock: 'local' });
  assert.deepEqual([local.clock.used, local.summary.sent, local.summary.filled, local.trades[0]!.entry], ['local', 1, 1, 100.01], '旧口径：10.7s 时本机还只看到旧价，算成交');
  const exchange = go(stamped, { fillClock: 'exchange' });
  assert.deepEqual([exchange.clock, exchange.summary.sent, exchange.summary.filled, exchange.trades.length], [{ used: 'exchange', srcRows: 4, lagMs: 300 }, 2, 0, 0], '交易所口径：10s 与 40s 两次发单，撮合时链上都已是新价，越过限价不成交');
  // 信号仍按本机接收时刻判断。放宽限价后按撮合时链上的对价成交。
  const loose = go(stamped, { fillClock: 'exchange', limitBps: 12 });
  assert.deepEqual([loose.summary.filled, loose.trades[0]!.entry], [1, 100.11]);
  // 平仓同样按交易所时间：40s 反向触发，40.7s 撮合时链上已是 99.98（本机 41s 才收到）。
  assert.equal(loose.trades[0]!.exit, 99.97);
  assert.equal(go(stamped, { fillClock: 'local', limitBps: 12 }).trades[0]!.exit, 100.09, '旧口径平在还没更新的旧价上');
  // 反手与到时平仓同样按交易所时间：40s 反手的 2 倍 IOC 在 40.7s 撮合，链上已是 99.98，成交在 99.97 而不是本机看到的 100.09。
  const flip = go(stamped, { fillClock: 'exchange', limitBps: 12, exit: 'flip' });
  assert.deepEqual([flip.summary.flipSent, flip.summary.flipFilled, flip.trades[0]!.how, flip.trades[0]!.exit, flip.trades[1]!.side, flip.trades[1]!.entry], [1, 1, 'flip', 99.97, 'short', 99.97]);
  assert.equal(go(stamped, { fillClock: 'local', limitBps: 12, exit: 'flip' }).trades[0]!.exit, 100.09);
  const timeout = go(stamped, { fillClock: 'exchange', limitBps: 12, exit: 'hold', maxHoldSec: 29 });
  assert.deepEqual([timeout.trades[0]!.how, timeout.trades[0]!.exit], ['timeout', 99.97], '40s 那行到时，40.7s 撮合按链上的 99.98');
  assert.equal(go(stamped, { fillClock: 'local', limitBps: 12, exit: 'hold', maxHoldSec: 29 }).trades[0]!.exit, 100.09);
  // 请求了交易所口径但这条腿没有时间轴（整段没有来源时间）：退回本机口径并如实回报。
  const none = go(withAxis(ent, [null, null, null, null]), { fillClock: 'exchange' });
  assert.deepEqual([none.clock, none.summary.filled], [{ used: 'local', srcRows: 0, lagMs: null }, 1]);
  // 不带 fillClock 的调用方（缺省）保持原口径，即使腿上有时间轴。
  assert.deepEqual([go(stamped, {}).clock.used, go(stamped, {}).summary.filled], ['local', 1]);
});

test('工作线程按交易所时间读库：带来源时间的行建时间轴，没有 src_ms 列的旧库与没有来源时间的时段退回本机口径', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-dex-scalp-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ticks.sqlite'), ticks = openTickStore(file);
  const top = (mid: number) => [fix(mid - 0.01), fix(mid + 0.01)] as const;
  // 回放区间之前先有 SCALP_SRC_ROWS_MIN 行带来源时间的 Entropy 行（滞后都是 300 毫秒），够建时间轴。
  const warm = Array.from({ length: SCALP_SRC_ROWS_MIN }, (_, index) => T0 - 40_000 + index * 1_000);
  ticks.appendTicks([
    ...warm.map(at => ['entropy:X', at * TICK_SEQ, ...top(100), null, null, at - 300] as const),
    ...LEAD.map(([at, mid]) => ['binance:XUSDT', (T0 + at) * TICK_SEQ, ...top(mid!), null, null, T0 + at - 4] as const),
    ['entropy:X', T0 * TICK_SEQ, ...top(100), null, null, T0 - 300],
    ['entropy:X', (T0 + 10_900) * TICK_SEQ, ...top(100.1), null, null, T0 + 10_600],
    ['entropy:X', (T0 + 41_000) * TICK_SEQ, ...top(99.98)], // 每秒核对补的行：没有来源时间
    ['entropy:X', (T0 + 60_000) * TICK_SEQ, ...top(99.98), null, null, T0 + 59_700],
  ] as unknown as Parameters<typeof ticks.appendTicks>[0]);
  ticks.close();
  const job: ScalpJob = { file, symbol: 'binance:XUSDT|entropy:X', leadLeg: 'binance:XUSDT', entropyLeg: 'entropy:X', from: T0, to: T0 + 70_000, params: { ...P, fillClock: 'exchange' } };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = readLeg(db, 'entropy:X', T0 - 66_000, T0 + 70_000, true);
    assert.deepEqual([read.n, read.srcRows, read.lagMs, [...read.x!.slice(-4)]], [SCALP_SRC_ROWS_MIN + 4, SCALP_SRC_ROWS_MIN + 3, 300, [T0 - 300, T0 + 10_600, T0 + 40_700, T0 + 59_700]]);
    assert.equal(readLeg(db, 'entropy:X', T0 - 66_000, T0 + 70_000).x, undefined, '不要求时不读来源时间');
    const few = readLeg(db, 'entropy:X', T0 - 1_000, T0 + 70_000, true);
    assert.deepEqual([few.x, few.srcRows, few.lagMs], [undefined, 3, null], '带来源时间的行不到下限：不建轴');
  } finally { db.close(); }
  const exchange = scalpJob(job) as ScalpView;
  assert.deepEqual([exchange.params.fillClock, exchange.clock, exchange.summary.sent, exchange.summary.filled], ['exchange', { used: 'exchange', srcRows: SCALP_SRC_ROWS_MIN + 3, lagMs: 300 }, 2, 0]);
  const local = scalpJob({ ...job, params: { ...P, fillClock: 'local' } }) as ScalpView;
  assert.deepEqual([local.clock, local.summary.filled], [{ used: 'local', srcRows: 0, lagMs: null }, 1]);
  // 升级前录制线程没打开过的旧库：没有 src_ms 列，按全空读，不报错。
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE ticks DROP COLUMN src_ms'); raw.close();
  const legacy = scalpJob(job) as ScalpView;
  assert.deepEqual([legacy.clock, legacy.summary.sent, legacy.summary.filled], [{ used: 'local', srcRows: 0, lagMs: null }, 1, 1]);
});

test('R3 P2-23：loadScalpLiveConfig 限额损坏时强制关开关并标 limitsInvalid；runScalp 跳过仅量变同价行', () => {
  // 1) 磁盘 limits 损坏且 raw.on=true -> 强制关开关，防止以默认值静默放宽限额实盘开仓
  const corrupted = loadScalpLiveConfig({ on: true, limits: { maxNotionalUsd: 'corrupt', maxOpen: -5 } });
  assert.equal(corrupted.limitsInvalid, true);
  assert.equal(corrupted.forcedOff, true);
  assert.equal(corrupted.config.on, false);

  const validOn = loadScalpLiveConfig({ on: true, limits: { maxOpen: 2, maxNotionalUsd: 1000, dailyLossUsd: 50, maxConsecutiveErrors: 3, maxQuoteAgeSec: 5, requireGrowthMode: true } });
  assert.equal(validOn.limitsInvalid, false);
  assert.equal(validOn.forcedOff, false);
  assert.equal(validOn.config.on, true);

  // 2) 领先腿包含大量同价量变行（bid/ask 完全相同）：runScalp 不应在同一时刻区间重复产生多笔开仓/错失信号
  const leadWithVolOnly: Row[] = [
    [0, 100],
    [10_000, 100.1],
    [10_100, 100.1],
    [10_200, 100.1],
    [10_300, 100.1],
    [40_000, 99.98],
    [60_000, 99.98],
  ];
  const baseRes = run({ limitBps: 0.1 }, LEAD, ENT);
  const volRes = run({ limitBps: 0.1 }, leadWithVolOnly, ENT);
  assert.equal(volRes.summary.sent, baseRes.summary.sent, '同价量变行不应放大回测发单/未成交次数');
});
