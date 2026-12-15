// 阶段 1 快速下单管线专项测试（fast EIP-712 对拍与基准、单次 saveLiveIntent 与 #9 回滚、dirty 重扫、WAL checkpointPassive、history-worker 与 lead-runtime-worker）。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import test from 'node:test';
import { agentResponse } from './fixtures/dex-agent.ts';
import { Wallet } from 'ethers';
import { addressOf, warmSecp256k1 } from '../src/aster/eip712.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { actionHash, hip3Asset, iocOrderAction, signL1Action } from '../src/varlighter/hyperliquid.ts';
import { createLeadTesterWorkerProxy, proxyEnvOnly } from '../src/varlighter/lead-runtime-worker.ts';
import { LeadError } from '../src/varlighter/lead.ts';
import {
  DEFAULT_LIVE_EXEC, LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_KEY, LIVE_EXEC_MORE_KEY,
  LIVE_SETTINGS_KEY, createLiveTrader, type LivePosition, type LiveSignal, type LiveStore,
} from '../src/varlighter/live.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { createVarLighterEngine, SETTINGS_KEY, VarLighterError } from '../src/varlighter/engine.ts';
import { HistoryWindowCache } from '../src/varlighter/query-worker.ts';
import { pairKey, type LegInfo, type PairInfo, type Sample, type VenueId } from '../src/varlighter/model.ts';
import type { OrderOutcome, VenueOrder } from '../src/varlighter/orders.ts';
import { openVarLighterStore, prepareSampleAfterAt } from '../src/varlighter/store.ts';
import { checkpointFile } from '../src/varlighter/checkpoint-worker.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL, ParamsError } from '../src/varlighter/strategy.ts';
import { parsePairHistory } from '../web/src/varlighter/overview-series.ts';

const T0 = Date.parse('2026-11-28T10:00:00Z');
const ENTROPY_KEY = '0x' + '22'.repeat(32);
const LIGHTER_KEY = 'cd'.repeat(40);
const ADDRESS = '0x00000000000000000000000000000000000000ab';
const LEGACY_BRAKES = { hedgeQuietMs: 0, openQuoteMaxAgeMs: 0, openSignalMaxLagMs: 0, volatilityPauseBps: 0, missPauseCount: 0, momentumBlockBps: 0 } as const;

const leg = (venue: VenueId, symbol: string, id: number): LegInfo => ({
  venue, symbol,
  market: {
    venue, symbol, name: symbol, id,
    ...(venue === 'entropy' ? { coin: `io:${symbol}` } : {}),
    mark: 100, index: null, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0,
  },
});
const pairOf = (a: LegInfo, b: LegInfo): PairInfo => ({
  key: pairKey(a, b, 1), a, b, ratio: 1, symbol: a.symbol, name: a.symbol, kind: 'equity', identity: 'verified', gapBps: 0, custom: false, note: '',
});
function makeSample(key: string, t: number, aMid: number, bMid: number): Sample {
  return {
    symbol: key, t, receivedAt: t, regime: 'all', ratio: 1, captureKind: 'decision', decisionAt: t, aRxAt: t, bRxAt: t, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    aAt: t, aMark: aMid, aIndex: null, aFunding: 0, aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.02, aAsk1k: aMid + 0.02, aBid100k: null, aAsk100k: null, aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: t - 200, bMark: bMid, bIndex: bMid, bFunding: 0, bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.02, bAsk1k: bMid + 0.02, bBid100k: null, bAsk100k: null, bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bBidTk: null, bAskTk: null, bTkAt: null,
  };
}

test('fast EIP-712：warmSecp256k1 后随机多组 signL1Action 与 ethers.Wallet.signTypedData 字节一致且单次平均 < 5 ms', async () => {
  warmSecp256k1();
  const wallet = new Wallet(ENTROPY_KEY);
  const domain = {
    name: 'Exchange',
    version: '1',
    chainId: 1337,
    verifyingContract: '0x0000000000000000000000000000000000000000',
  };
  const types = {
    Agent: [
      { name: 'source', type: 'string' },
      { name: 'connectionId', type: 'bytes32' },
    ],
  };

  for (let i = 0; i < 20; i++) {
    const mainnet = i % 2 === 0;
    const cloid = `0x${(i + 1).toString(16).padStart(32, 'a')}`;
    const action = iocOrderAction([{
      asset: hip3Asset(2 + (i % 5), i % 30),
      isBuy: i % 3 === 0,
      price: Number((100 + i * 1.25).toFixed(2)),
      size: Number((0.25 + i * 0.1).toFixed(2)),
      reduceOnly: i % 4 === 0,
      cloid,
    }]);
    const nonce = T0 + i * 17;
    const got = signL1Action(action, nonce, ENTROPY_KEY, mainnet);
    const conn = '0x' + Buffer.from(actionHash(action, nonce)).toString('hex');
    const refHex = await wallet.signTypedData(domain, types, { source: mainnet ? 'a' : 'b', connectionId: conn });
    const refR = '0x' + refHex.slice(2, 66);
    const refS = '0x' + refHex.slice(66, 130);
    const refV = parseInt(refHex.slice(130, 132), 16);
    assert.equal(BigInt(got.r), BigInt(refR), `r mismatch at #${i}`);
    assert.equal(BigInt(got.s), BigInt(refS), `s mismatch at #${i}`);
    assert.equal(got.v, refV, `v mismatch at #${i}`);
  }

  const sampleAction = iocOrderAction([{ asset: hip3Asset(2, 3), isBuy: true, price: 180.5, size: 1.25, reduceOnly: false }]);
  const tStart = performance.now();
  for (let i = 0; i < 50; i++) signL1Action(sampleAction, T0 + i, ENTROPY_KEY, true);
  const avgMs = (performance.now() - tStart) / 50;
  assert.ok(avgMs < 5, `signL1Action 均值应 < 5ms，实测 ${avgMs.toFixed(3)}ms`);
});

