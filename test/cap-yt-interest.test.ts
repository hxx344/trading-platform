import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { withTempDir } from './helpers/temp-dir.ts';
import { createCapYtStore } from '../src/cap-yt/store.ts';
import { createInterestCache } from '../src/cap-yt/interest-cache.ts';
import { createCapYtClients } from '../src/cap-yt/clients.ts';
import { CAP_YT_CAMPAIGN as campaign, CAP_YT_CONTRACTS } from '../src/cap-yt/contracts.ts';
import { createInterestScanner, InterestUnavailable, REDEEM_INTEREST_TOPIC } from '../src/cap-yt/interest.ts';
import { buildCapYtSnapshot, readCapHedges, type BuildCapYtSnapshotInput } from '../src/cap-yt/model.ts';
import { readTokenCapYtView } from '../src/read-projections.ts';
import { buildDailyReportCollectors } from '../src/service/daily-report-wiring.ts';

const a = '0x' + '1'.repeat(40);
const b = '0x' + '2'.repeat(40);
const word = (n: bigint | number) => '0x' + n.toString(16).padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);
const blockAt = (n: number) => campaign.startMs + (n - 1000) * 12_000;
const sy = 10n ** 18n;

function mockChain() {
  const state = {
    fork: 0, ratesMissing: false, invalid: false, limit: false, removed: false,
    finalized: null as number | null, lastHeight: 0,
    calls: [] as number[], ranges: [] as number[][],
  };
  const hash = (n: number) => word(n + state.fork);
  const event = (n: number, i: number, addr: string, amount: bigint) => ({
    address: CAP_YT_CONTRACTS.yt, topics: [REDEEM_INTEREST_TOPIC, '0x' + addr.slice(2).padStart(64, '0')],
    blockNumber: hex(n), blockHash: hash(n), logIndex: hex(i), transactionHash: word(12345),
    data: word(amount), removed: state.removed,
  });
  const rpc = async (method: string, params: unknown[]) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'finalized' ? state.finalized ?? state.lastHeight : Number(params[0]);
      state.lastHeight = n;
      return { number: hex(n), hash: hash(n), timestamp: hex(blockAt(n) / 1000) };
    }
    if (method === 'eth_call') {
      assert.deepEqual(params[0], { to: CAP_YT_CONTRACTS.sy, data: '0x3ba0b9a9' });
      const n = Number((params[1] as { blockHash: string }).blockHash) - state.fork;
      assert.deepEqual(params[1], { blockHash: hash(n), requireCanonical: true });
      state.calls.push(n);
      return state.ratesMissing ? '0x' : word(n === 1000 ? sy * 11n / 10n : sy * 12n / 10n);
    }
    assert.equal(method, 'eth_getLogs');
    const filter = params[0] as { fromBlock: string; toBlock: string; topics: string[]; address: string };
    assert.equal(filter.address, CAP_YT_CONTRACTS.yt);
    assert.deepEqual(filter.topics, [REDEEM_INTEREST_TOPIC]);
    const lo = Number(filter.fromBlock);
    const hi = Number(filter.toBlock);
    state.ranges.push([lo, hi]);
    if (state.limit && hi - lo > 5) throw new Error('block range limit exceeded');
    if (state.invalid) return [{}];
    const first = event(1000, 1, a, (state.fork ? 5n : 10n) * sy);
    return [first, first, event(1000, 2, b, 2n * sy), event(1002, 0, a, 3n * sy), event(1003, 1, b, 0n)]
      .filter(e => Number(e.blockNumber) >= lo && Number(e.blockNumber) <= hi);
  };
  return { state, rpc };
}

test('未最终确认的同高分叉不能用空日志推进，最终确认后只补计一次', async () => {
  const { rpc, state } = mockChain();
  const scan = createInterestScanner();
  const signal = new AbortController().signal;
  let forkReads = 0;
  const read = (height: number) => scan(async (method, params) => {
    if (method === 'eth_getLogs' && Number((params[0] as { toBlock: string }).toBlock) > state.finalized!) {
      forkReads++;
      return []; // B 分支在 1002 为空，A 实际有 3 SY。未确认前不应请求这一段。
    }
    return rpc(method, params);
  }, [a], height, blockAt(height), word(height), signal);
  state.finalized = 1001;
  const first = await read(1002);
  assert.equal(first.through, 1001);
  assert.equal(first.finalizedAt, blockAt(1001));
  assert.equal(first.head, 1002);
  assert.equal(first.amounts?.get(a), 11);
  assert.equal((await read(1003)).amounts?.get(a), 11);
  assert.equal(forkReads, 0);
  state.finalized = 1002;
  assert.equal((await read(1004)).amounts?.get(a), 14.6);
  assert.equal((await read(1005)).amounts?.get(a), 14.6);
  assert.deepEqual(state.ranges, [[1000, 1001], [1002, 1002]]);
  state.finalized = 1001;
  await assert.rejects(read(1006), /最终确认/);
  state.finalized = 1009;
  await assert.rejects(read(1006), /最终确认/);
  await assert.rejects(read(1180), /滞后/);
  await assert.rejects(scan(async (method, args) => args[0] === 'finalized' ? null : rpc(method, args),
    [a], 1010, blockAt(1010), word(1010), signal), /区块不可用/);
  await assert.rejects(scan(async (method, args) => args[0] === 'finalized'
    ? { number: hex(1008), hash: word(99), timestamp: hex(blockAt(1008) / 1000) } : rpc(method, args),
    [a], 1010, blockAt(1010), word(1010), signal), /最终确认块不一致/);
});

