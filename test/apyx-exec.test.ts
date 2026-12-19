import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AbiCoder, Transaction, toQuantity } from 'ethers';
import { APYX_CONTRACTS, COW_CONTRACTS, KYBER_DSLO_CONTRACTS } from '../src/apyx/contracts.ts';
import { signCowOrder } from '../src/apyx/cow-eip712.ts';
import { createCowClient, CowApiError, type CowClient } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { cowProofKey } from '../src/apyx/exec-store.ts';
import { restoreCowProof } from '../src/apyx/cow-finality.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../src/apyx/exec-types.ts';
import {
  computeKyberOrderDigest,
  encodeKyberLinearGetters,
  encodeKyberStandardPredicate,
  packKyberFeeConfig,
  type KyberDsloOrder,
} from '../src/apyx/kyber-eip712.ts';
import { serializeKyberOrder } from '../src/apyx/kyber-engine.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import { encodeCancelProtocolOrdersCall, ZERO_ADDRESS } from '../src/apyx/vault-codec.ts';
import { matchesFinalizedCowTrade, planVaultOperatorTx, readOnchainCowFilledAmount, signVaultOperatorTx } from '../src/apyx/wallet.ts';
import { ContractError } from '../src/contracts.ts';
import { type RpcCall, type RpcClient } from '../src/mev/rpc.ts';
import {
  cowReport,
  EIP2935_HISTORY_ADDR as historyAddress,
  logsForBlock,
  makeExecSnapshot as makeSnapshot,
  makeFakeCow,
  numericBlockHash,
  tradeLog,
} from './helpers/apyx-fixtures.ts';
import {
  TEST_PK,
  TEST_ADDR,
  OTHER_PK,
  OTHER_ADDR,
  BINANCE_BINDING,
  TEST_BINANCE_KEY,
  fakeBlockHash,
  makeFakeRpc,
  historicalCowOrder,
  fillCowReport,
  makeFakeBinance,
  createVmVaultWorld,
  seedExecKyberOrder,
} from './helpers/apyx-exec-fixtures.ts';

test('CoW OrderBook 单查和历史契约核对签名、UID、FOK 及两种手续费', async () => {
  for (const owner of [TEST_ADDR, OTHER_ADDR]) {
    const signed = historicalCowOrder(owner, 1_800_000_180, 500_000_000n, 550n * 10n ** 18n);
    fillCowReport(signed, (560n * 10n ** 18n).toString());
    const raw = { ...signed, appData: signed.appDataHash, executedFee: '12345', executedFeeToken: signed.buyToken };
    let report: Record<string, unknown> = raw;
    const client = createCowClient({ fetchImpl: async url => Response.json(String(url).includes('/account/') ? [report] : report) });
    const duplicate = createCowClient({ fetchImpl: async () => Response.json({ errorType: 'DuplicatedOrder', description: 'already exists' }, { status: 400 }) });
    const payload = owner === TEST_ADDR ? signCowOrder({ sellToken: signed.sellToken, buyToken: signed.buyToken, receiver: owner,
      sellAmount: BigInt(signed.sellAmount), buyAmount: BigInt(signed.buyAmount), validTo: signed.validTo }, TEST_PK, signed.validTo - 180).payload : null;
    if (payload) await assert.rejects(duplicate.postOrder(payload, signed.uid), { kind: 'uncertain' });
    const checked = await client.getOrder(signed.uid);
    assert.equal(checked?.executedBuyAmount, signed.executedBuyAmount);
    assert.equal(checked?.executedSellAmount, signed.sellAmount);
    assert.equal((await client.listAccountOrders(owner, {}))[0]?.uid, signed.uid);
    const other = owner === TEST_ADDR ? OTHER_ADDR : TEST_ADDR;
    await assert.rejects(client.listAccountOrders(other, {}), /交易主体/);
    report = { ...raw, onchainUser: other };
    assert.equal((await client.listAccountOrders(other, {}))[0]?.owner, owner, '账户页保留历史订单真正的 UID owner');
    const changes: Record<string, unknown>[] = [
      { receiver: null }, { receiver: '' }, { receiver: signed.sellToken }, { owner: signed.sellToken },
      { validTo: signed.validTo - 1 }, { buyToken: signed.sellToken }, { sellAmount: '499999999' },
      { buyAmount: (BigInt(signed.buyAmount) + 1n).toString() }, { kind: undefined }, { kind: 'buy' },
      { partiallyFillable: true }, { signingScheme: 'presign' },
      { feeAmount: '1' }, { executedFeeAmount: '1' }, { executedSellAmountBeforeFees: undefined },
      { executedSellAmountBeforeFees: '0' }, { executedFeeAmount: 'unknown' }, { sellTokenBalance: 'internal' },
      { settlementContract: signed.buyToken }, { appData: '0x' + '00'.repeat(32) }, { status: 'cancelled' }, { status: 'open' },
      { status: 'expired' }, { executedBuyAmount: (BigInt(signed.buyAmount) - 1n).toString() },
      { executedBuyAmount: '0' }, { executedBuyAmount: (1n << 256n).toString() },
      { executedSellAmount: '499999999', executedSellAmountBeforeFees: '499999999' },
      { executedSellAmount: '500000001', executedSellAmountBeforeFees: '500000001' },
    ];
    for (const change of changes) {
      report = { ...raw, ...change };
      await assert.rejects(client.getOrder(signed.uid), { name: 'CowApiError' }, JSON.stringify(change));
    }
  }
});

test('到期核验选取最后一个有效区块，历史状态缺失时保留未知结果', async () => {
  const uid = historicalCowOrder(TEST_ADDR, 1_800_000_180, 500_000_000n, 550n * 10n ** 18n).uid;
  const expiry = 1_800_000_180;
  const times = [expiry - 24, expiry - 12, expiry, expiry + 36, expiry + 48, expiry + 60];
  const header = (height: number) => ({ number: '0x' + height.toString(16),
    timestamp: '0x' + times[height]!.toString(16), hash: numericBlockHash(height), parentHash: numericBlockHash(Math.max(0, height - 1)) });
  const pinned: unknown[] = [];
  let available = true;
  const rpc: RpcClient = {
    async batch(calls) {
      assert.deepEqual(calls, [{ method: 'eth_chainId', params: [] }, { method: 'eth_getBlockByNumber', params: ['finalized', false] }]);
      return [{ ok: true, result: '0x1' }, { ok: true, result: header(5) }];
    },
    async request(method, params) {
      if (method === 'eth_getBlockByNumber') return header(Number(params[0]));
      assert.equal(method, 'eth_call');
      const call = params[0] as { to: string; data: string };
      if (call.to === historyAddress) {
        assert.deepEqual(params[1], { blockHash: header(5).hash, requireCanonical: true });
        return header(Number(call.data)).hash;
      }
      pinned.push(params[1]);
      if (!available) throw new Error('historical state unavailable');
      return '0x' + (500_000_000n).toString(16).padStart(64, '0');
    },
  };
  assert.deepEqual(await readOnchainCowFilledAmount(rpc, uid, {}),
    { orderUid: uid, amount: 500_000_000n, coversExpiry: true, number: 2, timestamp: expiry,
      hash: header(2).hash, parentHash: header(1).hash, anchorHash: header(5).hash });
  assert.deepEqual(pinned, [{ blockHash: header(2).hash, requireCanonical: true }]);
  available = false;
  await assert.rejects(readOnchainCowFilledAmount(rpc, uid, {}), /historical state unavailable/);
});

test('到期边界和 Trade 只采信同一最终锚的祖先，同高度旧分支与迟到日志保持待核', async () => {
  const expiry = 1_800_000_180;
  const report = historicalCowOrder(TEST_ADDR, expiry, 500_000_000n, 550n * 10n ** 18n);
  fillCowReport(report, (BigInt(report.buyAmount) + 10n ** 18n).toString());
  const order = { ...report, orderUid: report.uid };
  const sold = BigInt(report.executedSellAmount), bought = BigInt(report.executedBuyAmount);
  const header = (n: number) => ({ number: '0x' + n.toString(16), hash: numericBlockHash(n), parentHash: numericBlockHash(n - 1),
    timestamp: '0x' + (expiry + (n - 100) * 12).toString(16) });
  let finalHeight = 101, oldHeight: number | null = 100;
  const oldHash = '0x' + 'ab'.repeat(32);
  const stateReads: string[] = [], byHashReads: string[] = [];
  let rangeLogs: ReturnType<typeof tradeLog>[] = [], pinnedLogs: typeof rangeLogs = [];
  const rpc: RpcClient = {
    async batch(calls) { return Promise.all(calls.map(async c => ({ ok: true as const, result: await this.request(c.method, c.params) }))); },
    async request(method, params) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        const n = params[0] === 'finalized' ? finalHeight : Number(params[0]);
        return n === oldHeight ? { ...header(n), hash: oldHash } : header(n);
      }
      if (method === 'eth_getLogs') {
        const filter = params[0] as Parameters<typeof logsForBlock>[1];
        if (filter.blockHash) byHashReads.push(filter.blockHash);
        return logsForBlock(filter.blockHash ? pinnedLogs : rangeLogs, filter);
      }
      assert.equal(method, 'eth_call');
      const { to, data } = params[0] as { to: string; data: string };
      const pin = params[1] as { blockHash: string; requireCanonical: boolean };
      assert.equal(pin.requireCanonical, true);
      if (to === historyAddress) {
        assert.ok(pin.blockHash === header(finalHeight).hash || pin.blockHash === header(100).hash);
        return header(Number(data)).hash;
      }
      assert.equal(to, COW_CONTRACTS.settlement.toLowerCase());
      stateReads.push(pin.blockHash);
      return numericBlockHash(pin.blockHash === oldHash ? 0n : sold);
    },
  };

  await assert.rejects(readOnchainCowFilledAmount(rpc, report.uid, {}), /父哈希/);
  finalHeight = 108;
  oldHeight = 101;
  await assert.rejects(readOnchainCowFilledAmount(rpc, report.uid, {}), /祖先/);
  assert.deepEqual(stateReads, [], '旧分支的最后有效块和首个过期块均不能用于读取结算状态');
  oldHeight = null;
  const fill = await readOnchainCowFilledAmount(rpc, report.uid, {});
  assert.deepEqual(stateReads, [header(100).hash]);
  assert.equal(fill.amount, sold);
  assert.equal(fill.anchorHash, header(finalHeight).hash);
  const verify = () => matchesFinalizedCowTrade(rpc, fill, order, sold, bought, {});
  for (const n of [99, 96]) {
    const canonical = tradeLog(report, header(n).number, header(n).hash);
    oldHeight = n;
    rangeLogs = pinnedLogs = [{ ...canonical, blockHash: oldHash }];
    await assert.rejects(verify(), /祖先/);
    oldHeight = null;
    rangeLogs = [canonical];
    await assert.rejects(verify(), /尚未按最终祖先/);
    pinnedLogs = rangeLogs;
    assert.equal(await verify(), true);
    const conflicting = tradeLog({ ...report, executedBuyAmount: (bought - 1n).toString() }, header(n).number, header(n).hash);
    for (const rows of [[canonical, conflicting], [conflicting, canonical]]) {
      pinnedLogs = rows;
      await assert.rejects(verify(), /互斥收付/, '按哈希复读的两种实收均须参与核对');
    }
    rangeLogs = pinnedLogs = [canonical, { ...canonical }];
    assert.equal(await verify(), true, '重复投递唯一规范成交可去重');
    rangeLogs = pinnedLogs = [conflicting];
    assert.equal(await verify(), false, '同一 UID 的已证明收付与回报相差一个原始单位');
  }
  rangeLogs = pinnedLogs = [tradeLog(report, header(99).number, header(99).hash), tradeLog(report, header(96).number, header(96).hash)];
  await assert.rejects(verify(), /不同结算块/, '同一 FOK 不能在两个规范块分别结算');
  const other = historicalCowOrder(TEST_ADDR, expiry, sold, bought);
  for (const otherOrder of [{ ...report, owner: OTHER_ADDR }, other]) {
    rangeLogs = pinnedLogs = [tradeLog(otherOrder, header(99).number, header(99).hash)];
    await assert.rejects(verify(), /尚未定位/);
  }
  assert.ok(!byHashReads.includes(oldHash));
});