test('live.ts 热路径：单次 saveLiveIntent 开仓、onOrderSent 后置于 place() 发起、#9 失败草稿保存与 dirty 重扫', async t => {
  const dir = makeTempDir('tp-fast-live-');
  const rawStore = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { rawStore.close(); removeTempDir(dir); });

  const keys = createLiveKeysStore(dir);
  keys.set('lighter', { accountIndex: 987654, apiKeyIndex: 5, privateKey: LIGHTER_KEY });
  keys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });

  const NVDA = pairOf(leg('lighter', 'NVDA', 7), leg('entropy', 'NVDA', 3));
  const GOLD = pairOf(leg('lighter', 'PAXG', 12), leg('entropy', 'PAXG', 8));
  const pairs = new Map<string, PairInfo>([[NVDA.key, NVDA], [GOLD.key, GOLD]]);

  rawStore.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [NVDA.key, GOLD.key], limits: { perTradeUsd: 100, maxOpen: 3, dailyLossUsd: 100, slippageBps: 30 } }, T0);
  const execTestCfg = { ...DEFAULT_LIVE_EXEC, firstLeg: 'a', hedgeWaitSec: 0, revertMinNetBps: -100 };
  rawStore.setState(LIVE_EXEC_KEY, execTestCfg, T0);
  rawStore.setState(LIVE_EXEC_MORE_KEY, execTestCfg, T0);
  rawStore.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, T0);

  let clock = T0;
  let saveLiveCalls = 0, saveLiveIntentCalls = 0, failNextIntent = false;
  let savedDraftsOnFallback: LivePosition[] = [];
  const spyStore: LiveStore = {
    writeLiveTransaction: rawStore.writeLiveTransaction,
    saveLive(pos) { saveLiveCalls++; savedDraftsOnFallback.push(structuredClone(pos)); rawStore.saveLive(pos); },
    saveLiveState(key, value, at) { rawStore.saveLiveState(key, value, at); },
    saveLiveIntent(rKey, rVal, pos, at) {
      if (failNextIntent) { failNextIntent = false; throw new Error('disk busy'); }
      saveLiveIntentCalls++;
      rawStore.saveLiveIntent(rKey, rVal, pos, at);
    },
    liveActive: () => rawStore.liveActive(),
    liveClosed: limit => rawStore.liveClosed(limit),
    liveNetSince: since => rawStore.liveNetSince(since),
    liveTotals: () => rawStore.liveTotals(),
    liveTradedClosed: limit => rawStore.liveTradedClosed(limit),
    liveSummaryRows: () => rawStore.liveSummaryRows(),
    state: <T>(key: string) => rawStore.state<T>(key),
    setState: (key, value, at) => rawStore.setState(key, value, at),
    event: (at, kind, symbol, msg) => rawStore.event(at, kind, symbol, msg),
  };

  let nvdaPlaceStarted = 0, goldPlaceStarted = 0;
  let releaseNvda!: (o: OrderOutcome) => void;
  let onOrderSentAfterPlace = false;
  let onOrderSentCalls = 0;

  const live = createLiveTrader({
    store: spyStore,
    keys,
    now: () => clock,
    log: () => {},
    venueProblem: () => null,
    pairOf: k => pairs.get(k),
    takerFeeBps: () => 0,
    quote: legInfo => legInfo.venue === 'lighter'
      ? { bid: 100.39, ask: 100.41, at: clock, changedAt: clock }
      : { bid: 99.99, ask: 100.01, at: clock, changedAt: clock },
    account: () => ({ at: clock, snapshot: { available: 1000, equity: 1000, collateral: 1000, positions: [] } }),
    readAccount: async () => ({ available: 1000, equity: 1000, collateral: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
    onOrderSent: () => {
      onOrderSentCalls++;
      // firstLeg 为 a（lighter）不触发 onOrderSent；第二腿 entropy 发单时应先发起 place() 再触发此回调。
      onOrderSentAfterPlace = nvdaPlaceStarted > 0 || goldPlaceStarted > 0;
    },
    trader: venue => ({
      place: async (order: VenueOrder) => {
        if (order.market.symbol === 'NVDA' && venue === 'lighter') {
          nvdaPlaceStarted++;
          return await new Promise<OrderOutcome>(resolve => { releaseNvda = resolve; });
        }
        if (order.market.symbol === 'PAXG') goldPlaceStarted++;
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '成交', ackAt: clock, confirmAt: clock, confirmSource: 'ws', submitTransport: 'ws' };
      },
      resolve: async () => ({ kind: 'absent', reason: '无' }),
    }),
  });

  const makeSig = (sym: string, t: number): { sig: LiveSignal; s: Sample } => {
    const s = makeSample(sym, t, 100.4, 100.0);
    return {
      s,
      sig: {
        direction: 'a_rich', notionalUsd: 50, signalAt: t,
        check: { entryBps: 5, exitBps: 5, stopBps: 60, slippageBps: 1, minNetBps: 0 },
        strategy: { entrySpread: 50, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false, signalBbo: { aBid: s.aBid0, aAsk: s.aAsk0, bBid: s.bBid0, bAsk: s.bAsk0, at: t } },
      },
    };
  };

  // 1. 单次 saveLiveIntent 开仓：prepare() + drive() 同步前缀不触发前置 saveLive，仅 1 次 saveLiveIntent；且 drive 处于 isBusy。
  const sig1 = makeSig(NVDA.key, clock);
  const commit1 = live.prepare(NVDA, sig1.sig, sig1.s);
  assert.equal(typeof commit1, 'function', `prepare returned: ${String(commit1)}`);
  (commit1 as () => void)();
  assert.equal(saveLiveCalls, 0, '首笔开仓应省去前置 saveLive 草稿落库');
  assert.equal(saveLiveIntentCalls, 1, '开仓意图由单次 saveLiveIntent 提交');
  assert.equal(nvdaPlaceStarted, 1);
  assert.equal(live.isBusy(), true, '第一腿在途时 isBusy 为 true');

  // 2. isBusy 期间再开 GOLD：触发 dirty=true，第一腿结算完后在同一个 drive() 内通过 dirty 重扫继续推到对冲/开仓，无需等下一秒 tick！
  const sig2 = makeSig(GOLD.key, clock);
  const commit2 = live.prepare(GOLD, sig2.sig, sig2.s);
  assert.equal(typeof commit2, 'function');
  (commit2 as () => void)();
  releaseNvda({ kind: 'done', filledQty: 0.49, avgPrice: 100.1, note: '成交', ackAt: clock, confirmAt: clock, confirmSource: 'ws', submitTransport: 'ws' });
  await live.idle();
  assert.equal(live.isBusy(), false);
  assert.ok(goldPlaceStarted >= 1, 'dirty 重扫应在同一轮 drive 内推完 GOLD');
  assert.ok(onOrderSentCalls >= 1 && onOrderSentAfterPlace, 'Entropy 对冲单应先发起 place() 再记订单关联');

  // 3. #9 场景：saveLiveIntent 失败时必须补救 saveLive 保存无 pending 草稿，保证下次可安全重试。
  const ETH = pairOf(leg('lighter', 'ETH', 15), leg('entropy', 'ETH', 16));
  pairs.set(ETH.key, ETH);
  rawStore.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [NVDA.key, GOLD.key, ETH.key], limits: { perTradeUsd: 100, maxOpen: 4, dailyLossUsd: 100, slippageBps: 30 } }, ++clock);
  live.update({ pairs: [NVDA.key, GOLD.key, ETH.key] }, k => pairs.has(k));
  const beforeFallbackSaves = saveLiveCalls;
  savedDraftsOnFallback = [];
  failNextIntent = true;
  const sig3 = makeSig(ETH.key, clock);
  const commit3 = live.prepare(ETH, sig3.sig, sig3.s);
  assert.equal(typeof commit3, 'function');
  (commit3 as () => void)();
  await live.idle();
  assert.ok(saveLiveCalls > beforeFallbackSaves, 'saveLiveIntent 失败时必须触发草稿回滚保存 (#9)');
  const savedDraft = savedDraftsOnFallback.find(p => p.symbol === ETH.key);
  assert.ok(savedDraft && savedDraft.pending === null && savedDraft.state === 'opening', '回滚草稿必须保留且 pending 为空');
});

