import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFundingBookEngine, FundingBookError, type FundingBookEngine, type MarketSource, type SourceQuote } from '../src/fundingbook/engine.ts';
import { DEFAULT_SETTINGS, SettingsError, type Settings } from '../src/fundingbook/model.ts';
import { DAY, HOUR } from '../src/fundingbook/stats.ts';
import { openFundingBookStore, type FundingBookStore } from '../src/fundingbook/store.ts';
import type { PaperBook } from '../src/fundingbook/paper.ts';
import type { RoundView, StateView } from '../src/fundingbook/views.ts';
import { openFundingBook } from '../src/service/fundingbook.ts';
import { moduleReader } from './module-read-fixture.ts';
import { perpetualPriceIdentity } from '../src/vendor/perpetual-price-history.ts';
import { normalizePerpetualPriceCandles } from '../src/vendor/perpetual-price-reader.mjs';

const START = Date.UTC(2026, 0, 15, 12, 30);
// 每条腿的年化资金费（多头付为正）：Lighter 的 BTC 明显高，其余接近；ETH 各所几乎一样（没有息差）。
const APR: Record<string, Record<string, number>> = {
  lighter: { BTC: 0.10, ETH: 0.03 }, bybit: { BTC: 0.0144, ETH: 0.03 }, bitget: { BTC: 0.0283, ETH: 0.031 }, okx: { BTC: 0.02, ETH: 0.03 },
};
const PRICE: Record<string, number> = { BTC: 100_000, ETH: 3_000 };
const interval = (venue: string): number => venue === 'lighter' ? HOUR : 8 * HOUR;
const symbolOf = (venue: string, base: string): string => venue === 'lighter' ? base : venue === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;

/** 确定的伪随机小时收益：ETH 与 BTC 高度相关。 */
function closes(base: string, from: number, to: number): { time: number; close: number }[] {
  const points: { time: number; close: number }[] = [];
  for (let time = Math.floor(from / HOUR) * HOUR + HOUR; time <= to; time += HOUR) {
    const k = time / HOUR, common = Math.sin(k * 1.7) + Math.sin(k * 0.37), own = Math.sin(k * 2.9 + 1);
    const level = base === 'BTC' ? common : 1.2 * common + 0.3 * own;
    points.push({ time, close: PRICE[base]! * Math.exp(0.004 * level) });
  }
  return points;
}

interface FakeOptions {
  fail?: (venue: string, symbol: string) => boolean;
  price?: (venue: string, base: string) => number;
  onFunding?: (venue: string, range: { from: number; to: number }) => void;
  includeClose?: (base: string, time: number) => boolean;
}
function fakeMarket(clock: () => number, options: FakeOptions = {}) {
  const calls = { funding: 0, price: 0 };
  let running = true;
  /** 下一次资金费读取在途时调用 `hung`（它在里面保存参数，读取随即被中止）。 */
  let hung: ((signal: AbortSignal) => void) | null = null;
  const priceOf = (venue: string, base: string): number => options.price?.(venue, base) ?? PRICE[base]!;
  const quotes = (): SourceQuote[] => Object.keys(APR).flatMap(venue => Object.keys(PRICE).map((base): SourceQuote => ({
    exchange: venue, symbol: symbolOf(venue, base), base, quoteCurrency: venue === 'lighter' ? 'USDC' : 'USDT',
    bid: priceOf(venue, base) - 1, ask: priceOf(venue, base) + 1, mark: priceOf(venue, base), last: priceOf(venue, base),
    fundingRate: APR[venue]![base]! / 8760 * interval(venue) / HOUR, fundingIntervalHours: interval(venue) / HOUR,
  })));
  const baseOf = (symbol: string): string => symbol.startsWith('BTC') ? 'BTC' : 'ETH';
  const source: MarketSource = {
    running: () => running,
    quotes,
    async funding(venue, symbol, range, signal) {
      calls.funding += 1;
      options.onFunding?.(venue, range);
      if (hung) {
        const check = hung; hung = null;
        await Promise.resolve();
        check(signal);
        throw signal.reason ?? new Error('读取没有被中止');
      }
      assert.ok(range.to <= clock() && range.from <= range.to, '资金费查询范围不能越过现在');
      assert.ok(range.to - range.from <= (venue === 'bitget' ? 32 : 4) * DAY, `${venue} 的资金费一次查询超过了读取器允许的长度`);
      if (options.fail?.(venue, symbol)) throw new Error('场所没有应答');
      const step = interval(venue), rate = APR[venue]![baseOf(symbol)]! / 8760 * step / HOUR, records = [];
      for (let time = Math.ceil(range.from / step) * step; time <= range.to; time += step) records.push({ time, rate });
      return records;
    },
    async price(venue, symbol, range) {
      calls.price += 1;
      assert.ok(range.from % HOUR === 0 && range.to % HOUR === 0 && range.to <= clock() && range.to - range.from <= 30 * DAY, '价格查询范围须为整点且不超过 30 天');
      const base = baseOf(symbol);
      return closes(base, range.from, range.to).filter(point => options.includeClose?.(base, point.time) ?? true);
    },
  };
  return { source, calls, stop: () => { running = false; }, hang: (check: (signal: AbortSignal) => void) => { hung = check; } };
}

const settingsFor = (patch: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), enabled: true, bases: ['BTC', 'ETH'], ...patch });

function harness(t: { after(fn: () => void): void }, options: FakeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fundingbook-'));
  const file = join(dir, 'fundingbook.sqlite'), store = openFundingBookStore(file);
  t.after(() => { try { store.close(); } catch { /* 已关 */ } rmSync(dir, { recursive: true, force: true }); });
  let time = START;
  const market = fakeMarket(() => time, options);
  const engine = createFundingBookEngine({ store, source: () => market.source, now: () => time });
  /** 跑循环直到条件满足；每次暂停算一轮，超过上限就失败。 */
  async function until(done: () => boolean, limit = 40): Promise<void> {
    let turns = 0;
    await engine.loop({ stopped: () => done() || turns >= limit, pause: async () => { turns += 1; } });
    assert.ok(done(), `循环 ${limit} 轮后条件仍未满足`);
  }
  return { engine, store, file, market, until, advance: (ms: number) => { time += ms; }, now: () => time };
}

async function oneTick(engine: FundingBookEngine): Promise<void> {
  let paused = false;
  await engine.loop({ stopped: () => paused, pause: async () => { paused = true; } });
}

test('组合当前年化和价格在两轮采集之间按原合约更新，结算、过期、停源不延用旧值', async t => {
  const h = harness(t);
  const quotes = h.market.source.quotes;
  let rate = 0.001, fundingAt = START, mark = 100_000, nextFundingAt = START + 1_000;
  h.market.source.quotes = () => quotes().map(q => q.exchange === 'lighter' && q.base === 'BTC'
    ? { ...q, fundingRate: rate, fundingAt, nextFundingAt, nextFundingAtUpdatedAt: START, mark }
    : q);
  h.engine.views.settings(settingsFor());
  await oneTick(h.engine);
  const leg = () => h.engine.views.state().legs.find(l => l.venue === 'lighter' && l.base === 'BTC')!;
  const initial = leg(), calls = { ...h.market.calls };
  assert.equal(initial.currentApr, 8.76);
  h.advance(1_000);
  assert.equal(leg().currentApr, null);
  nextFundingAt += 3_600_000;
  fundingAt = START + 500;
  assert.equal(leg().currentApr, null, '迟到的上期增量不续期');
  rate = 0;
  fundingAt = h.now();
  mark = 101_000;
  const fresh = leg();
  assert.deepEqual([fresh.currentApr, fresh.price, fresh.adjustedApr], [0, 101_000, initial.adjustedApr]);
  assert.equal(initial.price, 100_000, '保留已发布视图');
  h.advance(300_001);
  assert.equal(leg().currentApr, null);
  fundingAt = h.now();
  rate = -0.0005;
  assert.equal(leg().currentApr, -4.38);
  h.market.stop();
  assert.deepEqual([leg().currentApr, leg().price], [null, null]);
  assert.deepEqual(h.market.calls, calls, '只读视图不触发历史回补或规划');
});

test('读取在保存参数或重置模拟盘后仍成功返回，旧数据和成功覆盖都不写入', async t => {
  for (const kind of ['funding', 'price'] as const) {
    const h = harness(t);
    h.engine.views.settings(settingsFor());
    let coverageKey = '', dataKey = '';
    if (kind === 'funding') {
      h.market.source.funding = async (venue, symbol, range, signal) => {
        coverageKey = `funding:${venue}:${symbol}`; dataKey = `${venue}:${symbol}`;
        h.engine.views.settings(settingsFor({ horizonDays: 60 }));
        assert.ok(signal.aborted);
        return [{ time: range.to, rate: 0.123 }];
      };
    } else {
      h.market.source.price = async (venue, symbol, range, signal) => {
        dataKey = symbol.startsWith('BTC') ? 'BTC' : 'ETH';
        coverageKey = `price:${dataKey}:${venue}:${symbol}`;
        h.engine.views.reset({ confirm: true });
        assert.ok(signal.aborted);
        return [{ time: range.to, close: 123 }];
      };
    }
    await oneTick(h.engine);
    assert.ok(coverageKey);
    assert.equal(h.store.coverage(coverageKey), null);
    assert.deepEqual(kind === 'funding' ? h.store.funding(dataKey, 0) : h.store.prices(dataKey, 0), []);
    assert.deepEqual(h.engine.views.state().collect.errors, []);
  }
});

test('未启用时不采集也不规划', async t => {
  const { engine, market } = harness(t);
  let turns = 0;
  await engine.loop({ stopped: () => turns >= 3, pause: async () => { turns += 1; } });
  assert.equal(market.calls.funding + market.calls.price, 0);
  assert.equal(engine.views.state().round, null);
  assert.equal(engine.views.state().settings.enabled, false);
});

test('回补完成后规划一轮并记入模拟盘：在 Lighter 做空 BTC，各标的各账户合计为零', async t => {
  const { engine, until } = harness(t);
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  const state = engine.views.state();
  assert.equal(state.collect.done, state.collect.total);
  assert.deepEqual(state.collect.errors, []);
  assert.equal(state.legs.length, 8);
  const lighterBtc = state.legs.find(leg => leg.venue === 'lighter' && leg.base === 'BTC')!;
  assert.equal(lighterBtc.note, null);
  assert.ok(Math.abs(lighterBtc.adjustedApr! - 0.10) < 0.002, `调整均值应接近 10%，实际 ${lighterBtc.adjustedApr}`);
  assert.ok(lighterBtc.longApr !== null && lighterBtc.settlements > 200);
  assert.deepEqual(state.risk!.bases, ['BTC', 'ETH']);
  assert.ok(state.risk!.corr[0]![1]! > 0.8);

  const round = state.round!;
  assert.equal(round.applied, true);
  const lighter = round.accounts.find(account => account.id === 'lighter-1')!;
  const btc = lighter.positions.find(position => position.base === 'BTC')!;
  assert.ok(btc.notional < -10_000, `Lighter 的 BTC 应是空头，实际 ${btc.notional}`);
  for (const base of ['BTC', 'ETH']) {
    const net = round.accounts.reduce((sum, account) => sum + (account.positions.find(position => position.base === base)?.notional ?? 0), 0);
    assert.ok(Math.abs(net) < 1e-6, `${base} 各账户合计应为零，实际 ${net}`);
  }
  assert.ok(round.expectedApr !== null && round.expectedApr > 0.05, `预期年化应明显为正，实际 ${round.expectedApr}`);
  for (const account of round.accounts) if (account.distance !== null) assert.ok(account.distance >= state.settings.safetySigma - 1e-6, `${account.id} 的安全距离 ${account.distance} 低于下限`);
  assert.ok(round.accounts.reduce((sum, account) => sum + account.required, 0) <= round.capital * (1 - state.settings.reservePct / 100) + 1e-6);

  // 步骤顺序：第一轮没有减仓，划转在加仓之前。
  const kinds = round.steps.map(step => step.kind);
  assert.ok(kinds.includes('transfer') && kinds.lastIndexOf('transfer') < kinds.indexOf('order'));
  const book = state.book!;
  assert.ok(Math.abs(book.equity! - (10_000 - book.fees)) < 1e-6, '模拟盘权益应等于本金减手续费');
  assert.ok(book.fees > 0 && book.accounts.find(account => account.id === 'lighter-1')!.positions[0]!.qty < 0);
  assert.equal(state.rounds.length, 1);
  assert.deepEqual(engine.views.round(round.id), round);
});

