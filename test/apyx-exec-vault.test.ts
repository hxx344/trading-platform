import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder, Interface, toQuantity, Transaction, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import { APYX_CONTRACTS, APYX_REFERENCE, APYX_WALLET_FILE, COW_CONTRACTS, COW_MAINNET_DOMAIN_SEPARATOR_HEX } from '../src/apyx/contracts.ts';
import { COW_DEFAULT_APP_DATA_HASH, signVaultCowOrder } from '../src/apyx/cow-eip712.ts';
import { CowApiError, type CowClient } from '../src/apyx/cow-client.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import { ApyxExecEngine, computeBuyLadderBudget, MAX_FINALIZING_TAIL_AGE_SEC } from '../src/apyx/exec-engine.ts';
import { computeConservativeAnchor, computeExitSellPricing, DEFAULT_APYX_EXEC_CONFIG } from '../src/apyx/exec-types.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import {
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeApproveRelayerCall,
  encodeCancelOwnershipTransferCall,
  encodeGetStateCall,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeTransferOwnershipCall,
  encodeWithdrawTokenCall,
} from '../src/apyx/vault-codec.ts';
import { buildVaultOwnerCalldata, planVaultOperatorTx, readOnchainVaultWalletState, readOnchainWalletState } from '../src/apyx/wallet.ts';
import { hexOf } from '../src/mev/codec.ts';
import { openApyx } from '../src/service/apyx.ts';
import { type Quote } from '../src/contracts.ts';
import { VenueError, type VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';
import {
  cowReport,
  createFlashLoopMockRpc,
  defaultFlashLoopMockChain,
  executeMockAggregate3,
  logsForBlock,
  makeExecSnapshot as makeSnapshot,
  makeFakeCow,
  MULTICALL3_IFACE,
  numericBlockHash,
  tradeLog,
} from './helpers/apyx-fixtures.ts';
import {
  TEST_PK,
  TEST_WALLET,
  TEST_ADDR,
  OTHER_PK,
  OTHER_ADDR,
  ZERO_ADDR,
  TEST_VAULT_DOMAIN_NAME,
  TEST_VAULT_DOMAIN_VERSION,
  TEST_VAULT_RUNTIME_CODE,
  BINANCE_BINDING,
  TEST_BINANCE_KEY,
  makeFakeRpc,
  historicalCowOrder,
  fillCowReport,
  recordProvenBuy,
  makeFakeBinance,
  heldApxPosition,
  createVmVaultWorld,
  patchMulticall3WalletReply,
  isMulticall3WalletCall,
} from './helpers/apyx-exec-fixtures.ts';

const TEST_VAULT_CODE_HASH = computeRuntimeCodeHash(TEST_VAULT_RUNTIME_CODE);

test('Vault 恢复超过单批上限的合法孤儿单，只作废本批 UID', async () => {
  const nowSec = 1_800_000_000;
  const now = nowSec * 1000;
  const opKey = '0x' + '33'.repeat(32);
  const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: new Wallet(opKey).address, nowSec, deferReceipts: true });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-orphan-batches-'));
  const cow = makeFakeCow();
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, log: () => {}, sleep: async () => {} });
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: opKey });
    for (let i = 0; i < 51; i++) {
      const order = historicalCowOrder(world.vaultAddress, nowSec + 180, 500_000_000n + BigInt(i), 550n * 10n ** 18n);
      cow.orders.set(order.uid, order);
    }
    await engine.recoverOnBoot(new AbortController().signal);
    const pending = engine.store.listPendingVaultTxs();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.kind, 'invalidate_orders');
    assert.equal(pending[0]?.orderUids.length, 50);
    assert.equal(engine.store.listTrackingCowOrders().filter(o => o.cancelRequestedAt === null).length, 1);
    assert.equal(engine.stateView().bootRecovered, false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault 作废回执遇到已结算但状态冲突的订单，等待可靠买量后只对冲一次', async () => {
  const nowSec = 1_800_000_000;
  const now = nowSec * 1000;
  const opKey = '0x' + '33'.repeat(32);
  const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: new Wallet(opKey).address,
    nowSec, cr1e8: 99_000_000n, deferReceipts: true });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-fill-'));
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99 }),
    cowClient: cow.client, createRpcClient: () => world.rpc, binance: bn.connector, binanceBinding: BINANCE_BINDING,
    now: () => now, sleep: async () => {}, log: () => {} });
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: opKey });
    await engine.start({ requestId: 'start-fill-test', mode: 'live', expectedRevision: 1, confirmWallet: world.vaultAddress,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    const order = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const report = cow.orders.get(order.orderUid)!;
    await engine.vaultInvalidateOrders({ requestId: 'cancel-fill-test', confirmWallet: world.vaultAddress,
      mode: 'orders', orderUids: [order.orderUid] }, 's1');
    await world.settle(report);
    report.status = 'open';
    await world.minePending();
    await engine.tick();
    const unresolved = engine.store.getCowOrder(order.orderUid)!;
    assert.ok(engine.store.listTrackingCowOrders().some(o => o.orderUid === order.orderUid));
    assert.equal(unresolved.accountedApxRaw, '0');
    assert.equal(bn.placed.length, 0);
    report.status = 'fulfilled';
    const originalSig = report.signature;
    const otherEpoch = signVaultCowOrder({ sellToken: report.sellToken, buyToken: report.buyToken, receiver: report.owner,
      sellAmount: BigInt(report.sellAmount), buyAmount: BigInt(report.buyAmount), validTo: report.validTo },
      {
        vaultAddress: report.owner,
        operatorPrivateKey: opKey,
        orderEpoch: 2n,
        domainName: TEST_VAULT_DOMAIN_NAME,
        domainVersion: TEST_VAULT_DOMAIN_VERSION,
        nowSec,
      });
    assert.equal(otherEpoch.orderUid, report.uid);
    report.signature = otherEpoch.signature;
    await engine.tick();
    assert.match(engine.store.getCowOrder(order.orderUid)?.error ?? '', /epoch/);
    assert.equal(bn.placed.length, 0);
    report.signature = originalSig;
    await engine.tick();
    assert.equal(engine.store.getCowOrder(order.orderUid)?.status, 'filled');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.listActivePositions('live').length, 1);
    assert.equal(bn.placed.length, 1);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧库的 FOK 部分回报保留原账，冷启动与已进入 Binance 队列的对冲均检查人工状态', async () => {
  const now = 1_800_000_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'apyx-history-fill-'));
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  const waitId = 'queued-hedge';
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: makeFakeCow().client,
    binance: { ...bn.connector, async place(binding, req, opts) {
      const waiting = engine.store.getPosition(waitId)!;
      engine.store.updatePosition({ ...waiting, status: 'attention', attentionReason: '待人工核对' });
      return bn.connector.place(binding, req, opts);
    } }, binanceBinding: BINANCE_BINDING, now: () => now, log: () => {} });
  try {
    const signed = historicalCowOrder(TEST_ADDR, now / 1000 + 180, 500_000_000n, 550n * 10n ** 18n);
    const recorded = (275n * 10n ** 18n).toString();
    const position = { id: 'legacy-hedge', mode: 'live' as const, status: 'hedging' as const, apxQtyRaw: recorded,
      apxSoldRaw: '0', entryUsdcRaw: '250000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.91, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0', hedgedStrcQty: '0', unwoundStrcQty: '0',
      hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
      openedAt: now, updatedAt: now, closedAt: null, attentionReason: null };
    engine.store.insertPosition(position);
    engine.store.insertPosition({ ...position, id: 'legacy-no-buy-uid' });
    engine.store.insertCowOrder({ orderUid: signed.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: position.id,
      owner: TEST_ADDR, sellToken: signed.sellToken, buyToken: signed.buyToken, sellAmountRaw: signed.sellAmount, buyAmountRaw: signed.buyAmount,
      executedSellRaw: position.entryUsdcRaw, executedBuyRaw: recorded, accountedApxRaw: recorded, limitPriceUsd: 0.91,
      anchorCrAtCreate: 0.99, discountPct: 8, validTo: signed.validTo, status: 'filled', createdAt: now, updatedAt: now,
      cancelRequestedAt: null, error: null });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.store.getPosition(position.id)?.status, 'attention');
    assert.equal(engine.store.getCowOrder(signed.uid)?.accountedApxRaw, recorded);
    assert.equal(bn.placed.length, 0);
    assert.match(engine.store.getPosition('legacy-no-buy-uid')?.attentionReason ?? '', /缺少.*CoW 买单/);
    engine.store.insertPosition({ ...position, id: waitId, tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY });
    recordProvenBuy(engine, waitId, now);
    const result = await engine.hedger.hedgePosition(waitId, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(result.ok, false);
    assert.equal(engine.store.getPosition(waitId)?.status, 'attention');
    assert.equal(engine.store.listHedgesByPosition(waitId).length, 0);
    assert.equal(bn.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('两座金库的首次绑定与换钥交错时，同一 Operator 只归先落盘的一方', async t => {
  for (const setup of ['CoW', 'Morpho'] as const) await t.test(setup, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-bind-rotate-race-'));
    const now = 1_800_000_000_000, owner = '0x' + 'a5'.repeat(20);
    const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: owner, operatorAddr: setup === 'CoW' ? TEST_ADDR : OTHER_ADDR });
    const loopVault = '0x' + 'c4'.repeat(20);
    const loopCode = '0x600160015260206001f3';
    const chain = defaultFlashLoopMockChain({ vaultAddress: loopVault, vaultOwner: owner,
      vaultOperator: setup === 'Morpho' ? TEST_ADDR : OTHER_ADDR, runtimeCode: loopCode }, { blockTimestampSec: now / 1_000 });
    const loopRpc = createFlashLoopMockRpc(chain, { defaultRuntimeCode: loopCode });
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let waiting = true;
    function holdFirstRequest(rpc: RpcClient): RpcClient {
      async function wait() {
        if (!waiting) return;
        waiting = false;
        enter();
        await resume;
      }
      return { request: async (...args) => { await wait(); return rpc.request(...args); },
        batch: async (...args) => { await wait(); return rpc.batch(...args); } };
    }
    const cowRpc = setup === 'CoW' ? holdFirstRequest(world.rpc) : world.rpc;
    const morphoRpc = setup === 'Morpho' ? holdFirstRequest(loopRpc) : loopRpc;
    let revokeBeforeWrite: string | null = null;
    let ownershipChecks = 0;
    function occupied(address: string | null): string[] {
      if (revokeBeforeWrite && ++ownershipChecks === 2) rmSync(revokeBeforeWrite);
      return address ? [address] : [];
    }
    const options = { dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), now: () => now, log: () => {} };
    const cow: ApyxExecEngine = new ApyxExecEngine({ ...options, cowClient: makeFakeCow().client, createRpcClient: () => cowRpc,
      otherWallets: () => occupied(loop.operatorAddress()) });
    const loop: ApyxFlashLoopEngine = new ApyxFlashLoopEngine({ ...options, createRpcClient: () => morphoRpc,
      otherWallets: () => occupied(cow.operatorAddress()) });
    const loopBinding = { vaultAddress: loopVault, expectedOwner: owner, expectedCodeHash: computeRuntimeCodeHash(loopCode) };
    const loser = setup === 'CoW' ? cow : loop, winner = setup === 'CoW' ? loop : cow;
    try {
      await winner.setupWallet({ ...(setup === 'CoW' ? loopBinding : world.binding), operatorPrivateKey: OTHER_PK });
      const pending = assert.rejects(loser.setupWallet({ ...(setup === 'CoW' ? world.binding : loopBinding), operatorPrivateKey: TEST_PK }), { code: 'wallet_shared' });
      await entered;
      if (setup === 'CoW') chain.vaultOperator = TEST_ADDR;
      else await world.applyOwnerCall(encodeSetOperatorCall(TEST_ADDR));
      await winner.rotateOperator({ confirmVault: setup === 'CoW' ? loopVault : world.vaultAddress,
        previousOperator: OTHER_ADDR, operatorPrivateKey: TEST_PK });
      release();
      await pending;
      assert.equal(winner.operatorAddress(), TEST_ADDR);
      assert.equal(loser.operatorAddress(), null);
      assert.equal(existsSync(join(dir, setup === 'CoW' ? APYX_WALLET_FILE : 'apyx-flash-loop-wallet.json')), false);
      if (setup === 'CoW') chain.vaultOperator = OTHER_ADDR;
      else await world.applyOwnerCall(encodeSetOperatorCall(OTHER_ADDR));
      revokeBeforeWrite = join(dir, setup === 'CoW' ? 'apyx-flash-loop-wallet.json' : APYX_WALLET_FILE);
      await assert.rejects(winner.rotateOperator({ confirmVault: setup === 'CoW' ? loopVault : world.vaultAddress,
        previousOperator: TEST_ADDR, operatorPrivateKey: OTHER_PK }));
      assert.equal(ownershipChecks, 2);
      assert.equal(existsSync(revokeBeforeWrite), false);
    } finally {
      release();
      await Promise.all([cow.drain(), loop.drain()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('CoW 同库 Operator 换钥须保留终局持仓、原 RPC 与停机状态，等待中的磁盘吊销优先', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-operator-rotation-'));
  const now = 1_800_000_000_000;
  const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: '0x' + 'a5'.repeat(20), operatorAddr: TEST_ADDR });
  let atNonce: (() => void) | undefined;
  let noncePending = false;
  const rpc: RpcClient = {
    request: (method, params) => world.rpc.request(method, params),
    async batch(calls) {
      const replies = await world.rpc.batch(calls);
      if (calls.some(call => call.method === 'eth_getTransactionCount' && call.params[1] === 'finalized')) {
        atNonce?.();
        if (noncePending) return replies.map((r, i) => calls[i]!.params[1] === 'pending' ? { ok: true, result: '0x99' } : r);
      }
      return replies;
    },
  };
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: makeFakeCow().client,
    createRpcClient: () => rpc, now: () => now, log: () => {} });
  const path = join(dir, APYX_WALLET_FILE);
  const req = { confirmVault: world.vaultAddress, previousOperator: TEST_ADDR, operatorPrivateKey: OTHER_PK };
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK, rpcUrl: 'https://rotation.invalid/mainnet' });
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const pos = { ...heldApxPosition('retained-position', now), walletMode: 'vault' as const, tradingAddress: world.vaultAddress, vaultAddress: world.vaultAddress };
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, now);
    const archived = engine.store.listRecentCowOrders(1, 'live')[0]!;
    await assert.rejects(engine.resetWallet({ confirm: world.vaultAddress }), { code: 'open_positions' });
    await assert.rejects(engine.rotateOperator({ ...req, rpcUrl: 'https://replacement.invalid' }), { code: 'unknown_field' });
    await assert.rejects(engine.rotateOperator({ ...req, previousOperator: OTHER_ADDR }), { code: 'wallet_changed' });
    await assert.rejects(engine.rotateOperator(req), { code: 'operator_mismatch' });
    await world.applyOwnerCall(encodeSetOperatorCall(OTHER_ADDR));
    noncePending = true;
    await assert.rejects(engine.rotateOperator(req), { code: 'operator_nonce_pending' });
    noncePending = false;
    world.setTimestamp(now / 1000 - 300);
    await assert.rejects(engine.rotateOperator(req), { code: 'rpc_incomplete' });
    world.setTimestamp(now / 1000);
    atNonce = () => engine.store.enqueueCowOrphans(world.vaultAddress, 'vault', [archived.orderUid]);
    await assert.rejects(engine.rotateOperator(req), { code: 'unsettled_writes' });
    atNonce = undefined;
    engine.store.finishCowOrphanCheck(world.vaultAddress, 'vault', archived.orderUid, null);
    const kyber = { orderHash: numericBlockHash(719), mode: 'live' as const, walletMode: 'vault' as const,
      vaultAddress: null, operatorAddress: null, positionId: null, owner: world.vaultAddress,
      baseAsset: 'apxUSD' as const, side: 'buy' as const, tierIndex: 0, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
      makingAmountRaw: '1000000', takingAmountRaw: '1000000000000000000', filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0',
      feeBps: 0, feeConfig: '0', salt: '1', predicateHex: '0x', orderJson: '{}', limitPriceUsd: 1, anchorCrAtCreate: 1,
      entryVaultRate: null, discountPct: 0, expiredAt: now / 1000, protocolNonce: '0', status: 'attention' as const,
      createdAt: now, updatedAt: now, cancelRequestedAt: null, error: '成交归属待核' };
    engine.store.insertKyberOrder(kyber);
    await assert.rejects(engine.rotateOperator(req), { code: 'unsettled_writes' });
    engine.store.db.prepare('DELETE FROM apyx_kyber_orders WHERE order_hash = ?').run(kyber.orderHash);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), file);
    const state = await engine.rotateOperator(req);
    assert.equal(state.status, 'stopped');
    assert.equal(state.wallet.operatorAddress, OTHER_ADDR);
    assert.equal(state.wallet.vault?.operatorMatches, true);
    assert.equal(engine.store.getRuntimeIntentRaw(), null);
    assert.deepEqual(engine.store.getCowOrder(archived.orderUid), archived);
    assert.equal(engine.store.getPosition(pos.id)?.hedgedStrcQty, pos.hedgedStrcQty);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...file, operatorPrivateKey: OTHER_PK });
    assert.ok(!JSON.stringify(state).includes(OTHER_PK));
    await world.applyOwnerCall(encodeSetOperatorCall(TEST_ADDR));
    atNonce = () => rmSync(path);
    await assert.rejects(engine.rotateOperator({ ...req, previousOperator: OTHER_ADDR, operatorPrivateKey: TEST_PK }), { code: 'wallet_changed' });
    assert.equal(existsSync(path), false);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 同库 Operator 换钥只凭规范最终块结清旧部署 nonce，迟到的新线索仍阻断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rotation-deploy-nonce-'));
  const now = 1_800_000_000_000;
  const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: '0x' + 'a5'.repeat(20), operatorAddr: TEST_ADDR });
  // 测试专钥生成的不可执行部署线索；最终账户交易数也可证明同一 nonce 已由替换交易消耗。
  const tx = Transaction.from(await TEST_WALLET.signTransaction({
    type: 2, chainId: 1, nonce: 4, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gasLimit: 1n, data: '0x60',
  }));
  const hash = tx.hash!;
  const oldTx = { type: '0x2', chainId: '0x1', hash, from: TEST_ADDR, to: null, value: '0x0', nonce: '0x4',
    maxFeePerGas: '0x2', maxPriorityFeePerGas: '0x1', gas: '0x1', input: tx.data,
    yParity: toQuantity(tx.signature!.yParity), r: tx.signature!.r, s: tx.signature!.s };
  let historicReply: typeof oldTx | null = null;
  let tagCount = '0x5';
  let canonicalCount: string | null = null;
  let canonicalReads = 0;
  let duringProof: (() => void) | undefined;
  const final = await world.rpc.request('eth_getBlockByNumber', ['finalized', false]) as { hash: string };
  const rpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_getTransactionCount' && typeof params[1] === 'object') {
        assert.deepEqual(params, [TEST_ADDR, { blockHash: final.hash, requireCanonical: true }]);
        canonicalReads++;
        duringProof?.();
        if (canonicalCount === null) throw new Error('no canonical state');
        return canonicalCount;
      }
      return world.rpc.request(method, params);
    },
    async batch(calls) {
      const replies = await world.rpc.batch(calls);
      return replies.map((r, i) => {
        const { method, params } = calls[i]!;
        if (method === 'eth_getTransactionByHash' && params[0] === hash) return { ok: true, result: historicReply };
        if (method === 'eth_getTransactionCount' && params[0] === TEST_ADDR) return { ok: true, result: tagCount };
        return r;
      });
    },
  };
  const engine = new ApyxExecEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: makeFakeCow().client,
    createRpcClient: () => rpc, now: () => now, log: () => {} });
  const request = { confirmVault: world.vaultAddress, previousOperator: TEST_ADDR, operatorPrivateKey: OTHER_PK };
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
    await world.setVaultOperator(OTHER_ADDR);
    engine.store.db.prepare("INSERT INTO apyx_unlocated_deploys(tx_hash, request_id, payload_hash, accepted_at) VALUES (?, '', '', ?)").run(hash, now);
    for (const reply of [null, { ...oldTx, nonce: '0x3' }]) {
      historicReply = reply;
      await assert.rejects(engine.rotateOperator(request), { code: 'wallet_tx_unverified' });
      assert.equal(engine.store.unlocatedDeploys(TEST_ADDR, 1).length, 1);
    }
    historicReply = oldTx;
    for (const count of [null, '0x4']) {
      canonicalCount = count;
      await assert.rejects(engine.rotateOperator(request), { code: 'wallet_tx_unverified' });
      assert.equal(engine.store.unlocatedDeploys(TEST_ADDR, 1).length, 0);
      assert.equal(engine.store.highestUnverifiedNonce(TEST_ADDR), 4);
    }
    assert.equal(canonicalReads, 2);
    canonicalCount = '0x5';
    duringProof = () => engine.store.importDeployNonce({ sender: TEST_ADDR, nonce: 6, txHash: numericBlockHash(601), intentHash: numericBlockHash(602), at: now });
    await assert.rejects(engine.rotateOperator(request), { code: 'wallet_tx_unverified' });
    assert.equal(engine.store.highestUnverifiedNonce(TEST_ADDR), 6);
    assert.equal(JSON.parse(readFileSync(join(dir, APYX_WALLET_FILE), 'utf8')).operatorPrivateKey === TEST_PK, true);
    duringProof = undefined;
    canonicalCount = tagCount = '0x7';
    const state = await engine.rotateOperator(request);
    assert.equal(state.wallet.operatorAddress, OTHER_ADDR);
    assert.equal(state.status, 'stopped');
    assert.equal(engine.store.highestUnverifiedNonce(TEST_ADDR), null);
    assert.equal(engine.store.db.prepare('SELECT state FROM apyx_deploy_nonces WHERE tx_hash = ?').get(hash)?.state, 'consumed');
    assert.equal(world.broadcastVaultCalls.length, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('通用金库绑定、6 元组身份校验、三参 approveRelayer 与 Operator 撤权恢复通道', async () => {
  const now = 1_800_000_000_000;
  const owner = '0x' + 'a5'.repeat(20);
  const pendingOwner = '0x' + 'b6'.repeat(20);
  const world = await createVmVaultWorld({
    nowSec: now / 1000, ownerAddr: owner, operatorAddr: TEST_ADDR, guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true },
  });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-binding-'));
  let latestOverride: { number?: string; timestamp?: string } = {};
  const rpc: RpcClient = {
    request: (method, params) => world.rpc.request(method, params),
    async batch(calls) {
      const result = await world.rpc.batch(calls);
      return result.map((entry, i) => {
        const call = calls[i];
        const input = call.params[0] as { to?: string; data?: string };
        if (!entry.ok || call.method !== 'eth_call' || input.to?.toLowerCase() !== APYX_CONTRACTS.multicall3.toLowerCase()) return entry;
        const [reads] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', input.data!) as unknown as [Array<{ callData: string }>];
        const [answers] = MULTICALL3_IFACE.decodeFunctionResult('aggregate3', String(entry.result)) as unknown as [Array<{ success: boolean; returnData: string }>];
        const patched = answers.map((answer, j) => {
          const selector = reads[j].callData;
          const head = selector === ABI_SELECTORS.getBlockNumber ? latestOverride.number
            : selector === ABI_SELECTORS.getCurrentBlockTimestamp ? latestOverride.timestamp : undefined;
          return { success: answer.success, returnData: head === undefined ? answer.returnData : AbiCoder.defaultAbiCoder().encode(['uint256'], [head]) };
        });
        return { ok: true, result: MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [patched]) };
      });
    },
  };
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: makeFakeCow().client,
    createRpcClient: () => rpc, now: () => now, log: () => {},
  });
  const manual = { ...world.binding, operatorPrivateKey: TEST_PK };
  const deposit = { action: 'depositUsdc', amount: '6.125' };
  const walletFile = join(dir, APYX_WALLET_FILE);
  try {
    await assert.rejects(engine.ownerCalldata({ ...deposit, vaultAddress: world.vaultAddress }), { code: 'vault_mode_required' });
    await assert.rejects(engine.setupWallet({ ...manual, expectedOwner: undefined }), { code: 'invalid_owner_address' });
    await assert.rejects(engine.setupWallet({ ...manual, expectedCodeHash: computeRuntimeCodeHash('0x6002600052') }), { code: 'vault_code_mismatch' });
    await assert.rejects(engine.setupWallet({ ...manual, domainName: 'WrongDomain' }), { code: 'vault_domain_mismatch' });
    await assert.rejects(engine.setupWallet({ ...manual, operatorPrivateKey: OTHER_PK }), { code: 'operator_mismatch' });

    await world.applyOwnerCall(encodeTransferOwnershipCall(pendingOwner));
    await assert.rejects(engine.setupWallet(manual), { code: 'pending_owner' });
    assert.equal(existsSync(walletFile), false);
    await world.applyOwnerCall(encodeCancelOwnershipTransferCall());

    const bound = await engine.setupWallet(manual);
    assert.equal(bound.wallet.vault?.codeVerified, true);
    assert.equal(bound.wallet.vault?.protocolMatches, true);
    assert.equal(bound.wallet.vault?.pairMatches, true);
    assert.equal(bound.wallet.vault?.domainMatches, true);
    assert.equal(bound.wallet.vault?.allowSellOrders, true);

    await assert.rejects(engine.ownerCalldata({ ...deposit, vaultAddress: pendingOwner }), { code: 'vault_mismatch' });
    const usdcTransfer = new Interface(['function transfer(address,uint256)']);
    assert.equal((await engine.ownerCalldata(deposit)).data, usdcTransfer.encodeFunctionData('transfer', [world.vaultAddress, 6_125_000n]));
    const approveCall = await engine.ownerCalldata({ action: 'approveRelayer', token: 'USDC', amount: '100', expectedAllowanceRaw: '20000000000' });
    assert.equal(approveCall.method, 'approveRelayer(address,uint256,uint256)');
    await world.applyOwnerCall(approveCall.data);

    // 节点区块过旧或超前时阻断入金，仍允许撤权恢复
    for (const head of [{ timestamp: '0x' + (now / 1000 - 121).toString(16) }, { timestamp: '0x' + (now / 1000 + 31).toString(16) }]) {
      latestOverride = head;
      await assert.rejects(engine.ownerCalldata(deposit), { code: 'rpc_incomplete' });
      assert.equal((await engine.ownerCalldata({ action: 'revokeRelayerApprovals' })).to, world.vaultAddress);
    }
    latestOverride = {};

    // Operator 被冷钱包撤权（stateReadUnauthorized）但代码指纹核验通过：阻断入金，仍开放撤权/停机/提资恢复通道
    await world.setVaultOperator(OTHER_ADDR);
    await assert.rejects(engine.ownerCalldata(deposit), { code: 'operator_mismatch' });
    const revokeWhileUnauth = await engine.ownerCalldata({ action: 'revokeRelayerApprovals' });
    assert.equal(revokeWhileUnauth.to, world.vaultAddress);
    await world.applyOwnerCall(revokeWhileUnauth.data);
    const withdrawWhileUnauth = await engine.ownerCalldata({ action: 'withdrawToken', tokenAddress: APYX_CONTRACTS.usdc, to: owner, amount: '10' });
    assert.equal(withdrawWhileUnauth.to, world.vaultAddress);
    await world.applyOwnerCall(withdrawWhileUnauth.data);
    await world.setVaultOperator(TEST_ADDR);

    // 存在 pendingOwner 时阻断入金
    await world.applyOwnerCall(encodeTransferOwnershipCall(pendingOwner));
    await assert.rejects(engine.ownerCalldata(deposit), { code: 'pending_owner' });
    await world.applyOwnerCall(encodeCancelOwnershipTransferCall());

    // 运行代码被篡改时，入金与撤权恢复全部阻断
    await world.setVaultRuntime('0x600260005260206000f3');
    await assert.rejects(engine.ownerCalldata(deposit), { code: 'vault_code_mismatch' });
    await assert.rejects(engine.ownerCalldata({ action: 'revokeRelayerApprovals' }), { code: 'vault_code_mismatch' });
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 层停用 EOA 接入：未绑定时拒绝各种非金库载荷且不落盘，金库绑定照常成功', async () => {
  const now = 1_800_000_000_000;
  const owner = '0x' + 'a5'.repeat(20);
  const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: owner, operatorAddr: TEST_ADDR });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-eoa-removed-'));
  const snap = makeSnapshot({ now });
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => snap, cowClient: makeFakeCow().client,
    createRpcClient: () => world.rpc, now: () => now, log: () => {},
  });
  const server = createExecutorServer({
    executor: createHarness().ex,
    accessToken: 'apyx-eoa-login',
    readTokens: createReadTokens({ dir }),
    moduleHttp: registerModuleHttp([apyxHttp({
      view: () => snap,
      history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    })]),
    tradeRequests: { apyx: apyxTradeRequests(engine) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const walletFile = join(dir, APYX_WALLET_FILE);
  try {
    const loginRes = await fetch(`${base}/login?token=apyx-eoa-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
    const post = (body: unknown) => fetch(`${base}/api/apyx/exec/wallet/setup`, { method: 'POST', headers, body: JSON.stringify(body) });
    const vaultBody = { ...world.binding, operatorPrivateKey: TEST_PK };
    assert.equal(vaultBody.mode, 'vault');

    for (const body of [
      { mode: 'eoa', privateKey: TEST_PK },
      { privateKey: TEST_PK },
      { ...world.binding, operatorPrivateKey: TEST_PK, mode: 'VAULT' },
      { ...world.binding, operatorPrivateKey: TEST_PK, mode: undefined },
      { mode: ['vault'], privateKey: TEST_PK },
      [{ mode: 'vault' }],
      null,
      'vault',
    ]) {
      const res = await post(body);
      assert.equal(res.status, 400, `非金库载荷必须返回 400：${JSON.stringify(body)}`);
      assert.match(await res.text(), /eoa_setup_removed/);
      assert.equal(engine.stateView().wallet.configured, false, '被拒绝的请求不得绑定任何钱包');
      assert.equal(existsSync(walletFile), false, '被拒绝的请求不得写钱包文件');
    }

    // 金库载荷混带 privateKey：引擎按未知字段拒绝，不落成 EOA
    const mixed = await post({ ...vaultBody, privateKey: OTHER_PK });
    assert.equal(mixed.status, 400);
    assert.match(await mixed.text(), /unknown_field/);
    assert.equal(engine.stateView().wallet.configured, false);
    assert.equal(existsSync(walletFile), false);

    const okRes = await post(vaultBody);
    assert.equal(okRes.status, 200, await okRes.text());
    const wallet = engine.stateView().wallet;
    assert.equal(wallet.configured, true);
    assert.equal(wallet.mode, 'vault');
    assert.equal(wallet.vaultAddress?.toLowerCase(), world.vaultAddress.toLowerCase());
    assert.equal(wallet.operatorAddress?.toLowerCase(), TEST_ADDR.toLowerCase(), 'Operator 必须来自 operatorPrivateKey，而非混带的 privateKey');
    await world.applyOwnerCall(encodeSetOperatorCall(OTHER_ADDR));
    const rotated = await fetch(`${base}/api/apyx/exec/wallet/rotate-operator`, { method: 'POST', headers,
      body: JSON.stringify({ confirmVault: world.vaultAddress, previousOperator: TEST_ADDR, operatorPrivateKey: OTHER_PK }) });
    assert.equal(rotated.status, 200);
    assert.equal((await rotated.json() as { wallet: { operatorAddress: string } }).wallet.operatorAddress, OTHER_ADDR);
  } finally {
    await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('第一档买单提交后发生所有权移交、节点失联或 Operator ETH 归零，后续档位须停止签单', async () => {
  const now = 1_800_000_000_000;
  for (const change of ['pendingOwner', 'rpcError', 'lowGas']) {
    const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR });
    const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-tiers-'));
    const cow = makeFakeCow();
    let rpcDown = false;
    const rpc: RpcClient = {
      request: world.rpc.request.bind(world.rpc),
      async batch(calls) {
        if (rpcDown && calls.some(call => call.method === 'eth_getCode')) throw new Error('fixture RPC unavailable');
        return world.rpc.batch(calls);
      },
    };
    const post = cow.client.postOrder;
    cow.client.postOrder = async (order, uid, signal) => {
      const result = await post(order, uid, signal);
      if (cow.postCalls === 1) {
        if (change === 'pendingOwner') await world.applyOwnerCall(encodeTransferOwnershipCall('0x' + 'c5'.repeat(20)));
        else if (change === 'lowGas') await world.setOperatorEthWei(0n);
        else rpcDown = true;
      }
      return result;
    };
    const engine = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.985 }), cowClient: cow.client, now: () => now,
      createRpcClient: () => rpc, binance: makeFakeBinance({ now: () => now }).connector, binanceBinding: BINANCE_BINDING, log: () => {},
    });
    try {
      await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
      await engine.recoverOnBoot(new AbortController().signal);
      await engine.start({ requestId: 'tiers-start', mode: 'live', expectedRevision: 1, confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
      await engine.tick();
      assert.equal(cow.postCalls, 1, change);
      if (change === 'lowGas') {
        const view = engine.stateView();
        assert.ok(view.config.minEthGas > 0);
        assert.equal(view.wallet.onchain?.ethWei, '0');
        assert.match(view.blockReason ?? '', /Operator ETH.*低于警戒线/);
      }
    } finally {
      rpcDown = false;
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('金库满额接力逐档核对当前额度、区块、角色、护栏和签名时刻', async () => {
  for (const change of ['owner', 'balance', 'allowance', 'gas', 'guard', 'height', 'expiry', 'epoch'] as const) {
    let now = 1_800_000_000_000;
    const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR,
      vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n });
    const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-relay-'));
    const cow = makeFakeCow();
    let firstValidTo = 0;
    let regressHeight = false;
    let delayRead = false;
    const rpc: RpcClient = {
      request: world.rpc.request.bind(world.rpc),
      async batch(calls) {
        if (delayRead && calls.some(isMulticall3WalletCall)) {
          delayRead = false;
          now = (firstValidTo + 1) * 1000;
          world.setTimestamp(now / 1000);
        }
        const out = await world.rpc.batch(calls);
        return out.map((r, i) => regressHeight && r.ok && isMulticall3WalletCall(calls[i]!)
          ? { ok: true as const, result: patchMulticall3WalletReply(String(r.result), { blockDelta: -1n }) } : r);
      },
    };
    const post = cow.client.postOrder;
    cow.client.postOrder = async (order, uid, signal) => {
      const result = await post(order, uid, signal);
      if (cow.postCalls === 4) {
        switch (change) {
          case 'owner': await world.applyOwnerCall(encodeTransferOwnershipCall('0x' + 'c5'.repeat(20))); break;
          case 'balance': await world.applyOwnerCall(encodeWithdrawTokenCall(APYX_CONTRACTS.usdc, OTHER_ADDR, 1n)); break;
          case 'allowance': await world.applyOwnerCall(encodeApproveRelayerCall('USDC', 3_000_000_000n, 2_999_999_999n)); break;
          case 'gas': await world.setOperatorEthWei(0n); break;
          case 'guard': await world.applyOwnerCall(encodeSetGuardConfigCall({ ...DEFAULT_VAULT_GUARD_CONFIG, maxBuyPrice: 50_000_000n })); break;
          case 'height': regressHeight = true; break;
          case 'expiry': delayRead = true; break;
          case 'epoch': await world.bumpOrderEpoch(); break;
        }
      }
      return result;
    };
    const engine = new ApyxExecEngine({ dataDir: dir, cowClient: cow.client, createRpcClient: () => rpc,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.985 }), now: () => now,
      binance: makeFakeBinance({ now: () => now }).connector, binanceBinding: BINANCE_BINDING, log: () => {} });
    try {
      await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
      await engine.recoverOnBoot(new AbortController().signal);
      await engine.start({ requestId: 'relay-start', mode: 'live', expectedRevision: 1, confirmWallet: world.vaultAddress,
        confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
      world.advanceBlock();
      await engine.tick();
      assert.equal(cow.postCalls, 3, change);
      firstValidTo = engine.stateView().activeOrders[0]!.validTo;
      now = (firstValidTo - 2) * 1000;
      await world.updateOracleCr(98_500_000n, now / 1000);
      await engine.tick();
      assert.equal(cow.postCalls, change === 'epoch' ? 6 : 4, change);
      if (change === 'epoch') {
        const newOrders = engine.stateView().activeOrders.filter(o => o.validTo > firstValidTo);
        assert.deepEqual(newOrders.sort((a, b) => a.tierIndex! - b.tierIndex!).map(o => o.vaultEpoch), ['1', '2', '2']);
      }
    } finally {
      regressHeight = false;
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('minEthGas 为零时，调整档位遇链上撤单 Gas 不足，同一轮不得签发新启用的买档', async () => {
  const now = 1_800_000_000_000;
  const world = await createVmVaultWorld({ nowSec: now / 1000, ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-tier-cancel-gas-'));
  const cow = makeFakeCow();
  const alerts: string[] = [];
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.985 }), cowClient: cow.client, now: () => now,
    createRpcClient: () => world.rpc, binance: makeFakeBinance({ now: () => now }).connector, binanceBinding: BINANCE_BINDING,
    onAlert: (_kind, message) => alerts.push(message), log: () => {},
  });
  try {
    const cfg = { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 };
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
    await engine.saveConfig({ requestId: 'one-tier', expectedRevision: 1,
      config: { ...cfg, tiers: cfg.tiers.map((tier, index) => ({ ...tier, enabled: index === 0 })) } }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({ requestId: 'start-cancel-gas', mode: 'live', expectedRevision: 2, confirmWallet: world.vaultAddress,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    assert.equal(cow.postCalls, 1);
    const original = engine.stateView().activeOrders[0]!;

    const lowEth = 1_000_000_000_000n;
    await world.setOperatorEthWei(lowEth);
    await engine.saveConfig({ requestId: 'switch-tiers', expectedRevision: 2,
      config: { ...cfg, tiers: cfg.tiers.map((tier, index) => ({ ...tier, enabled: index !== 0 })) } }, 's1');
    await engine.tick();
    const view = engine.stateView();
    assert.ok(alerts.some(message => message.includes('Vault 链上风控撤单失败')));
    assert.equal(engine.store.getCowOrder(original.orderUid)?.cancelRequestedAt, null);
    assert.equal(view.wallet.onchain?.ethWei, lowEth.toString());
    assert.match(view.blockReason ?? '', /invalidate_orders.*Operator ETH Gas 不足/);
    assert.ok(view.liveBlockers.some(reason => reason.includes('撤单因 Operator ETH Gas 不足')));
    assert.equal(cow.postCalls, 1, '撤单失败后，同轮新启用的两个买档均不得 POST');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault 冷热分权实盘全生命周期（本地模拟 Vault ABI 替身）：eip1271 签名、上行/临期零作废、下行 invalidate + 立即结清、卖出开关与 emergencyPause', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.985, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.962 });

  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    cr1e8: 98_500_000n,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: false },
    deferReceipts: true,
  });

  const cow = makeFakeCow();
  const origPost = cow.client.postOrder;
  cow.client.postOrder = async (payload, expectedUid, signal) => {
    assert.equal(payload.from.toLowerCase(), world.vaultAddress);
    assert.equal(payload.receiver.toLowerCase(), world.vaultAddress);
    assert.equal(payload.signingScheme, 'eip1271');
    const valid = await world.verifyOrderOnVault({
      sellToken: payload.sellToken,
      buyToken: payload.buyToken,
      receiver: payload.receiver,
      sellAmount: BigInt(payload.sellAmount),
      buyAmount: BigInt(payload.buyAmount),
      validTo: payload.validTo,
      signature: payload.signature,
    }, nowSec);
    assert.equal(valid, true, '每一笔 Vault CoW 委托签名必须通过模拟 Vault.isValidSignature() 校验');
    return origPost(payload, expectedUid, signal);
  };

  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-vm-life-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    otherWallets: () => [TEST_ADDR],
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    // 1) Vault 录入：拦截冷热同地址 / expectedOwner 不匹配 / 跨模块占用
    await assert.rejects(engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK, expectedOwner: OTHER_ADDR,
    }), /Owner/);
    assert.equal(engine.stateView().wallet.configured, false, 'Owner 不一致回滚后不得遗留钱包');
    await assert.rejects(engine.setupWallet({
      ...world.binding, operatorPrivateKey: TEST_PK,
    }), /已被本平台其他模块/);

    const afterSetup = await engine.setupWallet({
      ...world.binding,
      operatorPrivateKey: OP_PK,
    });
    assert.equal(afterSetup.wallet.mode, 'vault');
    assert.equal(afterSetup.wallet.address, world.vaultAddress);
    assert.equal(afterSetup.wallet.tradingAddress, world.vaultAddress);
    assert.equal(afterSetup.wallet.operatorAddress, OP_ADDR);
    assert.equal(afterSetup.wallet.vaultAddress, world.vaultAddress);
    assert.equal(afterSetup.wallet.approveSupported, false);
    assert.equal(afterSetup.wallet.vault?.codeVerified, true);

    // 2) Vault 模式严格禁止热钱包代发 approve（L204 rejected 收据 + 403）
    await assert.rejects(
      engine.approveToken({
        requestId: 'vault-no-approve', token: 'USDC', amount: '1000', confirmWallet: world.vaultAddress,
      }, 's1'),
      /Vault 冷热分权/,
    );
    assert.equal(engine.command('vault-no-approve', 's1')?.state, 'rejected');

    // 3) Owner calldata 只读生成
    const ownerCall = await engine.ownerCalldata({ action: 'approveRelayer', token: 'USDC', amount: '5000', expectedAllowanceRaw: '20000000000' });
    assert.equal(ownerCall.to, world.vaultAddress);
    assert.equal(ownerCall.value, '0');

    // 4) 启动实盘必须二次确认 Vault 地址（传 Operator 地址应报错）
    await engine.recoverOnBoot(new AbortController().signal);
    await assert.rejects(engine.start({
      requestId: 'start-wrong-confirm', mode: 'live', expectedRevision: 1,
      confirmWallet: OP_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /金库地址/);
    await engine.start({
      requestId: 'start-vault-ok', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 首拍挂出三档 EIP-1271 买单
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const tier0Order = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    assert.equal(tier0Order.walletMode, 'vault');
    assert.equal(tier0Order.signingScheme, 'eip1271');
    assert.equal(tier0Order.owner, world.vaultAddress);
    assert.equal(tier0Order.vaultEpoch, '1');
    assert.equal(world.broadcastVaultCalls.length, 0);

    // 5) 锚价上行 +152bps（0.985 -> 1.00，保持在 maxOracleCr=1.00 内）与临近到期（nearExpiry）：Vault 模式零链上作废 Gas 消耗！
    now += 60_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(100_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 1.00, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '锚价上行绝不发链上 invalidateOrders');

    // 推进至临期窗外（validTo - 40s > 默认 refreshLeadSec=30s）-> 仍零链上作废且不提前挂单
    now = (tier0Order.validTo - 40) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(100_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 1.00, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '临近到期绝不发链上作废，省主网 Gas');
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 6) 锚价温和下移至 0.988 并进入临期接力窗（validTo - 25s <= 30s）：零 Gas 挂出三档接力新单（槽位有效占用仍 3000）
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.988, cappedCrRoundId: '102', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '临期接力零 Gas，不发链上作废');
    assert.equal(cow.postCalls, 6, '进入临期接力窗后零 Gas 挂出三档接力新单');
    assert.equal(engine.stateView().activeOrders.length, 6);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 3);
    assert.equal(engine.stateView().summary.activeBuyNotionalUsdc, 3000);
    assert.equal(engine.stateView().summary.grossBuyNotionalUsdc, 6000);

    // 锚价继续下移至 0.970（相对旧锚 0.985 跌 152bps、相对新锚 0.988 跌 182bps >= 150bps）：单笔链上 invalidateOrders 全撤 6 张重叠买单
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.97, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(
      world.broadcastVaultCalls.length,
      1,
      `expected bumpOrderEpoch broadcast, got status=${engine.stateView().status} halt=${engine.stateView().haltReason} block=${engine.stateView().blockReason} orders=${engine.stateView().activeOrders.map(o => `${o.status}:${o.error}`).join('|')}`,
    );
    assert.equal(world.broadcastVaultCalls[0]!.fn, 'invalidateOrders');
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 1);
    assert.equal(engine.stateView().activeOrders.length, 6);
    assert.ok(engine.stateView().activeOrders.every(o => o.status === 'canceling'));

    // 确认 pending 期间 CoW 仍返回 open -> 绝不重发第二笔链上 tx
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.97, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 1, 'pending/sent 期内绝不重复发链上作废');

    // 链尖已打包作废时仍跟踪旧 UID，直到最终区块包含原回执才释放档位。
    world.holdFinality(true);
    await world.minePending();
    world.setDeferReceipts(false);
    await engine.tick();
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 1);
    assert.equal(engine.store.getCowOrder(tier0Order.orderUid)?.status, 'canceling');
    assert.equal(cow.postCalls, 6);
    world.holdFinality(false);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 0);
    assert.equal(engine.stateView().wallet.recentVaultTxs[0]?.status, 'confirmed');
    const oldOrderAfterInv = engine.store.getCowOrder(tier0Order.orderUid)!;
    assert.equal(oldOrderAfterInv.status, 'canceled', '链上 invalidateOrders 确认且 filledAmount=max 后立即释放并结清');
    assert.equal(cow.postCalls, 9, '撤清 6 张重叠单后按新锚挂出新一轮三档买单');
    const historic = engine.stateView().wallet.recentVaultTxs[0]!;
    engine.store.db.prepare("UPDATE apyx_vault_txs SET status='replaced', receipt_recheck_at=0 WHERE tx_hash=?").run(historic.txHash);
    const previousCalls = world.broadcastVaultCalls.length;
    await engine.tick();
    await (engine as unknown as { legacyReceiptWork: Promise<void> | null }).legacyReceiptWork;
    const corrected = engine.stateView().wallet.recentVaultTxs.find(tx => tx.txHash === historic.txHash)!;
    assert.equal(corrected.status, 'confirmed');
    assert.deepEqual(corrected.orderUids, historic.orderUids);
    assert.equal(world.broadcastVaultCalls.length, previousCalls);
    assert.equal(cow.postCalls, 9);

    // 8) 买单成交 -> 开仓并 STRC 对冲；allowSellOrders=false 拦截平仓卖单，仅平空仍允许
    const liveBuy = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const remoteBuy = cow.orders.get(liveBuy.orderUid)!;
    await world.settle(remoteBuy);

    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activePositions.length, 1);
    const pos = engine.stateView().activePositions[0]!;
    assert.equal(pos.walletMode, 'vault');
    assert.equal(pos.tradingAddress, world.vaultAddress);

    await assert.rejects(engine.unwindPosition({
      requestId: 'unwind-blocked-by-guard', positionId: pos.id,
    }, 's1'), /allowSellOrders=false/);
    await engine.unwindPosition({
      requestId: 'unwind-short-only', positionId: pos.id, forceCloseShortOnly: true,
    }, 's1');
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');

    // 9) 显式触发 Vault.emergencyPause()（绝不自动在普通 pause() 中触发）
    const callsBeforePause = world.broadcastVaultCalls.length;
    await engine.pause({ requestId: 'normal-pause', expectedSessionId: engine.stateView().sessionId! }, 's1');
    assert.equal((await world.getVaultStateView()).paused, false, '普通 pause() 绝不自动调用 emergencyPause');
    assert.ok(world.broadcastVaultCalls.length > callsBeforePause);
    // 下一拍核对完 pause 产生的 invalidateOrders 回执后再发起独立的 emergencyPause
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 0);

    await engine.vaultEmergencyPause({ requestId: 'explicit-emg-pause', confirmWallet: world.vaultAddress }, 's1');
    assert.equal(engine.stateView().status, 'halted');
    assert.equal((await world.getVaultStateView()).paused, true, 'Vault 链上已进入 paused=true');
    assert.ok(alerts.some(a => a.includes('emergencyPause')));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault minEthGas=0 缺 Gas fail-closed 冻结开仓不崩溃、recoverOnBoot 孤儿单、allowSellOrders=true 退出与手动 invalidate', async () => {
  const OWNER_PK = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });

  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 97_020_000n },
  });

  const cow = makeFakeCow();
  // 预置一笔远端孤儿 Vault CoW 买单测试 recoverOnBoot 自动作废
  const orphanSigned = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: world.vaultAddress,
    sellAmount: 1_000_000_000n,
    buyAmount: 1_100n * 10n ** 18n,
    validTo: nowSec + 240,
  }, {
    vaultAddress: world.vaultAddress,
    operatorPrivateKey: OP_PK,
    orderEpoch: 1n,
    domainName: TEST_VAULT_DOMAIN_NAME,
    domainVersion: TEST_VAULT_DOMAIN_VERSION,
    nowSec,
  });
  cow.orders.set(orphanSigned.orderUid, cowReport(orphanSigned.payload, orphanSigned.orderUid));

  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-gas-boot-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    // 允许 minEthGas = 0
    await engine.saveConfig({
      requestId: 'cfg-min-eth-0',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');

    // 先将 Operator ETH 清零测试 recoverOnBoot fail-closed
    await world.setOperatorEthWei(0n);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, false, 'Operator 无 Gas 作废孤儿单失败必须 fail-closed');

    // 补回 ETH 后恢复并挂单
    await world.setOperatorEthWei(10n ** 18n);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, true);
    assert.ok(world.broadcastVaultCalls.some(c => c.fn === 'invalidateOrders'));

    // 启动前先消化一拍把孤儿作废回执转为 canceled
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(orphanSigned.orderUid)?.status, 'canceled');

    await engine.start({
      requestId: 'start-gas0', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 测试手动 bump_epoch 作废
    await engine.vaultInvalidateOrders({
      requestId: 'manual-bump', confirmWallet: world.vaultAddress, mode: 'bump_epoch',
    }, 's1');
    assert.equal((await world.getVaultStateView()).orderEpoch, 2n, 'bumpOrderEpoch 后 Vault orderEpoch 必须递增为 2');

    // 让上一批过期收敛后重开，再测试缺 Gas 时下行撤单 fail-closed 不崩溃且限流告警
    const bumpT = Math.max(...engine.stateView().activeOrders.map(o => o.validTo)) + 65;
    now = bumpT * 1000;
    nowSec = bumpT;
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick(); // 过期核验清零并按 epoch=2 重挂 3 档

    // 掏空 Operator ETH，随后 CR 下跌 1.62%（>=150 bps 触发下行硬撤单，< 10% 不停机）-> 不得抛出异常，必须冻结并告警
    await world.setOperatorEthWei(0n);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const viewLowGas = engine.stateView();
    assert.equal(viewLowGas.liveReady, false);
    assert.ok(viewLowGas.activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt === null));

    // 到 validTo + 60s 仍可无 Gas 凭 GPv2Settlement.filledAmount 收敛为 expired
    const maxV = Math.max(...viewLowGas.activeOrders.map(o => o.validTo)) + 65;
    now = maxV * 1000;
    nowSec = maxV;
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 0);

    // 补足 ETH，模拟买单成交 -> allowSellOrders=true 挂出 eip1271 卖单并通过 Vault 验签完成平仓
    await world.setOperatorEthWei(10n ** 18n);
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_900_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.989, cappedCrRoundId: '203', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    const buyOrd = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    await world.settle(cow.orders.get(buyOrd.orderUid)!);
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '203', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    const pos = engine.stateView().activePositions[0]!;
    await engine.unwindPosition({ requestId: 'vault-sell-ok', positionId: pos.id }, 's1');
    const sellOrder = engine.stateView().activeOrders.find(o => o.side === 'sell_apx')!;
    assert.equal(sellOrder.signingScheme, 'eip1271');
    assert.equal(sellOrder.walletMode, 'vault');
    assert.equal(await world.verifyOrderOnVault({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOrder.sellAmountRaw),
      buyAmount: BigInt(sellOrder.buyAmountRaw),
      validTo: sellOrder.validTo,
      signature: cow.orders.get(sellOrder.orderUid)?.status === 'open'
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: world.vaultAddress,
          sellAmount: BigInt(sellOrder.sellAmountRaw),
          buyAmount: BigInt(sellOrder.buyAmountRaw),
          validTo: sellOrder.validTo,
        }, {
          vaultAddress: world.vaultAddress,
          operatorPrivateKey: OP_PK,
          orderEpoch: BigInt(sellOrder.vaultEpoch!),
          domainName: TEST_VAULT_DOMAIN_NAME,
          domainVersion: TEST_VAULT_DOMAIN_VERSION,
          nowSec,
        }).signature
        : '0x',
    }, nowSec), true);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite v1->v2 无损迁移、跨钱包订单/持仓隔离与 Vault HTTP/只读令牌 403 边界', async () => {
  // 1) 构造纯 v1 SQLite（无 wallet_mode / vault_address / trading_address / apyx_vault_txs）并验证无损升级与隔离
  const dir = mkdtempSync(join(tmpdir(), 'apyx-sqlite-v1-'));
  const dbPath = join(dir, 'apyx-exec.sqlite');
  const legacyOrder = signCowOrderCompatPlaceholder(TEST_ADDR);
  const v1Db = new DatabaseSync(dbPath);
  v1Db.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE apyx_exec_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE apyx_exec_config (id INTEGER PRIMARY KEY, config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE apyx_cow_orders (
      order_uid TEXT PRIMARY KEY, mode TEXT NOT NULL, side TEXT NOT NULL, tier_index INTEGER, position_id TEXT,
      owner TEXT NOT NULL, sell_token TEXT NOT NULL, buy_token TEXT NOT NULL, sell_amount_raw TEXT NOT NULL,
      buy_amount_raw TEXT NOT NULL, executed_sell_raw TEXT NOT NULL, executed_buy_raw TEXT NOT NULL,
      accounted_apx_raw TEXT NOT NULL, limit_price_usd REAL NOT NULL, anchor_cr_at_create REAL NOT NULL,
      discount_pct REAL, valid_to INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, cancel_requested_at INTEGER, error TEXT
    );
    CREATE TABLE apyx_positions (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, apx_qty_raw TEXT NOT NULL, apx_sold_raw TEXT NOT NULL,
      entry_usdc_raw TEXT NOT NULL, exit_usdc_raw TEXT NOT NULL, entry_avg_price_usd REAL NOT NULL, exit_avg_price_usd REAL,
      anchor_cr_at_entry REAL NOT NULL, hedge_ratio REAL NOT NULL, target_strc_qty TEXT NOT NULL,
      hedged_strc_qty TEXT NOT NULL, unwound_strc_qty TEXT NOT NULL, hedge_avg_price TEXT, unwind_avg_price TEXT,
      hedge_fee_usd REAL NOT NULL, realized_pnl_usd REAL, opened_at INTEGER NOT NULL, closed_at INTEGER,
      updated_at INTEGER NOT NULL, attention_reason TEXT
    );
    CREATE TABLE apyx_hedges (
      client_order_id TEXT PRIMARY KEY, position_id TEXT NOT NULL, mode TEXT NOT NULL, role TEXT NOT NULL,
      attempt INTEGER NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, position_side TEXT NOT NULL,
      reduce_only INTEGER NOT NULL, order_type TEXT NOT NULL, limit_price TEXT, qty TEXT NOT NULL,
      filled_qty TEXT NOT NULL, avg_price TEXT, fee_usd REAL, status TEXT NOT NULL, remote_id TEXT,
      sent_at INTEGER NOT NULL, ack_at INTEGER, error TEXT
    );
    CREATE TABLE apyx_approve_txs (
      tx_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, spender TEXT NOT NULL,
      amount_raw TEXT NOT NULL, nonce INTEGER NOT NULL, gas_limit TEXT NOT NULL, max_fee_per_gas TEXT NOT NULL,
      max_priority_fee_per_gas TEXT NOT NULL, worst_fee_wei TEXT NOT NULL, status TEXT NOT NULL,
      block_number INTEGER, block_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
    );
    CREATE TABLE apyx_commands (
      request_id TEXT PRIMARY KEY, subject TEXT NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL,
      rejection_code TEXT, reference_kind TEXT NOT NULL, reference_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      response_json TEXT NOT NULL, accepted_at INTEGER NOT NULL
    );
  `);
  const nowSec = 1_800_000_000;
  const now = nowSec * 1000;
  v1Db.prepare(`
    INSERT INTO apyx_cow_orders (
      order_uid, mode, side, tier_index, position_id, owner, sell_token, buy_token, sell_amount_raw, buy_amount_raw,
      executed_sell_raw, executed_buy_raw, accounted_apx_raw, limit_price_usd, anchor_cr_at_create, discount_pct,
      valid_to, status, created_at, updated_at, cancel_requested_at, error
    ) VALUES (?, 'live', 'buy_apx', 0, NULL, ?, ?, ?, '1000000000', '1100000000000000000000', '0', '0', '0', 0.909, 0.99, 8, ?, 'open', ?, ?, NULL, NULL)
  `).run(legacyOrder, TEST_ADDR, APYX_CONTRACTS.usdc.toLowerCase(), APYX_CONTRACTS.apxUsd.toLowerCase(), nowSec + 180, now, now);
  v1Db.prepare(`
    INSERT INTO apyx_positions (
      id, mode, status, apx_qty_raw, apx_sold_raw, entry_usdc_raw, exit_usdc_raw, entry_avg_price_usd, exit_avg_price_usd,
      anchor_cr_at_entry, hedge_ratio, target_strc_qty, hedged_strc_qty, unwound_strc_qty, hedge_avg_price, unwind_avg_price,
      hedge_fee_usd, realized_pnl_usd, opened_at, closed_at, updated_at, attention_reason
    ) VALUES ('v1-pos-1', 'live', 'hedged', '1000000000000000000000', '0', '900000000', '0', 0.9, NULL, 0.99, 0.8, '8', '8', '0', '100', NULL, 1, NULL, ?, NULL, ?, NULL)
  `).run(now, now);
  v1Db.prepare(`INSERT INTO apyx_hedges VALUES ('legacy-strc', 'v1-pos-1', 'live', 'hedge', 1, 'STRCUSDT', 'sell',
    'short', 0, 'LIMIT_IOC', '100', '8', '0', NULL, NULL, 'inflight', NULL, ?, NULL, NULL)`).run(now);
  v1Db.close();

  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet('0x6666666666666666666666666666666666666666666666666666666666666666').address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
  const snap = makeSnapshot({ now });
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '8' });
  const cow = makeFakeCow();

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  // 2) 验证 v1 数据无损保留且带上向后兼容默认值
  const migratedOrd = engine.store.getCowOrder(legacyOrder)!;
  assert.equal(migratedOrd.walletMode, 'eoa');
  assert.equal(migratedOrd.signingScheme, 'eip712');
  assert.equal(migratedOrd.vaultAddress, null);
  const migratedPos = engine.store.getPosition('v1-pos-1')!;
  assert.equal(migratedPos.walletMode, 'eoa');
  assert.equal(migratedPos.tradingAddress, null);
  assert.equal(migratedPos.binanceAccountKey, null);
  assert.equal(engine.store.getHedge('legacy-strc')?.binanceAccountKey, null);

  // 配置 Vault（模拟切换钱包）：禁止启动实盘且禁止用 Vault 卖出旧 EOA 持仓
  await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
  await engine.recoverOnBoot(new AbortController().signal);
  assert.equal(engine.stateView().liveReady, false);
  assert.equal(engine.store.getHedge('legacy-strc')?.status, 'inflight');
  assert.equal(bn.placed.length, 0);
  await assert.rejects(engine.unwindPosition({ requestId: 'cross-wallet-sell', positionId: 'v1-pos-1' }, 's1'), /无法从唯一原买单确认持仓钱包/);

  // 3) HTTP + 只读令牌对新路由 /vault/owner-calldata、/vault/emergency-pause、/vault/invalidate-orders 鉴权与功能核验
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'ro', scopes: ['public'] });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'vault-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: () => snap,
      history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    })]),
    tradeRequests: { apyx: apyxTradeRequests(engine) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const roRes = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(roRes.status, 403);

    const loginRes = await fetch(`${base}/login?token=vault-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { Cookie: cookie, 'X-Pa-Executor': '1', 'Content-Type': 'application/json' };
    const callRes = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'unpause' }),
    });
    assert.equal(callRes.status, 200);
    const callBody = await callRes.json() as { to: string; data: string };
    assert.equal(callBody.to, world.vaultAddress);
    assert.ok(callBody.data.startsWith('0x'));

    const bumpHttpRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/invalidate-orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'http-bump-epoch', confirmWallet: world.vaultAddress, mode: 'bump_epoch' }),
    });
    assert.equal(bumpHttpRes.status, 200);
    assert.equal((await world.getVaultStateView()).orderEpoch, 2n);
    const bumpStatusRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=vault-invalidate&requestId=http-bump-epoch`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(bumpStatusRes.status, 200);
    assert.equal(((await bumpStatusRes.json()) as { state: string }).state, 'accepted');
    await engine.tick(); // 核对确认 bump_epoch 交易以释放队列

    const emgRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/emergency-pause`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'http-emg-pause', confirmWallet: world.vaultAddress }),
    });
    assert.equal(emgRes.status, 200);
    const emgState = await emgRes.json() as { status: string; wallet: { pendingVaultTxs: unknown[] } };
    assert.equal(emgState.status, 'halted');
    assert.equal(emgState.wallet.pendingVaultTxs.length, 1);
    await engine.tick();
    assert.equal(engine.stateView().wallet.vault?.paused, true);

    const emgStatusRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=vault-emergency-pause&requestId=http-emg-pause`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(emgStatusRes.status, 200);
    const emgStatus = await emgStatusRes.json() as { state: string };
    assert.equal(emgStatus.state, 'accepted');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.drain();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

function signCowOrderCompatPlaceholder(ownerAddr: string): string {
  return `${'0x'}${'aa'.repeat(32)}${ownerAddr.slice(2).toLowerCase()}6b54f480`;
}

test('Red Team R1 回归 A：Vault 伪造 cancelled 禁 30s 误放行、0<ethWei<worstFeeWei（low_eth_gas）冻结与预言机超期/越界口径', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rt-p0-1-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
    cancelGraceMs: 30_000,
  });

  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.saveConfig({
      requestId: 'rt-cfg', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'rt-start', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) Vault 伪造 cancelled 绝不凭 30s 放行重挂，必须等链上 invalidated 或 validTo+60s 结清
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const t0 = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    cow.orders.get(t0.orderUid)!.status = 'cancelled';
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(t0.orderUid)?.status, 'canceling');

    now += 40_000; // 已超 30s cancelGraceMs，但仍在 validTo 内且未链上作废
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(t0.orderUid)?.status, 'canceling', '未经链上 invalidate 绝不可凭 30s 宽限置 canceled');
    assert.equal(cow.postCalls, 3, '不得在 30s 后误放行重挂同一档位');

    // 2) 0 < ethWei < worstFeeWei（eth_estimateGas 放行但 estimateEip1559Plan 报 low_eth_gas）须 fail-closed 冻结新开仓
    await world.setOperatorEthWei(1_000_000_000_000n); // 0.000001 ETH（>0 但不足 worstFeeWei）
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().liveReady, false);
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const alertCountAfterFirstFail = alerts.length;
    // 下一拍（仍在 60s 内，ETH 未增加）不重复告警、且阻断重挂
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(alerts.length, alertCountAfterFirstFail);

    // 订单自然到期+60s 结清后（已无活动单），仍保持 fail-closed 冻结新买单直至 ETH 补足
    const expSec = Math.max(...engine.stateView().activeOrders.map(o => o.validTo)) + 65;
    now = expSec * 1000;
    nowSec = expSec;
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 0);
    assert.equal(cow.postCalls, 3, '0<ethWei<worstFeeWei 撤单失败后即使旧单到期，未补 Gas 前绝不开新买单');

    // 补足 ETH 后再测试静态买价护栏（maxBuyPrice）拦截高价买单与 maxBuyPrice=0 阻断实盘
    await world.setOperatorEthWei(10n ** 18n);
    world.setGuardConfig({ ...DEFAULT_VAULT_GUARD_CONFIG, maxBuyPrice: 80_000_000n });
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.vault?.maxBuyPriceRaw, '80000000');
    assert.equal(engine.stateView().tierPreviews.filter(t => t.enabled).every(t => !t.vaultAllowed), true);
    assert.equal(cow.postCalls, 3, '所有档位高于静态 maxBuyPrice 护栏时绝不挂新单');

    world.setGuardConfig({ ...DEFAULT_VAULT_GUARD_CONFIG, maxBuyPrice: 0n });
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    await engine.tick();
    assert.equal(engine.stateView().liveReady, false);
    assert.equal(cow.postCalls, 3);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R1 回归 B：并发卖出互斥防双卖、recoverOnBoot 全量翻页+已成交孤儿单、expectedOwner 持久化校验、观察单 walletMode 与微尘卖出拦截', async () => {
  const OWNER_PK = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 97_020_000n },
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rt-p0-2-'));

  let rpcFail = true;
  let blockDelayResolve: () => void = () => {};
  let delayNextStateRead = false;
  const wrappedRpc: RpcClient = {
    async request(m, p) {
      if (rpcFail) throw new Error('rpc down during setup');
      return world.rpc.request(m, p);
    },
    async batch(calls) {
      if (rpcFail) throw new Error('rpc down during setup');
      if (delayNextStateRead && calls.some(c => c.method === 'eth_chainId')) {
        delayNextStateRead = false;
        await new Promise<void>(resolve => { blockDelayResolve = resolve; });
      }
      return world.rpc.batch(calls);
    },
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => wrappedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    // 1) setupWallet 指定 expectedOwner 时若 RPC 不可达必须强拒并回滚删除文件
    await assert.rejects(engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    }), /expectedOwner|RPC/);
    assert.equal(engine.stateView().wallet.configured, false);

    rpcFail = false;
    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    // expectedOwner 经 updateWalletRpc 保留并在本地文件中持久存在（停机态下更换 RPC）
    await engine.updateWalletRpc({ rpcUrl: 'http://127.0.0.1:8545' });
    const walletDisk = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'apyx-wallet.json'), 'utf8')) as { expectedOwner?: string };
    assert.equal(walletDisk.expectedOwner, OWNER_ADDR);

    // 观察模式即使配置了 Vault，模拟单也必须固定 walletMode='eoa'
    await engine.start({ requestId: 'obs-start', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.tick();
    assert.ok(engine.stateView().activeOrders.length > 0);
    assert.ok(engine.stateView().activeOrders.every(o => o.walletMode === 'eoa'));
    await engine.stop({ requestId: 'obs-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');

    // 2) 并发互斥测试：runTick 与 unwindPosition 同时进入 submitExitSellOrderForPosition 只能发出 1 笔卖单
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'conc-live', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    const concPosId = 'conc-pos-vault-1';
    engine.store.insertPosition({
      binanceAccountKey: TEST_BINANCE_KEY,
      id: concPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: (1000n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '900000000', exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '8',
      hedgedStrcQty: '8', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 1, realizedPnlUsd: null,
      openedAt: now - 10_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, concPosId, now);
    await world.mintApxToVault(1000n * 10n ** 18n);
    const sellCountBefore = [...cow.orders.values()].filter(o => o.sellToken === APYX_CONTRACTS.apxUsd.toLowerCase()).length;
    delayNextStateRead = true;
    const tickSellP = engine.tick();
    await new Promise(r => setTimeout(r, 20));
    const unwindP = engine.unwindPosition({ requestId: 'manual-unwind-conc', positionId: concPosId }, 's1');
    await new Promise(r => setTimeout(r, 20));
    blockDelayResolve();
    await Promise.all([tickSellP, unwindP]);
    const sellOrders = engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === concPosId);
    const sellCountAfter = [...cow.orders.values()].filter(o => o.sellToken === APYX_CONTRACTS.apxUsd.toLowerCase()).length;
    assert.equal(sellOrders.length, 1, '并发 tick 与手动 unwind 对同一持仓绝不能挂出两笔卖单');
    assert.equal(sellCountAfter, sellCountBefore + 1);

    // 微尘仓位（< 0.001 apxUSD）拦截卖出防除零失真
    const dustPosId = 'dust-pos-1';
    engine.store.insertPosition({
      binanceAccountKey: TEST_BINANCE_KEY,
      id: dustPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: '100000000000', apxSoldRaw: '0', entryUsdcRaw: '100', exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
      openedAt: now - 5_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, dustPosId, now);
    await assert.rejects(engine.unwindPosition({ requestId: 'dust-sell-err', positionId: dustPosId }, 's1'), /微尘量/);

    // 3) 翻页测试：55 笔历史单中第 2 页（offset>=50）含已成交孤儿单 -> recoverOnBoot 必须发现建 attention 并停机
    for (let i = 0; i < 53; i++) {
      const expired = historicalCowOrder(world.vaultAddress, nowSec - 100 - i, 1_000_000_000n, 1100n * 10n ** 18n);
      expired.status = 'expired';
      const uid = expired.uid;
      cow.orders.set(uid, expired);
      engine.store.insertCowOrder({
        orderUid: uid, mode: 'live', side: 'buy_apx', tierIndex: null, positionId: null,
        owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '1000000000', buyAmountRaw: (1100n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: expired.validTo, status: 'expired',
        createdAt: now - 100_000, updatedAt: now - 100_000, cancelRequestedAt: null, error: null,
        walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
    }
    const page2 = historicalCowOrder(world.vaultAddress, nowSec + 120, 500_000_000n, 560n * 10n ** 18n);
    await world.settle(page2);
    cow.orders.set(page2.uid, page2);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'halted', '第 2 页远端已成交孤儿单必须触发熔断');
    assert.ok(engine.stateView().activePositions.some(p => p.status === 'attention'), '第 2 页远端已成交孤儿单必须建立 attention 持仓');
  } finally {
    blockDelayResolve();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R2 回归：晚成交/孤儿 sell_apx 闭环、submitWork 不覆盖撤单、Vault tx 互斥锁、setupWallet 预检、在途原哈希保留、HTTP 校验与 1 wei 解锁防护', async () => {
  const OWNER_PK = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  const mismatchOwner = '0x3333333333333333333333333333333333333333';

  let now = 1_800_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({ ownerAddr, operatorAddr: opAddr, nowSec, deferReceipts: true });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r2-'));
  let blockPostOrder = false;
  let releasePostOrder: () => void = () => {};
  let failPostOrderAfterRelease: Error | null = null;
  let slowNextNonceMs = 0;
  let hideVaultBalance = false;
  let rejectBroadcastOnce = false;
  const settlementOverride = new Map<string, bigint>();
  const rpcCoder = AbiCoder.defaultAbiCoder();
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const harness = createHarness();
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.90, curveBuy: 0.905 });

  const cowWrapped: CowClient = {
    async postOrder(payload, uid, signal) {
      if (blockPostOrder) {
        await new Promise<void>(resolve => { releasePostOrder = resolve; });
      }
      if (failPostOrderAfterRelease) {
        const err = failPostOrderAfterRelease;
        failPostOrderAfterRelease = null;
        throw err;
      }
      return cow.client.postOrder(payload, uid, signal);
    },
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    listAccountOrders: (addr, opts, signal) => cow.client.listAccountOrders(addr, opts, signal),
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const matchSettlementOverride = (params: readonly unknown[]): unknown | undefined => {
    const callObj = params[0] as { to?: string; data?: string } | undefined;
    if (!callObj || String(callObj.to ?? '').toLowerCase() !== COW_CONTRACTS.settlement.toLowerCase()) return undefined;
    const data = String(callObj.data ?? '').toLowerCase();
    for (const [uid, amt] of settlementOverride) {
      if (data.includes(uid.slice(2).toLowerCase())) {
        return rpcCoder.encode(['uint256'], [amt]);
      }
    }
    return undefined;
  };

  const rpcWrapper: RpcClient = {
    async request(method, params, timeoutMs) {
      if (method === 'eth_getTransactionCount' && slowNextNonceMs > 0) {
        const ms = slowNextNonceMs;
        slowNextNonceMs = 0;
        await new Promise(r => setTimeout(r, ms));
      }
      if (method === 'eth_sendRawTransaction' && rejectBroadcastOnce) {
        rejectBroadcastOnce = false;
        throw new RpcError(-32602, 'insufficient funds for gas * price + value', undefined);
      }
      if (hideVaultBalance && method === 'eth_getBalance') {
        throw new Error('temporary rpc outage');
      }
      if (method === 'eth_call') {
        const ov = matchSettlementOverride(params);
        if (ov !== undefined) return ov;
      }
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls, timeoutMs) {
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      if (hideVaultBalance && calls.some(c => c.method === 'eth_getBalance' || (c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr))) {
        throw new Error('temporary rpc outage');
      }
      const mapped = new Array<RpcOutcome>(calls.length);
      const passthroughIdx: number[] = [];
      const passthroughCalls: RpcCall[] = [];
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!;
        if (c.method === 'eth_call') {
          const ov = matchSettlementOverride(c.params);
          if (ov !== undefined) {
            mapped[i] = { ok: true, result: ov };
            continue;
          }
        }
        passthroughIdx.push(i);
        passthroughCalls.push(c);
      }
      if (passthroughCalls.length > 0) {
        const res = await world.rpc.batch(passthroughCalls, timeoutMs);
        for (let j = 0; j < passthroughIdx.length; j++) {
          mapped[passthroughIdx[j]!] = res[j]!;
        }
      }
      return mapped;
    },
  };

  const openEngine = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => rpcWrapper,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  let engine = openEngine();

  try {
    // 2) [P1] setupWallet expectedOwner 失败时不得先写盘、设 this.wallet 或污染 bootRecovered
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, true);
    await assert.rejects(
      engine.setupWallet({
        ...world.binding, operatorPrivateKey: OP_PK, expectedOwner: mismatchOwner,
      }),
      /不一致/,
    );
    assert.equal(engine.stateView().wallet.configured, false, 'setupWallet 校验失败不得残留 this.wallet');
    assert.equal(engine.stateView().bootRecovered, true, 'setupWallet 预检失败不得污染 bootRecovered');
    assert.equal((await import('node:fs')).existsSync(join(dir, 'apyx-wallet.json')), false, 'setupWallet 校验失败不得写入磁盘');

    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });

    // 3) [P0] 晚成交 buy_apx（dismiss 后复跑 recoverOnBoot 不再重复停机）与孤儿 sell_apx（必须建 attention 阻塞实盘）
    const buySellRaw = 500_000_000n;
    const buyApxRaw = 550n * 10n ** 18n;
    const lateBuy = historicalCowOrder(world.vaultAddress, nowSec - 120, buySellRaw, buyApxRaw, false, OP_PK);
    const lateBuyUid = lateBuy.uid;
    engine.store.insertCowOrder({
      orderUid: lateBuyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: buySellRaw.toString(), buyAmountRaw: buyApxRaw.toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec - 120, status: 'unknown',
      createdAt: now - 200_000, updatedAt: now - 200_000, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    settlementOverride.set(lateBuyUid, buySellRaw);
    await engine.tick(); // 走 reconcileUnknownExpiredOnchain 发现链上 filledAmount > 0
    assert.equal(engine.stateView().status, 'halted');
    const lateBuyPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(lateBuyPos, 'buy_apx 晚成交须建立 attention 持仓');
    const updatedBuyOrder = engine.store.getCowOrder(lateBuyUid)!;
    assert.equal(updatedBuyOrder.status, 'attention');
    assert.equal(updatedBuyOrder.accountedApxRaw, '0', '只有链上卖量不能推断实际收到多少 apxUSD');
    assert.equal(updatedBuyOrder.executedBuyRaw, '0');
    assert.equal(lateBuyPos.apxQtyRaw, '0');

    await engine.dismissPosition({ requestId: 'dismiss-late-buy', positionId: lateBuyPos!.id, note: 'confirmed manually' }, 's1');
    // 复跑冷启动核对（此时 CoW API 已有相同明细），绝不能再进入循环 triggerHalt
    fillCowReport(lateBuy);
    cow.orders.set(lateBuyUid, lateBuy);
    // 重置 halted 到 stopped 模拟人工恢复后再次启动前冷启动扫描
    await engine.start({ requestId: 'clear-halt-1', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.stop({ requestId: 'clear-halt-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'stopped', '已人工核销的 buy_apx 晚成交复跑 recoverOnBoot 绝不能反复熔断');

    // 孤儿 sell_apx（无关联本地 position）：必须创建 attention 持仓阻止实盘启动，核销后才解除
    const sellApxRaw = 400n * 10n ** 18n;
    const sellUsdcRaw = 400_000_000n;
    const orphanSell = historicalCowOrder(world.vaultAddress, nowSec + 60, sellApxRaw, sellUsdcRaw, true, OP_PK);
    settlementOverride.set(orphanSell.uid, sellApxRaw);
    fillCowReport(orphanSell);
    const logRpc = rpcWrapper.request.bind(rpcWrapper);
    rpcWrapper.request = async (method, params, timeoutMs) => {
      if (method === 'eth_getLogs') {
        const block = await world.rpc.request('eth_getBlockByNumber', ['finalized', false]) as { number: string; hash: string };
        return logsForBlock([tradeLog(orphanSell, block.number, block.hash)], params[0] as Parameters<typeof logsForBlock>[1]);
      }
      return logRpc(method, params, timeoutMs);
    };
    cow.orders.set(orphanSell.uid, orphanSell);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'halted');
    const orphanSellPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(orphanSellPos, '孤儿已成交 sell_apx 必须创建 attention 持仓');
    assert.equal(orphanSellPos!.apxSoldRaw, sellApxRaw.toString());
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('待人工核对')));
    await assert.rejects(engine.dismissPosition({ requestId: 'dismiss-orphan-sell', positionId: orphanSellPos!.id }, 's1'), { code: 'open_orders' });
    await engine.dismissPosition({ requestId: 'dismiss-reviewed-orphan-sell', positionId: orphanSellPos!.id,
      force: true, note: '已人工核对孤儿卖单的原钱包收款及交易所敞口' }, 's1');
    assert.match(engine.store.getPosition(orphanSellPos!.id)?.attentionReason ?? '', /退出卖单终局收付待核.*人工核对孤儿卖单/);
    await engine.start({ requestId: 'clear-halt-2', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.stop({ requestId: 'clear-halt-2-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'stopped', '核销孤儿 sell_apx 后复跑 recoverOnBoot 不再反复停机');

    // 4) [P2] HTTP exactKeys、uint256 溢出、畸形 orderUid 均须返回 400（不得 500/502）
    const readTokens = createReadTokens({ dir });
    const server = createExecutorServer({
      executor: harness.ex,
      accessToken: 'apyx-r2-login',
      readTokens,
      moduleHttp: registerModuleHttp([apyxHttp({
        view: () => snap,
        history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
        refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
        exec: engine,
      })]),
      tradeRequests: { apyx: apyxTradeRequests(engine) },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const loginRes = await fetch(`${base}/login?token=apyx-r2-login`, { redirect: 'manual' });
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      const resetExtra = await fetch(`${base}/api/apyx/exec/wallet/reset`, {
        method: 'POST', headers, body: JSON.stringify({ confirm: world.vaultAddress, extra: 1 }),
      });
      assert.equal(resetExtra.status, 400, '/wallet/reset 传多余键必须返回 400');

      for (const eoaBody of [{ mode: 'eoa', privateKey: TEST_PK }, { privateKey: TEST_PK }]) {
        const eoaSetup = await fetch(`${base}/api/apyx/exec/wallet/setup`, {
          method: 'POST', headers, body: JSON.stringify(eoaBody),
        });
        assert.equal(eoaSetup.status, 400, 'EOA 热钱包录入必须被 HTTP 层拒绝');
        assert.match(await eoaSetup.text(), /eoa_setup_removed/);
      }
      assert.equal(engine.stateView().wallet.mode, 'vault', '被拒绝的 EOA 录入不得改动已绑定的金库');
      assert.equal(engine.stateView().wallet.vaultAddress?.toLowerCase(), world.vaultAddress.toLowerCase());

      const calldataExtra = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'pause', bogus: true }),
      });
      assert.equal(calldataExtra.status, 400, '/vault/owner-calldata 传多余键必须返回 400');

      const overflowWei = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'withdrawETH', to: ownerAddr, amountWei: (1n << 256n).toString() }),
      });
      assert.equal(overflowWei.status, 400, 'withdrawETH >= 2^256 必须返回 400 而非 500');

      const overflowToken = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'withdrawToken', tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amountRaw: (1n << 256n).toString() }),
      });
      assert.equal(overflowToken.status, 400, 'withdrawToken >= 2^256 必须返回 400 而非 500');

      const badCalldataUid = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'invalidateOrders', orderUids: ['0x1234'] }),
      });
      assert.equal(badCalldataUid.status, 400, 'owner-calldata 畸形 orderUid 必须返回 400');

      const badInvRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/invalidate-orders`, {
        method: 'POST', headers,
        body: JSON.stringify({
          requestId: '44444444-4444-4444-8444-444444444444',
          confirmWallet: world.vaultAddress,
          mode: 'orders',
          orderUids: ['0xbaduid'],
        }),
      });
      assert.equal(badInvRes.status, 400, '/vault/invalidate-orders 畸形 orderUid 必须返回 400 而非 502');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      harness.dispose();
    }

    // 5) [P1] submitWork await postOrder 期间并发 emergencyCancel -> 失败不得覆盖 canceling 与 cancelRequestedAt
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'r2-live-1', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    blockPostOrder = true;
    const tickRaceP = engine.tick();
    await new Promise(r => setTimeout(r, 25));
    const preparedOrder = engine.store.listTrackingCowOrders('live')[0]!;
    assert.ok(preparedOrder && preparedOrder.status === 'prepared');
    await engine.emergencyCancel({ requestId: 'r2-emg-race' }, 's1');
    const afterEmergency = engine.store.getCowOrder(preparedOrder.orderUid)!;
    assert.equal(afterEmergency.status, 'canceling');
    const savedCancelAt = afterEmergency.cancelRequestedAt;
    assert.ok(savedCancelAt !== null);

    // 释放并发中的 postOrder 并注入 400 拒绝：绝不能把 canceling/cancelRequestedAt 改回 rejected
    blockPostOrder = false;
    failPostOrderAfterRelease = new Error('late rejection should not overwrite canceling');
    releasePostOrder();
    await tickRaceP;
    const afterLateFail = engine.store.getCowOrder(preparedOrder.orderUid)!;
    assert.equal(afterLateFail.status, 'canceling', 'submitWork catch 不得覆盖已转入 canceling 的订单');
    assert.equal(afterLateFail.cancelRequestedAt, savedCancelAt, 'submitWork catch 不得清空 cancelRequestedAt');

    // 先结清这笔在途交易与订单，再测试并发锁。
    await world.minePending();
    await engine.tick();
    now += 1000;
    await engine.tick();

    // 重新切入 live running 验证 vaultEmergencyPause 节点拒收不改 status='halted'，且并发锁防撞 nonce
    await engine.start({
      requestId: 'r2-live-2', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    rejectBroadcastOnce = true;
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'r2-vault-pause-reject', confirmWallet: world.vaultAddress }, 's1'),
      /拒绝|tx_rejected|insufficient funds/,
    );
    assert.equal(engine.stateView().status, 'running', 'vaultEmergencyPause 节点拒收未上链时绝不得误改 status=halted');

    // 6) [P1] tick 撤单与 vaultEmergencyPause 严格互斥不撞 nonce
    const stuckUid = `0x${'78'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 300).toString(16).padStart(8, '0')}`;
    engine.store.insertCowOrder({
      orderUid: stuckUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: '500000000', buyAmountRaw: (550n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec + 300, status: 'canceling',
      createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    const callsBeforeLock = world.broadcastVaultCalls.length;
    slowNextNonceMs = 40;
    const lockTickP = engine.tick();
    await new Promise(r => setTimeout(r, 10));
    const emgPauseConcurrent = engine.vaultEmergencyPause({
      requestId: 'r2-vault-pause-conc', confirmWallet: world.vaultAddress,
    }, 's1');
    const emgErr = await emgPauseConcurrent.then(() => null, (e: unknown) => e);
    await lockTickP;
    assert.ok(emgErr, '并发进入 vaultTxQueue 后发现已有在途 invalidate tx 须拒绝 vaultEmergencyPause 防撞 nonce');
    assert.equal(world.broadcastVaultCalls.length, callsBeforeLock + 1, '互斥锁保证仅发出 1 笔链上风控交易');
    assert.equal(engine.stateView().status, 'running', '并发冲突被拒后不得改写 status=halted');

    // 结清当前在途交易与停止会话时的全撤交易。
    const pendingV = engine.store.listPendingVaultTxs()[0]!;
    assert.ok(pendingV);
    await world.minePending();
    await engine.tick();
    await engine.stop({ requestId: 'r2-stop-before-reset', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await world.minePending();
    await engine.tick();

    // 7) [P3] onchainWallet === null 时失败不得设阈值 '0' 让 1 wei 解锁，且 status='running' tick 即使不进时钟也须强刷钱包状态
    now += 125_000;
    world.setTimestamp(Math.floor(now / 1000));
    // 已验证绑定在磁盘上。服务重启时 RPC 不通，内存尚无链上余额。
    await engine.drain();
    hideVaultBalance = true;
    engine = openEngine();
    assert.equal(engine.stateView().wallet.onchain, null, '验证 onchainWallet 初始为空');
    await engine.recoverOnBoot(new AbortController().signal);
    await world.setOperatorEthWei(0n);
    hideVaultBalance = false;
    // 用带临时断连的 RPC：planVaultOperatorTx 抛错后 refreshWalletOnchainState 仍维持 onchainWallet=null，从而走入 fallback 阈值分支
    const fakeNoBalOrderUid = `0x${'9a'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 400).toString(16).padStart(8, '0')}`;
    engine.store.insertCowOrder({
      orderUid: fakeNoBalOrderUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: '500000000', buyAmountRaw: (550n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec + 400, status: 'canceling',
      createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    hideVaultBalance = true;
    await (engine as unknown as {
      executeVaultOperatorTx: (a: { kind: 'emergency_pause' }, o: { reason: string; signal: AbortSignal; throwOnError?: boolean }) => Promise<unknown>;
    }).executeVaultOperatorTx({ kind: 'emergency_pause' }, { reason: 'test', signal: new AbortController().signal, throwOnError: false }).catch(() => undefined);
    (engine as unknown as { handleVaultTxFailure: (e: unknown, k: 'emergency_pause') => string }).handleVaultTxFailure(
      new Error('insufficient funds for gas'), 'emergency_pause',
    );
    // 先仅打 1 wei（<< minEthGas），绝不可解除冻结
    hideVaultBalance = false;
    await world.setOperatorEthWei(1n);
    now += 15_000;
    await engine.tick(); // 缺 Gas 失败态按 15s 快速窗口刷新，读到 ethWei=1 仍继续保持 blocker
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('撤单因 Operator ETH')), '1 wei 尘埃绝不得解除 Vault ETH 失败冻结');
    // 补足 1 ETH 后满 15s 快速恢复窗口即可刷新并解除该失败冻结
    await world.setOperatorEthWei(10n ** 18n);
    now += 15_000;
    await engine.tick();
    assert.equal(engine.stateView().liveBlockers.some(b => b.includes('撤单因 Operator ETH')), false, '补充足额 ETH 后满 15s 快速恢复窗口应刷新并解除冻结');

    // 验证 status='running' 时 20s 内复用缓存省 RPC，满 20s 自动刷新链上余额
    engine.store.updateCowOrder({ ...engine.store.getCowOrder(fakeNoBalOrderUid)!, status: 'canceled', updatedAt: now });
    await engine.start({
      requestId: 'r2-live-poll', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await world.setOperatorEthWei(5n * 10n ** 17n);
    now += 5_000;
    await engine.tick();
    assert.equal(engine.stateView().wallet.onchain?.ethWei, (10n ** 18n).toString(), 'status=running 时未满 20s 节流间隔应复用缓存不重打钱包 RPC');
    now += 15_000;
    await engine.tick();
    assert.equal(engine.stateView().wallet.onchain?.ethWei, (5n * 10n ** 17n).toString(), 'status=running 时满 20s 须自动刷新链上余额');

    // 交易池长时间查无、nonce 仍可使用时，保留原记录与人工核对入口。
    await engine.stop({ requestId: 'r2-finish-before-receipts', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await world.minePending();
    await engine.tick();
    const ghostTxHash = '0x' + 'ee'.repeat(32);
    engine.store.insertVaultTx({
      txHash: ghostTxHash, vaultAddress: world.vaultAddress, operatorAddress: opAddr,
      kind: 'invalidate_orders', orderUids: [], nonce: 99,
      gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
      status: 'prepared', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: 'ghost-prepared',
    });
    const ghostSentHash = '0x' + 'ed'.repeat(32);
    engine.store.insertVaultTx({
      txHash: ghostSentHash, vaultAddress: world.vaultAddress, operatorAddress: opAddr,
      kind: 'bump_epoch', orderUids: [], nonce: 101,
      gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: 'ghost-sent',
    });
    const ghostApproveHash = '0x' + 'ef'.repeat(32);
    engine.store.insertApproveTx({
      txHash: ghostApproveHash, owner: opAddr, token: 'USDC', spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
      amountRaw: '1000000', nonce: 100, gasLimit: '60000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '120000000000000',
      status: 'prepared', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
    });
    now += 125_000;
    await engine.tick();
    assert.deepEqual(engine.store.listPendingApproveTxs().map(tx => tx.txHash), [ghostApproveHash]);
    assert.deepEqual(new Set(engine.store.listPendingVaultTxs().map(tx => tx.txHash)), new Set([ghostTxHash, ghostSentHash]));
    assert.match(engine.store.listPendingApproveTxs()[0]!.error!, /原哈希/);
    assert.match(engine.store.listPendingVaultTxs()[0]!.error!, /更换主网 RPC/);
    await engine.updateWalletRpc({ rpcUrl: 'https://archive.example.invalid' });
    await engine.tick();
    assert.equal(engine.stateView().wallet.rpcHost, 'archive.example.invalid');
    assert.equal(engine.store.listPendingApproveTxs()[0]!.txHash, ghostApproveHash);
  } finally {
    releasePostOrder();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R3 回归：walletEpoch 代际隔离防止在途 runRecoverOnBoot / refreshWalletOnchainState 回写已更换/移除钱包', async () => {
  const OWNER_PK = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  let now = 1_800_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({ ownerAddr, operatorAddr: opAddr, nowSec });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-epoch-'));
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.95, curveBuy: 0.955 });
  const cow = makeFakeCow();
  const listAccountOrdersAddrs: string[] = [];
  let failNextCowList = false;
  const heldCowLists = new Map<string, Promise<void>>();
  const releaseCowLists = new Map<string, (err?: Error) => void>();
  const holdNextCowList = (addr: string) => {
    const key = addr.toLowerCase();
    heldCowLists.set(key, new Promise<void>((resolve, reject) => {
      releaseCowLists.set(key, (err?: Error) => {
        heldCowLists.delete(key);
        releaseCowLists.delete(key);
        if (err) reject(err);
        else resolve();
      });
    }));
  };

  let pauseQuery = false;
  let releaseQuery: () => void = () => {};
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const bnWrapped: VenueConnector = {
    ...fakeBn.connector,
    async query(binding, order, options) {
      if (pauseQuery) {
        await new Promise<void>(resolve => { releaseQuery = resolve; });
      }
      const remoteId = order.clientOrderId === 'hedge-stale-epoch-2' ? 'bn-stale-2' : 'bn-stale-1';
      assert.equal(options.remoteId, remoteId);
      return {
        clientOrderId: order.clientOrderId,
        remoteId,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        filledQuantity: order.quantity,
        averagePrice: '100.00',
        status: 'filled',
        terminal: true,
        updatedAt: now,
      };
    },
  };

  let deferRpcOutcome: { ok: boolean; err?: Error } | null = null;
  let holdNextBalance = false;
  let resolveHeldBalance: (outcome: { ok: boolean; err?: Error }) => void = () => {};
  const rpcWrapped: RpcClient = {
    async request(method, params, timeoutMs) {
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls, timeoutMs) {
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      if (holdNextBalance && calls.some(c => c.method === 'eth_getBalance' || (c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr))) {
        holdNextBalance = false;
        deferRpcOutcome = await new Promise<{ ok: boolean; err?: Error }>(resolve => { resolveHeldBalance = resolve; });
        if (!deferRpcOutcome.ok) throw deferRpcOutcome.err ?? new Error('stale rpc error');
      }
      return world.rpc.batch(calls, timeoutMs);
    },
  };

  const cowWrapped: CowClient = {
    postOrder: (payload, uid, signal) => cow.client.postOrder(payload, uid, signal),
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    async listAccountOrders(addr, opts, signal) {
      const addrLower = addr.toLowerCase();
      listAccountOrdersAddrs.push(addrLower);
      const waitP = heldCowLists.get(addrLower);
      if (waitP) await waitP;
      if (failNextCowList) {
        failNextCowList = false;
        throw new Error('cow temporary unreachable');
      }
      return cow.client.listAccountOrders(addr, opts, signal);
    },
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bnWrapped,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => rpcWrapped,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    // 1) 在途 runRecoverOnBoot 挂起期间完成 setupWallet：旧恢复完成后 bootRecovered 仍须为 false，且 start('live') 必须重跑针对新钱包的 recoverOnBoot
    const closedPosId = 'epoch-closed-pos-1';
    engine.store.insertPosition({
      binanceAccountKey: TEST_BINANCE_KEY,
      id: closedPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'closed', apxQtyRaw: (100n * 10n ** 18n).toString(), apxSoldRaw: (100n * 10n ** 18n).toString(),
      entryUsdcRaw: '90000000', exitUsdcRaw: '95000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.95,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0.8', hedgedStrcQty: '0.8', unwoundStrcQty: '0.8',
      hedgeAvgPrice: '100', unwindAvgPrice: '100', hedgeFeeUsd: 0.1, realizedPnlUsd: 4.9,
      openedAt: now - 10_000, closedAt: now - 5_000, updatedAt: now - 5_000, attentionReason: null,
    });
    engine.store.insertHedge({
      binanceAccountKey: TEST_BINANCE_KEY,
      clientOrderId: 'hedge-stale-epoch-1', positionId: closedPosId, mode: 'live', role: 'hedge', attempt: 1,
      symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: '0.8', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: 'bn-stale-1',
      sentAt: now - 8_000, ackAt: null, error: null,
    });

    pauseQuery = true;
    const staleRecoverP = (engine as unknown as {
      runRecoverOnBoot: (signal: AbortSignal) => Promise<void>;
    }).runRecoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    pauseQuery = false;
    releaseQuery();
    await staleRecoverP;

    assert.equal(engine.stateView().bootRecovered, false, '旧代次 runRecoverOnBoot 结束绝不得把新钱包 bootRecovered 置为 true');
    failNextCowList = true;
    await assert.rejects(
      engine.start({
        requestId: 'r3-live-must-recover', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      /冷启动核对尚未完成/,
      'start(live) 必须针对新钱包重跑 recoverOnBoot（新 walletEpoch）而非跳过',
    );
    assert.ok(listAccountOrdersAddrs.includes(world.vaultAddress), '新一轮 recoverOnBoot 必须查询新 Vault 地址挂单');

    await engine.start({
      requestId: 'r3-live-pass', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    assert.equal(engine.stateView().bootRecovered, true);
    await engine.stop({ requestId: 'r3-live-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');

    // 2A) 在途 refreshWalletOnchainState 挂起期间执行 resetWallet：旧 RPC 晚到成功绝不得写回 onchainWallet / onchainVault
    holdNextBalance = true;
    const staleRefreshOkP = (engine as unknown as {
      refreshWalletOnchainState: (signal: AbortSignal, force: boolean) => Promise<void>;
    }).refreshWalletOnchainState(new AbortController().signal, true);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: world.vaultAddress });
    resolveHeldBalance({ ok: true });
    await staleRefreshOkP;

    assert.equal(engine.stateView().wallet.configured, false);
    assert.equal(engine.stateView().wallet.onchain, null, 'resetWallet 后旧 RPC 晚到成功绝不得写回 onchainWallet');
    assert.equal(engine.stateView().wallet.vault, null, 'resetWallet 后旧 RPC 晚到成功绝不得写回 onchainVault');
    assert.equal(engine.stateView().wallet.onchainError, null);

    // 2B) recoverOnBoot 等待方遇到 setupWallet 变更 walletEpoch 后应自动按新代次重跑收敛；随后 updateWalletRpc 后旧 RPC 晚到抛错绝不得污染 onchainError
    engine.store.insertHedge({
      binanceAccountKey: TEST_BINANCE_KEY,
      clientOrderId: 'hedge-stale-epoch-2', positionId: closedPosId, mode: 'live', role: 'hedge', attempt: 1,
      symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: '0.8', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: 'bn-stale-2',
      sentAt: now - 4_000, ackAt: null, error: null,
    });
    const listCountBeforeConverge = listAccountOrdersAddrs.length;
    pauseQuery = true;
    const recConvergeP = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));
    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    pauseQuery = false;
    releaseQuery();
    await recConvergeP;
    assert.equal(engine.stateView().bootRecovered, true, 'recoverOnBoot 等待方跨 walletEpoch 变更后必须自动按新代次重跑收敛');
    assert.ok(listAccountOrdersAddrs.length > listCountBeforeConverge, '跨代次收敛后必须重查新 Vault 远端挂单');
    holdNextBalance = true;
    const staleRefreshErrP = (engine as unknown as {
      refreshWalletOnchainState: (signal: AbortSignal, force: boolean) => Promise<void>;
    }).refreshWalletOnchainState(new AbortController().signal, true);
    await new Promise(r => setTimeout(r, 20));

    await engine.updateWalletRpc({ rpcUrl: 'https://eth.llamarpc.com' });
    resolveHeldBalance({ ok: false, err: new Error('stale rpc timeout 504') });
    await staleRefreshErrP;

    assert.equal(engine.stateView().wallet.onchainError, null, '旧代次 refreshWalletOnchainState 晚到报错绝不得覆盖新 RPC 状态');
    assert.ok(engine.stateView().wallet.onchain !== null, '新 RPC 已成功读取的 onchain 状态必须保持 intact');
    assert.ok(engine.stateView().wallet.vault !== null);

    // 3) 双调用方接力分支（bootRecoveryPromise !== p）：p1(old) 先挂起 -> setupWallet(new) -> p2=start(live) 发起 epoch=new -> 释放 p1 等 p2 -> p2 成功/失败后 p1 均直接 break 不重复运行
    await engine.resetWallet({ confirm: world.vaultAddress });
    const runRecoverEpochs: number[] = [];
    const engineInternal = engine as unknown as {
      walletEpoch: number;
      runRecoverOnBoot: (s: AbortSignal, e?: number) => Promise<void>;
    };
    const origRunRecover = engineInternal.runRecoverOnBoot.bind(engine);
    engineInternal.runRecoverOnBoot = async (s, e) => {
      runRecoverEpochs.push(e ?? engineInternal.walletEpoch);
      return origRunRecover(s, e);
    };

    // 3A) p2 在新代次成功：p1 等待 p2 完成后直接 break，绝不在实盘运行后复跑 epoch=new 覆盖 bootRecovered
    await engine.setupWallet({ privateKey: OTHER_PK });
    const e1 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p1 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    const e2 = engineInternal.walletEpoch;
    const vaultListStartA = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p2 = engine.start({
      requestId: 'r4-handoff-ok', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    releaseCowLists.get(OTHER_ADDR)?.();
    await new Promise(r => setTimeout(r, 20));
    releaseCowLists.get(world.vaultAddress)?.();
    await Promise.all([p1, p2]);

    assert.equal(engine.stateView().bootRecovered, true);
    assert.equal(engine.stateView().status, 'running');
    assert.deepEqual(runRecoverEpochs, [e1, e2], '双调用方接力成功后 runRecoverOnBoot 只能执行 [oldEpoch, newEpoch] 各 1 次');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartA,
      1,
      '接力成功后不得对新 Vault 重复发第 2 次 listAccountOrders',
    );

    // 3B) p2 在新代次失败：p1 唤醒见 walletEpoch === awaitedEpoch 同样直接 break，绝不无意义重撞同一失败
    await engine.stop({ requestId: 'r4-stop-before-3b', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.resetWallet({ confirm: world.vaultAddress });
    runRecoverEpochs.length = 0;

    await engine.setupWallet({ privateKey: OTHER_PK });
    const e3 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p3 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    const e4 = engineInternal.walletEpoch;
    const vaultListStartB = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p4 = engine.start({
      requestId: 'r4-handoff-fail', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    releaseCowLists.get(OTHER_ADDR)?.();
    await new Promise(r => setTimeout(r, 20));
    releaseCowLists.get(world.vaultAddress)?.(new Error('cow 503 during handoff'));

    await assert.rejects(p4, /冷启动核对尚未完成/);
    await p3;

    assert.equal(engine.stateView().bootRecovered, false);
    assert.deepEqual(runRecoverEpochs, [e3, e4], '双调用方接力失败后 p1 唤醒也必须直接 break，绝不重复触发 e4');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartB,
      1,
      '接力失败后不得对新 Vault 重复发第 2 次 listAccountOrders',
    );

    // 3C) 已中止信号调用 recoverOnBoot 不得悬置 bootRecoveryPromise；且 mode='live' && !bootRecovered 时 runTick 必须直接拦截返回
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    await engine.recoverOnBoot(abortedCtrl.signal);
    assert.equal((engineInternal as unknown as { bootRecoveryPromise: unknown }).bootRecoveryPromise, null, 'aborted 信号不得留下悬置 bootRecoveryPromise');

    // 3B 后引擎仍处于 mode='live'、bootRecovered=false；注入 CoW 失败，tick() 须在 runTick 兜底拦截返回而不发挂单或误标 bootRecovered
    assert.equal(engine.stateView().mode, 'live');
    assert.equal(engine.stateView().bootRecovered, false);
    const postsBeforeBlockedTick = cow.postCalls;
    failNextCowList = true;
    await engine.tick();
    assert.equal(engine.stateView().bootRecovered, false);
    assert.equal(cow.postCalls, postsBeforeBlockedTick, 'mode=live 且 !bootRecovered 时 runTick 必须早退拦截');

    // 3D) 错序失败：新代次 p6 在旧代次 p5 醒来前先失败并清空 bootRecoveryPromise，lastAttemptedRecoveryEpoch 须阻止 p5 醒来后重跑 e6
    await engine.resetWallet({ confirm: world.vaultAddress });
    runRecoverEpochs.length = 0;
    await engine.setupWallet({ privateKey: OTHER_PK });
    const e5 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p5 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      ...world.binding, operatorPrivateKey: OP_PK,
    });
    const e6 = engineInternal.walletEpoch;
    const vaultListStartD = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p6 = engine.start({
      requestId: 'r5-out-of-order-fail', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    // 先拒绝 p6 并等其完全结束，再释放 p5：p5 见 lastAttemptedRecoveryEpoch === walletEpoch 必须直接 break
    releaseCowLists.get(world.vaultAddress)?.(new Error('cow 503 fast fail'));
    await assert.rejects(p6, /冷启动核对尚未完成/);
    releaseCowLists.get(OTHER_ADDR)?.();
    await p5;

    assert.equal(engine.stateView().bootRecovered, false);
    assert.deepEqual(runRecoverEpochs, [e5, e6], '错序失败场景下 p5 唤醒后绝不能重复跑第 2 次 e6');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartD,
      1,
      '错序失败下新 Vault listAccountOrders 也只允许调用 1 次',
    );
  } finally {
    pauseQuery = false;
    releaseQuery();
    resolveHeldBalance({ ok: true });
    for (const rel of [...releaseCowLists.values()]) rel();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('通用金库 Owner Calldata 校验与 R3 安全护栏回归（P1-1 链上篡改/撤权熔断、P1-2 绑定与发单强校验、P2-2/P2-3 与全路径 L207 吊销）', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  const vaultAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  // 1) buildVaultOwnerCalldata 严格校验：人类可读金额、18位 apxUSD、互斥字段、重复价位键、废除别名与 UID 去重
  const usdcIface = new Interface(['function transfer(address to, uint256 amount)']);
  const dep = buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1234.56' });
  assert.equal(dep.to, APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(dep.data, usdcIface.encodeFunctionData('transfer', [vaultAddr, 1_234_560_000n]).toLowerCase());
  assert.throws(() => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '0' }), /大于 0/);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '10000001' }), /不超过单次上限/);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1.1234567' }), /小数位数/);

  const wUsdc = buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amount: '250.5',
  });
  const wUsdcRaw = buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amountRaw: '250500000',
  });
  assert.equal(wUsdc.data, wUsdcRaw.data);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amount: '10', amountRaw: '10000000',
  }), /不能同时传入/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amount: 100, amountRaw: '1',
  }), /须为字符串|不能同时传入/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: '0x1234567890123456789012345678901234567890', to: ownerAddr, amount: '10',
  }), /请传入最小单位整数/);
  const apxWd = buildVaultOwnerCalldata({
    action: 'withdrawToken', vaultAddress: vaultAddr, tokenAddress: APYX_CONTRACTS.apxUsd, to: ownerAddr, amount: '1.123456789012345678',
  });
  assert.ok(apxWd.data.endsWith(BigInt('1123456789012345678').toString(16).padStart(64, '0')));

  const wEth = buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountEth: '0.125' });
  const wEthRaw = buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountWei: '125000000000000000' });
  assert.equal(wEth.data, wEthRaw.data);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountEth: '0.1', amountWei: '1' }), /不能同时传入/);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountEth: 1, amountWei: '1' }), /须为字符串|不能同时传入/);

  assert.throws(() => buildVaultOwnerCalldata({ action: 'deploy', vaultAddress: vaultAddr }), /不支持/);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'invalidateCowOrders', vaultAddress: vaultAddr, orderUids: [`0x${'11'.repeat(56)}`] }), /不支持/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'setGuardConfig', vaultAddress: vaultAddr, guardConfig: { unknownGuardField: 1 },
  }), /未支持字段/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'setGuardConfig', vaultAddress: vaultAddr, guardConfig: { maxBuyPrice: '0.92', maxBuyPriceRaw: '92000000' },
  }), /不能同时传入/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'setGuardConfig', vaultAddress: vaultAddr, guardConfig: { minSellPrice: '0.94', minSellPriceRaw: '94000000' },
  }), /不能同时传入/);

  const dupUid = `0x${'ab'.repeat(32)}${vaultAddr.slice(2)}6b54f480`;
  const invDedup = buildVaultOwnerCalldata({
    action: 'invalidateOrders', vaultAddress: vaultAddr, orderUids: [dupUid, dupUid.toUpperCase()],
  });
  const invSingle = buildVaultOwnerCalldata({
    action: 'invalidateOrders', vaultAddress: vaultAddr, orderUids: [dupUid],
  });
  assert.equal(invDedup.data, invSingle.data, 'invalidateOrders 须对大小写等价的重复 orderUid 去重');

  // 2) P1-1 / P1-2 / P2-2 / P2-3 / 全路径 L207 实盘安全护栏测试
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
  const world = await createVmVaultWorld({
    ownerAddr,
    operatorAddr: opAddr,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 94_000_000n },
  });
  await world.mintApxToVault(1000n * 10n ** 18n);
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const bn = makeFakeBinance(bnState);
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-privacy-guards-'));
  let failSetupRpc = true;
  const wrappedRpc: RpcClient = {
    async request(m, p, t) {
      if (failSetupRpc) throw new Error('rpc unreachable');
      return world.rpc.request(m, p, t);
    },
    async batch(calls, t) {
      if (failSetupRpc) throw new Error('rpc unreachable');
      return world.rpc.batch(calls, t);
    },
  };
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => wrappedRpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    // P1-2a：不传 expectedOwner 报 400 invalid_owner_address；传完整配置但 RPC 故障时必须 502 fail-closed 拒绑且不写盘
    await assert.rejects(
      engine.setupWallet({
        mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress,
        expectedCodeHash: world.expectedCodeHash, domainName: world.domainName, domainVersion: world.domainVersion,
      }),
      { code: 'invalid_owner_address' },
    );
    await assert.rejects(
      engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK }),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 502 && (err as { code?: string }).code === 'rpc_unavailable',
    );
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false);

    failSetupRpc = false;
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);

    // P1-1a：运行中遇到瞬时 RPC 错误（eth_getCode 503）绝不误停机（保留 running + blockReason）
    await engine.start({
      requestId: 'r3-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    world.setCodeError(new Error('upstream 503 timeout'));
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'running', '瞬时 eth_getCode 报错不得触发误熔断');
    assert.ok(engine.stateView().blockReason, '瞬时错误应阻塞发单');
    world.setCodeError(null);

    // P1-1b：运行中检测到 codeHashMismatch -> 立即熔断停机并告警
    world.setMockCodeHex('0x600260005260206000f3');
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted', '运行中 codeHashMismatch 必须立刻熔断');
    assert.ok(alerts.some(a => a.includes('代码指纹') || a.includes('expectedCodeHash')));

    // P1-2b：代码指纹失配时执行 Operator 链上风控交易（vaultEmergencyPause / planVaultOperatorTx）必须 409 vault_code_mismatch 拒签
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'r3-pause-bad-code', confirmWallet: world.vaultAddress }, 's1'),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'vault_code_mismatch',
    );
    await assert.rejects(
      planVaultOperatorTx(world.rpc, world.vaultAddress, opAddr, world.expectedCodeHash, { kind: 'emergency_pause' }),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'vault_code_mismatch',
    );

    // 恢复正常代码并重启 -> P1-1c：运行中检测到 codeMissing ('0x') -> 立即熔断
    world.setMockCodeHex(TEST_VAULT_RUNTIME_CODE);
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.start({
      requestId: 'r3-start-2', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    world.setMockCodeHex('0x');
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted', '运行中 codeMissing (0x) 必须立刻熔断');

    // 恢复代码并重启 -> P1-1d：运行中 Operator 被撤权导致 getState() NotAuthorized revert -> stateReadUnauthorized 立刻熔断
    world.setMockCodeHex(TEST_VAULT_RUNTIME_CODE);
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.start({
      requestId: 'r3-start-3', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await world.setVaultOperator(ZERO_ADDR);
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted', '运行中 getState() 权限撤回（stateReadUnauthorized）必须立刻熔断');
    await world.setVaultOperator(opAddr);

    // P2-2（第二轮复审）：低 ETH（< minEthGas）绝不得掩盖确定性 codeHashMismatch 熔断停机
    await world.setOperatorEthWei(0n);
    world.setMockCodeHex(TEST_VAULT_RUNTIME_CODE);
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.saveConfig({
      requestId: 'r3-cfg-min-eth-0', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');
    await engine.start({
      requestId: 'r3-start-low-eth', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.saveConfig({
      requestId: 'r3-cfg-min-eth-hi', expectedRevision: 2,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0.5 },
    }, 's1');
    world.setMockCodeHex('0x600260005260206000f3');
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted', '低 ETH 绝不得掩盖运行中 codeHashMismatch 熔断');
    await world.setOperatorEthWei(10n ** 18n);
    world.setMockCodeHex(TEST_VAULT_RUNTIME_CODE);

    // P3-1（第二轮复审）：planVaultOperatorTx 连错非主网 RPC 且代码失配时，须优先报 409 wrong_chain
    const wrongChainBadCodeRpc: RpcClient = {
      async request() { throw new Error('unused'); },
      async batch(calls) {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x2105' };
          if (c.method === 'eth_getCode') return { ok: true, result: '0x' };
          return { ok: true, result: '0x1' };
        });
      },
    };
    await assert.rejects(
      planVaultOperatorTx(wrongChainBadCodeRpc, world.vaultAddress, opAddr, world.expectedCodeHash, { kind: 'emergency_pause' }),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'wrong_chain',
    );

    // P2-3：静态护栏 minSellPrice=0 或 orderEpoch=0 时，submitExitSellOrderForPosition 必须 409 vault_not_ready 拒绝
    bnState.shortQty = '4.0';
    const guardPosId = 'r3-p23-pos';
    engine.store.insertPosition({
      id: guardPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      binanceAccountKey: TEST_BINANCE_KEY, status: 'hedged',
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '430000000', exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8,
      targetStrcQty: '4.0', hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null,
      hedgeFeeUsd: 0.1, realizedPnlUsd: null, openedAt: now - 30_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, guardPosId, now - 30_000);
    world.setGuardConfig({ ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 0n });
    await assert.rejects(
      engine.unwindPosition({ requestId: 'r3-p23-zero-min-sell', positionId: guardPosId }, 's1'),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'vault_not_ready',
    );
    world.setGuardConfig({ ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 94_000_000n });
    world.setOrderEpoch(0n);
    await assert.rejects(
      engine.unwindPosition({ requestId: 'r3-p23-zero-epoch', positionId: guardPosId }, 's1'),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'vault_not_ready',
    );
    world.setOrderEpoch(1n);

    // P2-2：存在实盘未结清对冲（inflight hedge）时，resetWallet 必须拒绝
    engine.store.updatePosition({ ...engine.store.getPosition(guardPosId)!, status: 'closed', closedAt: now, updatedAt: now });
    engine.store.insertHedge({
      binanceAccountKey: TEST_BINANCE_KEY, clientOrderId: 'r3-p22-inflight', positionId: guardPosId, mode: 'live',
      role: 'hedge', attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false,
      orderType: 'LIMIT_IOC', limitPrice: '100', qty: '1.0', filledQty: '0', avgPrice: null, feeUsd: null,
      status: 'inflight', remoteId: 'bn-p22', sentAt: now, ackAt: null, error: null,
    });
    await assert.rejects(
      engine.resetWallet({ confirm: world.vaultAddress }),
      /未结清.*对冲|在途/,
    );

    // P1-1（第二轮复审）：实盘运行中按 L207 删除 apyx-wallet.json，syncBuyLadder 签发买单前须拒签、清空内存热私钥并熔断
    engine.store.db.prepare('DELETE FROM apyx_hedges').run();
    engine.store.db.prepare('DELETE FROM apyx_positions').run();
    engine.store.db.prepare('DELETE FROM apyx_cow_orders').run();
    bnState.shortQty = '0';
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.start({
      requestId: 'r3-start-l207-buy', mode: 'live', expectedRevision: 3,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    const postsBeforeRevoke = cow.postCalls;
    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
    await engine.tick();
    assert.equal(cow.postCalls, postsBeforeRevoke, 'L207 删盘后 syncBuyLadder 严禁继续用内存热私钥签发买单');
    assert.equal(engine.stateView().wallet.configured, false, 'L207 删盘后 syncBuyLadder 须清空内存热私钥');
    assert.equal(engine.stateView().status, 'halted', 'L207 删盘吊销后实盘须触发熔断停机');
    assert.equal(engine.stateView().wallet.onchainError, null, 'L207 删盘吊销后不得残留旧 onchainError 展示态');
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false, 'L207 删盘后绝不复活磁盘文件');

    // P1-A（第三轮复审）：实盘有活动挂单时 L207 删盘，(a) 下行撤单走 cancelOrderBatch 须立即熔断不静默 running，(b) stop / emergencyCancel 不被 executeVaultOperatorTx 抛出 409 打断
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'r3-start-l207-cancel', mode: 'live', expectedRevision: 3,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3, '应已挂出 3 档买单');
    const vaultTxBeforeRevoke = world.broadcastVaultCalls.length;
    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: 'r3-l207-down', strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, vaultTxBeforeRevoke, 'L207 删盘后 Vault 撤单严禁签名广播');
    assert.equal(engine.stateView().wallet.configured, false);
    assert.equal(engine.stateView().status, 'halted', 'L207 删盘先命中撤单路径时同样须立刻熔断，绝不静默保持 running');

    // 再次验证有活动挂单时删盘直接调 emergencyCancel + stop 均正常返回 accepted 不被 409 打断
    engine.store.db.prepare('DELETE FROM apyx_cow_orders').run();
    cow.orders.clear();
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    now += 25_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: 'r3-l207-stop', strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.988 });
    await engine.start({
      requestId: 'r3-start-l207-stop', mode: 'live', expectedRevision: 3,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);
    const sidBeforeStop = engine.stateView().sessionId!;
    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
    await engine.stop({ requestId: 'r3-l207-stop', expectedSessionId: sidBeforeStop }, 's1');
    assert.equal(engine.command('r3-l207-stop', 's1')?.state, 'accepted', 'L207 删盘后 stop 不得被 409 打断');
    assert.equal(engine.stateView().status, 'stopped');
    await engine.emergencyCancel({ requestId: 'r3-l207-emg-cancel' }, 's1');
    assert.equal(engine.command('r3-l207-emg-cancel', 's1')?.state, 'accepted', 'L207 删盘后 emergencyCancel 不得被 409 打断');
    assert.equal(engine.stateView().status, 'halted');

    // P1-B（第三轮复审）：EOA 模式 runRecoverOnBoot 异步拉取孤儿单期间发生 L207 删盘 -> 严禁用内存快照 walletSnap 签发撤单
    const dirEoa = mkdtempSync(join(tmpdir(), 'apyx-r3-l207-eoa-boot-'));
    let eoaCancelCalls = 0;
    const eoaOrphan = historicalCowOrder(TEST_ADDR, nowSec + 240, 500_000_000n, 550n * 10n ** 18n);
    const eoaCow: CowClient = {
      async postOrder() { return '0x00'; },
      async getOrder() { return eoaOrphan; },
      async listAccountOrders() {
        rmSync(join(dirEoa, APYX_WALLET_FILE), { force: true });
        return [eoaOrphan];
      },
      async cancelOrders() { eoaCancelCalls++; },
    };
    const eoaRpc = makeFakeRpc({ blockTime: () => nowSec });
    const eoaEng = new ApyxExecEngine({
      dataDir: dirEoa,
      getMonitorSnapshot: () => snap,
      cowClient: eoaCow,
      createRpcClient: () => eoaRpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eoaEng.setupWallet({ privateKey: TEST_PK });
      await eoaEng.recoverOnBoot(new AbortController().signal);
      assert.equal(eoaCancelCalls, 0, 'EOA runRecoverOnBoot 遇到 L207 删盘严禁用内存快照签发撤单');
      assert.equal(eoaEng.stateView().wallet.configured, false, 'EOA runRecoverOnBoot 触发 L207 删盘后须清空内存私钥');
    } finally {
      await eoaEng.drain();
      rmSync(dirEoa, { recursive: true, force: true });
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('退出卖单保守锚定价原语（computeExitSellPricing）：覆盖正常同口径、降级 fail-closed、盘外上涨封顶与紧急强平', () => {
  // 边界 A：美股休市/预言机滞后且 STRC 下跌 6.25% -> anchorCr = 0.99 * (1 - 0.8 * 0.0625) = 0.9405
  const anchorDown = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: true,
    strcRefUsd: 100,
    strcLiveUsd: 93.75,
    minCappedCr: 0.85,
  });
  assert.equal(anchorDown.ok, true);
  assert.equal(anchorDown.anchorCr, 0.9405);

  // 触达回归目标（0.922 / 0.9405 = 0.9803 >= 0.975）：按保守锚底线 0.915612 计算，卖价 0.920617 可直接成交
  const pReached = computeExitSellPricing({
    curveSellPrice: 0.922,
    urgent: false,
    exitTargetRatio: 0.975,
    exitDiscountBps: 15,
    anchor: anchorDown,
    fallbackAnchorCr: 0.99,
  });
  assert.equal(pReached.ok, true);
  if (pReached.ok) {
    assert.equal(pReached.anchorCrAtCreate, 0.9405);
    assert.equal(pReached.sellLimitPrice, 0.920617);
    assert.ok(pReached.floorTarget !== null && Math.abs(pReached.floorTarget - 0.9405 * 0.975 * 0.9985) < 1e-12);
    assert.ok(pReached.sellLimitPrice < 0.96, '绝不得误按原始链上 cappedCr=0.99 抬高底线至 0.9638');
  }

  // unwinding 期间盘口短暂回落至 0.910：按保守锚底线 0.915612 托底（既不贱卖至 0.9086，也不抬高至 0.9638）
  const pFloorHold = computeExitSellPricing({
    curveSellPrice: 0.91,
    urgent: false,
    exitTargetRatio: 0.975,
    exitDiscountBps: 15,
    anchor: anchorDown,
    fallbackAnchorCr: 0.99,
  });
  assert.equal(pFloorHold.ok, true);
  if (pFloorHold.ok) {
    assert.equal(pFloorHold.sellLimitPrice, 0.915612);
    assert.equal(pFloorHold.anchorCrAtCreate, 0.9405);
  }

  // 边界 B：非紧急路径各类锚失效均须 fail-closed 拒挂
  const anchorOffHoursNoStrc = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcRefUsd: 100, strcLiveUsd: null, minCappedCr: 0.85,
  });
  const pB1 = computeExitSellPricing({
    curveSellPrice: 0.97, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorOffHoursNoStrc, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB1.ok, false);
  if (!pB1.ok) assert.equal(pB1.code, 'anchor_unavailable');

  const anchorNullCr = computeConservativeAnchor({
    cappedCr: null, cappedCrOffHours: false, strcRefUsd: 100, strcLiveUsd: 100, minCappedCr: 0.85,
  });
  const pB2 = computeExitSellPricing({
    curveSellPrice: 0.97, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorNullCr, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB2.ok, false);
  if (!pB2.ok) assert.equal(pB2.code, 'anchor_unavailable');

  const anchorBelowMin = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcRefUsd: 100, strcLiveUsd: 80, minCappedCr: 0.85,
  });
  assert.equal(anchorBelowMin.ok, false);
  assert.equal(anchorBelowMin.liveEstimatedCr, 0.8316);
  const pB3 = computeExitSellPricing({
    curveSellPrice: 0.82, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorBelowMin, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB3.ok, false);
  if (!pB3.ok) assert.equal(pB3.code, 'anchor_unavailable');

  const pNoSpot = computeExitSellPricing({
    curveSellPrice: null, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorDown, fallbackAnchorCr: 0.99,
  });
  assert.equal(pNoSpot.ok, false);
  if (!pNoSpot.ok) assert.equal(pNoSpot.code, 'spot_unavailable');

  // 边界 C：STRC 盘外上涨（liveEstimatedCr > cappedCr）-> 保守锚封顶 cappedCr = 0.99
  const anchorUp = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcRefUsd: 100, strcLiveUsd: 106, minCappedCr: 0.85,
  });
  assert.equal(anchorUp.ok, true);
  assert.equal(anchorUp.anchorCr, 0.99);
  const pUp = computeExitSellPricing({
    curveSellPrice: 0.96, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorUp, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUp.ok, true);
  if (pUp.ok) {
    assert.equal(pUp.anchorCrAtCreate, 0.99);
    assert.equal(pUp.sellLimitPrice, 0.963802);
  }

  // 边界 D：urgent=true 跳过目标底线、保持 Math.max(exitDiscountBps, 60) 且锚失效时仍可执行并合理记录 anchorCrAtCreate
  const pUrgent15 = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorDown, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUrgent15.ok, true);
  if (pUrgent15.ok) {
    assert.equal(pUrgent15.floorTarget, null);
    assert.equal(pUrgent15.sellLimitPrice, 0.8946);
    assert.equal(pUrgent15.anchorCrAtCreate, 0.9405);
  }

  const pUrgent80 = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 80,
    anchor: anchorOffHoursNoStrc, fallbackAnchorCr: 0.95,
  });
  assert.equal(pUrgent80.ok, true);
  if (pUrgent80.ok) {
    assert.equal(pUrgent80.floorTarget, null);
    assert.equal(pUrgent80.sellLimitPrice, 0.8928);
    assert.equal(pUrgent80.anchorCrAtCreate, 0.99);
  }

  const pUrgentLowEst = computeExitSellPricing({
    curveSellPrice: 0.82, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorBelowMin, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUrgentLowEst.ok, true);
  if (pUrgentLowEst.ok) {
    assert.equal(pUrgentLowEst.anchorCrAtCreate, 0.8316);
  }

  const pUrgentNullCr = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorNullCr, fallbackAnchorCr: 0.96,
  });
  assert.equal(pUrgentNullCr.ok, true);
  if (pUrgentNullCr.ok) {
    assert.equal(pUrgentNullCr.anchorCrAtCreate, 0.96);
  }

  // 低 CR 场景（CR=0.30）：下限已放宽至 $0.10，正常退出与紧急退出均可按真实低价挂单不被 $0.50 钳死
  const anchorLowCr = computeConservativeAnchor({
    cappedCr: 0.30, cappedCrOffHours: false, strcRefUsd: 100, strcLiveUsd: 100, minCappedCr: 0.20,
  });
  assert.equal(anchorLowCr.ok, true);
  const pLowCr = computeExitSellPricing({
    curveSellPrice: 0.295, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorLowCr, fallbackAnchorCr: 0.30,
  });
  assert.equal(pLowCr.ok, true);
  if (pLowCr.ok) {
    assert.ok(pLowCr.sellLimitPrice < 0.5 && pLowCr.sellLimitPrice >= 0.1, `低 CR 卖价应落在 [0.1, 0.5)，实际 ${pLowCr.sellLimitPrice}`);
  }
  const pUrgentLowCr = computeExitSellPricing({
    curveSellPrice: 0.25, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorLowCr, fallbackAnchorCr: 0.30,
  });
  assert.equal(pUrgentLowCr.ok, true);
  if (pUrgentLowCr.ok) {
    assert.equal(pUrgentLowCr.sellLimitPrice, 0.2485);
  }
});

test('自动退出卖单保守定价锚（观察与实盘 EOA）：休市/滞后 STRC 下跌可成交、盘外上涨封顶、缺 STRC fail-closed、在途竞态与紧急强平', async () => {
  // ---- 1) 观察模式：边界 A（休市 STRC 下跌可挂单可成交 + unwinding 底线托底）与边界 B（休市缺 STRC / 缺 cappedCr fail-closed） ----
  const obsDir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-obs-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
  });
  const obsEngine = new ApyxExecEngine({
    dataDir: obsDir,
    getMonitorSnapshot: () => snap,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await obsEngine.start({ requestId: 'obs-anchor-start', mode: 'observe', expectedRevision: 1 }, 's1');
    const obsPosA = 'obs-pos-anchor-a';
    obsEngine.store.insertPosition({
      id: obsPosA, mode: 'observe', walletMode: 'eoa', vaultAddress: null, tradingAddress: null,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });

    // 触发自动退出：anchorCr = 0.9405，curveSell = 0.922 -> 0.922 / 0.9405 = 0.9803 >= 0.975
    await obsEngine.tick();
    const obsSellA = obsEngine.store.listTrackingCowOrders('observe').find(o => o.side === 'sell_apx' && o.positionId === obsPosA);
    assert.ok(obsSellA, '休市 STRC 下跌触达保守锚回归目标时应自动挂出观察卖单');
    assert.equal(obsSellA.anchorCrAtCreate, 0.9405, '观察模式退出卖单须记录实际生效保守锚 0.9405');
    assert.ok(Math.abs(obsSellA.limitPriceUsd - 0.920617) < 1e-4, `卖价应按保守锚口径挂在 0.920617 而非 0.9638，实际 ${obsSellA.limitPriceUsd}`);

    // 下一拍 curveBuy=0.924 >= 0.920617，直接成交并平清仓位（不再陷入 180s 重挂死循环）
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await obsEngine.tick();
    assert.equal(obsEngine.store.getPosition(obsPosA)?.status, 'closed', '按保守锚挂出的退出卖单应在下一拍正常成交并结清');

    // 观察模式 unwinding 持仓：休市缺 STRC 时 fail-closed 不挂单；缺 cappedCr 时也不得无底线挂单；恢复后按保守锚底线 0.915612 托底
    const obsPosB = 'obs-pos-anchor-b';
    obsEngine.store.insertPosition({
      id: obsPosB, mode: 'observe', walletMode: 'eoa', vaultAddress: null, tradingAddress: null,
      status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: null, curveSell: 0.91, curveBuy: 0.912,
    });
    await obsEngine.tick();
    assert.equal(
      obsEngine.store.listTrackingCowOrders('observe').filter(o => o.side === 'sell_apx' && o.positionId === obsPosB).length,
      0,
      '休市缺 STRC 时 unwinding 非紧急续挂必须 fail-closed 拒挂',
    );

    now += 5_000;
    const baseNullSnap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 100, curveSell: 0.91, curveBuy: 0.912,
    });
    snap = { ...baseNullSnap, protocol: { ...baseNullSnap.protocol, cappedCr: null, estimatedLiveCr: null } };
    await obsEngine.tick();
    assert.equal(
      obsEngine.store.listTrackingCowOrders('observe').filter(o => o.side === 'sell_apx' && o.positionId === obsPosB).length,
      0,
      '链上 cappedCr 缺失时 unwinding 非紧急续挂必须 fail-closed，绝不跳过底线贱卖',
    );

    // STRC 恢复后，curveSell=0.910 低于 0.9405*0.975 -> 应按保守锚底线 0.915612 托底挂单
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.91, curveBuy: 0.912,
    });
    await obsEngine.tick();
    const obsSellB = obsEngine.store.listTrackingCowOrders('observe').find(o => o.side === 'sell_apx' && o.positionId === obsPosB);
    assert.ok(obsSellB, 'STRC 恢复后 unwinding 持仓应自动续挂卖单');
    assert.equal(obsSellB.anchorCrAtCreate, 0.9405);
    assert.ok(Math.abs(obsSellB.limitPriceUsd - 0.915612) < 1e-4, `unwinding 盘口回落应按保守锚底线 0.915612 托底，实际 ${obsSellB.limitPriceUsd}`);
  } finally {
    await obsEngine.drain();
    rmSync(obsDir, { recursive: true, force: true });
  }

  // ---- 2) 实盘 EOA 模式：边界 A / B（含 Hyperliquid 隔离与异步在途竞态）/ C / D ----
  const liveDir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-live-'));
  now = 1_800_000_000_000;
  snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
  });
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '93.70', ask: '93.80', shortQty: '4.0' };
  const fakeBn = makeFakeBinance(bnState);
  let quoteMode: 'normal' | 'throw' | 'stale' = 'normal';
  let onQuoteAfterFirstInTick: (() => void) | null = null;
  const origQuote = fakeBn.connector.quote.bind(fakeBn.connector);
  fakeBn.connector.quote = async (symbol, opts) => {
    if (quoteMode === 'throw') throw new VenueError('read-failed', 'binance quote down');
    const q = await origQuote(symbol, opts);
    if (quoteMode === 'stale') {
      return { ...q, sourceTime: now - 60_000, receivedAt: now - 60_000 };
    }
    if (onQuoteAfterFirstInTick) {
      const hook = onQuoteAfterFirstInTick;
      onQuoteAfterFirstInTick = null;
      hook();
    }
    return q;
  };

  const liveRpc = makeFakeRpc({
    usdcBal: 10_000_000_000n,
    usdcAllow: 10_000_000_000n,
    apxBal: 2000n * 10n ** 18n,
    apxAllow: 10_000n * 10n ** 18n,
  });

  const liveLogs: string[] = [];
  const liveEngine = new ApyxExecEngine({
    dataDir: liveDir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => liveRpc,
    now: () => now,
    sleep: async () => {},
    log: line => { liveLogs.push(line); },
  });

  try {
    await liveEngine.setupWallet({ mode: 'eoa', privateKey: TEST_PK });
    const posA = 'live-pos-anchor-a';
    liveEngine.store.insertPosition({
      id: posA, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(liveEngine, posA, now - 60_000);
    await liveEngine.saveConfig({
      requestId: 'live-anchor-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minCappedCr: 0.80 },
    }, 's1');
    await liveEngine.start({
      requestId: 'live-anchor-start', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 边界 A（实盘）：休市且 Binance STRC=93.75 -> anchorCr=0.9405，curveSell=0.922 触发并挂出 0.920617 卖单
    await liveEngine.tick();
    const liveSellA = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posA);
    assert.ok(liveSellA, '实盘休市 STRC 下跌触达回归目标时应挂出 CoW 退出卖单');
    assert.equal(liveSellA.anchorCrAtCreate, 0.9405, '实盘退出卖单必须记录保守锚 0.9405');
    assert.ok(Math.abs(liveSellA.limitPriceUsd - 0.920617) < 1e-4, `实盘卖价应为 0.920617 而非 0.9638，实际 ${liveSellA.limitPriceUsd}`);

    // 标记 posA 已关闭，测试边界 B（实盘休市 Binance 故障、监控 Hyperliquid 新鲜仍必须 fail-closed）
    liveEngine.store.updateCowOrder({ ...liveSellA, status: 'canceled', updatedAt: now });
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posA)!, status: 'closed', closedAt: now });
    const posB = 'live-pos-anchor-b';
    liveEngine.store.insertPosition({
      id: posB, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(liveEngine, posB, now - 59_000);
    quoteMode = 'throw';
    now += 5_000;
    // 监控快照带有看似新鲜的公开/Hyperliquid STRC=93.75，但实盘严禁采信
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '实盘休市 Binance 盘口不可用时严禁回落监控公开报价，unwinding 非紧急卖单必须 fail-closed',
    );

    // 边界 B（liveEstimatedCr 跌破配置 minCappedCr=0.80）：STRC=70 -> liveEstimatedCr=0.7524 < 0.80 -> fail-closed
    quoteMode = 'normal';
    bnState.bid = '69.95';
    bnState.ask = '70.05';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 70, curveSell: 0.74, curveBuy: 0.742,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '保守实时锚跌破 minCappedCr 时非紧急退出必须 fail-closed 拒挂',
    );

    // 边界 B（异步在途竞态 1 — L091/L100）：sampleStrcPrice + evaluateExitPositions 判定达标，但进入互斥块复读 STRC 盘口时已过期
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posB)!, status: 'hedged', updatedAt: now });
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    quoteMode = 'normal';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let race1Triggered = false;
    onQuoteAfterFirstInTick = () => { race1Triggered = true; quoteMode = 'stale'; };
    await liveEngine.tick();
    assert.equal(race1Triggered, true, '竞态 1 钩子必须在首轮采样返回新鲜 STRC 后触发');
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '互斥块内复读 Binance STRC 盘口已过期时须 fail-closed 中止非紧急挂单',
    );
    assert.equal(liveEngine.store.getPosition(posB)?.status, 'hedged', '在途锚失效拒挂后持仓状态须保持 hedged');
    assert.ok(liveLogs.some(l => l.includes('Binance STRCUSDT 实时盘口过期或不可用')), '在途 STRC 盘口失效须记录清晰失败日志');

    // 边界 B（异步在途竞态 2 — L091/L100）：evaluateExitPositions 达标后互斥块复读时 STRC 迅速反弹至 100，最新比率 0.922/0.99=0.931 < 0.975 -> 放弃翻转 unwinding
    quoteMode = 'normal';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let race2Triggered = false;
    onQuoteAfterFirstInTick = () => { race2Triggered = true; bnState.bid = '99.95'; bnState.ask = '100.05'; };
    await liveEngine.tick();
    assert.equal(race2Triggered, true, '竞态 2 钩子必须在首轮采样返回新鲜 STRC 后触发');
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '异步刷新后 STRC 反弹导致最新比率跌回目标下方时，hedged 持仓不得误挂卖单',
    );
    assert.equal(liveEngine.store.getPosition(posB)?.status, 'hedged');

    // 边界 C：STRC 盘外上涨（106.0 -> liveEstimatedCr=1.0 > cappedCr=0.99），触发与底线均封顶 cappedCr=0.99
    bnState.bid = '105.95';
    bnState.ask = '106.05';
    now += 5_000;
    // 0.960 / 0.99 = 0.9697 < 0.975 -> 不触发
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 106, curveSell: 0.96, curveBuy: 0.962,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      'STRC 盘外上涨但 curveSell/cappedCr 未达 0.975 时不触发退出',
    );
    // 0.970 / 0.99 = 0.9798 >= 0.975 -> 触发且 anchorCrAtCreate === 0.99
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 106, curveSell: 0.97, curveBuy: 0.972,
    });
    await liveEngine.tick();
    const liveSellC = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posB);
    assert.ok(liveSellC, 'STRC 盘外上涨且达标时应按 cappedCr=0.99 挂单');
    assert.equal(liveSellC.anchorCrAtCreate, 0.99);
    assert.ok(Math.abs(liveSellC.limitPriceUsd - 0.968545) < 1e-4);

    // 边界 D1：超时强平（urgent=true）即使休市且 Binance 盘口不可用也跳过目标底线并按 >=60 bps 让利挂单
    liveEngine.store.updateCowOrder({ ...liveSellC, status: 'canceled', updatedAt: now });
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posB)!, status: 'closed', closedAt: now });
    const posTimeout = 'live-pos-anchor-timeout';
    liveEngine.store.insertPosition({
      id: posTimeout, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 169 * 3_600_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(liveEngine, posTimeout, now - 169 * 3_600_000);
    quoteMode = 'throw';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: null, curveSell: 0.9, curveBuy: 0.902,
    });
    await liveEngine.tick();
    const sellTimeout = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posTimeout);
    assert.ok(sellTimeout, '超期强平（urgent=true）即使休市缺 STRC 也必须跳过目标底线正常挂出卖单');
    assert.ok(Math.abs(sellTimeout.limitPriceUsd - 0.8946) < 1e-4, `超时强平应按 60 bps 让利至 0.8946，实际 ${sellTimeout.limitPriceUsd}`);
    assert.equal(sellTimeout.anchorCrAtCreate, 0.99);

    // 边界 D2：手动平仓（urgent=true）跳过底线按 60 bps 让利，同时在 STRC 新鲜时记录真实保守锚 0.9405
    const posManual = 'live-pos-anchor-manual';
    liveEngine.store.insertPosition({
      id: posManual, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(liveEngine, posManual, now - 60_000);
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    await liveEngine.unwindPosition({ requestId: 'manual-urgent-anchor', positionId: posManual }, 's1');
    const sellManual = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posManual);
    assert.ok(sellManual, '手动平仓（urgent=true）应成功挂出退出卖单');
    assert.ok(Math.abs(sellManual.limitPriceUsd - 0.8946) < 1e-4, `手动平仓应按 60 bps 让利至 0.8946，实际 ${sellManual.limitPriceUsd}`);
    assert.equal(sellManual.anchorCrAtCreate, 0.9405, '手动平仓在保守锚有效时应记录实时保守锚 0.9405');
  } finally {
    await liveEngine.drain();
    rmSync(liveDir, { recursive: true, force: true });
  }
});

test('自动退出卖单保守定价锚（Vault 合约模式）：实时锚低于链上 CR 时高于护栏正常挂单验签，低于护栏继续报 vault_min_sell_blocked', async () => {
  const OWNER_PK = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  // Vault 静态护栏：minSellPrice = 0.9405
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: {
      ...DEFAULT_VAULT_GUARD_CONFIG,
      allowSellOrders: true,
      minSellPrice: 94_050_000n,
    },
  });
  await world.mintApxToVault(2000n * 10n ** 18n);

  const cow = makeFakeCow();
  // 场景 E1：休市 STRC 跌至 98.0 -> anchorCr = 0.99 * (1 - 0.8 * 0.02) = 0.97416；
  // curveSell = 0.952 -> 0.952 / 0.97416 = 0.97725 >= 0.975 -> 新口径卖价 0.950572（< 旧口径 0.9638，且 >= Vault 护栏 0.9405）
  const bnState = { now: () => now, bid: '97.95', ask: '98.05', shortQty: '4.0' };
  const bn = makeFakeBinance(bnState);
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 98, curveSell: 0.952, curveBuy: 0.954,
  });

  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-vault-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    log: line => { logs.push(line); },
  });

  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    const posVaultOk = 'vault-pos-anchor-ok';
    engine.store.insertPosition({
      id: posVaultOk, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, posVaultOk, now - 60_000);
    await engine.start({
      requestId: 'vault-anchor-start', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    await engine.tick();
    const sellOk = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posVaultOk);
    assert.ok(sellOk, 'Vault 实时锚低于链上 CR 但卖价高于合约 effectiveMinSell 时应正常挂单');
    assert.equal(sellOk.signingScheme, 'eip1271');
    assert.equal(sellOk.anchorCrAtCreate, 0.97416, 'Vault 退出卖单须记录实际生效保守锚 0.97416');
    assert.ok(Math.abs(sellOk.limitPriceUsd - 0.950572) < 1e-4, `Vault 退出卖价应为 0.950572 而非旧口径 0.9638，实际 ${sellOk.limitPriceUsd}`);

    // 验证模拟 Vault ABI 替身 isValidSignature 放行该卖单
    const signedForCheck = signVaultCowOrder({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOk.sellAmountRaw),
      buyAmount: BigInt(sellOk.buyAmountRaw),
      validTo: sellOk.validTo,
    }, {
      vaultAddress: world.vaultAddress,
      operatorPrivateKey: OP_PK,
      orderEpoch: BigInt(sellOk.vaultEpoch!),
      domainName: TEST_VAULT_DOMAIN_NAME,
      domainVersion: TEST_VAULT_DOMAIN_VERSION,
      nowSec,
    });
    assert.equal(await world.verifyOrderOnVault({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOk.sellAmountRaw),
      buyAmount: BigInt(sellOk.buyAmountRaw),
      validTo: sellOk.validTo,
      signature: signedForCheck.signature,
    }, nowSec), true, '高于合约 effectiveMinSell 的保守锚卖单须通过链上 Vault.isValidSignature');

    // 场景 E2：休市 STRC 进一步跌至 92.0 -> anchorCr = 0.92664，curveSell = 0.910 -> 新口径卖价 0.908635 < Vault 护栏 0.9405 -> 正确报 vault_min_sell_blocked
    const posVaultBlocked = 'vault-pos-anchor-blocked';
    engine.store.insertPosition({
      id: posVaultBlocked, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      binanceAccountKey: TEST_BINANCE_KEY,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(engine, posVaultBlocked, now - 59_000);
    bnState.bid = '91.95';
    bnState.ask = '92.05';
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 92, curveSell: 0.91, curveBuy: 0.912,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posVaultBlocked).length,
      0,
      '退出卖价低于 Vault 合约 effectiveMinSell 时必须被拦截，不得挂单',
    );
    assert.equal(engine.store.getPosition(posVaultBlocked)?.status, 'hedged', '被 Vault 最低卖价拦截后持仓须保持 hedged');
    assert.ok(logs.some(l => l.includes('低于 Vault 最低卖价保护线')), '自动退出触发 Vault 保护拦截须记录清晰日志');

    // 手动触发同一仓位退出，同样准确抛出 vault_min_sell_blocked（ContractError code）
    await assert.rejects(
      engine.unwindPosition({ requestId: 'vault-min-sell-err', positionId: posVaultBlocked }, 's1'),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'vault_min_sell_blocked',
    );
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自动退出卖单仅使用本轮钱包余额和原 Binance UID，等待期间切换 RPC 须重新核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-recheck-'));
  const now = 1_800_000_000_000;
  const pos = heldApxPosition('exit-recheck', now - 60_000);
  const snap = makeSnapshot({ now, strcOracleUsd: 100, strcMark: 100, curveSell: 0.98, curveBuy: 0.982 });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '99.95', ask: '100.05', shortQty: pos.hedgedStrcQty });
  const baseRpc = makeFakeRpc({ apxBal: BigInt(pos.apxQtyRaw), apxAllow: BigInt(pos.apxQtyRaw) });
  let onWalletRead: (() => void) | undefined;
  let onAccountRead: (() => Promise<void>) | undefined;
  let returnedUid = BINANCE_BINDING.accountId;
  let foreignReads = 0;
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => snap, cowClient: cow.client, binanceBinding: BINANCE_BINDING,
    binance: { ...bn.connector, async account(...args) {
      const account = await bn.connector.account(...args);
      await onAccountRead?.();
      if (returnedUid !== account.accountId) foreignReads++;
      return { ...account, accountId: returnedUid };
    } },
    createRpcClient: () => ({ ...baseRpc, async batch(calls) {
      const replies = await baseRpc.batch(calls);
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      if (calls.some(c => c.method === 'eth_getBalance' || (c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr))) onWalletRead?.();
      return replies;
    } }),
    now: () => now, log: () => {},
  });
  const assertNoSell = () => {
    assert.equal(cow.postCalls, 0);
    assert.equal(engine.store.listTrackingCowOrders('live').length, 0);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
  };
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, pos.openedAt);
    const live = await engine.start({ requestId: 'exit-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.pause({ requestId: 'exit-pause', expectedSessionId: live.sessionId }, 's1');

    assert.equal(engine.stateView().wallet.onchain?.apxBalanceRaw, pos.apxQtyRaw);
    assert.equal(engine.stateView().wallet.onchain?.apxAllowanceRaw, pos.apxQtyRaw);
    onWalletRead = () => { throw new Error('exit wallet refresh failed'); };
    await engine.tick();
    assert.match(engine.stateView().wallet.onchainError ?? '', /exit wallet refresh failed/);
    assertNoSell();

    onWalletRead = () => { returnedUid = '11335577'; };
    await engine.tick();
    assert.ok(foreignReads > 0, '钱包刷新后须核对交易所实返 UID');
    assertNoSell();

    onWalletRead = undefined;
    returnedUid = BINANCE_BINDING.accountId;
    let entered!: () => void;
    let resume!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { resume = resolve; });
    onAccountRead = () => { entered(); return held; };
    const previousTick = engine.tick();
    try {
      await Promise.race([reading, previousTick.then(() => assert.fail('退出卖单未进入账户复核'))]);
      const updated = await engine.updateWalletRpc({ rpcUrl: 'https://new-rpc.example.invalid' });
      assert.equal(updated.wallet.rpcHost, 'new-rpc.example.invalid');
      assert.equal(updated.wallet.onchain?.apxBalanceRaw, pos.apxQtyRaw);
    } finally {
      onAccountRead = undefined;
      resume();
      await previousTick;
    }
    assertNoSell();

    await engine.tick();
    assert.equal(cow.postCalls, 1);
    const [sell] = engine.store.listTrackingCowOrders('live');
    assert.equal(sell?.side, 'sell_apx');
    assert.equal(sell.positionId, pos.id);
    assert.equal(sell.owner, TEST_ADDR);
    assert.equal(sell.binanceAccountKey, TEST_BINANCE_KEY);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('退出卖单强刷读到 125 apxUSD，核对 Binance UID 期间迟到的 500 不增大签单数量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-late-balance-'));
  let now = 1_800_000_000_000;
  const pos = heldApxPosition('late-balance', now);
  const freshRaw = 125n * 10n ** 18n;
  const balances = { apxBal: BigInt(pos.apxQtyRaw), apxAllow: BigInt(pos.apxQtyRaw), blockTime: () => Math.floor(now / 1000) };
  const rpc = makeFakeRpc(balances);
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: pos.hedgedStrcQty });
  let holdPoll = false;
  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let duringUidCheck: (() => Promise<void>) | undefined;
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), cowClient: cow.client, binanceBinding: BINANCE_BINDING,
    binance: { ...bn.connector, async account(...args) {
      const snapshot = await bn.connector.account(...args);
      const wait = duringUidCheck;
      duringUidCheck = undefined;
      await wait?.();
      return snapshot;
    } },
    createRpcClient: () => ({ ...rpc, async batch(calls) {
      const replies = await rpc.batch(calls);
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      if (holdPoll && calls.some(c => c.method === 'eth_getBalance' || (c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr))) {
        holdPoll = false;
        entered();
        await held;
      }
      return replies;
    } }),
    now: () => now, log: () => {},
  });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    engine.store.insertPosition(pos);
    recordProvenBuy(engine, pos.id, now);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().wallet.onchain?.apxBalanceRaw, (500n * 10n ** 18n).toString());

    now += 20_000;
    holdPoll = true;
    const poll = engine.tick();
    try {
      await Promise.race([reading, poll.then(() => assert.fail('背景轮询未读取钱包余额'))]);
      balances.apxBal = balances.apxAllow = freshRaw;
      let sawUidCheck = false;
      duringUidCheck = async () => {
        sawUidCheck = true;
        assert.equal(engine.stateView().wallet.onchain?.apxBalanceRaw, freshRaw.toString());
        release();
        await poll;
      };
      await engine.unwindPosition({ requestId: 'exit-during-old-poll', positionId: pos.id }, 's1');
      assert.equal(sawUidCheck, true);
      assert.equal(cow.postCalls, 1);
      const [sell] = engine.store.listTrackingCowOrders('live');
      assert.equal(sell?.positionId, pos.id);
      assert.equal(sell.sellAmountRaw, freshRaw.toString());
      assert.equal(cow.orders.get(sell.orderUid)?.sellAmount, freshRaw.toString());
      assert.equal(engine.stateView().wallet.onchain?.apxBalanceRaw, freshRaw.toString());
      assert.equal(engine.stateView().wallet.onchain?.apxAllowanceRaw, freshRaw.toString());
    } finally {
      release();
      await poll;
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 复核回归（P1 & P2）：盘中 cappedCrOffHours=false 实盘 Binance 故障 fail-closed、并行刷新与 urgent 短超时回落 lastBook', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-p1p2-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 99, curveSell: 0.97, curveBuy: 0.972,
  });
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '93.70', ask: '93.80', shortQty: '4.0' };
  const fakeBn = makeFakeBinance(bnState);

  let quoteMode: 'normal' | 'throw' | 'stale' | 'hang_until_abort' = 'normal';
  let onQuoteAfterFirstInTick: (() => void) | null = null;
  let onQuoteEnter: (() => void) | null = null;
  let lastQuoteAborted = false;
  const origQuote = fakeBn.connector.quote.bind(fakeBn.connector);
  fakeBn.connector.quote = async (symbol, opts) => {
    onQuoteEnter?.();
    if (quoteMode === 'throw') throw new VenueError('read-failed', 'binance quote down');
    if (quoteMode === 'hang_until_abort') {
      lastQuoteAborted = false;
      return await new Promise<Quote>((_resolve, reject) => {
        const sig = opts?.signal;
        if (sig?.aborted) {
          lastQuoteAborted = true;
          reject(new Error('aborted'));
          return;
        }
        sig?.addEventListener('abort', () => {
          lastQuoteAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    }
    const q = await origQuote(symbol, opts);
    if (quoteMode === 'stale') {
      return { ...q, sourceTime: now - 60_000, receivedAt: now - 60_000 };
    }
    if (onQuoteAfterFirstInTick) {
      const hook = onQuoteAfterFirstInTick;
      onQuoteAfterFirstInTick = null;
      hook();
    }
    return q;
  };

  let rpcBatchHook: (() => Promise<void>) | null = null;
  const baseRpc = makeFakeRpc({
    usdcBal: 10_000_000_000n,
    usdcAllow: 10_000_000_000n,
    apxBal: 5000n * 10n ** 18n,
    apxAllow: 10_000n * 10n ** 18n,
  });
  const rpc: RpcClient = {
    async request(method, params) {
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (rpcBatchHook) {
        const h = rpcBatchHook;
        rpcBatchHook = null;
        await h();
      }
      return baseRpc.batch(calls);
    },
  };

  const logs: string[] = [];
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    urgentStrcTimeoutMs: 40,
    log: line => { logs.push(line); },
  });

  try {
    await engine.setupWallet({ mode: 'eoa', privateKey: TEST_PK });
    const posHedged = 'live-p1-hedged';
    const posUnwinding = 'live-p1-unwinding';
    const basePos = {
      mode: 'live' as const, walletMode: 'eoa' as const, vaultAddress: null, tradingAddress: TEST_ADDR,
      binanceAccountKey: TEST_BINANCE_KEY,
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    };
    engine.store.insertPosition({ ...basePos, id: posHedged, status: 'hedged' });
    recordProvenBuy(engine, posHedged, basePos.openedAt);
    await engine.start({
      requestId: 'p1p2-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // ---- P1-A：盘中（cappedCrOffHours=false）hedged 达标但 Binance 报错 -> 必须 fail-closed 拒挂（0 单） ----
    quoteMode = 'throw';
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 99, curveSell: 0.97, curveBuy: 0.972,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posHedged).length,
      0,
      '美股盘中 cappedCrOffHours=false 时 Binance STRC 报错仍须 fail-closed 拒绝挂出非紧急退出卖单',
    );
    assert.equal(engine.store.getPosition(posHedged)?.status, 'hedged');

    // ---- P1-B：盘中（cappedCrOffHours=false）unwinding 持仓遇 Binance 盘口过期 -> 必须 fail-closed（不得退回 cappedCr=0.99 挂 0.9638） ----
    engine.store.insertPosition({ ...basePos, id: posUnwinding, status: 'unwinding' });
    recordProvenBuy(engine, posUnwinding, basePos.openedAt + 1_000);
    quoteMode = 'stale';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posUnwinding).length,
      0,
      '美股盘中 cappedCrOffHours=false 时 Binance 盘口过期，unwinding 续挂须 fail-closed 拒挂，不得静默退回 cappedCr',
    );

    // ---- P1-C：盘中（cappedCrOffHours=false）异步竞态：evaluateExitPositions 时新鲜，进互斥块复读时过期 -> 互斥块内拦截并记日志 ----
    engine.store.updatePosition({ ...engine.store.getPosition(posUnwinding)!, status: 'closed', closedAt: now });
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let p1RaceHooked = false;
    onQuoteAfterFirstInTick = () => { p1RaceHooked = true; quoteMode = 'stale'; };
    await engine.tick();
    assert.equal(p1RaceHooked, true);
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posHedged).length,
      0,
      '盘中异步复读 Binance STRC 盘口过期时须在互斥块内 fail-closed 拒挂',
    );
    assert.equal(engine.store.getPosition(posHedged)?.status, 'hedged');
    assert.ok(logs.some(l => l.includes('Binance STRCUSDT 实时盘口过期或不可用')));

    // ---- P1-D：盘中（cappedCrOffHours=false）+ Binance 故障下，超时强平（urgent=true）不受非紧急门禁阻断（L084） ----
    const posTimeout = 'live-p1-timeout';
    engine.store.insertPosition({ ...basePos, id: posTimeout, status: 'hedged', openedAt: now - 169 * 3_600_000 });
    recordProvenBuy(engine, posTimeout, now - 169 * 3_600_000);
    quoteMode = 'throw';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: null, curveSell: 0.9, curveBuy: 0.902,
    });
    await engine.tick();
    const sellTimeout = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posTimeout);
    assert.ok(sellTimeout, '盘中 Binance 故障时超时强平（urgent=true）必须正常挂出');
    assert.ok(Math.abs(sellTimeout.limitPriceUsd - 0.8946) < 1e-4);

    // ---- P2-A：实盘分支中 refreshWalletOnchainState 与 readFreshStrcBook 必须真正并行执行（而非串行） ----
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    let rpcInFlight = false;
    let quoteEnteredDuringRpc = false;
    let resolveQuoteWait!: () => void;
    const quoteEnteredP = new Promise<'quote'>(resolve => {
      resolveQuoteWait = () => resolve('quote');
    });
    onQuoteEnter = () => {
      if (rpcInFlight) quoteEnteredDuringRpc = true;
      resolveQuoteWait();
    };
    let raceWinner: 'quote' | 'timeout' | null = null;
    rpcBatchHook = async () => {
      // 若为串行执行，rpcBatch 退出前 quote 永远不会进入，rpcInFlight 已置 false 且 raceWinner 为 'timeout'
      rpcInFlight = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const timeoutP = new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), 300);
        });
        raceWinner = await Promise.race([quoteEnteredP, timeoutP]);
      } finally {
        if (timer) clearTimeout(timer);
        rpcInFlight = false;
      }
    };
    await engine.unwindPosition({ requestId: 'p2-parallel-check', positionId: posHedged }, 's1');
    onQuoteEnter = null;
    assert.equal(raceWinner, 'quote', 'refreshWalletOnchainState 在途期间应收到并行 quote 进入信号而非等待超时');
    assert.equal(quoteEnteredDuringRpc, true, '实盘退出中 refreshWalletOnchainState 与 readFreshStrcBook 必须并行执行');
    const sellParallel = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posHedged);
    assert.ok(sellParallel);
    assert.equal(sellParallel.anchorCrAtCreate, 0.9405, '并行为 hedger 刷新并写入新鲜 93.75 盘口 -> anchorCrAtCreate=0.9405');

    // ---- P2-B：urgent=true 遇 Binance 黑洞挂起 -> 经 anySignal 短超时主动中止，且回落新鲜 lastBook()（3s 前 93.75 -> 0.9405） ----
    const posUrgentFreshFallback = 'live-p2-urgent-fresh';
    engine.store.insertPosition({ ...basePos, id: posUrgentFreshFallback, status: 'hedged' });
    recordProvenBuy(engine, posUrgentFreshFallback, basePos.openedAt + 2_000);
    now += 3_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    quoteMode = 'hang_until_abort';
    const t0 = Date.now();
    await engine.unwindPosition({ requestId: 'p2-urgent-fresh-fallback', positionId: posUrgentFreshFallback }, 's1');
    const elapsedFresh = Date.now() - t0;
    assert.equal(lastQuoteAborted, true, 'urgent 短超时必须经 anySignal 主动中止挂起的 Binance 请求');
    assert.ok(elapsedFresh < 1_000, `urgent 遇 Binance 黑洞应在短超时内返回，实际耗时 ${elapsedFresh}ms`);
    const sellFreshFallback = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posUrgentFreshFallback);
    assert.ok(sellFreshFallback);
    assert.ok(Math.abs(sellFreshFallback.limitPriceUsd - 0.8946) < 1e-4);
    assert.equal(sellFreshFallback.anchorCrAtCreate, 0.9405, 'urgent 超时回落仍在有效期内的 lastBook() 时应记录 0.9405');

    // ---- P2-C：urgent=true 超时且 lastBook() 已过期（28s > maxStrcStaleSec=20s） -> 拒绝陈旧缓存，回退至 cappedCr=0.99 ----
    const posUrgentStaleFallback = 'live-p2-urgent-stale';
    engine.store.insertPosition({ ...basePos, id: posUrgentStaleFallback, status: 'hedged' });
    recordProvenBuy(engine, posUrgentStaleFallback, basePos.openedAt + 3_000);
    now += 25_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    quoteMode = 'hang_until_abort';
    await engine.unwindPosition({ requestId: 'p2-urgent-stale-fallback', positionId: posUrgentStaleFallback }, 's1');
    assert.equal(lastQuoteAborted, true);
    const sellStaleFallback = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posUrgentStaleFallback);
    assert.ok(sellStaleFallback);
    assert.equal(sellStaleFallback.anchorCrAtCreate, 0.99, '已过期的 lastBook() 须被新鲜度复核淘汰，anchorCrAtCreate 回退至 cappedCr=0.99');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC 降耗回归 A：Multicall3 3/5 条同块两批断言、非主网优先拒收、截断、隐私读接口与代码指纹校验', async () => {
  const abiCoder = AbiCoder.defaultAbiCoder();
  const ownerAddr = '0x' + 'aa'.repeat(20);
  const opAddr = '0x' + 'bb'.repeat(20);
  const vaultAddr = '0x' + 'cc'.repeat(20);
  const zeroAddr = '0x' + '00'.repeat(20);
  const blockTs = 1_800_000_000n;
  const vaultDomain = { domainName: TEST_VAULT_DOMAIN_NAME, domainVersion: TEST_VAULT_DOMAIN_VERSION };
  const vaultDomainSep = hexOf(computeVaultDomainSeparator(vaultAddr, vaultDomain.domainName, vaultDomain.domainVersion)).toLowerCase();
  const encodeVaultStateReply = (): string => {
    const g = DEFAULT_VAULT_GUARD_CONFIG;
    return abiCoder.encode(
      [
        'address', 'address', 'address', 'bool', 'uint256',
        'address', 'address', 'address', 'address', 'uint8', 'uint8',
        'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32',
      ],
      [
        ownerAddr, zeroAddr, opAddr, false, 7n,
        COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
        g.maxBuyPrice, g.minSellPrice, g.maxOrderDuration, g.allowSellOrders,
        vaultDomainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
      ],
    );
  };

  // 1) EOA 严格仅发 3 条 batch（eth_chainId + eth_getTransactionCount + Multicall3.aggregate3）
  let lastBatchMethods: string[] = [];
  const eoaRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      lastBatchMethods = calls.map(c => c.method);
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x9' };
        if (c.method === 'eth_call') {
          const p = c.params[0] as { to: string; data: string };
          assert.equal(p.to.toLowerCase(), APYX_CONTRACTS.multicall3.toLowerCase());
          return {
            ok: true,
            result: executeMockAggregate3(p.data, {
              blockNumber: 25_000_000n,
              blockTimestamp: blockTs,
              getEthBalance: () => 500_000_000_000_000_000n,
              callSub: (_to, subData) => {
                if (subData.startsWith(ABI_SELECTORS.balanceOf)) return { ok: true, result: abiCoder.encode(['uint256'], [1_234_000_000n]) };
                return { ok: true, result: abiCoder.encode(['uint256'], [5_000_000_000n]) };
              },
            }),
          };
        }
        return { ok: false, error: new RpcError(-32601, 'unexpected', undefined) };
      });
    },
  };
  const eoaState = await readOnchainWalletState(eoaRpc, opAddr, () => 1_800_000_010_000);
  assert.deepEqual(lastBatchMethods, ['eth_chainId', 'eth_getTransactionCount', 'eth_call']);
  assert.equal(eoaState.nonce, 9);
  assert.equal(eoaState.blockNumber, 25_000_000);
  assert.equal(eoaState.blockTimestamp, Number(blockTs) * 1000);
  assert.equal(eoaState.ethWei, '500000000000000000');
  assert.equal(eoaState.usdcBalanceRaw, '1234000000');

  // 2) 非主网 chainId 必须优先于 Multicall3 失败被识别并拒收
  const wrongChainRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x2105' };
        return { ok: false, error: new RpcError(-32000, 'multicall missing on L2', undefined) };
      });
    },
  };
  await assert.rejects(() => readOnchainWalletState(wrongChainRpc, opAddr), /并非以太坊主网（1）/);
  await assert.rejects(
    () => readOnchainVaultWalletState(wrongChainRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain),
    /并非以太坊主网（1）/,
  );

  // 3) Multicall3 返回截断 / 条数不匹配 / 核心子调用返回空 '0x' 须明确抛错（防静默读成 0）
  const shortCountRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x1' };
        return { ok: true, result: MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [[{ success: true, returnData: '0x' + '0'.repeat(64) }]]) };
      });
    },
  };
  await assert.rejects(() => readOnchainWalletState(shortCountRpc, opAddr), /条数不匹配/);

  const emptyCoreReturnRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x1' };
        const p = c.params[0] as { data: string };
        return {
          ok: true,
          result: executeMockAggregate3(p.data, {
            blockNumber: 25_000_000n,
            blockTimestamp: blockTs,
            getEthBalance: () => 1n,
            callSub: () => ({ ok: true, result: '0x' }),
          }),
        };
      });
    },
  };
  await assert.rejects(() => readOnchainWalletState(emptyCoreReturnRpc, opAddr), /返回 ABI 数据无效/);

  // 4) Vault 同块两批共 5 条 RPC：Batch1 [eth_chainId, Multicall3(8)] -> 锁 blockTag -> Batch2 [nonce, eth_getCode, from=operator getState()]
  let vaultCode: string = TEST_VAULT_RUNTIME_CODE;
  let stateMode: 'ok' | 'revert' | 'revert_data' | 'empty' = 'ok';
  let failVaultEth = false;
  const vaultBatches: string[][] = [];
  const vaultHeight = toQuantity(25_000_123);
  const vaultRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      vaultBatches.push(calls.map(c => c.method));
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getTransactionCount') {
          assert.deepEqual(c.params, [opAddr, vaultHeight]);
          return { ok: true, result: '0x3' };
        }
        if (c.method === 'eth_getCode') {
          assert.deepEqual(c.params, [vaultAddr, vaultHeight]);
          return { ok: true, result: vaultCode };
        }
        if (c.method === 'eth_call') {
          const p = c.params[0] as { from?: string; to: string; data: string };
          if (p.to.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase()) {
            assert.equal(c.params[1], 'latest');
            const [subCalls] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', p.data) as unknown as [
              Array<{ target: string; allowFailure: boolean; callData: string }>,
            ];
            assert.equal(subCalls.length, 13);
            assert.equal(subCalls[7]!.allowFailure, true, 'vault.getEthBalance 须允许失败隔离');
            for (let k = 8; k < 13; k++) {
              assert.equal(subCalls[k]!.allowFailure, true, `v3 扩展槽位 #${k} 须允许失败隔离`);
            }
            const resList = subCalls.map((_sc, idx) => {
              if (idx === 0) return { success: true, returnData: abiCoder.encode(['uint256'], [25_000_123n]) };
              if (idx === 1) return { success: true, returnData: abiCoder.encode(['uint256'], [blockTs]) };
              if (idx === 2) return { success: true, returnData: abiCoder.encode(['uint256'], [200_000_000_000_000_000n]) };
              if (idx <= 6) return { success: true, returnData: abiCoder.encode(['uint256'], [5_000_000_000n]) };
              if (idx === 7) {
                return failVaultEth
                  ? { success: false, returnData: '0x' }
                  : { success: true, returnData: abiCoder.encode(['uint256'], [12345n]) };
              }
              return { success: true, returnData: abiCoder.encode(['uint256'], [0n]) };
            });
            return { ok: true, result: MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [resList]) };
          }
          assert.equal(c.params[1], vaultHeight, 'Batch2 getState() 必须锁定 Batch1 返回的区块高度');
          assert.equal(p.from?.toLowerCase(), opAddr, '隐私 getState() 必须以 from=operator 独立调用');
          assert.equal(p.to.toLowerCase(), vaultAddr);
          assert.equal(p.data.toLowerCase(), encodeGetStateCall());
          if (stateMode === 'revert') return { ok: false, error: new RpcError(3, 'execution reverted: NotAuthorized', '0xea8e4eb5') };
          if (stateMode === 'revert_data') return { ok: false, error: new RpcError(-32015, 'VM execution error.', 'Reverted 0xea8e4eb5') };
          if (stateMode === 'empty') return { ok: true, result: '0x' };
          return { ok: true, result: encodeVaultStateReply() };
        }
        return { ok: false, error: new RpcError(-32601, 'unexpected', undefined) };
      });
    },
  };

  const okRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.deepEqual(vaultBatches, [['eth_chainId', 'eth_call'], ['eth_getTransactionCount', 'eth_getCode', 'eth_call']]);
  assert.equal(okRes.onchain.blockNumber, 25_000_123);
  assert.equal(okRes.onchain.nonce, 3);
  assert.equal(okRes.vault.codeVerified, true);
  assert.equal(okRes.vault.codeHashMismatch, false);
  assert.equal(okRes.vault.codeMissing, false);
  assert.equal(okRes.vault.stateReadUnauthorized, false);
  assert.equal(okRes.vault.protocolMatches, true);
  assert.equal(okRes.vault.pairMatches, true);
  assert.equal(okRes.vault.domainMatches, true);
  assert.equal(okRes.vault.vaultEthWei, '12345');

  // getState() NotAuthorized revert 时标 stateReadUnauthorized=true 且不拖垮余额与 codeVerified
  stateMode = 'revert';
  const revertStateRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(revertStateRes.vault.codeVerified, true);
  assert.equal(revertStateRes.vault.stateReadUnauthorized, true);
  assert.equal(revertStateRes.vault.owner, null);
  assert.ok(revertStateRes.vault.error?.includes('拒绝') && revertStateRes.vault.error?.includes('getState()'));
  assert.equal(revertStateRes.onchain.usdcBalanceRaw, '5000000000');

  // P2-1：节点将 0xea8e4eb5 放在 RpcError.data 而非 message 时，同样精准判定 stateReadUnauthorized=true
  stateMode = 'revert_data';
  const revertDataRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(revertDataRes.vault.codeVerified, true);
  assert.equal(revertDataRes.vault.stateReadUnauthorized, true);
  stateMode = 'ok';

  // 未部署合约（eth_getCode='0x' + getState() 返回空 '0x'）
  vaultCode = '0x';
  stateMode = 'empty';
  const undeployedRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(undeployedRes.vault.codeVerified, false);
  assert.equal(undeployedRes.vault.codeMissing, true);
  assert.equal(undeployedRes.vault.codeHashMismatch, false);
  assert.ok(undeployedRes.vault.error?.includes('尚未部署'));

  // eth_getCode 返回奇数长度十六进制 -> 不算 codeHashMismatch，归类代码格式无效
  vaultCode = '0x123';
  stateMode = 'ok';
  const oddHexRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(oddHexRes.vault.codeVerified, false);
  assert.equal(oddHexRes.vault.codeHashMismatch, false);
  assert.ok(oddHexRes.vault.error?.includes('非法 eth_getCode'));

  // 字节码指纹不一致 -> codeHashMismatch=true
  vaultCode = '0x600260005260206000f3';
  const mismatchRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(mismatchRes.vault.codeVerified, false);
  assert.equal(mismatchRes.vault.codeHashMismatch, true);

  // vault.getEthBalance 失败不阻断其余状态读取
  vaultCode = TEST_VAULT_RUNTIME_CODE;
  failVaultEth = true;
  const noVaultEthRes = await readOnchainVaultWalletState(vaultRpc, vaultAddr, opAddr, TEST_VAULT_CODE_HASH, vaultDomain);
  assert.equal(noVaultEthRes.vault.codeVerified, true);
  assert.equal(noVaultEthRes.vault.vaultEthWei, null);
  assert.equal(noVaultEthRes.vault.owner, ownerAddr);
});