test('store.ts：prepareSampleAfterAt（含新旧两表）与 WAL checkpointPassive', t => {
  const dir = makeTempDir('tp-store-fast-');
  const file = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(file);
  t.after(() => { store.close(); removeTempDir(dir); });

  const key = 'var:NVDA|rh:NVDA';
  store.addSamples([makeSample(key, T0 + 10_000, 100, 100), makeSample(key, T0 + 30_000, 101, 101)]);

  // 也向旧 samples 表写一条更早的历史时间点（兼容旧键），核实 prepareSampleAfterAt 合并两表最小值。
  const ro = new DatabaseSync(file);
  try {
    ro.prepare(`INSERT INTO samples (symbol, t, received_at, regime, var_mark, var_bid0, var_ask0, var_bid1k, var_ask1k, rh_at, rh_bid0, rh_ask0)
      VALUES (?, ?, ?, 'all', 100, 99.9, 100.1, 99.8, 100.2, ?, 99.9, 100.1)`).run('rh:NVDA', T0 + 20_000, T0 + 20_000, T0 + 20_000);
    const nextAt = prepareSampleAfterAt(ro);
    assert.equal(nextAt(key, T0 + 10_000), T0 + 20_000, '应取 leg_samples 与旧 samples 中严格大于 after 的最早时间');
    assert.equal(nextAt(key, T0 + 20_000), T0 + 30_000);
    assert.equal(nextAt(key, T0 + 30_000), null);
  } finally {
    ro.close();
  }

  const cp = store.checkpointPassive();
  assert.equal(typeof cp.busy, 'number');
  assert.equal(typeof cp.log, 'number');
  assert.equal(typeof cp.checkpointed, 'number');
});