for (const paperAuto of [false, true]) test(`模拟成交扣费后满足账户资金、风险预算与总名义上限（自动记账 ${paperAuto}）`, async t => {
  const h = harness(t, { price: venue => venue === 'lighter' ? 99_500 : 100_500 });
  const settings = settingsFor({
    bases: ['BTC'], capital: 1000, reservePct: 0, maxGrossLeverage: 4, minLegUsd: 50, horizonDays: 365, slippageBps: 100,
    accounts: DEFAULT_SETTINGS.accounts.slice(0, 2).map(account => ({ ...account, takerBps: 50 })), paperAuto,
  });
  h.engine.views.settings(settings);
  await oneTick(h.engine);
  const state = h.engine.views.state(), round = state.round!, book = state.book!;
  assert.ok(round, state.roundError ?? '本轮应生成规划');
  const cost = round.steps.filter(step => step.kind === 'order').reduce((sum, step) => sum + step.notional * 0.015, 0);
  assert.ok(cost > 50);
  const available = round.capital - cost;
  assert.ok(round.gross <= available * settings.maxGrossLeverage + 1e-6);
  assert.ok(round.required <= available + 1e-6);
  assert.ok(Math.abs(round.accounts.reduce((sum, account) => sum + account.equity, 0) - available) < 1e-6);
  for (const account of round.accounts) {
    assert.ok(account.equity >= account.required - 1e-6);
    const actual = book.accounts.find(row => row.id === account.id)!;
    if (paperAuto) {
      assert.equal(actual.equity, account.equity);
      assert.ok(Math.abs(actual.positions[0]!.qty - account.positions[0]!.qty) < 1e-12);
    } else assert.deepEqual(actual.positions, []);
  }
  assert.ok(Math.abs(book.fees - (paperAuto ? cost : 0)) < 1e-6);
});

for (const missing of [false, true]) test('资金费组合的真实规划经只读 HTTP 与 MCP 保留轮次、金额和可钻取的历史' + (missing ? '（一所缺失）' : ''), async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-read-fundingbook-')), now = () => START;
  const market = fakeMarket(now, { fail: venue => missing && venue === 'lighter' });
  const manager = openFundingBook(dir, () => market.source, { now }, { log() {} });
  t.after(() => { manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const p = await moduleReader(t, { fundingbook: manager.views }, ['portfolio']);
  const initial = await (await p.read('/api/fundingbook/state')).json() as StateView;
  assert.equal(initial.settings.enabled, false);
  manager.views.settings(settingsFor());
  let turns = 0, verified = false;
  await manager.loop({
    stopped: () => verified,
    async pause() {
      assert.ok(++turns <= 40, '测试行情应在 40 个采集周期内生成轮次');
      if ((manager.views.state() as StateView).round === null) return;
      const before = { ...market.calls };
      const response = await p.page('/api/fundingbook/state');
      assert.equal(response.status, 200);
      const page = await response.json() as StateView;
      const { id, capital } = page.rounds[0]!;
      assert.ok(id > 0 && capital > 0);
      const state = await p.tool<StateView>('module_state', { module: 'fundingbook', view: 'state' });
      assert.equal(state.collect.errors.some(text => text.includes('lighter')), missing);
      assert.equal(state.rounds[0]!.id, id);
      const round = await p.tool<RoundView>('module_state', { module: 'fundingbook', view: 'round', roundId: id });
      assert.equal(round.id, id);
      assert.equal(round.capital, capital);
      assert.ok(round.steps.length > 0);
      assert.equal((await p.read('/api/fundingbook/round?id=0')).status, 404);
      assert.deepEqual(market.calls, before);
      verified = true;
    },
  });
});

test('下一轮计入新结算的资金费，目标不变时不再出订单', async t => {
  const { engine, until, advance } = harness(t);
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  const first = engine.views.state().round!;
  advance(8 * HOUR + 60_000);
  await until(() => (engine.views.state().round?.id ?? 0) > first.id);
  const state = engine.views.state(), second = state.round!;
  assert.ok(state.book!.funding > 0, `空头收到的资金费应为正，实际 ${state.book!.funding}`);
  // 8 小时、10% 减 1.44%~2.83% 的息差：量级核对。
  const btc = Math.abs(first.accounts.find(account => account.id === 'lighter-1')!.positions.find(position => position.base === 'BTC')!.notional);
  assert.ok(state.book!.funding > btc * 0.06 * 8 / 8760 && state.book!.funding < btc * 0.11 * 9 / 8760, `资金费 ${state.book!.funding} 与仓位 ${btc} 的量级对不上`);
  assert.deepEqual(second.steps, [], '仓位已在目标上、各账户资金都够：不出订单也不划转');
});

test('一条腿读不到资金费时这条腿不参与，其余照常规划', async t => {
  const { engine, until } = harness(t, { fail: venue => venue === 'lighter' });
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  const state = engine.views.state();
  assert.ok(state.collect.errors.some(text => text.includes('lighter')));
  assert.match(state.legs.find(leg => leg.venue === 'lighter' && leg.base === 'BTC')!.note ?? '', /读取失败/);
  assert.equal(state.round!.accounts.find(account => account.id === 'lighter-1')!.positions.length, 0);
});

test('已上市合约的旧空段跨重启轮流回补，只撤下覆盖缺口的年化', async t => {
  const h = harness(t), market = h.market.source, read = market.funding;
  const today = Math.floor(START / DAY) * DAY, first = today - 14 * DAY, second = today - 8 * DAY;
  const missing = new Set([first, second]), repairs = new Set<number>();
  let partial = false;
  market.funding = async (venue, symbol, range, signal) => {
    const rows = await read(venue, symbol, range, signal);
    if (venue !== 'bybit' || symbol !== 'BTCUSDT') return rows;
    if (range.to - range.from <= DAY && (range.from === first || range.from === second)) repairs.add(range.from);
    return rows.filter(row => !missing.has(Math.floor(row.time / DAY) * DAY) || (partial && row.time === first));
  };
  const settings = settingsFor({ bases: ['BTC'], shortDays: 3, longDays: 30, paperAuto: false });
  h.engine.views.settings(settings);
  await oneTick(h.engine);
  const leg = (engine: FundingBookEngine) => engine.views.state().legs.find(row => row.venue === 'bybit')!;
  assert.ok(Math.abs(leg(h.engine).shortApr! - APR.bybit!.BTC!) < 1e-10);
  assert.equal(leg(h.engine).longApr, null);
  h.engine.views.settings({ ...settings, shortDays: 9 });
  await oneTick(h.engine);
  assert.equal(leg(h.engine).shortApr, null);
  assert.ok(h.engine.views.state().legs.find(row => row.venue === 'bitget')!.longApr);

  h.engine.quiesce(); h.store.close();
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    missing.delete(second); partial = true; h.advance(11 * 60_000);
    await oneTick(engine);
    assert.deepEqual([...repairs].sort(), [first, second].sort());
    assert.ok(leg(engine).shortApr); assert.equal(leg(engine).longApr, null);
    assert.equal(store.funding('bybit:BTCUSDT', first - 1).filter(row => row.time < first + DAY).length, 1, '当天只补回一次，尚不能恢复长窗口');
    assert.equal(store.funding('bybit:BTCUSDT', second - 1).filter(row => row.time < second + DAY).length, 3);
    missing.clear(); h.advance(5 * 60_000);
    await oneTick(engine);
    assert.ok(Math.abs(leg(engine).longApr! - APR.bybit!.BTC!) < 1e-10);
  } finally { store.close(); }
});

test('上市前的空历史不计为缺失；无法核实上市日时同样的空段保留待补', async t => {
  const h = harness(t), source = h.market.source, quotes = source.quotes, funding = source.funding;
  const listed = Math.floor(START / DAY) * DAY - 4 * DAY + HOUR;
  source.quotes = () => quotes().map(q => ({ ...q, listedAt: q.exchange === 'bybit' ? listed : null }));
  source.funding = async (...args) => (await funding(...args)).filter(row => row.time >= listed);
  h.engine.views.settings(settingsFor({ bases: ['BTC'], shortDays: 3, paperAuto: false }));
  await oneTick(h.engine);
  const legs = h.engine.views.state().legs, proven = legs.find(row => row.venue === 'bybit')!, unknown = legs.find(row => row.venue === 'bitget')!;
  assert.ok(proven.shortApr && unknown.shortApr);
  assert.ok(proven.longApr && proven.longApr < proven.shortApr);
  assert.equal(unknown.longApr, null);
});

test('今日已改为每日结算，不能据此放过旧小时周期的半天空段', async t => {
  const h = harness(t), market = h.market.source, read = market.funding, quotes = market.quotes;
  const today = Math.floor(START / DAY) * DAY, changed = today - 4 * DAY, day = today - 8 * DAY;
  let restored = false;
  market.quotes = () => quotes().map(q => q.exchange === 'bybit' ? { ...q, fundingIntervalHours: 24, nextFundingAt: today + DAY } : q);
  market.funding = async (venue, symbol, range, signal) => {
    if (venue !== 'bybit') return read(venue, symbol, range, signal);
    const rows = [];
    for (let time = Math.ceil(range.from / HOUR) * HOUR; time <= range.to; time += HOUR) {
      if (time >= changed && time % DAY !== 0) continue;
      if (!restored && time >= day + 13 * HOUR && time < day + DAY) continue;
      rows.push({ time, rate: 0.00001 });
    }
    return rows;
  };
  h.engine.views.settings(settingsFor({ bases: ['BTC'], shortDays: 3, paperAuto: false }));
  await oneTick(h.engine);
  const leg = () => h.engine.views.state().legs.find(row => row.venue === 'bybit')!;
  assert.ok(leg().shortApr); assert.equal(leg().longApr, null);
  restored = true; h.advance(6 * 60_000); await oneTick(h.engine);
  assert.ok(leg().longApr);
  assert.equal(h.store.funding('bybit:BTCUSDT', day - 1).filter(row => row.time < day + DAY).length, 24);
});