test('领取净 SY 按领取块汇率折算，重放去重、同块复用，续扫与换钱包、重组不串账', async () => {
  const { state, rpc } = mockChain();
  const scan = createInterestScanner();
  const read = (n: number, wallets = [a, b]) => scan(rpc, wallets, n, blockAt(n), word(n + state.fork), new AbortController().signal);
  assert.deepEqual((await read(1003)).amounts, new Map([[a, 14.6], [b, 2.2]]));
  assert.deepEqual(state.calls, [1000, 1002]);
  assert.equal((await read(1005, [b, a])).amounts?.get(a), 14.6);
  assert.deepEqual(state.ranges, [[1000, 1003], [1004, 1005]]);
  state.fork = 1;
  assert.equal((await read(1006)).amounts?.get(a), 9.1);
  assert.deepEqual((await read(1007, [b])).amounts, new Map([[b, 2.2]]));
  await assert.rejects(read(1006, [b]), /链头/);
});

test('无效、移除和缺汇率的日志不推进，跨度超限拆段、追平前不计部分金额', async () => {
  const { state, rpc } = mockChain();
  const scan = createInterestScanner();
  const read = () => scan(rpc, [a], 1032, blockAt(1032), word(1032), new AbortController().signal);
  state.invalid = true;
  await assert.rejects(read(), /不完整/);
  state.invalid = false;
  state.removed = true;
  await assert.rejects(read(), /不完整/);
  state.removed = false;
  state.ratesMissing = true;
  await assert.rejects(read(), /汇率/);
  state.ratesMissing = false;
  state.limit = true;
  const partial = await read();
  assert.equal(partial.amounts, null);
  assert.ok(partial.through < 1032);
  assert.equal((await read()).amounts?.get(a), 14.6);
});

test('扫描过程中旧游标所在块重组，拒绝接续，下一轮按新链重算', async () => {
  const { state, rpc } = mockChain();
  const scan = createInterestScanner();
  const signal = new AbortController().signal;
  await scan(rpc, [a], 1003, blockAt(1003), word(1003), signal);
  await assert.rejects(scan(async (method, args) => {
    const result = await rpc(method, args);
    if (method === 'eth_getLogs') state.fork++;
    return result;
  }, [a], 1004, blockAt(1004), word(1004), signal), /区块变化/);
  await assert.rejects(scan(rpc, [a], 1004, blockAt(1004), word(1004), signal), /链头不一致/);
  assert.equal((await scan(rpc, [a], 1004, blockAt(1004), word(1005), signal)).amounts?.get(a), 9.1);
});

test('同高度缓存只匹配本轮余额的哈希，不让第二次读块切回旧分支复用旧额', async () => {
  const { rpc, state } = mockChain();
  const scan = createInterestScanner();
  const signal = new AbortController().signal;
  state.fork = 1;
  const bResult = await scan(rpc, [a], 1003, blockAt(1003), word(1004), signal);
  assert.equal(bResult.amounts?.get(a), 9.1);
  state.fork = 0;
  let readTip = false;
  await assert.rejects(scan(async (method, args) => {
    if (method === 'eth_getBlockByNumber' && args[0] === hex(1003)) {
      if (readTip) return { number: hex(1003), hash: word(1004), timestamp: hex(blockAt(1003) / 1000) };
      readTip = true;
    }
    return rpc(method, args);
  }, [a], 1003, blockAt(1003), word(1003), signal), /区块变化/);
  const aResult = await scan(rpc, [a], 1003, blockAt(1003), word(1003), signal);
  assert.equal(aResult.amounts?.get(a), 14.6);
});

test('临时单块限幅解除后，空闲轮询中每次新增 12 块也能追平', async () => {
  const { rpc } = mockChain();
  const scan = createInterestScanner();
  const signal = new AbortController().signal;
  await scan(async (method, args) => {
    const range = args[0] as { fromBlock: string; toBlock: string };
    if (method === 'eth_getLogs' && range.fromBlock !== range.toBlock) throw new Error('block range');
    return rpc(method, args);
  }, [a], 1003, blockAt(1003), word(1003), signal);
  for (const head of [1015, 1027, 1039]) {
    const result = await scan(rpc, [a], head, blockAt(head), word(head), signal);
    if (head === 1039) assert.equal(result.amounts?.get(a), 14.6);
  }
});

test('小跨度节点子段漏读或越界均不推进，预算耗尽保留已核实进度，续扫只入账一次', async () => {
  const { rpc, state } = mockChain();
  const scan = createInterestScanner();
  const read = (mode: string) => {
    const budget = new AbortController();
    return scan(async (method, args) => {
      if (method === 'eth_getLogs') {
        const from = Number((args[0] as { fromBlock: string }).fromBlock);
        if (from === 1002 && mode === 'missing') throw new Error('unavailable');
        if (from === 1002 && mode === 'wrong') return rpc(method, [{ ...(args[0] as object), fromBlock: hex(1000) }]);
        if (from === 1008 && mode === 'timeout') budget.abort();
      }
      return rpc(method, args);
    }, [a, b], 1010, blockAt(1010), word(1010), budget.signal, 2);
  };
  await assert.rejects(read('missing'), /unavailable/);
  await assert.rejects(read('wrong'), /越界/);
  const partial = await read('timeout');
  assert.equal(partial.through, 1007);
  assert.equal(partial.amounts, null);
  state.ranges.length = 0;
  assert.deepEqual((await read('ok')).amounts, new Map([[a, 14.6], [b, 2.2]]));
  assert.deepEqual(state.ranges, [[1008, 1009], [1010, 1010]]);
});

