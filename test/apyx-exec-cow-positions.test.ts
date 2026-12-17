import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { id, Interface } from 'ethers';
import { APYX_CONTRACTS, APYX_REFERENCE } from '../src/apyx/contracts.ts';
import { signVaultCowOrder } from '../src/apyx/cow-eip712.ts';
import { createCowClient, type CowClient } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { settleArchivedHedge } from '../src/apyx/settle-archived-hedge.ts';
import { DEFAULT_APYX_EXEC_CONFIG, type ApyxHedgeRecord } from '../src/apyx/exec-types.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import { DEFAULT_VAULT_GUARD_CONFIG } from '../src/apyx/vault-codec.ts';
import { broadcastSignedTransaction, checkApproveReceipt } from '../src/apyx/wallet.ts';
import { openApyx } from '../src/service/apyx.ts';
import { type AccountBinding } from '../src/contracts.ts';
import { type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { RpcError, type RpcClient } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';
import { makeExecSnapshot as makeSnapshot, makeFakeCow, numericBlockHash, tradeLog } from './helpers/apyx-fixtures.ts';
import {
  TEST_PK,
  TEST_ADDR,
  OTHER_PK,
  OTHER_ADDR,
  TEST_VAULT_DOMAIN_NAME,
  TEST_VAULT_DOMAIN_VERSION,
  BINANCE_BINDING,
  TEST_BINANCE_KEY,
  fakeBlockHash,
  makeFakeRpc,
  historicalCowOrder,
  fillCowReport,
  recordClaimedOrder,
  recordProvenBuy,
  makeFakeBinance,
  heldApxPosition,
  createVmVaultWorld,
} from './helpers/apyx-exec-fixtures.ts';

function seedLegacyBuy(engine: ApyxExecEngine, positionId: string, now: number) {
  const pos = engine.store.getPosition(positionId)!;
  const entry = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw) - 1n);
  fillCowReport(entry, pos.apxQtyRaw);
  engine.store.insertCowOrder({ orderUid: entry.uid, owner: TEST_ADDR, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId,
    binanceAccountKey: pos.binanceAccountKey,
    sellToken: entry.sellToken, buyToken: entry.buyToken, sellAmountRaw: entry.sellAmount, buyAmountRaw: entry.buyAmount,
    executedSellRaw: entry.executedSellAmount, executedBuyRaw: entry.executedBuyAmount, accountedApxRaw: entry.executedBuyAmount,
    limitPriceUsd: pos.entryAvgPriceUsd, anchorCrAtCreate: pos.anchorCrAtEntry, discountPct: 8, validTo: entry.validTo,
    status: 'filled', createdAt: now - 10_000, updatedAt: now - 5_000, cancelRequestedAt: null, error: null });
  return { filledAmounts: new Map([[entry.uid, BigInt(entry.sellAmount)]]), trades: [tradeLog(entry, '0x17d7840', '0x' + 'aa'.repeat(32))] };
}