for (const terms of ['公布周期', '历史周期']) test(`八小时结算按${terms}排除空闲时段，逾期空读能在两小时以外补入真实零费率`, async t => {
  const h = harness(t), read = h.market.source.funding, due = Math.floor(START / DAY) * DAY + 16 * HOUR;
  const quotes = h.market.source.quotes;
  if (terms === '历史周期') h.market.source.quotes = () => quotes().map(q => q.exchange === 'bybit' ? { ...q, fundingIntervalHours: null } : q);
  let published = false;
  h.market.source.funding = async (venue, symbol, range, signal) => {
    const rows = await read(venue, symbol, range, signal);
    if (venue !== 'bybit' || symbol !== 'BTCUSDT') return rows;
    return rows.flatMap(row => row.time === due ? (published && due + 3 <= range.to ? [{ time: due + 3, rate: 0 }] : []) : [row]);
  };
  h.engine.views.settings(settingsFor({ bases: ['BTC'], paperAuto: false }));
  await oneTick(h.engine);
  const leg = () => h.engine.views.state().legs.find(row => row.venue === 'bybit')!;
  const covered = h.store.coverage('funding:bybit:BTCUSDT')!.to!;
  h.advance(11 * 60_000); await oneTick(h.engine);
  assert.ok(h.store.coverage('funding:bybit:BTCUSDT')!.to! > covered);
  assert.ok(leg().longApr);
  for (let n = 0; n < 7; n++) { h.advance(HOUR); await oneTick(h.engine); }
  assert.ok(h.now() - due > 2 * HOUR); assert.equal(leg().shortApr, null);
  published = true; h.advance(11 * 60_000); await oneTick(h.engine);
  assert.deepEqual(h.store.funding('bybit:BTCUSDT', due - 1).map(row => ({ ...row })), [{ time: due + 3, rate: 0 }]);
  assert.ok(leg().longApr);
});

for (const change of ['同名倍率', '同名基础资产'] as const) test(`资金费库跨重启隔离${change}换代的小时价与回补进度`, async t => {
  const h = harness(t), market = h.market.source, original = market.quotes;
  let multiplier = 1, base = 'BTC', unavailable = false;
  market.quotes = () => original().filter(q => q.exchange === 'bybit' && q.symbol === 'BTCUSDT').map(q => ({ ...q, multiplier, base }));
  const rawCloses = (from: number, to: number, raw: string) => {
    const rows = [];
    for (let open = from; open < to; open += HOUR) rows.push([open, '1', '1', '1', raw]);
    return rows;
  };
  // 原报价随合约包大小同比例变动时，两代折回每个基础单位的价格确实相同。
  const range = { from: Math.floor(START / HOUR) * HOUR - HOUR, to: Math.floor(START / HOUR) * HOUR };
  const units = (raw: string, multiple: number) => normalizePerpetualPriceCandles('bybit', rawCloses(range.from, range.to, raw),
    { id: 'bybit:BTCUSDT', exchange: 'bybit', symbol: 'BTCUSDT', base, quoteCurrency: 'USDT', multiplier: multiple }, range, START)[0]!.close;
  assert.deepEqual([units('100', 1), units('1000', 10), units('100', 10)], [100, 100, 10]);
  market.price = async (exchange, symbol, range) => unavailable ? [] : normalizePerpetualPriceCandles(exchange, rawCloses(range.from, range.to, '100'),
    { id: symbol, exchange, symbol, base, quoteCurrency: 'USDT', multiplier }, range, h.now());
  h.engine.views.settings(settingsFor({ volDays: 8, paperAuto: false }));
  await oneTick(h.engine);
  assert.deepEqual(h.engine.views.state().risk!.bases, ['BTC']);
  assert.deepEqual(new Set(h.store.prices('BTC', 0).map(row => row.close)), new Set([100]));
  h.engine.quiesce(); h.store.close();
  if (change === '同名倍率') multiplier = 10; else base = 'ETH';
  h.advance(2 * HOUR);
  const changedAt = h.now(), store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    const startupRisk = engine.views.state().risk!.bases;
    await oneTick(engine);
    assert.deepEqual({ startupRisk, closes: [...new Set(store.prices('BTC', 0).map(row => row.close))] }, { startupRisk: [], closes: [] });
    assert.deepEqual(store.funding('bybit:BTCUSDT', 0), []);
    unavailable = true; h.advance(2 * HOUR); await oneTick(engine);
    assert.deepEqual(engine.views.state().risk!.bases, []);
    engine.quiesce(); store.close();
    const reopened = openFundingBookStore(h.file);
    try {
      const next = createFundingBookEngine({ store: reopened, source: () => market, now: h.now });
      unavailable = false; h.advance(8 * DAY); await oneTick(next);
      const points = reopened.prices(base, 0), risk = next.views.state().risk!;
      assert.ok(points.length >= 169 && points.every(p => p.time > changedAt && p.close === 100 / multiplier));
      assert.deepEqual([risk.bases, risk.vol], [[base], [0]]);
      assert.ok(reopened.funding('bybit:BTCUSDT', 0).every(row => row.time >= changedAt));
    } finally { reopened.close(); }
  } finally { try { store.close(); } catch { /* reopened above */ } }
});

for (const legacy of ['首次升级', '回滚后再升级']) test(`旧库的匿名历史在${legacy}时重新采集，保留参数、持仓与历史轮次`, async t => {
  const h = harness(t), market = h.market.source, price = market.price;
  h.engine.views.settings(settingsFor({ bases: ['BTC'], volDays: 7 }));
  await oneTick(h.engine);
  const saved = h.engine.views.state();
  assert.ok(saved.book!.accounts.some(account => account.positions.length));
  h.engine.quiesce(); h.store.close();
  const db = new DatabaseSync(h.file);
  try {
    if (legacy === '首次升级') db.exec('DROP TABLE funding_gaps; DROP TABLE history_contracts; DROP TABLE price_sources');
    db.exec(`INSERT INTO coverage SELECT substr(key, 9), from_ms, to_ms, error, retry_at FROM coverage WHERE key GLOB 'history:*';
      UPDATE prices SET close=999; UPDATE funding SET rate=0.5`);
    if (legacy === '首次升级') db.exec("DELETE FROM coverage WHERE key GLOB 'history:*'");
  } finally { db.close(); }
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    const before = store.book(), bound = h.now();
    assert.deepEqual(engine.views.state().risk!.bases, []);
    market.price = async () => [];
    await oneTick(engine);
    h.advance(3 * HOUR); await oneTick(engine);
    assert.deepEqual(store.prices('BTC', 0), []);
    assert.ok(store.funding('bybit:BTCUSDT', 0).every(row => row.time >= bound && row.rate !== 0.5));
    assert.equal(engine.views.state().round, null);
    assert.deepEqual(store.book(), before);
    assert.deepEqual(engine.views.state().settings, saved.settings);
    assert.deepEqual(engine.views.round(saved.round!.id), saved.round);
    market.price = price; h.advance(10 * DAY); await oneTick(engine);
    if (!engine.views.state().round) {
      assert.match(engine.views.state().roundError ?? '', /结算区间待回补/);
      h.advance(5 * 60_000); await oneTick(engine);
    }
    const ready = engine.views.state();
    assert.deepEqual(ready.risk!.bases, ['BTC']);
    assert.ok(ready.round && ready.round.id > saved.round!.id, ready.roundError ?? '等待新轮次');
    assert.ok(store.prices('BTC', 0).every(row => row.time > bound && row.close !== 999));
    assert.deepEqual(engine.views.round(saved.round!.id), saved.round);
  } finally { store.close(); }
});

test('同一基础资产更换参考场所时，缺少新小时线不能沿用旧价格，恢复后只用新场所', async t => {
  const h = harness(t), market = h.market.source, quotes = market.quotes;
  let bybit = true, missing = false;
  market.quotes = () => quotes().filter(q => q.base === 'BTC' && (bybit || q.exchange !== 'bybit'));
  market.price = async (venue, _symbol, range) => missing ? [] : closes('BTC', range.from, range.to).map(row => ({ time: row.time, close: venue === 'bybit' ? 80 : 100 }));
  h.engine.views.settings(settingsFor({ bases: ['BTC'], volDays: 7, paperAuto: false }));
  await oneTick(h.engine);
  assert.deepEqual([...new Set(h.store.prices('BTC', 0).map(row => row.close))], [80]);
  bybit = false; missing = true;
  assert.deepEqual(h.engine.views.state().risk!.bases, []);
  await oneTick(h.engine);
  assert.deepEqual(h.store.prices('BTC', 0), []);
  missing = false; h.advance(6 * 60_000); await oneTick(h.engine);
  assert.deepEqual([...new Set(h.store.prices('BTC', 0).map(row => row.close))], [100]);
  assert.deepEqual(h.engine.views.state().risk!.vol, [0]);
});

test('监控停止后不再读取；删掉仍有资金的账户被拒绝；重置清空模拟盘与规划', async t => {
  const { engine, until, market } = harness(t);
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  market.stop();
  const before = market.calls.funding + market.calls.price;
  let turns = 0;
  await engine.loop({ stopped: () => turns >= 3, pause: async () => { turns += 1; } });
  assert.equal(market.calls.funding + market.calls.price, before);
  assert.equal(engine.views.state().running, false);
  assert.equal(engine.views.state().book!.equity, null, '没有行情时不给权益');

  const fewer = settingsFor();
  fewer.accounts = fewer.accounts.filter(account => account.id !== 'lighter-1');
  assert.throws(() => engine.views.settings(fewer), (error: unknown) => error instanceof FundingBookError && error.code === 'account_in_use');
  assert.throws(() => engine.views.settings({ ...settingsFor(), capital: -1 }), SettingsError);
  assert.throws(() => engine.views.reset({}), (error: unknown) => error instanceof FundingBookError && error.status === 400);
  const cleared = engine.views.reset({ confirm: true });
  assert.equal(cleared.book, null);
  assert.equal(cleared.round, null);
  assert.deepEqual(cleared.rounds, []);
  assert.doesNotThrow(() => engine.views.settings(fewer));
  assert.throws(() => engine.views.round(1), (error: unknown) => error instanceof FundingBookError && error.status === 404);
});

test('重新打开库后沿用参数、模拟盘与上一轮规划', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fundingbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fundingbook.sqlite'), market = fakeMarket(() => START);
  const store = openFundingBookStore(file);
  const engine = createFundingBookEngine({ store, source: () => market.source, now: () => START });
  engine.views.settings(settingsFor());
  let turns = 0;
  await engine.loop({ stopped: () => engine.views.state().round !== null || turns >= 40, pause: async () => { turns += 1; } });
  const saved = engine.views.state();
  assert.ok(saved.round);
  store.close();
  const reopened = openFundingBookStore(file);
  try {
    const again = createFundingBookEngine({ store: reopened, source: () => market.source, now: () => START }).views.state();
    assert.deepEqual(again.settings, saved.settings);
    assert.deepEqual(again.round, saved.round);
    assert.deepEqual(again.book, saved.book);
  } finally { reopened.close(); }
});

test('价格与基差漂移：仓位还在目标附近时不出订单，各标的的数量合计为零', async t => {
  let shift = 1;
  const basis: Record<string, number> = { lighter: 1, bybit: 1, bitget: 1, okx: 1 };
  const { engine, until, advance } = harness(t, { price: (venue, base) => PRICE[base]! * shift * basis[venue]! });
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  const first = engine.views.state().round!;
  const quantity = (base: string) => engine.views.state().book!.accounts.reduce((sum, account) => sum + (account.positions.find(position => position.base === base)?.qty ?? 0), 0);
  for (const [move, spread] of [[0.985, 1.001], [0.99, 0.999], [0.98, 1.0015]] as const) {
    shift = move; basis.lighter = spread;
    advance(HOUR + 60_000);
    const last = engine.views.state().round!.id;
    await until(() => engine.views.state().round!.id > last);
    const round = engine.views.state().round!;
    assert.deepEqual(round.steps.filter(step => step.kind === 'order'), [], `价格 ${move}、基差 ${spread} 时不该出订单`);
    for (const base of ['BTC', 'ETH']) assert.ok(Math.abs(quantity(base)) * PRICE[base]! < 1, `${base} 的数量合计 ${quantity(base)}`);
  }
  assert.ok(first.steps.length > 0);
});