test('历史节点按上限拆段，不携带钱包地址，HTTP 400 跨度限制可恢复，其他错误不能当空日志', async () => {
  const { rpc, state } = mockChain();
  let reject = true;
  const clients = createCapYtClients({
    rpcUrls: ['https://eth.drpc.org'],
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://eth.drpc.org');
      assert.ok(!String(init.body).includes(a.slice(2)));
      const { method, params } = JSON.parse(String(init.body));
      if (method === 'eth_getLogs') {
        const width = Number(params[0].toBlock) - Number(params[0].fromBlock) + 1;
        assert.ok(width <= 100);
        if (reject) return Response.json({ result: [], error: { message: 'quota ' + a } }, { status: 400 });
        if (width > 50) return Response.json({ error: { message: 'ranges over 50 blocks are not supported on free plan' } }, { status: 400 });
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: await rpc(method, params) });
    },
  });
  const read = () => clients.fetchInterest!([a], 1500, blockAt(1500), word(1500));
  await assert.rejects(read(), err => err instanceof InterestUnavailable && err.issue === '历史日志待核' && !String(err).includes(a));
  reject = false;
  let result = await read();
  assert.equal(result.amounts, null);
  for (let i = 0; i < 6 && !result.amounts; i++) result = await read();
  assert.equal(result.amounts?.get(a), 14.6);
  assert.equal(state.ranges[0]![0], 1000);
  assert.equal(state.ranges.at(-1)![1], 1500);
});

test('底息独立 RPC 失败切换节点，不把地址或上游错误带回页面', async () => {
  const { rpc } = mockChain();
  const clients = createCapYtClients({
    rpcUrls: ['https://bad.invalid', 'https://ok.invalid'],
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(!String(init?.body).includes(a.slice(2)));
      return Response.json(String(url).includes('bad.invalid')
        ? { jsonrpc: '2.0', id: 1, error: { message: a } }
        : { jsonrpc: '2.0', id: 1, result: await rpc(body.method, body.params) });
    },
  });
  await assert.rejects(clients.fetchInterest!([a], 1004, blockAt(1004), word(9999)), /未能核清/);
  assert.equal((await clients.fetchInterest!([a], 1004, blockAt(1004), word(1004))).amounts?.get(a), 14.6);
});

function input(): BuildCapYtSnapshotInput {
  const now = campaign.startMs + 3_600_000;
  const asOf = new Date(campaign.startMs).toISOString();
  const ok = { ok: true, at: now, error: null };
  return {
    now, staleAfterMs: 180_000, assetEnabled: true, assetImported: true, positionsStatus: 'ok', positionsError: null,
    campaign: { ...campaign, asOf, capTotal: 15_000_000, ytTotal: 20_000_000, holders: 60, cumulativeCapAllocated: 2_000_000 },
    market: { ytPriceUsd: 0.03, ptPriceUsd: 0.97, syPriceUsd: 1.35, impliedApy: 0.12, underlyingApy: 0.05, liquidityUsd: 1, volume24hUsd: 1, totalTvlUsd: 1, capPriceUsd: 0.1, capPriceSource: 'test' },
    onchainTotalSupply: 20_000_000, funding: [],
    wallets: [{ walletId: 'one', name: '主力', label: '1111', unreadable: false, onchainYt: 1_000_000,
      eligibleYt: 1_000_000, accruedCap: 100_000, allocatedShare: 0.05, asOf, costUsd: 4500, autoClaimedYieldUsd: 500, error: null }],
    autoHedges: [{ id: 'a', source: 'asset', venue: 'Gate', accountName: 'Gate', symbol: 'CAP_USDT', qty: 30_000, entryPriceUsd: 0.06,
      markPriceUsd: 0.05, notionalUsd: 1500, unrealizedPnlUsd: 300, note: '', updatedAt: now }],
    manualHedges: [{ id: 'm', venue: 'Lighter', qty: 10_000, entryPriceUsd: 0.04, note: '', updatedAt: now }],
    sources: { rpc: ok, positions: ok, asset: ok, cap: ok, pendle: ok, price: ok },
    storage: { degraded: false, error: null },
  };
}

test('累计覆盖率不能使用部分、跨期或过期钱包，恢复后 100 CAP 对冲 200 CAP 等于 50%', () => {
  const base = input();
  const one = { ...base.wallets[0]!, eligibleYt: 0, accruedCap: 100 };
  const two = { ...one, walletId: 'two' };
  const check = (other: typeof base.wallets[number]) => buildCapYtSnapshot({
    ...base, wallets: [one, other], autoHedges: [{ ...base.autoHedges[0]!, qty: 100 }], manualHedges: [],
  });
  for (const unavailable of [
    { ...two, accruedCap: null, error: '首次读取失败' },
    { ...two, accruedCap: 80, error: '保留旧值' },
    { ...two, accountReadAt: base.now - base.staleAfterMs - 1 },
    { ...two, accountReadAt: Number.NaN },
    { ...two, accountYtTotal: 19_000_000 },
    { ...two, eligibleYt: Number.POSITIVE_INFINITY },
    { ...two, asOf: new Date(base.now - 7_200_000).toISOString() },
  ]) {
    const snap = check(unavailable);
    assert.equal(snap.hedge.coverageAccruedPct, null);
    assert.equal(snap.position.accruedCapComplete, false);
    assert.equal(snap.hedge.totalHedgedCap, 100);
  }
  const recovered = check(two);
  assert.equal(recovered.position.accruedCapComplete, true);
  assert.equal(recovered.hedge.coverageAccruedPct, 50);
});