test('RPC 降耗回归 B：20s 运行节流不拖慢 5s 挂单、块时间外推防 validTo 越界、成交/拒单强刷、待机/看页/观察模式与手动刷新联动', async () => {
  const OWNER_PK = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec: nowSec - 8,
    guardConfig: {
      ...DEFAULT_VAULT_GUARD_CONFIG,
      maxOrderDuration: 120,
      allowSellOrders: true,
      minSellPrice: 94_000_000n,
    },
  });
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rpc-opt-'));

  let walletBatchCount = 0;
  let rejectNextPostAsInvalid = false;
  const countedRpc: RpcClient = {
    request: (m, p, t) => world.rpc.request(m, p, t),
    async batch(calls, t) {
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      if (calls.some(c => c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr)) {
        walletBatchCount++;
      }
      return world.rpc.batch(calls, t);
    },
  };
  const cowWrapped: CowClient = {
    async postOrder(payload, uid, signal) {
      if (rejectNextPostAsInvalid) {
        rejectNextPostAsInvalid = false;
        await world.bumpOrderEpoch();
        const { CowApiError } = await import('../src/apyx/cow-client.ts');
        throw new CowApiError('rejected', 'InvalidSignature', { httpStatus: 400 });
      }
      return cow.client.postOrder(payload, uid, signal);
    },
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    listAccountOrders: (addr, opts, signal) => cow.client.listAccountOrders(addr, opts, signal),
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => countedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    await engine.setupWallet({
      ...world.binding,
      operatorPrivateKey: OP_PK,
    });
    await engine.saveConfig({
      requestId: 'opt-cfg-1',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120, refreshLeadSec: 30 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'opt-start-1',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: world.vaultAddress,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) 运行未满 20s 时不额外轮询，每笔实际签发的买单各读取一次当前链上状态。
    walletBatchCount = 0;
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(walletBatchCount, 3, '三个独立买档各读取一次签名前钱包状态，未满 20s 无额外轮询');
    assert.equal(cow.postCalls, 3, '20s 钱包节流不得阻慢 5s 买单挂单');
    const postedOrders = engine.stateView().activeOrders;
    assert.equal(postedOrders.length, 3);
    for (const ord of postedOrders) {
      assert.ok(ord.validTo >= nowSec + 60, `外推后的 validTo(${ord.validTo}) 必须 >= nowSec+60(${nowSec + 60})`);
      assert.ok(ord.validTo <= nowSec - 5 + 120, `外推后的 validTo(${ord.validTo}) 不得超链上 block.timestamp+maxOrderDuration`);
    }

    walletBatchCount = 0;
    now += 15_000;
    world.setTimestamp(Math.floor(now / 1000) - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(walletBatchCount, 0);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(walletBatchCount, 1, '满 20s 后应刷新 1 次钱包状态');

    // 2) 实盘买单成交对冲后自动尾随强刷钱包状态
    walletBatchCount = 0;
    const firstOrder = postedOrders[0]!;
    const remoteFirst = cow.orders.get(firstOrder.orderUid)!;
    await world.settle(remoteFirst);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(walletBatchCount, 1, '实盘买单成交完成 STRC 对冲后须尾随强刷 1 次钱包状态');

    // 2b) 实盘卖单成交平空后自动尾随强刷钱包状态
    const activePos = engine.store.listActivePositions('live')[0]!;
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.unwindPosition({ requestId: 'opt-unwind-1', positionId: activePos.id, expectedSessionId: engine.stateView().sessionId! }, 's1');
    const sellOrder = engine.stateView().activeOrders.find(o => o.side === 'sell_apx')!;
    const remoteSell = cow.orders.get(sellOrder.orderUid)!;
    await world.settle(remoteSell);
    const postsBeforeSellFill = cow.postCalls;
    walletBatchCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(cow.postCalls, postsBeforeSellFill + 1, '平空释放的预算允许补回一档买单');
    assert.equal(walletBatchCount, 2, '平空后尾随强刷一次，补买档签名前再读一次');

    // 3) CoW 受理时发生链上 epoch 变更，拒单后立即强刷
    for (const o of engine.stateView().activeOrders) {
      engine.store.updateCowOrder({ ...engine.store.getCowOrder(o.orderUid)!, status: 'expired', updatedAt: now });
    }
    walletBatchCount = 0;
    rejectNextPostAsInvalid = true;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(walletBatchCount, 2, '首档签名前读取一次，CoW 拒单且 inspectOrder 判无效后立即再读取一次');
    assert.equal(engine.stateView().wallet.vault?.orderEpoch, '2', '强刷后应立刻对齐新 orderEpoch');

    // 4) 停机待机：无人看页 300s 节流；stateView({ touch: true }) 切到 30s；观察模式运行同样不走 20s 实盘高频
    for (const p of engine.store.listActivePositions('live')) {
      engine.store.updatePosition({ ...p, status: 'closed', closedAt: now, updatedAt: now });
    }
    const stopSid = engine.stateView().sessionId!;
    await engine.stop({ requestId: 'opt-stop-1', expectedSessionId: stopSid }, 's1');
    walletBatchCount = 0;
    now += 240_000;
    await engine.tick();
    assert.equal(walletBatchCount, 0, '停机且无人看页 240s（<300s）不得刷钱包 RPC');
    now += 60_000;
    await engine.tick();
    assert.equal(walletBatchCount, 1, '停机待机满 300s 应刷新 1 次');

    walletBatchCount = 0;
    engine.stateView({ touch: true });
    now += 29_000;
    await engine.tick();
    assert.equal(walletBatchCount, 0, '页面活跃态未满 30s 不重刷');
    now += 1_000;
    await engine.tick();
    assert.equal(walletBatchCount, 1, '页面活跃态满 30s 刷新 1 次');

    now += 130_000;
    await engine.start({ requestId: 'opt-obs-1', mode: 'observe', expectedRevision: 2 }, 's1');
    walletBatchCount = 0;
    now += 60_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.tick();
    assert.equal(walletBatchCount, 0, '观察模式运行且无人看页不得走 20s 实盘高频刷新主网 RPC');

    // 5) refreshOnchainNow() 手动刷新即时强刷
    await engine.refreshOnchainNow();
    assert.equal(walletBatchCount, 1, '手动 refreshOnchainNow 须即时强刷钱包状态');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC 降耗回归 C：openApyx 手动刷新联动、10s 冷却与 L207 删除 apyx-wallet.json 吊销不复活', async () => {
  const opPk = '0x' + '44'.repeat(32);
  const opAddr = new Wallet(opPk).address.toLowerCase();
  const ownerAddr = '0x' + '88'.repeat(20);
  const dir = mkdtempSync(join(tmpdir(), 'apyx-setup-throttle-'));
  let now = 1_800_000_000_000;
  let walletBatchCount = 0;
  const world = await createVmVaultWorld({ ownerAddr, operatorAddr: opAddr, nowSec: Math.floor(now / 1000) });

  const countedRpc: RpcClient = {
    request: (m, p, t) => world.rpc.request(m, p, t),
    async batch(calls, t) {
      if (calls.some(c => c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase())) {
        walletBatchCount++;
      }
      return world.rpc.batch(calls, t);
    },
  };

  const mgr = openApyx(dir, {
    now: () => now,
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock',
          blockNumber: 256,
          blockTimestamp: now,
          apxTotalSupply: 1_000_000,
          apyTotalSupply: 500_000,
          apyTotalAssetsInApx: 520_000,
          apyVaultRate: 1.04,
          stakedSharePct: 52,
          cappedCr: 0.99,
          cappedCrRoundId: '1',
          cappedCrUpdatedAt: now - 10_000,
          strcOracleUsd: 100,
          strcOracleUpdatedAt: now - 10_000,
          flashLoanCaps: { apyUsd: 100_000, apxUsd: 100_000, usdc: 100_000 },
          curves: makeSnapshot({ now }).curves,
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: { async fetchComparison() { return { ok: true, comparison: makeSnapshot({ now }).strc, error: null, detail: 'mock' }; } },
    execOverrides: {
      cowClient: {
        async postOrder() { return '0x00'; },
        async getOrder() { return null; },
        async listAccountOrders() { return []; },
        async cancelOrders() {},
      },
      createRpcClient: () => countedRpc,
      sleep: async () => {},
    },
  }, { log: () => {} });

  try {
    const engine = mgr.exec!;
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: opPk });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.isHighFreqNeeded(), false, '停机已绑金库不得拉起高频轮询');

    walletBatchCount = 0;
    now += 240_000;
    await engine.tick();
    assert.equal(walletBatchCount, 0, '停机无人看页未满 300s 不得重刷钱包');
    now += 60_000;
    await engine.tick();
    assert.equal(walletBatchCount, 1, '停机无人看页满 300s 刷新 1 次');

    const r1 = await mgr.views.refresh();
    assert.equal(r1.refreshed, true);
    assert.equal(walletBatchCount, 2, '手动 refresh 须联动强刷已绑定金库状态');
    const r2 = await mgr.views.refresh();
    assert.equal(r2.refreshed, false);
    assert.equal(walletBatchCount, 2, '10s 手动刷新冷却期内不得重刷');

    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
    await assert.rejects(
      engine.updateWalletRpc({ rpcUrl: 'https://eth.llamarpc.com' }),
      /L207|移除/,
    );
    assert.equal(engine.stateView().wallet.configured, false, 'L207 删密吊销后必须立即清空内存热私钥');
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false, 'L207 删密后严禁把私钥复活写回磁盘');
  } finally {
    await mgr.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC 降耗回归 D（R3 二轮收口）：拒单刷新立即中断后续档位、多档成交零阻塞对冲、并发刷新与中止脱钩、陈旧钱包 fail-closed 与边界单测', async () => {
  const OWNER_PK = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec: nowSec - 5,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellPrice: 94_000_000n },
  });
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
  const cow = makeFakeCow();
  const timeline: string[] = [];
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const baseBn = makeFakeBinance(bnState);
  let failAllUnwindOrders = false;
  const wrappedBn: VenueConnector = {
    ...baseBn.connector,
    async place(binding, req, opts) {
      if (req.reduceOnly && failAllUnwindOrders) {
        throw new VenueError('rejected', 'binance unwind temporary error');
      }
      timeline.push(req.reduceOnly ? 'unwind' : 'hedge');
      return baseBn.connector.place(binding, req, opts);
    },
  };

  let failWalletRpc = false;
  let corruptVaultStateOnce = false;
  let walletRefreshCount = 0;
  let holdFirstWalletBatch = false;
  let releaseFirstWalletBatch: (() => void) | null = null;
  let firstWalletBatchEntered: (() => void) | null = null;
  let holdSecondWalletBatch = false;
  let releaseSecondWalletBatch: (() => void) | null = null;
  let secondWalletBatchEntered: (() => void) | null = null;
  const countedRpc: RpcClient = {
    request: (m, p, t) => world.rpc.request(m, p, t),
    async batch(calls, t) {
      const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
      const isWalletBatch = calls.some(c => c.method === 'eth_call' && String((c.params[0] as { to?: string })?.to ?? '').toLowerCase() === mcAddr);
      if (isWalletBatch) {
        walletRefreshCount++;
        timeline.push('wallet-refresh');
        if (holdFirstWalletBatch) {
          holdFirstWalletBatch = false;
          firstWalletBatchEntered?.();
          await new Promise<void>(resolve => { releaseFirstWalletBatch = resolve; });
        } else if (holdSecondWalletBatch) {
          holdSecondWalletBatch = false;
          secondWalletBatchEntered?.();
          await new Promise<void>(resolve => { releaseSecondWalletBatch = resolve; });
        }
        if (failWalletRpc) throw new Error('alchemy 429 quota exceeded');
      }
      const isGetStateCall = (c: RpcCall | undefined) => {
        if (c?.method !== 'eth_call') return false;
        const p = c.params[0] as { to?: string; data?: string } | undefined;
        return p?.to?.toLowerCase() === world.vaultAddress && p?.data?.toLowerCase() === encodeGetStateCall();
      };
      if (corruptVaultStateOnce && calls.some(isGetStateCall)) {
        corruptVaultStateOnce = false;
        const real = await world.rpc.batch(calls, t);
        return real.map((entry, idx) => (
          isGetStateCall(calls[idx])
            ? { ok: false as const, error: new RpcError(-32000, 'temporary state read failure', undefined) }
            : entry
        ));
      }
      return world.rpc.batch(calls, t);
    },
  };

  let rejectPostsCount = 0;
  let postAttemptCount = 0;
  let afterSigning: (() => Promise<void>) | undefined;
  const cowWrapped: CowClient = {
    async postOrder(payload, uid, signal) {
      postAttemptCount++;
      if (rejectPostsCount > 0) {
        rejectPostsCount--;
        await afterSigning?.();
        const { CowApiError } = await import('../src/apyx/cow-client.ts');
        throw new CowApiError('rejected', 'InvalidSignature', { httpStatus: 400 });
      }
      return cow.client.postOrder(payload, uid, signal);
    },
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    listAccountOrders: (addr, opts, signal) => cow.client.listAccountOrders(addr, opts, signal),
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-d-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: wrappedBn,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => countedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    await engine.setupWallet({
      ...world.binding,
      operatorPrivateKey: OP_PK,
    });
    await engine.recoverOnBoot(new AbortController().signal);

    // 1) P1 #3a：已有旧钱包缓存时若 start('live') 强制刷新失败，必须 502 fail-closed 拒启且 computeLiveBlockers 暴露失败
    failWalletRpc = true;
    now += 240_000;
    nowSec = Math.floor(now / 1000);
    await assert.rejects(
      engine.start({
        requestId: 'd-start-fail', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 502 && (err as { code?: string }).code === 'rpc_unavailable',
    );
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('执行钱包主网 RPC 读取失败')));
    failWalletRpc = false;

    // 2) L089 双向乱序验证
    await world.setOperatorEthWei(2n * 10n ** 18n);
    const enteredFirst = new Promise<void>(resolve => { firstWalletBatchEntered = resolve; });
    holdFirstWalletBatch = true;
    const slowPoll = (engine as unknown as { refreshWalletOnchainState: (s: AbortSignal, f: boolean) => Promise<void> })
      .refreshWalletOnchainState(new AbortController().signal, true);
    await enteredFirst;
    await world.setOperatorEthWei(3n * 10n ** 18n);
    await (engine as unknown as { refreshWalletOnchainState: (s: AbortSignal, f: boolean) => Promise<void> })
      .refreshWalletOnchainState(new AbortController().signal, true);
    assert.equal(engine.stateView().wallet.onchain?.ethWei, (3n * 10n ** 18n).toString());
    releaseFirstWalletBatch!();
    await slowPoll;
    assert.equal(engine.stateView().wallet.onchain?.ethWei, (3n * 10n ** 18n).toString(), '迟到的旧 seq 响应绝不得覆写更新的链上余额');

    const enteredSeq1 = new Promise<void>(resolve => { firstWalletBatchEntered = resolve; });
    const enteredSeq2 = new Promise<void>(resolve => { secondWalletBatchEntered = resolve; });
    holdFirstWalletBatch = true;
    holdSecondWalletBatch = true;
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    const startConcurrent = engine.start({
      requestId: 'd-start-race-fail', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await enteredSeq1;
    const bgManual = engine.refreshOnchainNow();
    await enteredSeq2;
    failWalletRpc = true;
    releaseFirstWalletBatch!();
    await assert.rejects(
      startConcurrent,
      (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 502 && (err as { code?: string }).code === 'rpc_unavailable',
      '并发 refreshOnchainNow 在途时，先返回报错的 start(live) 强刷不得被 seq 门禁静默丢弃',
    );
    failWalletRpc = false;
    releaseSecondWalletBatch!();
    await bgManual;
    assert.equal(engine.stateView().wallet.onchainError, null, '随后返回的更新 seq N+1 成功响应应正常覆盖恢复状态');

    // 3) computeValidToSec 边界单测
    const computeValidTo = (
      ns: number,
      ttl: number,
      maxDur: number,
      blockSec: number,
      checkedSec: number,
    ): number => (engine as unknown as {
      computeValidToSec: (n: number, c: typeof DEFAULT_APYX_EXEC_CONFIG, v: { maxOrderDuration: number }, w: { blockTimestamp: number; checkedAt: number }) => number;
    }).computeValidToSec(
      ns,
      { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: ttl },
      { maxOrderDuration: maxDur },
      { blockTimestamp: blockSec * 1000, checkedAt: checkedSec * 1000 },
    );
    assert.equal(computeValidTo(nowSec, 120, 120, nowSec + 10, nowSec), nowSec + 120);
    // P1-1：estBlockSec=nowSec-8, maxDur=65 -> validFrom 最大为 refSec=nowSec-8，故 validTo 须同步钳制至 validFrom+maxDur=nowSec+57（与 CowSignerVault.sol:474 严格一致）
    assert.equal(computeValidTo(nowSec, 120, 65, nowSec - 8, nowSec), nowSec + 57);
    assert.equal(computeValidTo(nowSec + 200, 120, 120, nowSec - 8, nowSec), nowSec + 200 + 120);

    // 4) 多档实盘买单同拍成交，全部 Binance 对冲先完成，之后才统一强刷 1 次钱包 RPC
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.start({
      requestId: 'd-start-ok', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    const liveOrders = engine.stateView().activeOrders;
    assert.equal(liveOrders.length, 3);
    for (const ord of liveOrders.slice(0, 2)) {
      await world.settle(cow.orders.get(ord.orderUid)!);
    }
    timeline.length = 0;
    walletRefreshCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.deepEqual(timeline, ['hedge', 'hedge', 'wallet-refresh'], '多档同拍成交须先完成全部 Binance 对冲再统一强刷 1 次钱包');
    assert.equal(walletRefreshCount, 1);

    const pos0 = engine.store.listActivePositions('live')[0]!;
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.988, curveBuy: 0.99 });
    await engine.unwindPosition({ requestId: 'd-unwind-fail-short', positionId: pos0.id, expectedSessionId: engine.stateView().sessionId! }, 's1');
    const sellOrd = engine.stateView().activeOrders.find(o => o.side === 'sell_apx')!;
    await world.settle(cow.orders.get(sellOrd.orderUid)!);
    failAllUnwindOrders = true;
    walletRefreshCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(walletRefreshCount, 1, '卖单成交即使 Binance 平空失败仍须强刷 1 次钱包余额');
    failAllUnwindOrders = false;
    for (const p of engine.store.listActivePositions('live')) {
      engine.store.updatePosition({ ...p, status: 'closed', closedAt: now, updatedAt: now });
    }
    for (const o of engine.stateView().activeOrders) {
      engine.store.updateCowOrder({ ...engine.store.getCowOrder(o.orderUid)!, status: 'expired', updatedAt: now });
    }
    bnState.shortQty = '0';
    if (engine.stateView().status !== 'running') {
      await engine.start({
        requestId: 'd-restart-live', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
    }

    // 5) 实盘运行期自定义执行 RPC 连续失败超 60s -> fail-closed 拦单
    failWalletRpc = true;
    now += 65_000;
    nowSec = Math.floor(now / 1000);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    postAttemptCount = 0;
    await engine.tick();
    assert.equal(postAttemptCount, 0, '执行钱包 RPC 持续超期必须 fail-closed 禁止挂新买单');
    const unavailable = engine.stateView();
    assert.equal(unavailable.wallet.onchain, null, 'RPC 报错后立即清除 Vault 钱包快照，禁止基于旧身份签名');
    assert.match(unavailable.blockReason ?? '', /alchemy 429 quota exceeded/);
    assert.ok(unavailable.liveBlockers.some(b => b.includes('执行钱包主网 RPC 读取失败')));
    failWalletRpc = false;

    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    for (const o of engine.stateView().activeOrders) {
      engine.store.updateCowOrder({ ...engine.store.getCowOrder(o.orderUid)!, status: 'expired', updatedAt: now });
    }

    // 6) Tier 0 拒单刷新遇 getState() 临时失败（orderEpoch=null）-> 干净 break 零 BigInt(null) 崩溃；5s 内再拒单不重刷
    afterSigning = async () => { await world.bumpOrderEpoch(); corruptVaultStateOnce = true; };
    rejectPostsCount = 3;
    postAttemptCount = 0;
    walletRefreshCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(postAttemptCount, 1, 'Tier 0 拒单并刷新到 orderEpoch=null 后必须立刻 break，不得继续签发后续档位或抛 BigInt(null)');
    assert.equal(walletRefreshCount, 2, '首档签名前读取及拒单后读取各一次');
    assert.equal(engine.stateView().wallet.vault?.orderEpoch, null);
    rejectPostsCount = 0;
    afterSigning = undefined;

    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    for (const o of engine.stateView().activeOrders) {
      engine.store.updateCowOrder({ ...engine.store.getCowOrder(o.orderUid)!, status: 'expired', updatedAt: now });
    }
    afterSigning = () => world.bumpOrderEpoch();
    rejectPostsCount = 1;
    walletRefreshCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(walletRefreshCount, 2, '签名前与拒单后各读一次');
    afterSigning = () => world.bumpOrderEpoch();
    rejectPostsCount = 1;
    walletRefreshCount = 0;
    now += 2_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(walletRefreshCount, 1, '5s 冷却内只读签名前状态，拒单不增加强刷');

    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    for (const o of engine.stateView().activeOrders) {
      engine.store.updateCowOrder({ ...engine.store.getCowOrder(o.orderUid)!, status: 'expired', updatedAt: now });
    }
    afterSigning = async () => { await world.bumpOrderEpoch(); await world.pauseVault(); };
    rejectPostsCount = 1;
    postAttemptCount = 0;
    walletRefreshCount = 0;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec - 5);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(postAttemptCount, 1, 'P0：链上 bump+pause 后 Tier 0 拒单刷新须立即 break，严禁后续档位用新 epoch 绕过 paused 检查发单');
    assert.equal(walletRefreshCount, 2, '签名前与链上暂停后的拒单各触发一次读取');
    assert.equal(engine.stateView().wallet.vault?.paused, true);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.93, curveBuy: 0.935 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // 7) 并发 POST /api/apyx/refresh 重叠 feed.inflightPoll、HTTP signal 中止脱钩、eth_getCode 单项非法保留报错与 walletEpoch 冷却重置
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r3-d2-'));
  let now2 = 1_800_000_000_000;
  let releaseFeedPoll: (() => void) | null = null;
  let feedPollEntered: (() => void) | null = null;
  let holdVaultPoll = false;
  let releaseVaultPoll: (() => void) | null = null;
  let vaultPollEntered: (() => void) | null = null;
  let vaultBatchCalls = 0;
  let badCodeMode = false;
  const world2 = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec: Math.floor(now2 / 1000) });

  const mockRpc2: RpcClient = {
    request: (m, p, t) => world2.rpc.request(m, p, t),
    async batch(calls, t) {
      const isVaultBatch1 = calls.length === 2 && calls[0]?.method === 'eth_chainId' && calls[1]?.method === 'eth_call';
      const isVaultBatch2 = calls.some(c => c.method === 'eth_getCode');
      if (isVaultBatch1) {
        vaultBatchCalls++;
        if (holdVaultPoll) {
          holdVaultPoll = false;
          vaultPollEntered?.();
          await new Promise<void>(resolve => { releaseVaultPoll = resolve; });
        }
      }
      const res = await world2.rpc.batch(calls, t);
      if (badCodeMode && isVaultBatch2) {
        return res.map((entry, idx) => (calls[idx]?.method === 'eth_getCode' ? { ok: true as const, result: null } : entry));
      }
      return res;
    },
  };

  const mgr2 = openApyx(dir2, {
    now: () => now2,
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        if (feedPollEntered) {
          const fn = feedPollEntered;
          feedPollEntered = null;
          fn();
          await new Promise<void>(resolve => { releaseFeedPoll = resolve; });
        }
        return {
          endpointLabel: 'mock',
          blockNumber: 256,
          blockTimestamp: now2,
          apxTotalSupply: 1_000_000,
          apyTotalSupply: 500_000,
          apyTotalAssetsInApx: 520_000,
          apyVaultRate: 1.04,
          stakedSharePct: 52,
          cappedCr: 0.99,
          cappedCrRoundId: '1',
          cappedCrUpdatedAt: now2 - 10_000,
          strcOracleUsd: 100,
          strcOracleUpdatedAt: now2 - 10_000,
          flashLoanCaps: { apyUsd: 100_000, apxUsd: 100_000, usdc: 100_000 },
          curves: makeSnapshot({ now: now2 }).curves,
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: { async fetchComparison() { return { ok: true, comparison: makeSnapshot({ now: now2 }).strc, error: null, detail: 'mock' }; } },
    execOverrides: {
      cowClient: { async postOrder() { return '0x00'; }, async getOrder() { return null; }, async listAccountOrders() { return []; }, async cancelOrders() {} },
      createRpcClient: () => mockRpc2,
      sleep: async () => {},
    },
  }, { log: () => {} });

  try {
    assert.deepEqual(await mgr2.exec!.refreshOnchainNow(), { refreshed: false });

    await mgr2.exec!.setupWallet({ ...world2.binding, operatorPrivateKey: OP_PK });

    vaultBatchCalls = 0;
    const feedWait = new Promise<void>(resolve => { feedPollEntered = resolve; });
    const bgFeed = mgr2.views.refresh();
    await feedWait;
    const c1 = mgr2.views.refresh();
    const c2 = mgr2.views.refresh();
    const c3 = mgr2.views.refresh();
    releaseFeedPoll!();
    await Promise.all([bgFeed, c1, c2, c3]);
    assert.equal(vaultBatchCalls, 1, '并发 refresh 重叠 feed.inflightPoll 时 exec.refreshOnchainNow 单飞+冷却仅发 1 次 RPC');

    now2 += 12_000;
    const pollWait = new Promise<void>(resolve => { vaultPollEntered = resolve; });
    holdVaultPoll = true;
    const callerCtrl = new AbortController();
    const abortedCall = mgr2.exec!.refreshOnchainNow(callerCtrl.signal);
    await pollWait;
    callerCtrl.abort(new DOMException('client disconnected', 'AbortError'));
    await assert.rejects(abortedCall, /client disconnected|AbortError/);
    releaseVaultPoll!();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(mgr2.exec!.stateView().wallet.onchainError, null, 'HTTP 客户端取消不得污染持久 onchainError');

    badCodeMode = true;
    now2 += 12_000;
    await mgr2.exec!.refreshOnchainNow();
    assert.ok(
      mgr2.exec!.stateView().wallet.vault?.error?.includes('读取金库合约代码失败'),
      'eth_getCode 单项非法 null 时须暴露错误给前端',
    );
    badCodeMode = false;

    now2 += 2_000;
    await mgr2.exec!.updateWalletRpc({ rpcUrl: 'https://eth.llamarpc.com' });
    assert.deepEqual(await mgr2.exec!.refreshOnchainNow(), { refreshed: true }, 'walletEpoch 切换后不应被旧代次 10s 冷却拦截');
  } finally {
    await mgr2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('方案 B（Vault 零 Gas 无缝接力）：主网 15m finalized 滞后跨多代 0 空档、重启持久化、超龄待最终化 fail-closed、blockTimestamp 钳制与未知/prepared 单绝不漂白', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-rollover-'));
  const OP_PK = '0x' + '61'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '62'.repeat(32)).address.toLowerCase();
  let now = 1_800_500_000_000;
  let nowSec = Math.floor(now / 1000);

  // 严格满额 + 0 ETH 零 Gas 模式：500 + 1000 + 1500 = 3000 = maxTotalUsdc = vaultUsdcBal = vaultUsdcAllow
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    operatorEthWei: 0n,
    vaultUsdcRaw: 3_000_000_000n,
    usdcAllowRaw: 3_000_000_000n,
    cr1e8: 98_500_000n,
    nowSec,
  });
  const postedPayloads = new Map<string, {
    sellToken: string; buyToken: string; receiver: string; sellAmount: bigint; buyAmount: bigint; validTo: number; signature: string;
  }>();
  const cow = makeFakeCow();
  const basePostOrder = cow.client.postOrder;
  cow.client.postOrder = async (payload, expectedUid, sig) => {
    const uid = await basePostOrder(payload, expectedUid, sig);
    postedPayloads.set(uid, {
      sellToken: payload.sellToken,
      buyToken: payload.buyToken,
      receiver: payload.receiver,
      sellAmount: BigInt(payload.sellAmount),
      buyAmount: BigInt(payload.buyAmount),
      validTo: payload.validTo,
      signature: payload.signature,
    });
    return uid;
  };
  const binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  let snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });

  let finalizedLagSec = 900;
  const laggedRpc: RpcClient = {
    async request(method, params) {
      const res = await world.rpc.request(method, params);
      if (method === 'eth_getBlockByNumber' && String(params[0]) === 'finalized' && res && typeof res === 'object') {
        const blk = res as Record<string, unknown>;
        const ts = Number(BigInt(String(blk.timestamp)));
        const laggedTs = Math.max(1, ts - finalizedLagSec);
        return { ...blk, timestamp: toQuantity(laggedTs) };
      }
      return res;
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await laggedRpc.request(c.method, c.params) });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          out.push({ ok: false, error: new RpcError(-32000, msg, undefined) });
        }
      }
      return out;
    },
  };

  const makeEngine = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: binance.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => laggedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  let engine = makeEngine();
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.saveConfig({
      requestId: 'cfg-vault-rollover',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 20, minEthGas: 0 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'start-vault-rollover', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) 第 1 代 3 单满额挂出
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const gen1ValidTo = engine.stateView().activeOrders[0]!.validTo;

    // 2) 推进至临期接力窗（validTo - 20s）：0 Gas 挂出第 2 代 3 单，全部通过模拟 Vault 替身验签
    now = (gen1ValidTo - 20) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0);
    assert.equal(cow.postCalls, 6);
    const overlapView = engine.stateView();
    assert.equal(overlapView.summary.activeBuyNotionalUsdc, 3000);
    assert.equal(overlapView.summary.grossBuyNotionalUsdc, 6000);
    assert.equal(overlapView.summary.rolloverOrderCount, 3);
    const gen2Orders = overlapView.activeOrders.filter(o => o.validTo > gen1ValidTo);
    assert.equal(gen2Orders.length, 3);
    const gen2ValidTo = gen2Orders[0]!.validTo;
    for (const o of gen2Orders) {
      assert.equal(await world.verifyOrderOnVault(postedPayloads.get(o.orderUid)!, nowSec), true);
    }
    for (const tp of overlapView.tierPreviews) {
      assert.ok(tp.activeOrderUid && gen2Orders.some(o => o.orderUid === tp.activeOrderUid));
      assert.ok(tp.rolloverOrderUid && !gen2Orders.some(o => o.orderUid === tp.rolloverOrderUid));
    }

    // 3) 跨过第 1 代 validTo（但 finalized 仍滞后 900s 未覆盖 gen1ValidTo），重启后第 3 代照常 0 Gas 无缝接力
    now = (gen1ValidTo + 5) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.filter(o => o.rolloverState === 'natural_expired').length, 3);

    engine.close();
    engine = makeEngine();
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'restart-vault-rollover', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    assert.equal(engine.stateView().summary.activeBuyNotionalUsdc, 3000);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 3);

    now = (gen2ValidTo - 20) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(cow.postCalls, 9, '主网 15m finalized 滞后期间，第 3 代仍可 0 空档零 Gas 接力');
    assert.equal(engine.stateView().summary.activeBuyNotionalUsdc, 3000);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 6);
    assert.equal(world.broadcastVaultCalls.length, 0);

    // 4) 待最终化队列超过 MAX_FINALIZING_TAIL_AGE_SEC（30 分钟停滞）-> fail-closed 停挂
    const gen3ValidTo = Math.max(...engine.stateView().activeOrders.map(o => o.validTo));
    now = (gen1ValidTo + MAX_FINALIZING_TAIL_AGE_SEC + 30) * 1000;
    nowSec = Math.floor(now / 1000);
    finalizedLagSec = MAX_FINALIZING_TAIL_AGE_SEC + 600;
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(cow.postCalls, 9, '待最终化队列超过 30 分钟停滞上限必须 fail-closed 停挂新单');

    // 5) 主网 finality 恢复追平（lag=0）：旧代次全部归档为 expired 并恢复挂单
    finalizedLagSec = 0;
    now = (gen3ValidTo + MAX_FINALIZING_TAIL_AGE_SEC + 120) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(cow.postCalls, 12, 'finality 追平归档旧单后立即恢复挂单');
    assert.equal(engine.stateView().activeOrders.length, 3);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 0);

    // 6) blockTimestamp 滞后钳制导致新单出生即临期 -> 安全跳过不抛错
    const clampDir = mkdtempSync(join(tmpdir(), 'apyx-vault-clamp-'));
    const clampedWorld = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 0n,
      vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec,
      guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, maxOrderDuration: 120 },
    });
    const clampCow = makeFakeCow();
    const clampEngine = new ApyxExecEngine({
      dataDir: clampDir, getMonitorSnapshot: () => snap, binance: binance.connector, binanceBinding: BINANCE_BINDING,
      cowClient: clampCow.client, createRpcClient: () => clampedWorld.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await clampEngine.setupWallet({ ...clampedWorld.binding, operatorPrivateKey: OP_PK });
      await clampEngine.saveConfig({
        requestId: 'cfg-clamp', expectedRevision: 1,
        config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120, refreshLeadSec: 80, minEthGas: 0 },
      }, 's1');
      await clampEngine.recoverOnBoot(new AbortController().signal);
      await clampEngine.start({
        requestId: 'start-clamp', mode: 'live', expectedRevision: 2,
        confirmWallet: clampedWorld.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await clampEngine.tick();
      assert.equal(clampCow.postCalls, 3);
      const v0 = clampEngine.stateView().activeOrders[0]!.validTo;
      now = (v0 - 70) * 1000;
      nowSec = Math.floor(now / 1000);
      await clampedWorld.updateOracleCr(98_500_000n, nowSec - 45);
      snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
      await clampEngine.tick();
      assert.equal(clampCow.postCalls, 3, 'blockTimestamp 滞后钳制导致出生即临期时须安全跳过');
    } finally {
      await clampEngine.drain();
      rmSync(clampDir, { recursive: true, force: true });
    }

    // 7) 503 发单未知 unknown 与 prepared 跨 validTo 绝不写入 natural_expired，且 tierPreviews 按代次降序不误标“接力旧单”
    const uDir = mkdtempSync(join(tmpdir(), 'apyx-vault-503-'));
    const uCow = makeFakeCow();
    const uBasePost = uCow.client.postOrder;
    let uFailCount = 1;
    uCow.client.postOrder = async (payload, expectedUid, sig) => {
      if (uFailCount > 0) {
        uFailCount--;
        uCow.postCalls++;
        throw new CowApiError('uncertain', 'CoW API 服务异常（HTTP 503）', { httpStatus: 503 });
      }
      return uBasePost(payload, expectedUid, sig);
    };
    const uEngine = new ApyxExecEngine({
      dataDir: uDir, getMonitorSnapshot: () => snap, binance: binance.connector, binanceBinding: BINANCE_BINDING,
      cowClient: uCow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await uEngine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await uEngine.saveConfig({
        requestId: 'cfg-503', expectedRevision: 1,
        config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 20, minEthGas: 0 },
      }, 's1');
      await uEngine.recoverOnBoot(new AbortController().signal);
      await uEngine.start({
        requestId: 'start-503', mode: 'live', expectedRevision: 2,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await uEngine.tick();
      const t0Unknown = uEngine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
      const t1Open = uEngine.stateView().activeOrders.find(o => o.tierIndex === 1)!;
      assert.equal(t0Unknown.status, 'unknown');

      now = (t1Open.validTo - 15) * 1000;
      nowSec = Math.floor(now / 1000);
      await world.updateOracleCr(98_500_000n, nowSec);
      snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
      uFailCount = 1;
      await uEngine.tick();
      const t1Orders = uEngine.stateView().activeOrders.filter(o => o.tierIndex === 1);
      const t1NewUnknown = t1Orders.find(o => o.orderUid !== t1Open.orderUid)!;
      assert.equal(t1NewUnknown.status, 'unknown');
      const tp1 = uEngine.stateView().tierPreviews[1]!;
      assert.equal(tp1.activeOrderUid, t1NewUnknown.orderUid, 'R1 P3：tierPreviews 按 validTo DESC 选主次');
      assert.equal(tp1.rolloverOrderUid, t1Open.orderUid);

      const preparedStub = { ...t0Unknown, orderUid: `0x${'ab'.repeat(56)}`, tierIndex: 2, status: 'prepared' as const, validTo: t0Unknown.validTo };
      uEngine.store.db.prepare('DELETE FROM apyx_cow_orders WHERE tier_index = 2').run();
      uEngine.store.insertCowOrder(preparedStub);
      for (const ord of [t0Unknown, preparedStub]) {
        uCow.orders.set(ord.orderUid, {
          uid: ord.orderUid, owner: ord.owner, receiver: ord.owner,
          sellToken: ord.sellToken, buyToken: ord.buyToken,
          sellAmount: ord.sellAmountRaw, buyAmount: ord.buyAmountRaw,
          feeAmount: '0', partiallyFillable: false, signingScheme: 'eip1271',
          sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
          appDataHash: COW_DEFAULT_APP_DATA_HASH,
          settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
          signature: `0x${'11'.repeat(65)}`,
          executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0', executedFeeAmount: '0',
          validTo: ord.validTo, kind: 'sell', status: 'expired', creationDate: new Date(now).toISOString(),
        });
      }
      const callsBeforeExp = uCow.postCalls;
      now = (t0Unknown.validTo + 10) * 1000;
      nowSec = Math.floor(now / 1000);
      await world.updateOracleCr(98_500_000n, nowSec);
      snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '200', strcMark: 100, strcOracleUsd: 100 });
      await uEngine.tick();
      assert.equal(uEngine.store.getCowOrder(t0Unknown.orderUid)?.rolloverState, null, '发单超时 unknown 绝不可漂白为 natural_expired');
      assert.equal(uEngine.store.getCowOrder(preparedStub.orderUid)?.rolloverState, null, 'prepared 跨 validTo 绝不可漂白为 natural_expired');
      assert.equal(uCow.postCalls, callsBeforeExp, 'tier 0/2 未知与 prepared 单严格阻断重挂');
    } finally {
      await uEngine.drain();
      rmSync(uDir, { recursive: true, force: true });
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('方案 B（EOA 先挂后撤 0 空档）：新单拒收保留旧单、撤单 503 重撤保留 rolloverState、并发 pause 不误撤与 404->unknown->open 防静默解撤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-eoa-rollover-'));
  let now = 1_800_600_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
  const rpcState = {
    trades: [] as ReturnType<typeof tradeLog>[],
    filledAmounts: new Map<string, bigint>(),
    blockTime: () => Math.floor(now / 1000),
    ethWei: 10n ** 17n,
    usdcBal: 3_000_000_000n,
    usdcAllow: 3_000_000_000n,
    apxBal: 0n,
    apxAllow: 0n,
  };
  const cow = makeFakeCow();
  const basePostOrder = cow.client.postOrder;
  const baseCancelOrders = cow.client.cancelOrders;
  let rejectNextPostCount = 0;
  let failNextCancelCount = 0;
  let onPostEnterHook: (() => Promise<void>) | null = null;
  cow.client.postOrder = async (payload, expectedUid, sig) => {
    if (onPostEnterHook) {
      const fn = onPostEnterHook;
      onPostEnterHook = null;
      await fn();
    }
    if (rejectNextPostCount > 0) {
      rejectNextPostCount--;
      cow.postCalls++;
      throw new CowApiError('rejected', 'CoW API 拒绝请求（HTTP 400）SimulatedReject', { httpStatus: 400 });
    }
    return basePostOrder(payload, expectedUid, sig);
  };
  cow.client.cancelOrders = async (payload, sig) => {
    if (failNextCancelCount > 0) {
      failNextCancelCount--;
      throw new CowApiError('uncertain', 'CoW API 服务异常（HTTP 503）', { httpStatus: 503 });
    }
    return baseCancelOrders(payload, sig);
  };
  const binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: binance.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => makeFakeRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    cancelGraceMs: 30_000,
    log: () => {},
  });

  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.saveConfig({
      requestId: 'cfg-eoa-15', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 15 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'start-eoa-15', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const gen1 = engine.stateView().activeOrders;
    const gen1T0 = gen1.find(o => o.tierIndex === 0)!;
    const gen1ValidTo = gen1T0.validTo;

    rejectNextPostCount = 1;
    now = (gen1ValidTo - 15) * 1000;
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(gen1T0.orderUid)?.status, 'open', '接力新单拒收时旧单绝不能被撤销');
    assert.equal(cow.canceledBatches.length, 1);
    assert.equal(cow.canceledBatches[0]!.length, 2);
    for (const old of gen1.filter(o => o.tierIndex !== 0)) {
      assert.equal(engine.store.getCowOrder(old.orderUid)?.rolloverState, 'eoa_rollover_canceled');
    }

    failNextCancelCount = 1;
    now += 2_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    const t0After503 = engine.store.getCowOrder(gen1T0.orderUid)!;
    assert.equal(t0After503.status, 'canceling');
    assert.equal(t0After503.rolloverState, 'eoa_rollover_canceled', '撤单 503 失败后仍保留持久化接力标记');
    assert.equal(t0After503.cancelRequestedAt, null);
    assert.equal(engine.stateView().summary.activeBuyNotionalUsdc, 3000, '槽位有效占用维持 3000');

    now += 2_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(cow.canceledBatches.length, 2);
    assert.deepEqual(cow.canceledBatches[1], [gen1T0.orderUid]);
    assert.ok(engine.store.getCowOrder(gen1T0.orderUid)!.cancelRequestedAt !== null);
    assert.equal(engine.stateView().activeOrders.filter(o => o.status === 'open').length, 3);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 3);

    now = (gen1ValidTo + 65) * 1000;
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    for (const old of gen1) {
      assert.equal(engine.store.getCowOrder(old.orderUid)?.status, 'expired');
    }
    assert.equal(engine.stateView().activeOrders.length, 3);
    assert.equal(engine.stateView().summary.rolloverOrderCount, 0);

    // R1 P2 #2：带 cancelRequestedAt 的 unknown 回显 open 时严禁静默改回 open
    const gen2T0 = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    engine.store.db.prepare("UPDATE apyx_cow_orders SET status = 'unknown', cancel_requested_at = ? WHERE order_uid = ?")
      .run(now - 35_000, gen2T0.orderUid);
    const cancelsBefore = cow.canceledBatches.length;
    await engine.tick();
    assert.equal(cow.canceledBatches.length, cancelsBefore + 1, '带 cancelRequestedAt 的 unknown 回显 open 时必须重发撤单');
    assert.equal(engine.store.getCowOrder(gen2T0.orderUid)?.status, 'canceling');

    // 并发 pause 发生在临期接力 postOrder 期间：跳过 rolloverCancelTargets，不写入 eoa_rollover_canceled
    const gen2T1 = engine.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    now = (gen2T1.validTo - 10) * 1000;
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 });
    const sessionId = engine.stateView().sessionId!;
    onPostEnterHook = async () => {
      await engine.pause({ requestId: 'pause-mid-rollover', expectedSessionId: sessionId }, 's1');
    };
    await engine.tick();
    assert.equal(engine.stateView().status, 'paused');
    assert.equal(engine.store.getCowOrder(gen2T1.orderUid)?.rolloverState, null, '并发 pause 接管撤单不得落盘 eoa_rollover_canceled');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('方案 B（模拟 Vault 结算重叠期成交 + R1 P0 #1 L054 滞后/失败保守扣减 + R1 P0 #2 缺 Gas 冻结同拍禁挂 + 退出卖单严禁重叠）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rollover-p0-'));
  const OP_PK = '0x' + '71'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '72'.repeat(32)).address.toLowerCase();
  let now = 1_800_700_000_000;
  let nowSec = Math.floor(now / 1000);

  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    operatorEthWei: 2n * 10n ** 18n,
    vaultUsdcRaw: 3_000_000_000n,
    usdcAllowRaw: 3_000_000_000n,
    cr1e8: 98_500_000n,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true },
    deferReceipts: true,
  });
  const cow = makeFakeCow();
  const binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  let snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });

  let failWalletRefreshOnce = false;
  let lagWalletBlockBy1WithOldBal: { balRaw: bigint; allowRaw: bigint } | null = null;
  let walletBatchCalls = 0;
  const interceptedRpc: RpcClient = {
    async request(method, params) {
      return world.rpc.request(method, params);
    },
    async batch(calls) {
      const isWalletPoll = calls.some(isMulticall3WalletCall);
      if (isWalletPoll) {
        walletBatchCalls++;
        if (failWalletRefreshOnce) {
          failWalletRefreshOnce = false;
          throw new RpcError(-32000, 'simulated post-fill wallet rpc timeout', undefined);
        }
        const out = await world.rpc.batch(calls);
        if (lagWalletBlockBy1WithOldBal) {
          const fake = lagWalletBlockBy1WithOldBal;
          lagWalletBlockBy1WithOldBal = null;
          return out.map((o, i) => {
            if (!o.ok || !isMulticall3WalletCall(calls[i]!)) return o;
            return {
              ok: true,
              result: patchMulticall3WalletReply(String(o.result), {
                blockDelta: -1n,
                usdcBalRaw: fake.balRaw,
                usdcAllowRaw: fake.allowRaw,
              }),
            };
          });
        }
        return out;
      }
      return world.rpc.batch(calls);
    },
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: binance.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => interceptedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.saveConfig({
      requestId: 'cfg-max-5000', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 5000 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'start-p0', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) 首拍 3 单 -> 推进至临期（validTo - 25s）挂出 3 张接力新单（6 单重叠）
    await engine.tick();
    const gen1 = engine.stateView().activeOrders;
    const o0 = gen1.find(o => o.tierIndex === 0)!;
    const o1 = gen1.find(o => o.tierIndex === 1)!;
    const o2 = gen1.find(o => o.tierIndex === 2)!;

    now = (o0.validTo - 25) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 6);
    const n0 = engine.stateView().activeOrders.find(o => o.tierIndex === 0 && o.orderUid !== o0.orderUid)!;
    const n1 = engine.stateView().activeOrders.find(o => o.tierIndex === 1 && o.orderUid !== o1.orderUid)!;
    const n2 = engine.stateView().activeOrders.find(o => o.tierIndex === 2 && o.orderUid !== o2.orderUid)!;

    // 2) R1 P0 #1a（L054）：结算 O1 ($1000)，拦截成交后 wallet 刷新抛 RPC 超时 -> 保守扣减 1000 并立刻优先回撤 N1
    const prevWalletRefreshes = walletBatchCalls;
    const origGetOrder = cow.client.getOrder;
    let triggerFillOnOrderPoll = true;
    cow.client.getOrder = async (uid, sig) => {
      if (triggerFillOnOrderPoll && uid === o1.orderUid) {
        triggerFillOnOrderPoll = false;
        await world.settle(cow.orders.get(o1.orderUid)!);
        failWalletRefreshOnce = true;
      }
      return origGetOrder(uid, sig);
    };
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    cow.client.getOrder = origGetOrder;
    assert.ok(walletBatchCalls > prevWalletRefreshes);
    assert.equal(engine.stateView().activePositions.length, 1);
    assert.equal(world.broadcastVaultCalls.length, 1);
    assert.equal(engine.store.getCowOrder(n1.orderUid)?.status, 'canceling', 'L054：成交后 RPC 刷新失败时仍须保守扣减并立刻优先回撤 N1');
    assert.equal(engine.store.getCowOrder(o0.orderUid)?.status, 'open');
    assert.equal(engine.store.getCowOrder(o2.orderUid)?.status, 'open');
    assert.equal(engine.store.getCowOrder(n2.orderUid)?.status, 'open');

    // 3) 下一拍 N1 仍在 canceling/pending 中 -> 严禁连锁误撤第 0/2 档
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 1, 'N1 canceling 期间绝不连锁误撤其他健康档位');

    await world.minePending();
    world.setDeferReceipts(false);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(n1.orderUid)?.status, 'canceled');

    // 4) R1 P0 #1b（L054）：结算 O0 ($500)，命中滞后 1 块返回旧余额 2000 -> 保守扣减至 1500 并回撤 N0
    const callsBeforeO0 = world.broadcastVaultCalls.length;
    let triggerO0Fill = true;
    cow.client.getOrder = async (uid, sig) => {
      if (triggerO0Fill && uid === o0.orderUid) {
        triggerO0Fill = false;
        await world.settle(cow.orders.get(o0.orderUid)!);
        lagWalletBlockBy1WithOldBal = { balRaw: 2_000_000_000n, allowRaw: 2_000_000_000n };
      }
      return origGetOrder(uid, sig);
    };
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    cow.client.getOrder = origGetOrder;
    assert.equal(world.broadcastVaultCalls.length, callsBeforeO0 + 1);
    assert.equal(new Set(world.broadcastVaultCalls.map(c => c.txHash)).size, 2);
    assert.equal(engine.store.getCowOrder(n0.orderUid)?.status, 'canceling');
    assert.equal(engine.store.getCowOrder(o2.orderUid)?.status, 'open');
    assert.equal(engine.store.getCowOrder(n2.orderUid)?.status, 'open');

    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(n0.orderUid)?.status, 'canceled');
    assert.equal(engine.store.getCowOrder(o2.orderUid)?.status, 'unknown');
    assert.equal(engine.store.getCowOrder(o2.orderUid)?.rolloverState, 'natural_expired');
    assert.equal(engine.store.getCowOrder(n2.orderUid)?.status, 'open');
    assert.equal(new Set(world.broadcastVaultCalls.map(c => c.txHash)).size, 2);

    // 5) 退出卖单严禁临期重叠 + R3 P3 #1 SQL 守卫
    const pos0 = engine.stateView().activePositions[0]!;
    await engine.unwindPosition({ requestId: 'sell-single-flight', positionId: pos0.id, expectedSessionId: engine.stateView().sessionId! }, 's1');
    const sell0 = engine.stateView().activeOrders.find(o => o.side === 'sell_apx' && o.positionId === pos0.id)!;
    assert.ok(sell0);
    assert.equal(engine.store.markCowNaturalExpired(sell0.orderUid), false, 'R3 P3 #1：退出卖单严禁写入 natural_expired');
    assert.equal(engine.store.getCowOrder(sell0.orderUid)?.rolloverState, null);
    now = (sell0.validTo - 10) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', curveSell: 0.97, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.filter(o => o.side === 'sell_apx' && o.positionId === pos0.id).length, 1, '退出卖单严禁临期重叠');

    // 6) R1 P0 #2：Vault 0-ETH 模式下，临期窗内某档改档撤单失败触发 fail-closed 后，同拍严禁继续挂出其余档位新买单
    const p02Dir = mkdtempSync(join(tmpdir(), 'apyx-vault-p02-'));
    const p02World = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 0n,
      vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec,
    });
    const p02Cow = makeFakeCow();
    const p02Binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
    const p02Engine = new ApyxExecEngine({
      dataDir: p02Dir, getMonitorSnapshot: () => snap, binance: p02Binance.connector, binanceBinding: BINANCE_BINDING,
      cowClient: p02Cow.client, createRpcClient: () => p02World.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await p02Engine.setupWallet({ ...p02World.binding, operatorPrivateKey: OP_PK });
      await p02Engine.saveConfig({
        requestId: 'cfg-p02-1', expectedRevision: 1,
        config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 30, minEthGas: 0 },
      }, 's1');
      await p02Engine.recoverOnBoot(new AbortController().signal);
      await p02Engine.start({
        requestId: 'start-p02', mode: 'live', expectedRevision: 2,
        confirmWallet: p02World.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await p02Engine.tick();
      assert.equal(p02Cow.postCalls, 3);
      const v0 = p02Engine.stateView().activeOrders[0]!.validTo;

      await p02Engine.saveConfig({
        requestId: 'cfg-p02-disable-t0', expectedRevision: 2,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          orderTtlSec: 180,
          refreshLeadSec: 30,
          minEthGas: 0,
          tiers: DEFAULT_APYX_EXEC_CONFIG.tiers.map((t, i) => i === 0 ? { ...t, enabled: false } : t),
        },
      }, 's1');
      now = (v0 - 20) * 1000;
      nowSec = Math.floor(now / 1000);
      await p02World.updateOracleCr(98_500_000n, nowSec);
      snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '400', strcMark: 100, strcOracleUsd: 100 });
      await p02Engine.tick();
      assert.equal(p02Cow.postCalls, 3, 'R1 P0 #2：本拍 Vault 撤单缺 Gas 触发 fail-closed 后，严禁继续挂出同拍其余档位新买单');
      assert.ok((p02Engine.stateView().blockReason ?? '').includes('ETH Gas'));
    } finally {
      await p02Engine.drain();
      rmSync(p02Dir, { recursive: true, force: true });
    }

    // 7) 纯函数核算对照：孤儿单与非接力撤单永不豁免
    const dummyBudget = computeBuyLadderBudget([
      { ...o0, tierIndex: null, status: 'open', validTo: nowSec + 10 },
      { ...o1, status: 'canceling', rolloverState: null, error: '滚动重挂/锚价更新', validTo: nowSec + 10 },
      { ...n1, status: 'open', validTo: nowSec + 170 },
    ], DEFAULT_APYX_EXEC_CONFIG, nowSec, { mode: 'live', walletMode: 'vault', tradingAddress: world.vaultAddress });
    assert.equal(dummyBudget.rolloverOrderCount, 0);
    assert.equal(dummyBudget.effectiveUsdc, 2500);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // ---- 8) P2 #2：$0.10 低 CR 边界紧急退出叠加 exitDiscountBps/0.985 折扣后须夹回 $0.10，不触发 vault_min_sell_blocked ----
  {
    const dLow = mkdtempSync(join(tmpdir(), 'apyx-vault-exit-010-'));
    let nowLowSec = 1_802_000_000;
    let nowLow = nowLowSec * 1000;
    const OP_PK_LOW = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const OP_ADDR_LOW = new Wallet(OP_PK_LOW).address.toLowerCase();
    const OWNER_LOW = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80').address.toLowerCase();
    const lowWorld = await createVmVaultWorld({
      ownerAddr: OWNER_LOW,
      operatorAddr: OP_ADDR_LOW,
      cr1e8: 10_000_000n, // $0.10
      nowSec: nowLowSec,
      apxAllowRaw: 1_000n * 10n ** 18n,
      guardConfig: {
        ...DEFAULT_VAULT_GUARD_CONFIG,
        maxBuyPrice: 10_000_000n,
        minSellPrice: 10_000_000n, // $0.10 金库最低卖价护栏
        allowSellOrders: true,
      },
    });
    const lowCow = makeFakeCow();
    lowCow.client.getQuote = async req => {
      const sellAmt = BigInt(req.sellAmountBeforeFee);
      // CoW 报回恰好 $0.10（未钳制前叠加 15 bps exitDiscountBps 会算出 $0.09985 < $0.10）
      return {
        sellToken: req.sellToken,
        buyToken: req.buyToken,
        sellAmount: sellAmt.toString(),
        buyAmount: ((sellAmt * 100_000n) / 10n ** 18n).toString(),
        feeAmount: '0',
        validTo: nowLowSec + 120,
        verified: true,
      };
    };
    const lowBn = makeFakeBinance({ now: () => nowLow, bid: '100.00', ask: '100.10', shortQty: '0.8' });
    const lowSnap = makeSnapshot({
      now: nowLow, cappedCr: 0.10, strcMark: 100, strcOracleUsd: 100, curveSell: 0.10, curveBuy: 0.102,
    });
    const lowEng = new ApyxExecEngine({
      dataDir: dLow,
      getMonitorSnapshot: () => lowSnap,
      binance: lowBn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: lowCow.client,
      createRpcClient: () => lowWorld.rpc,
      now: () => nowLow,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await lowWorld.mintApxToVault(1_000n * 10n ** 18n);
      await lowEng.setupWallet({ ...lowWorld.binding, operatorPrivateKey: OP_PK_LOW });
      await lowEng.saveConfig({
        requestId: 'cfg-low-010',
        expectedRevision: 1,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          minCappedCr: 0.10,
          maxHoldHours: 1,
          exitDiscountBps: 15,
          tiers: DEFAULT_APYX_EXEC_CONFIG.tiers.map((t, i) => ({ ...t, enabled: i === 0 })),
        },
      }, 's1');
      const posLowId = 'pos-low-cr-010';
      lowEng.store.insertPosition({
        binanceAccountKey: TEST_BINANCE_KEY,
        id: posLowId, mode: 'live', walletMode: 'vault', vaultAddress: lowWorld.vaultAddress, tradingAddress: lowWorld.vaultAddress,
        status: 'hedged', apxQtyRaw: (1_000n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '100000000', exitUsdcRaw: '0',
        entryAvgPriceUsd: 0.10, exitAvgPriceUsd: null, anchorCrAtEntry: 0.10, hedgeRatio: 0.8, targetStrcQty: '0.8',
        hedgedStrcQty: '0.8', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 0.1, realizedPnlUsd: null,
        openedAt: nowLow - 2 * 3_600_000, closedAt: null, updatedAt: nowLow, attentionReason: null,
      });
      recordProvenBuy(lowEng, posLowId, nowLow - 2 * 3_600_000);
      await lowEng.recoverOnBoot(new AbortController().signal);
      await lowEng.start({
        requestId: 'start-low-010',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: lowWorld.vaultAddress,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await lowEng.tick();
      const sellLow = lowEng.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posLowId);
      assert.ok(sellLow, 'CR=$0.10 边界叠加 exitDiscountBps 时必须夹回 $0.10 并成功提交 CoW 退出卖单');
      assert.ok(sellLow!.limitPriceUsd >= 0.10 - 1e-9, `退出卖价不得低于 $0.10 护栏，实际 ${sellLow!.limitPriceUsd}`);
    } finally {
      await lowEng.drain();
      rmSync(dLow, { recursive: true, force: true });
    }
  }
});