test('增量刷新回看两小时；保存参数中止在途读取时不记成失败', async t => {
  const ranges: { venue: string; from: number; to: number }[] = [];
  const h = harness(t, { onFunding: (venue, range) => { ranges.push({ venue, ...range }); } });
  h.engine.views.settings(settingsFor());
  await h.until(() => h.engine.views.state().round !== null);
  const covered = h.store.coverage('funding:lighter:BTC')!.to!;
  ranges.length = 0;
  h.advance(11 * 60_000);
  const before = h.engine.views.state().round!.id;
  h.engine.views.plan();
  await h.until(() => h.engine.views.state().round!.id > before);
  const again = ranges.find(range => range.venue === 'lighter')!;
  assert.equal(again.from, covered - 2 * HOUR, '从上次读到的时刻往回两小时重读');

  // 读取进行到一半时保存参数：在途请求被中止，覆盖范围里不留错误，也不退避。
  h.advance(11 * 60_000);
  let saved = false;
  h.market.hang(signal => { if (!saved) { saved = true; h.engine.views.settings(settingsFor({ horizonDays: 60 })); } assert.equal(signal.aborted, true); });
  const id = h.engine.views.state().round!.id;
  await h.until(() => h.engine.views.state().round!.id > id);
  assert.equal(saved, true);
  assert.deepEqual(h.engine.views.state().collect.errors, []);
});

test('模拟盘里有持仓的账户不能换场所；一条有持仓的腿读不到资金费时这个标的保持不动', async t => {
  let broken = false;
  const { engine, until, advance, store } = harness(t, { fail: venue => broken && venue === 'lighter' });
  engine.views.settings(settingsFor());
  await until(() => engine.views.state().round !== null);
  const first = engine.views.state().round!, original = store.book();
  const swapped = settingsFor();
  swapped.accounts = swapped.accounts.map(account => account.id === 'lighter-1' ? { ...account, venue: 'hyperliquid' as const } : account);
  assert.throws(() => engine.views.settings(swapped), (error: unknown) => error instanceof FundingBookError && error.code === 'account_in_use');

  broken = true;
  advance(7 * HOUR);
  await oneTick(engine);
  const state = engine.views.state();
  assert.match(state.legs.find(leg => leg.venue === 'lighter' && leg.base === 'BTC')!.note ?? '', /过期/);
  assert.equal(state.round, null); assert.equal(state.rounds[0]!.id, first.id);
  assert.deepEqual(store.book(), original, '到期费用未知时保留原仓、现金和游标');
  assert.ok(state.book!.accounts.find(account => account.id === 'lighter-1')!.positions.some(position => position.base === 'BTC' && position.qty < 0));
});

test('停了将近四天再刷新：单次资金费查询不超过读取器的段长', async t => {
  const h = harness(t);
  h.engine.views.settings(settingsFor());
  await h.until(() => h.engine.views.state().round !== null);
  const first = h.engine.views.state().round!.id;
  h.advance(4 * DAY - 90 * 60_000);
  await h.until(() => h.engine.views.state().round!.id > first, 80);
  assert.deepEqual(h.engine.views.state().collect.errors, []);
});

for (const missing of [false, true]) test(`保存 7 天参数后从行情回补整点锚点，${missing ? '缺锚点的 BTC 禁止开仓' : '168 个收益可开仓'}`, async t => {
  const anchor = Math.floor(START / HOUR) * HOUR - 7 * DAY;
  const h = harness(t, { includeClose: (base, time) => !(missing && base === 'BTC' && time === anchor) });
  h.engine.views.settings(settingsFor({ volDays: 7 }));
  await h.until(() => h.engine.views.state().round !== null);
  const state = h.engine.views.state();
  assert.equal(h.store.coverage('price:BTC:bybit:BTCUSDT')?.from, anchor - HOUR);
  assert.equal(state.risk!.samples[state.risk!.bases.indexOf('ETH')], 168);
  const btc = state.legs.find(leg => leg.base === 'BTC')!;
  assert.equal(btc.note, missing ? '价格样本不足，没进风险模型' : null);
  assert.equal(state.round!.steps.some(step => step.base === 'BTC'), !missing);
  assert.equal(state.book!.accounts.some(account => account.positions.some(p => p.base === 'BTC')), !missing);
});

for (const cause of ['小时历史缺失', '共同收益不足', '缩短窗口', '移出已持有标的']) test(`已有 BTC 持仓：${cause}导致风险未知时暂停，样本恢复后继续`, async t => {
  const h = harness(t);
  const settings = settingsFor();
  h.engine.views.settings(settings);
  await h.until(() => h.engine.views.state().round !== null);
  const before = h.engine.views.state(), savedBook = h.store.book();
  assert.ok(before.book!.accounts.some(a => a.positions.some(p => p.base === 'BTC')));
  const db = new DatabaseSync(h.file);
  try {
    const end = Math.floor(h.now() / HOUR) * HOUR;
    if (cause === '共同收益不足') {
      // 两个标的各自都有足够的收益，区间互不重叠。BTC 的可用收益较少，被共同样本筛选剔除。
      db.prepare("DELETE FROM prices WHERE base='BTC' AND time NOT BETWEEN ? AND ?").run(end - 700 * HOUR, end - 500 * HOUR);
      db.prepare("DELETE FROM prices WHERE base='ETH' AND time < ?").run(end - 400 * HOUR);
    } else if (cause === '缩短窗口') {
      db.prepare("DELETE FROM prices WHERE base='BTC' AND time >= ?").run(end - 8 * DAY);
      h.engine.views.settings({ ...settings, volDays: 7 });
    } else {
      db.exec("DELETE FROM prices WHERE base='BTC'");
      if (cause === '移出已持有标的') h.engine.views.settings({ ...settings, bases: ['ETH'], accounts: [...settings.accounts, { ...settings.accounts[0]!, id: 'constructor', venue: 'hyperliquid' }] });
    }
    h.engine.views.plan();
    await oneTick(h.engine);
    const blocked = h.engine.views.state();
    assert.match(blocked.roundError ?? '', /BTC.*风险与所需资金未知/);
    assert.equal(blocked.round, null);
    assert.deepEqual(blocked.rounds, before.rounds);
    assert.deepEqual(h.engine.views.round(before.round!.id), before.round);
    assert.deepEqual(blocked.book, before.book);
    assert.deepEqual(h.store.book(), savedBook);
    assert.deepEqual(blocked.risk!.bases, ['ETH']);
    // 后续行情再次给足 7 天收益与锚点，依靠引擎的正常刷新恢复，不重置覆盖记录或模拟盘。
    h.advance(8 * DAY);
    h.engine.views.plan();
    await h.until(() => (h.engine.views.state().round?.id ?? 0) > before.round!.id);
    const recovered = h.engine.views.state();
    assert.equal(recovered.roundError, null);
    assert.ok(recovered.risk!.bases.includes('BTC'));
    if (cause === '移出已持有标的') {
      const btc = recovered.round!.steps.filter(step => step.base === 'BTC');
      assert.ok(btc.length && btc.every(step => step.reduce && step.close));
      assert.ok(recovered.book!.accounts.every(a => a.positions.every(p => p.base !== 'BTC')));
    } else assert.ok(recovered.round!.required > 0);
  } finally { db.close(); }
});

/** 在独立临时库先规划出真实的模拟持仓与轮次，再停引擎、注入坏记录并重新打开同一个库。 */
async function persistedFixture(t: { after(fn: () => void): void }, paperAuto = true, accounts = DEFAULT_SETTINGS.accounts) {
  const h = harness(t);
  h.engine.views.settings(settingsFor({ bases: ['BTC'], volDays: 7, accounts }));
  await h.until(() => !!h.engine.views.state().round);
  h.engine.views.settings({ ...h.engine.views.state().settings, paperAuto });
  const saved = h.engine.views.state();
  h.engine.quiesce(); h.store.close();
  const db = new DatabaseSync(h.file), logs: string[] = [];
  let store: FundingBookStore | null = null;
  const restart = () => {
    store?.close(); store = openFundingBookStore(h.file);
    return createFundingBookEngine({ store, source: () => h.market.source, now: h.now, log: message => logs.push(message) });
  };
  const snapshot = () => ({
    state: db.prepare('SELECT key, json, updated_at FROM state ORDER BY key').all(),
    rounds: db.prepare('SELECT id, at, summary, detail FROM rounds ORDER BY id').all(),
  });
  return { saved, db, logs, market: h.market, restart, snapshot, close: () => { store?.close(); db.close(); } };
}

const stateUnavailable = (error: unknown) => error instanceof FundingBookError && error.code === 'state_unavailable';
const accountInUse = (error: unknown) => error instanceof FundingBookError && error.code === 'account_in_use';

test('冻结对冲仓逐一排除均超预算时，仍提交可行主规划与到期资金费', async t => {
  const h = harness(t);
  const settings = settingsFor({
    accounts: DEFAULT_SETTINGS.accounts.slice(0, 2).map(account => ({ ...account, mmrPct: 0.1, maxLeverage: 100, takerBps: 0 })),
    maxGrossLeverage: 20, slippageBps: 0,
  });
  h.engine.views.settings(settings);
  await oneTick(h.engine);
  const first = h.engine.views.state(), original = first.book!;
  assert.ok(first.round, first.roundError ?? '应先建立对冲仓');
  for (const base of settings.bases) {
    const positions = original.accounts.map(account => account.positions.find(p => p.base === base)!);
    assert.ok(Math.abs(positions[0]!.qty + positions[1]!.qty) < 1e-10);
    const vol = first.risk!.vol[first.risk!.bases.indexOf(base)]!;
    assert.ok(positions.reduce((sum, p) => sum + Math.abs(p.notional!) * vol * settings.safetySigma, 0) > settings.capital, `${base} 单独保留会超预算`);
  }
  // Lighter 两个持仓都在下架，价格和结算仍可读取。排除任意一个标的都不能再缩另一个冻结仓。
  const quotes = h.market.source.quotes;
  h.market.source.quotes = () => quotes().map(q => ({ ...q, delisting: q.exchange === 'lighter' }));
  h.advance(HOUR);
  await oneTick(h.engine);
  const state = h.engine.views.state();
  assert.equal(state.roundError, null);
  assert.ok(state.round && state.round.id > first.round.id);
  assert.ok(state.round.required <= state.round.capital * (1 - settings.reservePct / 100));
  assert.deepEqual(state.round.bases, []);
  assert.deepEqual(state.round.steps, []);
  assert.deepEqual(state.book!.accounts.map(a => a.positions), original.accounts.map(a => a.positions));
  const funding = original.accounts[0]!.positions.reduce((sum, p) => sum - p.notional! * APR.lighter![p.base]! / 8760, 0);
  assert.ok(Math.abs(funding) > 1e-6);
  assert.ok(Math.abs(state.book!.funding - original.funding - funding) < 1e-9);
});

test('旧模拟仓剩余权益已不够支付缩仓费用时，整轮保留原账本及历史', async t => {
  const f = await persistedFixture(t);
  try {
    const value = JSON.parse(f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json as string) as PaperBook;
    for (const account of Object.values(value.accounts)) account.cash = 0.01;
    f.db.prepare("UPDATE state SET json=? WHERE key='book'").run(JSON.stringify(value));
    const engine = f.restart(), before = f.snapshot();
    engine.views.plan();
    await oneTick(engine);
    const state = engine.views.state();
    assert.match(state.roundError ?? '', /扣费后无法满足/);
    assert.equal(state.round, null);
    assert.deepEqual(f.snapshot(), before);
  } finally { f.close(); }
});