test('累计奖励核对钱包资格合计，份额 120% 时停止外推并撤下覆盖率、只读汇总和日报累计', async () => {
  const base = input();
  const one = { ...base.wallets[0]!, eligibleYt: 12e6, accountYtTotal: 20e6, allocatedShare: .6 };
  const two = { ...one, walletId: 'two' };
  const snap = buildCapYtSnapshot({ ...base, wallets: [one, two] });
  assert.equal(snap.position.accruedCapComplete, false);
  assert.equal(snap.position.liveAccrualCapPerDay, 0);
  assert.deepEqual(snap.wallets.map(w => w.accruedCap), [100_000, 100_000], '保留各自官方已分配量');
  assert.equal(snap.hedge.coverageAccruedPct, null);
  assert.equal(snap.position.expectedTotalCap, null);
  type Hedge = { coverageAccruedPct: number | null; totalHedgedCap: number | null };
  const api = readTokenCapYtView(snap) as { position: { accruedCap: number | null }; hedge: Hedge };
  const collectors = buildDailyReportCollectors({ host: async () => ({}), status: () => ({}), capYt: { view: () => snap } });
  const daily = await collectors.capYt!() as { accruedCap: number | null; hedge: Hedge };
  assert.deepEqual([api.position.accruedCap, api.hedge.coverageAccruedPct, api.hedge.totalHedgedCap], [null, null, 40_000]);
  assert.deepEqual([daily.accruedCap, daily.hedge.coverageAccruedPct, daily.hedge.totalHedgedCap], [null, null, 40_000]);
});

test('累计奖励只核对官方总量与份额，缺失或异常时留空，正好 100% 且仅 RPC 中断仍可计算', () => {
  const base = input();
  for (const ytTotal of [null, -1, Number.NaN, 999_999]) {
    const invalid = buildCapYtSnapshot({ ...base, campaign: { ...base.campaign, ytTotal } });
    assert.equal(invalid.position.accruedCapComplete, false);
    assert.equal(invalid.hedge.coverageAccruedPct, null);
    assert.equal(invalid.position.liveAccrualCapPerDay, 0);
  }
  const one = { ...base.wallets[0]!, eligibleYt: 12e6, accountYtTotal: 20e6, allocatedShare: .6, onchainYt: null };
  const snap = buildCapYtSnapshot({ ...base, onchainTotalSupply: null,
    wallets: [one, { ...one, walletId: 'two', eligibleYt: 8e6, allocatedShare: .4 }],
    sources: { ...base.sources, rpc: { ok: false, at: base.now, error: 'offline' } } });
  assert.equal(snap.position.accruedCapComplete, true);
  assert.ok(snap.campaign.dailyEmissionCap !== null && Math.abs(snap.position.liveAccrualCapPerDay - snap.campaign.dailyEmissionCap) < .0001);
  assert.ok(snap.position.accruedCap > 200_000);
  assert.ok(snap.hedge.coverageAccruedPct !== null);
  assert.equal(snap.position.expectedTotalCap, null);
});

test('只读投影及日报均不得把未核清的奖励和空单小计当成总数', async () => {
  const base = input();
  for (const complete of [false, true]) {
    const snapshot = buildCapYtSnapshot(complete ? base : { ...base, positionsStatus: 'unavailable',
      wallets: [{ ...base.wallets[0]!, error: '钱包离线' }] });
    const api = readTokenCapYtView(snapshot) as { position: { accruedCap: number | null }; hedge: { totalHedgedCap: number | null } };
    const collectors = buildDailyReportCollectors({ host: async () => ({}), status: () => ({}), capYt: { view: () => snapshot } });
    const daily = await collectors.capYt!() as { accruedCap: number | null; hedge: { totalHedgedCap: number | null } };
    const expected = [complete ? snapshot.position.accruedCap : null, complete ? 40_000 : null];
    assert.deepEqual([api.position.accruedCap, api.hedge.totalHedgedCap], expected);
    assert.deepEqual([daily.accruedCap, daily.hedge.totalHedgedCap], expected);
  }
});

test('空单美元合计按列核对全部来源，单笔缺失或手动账本失效不能冒充完整总额', () => {
  const base = input();
  const auto = base.autoHedges[0]!;
  const partial = buildCapYtSnapshot({ ...base, autoHedges: [{ ...auto, notionalUsd: null }] });
  assert.equal(partial.hedge.hedgedNotionalUsd, null);
  assert.equal(partial.hedge.hedgedUnrealizedPnlUsd, -300); // 300 + (0.04 - 0.1) × 10000
  assert.equal(partial.hedge.weightedEntryPriceUsd, 0.055);
  for (const snap of [
    buildCapYtSnapshot({ ...base, storage: { degraded: true, error: '离线' } }),
    buildCapYtSnapshot({ ...base, positionsStatus: 'unavailable' }),
  ]) {
    assert.equal(snap.hedge.weightedEntryPriceUsd, null);
    assert.equal(snap.hedge.totalHedgedCapComplete, false);
    assert.equal(snap.hedge.hedgedNotionalUsd, null);
    assert.equal(snap.hedge.hedgedUnrealizedPnlUsd, null);
    assert.equal(snap.hedge.lockedCapValueUsd, null);
    assert.equal(snap.hedge.coverageAccruedPct, null);
    assert.equal(snap.hedge.coverageExpectedPct, null);
    assert.equal(snap.hedge.netUnhedgedCap, null);
    assert.ok(snap.scenarios.length && snap.scenarios.every(row => row.hedgedNetPnlUsd === null));
  }
});