test('文件库 PASSIVE 后台检查点保留在读快照，解除读锁后补齐，路径失效不新建库', async t => {
  const dir = makeTempDir('tp-dex-wal-'), file = path.join(dir, '历史 #1.sqlite');
  const store = openVarLighterStore(file), reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => { reader.close(); store.close(); removeTempDir(dir); });
  const key = 'var:NVDA|rh:NVDA';
  store.addSamples([makeSample(key, T0, 100, 100)]);
  reader.exec('BEGIN');
  const count = () => reader.prepare('SELECT COUNT(*) AS n FROM leg_samples').get()!.n;
  assert.equal(count(), 1);
  store.addSamples([makeSample(key, T0 + 1000, 102, 100)]);
  const held = await store.checkpointInBackground();
  assert.ok(held.log > held.checkpointed && held.checkpointed >= 0, JSON.stringify(held));
  assert.equal(count(), 1);
  reader.exec('COMMIT');
  const next = await store.checkpointInBackground();
  assert.equal(next.busy, 0); assert.equal(next.checkpointed, next.log); assert.equal(count(), 2);
  const missing = path.join(dir, 'missing.sqlite');
  await assert.rejects(checkpointFile(missing), /unable to open database file/);
  assert.equal(existsSync(missing), false);
});

test('主循环检查点失败下周期再试，在途去重，停服等它退出', async t => {
  const store = openVarLighterStore(':memory:');
  let now = T0, stopped = false, release!: () => void, attempts = 0;
  const log: string[] = [], waiters = new Set<() => void>();
  const next = async () => { for (const f of [...waiters]) { waiters.delete(f); f(); } await new Promise(resolve => setImmediate(resolve)); };
  t.mock.method(store, 'checkpointInBackground', async () => {
    if (++attempts === 1) throw Error('临时忙');
    await new Promise<void>(r => { release = r; });
    return { busy: 0, log: 1, checkpointed: 1, sqliteMs: 0 };
  });
  const engine = createVarLighterEngine({ store, now: () => now, log: line => log.push(line),
    connect: () => { throw Error('未配置场所'); }, fetchImpl: async () => Response.json({ listings: [], code: 200, order_book_details: [] }) });
  const running = engine.loop({ stopped: () => stopped, pause: () => new Promise(resolve => waiters.add(resolve)) });
  let done = false;
  void running.then(() => { done = true; });
  try {
    now += 30_000; await next();
    assert.equal(attempts, 1); assert.ok(log.some(s => s.includes('临时忙')));
    now += 30_000; await next();
    now += 30_000; await next();
    assert.equal(attempts, 2);
    stopped = true; await next();
    assert.equal(done, false);
  } finally { stopped = true; release?.(); await next(); await running; engine.close(); }
  assert.equal(done, true);
});

test('HistoryWindowCache：失效后同一时刻也须另读，旧任务保留容量占用且退出不影响新任务（#213）', async () => {
  const cache = new HistoryWindowCache<string>(2, 60_000);
  const read = (time: number, factory: () => Promise<string>) => cache.runInflight('pair:1h', 'pair', time - 3_600_000, time, factory);
  const unexpected = async () => assert.fail('同一窗口应复用在途查询');
  for (const invalidate of [() => cache.deleteByKeys(new Set(['pair'])), () => cache.deleteByKey('pair'), () => cache.clear()]) {
    let finishOld!: (value: string) => void, finishNew!: (value: string) => void;
    const old = read(T0, () => new Promise(resolve => { finishOld = resolve; }));
    cache.deleteByKey('other');
    assert.strictEqual(read(T0, unexpected), old);
    invalidate();
    const fresh = read(T0, () => new Promise(resolve => { finishNew = resolve; }));
    assert.notStrictEqual(fresh, old);
    assert.strictEqual(read(T0, unexpected), fresh);
    await assert.rejects(read(T0 + 25, unexpected), (err: unknown) => err instanceof VarLighterError && err.status === 503 && err.code === 'history_busy');
    finishOld('old');
    assert.equal(await old, 'old');
    assert.strictEqual(read(T0, unexpected), fresh);
    await assert.rejects(read(T0 + 25, async () => { throw new Error('worker failed'); }), /worker failed/);
    assert.equal(await read(T0 + 25, async () => 'retry'), 'retry');
    finishNew('fresh');
    assert.equal(await fresh, 'fresh');
  }
  const span = 3_600_000;
  const bounds = { firstSampleAt: null, firstInRangeAt: null, nextAt: null };
  cache.set('pair:1h', 'pair', T0 + 25 - span, span, span, T0 + 25, bounds, 'newer');
  cache.set('pair:1h', 'pair', T0 - span, span, span, T0, { ...bounds, nextAt: T0 + 25 }, 'late');
  assert.equal(cache.get('pair:1h', T0 + 25 - span, T0 + 25), 'newer', '旧结果迟到不能覆盖已完成的新窗口');
});