for (const paperAuto of [true, false]) test(`损坏账本在 paperAuto=${paperAuto} 时保留原始记录，仅确认重置后从新轮次继续`, async t => {
  const f = await persistedFixture(t, paperAuto);
  try {
    const put = f.db.prepare("UPDATE state SET json=? WHERE key='book'");
    const original = JSON.parse(f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json as string);
    const first = original.accounts['lighter-1'];
    const badAcct = (account: unknown) => JSON.stringify({ ...original, accounts: { ...original.accounts, 'lighter-1': account } });
    const cases = [
      ['{"PRIVATE_MARKER"', 'JSON 损坏'], ['null', '结构'], [JSON.stringify({ ...original, PRIVATE_MARKER: 2 }), '不支持'],
      [badAcct({ ...first, positions: [] }), '结构'], [badAcct({ ...first, fees: -1 }), '结构'],
      [badAcct({ ...first, positions: { BTC: { ...first.positions.BTC, entry: 0 } } }), '结构'],
      [badAcct({ ...first, positions: { BTC: { ...first.positions.BTC, fundingAt: { toString: null, valueOf: null } } } }), '结构'],
      [badAcct({ ...first, positions: { BTC: { ...first.positions.BTC, contract: { ...first.positions.BTC.contract, openedAt: START + DAY } } } }), '结构'],
      [badAcct({ ...first, positions: { BTC: { ...first.positions.BTC, PRIVATE_MARKER: true } } }), '不支持'],
    ] as const;
    for (const [raw, reason] of cases) {
      put.run(raw);
      const before = f.snapshot(), engine = f.restart(), state = engine.views.state();
      assert.match(state.recovery.book ?? '', new RegExp(reason));
      assert.match(state.roundError ?? '', /模拟账本不可用/);
      assert.equal(state.nextRoundAt, null); assert.equal(state.round, null); assert.equal(state.book, null);
      assert.deepEqual(state.rounds, f.saved.rounds);
      assert.deepEqual(engine.views.round(f.saved.round!.id), f.saved.round);
      assert.throws(() => engine.views.plan(), stateUnavailable);
      assert.throws(() => engine.views.reset({ confirm: false }), FundingBookError);
      await oneTick(engine);
      assert.deepEqual(f.snapshot(), before);
      assert.doesNotMatch(state.roundError!, /PRIVATE_MARKER/);
    }
    assert.equal(f.logs.length, cases.length); assert.doesNotMatch(f.logs.join(' '), /PRIVATE_MARKER/);
    f.db.exec("DELETE FROM state WHERE key='book'");
    const engine = f.restart();
    assert.match(engine.views.state().recovery.book ?? '', /已有规划历史.*缺少账本/);
    assert.throws(() => engine.views.plan(), stateUnavailable);
    const reset = engine.views.reset({ confirm: true });
    assert.deepEqual(reset.rounds, []); assert.equal(reset.recovery.book, null);
    engine.views.plan(); await oneTick(engine);
    const fresh = engine.views.state();
    assert.ok(fresh.round!.id > f.saved.round!.id);
    assert.equal(fresh.round!.applied, paperAuto);
    assert.equal(fresh.rounds.length, 1);
  } finally { f.close(); }
});

test('参数损坏只接受确认保存，完整账本继续可查，保留已占用账户和原场所并允许新增空账户', async t => {
  const f = await persistedFixture(t);
  try {
    const put = f.db.prepare("UPDATE state SET json=? WHERE key='settings'");
    for (const [raw, reason] of [['{"PRIVATE_MARKER"', 'JSON 损坏'], ['{}', '结构'], [JSON.stringify({ ...f.saved.settings, PRIVATE_MARKER: 3 }), '不支持']]) {
      put.run(raw!);
      const engine = f.restart(), state = engine.views.state(), before = f.snapshot();
      assert.match(state.recovery.settings ?? '', new RegExp(reason!));
      assert.match(state.roundError ?? '', /参数不可用/);
      assert.doesNotMatch(state.roundError!, /PRIVATE_MARKER/);
      assert.ok(state.book!.accounts.some(account => account.positions.length));
      assert.equal(state.book!.equity, null);
      assert.deepEqual(state.rounds, f.saved.rounds);
      assert.throws(() => engine.views.plan(), stateUnavailable);
      assert.throws(() => engine.views.settings(f.saved.settings), /确认保存/);
      assert.throws(() => engine.views.settings({ confirm: true, settings: {} }), SettingsError);
      await oneTick(engine);
      assert.deepEqual(f.snapshot(), before);
    }
    assert.doesNotMatch(f.logs.join(' '), /PRIVATE_MARKER/);
    f.db.exec("DELETE FROM state WHERE key='settings'");
    const engine = f.restart(), settings = f.saved.settings, before = f.snapshot();
    assert.match(engine.views.state().recovery.settings ?? '', /缺少参数/);
    const recover = (changes: Partial<Settings>) => engine.views.settings({ confirm: true, settings: { ...settings, ...changes } });
    assert.throws(() => recover({ accounts: settings.accounts.filter(a => a.id !== 'lighter-1') }), accountInUse);
    assert.throws(() => recover({ accounts: settings.accounts.map(a => a.id === 'lighter-1' ? { ...a, venue: 'bybit' } : a) }), accountInUse);
    assert.deepEqual(f.snapshot(), before);
    const restored = recover({ accounts: [...settings.accounts, { ...settings.accounts[0]!, id: 'extra' }] });
    assert.equal(restored.recovery.settings, null); assert.deepEqual(restored.book, f.saved.book);
    assert.deepEqual(f.snapshot().rounds, before.rounds);
    assert.deepEqual(f.snapshot().state.find(row => row.key === 'book'), before.state.find(row => row.key === 'book'));
    engine.views.plan(); await oneTick(engine);
    assert.ok(engine.views.state().round!.id > f.saved.round!.id);
    assert.ok(engine.views.state().book!.accounts.some(a => a.id === 'extra'));
  } finally { f.close(); }
});

for (const first of ['settings', 'book'] as const) for (const missing of [true, false]) test(`两份记录均${missing ? '缺行' : '损坏'}，先恢复 ${first} 后重启仍须确认另一项`, async t => {
  const f = await persistedFixture(t);
  try {
    f.db.exec(missing ? 'DELETE FROM state' : "UPDATE state SET json='{broken'");
    let engine = f.restart();
    const before = f.snapshot();
    const save = () => engine.views.settings({ confirm: true, settings: f.saved.settings });
    const reset = () => engine.views.reset({ confirm: true });
    const midway = first === 'settings' ? save() : reset();
    assert.equal(midway.recovery[first], null);
    const other = first === 'settings' ? 'book' : 'settings';
    assert.ok(midway.recovery[other]);
    assert.deepEqual(f.snapshot().state.find(row => row.key === other), before.state.find(row => row.key === other));
    if (first === 'settings') assert.deepEqual(f.snapshot().rounds, before.rounds);
    engine = f.restart();
    assert.equal(engine.views.state().recovery[first], null);
    assert.ok(engine.views.state().recovery[other]);
    if (other === 'settings') assert.throws(() => engine.views.settings(f.saved.settings), /确认保存/);
    assert.throws(() => engine.views.plan(), stateUnavailable);
    await oneTick(engine);
    if (first === 'settings') reset(); else save();
    engine.views.plan(); await oneTick(engine);
    assert.equal(engine.views.state().rounds.length, 1);
    assert.ok(engine.views.state().round!.id > f.saved.round!.id);
  } finally { f.close(); }
});

test('重置账本与保留参数恢复状态同时提交，任一步失败都可在重启后继续', async t => {
  const f = await persistedFixture(t);
  try {
    f.db.exec('DELETE FROM state');
    let engine = f.restart();
    const beforeReset = f.snapshot();
    f.db.exec("CREATE TRIGGER reject_reset BEFORE DELETE ON rounds BEGIN SELECT RAISE(ABORT, 'reset interrupted'); END");
    assert.throws(() => engine.views.reset({ confirm: true }), /reset interrupted/);
    assert.deepEqual(f.snapshot(), beforeReset);
    f.db.exec('DROP TRIGGER reject_reset');
    engine = f.restart(); engine.views.reset({ confirm: true });
    const beforeSave = f.snapshot();
    engine = f.restart();
    const save = () => engine.views.settings({ confirm: true, settings: f.saved.settings });
    f.db.exec("CREATE TRIGGER reject_save BEFORE DELETE ON state WHEN OLD.key='settings-recovery' BEGIN SELECT RAISE(ABORT, 'save interrupted'); END");
    assert.throws(save, /save interrupted/);
    assert.deepEqual(f.snapshot(), beforeSave);
    f.db.exec('DROP TRIGGER reject_save');
    engine = f.restart();
    assert.throws(() => engine.views.settings(f.saved.settings), /确认保存/);
    save();
    engine = f.restart();
    assert.deepEqual(engine.views.state().recovery, { settings: null, book: null });
  } finally { f.close(); }
});

for (const applied of [true, false]) test(`已保存轮次 applied=${applied}：账本缺少同轮账户时保留原文，设置变动和空账户可继续`, async t => {
  const f = await persistedFixture(t, applied);
  try {
    let engine = f.restart();
    engine.views.reset({ confirm: true }); engine.views.plan(); await oneTick(engine);
    const previous = engine.views.state();
    assert.equal(previous.round!.applied, applied);
    const occupied = previous.book!.accounts.find(a => applied ? a.positions.length > 0 : a.cash !== 0)!;
    assert.ok(occupied);
    if (!applied) {
      assert.ok(previous.book!.accounts.every(a => a.positions.length === 0));
      assert.ok(previous.round!.accounts.some(a => a.positions.length > 0), '未执行的规划仓位不同于实际账本');
    }
    const empty = previous.book!.accounts.find(a => a.cash === 0 && !a.positions.length);
    const settings = { ...previous.settings, accounts: [...previous.settings.accounts.filter(a => a.id !== empty?.id), { ...previous.settings.accounts[0]!, id: 'added' }] };
    engine.views.settings(settings);
    engine = f.restart();
    assert.deepEqual(engine.views.state().recovery, { settings: null, book: null });
    const raw = f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json as string;
    const partial = JSON.parse(raw);
    delete partial.accounts[occupied.id];
    const write = f.db.prepare("UPDATE state SET json=? WHERE key='book'");
    write.run(JSON.stringify(partial));
    const before = f.snapshot();
    engine = f.restart();
    const blocked = engine.views.state();
    assert.match(blocked.recovery.book ?? '', /缺少同轮规划已记录的账户/);
    assert.equal(blocked.recovery.settings, null); assert.equal(blocked.book, null); assert.equal(blocked.round, null);
    assert.deepEqual(engine.views.round(previous.round!.id), previous.round);
    assert.throws(() => engine.views.plan(), stateUnavailable);
    await oneTick(engine);
    assert.deepEqual(f.snapshot(), before);
    write.run(raw); engine = f.restart();
    assert.deepEqual(engine.views.state().recovery, { settings: null, book: null });
    assert.deepEqual(engine.views.state().book, previous.book);
    engine.views.plan(); await oneTick(engine);
    assert.ok(engine.views.state().book!.accounts.some(a => a.id === 'added'));
  } finally { f.close(); }
});