test('锁价使用官方已分配量、自动与手动加权均价，底息在各到期情景只计一次', () => {
  const base = input();
  const snap = buildCapYtSnapshot(base);
  assert.ok(snap.position.accruedCap > 100_000);
  const { hold, ...confirmed } = snap.settlement!;
  assert.equal(hold!.totalCap, 750_000);
  assert.equal(hold!.addedCap, 650_000);
  assert.equal(hold!.matchedValueUsd, 2200);
  assert.equal(hold!.netPnlUsd, snap.scenarios[0]!.hedgedNetPnlUsd);
  assert.deepEqual(confirmed, {
    confirmedCap: 100_000, missingCosts: 0, missingClaims: 0, claimedYieldUsd: 500, netCostUsd: 4000, costPerCapUsd: 0.04,
    matchedCap: 40_000, excessShortCap: 0, matchedValueUsd: 2200, lockedPnlUsd: 600, recoverySurplusUsd: -1800, remainingCostPerCapUsd: 0.03,
  });
  base.wallets[0]!.claimedYieldOverrideUsd = 0;
  const zero = buildCapYtSnapshot(base);
  assert.equal(zero.settlement?.lockedPnlUsd, 400);
  assert.equal(snap.position.netPnlUsd, snap.scenarios[0]!.netPnlUsd);
  for (const [i, s] of snap.scenarios.entries()) {
    assert.ok(Math.abs(s.hedgedNetPnlUsd! - zero.scenarios[i]!.hedgedNetPnlUsd! - 500) < 0.001);
    assert.ok(Math.abs(s.netPnlUsd! - zero.scenarios[i]!.netPnlUsd! - 500) < 0.001);
  }
  base.wallets[0]!.claimedYieldOverrideUsd = null;
  base.market.capPriceUsd = null;
  base.market.underlyingApy = null;
  const { hold: unavailable, ...stillConfirmed } = buildCapYtSnapshot(base).settlement!;
  assert.deepEqual(stillConfirmed, confirmed);
  assert.equal(unavailable!.totalCap, hold!.totalCap);
  assert.equal(unavailable!.netPnlUsd, null);
  assert.equal(unavailable!.costPerCapUsd, null);
  base.wallets[0]!.onchainYt = 0;
  base.manualHedges[0]!.qty = 120_000;
  const over = buildCapYtSnapshot(base).settlement!;
  assert.equal(over.excessShortCap, 50_000);
  assert.ok(over.hold!.excessShortCap! < over.excessShortCap);
  assert.equal(over.hold!.matchedCap, over.hold!.totalCap);
  assert.equal(over.hold!.remainingCostPerCapUsd, null);
  assert.equal(over.lockedPnlUsd, 400);
  assert.equal(over.remainingCostPerCapUsd, null);
});

test('已补录主账户，其他零仓钱包有未核清历史时仍不能发布整组利润', () => {
  const base = input();
  const first = { ...base.wallets[0]!, claimedYieldOverrideUsd: 500 };
  const empty = { ...first, walletId: 'two', costUsd: null, claimedYieldOverrideUsd: null,
    onchainYt: 0, eligibleYt: 0, accruedCap: 0, autoClaimedYieldUsd: null };
  const settle = (value: number | null, pending: number | null = null) => buildCapYtSnapshot({
    ...base, wallets: [first, { ...empty, autoClaimedYieldUsd: value, interestPendingBlocks: pending }],
  }).settlement!;
  for (const pending of [100, null]) {
    const waiting = settle(null, pending);
    assert.equal(waiting.missingClaims, 1);
    assert.equal(waiting.claimedYieldUsd, null);
    assert.equal(waiting.lockedPnlUsd, null);
  }
  assert.equal(settle(0).lockedPnlUsd, 600);
  assert.equal(settle(10).missingCosts, 1);
  assert.equal(settle(10).lockedPnlUsd, null);
});

test('不拿市价填补实投和空单均价，不拿部分底息冒充全部，不在过期、零分母或未锁定时返回假利润', () => {
  const base = input();
  const wallet = base.wallets[0]!;
  const view = (patch: Partial<BuildCapYtSnapshotInput>) => buildCapYtSnapshot({ ...base, ...patch }).settlement;
  assert.equal(view({ wallets: [{ ...wallet, autoClaimedYieldUsd: null }] })?.lockedPnlUsd, null);
  assert.equal(view({ wallets: [wallet, { ...wallet, walletId: 'two', costUsd: null, onchainYt: 0 }] })?.netCostUsd, null);
  assert.equal(view({ wallets: [{ ...wallet, accruedCap: 0 }] })?.costPerCapUsd, null);
  assert.equal(view({ wallets: [{ ...wallet, error: 'offline' }] }), null);
  assert.equal(view({ storage: { degraded: true, error: 'offline' } }), null);
  assert.equal(view({ autoHedges: [], manualHedges: [] })?.lockedPnlUsd, null);
  assert.equal(view({ positionsStatus: 'unavailable' })?.lockedPnlUsd, null);
  assert.equal(view({ sources: { ...base.sources, positions: { ok: true, at: base.now - 90_000, error: null } } })?.lockedPnlUsd, null);
  assert.equal(view({ autoHedges: [{ ...base.autoHedges[0]!, markDependentQty: true }] })?.lockedPnlUsd, null);
  assert.equal(view({ manualHedges: [{ ...base.manualHedges[0]!, entryPriceUsd: null }] })?.lockedPnlUsd, null);
  assert.equal(view({ wallets: [{ ...wallet, costUsd: 0 }] })?.costPerCapUsd, -0.005);
});