test('history-worker.ts：并发历史各守时间窗口，样本、统计与独立读取一致并能通过总览解析（#213）', async t => {
  const dir = makeTempDir('tp-hist-worker-', t);
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));

  const key = 'rh:BTC|lighter:BTC';
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10 },
    symbols: { [key]: { ...DEFAULT_SYMBOL, enabled: true } },
    confirmed: [key],
    combos: ['rh|lighter'],
    pairs: [],
    auto: [],
  }, T0);
  const samples = Array.from({ length: 15 }, (_, i) => makeSample(key, T0 - (15 - i) * 60_000, 100 + (i % 3) * 0.2, 100));
  store.addSamples([
    makeSample(key, T0 - 3_600_000, 98, 100),
    ...samples,
    makeSample(key, T0 + 50, 102, 100),
  ]);
  const closedAt = T0 + 25 - 86_400_000;
  store.saveLive({
    id: 'arb-24h', symbol: key, state: 'closed', step: 'settle', direction: 'a_rich', ratio: 1,
    openedAt: closedAt - 60_000, updatedAt: closedAt, closedAt, closeReason: 'revert', singleLeg: false,
    a: { venue: 'rh', symbol: 'BTC', side: 'sell', qty: 1, entryQuote: 101, exitQty: 1, exitQuote: 100, feesUsd: 0, estimated: false },
    b: { venue: 'lighter', symbol: 'BTC', side: 'buy', qty: 1, entryQuote: 100, exitQty: 1, exitQuote: 100, feesUsd: 0, estimated: false },
    plan: { qty: 1, limit: 101 }, pending: null, tries: 1, retryAt: 0, netUsd: 1, note: '',
    strategy: { notionalUsd: 100, entrySpread: 100, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false, arb: true },
  });

  const market = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', mark_price: '100' };
  const fakeSock = (): SocketLike => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} });
  let clock = T0;
  const makeEngine = (store: ReturnType<typeof openVarLighterStore>) => createVarLighterEngine({
    store,
    now: () => clock,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, order_book_details: [market] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    connect: () => fakeSock(),
  });

  const engine = makeEngine(store);
  const reference = makeEngine(openVarLighterStore(store.file));
  for (const reader of [engine, reference]) {
    await reader.refreshCatalog(new AbortController().signal, 'rh');
    await reader.refreshCatalog(new AbortController().signal, 'lighter');
  }
  let stopped = false;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const loopPromise = engine.loop({ stopped: () => stopped, pause: () => pause });

  try {
    // 同一 JS 轮次同步派发，首个 worker 的 exit 事件必定还未被主线程处理。
    const first = engine.views.symbolAsync(key, 1);
    const duplicate = engine.views.symbolAsync(key, 1);
    clock += 25;
    const [a, same, b] = await Promise.all([first, duplicate, engine.views.symbolAsync(key, 1)]);
    assert.strictEqual(same.points, a.points, '完全相同的在途窗口复用一次回放');
    assert.deepEqual(same, a);
    const check = (view: typeof a, time: number, count: number) => {
      clock = time;
      const expected = reference.views.symbol(key, 1);
      assert.equal(view.to, time);
      assert.deepEqual(parsePairHistory(view, expected, 1), parsePairHistory(expected, expected, 1));
      assert.equal(view.samples, count);
      assert.deepEqual(view.stats, expected.stats);
    };
    check(a, T0, 16);
    check(b, T0 + 25, 15);
    clock = T0 + 49;
    const cached = await engine.views.symbolAsync(key, 1);
    assert.strictEqual(cached.points, b.points, '完成缓存未跨样本边界时仍复用');
    check(cached, clock, 15);
    clock = T0 + 50;
    check(await engine.views.symbolAsync(key, 1), clock, 16);

    const unchanged = engine.views.symbolAsync(key, 12);
    clock += 25;
    const [c, d] = await Promise.all([unchanged, engine.views.symbolAsync(key, 12)]);
    assert.deepEqual(c.points, d.points, '两次查询之间没有样本跨界');
    assert.deepEqual(c.stats, d.stats);
    assert.equal(d.to - c.to, 25);

    clock = T0;
    const arb = engine.views.arbHistory(key, 1);
    clock += 25;
    const [before, after] = await Promise.all([arb, engine.views.arbHistory(key, 1)]);
    assert.equal(before.sampleCount, 16);
    assert.equal(after.sampleCount, 15);
    const expected = await reference.views.arbHistory(key, 1);
    assert.deepEqual(after.points, expected.points);
    assert.deepEqual(after.summary, expected.summary);
    assert.equal(after.telemetryTrades24h, 1);
    clock++;
    for (const [reader, previous] of [[engine, after], [reference, expected]] as const) {
      const next = await reader.views.arbHistory(key, 1);
      assert.strictEqual(next.points, previous.points, '未跨行情边界，继续复用回放');
      assert.equal(next.telemetryTrades24h, 0, '刚离开 24 小时窗口的平仓不再计入');
    }

    await assert.rejects(() => engine.views.symbolAsync('unknown:NOPE|rh:NOPE', '12'), (err: unknown) => err instanceof VarLighterError && err.code === 'unknown_symbol');
  } finally {
    stopped = true;
    release();
    await loopPromise;
    engine.close();
    reference.close();
  }
});