test('节点切换后同高度、相邻或更远的最终头替换旧锚，旧父块游标从新锚继续', async () => {
  const expiry = 1_800_000_180;
  const order = historicalCowOrder(TEST_ADDR, expiry, 500_000_000n, 550n * 10n ** 18n);
  for (const advance of [0, 1, 8]) {
    let finalHeight = 96, branch = 0;
    const hashAt = (n: number) => numericBlockHash(branch * 1000 + n);
    const pinned: string[] = [];
    const rpc: RpcClient = {
      async batch(calls) { return Promise.all(calls.map(async c => ({ ok: true as const, result: await this.request(c.method, c.params) }))); },
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const n = params[0] === 'finalized' ? finalHeight : Number(params[0]);
          return { number: '0x' + n.toString(16), hash: hashAt(n), parentHash: hashAt(n - 1),
            timestamp: '0x' + (expiry + (n - 50) * 12).toString(16) };
        }
        assert.equal(method, 'eth_call');
        if ((params[0] as { to: string }).to === historyAddress) return '0x';
        pinned.push((params[1] as { blockHash: string }).blockHash);
        return numericBlockHash(BigInt(order.sellAmount));
      },
    };
    let progress = restoreCowProof(null);
    await assert.rejects(readOnchainCowFilledAmount(rpc, order.uid, progress), /分批/);
    assert.equal(progress.work?.ancestry?.hash, hashAt(80));
    progress = restoreCowProof(JSON.stringify(progress.work));
    branch = 1;
    finalHeight += advance;
    await assert.rejects(readOnchainCowFilledAmount(rpc, order.uid, progress), /分批/);
    assert.equal(progress.work?.anchor.hash, hashAt(finalHeight));
    assert.equal(progress.work?.ancestry?.height, finalHeight - 16);
    for (let remaining = finalHeight - 16 - 51; remaining > 16; remaining -= 16) {
      await assert.rejects(readOnchainCowFilledAmount(rpc, order.uid, progress), /分批/);
    }
    const fill = await readOnchainCowFilledAmount(rpc, order.uid, progress);
    assert.equal(fill.anchorHash, hashAt(finalHeight));
    assert.deepEqual(pinned, [hashAt(50)]);
  }
});