test('同场所的两账户持有不同 BTC 合约，按各自原合约估值、采集、结算与平仓', async t => {
  const bybit = DEFAULT_SETTINGS.accounts.find(account => account.venue === 'bybit')!;
  const f = await persistedFixture(t, false, ['a', 'b'].map(id => ({ ...bybit, id })));
  try {
    const raw = f.db.prepare("SELECT json FROM state WHERE key='book'").get()!;
    const book = JSON.parse(String(raw.json)) as PaperBook;
    book.accounts.a!.positions.BTC = { symbol: 'BTC-PERP-A', qty: 2, entry: 100, fundingAt: START - 2 * HOUR };
    book.accounts.b!.positions.BTC = { symbol: 'BTC-PERP-B', qty: -2, entry: 100, fundingAt: START - 2 * HOUR };
    f.db.prepare("UPDATE state SET json=? WHERE key='book'").run(JSON.stringify(book));
    const { source } = f.market, initialQuotes = source.quotes, originalFunding = source.funding;
    const requested = new Set<string>();
    let firstVisible = false;
    source.quotes = () => {
      const quotes = initialQuotes(), btc = quotes.find(q => q.exchange === 'bybit' && q.base === 'BTC')!;
      return [...quotes, { ...btc, symbol: 'BTC-PERP-B', mark: 120 }, ...(firstVisible ? [{ ...btc, symbol: 'BTC-PERP-A', mark: 80 }] : [])];
    };
    source.contract = (exchange, symbol) => {
      const row = initialQuotes().find(q => q.exchange === exchange && (q.symbol === symbol || (q.base === 'BTC' && symbol.startsWith('BTC-PERP-'))));
      return row ? { identity: perpetualPriceIdentity({ ...row, symbol }), base: row.base, fundingIntervalHours: row.fundingIntervalHours, listedAt: null } : null;
    };
    for (const symbol of ['BTC-PERP-A', 'BTC-PERP-B']) {
      const { identity } = source.contract('bybit', symbol)!;
      f.db.prepare('INSERT INTO history_contracts(leg,identity,since,seen) VALUES (?,?,?,?)').run('bybit:' + symbol, identity, 0, START - DAY);
    }
    source.funding = async (venue, symbol, range, signal) => {
      if (!symbol.startsWith('BTC-PERP-')) return originalFunding(venue, symbol, range, signal);
      requested.add(symbol);
      const anchor = START - HOUR, step = 8 * HOUR, rows = [];
      for (let time = anchor + Math.ceil((range.from - anchor) / step) * step; time <= range.to; time += step) rows.push({ time, rate: symbol.endsWith('-A') ? 0.01 : 0.02 });
      return rows;
    };
    const engine = f.restart();
    engine.views.plan(); await oneTick(engine);
    const blocked = engine.views.state();
    assert.match(blocked.roundError ?? '', /BTC-PERP-A/);
    assert.equal(blocked.round, null); assert.equal(blocked.book!.equity, null);
    assert.deepEqual(blocked.book!.accounts.map(account => account.positions[0]!.unrealized), [null, -40]);
    assert.deepEqual(blocked.legs.map(l => [l.symbol, l.price]), [['BTC-PERP-A', null], ['BTC-PERP-B', 120]]);
    assert.deepEqual([...requested].sort(), ['BTC-PERP-A', 'BTC-PERP-B']);

    firstVisible = true;
    assert.deepEqual(engine.views.state().book!.accounts.map(account => account.positions[0]!.price), [80, 120]);
    engine.views.settings({ ...f.saved.settings, bases: ['ETH'], paperAuto: true });
    engine.views.plan(); await oneTick(engine);
    const closed = engine.views.state();
    assert.equal(closed.roundError, null);
    const orders = closed.round!.steps.filter(step => step.kind === 'order' && step.base === 'BTC');
    assert.deepEqual(orders.map(step => [step.account, step.symbol, step.price, step.close]).sort(),
      [['a', 'BTC-PERP-A', 80, true], ['b', 'BTC-PERP-B', 120, true]]);
    assert.deepEqual(closed.book!.accounts.map(account => account.funding), [-1.6, 4.8]);
    assert.ok(closed.book!.accounts.every(account => !account.positions.some(position => position.base === 'BTC')));
  } finally { f.close(); }
});

test('持仓报价消失即撤下预算与步骤，保存参数和重启都不会恢复旧规划，重新取得报价后可继续', async t => {
  const f = await persistedFixture(t);
  try {
    let engine = f.restart();
    const quotes = f.market.source.quotes;
    f.market.source.quotes = () => quotes().map(q => q.base === 'BTC' ? { ...q, mark: null, bid: null, ask: null, last: null } : q);
    const blocked = () => {
      const state = engine.views.state();
      assert.match(state.roundError ?? '', /BTC 模拟持仓拿不到价格/);
      assert.ok(state.risk!.bases.includes('BTC'));
      assert.equal(state.round, null); assert.equal(state.book!.equity, null);
      assert.ok(state.book!.accounts.some(a => a.positions.some(p => p.base === 'BTC' && p.price === null)));
      assert.deepEqual(state.rounds, f.saved.rounds);
      assert.deepEqual(engine.views.round(f.saved.round!.id), f.saved.round);
    };
    blocked();
    const before = f.snapshot();
    engine.views.plan(); await oneTick(engine); blocked();
    engine.views.settings(f.saved.settings); blocked();
    engine = f.restart(); blocked();
    assert.deepEqual(f.snapshot(), before);
    f.market.source.quotes = quotes;
    engine.views.plan(); await oneTick(engine);
    const resumed = engine.views.state();
    assert.equal(resumed.roundError, null); assert.ok(resumed.book!.equity! > 0 && resumed.round!.id > f.saved.round!.id);
  } finally { f.close(); }
});

test('缺少一户的账本仍可证明另一持仓账户被换场所，单独重置不能跳过参数恢复', async t => {
  const f = await persistedFixture(t);
  try {
    const kept = f.saved.book!.accounts.find(account => account.positions.length)!;
    const lost = f.saved.book!.accounts.find(account => account.id !== kept.id)!;
    const raw = JSON.parse(f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json as string);
    delete raw.accounts[lost.id];
    const changed = { ...f.saved.settings, accounts: f.saved.settings.accounts.map(account =>
      account.id === kept.id ? { ...account, venue: account.venue === 'bybit' ? 'bitget' : 'bybit' } : account) };
    const update = f.db.prepare('UPDATE state SET json=? WHERE key=?');
    update.run(JSON.stringify(raw), 'book'); update.run(JSON.stringify(changed), 'settings');
    let engine = f.restart();
    const before = f.snapshot(), state = engine.views.state();
    assert.ok(state.recovery.book && state.recovery.settings);
    assert.equal(state.book, null); assert.equal(state.round, null);
    assert.throws(() => engine.views.settings({ confirm: true, settings: changed }), accountInUse);
    assert.deepEqual(f.snapshot(), before);
    engine.views.reset({ confirm: true });
    engine = f.restart();
    assert.equal(engine.views.state().recovery.book, null); assert.ok(engine.views.state().recovery.settings);
    assert.throws(() => engine.views.settings(changed), /确认保存/);
    assert.throws(() => engine.views.plan(), stateUnavailable);
    engine.views.settings({ confirm: true, settings: f.saved.settings });
    engine.views.plan(); await oneTick(engine);
    assert.ok(engine.views.state().round);
  } finally { f.close(); }
});

test('同轮账户旁证结构异常时仍可打开模块和读取历史，自动规划不能覆盖账本', async t => {
  const f = await persistedFixture(t);
  try {
    const round = f.saved.round!, first = round.accounts[0]!;
    for (const accounts of [[null], [first, first], [{ ...first, venue: 'PRIVATE_MARKER' }], null]) {
      f.db.prepare('UPDATE rounds SET detail=? WHERE id=?').run(JSON.stringify({ ...round, accounts }), round.id);
      const engine = f.restart(), before = f.snapshot(), state = engine.views.state();
      assert.match(state.recovery.book ?? '', /账户记录无效/); assert.equal(state.round, null);
      assert.deepEqual(state.rounds, f.saved.rounds);
      assert.deepEqual(engine.views.round(round.id).accounts, accounts);
      assert.throws(() => engine.views.plan(), stateUnavailable);
      await oneTick(engine);
      assert.deepEqual(f.snapshot(), before);
    }
    assert.doesNotMatch(f.logs.join(' '), /PRIVATE_MARKER/);
  } finally { f.close(); }
});

test('仅剩历史或仅剩账本都与首次空库区分；带持仓但缺少场所证据时须修复原参数', async t => {
  const f = await persistedFixture(t);
  try {
    const original = f.snapshot();
    f.db.exec('DELETE FROM state');
    let engine = f.restart();
    assert.ok(engine.views.state().recovery.settings && engine.views.state().recovery.book);
    assert.throws(() => engine.views.plan(), stateUnavailable);
    await oneTick(engine);
    assert.deepEqual(f.snapshot().rounds, original.rounds);
    f.db.exec('DELETE FROM rounds');
    const book = original.state.find(row => row.key === 'book')!;
    f.db.prepare('INSERT INTO state(key,json,updated_at) VALUES (?,?,?)').run(book.key!, book.json!, book.updated_at!);
    engine = f.restart();
    const solo = f.snapshot();
    assert.equal(engine.views.state().recovery.book, null);
    assert.match(engine.views.state().recovery.settings ?? '', /缺少参数/);
    assert.throws(() => engine.views.settings({ confirm: true, settings: f.saved.settings }), accountInUse);
    assert.deepEqual(f.snapshot(), solo);
  } finally { f.close(); }
});

test('兼容的无版本旧账本及只缺 paperAuto 的旧参数正常继续，读取不改写旧参数', async t => {
  const f = await persistedFixture(t);
  try {
    const { paperAuto: _old, ...legacy } = f.saved.settings, raw = JSON.stringify(legacy);
    f.db.prepare("UPDATE state SET json=? WHERE key='settings'").run(raw);
    const before = f.snapshot(), engine = f.restart();
    assert.deepEqual(engine.views.state().recovery, { settings: null, book: null });
    assert.deepEqual(engine.views.state().book, f.saved.book);
    assert.equal(engine.views.state().settings.paperAuto, true);
    assert.deepEqual(f.snapshot(), before);
    engine.views.plan(); await oneTick(engine);
    assert.ok(engine.views.state().round!.id > f.saved.round!.id);
    assert.equal(f.db.prepare("SELECT json FROM state WHERE key='settings'").get()!.json, raw);
  } finally { f.close(); }
});

test('已有完整查询进度的旧库重新核对九日窗口中间的一笔，迟到后恢复 1.44% 年化', async t => {
  const h = harness(t), read = h.market.source.funding, due = Math.floor(START / DAY) * DAY - 4 * DAY + 8 * HOUR;
  h.engine.views.settings(settingsFor({ bases: ['BTC'], paperAuto: false }));
  await oneTick(h.engine);
  h.engine.quiesce(); h.store.close();
  const db = new DatabaseSync(h.file);
  try {
    if (db.prepare("SELECT 1 FROM pragma_table_info('history_contracts') WHERE name='listed_at'").get()) db.exec('ALTER TABLE history_contracts DROP COLUMN listed_at');
    db.prepare("DELETE FROM funding WHERE leg='bybit:BTCUSDT' AND time=?").run(due);
  } finally { db.close(); }
  let late = true;
  h.market.source.funding = async (...args) => (await read(...args)).filter(row => !late || args[0] !== 'bybit' || row.time !== due);
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => h.market.source, now: h.now });
    await oneTick(engine);
    const leg = () => engine.views.state().legs.find(row => row.venue === 'bybit')!;
    assert.equal(store.fundingRange('bybit:BTCUSDT', due - 8 * HOUR, due + 8 * HOUR).length, 2);
    assert.equal(leg().shortApr, null); assert.equal(store.gapEnd('bybit:BTCUSDT', due - 1), due);
    late = false; h.advance(6 * 60_000); await oneTick(engine);
    assert.ok(Math.abs(leg().shortApr! - 0.0144) < 1e-12); assert.equal(store.gapEnd('bybit:BTCUSDT', due - 1), null);
  } finally { store.close(); }
});