test('部分配对时已结算净额全额入账，成本按所有已分配币摊薄，未对冲情景和浮盈不变', () => {
  const base = input();
  const original = buildCapYtSnapshot(base);
  const cash = { at: base.now, from: campaign.startMs, fundingUsd: 30, feesUsd: -5, realizedUsd: 75, netUsd: 100,
    trades: 7, fundingEvents: 4, bnbEstimated: false };
  const calc = (patch = {}) => buildCapYtSnapshot({ ...base, capCash: { cash, issue: null }, ...patch });
  const result = calc();
  assert.equal(result.settlement?.netCostUsd, 3900);
  assert.equal(result.settlement?.costPerCapUsd, 0.039);
  assert.equal(result.settlement?.lockedPnlUsd, 700);
  assert.equal(result.settlement?.recoverySurplusUsd, -1700);
  assert.equal(result.settlement?.remainingCostPerCapUsd, 0.02833333);
  assert.equal(result.scenarios[0]!.hedgedNetPnlUsd, original.scenarios[0]!.hedgedNetPnlUsd! + 100);
  assert.equal(result.scenarios[0]!.netPnlUsd, original.scenarios[0]!.netPnlUsd);
  const empty = calc({ autoHedges: [], manualHedges: [] }).settlement!;
  assert.equal(empty.netCostUsd, 3900);
  assert.equal(empty.lockedPnlUsd, 100, '已全部清仓仍有本期已结算现金');
  for (const bad of [null, { ...cash, netUsd: 0 }, { ...cash, at: base.now - 180001 }]) {
    const pending = calc({ capCash: { cash: bad, issue: null } });
    assert.equal(pending.settlement?.lockedPnlUsd, null);
    assert.equal(pending.settlement?.costPerCapUsd, null);
    assert.equal(pending.settlement?.claimedYieldUsd, 500);
    assert.equal(pending.scenarios[0]!.hedgedNetPnlUsd, null);
  }
});

test('10 万 CAP 的实际开仓价格保留交易所精度，配对金额最后才舍入', () => {
  const base = input();
  const { hedges } = readCapHedges({ schemaVersion: 1, generatedAt: new Date(base.now).toISOString(), exchanges: [
    { id: 'binance', name: 'Binance', accounts: [{ id: 'default', name: '主户', configured: true, revision: 'a', scopes: [
      { id: 'um', label: '合约', fetchedAt: new Date(base.now).toISOString(), status: 'live', refreshing: false, error: null, positions: [
        { id: 'cap', symbol: 'CAPUSDT', instrumentId: 'CAPUSDT', side: 'short', quantity: '100000', quantityUnit: 'CAP', contractSize: '1',
          entryPrice: '0.09783549', markPrice: null, notional: null, unrealizedPnl: null, leverage: null, liquidationPrice: null,
          priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: null, sourceUpdatedAt: null },
      ] },
    ] }] },
  ] }, base.now);
  assert.equal(buildCapYtSnapshot({ ...base, autoHedges: hedges, manualHedges: [] }).settlement?.matchedValueUsd, 9783.55);
});

function indexedHistory(mode = 'ok', advance?: () => void, interestCache?: ReturnType<typeof createInterestCache>) {
  const { rpc, state } = mockChain();
  state.finalized = 1500;
  const history: string[] = [], ranges: number[][] = [];
  const hash = word(23456);
  const event = (n: number, i: number, user: string, amount: bigint) => ({
    address: CAP_YT_CONTRACTS.yt, topics: [REDEEM_INTEREST_TOPIC, '0x' + user.slice(2).padStart(64, '0')],
    data: word(amount * sy), blockNumber: hex(n), blockHash: word(n), transactionHash: n === 1000 ? hash : word(n + 5000),
    logIndex: hex(i), removed: false,
  });
  const old = [event(1000, 3, a, 9n), event(1000, 4, a, 1n), event(1000, 5, b, 2n)];
  const all = [...old, event(1401, 1, a, 3n), event(1501, 1, a, 1n)];
  const empty = '0x' + '3'.repeat(40);
  let receipts = 0;
  const clients = createCapYtClients({
    interestCache,
    rpcUrls: ['https://fixture.invalid'],
    fetchImpl: async (endpoint, init) => {
      const url = new URL(endpoint);
      assert.equal(init.redirect, 'error');
      if (url.hostname === 'api-v2.pendle.finance') {
        assert.equal(url.pathname, '/core/v1/pnl/transactions');
        assert.equal(url.searchParams.get('market'), CAP_YT_CONTRACTS.market);
        assert.equal(url.searchParams.get('chainId'), '1');
        const user = url.searchParams.get('user')!;
        history.push(user);
        if (mode === 'offline') return new Response('', { status: 503 });
        if (user === empty || mode === 'empty') return Response.json({ total: 0, results: [] });
        const claim = { chainId: 1, user: mode === 'owner' ? empty : user, timestamp: new Date(blockAt(1000)).toISOString(),
          action: 'redeemYtYield', market: CAP_YT_CONTRACTS.market, txHash: hash, txValueAsset: 99999 };
        const buy = { ...claim, txHash: word(155), action: 'buyYtLimitOrder' };
        return Response.json({ total: mode === 'shortPage' ? 4 : 3, results: [claim, buy, claim] });
      }
      if (url.hostname === 'api.routescan.io') {
        assert.ok(!endpoint.includes(a.slice(2)) && !endpoint.includes(b.slice(2)));
        const action = url.searchParams.get('action');
        if (action === 'eth_blockNumber') {
          advance?.();
          return Response.json({ result: hex(1496) });
        }
        if (action === 'eth_getBlockByNumber') return Response.json({ result: {
          number: hex(1400), hash: word(mode === 'fork' ? 1401 : 1400), timestamp: hex(blockAt(1400) / 1000),
        } });
        assert.equal(action, 'getLogs');
        assert.equal(url.searchParams.get('fromBlock'), '1000');
        assert.equal(url.searchParams.get('toBlock'), '1400');
        if (mode === 'paged') {
          const first = Array.from({ length: 1000 }, (_, i) => event(1000, 10 + i, '0x' + '4'.repeat(40), 1n));
          return Response.json({ status: '1', message: 'OK', result: url.searchParams.get('page') === '1' ? first : old });
        }
        const rows = mode === 'truncated' ? old.slice(1) : mode === 'overflow' ? Array(1000).fill(old[0]) : old;
        return Response.json({ status: '1', message: 'OK', result: rows });
      }
      const { method, params } = JSON.parse(String(init.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result });
      if (method === 'eth_getTransactionReceipt') {
        receipts++;
        advance?.();
        assert.deepEqual(params, [hash]);
        return reply({ status: mode === 'revert' ? '0x0' : '0x1', transactionHash: mode === 'tx' ? word(456) : hash,
          blockNumber: hex(1000), blockHash: word(mode === 'badBlock' ? 1001 : 1000),
          logs: mode === 'removed' ? [{ ...old[0], removed: true }] : mode === 'missing' ? old.slice(1) : old });
      }
      if (method === 'eth_getLogs') {
        const lo = Number(params[0].fromBlock), hi = Number(params[0].toBlock);
        ranges.push([lo, hi]);
        return reply(all.filter(x => Number(x.blockNumber) >= lo && Number(x.blockNumber) <= hi));
      }
      if (method === 'eth_call' && !ranges.length) advance?.();
      if (mode === 'rate' && method === 'eth_call' && !ranges.length) return reply('0x');
      return reply(await rpc(method, params));
    },
  });
  return { history, ranges, receipts: () => receipts, state,
    read: (users = [a, b, empty]) => clients.fetchInterest!(users, 1600, blockAt(1600), word(1600)) };
}