test('lead-runtime-worker.ts：proxyEnvOnly 隔离凭据环境变量、Worker RPC 与关闭生命周期（L211）', async t => {
  const cleanEnv = proxyEnvOnly({
    HTTP_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7891',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    NO_PROXY: '127.0.0.1,localhost',
    EMPTY_HTTP_PROXY: '',
    VAR_TOKEN: 'should-not-leak',
    DEX_PRIVATE_KEY: '0xsecret',
    PATH: 'C:\\Windows',
  } as NodeJS.ProcessEnv);
  assert.deepEqual(cleanEnv, {
    HTTP_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7891',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    NO_PROXY: '127.0.0.1,localhost',
  });

  const dir = makeTempDir('tp-lead-worker-', t);
  const proxy = createLeadTesterWorkerProxy({
    leadStoreFile: path.join(dir, 'lead.sqlite'),
    log: () => {},
    dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
  });

  try {
    const view = await proxy.view({ compact: true, fetchCatalog: false });
    assert.deepEqual(view.watchers, []);
    await assert.rejects(
      () => proxy.addWatcher({ symbol: 'NVDA', leads: {}, targets: {} }),
      (err: unknown) => err instanceof ParamsError,
    );
    await assert.rejects(
      () => proxy.addWatcher({ symbol: 'UNKNOWN', leads: { binance_perp: 'UNKNOWNUSDT' }, targets: { lighter: 'UNKNOWN' } }),
      (err: unknown) => err instanceof LeadError && err.code === 'unknown_market',
    );
    proxy.updateMarkets({ lighter: [], rh: [], entropy: [] });
  } finally {
    proxy.close();
    await proxy.idle();
  }
  await assert.rejects(() => proxy.view({ compact: true, fetchCatalog: false }), err => err instanceof LeadError && err.status === 503);
});

test('R3 回归（P1）：syncPrivateStreams 异步预热在同 tick 删钥/换钥后不复活旧凭据或不误杀新私有流', async t => {
  const dir = makeTempDir('tp-warm-race-', t);
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));

  const keys = createLiveKeysStore(dir);
  keys.set('lighter', { accountIndex: 987654, apiKeyIndex: 5, privateKey: LIGHTER_KEY });
  keys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });

  let nonceCalls = 0, perpDexCalls = 0;
  const sockets: (SocketLike & { triggerOpen: () => void })[] = [];
  const fakeSock = () => {
    const s: SocketLike & { triggerOpen: () => void } = {
      readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
      send() {},
      triggerOpen() { s.readyState = 1; s.onopen?.({}); },
      close() { s.readyState = 3; },
    };
    sockets.push(s);
    return s;
  };
  const market = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', mark_price: '100' };
  const engine = createVarLighterEngine({
    store,
    liveKeys: keys,
    now: () => T0,
    signerProblem: () => null,
    lighterSigner: async () => ({ signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: '0x1' }), createAuthToken: () => 'tok' }),
    fetchImpl: async (url, init) => {
      if (url.includes('/nextNonce')) { nonceCalls++; return new Response(JSON.stringify({ code: 200, nonce: 1 })); }
      const raw = init?.body ? String(init.body) : '';
      const identity = agentResponse(raw ? JSON.parse(raw).type : null, ADDRESS, addressOf(ENTROPY_KEY));
      if (identity) return identity;
      if (raw.includes('perpDexs')) { perpDexCalls++; return new Response(JSON.stringify([null, { name: 'xyz' }, { name: 'io' }])); }
      return new Response(JSON.stringify({ code: 200, order_book_details: [market] }));
    },
    connect: fakeSock,
  });

  try {
    engine.startStreams();
    // 1. 先排队异步 warm，并在 setImmediate 执行前同步删除两个场所凭据。
    await engine.views.liveSettings({ on: true });
    engine.views.liveKeysRemove({ venue: 'lighter' });
    engine.views.liveKeysRemove({ venue: 'entropy' });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(nonceCalls, 0, '删钥后 setImmediate 预热不得拉取 nextNonce 复活旧 Lighter 凭据');
    assert.equal(perpDexCalls, 0, '删钥后 setImmediate 预热不得触发 Entropy 预热');
    assert.deepEqual(engine.views.live().privateStreams, {});
    assert.equal(engine.views.live().entropyExec, null);

    // 2. 同 tick 换密钥（apiKeyIndex 6 -> 9）：旧 setImmediate 被跳过，仅新密钥保留已 start 的私有流且仅预热一次。
    keys.set('lighter', { accountIndex: 987654, apiKeyIndex: 6, privateKey: LIGHTER_KEY });
    engine.views.liveSettings({ on: true });
    const countBeforeRotate = sockets.length;
    engine.views.liveKeys({ venue: 'lighter', accountIndex: 987654, apiKeyIndex: 9, privateKey: LIGHTER_KEY });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(nonceCalls, 1, '换钥后仅新凭据执行一次 nextNonce 预热');
    const latestSock = sockets.at(-1)!;
    assert.ok(sockets.length > countBeforeRotate && latestSock.readyState !== 3, '新密钥对应的私有流必须保持启动、不被旧回调关停');
  } finally {
    engine.close();
  }
});