for (const days of [3, 8, 102]) test(`13 点缺行而 14 点已入库，暂停 ${days} 天并重启后按旧仓逐笔结息一次`, async t => {
  const h = harness(t), market = h.market.source, read = market.funding, due = Math.floor(START / HOUR) * HOUR + HOUR;
  const settings = settingsFor({ bases: ['BTC'], shortDays: 3, longDays: 7, volDays: 7 });
  let late = true, repairs = 0;
  market.funding = async (...args) => {
    const rows = await read(...args);
    if (args[0] === 'lighter' && args[1] === 'BTC' && args[2].from <= due && args[2].to >= due) {
      if (late) return rows.filter(row => row.time !== due);
      repairs++;
    }
    return rows;
  };
  h.engine.views.settings(settings); await oneTick(h.engine);
  const before = h.engine.views.state(), original = h.store.book();
  const qty = before.book!.accounts.find(row => row.id === 'lighter-1')!.positions[0]!.qty;
  const elapsedHours = days === 3 ? 4 : 2; // 13 点分别落在两小时重叠区之前和之内。
  h.advance(elapsedHours * HOUR); await oneTick(h.engine);
  assert.equal(h.store.fundingRange('lighter:BTC', due, due + HOUR)[0]!.time, due + HOUR);
  assert.match(h.engine.views.state().roundError ?? '', /结算区间待回补/);
  assert.deepEqual(h.store.book(), original);
  h.engine.views.settings({ ...settings, enabled: false, paperAuto: false });
  h.advance(days * DAY); await oneTick(h.engine);
  h.engine.quiesce(); h.store.close();
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    engine.views.settings({ ...settings, paperAuto: false });
    await oneTick(engine);
    assert.equal(engine.views.state().round, null); assert.deepEqual(store.book(), original);
    assert.ok(store.fundingRange('lighter:BTC', due, due + HOUR).length, '保留老仓未入账的实收记录');
    late = false; h.advance(6 * 60_000); await oneTick(engine);
    const resumed = engine.views.state();
    assert.ok(repairs > 0 && resumed.round && resumed.round.id > before.round!.id, resumed.roundError ?? '需要正常回补老仓');
    const paid = resumed.book!.accounts.find(row => row.id === 'lighter-1')!.funding;
    const unit = -qty * PRICE.BTC! * APR.lighter!.BTC! / 8760;
    assert.ok(Math.abs(paid - (days * 24 + elapsedHours) * unit) < 1e-8, `实记 ${paid}，每次 ${unit}`);
    engine.views.plan(); await oneTick(engine);
    assert.equal(engine.views.state().book!.accounts.find(row => row.id === 'lighter-1')!.funding, paid);
  } finally { store.close(); }
});

test('历史读错且尚无缺口行时移出 BTC，补齐两笔之前不平仓或收取平仓费', async t => {
  let broken = false;
  const h = harness(t, { fail: venue => broken && venue === 'lighter' });
  const settings = settingsFor({ bases: ['BTC'] });
  h.engine.views.settings(settings); await oneTick(h.engine);
  const initial = h.engine.views.state(), original = h.store.book();
  const held = initial.book!.accounts.find(row => row.id === 'lighter-1')!.positions[0]!;
  broken = true; h.advance(2 * HOUR); h.engine.views.settings({ ...settings, bases: ['ETH'] }); await oneTick(h.engine);
  const failed = h.engine.views.state();
  assert.equal(h.store.gapEnd('lighter:BTC', START), null);
  assert.deepEqual(failed.book, initial.book);
  assert.match(failed.roundError ?? '', /持仓 lighter:BTC.*场所没有应答/);
  assert.deepEqual(failed.rounds, initial.rounds); assert.deepEqual(h.store.book(), original);
  broken = false; h.advance(5 * 60_000); await oneTick(h.engine);
  const complete = h.engine.views.state(), account = complete.book!.accounts.find(row => row.id === 'lighter-1')!;
  assert.ok(complete.round!.steps.some(row => row.account === account.id && row.base === 'BTC' && row.close));
  assert.ok(!account.positions.some(row => row.base === 'BTC'));
  assert.ok(Math.abs(account.funding - (-held.qty * held.price! * 2 * APR.lighter!.BTC! / 8760)) < 1e-10);
});

test('回滚期间仅 Bybit 写入匿名资金费，重开只清该序列并保留 Lighter 持仓的旧缺口', async t => {
  const h = harness(t), due = Math.floor(START / HOUR) * HOUR + HOUR, read = h.market.source.funding;
  const quotes = h.market.source.quotes;
  h.market.source.quotes = () => quotes().map(q => ({ ...q, nextFundingAt: (Math.floor(h.now() / interval(q.exchange)) + 1) * interval(q.exchange) }));
  h.engine.views.settings(settingsFor({ bases: ['BTC'] })); await oneTick(h.engine);
  let late = true;
  h.market.source.funding = async (...args) => (await read(...args)).filter(row => args[0] !== 'lighter' || row.time !== due || !late);
  h.advance(2 * HOUR); await oneTick(h.engine);
  const original = h.store.book(), clean = h.store.funding('lighter:BTC', 0), prices = h.store.prices('BTC', 0);
  h.engine.quiesce(); h.store.close();
  const db = new DatabaseSync(h.file);
  try {
    db.exec("UPDATE funding SET rate=9 WHERE leg='bybit:BTCUSDT'; INSERT INTO coverage(key,retry_at) VALUES ('funding:bybit:BTCUSDT',0)");
  } finally { db.close(); }
  const store = openFundingBookStore(h.file);
  try {
    assert.equal(store.gapEnd('lighter:BTC', START), due);
    assert.deepEqual(store.funding('lighter:BTC', 0), clean); assert.deepEqual(store.prices('BTC', 0), prices);
    assert.deepEqual(store.funding('bybit:BTCUSDT', 0), []);
    const engine = createFundingBookEngine({ store, source: () => h.market.source, now: h.now });
    await oneTick(engine);
    assert.equal(engine.views.state().round, null); assert.deepEqual(store.book(), original);
    late = false; h.advance(6 * 60_000); await oneTick(engine);
    assert.ok(engine.views.state().round, engine.views.state().roundError ?? '应恢复规划'); assert.equal(store.gapEnd('lighter:BTC', START), null);
    assert.ok(store.funding('bybit:BTCUSDT', 0).every(row => row.rate !== 9));
  } finally { store.close(); }
});

test('旧版只重写 BTC 小时价时，保留绑定同一 Bybit 合约的资金费和其他标的小时价', async t => {
  const h = harness(t);
  h.engine.views.settings(settingsFor()); await oneTick(h.engine);
  const funding = h.store.funding('bybit:BTCUSDT', 0), eth = h.store.prices('ETH', 0), original = h.store.book();
  h.engine.quiesce(); h.store.close();
  const db = new DatabaseSync(h.file);
  try { db.exec("UPDATE prices SET close=9 WHERE base='BTC'; INSERT INTO coverage(key,retry_at) VALUES ('price:BTC:bybit:BTCUSDT',0)"); }
  finally { db.close(); }
  const store = openFundingBookStore(h.file);
  try {
    assert.deepEqual(store.prices('BTC', 0), []);
    assert.deepEqual(store.prices('ETH', 0), eth); assert.deepEqual(store.funding('bybit:BTCUSDT', 0), funding);
    const engine = createFundingBookEngine({ store, source: () => h.market.source, now: h.now });
    await oneTick(engine);
    assert.equal(engine.views.state().round, null); assert.deepEqual(store.book(), original);
  } finally { store.close(); }
});

test('同符号同倍率两个已知上市日隔离冷库，暂缺上市日仍沿用已确认代际', async t => {
  const h = harness(t), market = h.market.source, quotes = market.quotes;
  let listedAt: number | null = START - 200 * DAY;
  market.quotes = () => quotes().map(q => ({ ...q, listedAt }));
  h.engine.views.settings(settingsFor({ bases: ['BTC'], paperAuto: false })); await oneTick(h.engine);
  assert.equal(h.store.prices('BTC', 0).length, 721); assert.equal(h.store.funding('bybit:BTCUSDT', 0).length, 90);
  listedAt = null; h.advance(11 * 60_000); await oneTick(h.engine);
  assert.equal(h.store.prices('BTC', 0).length, 721, '暂缺元数据不清空已有小时线');
  h.engine.quiesce(); h.store.close();
  listedAt = START - HOUR;
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    assert.deepEqual(engine.views.state().risk!.bases, []);
    await oneTick(engine);
    assert.deepEqual(store.prices('BTC', 0), []); assert.deepEqual(store.funding('bybit:BTCUSDT', 0), []);
    assert.equal(store.contract('bybit:BTCUSDT')!.listedAt, listedAt);
    const bound = h.now();
    h.advance(8 * DAY); await oneTick(engine);
    assert.ok(store.prices('BTC', 0).length >= 168 && store.prices('BTC', 0).every(row => row.time > bound));
    assert.ok(store.funding('bybit:BTCUSDT', 0).length > 0 && store.funding('bybit:BTCUSDT', 0).every(row => row.time >= bound));
  } finally { store.close(); }
});

test('Lighter 同名换 marketId 后旧仓跨重启保留，恢复原盘后才按原价平仓', async t => {
  let marketId = 1;
  const h = harness(t, { price: (venue, base) => venue === 'lighter' && marketId === 2 ? 90_000 : PRICE[base]! });
  const market = h.market.source, quotes = market.quotes;
  market.quotes = () => quotes().map(q => q.exchange === 'lighter' ? { ...q, marketId } : q);
  const settings = settingsFor({ bases: ['BTC'] });
  h.engine.views.settings(settings); await oneTick(h.engine);
  const first = h.engine.views.state(), original = h.store.book(), prior = h.store.contract('lighter:BTC');
  const assertUnpriced = (engine: FundingBookEngine) => {
    const state = engine.views.state(), account = state.book!.accounts.find(a => a.id === 'lighter-1')!;
    assert.equal(account.positions[0]!.price, null); assert.equal(account.positions[0]!.unrealized, null);
    assert.equal(state.round, null); assert.equal(state.book!.equity, null);
    assert.equal(account.fees, first.book!.accounts.find(a => a.id === account.id)!.fees);
    assert.deepEqual(state.rounds, first.rounds);
  };
  marketId = 2; assertUnpriced(h.engine);
  h.engine.views.settings({ ...settings, bases: ['ETH'] }); await oneTick(h.engine);
  assertUnpriced(h.engine); assert.deepEqual(h.store.book(), original);
  h.engine.quiesce(); h.store.close();
  const store = openFundingBookStore(h.file);
  try {
    const engine = createFundingBookEngine({ store, source: () => market, now: h.now });
    h.advance(DAY); await oneTick(engine);
    assertUnpriced(engine); assert.deepEqual(store.book(), original);
    assert.deepEqual(store.contract('lighter:BTC'), prior);
    marketId = 1; engine.views.plan(); await oneTick(engine);
    const closed = engine.views.state();
    assert.equal(closed.roundError, null);
    assert.ok(closed.round!.steps.some(step => step.account === 'lighter-1' && step.base === 'BTC' && step.close && step.price === 100_000));
    assert.equal(closed.book!.accounts.find(a => a.id === 'lighter-1')!.realized, 0);
  } finally { store.close(); }
});