test('Pendle 钱包历史核验回执，按多钱包同交易的日志实收折算，索引尾部和新领取各计一次', async () => {
  const x = indexedHistory();
  const initial = await x.read();
  assert.equal(initial.source, 'pendle');
  assert.equal(initial.amounts!.get(a), 14.6);
  assert.equal(initial.amounts!.get(b), 2.2);
  assert.equal([...initial.amounts!.values()][2], 0);
  assert.equal(x.receipts(), 1);
  assert.deepEqual(x.ranges, [[1401, 1500]]);
  assert.deepEqual(x.state.calls, [1000, 1401]);
  x.state.finalized = 1501;
  assert.equal((await x.read()).amounts!.get(a), 15.8);
  assert.deepEqual(x.ranges.at(-1), [1501, 1501]);
  assert.equal(x.history.length, 3);
  assert.equal((await x.read([a])).amounts!.get(a), 15.8, '更换钱包组合后重建索引和累计值');
  assert.equal(x.receipts(), 2);
});

test('Pendle 索引、回执或历史汇率异常不提交前缀，自动回到最早缺口且不重复入账', async () => {
  for (const mode of ['offline', 'shortPage', 'empty', 'owner', 'truncated', 'overflow', 'fork', 'revert', 'tx', 'badBlock', 'missing', 'removed', 'rate']) {
    const x = indexedHistory(mode);
    const result = await x.read();
    assert.equal(result.source, 'blocks', mode);
    assert.deepEqual(x.ranges, [[1000, 1500]], mode);
    assert.equal(result.amounts!.get(a), 14.6, mode);
    assert.equal(result.amounts!.get(b), 2.2, mode);
    assert.ok(!JSON.stringify(result).includes(a));
  }
});

test('索引与回执已过 3 秒仍可核完汇率，整轮到 6 秒则保留最早缺口给下轮', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const within = indexedHistory('ok', () => t.mock.timers.tick(1500));
  const result = await within.read();
  assert.equal(result.source, 'pendle');
  assert.equal(result.amounts!.get(a), 14.6);
  assert.deepEqual(within.ranges, [[1401, 1500]]);

  const slow = indexedHistory('ok', () => t.mock.timers.tick(2100));
  await assert.rejects(slow.read(), InterestUnavailable);
  assert.deepEqual(slow.ranges, []);
  const next = await slow.read();
  assert.equal(next.source, 'blocks');
  assert.equal(next.amounts!.get(a), 14.6);
  assert.equal(slow.receipts(), 1);
  assert.deepEqual(slow.ranges, [[1000, 1500]]);
});

test('慢索引耗尽首轮剩余时间后，同组下一轮保留完整预算给区块扫描，换组立即再试索引', async () => {
  const { rpc, state } = mockChain();
  state.finalized = 1500;
  let reads = 0;
  let indexTimedOut = false;
  const clients = createCapYtClients({
    rpcUrls: ['https://fixture.invalid'], httpTimeoutMs: 30,
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://api-v2.pendle.finance/')) {
        reads++;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 500);
          init.signal!.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        indexTimedOut = init.signal!.aborted;
        throw new Error('timeout');
      }
      const { method, params } = JSON.parse(String(init.body));
      if (method === 'eth_getLogs' && indexTimedOut) throw new Error('no time left for logs');
      return Response.json({ jsonrpc: '2.0', id: 1, result: await rpc(method, params) });
    },
  });
  const read = (owner: string) => {
    indexTimedOut = false;
    return clients.fetchInterest!([owner], 1600, blockAt(1600), word(1600));
  };
  await assert.rejects(read(a), InterestUnavailable);
  assert.equal(indexTimedOut, true);
  const next = await read(a);
  assert.equal(next.source, 'blocks');
  assert.equal(next.amounts!.get(a), 14.6);
  assert.equal(reads, 1);
  assert.deepEqual(state.ranges, [[1000, 1500]]);
  await assert.rejects(read(b), InterestUnavailable);
  await assert.rejects(read(a), InterestUnavailable);
  assert.equal(reads, 3);
});