test('R3 第 2 轮 P2 回归：live busy 写库失败不残留在途草稿、>16 轮溢出 reschedulePending 被 idle() 排干', async t => {
  const dir = makeTempDir('tp-live-overflow-');
  const rawStore = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { rawStore.close(); removeTempDir(dir); });

  const keys = createLiveKeysStore(dir);
  keys.set('lighter', { accountIndex: 987654, apiKeyIndex: 5, privateKey: LIGHTER_KEY });
  keys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });

  const NVDA = pairOf(leg('lighter', 'NVDA', 7), leg('entropy', 'NVDA', 3));
  const GOLD = pairOf(leg('lighter', 'PAXG', 12), leg('entropy', 'PAXG', 8));
  const EXTRA_PAIRS = Array.from({ length: 20 }, (_, i) => pairOf(leg('lighter', `P${String(i).padStart(2, '0')}`, 20 + i), leg('entropy', `P${String(i).padStart(2, '0')}`, 120 + i)));
  const pairs = new Map<string, PairInfo>([[NVDA.key, NVDA], [GOLD.key, GOLD], ...EXTRA_PAIRS.map(p => [p.key, p] as const)]);
  const extraIndex = new Map<string, number>(EXTRA_PAIRS.map((p, i) => [p.a.symbol, i]));
  let clock = T0;
  rawStore.setState(LIVE_SETTINGS_KEY, { on: true, pairs: [NVDA.key, GOLD.key, ...EXTRA_PAIRS.map(p => p.key)], limits: { perTradeUsd: 100, maxOpen: 3, dailyLossUsd: 100, slippageBps: 30 } }, clock);
  const execCfg = { ...DEFAULT_LIVE_EXEC, firstLeg: 'a', hedgeWaitSec: 0, hedgeQuietMs: 0, revertMinNetBps: -100 };
  rawStore.setState(LIVE_EXEC_KEY, execCfg, clock);
  rawStore.setState(LIVE_EXEC_MORE_KEY, execCfg, clock);
  rawStore.setState(LIVE_EXEC_BRAKES_KEY, LEGACY_BRAKES, clock);

  let failSave = false;
  const spyStore: LiveStore = {
    writeLiveTransaction: rawStore.writeLiveTransaction,
    saveLive(pos) { if (failSave) throw new Error('disk full'); rawStore.saveLive(pos); },
    saveLiveState(key, value, at) { rawStore.saveLiveState(key, value, at); },
    saveLiveIntent(rKey, rVal, pos, at) { rawStore.saveLiveIntent(rKey, rVal, pos, at); },
    liveActive: () => rawStore.liveActive(),
    liveClosed: limit => rawStore.liveClosed(limit),
    liveNetSince: since => rawStore.liveNetSince(since),
    liveTotals: () => rawStore.liveTotals(),
    liveTradedClosed: limit => rawStore.liveTradedClosed(limit),
    liveSummaryRows: () => rawStore.liveSummaryRows(),
    state: <T>(key: string) => rawStore.state<T>(key),
    setState: (key, value, at) => rawStore.setState(key, value, at),
    event: (at, kind, symbol, msg) => rawStore.event(at, kind, symbol, msg),
  };

  let heldOnce = false;
  let chainCount = 0;
  let releaseHold!: (o: OrderOutcome) => void;
  let live!: ReturnType<typeof createLiveTrader>;
  const makeSig = (sym: string) => {
    const s = makeSample(sym, clock, 100.4, 100.0);
    return {
      s,
      sig: {
        direction: 'a_rich' as const, notionalUsd: 50, signalAt: clock,
        check: { entryBps: 5, exitBps: 5, stopBps: 60, slippageBps: 1, minNetBps: 0 },
        strategy: { entrySpread: 50, entryBaseline: 0, entryRegime: 'all' as const, aFeeBps: 0, bFeeBps: 0, estimated: false, signalBbo: { aBid: s.aBid0, aAsk: s.aAsk0, bBid: s.bBid0, bAsk: s.bAsk0, at: clock } },
      },
    };
  };
  live = createLiveTrader({
    store: spyStore,
    keys,
    now: () => clock,
    log: () => {},
    venueProblem: () => null,
    pairOf: k => pairs.get(k),
    takerFeeBps: () => 0,
    quote: legInfo => legInfo.venue === 'lighter'
      ? { bid: 100.39, ask: 100.41, at: clock, changedAt: clock }
      : { bid: 99.99, ask: 100.01, at: clock, changedAt: clock },
    account: () => ({ at: clock, snapshot: { available: 1000, equity: 1000, collateral: 1000, positions: [] } }),
    readAccount: async () => ({ available: 1000, equity: 1000, collateral: 1000, positions: [] }),
    signalFor: () => new AbortController().signal,
    trader: venue => ({
      place: async (order: VenueOrder) => {
        if (order.market.symbol === 'NVDA' && venue === 'lighter' && !heldOnce) {
          heldOnce = true;
          return await new Promise<OrderOutcome>(resolve => { releaseHold = resolve; });
        }
        const idx = extraIndex.get(order.market.symbol);
        if (idx !== undefined) {
          chainCount++;
          const next = EXTRA_PAIRS[idx + 1];
          if (next) {
            const nextSig = makeSig(next.key);
            (live.prepare(next, nextSig.sig, nextSig.s) as () => void)();
          }
        }
        return { kind: 'done', filledQty: 0, avgPrice: null, note: '未成交', ackAt: clock, confirmAt: clock, confirmSource: 'ws' };
      },
      resolve: async () => ({ kind: 'absent', reason: '无' }),
    }),
  });

  // 先用 NVDA 占用 drive() 处于 busy=true，触发 saveLive 失败，验证 active 不残留未落盘草稿。
  const sigNvda = makeSig(NVDA.key);
  (live.prepare(NVDA, sigNvda.sig, sigNvda.s) as () => void)();
  assert.equal(live.isBusy(), true);
  assert.equal(live.active().length, 1);

  failSave = true;
  const sigGold = makeSig(GOLD.key);
  const commitGold = live.prepare(GOLD, sigGold.sig, sigGold.s) as () => void;
  assert.throws(() => commitGold(), /disk full/);
  assert.equal(live.active().length, 1, 'busy 写库失败时 active 不应残留未落盘草稿');
  failSave = false;

  // 在 busy=true 期间打开第 1 个连锁配对 P00，释放 NVDA 后触发 20 轮顺序 pass（超过 16 pass 上限），idle() 必须等 reschedulePending 全部排干。
  const sigP0 = makeSig(EXTRA_PAIRS[0]!.key);
  (live.prepare(EXTRA_PAIRS[0]!, sigP0.sig, sigP0.s) as () => void)();
  const idleWait = live.idle();
  releaseHold({ kind: 'done', filledQty: 0, avgPrice: null, note: '未成交', ackAt: clock, confirmAt: clock, confirmSource: 'ws' });
  await idleWait;
  assert.equal(chainCount, EXTRA_PAIRS.length, `应穿过 16 pass 溢出重调度并执行完 ${EXTRA_PAIRS.length} 个连锁配对`);
  assert.equal(live.active().length, 0);
  assert.equal(live.isBusy(), false);
});