test('旧账本只能继承游标之前的目录绑定，缺少身份的老仓跨多次启动仍保留原账', async t => {
  const f = await persistedFixture(t);
  try {
    const raw = JSON.parse(String(f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json)) as PaperBook;
    for (const account of Object.values(raw.accounts)) for (const position of Object.values(account.positions)) delete position.contract;
    f.db.prepare("UPDATE state SET json=? WHERE key='book'").run(JSON.stringify(raw));
    const leg = 'lighter:BTC', prior = f.db.prepare('SELECT * FROM history_contracts WHERE leg=?').get(leg)!;
    f.db.prepare('DELETE FROM history_contracts WHERE leg=?').run(leg);
    const saved = f.snapshot();
    for (let i = 0; i < 2; i++) {
      const engine = f.restart(); await oneTick(engine);
      const state = engine.views.state();
      assert.match(state.roundError ?? '', /原合约身份/); assert.equal(state.book!.equity, null);
      assert.deepEqual(f.snapshot(), saved);
      assert.equal(f.db.prepare('SELECT * FROM history_contracts WHERE leg=?').get(leg), undefined);
      engine.quiesce();
    }
    f.db.prepare('INSERT INTO history_contracts(leg,identity,since,seen,listed_at) VALUES (?,?,?,?,?)')
      .run(leg, prior.identity!, prior.since!, prior.seen!, prior.listed_at!);
    const restored = f.restart(); await oneTick(restored);
    assert.ok(restored.views.state().round!.id > f.saved.round!.id);
    const book = JSON.parse(String(f.db.prepare("SELECT json FROM state WHERE key='book'").get()!.json)) as PaperBook;
    assert.equal(book.accounts['lighter-1']!.positions.BTC!.contract!.identity, prior.identity);
  } finally { f.close(); }
});

test('fundingbook views.state checkedAt 在停用/停止态锚定并在活跃运行态保持实时语义', async t => {
  const { engine, advance, market, now } = harness(t);
  // 1) 未启用时推进时钟，checkedAt 保持不变，序列化 JSON 完全一致（保证 ReadViewCache 命中 204）
  const idle1 = engine.views.state();
  advance(30_000);
  const idle2 = engine.views.state();
  assert.equal(idle2.checkedAt, idle1.checkedAt);
  assert.equal(JSON.stringify(idle2), JSON.stringify(idle1));

  // 2) 运行态下启用且无故障时，checkedAt 随实时时钟推进，绝不在越过 nextRoundAt 或估值期间滞后
  engine.views.settings(settingsFor());
  const active1 = engine.views.state();
  assert.equal(active1.checkedAt, now());
  advance(5_000);
  assert.equal(engine.views.state().checkedAt, now());

  await oneTick(engine);
  const afterRound = engine.views.state();
  assert.ok(afterRound.round !== null);
  assert.ok(afterRound.nextRoundAt !== null && afterRound.nextRoundAt > afterRound.checkedAt);

  // 运行中推进时间越过 nextRoundAt 且不执行采集：checkedAt 必须实时推进以正确反映已到待规划时刻
  advance((afterRound.nextRoundAt! - now()) + 1_000);
  const overdue = engine.views.state();
  assert.equal(overdue.checkedAt, now());
  assert.ok(overdue.checkedAt > overdue.nextRoundAt!);

  // 3) 市场停止（running=false）后推进时钟，checkedAt 重回锚定不随空转时钟漂移（命中 204）
  market.stop();
  const stoppedAt = engine.views.state().checkedAt;
  advance(45_000);
  assert.equal(engine.views.state().checkedAt, stoppedAt);
});

test('缺短窗统计而冻结保持的实仓须保留进 round.accounts.positions 且统计与组合预期年化标空（#77 §六 P1-6）', async t => {
  const h = harness(t);
  const initialSettings = settingsFor({ bases: ['BTC'], shortDays: 3, longDays: 7, volDays: 7 });
  h.engine.views.settings(initialSettings);
  await oneTick(h.engine);
  const opened = h.engine.views.state();
  assert.ok(opened.round && opened.book);
  const heldAccounts = opened.book.accounts.filter(acc => acc.positions.some(p => p.base === 'BTC' && p.qty !== 0));
  assert.ok(heldAccounts.length >= 2 && heldAccounts.some(a => a.id === 'lighter-1'), '首轮应开出包含 lighter-1 的对冲 BTC 持仓');

  // 调大 shortDays 至 14 天并让 lighter 历史资金费仅保留近 7 天（coverage.from <= position.fundingAt 但 > at - 14d + 2h），
  // 触发 hold[BTC] === true 且 lighter 腿 info.stats === null。
  const origFunding = h.market.source.funding;
  const cutoff = h.now() - 7 * DAY;
  h.market.source.funding = async (exchange, symbol, range, signal, expected, listedAt) => {
    const rows = await origFunding(exchange, symbol, range, signal, expected, listedAt);
    if (exchange === 'lighter') return rows.filter(r => r.time >= cutoff);
    return rows;
  };
  h.engine.views.settings({ ...initialSettings, shortDays: 14, longDays: 30 });
  h.advance(15 * 60_000);
  await oneTick(h.engine);

  const after = h.engine.views.state();
  assert.equal(after.roundError, null, `本轮应冻结保持原持仓并正常提交，实际错误：${after.roundError}`);
  assert.ok(after.round && after.round.id > opened.round.id);
  const lighterLeg = after.legs.find(l => l.venue === 'lighter' && l.base === 'BTC')!;
  assert.equal(lighterLeg.shortApr, null, 'lighter 腿应因短窗不足缺统计');
  assert.equal(lighterLeg.adjustedApr, null);

  // 轮次账户视图必须完整保留两侧保持持仓，与 gross 及 book.accounts.positions 一致，绝不静默剔除
  for (const held of heldAccounts) {
    const roundAcc = after.round.accounts.find(a => a.id === held.id)!;
    const roundPos = roundAcc.positions.find(p => p.base === 'BTC');
    assert.ok(roundPos, `${held.id} 的保持实仓不得从 round.accounts[].positions 静默剔除`);
    assert.ok(Math.abs(roundPos.qty - held.positions[0]!.qty) < 1e-9);
    assert.ok(roundAcc.gross > 0);
  }
  const lighterPos = after.round.accounts.find(a => a.id === 'lighter-1')!.positions.find(p => p.base === 'BTC')!;
  assert.equal(lighterPos.adjustedApr, null, '缺统计保持仓 adjustedApr 须为 null');
  assert.equal(lighterPos.shortApr, null, '缺统计保持仓 shortApr 须为 null');
  assert.ok(lighterPos.statsNote && lighterPos.statsNote.length > 0, '缺统计保持仓须带显式说明');
  assert.equal(after.round.expectedApr, null, '含缺统计实仓时组合 expectedApr 须标空而非按 0 累加');
  assert.equal(after.round.optimisticApr, null, '含缺统计实仓时组合 optimisticApr 须标空而非按 0 累加');
});

test('P1-2：fundingbook Hyperliquid 白名单包含 USDT，兼容 discoverMarkets("hyperliquid") 真实结构（BTC=USDT、HYPE=USDC）', async t => {
  const { discoverMarkets } = await import('../src/vendor/perpetual-exchanges.mjs');
  const discovered = await discoverMarkets('hyperliquid', {
    fetchImpl: async () => Response.json({
      universe: [
        { name: 'BTC', szDecimals: 5 },
        { name: 'HYPE', szDecimals: 2 },
      ],
    }),
  });
  const hlBtc = discovered.find(m => m.symbol === 'BTC')!;
  const hlHype = discovered.find(m => m.symbol === 'HYPE')!;
  assert.equal(hlBtc.quoteCurrency, 'USDT');
  assert.equal(hlHype.quoteCurrency, 'USDC');

  const h = harness(t);
  const now = h.now();
  const baseQuotes = h.market.source.quotes;
  h.market.source.quotes = () => [
    ...baseQuotes().filter(q => q.exchange !== 'hyperliquid'),
    {
      exchange: 'hyperliquid', symbol: hlBtc.symbol, base: hlBtc.base, quoteCurrency: hlBtc.quoteCurrency,
      historyIdentity: 'hyperliquid:BTC', listedAt: now - 90 * DAY,
      bid: 90_000, ask: 90_010, mark: 90_005, last: null,
      fundingRate: 0.00015, fundingIntervalHours: 1, nextFundingAt: now + HOUR, fundingAt: now - 1_000,
    },
    {
      exchange: 'hyperliquid', symbol: hlHype.symbol, base: hlHype.base, quoteCurrency: hlHype.quoteCurrency,
      historyIdentity: 'hyperliquid:HYPE', listedAt: now - 90 * DAY,
      bid: 25, ask: 25.05, mark: 25.02, last: null,
      fundingRate: 0.0002, fundingIntervalHours: 1, nextFundingAt: now + HOUR, fundingAt: now - 1_000,
    },
  ];
  h.engine.views.settings(settingsFor({
    accounts: [
      { id: 'hl-1', venue: 'hyperliquid', mmrPct: 2, maxLeverage: 10, takerBps: 4.5 },
      { id: 'bybit-1', venue: 'bybit', mmrPct: 1, maxLeverage: 10, takerBps: 5.5 },
    ],
    bases: ['BTC'],
    shortDays: 3,
    longDays: 7,
    volDays: 7,
  }));
  await oneTick(h.engine);
  const st = h.engine.views.state();
  const hlLeg = st.legs.find(l => l.venue === 'hyperliquid' && l.base === 'BTC');
  assert.ok(hlLeg, 'Hyperliquid BTC(USDT 计价) 应被 fundingbook 正常发现');
  assert.notEqual(hlLeg.note, '行情里没有这个合约', `Hyperliquid BTC 不应提示「行情里没有这个合约」，实际：${hlLeg.note}`);
  assert.ok(hlLeg.currentApr !== null);
});

test('fundingbook SQLite 清理走时间索引且空闲 checkpointPassive 回收 WAL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-fb-idx-'));
  const file = join(dir, 'fundingbook.sqlite');
  try {
    const store = openFundingBookStore(file);
    try {
      const now = Date.UTC(2026, 11, 1, 12, 0);
      store.addFunding(
        'binance:BTCUSDT',
        Array.from({ length: 120 }, (_, i) => ({ time: now - (200 - i) * HOUR, rate: 0.0001 })),
        'funding:binance:BTCUSDT',
        { from: now - 200 * HOUR, to: now - 80 * HOUR, error: null, retryAt: 0 },
      );
      store.addPrices(
        'BTC',
        Array.from({ length: 120 }, (_, i) => ({ time: now - (200 - i) * HOUR, close: 90_000 + i })),
        'price:BTC:binance:BTCUSDT',
        { from: now - 200 * HOUR, to: now - 80 * HOUR, error: null, retryAt: 0 },
      );
      store.prune(now - 100 * HOUR);
      store.checkpointPassive();
      const walSize = (() => { try { return statSync(`${file}-wal`).size; } catch { return 0; } })();
      assert.equal(walSize, 0, '无并发读锁时 checkpointPassive 应截断空闲 WAL 文件');
    } finally {
      store.close();
    }
    const inspect = new DatabaseSync(file, { readOnly: true });
    try {
      const planFunding = (inspect.prepare('EXPLAIN QUERY PLAN DELETE FROM funding WHERE time < ?').all(0) as { detail: string }[]).map(r => r.detail).join(' | ');
      const planPrices = (inspect.prepare('EXPLAIN QUERY PLAN DELETE FROM prices WHERE time < ?').all(0) as { detail: string }[]).map(r => r.detail).join(' | ');
      assert.match(planFunding, /USING (COVERING )?INDEX funding_time/);
      assert.match(planPrices, /USING (COVERING )?INDEX prices_time/);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