test('到期续证跨重启遇到第三个最终头，仅本轮最终头可授权零成交归档', async () => {
  const expiry = 1_800_000_180, now = (expiry + 2_400) * 1_000;
  const order = historicalCowOrder(TEST_ADDR, expiry, 500_000_000n, 550n * 10n ** 18n);
  const hashAt = (n: number, branch: number) => numericBlockHash(n + 1_000 * branch);
  for (const changed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-current-final-'));
    let head = 84, branch = 0, staleNumbers = true;
    const stateReads: string[] = [];
    const base = makeFakeRpc({});
    const rpc: RpcClient = {
      async batch(calls) { return Promise.all(calls.map(async c => ({ ok: true as const, result: await this.request(c.method, c.params) }))); },
      async request(method, params) {
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0], n = tag === 'finalized' || tag === 'latest' ? head : Number(tag);
          const b = tag !== 'finalized' && tag !== 'latest' && n <= 116 && staleNumbers ? 0 : branch;
          return { number: '0x' + n.toString(16), hash: hashAt(n, b), parentHash: hashAt(n - 1, b), baseFeePerGas: '0x1',
            timestamp: '0x' + (expiry + (n - 50) * 12).toString(16) };
        }
        if (method === 'eth_call') {
          const call = params[0] as { to: string; data: string };
          const pin = params[1] as { blockHash: string; requireCanonical: boolean };
          if (call.to.toLowerCase() === historyAddress) {
            assert.equal(pin.requireCanonical, true);
            return head === 144 && pin.blockHash === hashAt(head, branch) ? hashAt(Number(call.data), branch) : '0x';
          }
          if (call.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            assert.equal(pin.requireCanonical, true);
            stateReads.push(pin.blockHash);
            return numericBlockHash(pin.blockHash === hashAt(50, 0) ? 0n : BigInt(order.sellAmount));
          }
        }
        return base.request(method, params);
      },
    };
    const connect = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      cowClient: makeFakeCow().client, createRpcClient: () => rpc, now: () => now, sleep: async () => {}, log: () => {} });
    let engine = connect();
    const recover = () => engine.recoverOnBoot(new AbortController().signal);
    try {
      await engine.setupWallet({ privateKey: TEST_PK });
      engine.store.insertCowOrder({ orderUid: order.uid, owner: TEST_ADDR, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
        sellToken: order.sellToken, buyToken: order.buyToken, sellAmountRaw: order.sellAmount, buyAmountRaw: order.buyAmount,
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.91, anchorCrAtCreate: 0.99, discountPct: 8,
        validTo: expiry, status: 'canceled', createdAt: (expiry - 180) * 1000, updatedAt: now, cancelRequestedAt: null, error: null });
      const work = () => restoreCowProof(engine.store.getMeta(cowProofKey(order.uid, 'expiry'))).work;
      await recover();
      assert.equal(work()?.ancestry?.height, 68);
      head = 116;
      await recover();
      await recover();
      assert.equal(work()?.renewal?.ancestry?.height, 100);
      assert.deepEqual(stateReads, []);
      await engine.drain();
      engine = connect();
      head = 144;
      branch = changed ? 1 : 0;
      await recover();
      if (changed) {
        assert.deepEqual(stateReads, [], '旧视图仍按高度返回两个旧锚，第三个最终头的祖先证据不相符');
        assert.equal(engine.store.unverifiedArchivedCowOrders(1)[0]?.orderUid, order.uid);
        assert.equal(engine.stateView().bootRecovered, false);
        staleNumbers = false;
        await recover();
        assert.match(engine.store.getCowOrder(order.uid)?.error ?? '', /filledAmount=500000000/);
        assert.equal(engine.store.getCowOrder(order.uid)?.status, 'attention');
        assert.deepEqual(stateReads, [hashAt(50, 1)]);
      } else {
        assert.equal(engine.store.getCowOrder(order.uid)?.status, 'expired');
        assert.deepEqual(stateReads, [hashAt(50, 0)]);
        const row = engine.store.db.prepare('SELECT finalized_anchor_hash FROM apyx_cow_orders WHERE order_uid = ?').get(order.uid);
        assert.equal(row?.finalized_anchor_hash, hashAt(144, 0));
      }
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('STRC 公开兜底：Binance 451 受限时自动回落 Hyperliquid xyz:STRC 并计算 1h 年化资金费', async () => {
  const client = createApyxStrcClient({
    fetchImpl: async (url, init) => {
      if (url.includes('fapi.binance.com')) {
        return new Response('geo restricted', { status: 451 });
      }
      if (url.includes('api.hyperliquid.xyz/info')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; dex?: string };
        assert.equal(body.type, 'metaAndAssetCtxs');
        assert.equal(body.dex, 'xyz');
        return new Response(JSON.stringify([
          { universe: [{ name: 'xyz:NVDA' }, { name: 'xyz:STRC' }] },
          [{ markPx: '140.5', funding: '0.0001' }, { markPx: '88.25', midPx: '88.24', funding: '-0.00005' }],
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const outcome = await client.fetchComparison(87.1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.comparison.source, 'hyperliquid_public');
  assert.equal(outcome.comparison.primaryVenue, 'hyperliquid');
  assert.equal(outcome.comparison.markPrice, 88.25);
  assert.equal(outcome.comparison.venues[0]?.fundingIntervalHours, 1);
  assert.equal(outcome.comparison.venues[0]?.fundingAnnualized, -0.438);
});

test('观察模式完整闭环：梯度挂单 -> 脱锚触价 -> 模拟 STRC 对冲 -> 回归退出与历史分页', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-obs-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    const startView = await engine.start({ requestId: 'obs-start-1', mode: 'observe', expectedRevision: 1 }, 'sess-1');
    assert.equal(startView.status, 'running');
    assert.equal(startView.mode, 'observe');

    // 首轮应挂出 3 档买单（-8%, -10%, -12%）
    await engine.tick();
    let view = engine.stateView();
    assert.equal(view.activeOrders.length, 3);
    assert.equal(view.summary.activeBuyNotionalUsdc, 3000);

    // apxUSD 暴跌至 0.90（击穿 -8% 档 0.9108，未击穿 -10% 档 0.891）
    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.90, curveBuy: 0.902 });
    await engine.tick();
    view = engine.stateView();
    assert.equal(view.activePositions.length, 1);
    assert.equal(view.activePositions[0]!.status, 'hedged');
    assert.ok(Number(view.activePositions[0]!.hedgedStrcQty) > 0);

    // 价格回归至 0.975 以上（0.975 * 0.99 = 0.96525 -> curveSell 0.972 触发退出卖单）
    now += 20_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.972, curveBuy: 0.975 });
    await engine.tick();
    // 卖单挂出后下一拍触价成交并平空结清
    now += 5_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.975, curveBuy: 0.978 });
    await engine.tick();

    view = engine.stateView();
    assert.equal(view.activePositions.length, 0);
    const hist = engine.historyView({ before: null, limit: 10, mode: 'observe' });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0]!.status, 'closed');
    assert.ok((hist.items[0]!.realizedPnlUsd ?? 0) > 0);
    assert.equal(hist.items[0]!.hedges.length, 2); // 1 hedge + 1 unwind
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('实盘全链路：热钱包互斥、有界授权、CoW 买单盈余成交 -> Binance STRC 对冲 -> 30s 保护窗与晚成交不双挂', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-live-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const rpcState = { trades: [] as ReturnType<typeof tradeLog>[], filledAmounts: new Map<string, bigint>(), blockTime: () => Math.floor(now / 1000), usdcBal: 10_000_000_000n, usdcAllow: 10_000_000_000n, apxBal: 0n, apxAllow: 10_000n * 10n ** 18n, receiptStatus: '0x1' as const };
  const fakeCow = makeFakeCow();
  const bnState = { now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const alerts: { cat: string; text: string }[] = [];

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    otherWallets: () => [OTHER_ADDR],
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    onAlert: (cat, text) => alerts.push({ cat, text }),
    log: () => {},
    cancelGraceMs: 30_000,
  });

  try {
    // 1) 拒绝共用 OTHER_ADDR（模拟 MEV / ASTER 钱包互斥）
    await assert.rejects(() => engine.setupWallet({ privateKey: OTHER_PK }), /已被本平台其他模块/);

    // 2) 录入专用热钱包并发出有界授权
    const afterWallet = await engine.setupWallet({ privateKey: TEST_PK, rpcUrl: 'https://eth-rpc.example.com/v2/secretToken' });
    assert.equal(afterWallet.wallet.address, TEST_ADDR);
    assert.equal(afterWallet.wallet.rpcHost, 'eth-rpc.example.com');
    assert.ok(!JSON.stringify(afterWallet).includes('secretToken'));
    assert.ok(!JSON.stringify(afterWallet).includes(TEST_PK.slice(2)));

    await engine.approveToken({ requestId: 'app-1', token: 'USDC', amount: '5000', confirmWallet: TEST_ADDR }, 'sess-1');
    await engine.tick(); // 核对 receipt 0x1 -> confirmed
    assert.equal(engine.stateView().wallet.pendingApproves.length, 0);
    assert.equal(engine.stateView().wallet.recentApproves[0]?.status, 'confirmed');

    // 3) 启动实盘并挂出 3 档 CoW 买单
    await engine.start({
      requestId: 'live-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-1');
    assert.equal(engine.busy().length > 0, true);
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);

    await engine.tick();
    assert.equal(fakeCow.postCalls, 3);
    const openOrders = engine.stateView().activeOrders;
    assert.equal(openOrders.length, 3);

    // 4) 模拟锚价下跌（>=80 bps）触发撤单重挂：检查 30s 保护窗内绝不立刻重挂
    now += 15_000;
    snap = makeSnapshot({ now, cappedCr: 0.981, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();
    assert.equal(fakeCow.canceledBatches.length, 1);
    assert.equal(fakeCow.postCalls, 3, '撤销 30 秒保护窗内禁止立刻重挂');
    assert.equal(engine.stateView().activeOrders.every(o => o.status === 'canceling'), true);

    // 5) 在保护窗内第 0 档发生晚成交且带 CoW 正盈余（买入 600 apxUSD > 原挂单量）
    const tier0 = openOrders.find(o => o.tierIndex === 0)!;
    const remote0 = fakeCow.orders.get(tier0.orderUid)!;
    fillCowReport(remote0, (600n * 10n ** 18n).toString());
    remote0.signingScheme = 'eip1271';
    await engine.recoverOnBoot(new AbortController().signal);
    assert.match(engine.store.getCowOrder(tier0.orderUid)?.error ?? '', /签名条款/);
    assert.equal(engine.store.listActivePositions('live').length, 0);
    remote0.signingScheme = 'eip712';
    await engine.tick();
    assert.match(engine.store.getCowOrder(tier0.orderUid)?.error ?? '', /filledAmount=0/);
    assert.equal(fakeBn.placed.length, 0);
    rpcState.filledAmounts.set(tier0.orderUid, BigInt(remote0.sellAmount));
    rpcState.trades.push(tradeLog(remote0, '0x17d7840', '0x' + 'aa'.repeat(32)));
    const received = remote0.executedBuyAmount;
    remote0.executedBuyAmount = (BigInt(received) + 1n).toString();
    await engine.tick();
    assert.equal(fakeBn.placed.length, 0, '同一 UID、卖量与价格下限均相符时也须核实实际买量');
    assert.match(engine.store.getCowOrder(tier0.orderUid)?.error ?? '', /GPv2 Trade/);
    remote0.executedBuyAmount = received;

    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();

    const pos = engine.stateView().activePositions[0]!;
    assert.equal(pos.status, 'hedged');
    assert.equal(pos.apxQtyRaw, (600n * 10n ** 18n).toString(), '必须按实际成交含盈余的 apxUSD 建仓');
    // 600 * 0.99 * 0.80 / 99.90 = 4.7567... -> step 0.1 -> 4.7
    assert.equal(pos.hedgedStrcQty, '4.7');
    assert.equal(fakeBn.placed[0]?.symbol, 'STRCUSDT');
    assert.equal(fakeBn.placed[0]?.side, 'sell');
    assert.equal(fakeBn.placed[0]?.reduceOnly, false);

    // 6) 超过旧 30s 保护窗后另外两档仍须占用档位，直到最终链覆盖有效期。
    now += 25_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();
    assert.equal(openOrders.filter(o => o.tierIndex !== 0 && engine.store.getCowOrder(o.orderUid)?.status === 'canceling').length, 2);
    assert.ok(alerts.some(a => a.cat === 'apyx-progress' && a.text.includes('接针成交并完成对冲')
      && a.text.includes('STRCUSDT 4.7（均价 $99.9）')));

    // 退出也是 CoW sell-kind。状态与收付冲突时维持空单；完整、含价格改善的账只平一次。
    rpcState.apxBal = BigInt(pos.apxQtyRaw);
    const submit = fakeCow.client.postOrder;
    fakeCow.client.postOrder = async () => { throw new CowApiError('rejected', 'InvalidQuote'); };
    await assert.rejects(engine.unwindPosition({ requestId: 'exit-quote', positionId: pos.id }, 'sess-1'), /InvalidQuote/);
    fakeCow.client.postOrder = submit;
    const calls = fakeCow.postCalls;
    await assert.rejects(engine.unwindPosition({ requestId: 'same-second-exit', positionId: pos.id }, 'sess-1'), { code: 'order_uid_exists' });
    assert.equal(fakeCow.postCalls, calls);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
    now += 1_000;
    await engine.unwindPosition({ requestId: 'eoa-exit', positionId: pos.id }, 'sess-1');
    const exit = engine.stateView().activeOrders.find(o => o.side === 'sell_apx')!;
    const remoteExit = fakeCow.orders.get(exit.orderUid)!;
    fillCowReport(remoteExit, (BigInt(remoteExit.buyAmount) + 400_000n).toString());
    rpcState.filledAmounts.set(exit.orderUid, BigInt(remoteExit.sellAmount));
    rpcState.trades.push(tradeLog(remoteExit, '0x17d7840', '0x' + 'aa'.repeat(32)));
    remoteExit.status = 'open';
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.apxSoldRaw, '0');
    assert.equal(engine.store.getCowOrder(exit.orderUid)?.accountedApxRaw, '0');
    assert.equal(fakeBn.placed.length, 1);
    remoteExit.status = 'fulfilled';
    await engine.tick();
    const closed = engine.store.getPosition(pos.id)!;
    assert.equal(closed.status, 'closed');
    assert.equal(closed.apxSoldRaw, remoteExit.sellAmount);
    assert.equal(closed.exitUsdcRaw, remoteExit.executedBuyAmount);
    assert.equal(fakeBn.placed[1]?.reduceOnly, true);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.deepEqual(engine.store.getPosition(pos.id), closed);
    assert.equal(fakeBn.placed.length, 2);
    now = (tier0.validTo + 61) * 1000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();
    assert.ok(openOrders.filter(o => o.tierIndex !== 0).every(o => engine.store.getCowOrder(o.orderUid)?.status === 'expired'));
    assert.ok(fakeCow.postCalls >= 6, '最终链确认到期零成交后重挂');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('实盘同秒重启遇到相同 UID 保留原单，下一秒正常挂单；旧 canceled 恢复 open 后持续撤单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-uid-'));
  let now = 1_800_000_000_000;
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const makeEngine = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, binance: bn.connector, binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = makeEngine();
  const start = (requestId: string) => engine.start({ requestId, mode: 'live', expectedRevision: 1, confirmWallet: TEST_ADDR,
    confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    const post = cow.client.postOrder;
    const uids: string[] = [];
    cow.client.postOrder = async (_payload, uid) => { uids.push(uid); throw new CowApiError('rejected', 'InvalidQuote'); };
    await start('uid-first');
    await engine.tick();
    assert.equal(uids.length, 3);
    await engine.drain();
    engine = makeEngine();
    cow.client.postOrder = post;
    await start('uid-restart');
    await engine.tick();
    assert.equal(cow.postCalls, 0);
    assert.ok(uids.every(uid => engine.store.getCowOrder(uid)?.status === 'rejected'));
    now += 1_000;
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const old = engine.store.listTrackingCowOrders('live')[0]!;
    await engine.drain();
    engine = makeEngine();
    engine.store.updateCowOrder({ ...old, status: 'canceled' }); // 模拟旧版在未最终确认的区块归档
    cow.orders.get(old.orderUid)!.status = 'open';
    const cancel = cow.client.cancelOrders;
    cow.client.cancelOrders = async () => { throw new Error('offline cancel pending'); };
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, false);
    assert.equal(engine.store.getCowOrder(old.orderUid)?.status, 'canceling');
    assert.equal(engine.store.getCowOrder(old.orderUid)?.cancelRequestedAt, null);
    engine.store.updateCowOrder({ ...old, status: 'open' }); // 迟到的建单应答
    assert.equal(engine.store.getCowOrder(old.orderUid)?.status, 'canceling');
    cow.client.cancelOrders = cancel;
    await engine.tick();
    assert.equal(engine.stateView().bootRecovered, true);
    assert.ok(engine.store.getCowOrder(old.orderUid)?.cancelRequestedAt);
    assert.equal(bn.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 终局盈余停机事务后断电，重启补撤原账户买单并保留已送达和在途作废', async t => {
  for (const vaultMode of [false, true]) await t.test(vaultMode ? 'Vault' : 'EOA', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-halt-cancel-'));
    let now = 1_800_000_000_000;
    const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000, deferReceipts: true });
    const eoaChain = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[], blockTime: () => now / 1000 };
    let loseBroadcastReply = vaultMode;
    const rpc: RpcClient = vaultMode ? { ...world.rpc, async request(method, params) {
      const result = await world.rpc.request(method, params);
      if (method === 'eth_sendRawTransaction' && loseBroadcastReply) {
        loseBroadcastReply = false;
        throw new Error('广播响应超时');
      }
      return result;
    } } : makeFakeRpc(eoaChain);
    const owner = vaultMode ? world.vaultAddress : TEST_ADDR;
    let historyUnavailable = false;
    const cow = makeFakeCow({ failList: () => historyUnavailable });
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99 }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => rpc,
      now: () => now, sleep: async () => {}, log: () => {} });
    let engine = open();
    const reboot = async () => {
      engine.close();
      engine = open();
      await engine.recoverOnBoot(new AbortController().signal);
    };
    try {
      await engine.setupWallet(vaultMode ? { ...world.binding, operatorPrivateKey: TEST_PK } : { privateKey: TEST_PK });
      await engine.start({ requestId: 'halt-cancel-start', mode: 'live', expectedRevision: 1,
        confirmWallet: owner, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
      await engine.tick();
      const opened = engine.store.listTrackingCowOrders('live');
      assert.equal(opened.length, 3);
      const [original, a, b] = opened;
      assert.ok(original && a && b);
      for (const row of opened) assert.equal(cow.orders.get(row.orderUid)?.status, 'open');
      const foreign = historicalCowOrder(owner, original.validTo + 1, BigInt(a.sellAmountRaw), BigInt(a.buyAmountRaw), false, TEST_PK);
      cow.orders.set(foreign.uid, foreign);
      engine.store.insertCowOrder({ ...a, orderUid: foreign.uid, validTo: foreign.validTo, binanceAccountKey: 'another-account' });
      const otherOwner = vaultMode ? TEST_ADDR : world.vaultAddress;
      const otherWallet = historicalCowOrder(otherOwner, original.validTo, BigInt(b.sellAmountRaw), BigInt(b.buyAmountRaw), false, TEST_PK);
      cow.orders.set(otherWallet.uid, otherWallet);
      engine.store.insertCowOrder({ ...b, orderUid: otherWallet.uid, walletMode: vaultMode ? 'eoa' : 'vault', owner: otherOwner,
        signingScheme: vaultMode ? 'eip712' : 'eip1271', vaultAddress: vaultMode ? null : otherOwner });
      const received = BigInt(original.buyAmountRaw) + 10n ** 18n;
      const positionId = 'prehedged-position';
      assert.ok(engine.store.claimProvisionalBuyFill({ orderUid: original.orderUid, positionId, hedgeRatio: 1,
        executedSellRaw: original.sellAmountRaw, executedBuyRaw: (received + 1n).toString(), blockNumber: 26_599_998,
        blockHash: numericBlockHash(123), updatedAt: now }));
      assert.equal((await engine.hedger.hedgePosition(positionId, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { provisional: true })).ok, true);
      engine.store.markProvisionalHedged(original.orderUid, positionId, now);
      const reported = cow.orders.get(original.orderUid)!;
      if (vaultMode) await world.settle(reported, received.toString());
      else {
        fillCowReport(reported, received.toString());
        eoaChain.filledAmounts.set(reported.uid, BigInt(original.sellAmountRaw));
        eoaChain.trades.push(tradeLog(reported, toQuantity(25_000_000), fakeBlockHash(25_000_000)));
      }
      const proof = await readOnchainCowFilledAmount(rpc, original.orderUid, {});
      assert.equal(await matchesFinalizedCowTrade(rpc, proof, original, proof.amount, received, {}), true);
      // 只执行真实 SQLite 终局事务，立即重开。内存中的 triggerHalt 与场所撤单均没有机会执行。
      assert.ok(engine.store.finalizeProvisionalBuyFill({ orderUid: original.orderUid, executedSellRaw: proof.amount.toString(),
        executedBuyRaw: received.toString(), updatedAt: now, finalized: proof })?.haltReason);
      assert.equal(engine.store.getRuntimeIntentRaw(), null);
      for (const peer of [a, b]) assert.equal(engine.store.getCowOrder(peer.orderUid)?.status, 'canceling');
      assert.equal(cow.canceledBatches.length + world.broadcastVaultCalls.length, 0);
      let failEoa = true;
      const eoaAttempts: string[][] = [];
      const cancel = cow.client.cancelOrders;
      cow.client.cancelOrders = async (request, signal) => {
        eoaAttempts.push([...request.orderUids].sort());
        if (failEoa) throw new Error('撤单暂未送达');
        return cancel(request, signal);
      };
      await reboot();
      if (vaultMode) {
        const [pending] = engine.store.listPendingVaultTxs(owner);
        assert.equal(pending?.kind, 'invalidate_orders');
        assert.deepEqual(pending?.orderUids.toSorted(), [a.orderUid, b.orderUid].sort());
        assert.equal(world.broadcastVaultCalls.length, 1);
        assert.equal(engine.store.getCowOrder(pending!.orderUids[0]!)?.cancelRequestedAt, null);
        historyUnavailable = true;
        await reboot();
        assert.equal(engine.store.listPendingVaultTxs(owner)[0]?.txHash, pending!.txHash);
        assert.equal(world.broadcastVaultCalls.length, 1);
        await world.minePending();
        await reboot();
        assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 1);
        historyUnavailable = false;
        await world.minePending();
        await reboot();
        assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 1);
        assert.ok(world.broadcastVaultCalls.every(tx => tx.fn === 'invalidateOrders'));
        for (const peer of [a, b]) assert.equal(engine.store.getCowOrder(peer.orderUid)?.status, 'canceled');
      } else {
        const batch = [a.orderUid, b.orderUid].sort();
        assert.deepEqual(eoaAttempts, [batch]);
        assert.equal(cow.canceledBatches.length, 0);
        assert.equal(engine.store.getCowOrder(b.orderUid)?.cancelRequestedAt, null);
        failEoa = false;
        await reboot();
        assert.deepEqual(eoaAttempts, [batch], '重开数据库也遵守上次失败的退避');
        now += 10_000;
        await reboot();
        assert.deepEqual(cow.canceledBatches.flat().sort(), batch);
        assert.deepEqual(eoaAttempts, [batch, batch]);
      }
      await reboot();
      assert.equal(cow.canceledBatches.length + new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 1);
      for (const other of [foreign, otherWallet]) {
        assert.equal(engine.store.getCowOrder(other.uid)?.status, 'open');
        assert.equal(cow.orders.get(other.uid)?.status, 'open');
      }
      assert.equal(engine.store.getPosition(positionId)?.status, 'attention');
      assert.equal(bn.placed.length, 1);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('浅重组、finalized 滞后与 RPC 中断跨重启：同一笔最终 FOK 只对冲一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-finality-'));
  let now = 1_800_000_000_000;
  let finalTime: number | null = Math.floor(now / 1000) - 600;
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const state = { filledAmounts: new Map<string, bigint>(), latestAmounts: new Map<string, bigint>(),
    trades: [] as ReturnType<typeof tradeLog>[], blockTime: () => Math.floor(now / 1000), finalizedTime: () => finalTime };
  let pauseLog: (() => Promise<void>) | null = null;
  const makeRpc = () => {
    const rpc = makeFakeRpc(state);
    return { ...rpc, async request(method: string, params: readonly unknown[]) {
      if (method === 'eth_getLogs' && pauseLog) await pauseLog();
      return rpc.request(method, params);
    } };
  };
  const makeEngine = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, binance: bn.connector, binanceBinding: BINANCE_BINDING, createRpcClient: makeRpc,
    now: () => now, sleep: async () => {}, log: () => {} });
  let engine = makeEngine();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({ requestId: 'finality-start', mode: 'live', expectedRevision: 1, confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    await engine.pause({ requestId: 'finality-pause', expectedSessionId: engine.stateView().sessionId! }, 's1');
    const [order, zero] = engine.store.listTrackingCowOrders();
    const report = cow.orders.get(order!.orderUid)!;
    state.latestAmounts.set(report.uid, (1n << 256n) - 1n);
    now += 48_000;
    await engine.tick();
    assert.equal(engine.store.getCowOrder(report.uid)?.status, 'canceling');
    assert.equal(bn.placed.length, 0);

    // 链尖的作废随浅重组消失，替换链在有效期内成交。最终头尚未到该块。
    state.latestAmounts.set(report.uid, BigInt(report.sellAmount));
    fillCowReport(report, (BigInt(report.buyAmount) + 10n ** 18n).toString());
    now = (report.validTo + 720) * 1000;
    finalTime = null;
    await engine.tick();
    assert.match(engine.store.getCowOrder(report.uid)?.error ?? '', /finalized unavailable/);
    assert.equal(engine.store.listActivePositions('live').length, 0);
    await engine.drain();
    engine = makeEngine();
    finalTime = report.validTo;
    await engine.tick();
    assert.equal(engine.store.listTrackingCowOrders().length, 3, '最终头等于 validTo 时零成交仍不可归档');
    assert.equal(bn.placed.length, 0);

    finalTime = Math.floor(now / 1000);
    const fillHeight = 25_000_000 - 720 / 12 - 1;
    const height = '0x' + fillHeight.toString(16);
    const hash = '0x' + fillHeight.toString(16).padStart(64, '0');
    state.latestAmounts.clear(); // 过期后链尖的 GPv2 存储已清理
    state.filledAmounts.set(report.uid, BigInt(report.sellAmount));
    const log = tradeLog(report, height, hash);
    state.trades.push({ ...log, blockHash: '0x' + 'cc'.repeat(32) });
    await engine.tick();
    assert.match(engine.store.getCowOrder(report.uid)?.error ?? '', /区块哈希/);
    assert.equal(bn.placed.length, 0);
    assert.equal(engine.store.getCowOrder(zero!.orderUid)?.status, 'expired');
    state.trades[0] = log;
    let entered!: () => void;
    let resume!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    pauseLog = () => { entered(); return waiting; };
    const staleTick = engine.tick();
    await reading;
    await engine.updateWalletRpc({ rpcUrl: 'https://offline-rpc.example' });
    pauseLog = null;
    resume();
    await staleTick;
    assert.equal(bn.placed.length, 0, '切换 RPC 后旧代次返回的最终规范证据不得触发对冲');
    await engine.tick();
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.getCowOrder(report.uid)?.status, 'filled');
    assert.equal(engine.store.listActivePositions('live')[0]?.apxQtyRaw, report.executedBuyAmount);
    assert.equal(bn.placed.length, 1);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧节点的到期和 Trade 祖先证明按 UID 落盘，最终头推进和两次重启后只对冲一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-parent-history-'));
  const tip = 25_000_000, nowSec = 1_800_000_000, now = nowSec * 1000, expiry = nowSec - 1_200;
  let finalized = tip - 40;
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const signed = signCowOrder({ sellToken: APYX_CONTRACTS.usdc, buyToken: APYX_CONTRACTS.apxUsd, receiver: TEST_ADDR,
    sellAmount: 500_000_000n, buyAmount: 550n * 10n ** 18n, validTo: expiry }, TEST_PK, expiry - 600);
  const filled = cowReport(signed.payload, signed.orderUid);
  fillCowReport(filled, (560n * 10n ** 18n).toString());
  const archived = historicalCowOrder(TEST_ADDR, expiry - 60, 500_000_000n, 550n * 10n ** 18n);
  const cutoff = tip - 100, traded = cutoff - 36, otherBranch = cutoff - 20;
  cow.orders.set(filled.uid, filled);
  const state = { filledAmounts: new Map([[filled.uid, BigInt(filled.sellAmount)]]),
    trades: [tradeLog({ ...filled, executedBuyAmount: filled.buyAmount }, '0x' + otherBranch.toString(16), '0x' + 'bb'.repeat(32))], historySupported: false,
    blockTime: () => nowSec, finalizedTime: () => nowSec - (tip - finalized) * 12 };
  const batches: number[] = [];
  const makeRpc = () => {
    const rpc = makeFakeRpc(state);
    return { ...rpc, async batch(calls: readonly RpcCall[]) {
      if (calls.every(c => c.method === 'eth_getBlockByNumber')) batches.push(calls.length);
      return rpc.batch(calls);
    } };
  };
  const connect = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, binance: bn.connector, binanceBinding: BINANCE_BINDING, createRpcClient: makeRpc,
    now: () => now, sleep: async () => {}, log: () => {} });
  let engine = connect();
  const recover = () => engine.recoverOnBoot(new AbortController().signal);
  const progress = (uid: string, stage: 'expiry' | 'trade') => restoreCowProof(engine.store.getMeta(cowProofKey(uid, stage))).work;
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    for (const r of [archived, filled]) {
      engine.store.insertCowOrder({ orderUid: r.uid, owner: r.owner, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
        binanceAccountKey: r === filled ? TEST_BINANCE_KEY : null,
        sellToken: r.sellToken, buyToken: r.buyToken, sellAmountRaw: r.sellAmount, buyAmountRaw: r.buyAmount, executedSellRaw: '0',
        executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.91, anchorCrAtCreate: 0.99, discountPct: 8, validTo: r.validTo,
        status: r === archived ? 'canceled' : 'open', createdAt: (r.validTo - 600) * 1000, updatedAt: now, cancelRequestedAt: null, error: null });
    }
    // 上一版保存了锚和状态块，但证明可能只接到更早一轮的最终头。
    engine.store.db.prepare('UPDATE apyx_cow_orders SET finalized_block_hash = ?, finalized_anchor_hash = ? WHERE order_uid = ?')
      .run(fakeBlockHash(cutoff - 5), fakeBlockHash(finalized), archived.uid);
    await recover();
    const first = progress(filled.uid, 'expiry')!.ancestry!;
    assert.equal(first.height, finalized - 16);
    assert.equal(first.rootHash, fakeBlockHash(finalized));
    assert.equal(first.target, cutoff + 1);
    assert.equal(progress(archived.uid, 'expiry')?.ancestry?.target, cutoff - 5 + 1);
    assert.equal(progress(filled.uid, 'trade'), undefined);
    assert.equal(bn.placed.length, 0);
    await engine.drain();
    engine = connect();
    assert.deepEqual(progress(filled.uid, 'expiry')?.ancestry, first);
    finalized = tip;
    let sawRenewal = false;
    for (let i = 0; i < 12 && !engine.store.getCowOrder(filled.uid)?.error?.includes('区块哈希均不属于最终祖先'); i++) {
      await recover();
      sawRenewal ||= !!progress(filled.uid, 'expiry')?.renewal?.ancestry;
      assert.equal(bn.placed.length, 0);
    }
    assert.equal(sawRenewal, true);
    assert.match(engine.store.getCowOrder(filled.uid)?.error ?? '', /区块哈希均不属于最终祖先/);
    assert.equal(engine.store.listActivePositions('live').length, 0, '只有旧分支日志时不得记账或永久终结');
    // 首页仍包含同一 UID 的旧日志。规范成交出现在第二页，两个高度均需跨轮走父块。
    const canonical = tradeLog(filled, '0x' + traded.toString(16), fakeBlockHash(traded));
    const otherAmount = tradeLog({ ...filled, executedBuyAmount: (BigInt(filled.executedBuyAmount) - 1n).toString() }, canonical.blockNumber, canonical.blockHash);
    const old = state.trades[0]!, furtherOld = cutoff - 27;
    state.trades.push(tradeLog(filled, '0x' + furtherOld.toString(16), '0x' + 'bc'.repeat(32)), canonical, otherAmount);
    await recover();
    const paths = progress(filled.uid, 'trade')!;
    assert.equal(paths.tradeHashes?.[otherBranch], fakeBlockHash(otherBranch));
    assert.equal(paths.tradePaths?.[furtherOld]?.height, cutoff - 16, '尚未证明的首页候选与第二页候选各自保留进度');
    const path = paths.ancestry!;
    assert.deepEqual([path.rootHash, path.target, path.height], [fakeBlockHash(cutoff), traded, cutoff - 16]);
    await engine.drain();
    engine = connect();
    assert.deepEqual(progress(filled.uid, 'trade'), paths);
    for (let i = 0; i < 5 && !engine.store.getCowOrder(filled.uid)?.error?.includes('互斥收付'); i++) await recover();
    assert.match(engine.store.getCowOrder(filled.uid)?.error ?? '', /互斥收付/);
    state.trades.reverse();
    await recover();
    assert.match(engine.store.getCowOrder(filled.uid)?.error ?? '', /互斥收付/);
    assert.equal(bn.placed.length, 0);
    assert.equal(engine.store.listActivePositions('live').length, 0);
    state.trades = [old, canonical, { ...canonical }];
    await recover();
    await recover();
    assert.equal(engine.store.getCowOrder(filled.uid)?.status, 'filled');
    assert.equal(engine.store.getCowOrder(archived.uid)?.status, 'expired');
    const proof = engine.store.db.prepare('SELECT finalized_block_hash, finalized_anchor_hash FROM apyx_cow_orders WHERE order_uid = ?');
    for (const [uid, height] of [[filled.uid, cutoff], [archived.uid, cutoff - 5]] as const) {
      const row = proof.get(uid)!;
      assert.deepEqual([row.finalized_block_hash, row.finalized_anchor_hash], [fakeBlockHash(height), fakeBlockHash(finalized)]);
      assert.equal(progress(uid, 'expiry'), undefined);
      assert.equal(progress(uid, 'trade'), undefined);
    }
    assert.equal(engine.store.listActivePositions('live')[0]?.apxQtyRaw, filled.executedBuyAmount);
    assert.equal(bn.placed.length, 1);
    assert.ok(batches.length > 0 && batches.every(size => size > 0 && size <= 16));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('孤儿单的历史状态长期缺失时，后续 UID 独立核实，重启后保留原待核项', async () => {
  const nowSec = 1_800_000_000, expiry = nowSec - 240, now = nowSec * 1000;
  const dir = mkdtempSync(join(tmpdir(), 'apyx-orphan-queue-'));
  const cow = makeFakeCow();
  const first = historicalCowOrder(TEST_ADDR, expiry, 500_000_000n, 550n * 10n ** 18n);
  const second = historicalCowOrder(TEST_ADDR, expiry, 510_000_000n, 550n * 10n ** 18n);
  first.status = 'expired';
  fillCowReport(second, (560n * 10n ** 18n).toString());
  cow.orders.set(first.uid, first);
  cow.orders.set(second.uid, second);
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const height = 25_000_000 - 21;
  const rpc = makeFakeRpc({ filledAmounts: new Map([[second.uid, BigInt(second.sellAmount)]]),
    blockTime: () => nowSec, trades: [tradeLog(second, '0x' + height.toString(16), fakeBlockHash(height))] });
  let available = false, listed = true, listUnavailable = false, attempts = 0;
  const walletRpc: RpcClient = { ...rpc, async request(method, params) {
    if (method === 'eth_call' && (params[0] as { data: string }).data?.includes(first.uid.slice(2))) {
      attempts++;
      if (!available) throw new Error('该 UID 的历史截面暂不可读');
    }
    return rpc.request(method, params);
  } };
  const client: CowClient = { ...cow.client, async listAccountOrders(owner, opts, signal) {
    if (listUnavailable) throw new Error('账户历史暂不可读');
    const reports = await cow.client.listAccountOrders(owner, opts, signal);
    return listed ? reports : reports.filter(r => r.uid !== first.uid);
  } };
  const connect = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: client,
    binance: bn.connector, binanceBinding: BINANCE_BINDING, createRpcClient: () => walletRpc, now: () => now, sleep: async () => {}, log: () => {} });
  let engine = connect();
  const recover = () => engine.recoverOnBoot(new AbortController().signal);
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    for (let i = 0; i < 4; i++) {
      if (i === 2) { await engine.drain(); engine = connect(); listed = false; }
      listUnavailable = i === 2;
      await recover();
      assert.equal(attempts, i + 1);
      assert.equal(engine.stateView().bootRecovered, false);
      assert.deepEqual(engine.store.pendingCowOrphans(TEST_ADDR, 'eoa', 5).map(r => [r.uid, r.error]), [[first.uid, '该 UID 的历史截面暂不可读']]);
      assert.equal(engine.store.getCowOrder(first.uid), null);
      const known = engine.store.getCowOrder(second.uid)!;
      assert.equal(known.status, 'attention', '另一笔已证实的孤儿成交交人工核对既有敞口');
      assert.equal(known.executedBuyRaw, second.executedBuyAmount);
      assert.equal(known.accountedApxRaw, second.executedBuyAmount);
      assert.equal(engine.store.getPosition(known.positionId!)?.status, 'attention');
      assert.equal(engine.store.insertCowOrder({ ...known, orderUid: first.uid, status: 'prepared', positionId: null, tierIndex: 0,
        sellAmountRaw: first.sellAmount, buyAmountRaw: first.buyAmount, accountedApxRaw: '0', executedSellRaw: '0', executedBuyRaw: '0' }), false,
      '已发现的 UID 在恢复队列中保留，不能由新意图认领');
      assert.equal(bn.placed.length, 0);
    }
    available = true;
    await recover();
    assert.equal(engine.stateView().bootRecovered, true);
    assert.equal(engine.store.getCowOrder(first.uid)?.status, 'expired');
    assert.deepEqual(engine.store.pendingCowOrphans(TEST_ADDR, 'eoa', 5), []);
    assert.equal(engine.store.listActivePositions('live').length, 1);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('孤儿单批量达到上限时，重启先查尚未访问的 UID', async () => {
  const now = 1_800_000_000_000, expiry = now / 1_000 - 240;
  const dir = mkdtempSync(join(tmpdir(), 'apyx-orphan-rotation-'));
  const cow = makeFakeCow();
  for (let i = 0; i < 65; i++) {
    const r = historicalCowOrder(TEST_ADDR, expiry, 500_000_000n + BigInt(i), 550n * 10n ** 18n);
    cow.orders.set(r.uid, { ...r, status: 'expired' });
  }
  const uids = [...cow.orders.keys()], last = uids[64]!;
  const reads: string[] = [];
  const base = makeFakeRpc({});
  const rpc: RpcClient = { ...base, async request(method, params) {
    if (method === 'eth_call') {
      const call = params[0] as { to: string; data: string };
      if (call.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
        const [uid] = AbiCoder.defaultAbiCoder().decode(['bytes'], '0x' + call.data.slice(10));
        reads.push(uid);
        if (uid !== last) throw new Error('历史状态暂不可用');
      }
    }
    return base.request(method, params);
  } };
  const connect = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, createRpcClient: () => rpc, now: () => now, sleep: async () => {}, log: () => {} });
  let engine = connect();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.deepEqual(reads, uids.slice(0, 64));
    assert.equal(engine.store.pendingCowOrphans(TEST_ADDR, 'eoa', 1)[0].uid, last);
    await engine.drain();
    engine = connect();
    reads.length = 0;
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(reads[0], last);
    assert.equal(reads.length, 64);
    assert.equal(engine.store.getCowOrder(last)?.status, 'expired');
    assert.equal(engine.store.pendingCowOrphans(TEST_ADDR, 'eoa', 65).length, 64);
    assert.equal(engine.stateView().bootRecovered, false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧备份的零成交孤儿单及订单簿查无的旧归档，分批按最终历史状态核清', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-archive-'));
  let now = 1_800_000_000_000;
  const expiry = Math.floor(now / 1000) - 240;
  const cow = makeFakeCow();
  const state = { filledAmounts: new Map<string, bigint>(), blockTime: () => Math.floor(now / 1000) };
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, binance: bn.connector, binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(state),
    now: () => now, sleep: async () => {}, log: () => {} });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    const orphan = historicalCowOrder(TEST_ADDR, expiry, 510_000_000n, 530n * 10n ** 18n);
    orphan.status = 'expired';
    cow.orders.set(orphan.uid, orphan);
    state.filledAmounts.set(orphan.uid, BigInt(orphan.sellAmount));
    const canceled = historicalCowOrder(TEST_ADDR, expiry, 502_000_000n, 529n * 10n ** 18n);
    cow.orders.set(canceled.uid, { ...canceled, status: 'cancelled' });
    const external = signCowOrder({ sellToken: orphan.sellToken, buyToken: orphan.buyToken, receiver: TEST_ADDR,
      sellAmount: 500_000_000n, buyAmount: 510n * 10n ** 18n, validTo: expiry, appData: '{"appCode":"other"}' }, TEST_PK, expiry - 180);
    cow.orders.set(external.orderUid, { ...cowReport(external.payload, external.orderUid), status: 'cancelled' });
    const archived = Array.from({ length: 10 }, (_, i) => historicalCowOrder(TEST_ADDR, expiry - i, 500_000_000n, 520n * 10n ** 18n));
    for (const a of archived) {
      engine.store.insertCowOrder({ orderUid: a.uid, owner: TEST_ADDR, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
        sellToken: a.sellToken, buyToken: a.buyToken, sellAmountRaw: a.sellAmount, buyAmountRaw: a.buyAmount,
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.96, anchorCrAtCreate: 0.99, discountPct: 8,
        validTo: a.validTo, status: 'canceled', createdAt: now - 600_000, updatedAt: now - 200_000, cancelRequestedAt: null, error: null });
    }
    state.filledAmounts.set(archived[0]!.uid, BigInt(archived[0]!.sellAmount));
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.unverifiedArchivedCowOrders(20).length, 2);
    assert.equal(engine.stateView().bootRecovered, false);
    now += 5_000;
    await engine.tick();
    assert.equal(engine.stateView().bootRecovered, true);
    assert.equal(engine.store.unverifiedArchivedCowOrders(20).length, 0);
    assert.equal(engine.store.getCowOrder(external.orderUid), null);
    assert.equal(engine.store.getCowOrder(canceled.uid)?.status, 'expired', '最终零成交的孤儿保存区块检查点');
    for (const a of [orphan, archived[0]!]) {
      const local = engine.store.getCowOrder(a.uid)!;
      assert.equal(local.status, 'attention');
      assert.equal(local.accountedApxRaw, '0');
      assert.match(local.error ?? '', /filledAmount=/);
    }
    for (const a of archived.slice(1)) assert.equal(engine.store.getCowOrder(a.uid)?.status, 'expired');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.listActivePositions('live').length, 2);
    assert.equal(bn.placed.length, 0);
    const active = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 180, 511_000_000n, 530n * 10n ** 18n);
    cow.orders.set(active.uid, { ...active, signature: orphan.signature });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, false);
    assert.equal(engine.store.getCowOrder(active.uid), null);
    assert.ok(!cow.canceledBatches.flat().includes(active.uid));
    cow.orders.set(active.uid, active);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, true);
    assert.ok(cow.canceledBatches.flat().includes(active.uid));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('部分卖出入账后中断，冷重启按原生数量补平一次，同 UID 换密钥仍能恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-partial-restart-'));
  const now = 1_800_000_000_000;
  const sold = 25_642n * 10n ** 16n;
  const rpcState = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[], apxBal: sold, apxAllow: 500n * 10n ** 18n };
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const open = (version: number) => new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.95 }),
    binance: bn.connector, binanceBinding: { ...BINANCE_BINDING, credentialVersion: version },
    cowClient: cow.client, createRpcClient: () => makeFakeRpc(rpcState), now: () => now, sleep: async () => {}, log: () => {},
  });
  let engine = open(1);
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.saveConfig({ requestId: 'partial-cfg', expectedRevision: 1, config: { ...DEFAULT_APYX_EXEC_CONFIG,
      tiers: [{ discountPct: 8, amountUsdc: 400, enabled: true }], maxTotalUsdc: 400 } }, 's1');
    const started = await engine.start({ requestId: 'partial-start', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    const [buy] = engine.store.listTrackingCowOrders('live');
    assert.equal(buy?.binanceAccountKey, TEST_BINANCE_KEY);
    fillCowReport(cow.orders.get(buy!.orderUid)!, (500n * 10n ** 18n).toString());
    rpcState.filledAmounts.set(buy!.orderUid, BigInt(buy!.sellAmountRaw));
    rpcState.trades.push(tradeLog(cow.orders.get(buy!.orderUid)!, '0x17d7840', fakeBlockHash(25_000_000)));
    await engine.tick();
    const [pos] = engine.store.listActivePositions('live');
    assert.equal(pos?.hedgedStrcQty, '3.9');
    assert.equal(pos.binanceAccountKey, TEST_BINANCE_KEY);
    assert.equal(engine.store.listHedgesByPosition(pos.id)[0]?.binanceAccountKey, TEST_BINANCE_KEY);
    await engine.stop({ requestId: 'partial-stop', expectedSessionId: started.sessionId }, 's1');
    await engine.unwindPosition({ requestId: 'partial-exit', positionId: pos.id }, 's1');
    const sell = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx')!;
    assert.equal(sell.sellAmountRaw, sold.toString());
    fillCowReport(cow.orders.get(sell.orderUid)!);
    rpcState.filledAmounts.set(sell.orderUid, sold);
    rpcState.trades.push(tradeLog(cow.orders.get(sell.orderUid)!, '0x17d7840', fakeBlockHash(25_000_000)));
    t.mock.method(engine.hedger, 'unwindShort', async () => { throw new Error('模拟卖单已入账、Binance 尚未受理时断电'); });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(sell.orderUid)?.status, 'filled');
    assert.equal(engine.store.getPosition(pos.id)?.apxSoldRaw, sold.toString());
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '0');
    engine.close();

    for (let restart = 0; restart < 2; restart++) {
      if (restart === 1) t.mock.method(bn.connector, 'quote', async () => { throw new Error('已补平后盘口暂不可用'); });
      engine = open(2);
      await engine.recoverOnBoot(new AbortController().signal);
      assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '2');
      assert.equal(engine.store.getPosition(pos.id)?.status, 'unwinding');
      assert.deepEqual(bn.placed.filter(o => o.reduceOnly).map(o => [o.side, o.quantity]), [['buy', '2']]);
      engine.close();
    }
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 金库同一 FOK 重入后按最终到账恢复，原预对冲与未发对冲分别处理', async t => {
  for (const { name, preHedged, crashAfterFinalize } of [
    { name: '保留已发空单并仅撤同账户 CoW 买单', preHedged: true, crashAfterFinalize: false },
    { name: '终局事务提交后断电，重启按相同 UID 撤单', preHedged: true, crashAfterFinalize: true },
    { name: '按实际数量首次对冲', preHedged: false, crashAfterFinalize: false },
  ]) await t.test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-final-surplus-'));
    let now = 1_800_000_000_000;
    const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000, vaultVersion: 3, deferReceipts: true });
    let historyUnavailable = false;
    const cow = makeFakeCow({ failList: () => historyUnavailable });
    const peerUids = new Set<string>();
    let lookupFailures = 0, gasRefusals = 0, kyberGasRefusals = 0, expensiveGas = preHedged;
    const kyberCancelTxs: string[] = [];
    const getters54001 = encodeKyberLinearGetters(100n, 110n);
    const kyberOrder54001: KyberDsloOrder = {
      salt: 54001n,
      makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
      takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      maker: world.vaultAddress.toLowerCase(),
      receiver: world.vaultAddress.toLowerCase(),
      allowedSender: ZERO_ADDRESS,
      makingAmount: 100n,
      takingAmount: 110n,
      feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
      makerAssetData: '0x',
      takerAssetData: '0x',
      getMakerAmount: getters54001.getMakerAmount,
      getTakerAmount: getters54001.getTakerAmount,
      predicate: encodeKyberStandardPredicate(world.vaultAddress, 0n, Math.floor(now / 1000) + 300),
      interaction: '0x',
    };
    const cancelProtoSel = encodeCancelProtocolOrdersCall([kyberOrder54001]).slice(0, 10).toLowerCase();
    const isCancelProtoCall = (params: readonly unknown[]) => {
      const txObj = params[0] as { data?: string } | undefined;
      return typeof txObj?.data === 'string' && txObj.data.toLowerCase().startsWith(cancelProtoSel);
    };
    const getOrder = cow.client.getOrder;
    cow.client.getOrder = async (uid, signal) => {
      if (peerUids.has(uid)) { lookupFailures++; throw new Error('CoW 单查 503'); }
      return getOrder(uid, signal);
    };
    const rpc: RpcClient = {
      async request(method, params = []) {
        if (method === 'eth_call' && isCancelProtoCall(params)) return '0x';
        if (method === 'eth_estimateGas' && isCancelProtoCall(params)) {
          if (expensiveGas) { kyberGasRefusals++; return toQuantity(8_000_000n); }
          return toQuantity(65_000n);
        }
        if (method === 'eth_sendRawTransaction') {
          const parsedTx = Transaction.from(String(params[0]));
          if (parsedTx.data.toLowerCase().startsWith(cancelProtoSel)) {
            const h = parsedTx.hash!.toLowerCase();
            if (!kyberCancelTxs.includes(h)) kyberCancelTxs.push(h);
            return h;
          }
        }
        const res = await world.rpc.request(method, params);
        if (method === 'eth_getTransactionCount' && String(params[0] ?? '').toLowerCase() === TEST_ADDR && kyberCancelTxs.length > 0) {
          return toQuantity(BigInt(String(res)) + BigInt(kyberCancelTxs.length));
        }
        return res;
      },
      async batch(calls) {
        const out = [];
        for (const call of calls) {
          if (call.method === 'eth_call' && isCancelProtoCall(call.params)) {
            out.push({ ok: true as const, result: '0x' });
            continue;
          }
          if (call.method === 'eth_estimateGas' && isCancelProtoCall(call.params)) {
            if (expensiveGas) { kyberGasRefusals++; out.push({ ok: true as const, result: toQuantity(8_000_000n) }); }
            else out.push({ ok: true as const, result: toQuantity(65_000n) });
            continue;
          }
          const [reply] = await world.rpc.batch([call]);
          if (expensiveGas && call.method === 'eth_estimateGas') {
            gasRefusals++;
            out.push({ ok: true as const, result: toQuantity(8_000_000n) });
          } else if (call.method === 'eth_getTransactionCount' && String(call.params[0] ?? '').toLowerCase() === TEST_ADDR && kyberCancelTxs.length > 0 && reply?.ok) {
            out.push({ ok: true as const, result: toQuantity(BigInt(String(reply.result)) + BigInt(kyberCancelTxs.length)) });
          } else {
            out.push(reply!);
          }
        }
        return out;
      },
    };
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => rpc,
      now: () => now, sleep: async () => {}, log: () => {}, fetchImpl: async () => { throw new Error('离线测试'); } });
    let engine = open();
    try {
      await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
      if (preHedged && !crashAfterFinalize) await engine.recoverOnBoot(new AbortController().signal);
      const minimum = 500n * 10n ** 18n;
      const oldReceived = (minimum + 20n * 10n ** 18n).toString();
      const received = (minimum + (preHedged ? 5n : 40n) * 10n ** 18n).toString();
      const remote = historicalCowOrder(world.vaultAddress, now / 1000 + 180, 400_000_000n, minimum, false, TEST_PK);
      engine.store.insertCowOrder({ orderUid: remote.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
        owner: world.vaultAddress, operatorAddress: TEST_ADDR, vaultEpoch: '1', signingScheme: 'eip1271', binanceAccountKey: TEST_BINANCE_KEY,
        side: 'buy_apx', tierIndex: 0, positionId: null, sellToken: remote.sellToken, buyToken: remote.buyToken,
        sellAmountRaw: remote.sellAmount, buyAmountRaw: remote.buyAmount, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.8, anchorCrAtCreate: 1, discountPct: 20, validTo: remote.validTo, status: 'open',
        createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null });
      const oldBook = { ...remote };
      fillCowReport(oldBook, oldReceived);
      cow.orders.set(remote.uid, oldBook);
      const kyberHashes: string[] = [];
      let expiringUid: string | undefined;
      if (preHedged) {
        const original = engine.store.getCowOrder(remote.uid)!;
        // 51 笔剩 45 秒的活单必须分批；另有一笔在 Gas 恢复前过期。
        for (let i = 0; i <= 51; i++) {
          const peer = historicalCowOrder(world.vaultAddress, now / 1000 + (i === 0 ? 6 : 45), BigInt(remote.sellAmount) + BigInt(i), minimum, false, TEST_PK);
          cow.orders.set(peer.uid, peer);
          engine.store.insertCowOrder({ ...original, orderUid: peer.uid, validTo: peer.validTo, sellAmountRaw: peer.sellAmount });
          peerUids.add(peer.uid);
          if (i === 0) expiringUid = peer.uid;
        }
        const kyberHash54001 = computeKyberOrderDigest(kyberOrder54001);
        seedExecKyberOrder(engine.store, world.vaultAddress, 54001, now, {
          orderHash: kyberHash54001,
          orderJson: serializeKyberOrder(kyberOrder54001),
        });
        kyberHashes.push(
          kyberHash54001,
          seedExecKyberOrder(engine.store, world.vaultAddress, 54002, now, { binanceAccountKey: 'another-account' }),
        );
      }
      const positionId = 'original-buy';
      assert.ok(engine.store.claimProvisionalBuyFill({ orderUid: remote.uid, positionId, hedgeRatio: 1,
        executedSellRaw: remote.sellAmount, executedBuyRaw: oldReceived, blockNumber: 26_599_998,
        blockHash: numericBlockHash(123), updatedAt: now }));
      if (preHedged) {
        const result = await engine.hedger.hedgePosition(positionId, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { provisional: true });
        assert.equal(result.ok, true);
        engine.store.markProvisionalHedged(remote.uid, positionId, now);
      }
      await world.settle(remote, received);
      if (crashAfterFinalize) {
        const proof = await readOnchainCowFilledAmount(world.rpc, remote.uid, {});
        assert.ok(engine.store.finalizeProvisionalBuyFill({ orderUid: remote.uid, executedSellRaw: proof.amount.toString(),
          executedBuyRaw: received, updatedAt: now, finalized: proof })?.haltReason);
        for (const uid of peerUids) assert.equal(engine.store.isUidOnlyCowCancel(uid), true);
        assert.equal(world.broadcastVaultCalls.length, 0);
        historyUnavailable = true;
      }
      if (preHedged && !crashAfterFinalize) {
        await engine.tick();
      } else {
        engine.close();
        engine = open();
        await engine.recoverOnBoot(new AbortController().signal);
      }
      const order = engine.store.getCowOrder(remote.uid)!;
      assert.equal(order.status, 'filled');
      assert.equal(order.provisionalState, 'finalized');
      assert.equal(order.provisionalBuyRaw, oldReceived);
      assert.equal(order.executedSellRaw, remote.sellAmount);
      assert.equal(order.executedBuyRaw, received);
      assert.equal(order.accountedApxRaw, received);
      const pos = engine.store.getPosition(positionId)!;
      assert.equal(pos.apxQtyRaw, received);
      assert.equal(pos.entryUsdcRaw, remote.sellAmount);
      assert.equal(pos.status, preHedged ? 'attention' : 'hedged');
      assert.equal(pos.hedgedStrcQty, preHedged ? '5.2' : '5.4');
      assert.equal(engine.store.positionFillState(pos), 'verified');
      assert.equal(bn.placed.length, 1);
      if (preHedged) {
        assert.match(engine.store.getMeta('halt_reason') ?? '', /最终到账/);
        if (!crashAfterFinalize) assert.equal(engine.stateView().bootRecovered, true);
        assert.equal(gasRefusals, 1);
        now += 1_000;
        await engine.tick();
        assert.equal(gasRefusals, 2, '首批失败只退避这 50 个 UID，余下的一批仍获尝试');
        await engine.tick();
        assert.equal(gasRefusals, 2, '快速重复 tick 不重试尚在退避的 UID');
        assert.equal(world.broadcastVaultCalls.length, 0);
        expensiveGas = false;
        now += 11_000;
        world.setTimestamp(now / 1000);
        await engine.tick();
        const [first] = engine.store.listPendingVaultTxs(world.vaultAddress);
        assert.equal(first?.orderUids.length, 50);
        await engine.tick();
        assert.deepEqual(engine.store.listPendingVaultTxs(world.vaultAddress).map(tx => tx.txHash), [first!.txHash], '新批次不能同 nonce 替换前一批');
        await world.minePending();
        now += 10_000;
        world.setTimestamp(now / 1000);
        await engine.tick();
        const txs = engine.store.listRecentVaultTxs(4, world.vaultAddress);
        assert.deepEqual(txs.map(tx => tx.orderUids.length).sort((a, b) => a - b), [1, 50]);
        assert.deepEqual(txs.flatMap(tx => tx.orderUids).sort(), [...peerUids].filter(uid => uid !== expiringUid).sort());
        assert.ok(lookupFailures > 0);
        assert.ok(world.broadcastVaultCalls.every(call => call.fn === 'invalidateOrders'));
        await world.minePending();
      }
      historyUnavailable = false;
      engine.close();
      engine = open();
      await engine.recoverOnBoot(new AbortController().signal);
      assert.equal(bn.placed.length, 1);
      assert.equal(engine.store.getPosition(positionId)?.status, pos.status);
      assert.equal(engine.stateView().bootRecovered, true);
      if (preHedged) {
        for (const uid of peerUids) if (uid !== expiringUid) assert.equal(engine.store.getCowOrder(uid)?.status, 'canceled');
        // P1-D14：同 (vault, binanceAccountKey) 的 Kyber 活买单 54001 须同步逐单硬撤，而他账户 54002 保留 open 且不推进 protocolNonce
        const sameAcctKyber = engine.store.getKyberOrder(kyberHashes[0]!)!;
        const otherAcctKyber = engine.store.getKyberOrder(kyberHashes[1]!)!;
        assert.equal(sameAcctKyber.status, 'canceling');
        assert.notEqual(sameAcctKyber.cancelRequestedAt, null, '同账户 Kyber 买单须经 cancelProtocolOrders 送达链上硬撤');
        assert.equal(kyberCancelTxs.length, 1);
        assert.equal(otherAcctKyber.status, 'open', '不同 Binance 账户的 Kyber 买单不得误撤');
        if (!crashAfterFinalize) assert.ok(kyberGasRefusals >= 1);
        const vault = await world.getVaultStateView();
        assert.equal(vault.orderEpoch, 1n);
        assert.equal(vault.protocolNonce, 0n);
        assert.equal(vault.paused, false);
        now += 70_000;
        world.setTimestamp(now / 1000);
        world.advanceBlock();
        for (let poll = 0; poll < 3; poll++) await engine.tick();
        assert.equal(engine.store.getCowOrder(expiringUid!)?.status, 'expired', '单查持续失败时，已过期 UID 按最终链零成交归档');
        assert.ok(world.broadcastVaultCalls.every(call => call.fn === 'invalidateOrders'));
        assert.equal(new Set(world.broadcastVaultCalls.map(call => call.txHash)).size, 2);
      }
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('CoW 订单簿长时间不返回，持久化撤单按真实时间唤醒并跟踪原回执', { concurrency: true }, async t => {
  await Promise.all(['单查悬挂时分批补撤', '启动历史悬挂时恢复已回滚的全库作废', '已知 UID 哈希回滚后补撤', '广播应答丢失后确认原哈希',
    '同 nonce 人工急停替代只补原 UID', '同 nonce 替代只补交集以外的 UID', '停机取消唤醒'].map(name => t.test(name, async () => {
    const many = name === '单查悬挂时分批补撤', wholeVault = name.startsWith('启动'), stop = name.startsWith('停机');
    const lostReply = name.startsWith('广播');
    const replacement = name.startsWith('同 nonce'), overlap = name.includes('交集');
    const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-independent-'));
    const now = Date.now(), sec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: sec, vaultVersion: 3 });
    const cow = makeFakeCow(), bn = makeFakeBinance({ now: Date.now, bid: '100', ask: '100.1', shortQty: '0' });
    let expensive = many || stop, estimates = 0, blocked = false, finished = false, holdHistory = false;
    let winnerHash: string | undefined, winnerView: 'unavailable' | 'different' | 'current' = 'unavailable';
    let winnerChecks = 0, differingChecks = 0, matchingChecks = 0;
    const logs: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const peerUids = new Set<string>();
    const get = cow.client.getOrder, list = cow.client.listAccountOrders;
    cow.client.getOrder = async (uid, signal) => {
      if (peerUids.has(uid)) { blocked = true; await held; }
      return get(uid, signal);
    };
    cow.client.listAccountOrders = async (...args) => {
      if (holdHistory) { blocked = true; await held; }
      return list(...args);
    };
    const rpc: RpcClient = { async request(method, params) {
      const value = await world.rpc.request(method, params);
      if (method === 'eth_sendRawTransaction') {
        world.advanceBlock();
        if (lostReply && world.broadcastVaultCalls.length === 1) throw new Error('广播响应超时');
      }
      return value;
    }, async batch(calls) {
      const receiptIndex = calls.findIndex(c => c.method === 'eth_getTransactionReceipt' && c.params[0] === winnerHash);
      const headIndex = calls.findIndex(c => c.method === 'eth_getBlockByNumber' && c.params[0] === 'finalized');
      if (winnerHash && receiptIndex >= 0 && headIndex >= 0) {
        winnerChecks++;
        if (winnerView === 'unavailable') throw new Error('暂未取得胜者的最终回执');
        const replies = await world.rpc.batch(calls);
        if (winnerView === 'different') {
          // 胜者回执和该节点的最终头相符，但另一个节点给原交易的替代证明指向同高度另一块。
          const receipt = replies[receiptIndex];
          assert.ok(receipt?.ok && receipt.result);
          const fields = receipt.result as { blockNumber: string; blockHash: string };
          const block = await world.rpc.request('eth_getBlockByNumber', [fields.blockNumber, false]) as Record<string, unknown>;
          const otherHash = numericBlockHash(90421);
          replies[headIndex] = { ok: true, result: { ...block, hash: otherHash } };
          replies[receiptIndex] = { ok: true, result: { ...fields, blockHash: otherHash } };
          differingChecks++;
        } else {
          matchingChecks++;
        }
        return replies;
      }
      return (await world.rpc.batch(calls)).map((r, i) => {
        if (calls[i]!.method === 'eth_estimateGas') { estimates++; if (expensive) return { ok: true, result: toQuantity(8_000_000n) }; }
        return r;
      });
    } };
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now: Date.now() }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => rpc,
      fetchImpl: async () => { throw new Error('离线测试'); }, log: line => logs.push(line) });
    let engine = open(), foreground: Promise<void> | undefined;
    const ctrl = new AbortController();
    const waitFor = async (done: () => boolean) => {
      const end = Date.now() + 32_000;
      while (!done()) { assert.ok(Date.now() < end, name); await new Promise(resolve => setTimeout(resolve, 30)); }
    };
    try {
      await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
      await engine.recoverOnBoot(ctrl.signal);
      const sold = 400_000_000n, minimum = 500n * 10n ** 18n, bought = minimum + 10n ** 18n;
      const insert = (delta: number, validTo: number) => {
        const r = historicalCowOrder(world.vaultAddress, validTo, sold + BigInt(delta), minimum, false, TEST_PK);
        cow.orders.set(r.uid, r);
        engine.store.insertCowOrder({ orderUid: r.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
          owner: world.vaultAddress, operatorAddress: TEST_ADDR, vaultEpoch: '1', signingScheme: 'eip1271', binanceAccountKey: TEST_BINANCE_KEY,
          side: 'buy_apx', tierIndex: 0, positionId: null, sellToken: r.sellToken, buyToken: r.buyToken, sellAmountRaw: r.sellAmount,
          buyAmountRaw: r.buyAmount, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.8, anchorCrAtCreate: 1,
          discountPct: 20, validTo, status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null });
        return r;
      };
      const original = insert(0, sec + 180), validTo = Math.floor(Date.now() / 1000) + (stop ? 8 : 45);
      for (let i = 1; i <= (many ? 51 : overlap ? 2 : 1); i++) peerUids.add(insert(i, validTo).uid);
      assert.ok(engine.store.claimProvisionalBuyFill({ orderUid: original.uid, positionId: 'wake-hedge', hedgeRatio: 1,
        executedSellRaw: original.sellAmount, executedBuyRaw: (bought + 1n).toString(), blockNumber: 26_599_998,
        blockHash: numericBlockHash(123), updatedAt: now }));
      assert.equal((await engine.hedger.hedgePosition('wake-hedge', DEFAULT_APYX_EXEC_CONFIG, ctrl.signal, { provisional: true })).ok, true);
      engine.store.markProvisionalHedged(original.uid, 'wake-hedge', now);
      await world.settle(original, bought.toString());
      const proof = await readOnchainCowFilledAmount(rpc, original.uid, {});
      assert.ok(engine.store.finalizeProvisionalBuyFill({ orderUid: original.uid, executedSellRaw: sold.toString(),
        executedBuyRaw: bought.toString(), finalized: proof, updatedAt: now })?.haltReason);
      if (wholeVault) {
        world.setDeferReceipts(true);
        world.revertNextExecution('bumpOrderEpoch');
        await engine.vaultInvalidateOrders({ requestId: 'prior-epoch', confirmWallet: world.vaultAddress, mode: 'bump_epoch' }, 'test');
        engine.close();
        engine = open();
        holdHistory = true;
        foreground = engine.recoverOnBoot(ctrl.signal);
      } else {
        if (!many && !stop) {
          world.setDeferReceipts(true);
          if (!lostReply && !replacement) world.revertNextExecution('invalidateOrders');
        }
        foreground = engine.tick(ctrl.signal);
      }
      void foreground.then(() => { finished = true; }, () => { finished = true; });
      await waitFor(() => blocked && (!many || estimates >= 2));
      expensive = false;
      if (replacement) {
        const [first] = engine.store.listPendingVaultTxs(world.vaultAddress);
        assert.deepEqual(first?.orderUids.toSorted(), [...peerUids].sort());
        const [missing, shared] = peerUids;
        const y = insert(100, validTo);
        if (overlap) {
          // P0-4：executeVaultOperatorTx 严禁同 nonce 逐单撤单仅部分覆盖在途批次（防子集吞噬）
          await assert.rejects(
            (engine as unknown as { executeVaultOperatorTx(a: { kind: 'invalidate_orders'; orderUids: string[] },
              o: { reason: string; signal: AbortSignal; urgentGas: boolean; allowAfterTipReceipt: boolean; throwOnError: boolean }): Promise<unknown>; })
              .executeVaultOperatorTx({ kind: 'invalidate_orders', orderUids: [shared!, y.uid] },
                { reason: '部分覆盖的同 nonce 撤单', signal: ctrl.signal, urgentGas: true, allowAfterTipReceipt: true, throwOnError: true }),
            (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'vault_tx_pending',
          );
          // 仍验证历史/外部遗留的部分覆盖同 nonce 交易到达时，对账能准确只补撤交集以外的 missing
          const planned = await planVaultOperatorTx(world.rpc, world.vaultAddress, TEST_ADDR, world.binding.expectedCodeHash,
            { kind: 'invalidate_orders', orderUids: [shared!, y.uid] }, {
              urgentGas: true,
              overrideNonce: first!.nonce,
              minMaxFeePerGas: BigInt(first!.maxFeePerGas) * 2n,
              minPriorityFeePerGas: BigInt(first!.maxPriorityFeePerGas) * 2n,
            });
          const signed = signVaultOperatorTx(planned, TEST_PK);
          engine.store.insertVaultTx({
            txHash: signed.hash, vaultAddress: world.vaultAddress, operatorAddress: TEST_ADDR,
            kind: 'invalidate_orders', orderUids: [shared!, y.uid], nonce: first!.nonce,
            gasLimit: planned.gasLimit.toString(), maxFeePerGas: planned.maxFeePerGas.toString(),
            maxPriorityFeePerGas: planned.maxPriorityFeePerGas.toString(), worstFeeWei: planned.worstFeeWei.toString(),
            status: 'sent', blockNumber: null, blockHash: null, createdAt: Date.now(), updatedAt: Date.now(), error: null,
          });
          await world.rpc.request('eth_sendRawTransaction', [signed.raw]);
        } else {
          await engine.emergencyCancel({ requestId: 'other-live-buy' }, 'test');
          assert.equal(engine.stateView().status, 'halted');
        }
        const winner = engine.store.listPendingVaultTxs(world.vaultAddress).find(tx => tx.txHash !== first!.txHash)!;
        assert.equal(winner.nonce, first!.nonce);
        // P0-4：emergencyCancel 遇同 nonce 在途撤单时自动按并集 [missing, y.uid] 覆盖，绝不吞噬原批
        assert.deepEqual(winner.orderUids.toSorted(), (overlap ? [shared!, y.uid] : [missing!, y.uid]).sort());
        winnerHash = winner.txHash;
        await world.settle(y, bought.toString());
        await world.minePending();
        world.advanceBlock();
        world.setDeferReceipts(false);
        await waitFor(() => winnerChecks > 0 && logs.some(l => l.includes(first!.txHash.slice(0, 12)) && l.includes('仍在 pending，暂缓本拍结清')));
        assert.equal(engine.store.listPendingVaultTxs(world.vaultAddress).length, 2);
        assert.notEqual(engine.store.getCowOrder(missing!)?.cancelRequestedAt, null);
        assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 2);
        if (overlap) {
          winnerView = 'different';
          await waitFor(() => differingChecks >= 2);
          assert.equal(finished, false);
          assert.equal(engine.store.listPendingVaultTxs(world.vaultAddress).length, 2);
          assert.notEqual(engine.store.getCowOrder(missing!)?.cancelRequestedAt, null);
          assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 2);
        }
        winnerView = 'current';
        if (overlap) {
          await waitFor(() => engine.store.listRecentVaultTxs().some(tx => tx.nonce === first!.nonce + 1));
          assert.ok(matchingChecks > 0, '只有重新读到与原交易替代证明一致的最终回执才补撤');
          const txs = engine.store.listRecentVaultTxs();
          assert.deepEqual(txs.find(tx => tx.nonce === first!.nonce + 1)?.orderUids, [missing!]);
          assert.equal(txs.find(tx => tx.txHash === first!.txHash)?.status, 'replaced');
          assert.equal(txs.find(tx => tx.txHash === winner.txHash)?.status, 'sent', '保留胜者原记录待巡检结算');
        } else {
          await waitFor(() => engine.store.listRecentVaultTxs().find(tx => tx.txHash === first!.txHash)?.status === 'replaced');
          assert.ok(matchingChecks > 0);
          assert.equal(engine.store.listRecentVaultTxs().some(tx => tx.nonce === first!.nonce + 1), false, 'P0-4 并集已覆盖原 UID，无需补发下一 nonce');
          assert.equal(engine.store.listRecentVaultTxs().find(tx => tx.txHash === winner.txHash)?.status, 'sent', '保留胜者原记录待巡检结算');
        }
        assert.equal(Date.now() < validTo * 1000, true);
        assert.equal(finished, false);
        assert.equal(bn.placed.length, 1);
        release();
        await foreground;
        await engine.recoverOnBoot(ctrl.signal);
        assert.equal(engine.store.listRecentVaultTxs().find(tx => tx.txHash === winner.txHash)?.status, 'confirmed');
        const filled = engine.store.getCowOrder(y.uid)!;
        assert.equal(filled.status, 'filled');
        assert.equal(filled.executedBuyRaw, bought.toString());
        assert.equal(engine.store.getPosition(filled.positionId!)?.entryUsdcRaw, y.sellAmount);
        assert.equal(engine.store.getCowOrder(missing!)?.status, 'canceled');
        if (shared) assert.equal(engine.store.getCowOrder(shared)?.status, 'canceled');
        assert.equal(engine.store.getPosition('wake-hedge')?.status, 'attention');
        assert.equal(bn.placed.length, 2);
        assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, overlap ? 3 : 2);
        return;
      } else if (stop) {
        engine.shutdown();
        await new Promise(resolve => setTimeout(resolve, 4_500));
        assert.equal(world.broadcastVaultCalls.length, 0);
        assert.equal(estimates, 1);
      } else {
        if (!many) {
          if (lostReply) assert.equal(engine.store.getCowOrder([...peerUids][0]!)?.cancelRequestedAt, null);
          await world.minePending();
          world.setDeferReceipts(false);
        }
        await waitFor(() => [...peerUids].every(uid => engine.store.getCowOrder(uid)?.cancelRequestedAt != null)
          && (many || lostReply || (engine.store.listRecentVaultTxs().some(tx => tx.status === 'reverted') && new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size === 2)));
        if (lostReply) {
          await new Promise(resolve => setTimeout(resolve, 5_500));
          assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 1);
        }
        const txs = engine.store.listRecentVaultTxs().filter(tx => tx.kind === 'invalidate_orders' && tx.status !== 'reverted');
        assert.deepEqual(txs.flatMap(tx => tx.orderUids).sort(), [...peerUids].sort());
        assert.deepEqual(txs.map(tx => tx.orderUids.length).sort((a, b) => a - b), many ? [1, 50] : [1]);
        assert.ok(Date.now() < validTo * 1000);
        assert.ok(world.broadcastVaultCalls.every(tx => tx.fn === 'invalidateOrders' || (wholeVault && tx.fn === 'bumpOrderEpoch')));
        assert.equal(bn.placed.length, 1);
      }
      assert.equal(finished, false, '订单簿仍阻塞前台，所有撤单和回执进展均来自独立唤醒');
    } finally {
      ctrl.abort();
      engine.close();
      release();
      await foreground;
      rmSync(dir, { recursive: true, force: true });
    }
  })));
});