test('R3 第 2 轮 P2 回归：lead-runtime-worker 在途 RPC 并发 close() 按 503 拒绝，historyAsync 并发写入不被旧缓存写穿', async t => {
  // 1. lead-runtime-worker 并发 close()
  const leadDir = makeTempDir('tp-lead-race-', t);
  const proxy = createLeadTesterWorkerProxy({
    leadStoreFile: path.join(leadDir, 'lead.sqlite'),
    log: () => {},
    dexMarkets: () => ({ lighter: [], rh: [], entropy: [] }),
  });
  const duringClose = proxy.view({ compact: true, fetchCatalog: false });
  proxy.close();
  proxy.close();
  const afterClose = proxy.view({ compact: true, fetchCatalog: false });
  await Promise.all([
    duringClose.catch((err: unknown) => {
      assert.ok(err instanceof LeadError && err.status === 503);
      return null;
    }),
    assert.rejects(() => afterClose, (err: unknown) => err instanceof LeadError && err.status === 503),
    proxy.idle(),
  ]);

  // 2. historyAsync 并发写入新样本：Worker 运行期间 sampleLive() 写入后，epoch 变化拦截旧缓存写回。
  const dir = makeTempDir('tp-hist-epoch-', t);
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));

  const key = 'rh:BTC|lighter:BTC';
  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 10 },
    symbols: { [key]: { ...DEFAULT_SYMBOL, enabled: true } },
    confirmed: [key],
    combos: ['rh|lighter'],
    pairs: [],
    auto: [],
  }, T0);
  store.addSamples(Array.from({ length: 12 }, (_, i) => makeSample(key, T0 - (12 - i) * 60_000, 100, 100)));
  const market = { symbol: 'BTC', market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4, price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', mark_price: '100' };
  const socks: (SocketLike & { push: (m: unknown) => void })[] = [];
  let clock = T0 + 10_000;
  const engine = createVarLighterEngine({
    store,
    now: () => clock,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, order_book_details: [market] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    connect: () => {
      const s: SocketLike & { push: (m: unknown) => void } = {
        readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send() {}, close() { s.readyState = 3; },
        push(m) { s.onmessage?.({ data: JSON.stringify(m) }); },
      };
      socks.push(s);
      return s;
    },
  });
  await engine.refreshCatalog(new AbortController().signal, 'rh');
  await engine.refreshCatalog(new AbortController().signal, 'lighter');
  let stopped = false;
  const lp = engine.loop({ stopped: () => stopped, pause: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))) });
  await new Promise(resolve => setTimeout(resolve, 30));
  for (const s of socks) {
    s.push({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: { 1: { market_id: 1, best_bid_price: '99.99', best_ask_price: '100.01', mark_price: '100' } } });
  }
  try {
    // 发起 hours='6' 异步查询（同步捕获 startPairEpoch=0）后，立即写一条 T0 + 10_000 样本递增该配对 epoch。
    const pAsync = engine.views.symbolAsync(key, '6');
    const liveStats = engine.sampleLive();
    assert.equal(liveStats.written, 1);
    const workerResult = await pAsync;
    assert.ok(workerResult.samples === 12 || workerResult.samples === 13);
    // 直接写库第 14 条样本（不经过 noteSamples 清缓存）：若 pAsync 曾写穿 historyCache，同刻 symbol() 将命中过期缓存而非看到 14 条。
    store.addSamples([makeSample(key, T0 + 9_000, 100, 100)]);
    const afterDirectInsert = engine.views.symbol(key, '6');
    assert.equal(afterDirectInsert.samples, 14, 'historyCache 不应被并发写入前的旧 Worker 写穿');
  } finally {
    stopped = true;
    await lp;
    engine.close();
  }
});