test('CoW 退出报价期间金库暂停或链头过期时保留持仓，恢复后按当前 epoch 签单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-exit-epoch-'));
  let now = 1_800_000_000_000;
  const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true } });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: '3.9' });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, curveSell: 0.99 }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => world.rpc,
    now: () => now, sleep: async () => {}, log: () => {} });
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
    const pos = { ...heldApxPosition('quote-epoch', now), walletMode: 'vault' as const, tradingAddress: world.vaultAddress, vaultAddress: world.vaultAddress };
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, now);
    await world.mintApxToVault(BigInt(pos.apxQtyRaw));
    cow.client.getQuote = async () => {
      await world.pauseVault();
      await engine.refreshOnchainNow();
      return null;
    };
    await assert.rejects(engine.unwindPosition({ requestId: 'quote-paused', positionId: pos.id }, 's1'), { code: 'wallet_changed' });
    assert.equal(cow.postCalls, 0);
    await world.applyOwnerCall(new Interface(['function unpause()']).encodeFunctionData('unpause'));
    cow.client.getQuote = async () => { now += 121_000; return null; };
    await assert.rejects(engine.unwindPosition({ requestId: 'quote-stale', positionId: pos.id }, 's1'), { code: 'rpc_stale' });
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
    assert.equal(cow.postCalls, 0);
    world.setTimestamp(now / 1000);
    cow.client.getQuote = async () => null;
    await engine.unwindPosition({ requestId: 'quote-current', positionId: pos.id }, 's1');
    const [sell] = engine.store.listTrackingCowOrders('live');
    assert.equal(sell?.vaultEpoch, (await world.getVaultStateView()).orderEpoch.toString());
    assert.equal(cow.postCalls, 1);
    const remote = cow.orders.get(sell.orderUid)!;
    const provisionalUsdc = BigInt(remote.buyAmount) + 2_000_000n;
    assert.ok(engine.store.claimProvisionalSellFill({ orderUid: remote.uid, executedSellRaw: remote.sellAmount,
      executedBuyRaw: provisionalUsdc.toString(), blockNumber: 26_599_998, blockHash: numericBlockHash(123), updatedAt: now }));
    const unwind = await engine.hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal,
      { provisionalSoldApxRaw: BigInt(sell.sellAmountRaw) });
    assert.equal(unwind.ok, true);
    engine.store.markProvisionalHedged(remote.uid, null, now);
    const finalUsdc = BigInt(remote.buyAmount) + 1n;
    await world.settle(remote, finalUsdc.toString());
    fillCowReport(remote, provisionalUsdc.toString()); // 订单簿仍报先前的盈余
    const reductions = bn.placed.length;
    await engine.tick();
    const settled = engine.store.getPosition(pos.id)!;
    assert.equal(settled.apxSoldRaw, remote.sellAmount);
    assert.equal(settled.exitUsdcRaw, finalUsdc.toString());
    assert.equal(settled.status, 'closed');
    assert.equal(engine.store.getCowOrder(remote.uid)?.provisionalBuyRaw, provisionalUsdc.toString());
    assert.equal(bn.placed.length, reductions);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 自动退出在报价返回后重验策略目标、到期条件和资金费率', async t => {
  for (const change of ['target', 'timeout', 'funding'] as const) await t.test(change, async () => {
    const now = 1_800_000_000_000;
    const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-exit-revision-'));
    const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000,
      guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 90_000_000n } });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '99.99', ask: '100.01', shortQty: '3.9' });
    let fundingAnnualized = change === 'funding' ? -0.365 : 0;
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => {
      const snap = makeSnapshot({ now, cappedCr: 0.99, strcOracleUsd: 100, strcMark: 100,
        curveSell: change === 'target' ? 0.98 : change === 'timeout' ? 0.95 : 0.964, curveBuy: 0.999 });
      return { ...snap, strc: { ...snap.strc, fundingAnnualized } };
    }, binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => world.rpc,
    now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
      const pos = { ...heldApxPosition(`quote-${change}`, now - (change === 'timeout' ? 169 : 48) * 3_600_000),
        walletMode: 'vault' as const, tradingAddress: world.vaultAddress, vaultAddress: world.vaultAddress };
      engine.store.insertPosition(pos);
      recordProvenBuy(engine, pos.id, pos.openedAt);
      await world.mintApxToVault(BigInt(pos.apxQtyRaw));
      await engine.start({ requestId: 'start-quote-revision', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
      let sellQuotes = 0;
      cow.client.getQuote = async req => {
        if (req.sellToken.toLowerCase() !== APYX_CONTRACTS.apxUsd.toLowerCase()) return null;
        sellQuotes++;
        if (change === 'funding') fundingAnnualized = 0.365;
        else await engine.saveConfig({ requestId: 'adjust-exit', expectedRevision: 1, config: { ...DEFAULT_APYX_EXEC_CONFIG,
          ...(change === 'target' ? { exitTargetRatio: 1 } : { maxHoldHours: 200 }) } }, 's1');
        return null;
      };
      await engine.tick();
      assert.equal(sellQuotes, 1);
      assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
      assert.equal(engine.store.listTrackingCowOrders('live').some(o => o.side === 'sell_apx'), false);
      assert.equal([...cow.orders.values()].some(o => o.sellToken.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase()), false);
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('CoW 的 apyUSD 买卖孤儿单按原币种和原始数量归入异常仓', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-asset-recovery-'));
  let store = ApyxExecStore.openInDir(dir);
  const now = 1_800_000_000_000;
  const vault = OTHER_ADDR;
  try {
    for (const buy of [true, false]) {
      const sellToken = buy ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apyUsd;
      const buyToken = buy ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.usdc;
      const base = 100n * 10n ** 18n, usdc = 105n * 10n ** 6n;
      const sold = buy ? usdc : base, bought = buy ? base : usdc;
      const signed = signVaultCowOrder({ sellToken, buyToken, receiver: vault, sellAmount: sold, buyAmount: bought, validTo: now / 1000 + 180 },
        { vaultAddress: vault, operatorPrivateKey: TEST_PK, domainName: TEST_VAULT_DOMAIN_NAME, domainVersion: TEST_VAULT_DOMAIN_VERSION,
          orderEpoch: 1n, allowSecondaryBase: true, nowSec: now / 1000 });
      store.insertCowOrder({ orderUid: signed.orderUid, mode: 'live', walletMode: 'vault', vaultAddress: vault,
        owner: vault, operatorAddress: TEST_ADDR, signingScheme: 'eip1271', vaultEpoch: '1', baseAsset: 'apyUSD', entryVaultRate: 1.05,
        side: buy ? 'buy_apx' : 'sell_apx', tierIndex: null, positionId: null, sellToken, buyToken,
        sellAmountRaw: sold.toString(), buyAmountRaw: bought.toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 1.05, anchorCrAtCreate: 0, discountPct: null, validTo: signed.payload.validTo, status: 'unknown',
        createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null });
      const positionId = buy ? 'orphan-buy' : 'orphan-sell';
      assert.equal(store.recordCowFillAttention({ orderUid: signed.orderUid, previousStatus: 'unknown', fill: { sold, bought },
        positionId, hedgeRatio: 0.8, reason: '孤儿成交待核', now }), true);
      const pos = store.getPosition(positionId)!;
      assert.equal(pos.baseAsset, 'apyUSD');
      assert.equal(pos.entryVaultRate, 1.05);
      assert.equal(pos.apxQtyRaw, base.toString());
      assert.equal(pos.apxSoldRaw, buy ? '0' : base.toString());
      assert.equal(pos.entryUsdcRaw, buy ? usdc.toString() : '0');
      assert.equal(pos.exitUsdcRaw, buy ? '0' : usdc.toString());
    }
    store.db.exec("UPDATE apyx_positions SET base_asset = 'apxUSD', entry_vault_rate = NULL");
    store.close();
    store = ApyxExecStore.openInDir(dir);
    for (const pos of store.listActivePositions('live')) {
      assert.equal(pos.baseAsset, 'apyUSD');
      assert.equal(pos.entryVaultRate, 1.05);
      assert.equal(pos.status, 'attention');
    }
    store.db.prepare("UPDATE apyx_positions SET base_asset = 'apxUSD', trading_address = ? WHERE id = 'orphan-buy'").run(TEST_ADDR);
    store.close();
    store = ApyxExecStore.openInDir(dir);
    assert.equal(store.getPosition('orphan-buy')?.baseAsset, 'apxUSD', '原交易主体冲突时旧记录保留待核');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原买单缺最终 Trade 时人工卖出与轮询平空都等待，补证后仅在原账户按累计量补一次', async t => {
  for (const sameAccount of [true, false]) await t.test(sameAccount ? '原 UID' : '更换 UID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-combined-evidence-'));
    const now = 1_800_000_000_000;
    const sold = 25_642n * 10n ** 16n;
    const pos = heldApxPosition('legacy-fill', now);
    const rpc = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[],
      apxBal: BigInt(pos.apxQtyRaw) - sold, apxAllow: BigInt(pos.apxQtyRaw) };
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '3.9' });
    let historyAvailable = false;
    const open = (binding: AccountBinding) => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector, binanceBinding: binding, cowClient: { ...cow.client, async listAccountOrders(...args) {
        if (!historyAvailable) throw new Error('账户历史暂不可达');
        return cow.client.listAccountOrders(...args);
      } },
      createRpcClient: () => makeFakeRpc(rpc), now: () => now, sleep: async () => {}, log: () => {} });
    const binding = sameAccount ? BINANCE_BINDING : { ...BINANCE_BINDING, accountId: '11335577' };
    let engine = open(BINANCE_BINDING);
    try {
      await engine.setupWallet({ privateKey: TEST_PK });
      engine.store.insertPosition(pos);
      const buy = seedLegacyBuy(engine, pos.id, now);
      const [buyUid, buyAmount] = [...buy.filledAmounts][0]!;
      rpc.filledAmounts.set(buyUid, buyAmount);
      // 前一版已记最终头和成交块；缺少核清整段规范日志的新版证明时，发单仍须等待。
      engine.store.db.prepare('UPDATE apyx_cow_orders SET finalized_block_hash = ?, finalized_anchor_hash = ? WHERE order_uid = ?')
        .run(fakeBlockHash(25_000_000), fakeBlockHash(25_000_000), buyUid);
      const original = engine.store.getCowOrder(buyUid)!;
      assert.equal(engine.store.insertCowOrder({ ...original, binanceAccountKey: 'foreign', status: 'open' }), false);
      assert.deepEqual(engine.store.getCowOrder(buyUid), original);
      engine.close();
      engine = open(binding);
      assert.equal(engine.stateView().bootRecovered, false);
      await assert.rejects(engine.unwindPosition({ requestId: 'pending-sell', positionId: pos.id }, 's1'), { code: 'position_fill_pending' });
      assert.equal(cow.postCalls, 0);
      assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');

      const sell = historicalCowOrder(TEST_ADDR, now / 1000 + 180, sold, 250_000_000n, true);
      engine.store.insertCowOrder({ ...engine.store.getCowOrder(buyUid)!, orderUid: sell.uid, side: 'sell_apx', tierIndex: null,
        sellToken: sell.sellToken, buyToken: sell.buyToken, sellAmountRaw: sell.sellAmount, buyAmountRaw: sell.buyAmount,
        validTo: sell.validTo, status: 'open', executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0' });
      fillCowReport(sell);
      cow.orders.set(sell.uid, sell);
      rpc.filledAmounts.set(sell.uid, sold);
      rpc.trades.push(tradeLog(sell, '0x17d7840', fakeBlockHash(25_000_000)));
      await engine.tick();
      assert.equal(engine.stateView().bootRecovered, false);
      assert.equal(engine.store.getCowOrder(sell.uid)?.status, 'filled');
      assert.equal(engine.store.getPosition(pos.id)?.apxSoldRaw, sold.toString());
      assert.equal(engine.store.getPosition(pos.id)?.status, 'unwinding');
      assert.equal(bn.placed.length, 0);

      rpc.trades.push(...buy.trades);
      await engine.tick();
      engine.close();
      engine = open(binding);
      await engine.tick();
      assert.deepEqual(bn.placed.map(o => [o.reduceOnly, o.quantity]), sameAccount ? [[true, '2']] : []);
      assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, sameAccount ? '2' : '0');
      if (sameAccount) {
        historyAvailable = true;
        await engine.tick();
        await engine.unwindPosition({ requestId: 'verified-sell', positionId: pos.id }, 's1');
        assert.equal(cow.postCalls, 1);
        assert.equal(engine.store.listTrackingCowOrders('live')[0]?.binanceAccountKey, TEST_BINANCE_KEY);
      } else {
        assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
        assert.equal(cow.postCalls, 0);
      }
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('普通 tick 在原买入 Trade 核实前保留 hedging，证实原始两侧数量后首次开空一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-combined-first-hedge-'));
  const now = 1_800_000_000_000;
  const pos = heldApxPosition('waiting-to-open', now);
  const rpc = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[] };
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc(rpc), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    engine.store.insertPosition({ ...pos, status: 'hedging', hedgedStrcQty: '0', hedgeAvgPrice: null });
    const buy = seedLegacyBuy(engine, pos.id, now);
    rpc.filledAmounts = buy.filledAmounts;
    engine.close();
    engine = open();
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedging');
    assert.equal(bn.placed.length, 0);
    rpc.trades.push(...buy.trades);
    await engine.tick();
    engine.close();
    engine = open();
    await engine.tick();
    assert.deepEqual(bn.placed.map(o => [o.side, o.quantity]), [['sell', '3.9']]);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Binance 在途异常的 attention 仓仍能补核原买入，齐证后只响应手动减仓', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-combined-attention-'));
  const now = 1_800_000_000_000;
  const pos = heldApxPosition('attention-hedge', now);
  const rpc = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[] };
  let canceled = false;
  const bn = makeFakeBinance({ now: () => now, shortQty: '3.9', queryHook: o => canceled ? {
    clientOrderId: o.clientOrderId, remoteId: '123', symbol: o.symbol, side: o.side, quantity: o.quantity,
    filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: now,
  } : 'read-failed' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc(rpc), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    engine.store.insertPosition(pos);
    const buy = seedLegacyBuy(engine, pos.id, now);
    rpc.filledAmounts = buy.filledAmounts;
    engine.store.insertHedge({ clientOrderId: 'pending-unwind', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY,
      mode: 'live', role: 'unwind', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
      orderType: 'LIMIT_IOC', limitPrice: '101', qty: '3.9', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown',
      remoteId: '123', sentAt: now - 10_000, ackAt: null, error: null });
    engine.close();
    engine = open();
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    const closeShort = (id: string) => engine.unwindPosition({ requestId: id, positionId: pos.id, forceCloseShortOnly: true }, 's1');
    await assert.rejects(closeShort('waiting'), { code: 'position_fill_pending' });
    rpc.trades.push(...buy.trades);
    await engine.tick();
    assert.equal(engine.store.getHedge('pending-unwind')?.status, 'unknown');
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    await assert.rejects(closeShort('waiting-for-binance'), { code: 'position_hedge_pending' });
    assert.equal(bn.placed.length, 0);
    canceled = true;
    await closeShort('manual-reduce');
    assert.equal(engine.store.getHedge('pending-unwind')?.status, 'canceled');
    assert.deepEqual(bn.placed.map(o => [o.reduceOnly, o.quantity]), [[true, '3.9']]);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('按累计已卖量扣除已平与在途未成交部分，并发续平只补缺口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-unwind-reserved-'));
  const now = 1_800_000_000_000;
  const bnState = { now: () => now, shortQty: '3.5' };
  const bn = makeFakeBinance(bnState);
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  try {
    const pos = heldApxPosition('reserved', now);
    const sold = 25_642n * 10n ** 16n;
    engine.store.insertPosition({ ...pos, status: 'unwinding', apxSoldRaw: sold.toString(), exitUsdcRaw: '250000000' });
    recordClaimedOrder(engine, pos.id, now, true, sold, 250_000_000n);
    recordProvenBuy(engine, pos.id, now);
    engine.store.saveHedgeAndAccruePosition({
      clientOrderId: 'prior-unwind', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live',
      role: 'unwind', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
      orderType: 'LIMIT_IOC', limitPrice: '101', qty: '1.1', filledQty: '0.4', avgPrice: '100', feeUsd: 0,
      status: 'unknown', remoteId: 'bn-prior', sentAt: now, ackAt: now, error: null,
    }, now);
    const unwind = () => engine.hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    await Promise.all([unwind(), unwind()]);
    assert.deepEqual(bn.placed.map(o => [o.reduceOnly, o.quantity]), [[true, '0.9']]);
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '1.3');
    assert.equal(engine.store.getHedge('prior-unwind')?.status, 'unknown');
    engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, apxSoldRaw: (sold + 1n).toString() });
    assert.equal((await unwind()).ok, false);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    assert.equal(bn.placed.length, 1);
    // 老步长产生的 0.05 已平也要先扣：3.9 × 263 / 500 − 0.05 = 2.0014，当前步长 0.1。
    engine.store.updateHedge({ ...engine.store.getHedge('prior-unwind')!, status: 'partial' });
    await assert.rejects(
      engine.dismissPosition({ positionId: pos.id, requestId: 'old-blocked', note: '已核清旧仓与委托' }, 's1'),
      { status: 409, code: 'residual_short' },
    );
    await engine.dismissPosition({ positionId: pos.id, requestId: 'old-resolved', note: '已核清旧仓与委托', force: true }, 's1');
    bnState.shortQty = '3.85';
    const prior = heldApxPosition('old-step', now);
    const oldSold = 263n * 10n ** 18n;
    engine.store.insertPosition({ ...prior, status: 'unwinding', apxSoldRaw: oldSold.toString(),
      exitUsdcRaw: '255000000', unwoundStrcQty: '0.05', unwindAvgPrice: '100' });
    recordClaimedOrder(engine, prior.id, now, true, oldSold, 255_000_000n);
    recordProvenBuy(engine, prior.id, now + 1000);
    await engine.hedger.unwindShort(prior.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.deepEqual(bn.placed.map(o => o.quantity), ['0.9', '2']);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 平空同时给 ADL 后的兄弟仓和本仓原单的未成交部分留足空仓', async t => {
  for (const maker of [true, false]) await t.test(maker ? '共享协调器 GTX' : '独立核对 IOC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-adl-working-unwind-'));
    const now = 1_800_000_000_000;
    const state = { now: () => now, shortQty: '12' };
    const bn = makeFakeBinance(state);
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: { ...bn.connector, capabilities: { ...bn.connector.capabilities, postOnly: true } },
      l205Coordinator: maker ? createApyxL205Coordinator() : undefined, binanceBinding: BINANCE_BINDING,
      cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
    try {
      const pos = heldApxPosition('sold', now), other = heldApxPosition('other', now - 1000);
      engine.store.insertPosition({ ...other, targetStrcQty: '5', hedgedStrcQty: '5' });
      engine.store.insertPosition({ ...pos, status: 'unwinding', targetStrcQty: '12', hedgedStrcQty: '12', apxSoldRaw: pos.apxQtyRaw, exitUsdcRaw: '480000000' });
      recordProvenBuy(engine, other.id, now - 1000);
      recordProvenBuy(engine, pos.id, now);
      recordClaimedOrder(engine, pos.id, now, true, BigInt(pos.apxQtyRaw), 480_000_000n);
      engine.store.saveHedgeAndAccruePosition({ clientOrderId: 'resting-partial', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY,
        role: 'unwind', mode: 'live', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
        orderType: 'LIMIT_GTX', limitPrice: '100', qty: '6', filledQty: '2', avgPrice: '100', feeUsd: 0, status: 'unknown',
        remoteId: 'original', sentAt: now, ackAt: now, error: null }, now);
      const result = await engine.hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { preferMaker: maker });
      // 本仓未平 10，兄弟仓 5，远端 12，原单还有 4 可成交。新单最多 12 − 5 − 4 = 3。
      assert.deepEqual(bn.placed.map(o => [o.timeInForce, o.quantity]), [[maker ? 'gtx' : 'ioc', '3']]);
      assert.equal(result.adlDeficit, '3');
      assert.equal(result.ok, false);
      assert.equal(Number(state.shortQty), 9);
      assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '5');
      assert.equal(engine.store.getPosition(other.id)?.unwoundStrcQty, '0');
      assert.equal(engine.store.getHedge('resting-partial')?.status, 'unknown');
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('CoW 在交易所连接器准备发单时新增原单预留，GTX 和 IOC 都会重算可平量', async t => {
  for (const maker of [true, false]) await t.test(maker ? 'GTX 改走安全剩余量' : 'IOC 阻止过量单', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-close-before-send-'));
    const now = 1_800_000_000_000;
    const bn = makeFakeBinance({ now: () => now, shortQty: '10' });
    const pos = heldApxPosition('closing', now);
    let insert = true;
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: { ...bn.connector, capabilities: { ...bn.connector.capabilities, postOnly: true }, async place(binding, req, opts) {
        if (insert) {
          insert = false;
          engine.store.insertHedge({ clientOrderId: 'prior-close', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY,
            role: 'unwind', mode: 'live', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
            orderType: 'LIMIT_GTX', limitPrice: '100', qty: '8', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown',
            remoteId: 'working', sentAt: now, ackAt: now, error: null });
        }
        return bn.connector.place(binding, req, opts);
      } }, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
      now: () => now, sleep: async () => {}, log: () => {} });
    try {
      engine.store.insertPosition({ ...pos, status: 'unwinding', targetStrcQty: '10', hedgedStrcQty: '10', apxSoldRaw: pos.apxQtyRaw, exitUsdcRaw: '480000000' });
      recordProvenBuy(engine, pos.id, now);
      recordClaimedOrder(engine, pos.id, now, true, BigInt(pos.apxQtyRaw), 480_000_000n);
      await engine.hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { preferMaker: maker });
      assert.deepEqual(bn.placed.map(o => [o.timeInForce, o.quantity]), maker ? [['ioc', '2']] : []);
      assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, maker ? '2' : '0');
      assert.equal(engine.store.getHedge('prior-close')?.status, 'unknown');
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('CoW 人工仅平空首笔部分成交即断电，重启保留人工决定并接收原卖单的迟到成交', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-manual-unwind-crash-'));
  const now = 1_800_000_000_000;
  const pos = heldApxPosition('manual-unwind', now);
  const rpc = { apxBal: BigInt(pos.apxQtyRaw), apxAllow: BigInt(pos.apxQtyRaw), filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[] };
  const cow = makeFakeCow();
  const state: Parameters<typeof makeFakeBinance>[0] = { now: () => now, shortQty: pos.hedgedStrcQty };
  const bn = makeFakeBinance(state);
  let cutAfterFill = false;
  const open = (): ApyxExecEngine => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: { ...bn.connector, async quote(...args) {
      if (cutAfterFill && bn.placed.length === 1) {
        cutAfterFill = false;
        engine.close();
        throw new Error('模拟首单落盘后断电');
      }
      return bn.connector.quote(...args);
    } }, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => makeFakeRpc(rpc),
    now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  const close = () => engine.unwindPosition({ requestId: 'manual-only', positionId: pos.id, forceCloseShortOnly: true }, 's1');
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, now);
    await engine.unwindPosition({ requestId: 'place-exit', positionId: pos.id }, 's1');
    const sell = cow.orders.get(engine.store.listTrackingCowOrders('live')[0]!.orderUid)!;
    state.placeHook = o => {
      state.placeHook = undefined;
      state.shortQty = '2.9';
      return { clientOrderId: o.clientOrderId, remoteId: 'first', symbol: o.symbol, side: o.side, quantity: o.quantity,
        filledQuantity: '1', averagePrice: '100', status: 'expired', terminal: true, updatedAt: now };
    };
    cutAfterFill = true;
    await assert.rejects(close());
    engine = open();
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    assert.match(engine.store.getPosition(pos.id)?.attentionReason ?? '', /仅平清 STRC/);
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '1');
    assert.equal(bn.placed.length, 1);
    await close();
    await close();
    assert.deepEqual(bn.placed.map(o => [o.side, o.quantity]), [['buy', '3.9'], ['buy', '2.9']]);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    fillCowReport(sell);
    rpc.filledAmounts.set(sell.uid, BigInt(sell.sellAmount));
    rpc.trades.push(tradeLog(sell, '0x17d7840', fakeBlockHash(25_000_000)));
    await engine.tick();
    assert.equal(engine.store.getCowOrder(sell.uid)?.status, 'filled');
    assert.equal(engine.store.getPosition(pos.id)?.apxSoldRaw, sell.sellAmount);
    assert.equal(engine.store.getPosition(pos.id)?.exitUsdcRaw, sell.buyAmount);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');
    assert.equal(cow.postCalls, 1);
    assert.equal(bn.placed.length, 2);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('CoW 原账户快照曾看到在途单，连续查无和重启后仍按原号等终态', async t => {
  for (const visibleAt of [1, 2]) await t.test(visibleAt === 1 ? '首次账户核验' : '连续查无后的账户核验', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-account-saw-working-'));
    const now = 1_800_000_000_000;
    const pos = heldApxPosition('working', now);
    let reads = 0, armed = false, terminal = false;
    const originalIds: (string | null | undefined)[] = [];
    const bn = makeFakeBinance({ now: () => now, shortQty: pos.hedgedStrcQty });
    const connector: VenueConnector = { ...bn.connector,
      async account(...args) {
        const snap = await bn.connector.account(...args);
        return armed && ++reads === visibleAt
          ? { ...snap, openOrders: [{ symbol: 'STRCUSDT', clientOrderId: 'old-close', remoteId: '784' }] } : snap;
      },
      async query(_binding, o, opts) {
        originalIds.push(opts.remoteId);
        return terminal ? { clientOrderId: o.clientOrderId, remoteId: '784', symbol: o.symbol, side: o.side,
          quantity: o.quantity, status: 'expired', terminal: true, filledQuantity: '0', averagePrice: null, updatedAt: now } : null;
      } };
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
      now: () => now, sleep: async () => {}, log: () => {} });
    let engine = open();
    const close = (requestId: string) => engine.unwindPosition({ requestId, positionId: pos.id, forceCloseShortOnly: true }, 's1');
    try {
      engine.store.insertPosition(pos);
      recordProvenBuy(engine, pos.id, now);
      engine.store.insertHedge({ clientOrderId: 'old-close', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY,
        role: 'unwind', mode: 'live', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
        orderType: 'LIMIT_IOC', limitPrice: '100', qty: '1', filledQty: '0', avgPrice: null, feeUsd: null,
        status: 'inflight', remoteId: null, sentAt: now - 60_000, ackAt: null, error: null });
      armed = true;
      await assert.rejects(close('first-look'), { code: 'position_hedge_pending' });
      assert.equal(engine.store.getHedge('old-close')?.remoteId, '784');
      engine.close();
      engine = open();
      originalIds.length = 0;
      await assert.rejects(close('second-look'), { code: 'position_hedge_pending' });
      assert.ok(originalIds.length > 0 && originalIds.every(id => id === '784'));
      assert.equal(bn.placed.length, 0);
      terminal = true;
      await close('receipt');
      assert.equal(engine.store.getHedge('old-close')?.status, 'canceled');
      assert.deepEqual(bn.placed.map(o => o.quantity), [pos.hedgedStrcQty]);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('CoW 原单终态回报少于已记部分成交时保留原账，补齐证据后只平余量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-terminal-regression-'));
  const now = 1_800_000_000_000;
  const pos = heldApxPosition('partial', now);
  let corrected = false;
  const state: Parameters<typeof makeFakeBinance>[0] = { now: () => now, shortQty: '2.8',
    queryHook: o => ({ clientOrderId: o.clientOrderId, remoteId: '784', symbol: o.symbol, side: o.side,
      quantity: o.quantity, status: 'expired', terminal: true, filledQuantity: corrected ? '1.6' : '0', averagePrice: corrected ? '100' : null, updatedAt: now }) };
  const bn = makeFakeBinance(state);
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
    now: () => now, sleep: async () => {}, log: () => {} });
  const close = (requestId: string) => engine.unwindPosition({ requestId, positionId: pos.id, forceCloseShortOnly: true }, 's1');
  try {
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, now);
    engine.store.saveHedgeAndAccruePosition({ clientOrderId: 'partial-close', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY,
      role: 'unwind', mode: 'live', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
      orderType: 'LIMIT_IOC', limitPrice: '100', qty: '2', filledQty: '1.1', avgPrice: '100', feeUsd: 0, status: 'unknown',
      remoteId: '784', sentAt: now, ackAt: now, error: null }, now);
    await assert.rejects(close('old-response'), { code: 'position_hedge_pending' });
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '1.1');
    assert.equal(engine.store.getHedge('partial-close')?.status, 'unknown');
    assert.equal(bn.placed.length, 0);
    corrected = true;
    state.shortQty = '2.3';
    await close('final-response');
    assert.equal(engine.store.getHedge('partial-close')?.filledQty, '1.6');
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '3.9');
    assert.deepEqual(bn.placed.map(o => o.quantity), ['2.3']);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('升级旧 CoW 执行库只重开自动结仓遗留的实盘 STRC 差额，保留原结算日、损益和人工归档', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-legacy-closed-strc-'));
  const now = 1_800_000_000_000, closedAt = now - 86_400_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
    now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    const historic = { ...heldApxPosition('legacy-residue', closedAt), status: 'closed' as const,
      hedgedStrcQty: '8.000000000000000001', unwoundStrcQty: '8', unwindAvgPrice: '100', realizedPnlUsd: -12, closedAt };
    engine.store.insertPosition(historic);
    engine.store.insertPosition({ ...historic, id: 'exact-flat', hedgedStrcQty: '8.000' });
    engine.store.insertPosition({ ...historic, id: 'observed', mode: 'observe' });
    engine.store.insertPosition({ ...historic, id: 'dismissed', attentionReason: '人工核实归档：已核对交易所流水' });
    engine.store.insertPosition({ ...historic, id: 'no-settlement', realizedPnlUsd: null });
    engine.close();
    engine = open();
    const restored = engine.store.getPosition(historic.id)!;
    assert.equal(restored.status, 'attention');
    assert.match(restored.attentionReason ?? '', /0\.000000000000000001/);
    assert.equal(restored.closedAt, closedAt);
    assert.equal(restored.realizedPnlUsd, -12);
    assert.equal(engine.store.sumTodayRealizedPnl(closedAt, 'live'), -36);
    assert.equal(engine.hedger.readLocalSubLedger(TEST_BINANCE_KEY).ownNetShort, '0.000000000000000001');
    for (const id of ['exact-flat', 'observed', 'dismissed', 'no-settlement']) assert.equal(engine.store.getPosition(id)?.status, 'closed');
    await engine.tick();
    assert.deepEqual(bn.placed, []);
    engine.close();
    engine = open();
    assert.deepEqual(engine.store.getPosition(historic.id), restored);
    await assert.rejects(engine.dismissPosition({ requestId: 'dust-default', positionId: historic.id }, 's1'), { code: 'residual_short' });
    await engine.dismissPosition({ requestId: 'dust-reviewed', positionId: historic.id, force: true, note: '已按原账户核清' }, 's1');
    engine.close();
    engine = open();
    assert.equal(engine.store.getPosition(historic.id)?.status, 'closed');
    assert.equal(engine.store.getPosition(historic.id)?.closedAt, closedAt);
    assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), 0);
    const interrupted = heldApxPosition('old-manual-partial', now);
    engine.store.insertPosition({ ...interrupted, unwoundStrcQty: '1', unwindAvgPrice: '100' });
    recordProvenBuy(engine, interrupted.id, now);
    engine.close();
    engine = open();
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.getPosition(interrupted.id)?.status, 'attention');
    assert.match(engine.store.getPosition(interrupted.id)?.attentionReason ?? '', /旧版人工平空/);
    assert.equal(engine.store.getPosition(interrupted.id)?.unwoundStrcQty, '1');
    assert.deepEqual(bn.placed, []);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('CoW 普通归档等待原卖单的最终证据，迟到收款按原仓认领一次', async t => {
  const scenarios = [['expired', true], ['expired', false], ['open', false], ['canceling', false], ['attention', false]] as const;
  for (const [status, hasReport] of scenarios) await t.test(`${status} ${hasReport ? '有订单簿明细' : '按链上 Trade 独立记账'}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-dismiss-sell-proof-'));
    let now = 1_800_000_000_000;
    const cow = makeFakeCow();
    const rpc = { filledAmounts: new Map<string, bigint>(), trades: [] as ReturnType<typeof tradeLog>[] };
    const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => makeFakeRpc(rpc),
      now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet({ privateKey: TEST_PK });
      const pos = heldApxPosition('awaiting-sell', now);
      engine.store.insertPosition({ ...pos, status: 'attention', attentionReason: '已核对 STRC，等待现货', unwoundStrcQty: pos.hedgedStrcQty, unwindAvgPrice: '100' });
      recordProvenBuy(engine, pos.id, now);
      const sold = 250n * 10n ** 18n, bought = 200_000_000n;
      const sell = historicalCowOrder(TEST_ADDR, now / 1000 - 120, sold, bought, true);
      engine.store.insertCowOrder({ orderUid: sell.uid, owner: TEST_ADDR, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, sellToken: sell.sellToken, buyToken: sell.buyToken, sellAmountRaw: sell.sellAmount, buyAmountRaw: sell.buyAmount,
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.9, anchorCrAtCreate: 0.99, discountPct: null,
        validTo: sell.validTo, status, createdAt: now - 300_000, updatedAt: now, cancelRequestedAt: null, error: null });
      await assert.rejects(engine.dismissPosition({ requestId: 'ordinary', positionId: pos.id }, 's1'), /退出卖单终局收付待核/);
      await assert.rejects(engine.dismissPosition({ requestId: 'no-audit', positionId: pos.id, force: true }, 's1'), { code: 'audit_note_required' });
      assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
      fillCowReport(sell);
      if (hasReport) cow.orders.set(sell.uid, sell);
      rpc.filledAmounts.set(sell.uid, sold);
      if (status === 'attention') {
        await engine.tick();
        assert.equal(engine.store.getCowOrder(sell.uid)?.status, 'attention');
        assert.equal(engine.store.getPosition(pos.id)?.exitUsdcRaw, '0');
        now += 31_000;
      }
      const tradeBlock = 25_000_000 - 12;
      rpc.trades.push(tradeLog(sell, '0x' + tradeBlock.toString(16), fakeBlockHash(tradeBlock)));
      await engine.recoverOnBoot(new AbortController().signal);
      await engine.tick();
      assert.equal(engine.store.getCowOrder(sell.uid)?.status, 'filled', engine.store.getCowOrder(sell.uid)?.error ?? undefined);
      assert.equal(engine.store.getPosition(pos.id)?.apxSoldRaw, String(sold));
      assert.equal(engine.store.getPosition(pos.id)?.exitUsdcRaw, String(bought));
      assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
      assert.equal(engine.store.getPosition(pos.id)?.attentionReason, '已核对 STRC，等待现货');
      assert.equal(engine.store.hasConfirmedSellTotal(engine.store.getPosition(pos.id)!), true);
      assert.deepEqual(bn.placed, []);
      if (status === 'attention') {
        await engine.dismissPosition({ positionId: pos.id, requestId: 'verified-dismiss' }, 's1');
        assert.equal(engine.store.getPosition(pos.id)?.realizedPnlUsd, -25);
        assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), -25);
        return;
      }
      engine.store.db.prepare('UPDATE apyx_cow_orders SET finalized_proof_version = NULL WHERE order_uid = ?').run(sell.uid);
      await engine.dismissPosition({ positionId: pos.id, requestId: 'explicit', force: true, note: '已离线核清原账户流水' }, 's1');
      assert.match(engine.store.getPosition(pos.id)?.attentionReason ?? '', /退出卖单终局收付待核.*已离线核清原账户流水/);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('异常原卖单仅凭覆盖到期的最终零成交解除归档阻断，保留独立风险和已记资金', async t => {
  for (const scenario of ['原仓结清', '独立异常', '残留预平证据', 'EOA 作废', '撤单中证实零成交', '撤单中残留预平证据'] as const) await t.test(scenario, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-attention-zero-sale-'));
    let now = 1_800_000_000_000, finalizedSec = now / 1000;
    const validTo = finalizedSec + 60, pos = heldApxPosition('zero-sale', now);
    const cow = makeFakeCow(), bn = makeFakeBinance({ now: () => now, shortQty: '0' });
    const rpc = { blockTime: () => now / 1000, finalizedTime: () => finalizedSec, filledAmounts: new Map<string, bigint>() };
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector,
      binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => makeFakeRpc(rpc), now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet({ privateKey: TEST_PK });
      const sold = 250n * 10n ** 18n;
      engine.store.insertPosition({ ...pos, unwoundStrcQty: pos.hedgedStrcQty, unwindAvgPrice: pos.hedgeAvgPrice,
        apxSoldRaw: String(sold), exitUsdcRaw: '200000000' });
      recordProvenBuy(engine, pos.id, now);
      recordClaimedOrder(engine, pos.id, now, true, sold, 200_000_000n);
      const disputed = historicalCowOrder(TEST_ADDR, validTo, sold, 210_000_000n, true);
      const tracking = scenario.startsWith('撤单中');
      const residual = scenario.endsWith('残留预平证据');
      engine.store.insertCowOrder({ orderUid: disputed.uid, owner: TEST_ADDR, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, sellToken: disputed.sellToken, buyToken: disputed.buyToken, sellAmountRaw: disputed.sellAmount,
        buyAmountRaw: disputed.buyAmount, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.84, anchorCrAtCreate: 0.99,
        discountPct: null, validTo, status: tracking ? 'canceling' : 'attention', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: '旧订单簿曾报告成交' });
      if (residual) engine.store.db.prepare("UPDATE apyx_cow_orders SET provisional_sell_raw = '1' WHERE order_uid = ?").run(disputed.uid);
      if (scenario === 'EOA 作废') rpc.filledAmounts.set(disputed.uid, (1n << 256n) - 1n);
      fillCowReport(disputed);
      if (!tracking) cow.orders.set(disputed.uid, disputed);
      await engine.unwindPosition({ requestId: 'close', positionId: pos.id, forceCloseShortOnly: true }, 's1');
      if (scenario === '独立异常') engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, attentionReason: '另有链上转账待核' });
      await engine.tick();
      assert.equal(engine.store.getCowOrder(disputed.uid)?.status, tracking ? 'canceling' : 'attention');
      now += 180_000;
      await engine.tick();
      assert.equal(engine.store.getCowOrder(disputed.uid)?.status, tracking ? 'canceling' : 'attention', '本地宽限已过，最终链尚未覆盖有效期');
      assert.equal(engine.store.getPosition(pos.id)?.realizedPnlUsd, null);
      now += 31_000;
      finalizedSec = now / 1000;
      await engine.tick();
      const after = engine.store.getPosition(pos.id)!;
      if (residual || scenario === 'EOA 作废') {
        assert.equal(engine.store.getCowOrder(disputed.uid)?.status, tracking ? 'canceling' : 'attention');
        assert.equal(engine.store.hasUnsettledExitOrder(after), true);
        assert.equal(after.realizedPnlUsd, null);
      } else {
        assert.equal(engine.store.getCowOrder(disputed.uid)?.status, 'expired');
        assert.equal(engine.store.hasUnsettledExitOrder(after), false);
        assert.equal(after.status, scenario === '独立异常' ? 'attention' : 'closed');
        if (scenario === '独立异常') assert.equal(after.attentionReason, '另有链上转账待核');
        assert.equal(after.realizedPnlUsd, -25);
        assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), -25);
      }
      assert.equal(after.apxSoldRaw, String(sold));
      assert.equal(after.exitUsdcRaw, '200000000');
      assert.equal(bn.placed.length, 0);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('CoW 仅平空按已证实售出份额计入损益与日亏，升级仅订正可核实的旧结算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-partial-sale-pnl-'));
  const now = 1_800_000_000_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
    now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    const cases = [
      { id: 'half', qty: 1000n * 10n ** 18n, sold: 500n * 10n ** 18n, proceeds: 500_000_000n, pnl: 0 },
      { id: 'third', qty: 3n * 10n ** 18n, sold: 10n ** 18n, proceeds: 340_000_000n, pnl: 6.67 },
      { id: 'cent-boundary', qty: 10n ** 18n, sold: 500_000_000_000_000_001n, proceeds: 500_005_000n, pnl: 0 },
      { id: 'wrong-proceeds', qty: 1020n * 10n ** 18n, sold: 510n * 10n ** 18n, proceeds: 501_000_000n, pnl: null },
      { id: 'oversold', qty: 100n, sold: 101n, proceeds: 500_000_000n, pnl: null },
    ];
    for (const [i, c] of cases.entries()) {
      const pos = heldApxPosition(c.id, now + i * 1000);
      engine.store.insertPosition({ ...pos, apxQtyRaw: String(c.qty), apxSoldRaw: String(c.sold), entryUsdcRaw: '1000000000',
        exitUsdcRaw: String(c.proceeds), unwoundStrcQty: pos.hedgedStrcQty, unwindAvgPrice: pos.hedgeAvgPrice });
      recordProvenBuy(engine, pos.id, pos.openedAt);
      recordClaimedOrder(engine, pos.id, pos.openedAt, true, c.sold, c.proceeds - (c.id === 'wrong-proceeds' ? 1n : 0n));
      await engine.unwindPosition({ requestId: 'close-' + c.id, positionId: pos.id, forceCloseShortOnly: true }, 's1');
      assert.equal(engine.store.getPosition(c.id)?.realizedPnlUsd, c.pnl);
      assert.equal(engine.store.getPosition(c.id)?.status, c.pnl === null ? 'attention' : 'closed');
    }
    assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), 6.67);
    engine.store.db.prepare("UPDATE apyx_positions SET realized_pnl_usd = -500 WHERE id = 'half'").run();
    engine.store.db.prepare("UPDATE apyx_positions SET realized_pnl_usd = 12.34, closed_at = ? WHERE id = 'third'").run(now - 86_400_000);
    engine.close();
    engine = open();
    assert.equal(engine.store.getPosition('half')?.realizedPnlUsd, 0);
    assert.equal(engine.store.getPosition('half')?.closedAt, now);
    assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), 0);
    assert.equal(engine.store.getPosition('third')?.realizedPnlUsd, 12.34, '保留与已知旧版公式不符的历史账');
    assert.equal(JSON.parse(engine.store.getMeta('partial_sale_pnl:half')!).previousPnlUsd, -500);
    assert.deepEqual(bn.placed, []);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('CoW 网络恢复后同进程按原号限频结清部分成交，已转人工的仓不自动补开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-tick-hedge-recheck-'));
  let now = 1_800_000_000_000, online = false, queries = 0;
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binanceBinding: BINANCE_BINDING,
    binance: { ...bn.connector, async query(_binding, order, opts) {
      assert.equal(opts.remoteId, '834');
      queries++;
      if (!online) throw new Error('查单服务断线');
      return { clientOrderId: order.clientOrderId, remoteId: '834', symbol: order.symbol, side: order.side, quantity: order.quantity,
        status: 'expired', terminal: true, filledQuantity: '2', averagePrice: '100', updatedAt: now };
    } }, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  try {
    const pos = heldApxPosition('opening', now);
    engine.store.insertPosition({ ...pos, status: 'hedging', hedgedStrcQty: '0', hedgeAvgPrice: null });
    recordProvenBuy(engine, pos.id, now);
    engine.store.insertHedge({ clientOrderId: 'pending-open', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', role: 'hedge',
      attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: pos.targetStrcQty, filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown', remoteId: '834', sentAt: now - 60_000, ackAt: now, error: null });
    await engine.tick();
    assert.equal(engine.stateView().bootRecovered, true);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    const bootQueries = queries;
    online = true;
    now += 29_000;
    await engine.tick();
    assert.equal(queries, bootQueries);
    now += 1000;
    await Promise.all([engine.tick(), engine.tick()]);
    now += 60_000;
    await engine.tick();
    assert.equal(queries, bootQueries + 1);
    assert.equal(engine.store.getHedge('pending-open')?.status, 'partial');
    assert.equal(engine.store.getPosition(pos.id)?.hedgedStrcQty, '2');
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    assert.deepEqual(bn.placed, []);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('同账户另一 CoW 仓的原单核清后，原进程按已证实的卖出数量平空一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-other-position-wait-'));
  let now = 1_800_000_000_000, online = false;
  const pos = heldApxPosition('sold', now), peer = heldApxPosition('peer', now - 1000);
  const bn = makeFakeBinance({ now: () => now, shortQty: pos.hedgedStrcQty });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binanceBinding: BINANCE_BINDING,
    binance: { ...bn.connector, async query(_binding, order, opts) {
      assert.equal(opts.remoteId, '499');
      if (!online) throw new Error('暂不能核实原单');
      return { clientOrderId: order.clientOrderId, remoteId: '499', symbol: order.symbol, side: order.side, quantity: order.quantity,
        status: 'expired', terminal: true, filledQuantity: '0', averagePrice: null, updatedAt: now };
    } }, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  try {
    engine.store.insertPosition({ ...peer, status: 'attention', hedgedStrcQty: '0', hedgeAvgPrice: null, attentionReason: '核对原单' });
    recordProvenBuy(engine, peer.id, peer.openedAt);
    engine.store.insertHedge({ clientOrderId: 'other-order', positionId: peer.id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', role: 'hedge',
      attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: '1', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown', remoteId: '499', sentAt: now, ackAt: now, error: null });
    engine.store.insertPosition({ ...pos, status: 'unwinding', apxSoldRaw: pos.apxQtyRaw, exitUsdcRaw: pos.entryUsdcRaw });
    recordProvenBuy(engine, pos.id, now);
    recordClaimedOrder(engine, pos.id, now, true, BigInt(pos.apxQtyRaw), BigInt(pos.entryUsdcRaw));
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.status, 'unwinding');
    assert.equal(bn.placed.length, 0);
    online = true;
    now += 29_000;
    await engine.tick();
    assert.equal(bn.placed.length, 0);
    now += 1000;
    await engine.tick();
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');
    assert.deepEqual(bn.placed.map(o => [o.side, o.quantity]), [['buy', '3.9']]);
    assert.equal(engine.store.getPosition(peer.id)?.status, 'attention');
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('未配置钱包时建立的观察仓在配置钱包后仍可仅平空结算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-observe-close-later-wallet-'));
  const now = 1_800_000_000_000, bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binanceBinding: BINANCE_BINDING,
    binance: bn.connector, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  try {
    const pos = heldApxPosition('old-observe', now);
    engine.store.insertPosition({ ...pos, mode: 'observe', tradingAddress: '0x' + '0'.repeat(40), binanceAccountKey: null,
      unwoundStrcQty: pos.hedgedStrcQty, unwindAvgPrice: pos.hedgeAvgPrice });
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.unwindPosition({ requestId: 'simulate', positionId: pos.id, forceCloseShortOnly: true }, 's1');
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');
    assert.equal(engine.store.getPosition(pos.id)?.realizedPnlUsd, 0);
    assert.equal(bn.placed.length, 0);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('人工仅平空原单跨断线后记入末次成交和日亏，独立异常继续留在原仓', async t => {
  for (const path of ['同进程', '旧版受理凭据', '独立异常'] as const) await t.test(path, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-manual-close-ledger-'));
    let now = 1_800_000_000_000, online = false;
    const pos = heldApxPosition('short-only', now);
    const state: Parameters<typeof makeFakeBinance>[0] = { now: () => now, shortQty: pos.hedgedStrcQty,
      placeHook(order) {
        state.shortQty = '2.9';
        return { clientOrderId: order.clientOrderId, remoteId: '638', symbol: order.symbol, side: order.side, quantity: order.quantity,
          status: 'partially-filled', filledQuantity: '1', averagePrice: '100', terminal: false, updatedAt: now };
      } };
    const bn = makeFakeBinance(state);
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binanceBinding: BINANCE_BINDING,
      binance: { ...bn.connector, async query(_binding, order, opts) {
        assert.equal(opts.remoteId, '638');
        if (!online) throw new Error('查询连接断开');
        state.shortQty = '0';
        return { clientOrderId: order.clientOrderId, remoteId: '638', symbol: order.symbol, side: order.side, quantity: order.quantity,
          status: 'filled', terminal: true, filledQuantity: order.quantity, averagePrice: '101', updatedAt: now };
      } }, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
    let engine = open();
    try {
      await engine.tick();
      engine.store.insertPosition({ ...pos, apxSoldRaw: (250n * 10n ** 18n).toString(), exitUsdcRaw: '200000000' });
      recordProvenBuy(engine, pos.id, now);
      recordClaimedOrder(engine, pos.id, now, true, 250n * 10n ** 18n, 200_000_000n);
      await engine.unwindPosition({ requestId: 'only', positionId: pos.id, forceCloseShortOnly: true }, 's1');
      const pending = engine.store.getPosition(pos.id)!;
      assert.match(pending.attentionReason ?? '', /有界核查未达终态/);
      assert.equal(pending.unwoundStrcQty, '1');
      assert.equal(pending.realizedPnlUsd, null);
      if (path === '旧版受理凭据') {
        engine.store.setMeta('manual_short_close:' + pos.id, null);
        engine.store.setMeta('manual_close_pending_reason:' + pos.id, null);
        engine.close();
        engine = open();
      } else if (path === '独立异常') {
        engine.store.updatePosition({ ...pending, attentionReason: '另有钱包流水待核实' });
        now += 30_000;
        await engine.tick();
        assert.equal(engine.store.getPosition(pos.id)?.attentionReason, '另有钱包流水待核实');
      }
      online = true;
      now += 30_000;
      await engine.tick();
      const done = engine.store.getPosition(pos.id)!;
      assert.equal(done.unwoundStrcQty, '3.9');
      assert.equal(done.unwindAvgPrice, '101');
      const pnl = Math.round((-25 - 3.9 - done.hedgeFeeUsd) * 100) / 100;
      assert.equal(done.realizedPnlUsd, pnl);
      assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), pnl);
      assert.equal(done.status, path === '独立异常' ? 'attention' : 'closed');
      if (path === '独立异常') assert.equal(done.attentionReason, '另有钱包流水待核实');
      now += 86_400_000;
      await engine.tick();
      assert.equal(engine.store.getPosition(pos.id)?.closedAt, done.closedAt);
      assert.equal(engine.store.sumTodayRealizedPnl(now, 'live'), 0);
      assert.equal(bn.placed.length, 1);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('CoW 最后一次查无和写入未创建之间收到同账户原号或部分成交，保留新证据', async t => {
  for (const fill of [false, true]) await t.test(fill ? '部分成交' : '账户活动单', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-uncreated-cas-'));
    const now = 1_800_000_000_000;
    const bn = makeFakeBinance({ now: () => now, shortQty: '0', queryHook: () => null });
    const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => makeFakeRpc({}),
      now: () => now, sleep: async () => {}, log: () => {} });
    const peer = ApyxExecStore.openInDir(dir);
    try {
      const pos = heldApxPosition('opening', now);
      engine.store.insertPosition({ ...pos, status: 'hedging', hedgedStrcQty: '0', hedgeAvgPrice: null });
      recordProvenBuy(engine, pos.id, now);
      engine.store.insertHedge({ clientOrderId: 'no-ack', positionId: pos.id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', role: 'hedge',
        attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
        qty: pos.targetStrcQty, filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown', remoteId: null, sentAt: now - 60_000, ackAt: null, error: null });
      const reject = engine.store.rejectUncreatedHedge.bind(engine.store);
      const lastWrite = t.mock.method(engine.store, 'rejectUncreatedHedge', (rec: ApyxHedgeRecord) => {
        if (fill) peer.saveHedgeAndAccruePosition({ ...peer.getHedge('no-ack')!, filledQty: '1', avgPrice: '100' }, now);
        else peer.rememberHedgeRemoteId('no-ack', TEST_BINANCE_KEY, '951');
        return reject(rec);
      });
      const recovered = await engine.hedger.recoverUnsettledHedges(new AbortController().signal);
      assert.equal(lastWrite.mock.callCount(), 1);
      assert.equal(recovered.settled, 0);
      assert.equal(engine.store.getHedge('no-ack')?.status, 'unknown');
      assert.equal(engine.store.getHedge('no-ack')?.remoteId, fill ? null : '951');
      assert.equal(engine.store.getPosition(pos.id)?.hedgedStrcQty, fill ? '1' : '0');
      assert.deepEqual(bn.placed, []);
    } finally { peer.close(); engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

test('部分卖出已按比例平足，冷启动在规则与盘口均不可用时仍保持原仓', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-unwind-zero-'));
  const now = 1_800_000_000_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '2' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    const pos = heldApxPosition('already-unwound', now);
    const sold = 250n * 10n ** 18n;
    engine.store.insertPosition({ ...pos, status: 'unwinding', apxSoldRaw: sold.toString(), exitUsdcRaw: '240000000',
      targetStrcQty: '4', hedgedStrcQty: '4', unwoundStrcQty: '2', unwindAvgPrice: '100' });
    recordClaimedOrder(engine, pos.id, now, false, BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw));
    recordClaimedOrder(engine, pos.id, now, true, sold, 240_000_000n);
    engine.close();
    const unavailable = async () => { throw new Error('Binance 暂不可用'); };
    const rules = t.mock.method(bn.connector, 'instrument', unavailable);
    const book = t.mock.method(bn.connector, 'quote', unavailable);
    engine = open();
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'unwinding');
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '2');
    assert.equal(rules.mock.callCount(), 0);
    assert.equal(book.mock.callCount(), 0);
    assert.equal(bn.placed.length, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('冷重启时 Binance 换户、换模式、实返 UID 不符或原账缺证，均保留在途单', async t => {
  const newUid = '11335577';
  const cases = [
    { name: '换 UID', binding: { ...BINANCE_BINDING, accountId: newUid } },
    { name: '换模式', binding: { ...BINANCE_BINDING, accountMode: 'portfolio-margin' } },
    { name: '配置相同但密钥属于另一 UID', binding: BINANCE_BINDING, returnedUid: newUid },
    { name: '连续查无后验仓返回另一 UID', binding: BINANCE_BINDING, changedAtVerification: true },
    { name: '旧委托无绑定', binding: BINANCE_BINDING, missingHedgeKey: true },
    { name: '升级前的 v2 库', binding: BINANCE_BINDING, legacy: true },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-binance-binding-'));
    const now = 1_800_000_000_000;
    let queries = 0;
    let accountReads = 0;
    const bn = makeFakeBinance({ now: () => now, queryHook: () => { queries++; return null; } });
    const connector: VenueConnector = { ...bn.connector, async account(...args) {
      accountReads++;
      const accountId = scenario.changedAtVerification && queries >= 2 ? newUid : scenario.returnedUid ?? args[0].accountId;
      return { ...await bn.connector.account(...args), accountId };
    } };
    const cow = makeFakeCow();
    const open = (binding: AccountBinding) => new ApyxExecEngine({ dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: cow.client, createRpcClient: () => makeFakeRpc({}),
      binance: connector, binanceBinding: binding, now: () => now, sleep: async () => {}, log: () => {} });
    let engine = open(BINANCE_BINDING);
    try {
      await engine.setupWallet({ privateKey: TEST_PK });
      const pos = heldApxPosition('orig', now);
      engine.store.insertPosition({ ...pos, status: 'hedging', hedgedStrcQty: '0', hedgeAvgPrice: null });
      engine.store.insertHedge({ clientOrderId: 'orig-id', positionId: pos.id,
        binanceAccountKey: scenario.missingHedgeKey ? null : TEST_BINANCE_KEY,
        mode: 'live', role: 'hedge', attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '100', qty: '3.9', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown',
        remoteId: null, sentAt: now - 60_000, ackAt: null, error: null });
      if (scenario.legacy) {
        engine.store.db.exec('ALTER TABLE apyx_positions DROP COLUMN binance_account_key');
        engine.store.db.exec('ALTER TABLE apyx_hedges DROP COLUMN binance_account_key');
        engine.store.db.exec('ALTER TABLE apyx_cow_orders DROP COLUMN binance_account_key');
      }
      engine.close();
      engine = open(scenario.binding);
      await engine.recoverOnBoot(new AbortController().signal);
      assert.equal(engine.store.getHedge('orig-id')?.status, 'unknown');
      assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
      await assert.rejects(engine.start({ requestId: 'new-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: scenario.binding.accountId }, 's1'), /待人工核对/);
      assert.equal(accountReads, scenario.changedAtVerification ? 2 : scenario.returnedUid ? 1 : 0);
      assert.equal(queries, scenario.changedAtVerification ? 2 : 0);
      assert.equal(bn.placed.length, 0);
      assert.equal(cow.postCalls, 0);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('停机期间 A 仓被平清，原 Binance UID 只余 B 仓时，恢复不得占用 B 仓平空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-strc-adl-'));
  const now = 1_800_000_000_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '2' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    const a = heldApxPosition('sold-A', now);
    const b = heldApxPosition('held-B', now - 1000);
    const sold = 25_642n * 10n ** 16n;
    engine.store.insertPosition({ ...a, status: 'unwinding', apxSoldRaw: sold.toString(), exitUsdcRaw: '250000000' });
    engine.store.insertPosition({ ...b, targetStrcQty: '2', hedgedStrcQty: '2' });
    recordProvenBuy(engine, b.id, now - 1000);
    recordClaimedOrder(engine, a.id, now, false, BigInt(a.entryUsdcRaw), BigInt(a.apxQtyRaw));
    recordClaimedOrder(engine, a.id, now, true, sold, 250_000_000n);
    engine.close();
    engine = open();
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.getPosition(a.id)?.status, 'attention');
    assert.match(engine.store.getPosition(a.id)?.attentionReason ?? '', /空仓（2）与本模块账本（5.9）不一致/);
    assert.equal(engine.store.getPosition(a.id)?.unwoundStrcQty, '0');
    assert.equal(engine.store.getPosition(b.id)?.unwoundStrcQty, '0');
    assert.equal(bn.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('手动平空在取盘口时遇到外部多头，运行中的 tick 不签 CoW 买单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-strc-quote-race-'));
  let now = 1_800_000_000_000;
  const state = { now: () => now, shortQty: '0', longQty: '0' };
  const bn = makeFakeBinance(state);
  const cow = makeFakeCow();
  let pause = false;
  let notifyRead!: () => void, release!: () => void;
  const readStarted = new Promise<void>(resolve => { notifyRead = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, curveSell: 0.95 }),
    binance: { ...bn.connector, async quote(...args) {
      if (pause) { pause = false; notifyRead(); await proceed; }
      return bn.connector.quote(...args);
    } }, binanceBinding: BINANCE_BINDING, cowClient: cow.client, createRpcClient: () => makeFakeRpc({}),
    now: () => now, sleep: async () => {}, log: () => {} });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({ requestId: 'race-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    const initialOrders = engine.store.listTrackingCowOrders('live');
    assert.equal(initialOrders.length, 3);
    engine.store.insertPosition(heldApxPosition('closing', now));
    recordProvenBuy(engine, 'closing', now);
    state.shortQty = '3.9';
    pause = true;
    const close = engine.unwindPosition({ requestId: 'race-close', positionId: 'closing', forceCloseShortOnly: true }, 's1');
    await readStarted;
    state.longQty = '1';
    now += 60_000;
    await engine.tick();
    assert.equal(cow.postCalls, initialOrders.length);
    assert.ok(initialOrders.every(o => engine.store.getCowOrder(o.orderUid)?.status === 'canceling'));
    release();
    await close;
    assert.equal(bn.placed.length, 0);
    assert.match(engine.store.getPosition('closing')?.attentionReason ?? '', /多头/);
  } finally {
    release();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function checkLossDuringCowSubmit(lowerLimit: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-strc-risk-race-'));
  const now = 1_800_000_000_000;
  const state = { now: () => now, shortQty: '0', bid: '100', ask: '100.1' };
  const bn = makeFakeBinance(state);
  const cow = makeFakeCow();
  let notifyPost!: () => void, release!: () => void;
  const posted = new Promise<void>(resolve => { notifyPost = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, curveSell: 0.95 }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: { ...cow.client, async postOrder(...args) {
      const result = await cow.client.postOrder(...args);
      if (cow.postCalls === 1) { notifyPost(); await proceed; }
      return result;
    } }, createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.saveConfig({ requestId: 'loss-config', expectedRevision: 1, config: { ...DEFAULT_APYX_EXEC_CONFIG, maxDailyLossUsd: lowerLimit ? 100 : 50 } }, 's1');
    await engine.start({ requestId: 'loss-start', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    if (lowerLimit) {
      engine.store.insertPosition({ ...heldApxPosition('loss', now), status: 'closed', closedAt: now, realizedPnlUsd: -80 });
    } else {
      engine.store.insertPosition({ ...heldApxPosition('loss', now), hedgeAvgPrice: '80' });
      recordProvenBuy(engine, 'loss', now);
      state.shortQty = '3.9';
    }
    const tick = engine.tick();
    await posted;
    if (lowerLimit) {
      await engine.saveConfig({ requestId: 'lower-loss', expectedRevision: 2, config: { ...DEFAULT_APYX_EXEC_CONFIG, maxDailyLossUsd: 50 } }, 's1');
    } else {
      await engine.unwindPosition({ requestId: 'loss-close', positionId: 'loss', forceCloseShortOnly: true }, 's1');
    }
    assert.ok(engine.store.getPosition('loss')!.realizedPnlUsd! < -50);
    release();
    await tick;
    assert.equal(cow.postCalls, 1);
    await engine.tick();
    assert.match(engine.stateView().haltReason ?? '', /当日已实现亏损/);
  } finally {
    release();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('首档 CoW 受理期间手动平空跨过日亏限额，后续档位不签发', () => checkLossDuringCowSubmit(false));
test('首档 CoW 受理期间保存更低的日亏限额，后续档位按新设置停机', () => checkLossDuringCowSubmit(true));

test('人工归档保留旧在途单及占用，凭原账户终态回执逐单结案后重启释放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-strc-archive-'));
  const now = Date.now() - 10_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    binance: bn.connector, binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}), now: () => now, sleep: async () => {}, log: () => {} });
  let engine = open();
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    const pos = heldApxPosition('reviewed', now);
    engine.store.insertPosition({ ...pos, status: 'attention', hedgedStrcQty: '2', hedgeAvgPrice: '105', hedgeFeeUsd: 0.099, binanceAccountKey: null });
    engine.store.insertHedge({ clientOrderId: 'apx-reviewed', positionId: pos.id, binanceAccountKey: null,
      mode: 'live', role: 'hedge', attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false,
      orderType: 'LIMIT_IOC', limitPrice: '100', qty: '3.9', filledQty: '2', avgPrice: '110', feeUsd: 0.099, status: 'unknown',
      remoteId: '873462', sentAt: now - 10_000, ackAt: null, error: null });
    engine.store.insertHedge({ ...engine.store.getHedge('apx-reviewed')!, clientOrderId: 'apx-sent', filledQty: '0',
      avgPrice: null, feeUsd: null, remoteId: null });
    engine.store.insertHedge({ ...engine.store.getHedge('apx-sent')!, clientOrderId: 'apx-market', role: 'unwind',
      side: 'buy', reduceOnly: true, orderType: 'MARKET', limitPrice: null });
    const order = { clientOrderId: 'apx-reviewed', orderId: '873462', symbol: 'STRCUSDT', side: 'SELL', positionSide: 'SHORT',
      type: 'LIMIT', timeInForce: 'IOC', price: '100', origQty: '3.9', executedQty: '3', avgPrice: '110', cumQuote: '330',
      status: 'CANCELED', time: now - 10_000, updateTime: now };
    const payload = (data: { clientOrderId: string; [field: string]: unknown }, previous = data.clientOrderId === 'apx-reviewed'
      ? { executedQty: '2', cumQuote: '220' } : null) => Buffer.from(JSON.stringify({
      uid: BINANCE_BINDING.accountId, environment: 'mainnet', accountMode: 'standard', order: data,
      ...(previous ? { previousFill: previous } : {}),
    }));
    assert.throws(() => settleArchivedHedge(engine.store, payload(order)), /已人工核实归档/);
    await assert.rejects(
      engine.dismissPosition({ requestId: 'archive-blocked', positionId: pos.id, note: '已凭双腿账户流水核清现场' }, 's1'),
      { status: 409, code: 'residual_short' },
    );
    await assert.rejects(
      engine.dismissPosition({ requestId: 'archive-no-note', positionId: pos.id, force: true }, 's1'),
      { status: 400, code: 'audit_note_required' },
    );
    await engine.dismissPosition({ requestId: 'archive', positionId: pos.id, note: '已凭双腿账户流水核清现场', force: true }, 's1');
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);
    await assert.rejects(engine.start({ requestId: 'still-blocked', mode: 'live', expectedRevision: 1, confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1'), /在途 STRC/);
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...order, status: 'NEW' })));
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...order, orderId: '555' })));
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...order, time: now - 900_000 })));
    assert.throws(() => settleArchivedHedge(engine.store, payload(order, null)));
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...order, cumQuote: '315', avgPrice: '105' })));
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...order, executedQty: '2', cumQuote: '202', avgPrice: '101' })));
    const beforeAck = { ...order, clientOrderId: 'apx-sent', orderId: '873478', executedQty: '0', avgPrice: '0', cumQuote: '0' };
    for (const mismatch of [{ type: 'MARKET' }, { timeInForce: 'GTC' }, { price: '101' }, { executedQty: '1', avgPrice: '90', cumQuote: '90' },
      { avgPrice: '100' }, { cumQuote: '2' }, { updateTime: now * 1000 }]) {
      assert.throws(() => settleArchivedHedge(engine.store, payload({ ...beforeAck, ...mismatch })));
    }
    assert.equal(engine.store.getHedge('apx-reviewed')?.status, 'unknown');
    engine.close();
    const receiptFile = join(dir, 'original-order.json');
    writeFileSync(receiptFile, payload(order));
    execFileSync(process.execPath, [fileURLToPath(new URL('../src/apyx/settle-archived-hedge.ts', import.meta.url)),
      join(dir, 'apyx-exec.sqlite'), receiptFile], { stdio: 'pipe' });
    engine = open();
    settleArchivedHedge(engine.store, payload(order));
    assert.equal(engine.store.getPosition(pos.id)?.hedgedStrcQty, '3');
    assert.equal(engine.store.getPosition(pos.id)?.hedgeAvgPrice, '110');
    assert.equal(engine.store.getPosition(pos.id)?.hedgeFeeUsd, 0.1485);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');
    assert.equal(engine.store.getHedge('apx-reviewed')?.status, 'partial');
    assert.equal(engine.store.getHedge('apx-reviewed')?.binanceAccountKey, TEST_BINANCE_KEY);
    assert.equal(JSON.parse(engine.store.getMeta('archived_strc_receipt:apx-reviewed')!).hedge.status, 'unknown');
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);
    engine.store.saveHedgeAndAccruePosition({ ...engine.store.getHedge('apx-sent')!, filledQty: '1', avgPrice: '100' }, now);
    assert.throws(() => settleArchivedHedge(engine.store, payload({ ...beforeAck, executedQty: '2', cumQuote: '200.5', avgPrice: '100.25' },
      { executedQty: '1', cumQuote: '99.5' })));
    settleArchivedHedge(engine.store, payload({ ...beforeAck, executedQty: '3', cumQuote: '301', avgPrice: '100.33333333' },
      { executedQty: '1', cumQuote: '100' }));
    assert.equal(engine.store.getPosition(pos.id)?.hedgeAvgPrice, '105.166666666666666667');
    settleArchivedHedge(engine.store, payload({ ...order, clientOrderId: 'apx-market', orderId: '873490', side: 'BUY', type: 'MARKET',
      timeInForce: 'GTC', price: '0', executedQty: '1', avgPrice: '99', cumQuote: '99' }));
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '1');
    engine.store.saveHedgeAndAccruePosition({ ...engine.store.getHedge('apx-market')!, clientOrderId: 'apx-buy-ioc', status: 'unknown',
      remoteId: '873491', orderType: 'LIMIT_IOC', limitPrice: '100', qty: '2', filledQty: '1', avgPrice: '100' }, now);
    const buy = { ...order, clientOrderId: 'apx-buy-ioc', orderId: '873491', side: 'BUY', origQty: '2', executedQty: '2',
      avgPrice: '99.75', cumQuote: '199.5', status: 'FILLED' };
    assert.throws(() => settleArchivedHedge(engine.store, payload(buy, { executedQty: '1', cumQuote: '100.5' })));
    settleArchivedHedge(engine.store, payload(buy, { executedQty: '1', cumQuote: '100' }));
    assert.equal(engine.store.getPosition(pos.id)?.unwoundStrcQty, '3');
    engine.close();
    engine = open();
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.busySymbols().has('STRCUSDT'), false);
    await engine.start({ requestId: 'after-settlement', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    assert.equal(bn.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧仓位从唯一原买单恢复 owner，异 EOA、缺证或多笔候选均不能卖币', async t => {
  for (const scenario of ['原钱包', '新钱包', '无买单', '两笔买单', '买单无对冲绑定']) await t.test(scenario, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-legacy-owner-'));
    const now = 1_800_000_000_000;
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, shortQty: '3.9' });
    const open = () => new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      cowClient: cow.client, createRpcClient: () => makeFakeRpc({ apxBal: 500n * 10n ** 18n, apxAllow: 500n * 10n ** 18n }),
      binance: bn.connector, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {}, log: () => {} });
    let engine = open();
    try {
      await engine.setupWallet({ privateKey: scenario === '新钱包' ? OTHER_PK : TEST_PK });
      const pos = heldApxPosition('legacy-owner', now);
      engine.store.insertPosition({ ...pos, tradingAddress: null, binanceAccountKey: null });
      if (scenario !== '无买单') recordClaimedOrder(engine, pos.id, now, false,
        BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw), scenario === '买单无对冲绑定' ? null : TEST_BINANCE_KEY);
      if (scenario === '两笔买单') recordClaimedOrder(engine, pos.id, now + 1000, false, BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw));
      engine.close();
      engine = open();
      const exit = () => engine.unwindPosition({ requestId: 'legacy-exit', positionId: pos.id }, 's1');
      if (scenario === '原钱包') {
        await exit();
        assert.equal(engine.store.listTrackingCowOrders('live')[0]?.owner, TEST_ADDR);
        assert.equal(cow.postCalls, 1);
      } else {
        await assert.rejects(exit, /持仓所属交易钱包|唯一原买单|原 Binance 账户/);
        assert.equal(cow.postCalls, 0);
      }
      const saved = engine.store.getPosition(pos.id)!;
      const unique = scenario !== '两笔买单' && scenario !== '无买单';
      assert.equal(saved.tradingAddress, unique ? TEST_ADDR : null);
      assert.equal(saved.binanceAccountKey, unique && scenario !== '买单无对冲绑定' ? TEST_BINANCE_KEY : null);
      if (!unique || scenario === '买单无对冲绑定') assert.equal(saved.status, 'attention');
      assert.equal(bn.placed.length, 0);
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('风控熔断（STRC 急跌只改价不冷却、CR 单轮骤降）、Binance 未知单 L039/L091 核验与 L205 隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-risk-'));
  const alerts: string[] = [];
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '0',
    openOrders: [] as string[],
    placeHook: undefined as ((o: OrderRequest, n: number) => OrderReport | 'uncertain' | 'rejected') | undefined,
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);
  let localL205 = new Map<string, string>();

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    readLocalL205: () => localL205,
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async ms => { now += ms; },
    onAlert: (_kind, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({
      requestId: 'r-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    const anchorBefore = engine.stateView().anchor.anchorCr!;
    const uidsBefore = engine.stateView().activeOrders.map(o => o.orderUid).sort();

    // 1a) STRC 先涨到 110：锚封顶在官方 CR，不改价
    now += 15_000;
    bnState.bid = '109.95';
    bnState.ask = '110.05';
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 110 });
    await engine.tick();
    assert.equal(fakeCow.canceledBatches.length, 0);

    // 1b) 1 分钟内从 110 跌到 103（约 6.4%，超过保留的 strcDrop1mPct=6）：仍高于 CR 时刻基准，锚不动，买单原样保留
    now += 15_000;
    bnState.bid = '102.95';
    bnState.ask = '103.05';
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 103 });
    await engine.tick();
    const afterDrop = engine.stateView();
    assert.ok((afterDrop.anchor.strcDrop1mPct ?? 0) >= DEFAULT_APYX_EXEC_CONFIG.strcDrop1mPct, '1 分钟跌幅仍照常展示');
    assert.equal(afterDrop.status, 'running');
    assert.equal(afterDrop.cooldownUntil, null);
    assert.equal(afterDrop.cooldownReason, null);
    assert.equal(afterDrop.blockReason, null, '急跌不再拦截买单');
    assert.equal(afterDrop.anchor.anchorCr, anchorBefore);
    assert.equal(fakeCow.canceledBatches.length, 0, '急跌但锚未下移时不撤单');
    assert.deepEqual(afterDrop.activeOrders.filter(o => o.status === 'open').map(o => o.orderUid).sort(), uidsBefore);

    // 1c) 继续跌到 93.8（跌破 CR 时刻基准）：定价锚下移超过改价阈值，旧买单照常撤下
    now += 15_000;
    bnState.bid = '93.75';
    bnState.ask = '93.85';
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 93.8 });
    await engine.tick();
    const afterBreak = engine.stateView();
    assert.ok(afterBreak.anchor.anchorCr! < anchorBefore * (1 - DEFAULT_APYX_EXEC_CONFIG.repriceThresholdBps / 10_000), '锚须随 STRC 下移超过改价阈值');
    assert.equal(fakeCow.canceledBatches.length, 1, '锚下移超过改价阈值仍须撤单重挂');
    assert.equal(afterBreak.cooldownUntil, null);
    assert.equal(afterBreak.blockReason, null);
    assert.ok(alerts.every(a => !a.includes('急跌熔断')), '不再发出急跌熔断撤单告警');

    // 2) L205 出现本地锁定 -> 拒绝挂新单
    now += 15_000;
    bnState.bid = '93.80';
    bnState.ask = '93.90';
    localL205 = new Map([['STRCUSDT', '原生跨所规则占用 STRCUSDT']]);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 93.85 });
    await engine.tick();
    assert.match(engine.stateView().blockReason ?? '', /L205/);
    localL205 = new Map();

    // 3) 链上 CR 单轮骤降 11.1%（>= 新默认 10.0%）-> 立刻 halted
    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.88, cappedCrRoundId: '11', strcMark: 93.85 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
    assert.match(engine.stateView().haltReason ?? '', /Capped CR 单轮骤降/);

    // 4) 未知对冲单在交易所账户发现实际空仓不符时，绝不判未创建，立即转 attention + halted（L039/L091）
    bnState.placeHook = () => { bnState.shortQty = '4.5'; return 'uncertain'; };
    bnState.queryHook = () => null;
    const posId = '00000000-0000-4000-8000-000000000123';
    engine.store.insertPosition({
      tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
      id: posId,
      mode: 'live',
      status: 'hedging',
      apxQtyRaw: (500n * 10n ** 18n).toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: (450_000_000n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '4.5',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: now,
      closedAt: null,
      updatedAt: now,
      attentionReason: null,
    });
    recordProvenBuy(engine, posId, now);
    const hRes = await engine.hedger.hedgePosition(posId, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(hRes.ok, false);
    assert.match(hRes.attentionReason ?? '', /不一致/);
    assert.equal(engine.store.getPosition(posId)?.status, 'attention');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 契约、只读令牌 403 边界、编号交易回执幂等与 4xx rejected 持久化（L204）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-http-'));
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'apyx-ro', scopes: ['public'] });
  const snap = makeSnapshot({});
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    sleep: async () => {},
    log: () => {},
  });

  let flashNetworkCalls = 0;
  const mockFlashLoop = {
    stateView: () => ({
      status: 'running' as const,
      mode: 'live' as const,
      sessionId: 'fl-sess-1',
      revision: 3,
      haltReason: null,
      lastError: null,
      lastBlockNumber: 21_000_000,
      lastTickAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      config: {
        enabled: true, marketKey: 'apyusd-usdc' as const, minDiscountPct: 2, maxDiscountPct: 20,
        targetExitCrRatioPct: 98, equityPerTradeUsdc: 500, maxTotalDebtUsdc: 5000,
        targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 60, emergencyDeLoopLtvPct: 80,
        submitMode: 'bundle' as const, enableBinanceHedge: true, hedgeRatio: 0.8, mevShareEnabled: false,
        rpcUrls: ['https://secret-fl-rpc.internal/key-abc'],
        builderEndpoints: ['https://secret-builder.internal/relay-xyz'],
      },
      watcher: { state: 'ws_connected' as const, wsConfigured: true, wsConnected: true, fallbackPolling: false, lastBlockNumber: 21_000_000, lastBlockAt: 1_700_000_000_000, lastSource: 'ws' as const, reconnectAttempts: 0, lastError: null },
      wallet: {
        configured: true, vaultAddress: TEST_ADDR, operatorAddress: OTHER_ADDR, expectedOwner: TEST_ADDR,
        marketId: `0x${'ab'.repeat(32)}`, rpcHost: 'fl-private.rpc.internal', wsRpcHost: 'ws-private.rpc.internal',
        flashbotsIdentityAddress: OTHER_ADDR,
        onchain: {
          chainId: 1, blockNumber: 21_000_000, blockTimestamp: 1_700_000_000, baseFeePerGasWei: '1000000000',
          operatorAddress: OTHER_ADDR, operatorNonce: 4, operatorEthWei: '100000000000000000',
          vaultAddress: TEST_ADDR, expectedCodeHash: `0x${'cd'.repeat(32)}`, codeHashActual: `0x${'cd'.repeat(32)}`,
          codeVerified: true, codeHashMismatch: false, codeMissing: false, stateReadUnauthorized: false,
          marketMatches: true, operatorMatches: true, ownerSeparationOk: true, paraswapAllowed: true, pendleAllowed: true,
          adapterAddress: TEST_ADDR, vaultEthWei: '0', apxBalance: '0', vaultRate18: '1000000000000000000',
          cappedCr1e8: '100000000', cappedCrUpdatedAtMs: 1_700_000_000_000,
          vaultState: { owner: TEST_ADDR, pendingOwner: OTHER_ADDR, operator: OTHER_ADDR, paused: false, morpho: TEST_ADDR, marketId: `0x${'ab'.repeat(32)}`, loanToken: TEST_ADDR, collateralToken: OTHER_ADDR, loanDecimals: 6, collateralDecimals: 18, lltv: '860000000000000000', remainingEquityBudget: '5000' },
          positionState: null, checkedAt: 1_700_000_000_000, error: null,
        },
        pendingFinalityTxCount: 0, lastError: null,
      },
      binance: { configured: true, account: 'bn-fl-secret-999', symbol: 'STRCUSDT', externalConflict: null },
      morpho: null, anchor: null, stats: {}, blockers: [], activePositions: [],
      recentTxs: [{ txHash: `0x${'ef'.repeat(32)}`, kind: 'open' as const, status: 'confirmed' as const, blockNumber: 21_000_000, error: null, createdAt: 1, updatedAt: 1 }],
      unlocks: [],
    }),
    historyView: () => { flashNetworkCalls += 1; return { items: [], next: null }; },
  };

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-exec-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: () => snap,
      history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
      flashLoop: mockFlashLoop as never,
    })]),
    tradeRequests: { apyx: apyxTradeRequests(engine) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.drain();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // public 只读令牌访问 /api/apyx 允许，访问 /api/apyx/exec/state 与 /api/apyx/flash-loop/state 拒绝 403 token_scope，访问 history 拒绝 403 read_only
  assert.equal((await fetch(`${base}/api/apyx`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  for (const scopedPath of ['/api/apyx/exec/state', '/api/apyx/flash-loop/state']) {
    const res = await fetch(`${base}${scopedPath}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403, scopedPath);
    assert.equal((await res.json() as { code: string }).code, 'token_scope', scopedPath);
  }
  for (const deniedHist of ['/api/apyx/exec/history', '/api/apyx/flash-loop/history']) {
    const res = await fetch(`${base}${deniedHist}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403, deniedHist);
    assert.equal((await res.json() as { code: string }).code, 'read_only', deniedHist);
  }

  // portfolio 只读令牌可读取 /api/apyx/exec/state 与 /api/apyx/flash-loop/state 脱敏摘要（无裸 42 位地址、无自定义 RPC/builder、0 外网请求），history 仍 403
  const portTok = readTokens.generate({ name: 'apyx-port', scopes: ['portfolio'] }).token;
  const roPortExec = await fetch(`${base}/api/apyx/exec/state`, { headers: { authorization: `Bearer ${portTok}` } });
  assert.equal(roPortExec.status, 200);
  const roPortText = await roPortExec.text();
  assert.doesNotMatch(roPortText, /0x[0-9a-fA-F]{40}/, '只读摘要不得包含裸以太坊地址');

  const roPortFl = await fetch(`${base}/api/apyx/flash-loop/state`, { headers: { authorization: `Bearer ${portTok}` } });
  assert.equal(roPortFl.status, 200);
  const roFlText = await roPortFl.text();
  assert.doesNotMatch(roFlText, /0x[0-9a-fA-F]{40}/, 'flash-loop 只读摘要不得包含裸地址或哈希');
  for (const secret of ['secret-fl-rpc.internal', 'secret-builder.internal', 'fl-private.rpc.internal', 'ws-private.rpc.internal', 'bn-fl-secret-999', 'expectedCodeHash', 'codeHashActual', 'adapterAddress']) {
    assert.equal(roFlText.includes(secret), false, `flash-loop 只读摘要不得泄露 ${secret}`);
  }
  assert.equal(flashNetworkCalls, 0);
  assert.equal((await fetch(`${base}/api/apyx/flash-loop/history`, { headers: { authorization: `Bearer ${portTok}` } })).status, 403);

  // 登录会话
  const loginRes = await fetch(`${base}/login?token=apyx-exec-login`, { redirect: 'manual' });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

  // 1) 通过 v1 编号写别名启动观察模式并查询统一回执
  const reqId = '11111111-1111-4111-8111-111111111111';
  const startRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: reqId, mode: 'observe', expectedRevision: 1 }),
  });
  assert.equal(startRes.status, 200);
  const statusRes = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=start&requestId=${reqId}`, { headers: { cookie } });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json() as { state: string };
  assert.equal(statusJson.state, 'accepted');

  // 2) 同 requestId 换不同参数 -> 409 request_reused
  const reuseRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: reqId, mode: 'live', expectedRevision: 1 }),
  });
  assert.equal(reuseRes.status, 409);

  // 3) 4xx 业务拒绝（非法折价 < 8%）须持久化为 rejected 回执，防前端 DomainTradeRecovery 永久挂起
  const badId = '22222222-2222-4222-8222-222222222222';
  const badRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/config`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      requestId: badId,
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, tiers: [{ discountPct: 5, amountUsdc: 500, enabled: true }] },
    }),
  });
  assert.equal(badRes.status, 400);
  const badStatus = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=config&requestId=${badId}`, { headers: { cookie } });
  const badJson = await badStatus.json() as { state: string; code?: string };
  assert.equal(badJson.state, 'rejected');
  assert.equal(badJson.code, 'invalid_request');

  // 4) approve 前置 400 校验入库 rejected；只读令牌拒绝 /api/apyx/refresh、/api/apyx/exec/* 与 /api/trade-requests/v1/*
  const badApproveId = '33333333-3333-4333-8333-333333333333';
  const badApprove = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/wallet/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: badApproveId, token: 'USDC', amount: '', confirmWallet: TEST_ADDR }),
  });
  assert.equal(badApprove.status, 400);
  const badApproveSt = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=approve&requestId=${badApproveId}`, { headers: { cookie } });
  assert.equal((await badApproveSt.json() as { state: string }).state, 'rejected');

  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/exec/nonexistent`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=start&requestId=${reqId}`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
});

test('R3 故障路径 A：冷启动断点恢复（inflight 对冲、hedging 续对冲、unwinding 续平空、远端孤儿单）与 CoW 不可达 fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-boot-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '5.9', // 已成交的开空 3.9，加另一仓尚待平的 2
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);

  // 先初始化库与热钱包，再写入模拟崩溃残留记录
  const prep = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  await prep.setupWallet({ privateKey: TEST_PK });

  // 1) 断点持仓 1：处于 hedging 且关联一笔已发往 Binance 的 inflight 对冲单（实际已成交 4.0）
  const pHedge = '00000000-0000-4000-8000-000000000201';
  prep.store.insertPosition({
    tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    id: pHedge, mode: 'live', status: 'hedging',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
    entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
    hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 5_000, closedAt: null, updatedAt: now - 5_000, attentionReason: null,
  });
  prep.store.insertHedge({
    binanceAccountKey: TEST_BINANCE_KEY,
    clientOrderId: 'apx-h1-boot000001', positionId: pHedge, mode: 'live', role: 'hedge', attempt: 1,
    symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
    limitPrice: '99.75', qty: '3.9', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight',
    remoteId: 'bn-boot-1', sentAt: now - 4_000, ackAt: null, error: null,
  });

  // 2) 断点持仓 2：处于 unwinding，apxUSD 已全部卖出但平空中断残留净空单 2.0
  const entryEvidence = seedLegacyBuy(prep, pHedge, now);
  prep.store.db.prepare('UPDATE apyx_cow_orders SET finalized_anchor_hash = ?, finalized_block_hash = ? WHERE position_id = ?')
    .run(fakeBlockHash(25_000_000), fakeBlockHash(25_000_000), pHedge);
  assert.equal(prep.store.positionFillState(prep.store.getPosition(pHedge)!), 'pending', '旧锚不能直接解锁活动仓位的续对冲');
  const pUnwind = '00000000-0000-4000-8000-000000000202';
  prep.store.insertPosition({
    tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    id: pUnwind, mode: 'live', status: 'unwinding',
    apxQtyRaw: (250n * 10n ** 18n).toString(), apxSoldRaw: (250n * 10n ** 18n).toString(),
    entryUsdcRaw: '225000000', exitUsdcRaw: '245000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.98,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '2.0',
    hedgedStrcQty: '2.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
    hedgeFeeUsd: 0.09, realizedPnlUsd: null, openedAt: now - 20_000, closedAt: null, updatedAt: now - 2_000, attentionReason: null,
  });

  // 3) 远端孤儿 CoW open 买单
  recordClaimedOrder(prep, pUnwind, now - 2_000, true, 250n * 10n ** 18n, 245_000_000n);
  recordProvenBuy(prep, pUnwind, now);
  const orphan = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 180, 500_000_000n, 550n * 10n ** 18n);
  const orphanUid = orphan.uid;
  fakeCow.orders.set(orphan.uid, orphan);
  await prep.drain();

  // 重启加载
  bnState.queryHook = order => order.clientOrderId === 'apx-h1-boot000001' ? {
    clientOrderId: order.clientOrderId, remoteId: 'bn-boot-1', symbol: 'STRCUSDT', side: 'sell',
    quantity: '3.9', filledQuantity: '3.9', averagePrice: '100.00', status: 'filled', terminal: true, updatedAt: now,
  } : null;

  let listOrdersFails = true;
  const cowWrapper: CowClient = {
    ...fakeCow.client,
    async listAccountOrders(owner, opts, signal) {
      if (listOrdersFails) throw new Error('cow down');
      return fakeCow.client.listAccountOrders(owner, opts, signal);
    },
  };

  const restarted = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapper,
    createRpcClient: () => makeFakeRpc(entryEvidence),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    // 有热钱包但 CoW API 不可达时必须 fail-closed 拒绝 bootRecovered 与实盘启动
    await restarted.recoverOnBoot(new AbortController().signal);
    assert.equal(restarted.stateView().bootRecovered, false);
    await assert.rejects(() => restarted.start({
      requestId: 'boot-fail-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /冷启动核对尚未完成/);

    // CoW 恢复后重新 boot：核清 inflight 对冲并推进 pHedge -> hedged，续平 pUnwind -> closed，撤销孤儿单
    listOrdersFails = false;
    await restarted.recoverOnBoot(new AbortController().signal);
    assert.equal(restarted.stateView().bootRecovered, true);
    assert.equal(restarted.store.getPosition(pHedge)?.status, 'hedged');
    assert.equal(restarted.store.getPosition(pHedge)?.hedgedStrcQty, '3.9');
    assert.equal(restarted.store.getPosition(pUnwind)?.status, 'closed');
    assert.equal(restarted.store.getPosition(pUnwind)?.unwoundStrcQty, '2');
    assert.ok(fakeCow.canceledBatches.some(b => b.includes(orphanUid)));
  } finally {
    await restarted.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 B：Binance 非终态回执不双发、-1021 二次 beforeSend 幂等、裸仓低于 minQty 转 attention、5 轮减险残仓不误关', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-hedge-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now });
  let queryCalls = 0;
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '0',
    placeHook: undefined as ((o: OrderRequest, n: number) => OrderReport | 'uncertain' | 'rejected') | undefined,
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);
  // 包装 place：模拟 -1021 时钟同步触发两次 beforeSend
  const origPlace = fakeBn.connector.place;
  fakeBn.connector.place = async (binding, order, options) => {
    options.beforeSend(); // 第一次（如 -1021 前）
    now += 100;
    return origPlace(binding, order, options); // 内部会再调一次 beforeSend
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    now: () => now,
    sleep: async ms => { now += ms; },
    log: () => {},
  });
  try {
    // 1) 首回执已有部分成交；查单数量随后两次增加，委托、仓位和通知均取同一笔累计均价。
    const p1 = '00000000-0000-4000-8000-000000000301';
    engine.store.insertPosition({
      tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
      id: p1, mode: 'live', status: 'hedging',
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    bnState.placeHook = order => ({
      clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
      quantity: order.quantity, filledQuantity: '1.5', averagePrice: '100.00', status: 'partially-filled', terminal: false, updatedAt: now,
    });
    bnState.queryHook = order => {
      queryCalls++;
      if (queryCalls === 1) {
        return {
          clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
          quantity: order.quantity, filledQuantity: '2', averagePrice: '105.00', status: 'partially-filled', terminal: false, updatedAt: now,
        };
      }
      return {
        clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
        quantity: order.quantity, filledQuantity: order.quantity, averagePrice: '110.00', status: 'filled', terminal: true, updatedAt: now,
      };
    };
    recordProvenBuy(engine, p1, now);
    const r1 = await engine.hedger.hedgePosition(p1, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(r1.ok, true);
    assert.equal(r1.filledQty, '3.9');
    assert.equal(r1.avgPrice, '110');
    assert.equal(fakeBn.placed.length, 1, '非终态回执严禁重复发新单造成双倍空仓');
    assert.equal(engine.store.getPosition(p1)?.hedgedStrcQty, '3.9');
    assert.equal(engine.store.getPosition(p1)?.hedgeAvgPrice, '110');

    // 2) 折算量低于 minQty（0.1）且仓位完全未对冲（hedgedStrcQty=0）-> 严禁判 ok:true，须转 attention
    const pTiny = '00000000-0000-4000-8000-000000000302';
    engine.store.insertPosition({
      tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
      id: pTiny, mode: 'live', status: 'hedging',
      apxQtyRaw: (5n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '4500000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, pTiny, now);
    const rTiny = await engine.hedger.hedgePosition(pTiny, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(rTiny.ok, false);
    assert.equal(engine.store.getPosition(pTiny)?.status, 'attention');

    // 3) unwindShort 5 轮通道：剩余 0.1 STRC（>= minQty 但 < $15）仍须转 attention，且 forceCloseShortOnly 不落 rejected
    const pUnwind = '00000000-0000-4000-8000-000000000303';
    engine.store.insertPosition({
      tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
      id: pUnwind, mode: 'live', status: 'hedged',
      apxQtyRaw: (50n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '45000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0.2',
      hedgedStrcQty: '0.2', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    let unwindCalls = 0;
    recordProvenBuy(engine, pUnwind, now);
    bnState.shortQty = '4.1'; // 前一仓 3.9，加本仓 0.2
    bnState.placeHook = order => {
      unwindCalls++;
      // 首轮只成 0.1，余下 4 轮均被拒（剩余 0.1 >= minQty 且约 $10 < $15）
      if (unwindCalls === 1) {
        bnState.shortQty = '4.0';
        return {
          clientOrderId: order.clientOrderId, remoteId: 'bn-u1', symbol: 'STRCUSDT', side: 'buy',
          quantity: order.quantity, filledQuantity: '0.1', averagePrice: '100.10', status: 'canceled', terminal: true, updatedAt: now,
        };
      }
      return 'rejected';
    };
    const unwindView = await engine.unwindPosition({
      requestId: 'force-short-partial-1', positionId: pUnwind, forceCloseShortOnly: true,
    }, 's1');
    assert.equal(unwindCalls, 5, '减险平空必须具备独立 5 轮通道');
    assert.equal(unwindView.activePositions.find(p => p.id === pUnwind)?.status, 'attention');
    // L204：已发往交易所的平空指令不得落盘 rejected
    assert.equal(engine.command('force-short-partial-1', 's1')?.state, 'accepted');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 C：CoW 撤单失败重撤、60s 链上到期宽限、晚成交建 attention 阻断重启、缺成交量解析拦截', async () => {
  // 1) CoW API 返回缺 executedBuyAmount 时 parseRemoteOrder 必须拒绝静默回退 '0'
  const badCow = createCowClient({
    fetchImpl: async () => new Response(JSON.stringify({
      uid: '0x' + '11'.repeat(32) + TEST_ADDR.slice(2) + '6b49d200',
      owner: TEST_ADDR, receiver: TEST_ADDR,
      sellToken: APYX_CONTRACTS.usdc, buyToken: APYX_CONTRACTS.apxUsd,
      sellAmount: '500000000', buyAmount: (550n * 10n ** 18n).toString(),
      validTo: 1_800_000_180, kind: 'sell', status: 'fulfilled',
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(() => badCow.getOrder('0x' + '11'.repeat(32) + TEST_ADDR.slice(2) + '6b49d200'), /结构异常/);

  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-cow-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  let failCancelOnce = true;
  const origCancel = fakeCow.client.cancelOrders;
  fakeCow.client.cancelOrders = async (payload, signal) => {
    if (failCancelOnce) {
      failCancelOnce = false;
      throw new Error('cow cancel 503');
    }
    return origCancel(payload, signal);
  };
  const filledMap = new Map<string, bigint>();
  const archiveUnavailable = new Set<string>();
  const bnState = { now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow.client,
    createRpcClient: () => {
      const rpc = makeFakeRpc({ filledAmounts: filledMap, blockTime: () => Math.floor(now / 1000) });
      return { ...rpc, async request(method, params) {
        if (method === 'eth_call' && typeof params[1] === 'object'
            && [...archiveUnavailable].some(uid => (params[0] as { data: string }).data.includes(uid.slice(2)))) {
          throw new Error('历史区块暂不可读');
        }
        return rpc.request(method, params);
      } };
    },
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({
      requestId: 'c-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 触发 pause -> 首次 cancelOrders 503 失败 -> 订单停在 canceling 且 cancelRequestedAt=null
    const sid = engine.stateView().sessionId!;
    await engine.pause({ requestId: 'c-pause-1', expectedSessionId: sid }, 's1');
    assert.equal(engine.stateView().activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt === null), true);

    // 下一拍发现远端仍 open -> 自动重发撤单成功并补记 cancelRequestedAt
    now += 5_000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.ok(fakeCow.canceledBatches.length >= 1, '撤单失败后下一拍必须重发 CoW 撤单');
    assert.equal(engine.stateView().activeOrders.every(o => o.cancelRequestedAt !== null), true);

    // 模拟 0 号订单到期但 API 报 expired/0，链上 GPv2Settlement.filledAmount > 0（晚成交！）
    const ord0 = engine.stateView().activeOrders[0]!;
    const [, ord1, ord2] = engine.stateView().activeOrders;
    const remote0 = fakeCow.orders.get(ord0.orderUid)!;
    remote0.status = 'expired';
    remote0.executedSellAmount = '0';
    remote0.executedBuyAmount = '0';
    filledMap.set(ord0.orderUid, BigInt(ord0.sellAmountRaw));

    // 刚过 validTo + 10s：尚在 60s 链上宽限期内，不得判 expired
    now = (ord0.validTo + 10) * 1000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.notEqual(engine.store.getCowOrder(ord0.orderUid)?.status, 'expired');

    now = (ord0.validTo + 60) * 1000;
    snap = makeSnapshot({ now });
    for (const order of [ord0, ord1, ord2]) archiveUnavailable.add(order.orderUid);
    await engine.tick();
    assert.match(engine.store.getCowOrder(ord0.orderUid)?.error ?? '', /历史区块暂不可读/);
    assert.equal(engine.store.listActivePositions('live').length, 0);
    assert.equal(engine.store.listTrackingCowOrders('live').length, 3);

    // RPC 恢复后分别核清已成交与零成交，仍缺历史状态的订单保持可重试。
    archiveUnavailable.delete(ord0.orderUid);
    archiveUnavailable.delete(ord1.orderUid);
    now = (ord0.validTo + 65) * 1000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
    const attPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(attPos, '链上晚成交必须生成 attention 持仓阻断误重启');
    assert.equal(engine.store.getCowOrder(ord1.orderUid)?.status, 'expired');
    now = (ord2.validTo + 120) * 1000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.ok(engine.store.listTrackingCowOrders().some(o => o.orderUid === ord2.orderUid));
    archiveUnavailable.clear();
    await engine.tick();
    assert.equal(engine.store.getCowOrder(ord2.orderUid)?.status, 'expired');
    assert.equal(engine.store.getCowOrder(ord2.orderUid)?.accountedApxRaw, '0');
    assert.equal(fakeBn.placed.length, 0);
    await assert.rejects(() => engine.start({
      requestId: 'c-restart-blocked', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /待人工核对/);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Apyx 授权与 Vault 广播保留原哈希，已用 nonce 与可见原交易不能误记替换', async () => {
  const rpc = makeFakeRpc({ nonce: 4, txInMempool: true });
  const signed = { raw: '0x00', hash: '0x' + '11'.repeat(32) };
  rpc.request = async () => '0x' + '22'.repeat(32);
  const badEcho = await broadcastSignedTransaction(rpc, signed);
  assert.equal(badEcho.outcome, 'unknown');
  assert.equal(badEcho.hash, signed.hash);
  assert.match(badEcho.reason, /回显.*不符/);
  rpc.request = async () => { throw new RpcError(-32000, 'nonce too low', null); };
  const nonceLow = await broadcastSignedTransaction(rpc, signed);
  assert.equal(nonceLow.outcome, 'unknown');
  assert.equal(nonceLow.hash, signed.hash);
  assert.match(nonceLow.reason, /nonce too low/);
  rpc.request = async () => signed.hash;
  const sentRes = await broadcastSignedTransaction(rpc, signed);
  assert.equal(sentRes.outcome, 'sent');
  assert.equal(sentRes.hash, signed.hash);
  assert.equal(sentRes.txHash, signed.hash);
  assert.equal((await checkApproveReceipt(rpc, TEST_ADDR, signed.hash, 3)).state, 'pending');
  assert.equal((await checkApproveReceipt(makeFakeRpc({ nonce: 4, txInMempool: false }), TEST_ADDR, signed.hash, 3)).state, 'pending');
  assert.equal((await checkApproveReceipt(makeFakeRpc({ nonce: 4, receiptStatus: '0x1' }), TEST_ADDR, signed.hash, 3)).state, 'confirmed');
});

test('R3 故障路径 D/E/F/G：停机禁盲卖、L205 空仓归零检测、stateView 盘口时效、急停并发、service drain 先撤单后关库、建库失败 fail-closed 与回执防短重组', async () => {
  // 1) checkApproveReceipt 校验非主网 chainId 与 finalized nonce 防短重组误判 replaced
  await assert.rejects(
    () => checkApproveReceipt(makeFakeRpc({ chainId: 8453n }), TEST_ADDR, '0x' + 'cc'.repeat(32), 3),
    /并非以太坊主网/,
  );
  const reorgRpc: RpcClient = {
    async request(method, params) { return makeFakeRpc({ nonce: 4 }).request(method, params); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
        if (c.method === 'eth_getBlockByNumber') return { ok: true as const, result: { number: '0x10', hash: '0x' + 'aa'.repeat(32), timestamp: '0x20' } };
        if (c.method === 'eth_getTransactionReceipt') return { ok: true as const, result: null };
        if (c.method === 'eth_getTransactionCount' && c.params[1] === 'latest') return { ok: true as const, result: '0x4' };
        if (c.method === 'eth_getTransactionCount') return { ok: true as const, result: '0x3' };
        return { ok: true as const, result: null };
      });
    },
  };
  const rPending = await checkApproveReceipt(reorgRpc, TEST_ADDR, '0x' + 'cc'.repeat(32), 3);
  assert.equal(rPending.state, 'pending', 'latest nonce 超前但 finalized 未确认时不得误判 replaced');

  // 2) openApyx 建库失败时 busy()/busySymbols() 必须 fail-closed 阻断 STRCUSDT 与 oil 开关
  const badDir = mkdtempSync(join(tmpdir(), 'apyx-r3-baddb-'));
  writeFileSync(join(badDir, 'apyx-exec.sqlite'), 'not a valid sqlite file');
  const degraded = openApyx(badDir, { enableExec: true }, { log: () => {} });
  assert.ok(degraded.busy().length > 0, 'apyx-exec.sqlite 损坏时 busy() 必须 fail-closed');
  assert.equal(degraded.busySymbols().has('STRCUSDT'), true, 'apyx-exec.sqlite 损坏时 busySymbols() 必须包含 STRCUSDT');
  await degraded.drain();
  rmSync(badDir, { recursive: true, force: true });

  // 3) 停机禁盲卖、L205 外部平空归零检出、stateView 盘口过期隐藏、resetWallet 持仓保护、并发 request_reused、tick 并发急停、service loop -> shutdown -> drain 先撤单后关库
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-drain-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);

  const mockFeedRpc = {
    async fetchOnchainSnapshot() {
      return {
        endpointLabel: 'mock-eth',
        blockNumber: 25_000_000,
        blockTimestamp: now,
        apxTotalSupply: 70_000_000,
        apyTotalSupply: 40_000_000,
        apyTotalAssetsInApx: 58_000_000,
        apyVaultRate: 1.45,
        stakedSharePct: 82,
        cappedCr: 0.99,
        cappedCrRoundId: '100',
        cappedCrUpdatedAt: now - 30_000,
        strcOracleUsd: 100,
        strcOracleUpdatedAt: now - 30_000,
        flashLoanCaps: { apyUsd: 1_000_000, apxUsd: 1_000_000, usdc: 1_000_000 },
        curves: { apxUsdc: snap.curves.apxUsdc, apyApx: snap.curves.apyApx },
        morphoCoreMarkets: new Map(),
      };
    },
    async fetchOracleRoundsBatch() { return []; },
  };
  const mockMorpho = { async fetchMarkets() { return { ok: true, markets: [], error: null }; } };
  const mockStrc = { async fetchComparison() { return { ok: true, comparison: snap.strc, error: null }; } };

  const svc = openApyx(dir, {
    enableExec: true,
    enableBackfill: false,
    rpc: mockFeedRpc as never,
    morpho: mockMorpho as never,
    strc: mockStrc as never,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    now: () => now,
    execOverrides: {
      cowClient: fakeCow.client,
      createRpcClient: () => makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }),
      sleep: async () => {},
    },
  }, { log: () => {} });
  const engine = svc.exec!;
  try {
    await engine.setupWallet({ privateKey: TEST_PK });

    // 插入一笔已超时持仓，在 stopped 状态下 tick() 绝不能盲目挂退出卖单
    const pOld = '00000000-0000-4000-8000-000000000401';
    engine.store.insertPosition({
      tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
      id: pOld, mode: 'live', status: 'hedged',
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 100 * 3_600_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, pOld, now);
    await engine.tick();
    assert.equal(fakeCow.postCalls, 0, 'stopped 状态且 feed 未就绪绝不自动发退出卖单');

    // 有活跃实盘持仓时禁止移除热钱包
    await assert.rejects(() => engine.resetWallet({ confirm: TEST_ADDR }), /未平仓实盘持仓/);

    // L205 检出 Binance 外部平空归零（本地 4 vs 远端 [] -> 0）
    await assert.rejects(() => engine.start({
      requestId: 'l205-zero-check', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /空仓（0）(?:与本模块账本|低于 Apyx 合并账本)（4/);

    // 刷新一次监控快照使 RPC 就绪，同步远端空仓后启动实盘挂单
    await svc.views.refresh();
    bnState.shortQty = '4.0';
    // 并发同 requestId 不同参数 / 跨 subject 必须立即 409 request_reused
    const startP1 = engine.start({
      requestId: 'drain-live-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await assert.rejects(() => engine.start({
      requestId: 'drain-live-start', mode: 'observe', expectedRevision: 1,
    }, 's1'), /requestId/);
    await assert.rejects(() => engine.start({
      requestId: 'drain-live-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's2'), /requestId/);
    await startP1;
    assert.equal(engine.command('drain-live-start', 's2'), null, 'command() 必须按 subject 隔离');

    // 移走 pOld 释放满预算并验证 tick() 中途触发 emergencyCancel 不再发出后续档位买单
    engine.store.updatePosition({ ...engine.store.getPosition(pOld)!, status: 'closed', closedAt: now });
    bnState.shortQty = '0';
    let releaseFirstPost!: () => void;
    let pausedFirst = false;
    const origPost = fakeCow.client.postOrder;
    fakeCow.client.postOrder = async (payload, expectedUid, sig) => {
      if (!pausedFirst) {
        pausedFirst = true;
        await new Promise<void>(resolve => { releaseFirstPost = resolve; });
      }
      return origPost(payload, expectedUid, sig);
    };
    const tickP = engine.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    const emgP = engine.emergencyCancel({ requestId: 'emg-race-1' }, 's1');
    releaseFirstPost();
    await Promise.all([tickP, emgP]);
    assert.equal(fakeCow.postCalls, 1, 'emergencyCancel 触发后 tick() 严禁继续发出后续档位买单');
    assert.equal(engine.stateView().status, 'halted');
    assert.ok(fakeCow.canceledBatches.length >= 1, 'emergencyCancel 须等在途首单落定并撤销');
    fakeCow.client.postOrder = origPost;

    // 到期并经最终链核清后恢复实盘挂满 3 档买单。
    now = (engine.stateView().activeOrders[0]!.validTo + 61) * 1000;
    await svc.views.refresh();
    await engine.start({
      requestId: 'drain-live-start-2', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.filter(o => o.status === 'open').length, 3);

    // 超过 maxStrcStaleSec 后 stateView() 隐藏过期 Binance 盘口
    now += 30_000;
    assert.equal(engine.stateView().binance.book, null);
    assert.equal(engine.stateView().anchor.strcRefPrice, null);

    // 模拟真实服务停机顺序：loop 退出 -> onStopped 调用 svc.drain() -> 必须仍能读库并撤清全部活动 CoW 买单
    let stopped = false;
    const loopPromise = svc.loop({ stopped: () => stopped, pause: async () => {} });
    stopped = true;
    svc.shutdown();
    await loopPromise;
    const beforeCancels = fakeCow.canceledBatches.length;
    await svc.drain();
    assert.ok(fakeCow.canceledBatches.length > beforeCancels, 'loop 退出后 drain() 必须在关库前撤清活动 CoW 买单');
  } finally {
    await svc.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 H：CoW 连续 3 次挂单失败触发熔断不死锁、CoW 不可达仍抢救已落盘裸仓、unwinding 99.8%+平空归零跨重启结清', async () => {
  // 1) CoW 连续 3 次 postOrder 异常触发 triggerHalt：必须有界返回不自等待死锁，且随后 emergencyCancel/drain 均正常完成
  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-r3-deadlock-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow1 = makeFakeCow();
  fakeCow1.forceFailCount = 3;
  const bn1 = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const eng1 = new ApyxExecEngine({
    dataDir: dir1,
    getMonitorSnapshot: () => snap,
    binance: bn1.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow1.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => alerts.push(text),
    log: () => {},
  });
  try {
    await eng1.setupWallet({ privateKey: TEST_PK });
    await eng1.start({
      requestId: 'dl-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    // 若存在 submitWork -> 撤单自等待死锁，此处会永久挂起；且 CoW 连续 3 次 5xx 仅冻结新买单，绝不 halt 阻塞退出卖单与残余平空
    await eng1.tick();
    assert.equal(eng1.stateView().status, 'running');
    assert.equal(eng1.stateView().haltReason, null);
    assert.match(eng1.stateView().blockReason ?? '', /CoW 挂单连续异常 3 次/);
    assert.ok(alerts.some(t => t.includes('买单暂冻结') && t.includes('CoW 挂单连续异常')));
    assert.ok(fakeCow1.canceledBatches.length >= 1, '连续失败冻结买单后须尝试撤销已落盘的 unknown 买单');
    await eng1.emergencyCancel({ requestId: 'dl-emg-after' }, 's1');
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) CoW listAccountOrders 故障期间仍须立即抢救 SQLite 中已落盘的 hedging 裸仓 + 核清 inflight 平空单归零后结清 99.8% unwinding 仓
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r3-boot2-'));
  const bnState2 = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '0', // 已确认平空 2.0，原交易所空仓为零
    queryHook: (order: OrderRequest): OrderReport | null => order.clientOrderId === 'apx-u1-done000001' ? {
      clientOrderId: order.clientOrderId, remoteId: 'bn-u-done', symbol: 'STRCUSDT', side: 'buy',
      quantity: '2.0', filledQuantity: '2.0', averagePrice: '100.10', status: 'filled', terminal: true, updatedAt: now,
    } : null,
  };
  const bn2 = makeFakeBinance(bnState2);
  const prep = new ApyxExecEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => snap,
    binance: bn2.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  await prep.setupWallet({ privateKey: TEST_PK });

  const pNaked = '00000000-0000-4000-8000-000000000501';
  prep.store.insertPosition({
    tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    id: pNaked, mode: 'live', status: 'hedging',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
    entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
    hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 5_000, closedAt: null, updatedAt: now - 5_000, attentionReason: null,
  });

  // 卖出 99.8%（499/500 apxUSD）且平空单在崩溃前处于 inflight，重启核清后 netShort 归 0
  const entryEvidence = seedLegacyBuy(prep, pNaked, now);
  const pAlmostSold = '00000000-0000-4000-8000-000000000502';
  prep.store.insertPosition({
    tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    id: pAlmostSold, mode: 'live', status: 'unwinding',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: (499n * 10n ** 18n).toString(),
    entryUsdcRaw: '450000000', exitUsdcRaw: '489000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.98,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '2.0',
    hedgedStrcQty: '2.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
    hedgeFeeUsd: 0.09, realizedPnlUsd: null, openedAt: now - 15_000, closedAt: null, updatedAt: now - 2_000, attentionReason: null,
  });
  prep.store.insertHedge({
    binanceAccountKey: TEST_BINANCE_KEY,
    clientOrderId: 'apx-u1-done000001', positionId: pAlmostSold, mode: 'live', role: 'unwind', attempt: 1,
    symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true, orderType: 'LIMIT_IOC',
    limitPrice: '100.25', qty: '2.0', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight',
    remoteId: 'bn-u-done', sentAt: now - 1_500, ackAt: null, error: null,
  });
  recordClaimedOrder(prep, pAlmostSold, now - 2_000, true, 499n * 10n ** 18n, 489_000_000n);
  recordProvenBuy(prep, pAlmostSold, now);
  await prep.drain();

  const failingCow: CowClient = {
    ...makeFakeCow().client,
    async listAccountOrders() { throw new Error('cow 503 unavailable'); },
  };
  const eng2 = new ApyxExecEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => snap,
    binance: bn2.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: failingCow,
    createRpcClient: () => makeFakeRpc(entryEvidence),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng2.recoverOnBoot(new AbortController().signal);
    // CoW 不可达仍保持 bootRecovered=false 阻断重启实盘，但已抢救本地裸仓与已平清 unwinding 仓
    assert.equal(eng2.stateView().bootRecovered, false);
    assert.equal(eng2.store.getPosition(pNaked)?.status, 'hedged', 'CoW 不可达时已落盘裸仓必须立刻在 Binance 续对冲');
    assert.equal(eng2.store.getPosition(pNaked)?.hedgedStrcQty, '3.9');
    assert.equal(eng2.store.getPosition(pAlmostSold)?.status, 'closed', '99.8% 卖出且平空核清归零的 unwinding 仓须自动结清');
    assert.equal(eng2.store.getPosition(pAlmostSold)?.unwoundStrcQty, '2');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3) 单笔 postOrder 挂起超 DRAIN_WAIT_MS 时，drain() 必须以独立未中止 signal 撤清兄弟 open 买单与挂起 prepared 买单
  const dir3 = mkdtempSync(join(tmpdir(), 'apyx-r3-hung-drain-'));
  const fakeCow3 = makeFakeCow();
  let releaseHungPost!: () => void;
  let postIdx = 0;
  let cancelSignalAbortedOnCall: boolean | null = null;
  let canceledUidsOnDrain: string[] = [];
  const origPost3 = fakeCow3.client.postOrder;
  const origCancel3 = fakeCow3.client.cancelOrders;
  fakeCow3.client.postOrder = async (payload, expectedUid, sig) => {
    postIdx++;
    if (postIdx === 2) {
      await new Promise<void>(resolve => { releaseHungPost = resolve; });
    }
    return origPost3(payload, expectedUid, sig);
  };
  fakeCow3.client.cancelOrders = async (payload, sig) => {
    cancelSignalAbortedOnCall = sig?.aborted ?? false;
    canceledUidsOnDrain = [...payload.orderUids];
    return origCancel3(payload, sig);
  };
  const bn3 = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const eng3 = new ApyxExecEngine({
    dataDir: dir3,
    getMonitorSnapshot: () => snap,
    binance: bn3.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow3.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng3.setupWallet({ privateKey: TEST_PK });
    await eng3.start({
      requestId: 'hung-drain-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    const tickP = eng3.tick();
    await new Promise(resolve => setTimeout(resolve, 25));
    // 第 1 档已 open，第 2 档挂起在 postOrder -> 调用 drain()
    await eng3.drain();
    releaseHungPost();
    await tickP;
    assert.equal(cancelSignalAbortedOnCall, false, 'drain() 发撤单时 signal 必须尚未中止');
    assert.equal(canceledUidsOnDrain.length, 2, '挂起单与兄弟 open 买单均须在 drain() 中被撤销');
  } finally {
    releaseHungPost?.();
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }
});