test('市场满页继续核对，重启只读末段，换序或移除钱包不重拉交易且不保存原地址', async () => {
  await withTempDir('cap-yt-verified-', async dir => {
    const store = createCapYtStore({ dir });
    try {
      const reader = indexedHistory('paged', undefined, createInterestCache(store));
      const first = await reader.read();
      assert.equal(first.source, 'pendle');
      assert.equal(first.amounts?.get(a), 14.6);
      assert.equal(reader.receipts(), 1);
      assert.deepEqual(reader.ranges, [[1401, 1500]]);
    } finally { store.close(); }
    const db = new DatabaseSync(join(dir, 'cap-yt.sqlite'));
    try {
      const rows = db.prepare('SELECT wallet_key, data FROM cap_yt_interest').all();
      assert.equal(rows.length, 3);
      for (const address of [a, b]) assert.equal(JSON.stringify(rows).includes(address), false);
    } finally { db.close(); }
    const restored = createCapYtStore({ dir });
    try {
      const cache = createInterestCache(restored);
      const reader = indexedHistory('offline', undefined, cache);
      assert.equal((await reader.read([b, a])).amounts?.get(a), 14.6);
      assert.deepEqual(reader.ranges, []);
      reader.state.finalized = 1501;
      assert.equal((await reader.read([a])).amounts?.get(a), 15.8);
      assert.deepEqual(reader.ranges, [[1501, 1501]]);
      assert.equal((await reader.read([b, a])).amounts?.get(b), 2.2);
      assert.deepEqual(reader.ranges, [[1501, 1501], [1501, 1501]]);
      assert.equal(reader.receipts(), 0);
      assert.equal(reader.history.length, 0);
      assert.equal(cache.load(a)?.complete?.amount, String(158n * sy / 10n));
    } finally { restored.close(); }
  });
});

test('底息中断仅记已核进度，未追平保留上次完整金额，分叉作废并拒绝损坏记录', async () => {
  const store = createCapYtStore();
  try {
    const { state, rpc } = mockChain();
    const read = (n: number, max = 10_000) => createInterestScanner(createInterestCache(store))(
      rpc, [a], n, blockAt(n), word(n + state.fork), new AbortController().signal, max);
    assert.equal((await read(1000)).amounts?.get(a), 11);
    const partial = await read(1100, 1);
    assert.equal(partial.amounts, null);
    const last = () => createInterestCache(store).load(a);
    assert.equal(last()?.progress.number, partial.through);
    assert.equal(last()?.complete?.number, 1000);
    assert.equal(last()?.complete?.amount, String(11n * sy));
    state.invalid = true;
    await assert.rejects(read(1100), /不完整/);
    assert.equal(last()?.progress.number, partial.through);
    state.invalid = false;
    assert.equal((await read(1100)).amounts?.get(a), 14.6);
    assert.deepEqual(state.ranges.at(-1), [partial.through + 1, 1100]);
    state.fork = 1;
    state.ratesMissing = true;
    await assert.rejects(read(1101), /历史汇率/);
    assert.equal(last(), null);
    state.ratesMissing = false;
    assert.equal((await read(1101)).amounts?.get(a), 9.1);
    const corrupt = createInterestCache({ readInterest: () => '{', writeInterest() {} });
    assert.equal(corrupt.load(a), null);
  } finally { store.close(); }
});

test('已有钱包与新增钱包分开追平，节点限幅跨轮保留，换序不改变各自的来源', async t => {
  const store = createCapYtStore(); t.after(() => store.close());
  const cache = createInterestCache(store);
  const { rpc } = mockChain();
  const head = 15_000;
  cache.advance(a, { number: head, hash: word(head), at: blockAt(head), amount: String(146n * sy / 10n), indexed: true }, true);
  const scan = createInterestScanner(cache);
  const read = (addresses: string[]) => scan(async (method, params) => {
    if (method === 'eth_getLogs') {
      const range = params[0] as { fromBlock: string; toBlock: string };
      if (Number(range.toBlock) - Number(range.fromBlock) >= 100) throw new Error('range limit exceeded');
    }
    return rpc(method, params);
  }, addresses, head, blockAt(head), word(head), new AbortController().signal);
  const first = await read([a, b]);
  assert.equal(first.through, 999);
  assert.equal(first.amounts, null);
  const second = await read([b, a]);
  assert.ok(second.through > first.through);
  assert.deepEqual(second.byAddress?.get(a), { source: 'pendle', through: head });
  assert.deepEqual(second.byAddress?.get(b), { source: 'blocks', through: second.through });
  let done = second;
  for (let round = 0; !done.amounts && round < 60; round++) done = await read([a, b]);
  assert.equal(done.amounts?.get(a), 14.6);
  assert.equal(done.amounts?.get(b), 2.2);
  const reversed = await read([b, a]);
  assert.equal(reversed.source, done.source);
  assert.deepEqual(reversed.byAddress, done.byAddress);
  assert.deepEqual(reversed.byAddress?.get(b), { source: 'blocks', through: head });
});
