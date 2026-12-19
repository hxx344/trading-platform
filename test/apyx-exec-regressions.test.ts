import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder, id, toQuantity, Transaction, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_HEDGE_SYMBOL,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
} from '../src/apyx/contracts.ts';
import type { KyberClient } from '../src/apyx/kyber-client.ts';
import {
  computeKyberOrderDigest,
  encodeKyberLinearGetters,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  KYBER_ORDER_FILLED_TOPIC,
  encodeKyberStandardPredicate,
  packKyberFeeConfig,
  type KyberDsloOrder,
} from '../src/apyx/kyber-eip712.ts';
import { COW_DEFAULT_APP_DATA_HASH, signCowOrder } from '../src/apyx/cow-eip712.ts';
import { CowApiError } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine, computeBuyLadderBudget, FINALIZING_TAIL_POLL_INTERVAL_MS, isFinalizingRolloverTail } from '../src/apyx/exec-engine.ts';
import { automaticExitTargetRatio } from '../src/apyx/exec/types.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { serializeKyberOrder } from '../src/apyx/kyber-engine.ts';
import { kyberCancelBlockKey, verifiedKyberCancelKey } from '../src/apyx/kyber-finality.ts';
import {
  APYX_MAX_SUPPLY_SPIKE_PCT,
  DEFAULT_APYX_EXEC_CONFIG,
  evaluateProtocolFundamentals,
  hedgeAccountKey,
  sanitizeExecError,
  type ApyxKyberOrderRecord,
  type ApyxPositionRecord,
} from '../src/apyx/exec-types.ts';
import { ApyxStrcHedger } from '../src/apyx/hedger.ts';
import { ApyxPeerOrderPendingError, createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import {
  computeRuntimeCodeHash,
  computeVaultOrderApprovalDigest,
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeGetStateCall,
  encodeInvalidateOrdersCall,
} from '../src/apyx/vault-codec.ts';
import { buildVaultOwnerCalldata, readLegacyDeployIdentity, verifyCowOrphanApproval } from '../src/apyx/wallet.ts';
import { hexOf } from '../src/mev/codec.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { VenueError, type VenueConnector } from '../src/connector.ts';
import { RpcError, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import {
  EIP2935_HISTORY_ADDR as historyAddress,
  logsForBlock,
  makeExecSnapshot as makeSnapshot,
  makeFakeCow,
  MULTICALL3_IFACE,
  numericBlockHash,
  numericHistoryHash,
  tradeLog,
} from './helpers/apyx-fixtures.ts';
import {
  TEST_PK,
  TEST_ADDR,
  OTHER_ADDR,
  ZERO_ADDR,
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
  patchMulticall3WalletReply,
  isMulticall3WalletCall,
  seedExecKyberOrder,
} from './helpers/apyx-exec-fixtures.ts';

test('方案 B（R2 P0 #1/#2 回归）：reconcilePendingVaultTxs 成交接入 L054 护栏，且主网 finalized 滞后下二次刷新失败不重复扣减误撤', async () => {
  const OP_PK = '0x' + '81'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address;
  const OWNER_ADDR = new Wallet('0x' + '82'.repeat(32)).address;

  // 1) R2 P0 #1：Vault 链上 invalidate_orders 回执中认领同块抢先成交的 O1，同时钱包 RPC 刷新失败 -> 仍保守扣减并优先回撤 N1，且禁止同拍新挂单
  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-r2-p01-'));
  let now = 1_800_900_000_000;
  let nowSec = Math.floor(now / 1000);
  const world1 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    operatorEthWei: 2n * 10n ** 18n,
    vaultUsdcRaw: 3_000_000_000n,
    usdcAllowRaw: 3_000_000_000n,
    cr1e8: 98_500_000n,
    nowSec,
    deferReceipts: true,
  });
  let failWalletBatch = false;
  const rpc1: RpcClient = {
    request: (method, params) => world1.rpc.request(method, params),
    batch: async calls => {
      if (failWalletBatch && calls.some(isMulticall3WalletCall)) {
        throw new Error('simulated RPC timeout during vault-tx fill tick');
      }
      return world1.rpc.batch(calls);
    },
  };
  const cow1 = makeFakeCow();
  const binance1 = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  let snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '500', strcMark: 100, strcOracleUsd: 100 });
  const eng1 = new ApyxExecEngine({
    dataDir: dir1, getMonitorSnapshot: () => snap1, binance: binance1.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow1.client, createRpcClient: () => rpc1, now: () => now, sleep: async () => {}, log: () => {},
  });
  try {
    await eng1.setupWallet({ ...world1.binding, operatorPrivateKey: OP_PK });
    await eng1.saveConfig({
      requestId: 'cfg-r2-p01', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 5000 },
    }, 's1');
    await eng1.recoverOnBoot(new AbortController().signal);
    await eng1.start({
      requestId: 'start-r2-p01', mode: 'live', expectedRevision: 2,
      confirmWallet: world1.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng1.tick();
    const o0 = eng1.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const o1 = eng1.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    const o2 = eng1.stateView().activeOrders.find(o => o.tierIndex === 2)!;

    now = (o0.validTo - 25) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '500', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    const n1 = eng1.stateView().activeOrders.find(o => o.tierIndex === 1 && o.orderUid !== o1.orderUid)!;

    eng1.store.db.prepare('UPDATE apyx_cow_orders SET anchor_cr_at_create = ? WHERE order_uid = ?').run(1.05, o1.orderUid);
    now += 2_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '500', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.status, 'canceling');

    await world1.settle(cow1.orders.get(o1.orderUid)!);
    await world1.minePending();
    const postsBefore = cow1.postCalls;
    const uniqueVaultTxsBefore = new Set(world1.broadcastVaultCalls.map(c => c.txHash)).size;

    failWalletBatch = true;
    now += 2_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '500', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    failWalletBatch = false;

    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.status, 'filled', 'reconcilePendingVaultTxs 认领 O1 成交');
    assert.equal(eng1.stateView().activePositions.length, 1);
    assert.equal(new Set(world1.broadcastVaultCalls.map(c => c.txHash)).size, uniqueVaultTxsBefore + 1, 'R2 P0 #1：立刻触发 Vault 回撤 N1');
    assert.equal(eng1.store.getCowOrder(n1.orderUid)?.status, 'canceling', 'R2 P0 #1：优先回撤刚成交档位配对新单 N1');
    assert.equal(eng1.store.getCowOrder(o0.orderUid)?.status, 'open');
    assert.equal(eng1.store.getCowOrder(o2.orderUid)?.status, 'open');
    assert.equal(cow1.postCalls, postsBefore, 'R2 P0 #1：余额刷新异常时同拍禁止新挂单');
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) R2 P0 #2：主网 15m finalized 延迟下，Step 2 已在 latest(B+64) 读到成交后余额 3000；Step 4 在 finalized(B) 认领成交后二次刷新失败 -> 绝不二次扣减误撤健康单（0-ETH Vault 也不冻结）
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r2-p02-'));
  now = 1_800_950_000_000;
  nowSec = Math.floor(now / 1000);
  const world2 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    operatorEthWei: 0n,
    vaultUsdcRaw: 4_000_000_000n,
    usdcAllowRaw: 4_000_000_000n,
    cr1e8: 98_500_000n,
    nowSec,
  });
  let failSecondWalletRefresh = false;
  const rpc2: RpcClient = {
    request: (method, params) => world2.rpc.request(method, params),
    batch: async calls => {
      if (failSecondWalletRefresh && calls.some(isMulticall3WalletCall)) {
        failSecondWalletRefresh = false;
        throw new Error('transient RPC timeout on step 4.5');
      }
      const out = await world2.rpc.batch(calls);
      return out.map((item, idx) => {
        if (item.ok && isMulticall3WalletCall(calls[idx]!)) {
          return { ok: true as const, result: patchMulticall3WalletReply(String(item.result), { blockDelta: 64n }) };
        }
        return item;
      });
    },
  };
  const cow2 = makeFakeCow();
  const binance2 = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  let snap2 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '501', strcMark: 100, strcOracleUsd: 100 });
  const eng2 = new ApyxExecEngine({
    dataDir: dir2, getMonitorSnapshot: () => snap2, binance: binance2.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow2.client, createRpcClient: () => rpc2, now: () => now, sleep: async () => {}, log: () => {},
  });
  try {
    await eng2.setupWallet({ ...world2.binding, operatorPrivateKey: OP_PK });
    await eng2.saveConfig({
      requestId: 'cfg-r2-p02', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 5000, minEthGas: 0 },
    }, 's1');
    await eng2.recoverOnBoot(new AbortController().signal);
    await eng2.start({
      requestId: 'start-r2-p02', mode: 'live', expectedRevision: 2,
      confirmWallet: world2.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng2.tick();
    const o0 = eng2.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const o1 = eng2.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    const o2 = eng2.stateView().activeOrders.find(o => o.tierIndex === 2)!;

    await world2.settle(cow2.orders.get(o1.orderUid)!);
    const origGet2 = cow2.client.getOrder;
    let hideFillOnce = true;
    cow2.client.getOrder = async (uid, sig) => {
      const r = await origGet2(uid, sig);
      if (hideFillOnce && uid === o1.orderUid && r) {
        return { ...r, status: 'open', executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0' };
      }
      return r;
    };
    // 推进 21s 跨过 v0.196.3 的 20s 运行轮询节流，确保 Step 2 在 latest(B+64) 读到成交后余额 3000
    now += 21_000;
    nowSec = Math.floor(now / 1000);
    await world2.updateOracleCr(98_500_000n, nowSec);
    snap2 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '501', strcMark: 100, strcOracleUsd: 100 });
    await eng2.tick();
    assert.equal(eng2.stateView().wallet.onchain?.usdcBalanceRaw, '3000000000', 'Step 2 已在 latest(B+64) 读到成交后余额 3000');

    hideFillOnce = false;
    cow2.client.getOrder = async (uid, sig) => {
      if (uid === o1.orderUid) failSecondWalletRefresh = true;
      return origGet2(uid, sig);
    };
    const postsBefore2 = cow2.postCalls;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world2.updateOracleCr(98_500_000n, nowSec);
    snap2 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '501', strcMark: 100, strcOracleUsd: 100 });
    await eng2.tick();
    cow2.client.getOrder = origGet2;

    assert.equal(eng2.store.getCowOrder(o1.orderUid)?.status, 'filled');
    assert.equal(world2.broadcastVaultCalls.length, 0, 'R2 P0 #2：latest > fillBlock 证明已扣款，绝不二次扣减误撤健康单');
    assert.equal(eng2.stateView().blockReason, null, 'R2 P0 #2：0-ETH Vault 绝不因误撤触发缺 Gas 冻结');
    assert.equal(eng2.store.getCowOrder(o0.orderUid)?.status, 'open');
    assert.equal(eng2.store.getCowOrder(o2.orderUid)?.status, 'open');
    assert.equal(cow2.postCalls, postsBefore2, 'R2 P0 #2：Step 4.5 刷新失败仍保留 blockNewPlacements 暂停本拍新挂单');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('方案 B（R2 P0 #3 与 P2 #1/#2/#3 回归）：重叠窗单次 503 不误撤无辜档位/不丢 natural_expired、非 Gas 撤单失败禁挂、首单钳制拦截与 30s 降频轮询', async () => {
  const OP_PK = '0x' + '83'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address;
  const OWNER_ADDR = new Wallet('0x' + '84'.repeat(32)).address;

  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-r2-p03-'));
  let now = 1_801_000_000_000;
  let nowSec = Math.floor(now / 1000);
  const world1 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 0n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec,
  });
  const finalizedLagSec = 900;
  const rpc1: RpcClient = {
    request: async (method, params) => {
      const res = await world1.rpc.request(method, params);
      if (method === 'eth_getBlockByNumber' && String(params[0]) === 'finalized' && res && typeof res === 'object') {
        const blk = res as Record<string, string>;
        const ts = Math.max(1, Number(BigInt(blk.timestamp)) - finalizedLagSec);
        return { ...blk, timestamp: `0x${ts.toString(16)}` };
      }
      return res;
    },
    batch: async calls => {
      const out = await world1.rpc.batch(calls);
      return out.map((item, idx) => {
        const call = calls[idx]!;
        if (item.ok && call.method === 'eth_getBlockByNumber' && String(call.params[0]) === 'finalized' && item.result && typeof item.result === 'object') {
          const blk = item.result as Record<string, string>;
          const ts = Math.max(1, Number(BigInt(blk.timestamp)) - finalizedLagSec);
          return { ok: true as const, result: { ...blk, timestamp: `0x${ts.toString(16)}` } };
        }
        return item;
      });
    },
  };
  const cow1 = makeFakeCow();
  const baseGet1 = cow1.client.getOrder;
  const basePost1 = cow1.client.postOrder;
  let failGetUidOnce: string | null = null;
  let failPostTierOnce = false;
  let polledUids: string[] = [];
  cow1.client.getOrder = async (uid, sig) => {
    polledUids.push(uid);
    if (failGetUidOnce === uid) {
      failGetUidOnce = null;
      throw new CowApiError('uncertain', 'CoW API 瞬时 503', { httpStatus: 503 });
    }
    return baseGet1(uid, sig);
  };
  cow1.client.postOrder = async (payload, expectedUid, sig) => {
    if (failPostTierOnce) {
      failPostTierOnce = false;
      cow1.postCalls++;
      throw new CowApiError('uncertain', 'CoW API 发单超时 503', { httpStatus: 503 });
    }
    return basePost1(payload, expectedUid, sig);
  };
  const binance1 = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  let snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
  const eng1 = new ApyxExecEngine({
    dataDir: dir1, getMonitorSnapshot: () => snap1, binance: binance1.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow1.client, createRpcClient: () => rpc1, now: () => now, sleep: async () => {}, log: () => {},
  });
  try {
    await eng1.setupWallet({ ...world1.binding, operatorPrivateKey: OP_PK });
    await eng1.saveConfig({
      requestId: 'cfg-r2-p03', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 30, minEthGas: 0 },
    }, 's1');
    await eng1.recoverOnBoot(new AbortController().signal);
    await eng1.start({
      requestId: 'start-r2-p03', mode: 'live', expectedRevision: 2,
      confirmWallet: world1.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng1.tick();
    const o0 = eng1.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const o1 = eng1.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    const o2 = eng1.stateView().activeOrders.find(o => o.tierIndex === 2)!;

    now = (o0.validTo - 25) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.stateView().activeOrders.length, 6);
    const n0 = eng1.stateView().activeOrders.find(o => o.tierIndex === 0 && o.orderUid !== o0.orderUid)!;
    const n1 = eng1.stateView().activeOrders.find(o => o.tierIndex === 1 && o.orderUid !== o1.orderUid)!;
    const n2 = eng1.stateView().activeOrders.find(o => o.tierIndex === 2 && o.orderUid !== o2.orderUid)!;

    // Path A1：单次 getOrder 503 不降级 open，不误撤无辜 Tier 0 也不冻结 0-ETH Vault
    failGetUidOnce = o1.orderUid;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.status, 'open');
    assert.equal(eng1.store.getCowOrder(o0.orderUid)?.status, 'open');
    assert.equal(eng1.store.getCowOrder(n0.orderUid)?.status, 'open');
    assert.equal(eng1.store.getCowOrder(n1.orderUid)?.status, 'open');
    assert.equal(world1.broadcastVaultCalls.length, 0);
    assert.equal(eng1.stateView().blockReason, null);

    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.error, null);

    // Path A2：刚跨 validTo 遇 503 不剥夺 open，恢复后正常落盘 natural_expired
    now = (o1.validTo + 5) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    cow1.orders.get(o0.orderUid)!.status = 'expired';
    cow1.orders.get(o1.orderUid)!.status = 'expired';
    cow1.orders.get(o2.orderUid)!.status = 'expired';
    failGetUidOnce = o1.orderUid;
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.status, 'open');
    assert.equal(world1.broadcastVaultCalls.length, 0);

    now = (o1.validTo + 10) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(o1.orderUid)?.rolloverState, 'natural_expired');

    // R2 P2 #3：优先查活跃新单再查待最终化旧单，30s 降频窗跳过旧单，满 30s 恢复
    now = (o1.validTo + 65) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    polledUids = [];
    await eng1.tick();
    const firstTailPos = Math.min(...[o0, o1, o2].map(o => polledUids.indexOf(o.orderUid)));
    const lastActivePos = Math.max(...[n0, n1, n2].map(o => polledUids.indexOf(o.orderUid)));
    assert.ok(lastActivePos < firstTailPos);

    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    polledUids = [];
    await eng1.tick();
    for (const tail of [o0, o1, o2]) assert.ok(!polledUids.includes(tail.orderUid));

    now += FINALIZING_TAIL_POLL_INTERVAL_MS + 1_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    polledUids = [];
    await eng1.tick();
    for (const tail of [o0, o1, o2]) assert.ok(polledUids.includes(tail.orderUid));

    // Path B：postOrder 503 -> 下拍 404 不误撤护航旧单与无辜档位，0-ETH Vault 不冻结，Step 3 仍 fail-closed
    now = (n0.validTo - 20) * 1000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    failPostTierOnce = true;
    await eng1.tick();
    const n0Unknown = eng1.stateView().activeOrders.find(o => o.tierIndex === 0 && o.status === 'unknown' && o.validTo > n0.validTo)!;
    assert.ok(n0Unknown);
    assert.equal(eng1.store.getCowOrder(n0.orderUid)?.status, 'open');

    const postsAfterUnknown = cow1.postCalls;
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec);
    snap1 = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '600', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.store.getCowOrder(n0Unknown.orderUid)?.status, 'unknown');
    assert.equal(eng1.store.getCowOrder(n0.orderUid)?.status, 'open');
    assert.equal(eng1.store.getCowOrder(n1.orderUid)?.status, 'open');
    assert.equal(world1.broadcastVaultCalls.length, 0);
    assert.equal(eng1.stateView().blockReason, null);
    assert.equal(cow1.postCalls, postsAfterUnknown);
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) R2 P2 #2：空档位首单遇 blockTimestamp 滞后钳制导致出生即临期 -> 无条件拦截不挂单
  const dir3 = mkdtempSync(join(tmpdir(), 'apyx-r2-p22-'));
  const now3 = 1_801_300_000_000;
  const nowSec3 = Math.floor(now3 / 1000);
  const world3 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 0n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n,
    nowSec: nowSec3 - 45,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, maxOrderDuration: 120 },
  });
  const cow3 = makeFakeCow();
  const binance3 = makeFakeBinance({ now: () => now3, bid: '99.90', ask: '100.10' });
  const snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '602', strcMark: 100, strcOracleUsd: 100 });
  const eng3 = new ApyxExecEngine({
    dataDir: dir3, getMonitorSnapshot: () => snap3, binance: binance3.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow3.client, createRpcClient: () => world3.rpc, now: () => now3, sleep: async () => {}, log: () => {},
  });
  try {
    await eng3.setupWallet({ ...world3.binding, operatorPrivateKey: OP_PK });
    await eng3.saveConfig({
      requestId: 'cfg-r2-p22', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120, refreshLeadSec: 80, minEthGas: 0 },
    }, 's1');
    await eng3.recoverOnBoot(new AbortController().signal);
    await eng3.start({
      requestId: 'start-r2-p22', mode: 'live', expectedRevision: 2,
      confirmWallet: world3.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng3.tick();
    assert.equal(cow3.postCalls, 0, 'R2 P2 #2：空档首单若因 blockTimestamp 钳制出生即临期，必须无条件跳过');
  } finally {
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('方案 B（R3 终审 P0/P1/P2 回归）：时钟慢 1s 提前 expired 死区不误撤、跨拍持续撤单失败禁挂、持续滞后与停机切启动 L054 留存及 erroredBuyTiers 优先回撤', async () => {
  const OP_PK = '0x' + '91'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address;
  const OWNER_ADDR = new Wallet('0x' + '92'.repeat(32)).address;

  // 1) R3 P0 #1：本机墙钟比 CoW 服务端慢 1 秒（nowSec = O.validTo - 1），CoW 提前返回 expired -> 0-ETH Vault 满额重叠对绝不双计误撤或冻结
  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-r3-p0-skew-'));
  let now1 = 1_801_500_000_000;
  let nowSec1 = Math.floor(now1 / 1000);
  const world1 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 0n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec: nowSec1,
  });
  const cow1 = makeFakeCow();
  const binance1 = makeFakeBinance({ now: () => now1, bid: '99.90', ask: '100.10' });
  let snap1 = makeSnapshot({ now: now1, cappedCr: 0.985, cappedCrRoundId: '700', strcMark: 100, strcOracleUsd: 100 });
  const eng1 = new ApyxExecEngine({
    dataDir: dir1, getMonitorSnapshot: () => snap1, binance: binance1.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow1.client, createRpcClient: () => world1.rpc, now: () => now1, sleep: async () => {}, log: () => {},
  });
  try {
    await eng1.setupWallet({ ...world1.binding, operatorPrivateKey: OP_PK });
    await eng1.saveConfig({
      requestId: 'cfg-r3-p0', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 30, minEthGas: 0 },
    }, 's1');
    await eng1.recoverOnBoot(new AbortController().signal);
    await eng1.start({
      requestId: 'start-r3-p0', mode: 'live', expectedRevision: 2,
      confirmWallet: world1.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng1.tick();
    const gen1 = eng1.stateView().activeOrders;
    const oldValidTo = gen1[0]!.validTo;

    now1 = (oldValidTo - 20) * 1000;
    nowSec1 = Math.floor(now1 / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec1);
    snap1 = makeSnapshot({ now: now1, cappedCr: 0.985, cappedCrRoundId: '700', strcMark: 100, strcOracleUsd: 100 });
    await eng1.tick();
    assert.equal(eng1.stateView().activeOrders.length, 6);
    const gen2 = eng1.stateView().activeOrders.filter(o => o.validTo > oldValidTo);

    // 本地时钟比 CoW 服务端慢 1 秒：nowSec = oldValidTo - 1，但远端已报 expired
    now1 = (oldValidTo - 1) * 1000;
    nowSec1 = Math.floor(now1 / 1000);
    await world1.updateOracleCr(98_500_000n, nowSec1);
    snap1 = makeSnapshot({ now: now1, cappedCr: 0.985, cappedCrRoundId: '700', strcMark: 100, strcOracleUsd: 100 });
    for (const old of gen1) cow1.orders.get(old.orderUid)!.status = 'expired';
    await eng1.tick();

    for (const old of gen1) {
      const row = eng1.store.getCowOrder(old.orderUid)!;
      assert.equal(row.status, 'unknown');
      assert.equal(row.rolloverState, 'natural_expired');
    }
    for (const cur of gen2) {
      assert.equal(eng1.store.getCowOrder(cur.orderUid)?.status, 'open', 'R3 P0 #1：时钟慢 1s 提前 expired 绝不误撤健康接力新单');
    }
    assert.equal(world1.broadcastVaultCalls.length, 0, 'R3 P0 #1：零链上作废，0-ETH Vault 不触发冻结');
    assert.equal(eng1.stateView().blockReason, null);
    assert.equal(eng1.stateView().summary.activeBuyNotionalUsdc, 3000);
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) R3 P1 #1：EOA 连续 2 拍撤单 503 未送达 -> 第 1 拍与第 2 拍（toCancel 为空）均须拦截 Step 3，第 3 拍撤单恢复后放行
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r3-p11-'));
  let now2 = 1_801_600_000_000;
  const cow2 = makeFakeCow();
  const baseCancel2 = cow2.client.cancelOrders;
  let failCancels = 0;
  cow2.client.cancelOrders = async (payload, sig) => {
    if (failCancels > 0) {
      failCancels--;
      throw new CowApiError('uncertain', 'CoW 撤单 503 持续故障', { httpStatus: 503 });
    }
    return baseCancel2(payload, sig);
  };
  const rpc2 = makeFakeRpc({
    ethWei: 10n ** 17n, usdcBal: 3_000_000_000n, usdcAllow: 3_000_000_000n,
    apxBal: 0n, apxAllow: 0n, blockTime: () => Math.floor(now2 / 1000),
  });
  const binance2 = makeFakeBinance({ now: () => now2, bid: '99.90', ask: '100.10' });
  let snap2 = makeSnapshot({ now: now2, cappedCr: 0.99, cappedCrRoundId: '701', strcMark: 100, strcOracleUsd: 100 });
  const eng2 = new ApyxExecEngine({
    dataDir: dir2, getMonitorSnapshot: () => snap2, binance: binance2.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow2.client, createRpcClient: () => rpc2, now: () => now2, sleep: async () => {}, log: () => {},
  });
  try {
    await eng2.setupWallet({ privateKey: TEST_PK, rpcUrl: 'http://127.0.0.1:8545' });
    await eng2.saveConfig({
      requestId: 'cfg-r3-p11', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 30 },
    }, 's1');
    await eng2.recoverOnBoot(new AbortController().signal);
    await eng2.start({
      requestId: 'start-r3-p11', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng2.tick();
    assert.equal(cow2.postCalls, 3);
    const t0 = eng2.stateView().activeOrders.find(o => o.tierIndex === 0)!;

    await eng2.saveConfig({
      requestId: 'cfg-r3-p11-dis', expectedRevision: 2,
      config: {
        ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 30,
        tiers: DEFAULT_APYX_EXEC_CONFIG.tiers.map((t, i) => i === 0 ? { ...t, enabled: false } : t),
      },
    }, 's1');
    // 连续 2 拍撤单 503（第 1 拍 Step 1 + 第 2 拍 Step 4 重试）
    failCancels = 2;
    now2 = (t0.validTo - 20) * 1000;
    snap2 = makeSnapshot({ now: now2, cappedCr: 0.99, cappedCrRoundId: '701', strcMark: 100, strcOracleUsd: 100 });
    await eng2.tick();
    assert.equal(cow2.postCalls, 3, '第 1 拍撤单 503 阻断 Step 3');

    now2 += 5_000;
    snap2 = makeSnapshot({ now: now2, cappedCr: 0.99, cappedCrRoundId: '701', strcMark: 100, strcOracleUsd: 100 });
    await eng2.tick();
    assert.equal(eng2.store.getCowOrder(t0.orderUid)?.cancelRequestedAt, null);
    assert.equal(cow2.postCalls, 3, 'R3 P1 #1：第 2 拍前序撤单仍未送达，必须继续阻断 Step 3 接力挂单');

    // 第 3 拍撤单恢复成功 -> Step 3 正常为第 1/2 档挂出接力新单
    now2 += 5_000;
    snap2 = makeSnapshot({ now: now2, cappedCr: 0.99, cappedCrRoundId: '701', strcMark: 100, strcOracleUsd: 100 });
    await eng2.tick();
    assert.ok(eng2.store.getCowOrder(t0.orderUid)!.cancelRequestedAt !== null);
    assert.equal(cow2.postCalls, 5, '第 3 拍撤单送达后恢复第 1/2 档接力挂单');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3) R3 P1 #2：持续 2 拍滞后节点（以及 stopped -> start 切换）留存 unverifiedLiveBuyFills，不按旧余额超挂，节点追平后恢复
  const dir3 = mkdtempSync(join(tmpdir(), 'apyx-r3-p12-'));
  let now3 = 1_801_700_000_000;
  let nowSec3 = Math.floor(now3 / 1000);
  const world3 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 2n * 10n ** 18n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec: nowSec3,
  });
  let lagRpcNode: { pinnedBlock: bigint; balRaw: bigint; allowRaw: bigint } | null = null;
  const rpc3: RpcClient = {
    request: (method, params) => world3.rpc.request(method, params),
    batch: async calls => {
      const out = await world3.rpc.batch(calls);
      if (!lagRpcNode) return out;
      const fake = lagRpcNode;
      return out.map((o, i) => {
        if (!o.ok || !isMulticall3WalletCall(calls[i]!)) return o;
        return {
          ok: true,
          result: patchMulticall3WalletReply(String(o.result), {
            blockNumber: fake.pinnedBlock,
            usdcBalRaw: fake.balRaw,
            usdcAllowRaw: fake.allowRaw,
          }),
        };
      });
    },
  };
  const cow3 = makeFakeCow();
  const binance3 = makeFakeBinance({ now: () => now3, bid: '99.90', ask: '100.10' });
  let snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
  const eng3 = new ApyxExecEngine({
    dataDir: dir3, getMonitorSnapshot: () => snap3, binance: binance3.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow3.client, createRpcClient: () => rpc3, now: () => now3, sleep: async () => {}, log: () => {},
  });
  try {
    await eng3.setupWallet({ ...world3.binding, operatorPrivateKey: OP_PK });
    await eng3.saveConfig({
      requestId: 'cfg-r3-p12', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 5000 },
    }, 's1');
    await eng3.recoverOnBoot(new AbortController().signal);
    await eng3.start({
      requestId: 'start-r3-p12', mode: 'live', expectedRevision: 2,
      confirmWallet: world3.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng3.tick();
    const o1 = eng3.stateView().activeOrders.find(o => o.tierIndex === 1)!;

    // O1 ($1000) 成交，且 RPC 持续滞后停留在成交前区块 (B-1) 返回旧余额 3000（连续 2 拍 + pause/start 切换期间均滞后）
    const preFillBlock = BigInt(eng3.stateView().wallet.onchain!.blockNumber);
    world3.advanceBlock();
    await world3.settle(cow3.orders.get(o1.orderUid)!);
    lagRpcNode = { pinnedBlock: preFillBlock, balRaw: 3_000_000_000n, allowRaw: 3_000_000_000n };
    now3 += 5_000;
    nowSec3 = Math.floor(now3 / 1000);
    await world3.updateOracleCr(98_500_000n, nowSec3);
    snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
    await eng3.tick();
    assert.equal(eng3.store.getCowOrder(o1.orderUid)?.status, 'filled');
    assert.equal(cow3.postCalls, 3, '第 1 拍命中滞后节点禁挂新第 1 档');

    // 第 2 拍节点依旧滞后返回 (B-1, 3000) -> 跨拍留存 unverifiedLiveBuyFills 必须继续阻断第 1 档补挂（真实余额仅 2000，现有 0/2 档已占 2000）
    now3 += 5_000;
    nowSec3 = Math.floor(now3 / 1000);
    await world3.updateOracleCr(98_500_000n, nowSec3);
    snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
    await eng3.tick();
    assert.equal(cow3.postCalls, 3, 'R3 P1 #2：第 2 拍仍命中滞后节点时绝不丢失 L054 门禁而在空档超余额挂单');

    // 暂停跑一拍再重新 start（节点依旧滞后）-> 也不得在非 running 态提前清空 unverifiedLiveBuyFills
    await eng3.pause({ requestId: 'pause-r3-p12', expectedSessionId: eng3.stateView().sessionId! }, 's1');
    now3 += 5_000;
    nowSec3 = Math.floor(now3 / 1000);
    await world3.updateOracleCr(98_500_000n, nowSec3);
    snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
    await eng3.tick();
    await eng3.start({
      requestId: 'resume-r3-p12', mode: 'live', expectedRevision: 2,
      confirmWallet: world3.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    now3 += 5_000;
    nowSec3 = Math.floor(now3 / 1000);
    await world3.updateOracleCr(98_500_000n, nowSec3);
    snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
    await eng3.tick();
    assert.equal(cow3.postCalls, 3, 'R3 P1 #2：paused->resume 切换期间滞后节点仍保留 L054 门禁');

    // 节点恢复追平至真实块高（余额 2000）-> 清理 unverifiedLiveBuyFills，正常恢复（因余额 2000 可挂回第 0/2 档）
    lagRpcNode = null;
    now3 += 5_000;
    nowSec3 = Math.floor(now3 / 1000);
    await world3.updateOracleCr(98_500_000n, nowSec3);
    snap3 = makeSnapshot({ now: now3, cappedCr: 0.985, cappedCrRoundId: '702', strcMark: 100, strcOracleUsd: 100 });
    await eng3.tick();
    assert.equal(eng3.stateView().wallet.onchain?.usdcBalanceRaw, '2000000000');
  } finally {
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }

  // 4) R3 P2 #1：真实余额降至 2000 同时第 1 档 getOrder 503（erroredBuyTiers={1}）-> Step 2 优先回撤异常第 1 档而非健康的第 0 档
  const dir4 = mkdtempSync(join(tmpdir(), 'apyx-r3-p21-'));
  let now4 = 1_801_800_000_000;
  let nowSec4 = Math.floor(now4 / 1000);
  const world4 = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 2n * 10n ** 18n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec: nowSec4,
  });
  let overrideBalRaw4: bigint | null = null;
  const rpc4: RpcClient = {
    request: (method, params) => world4.rpc.request(method, params),
    batch: async calls => {
      const out = await world4.rpc.batch(calls);
      if (overrideBalRaw4 === null) return out;
      const bal = overrideBalRaw4;
      return out.map((o, i) => {
        if (!o.ok || !isMulticall3WalletCall(calls[i]!)) return o;
        return { ok: true, result: patchMulticall3WalletReply(String(o.result), { usdcBalRaw: bal }) };
      });
    },
  };
  const cow4 = makeFakeCow();
  const baseGet4 = cow4.client.getOrder;
  let errUid4: string | null = null;
  cow4.client.getOrder = async (uid, sig) => {
    if (errUid4 === uid) {
      errUid4 = null;
      throw new CowApiError('uncertain', 'CoW API 503 on tier 1', { httpStatus: 503 });
    }
    return baseGet4(uid, sig);
  };
  const binance4 = makeFakeBinance({ now: () => now4, bid: '99.90', ask: '100.10' });
  let snap4 = makeSnapshot({ now: now4, cappedCr: 0.985, cappedCrRoundId: '703', strcMark: 100, strcOracleUsd: 100 });
  const eng4 = new ApyxExecEngine({
    dataDir: dir4, getMonitorSnapshot: () => snap4, binance: binance4.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow4.client, createRpcClient: () => rpc4, now: () => now4, sleep: async () => {}, log: () => {},
  });
  try {
    await eng4.setupWallet({ ...world4.binding, operatorPrivateKey: OP_PK });
    await eng4.saveConfig({
      requestId: 'cfg-r3-p21', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 5000 },
    }, 's1');
    await eng4.recoverOnBoot(new AbortController().signal);
    await eng4.start({
      requestId: 'start-r3-p21', mode: 'live', expectedRevision: 2,
      confirmWallet: world4.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng4.tick();
    const o0 = eng4.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const o1 = eng4.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    const o2 = eng4.stateView().activeOrders.find(o => o.tierIndex === 2)!;

    overrideBalRaw4 = 2_000_000_000n;
    errUid4 = o1.orderUid;
    now4 += 21_000;
    nowSec4 = Math.floor(now4 / 1000);
    await world4.updateOracleCr(98_500_000n, nowSec4);
    snap4 = makeSnapshot({ now: now4, cappedCr: 0.985, cappedCrRoundId: '703', strcMark: 100, strcOracleUsd: 100 });
    await eng4.tick();

    assert.equal(eng4.store.getCowOrder(o1.orderUid)?.status, 'canceling', 'R3 P2 #1：优先回撤查单异常的第 1 档');
    assert.equal(eng4.store.getCowOrder(o0.orderUid)?.status, 'open', 'R3 P2 #1：不误撤健康的第 0 档');
    assert.equal(eng4.store.getCowOrder(o2.orderUid)?.status, 'open', 'R3 P2 #1：不误撤健康的第 2 档');
  } finally {
    await eng4.drain();
    rmSync(dir4, { recursive: true, force: true });
  }
});

test('R3 集成修复回归：升级库 apyx_unlocated_deploys 解封、insertVaultTx 遵守 throwOnError、轮换后孤儿单 Owner 回退及 Calldata 边界', async () => {
  const OWNER_PK = '0x' + 'a1'.repeat(32);
  const OP_PK = '0x' + 'a2'.repeat(32);
  const OLD_OP_WALLET = new Wallet('0x' + 'a3'.repeat(32));
  const OLD_OP_ADDR = OLD_OP_WALLET.address.toLowerCase();
  const NEW_OP_ADDR = new Wallet('0x' + 'a4'.repeat(32)).address.toLowerCase();
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  // 1) readLegacyDeployIdentity 不依赖旧合约字节码，执行 EIP-1559 完整密码学哈希重建与签名人恢复（拒绝任何伪造/篡改字段）
  const legacySignedRaw = await OLD_OP_WALLET.signTransaction({
    type: 2,
    chainId: 1,
    nonce: 2,
    maxPriorityFeePerGas: 1_500_000_000n,
    maxFeePerGas: 20_000_000_000n,
    gasLimit: 3_000_000n,
    to: null,
    value: 0n,
    data: '0x60016000',
    accessList: [],
  });
  const legacyParsed = Transaction.from(legacySignedRaw);
  const LEGACY_DEPLOY_HASH = legacyParsed.hash!.toLowerCase();
  const legacyRpcTx = {
    hash: LEGACY_DEPLOY_HASH,
    type: '0x2',
    chainId: '0x1',
    from: OLD_OP_ADDR,
    to: null,
    value: '0x0',
    nonce: toQuantity(legacyParsed.nonce),
    gas: toQuantity(legacyParsed.gasLimit),
    maxFeePerGas: toQuantity(legacyParsed.maxFeePerGas!),
    maxPriorityFeePerGas: toQuantity(legacyParsed.maxPriorityFeePerGas!),
    accessList: [],
    input: '0x60016000',
    yParity: toQuantity(legacyParsed.signature!.yParity),
    v: toQuantity(legacyParsed.signature!.yParity),
    r: legacyParsed.signature!.r,
    s: legacyParsed.signature!.s,
  };
  const parsedId = readLegacyDeployIdentity(legacyRpcTx, LEGACY_DEPLOY_HASH);
  assert.deepEqual(parsedId, {
    sender: OLD_OP_ADDR,
    nonce: 2,
    intentHash: computeRuntimeCodeHash('0x60016000'),
  });
  // 兼容 QUANTITY 形态的 r/s 以及省略 accessList
  const qtyRpcTx = {
    ...legacyRpcTx,
    accessList: undefined,
    r: toQuantity(BigInt(legacyRpcTx.r)),
    s: toQuantity(BigInt(legacyRpcTx.s)),
  };
  assert.deepEqual(readLegacyDeployIdentity(qtyRpcTx, LEGACY_DEPLOY_HASH), parsedId);
  // 篡改任一核心字段、签名或超限费用均必须 fail-closed 返回 null
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, nonce: '0x0' }, LEGACY_DEPLOY_HASH), null, '篡改 nonce 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, from: OP_ADDR }, LEGACY_DEPLOY_HASH), null, '伪造 from 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, input: '0x60026000' }, LEGACY_DEPLOY_HASH), null, '篡改 input 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, input: '0x' }, LEGACY_DEPLOY_HASH), null, '空 input 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, r: '0x' + '11'.repeat(32) }, LEGACY_DEPLOY_HASH), null, '篡改 r 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, s: '0x' + '22'.repeat(32) }, LEGACY_DEPLOY_HASH), null, '篡改 s 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, chainId: undefined }, LEGACY_DEPLOY_HASH), null, '缺少 chainId 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, chainId: '0xaa36a7' }, LEGACY_DEPLOY_HASH), null, '非主网 chainId 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, to: OWNER_ADDR }, LEGACY_DEPLOY_HASH), null, '非创建交易 to!=null 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, value: '0x1' }, LEGACY_DEPLOY_HASH), null, '附带 ETH 必须拒绝');
  assert.equal(readLegacyDeployIdentity({ ...legacyRpcTx, type: '0x0' }, LEGACY_DEPLOY_HASH), null, '非 EIP-1559 必须拒绝');
  // 即使签名合法，总费用超 0.25 ETH 硬顶亦须拒绝
  const overFeeSigned = Transaction.from(await OLD_OP_WALLET.signTransaction({
    type: 2, chainId: 1, nonce: 2, maxPriorityFeePerGas: 1_500_000_000n,
    maxFeePerGas: 100_000_000_000n, gasLimit: 3_000_000n, to: null, value: 0n, data: '0x60016000', accessList: [],
  }));
  assert.equal(readLegacyDeployIdentity({
    ...legacyRpcTx,
    hash: overFeeSigned.hash!.toLowerCase(),
    maxFeePerGas: toQuantity(overFeeSigned.maxFeePerGas!),
    yParity: toQuantity(overFeeSigned.signature!.yParity),
    v: toQuantity(overFeeSigned.signature!.yParity),
    r: overFeeSigned.signature!.r,
    s: overFeeSigned.signature!.s,
  }, overFeeSigned.hash!.toLowerCase()), null, '超 0.25 ETH 费用硬顶必须拒绝');

  // 2) 升级库遗留 apyx_commands 的 vault-deploy 回执 -> apyx_unlocated_deploys：
  //    RPC 读不到原交易或返回伪造未验签交易时 throwOnError=true 报 409、pause(throwOnError=false) 不抛异常崩溃；
  //    RPC 返回真实签名的原交易归属 OLD_OP_ADDR 后自动解封，新 OP_ADDR 正常发出链上 emergencyPause。
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-unlocated-'));
  let now = 1_802_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, operatorEthWei: 2n * 10n ** 18n,
    vaultUsdcRaw: 3_000_000_000n, usdcAllowRaw: 3_000_000_000n, cr1e8: 98_500_000n, nowSec,
  });
  let legacyTxMode: 'null' | 'forged' | 'real' = 'forged';
  let txLookupHits = 0;
  const currentLegacyReply = () => (
    legacyTxMode === 'real'
      ? legacyRpcTx
      : legacyTxMode === 'forged'
        ? { hash: LEGACY_DEPLOY_HASH, from: OLD_OP_ADDR, to: null, nonce: '0x0', input: '0x' }
        : null
  );
  const rpc: RpcClient = {
    async request(method, params, t) {
      if (method === 'eth_getTransactionByHash' && String(params[0] ?? '').toLowerCase() === LEGACY_DEPLOY_HASH) {
        txLookupHits++;
        return currentLegacyReply();
      }
      return world.rpc.request(method, params, t);
    },
    async batch(calls, t) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        if (c.method === 'eth_getTransactionByHash' && String(c.params[0] ?? '').toLowerCase() === LEGACY_DEPLOY_HASH) {
          txLookupHits++;
          out.push({ ok: true, result: currentLegacyReply() });
        } else {
          const [single] = await world.rpc.batch([c], t);
          out.push(single!);
        }
      }
      return out;
    },
  };
  // 预写入一条旧版 v0.196 accepted vault-deploy 命令回执（无 setup_json）
  const seedStore = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
  seedStore.db.prepare(
    `INSERT INTO apyx_commands(request_id, subject, operation, state, rejection_code, reference_kind, reference_id, payload_hash, response_json, accepted_at)
     VALUES (?, 's1', 'vault-deploy', 'accepted', NULL, 'apyx-vault-deploy', ?, ?, '{}', ?)`,
  ).run('legacy-deploy-req-1', LEGACY_DEPLOY_HASH, '0x' + 'aa'.repeat(32), now - 60_000);
  seedStore.close();

  const cow = makeFakeCow();
  const binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10' });
  const snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '704', strcMark: 100, strcOracleUsd: 100 });
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => snap, binance: binance.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow.client, createRpcClient: () => rpc, now: () => now, sleep: async () => {}, log: () => {},
  });
  try {
    assert.equal(engine.store.unlocatedDeploys(OP_ADDR, 4).length, 1, '启动迁移应将旧 vault-deploy 回执入队 apyx_unlocated_deploys');
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    // P1-D23：存在未核实旧部署 apyx_unlocated_deploys 时，computeLiveBlockers 必须阻断手动 start('live')
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('原发送者或 nonce 尚待核实')));
    await assert.rejects(
      engine.start({
        requestId: 'start-unloc-blocked', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_not_ready',
    );
    // 观察模式仍可启动且普通 pause（throwOnError=false）遇 unlocated/nonce 冲突不得击穿崩溃
    await engine.start({ requestId: 'start-unloc-obs', mode: 'observe', expectedRevision: 1 }, 's1');
    const seededOrder = historicalCowOrder(world.vaultAddress, nowSec + 300, 500_000_000n, 510n * 10n ** 18n, false, OP_PK);
    engine.store.insertCowOrder({
      orderUid: seededOrder.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
      owner: world.vaultAddress, operatorAddress: OP_ADDR, vaultEpoch: '1', signingScheme: 'eip1271',
      binanceAccountKey: TEST_BINANCE_KEY, side: 'buy_apx', tierIndex: 0, positionId: null,
      sellToken: seededOrder.sellToken, buyToken: seededOrder.buyToken,
      sellAmountRaw: seededOrder.sellAmount, buyAmountRaw: seededOrder.buyAmount,
      executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.98, anchorCrAtCreate: 0.985, discountPct: 1, validTo: seededOrder.validTo,
      status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
    });

    // RPC 查不到旧部署时：显式 emergencyPause（throwOnError=true）必须报 409 wallet_tx_unverified
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'emg-blocked-unloc', confirmWallet: world.vaultAddress }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_tx_unverified',
    );
    assert.ok(txLookupHits >= 1, `expected txLookupHits >= 1, got ${txLookupHits}`);
    // 而普通 pause（throwOnError=false）即使遇到 unlocated/nonce 冲突，也不得击穿崩溃，必须正常进入 paused
    const pausedView = await engine.pause({ requestId: 'pause-survives-unloc', expectedSessionId: engine.stateView().sessionId! }, 's1');
    assert.equal(pausedView.status, 'paused', 'P1 #1b：executeVaultOperatorTx(throwOnError=false) 遇到 nonce/落盘拦截不得击穿 pause');

    // RPC 恢复可查真实签名旧部署且归属 OLD_OP_ADDR -> 自动解封 apyx_unlocated_deploys，新 OP_ADDR 成功发链上 emergencyPause
    const hitsBeforeUnblock = txLookupHits;
    legacyTxMode = 'real';
    await engine.vaultEmergencyPause({ requestId: 'emg-unblocked-unloc', confirmWallet: world.vaultAddress }, 's1');
    assert.ok(txLookupHits > hitsBeforeUnblock);
    assert.equal(engine.store.unlocatedDeploys(OP_ADDR, 4).length, 0, '旧部署经 eth_getTransactionByHash 核实后必须清出 apyx_unlocated_deploys');
    assert.equal(engine.stateView().status, 'halted');
    assert.equal((await world.getVaultStateView()).paused, true);

    // P1 #1b 补验：insertVaultTx 自身触发 deployNonceConflict（高水位已高于当前计划 nonce）时，throwOnError=false 同样不崩溃
    await engine.tick();
    const firstOrder = engine.stateView().activeOrders[0]!;
    engine.store.updateCowOrder({ ...engine.store.getCowOrder(firstOrder.orderUid)!, status: 'open', cancelRequestedAt: null });
    engine.store.consumeDeployNoncesThrough(OP_ADDR, 999);
    const emgCancelView = await engine.emergencyCancel({ requestId: 'emg-cancel-survives-insert-conflict' }, 's1');
    assert.equal(emgCancelView.status, 'halted', 'P1 #1b：insertVaultTx 冲突不得击穿 emergencyCancel');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // 3) P2 #2：Operator 轮换后历史规范块 B_exp 上以 newOperator 调 getState() 返回 NotAuthorized(0xea8e4eb5) -> 回退以 cold Owner 读同块并识别旧 Operator 签名
  const rotWorld = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec,
  });
  const fakeOrderDigest = '0x' + '77'.repeat(32);
  const approvalDigest = hexOf(computeVaultOrderApprovalDigest(
    rotWorld.vaultAddress,
    fakeOrderDigest,
    1n,
    rotWorld.binding.domainName,
    rotWorld.binding.domainVersion,
  ));
  const opSig = new Wallet(OP_PK).signingKey.sign(approvalDigest).serialized;
  const blockHash = '0x' + 'bb'.repeat(32);
  const stateHex = await rotWorld.rpc.request('eth_call', [{ from: OWNER_ADDR, to: rotWorld.vaultAddress, data: encodeGetStateCall() }, 'latest']);
  let ownerFallbackUsed = false;
  const rotRpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_call') {
        const call = params[0] as { from?: string; to: string; data: string };
        if (call.to.toLowerCase() === rotWorld.vaultAddress.toLowerCase() && call.data === encodeGetStateCall()) {
          if (call.from?.toLowerCase() === OWNER_ADDR) {
            ownerFallbackUsed = true;
            return stateHex;
          }
          throw new RpcError(-32000, 'execution reverted', { code: 3, data: '0xea8e4eb5' });
        }
      }
      return rotWorld.rpc.request(method, params);
    },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_call') {
          const call = c.params[0] as { from?: string; to: string; data: string };
          if (call.to.toLowerCase() === '0x0000000000000000000000000000000000000001') {
            return { ok: true as const, result: '0x' + '0'.repeat(24) + OP_ADDR.slice(2) };
          }
          if (call.to.toLowerCase() === rotWorld.vaultAddress.toLowerCase() && call.data === encodeGetStateCall()) {
            return { ok: false as const, error: new RpcError(-32000, 'execution reverted', { code: 3, data: '0xea8e4eb5' }) };
          }
        }
        return { ok: false as const, error: new RpcError(-32000, `unexpected batch ${c.method}`, undefined) };
      });
    },
  };
  const rotProof = await verifyCowOrphanApproval(
    rotRpc,
    blockHash,
    { digest: approvalDigest, sig: opSig, epoch: 1n },
    rotWorld.vaultAddress,
    NEW_OP_ADDR,
    OWNER_ADDR,
  );
  assert.equal(ownerFallbackUsed, true, 'P2 #2：newOperator 读历史块触发 NotAuthorized 后必须回退冷钱包 Owner');
  assert.deepEqual(rotProof, { recognized: true, current: false }, 'P2 #2：轮换前旧 Operator 的历史签名应被识别且不误标为当前有效');

  // 4) P3 #1 & P3 #2：expectedAllowanceRaw 允许高于 10M（uint256）以便缩减链外超额授权；invalidateOrders 入参 >50 前置拦截
  const highCas = buildVaultOwnerCalldata({
    action: 'approveRelayer',
    vaultAddress: rotWorld.vaultAddress,
    token: 'USDC',
    amount: '5000',
    expectedAllowanceRaw: '999999999999999999999',
  }, { vaultAddress: rotWorld.vaultAddress, operatorAddress: OP_ADDR });
  assert.equal(highCas.method, 'approveRelayer(address,uint256,uint256)');
  assert.throws(
    () => buildVaultOwnerCalldata({
      action: 'approveRelayer',
      vaultAddress: rotWorld.vaultAddress,
      token: 'USDC',
      amount: '20000000',
      expectedAllowanceRaw: '0',
    }, { vaultAddress: rotWorld.vaultAddress, operatorAddress: OP_ADDR }),
    /超过合约硬上限/,
  );
  const validUid = '0x' + '11'.repeat(32) + rotWorld.vaultAddress.slice(2) + '67000000';
  assert.throws(
    () => buildVaultOwnerCalldata({
      action: 'invalidateOrders',
      vaultAddress: rotWorld.vaultAddress,
      orderUids: Array.from({ length: 51 }, () => validUid),
    }, { vaultAddress: rotWorld.vaultAddress, operatorAddress: OP_ADDR }),
    /1–50/,
  );
});

test('红线 #1 & P1-10：Vault 35–150bps 温和下移走短 validTo=120s 零 Gas 接力，>=150bps 才链上作废，高 Gas 自动回退 O(1) bumpOrderEpoch', async () => {
  const OP_PK = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
  let now = 1_800_000_000_000;
  let nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-redline1-'));
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.10', shortQty: '0' });
  let snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '100', strcMark: 100, strcOracleUsd: 100 });
  let highGasInvalidate = false;
  const wrappedRpc: RpcClient = {
    request: (m, p) => world.rpc.request(m, p),
    async batch(calls) {
      const res = await world.rpc.batch(calls);
      if (!highGasInvalidate) return res;
      // 模拟极高 baseFee（120 gwei）与多单 invalidateOrders 估算高 Gas，令 invalidateOrders 命中 fee_too_high 而 bumpOrderEpoch（45k gas）顺利通过
      return calls.map((c, idx) => {
        if (c.method === 'eth_getBlockByNumber' && c.params[0] === 'latest' && res[idx]?.ok) {
          return { ok: true as const, result: { ...(res[idx]!.result as Record<string, unknown>), baseFeePerGas: toQuantity(200_000_000_000n) } };
        }
        if (c.method === 'eth_estimateGas' && res[idx]?.ok) {
          const txObj = c.params[0] as { data?: string };
          const isInvalidate = txObj?.data?.toLowerCase().startsWith(encodeInvalidateOrdersCall(['0x' + '11'.repeat(32) + world.vaultAddress.slice(2) + '67000000']).slice(0, 10));
          return { ok: true as const, result: toQuantity(isInvalidate ? 260_000n : 45_000n) };
        }
        return res[idx]!;
      });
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
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.saveConfig({
      requestId: 'rl1-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 240, refreshLeadSec: 30, repriceThresholdBps: 35 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'rl1-start', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) 初始按 240s TTL 挂出 3 档买单
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const gen1 = engine.stateView().activeOrders;
    assert.equal(gen1[0]!.validTo - nowSec, 240);

    // 2) 锚价温和下移 50 bps（0.99 -> 0.98505，落在 35–150 bps 区间）：红线 #1 严禁发链上 invalidateOrders！
    now += 30_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_505_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.98505, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '35–150 bps 温和下移绝不发链上 invalidateOrders');

    // 3) 进入临期接力窗（validTo - 20s）：0 Gas 挂出的接力新单自动缩短为短 validTo=120s！
    now = (gen1[0]!.validTo - 20) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_505_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.98505, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0);
    const gen2 = engine.stateView().activeOrders.filter(o => o.validTo > gen1[0]!.validTo);
    assert.equal(gen2.length, 3);
    assert.equal(gen2[0]!.validTo - nowSec, 120, '温和下移接力新单必须采用短 validTo=120s 自然到期接力');

    // 4) 锚价急跌 >= 150 bps（0.98505 -> 0.969，跌 163 bps）且主网高 Gas 导致 invalidateOrders 超 0.05 ETH 上限 -> 自动回退 O(1) bumpOrderEpoch()！
    highGasInvalidate = true;
    await world.setOperatorEthWei(2n * 10n ** 18n);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(96_900_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.969, cappedCrRoundId: '102', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(
      world.broadcastVaultCalls.length,
      1,
      `expected bumpOrderEpoch broadcast, got status=${engine.stateView().status} halt=${engine.stateView().haltReason} block=${engine.stateView().blockReason} orders=${engine.stateView().activeOrders.map(o => `${o.status}:${o.error}`).join('|')}`,
    );
    assert.equal(world.broadcastVaultCalls[0]!.fn, 'bumpOrderEpoch', '高 Gas invalidateOrders 超限时须自动回退省 8x Gas 的 bumpOrderEpoch()');
    assert.ok(engine.stateView().activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt !== null));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('红线 #2 四前提回归：CoW 2 确认快轨预对冲（L212 先落盘、槽位不早释、finalized 按 UID 精确去重不双对冲、>2 块重组自动 reduceOnly 平清并停机）', async () => {
  // ---- A) 2 确认快轨预对冲 -> 槽位保留 -> finalized 到达精确去重不双倍对冲 ----
  const dirA = mkdtempSync(join(tmpdir(), 'apyx-redline2-ok-'));
  let now = 1_800_000_000_000;
  let latestHeight = 25_000_002;
  let finalizedHeight = 24_999_990;
  let tradeBlockNum = 25_000_000;
  let canonicalTradeHash = fakeBlockHash(tradeBlockNum);
  let finalizedFilled = false;
  let persistedBeforeBinance = false;
  const cowA = makeFakeCow();
  const bnStateA = { now: () => now, bid: '100', ask: '100.10', shortQty: '0' };
  const bnA = makeFakeBinance(bnStateA);
  const tradesA: ReturnType<typeof tradeLog>[] = [];
  const filledMapA = new Map<string, bigint>();
  const coder = AbiCoder.defaultAbiCoder();
  let engineA!: ApyxExecEngine;

  const provRpcA: RpcClient = {
    async request(method, params) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
        return {
          number: toQuantity(h),
          timestamp: toQuantity(Math.floor(now / 1000) - (latestHeight - h) * 12),
          baseFeePerGas: '0x3b9aca00',
          hash: h === tradeBlockNum ? canonicalTradeHash : fakeBlockHash(h),
          parentHash: fakeBlockHash(Math.max(0, h - 1)),
        };
      }
      if (method === 'eth_getLogs') {
        const filter = params[0] as { fromBlock?: string; toBlock?: string; blockHash?: string };
        return logsForBlock(tradesA, filter);
      }
      if (method === 'eth_call') {
        const callObj = params[0] as { to: string; data: string };
        const blockRef = params[1] as { blockHash?: string } | string;
        if (callObj.to.toLowerCase() === '0x0000f90827f1c53a10cb7a02335b175320002935') {
          const target = Number(BigInt(callObj.data));
          return target === tradeBlockNum ? canonicalTradeHash : fakeBlockHash(target);
        }
        if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
          const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
          const isFinalizedRef = refHash === fakeBlockHash(finalizedHeight).toLowerCase();
          if (isFinalizedRef && !finalizedFilled) return coder.encode(['uint256'], [0n]);
          for (const [uid, amt] of filledMapA) {
            if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) {
              return coder.encode(['uint256'], [amt]);
            }
          }
          return coder.encode(['uint256'], [0n]);
        }
        return makeFakeRpc({ now: undefined, blockTime: () => Math.floor(now / 1000) } as Parameters<typeof makeFakeRpc>[0]).request(method, params);
      }
      return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        out.push({ ok: true, result: await this.request(c.method, c.params) });
      }
      return out;
    },
  };

  const wrappedBnA: VenueConnector = {
    ...bnA.connector,
    async place(binding, req, opts) {
      // 前提 (a)：验证发 Binance 空单瞬间 SQLite 已经事务落盘 provisional_hedging！
      const orders = engineA.store.listTrackingCowOrders('live');
      const pos = engineA.store.listActivePositions('live')[0];
      if (orders.some(o => o.provisionalState === 'provisional_hedging') && pos?.status === 'provisional_hedging') {
        persistedBeforeBinance = true;
      }
      return bnA.connector.place(binding, req, opts);
    },
  };

  engineA = new ApyxExecEngine({
    dataDir: dirA,
    getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
    binance: wrappedBnA,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowA.client,
    createRpcClient: () => provRpcA,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engineA.setupWallet({ privateKey: TEST_PK });
    await engineA.start({
      requestId: 'rl2-start-a', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engineA.tick();
    assert.equal(cowA.postCalls, 3);
    const buyOrder = engineA.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const remoteBuy = cowA.orders.get(buyOrder.orderUid)!;
    fillCowReport(remoteBuy);
    filledMapA.set(buyOrder.orderUid, BigInt(buyOrder.sellAmountRaw));
    tradesA.push(tradeLog(remoteBuy, toQuantity(tradeBlockNum), canonicalTradeHash));

    // finalized 仍滞后在 24_999_990，但 latest=25_000_002（已达 2 确认）-> 触发快轨预对冲！
    now += 5_000;
    await engineA.tick();
    assert.equal(persistedBeforeBinance, true, '红线 #2 (a)：发 Binance 空单前必须先事务落盘 provisional_hedging');
    assert.equal(bnA.placed.length, 1, '2 确认快轨应立即完成首次 STRC 预对冲');
    const provOrder = engineA.store.getCowOrder(buyOrder.orderUid)!;
    assert.equal(provOrder.provisionalState, 'provisional_hedged');
    assert.notEqual(provOrder.status, 'filled', '红线 #2 (b)：未 finalized 前买单绝不转 filled 释放预算槽位');
    const provPos = engineA.store.listActivePositions('live')[0]!;
    assert.equal(provPos.status, 'provisional_hedged');

    // finalized 追上并证明 Trade -> 按 orderUid 精确去重终结，绝不双倍对冲！
    finalizedHeight = 25_000_002;
    finalizedFilled = true;
    now += 5_000;
    await engineA.tick();
    assert.equal(bnA.placed.length, 1, '红线 #2 (c)：finalized 到达按 UID 精确去重，绝不双倍对冲');
    assert.equal(engineA.store.getCowOrder(buyOrder.orderUid)?.status, 'filled');
    assert.equal(engineA.store.getCowOrder(buyOrder.orderUid)?.provisionalState, 'finalized');
    assert.equal(engineA.store.getPosition(provPos.id)?.status, 'hedged');
  } finally {
    await engineA.drain();
    rmSync(dirA, { recursive: true, force: true });
  }

  // ---- B) 前提 (d)：>2 块深重组否定先前 2 确认预对冲成交 -> 自动 reduceOnly 平清预对冲空单、标 attention 并停机告警 ----
  const dirB = mkdtempSync(join(tmpdir(), 'apyx-redline2-reorg-'));
  now = 1_800_000_000_000;
  latestHeight = 25_000_002;
  finalizedHeight = 24_999_990;
  tradeBlockNum = 25_000_000;
  canonicalTradeHash = fakeBlockHash(tradeBlockNum);
  const cowB = makeFakeCow();
  const bnStateB = { now: () => now, bid: '100', ask: '100.10', shortQty: '0' };
  const bnB = makeFakeBinance(bnStateB);
  const tradesB: ReturnType<typeof tradeLog>[] = [];
  const filledMapB = new Map<string, bigint>();
  const alertsB: string[] = [];

  const provRpcB: RpcClient = {
    async request(method, params) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
        return {
          number: toQuantity(h),
          timestamp: toQuantity(Math.floor(now / 1000) - (latestHeight - h) * 12),
          baseFeePerGas: '0x3b9aca00',
          hash: h === tradeBlockNum ? canonicalTradeHash : fakeBlockHash(h),
          parentHash: fakeBlockHash(Math.max(0, h - 1)),
        };
      }
      if (method === 'eth_getLogs') return logsForBlock(tradesB, params[0] as Parameters<typeof logsForBlock>[1]);
      if (method === 'eth_call') {
        const callObj = params[0] as { to: string; data: string };
        const blockRef = params[1] as { blockHash?: string } | string;
        if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
          const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
          if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
          for (const [uid, amt] of filledMapB) {
            if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
          }
          return coder.encode(['uint256'], [0n]);
        }
        return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
      }
      return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
      return out;
    },
  };
  const engineB = new ApyxExecEngine({
    dataDir: dirB,
    getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
    binance: bnB.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowB.client,
    createRpcClient: () => provRpcB,
    now: () => now,
    sleep: async () => {},
    onAlert: (_c, text) => alertsB.push(text),
    log: () => {},
  });
  try {
    await engineB.setupWallet({ privateKey: TEST_PK });
    await engineB.start({
      requestId: 'rl2-start-b', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engineB.tick();
    const buyOrder = engineB.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const remoteBuy = cowB.orders.get(buyOrder.orderUid)!;
    fillCowReport(remoteBuy);
    filledMapB.set(buyOrder.orderUid, BigInt(buyOrder.sellAmountRaw));
    tradesB.push(tradeLog(remoteBuy, toQuantity(tradeBlockNum), canonicalTradeHash));

    now += 5_000;
    await engineB.tick();
    assert.equal(bnB.placed.length, 1);
    assert.equal(bnB.placed[0]!.side, 'sell');
    const posId = engineB.store.listActivePositions('live')[0]!.id;

    // (b1) 兄弟块重组：原块 #25_000_000 哈希被替换，但交易被重打包进 #25_000_001（>=2 确认）且 latest filledAmount 仍等于 sellAmount -> 必须刷新块高并保留对冲，绝不误平！
    canonicalTradeHash = '0x' + 'cc'.repeat(32);
    const reincludedBlock = tradeBlockNum + 1;
    latestHeight = reincludedBlock + 2;
    tradesB.length = 0;
    tradesB.push(tradeLog(remoteBuy, toQuantity(reincludedBlock), fakeBlockHash(reincludedBlock)));
    now += 5_000;
    await engineB.tick();
    assert.equal(bnB.placed.length, 1, 'P1-3：兄弟块重组交易重入规范链时严禁误平有效 STRC 对冲空单');
    assert.equal(engineB.store.getCowOrder(buyOrder.orderUid)?.provisionalBlockNumber, reincludedBlock);
    assert.equal(engineB.store.getCowOrder(buyOrder.orderUid)?.provisionalState, 'provisional_hedged');
    assert.equal(engineB.stateView().status, 'running');

    // (b2) 真正 >2 块深重组否定：规范块哈希被替换且最新链上 filledAmount 归零、订单被 CoW 回滚为 open -> 必须自动 reduceOnly 平清并停机！
    tradeBlockNum = reincludedBlock;
    canonicalTradeHash = '0x' + 'dd'.repeat(32);
    filledMapB.delete(buyOrder.orderUid);
    tradesB.length = 0;
    remoteBuy.status = 'open';
    remoteBuy.executedSellAmount = '0';
    remoteBuy.executedBuyAmount = '0';
    remoteBuy.executedSellAmountBeforeFees = '0';
    const cancelsBeforeReorg = cowB.canceledBatches.length;
    now += 5_000;
    await engineB.tick();

    assert.equal(bnB.placed.length, 2, '红线 #2 (d)：深重组否定预确认成交后必须自动 reduceOnly 平清预对冲空单');
    assert.equal(bnB.placed[1]!.side, 'buy');
    assert.equal(bnB.placed[1]!.reduceOnly, true);
    const revertedOrder = engineB.store.getCowOrder(buyOrder.orderUid)!;
    assert.equal(revertedOrder.provisionalState, 'reorg_reverted');
    assert.equal(revertedOrder.status, 'canceling', '#68 P1：未过期买单遭深重组否定后，triggerHalt -> cancelAllActiveBuyOrders 必须立即撤销该活买单并标 canceling');
    assert.ok(revertedOrder.cancelRequestedAt !== null, '#68 P1：已发出的 reorg_reverted 买单撤单必须写入 cancelRequestedAt');
    assert.ok(
      cowB.canceledBatches.slice(cancelsBeforeReorg).flat().includes(buyOrder.orderUid),
      '#68 P1：未过期 reorg_reverted 买单必须进入 CoW 撤单批次，防止 Solver 在平空后二次撮合造成裸多',
    );
    assert.equal(engineB.store.getPosition(posId)?.status, 'attention');
    assert.equal(engineB.stateView().status, 'halted');
    assert.ok(alertsB.some(a => a.includes('深重组')));
  } finally {
    await engineB.drain();
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('P1-8/P1-13/S5/P2 回归：中止信号、负费率/保证金门禁、宽点差终轮放宽、单仓 ADL 非死锁、大额拆单、BBO GTX Maker、CoW Quote、CoW 5xx 不阻退出、L207 损毁清零与换 RPC 保水位', async () => {
  // ---- 1) P1-8 中止信号 + P1-13 宽点差终轮放宽 + 单仓 ADL 非死锁 + S5 大额拆单与 BBO GTX Maker ----
  const dirH = mkdtempSync(join(tmpdir(), 'apyx-hedger-s5-'));
  const storeH = ApyxExecStore.openInDir(dirH);
  let now = 1_800_000_000_000;
  try {
    // (a) P1-8：sleep/重试中 signal.aborted 不误标 attention/halt
    const bnState1 = { now: () => now, bid: '100', ask: '105', shortQty: '0' }; // 487 bps 宽点差触发 sleep 重试
    const bn1 = makeFakeBinance(bnState1);
    const ctrl = new AbortController();
    let haltCount = 0;
    const hedger1 = new ApyxStrcHedger({
      store: storeH,
      binance: bn1.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => now,
      sleep: async () => { ctrl.abort(); },
      onHaltNeeded: () => { haltCount++; },
      log: () => {},
    });
    const posAbort = heldApxPosition('pos-abort', now);
    storeH.insertPosition({ ...posAbort, status: 'hedging', hedgedStrcQty: '0', targetStrcQty: '3.9' });
    const entryOrder1 = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, BigInt(posAbort.entryUsdcRaw), BigInt(posAbort.apxQtyRaw));
    fillCowReport(entryOrder1);
    storeH.insertCowOrder({
      orderUid: entryOrder1.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: posAbort.id,
      binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: entryOrder1.sellToken, buyToken: entryOrder1.buyToken,
      sellAmountRaw: entryOrder1.sellAmount, buyAmountRaw: entryOrder1.buyAmount, executedSellRaw: entryOrder1.sellAmount,
      executedBuyRaw: entryOrder1.buyAmount, accountedApxRaw: entryOrder1.buyAmount, limitPriceUsd: 0.9, anchorCrAtCreate: 0.99,
      discountPct: 8, validTo: entryOrder1.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
    });
    storeH.confirmCowArchive(storeH.getCowOrder(entryOrder1.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
    // 令首轮 place 抛 rejected 触发 sleep 重试，在 sleep 中中止 signal -> 绝不升级 attention 或 halt（P1-8）
    const zeroFillConnector: VenueConnector = {
      ...bn1.connector,
      async place(_binding, _req, opts) {
        opts?.beforeSend?.();
        throw new VenueError('rejected', 'temporary post-only reject');
      },
    };
    const hedgerAbort = new ApyxStrcHedger({
      store: storeH, binance: zeroFillConnector, binanceBinding: BINANCE_BINDING,
      now: () => now, sleep: async () => { ctrl.abort(); }, onHaltNeeded: () => { haltCount++; }, log: () => {},
    });
    const abortOutcome = await hedgerAbort.hedgePosition(posAbort.id, DEFAULT_APYX_EXEC_CONFIG, ctrl.signal);
    assert.equal(abortOutcome.ok, false);
    assert.equal(abortOutcome.attentionReason, null, 'P1-8：signal.aborted 不得升级 attention');
    assert.equal(haltCount, 0, 'P1-8：signal.aborted 不得触发 halt');
    assert.equal(storeH.getPosition(posAbort.id)?.status, 'hedging');

    // (b) P1-13：单仓 ADL 漂移告警 + 按 min(remote=2.5, needClose=3.9)=2.5 非死锁结清 + 终轮宽点差（300bps >= 250bps）放宽平清！
    const dirAdl = mkdtempSync(join(tmpdir(), 'apyx-hedger-adl-'));
    const storeAdl = ApyxExecStore.openInDir(dirAdl);
    try {
      const adlAlerts: string[] = [];
      const bnAdlState = { now: () => now, bid: '98.50', ask: '101.50', shortQty: '2.50' }; // 300 bps 宽点差!
      const bnAdl = makeFakeBinance(bnAdlState);
      let placeCount = 0;
      const wideSpreadConnector: VenueConnector = {
        ...bnAdl.connector,
        async place(binding, req, opts) {
          placeCount++;
          if (req.type === 'limit') {
            opts?.beforeSend?.();
            return {
              clientOrderId: req.clientOrderId, remoteId: `rm-l-${placeCount}`, symbol: req.symbol, side: req.side,
              quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'expired', terminal: true, updatedAt: now,
            };
          }
          return bnAdl.connector.place(binding, req, opts);
        },
      };
      const hedgerAdl = new ApyxStrcHedger({
        store: storeAdl, binance: wideSpreadConnector, binanceBinding: BINANCE_BINDING,
        now: () => now, sleep: async () => {}, onAlert: (_c, t) => adlAlerts.push(t), log: () => {},
      });
      const posAdl = heldApxPosition('pos-adl-1', now);
      storeAdl.insertPosition({ ...posAdl, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      const adlBuy = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, BigInt(posAdl.entryUsdcRaw), BigInt(posAdl.apxQtyRaw));
      fillCowReport(adlBuy);
      storeAdl.insertCowOrder({
        orderUid: adlBuy.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: posAdl.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: adlBuy.sellToken, buyToken: adlBuy.buyToken,
        sellAmountRaw: adlBuy.sellAmount, buyAmountRaw: adlBuy.buyAmount, executedSellRaw: adlBuy.sellAmount,
        executedBuyRaw: adlBuy.buyAmount, accountedApxRaw: adlBuy.buyAmount, limitPriceUsd: 0.9, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: adlBuy.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      storeAdl.confirmCowArchive(storeAdl.getCowOrder(adlBuy.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
      const adlRes = await hedgerAdl.unwindShort(posAdl.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { manualClose: true });
      assert.equal(adlRes.ok, true, 'P1-13：终轮放宽宽点差（300bps）并按 min(2.5, 3.9)=2.5 平清剩余裸空不锁死');
      assert.equal(adlRes.adlDetected, true);
      assert.equal(adlRes.filledQty, '2.5');
      assert.ok(adlAlerts.some(t => t.includes('ADL')));
    } finally {
      storeAdl.close();
      rmSync(dirAdl, { recursive: true, force: true });
    }

    // (c) S5：大额对冲（>$10k）按 L5/L20 深度拆 3–5 切片 + 非紧急平空优先 BBO LIMIT_GTX Maker
    const dirS5 = mkdtempSync(join(tmpdir(), 'apyx-hedger-slice-'));
    const storeS5 = ApyxExecStore.openInDir(dirS5);
    try {
      const bnS5State = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
      const bnS5 = makeFakeBinance(bnS5State);
      const gtxConnector: VenueConnector = {
        ...bnS5.connector,
        capabilities: { ...bnS5.connector.capabilities, postOnly: true },
      } as unknown as VenueConnector;
      const hedgerS5 = new ApyxStrcHedger({
        store: storeS5,
        binance: gtxConnector,
        binanceBinding: BINANCE_BINDING,
        fetchDepth: async () => ({
          bids: [['100.00', '20'], ['99.95', '20'], ['99.90', '20'], ['99.85', '20'], ['99.80', '20']],
          asks: [['100.10', '20'], ['100.15', '20'], ['100.20', '20'], ['100.25', '20'], ['100.30', '20']],
        }),
        now: () => now,
        sleep: async () => {},
        log: () => {},
      });
      const bigPos = heldApxPosition('pos-big', now);
      const bigUsdc = 25_000n * 10n ** 6n;
      const bigApx = 27_000n * 10n ** 18n;
      storeS5.insertPosition({
        ...bigPos, status: 'hedging', entryUsdcRaw: bigUsdc.toString(), apxQtyRaw: bigApx.toString(),
        targetStrcQty: '213.84', hedgedStrcQty: '0',
      });
      const bigBuy = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, bigUsdc, bigApx);
      fillCowReport(bigBuy);
      storeS5.insertCowOrder({
        orderUid: bigBuy.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: bigPos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: bigBuy.sellToken, buyToken: bigBuy.buyToken,
        sellAmountRaw: bigBuy.sellAmount, buyAmountRaw: bigBuy.buyAmount, executedSellRaw: bigBuy.sellAmount,
        executedBuyRaw: bigBuy.buyAmount, accountedApxRaw: bigBuy.buyAmount, limitPriceUsd: 0.92, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: bigBuy.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      storeS5.confirmCowArchive(storeS5.getCowOrder(bigBuy.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
      const sliceRes = await hedgerS5.hedgePosition(bigPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
      assert.equal(sliceRes.ok, true);
      assert.ok(bnS5.placed.length >= 3 && bnS5.placed.length <= 5, `大额 >$10k 须按 L5/L20 深度拆 3–5 切片，实际 ${bnS5.placed.length}`);

      // 非紧急平空优先 BBO GTX Maker（postOnly=true）
      const bigSell = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 240, bigApx, bigUsdc, true);
      fillCowReport(bigSell);
      storeS5.insertCowOrder({
        orderUid: bigSell.uid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: bigPos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: bigSell.sellToken, buyToken: bigSell.buyToken,
        sellAmountRaw: bigSell.sellAmount, buyAmountRaw: bigSell.buyAmount, executedSellRaw: bigSell.sellAmount,
        executedBuyRaw: bigSell.buyAmount, accountedApxRaw: bigSell.sellAmount, limitPriceUsd: 0.99, anchorCrAtCreate: 0.99,
        discountPct: null, validTo: bigSell.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      storeS5.confirmCowArchive(storeS5.getCowOrder(bigSell.uid)!, 'filled', { hash: fakeBlockHash(25_000_001), anchorHash: fakeBlockHash(25_000_001) }, now);
      const bigUpdated = storeS5.getPosition(bigPos.id)!;
      storeS5.updatePosition({ ...bigUpdated, status: 'unwinding', apxSoldRaw: bigApx.toString(), exitUsdcRaw: bigUsdc.toString() });
      const prevPlaced = bnS5.placed.length;
      const gtxRes = await hedgerS5.unwindShort(bigPos.id, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { preferMaker: true });
      assert.equal(gtxRes.ok, true);
      assert.equal(bnS5.placed[prevPlaced]!.timeInForce, 'gtx', '非紧急平空应优先挂 BBO GTX Maker 单');
    } finally {
      storeS5.close();
      rmSync(dirS5, { recursive: true, force: true });
    }
  } finally {
    storeH.close();
    rmSync(dirH, { recursive: true, force: true });
  }

  // ---- 2) P1-13 负资金费率/保证金门禁 + S5 CoW Quote 退出定价 + CoW 5xx 仅冻结买单不阻退出 + L207 损毁清零与换 RPC 保水位 ----
  const dirE = mkdtempSync(join(tmpdir(), 'apyx-s5-engine-'));
  let nowE = 1_800_000_000_000;
  let fundingAnn = -2.20; // 年化资金费率绝对值 > 200%
  let availableMargin = '50000';
  let curveSell = 0.95;
  const cowE = makeFakeCow();
  let quoteCalled = false;
  cowE.client.getQuote = async (req) => {
    quoteCalled = true;
    // 返回比 Curve 0.985 更优的 CoW solver 报价 0.992
    const sellAmt = BigInt(req.sellAmountBeforeFee);
    const buyAmt = (sellAmt * 992_000n) / 10n ** 18n;
    return {
      sellToken: req.sellToken, buyToken: req.buyToken, sellAmount: sellAmt.toString(),
      buyAmount: buyAmt.toString(), feeAmount: '0', validTo: Math.floor(nowE / 1000) + 120, verified: true,
    };
  };
  const bnStateE = { now: () => nowE, bid: '100', ask: '100.10', shortQty: '0' };
  const bnE = makeFakeBinance(bnStateE);
  const bnWithBal: VenueConnector = {
    ...bnE.connector,
    async accountBalance(binding: AccountBinding) {
      return {
        venue: 'binance', accountId: binding.accountId, asset: 'USDT', equity: '100000',
        available: availableMargin, marginUsed: '1000', maintMargin: '500', unrealizedPnl: '0',
        updatedAt: nowE,
      };
    },
  } as unknown as VenueConnector;
  const engineE = new ApyxExecEngine({
    dataDir: dirE,
    getMonitorSnapshot: () => {
      const s = makeSnapshot({ now: nowE, cappedCr: 0.99, curveSell, curveBuy: curveSell + 0.002 });
      return { ...s, strc: { ...s.strc, fundingAnnualized: fundingAnn } };
    },
    binance: bnWithBal,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowE.client,
    createRpcClient: () => makeFakeRpc({ apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => Math.floor(nowE / 1000) }),
    now: () => nowE,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engineE.setupWallet({ privateKey: TEST_PK });
    await engineE.saveConfig({
      requestId: 's5e-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 10_000 },
    }, 's1');
    await engineE.start({
      requestId: 's5e-start', mode: 'live', expectedRevision: 2,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // (a) 年化资金费率 |f| > 200% 拦截新买单（不 halt）
    await engineE.tick();
    assert.equal(cowE.postCalls, 0);
    assert.equal(engineE.stateView().status, 'running');
    assert.match(engineE.stateView().blockReason ?? '', /资金费率/);

    // (b) 保证金不足拦截新买单
    fundingAnn = 0.05;
    availableMargin = '10'; // 低于单档所需保证金
    nowE += 20_000;
    await engineE.tick();
    assert.equal(cowE.postCalls, 0);
    assert.match(engineE.stateView().blockReason ?? '', /保证金/);

    // (c) CoW Quote 动态定价 + CoW 5xx 买单冻结期间仍允许退出卖单与残余平空
    availableMargin = '50000';
    const posExit = heldApxPosition('pos-s5-exit', nowE);
    engineE.store.insertPosition({ ...posExit, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
    recordProvenBuy(engineE, posExit.id, nowE);
    bnStateE.shortQty = '3.90';
    // 先触发 3 次 CoW 挂买单失败进入买单冻结态
    cowE.forceFailCount = 3;
    nowE += 20_000;
    await engineE.tick();
    assert.equal(engineE.stateView().status, 'running', 'CoW 连续 3 次 5xx 绝不 halt');
    assert.match(engineE.stateView().blockReason ?? '', /CoW 挂单连续异常 3 次/);

    // 买单仍处于 60s 冻结期，但价格回归至 0.985 -> 退出卖单照常查 CoW getQuote 并成功发单！
    cowE.forceFailCount = 0;
    curveSell = 0.985;
    nowE += 5_000;
    await engineE.tick();
    assert.equal(quoteCalled, true, '退出卖单发单前须先查 CoW quote 动态定价');
    const sellOrder = engineE.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posExit.id);
    assert.ok(sellOrder, 'CoW 买单冻结期绝不阻塞退出卖单');
    assert.ok(sellOrder!.limitPriceUsd > 0.985, 'CoW quote 优于 Curve 现货时退出卖单应采纳更优报价');

    // (d) L207 磁盘钱包文件损坏 -> purgeRevokedWalletMemory 清空内存并停机；停机后 apxUSD 已卖清的残余裸空仍允许减险平清（L084）
    const posRes = heldApxPosition('pos-halted-residual', nowE);
    const fullApx = BigInt(posRes.apxQtyRaw);
    engineE.store.insertPosition({
      ...posRes, status: 'unwinding', apxSoldRaw: fullApx.toString(), exitUsdcRaw: '950000000',
      targetStrcQty: '3.90', hedgedStrcQty: '3.90', unwoundStrcQty: '0',
    });
    recordProvenBuy(engineE, posRes.id, nowE);
    recordClaimedOrder(engineE, posRes.id, nowE, true, fullApx, 950_000_000n);
    bnStateE.shortQty = '7.80';
    writeFileSync(join(dirE, APYX_WALLET_FILE), '{corrupted json!!!');
    const prevBnPlaces = bnE.placed.length;
    nowE += 20_000;
    await engineE.tick();
    assert.equal(engineE.stateView().wallet.configured, false, 'L207：磁盘钱包损坏必须立即 purgeRevokedWalletMemory');
    assert.equal(engineE.stateView().status, 'halted');
    // 即使已切入 halted，已卖清 apxUSD 的残余裸空仍在同拍/后续拍继续减险平清（L084）！
    if (bnE.placed.length === prevBnPlaces) {
      nowE += 5_000;
      await engineE.tick();
    }
    assert.ok(bnE.placed.length > prevBnPlaces, 'L084：halted 态仍允许平清 apxUSD 已卖清仓位的残余 STRC 裸空');
    assert.equal(engineE.store.getPosition(posRes.id)!.status, 'closed');
  } finally {
    await engineE.drain();
    rmSync(dirE, { recursive: true, force: true });
  }

  // ---- 3) #14 P2-6：vaultReadHistory 改用复合键 Map，updateWalletRpc 更换节点后不丢失防回滚高度水位 ----
  const dirW = mkdtempSync(join(tmpdir(), 'apyx-watermark-'));
  const OP_PK_W = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
  const OP_ADDR_W = new Wallet(OP_PK_W).address.toLowerCase();
  const OWNER_W = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
  let nowW = 1_800_000_000_000;
  let nowSecW = Math.floor(nowW / 1000);
  const worldHi = await createVmVaultWorld({ ownerAddr: OWNER_W, operatorAddr: OP_ADDR_W, nowSec: nowSecW });
  for (let i = 0; i < 10; i++) worldHi.advanceBlock(); // 推高主 RPC 区块高度至 +10
  const worldLag = await createVmVaultWorld({ ownerAddr: OWNER_W, operatorAddr: OP_ADDR_W, nowSec: nowSecW }); // 滞后节点停在低 10 块
  let useLagRpc = false;
  const engW = new ApyxExecEngine({
    dataDir: dirW,
    getMonitorSnapshot: () => makeSnapshot({ now: nowW, cappedCr: 0.99 }),
    binance: makeFakeBinance({ now: () => nowW }).connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: makeFakeCow().client,
    createRpcClient: () => (useLagRpc ? worldLag.rpc : worldHi.rpc),
    now: () => nowW,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engW.setupWallet({ ...worldHi.binding, operatorPrivateKey: OP_PK_W, rpcUrl: 'https://eth-hi.example/v1' });
    assert.ok((engW.stateView().wallet.onchain?.blockNumber ?? 0) >= 10);
    useLagRpc = true;
    await engW.updateWalletRpc({ rpcUrl: 'https://eth-lag.example/v1' });
    assert.match(
      engW.stateView().wallet.onchainError ?? engW.stateView().wallet.vault?.error ?? '',
      /低于已核实/,
      'P2-6：更换 RPC 重建钱包对象后，复合键 Map 水位必须拦截滞后节点回滚区块高度',
    );
  } finally {
    await engW.drain();
    rmSync(dirW, { recursive: true, force: true });
  }
});

test('#48 R3 独立审查回归：P0-1 大额切片单片重试、P0-2 sell_apx 深重组 attention、P0-3 STRC/CR 异步错位禁毒化、P1-1~P1-4、P2-2~P2-4 与 P3-1', async () => {
  const coder = AbiCoder.defaultAbiCoder();

  // ---- 1) P0-1：大额拆单（>$10k）在 hedgeMarketFallback=false 下全部 3-5 切片均走 LIMIT_IOC 完成；单片连败按 maxAttempts 终止不回绕 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p0-1-'));
    const store = ApyxExecStore.openInDir(dir);
    let now = 1_800_000_000_000;
    try {
      const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
      const bn = makeFakeBinance(bnState);
      const hedger = new ApyxStrcHedger({
        store,
        binance: bn.connector,
        binanceBinding: BINANCE_BINDING,
        fetchDepth: async () => ({
          bids: [['100.00', '20'], ['99.95', '20'], ['99.90', '20'], ['99.85', '20'], ['99.80', '20']],
          asks: [['100.10', '20'], ['100.15', '20'], ['100.20', '20'], ['100.25', '20'], ['100.30', '20']],
        }),
        now: () => now,
        sleep: async () => {},
        log: () => {},
      });
      const bigPos = heldApxPosition('pos-p0-1-ok', now);
      const bigUsdc = 25_000n * 10n ** 6n;
      const bigApx = 27_000n * 10n ** 18n;
      store.insertPosition({
        ...bigPos, status: 'hedging', entryUsdcRaw: bigUsdc.toString(), apxQtyRaw: bigApx.toString(),
        targetStrcQty: '213.84', hedgedStrcQty: '0',
      });
      const buyOrd = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, bigUsdc, bigApx);
      fillCowReport(buyOrd);
      store.insertCowOrder({
        orderUid: buyOrd.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: bigPos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: buyOrd.sellToken, buyToken: buyOrd.buyToken,
        sellAmountRaw: buyOrd.sellAmount, buyAmountRaw: buyOrd.buyAmount, executedSellRaw: buyOrd.sellAmount,
        executedBuyRaw: buyOrd.buyAmount, accountedApxRaw: buyOrd.buyAmount, limitPriceUsd: 0.92, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: buyOrd.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyOrd.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);

      const resOk = await hedger.hedgePosition(bigPos.id, { ...DEFAULT_APYX_EXEC_CONFIG, hedgeMarketFallback: false }, new AbortController().signal);
      assert.equal(resOk.ok, true, 'P0-1：hedgeMarketFallback=false 下全部大额切片须全部成功');
      assert.ok(bn.placed.length >= 3 && bn.placed.length <= 5, `期望 3-5 片，实际 ${bn.placed.length}`);
      assert.ok(bn.placed.every(o => o.type === 'limit' && o.timeInForce === 'ioc'), 'P0-1：第 3+ 切片绝不可误切 MARKET，必须全部为 LIMIT_IOC');

      // 单片连败 2 轮 IOC 且 hedgeMarketFallback=false -> 严格在 2 轮后终止，绝不回绕重试 9-15 轮
      const failPos = heldApxPosition('pos-p0-1-fail', now);
      store.insertPosition({
        ...failPos, status: 'hedging', entryUsdcRaw: bigUsdc.toString(), apxQtyRaw: bigApx.toString(),
        targetStrcQty: '213.84', hedgedStrcQty: '0',
      });
      const buyFail = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 180, bigUsdc, bigApx);
      fillCowReport(buyFail);
      store.insertCowOrder({
        orderUid: buyFail.uid, mode: 'live', side: 'buy_apx', tierIndex: 1, positionId: failPos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: buyFail.sellToken, buyToken: buyFail.buyToken,
        sellAmountRaw: buyFail.sellAmount, buyAmountRaw: buyFail.buyAmount, executedSellRaw: buyFail.sellAmount,
        executedBuyRaw: buyFail.buyAmount, accountedApxRaw: buyFail.buyAmount, limitPriceUsd: 0.92, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: buyFail.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyFail.uid)!, 'filled', { hash: fakeBlockHash(25_000_001), anchorHash: fakeBlockHash(25_000_001) }, now);
      let failAttempts = 0;
      const rejectBn: VenueConnector = {
        ...bn.connector,
        async place(_b, _r, opts) {
          failAttempts++;
          opts?.beforeSend?.();
          throw new VenueError('rejected', 'no liquidity');
        },
      };
      const hedgerFail = new ApyxStrcHedger({
        store,
        binance: rejectBn,
        binanceBinding: BINANCE_BINDING,
        fetchDepth: async () => ({
          bids: [['100.00', '20'], ['99.95', '20'], ['99.90', '20'], ['99.85', '20'], ['99.80', '20']],
          asks: [['100.10', '20'], ['100.15', '20'], ['100.20', '20'], ['100.25', '20'], ['100.30', '20']],
        }),
        now: () => now,
        sleep: async () => {},
        log: () => {},
      });
      const resFail = await hedgerFail.hedgePosition(failPos.id, { ...DEFAULT_APYX_EXEC_CONFIG, hedgeMarketFallback: false }, new AbortController().signal);
      assert.equal(resFail.ok, false);
      assert.equal(failAttempts, 2, 'P0-1：单片连败两轮 IOC 且关市价兜底须立即终止（严禁取模回绕重跑 9-15 轮）');

      // P2-4：nativePositions 账户身份不匹配必须 fail-closed
      const mismatchConnector: VenueConnector = {
        ...bn.connector,
        async nativePositions() {
          return { venue: 'binance', accountId: 'wrong-acc-id', positions: [], updatedAt: now };
        },
      } as unknown as VenueConnector;
      const hedgerMis = new ApyxStrcHedger({ store, binance: mismatchConnector, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {}, log: () => {} });
      const marginRes = await hedgerMis.checkOpenMarginPreflight(1000, new AbortController().signal);
      assert.equal(marginRes.ok, false, 'P2-4：nativePositions 返回错误账户身份必须 fail-closed');
      assert.match(marginRes.reason ?? '', /账户身份/);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P1-4：LIMIT_GTX 2.5s 等待期遇 signal 中止须用独立未中止信号撤单；崩重启 reconcileUnknownHedge 遇静置 LIMIT_GTX 主动撤单结清 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p1-4-'));
    const store = ApyxExecStore.openInDir(dir);
    let now = 1_800_000_000_000;
    try {
      const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '3.90' };
      const bn = makeFakeBinance(bnState);
      let cancelCalledWithLiveSignal = false;
      let queryCancelCalled = false;
      const gtxConn: VenueConnector = {
        ...bn.connector,
        capabilities: { ...bn.connector.capabilities, postOnly: true },
        async place(binding, req, opts) {
          if (req.timeInForce === 'gtx') {
            opts?.beforeSend?.();
            return {
              clientOrderId: req.clientOrderId, remoteId: 'rm-gtx-1', symbol: req.symbol, side: req.side,
              quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', terminal: false, updatedAt: now,
            };
          }
          return bn.connector.place(binding, req, opts);
        },
        async cancel(_binding, req, opts) {
          if (!opts?.signal.aborted) cancelCalledWithLiveSignal = true;
          queryCancelCalled = true;
          return {
            clientOrderId: req.clientOrderId, remoteId: opts?.remoteId ?? 'rm-gtx-1', symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: now,
          };
        },
        async query(_binding, req, opts) {
          return {
            clientOrderId: req.clientOrderId, remoteId: opts?.remoteId ?? 'rm-gtx-crash', symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', terminal: false, updatedAt: now,
          };
        },
      };
      const pos = heldApxPosition('pos-gtx-abort', now);
      const fullApx = BigInt(pos.apxQtyRaw);
      store.insertPosition({ ...pos, status: 'unwinding', apxSoldRaw: fullApx.toString(), exitUsdcRaw: '950000000', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      const buyOrd = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, BigInt(pos.entryUsdcRaw), fullApx);
      fillCowReport(buyOrd);
      store.insertCowOrder({
        orderUid: buyOrd.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: buyOrd.sellToken, buyToken: buyOrd.buyToken,
        sellAmountRaw: buyOrd.sellAmount, buyAmountRaw: buyOrd.buyAmount, executedSellRaw: buyOrd.sellAmount,
        executedBuyRaw: buyOrd.buyAmount, accountedApxRaw: buyOrd.buyAmount, limitPriceUsd: 0.9, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: buyOrd.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyOrd.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
      const sellOrd = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 240, fullApx, 950_000_000n, true);
      fillCowReport(sellOrd);
      store.insertCowOrder({
        orderUid: sellOrd.uid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: sellOrd.sellToken, buyToken: sellOrd.buyToken,
        sellAmountRaw: sellOrd.sellAmount, buyAmountRaw: sellOrd.buyAmount, executedSellRaw: sellOrd.sellAmount,
        executedBuyRaw: sellOrd.buyAmount, accountedApxRaw: sellOrd.sellAmount, limitPriceUsd: 0.95, anchorCrAtCreate: 0.99,
        discountPct: null, validTo: sellOrd.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      store.confirmCowArchive(store.getCowOrder(sellOrd.uid)!, 'filled', { hash: fakeBlockHash(25_000_001), anchorHash: fakeBlockHash(25_000_001) }, now);

      const ctrl = new AbortController();
      const hedger = new ApyxStrcHedger({
        store, binance: gtxConn, binanceBinding: BINANCE_BINDING,
        now: () => now, sleep: async () => { ctrl.abort(); }, log: () => {},
      });
      const out = await hedger.unwindShort(pos.id, DEFAULT_APYX_EXEC_CONFIG, ctrl.signal, { preferMaker: true });
      assert.equal(out.ok, false);
      assert.equal(out.attentionReason, null);
      assert.equal(cancelCalledWithLiveSignal, true, 'P1-4：等待期中止后撤单必须使用未中止的独立 AbortController');
      assert.equal(store.listUnsettledHedges().length, 0, 'P1-4：撤单成功后数据库不得残留 unknown 静置挂单');

      // 崩重启残留 unknown LIMIT_GTX 单 -> recoverUnsettledHedges 主动撤单并结清
      queryCancelCalled = false;
      store.insertHedge({
        clientOrderId: 'apyx-u-gtx-crash-1', binanceAccountKey: TEST_BINANCE_KEY, positionId: pos.id,
        mode: 'live', role: 'unwind', attempt: 0, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short',
        reduceOnly: true, orderType: 'LIMIT_GTX', limitPrice: '100.00', qty: '3.90', filledQty: '0',
        avgPrice: null, feeUsd: null, status: 'unknown', remoteId: 'rm-gtx-crash', sentAt: now - 5_000, ackAt: now - 4_000, error: 'GTX Maker 挂单等待中',
      });
      const recov = await hedger.recoverUnsettledHedges(new AbortController().signal);
      assert.equal(queryCancelCalled, true, 'P1-4：reconcileUnknownHedge 遇静置 LIMIT_GTX 必须主动调 binance.cancel');
      assert.equal(recov.settled, 1);
      assert.equal(store.listUnsettledHedges().length, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P0-2 (sell_apx 深重组) + P1-3 (冷启动 provisional_hedging 重组禁盲开空 + forceCloseShortOnly 应急平清 reorg_reverted) + P3-1 (ADL 即时 attention) ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-reorg-all-'));
    let now = 1_800_000_000_000;
    let latestHeight = 25_000_002;
    let finalizedHeight = 24_999_990;
    const blockHashMap = new Map<number, string>([[25_000_000, fakeBlockHash(25_000_000)]]);
    const trades: ReturnType<typeof tradeLog>[] = [];
    const filledMap = new Map<string, bigint>();
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100', ask: '100.10', shortQty: '3.90' };
    const bn = makeFakeBinance(bnState);
    const makeReorgRpc = (): RpcClient => ({
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
          return {
            number: toQuantity(h),
            timestamp: toQuantity(Math.floor(now / 1000) - Math.max(0, latestHeight - h) * 12),
            baseFeePerGas: '0x3b9aca00',
            hash: blockHashMap.get(h) ?? fakeBlockHash(h),
            parentHash: fakeBlockHash(Math.max(0, h - 1)),
          };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          const blockRef = params[1] as { blockHash?: string } | string;
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
            if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
            for (const [uid, amt] of filledMap) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          return makeFakeRpc({ apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => Math.floor(now / 1000) }).request(method, params);
        }
        return makeFakeRpc({ apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => Math.floor(now / 1000) }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    });
    const mkEng = () => new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.985, strcMark: 100, strcOracleUsd: 100 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: makeReorgRpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    let eng = mkEng();
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      // (a) P0-2：sell_apx 2 确认预平空 -> >2 块重组否定 -> 持仓必须转 attention（防裸多静默复启）
      const posSell = heldApxPosition('pos-sell-reorg', now);
      const sellApx = BigInt(posSell.apxQtyRaw);
      eng.store.insertPosition({ ...posSell, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      recordProvenBuy(eng, posSell.id, now);
      await eng.start({
        requestId: 'p0-2-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      const sellOrder = eng.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posSell.id)!;
      assert.ok(sellOrder);
      const remoteSell = cow.orders.get(sellOrder.orderUid)!;
      fillCowReport(remoteSell);
      filledMap.set(sellOrder.orderUid, sellApx);
      trades.push(tradeLog(remoteSell, toQuantity(25_000_000), fakeBlockHash(25_000_000)));
      now += 5_000;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(sellOrder.orderUid)?.provisionalState, 'provisional_hedged');
      assert.equal(eng.store.getPosition(posSell.id)?.unwoundStrcQty, '3.9');
      assert.equal(eng.store.getPosition(posSell.id)?.status, 'unwinding');

      // 发生 >2 块深重组否定卖单
      blockHashMap.set(25_000_000, '0x' + 'ee'.repeat(32));
      filledMap.delete(sellOrder.orderUid);
      trades.length = 0;
      remoteSell.status = 'open';
      remoteSell.executedSellAmount = '0';
      remoteSell.executedBuyAmount = '0';
      remoteSell.executedSellAmountBeforeFees = '0';
      now += 5_000;
      await eng.tick();
      const afterSellReorg = eng.store.getPosition(posSell.id)!;
      assert.equal(afterSellReorg.status, 'attention', 'P0-2：sell_apx 预平空遭深重组否定后持仓必须转 attention 阻断静默复启');
      assert.match(afterSellReorg.attentionReason ?? '', /裸多/);
      assert.equal(eng.stateView().status, 'halted');
      await assert.rejects(
        eng.dismissPosition({ requestId: 'p0-2-dismiss-blocked', positionId: posSell.id, note: 'checked' }, 's1'),
        { status: 409, code: 'open_orders' },
      );
      await eng.dismissPosition({ requestId: 'p0-2-dismiss', positionId: posSell.id, note: 'checked', force: true }, 's1');
      await eng.drain();

      // (b) P1-3：崩溃遗留 provisional_hedging 期间发生重组否定 -> 重启 recoverOnBoot 必须先查规范链、绝不盲开裸空；
      // 另测 reorg_reverted 残余裸空经 unwindPosition({ forceCloseShortOnly: true }) 顺利平清！
      const prevPlacedBeforeBoot = bn.placed.length;
      const buyOrderBoot = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, 500_000_000n, 550n * 10n ** 18n);
      eng = mkEng();
      eng.store.insertCowOrder({
        orderUid: buyOrderBoot.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: buyOrderBoot.sellToken, buyToken: buyOrderBoot.buyToken,
        sellAmountRaw: buyOrderBoot.sellAmount, buyAmountRaw: buyOrderBoot.buyAmount, executedSellRaw: '0',
        executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.909, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: buyOrderBoot.validTo, status: 'unknown', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      const claimedBoot = eng.store.claimProvisionalBuyFill({
        orderUid: buyOrderBoot.uid, positionId: 'pos-boot-reorg', hedgeRatio: 0.8,
        executedSellRaw: buyOrderBoot.sellAmount, executedBuyRaw: buyOrderBoot.buyAmount,
        blockNumber: 25_000_000, blockHash: fakeBlockHash(25_000_000), updatedAt: now,
      })!;
      assert.equal(claimedBoot.position.status, 'provisional_hedging');
      // 此时区块 25_000_000 已被重组替换（blockHashMap 仍为 0xee..ee）且 filledMap 无此单 -> recoverOnBoot 绝不可盲开新空单！
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(bn.placed.length, prevPlacedBeforeBoot, 'P1-3：provisional_hedging 重启前遭深重组否定，绝不可盲开裸空');
      assert.equal(eng.store.getCowOrder(buyOrderBoot.uid)?.provisionalState, 'reorg_reverted');
      assert.equal(eng.store.getPosition('pos-boot-reorg')?.status, 'attention');

      // 模拟自动重组平空部分失败遗留 2.00 裸空 -> 人工调 unwindPosition({ forceCloseShortOnly: true }) 必须成功平清！
      const reorgRemPos = eng.store.getPosition('pos-boot-reorg')!;
      eng.store.updatePosition({ ...reorgRemPos, targetStrcQty: '2.00', hedgedStrcQty: '2.00', unwoundStrcQty: '0', hedgeAvgPrice: '100' });
      bnState.shortQty = '2.00';
      await eng.unwindPosition({ requestId: 'p1-3-manual-reorg-unwind', positionId: 'pos-boot-reorg', forceCloseShortOnly: true }, 's1');
      assert.equal(eng.store.getPosition('pos-boot-reorg')?.unwoundStrcQty, '2', 'P1-3：forceCloseShortOnly 必须允许平清 reorg_reverted 残余裸空');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 4) P0-3 (STRC/CR 异步错位禁写错位基线) + P1-1 (满配梯队 2 确认不误撤邻档 & natural_expired 进预对冲清 rolloverState) + P1-2 (netCarryDailyBps 符号) ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p0-3-p1-1-2-'));
    let now = 1_800_000_000_000;
    let snapMode: 'skew' | 'normal' | 'neg_carry' | 'pos_carry' = 'skew';
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '85.00', ask: '85.10', shortQty: '0' };
    const bn = makeFakeBinance(bnState);
    let latestHeight = 25_000_002;
    const finalizedHeight = 24_999_990;
    const trades: ReturnType<typeof tradeLog>[] = [];
    const filledMap = new Map<string, bigint>();
    const rpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
          return { number: toQuantity(h), timestamp: toQuantity(Math.floor(now / 1000)), baseFeePerGas: '0x3b9aca00', hash: fakeBlockHash(h), parentHash: fakeBlockHash(Math.max(0, h - 1)) };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          const blockRef = params[1] as { blockHash?: string } | string;
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
            if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
            for (const [uid, amt] of filledMap) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          return makeFakeRpc({ usdcBal: 10_000n * 10n ** 6n, usdcAllow: 10_000n * 10n ** 6n, apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => Math.floor(now / 1000) }).request(method, params);
        }
        return makeFakeRpc({ usdcBal: 10_000n * 10n ** 6n, usdcAllow: 10_000n * 10n ** 6n, apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => Math.floor(now / 1000) }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => {
        if (snapMode === 'skew') {
          // P0-3：CR 在 T0 更新（round=100, CR=0.98），20 分钟后 STRC 暴跌至 $85 且 STRC 预言机先更新
          const base = makeSnapshot({ now, cappedCr: 0.98, cappedCrRoundId: '100', strcMark: 85, strcOracleUsd: 85 });
          return {
            ...base,
            protocol: { ...base.protocol, cappedCrUpdatedAt: now - 25 * 60_000, strcOracleUpdatedAt: now - 5 * 60_000 },
          };
        }
        const curveSell = snapMode === 'normal' ? 0.92 : 0.9642; // 0.9642 / 0.99 = 0.97394（低于默认 0.975，但高于负 carry 持有 2 天下调后的 0.9734）
        const base = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '101', curveSell, curveBuy: curveSell + 0.002, strcMark: 100, strcOracleUsd: 100 });
        return {
          ...base,
          protocol: { ...base.protocol, cappedCrUpdatedAt: now - 60_000, strcOracleUpdatedAt: now - 60_000 },
          strc: {
            ...base.strc,
            fundingAnnualized: snapMode === 'neg_carry' ? -0.365 : snapMode === 'pos_carry' ? 0.365 : 0,
          },
        };
      },
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      await eng.start({
        requestId: 'r3-p03-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      // P0-3：错位首拍不得把 $85 写入 last_cr_strc_price，必须 fail-closed 零挂买单！
      await eng.tick();
      assert.equal(eng.store.getMeta('last_cr_strc_price'), null, 'P0-3：STRC/CR 异步错位时绝不可将暴跌现价写入 last_cr_strc_price');
      assert.equal(cow.postCalls, 0, 'P0-3：异步错位且无基线时必须 fail-closed 拒挂买单');

      // P1-1：恢复对齐行情挂满默认 3 档（tiers=[500,1000,1500], maxTotalUsdc=3000）；第 0 档先标 natural_expired 再 2 确认进预对冲 -> 不清错邻档且清 rolloverState
      snapMode = 'normal';
      bnState.bid = '100.00';
      bnState.ask = '100.10';
      now += 20_000;
      await eng.tick();
      assert.equal(cow.postCalls, 3);
      const t0 = eng.stateView().activeOrders.find(o => o.tierIndex === 0)!;
      eng.store.markCowNaturalExpired(t0.orderUid);
      const r0 = cow.orders.get(t0.orderUid)!;
      fillCowReport(r0);
      filledMap.set(t0.orderUid, BigInt(t0.sellAmountRaw));
      trades.push(tradeLog(r0, toQuantity(25_000_000), fakeBlockHash(25_000_000)));
      now += 5_000;
      await eng.tick();
      const t0After = eng.store.getCowOrder(t0.orderUid)!;
      assert.equal(t0After.provisionalState, 'provisional_hedged');
      assert.equal(t0After.rolloverState, null, 'P1-1：claimProvisionalBuyFill 必须清除 rollover_state');
      assert.equal(isFinalizingRolloverTail(t0After, t0After.validTo + 10), false, 'P1-1：预对冲买单绝不可被 isFinalizingRolloverTail 放行');
      // 下一拍预算回撤绝不误撤无辜第 1、第 2 档！
      const cancelsBefore = cow.canceledBatches.length;
      now += 5_000;
      await eng.tick();
      assert.equal(cow.canceledBatches.length, cancelsBefore, 'P1-1：满配梯队第 0 档进 2 确认预对冲后，绝不可因双重计数误撤第 1/2 档');
      assert.equal(eng.store.listTrackingCowOrders('live').filter(o => o.tierIndex === 1 && o.status === 'open').length, 1);
      assert.equal(eng.store.listTrackingCowOrders('live').filter(o => o.tierIndex === 2 && o.status === 'open').length, 1);

      // P1-2：netCarryDailyBps 符号验证——持有 2 天（<72h maxHoldHours）：正 carry（+36.5%）不提前降目标卖出，负 carry（-36.5%）平滑下调目标触发卖出！
      const posCarry = heldApxPosition('pos-carry-sign', now - 2 * 86_400_000);
      eng.store.insertPosition({ ...posCarry, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      recordProvenBuy(eng, posCarry.id, now - 2 * 86_400_000);
      bnState.shortQty = (Number(bnState.shortQty) + 3.9).toFixed(2);

      snapMode = 'pos_carry'; // funding = +0.365 -> netCarryDailyBps = -8.0 (正 carry) -> 不提前卖
      now += 5_000;
      await eng.tick();
      assert.equal(
        eng.store.listTrackingCowOrders('live').some(o => o.side === 'sell_apx' && o.positionId === posCarry.id),
        false,
        'P1-2：正 carry（做空收资金费）绝不可下调退出目标提前折价卖出',
      );

      snapMode = 'neg_carry'; // funding = -0.365 -> netCarryDailyBps = +8.0 (负 carry 失血) -> 下调退出目标并挂出卖单！
      now += 5_000;
      await eng.tick();
      assert.equal(
        eng.store.listTrackingCowOrders('live').some(o => o.side === 'sell_apx' && o.positionId === posCarry.id),
        true,
        'P1-2：负 carry（做空付资金费）持有后应平滑下调退出目标并触发退出卖单',
      );
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 5) P2-2 (vaultEmergencyPause 释放 L205 锁) + P2-3 (bump_epoch 清冻结标志且标记全部旧 epoch 挂单 canceling) ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p2-2-3-'));
    const OP_PK = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER = new Wallet('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').address.toLowerCase();
    let now = 1_800_000_000_000;
    let nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER, operatorAddr: OP_ADDR, nowSec });
    await world.setOperatorEthWei(2n * 10n ** 18n);
    let highGasInvalidate = false;
    const wrappedRpc: RpcClient = {
      request: (m, p) => world.rpc.request(m, p),
      async batch(calls) {
        const res = await world.rpc.batch(calls);
        if (!highGasInvalidate) return res;
        return calls.map((c, idx) => {
          if (c.method === 'eth_getBlockByNumber' && c.params[0] === 'latest' && res[idx]?.ok) {
            return { ok: true as const, result: { ...(res[idx]!.result as Record<string, unknown>), baseFeePerGas: toQuantity(200_000_000_000n) } };
          }
          if (c.method === 'eth_estimateGas' && res[idx]?.ok) {
            const txObj = c.params[0] as { data?: string };
            const isInvalidate = txObj?.data?.toLowerCase().startsWith(encodeInvalidateOrdersCall(['0x' + '11'.repeat(32) + world.vaultAddress.slice(2) + '67000000']).slice(0, 10));
            return { ok: true as const, result: toQuantity(isInvalidate ? 260_000n : 45_000n) };
          }
          return res[idx]!;
        });
      },
    };
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.10', shortQty: '0' });
    const l205 = createApyxL205Coordinator({ allowConcurrentSameAccount: false });
    let snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '100', strcMark: 100, strcOracleUsd: 100 });
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      l205Coordinator: l205,
      cowClient: cow.client,
      createRpcClient: () => wrappedRpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.start({
        requestId: 'p2-23-start', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      assert.equal(eng.stateView().activeOrders.length, 3);
      assert.equal(l205.busySymbols().has('STRCUSDT'), true);

      // 触发高 Gas invalidateOrders -> 自动回退 bumpOrderEpoch() 成功发出 -> 必须清除冻结 blockReason 且全部旧 epoch 挂单均标 canceling！
      highGasInvalidate = true;
      now += 10_000;
      nowSec = Math.floor(now / 1000);
      await world.updateOracleCr(97_000_000n, nowSec);
      snap = makeSnapshot({ now, cappedCr: 0.97, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
      await eng.tick();
      assert.equal(world.broadcastVaultCalls[0]?.fn, 'bumpOrderEpoch');
      assert.equal(eng.stateView().blockReason, null, 'P2-3：回退 bumpOrderEpoch 发出成功后必须清除前次 invalidateOrders 写入的冻结 blockReason');
      assert.ok(eng.stateView().activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt !== null), 'P2-3：bumpOrderEpoch 必须将同金库全部旧 epoch 挂单标为 canceling');

      // 结清 bumpOrderEpoch 后调用 vaultEmergencyPause -> 必须释放 L205 activeClaim（P2-2）！
      highGasInvalidate = false;
      await world.minePending();
      now += 5_000;
      await eng.tick();
      await eng.vaultEmergencyPause({ requestId: 'p2-2-ep', confirmWallet: world.vaultAddress }, 's1');
      assert.equal(eng.stateView().status, 'halted');
      // 结清链上 emergencyPause 回执与全部旧买单归档后，cow 既无在途单也不应滞留 L205 activeClaim
      await world.minePending();
      for (const o of eng.store.listTrackingCowOrders('live')) {
        eng.store.confirmCowArchive(o, 'canceled', { hash: fakeBlockHash(26_600_005), anchorHash: fakeBlockHash(26_600_005) }, now);
      }
      now += 5_000;
      await eng.tick();
      assert.equal(l205.busySymbols().has('STRCUSDT'), false, 'P2-2：vaultEmergencyPause 停机并结清在途后，L205 busySymbols 不应因滞留 activeClaim 持续报忙');
      const peerTry = l205.beginActivation('flash_loop', TEST_BINANCE_KEY);
      assert.equal(peerTry.ok, true, 'P2-2：vaultEmergencyPause 停机后必须调用 releaseL205ActiveClaim 释放占号锁');
      if (peerTry.ok) l205.releaseActivation('flash_loop', peerTry.token);
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 6) P3-1：stopped 态晚成交退出卖单平空遭遇 ADL 截断 -> unwindAfterSellFill 必须立即转 attention 并停机，不等下一拍 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p3-1-'));
    let now = 1_800_000_000_000;
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '2.00' }; // 本地 3.90 vs 远端仅 2.00（ADL 缺口 1.90）
    const bn = makeFakeBinance(bnState);
    const trades: ReturnType<typeof tradeLog>[] = [];
    const filledMap = new Map<string, bigint>();
    const adlRpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' || tag === 'finalized' ? 25_000_010 : Number(tag);
          return { number: toQuantity(h), timestamp: toQuantity(Math.floor(now / 1000)), baseFeePerGas: '0x3b9aca00', hash: fakeBlockHash(h), parentHash: fakeBlockHash(Math.max(0, h - 1)) };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            for (const [uid, amt] of filledMap) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          if (callObj.to.toLowerCase() === historyAddress) {
            return numericHistoryHash(callObj.data, params[1], 25_000_010);
          }
          return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
        }
        return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => adlRpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      const pos = heldApxPosition('pos-p3-1-adl', now);
      const fullApx = BigInt(pos.apxQtyRaw);
      eng.store.insertPosition({ ...pos, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      recordProvenBuy(eng, pos.id, now);
      const sellOrd = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, fullApx, 950_000_000n, true);
      fillCowReport(sellOrd);
      cow.orders.set(sellOrd.uid, sellOrd);
      filledMap.set(sellOrd.uid, fullApx);
      trades.push(tradeLog(sellOrd, toQuantity(25_000_005), fakeBlockHash(25_000_005)));
      eng.store.insertCowOrder({
        orderUid: sellOrd.uid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: sellOrd.sellToken, buyToken: sellOrd.buyToken,
        sellAmountRaw: sellOrd.sellAmount, buyAmountRaw: sellOrd.buyAmount, executedSellRaw: '0',
        executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.95, anchorCrAtCreate: 0.99,
        discountPct: null, validTo: sellOrd.validTo, status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      // 引擎处于 stopped 态，tick 仍处理晚成交卖单 -> 触发 ADL 截断平清 2.00 后立即转 attention + halted（绝不滞留 unwinding）
      assert.equal(eng.stateView().status, 'stopped');
      await eng.tick();
      const after = eng.store.getPosition(pos.id)!;
      assert.equal(after.unwoundStrcQty, '2');
      assert.equal(after.status, 'attention', 'P3-1：stopped 态晚成交平空遇 ADL 漂移必须立即转 attention');
      assert.match(after.attentionReason ?? '', /ADL/);
      assert.equal(eng.stateView().status, 'halted');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 7) #62 P1 & P2 回归：非尾片部分成交留 [minQty, minNotional/price) 尾差无缝滚入后续切片全成 100%；provisionalState!==null 不被风控全撤；兄弟块重组 updateProvisionalOrderBlock ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-62-'));
    const store = ApyxExecStore.openInDir(dir);
    let now = 1_800_000_000_000;
    try {
      // (a) #62 P1：213.84 STRC 拆 4 片（每片 53.46），第 0 片部分成交 53.43 留 0.03（$3 < $5 minNotional）-> 无缝滚入后续切片 100% 全部 LIMIT_IOC 成交！
      const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
      const bn = makeFakeBinance(bnState);
      let sliceCallIdx = 0;
      const dustSliceConn: VenueConnector = {
        ...bn.connector,
        async instrument(symbol, opts) {
          const base = await bn.connector.instrument(symbol, opts);
          return { ...base, quantityStep: '0.01', minQuantity: '0.01', minNotional: '5' };
        },
        async place(_binding, req, opts) {
          sliceCallIdx++;
          opts?.beforeSend?.();
          const fillQty = sliceCallIdx === 1
            // 第 0 片故意少成交 0.03（$3 < $5 minNotional），但 >= minQty=0.01
            ? (Number(req.quantity) - 0.03).toFixed(2)
            : Number(req.quantity).toFixed(2);
          bnState.shortQty = (Number(bnState.shortQty) + Number(fillQty)).toFixed(2);
          bn.placed.push(req);
          return {
            clientOrderId: req.clientOrderId, remoteId: `rm-dust-${sliceCallIdx}`, symbol: req.symbol, side: req.side,
            quantity: req.quantity, filledQuantity: fillQty, averagePrice: '100.00',
            status: sliceCallIdx === 1 ? 'canceled' : 'filled', terminal: true, updatedAt: now,
          };
        },
      };
      const hedgerDust = new ApyxStrcHedger({
        store,
        binance: dustSliceConn,
        binanceBinding: BINANCE_BINDING,
        fetchDepth: async () => ({
          bids: [['100.00', '20'], ['99.95', '20'], ['99.90', '20'], ['99.85', '20'], ['99.80', '20']],
          asks: [['100.10', '20'], ['100.15', '20'], ['100.20', '20'], ['100.25', '20'], ['100.30', '20']],
        }),
        now: () => now,
        sleep: async () => {},
        log: () => {},
      });
      const dustPos = heldApxPosition('pos-62-dust', now);
      const bigUsdc = 25_000n * 10n ** 6n;
      const bigApx = 27_000n * 10n ** 18n;
      store.insertPosition({
        ...dustPos, status: 'hedging', entryUsdcRaw: bigUsdc.toString(), apxQtyRaw: bigApx.toString(),
        targetStrcQty: '213.84', hedgedStrcQty: '0',
      });
      const buyDust = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, bigUsdc, bigApx);
      fillCowReport(buyDust);
      store.insertCowOrder({
        orderUid: buyDust.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: dustPos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: buyDust.sellToken, buyToken: buyDust.buyToken,
        sellAmountRaw: buyDust.sellAmount, buyAmountRaw: buyDust.buyAmount, executedSellRaw: buyDust.sellAmount,
        executedBuyRaw: buyDust.buyAmount, accountedApxRaw: buyDust.buyAmount, limitPriceUsd: 0.92, anchorCrAtCreate: 0.99,
        discountPct: 8, validTo: buyDust.validTo, status: 'filled', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      store.confirmCowArchive(store.getCowOrder(buyDust.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);

      const dustRes = await hedgerDust.hedgePosition(dustPos.id, { ...DEFAULT_APYX_EXEC_CONFIG, hedgeMarketFallback: false }, new AbortController().signal);
      assert.equal(dustRes.ok, true, '#62 P1：非尾片留 0.03（<$5 minNotional）尾差须无缝滚入后续切片 100% 成交');
      assert.equal(dustRes.filledQty, '213.84', '#62 P1：尾差滚入后续切片后总成交量须精确达到 213.84');
      assert.equal(bn.placed.length, 4, '#62 P1：不应浪费额外重试，应恰好 4 片全成');
      assert.ok(bn.placed.every(o => o.type === 'limit' && o.timeInForce === 'ioc'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // (b) #62 P2 #1 & #2：provisionalState !== null 买单绝不被 syncBuyLadder Step 1 / cancelAllActiveBuyOrders 误撤；兄弟块重组刷新块高哈希并保留对冲
    const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r3-62-eng-'));
    let latestHeight = 25_000_002;
    const finalizedHeight = 24_999_990;
    const hashByHeight = new Map<number, string>([[25_000_000, fakeBlockHash(25_000_000)]]);
    const trades2: ReturnType<typeof tradeLog>[] = [];
    const filled2 = new Map<string, bigint>();
    const cow2 = makeFakeCow();
    const bnState2 = { now: () => now, bid: '100', ask: '100.10', shortQty: '0' };
    const bn2 = makeFakeBinance(bnState2);
    let cappedCr2 = 0.99;
    const rpc2: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
          return { number: toQuantity(h), timestamp: toQuantity(Math.floor(now / 1000)), baseFeePerGas: '0x3b9aca00', hash: hashByHeight.get(h) ?? fakeBlockHash(h), parentHash: fakeBlockHash(Math.max(0, h - 1)) };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades2, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          const blockRef = params[1] as { blockHash?: string } | string;
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
            if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
            for (const [uid, amt] of filled2) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
        }
        return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    };
    const eng2 = new ApyxExecEngine({
      dataDir: dir2,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: cappedCr2, cappedCrRoundId: cappedCr2 === 0.99 ? '100' : '101', strcMark: 100, strcOracleUsd: 100 }),
      binance: bn2.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow2.client,
      createRpcClient: () => rpc2,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng2.setupWallet({ privateKey: TEST_PK });
      await eng2.start({
        requestId: 'r3-62-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng2.tick();
      const t0 = eng2.stateView().activeOrders.find(o => o.tierIndex === 0)!;
      const r0 = cow2.orders.get(t0.orderUid)!;
      fillCowReport(r0);
      filled2.set(t0.orderUid, BigInt(t0.sellAmountRaw));
      trades2.push(tradeLog(r0, toQuantity(25_000_000), fakeBlockHash(25_000_000)));
      now += 5_000;
      await eng2.tick();
      assert.equal(eng2.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged');
      assert.equal(bn2.placed.length, 1);

      // 兄弟块重组：原块 25_000_000 被替换（fakeBlockHash(25_000_000)=0xaa..aa -> 0xcc..cc）但交易重入 25_000_002（2 确认），latest filledAmount 仍等于 sellAmount -> updateProvisionalOrderBlock 刷新新块高/哈希且保留对冲
      hashByHeight.set(25_000_000, '0x' + 'cc'.repeat(32));
      const newBlockNum = 25_000_002;
      const newBlockHash = '0x' + 'bb'.repeat(32);
      hashByHeight.set(newBlockNum, newBlockHash);
      latestHeight = newBlockNum + 2;
      trades2.length = 0;
      trades2.push(tradeLog(r0, toQuantity(newBlockNum), newBlockHash));
      now += 5_000;
      await eng2.tick();
      assert.equal(eng2.store.getCowOrder(t0.orderUid)?.provisionalBlockNumber, newBlockNum, '#62 P2-2：兄弟块重组后必须刷新 provisionalBlockNumber');
      assert.equal(eng2.store.getCowOrder(t0.orderUid)?.provisionalBlockHash, newBlockHash, '#62 P2-2：兄弟块重组后必须刷新 provisionalBlockHash');
      assert.equal(bn2.placed.length, 1, '#62 P2-2：兄弟块重组重入规范链不得误平有效 STRC 对冲');

      // 触发风控急跌全撤（cancelAllActiveBuyOrders）与 syncBuyLadder Step 1：已 2 确认预对冲的 t0 绝不可进入撤单批次，而其余 2 档活跃买单必须被撤！
      const cancelsBefore = cow2.canceledBatches.length;
      cappedCr2 = 0.15; // 跌破新默认 minCappedCr=0.20 -> triggerHalt -> cancelAllActiveBuyOrders
      now += 5_000;
      await eng2.tick();
      assert.equal(eng2.stateView().status, 'halted', '#68：跌破 minCappedCr 必须触发 halted');
      const canceledUids = cow2.canceledBatches.slice(cancelsBefore).flat();
      assert.ok(canceledUids.length >= 2, `#68：风控全撤必须撤销其余 2 档未成交买单（防止空批次弱断言），实际 ${canceledUids.length}`);
      assert.equal(canceledUids.includes(t0.orderUid), false, '#62 P2-1：cancelAllActiveBuyOrders 绝不可把 provisional_hedged 买单送入撤单批次');
      assert.equal(eng2.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged');
    } finally {
      await eng2.drain();
      rmSync(dir2, { recursive: true, force: true });
    }
  }
});

test('变基复核回归 [#85 P1-1]：跨 CR 轮次（paused / 首拍）绝不泄漏上一轮 lastCrStrcPrice 绕过错位 fail-closed 或覆盖新轮 K 线', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-1-cross-round-'));
  let now = 1_800_000_000_000;
  const bnState = { now: () => now, bid: '99.95', ask: '100.05', shortQty: '0', longQty: '0' };
  const bn = makeFakeBinance(bnState);
  const cow = makeFakeCow();
  const rpc = makeFakeRpc({
    usdcBal: 10_000n * 10n ** 6n,
    usdcAllow: 10_000n * 10n ** 6n,
    apxBal: 0n,
    apxAllow: 0n,
    blockTime: () => Math.floor(now / 1000),
  });
  let snap = makeSnapshot({ now, cappedCr: 0.98, cappedCrRoundId: '100', strcMark: 100, strcOracleUsd: 100 });
  const eng = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng.setupWallet({ privateKey: TEST_PK });
    await eng.start({
      requestId: 'p1-1-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    // 轮次 100：对齐并持久化 last_cr_round_id='100', last_cr_strc_price='100'
    await eng.tick();
    assert.equal(eng.store.getMeta('last_cr_round_id'), '100');
    assert.equal(eng.store.getMeta('last_cr_strc_price'), '100');

    // 暂停引擎（paused 态不再走 step 7 checkRiskAndMaybeHalt，但 stateView/退出评估仍调 computeAnchorForSnapshot）
    await eng.pause({ requestId: 'p1-1-pause', expectedSessionId: eng.stateView().sessionId! }, 's1');
    assert.equal(eng.stateView().status, 'paused');

    // CR 切换至新轮次 101，且 STRC 预言机比 CR 晚更新 20 分钟、缺失 K 线基准 -> 绝不可泄漏轮次 100 的 $100 绕过 fail-closed
    // 选 $95（若泄漏旧基线 $100 则 0.96*(1-0.8*5%)=0.9216 >= 0.85 会误放行 ok:true），并在 paused 态 tick 刷新盘口不走 step 7
    now += 60_000;
    bnState.bid = '94.95';
    bnState.ask = '95.05';
    const base101 = makeSnapshot({ now, cappedCr: 0.96, cappedCrRoundId: '101', strcMark: 95, strcOracleUsd: 95 });
    snap = {
      ...base101,
      protocol: {
        ...base101.protocol,
        cappedCrUpdatedAt: now - 25 * 60_000,
        strcOracleUpdatedAt: now - 5 * 60_000,
        strcRefUsd: null,
        strcRefAt: null,
        strcRefSource: null,
      },
    };
    await eng.tick();
    const skewedView = eng.stateView();
    assert.equal(skewedView.anchor.strcSource, 'binance_connector', 'P1-1：必须持有新鲜 Binance 盘口，避免因 stale 假阳性通过');
    assert.equal(skewedView.anchor.ok, false, 'P1-1：跨轮次缺 K 线且预言机错位时必须 fail-closed，严禁复用上一轮 lastCrStrcPrice');
    assert.match(skewedView.anchor.reason ?? '', /缺少 CR 时刻基价/);

    // 新轮次 101 具备精确对齐的 binance_kline=$90（低于旧轮 $100），现价 $90 -> 锚应为 0.96（不被旧轮 $100 重复扣减）
    bnState.bid = '89.95';
    bnState.ask = '90.05';
    snap = {
      ...base101,
      protocol: {
        ...base101.protocol,
        cappedCrUpdatedAt: now - 25 * 60_000,
        strcOracleUpdatedAt: now - 5 * 60_000,
        strcRefUsd: 90,
        strcRefAt: now - 25 * 60_000,
        strcRefSource: 'binance_kline',
      },
    };
    await eng.tick();
    const klineView = eng.stateView();
    assert.equal(klineView.anchor.strcSource, 'binance_connector', 'P1-1：必须持有新鲜 Binance 盘口参与 delta 折算');
    assert.equal(klineView.anchor.ok, true);
    assert.equal(klineView.anchor.liveEstimatedCr, 0.96, 'P1-1：新轮次 liveEstimatedCr 必须按精确 binance_kline=$90 算得 0.96');
    assert.equal(klineView.anchor.anchorCr, 0.96, 'P1-1：新轮次 binance_kline 基准不得被旧轮更高的 lastCrStrcPrice 覆盖');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('变基复核回归 [#85 P1-2]：盘前/夜盘 strcTs < crTs - 5m 不得将旧收盘 strcOracleUsd 写入基线；仅 5m 内新鲜 Binance 连接器盘口可回落', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-2-premarket-'));
  let now = 1_800_000_000_000;
  const bnState = { now: () => now, bid: '91.61', ask: '91.71', shortQty: '0', longQty: '0' };
  const bn = makeFakeBinance(bnState);
  const cow = makeFakeCow();
  const rpc = makeFakeRpc({
    usdcBal: 10_000n * 10n ** 6n,
    usdcAllow: 10_000n * 10n ** 6n,
    apxBal: 0n,
    apxAllow: 0n,
    blockTime: () => Math.floor(now / 1000),
  });
  // 2026-12-07 实况：CR 在 90 分钟前盘前更新（round=805），Chainlink STRC 仍停在 58 小时前的上周五收盘 $87.10，缺 binance_kline
  const makePreMarketSnap = (over: {
    roundId: string;
    crAgeMs: number;
    strcOracleAgeMs: number;
    strcRefUsd?: number | null;
    strcRefSource?: 'binance_kline' | 'hyperliquid_kline' | 'chainlink' | null;
  }) => {
    const base = makeSnapshot({ now, cappedCr: 0.9277, cappedCrRoundId: over.roundId, strcMark: 91.66, strcOracleUsd: 87.10 });
    return {
      ...base,
      protocol: {
        ...base.protocol,
        cappedCrUpdatedAt: now - over.crAgeMs,
        strcOracleUpdatedAt: now - over.strcOracleAgeMs,
        strcRefUsd: over.strcRefUsd ?? null,
        strcRefAt: over.strcRefUsd ? now - over.crAgeMs : null,
        strcRefSource: over.strcRefSource ?? null,
      },
    };
  };
  let snap = makePreMarketSnap({ roundId: '805', crAgeMs: 90 * 60_000, strcOracleAgeMs: 58 * 3_600_000 });
  const eng = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng.setupWallet({ privateKey: TEST_PK });
    await eng.start({
      requestId: 'p1-2-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng.tick();
    assert.equal(eng.store.getMeta('last_cr_round_id'), '805');
    assert.equal(eng.store.getMeta('last_cr_strc_price'), null, 'P1-2：盘前 strcTs < crTs - 5m 且 CR 已过 5m 时绝不可写入周五收盘价 $87.10');

    // 美股开盘后 Chainlink STRC 晚于 CR 更新 20m 且仍缺 K 线 -> 刷盘口并 tick 必须严格 fail-closed，不可因旧收盘价绕过且零新挂单
    now += 60_000;
    const postsBefore = cow.postCalls;
    snap = makePreMarketSnap({ roundId: '805', crAgeMs: 91 * 60_000, strcOracleAgeMs: 71 * 60_000 });
    await eng.tick();
    const openView = eng.stateView();
    assert.equal(openView.anchor.strcSource, 'binance_connector', 'P1-2：必须持有新鲜 Binance 盘口，避免因 stale 假阳性通过');
    assert.equal(openView.anchor.ok, false, 'P1-2：开盘后预言机错位且无基线必须 fail-closed');
    assert.match(openView.anchor.reason ?? '', /缺少 CR 时刻基价/);
    assert.equal(cow.postCalls, postsBefore, 'P1-2：开盘错位 fail-closed 期间严禁挂出新买单');

    // 新轮次 806 刚在 30 秒前更新（crIsRecent=true）且实盘 Binance 连接器盘口新鲜（$91.66）-> 写入 $91.66 而非周五收盘 $87.10
    now += 60_000;
    snap = makePreMarketSnap({ roundId: '806', crAgeMs: 30_000, strcOracleAgeMs: 58 * 3_600_000 });
    await eng.tick();
    assert.equal(eng.store.getMeta('last_cr_round_id'), '806');
    assert.equal(eng.store.getMeta('last_cr_strc_price'), '91.66', 'P1-2：CR 更新 5m 内且 Binance 盘口新鲜时应写入实时盘口 $91.66 而非旧收盘价');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // observe 模式无 Binance 连接器（strcLive.source === 'monitor'）：即使 CR 在 30 秒前更新，也不得把监控公开价写入 last_cr_strc_price
  const dirObs = mkdtempSync(join(tmpdir(), 'apyx-p1-2-observe-'));
  const obsSnap = makePreMarketSnap({ roundId: '807', crAgeMs: 30_000, strcOracleAgeMs: 58 * 3_600_000 });
  const engObs = new ApyxExecEngine({
    dataDir: dirObs,
    getMonitorSnapshot: () => obsSnap,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engObs.start({ requestId: 'p1-2-obs', mode: 'observe', expectedRevision: 1 }, 's-obs');
    await engObs.tick();
    assert.equal(engObs.store.getMeta('last_cr_round_id'), '807');
    assert.equal(engObs.store.getMeta('last_cr_strc_price'), null, 'P1-2：非 binance_connector 报价不得写入 last_cr_strc_price');
  } finally {
    await engObs.drain();
    rmSync(dirObs, { recursive: true, force: true });
  }
});

test('v0.206.0 复审修复 [P1 #2]：Vault Operator 单在途终局门禁——已获链尖回执且 nonce 前进时放行应急撤单与 emergencyPause；合法阻塞必记日志并告警', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let forceStaleLatestNonce: number | null = null;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0', longQty: '0' };
  const bn = makeFakeBinance(bnState);
  const cow = makeFakeCow();
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    deferReceipts: true,
  });
  // 锁定 finalized 高度停留在初始块，确保已落链尖的交易仍留在 listPendingVaultTxs 等待 finalized
  world.holdFinality(true);
  const finalHeader = await world.rpc.request('eth_getBlockByNumber', ['finalized', false]) as { hash: string };
  const heldFinalHash = finalHeader.hash.toLowerCase();

  const wrappedRpc: RpcClient = {
    async request(method, params, timeoutMs) {
      if (method === 'eth_getTransactionCount') {
        const tag = params[1];
        // 对 finalized 区块对象精确返回 0，验证 checkWalletNonceBeforeSigning 真实经 excludeVaultTxHashes 放行
        if (typeof tag === 'object' && tag !== null && (tag as { blockHash?: string }).blockHash?.toLowerCase() === heldFinalHash) {
          return '0x0';
        }
        if (tag === 'finalized') return '0x0';
        if ((tag === 'latest' || tag === undefined) && forceStaleLatestNonce !== null) {
          return toQuantity(forceStaleLatestNonce);
        }
      }
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await this.request(c.method, c.params) });
        } catch (err) {
          out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) });
        }
      }
      return out;
    },
  };

  const alerts: { category: string; text: string }[] = [];
  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-2-vault-gate-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => wrappedRpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (category, text) => alerts.push({ category, text }),
    log: line => logs.push(line),
  });
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'p1-2-start', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const activeBuys = engine.stateView().activeOrders.filter(o => o.side === 'buy_apx');
    assert.equal(activeBuys.length, 3);
    const tier0 = activeBuys.find(o => o.tierIndex === 0)!;

    // 1) 手动发出第 1 笔链上作废（仅覆盖 tier0），此时 deferReceipts=true 尚未出块（无链尖回执）
    await engine.vaultInvalidateOrders({
      requestId: 'p1-2-inv-0',
      confirmWallet: world.vaultAddress,
      mode: 'orders',
      orderUids: [tier0.orderUid],
    }, 's1');
    const firstPending = engine.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(firstPending.length, 1);
    const tx0 = firstPending[0]!;

    // 1a) 若在途交易处于 prepared 状态或存在 apyx_deploy_nonces 占用时，手动 emergencyPause 仍须 409 合法阻塞并记日志 + 发 apyx-fault 告警（绝不静默）
    engine.store.importDeployNonce({
      sender: OP_ADDR,
      nonce: tx0.nonce,
      txHash: '0x' + 'ee'.repeat(32),
      intentHash: '0x' + 'ff'.repeat(32),
      at: now,
    });
    const logsBeforeBlock = logs.length;
    const alertsBeforeBlock = alerts.length;
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'p1-2-ep-blocked', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    assert.ok(logs.slice(logsBeforeBlock).some(l => l.includes('尚未获得链尖回执')), '合法阻塞必须写清日志');
    assert.ok(alerts.slice(alertsBeforeBlock).some(a => a.category === 'apyx-fault' && a.text.includes('应急撤单/急停受阻')), '合法阻塞必须发 apyx-fault 告警');
    // 清除人为注入的 deploy nonce 占用后测试 P1-6 同 nonce 高 Gas RBF 升级
    engine.store.rejectDeployNonce(OP_ADDR, tx0.nonce, '0x' + 'ee'.repeat(32));

    // 1b) P1-6：在途普通撤单为 sent 且尚无回执无法发 nonce+1 时，紧急全撤支持同 nonce 高 Gas RBF（>=1.25x），原 tx_hash 行保留 sent 继续双轨核对
    now += 1_000;
    const callsBeforeRbf = world.broadcastVaultCalls.length;
    await engine.emergencyCancel({ requestId: 'p1-2-ec-rbf' }, 's1');
    assert.equal(world.broadcastVaultCalls.length, callsBeforeRbf + 1, 'P1-6：在途普通撤单无回执时，紧急撤单应发同 nonce 高 Gas RBF');
    const pendingAfterRbf = engine.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(pendingAfterRbf.length, 2, '原 tx_hash 行保留 sent，RBF 新行同步落盘双轨对账');
    assert.deepEqual(pendingAfterRbf.map(t => t.nonce), [0, 0]);
    const tx0Rbf = pendingAfterRbf.find(t => t.txHash !== tx0.txHash)!;
    const expectedMinFee = (BigInt(tx0.maxFeePerGas) * 125n + 99n) / 100n;
    const expectedMinTip = (BigInt(tx0.maxPriorityFeePerGas) * 125n + 99n) / 100n;
    assert.ok(BigInt(tx0Rbf.maxFeePerGas) >= expectedMinFee, 'RBF maxFeePerGas 须 >= ceil(prev * 1.25)');
    assert.ok(BigInt(tx0Rbf.maxPriorityFeePerGas) >= expectedMinTip, 'RBF maxPriorityFeePerGas 须 >= ceil(prev * 1.25)');

    // 2) 将上述 nonce=0 的原单+RBF 双轨交易挖出并清理，随后单发 1 笔新撤单仅挖 1 块（严格 1 确认），核验 < 2 确认绝不绕过发 nonce+1
    await world.minePending();
    world.setDeferReceipts(false);
    world.holdFinality(false);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    // 真实内存池语义下 tx0Rbf([tier1,tier2]) 替换 tx0([tier0])，首拍收敛后对未覆盖的 tier0 自动补发撤单，次拍全部收敛
    await engine.tick();
    assert.equal(engine.store.listPendingVaultTxs(world.vaultAddress).length, 0, '双轨收敛后应无遗留 pending');

    // 重新锁定 finalized，单发 1 笔新的普通撤单并仅挖 1 块 -> 严格 1 确认
    world.holdFinality(true);
    world.setDeferReceipts(true);
    const tier1 = activeBuys.find(o => o.tierIndex === 1)!;
    await engine.vaultInvalidateOrders({
      requestId: 'p1-2-inv-1-single',
      confirmWallet: world.vaultAddress,
      mode: 'orders',
      orderUids: [tier1.orderUid],
    }, 's1');
    await world.minePending();
    world.setDeferReceipts(false);
    const singlePending = engine.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(singlePending.length, 1, 'finalized 未追上前单笔交易仍在 pending 列表');
    const singleNonce = singlePending[0]!.nonce;

    // 2a) 仅 1 确认时不可绕过发 nonce+1：注入同 nonce deploy_nonce 阻断 RBF，确认 inspectPendingVaultTxsForEmergencyBypass 因 < 2 确认明确拒绝
    engine.store.importDeployNonce({
      sender: OP_ADDR,
      nonce: singleNonce,
      txHash: '0x' + 'ed'.repeat(32),
      intentHash: '0x' + 'fe'.repeat(32),
      at: now,
    });
    const alertsBefore1Conf = alerts.length;
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'p1-2-ep-1conf-block', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    assert.ok(alerts.slice(alertsBefore1Conf).some(a => a.category === 'apyx-fault' && a.text.includes('仅 1 确认')), 'P1-6：1 确认不可绕过发 nonce+1 须写清确认数不足');
    engine.store.rejectDeployNonce(OP_ADDR, singleNonce, '0x' + 'ed'.repeat(32));

    // 2b) 推进 1 个新块达到 >= 2 链尖确认，且检查 latestNonce 滞后（forceStaleLatestNonce=singleNonce）仍阻断发 nonce+1
    world.advanceBlock();
    forceStaleLatestNonce = singleNonce;
    engine.store.importDeployNonce({
      sender: OP_ADDR,
      nonce: singleNonce,
      txHash: '0x' + 'ec'.repeat(32),
      intentHash: '0x' + 'fd'.repeat(32),
      at: now,
    });
    const alertsBeforeNonceBlock = alerts.length;
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'p1-2-ep-stale-nonce', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    assert.ok(alerts.slice(alertsBeforeNonceBlock).some(a => a.category === 'apyx-fault' && a.text.includes('尚未越过')));
    engine.store.rejectDeployNonce(OP_ADDR, singleNonce, '0x' + 'ec'.repeat(32));
    forceStaleLatestNonce = null;

    // 2c) 正常 >= 2 链尖确认 + latestNonce 已前进 -> 手动 vaultEmergencyPause 放行并发出 singleNonce + 1！
    now += 1_000;
    const pausedView = await engine.vaultEmergencyPause({ requestId: 'p1-2-ep-pass', confirmWallet: world.vaultAddress }, 's1');
    assert.equal(pausedView.status, 'halted');
    const pendingAfterPause = engine.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(pendingAfterPause.length, 2, '原单继续等待 finalized，emergency_pause 以 nonce+1 发出并同步落盘跟踪');
    assert.deepEqual(pendingAfterPause.map(t => t.nonce), [singleNonce, singleNonce + 1]);
    assert.equal(pendingAfterPause[1]!.kind, 'emergency_pause');

    // 3) 解除 finalized 锁定 -> 在途交易顺利收敛
    world.holdFinality(false);
    now += 5_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.listPendingVaultTxs(world.vaultAddress).length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 复审修复 [P1 #3]：过期 CoW 查单失败有界重试、预对冲单凭落盘数量晋升终局且 forceCloseShortOnly 不卡 409', async () => {
  const coder = AbiCoder.defaultAbiCoder();
  let now = 1_800_000_000_000;
  let latestHeight = 25_000_002;
  let finalizedHeight = 24_999_990;
  const tradeBlockNum = 25_000_000;
  const canonicalTradeHash = fakeBlockHash(tradeBlockNum);
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0', longQty: '0' };
  const bn = makeFakeBinance(bnState);
  const trades: ReturnType<typeof tradeLog>[] = [];
  const filledMap = new Map<string, bigint>();
  let finalizedReady = false;
  const failLookupUids = new Set<string>();

  const origGetOrder = cow.client.getOrder;
  cow.client.getOrder = async (uid, signal) => {
    if (failLookupUids.has(uid.toLowerCase())) {
      throw new CowApiError('uncertain', 'CoW OrderBook 503 temporary unavailable', { httpStatus: 503 });
    }
    return origGetOrder(uid, signal);
  };

  const rpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
        return {
          number: toQuantity(h),
          timestamp: toQuantity(Math.floor(now / 1000) - Math.max(0, latestHeight - h) * 12),
          baseFeePerGas: '0x3b9aca00',
          hash: fakeBlockHash(h),
          parentHash: fakeBlockHash(Math.max(0, h - 1)),
        };
      }
      if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
      if (method === 'eth_call') {
        const callObj = params[0] as { to: string; data: string };
        const blockRef = params[1] as { blockHash?: string } | string;
        if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
          const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
          if (!finalizedReady && refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
          for (const [uid, amt] of filledMap) {
            if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
          }
          return coder.encode(['uint256'], [0n]);
        }
        return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
      }
      return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
      return out;
    },
  };

  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-3-expired-lookup-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({
      requestId: 'p1-3-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    const buyT0 = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const buyT1 = engine.stateView().activeOrders.find(o => o.tierIndex === 1)!;
    const buyT2 = engine.stateView().activeOrders.find(o => o.tierIndex === 2)!;

    // 1) T0 先进入 2 确认快轨预对冲（落盘 provisionalSellRaw/provisionalBuyRaw 并开出 STRC 空单）
    const remoteT0 = cow.orders.get(buyT0.orderUid)!;
    fillCowReport(remoteT0);
    filledMap.set(buyT0.orderUid, BigInt(buyT0.sellAmountRaw));
    trades.push(tradeLog(remoteT0, toQuantity(tradeBlockNum), canonicalTradeHash));
    now += 5_000;
    await engine.tick();
    assert.equal(engine.store.getCowOrder(buyT0.orderUid)?.provisionalState, 'provisional_hedged');
    const provPos = engine.store.listActivePositions('live')[0]!;
    assert.equal(provPos.status, 'provisional_hedged');
    assert.equal(bn.placed.length, 1);

    // 2) T1（非预对冲）在链上已成交但 CoW API 暂时 503；同时 T0 过期超 60s 且 CoW API 503，但主网 finalized 已包含 T0 成交！
    const remoteT1 = cow.orders.get(buyT1.orderUid)!;
    fillCowReport(remoteT1);
    filledMap.set(buyT1.orderUid, BigInt(buyT1.sellAmountRaw));
    trades.push(tradeLog(remoteT1, toQuantity(tradeBlockNum), canonicalTradeHash));

    const remoteT2 = cow.orders.get(buyT2.orderUid)!;
    filledMap.set(buyT2.orderUid, BigInt(buyT2.sellAmountRaw)); // T2 也有链上成交用于测 3 次耗尽显式升级

    failLookupUids.add(buyT0.orderUid);
    failLookupUids.add(buyT1.orderUid);
    failLookupUids.add(buyT2.orderUid);
    now = (buyT0.validTo + 200) * 1000;
    latestHeight = 25_000_040;
    finalizedHeight = 25_000_030;
    finalizedReady = true;

    // 第 1 次查单失败：
    // - T0（已预对冲）直接凭落盘 provisionalSellRaw/provisionalBuyRaw + finalized Trade 晋升为 filled/finalized，不熔断、不重复开空！
    // - T1 & T2（非预对冲）保持待核对态（1/3），绝不因单次查单失败直接转 attention + 熔断！
    await engine.tick();
    const t0Final = engine.store.getCowOrder(buyT0.orderUid)!;
    assert.equal(t0Final.status, 'filled', '预对冲单过期遇 CoW 503 必须凭落盘数量与 finalized 证据晋升为 filled');
    assert.equal(t0Final.provisionalState, 'finalized', '预对冲标记必须置为 finalized');
    assert.equal(engine.store.getPosition(provPos.id)?.status, 'hedged');
    assert.equal(bn.placed.length, 1, '晋升不得重复开空');
    assert.equal(engine.store.positionFillState(engine.store.getPosition(provPos.id)!), 'verified');

    assert.notEqual(engine.store.getCowOrder(buyT1.orderUid)?.status, 'attention', '单次 CoW API 失败不得直接转 attention');
    assert.notEqual(engine.stateView().status, 'halted', '单次 CoW API 失败不得误触发熔断停机');

    // T0 的 forceCloseShortOnly 必须顺利平空（绝不永久返回 409 position_fill_pending！）
    bnState.shortQty = engine.store.getPosition(provPos.id)!.hedgedStrcQty;
    await engine.unwindPosition({ requestId: 'p1-3-force-close', positionId: provPos.id, forceCloseShortOnly: true }, 's1');
    assert.equal(engine.store.getPosition(provPos.id)?.status, 'closed', '晋升后 forceCloseShortOnly 必须正常结清不卡 409');

    // 第 2 次查单失败：T1/T2 仍保持待核对（2/3），不误熔断
    now += 5_000;
    await engine.tick();
    assert.notEqual(engine.store.getCowOrder(buyT1.orderUid)?.status, 'attention', '第 2 次失败仍应在有界重试内保持待核对');
    assert.notEqual(engine.store.getCowOrder(buyT2.orderUid)?.status, 'attention');

    // 第 3 次：T1 恢复可查（返回 fulfilled -> 正常认领，无熔断），T2 第 3 次耗尽 -> 显式升级 attention + 熔断
    failLookupUids.delete(buyT1.orderUid);
    now += 5_000;
    await engine.tick();
    assert.equal(engine.store.getCowOrder(buyT1.orderUid)?.status, 'filled', '有界重试内 API 恢复后应正常完成结算');
    assert.equal(engine.store.getCowOrder(buyT2.orderUid)?.status, 'attention', '连续 3 次有界重试耗尽后应显式升级 attention');
    assert.equal(engine.stateView().status, 'halted');

    // 3) exec-store.ts:1170 回归：若预对冲买单走 recordCowFillAttention，必须清除 provisional_state 不再永久卡死 positionFillState='pending'
    const stuckOrder = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 120, 500_000_000n, 550n * 10n ** 18n);
    engine.store.insertCowOrder({
      orderUid: stuckOrder.uid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: stuckOrder.sellToken, buyToken: stuckOrder.buyToken,
      sellAmountRaw: stuckOrder.sellAmount, buyAmountRaw: stuckOrder.buyAmount, executedSellRaw: '0',
      executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.909, anchorCrAtCreate: 0.99,
      discountPct: 8, validTo: stuckOrder.validTo, status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
    });
    const claimed = engine.store.claimProvisionalBuyFill({
      orderUid: stuckOrder.uid, positionId: 'pos-stuck-reset', hedgeRatio: 0.8,
      executedSellRaw: stuckOrder.sellAmount, executedBuyRaw: stuckOrder.buyAmount,
      blockNumber: tradeBlockNum, blockHash: canonicalTradeHash, updatedAt: now,
    })!;
    engine.store.markProvisionalHedged(stuckOrder.uid, claimed.position.id, now);
    assert.equal(engine.store.positionFillState(claimed.position), 'pending');
    engine.store.recordCowFillAttention({
      orderUid: stuckOrder.uid, previousStatus: 'open', positionId: 'unused', hedgeRatio: 0.8, reason: '人工核对', now: now + 1000,
    });
    assert.equal(engine.store.getCowOrder(stuckOrder.uid)?.provisionalState, null, '转 attention 时必须清除预对冲标记');
    assert.notEqual(engine.store.positionFillState(engine.store.getPosition(claimed.position.id)!), 'pending', '转 attention 后绝不可永久停在 position_fill_pending');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 复审修复 [P1 #6]：供应量基线过期刷新防停机死锁、25% 阈值对齐与 resetSupplyBaseline / resetVaultRatePeak', async () => {
  // 1) 阈值对齐 25%（APYX_MAX_SUPPLY_SPIKE_PCT 与 flash-loop-engine 一致）
  assert.equal(APYX_MAX_SUPPLY_SPIKE_PCT, 25.0);
  const spike26 = evaluateProtocolFundamentals({
    apyVaultRate: 1.45, peakApyVaultRate: 1.45, apxTotalSupply: 88_200_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.99,
  });
  assert.ok(spike26.haltReason && spike26.haltReason.includes('25%'), '+26% 增发必须按 25% 阈值触发熔断');
  const growth20 = evaluateProtocolFundamentals({
    apyVaultRate: 1.45, peakApyVaultRate: 1.45, apxTotalSupply: 84_000_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.99,
  });
  assert.equal(growth20.haltReason, null, '+20% 正常增长不应误熔断');

  // 未开启 apyUSD：汇率回撤与 apyToVault 不拦截（回撤幅度照常算出），增发停机始终生效
  const drawdownOff = evaluateProtocolFundamentals({
    apyVaultRate: 1.40, peakApyVaultRate: 1.48, apxTotalSupply: 70_000_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.6,
    apyUsdGuards: false,
  });
  assert.equal(drawdownOff.haltReason, null, '未开启 apyUSD 时汇率回撤不得停机');
  assert.equal(drawdownOff.blockReason, null, '未开启 apyUSD 时 apyToVault 深度折价不得冻买');
  assert.ok((drawdownOff.vaultRateDrawdownBps ?? 0) > 500, '回撤幅度仍照常返回');
  const spikeOff = evaluateProtocolFundamentals({
    apyVaultRate: 1.40, peakApyVaultRate: 1.48, apxTotalSupply: 90_000_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.6,
    apyUsdGuards: false,
  });
  assert.match(spikeOff.haltReason ?? '', /异常增发/, '未开启 apyUSD 时增发停机仍须生效');
  for (const guards of [true, undefined]) {
    const on = evaluateProtocolFundamentals({
      apyVaultRate: 1.40, peakApyVaultRate: 1.48, apxTotalSupply: 70_000_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.99,
      ...(guards === undefined ? {} : { apyUsdGuards: guards }),
    });
    assert.match(on.haltReason ?? '', /回撤/, `apyUsdGuards=${guards} 时汇率回撤照旧停机`);
    const freeze = evaluateProtocolFundamentals({
      apyVaultRate: 1.45, peakApyVaultRate: 1.45, apxTotalSupply: 70_000_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.6,
      ...(guards === undefined ? {} : { apyUsdGuards: guards }),
    });
    assert.equal(freeze.haltReason, null);
    assert.match(freeze.blockReason ?? '', /深度折价/, `apyUsdGuards=${guards} 时 apyToVault 照旧冻买`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-6-supply-base-'));
  let now = 1_800_000_000_000;
  let curSupply = 90_000_000; // 相对旧基线 70M 增长 +28.57% (>= 25%)
  let curVaultRate = 1.45;
  let snapBase: number | null = null;
  let snapBaseAt: number | null = null;
  const makeSnap = () => {
    const base = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    return {
      ...base,
      protocol: {
        ...base.protocol,
        apxTotalSupply: curSupply,
        apyVaultRate: curVaultRate,
        ...(snapBase !== null ? { apxSupplyBaseline: snapBase, apxSupplyBaselineAt: snapBaseAt } : {}),
      },
    };
  };
  const cow = makeFakeCow();
  const openEng = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: makeSnap,
    cowClient: cow.client,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  // 2) 长停机 >24h 自然增长 +28.57%：重启后不得在首拍死锁熔断，须先刷新过期基线再检查
  let eng = openEng();
  try {
    eng.store.setMeta('baseline_apx_supply', '70000000');
    eng.store.setMeta('baseline_apx_supply_at', String(now - 30 * 3_600_000)); // 30h 前过期基线
    eng.close();

    eng = openEng();
    await eng.start({ requestId: 'p1-6-downtime', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', '长停机 >24h 后的过期基线必须先刷新，不得死锁启动');
    assert.equal(eng.store.getMeta('baseline_apx_supply'), '90000000');

    // 3) 若停机期间 feed 一直运行并提供未超期滚动基线（2h 前 70M -> 当前 90M，短窗真增发 +28.57%），仍须精准熔断
    eng.store.setMeta('baseline_apx_supply', '60000000');
    eng.store.setMeta('baseline_apx_supply_at', String(now - 30 * 3_600_000));
    eng.close();
    snapBase = 70_000_000;
    snapBaseAt = now - 2 * 3_600_000;
    eng = openEng();
    await eng.start({ requestId: 'p1-6-real-spike', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'halted', '未超期滚动快照显示 2h 内增发 >=25% 必须触发熔断');
    assert.match(eng.stateView().haltReason ?? '', /异常增发/);

    // 4) 人工确认合法铸币后调用 resetSupplyBaseline()：重置基线至当前 90M（不自动解停），再次手动 start 后可正常运行
    snapBase = null;
    snapBaseAt = null;
    const resetRes = await eng.resetSupplyBaseline();
    assert.equal(resetRes.previousSupply, 70_000_000);
    assert.equal(resetRes.baselineSupply, 90_000_000);
    assert.equal(resetRes.baselineAt, now);
    assert.equal(resetRes.state.status, 'halted', 'resetSupplyBaseline 仅重置基线，不得静默自恢复运行');
    assert.equal(eng.store.getMeta('baseline_apx_supply'), '90000000');

    await eng.start({ requestId: 'p1-6-resume', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');

    // 5) resetVaultRatePeak(overridePeak) 同步清除被脏值污染的 CoW peak_apy_vault_rate
    eng.store.setMeta('peak_apy_vault_rate', '2.5');
    eng.close();
    eng = openEng();
    curVaultRate = 1.45;
    const peakRes = await eng.resetVaultRatePeak(1.45);
    assert.equal(peakRes.previousPeak, 2.5);
    assert.equal(peakRes.peak, 1.45);
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.45');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CoW 观察态 STRC 只统计同所新鲜样本的 1m/5m 跌幅，切回、窗口过期与重启均不混用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-venue-drop-'));
  let now = 1_800_000_000_000;
  let mark = 80, stale = false, offline = false;
  const state = { now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' };
  const bn = makeFakeBinance(state);
  const quote = bn.connector.quote.bind(bn.connector);
  bn.connector.quote = async (...args) => {
    if (offline) throw new Error('Binance disconnected');
    return quote(...args);
  };
  const create = () => new ApyxExecEngine({
    dataDir: dir, binance: bn.connector, binanceBinding: BINANCE_BINDING,
    getMonitorSnapshot: () => {
      const snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: mark, strcOracleUsd: 100 });
      snap.strc.primaryVenue = 'hyperliquid';
      if (stale) snap.sources.strc.at = now - 120_000;
      return snap;
    },
    cowClient: makeFakeCow().client, now: () => now, sleep: async () => {}, log() {},
  });
  let engine = create();
  const sample = async (delta: number, one: number | null, five: number | null) => {
    now += delta;
    await engine.tick();
    const view = engine.stateView();
    assert.deepEqual([view.anchor.strcDrop1mPct, view.anchor.strcDrop5mPct], [one, five]);
    assert.equal(view.status, 'running');
    assert.equal(view.cooldownUntil, null, 'CoW 仅展示急跌指标，旧配置不再触发暂停');
  };
  try {
    await engine.start({ requestId: 'strc-venue-start', mode: 'observe', expectedRevision: 1 }, 'obs');
    await sample(0, null, null);
    offline = true;
    await sample(5_000, null, null);
    mark = 40;
    stale = true;
    await sample(5_000, null, null);
    mark = 72;
    stale = false;
    await sample(5_000, 10, 10);
    offline = false;
    state.bid = '94.9';
    state.ask = '95.1';
    await sample(55_000, null, 5);
    offline = true;
    mark = 50;
    await sample(301_000, null, null);
    await engine.drain();
    engine = create();
    await engine.start({ requestId: 'strc-venue-restart', mode: 'observe', expectedRevision: 1 }, 'obs');
    mark = 30;
    await sample(5_000, null, null);
    assert.equal(bn.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apyUSD 两条基本面门禁仅在开启 apyUSD 时生效、增发停机始终生效，旧 STRC 急跌三键保存并重启后原样保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-apyusd-guards-'));
  let now = 1_800_000_000_000;
  let curVaultRate = 1.45;
  let confirmedPeak = 1.45;
  let curSupply = 70_000_000;
  let apyToVault = 0.99;
  const makeSnap = () => {
    const base = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    return {
      ...base,
      protocol: { ...base.protocol, apyVaultRate: curVaultRate, apyVaultRatePeak: confirmedPeak, apxTotalSupply: curSupply },
      ratios: { ...base.ratios, apyToVault },
    };
  };
  const cow = makeFakeCow();
  const openEng = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: makeSnap,
    cowClient: cow.client,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  const legacyDrops = { strcDrop1mPct: 2.5, strcDrop5mPct: 5, strcCooldownSec: 180 };
  let eng = openEng();
  try {
    await eng.start({ requestId: 'guards-start', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    await eng.saveConfig({ requestId: 'guards-cfg-legacy', expectedRevision: 1, config: { ...DEFAULT_APYX_EXEC_CONFIG, ...legacyDrops } }, 's1');
    assert.equal(eng.stateView().config.apyUsdEnabled, false);

    // 未开启 apyUSD：apyToVault 深度折价不冻买，真实汇率回撤不停机，但峰值与供应量基线照常推进
    apyToVault = 0.6;
    curVaultRate = 1.48;
    confirmedPeak = 1.48;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().blockReason, null, '未开启 apyUSD 时 apyToVault 不得冻买');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.48', '未开启 apyUSD 时峰值仍须推进');
    assert.equal(eng.store.getMeta('baseline_apx_supply'), '70000000');
    curVaultRate = 1.40;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', '未开启 apyUSD 时汇率回撤不得停机');
    assert.equal(eng.stateView().blockReason, null);

    // 开启 apyUSD：按连续维护的峰值当拍判定回撤停机
    await eng.saveConfig({
      requestId: 'guards-cfg-apy-on', expectedRevision: 2,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, ...legacyDrops, apyUsdEnabled: true },
    }, 's1');
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'halted', '开启 apyUSD 后汇率回撤照旧停机');
    assert.match(eng.stateView().haltReason ?? '', /回撤/);

    // 开启 apyUSD 且无回撤：apyToVault 深度折价照旧冻买
    await eng.resetVaultRatePeak(1.40);
    confirmedPeak = 1.40;
    await eng.start({ requestId: 'guards-restart', mode: 'observe', expectedRevision: 3 }, 's1');
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.match(eng.stateView().blockReason ?? '', /深度折价/, '开启 apyUSD 后 apyToVault 照旧冻买');

    // 关闭 apyUSD：增发 +28.57% 仍停机
    await eng.saveConfig({ requestId: 'guards-cfg-apy-off', expectedRevision: 3, config: { ...DEFAULT_APYX_EXEC_CONFIG, ...legacyDrops } }, 's1');
    curSupply = 90_000_000;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'halted', '未开启 apyUSD 时增发停机仍须生效');
    assert.match(eng.stateView().haltReason ?? '', /异常增发/);

    // 重启：旧急跌三键原样加载，冷却字段恒为空
    eng.close();
    eng = openEng();
    const view = eng.stateView();
    assert.equal(view.configRevision, 4);
    assert.equal(view.config.strcDrop1mPct, 2.5);
    assert.equal(view.config.strcDrop5mPct, 5);
    assert.equal(view.config.strcCooldownSec, 180);
    assert.equal(view.cooldownUntil, null);
    assert.equal(view.cooldownReason, null);
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 独立复审修复 [P1 #3]：CoW 净值峰值仅采信 feed 确认的 apyVaultRatePeak（<=100），拦截单拍毛刺并支持 resetVaultRatePeak(overridePeak)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p1-3-vault-peak-'));
  let now = 1_800_000_000_000;
  let curVaultRate = 1.45;
  let confirmedPeak: number | null | undefined = 1.45;
  let rpcOk = true;
  let stale = false;
  const makeSnap = () => {
    const base = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, rpcOk });
    return {
      ...base,
      stale,
      protocol: {
        ...base.protocol,
        apyVaultRate: curVaultRate,
        ...(confirmedPeak !== undefined ? { apyVaultRatePeak: confirmedPeak } : {}),
      },
    };
  };
  const cow = makeFakeCow();
  const openEng = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: makeSnap,
    cowClient: cow.client,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  let eng = openEng();
  try {
    await eng.start({ requestId: 'p1-3-peak-start', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.45');

    // 1) 单拍 RPC 毛刺（curVaultRate=5.0 及 1000），feed 守卫拦截故 apyVaultRatePeak 维持 1.45 -> CoW 绝不可写入 5.0/1000 到 SQLite！
    curVaultRate = 5.0;
    confirmedPeak = 1.45;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.45', '单拍毛刺 5.0 绝不可污染 CoW peak_apy_vault_rate');

    curVaultRate = 1000;
    confirmedPeak = undefined;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.45', '缺 feed 确认峰值时单拍极端毛刺 1000 绝不可污染 SQLite');

    // 若连 apyVaultRatePeak 字段本身超界 (>100)，同样不得采信或落盘
    curVaultRate = 1.45;
    confirmedPeak = 500;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', '超界 (>100) apyVaultRatePeak 不得误触发回撤停机');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.45');

    // 重启后恢复正常读数 1.45 -> 绝不可因历史单拍毛刺永久熔断
    eng.close();
    eng = openEng();
    curVaultRate = 1.45;
    confirmedPeak = 1.45;
    await eng.start({ requestId: 'p1-3-peak-restart', mode: 'observe', expectedRevision: 1 }, 's1');
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');

    // 2) feed 确认正常净值上涨至 1.48 -> CoW 推进持久化峰值；随后真回撤至 1.46 -> 准确触发协议异常熔断
    curVaultRate = 1.48;
    confirmedPeak = 1.48;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.48');

    curVaultRate = 1.46;
    confirmedPeak = 1.48;
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', '未开启 apyUSD 时汇率回撤不拦截');
    await eng.saveConfig({
      requestId: 'p1-3-apy-on', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, apyUsdEnabled: true },
    }, 's1');
    now += 5_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'halted', '开启 apyUSD 后真实回撤相对已确认峰值仍须精准熔断');
    assert.match(eng.stateView().haltReason ?? '', /回撤/);

    // 3) resetVaultRatePeak(overridePeak) 全分支核验：null、合法值 1.05、超界 150、无参新鲜/陈旧/无确认峰值
    const clearRes = await eng.resetVaultRatePeak(null);
    assert.equal(clearRes.previousPeak, 1.48);
    assert.equal(clearRes.peak, null);
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), null);

    const setRes = await eng.resetVaultRatePeak(1.05);
    assert.equal(setRes.previousPeak, null);
    assert.equal(setRes.peak, 1.05);
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.05');

    const badOverrideRes = await eng.resetVaultRatePeak(150);
    assert.equal(badOverrideRes.previousPeak, 1.05);
    assert.equal(badOverrideRes.peak, null, '超过 100 的 overridePeak 必须拒收并清空');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), null);

    // 无参调用：仅当 rpc.ok && !stale 且存在 0 < apyVaultRatePeak <= 100 时采信确认峰值
    curVaultRate = 5.0; // 原始毛刺值
    confirmedPeak = 1.46;
    rpcOk = true;
    stale = false;
    const omitFresh = await eng.resetVaultRatePeak();
    assert.equal(omitFresh.peak, 1.46, '无参重置必须取已确认 apyVaultRatePeak，而非原始毛刺 apyVaultRate');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), '1.46');

    // 无参调用在 stale=true 时必须清 null，绝不写回陈旧峰值
    stale = true;
    const omitStale = await eng.resetVaultRatePeak();
    assert.equal(omitStale.previousPeak, 1.46);
    assert.equal(omitStale.peak, null, '快照陈旧时无参 resetVaultRatePeak 必须置 null');
    assert.equal(eng.store.getMeta('peak_apy_vault_rate'), null);

    // 无参调用在 rpc.ok=false 或缺少确认峰值时亦必须置 null
    stale = false;
    rpcOk = false;
    await eng.resetVaultRatePeak(1.2);
    const omitRpcBad = await eng.resetVaultRatePeak();
    assert.equal(omitRpcBad.peak, null);

    rpcOk = true;
    confirmedPeak = null;
    curVaultRate = 1.45;
    await eng.resetVaultRatePeak(1.2);
    const omitNoConfirmed = await eng.resetVaultRatePeak();
    assert.equal(omitNoConfirmed.peak, null, '缺少已确认 apyVaultRatePeak 时无参重置绝不可退回原始 apyVaultRate');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 复审修复 [P1 #1 CoW 侧]：主节点超时(unknown) + 备节点显式拒收不得判 rejected，须落盘 sent 并按原哈希链上收敛', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const nowSec = 1_800_000_000;
  const now = nowSec * 1000;
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec, deferReceipts: false });
  let rpcATimedOutCount = 0;
  let backupRejectedCount = 0;

  const makeEndpointRpc = (url: string): RpcClient => ({
    async request(method, params, timeoutMs) {
      if (method === 'eth_sendRawTransaction') {
        if (url.includes('rpc-a')) {
          rpcATimedOutCount++;
          // 节点 A 实际已接收并上链，但 HTTP 响应超时（结果不明！）
          await world.rpc.request(method, params, timeoutMs);
          throw new Error('request timed out');
        }
        backupRejectedCount++;
        // 故障转移到备节点返回确定性拒收
        throw new RpcError(-32000, 'insufficient funds for gas * price + value', undefined);
      }
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls) {
      return world.rpc.batch(calls);
    },
  });

  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-1-cow-failover-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
    binance: makeFakeBinance({ now: () => now }).connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: makeFakeCow().client,
    createRpcClient: url => makeEndpointRpc(url),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engine.setupWallet({
      ...world.binding,
      operatorPrivateKey: OP_PK,
      rpcUrl: 'https://rpc-a.example',
      rpcUrls: ['https://rpc-a.example', 'https://rpc-b.example'],
    });
    const view = await engine.vaultEmergencyPause({ requestId: 'p1-1-cow-ep', confirmWallet: world.vaultAddress }, 's1');
    assert.equal(rpcATimedOutCount, 1, '主节点 A 超时一次后即故障转移');
    assert.ok(backupRejectedCount >= 1, '主节点 A 超时后故障转移到备节点并收到显式拒收');
    assert.equal(view.status, 'halted');
    const pending = engine.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(pending.length, 1, '存在 unknown 节点结果时绝不可标 rejected，必须保留在途 sent 跟踪');
    assert.equal(pending[0]!.status, 'sent');
    assert.match(pending[0]!.error ?? '', /广播结果待核对/);

    // 下一拍按原哈希核对链上回执 -> 成功收敛为 confirmed！
    await engine.tick();
    assert.equal(engine.store.listPendingVaultTxs(world.vaultAddress).length, 0);
    const recent = engine.store.listRecentVaultTxs(5, world.vaultAddress);
    assert.equal(recent[0]!.status, 'confirmed', '节点 A 实际已上链的交易必须按原哈希收敛为 confirmed');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 复审修复 [P2 #1/#2/#3/#4/#5]：预对冲不双计预算、锁 blockHash 防裂脑误平、attention 仍记最终卖量、归档校验与 EOA/observe 盘口新鲜度', async () => {
  const coder = AbiCoder.defaultAbiCoder();

  // ---- (1) P2 #1：预对冲买单不双计入总预算与余额需求，邻档接力重挂正常通过且原预对冲槽位绝不早释 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-1-budget-'));
    let now = 1_800_000_000_000;
    const latestHeight = 25_000_002;
    const finalizedHeight = 24_999_990;
    const tradeBlockNum = 25_000_000;
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const trades: ReturnType<typeof tradeLog>[] = [];
    const filledMap = new Map<string, bigint>();
    let walletUsdcRaw = 3_000_000_000n; // 恰好等于 maxTotalUsdc=$3000（500+1000+1500）
    let walletUsdcAllow = 3_000_000_000n;

    const rpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
          return {
            number: toQuantity(h),
            timestamp: toQuantity(Math.floor(now / 1000)),
            baseFeePerGas: '0x3b9aca00',
            hash: fakeBlockHash(h),
            parentHash: fakeBlockHash(Math.max(0, h - 1)),
          };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          const blockRef = params[1] as { blockHash?: string } | string;
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            const refHash = typeof blockRef === 'object' ? blockRef?.blockHash?.toLowerCase() : null;
            if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
            for (const [uid, amt] of filledMap) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          return makeFakeRpc({
            usdcBal: walletUsdcRaw, usdcAllow: walletUsdcAllow, blockTime: () => Math.floor(now / 1000),
          }).request(method, params);
        }
        return makeFakeRpc({
          usdcBal: walletUsdcRaw, usdcAllow: walletUsdcAllow, blockTime: () => Math.floor(now / 1000),
        }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      await eng.start({
        requestId: 'p2-1-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      assert.equal(cow.postCalls, 3);
      const t0 = eng.stateView().activeOrders.find(o => o.tierIndex === 0)!;
      const t1 = eng.stateView().activeOrders.find(o => o.tierIndex === 1)!;
      const t2 = eng.stateView().activeOrders.find(o => o.tierIndex === 2)!;

      // T0 ($500) 2 确认预对冲成交，链上钱包余额与授权扣减至 $2500
      const r0 = cow.orders.get(t0.orderUid)!;
      fillCowReport(r0);
      filledMap.set(t0.orderUid, BigInt(t0.sellAmountRaw));
      trades.push(tradeLog(r0, toQuantity(tradeBlockNum), fakeBlockHash(tradeBlockNum)));
      walletUsdcRaw = 2_500_000_000n;
      walletUsdcAllow = 2_500_000_000n;
      now += 5_000;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged');
      assert.equal(eng.store.listActivePositions('live').length, 1);

      // 推进至 T1/T2 临期接力窗口（validTo - 20s），此时 T0 仍为 provisional_hedged（未 finalized）
      now = (t1.validTo - 20) * 1000;
      bnState.shortQty = eng.store.listActivePositions('live')[0]!.hedgedStrcQty;
      const postsBeforeRelay = cow.postCalls;
      await eng.tick();
      assert.equal(cow.postCalls, postsBeforeRelay + 2, 'P2 #1：T1 与 T2 临期接力必须成功挂出，绝不可因 T0 预对冲双重计预算被拒');
      const liveOrders = eng.store.listTrackingCowOrders('live');
      assert.equal(liveOrders.filter(o => o.tierIndex === 0).length, 1, '红线 #2(b)：T0 原预对冲槽位未 finalized 前绝不可新挂第 2 单');
      assert.ok(liveOrders.some(o => o.tierIndex === 1 && o.validTo > t1.validTo), 'T1 应已挂出接力新单');
      assert.ok(liveOrders.some(o => o.tierIndex === 2 && o.validTo > t2.validTo), 'T2 应已挂出接力新单');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- (2) P2 #2：重组否定必须锁定同一规范 blockHash 且高度 >= 预确认块，拦截滞后节点与裂脑哈希漂移 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-2-reorg-pin-'));
    let now = 1_800_000_000_000;
    const tradeBlockNum = 25_000_000;
    let latestHeight = 25_000_002;
    const finalizedHeight = 24_999_990;
    let provBlockHash = fakeBlockHash(tradeBlockNum);
    let latestHashMode: 'normal' | 'split_brain' = 'normal';
    let latestBlockReadCount = 0;
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const trades: ReturnType<typeof tradeLog>[] = [];
    const filledMap = new Map<string, bigint>();
    const seenPinnedFillCalls: unknown[] = [];

    const rpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const h = tag === 'latest' ? latestHeight : tag === 'finalized' ? finalizedHeight : Number(tag);
          let hash = h === tradeBlockNum ? provBlockHash : fakeBlockHash(h);
          if (latestHashMode === 'split_brain' && h === latestHeight) {
            latestBlockReadCount++;
            // 第 1 次（Batch 1 'latest'）返回 hashA，第 2 次（Batch 2 核对同高块）返回 hashB，模拟裂脑切换节点
            hash = latestBlockReadCount % 2 === 1 ? '0x' + 'aa'.repeat(32) : '0x' + 'bb'.repeat(32);
          }
          return {
            number: toQuantity(h),
            timestamp: toQuantity(Math.floor(now / 1000)),
            baseFeePerGas: '0x3b9aca00',
            hash,
            parentHash: fakeBlockHash(Math.max(0, h - 1)),
          };
        }
        if (method === 'eth_getLogs') return logsForBlock(trades, params[0] as Parameters<typeof logsForBlock>[1]);
        if (method === 'eth_call') {
          const callObj = params[0] as { to: string; data: string };
          const blockRef = params[1];
          if (callObj.to.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            seenPinnedFillCalls.push(blockRef);
            const refHash = typeof blockRef === 'object' && blockRef ? (blockRef as { blockHash?: string }).blockHash?.toLowerCase() : null;
            if (refHash === fakeBlockHash(finalizedHeight).toLowerCase()) return coder.encode(['uint256'], [0n]);
            for (const [uid, amt] of filledMap) {
              if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) return coder.encode(['uint256'], [amt]);
            }
            return coder.encode(['uint256'], [0n]);
          }
          return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
        }
        return makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }).request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) out.push({ ok: true, result: await this.request(c.method, c.params) });
        return out;
      },
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      await eng.start({
        requestId: 'p2-2-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      const t0 = eng.stateView().activeOrders.find(o => o.tierIndex === 0)!;
      const r0 = cow.orders.get(t0.orderUid)!;
      fillCowReport(r0);
      filledMap.set(t0.orderUid, BigInt(t0.sellAmountRaw));
      trades.push(tradeLog(r0, toQuantity(tradeBlockNum), fakeBlockHash(tradeBlockNum)));
      now += 5_000;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged');
      const placedAfterPreHedge = bn.placed.length;
      bnState.shortQty = eng.store.listActivePositions('live')[0]!.hedgedStrcQty;

      // 2a) 模拟滞后节点（latestHeight < tradeBlockNum）+ filled=0：绝不可触发重组平空与停机
      provBlockHash = '0x' + 'ee'.repeat(32);
      filledMap.delete(t0.orderUid);
      latestHeight = tradeBlockNum - 1;
      now += 5_000;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged', '滞后节点不得触发重组否定');
      assert.equal(bn.placed.length, placedAfterPreHedge, '滞后节点不得误平空单');
      assert.equal(eng.stateView().status, 'running');

      // 2b) 模拟裂脑节点（latestHeight >= tradeBlockNum，但两次读取的 latest blockHash 漂移）：绝不可触发重组平空与停机
      latestHeight = 25_000_002;
      latestHashMode = 'split_brain';
      latestBlockReadCount = 0;
      now += 5_000;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(t0.orderUid)?.provisionalState, 'provisional_hedged', '裂脑 blockHash 漂移不得触发重组否定');
      assert.equal(bn.placed.length, placedAfterPreHedge, '裂脑节点不得误平空单');
      assert.equal(eng.stateView().status, 'running');

      // 2c) 恢复一致规范链（锁 blockHash + requireCanonical=true 一致确认重组合法且 filled=0）-> 正常执行重组否定并平清空单
      latestHashMode = 'normal';
      seenPinnedFillCalls.length = 0;
      now += 5_000;
      await eng.tick();
      assert.ok(
        seenPinnedFillCalls.some(ref => typeof ref === 'object' && ref !== null && (ref as { blockHash?: string; requireCanonical?: boolean }).requireCanonical === true),
        'filledAmount 核验必须锁定 blockHash 与 requireCanonical=true',
      );
      assert.equal(eng.store.getCowOrder(t0.orderUid)?.provisionalState, 'reorg_reverted');
      assert.equal(eng.stateView().status, 'halted');
      assert.equal(bn.placed.length, placedAfterPreHedge + 1, '真重组确认后必须自动 reduceOnly 平清预对冲空单');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- (3) P2 #3：预平空把持仓转入 attention 后，卖单 finalized 终局仍须记录最终 apxSoldRaw 与 exitUsdcRaw（且保持 attention） ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-3-sell-attention-'));
    const now = 1_800_000_000_000;
    const store = ApyxExecStore.openInDir(dir);
    try {
      const pos = heldApxPosition('pos-preunwind-att', now);
      store.insertPosition({ ...pos, status: 'hedged', targetStrcQty: '3.9', hedgedStrcQty: '3.9' });
      const sellApx = 500n * 10n ** 18n;
      const sellUsdc = 490_000_000n;
      const sellOrder = historicalCowOrder(TEST_ADDR, Math.floor(now / 1000) + 180, sellApx, sellUsdc, true);
      store.insertCowOrder({
        orderUid: sellOrder.uid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id,
        binanceAccountKey: TEST_BINANCE_KEY, owner: TEST_ADDR, sellToken: sellOrder.sellToken, buyToken: sellOrder.buyToken,
        sellAmountRaw: sellApx.toString(), buyAmountRaw: sellUsdc.toString(), executedSellRaw: '0',
        executedBuyRaw: '0', accountedApxRaw: '0', limitPriceUsd: 0.98, anchorCrAtCreate: 0.99,
        discountPct: null, validTo: sellOrder.validTo, status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      const provClaim = store.claimProvisionalSellFill({
        orderUid: sellOrder.uid, executedSellRaw: sellApx.toString(), executedBuyRaw: sellUsdc.toString(),
        blockNumber: 25_000_000, blockHash: fakeBlockHash(25_000_000), updatedAt: now + 1000,
      });
      assert.ok(provClaim);
      // 模拟预平空过程中因 Binance 异常将持仓转入 attention（人工核对态）
      store.updatePosition({ ...store.getPosition(pos.id)!, status: 'attention', attentionReason: '预平空异常待核对', updatedAt: now + 2000 });

      // 主网 finalized 到达：必须成功记入 apxSoldRaw 与 exitUsdcRaw，且保持 status='attention' 不被覆盖！
      const finalSell = store.finalizeProvisionalSellFill({
        orderUid: sellOrder.uid, executedSellRaw: sellApx.toString(), executedBuyRaw: sellUsdc.toString(),
        updatedAt: now + 5000, finalized: { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_010) },
      });
      assert.ok(finalSell);
      assert.equal(finalSell!.order.status, 'filled');
      assert.equal(finalSell!.order.provisionalState, 'finalized');
      assert.equal(finalSell!.position.status, 'attention', '原 attention 持仓记录最终卖量后必须保留 attention 状态');
      assert.equal(finalSell!.position.apxSoldRaw, sellApx.toString(), '必须准确记录最终已卖 apxUSD 数量');
      assert.equal(finalSell!.position.exitUsdcRaw, sellUsdc.toString(), '必须准确记录最终回笼 USDC 数量');
      assert.equal(finalSell!.position.attentionReason, '预平空异常待核对');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- (4) P2 #4：人工归档校验残余空单、关联未结 CoW 挂单与未结对冲委托（未传 force 拒绝 409；force 须带备注并告警） ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-4-dismiss-guard-'));
    const now = 1_800_000_000_000;
    const alerts: string[] = [];
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      cowClient: makeFakeCow().client,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, t) => alerts.push(t),
      log: () => {},
    });
    try {
      // 4a) 干净 attention 仓（零净空、零未结挂单、零未结对冲）直接归档成功
      const cleanPos = heldApxPosition('pos-clean-att', now);
      eng.store.insertPosition({ ...cleanPos, status: 'attention', hedgedStrcQty: '0', unwoundStrcQty: '0' });
      await eng.dismissPosition({ requestId: 'p2-4-clean', positionId: cleanPos.id, note: '已核实无敞口' }, 's1');
      assert.equal(eng.store.getPosition(cleanPos.id)?.status, 'closed');

      // 4b) 有未结对冲委托（即使净空=0）默认拒绝 409 unsettled_hedges，force+note 方可放行
      const hedgePos = heldApxPosition('pos-unsettled-h', now);
      eng.store.insertPosition({ ...hedgePos, status: 'attention', hedgedStrcQty: '0', unwoundStrcQty: '0' });
      eng.store.insertHedge({
        clientOrderId: 'h-unk-1', positionId: hedgePos.id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live',
        role: 'hedge', attempt: 1, symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '100', qty: '1', filledQty: '0', avgPrice: null, feeUsd: null,
        status: 'unknown', remoteId: null, sentAt: now, ackAt: null, error: null,
      });
      await assert.rejects(
        eng.dismissPosition({ requestId: 'p2-4-uh-blk', positionId: hedgePos.id, note: '尝试直接归档' }, 's1'),
        { status: 409, code: 'unsettled_hedges' },
      );
      await assert.rejects(
        eng.dismissPosition({ requestId: 'p2-4-uh-nonote', positionId: hedgePos.id, force: true }, 's1'),
        { status: 400, code: 'audit_note_required' },
      );
      await eng.dismissPosition({ requestId: 'p2-4-uh-force', positionId: hedgePos.id, force: true, note: '已留存回执离线结案' }, 's1');
      const dismissed = eng.store.getPosition(hedgePos.id)!;
      assert.equal(dismissed.status, 'closed');
      assert.ok(dismissed.attentionReason?.startsWith('人工核实归档'));
      assert.ok(alerts.some(a => a.includes('人工强制归档')));
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- (5) P2 #5：EOA 实盘与 observe 路径在每档挂单前必须复核 STRC 盘口新鲜度，超时陈旧立即中止后续档位 ----
  {
    // 5a) EOA 实盘：第 0 档 postOrder 耗时超过 maxStrcStaleSec（20s），第 1/2 档绝不可按陈旧盘口继续挂单
    const dirEoa = mkdtempSync(join(tmpdir(), 'apyx-p2-5-eoa-fresh-'));
    let now = 1_800_000_000_000;
    const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const cow = makeFakeCow();
    const origPost = cow.client.postOrder;
    cow.client.postOrder = async (payload, expectedUid, signal) => {
      const res = await origPost(payload, expectedUid, signal);
      // 第 0 档发单结束后推进时钟 25s（超过 maxStrcStaleSec=20s），且 Binance lastBook 未刷新
      now += 25_000;
      return res;
    };
    const engEoa = new ApyxExecEngine({
      dataDir: dirEoa,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => makeFakeRpc({ blockTime: () => Math.floor(now / 1000) }),
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await engEoa.setupWallet({ privateKey: TEST_PK });
      await engEoa.start({
        requestId: 'p2-5-eoa-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await engEoa.tick();
      assert.equal(cow.postCalls, 1, 'P2 #5：EOA 实盘第 0 档后盘口已过期(>20s)，第 1/2 档必须被盘口新鲜度检查拦截');
    } finally {
      await engEoa.drain();
      rmSync(dirEoa, { recursive: true, force: true });
    }

    // 5b) observe 模式：第 0 档挂单后时钟越过 maxStrcStaleSec 且盘口/快照源时间不再新鲜，第 1/2 档绝不可继续挂出
    const dirObs = mkdtempSync(join(tmpdir(), 'apyx-p2-5-obs-fresh-'));
    let obsNow = 1_800_000_000_000;
    const obsStart = obsNow;
    let obsInserts = 0;
    const engObs = new ApyxExecEngine({
      dataDir: dirObs,
      getMonitorSnapshot: () => {
        const snap = makeSnapshot({ now: obsNow, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
        return {
          ...snap,
          sources: {
            ...snap.sources,
            // 固定 strc 采样时间在 obsStart，推进 obsNow 后 STRC 报价超期
            strc: { ok: true, at: obsStart, error: null, detail: 'mock' },
          },
        };
      },
      cowClient: makeFakeCow().client,
      now: () => obsNow,
      sleep: async () => {},
      log: () => {},
    });
    const origInsert = engObs.store.insertCowOrder.bind(engObs.store);
    engObs.store.insertCowOrder = rec => {
      const ok = origInsert(rec);
      if (ok) {
        obsInserts++;
        if (obsInserts === 1) obsNow += 25_000; // 越过 maxStrcStaleSec=20s
      }
      return ok;
    };
    try {
      await engObs.start({ requestId: 'p2-5-obs-start', mode: 'observe', expectedRevision: 1 }, 's-obs');
      await engObs.tick();
      assert.equal(obsInserts, 1, 'P2 #5：observe 路径第 0 档后 STRC 报价已陈旧(>20s)，第 1/2 档必须被拦截');
    } finally {
      await engObs.drain();
      rmSync(dirObs, { recursive: true, force: true });
    }
  }
});

test('轨道 A 回归 [P0-1 / P0-2 / P1-1 / resetSupplyBaseline 契约]：过期接力过滤、EOA 50 分批、Vault 活单优先告警、毛敞口硬限与保证金预检', async () => {
  // ---- 1) P0-1：EOA 过滤已过期接力尾巴 + 55 笔活单按 50+5 分批发送 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p0-1-eoa-batch-'));
    const nowSec = 1_800_100_000;
    const now = nowSec * 1000;
    const cow = makeFakeCow();
    const cancelBatches: string[][] = [];
    cow.client.cancelOrders = async payload => {
      cancelBatches.push([...payload.orderUids]);
    };
    const bn = makeFakeBinance({ now: () => now });
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => makeFakeRpc({ blockTime: () => nowSec }),
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      // 插入 2 笔已过期接力尾巴 + 55 笔未过期活单
      const makeEoaBuy = (i: number, validTo: number, status: 'open' | 'unknown' | 'canceling', rolloverState: 'natural_expired' | 'eoa_rollover_canceled' | null) => ({
        orderUid: `0x${(i + 1).toString(16).padStart(64, '0')}${TEST_ADDR.slice(2)}${validTo.toString(16).padStart(8, '0')}`,
        mode: 'live' as const, side: 'buy_apx' as const, tierIndex: i % 3, positionId: null,
        owner: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo,
        status, createdAt: now - 10_000 + i, updatedAt: now, cancelRequestedAt: null, rolloverState,
        error: null, walletMode: 'eoa' as const, vaultAddress: null, signingScheme: 'eip712' as const,
        operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      const expiredTail1 = makeEoaBuy(100, nowSec - 10, 'unknown', 'natural_expired');
      const expiredTail2 = makeEoaBuy(101, nowSec - 5, 'canceling', 'eoa_rollover_canceled');
      eng.store.insertCowOrder(expiredTail1);
      eng.store.insertCowOrder(expiredTail2);
      for (let i = 0; i < 55; i++) {
        eng.store.insertCowOrder(makeEoaBuy(i, nowSec + 60 + i, 'open', null));
      }
      await eng.emergencyCancel({ requestId: 'p0-1-eoa-55' }, 's1');
      assert.deepEqual(cancelBatches.map(b => b.length), [50, 5], 'EOA 55 笔活买单须按 50 + 5 分批撤单');
      const sentAll = new Set(cancelBatches.flat());
      assert.equal(sentAll.size, 55);
      assert.equal(sentAll.has(expiredTail1.orderUid), false, '已过期 natural_expired 尾巴绝不可送去撤单');
      assert.equal(sentAll.has(expiredTail2.orderUid), false, '已过期 eoa_rollover_canceled 尾巴绝不可送去撤单');
      assert.equal(eng.store.getCowOrder(expiredTail1.orderUid)?.status, 'unknown', '已过期尾巴保持原等待归档状态');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P0-1：Vault 存在活跃退出卖单 + 55 笔未过期活买单 -> 按 validTo DESC 优先作废最新 50 笔并告警剩余 5 笔 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p0-1-vault-55-'));
    const OP_PK = '0x' + '71'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '72'.repeat(32)).address.toLowerCase();
    const nowSec = 1_800_100_000;
    const now = nowSec * 1000;
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now });
    const alerts: string[] = [];
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => world.rpc,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, text) => alerts.push(text),
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      // 插入 1 笔活跃 Vault 退出卖单（禁止 bumpOrderEpoch）+ 1 笔已过期尾巴 + 55 笔未过期活买单
      const sellValidTo = nowSec + 300;
      const pos = heldApxPosition('pos-v55-sell', now);
      eng.store.insertPosition({ ...pos, walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress, status: 'unwinding' });
      eng.store.insertCowOrder({
        orderUid: `0x${'bb'.repeat(32)}${world.vaultAddress.slice(2)}${sellValidTo.toString(16).padStart(8, '0')}`,
        mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.apxUsd.toLowerCase(), buyToken: APYX_CONTRACTS.usdc.toLowerCase(),
        sellAmountRaw: pos.apxQtyRaw, buyAmountRaw: '950000000',
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: null, validTo: sellValidTo,
        status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
      const expiredTailUid = `0x${'aa'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec - 20).toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: expiredTailUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: nowSec - 20,
        status: 'unknown', createdAt: now - 100_000, updatedAt: now, cancelRequestedAt: null, rolloverState: 'natural_expired',
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
      const liveUids: { uid: string; validTo: number }[] = [];
      for (let i = 0; i < 55; i++) {
        const vt = nowSec + 100 + i;
        const uid = `0x${(i + 1).toString(16).padStart(64, '0')}${world.vaultAddress.slice(2)}${vt.toString(16).padStart(8, '0')}`;
        liveUids.push({ uid, validTo: vt });
        eng.store.insertCowOrder({
          orderUid: uid, mode: 'live', side: 'buy_apx', tierIndex: i % 3, positionId: null, owner: world.vaultAddress,
          binanceAccountKey: TEST_BINANCE_KEY,
          sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
          sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
          executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
          limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: vt,
          status: 'open', createdAt: now - 10_000 + i, updatedAt: now, cancelRequestedAt: null, rolloverState: null,
          error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
          operatorAddress: OP_ADDR, vaultEpoch: '1',
        });
      }
      await eng.emergencyCancel({ requestId: 'p0-1-vault-55' }, 's1');
      assert.equal(world.broadcastVaultCalls.length, 1);
      assert.equal(world.broadcastVaultCalls[0]!.fn, 'invalidateOrders', '存在活跃退出卖单时不得用 bumpOrderEpoch 误伤卖单');
      const pendingTx = eng.store.listRecentVaultTxs(5, world.vaultAddress)[0]!;
      assert.equal(pendingTx.orderUids.length, 50);
      // 必须包含最新的 50 笔（validTo 最大的 i=5..54），绝不截断最新活单
      const newestUid = liveUids[54]!.uid.toLowerCase();
      const oldestUid = liveUids[0]!.uid.toLowerCase();
      assert.equal(pendingTx.orderUids.includes(newestUid), true, '必须优先覆盖 validTo 最大的最新活单');
      assert.equal(pendingTx.orderUids.includes(oldestUid), false, '最旧的 5 笔延后至下一批');
      assert.equal(pendingTx.orderUids.includes(expiredTailUid.toLowerCase()), false, '已过期尾巴不得占名额');
      assert.ok(alerts.some(a => a.includes('分批作废告警') && a.includes('尚余 5 笔')), '超 50 笔须发明确分批告警');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P0-2：保证金仅够 1x 档位时无物理封顶拦截 2x 重叠接力（穿透 15s 缓存）；余额物理封顶时放行 0-gap 接力 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p0-2-margin-gross-'));
    let nowSec = 1_800_200_000;
    let now = nowSec * 1000;
    const OP_PK = '0x' + '73'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '74'.repeat(32)).address.toLowerCase();
    // 钱包余额 20,000 USDC >> maxTotalUsdc(3000) -> 无链上余额物理封顶
    const world = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR,
      vaultUsdcRaw: 20_000_000_000n, usdcAllowRaw: 20_000_000_000n,
      cr1e8: 98_500_000n, nowSec,
    });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    // 可用保证金 1000 USDT：1x (3000 * 1.15 * 0.25 = 862.5 <= 1000) 够用，2x (6000 * 1.15 * 0.25 = 1725 > 1000) 不够！
    const bnWithTightMargin: VenueConnector = {
      ...bn.connector,
      async accountBalance(binding: AccountBinding) {
        return {
          venue: 'binance', accountId: binding.accountId, currency: 'USDT',
          equity: '10000', available: '1000', walletBalance: '10000', unrealizedPnl: '0',
          initialMargin: '0', maintMargin: '100', usdt: null, receivedAt: now,
        };
      },
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '300', strcMark: 100, strcOracleUsd: 100 }),
      binance: bnWithTightMargin,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => world.rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.saveConfig({
        requestId: 'p0-2-cfg', expectedRevision: 1,
        config: { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: 20, maxTotalUsdc: 3000 },
      }, 's1');
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.start({
        requestId: 'p0-2-start', mode: 'live', expectedRevision: 2,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');

      // 第 1 代 3 单（毛敞口 3000 -> required $862.5 <= $1000）正常挂出
      await eng.tick();
      assert.equal(cow.postCalls, 3);
      const gen1ValidTo = eng.stateView().activeOrders[0]!.validTo;

      // 推进至临期接力窗（且故意仅推进 5s 处于 15s 缓存内先刷一次再推进到临期窗）：验证穿透缓存按 2x 并发毛敞口拦截
      now = (gen1ValidTo - 15) * 1000;
      nowSec = Math.floor(now / 1000);
      await world.updateOracleCr(98_500_000n, nowSec);
      await eng.tick();
      assert.equal(cow.postCalls, 3, '保证金仅够 1x 时，无余额物理封顶绝不可挂出 2x 重叠并发买单');
      assert.match(eng.stateView().blockReason ?? '', /保证金/);

      // 同时验证多代叠加超过 2*maxTotalUsdc 硬顶（如已有持仓 2500 + 现存活单 3000 + 新档 1000 = 6500 > 6000）
      const liveBudget = computeBuyLadderBudget(
        eng.store.listTrackingCowOrders('live'),
        eng.stateView().config,
        nowSec,
        { mode: 'live', walletMode: 'vault', tradingAddress: world.vaultAddress },
      );
      assert.equal(liveBudget.liveGrossUsdc, 3000, 'liveGrossUsdc 精确汇总未过期活买单毛敞口');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 4) P1-1 computeOrderWindowSec 极端时钟偏斜下同时保障 validTo <= validFrom + maxDur 且 validTo > nowSec ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-1-window-'));
    const nowSec = 1_800_300_000;
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowSec * 1000 }),
      cowClient: makeFakeCow().client,
      now: () => nowSec * 1000,
      sleep: async () => {},
      log: () => {},
    });
    try {
      const fn = (eng as unknown as {
        computeOrderWindowSec: (
          n: number, c: typeof DEFAULT_APYX_EXEC_CONFIG,
          v: { maxOrderDuration: number }, w: { blockTimestamp: number; checkedAt: number },
        ) => { validTo: number; validFrom: number; hasEstBlock: boolean; estBlockSec: number; invalidReason: string | null };
      }).computeOrderWindowSec.bind(eng);
      // 场景 A：block 落后 30s，maxDur = 60 -> validFrom <= estBlockSec 且 validTo <= validFrom + 60，但剩余 TTL=30s < 60s 须标 invalidReason
      const wA = fn(nowSec, { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120 }, { maxOrderDuration: 60 }, {
        blockTimestamp: (nowSec - 30) * 1000, checkedAt: nowSec * 1000,
      });
      assert.ok(wA.validFrom <= wA.estBlockSec, 'validFrom 绝不可越过 estBlockSec');
      assert.ok(wA.validTo <= wA.validFrom + 60, `validTo(${wA.validTo}) 必须 <= validFrom(${wA.validFrom}) + 60`);
      assert.ok(wA.validTo > nowSec, '场景 A validTo > nowSec');
      assert.ok(wA.invalidReason !== null, '场景 A 剩余 TTL 仅 30s < 60s 须标记 invalidReason');

      // 场景 B：block 极度落后 55s，maxDur = 50 -> 严禁将 validFrom 推到 estBlockSec 之后，保持 validTo <= validFrom + 50 并标记 invalidReason
      const wB = fn(nowSec, { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120 }, { maxOrderDuration: 50 }, {
        blockTimestamp: (nowSec - 55) * 1000, checkedAt: nowSec * 1000,
      });
      assert.ok(wB.validFrom <= wB.estBlockSec, 'R3 P2：极端正偏斜下严禁将 validFrom 推到 estBlockSec 之后');
      assert.ok(wB.validTo <= wB.validFrom + 50, '极端偏斜下仍须满足 validTo <= validFrom + maxDur');
      assert.ok(wB.invalidReason !== null, 'R3 P2：无法构成合法有效窗口时必须返回 invalidReason');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 5) 跨轨道契约：resetSupplyBaseline(overrideSupply?) 校验 rpc.ok / !stale / >0 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-contract-supply-'));
    const now = 1_800_400_000_000;
    let rpcOk = false;
    let stale = true;
    let supply: number | null = 80_000_000;
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => {
        const base = makeSnapshot({ now });
        return {
          ...base,
          stale,
          sources: { ...base.sources, rpc: { ...base.sources.rpc, ok: rpcOk } },
          protocol: { ...base.protocol, apxTotalSupply: supply },
        };
      },
      cowClient: makeFakeCow().client,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      // 未传参且 rpc 过期/不健康 -> 抛 409 rpc_stale
      await assert.rejects(eng.resetSupplyBaseline(), { status: 409, code: 'rpc_stale' });
      rpcOk = true;
      await assert.rejects(eng.resetSupplyBaseline(), { status: 409, code: 'rpc_stale' });
      stale = false;
      supply = 0;
      await assert.rejects(eng.resetSupplyBaseline(), { status: 409, code: 'rpc_stale' });

      // 显式传正数 overrideSupply -> 成功写入
      const r1 = await eng.resetSupplyBaseline(75_000_000);
      assert.equal(r1.baselineSupply, 75_000_000);
      assert.equal(r1.baselineAt, now);

      // 显式传 null -> 清空
      const r2 = await eng.resetSupplyBaseline(null);
      assert.equal(r2.previousSupply, 75_000_000);
      assert.equal(r2.baselineSupply, null);
      assert.equal(r2.baselineAt, null);

      // 非法负数 -> 400 invalid_supply
      await assert.rejects(eng.resetSupplyBaseline(-100), { status: 400, code: 'invalid_supply' });

      // 健康 RPC 未传参 -> 采纳当前快照
      supply = 82_000_000;
      const r3 = await eng.resetSupplyBaseline();
      assert.equal(r3.baselineSupply, 82_000_000);
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('轨道 A 回归 [P0-3 / P1-2 / P1-4 / P1-8 / P2-5]：卖单预平空保护与重启恢复、先归档再重组否定、买单预对冲强刷与 ADL 熔断', async () => {
  // ---- 1) P0-3 + P1-2 + P2-5：卖单 2-conf 预平空 positionFillState='pending'、tryFinalizePosition(forceClose=true) 禁结仓、重启恢复卖单 provisional_hedging 与 ADL 熔断 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p0-3-p1-2-sell-prov-'));
    const nowSec = 1_800_500_000;
    const now = nowSec * 1000;
    const provBlock = 24_999_997;
    const provBlockHash = '0x' + 'ab'.repeat(32);
    const sellValidTo = nowSec + 180;
    const sellUid = `0x${'cc'.repeat(32)}${TEST_ADDR.slice(2)}${sellValidTo.toString(16).padStart(8, '0')}`;
    const bnState = { now: () => now, bid: '100', ask: '100.1', shortQty: '3.90', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const cow = makeFakeCow();
    const alerts: string[] = [];
    const baseRpc = makeFakeRpc({ blockTime: () => nowSec });
    const rpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_getBlockByNumber' && params[0] === toQuantity(provBlock)) {
          return { number: toQuantity(provBlock), hash: provBlockHash, parentHash: '0x' + '01'.repeat(32), timestamp: toQuantity(nowSec - 36) };
        }
        return baseRpc.request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) {
          out.push({ ok: true, result: await this.request(c.method, c.params) });
        }
        return out;
      },
    };
    const mkEngine = () => new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, text) => alerts.push(text),
      log: () => {},
    });
    let eng = mkEngine();
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      const pos = heldApxPosition('pos-sell-prov-1', now);
      eng.store.insertPosition({ ...pos, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90', unwoundStrcQty: '0' });
      recordProvenBuy(eng, pos.id, now);
      eng.store.insertCowOrder({
        orderUid: sellUid, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: pos.id, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.apxUsd.toLowerCase(), buyToken: APYX_CONTRACTS.usdc.toLowerCase(),
        sellAmountRaw: pos.apxQtyRaw, buyAmountRaw: '950000000',
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.99, anchorCrAtCreate: 0.99, discountPct: null, validTo: sellValidTo,
        status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      const claimed = eng.store.claimProvisionalSellFill({
        orderUid: sellUid, executedSellRaw: pos.apxQtyRaw, executedBuyRaw: '950000000',
        blockNumber: provBlock, blockHash: provBlockHash, updatedAt: now,
      });
      assert.ok(claimed);

      // P0-3：卖单处于 provisional_hedging 时 positionFillState 必须为 pending，且 tryFinalizePosition(forceClose=true) 禁止结仓
      const latestPos = eng.store.getPosition(pos.id)!;
      assert.equal(eng.store.positionFillState(latestPos), 'pending', 'P0-3：活跃卖单 provisional_hedging 须返回 pending');
      eng.store.updatePosition({ ...latestPos, unwoundStrcQty: '3.90' });
      (eng as unknown as { tryFinalizePosition: (id: string, force: boolean) => void }).tryFinalizePosition(pos.id, true);
      assert.notEqual(eng.store.getPosition(pos.id)?.status, 'closed', 'P0-3：即使 forceClose=true 且空单为 0，存在未终局预平空卖单也绝不可提前标 closed');
      // 还原 unwoundStrcQty 为 0，模拟崩溃后重启恢复 P1-2
      eng.store.updatePosition({ ...eng.store.getPosition(pos.id)!, unwoundStrcQty: '0' });
      await eng.drain();

      // P1-2：重启后 recoverOnBoot 扫描到卖单 provisional_hedging，核验规范块后补平空并标为 provisional_hedged
      // 同时模拟 ADL 缺口（远端仅剩 2.00 STRC < 本地 3.90 STRC）验证 P2-5 立即告警并熔断！
      bnState.shortQty = '2.00';
      eng = mkEngine();
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.store.getCowOrder(sellUid)?.provisionalState, 'provisional_hedged', 'P1-2：重启恢复应完成卖单预平空并推进为 provisional_hedged');
      assert.equal(eng.store.getPosition(pos.id)?.unwoundStrcQty, '2', '应平清远端可平 2 STRC');
      assert.equal(eng.store.getPosition(pos.id)?.status, 'attention', 'P2-5：卖单预平空遇 ADL 漂移须立即标 attention');
      assert.equal(eng.stateView().status, 'halted', 'P2-5：卖单预平空遇 ADL 漂移须立即熔断停机');
      assert.ok(alerts.some(a => a.includes('ADL 漂移熔断')), 'P2-5：卖单预平空 ADL 漂移须发告警');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P1-4：已 finalized 零成交的预对冲买单先 confirmCowArchive 移出 tracking 态，再 handleProvisionalReorgNegation（不发多余链上作废且归档 CAS 不失效） ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-4-archive-first-'));
    const OP_PK = '0x' + '75'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '76'.repeat(32)).address.toLowerCase();
    const nowSec = 1_800_600_000;
    const now = nowSec * 1000;
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100', ask: '100.1', shortQty: '5.00', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => world.rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      // 插入 1 笔在未来有效期但已被链上 INVALIDATED（或已过宽限 filled=0）的预对冲买单
      const expiredValidTo = nowSec - 120;
      const buyUid = `0x${'dd'.repeat(32)}${world.vaultAddress.slice(2)}${expiredValidTo.toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: buyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: expiredValidTo,
        status: 'open', createdAt: now - 300_000, updatedAt: now - 300_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
      const provClaim = eng.store.claimProvisionalBuyFill({
        orderUid: buyUid, positionId: 'pos-p1-4-reorg', hedgeRatio: 1.0,
        executedSellRaw: '500000000', executedBuyRaw: (510n * 10n ** 18n).toString(),
        blockNumber: 1, blockHash: '0x' + '12'.repeat(32), updatedAt: now - 200_000,
      })!;
      eng.store.updatePosition({ ...provClaim.position, hedgedStrcQty: '5', hedgeAvgPrice: '100', status: 'provisional_hedged' });
      eng.store.markProvisionalHedged(buyUid, provClaim.position.id, now - 190_000);

      // CoW 返回 fulfilled 但链上 finalized filledAmount=0 且已过宽限 -> 先归档 expired 再平空停机
      cow.orders.set(buyUid, {
        uid: buyUid, owner: world.vaultAddress, receiver: world.vaultAddress,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmount: '500000000', buyAmount: (510n * 10n ** 18n).toString(),
        executedSellAmount: '500000000', executedBuyAmount: (510n * 10n ** 18n).toString(),
        executedSellAmountBeforeFees: '500000000', feeAmount: '0', executedFeeAmount: '0',
        kind: 'sell', partiallyFillable: false, validTo: expiredValidTo,
        sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
        settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
        creationDate: new Date(now - 300_000).toISOString(),
        signature: '0x',
        status: 'fulfilled', signingScheme: 'eip1271', appDataHash: COW_DEFAULT_APP_DATA_HASH,
      });
      await eng.tick();
      const archived = eng.store.getCowOrder(buyUid)!;
      assert.equal(archived.status, 'expired', 'P1-4：预对冲买单必须先成功归档为 expired（CAS 不可失效）');
      assert.equal(archived.provisionalState, 'reorg_reverted', 'P1-4：归档后仍须准确标记 reorg_reverted');
      assert.equal(eng.store.getPosition(provClaim.position.id)?.unwoundStrcQty, '5', 'P1-4：必须平清预对冲空单');
      assert.equal(eng.stateView().status, 'halted', 'P1-4：必须触发熔断停机');
      assert.equal(world.broadcastVaultCalls.length, 0, 'P1-4：已归档单绝不可触发多余链上作废');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P1-8：买单 2-conf 预对冲成功后触发统一钱包强刷，且若刷新失败/滞后由 unverifiedLiveBuyFills 阻断盲目新挂单 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-8-prov-refresh-'));
    let nowSec = 1_800_700_000;
    let now = nowSec * 1000;
    const tradeBlock = 20_000_200;
    const tipBlock = tradeBlock + 2;
    const tradeBlockHash = '0x' + 'bc'.repeat(32);
    const buyValidTo = nowSec + 180;
    const sold = 500_000_000n;
    const bought = 510n * 10n ** 18n;
    const signedProvBuy = signCowOrder({
      sellToken: APYX_CONTRACTS.usdc,
      buyToken: APYX_CONTRACTS.apxUsd,
      receiver: TEST_ADDR,
      sellAmount: sold,
      buyAmount: bought,
      validTo: buyValidTo,
    }, TEST_PK, nowSec);
    const buyUid = signedProvBuy.orderUid;
    const tradeTopic = id('Trade(address,address,address,uint256,uint256,uint256,bytes)');
    const coder = AbiCoder.defaultAbiCoder();
    const ownerTopic = coder.encode(['address'], [TEST_ADDR]);
    const tradeData = coder.encode(
      ['address', 'address', 'uint256', 'uint256', 'uint256', 'bytes'],
      [APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, sold, bought, 0n, buyUid],
    );
    const tradeLog = {
      removed: false, address: COW_CONTRACTS.settlement, topics: [tradeTopic, ownerTopic], data: tradeData,
      blockNumber: toQuantity(tradeBlock), blockHash: tradeBlockHash,
    };
    const baseRpc = makeFakeRpc({ blockTime: () => nowSec, usdcBal: 10_000_000_000n, usdcAllow: 10_000_000_000n });
    let walletMulticallReads = 0;
    let failPostFillWalletRead = false;
    const rpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          if (tag === 'finalized') {
            // finalized 滞后于 tradeBlock，迫使走 2-conf 预对冲快轨
            return { number: toQuantity(tradeBlock - 20), hash: '0x' + '11'.repeat(32), parentHash: '0x' + '10'.repeat(32), timestamp: toQuantity(nowSec - 300) };
          }
          if (tag === toQuantity(tradeBlock)) {
            return { number: toQuantity(tradeBlock), hash: tradeBlockHash, parentHash: '0x' + '09'.repeat(32), timestamp: toQuantity(nowSec - 24) };
          }
          return { number: toQuantity(tipBlock), hash: '0x' + '22'.repeat(32), parentHash: '0x' + '21'.repeat(32), timestamp: toQuantity(nowSec) };
        }
        if (method === 'eth_getLogs') return [tradeLog];
        if (method === 'eth_call') {
          const callObj = params[0] as { to?: string; data?: string };
          if (callObj.to?.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
            const blkArg = params[1];
            // finalized 块读为 0，tradeBlock 与 latest 块读为 sold
            if (typeof blkArg === 'object' && blkArg !== null && (blkArg as { blockHash?: string }).blockHash === '0x' + '11'.repeat(32)) {
              return coder.encode(['uint256'], [0n]);
            }
            return coder.encode(['uint256'], [sold]);
          }
          if (callObj.to?.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase()) {
            walletMulticallReads++;
            if (failPostFillWalletRead) throw new RpcError(-32005, '503 wallet rpc failed', null);
          }
        }
        return baseRpc.request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) {
          try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
          catch (err) { out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), null) }); }
        }
        return out;
      },
    };
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.start({
        requestId: 'p1-8-start', mode: 'live', expectedRevision: 1,
        confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      // 预先插入 tier 0 活跃买单并设为 CoW fulfilled
      eng.store.insertCowOrder({
        orderUid: buyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: sold.toString(), buyAmountRaw: bought.toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: buyValidTo,
        status: 'open', createdAt: now - 60_000, updatedAt: now - 60_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      cow.orders.set(buyUid, {
        uid: buyUid, owner: TEST_ADDR, receiver: TEST_ADDR,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmount: sold.toString(), buyAmount: bought.toString(),
        executedSellAmount: sold.toString(), executedBuyAmount: bought.toString(),
        executedSellAmountBeforeFees: sold.toString(), feeAmount: '0', executedFeeAmount: '0',
        kind: 'sell', partiallyFillable: false, validTo: buyValidTo,
        sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
        settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
        creationDate: new Date(now - 60_000).toISOString(),
        signature: '0x',
        status: 'fulfilled', signingScheme: 'eip712', appDataHash: COW_DEFAULT_APP_DATA_HASH,
      });
      const readsBefore = walletMulticallReads;
      // 模拟成交后二次强刷钱包失败 -> unverifiedLiveBuyFills 须生效并阻断本拍盲目新挂单
      failPostFillWalletRead = true;
      await eng.tick();
      assert.equal(eng.store.getCowOrder(buyUid)?.provisionalState, 'provisional_hedged', '买单应完成 2-conf 预对冲');
      assert.ok(walletMulticallReads > readsBefore, 'P1-8：买单 2-conf 预对冲后必须触发统一钱包强刷');
      assert.equal(cow.postCalls, 0, 'P1-8：强刷失败且存在 unverifiedLiveBuyFills 时须阻断同拍新挂单');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('轨道 A 回归 [P1-5 / P1-7 / P2-3 / P2-4]：冷启动过滤已过期/终态撤单并补撤活单、CoW quote 安全带与上下文复核、Vault 广播 unknown 区分告警', async () => {
  // ---- 1) P1-5：runRecoverOnBoot 排除已过期和远端终态 canceling 单，并对未过期活单主动补撤 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-5-boot-cancel-'));
    const nowSec = 1_800_800_000;
    const now = nowSec * 1000;
    const cow = makeFakeCow();
    const canceledUids: string[] = [];
    cow.client.cancelOrders = async p => { canceledUids.push(...p.orderUids); };
    const bn = makeFakeBinance({ now: () => now });
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => makeFakeRpc({ blockTime: () => nowSec }),
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      const mkBuy = (hex: string, validTo: number) => ({
        orderUid: `0x${hex.repeat(32)}${TEST_ADDR.slice(2)}${validTo.toString(16).padStart(8, '0')}`,
        mode: 'live' as const, side: 'buy_apx' as const, tierIndex: 0, positionId: null, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo,
        status: 'canceling' as const, createdAt: now - 60_000, updatedAt: now - 30_000, cancelRequestedAt: null,
        rolloverState: null, error: '崩溃前未发撤单', walletMode: 'eoa' as const, vaultAddress: null,
        signingScheme: 'eip712' as const, operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      const expiredCanceling = mkBuy('11', nowSec - 10);
      const remoteCancelled = mkBuy('22', nowSec + 120);
      const liveUnsubmitted = mkBuy('33', nowSec + 180);
      eng.store.insertCowOrder(expiredCanceling);
      eng.store.insertCowOrder(remoteCancelled);
      eng.store.insertCowOrder(liveUnsubmitted);
      cow.orders.set(remoteCancelled.orderUid, {
        uid: remoteCancelled.orderUid, owner: TEST_ADDR, receiver: TEST_ADDR,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmount: '500000000', buyAmount: (510n * 10n ** 18n).toString(),
        executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0',
        feeAmount: '0', executedFeeAmount: '0', kind: 'sell', partiallyFillable: false,
        sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
        settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
        creationDate: new Date(now - 60_000).toISOString(),
        signature: '0x',
        validTo: remoteCancelled.validTo, status: 'cancelled', signingScheme: 'eip712', appDataHash: COW_DEFAULT_APP_DATA_HASH,
      });
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.stateView().bootRecovered, true, 'P1-5：已过期/远端终态 canceling 单不得卡死冷启动，未过期活单应被主动补撤后通过');
      assert.deepEqual(canceledUids, [liveUnsubmitted.orderUid], 'P1-5：冷启动应只对未过期且远端未终态的活单补发撤单');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P2-3：CoW /quote 越界价格 [0.5, 1.05] 回退本地定价 + 挂起期间钱包更换中止发单 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-3-quote-guard-'));
    const nowSec = 1_800_900_000;
    const now = nowSec * 1000;
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '3.90' });
    let quotePriceToReturn = 2.5; // 明显越界 (> 1.05)
    let onQuoteHook: (() => Promise<void>) | null = null;
    cow.client.getQuote = async req => {
      if (onQuoteHook) await onQuoteHook();
      const sellAmt = BigInt(req.sellAmountBeforeFee);
      const buyAmt = (sellAmt * BigInt(Math.round(quotePriceToReturn * 1e6))) / 10n ** 18n;
      return {
        sellToken: req.sellToken, buyToken: req.buyToken, sellAmount: sellAmt.toString(),
        buyAmount: buyAmt.toString(), feeAmount: '0', validTo: nowSec + 120, verified: true,
      };
    };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.985, curveBuy: 0.988 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => makeFakeRpc({ apxBal: 1_000n * 10n ** 18n, apxAllow: 1_000n * 10n ** 18n, blockTime: () => nowSec }),
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ privateKey: TEST_PK });
      const pos1 = heldApxPosition('pos-q-oob', now);
      eng.store.insertPosition({ ...pos1, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      recordProvenBuy(eng, pos1.id, now);
      await eng.unwindPosition({ requestId: 'p2-3-oob-sell', positionId: pos1.id }, 's1');
      const sell1 = eng.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === pos1.id)!;
      assert.ok(sell1 && sell1.limitPriceUsd < 1.05 && sell1.limitPriceUsd >= 0.95, 'P2-3：越界 quote(2.5) 必须被忽略并回退本地定价');

      // 挂起期间服务关闭 -> 回包后必须中止发单，绝不向 CoW 提交卖单
      const pos2 = heldApxPosition('pos-q-closed', now + 1000);
      eng.store.insertPosition({ ...pos2, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90' });
      recordProvenBuy(eng, pos2.id, now + 1000);
      quotePriceToReturn = 0.992;
      const postsBefore = cow.postCalls;
      onQuoteHook = async () => {
        (eng as unknown as { closed: boolean }).closed = true;
      };
      await assert.rejects(
        eng.unwindPosition({ requestId: 'p2-3-closed-during-quote', positionId: pos2.id }, 's1'),
        { status: 503, code: 'stopping' },
      );
      assert.equal(cow.postCalls, postsBefore, 'P2-3：fetchCowExitQuotePrice 期间服务关闭绝不可继续发卖单');
    } finally {
      (eng as unknown as { closed: boolean }).closed = false;
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P2-4：Vault 广播 unknown 时区分告警（不报“已成功急停”）、不清除失败冻结标志、不写死 cancelRequestedAt ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-p2-4-vault-unknown-'));
    const OP_PK = '0x' + '77'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '78'.repeat(32)).address.toLowerCase();
    const nowSec = 1_801_000_000;
    const now = nowSec * 1000;
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
    const unknownBroadcastRpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_sendRawTransaction') {
          throw new RpcError(-32603, '504 gateway timeout during broadcast', undefined);
        }
        return world.rpc.request(method, params);
      },
      async batch(calls) {
        return world.rpc.batch(calls);
      },
    };
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now });
    const alerts: string[] = [];
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => unknownBroadcastRpc,
      now: () => now,
      sleep: async () => {},
      onAlert: (_c, text) => alerts.push(text),
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const vt = nowSec + 200;
      const buyUid = `0x${'ab'.repeat(32)}${world.vaultAddress.slice(2)}${vt.toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: buyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: vt,
        status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
      // 先模拟前次失败写入的冻结标志
      (eng as unknown as { lastVaultCancelFailAt: number; lastVaultCancelFailEthWei: string | null }).lastVaultCancelFailAt = now - 5_000;
      (eng as unknown as { lastVaultCancelFailAt: number; lastVaultCancelFailEthWei: string | null }).lastVaultCancelFailEthWei = '1000';

      await eng.emergencyCancel({ requestId: 'p2-4-unk-cancel' }, 's1');
      assert.equal(eng.store.getCowOrder(buyUid)?.cancelRequestedAt, null, 'P2-4：广播 unknown 绝不可写死 cancelRequestedAt');
      assert.equal(
        (eng as unknown as { lastVaultCancelFailEthWei: string | null }).lastVaultCancelFailEthWei,
        '1000',
        'P2-4：广播 unknown 绝不可清除先前失败冻结标志',
      );
      assert.ok(alerts.some(a => a.includes('广播结果待核对')), 'P2-4：批量作废广播 unknown 须发明确告警');

      // 清理 pending 后再验证 vaultEmergencyPause 广播 unknown 不报“已成功急停”且不写死 cancelRequestedAt
      for (const tx of eng.store.listPendingVaultTxs(world.vaultAddress)) {
        eng.store.updateVaultTx({ ...tx, status: 'rejected', updatedAt: now }, true);
      }
      alerts.length = 0;
      await eng.vaultEmergencyPause({ requestId: 'p2-4-unk-pause', confirmWallet: world.vaultAddress }, 's1');
      assert.equal(eng.store.getCowOrder(buyUid)?.cancelRequestedAt, null, 'P2-4：急停广播 unknown 不得写死 cancelRequestedAt');
      assert.ok(alerts.some(a => a.includes('急停广播结果待核对')), 'P2-4：急停广播 unknown 须发待核对告警');
      assert.equal(alerts.some(a => a.includes('链上紧急熔断已发出')), false, 'P2-4：急停广播 unknown 绝不可报“已成功急停”');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('R3 第 1 组回归 [P0 Vault 双轨同 Nonce RBF / P1 1 ULP 容差 / P1 原子归档与冷启动兜底 / P2 时钟偏斜窗口]', async () => {
  // ---- 1) P0：Vault 双轨同 nonce RBF 按组核验不死锁、1 确认禁向死 nonce 广播 RBF、己方伴生 RBF replaced 不误报且精确保留/清理 cancelRequestedAt ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p0-vault-rbf-'));
    const OP_PK = '0x' + '81'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '82'.repeat(32)).address.toLowerCase();
    let nowSec = 1_802_000_000;
    let now = nowSec * 1000;
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
    world.holdFinality(true);
    world.setDeferReceipts(true);
    let duplicateCanonicalNonce0 = false;
    const wrappedRpc: RpcClient = {
      async request(method, params) {
        if (duplicateCanonicalNonce0 && method === 'eth_getTransactionReceipt') {
          const base = await world.rpc.request(method, params);
          if (base) return base;
          const reqHash = String(params[0]).toLowerCase();
          const latest = await world.rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string; hash: string };
          return {
            transactionHash: reqHash,
            from: OP_ADDR,
            status: '0x1',
            blockNumber: latest.number,
            blockHash: latest.hash,
          };
        }
        return world.rpc.request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) {
          try {
            out.push({ ok: true, result: await this.request(c.method, c.params) });
          } catch (error) {
            out.push({ ok: false, error: error instanceof RpcError ? error : new RpcError(-32000, String(error), undefined) });
          }
        }
        return out;
      },
    };
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now });
    const alerts: { category: string; text: string }[] = [];
    const logs: string[] = [];
    let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.965 });
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => wrappedRpc,
      now: () => now,
      sleep: async () => {},
      onAlert: (category, text) => alerts.push({ category, text }),
      log: line => logs.push(line),
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.start({
        requestId: 'r3-p0-start', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      const activeBuys = eng.stateView().activeOrders.filter(o => o.side === 'buy_apx');
      assert.equal(activeBuys.length, 3);
      const tier0 = activeBuys.find(o => o.tierIndex === 0)!;
      const tier1 = activeBuys.find(o => o.tierIndex === 1)!;

      // 1a) 先发普通单笔作废（nonce=0，未出块），再发紧急全撤触发同 nonce=0 高 Gas RBF，库内形成双轨 [tx0Orig, tx0Rbf]
      await eng.vaultInvalidateOrders({
        requestId: 'r3-p0-inv-0',
        confirmWallet: world.vaultAddress,
        mode: 'orders',
        orderUids: [tier0.orderUid],
      }, 's1');
      now += 1_000;
      await eng.emergencyCancel({ requestId: 'r3-p0-rbf-0' }, 's1');
      const dualNonce0 = eng.store.listPendingVaultTxs(world.vaultAddress);
      assert.equal(dualNonce0.length, 2);
      assert.deepEqual(dualNonce0.map(t => t.nonce), [0, 0]);

      // 1b) 仅挖 1 块（1 确认，latestNonce=1 > 0）：不注入任何 deploy_nonce，紧急 emergencyPause 绝不可向已消耗的死 nonce=0 广播 RBF！
      await world.minePending();
      world.setDeferReceipts(false);
      const callsBefore1Conf = world.broadcastVaultCalls.length;
      const alertsBefore1Conf = alerts.length;
      await assert.rejects(
        eng.vaultEmergencyPause({ requestId: 'r3-p0-ep-1conf-no-rbf', confirmWallet: world.vaultAddress }, 's1'),
        { status: 409, code: 'vault_tx_pending' },
      );
      assert.equal(world.broadcastVaultCalls.length, callsBefore1Conf, 'R3 P0：1 确认（latestNonce > targetRbfNonce）严禁向死 nonce 广播 RBF');
      assert.ok(
        alerts.slice(alertsBefore1Conf).some(a => a.category === 'apyx-fault' && a.text.includes('仅 1 确认')),
        'R3 P0：1 确认受阻须明确报等待下一块达到 >=2 确认',
      );

      // 1c) 推进 1 块使双轨 nonce=0 中胜出交易达 2 确认（另一笔落选交易无回执），测试同组出现 2 笔规范回执异常时拒绝绕过
      world.advanceBlock();
      duplicateCanonicalNonce0 = true;
      await assert.rejects(
        eng.vaultEmergencyPause({ requestId: 'r3-p0-ep-dup-receipt', confirmWallet: world.vaultAddress }, 's1'),
        { status: 409, code: 'vault_tx_pending' },
      );
      duplicateCanonicalNonce0 = false;

      // 1d) 正常双轨同 nonce=0 中恰好 1 笔达 >=2 确认且 latestNonce=1 > 0 -> 不再死锁，emergency_pause 顺利推进到 nonce=1！
      now += 1_000;
      const paused = await eng.vaultEmergencyPause({ requestId: 'r3-p0-ep-bypass-dual', confirmWallet: world.vaultAddress }, 's1');
      assert.equal(paused.status, 'halted');
      const pendingAfterBypass = eng.store.listPendingVaultTxs(world.vaultAddress);
      assert.equal(pendingAfterBypass.length, 3, '双轨 nonce=0 原单+RBF 仍在等 finalized，新 emergency_pause 以 nonce=1 发出');
      assert.deepEqual(pendingAfterBypass.map(t => t.nonce), [0, 0, 1]);
      assert.equal(pendingAfterBypass[2]!.kind, 'emergency_pause');

      // 1e) 同拍 finalized 收敛：tx0Orig（[tier0]，created_at 更早，replaced）与 tx0Rbf（[tier1, tier2]，confirmed）在同一次 tick 中对账 ->
      //     不误报 apyx-fault，未覆盖的 tier0 自动清 cancelRequestedAt 并补撤，次拍彻底收敛归零！
      await world.minePending();
      world.holdFinality(false);
      alerts.length = 0;
      now += 5_000;
      nowSec = Math.floor(now / 1000);
      world.setTimestamp(nowSec);
      snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
      await eng.tick();
      assert.equal(
        alerts.some(a => a.category === 'apyx-fault' && a.text.includes('同 nonce 被替换')),
        false,
        'R3 P0：己方伴生 RBF 成功替换绝不可误报 apyx-fault',
      );
      await eng.tick();
      assert.deepEqual(eng.store.listPendingVaultTxs(world.vaultAddress), []);

      // 1f) 精细核验全覆盖（bump_epoch）、部分覆盖（invalidate_orders）与外部替换：
      //     (i) 同 nonce=8 上 txEpoch(confirmed, bump_epoch) 替换 txInvAll(replaced, invalidate_orders([uidE])) -> 跳过 apyx-fault 且保留 uidE 的 cancelRequestedAt；
      //     (ii) 同 nonce=9 上 txWin(confirmed, 仅覆盖 uidA) 替换 txLose(replaced, 覆盖 uidA+uidB) -> 跳过 apyx-fault，uidA 保留 cancelRequestedAt，未覆盖的 uidB 清除 cancelRequestedAt；
      //     (iii) 同 nonce=10 上 txExt 被外部未知哈希替换（无己方 confirmed）-> 正常报 apyx-fault 并清除 cancelRequestedAt。
      const vt2 = nowSec + 300;
      const uidE = `0x${'e0'.repeat(32)}${world.vaultAddress.slice(2)}${vt2.toString(16).padStart(8, '0')}`;
      const uidA = `0x${'a1'.repeat(32)}${world.vaultAddress.slice(2)}${vt2.toString(16).padStart(8, '0')}`;
      const uidB = `0x${'b2'.repeat(32)}${world.vaultAddress.slice(2)}${vt2.toString(16).padStart(8, '0')}`;
      const uidC = `0x${'c3'.repeat(32)}${world.vaultAddress.slice(2)}${vt2.toString(16).padStart(8, '0')}`;
      for (const [ti, uid] of [[0, uidE], [0, uidA], [1, uidB], [2, uidC]] as const) {
        eng.store.insertCowOrder({
          orderUid: uid, mode: 'live', side: 'buy_apx', tierIndex: ti, positionId: null, owner: world.vaultAddress,
          binanceAccountKey: TEST_BINANCE_KEY,
          sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
          sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
          executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
          limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: vt2,
          status: 'canceling', createdAt: now, updatedAt: now, cancelRequestedAt: now, rolloverState: null,
          error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
          operatorAddress: OP_ADDR, vaultEpoch: '1',
        });
      }
      const epochWinHash = '0x' + '0e'.repeat(32);
      const epochLoseHash = '0x' + '0f'.repeat(32);
      const winHash = '0x' + '1a'.repeat(32);
      const loseHash = '0x' + '2b'.repeat(32);
      const extOrigHash = '0x' + '3c'.repeat(32);
      const extOtherHash = '0x' + '4d'.repeat(32);
      const epochWinRec = {
        txHash: epochWinHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'bump_epoch' as const,
        orderUids: [] as string[], nonce: 8, gasLimit: '100000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000',
        worstFeeWei: '300000000000000', status: 'sent' as const, blockNumber: null as number | null, blockHash: null as string | null,
        createdAt: now - 3_000, updatedAt: now - 2_500, error: null,
      };
      eng.store.insertVaultTx(epochWinRec);
      assert.equal(eng.store.updateVaultTx({
        ...epochWinRec, status: 'confirmed', blockNumber: 9, blockHash: fakeBlockHash(9), updatedAt: now - 2_000,
      }, true), true);
      eng.store.insertVaultTx({
        txHash: epochLoseHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
        orderUids: [uidE], nonce: 8, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'sent', blockNumber: null, blockHash: null,
        createdAt: now - 3_500, updatedAt: now - 3_500, error: null,
      });
      const winRec = {
        txHash: winHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders' as const,
        orderUids: [uidA], nonce: 9, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'sent' as const, blockNumber: null as number | null, blockHash: null as string | null,
        createdAt: now - 2_000, updatedAt: now - 1_500, error: null,
      };
      eng.store.insertVaultTx(winRec);
      assert.equal(eng.store.updateVaultTx({
        ...winRec, status: 'confirmed', blockNumber: 10, blockHash: fakeBlockHash(10), updatedAt: now - 1_000,
      }, true), true);
      // P1-D24：旧库未核实回执（receipt_recheck_at = 0）的 confirmed 记录不得被 listConfirmedVaultTxsByNonce 采信
      eng.store.insertVaultTx({
        txHash: '0x' + '9e'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'bump_epoch',
        orderUids: [], nonce: 10, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'confirmed', blockNumber: 11, blockHash: fakeBlockHash(11),
        createdAt: now - 1_500, updatedAt: now - 1_500, error: null,
      });
      assert.deepEqual(eng.store.listConfirmedVaultTxsByNonce(world.vaultAddress, OP_ADDR, 10), []);
      eng.store.insertVaultTx({
        txHash: loseHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
        orderUids: [uidA, uidB], nonce: 9, gasLimit: '100000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000',
        worstFeeWei: '300000000000000', status: 'sent', blockNumber: null, blockHash: null,
        createdAt: now - 1_000, updatedAt: now - 1_000, error: null,
      });
      eng.store.insertVaultTx({
        txHash: extOrigHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
        orderUids: [uidC], nonce: 10, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'sent', blockNumber: null, blockHash: null,
        createdAt: now - 500, updatedAt: now - 500, error: null,
      });
      // 用隔离的 finalized RPC 让 nonce=8 指向 epochWinHash，nonce=9 指向 winHash，nonce=10 指向外部 extOtherHash
      const partialRpc: RpcClient = {
        async request(method, params) {
          if (method === 'eth_chainId') return '0x1';
          if (method === 'eth_getBlockByNumber') {
            const tag = params[0];
            const includeTxs = Boolean(params[1]);
            const h = tag === 'finalized' || tag === 'latest' ? 11 : Number(BigInt(String(tag)));
            const base = { number: toQuantity(h), hash: fakeBlockHash(h), parentHash: fakeBlockHash(h - 1), timestamp: toQuantity(nowSec) };
            if (!includeTxs) return base;
            if (h === 9) return { ...base, transactions: [{ hash: epochWinHash, from: OP_ADDR, nonce: toQuantity(8) }] };
            if (h === 10) return { ...base, transactions: [{ hash: winHash, from: OP_ADDR, nonce: toQuantity(9) }] };
            if (h === 11) return { ...base, transactions: [{ hash: extOtherHash, from: OP_ADDR, nonce: toQuantity(10) }] };
            return { ...base, transactions: [] };
          }
          if (method === 'eth_getTransactionReceipt') return null;
          if (method === 'eth_getTransactionCount') {
            const h = Number(BigInt(String(params[1])));
            if (h >= 11) return toQuantity(11);
            if (h >= 10) return toQuantity(10);
            if (h >= 9) return toQuantity(9);
            return toQuantity(8);
          }
          if (method === 'eth_call') {
            const data = String((params[0] as { data?: string }).data ?? '');
            const targetHeight = Number(BigInt(data));
            return fakeBlockHash(targetHeight);
          }
          return world.rpc.request(method, params);
        },
        async batch(calls) {
          const out: RpcOutcome[] = [];
          for (const c of calls) {
            try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
            catch (error) { out.push({ ok: false, error: error instanceof RpcError ? error : new RpcError(-32000, String(error), undefined) }); }
          }
          return out;
        },
      };
      (eng as unknown as { customCreateRpcClient: () => RpcClient }).customCreateRpcClient = () => partialRpc;
      alerts.length = 0;
      await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
      assert.notEqual(eng.store.getCowOrder(uidE)?.cancelRequestedAt, null, '被己方 bump_epoch 全覆盖替换的 uidE 须保留 cancelRequestedAt');
      assert.notEqual(eng.store.getCowOrder(uidA)?.cancelRequestedAt, null, '已被己方 confirmed(txWin) 覆盖的 uidA 须保留 cancelRequestedAt');
      assert.equal(eng.store.getCowOrder(uidB)?.cancelRequestedAt, null, '未被己方 confirmed(txWin) 覆盖的 uidB 须清除 cancelRequestedAt 待重发');
      assert.equal(eng.store.getCowOrder(uidC)?.cancelRequestedAt, null, '被外部未知交易替换的 uidC 须清除 cancelRequestedAt');
      const replaceAlerts = alerts.filter(a => a.category === 'apyx-fault' && a.text.includes('同 nonce 被替换'));
      assert.equal(replaceAlerts.length, 1, '仅外部替换应发 apyx-fault，己方伴生 RBF 不误报');
      assert.ok(replaceAlerts[0]!.text.includes(extOrigHash.slice(0, 12)));
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P1：saveHedgeAndAccruePosition 1 ULP 舍入容差避免被去尾零字符串放大 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p1-ulp-slack-'));
    const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
    const now = 1_802_100_000_000;
    try {
      const mkPos = (id: string): ApyxPositionRecord => ({
        id, binanceAccountKey: TEST_BINANCE_KEY, mode: 'live', walletMode: 'eoa', vaultAddress: null,
        tradingAddress: TEST_ADDR, status: 'hedging', apxQtyRaw: (1500n * 10n ** 18n).toString(), apxSoldRaw: '0',
        entryUsdcRaw: '1500000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.99, exitAvgPriceUsd: null,
        anchorCrAtEntry: 0.99, hedgeRatio: 1.0, targetStrcQty: '1500.01', hedgedStrcQty: '0', unwoundStrcQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
        openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
      });

      // 2a) 去尾零后的异常大跌（prevFilled="100", prevAvg="100", nextFilled="101", nextAvg="97.1"）必须抛错拒收！
      const posReject = mkPos('pos-ulp-reject');
      store.insertPosition(posReject);
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-rej', binanceAccountKey: TEST_BINANCE_KEY, positionId: posReject.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99', qty: '101', filledQty: '100', avgPrice: '100',
        feeUsd: 5, status: 'unknown', remoteId: 'r-rej', sentAt: now, ackAt: now, error: null,
      }, now);
      assert.throws(
        () => store.saveHedgeAndAccruePosition({
          clientOrderId: 'apx-ulp-rej', binanceAccountKey: TEST_BINANCE_KEY, positionId: posReject.id, mode: 'live',
          role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
          orderType: 'LIMIT_IOC', limitPrice: '99', qty: '101', filledQty: '101', avgPrice: '97.1',
          feeUsd: 5.05, status: 'filled', remoteId: 'r-rej', sentAt: now, ackAt: now + 100, error: null,
        }, now + 100),
        /累计成交额冲突/,
        '去尾零字符串 "100" 绝不可把 ULP 容差放大到 $1.00 从而放行 97.1 的脏数据',
      );

      // 2b) 真实 4 位小数 1 ULP 舍入（1500 @ 100.0001 -> 1500.001 @ 100.0000，以及去尾零 "100"）必须正常通过！
      const posOk1 = mkPos('pos-ulp-ok-4dec');
      store.insertPosition(posOk1);
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-ok1', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOk1.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500', avgPrice: '100.0001',
        feeUsd: 75, status: 'unknown', remoteId: 'r-ok1', sentAt: now, ackAt: now, error: null,
      }, now);
      const rOk1 = store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-ok1', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOk1.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500.001', avgPrice: '100.0000',
        feeUsd: 75.01, status: 'filled', remoteId: 'r-ok1', sentAt: now, ackAt: now + 100, error: null,
      }, now + 100);
      assert.equal(rOk1.deltaQty, '0.001');
      assert.equal(store.getPosition(posOk1.id)?.hedgedStrcQty, '1500.001');
      assert.equal(store.getPosition(posOk1.id)?.hedgeAvgPrice, '100');

      // 2c) 去尾零 "100" -> "99.9999" 正常 4 位小数半 ULP 通过；但超出半 ULP（1500 @ 100.0002 -> 1500.001 @ 100）必须拒收
      const posOk2 = mkPos('pos-ulp-ok-stripped');
      store.insertPosition(posOk2);
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-ok2', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOk2.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500', avgPrice: '100',
        feeUsd: 75, status: 'unknown', remoteId: 'r-ok2', sentAt: now, ackAt: now, error: null,
      }, now);
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-ok2', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOk2.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500.001', avgPrice: '99.9999',
        feeUsd: 75.01, status: 'filled', remoteId: 'r-ok2', sentAt: now, ackAt: now + 100, error: null,
      }, now + 100);
      assert.equal(store.getPosition(posOk2.id)?.hedgeAvgPrice, '99.9999');

      const posOverHalf = mkPos('pos-ulp-over-half');
      store.insertPosition(posOverHalf);
      store.saveHedgeAndAccruePosition({
        clientOrderId: 'apx-ulp-oh', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOverHalf.id, mode: 'live',
        role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
        orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500', avgPrice: '100.0002',
        feeUsd: 75, status: 'unknown', remoteId: 'r-oh', sentAt: now, ackAt: now, error: null,
      }, now);
      assert.throws(
        () => store.saveHedgeAndAccruePosition({
          clientOrderId: 'apx-ulp-oh', binanceAccountKey: TEST_BINANCE_KEY, positionId: posOverHalf.id, mode: 'live',
          role: 'hedge', attempt: 1, symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false,
          orderType: 'LIMIT_IOC', limitPrice: '99.5', qty: '1500.01', filledQty: '1500.001', avgPrice: '100',
          feeUsd: 75.01, status: 'filled', remoteId: 'r-oh', sentAt: now, ackAt: now + 100, error: null,
        }, now + 100),
        /累计成交额冲突/,
        '超出 4 位小数半 ULP 上界（-0.20 > 0.15000005）必须抛错拒收',
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P1：archiveFinalizedProvisionalNegation 单事务原子化 + recoverInterruptedPositions 冷启动兜底恢复（买单/卖单任意崩溃半状态） ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p1-atomic-reorg-'));
    const nowSec = 1_802_200_000;
    const now = nowSec * 1000;
    const bnState = { now: () => now, bid: '100', ask: '100.1', shortQty: '5.00', longQty: '0' };
    const bn = makeFakeBinance(bnState);
    const cow = makeFakeCow();
    const rpc = makeFakeRpc({ blockTime: () => nowSec });
    const mkEng = () => new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => rpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    let eng = mkEng();
    try {
      await eng.setupWallet({ privateKey: TEST_PK });

      // 3a) 单事务原子方法直接核验：买单 + 卖单一次提交同步落盘 status/provisional_state/attention/halt_reason，且绝不卡死 hasActiveProvisionalOrderForPosition
      const buyUid1 = `0x${'d1'.repeat(32)}${TEST_ADDR.slice(2)}${(nowSec - 120).toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: buyUid1, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: nowSec - 120,
        status: 'open', createdAt: now - 300_000, updatedAt: now - 300_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      const buyClaim1 = eng.store.claimProvisionalBuyFill({
        orderUid: buyUid1, positionId: 'pos-atomic-buy', hedgeRatio: 1.0,
        executedSellRaw: '500000000', executedBuyRaw: (510n * 10n ** 18n).toString(),
        blockNumber: 100, blockHash: fakeBlockHash(100), updatedAt: now - 200_000,
      })!;
      eng.store.updatePosition({ ...buyClaim1.position, hedgedStrcQty: '5', hedgeAvgPrice: '100', status: 'provisional_hedged' });
      eng.store.markProvisionalHedged(buyUid1, buyClaim1.position.id, now - 190_000);
      eng.store.saveRuntimeIntent({
        version: 1,
        desiredStatus: 'running',
        mode: 'live',
        configRevision: 1,
        walletFingerprint: null,
        binanceAccountKey: TEST_BINANCE_KEY,
        updatedAt: now - 180_000,
      });
      const proof = { hash: fakeBlockHash(200), anchorHash: fakeBlockHash(200) };
      const atomicBuy = eng.store.archiveFinalizedProvisionalNegation(
        eng.store.getCowOrder(buyUid1)!, 'expired', proof, '主网 finalized 零成交', now,
      );
      assert.ok(atomicBuy);
      assert.equal(eng.store.getCowOrder(buyUid1)?.status, 'expired');
      assert.equal(eng.store.getCowOrder(buyUid1)?.provisionalState, 'reorg_reverted');
      assert.equal(eng.store.getPosition('pos-atomic-buy')?.status, 'attention');
      assert.ok(eng.store.getMeta('halt_reason')?.includes('主网 finalized 零成交'));
      assert.equal(eng.store.getRuntimeIntentRaw(), null, '原子归档重组否定必须同步清除 runtime_intent');
      assert.equal(eng.store.hasActiveProvisionalOrderForPosition('pos-atomic-buy'), false, 'reorg_reverted 绝不可卡死 hasActiveProvisionalOrderForPosition');

      // 模拟在 archiveFinalizedProvisionalNegation 后、异步平空前崩溃 -> 重启 recoverOnBoot 必须补平全部 5 STRC 孤儿空单！
      await eng.drain();
      eng = mkEng();
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.store.getPosition('pos-atomic-buy')?.unwoundStrcQty, '5', '重启兜底必须补清 reorg_reverted 买单的孤儿空单');
      assert.equal(eng.stateView().status, 'halted');
      // 清理第一仓，测残余半状态（已归档但仍残留 provisional_hedged 的买单 + 卖单）
      eng.store.updatePosition({ ...eng.store.getPosition('pos-atomic-buy')!, status: 'closed', closedAt: now });
      await eng.drain();

      // 3b) 模拟旧版/异常崩溃半状态：已归档 expired 买单残留 provisional_hedged + 5 STRC 空单未平 + 无 halt_reason
      bnState.shortQty = '5.00';
      eng = mkEng();
      eng.store.setMeta('halt_reason', null);
      const buyUid2 = `0x${'d2'.repeat(32)}${TEST_ADDR.slice(2)}${(nowSec - 100).toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: buyUid2, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: nowSec - 100,
        status: 'open', createdAt: now - 250_000, updatedAt: now - 250_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      const buyClaim2 = eng.store.claimProvisionalBuyFill({
        orderUid: buyUid2, positionId: 'pos-half-buy', hedgeRatio: 1.0,
        executedSellRaw: '500000000', executedBuyRaw: (510n * 10n ** 18n).toString(),
        blockNumber: 101, blockHash: fakeBlockHash(101), updatedAt: now - 200_000,
      })!;
      eng.store.updatePosition({ ...buyClaim2.position, hedgedStrcQty: '5', hedgeAvgPrice: '100', status: 'provisional_hedged' });
      eng.store.markProvisionalHedged(buyUid2, buyClaim2.position.id, now - 190_000);
      // 直接在 SQLite 注入崩溃半状态（status='expired', finalized_proof_version=1, provisional_state='provisional_hedged'）
      const rawDb1 = new DatabaseSync(join(dir, 'apyx-exec.sqlite'));
      rawDb1.prepare(`UPDATE apyx_cow_orders SET status = 'expired', finalized_proof_version = 1 WHERE order_uid = ?`).run(buyUid2);
      rawDb1.close();
      await eng.drain();

      eng = mkEng();
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.store.getCowOrder(buyUid2)?.provisionalState, 'reorg_reverted', '冷启动兜底须将已归档残留买单转为 reorg_reverted');
      assert.equal(eng.store.getPosition('pos-half-buy')?.unwoundStrcQty, '5', '冷启动兜底须平清半状态买单孤儿空单');
      assert.equal(eng.store.getPosition('pos-half-buy')?.status, 'attention');
      assert.equal(eng.stateView().status, 'halted');
      assert.equal(eng.store.hasActiveProvisionalOrderForPosition('pos-half-buy'), false);
      eng.store.updatePosition({ ...eng.store.getPosition('pos-half-buy')!, status: 'closed', closedAt: now });
      await eng.drain();

      // 3c) 模拟卖单崩溃半状态：canceled 卖单残留 provisional_hedged + 仓位仍 hedged -> 重启自动转 reorg_reverted、标 attention、停机，且不卡死 hasActiveProvisionalOrderForPosition
      //     以及另测卖单已 reorg_reverted 但仓位未标 attention 的半状态同样闭环！
      bnState.shortQty = '0';
      eng = mkEng();
      eng.store.setMeta('halt_reason', null);
      const posSellHalf = heldApxPosition('pos-half-sell', now);
      eng.store.insertPosition({ ...posSellHalf, status: 'hedged', targetStrcQty: '3.90', hedgedStrcQty: '3.90', unwoundStrcQty: '3.90' });
      recordProvenBuy(eng, posSellHalf.id, now);
      const sellUidHalf = `0x${'d3'.repeat(32)}${TEST_ADDR.slice(2)}${(nowSec - 90).toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: sellUidHalf, mode: 'live', side: 'sell_apx', tierIndex: null, positionId: posSellHalf.id, owner: TEST_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.apxUsd.toLowerCase(), buyToken: APYX_CONTRACTS.usdc.toLowerCase(),
        sellAmountRaw: posSellHalf.apxQtyRaw, buyAmountRaw: '950000000',
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.99, anchorCrAtCreate: 0.99, discountPct: null, validTo: nowSec - 90,
        status: 'open', createdAt: now - 200_000, updatedAt: now - 200_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'eoa', vaultAddress: null, signingScheme: 'eip712', operatorAddress: TEST_ADDR, vaultEpoch: null,
      });
      eng.store.claimProvisionalSellFill({
        orderUid: sellUidHalf, executedSellRaw: posSellHalf.apxQtyRaw, executedBuyRaw: '950000000',
        blockNumber: 102, blockHash: fakeBlockHash(102), updatedAt: now - 150_000,
      });
      eng.store.markProvisionalHedged(sellUidHalf, null, now - 140_000);
      const rawDb2 = new DatabaseSync(join(dir, 'apyx-exec.sqlite'));
      rawDb2.prepare(`UPDATE apyx_cow_orders SET status = 'canceled', finalized_proof_version = 1 WHERE order_uid = ?`).run(sellUidHalf);
      rawDb2.close();
      await eng.drain();

      eng = mkEng();
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.store.getCowOrder(sellUidHalf)?.provisionalState, 'reorg_reverted');
      assert.equal(eng.store.getPosition(posSellHalf.id)?.status, 'attention');
      assert.match(eng.store.getPosition(posSellHalf.id)?.attentionReason ?? '', /裸多/);
      assert.equal(eng.stateView().status, 'halted');
      assert.equal(eng.store.hasActiveProvisionalOrderForPosition(posSellHalf.id), false, '卖单转 reorg_reverted 后绝不可阻塞人工结仓');
      // 另测：已 reorg_reverted 但仓位意外仍为 hedged 的半状态
      eng.store.updatePosition({ ...eng.store.getPosition(posSellHalf.id)!, status: 'hedged', attentionReason: null });
      eng.store.setMeta('halt_reason', null);
      await eng.drain();
      eng = mkEng();
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(eng.store.getPosition(posSellHalf.id)?.status, 'attention', '已 reorg_reverted 卖单的活跃仓位须被重启兜底标 attention');
      assert.equal(eng.stateView().status, 'halted');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 4) P2：computeOrderWindowSec 正/负时钟偏斜边界 + 买单显式跳过日志 + 卖单抛 409 order_window_invalid ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p2-clock-skew-'));
    const OP_PK = '0x' + '83'.repeat(32);
    const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
    const OWNER_ADDR = new Wallet('0x' + '84'.repeat(32)).address.toLowerCase();
    const nowSec = 1_802_300_000;
    const now = nowSec * 1000;
    const world = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR,
      operatorAddr: OP_ADDR,
      nowSec: nowSec - 50,
    });
    const cow = makeFakeCow();
    const bnState = { now: () => now, bid: '100', ask: '100.1', shortQty: '0' };
    const bn = makeFakeBinance(bnState);
    const logs: string[] = [];
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.99 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => world.rpc,
      now: () => now,
      sleep: async () => {},
      log: line => logs.push(line),
    });
    try {
      const fn = (eng as unknown as {
        computeOrderWindowSec: (
          n: number, c: typeof DEFAULT_APYX_EXEC_CONFIG,
          v: { maxOrderDuration: number }, w: { blockTimestamp: number; checkedAt: number },
        ) => { validTo: number; validFrom: number; hasEstBlock: boolean; estBlockSec: number; invalidReason: string | null };
      }).computeOrderWindowSec.bind(eng);

      // 4a) 负偏斜（本机慢 50s：estBlockSec = nowSec + 50，maxDur = 60）：refSec=estBlockSec 不被 nowSec 拖低 validFrom，不签链上过期单
      const wNeg = fn(nowSec, { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120 }, { maxOrderDuration: 60 }, {
        blockTimestamp: (nowSec + 50) * 1000, checkedAt: nowSec * 1000,
      });
      assert.equal(wNeg.hasEstBlock, true);
      assert.equal(wNeg.estBlockSec, nowSec + 50);
      assert.equal(wNeg.validFrom, nowSec + 40);
      assert.ok(wNeg.validFrom <= wNeg.estBlockSec);
      assert.equal(wNeg.validTo, nowSec + 100);
      assert.ok(wNeg.validTo > wNeg.estBlockSec + 10);
      assert.equal(wNeg.invalidReason, null);

      // 4b) 负偏斜但链上剩余窗口 <= 10s（estBlockSec = nowSec + 55，orderTtlSec = 60 -> validTo = nowSec + 60 <= estBlockSec + 10）-> 标 invalidReason
      const wNegShort = fn(nowSec, { ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 60 }, { maxOrderDuration: 120 }, {
        blockTimestamp: (nowSec + 55) * 1000, checkedAt: nowSec * 1000,
      });
      assert.ok(wNegShort.invalidReason !== null && wNegShort.invalidReason.includes('链上剩余窗口不足'));

      // 4c) 实盘买单与退出卖单端到端：Vault maxOrderDuration=60 且链上块时间落后本机 50s（validTo = nowSec + 10，TTL=10s < 60s）
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.start({
        requestId: 'r3-p2-start', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      // 模拟链上金库收紧 maxOrderDuration=60 且 orderTtlSec=60，加上链上块时间落后本机 50s -> 剩余 TTL=10s < 60s
      world.setGuardConfig({ ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, maxOrderDuration: 60 });
      (eng as unknown as { configState: { config: typeof DEFAULT_APYX_EXEC_CONFIG } }).configState.config = {
        ...DEFAULT_APYX_EXEC_CONFIG,
        orderTtlSec: 60,
      };
      (eng as unknown as { lastWalletPollAt: number }).lastWalletPollAt = 0;
      logs.length = 0;
      const postsBeforeBuy = cow.postCalls;
      await eng.tick();
      assert.equal(cow.postCalls, postsBeforeBuy, 'R3 P2：有效窗口不足时买单路径必须跳过发单');
      assert.ok(logs.some(l => l.includes('跳过第 0 档 CoW 买单') && l.includes('订单有效窗口不足')), 'R3 P2：买单路径跳过须记录明确原因');

      // 恢复标准配置 orderTtlSec=180，退出卖单路径必须抛出明确 ContractError(409, 'order_window_invalid') 而非 signVaultCowOrder 原始白名单异常
      (eng as unknown as { configState: { config: typeof DEFAULT_APYX_EXEC_CONFIG } }).configState.config = {
        ...DEFAULT_APYX_EXEC_CONFIG,
      };
      const posExit = heldApxPosition('pos-r3-p2-exit', now);
      bnState.shortQty = '3.90';
      await world.mintApxToVault(BigInt(posExit.apxQtyRaw));
      eng.store.insertPosition({
        ...posExit,
        walletMode: 'vault',
        vaultAddress: world.vaultAddress,
        tradingAddress: world.vaultAddress,
        status: 'hedged',
        targetStrcQty: '3.90',
        hedgedStrcQty: '3.90',
      });
      const buyForExit = `0x${'e9'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec - 600).toString(16).padStart(8, '0')}`;
      eng.store.insertCowOrder({
        orderUid: buyForExit, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: posExit.id, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: posExit.entryUsdcRaw, buyAmountRaw: posExit.apxQtyRaw,
        executedSellRaw: posExit.entryUsdcRaw, executedBuyRaw: posExit.apxQtyRaw, accountedApxRaw: posExit.apxQtyRaw,
        limitPriceUsd: 0.95, anchorCrAtCreate: 0.99, discountPct: 4, validTo: nowSec - 600,
        status: 'filled', createdAt: now - 700_000, updatedAt: now - 600_000, cancelRequestedAt: null, rolloverState: null,
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
      eng.store.confirmCowArchive(eng.store.getCowOrder(buyForExit)!, 'filled', { hash: fakeBlockHash(10), anchorHash: fakeBlockHash(10) }, now - 500_000);
      await assert.rejects(
        eng.unwindPosition({ requestId: 'r3-p2-exit-window', positionId: posExit.id }, 's1'),
        { status: 409, code: 'order_window_invalid' },
        'R3 P2：退出卖单窗口非法时必须抛出明确 ContractError(409, order_window_invalid)',
      );
      assert.equal(cow.postCalls, postsBeforeBuy, '窗口非法时绝不可向 CoW 提交卖单');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('R3 Round-2 回归 [P1-2]：reconcilePendingVaultTxs 第二阶段命中仍在 pending 己方伴生 RBF 时暂缓结清，伴生落库 confirmed/reverted 后下一拍统一收敛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-r2-p12-defer-sib-'));
  const OP_PK = '0x' + '85'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '86'.repeat(32)).address.toLowerCase();
  const nowSec = 1_803_000_000;
  const now = nowSec * 1000;
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now });
  const alerts: { category: string; text: string }[] = [];
  const logs: string[] = [];
  const snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.965 });
  const eng = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (category, text) => alerts.push({ category, text }),
    log: line => logs.push(line),
  });

  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await eng.recoverOnBoot(new AbortController().signal);

    const vt = nowSec + 300;
    const uidA = `0x${'d1'.repeat(32)}${world.vaultAddress.slice(2)}${vt.toString(16).padStart(8, '0')}`;
    const uidB = `0x${'d2'.repeat(32)}${world.vaultAddress.slice(2)}${vt.toString(16).padStart(8, '0')}`;
    for (const [ti, uid] of [[0, uidA], [1, uidB]] as const) {
      eng.store.insertCowOrder({
        orderUid: uid, mode: 'live', side: 'buy_apx', tierIndex: ti, positionId: null, owner: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '500000000', buyAmountRaw: (510n * 10n ** 18n).toString(),
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.98, anchorCrAtCreate: 0.99, discountPct: 1, validTo: vt,
        status: 'canceling', createdAt: now - 5_000, updatedAt: now - 5_000, cancelRequestedAt: now - 5_000, rolloverState: null,
        error: null, walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271',
        operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
    }

    // 场景 A：nonce=12 原 invalidate_orders(txOrig12) 命中仍在 pending 的己方伴生 bump_epoch(txRbf12)，次拍 txRbf12 落库 confirmed
    // 场景 B：nonce=13 原 invalidate_orders(txOrig13) 命中仍在 pending 的己方伴生 invalidate_orders(txRbf13)，次拍 txRbf13 落库 reverted
    const txOrig12 = '0x' + 'b1'.repeat(32);
    const txRbf12 = '0x' + 'b2'.repeat(32);
    const txOrig13 = '0x' + 'b3'.repeat(32);
    const txRbf13 = '0x' + 'b4'.repeat(32);
    eng.store.insertVaultTx({
      txHash: txOrig12, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
      orderUids: [uidA], nonce: 12, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
      worstFeeWei: '200000000000000', status: 'sent', blockNumber: null, blockHash: null,
      createdAt: now - 4_000, updatedAt: now - 4_000, error: null,
    });
    eng.store.insertVaultTx({
      txHash: txRbf12, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'bump_epoch',
      orderUids: [], nonce: 12, gasLimit: '100000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000',
      worstFeeWei: '300000000000000', status: 'sent', blockNumber: null, blockHash: null,
      createdAt: now - 3_000, updatedAt: now - 3_000, error: null,
    });
    eng.store.insertVaultTx({
      txHash: txOrig13, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
      orderUids: [uidB], nonce: 13, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
      worstFeeWei: '200000000000000', status: 'sent', blockNumber: null, blockHash: null,
      createdAt: now - 2_000, updatedAt: now - 2_000, error: null,
    });
    eng.store.insertVaultTx({
      txHash: txRbf13, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
      orderUids: [uidB], nonce: 13, gasLimit: '100000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000',
      worstFeeWei: '300000000000000', status: 'sent', blockNumber: null, blockHash: null,
      createdAt: now - 1_000, updatedAt: now - 1_000, error: null,
    });

    let siblingReady = false;
    const stagedRpc: RpcClient = {
      async request(method, params) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = params[0];
          const includeTxs = Boolean(params[1]);
          const h = tag === 'finalized' || tag === 'latest' ? 20 : Number(BigInt(String(tag)));
          const base = { number: toQuantity(h), hash: fakeBlockHash(h), parentHash: fakeBlockHash(h - 1), timestamp: toQuantity(nowSec) };
          if (!includeTxs) return base;
          if (h === 18) return { ...base, transactions: [{ hash: txRbf12, from: OP_ADDR, nonce: toQuantity(12) }] };
          if (h === 19) return { ...base, transactions: [{ hash: txRbf13, from: OP_ADDR, nonce: toQuantity(13) }] };
          return { ...base, transactions: [] };
        }
        if (method === 'eth_getTransactionReceipt') {
          const reqHash = String(params[0]).toLowerCase();
          if (reqHash === txRbf12 || reqHash === txRbf13) {
            if (!siblingReady) throw new RpcError(-32000, 'transient sibling receipt rpc error', method);
            const h = reqHash === txRbf12 ? 18 : 19;
            return {
              transactionHash: reqHash,
              from: OP_ADDR,
              status: reqHash === txRbf12 ? '0x1' : '0x0',
              blockNumber: toQuantity(h),
              blockHash: fakeBlockHash(h),
              gasUsed: '0xc350',
              effectiveGasPrice: '0xb2d05e00',
            };
          }
          return null;
        }
        if (method === 'eth_getBlockReceipts') {
          if (!siblingReady) throw new RpcError(-32000, 'transient block receipts error', method);
          const h = Number(BigInt(String(params[0])));
          if (h === 18) {
            return [{
              transactionHash: txRbf12, from: OP_ADDR, status: '0x1',
              blockNumber: toQuantity(18), blockHash: fakeBlockHash(18), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
            }];
          }
          if (h === 19) {
            return [{
              transactionHash: txRbf13, from: OP_ADDR, status: '0x0',
              blockNumber: toQuantity(19), blockHash: fakeBlockHash(19), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
            }];
          }
          return [];
        }
        if (method === 'eth_getTransactionCount') {
          const h = Number(BigInt(String(params[1])));
          if (h >= 19) return toQuantity(14);
          if (h >= 18) return toQuantity(13);
          return toQuantity(12);
        }
        if (method === 'eth_call') {
          const to = String((params[0] as { to?: string }).to ?? '').toLowerCase();
          if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') {
            const data = String((params[0] as { data?: string }).data ?? '');
            return fakeBlockHash(Number(BigInt(data)));
          }
        }
        return world.rpc.request(method, params);
      },
      async batch(calls) {
        const out: RpcOutcome[] = [];
        for (const c of calls) {
          try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
          catch (error) { out.push({ ok: false, error: error instanceof RpcError ? error : new RpcError(-32000, String(error), undefined) }); }
        }
        return out;
      },
    };
    (eng as unknown as { customCreateRpcClient: () => RpcClient }).customCreateRpcClient = () => stagedRpc;

    // 第 1 拍：txOrig12/txOrig13 返回 replaced（指向 txRbf12/txRbf13），但伴生 txRbf12/txRbf13 遇瞬态异常仍留 pending -> 必须暂缓结清！
    alerts.length = 0;
    logs.length = 0;
    await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
    const pendingAfterTick1 = eng.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(pendingAfterTick1.length, 4, '伴生 RBF 仍在 pending 时，原交易与伴生交易须全部保留 pending 暂缓结清');
    assert.notEqual(eng.store.getCowOrder(uidA)?.cancelRequestedAt, null, '暂缓期间绝不可清除 uidA 的 cancelRequestedAt');
    assert.notEqual(eng.store.getCowOrder(uidB)?.cancelRequestedAt, null, '暂缓期间绝不可清除 uidB 的 cancelRequestedAt');
    assert.equal(alerts.filter(a => a.category === 'apyx-fault').length, 0, '暂缓期间绝不可误发 apyx-fault');
    assert.ok(logs.some(l => l.includes('仍在 pending，暂缓本拍结清')), '暂缓结清时须记录明确日志');

    // 第 2 拍：伴生 txRbf12 落库 confirmed，txRbf13 落库 reverted -> 两对均统一收敛！
    siblingReady = true;
    alerts.length = 0;
    await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
    assert.deepEqual(eng.store.listPendingVaultTxs(world.vaultAddress), [], '第 2 拍后 4 笔 Vault 交易须全部收敛结清');
    const recent = eng.store.listRecentVaultTxs(10, world.vaultAddress);
    const byHash = new Map(recent.map(r => [r.txHash.toLowerCase(), r]));
    assert.equal(byHash.get(txRbf12)?.status, 'confirmed');
    assert.equal(byHash.get(txOrig12)?.status, 'replaced');
    assert.match(byHash.get(txOrig12)?.error ?? '', /已被己方同 nonce 交易 bump_epoch/);
    assert.notEqual(eng.store.getCowOrder(uidA)?.cancelRequestedAt, null, 'txRbf12(bump_epoch) 确认后须保留 uidA 的 cancelRequestedAt');
    assert.equal(
      alerts.some(a => a.text.includes(txOrig12.slice(0, 12))),
      false,
      'txOrig12 被己方已确认 bump_epoch 替换不得发 apyx-fault',
    );
    assert.equal(byHash.get(txRbf13)?.status, 'reverted');
    assert.equal(byHash.get(txOrig13)?.status, 'replaced');
    assert.equal(eng.store.getCowOrder(uidB)?.cancelRequestedAt, null, '伴生 txRbf13 最终回滚后须清除 uidB 的 cancelRequestedAt 待重发');
    assert.ok(
      alerts.some(a => a.category === 'apyx-fault' && a.text.includes(txRbf13.slice(0, 12))),
      '伴生 txRbf13 回滚须正常触发 apyx-fault',
    );
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 回归 [P2-2]：多 nonce 待终局场景下 executeVaultOperatorTx 对最高卡顿 nonce 放开应急同 nonce RBF，并在低 nonce 未通过或最高 nonce 已消费/有回执时严格阻断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-r2-p22-multi-nonce-rbf-'));
  const OP_PK = '0x' + '87'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '88'.repeat(32)).address.toLowerCase();
  let nowSec = 1_804_000_000;
  let now = nowSec * 1000;
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
  world.holdFinality(true);
  world.setDeferReceipts(true);
  let dupNonce0Receipt = false;
  let overrideLatestNonce: number | null = null;
  const wrappedRpc: RpcClient = {
    async request(method, params) {
      if (overrideLatestNonce !== null && method === 'eth_getTransactionCount' && params[1] === 'latest') {
        return toQuantity(overrideLatestNonce);
      }
      if (dupNonce0Receipt && method === 'eth_getTransactionReceipt') {
        const base = await world.rpc.request(method, params);
        if (base) return base;
        const reqHash = String(params[0]).toLowerCase();
        const latest = await world.rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string; hash: string };
        return {
          transactionHash: reqHash,
          from: OP_ADDR,
          status: '0x1',
          blockNumber: latest.number,
          blockHash: latest.hash,
        };
      }
      return world.rpc.request(method, params);
    },
    async batch(calls) {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
        catch (error) { out.push({ ok: false, error: error instanceof RpcError ? error : new RpcError(-32000, String(error), undefined) }); }
      }
      return out;
    },
  };
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now });
  const alerts: { category: string; text: string }[] = [];
  const logs: string[] = [];
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.965 });
  const eng = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => wrappedRpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (category, text) => alerts.push({ category, text }),
    log: line => logs.push(line),
  });

  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await eng.recoverOnBoot(new AbortController().signal);
    await eng.start({
      requestId: 'r2-p22-start', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng.tick();
    const activeBuys = eng.stateView().activeOrders.filter(o => o.side === 'buy_apx');
    assert.equal(activeBuys.length, 3);
    const tier0 = activeBuys.find(o => o.tierIndex === 0)!;
    const tier1 = activeBuys.find(o => o.tierIndex === 1)!;

    // 1) 在 nonce=0 上构造双轨 RBF（tx0Orig + tx0Rbf）并先只挖 1 块（1 确认，latestNonce=1），同时手动插入一笔尚未落块的 nonce=1 交易
    await eng.vaultInvalidateOrders({
      requestId: 'r2-p22-inv-0', confirmWallet: world.vaultAddress, mode: 'orders', orderUids: [tier0.orderUid],
    }, 's1');
    now += 1_000;
    await eng.emergencyCancel({ requestId: 'r2-p22-rbf-0' }, 's1');
    await world.minePending();
    world.setDeferReceipts(false);
    // 手动模拟 nonce=1 已发出但卡在内存池（无链尖回执），此时 pendingForOp 跨越 nonce=[0, 1] 且 nonce=0 仅 1 确认
    now += 1_000;
    const stuckNonce1Hash = '0x' + 'c9'.repeat(32);
    eng.store.insertVaultTx({
      txHash: stuckNonce1Hash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
      orderUids: [tier1.orderUid], nonce: 1, gasLimit: '150000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
      worstFeeWei: '300000000000000', status: 'sent', blockNumber: null, blockHash: null,
      createdAt: now, updatedAt: now, error: null,
    });

    // 2) 阻断 1：低 nonce=0 仅 1 确认（未通过 bypass），即使最高 nonce=1 未落块也必须严格阻断！
    const callsBeforeBlocked1 = world.broadcastVaultCalls.length;
    await assert.rejects(
      eng.vaultEmergencyPause({ requestId: 'r2-p22-ep-low-1conf', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    assert.equal(world.broadcastVaultCalls.length, callsBeforeBlocked1, '低 nonce 未达 >=2 确认时严禁对最高 nonce 发起 RBF');

    // 3) 推进 1 块使 nonce=0 达 >=2 确认，但测试低 nonce 组出现 2 笔规范回执异常时仍严格阻断！
    world.advanceBlock();
    dupNonce0Receipt = true;
    await assert.rejects(
      eng.vaultEmergencyPause({ requestId: 'r2-p22-ep-low-dup', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    dupNonce0Receipt = false;
    assert.equal(world.broadcastVaultCalls.length, callsBeforeBlocked1, '低 nonce 组出现异常双回执时严禁放行最高 nonce RBF');

    // 4) 阻断 2：低 nonce=0 已 >=2 确认，但最高 nonce=1 已被链上消耗（latestNonce=2 > 1）-> 严禁向死 nonce 广播 RBF！
    overrideLatestNonce = 2;
    await assert.rejects(
      eng.vaultEmergencyPause({ requestId: 'r2-p22-ep-max-consumed', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    overrideLatestNonce = null;
    assert.equal(world.broadcastVaultCalls.length, callsBeforeBlocked1, '最高 nonce 已消耗（latestNonce > maxNonce）时严禁广播 RBF');

    // 5) 放行路径：低 nonce=0 双轨恰好 1 笔达 >=2 确认且 latestNonce=1 > 0，最高 nonce=1 无链尖回执且 latestNonce=1 <= 1 ->
    //    允许对最高 nonce=1 发起 emergency_pause 同 nonce 高 Gas RBF（>=1.25x），并排除低 nonce 组 + 目标 nonce 组全部哈希！
    world.setDeferReceipts(true);
    now += 1_000;
    const paused = await eng.vaultEmergencyPause({ requestId: 'r2-p22-ep-multi-rbf', confirmWallet: world.vaultAddress }, 's1');
    assert.equal(paused.status, 'halted');
    const pendingAfterRbf = eng.store.listPendingVaultTxs(world.vaultAddress);
    assert.equal(pendingAfterRbf.length, 4, '应保留 nonce=0 双轨与 nonce=1 原交易及新 emergency_pause RBF');
    assert.deepEqual(pendingAfterRbf.map(t => t.nonce), [0, 0, 1, 1]);
    const epRbfTx = pendingAfterRbf[3]!;
    assert.equal(epRbfTx.kind, 'emergency_pause');
    assert.equal(epRbfTx.nonce, 1);
    assert.ok(BigInt(epRbfTx.maxFeePerGas) >= 2_500_000_000n, '同 nonce RBF maxFeePerGas 须 >= 1.25x（2.5 gwei）');
    assert.ok(BigInt(epRbfTx.maxPriorityFeePerGas) >= 1_250_000_000n, '同 nonce RBF maxPriorityFeePerGas 须 >= 1.25x（1.25 gwei）');
    assert.ok(logs.some(l => l.includes('低 nonce [0] 均已 >=2 确认') && l.includes('最高 nonce=1 尚未落块')));

    // 6) 阻断 3：把 nonce=1 挖进 1 块（1 确认，latestNonce=2 > 1，有链尖回执）-> 再次发起应急急停必须严格阻断，严禁向已有回执的最高 nonce 发 RBF！
    await world.minePending();
    world.setDeferReceipts(false);
    const callsAfterMine1 = world.broadcastVaultCalls.length;
    await assert.rejects(
      eng.vaultEmergencyPause({ requestId: 'r2-p22-ep-max-1conf', confirmWallet: world.vaultAddress }, 's1'),
      { status: 409, code: 'vault_tx_pending' },
    );
    assert.equal(world.broadcastVaultCalls.length, callsAfterMine1, '最高 nonce 已有 1 确认链尖回执时严禁广播 RBF');

    // 7) 解除 finality 冻结，验证两代双轨 pending 交易可完整收敛归零
    world.holdFinality(false);
    now += 5_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await eng.tick();
    await eng.tick();
    assert.deepEqual(eng.store.listPendingVaultTxs(world.vaultAddress), [], '最终化后多 nonce 双轨交易应全部收敛归零');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧版 apyx-wallet.json（cc48fa18 前格式）：严格拒载、给清晰脱敏迁移提示并支持受控清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-legacy-wallet-'));
  const secretPk = '0x' + 'ab'.repeat(32);
  const secretRpc = 'https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_KEY_12345';
  try {
    writeFileSync(join(dir, APYX_WALLET_FILE), JSON.stringify({
      mode: 'vault',
      operatorPrivateKey: secretPk,
      vaultAddress: '0x1111111111111111111111111111111111111111',
      expectedOwner: '0x2222222222222222222222222222222222222222',
      creationTxHash: '0x' + 'cd'.repeat(32),
      rpcUrl: secretRpc,
    }));

    const now = 1_800_000_000_000;
    const engine = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      log: () => {},
    });
    try {
      const view = engine.stateView();
      assert.equal(view.wallet.configured, false, '旧版金库配置必须保持 fail-closed 拒载');
      assert.equal(view.wallet.filePresent, true, 'stateView 须告知磁盘存在无效钱包文件以便页面展示清理入口');
      assert.equal(view.wallet.invalidFilePresent, true, '无效钱包文件须标记 invalidFilePresent=true');
      assert.ok(view.wallet.error?.includes('旧版 Apyx Vault'), `期望旧版提示，实际：${view.wallet.error}`);
      assert.equal(view.wallet.error?.includes(secretPk), false, '错误提示绝不得泄露私钥');
      assert.equal(view.wallet.error?.includes('SUPER_SECRET_KEY'), false, '错误提示绝不得泄露 RPC 密钥');

      // 错误确认口令拒绝清除
      await assert.rejects(
        () => engine.resetWallet({ confirm: '0x1111111111111111111111111111111111111111' }),
        { status: 400, code: 'confirm_mismatch' },
      );
      assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), true);

      // 显式确认口令清除无效旧文件
      const cleared = await engine.resetWallet({ confirm: 'REMOVE_INVALID_WALLET' });
      assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false);
      assert.equal(cleared.wallet.configured, false);
      assert.equal(cleared.wallet.filePresent, false);
      assert.equal(cleared.wallet.invalidFilePresent, false);
      assert.equal(cleared.wallet.error, null);

      // 文件已清除后再次调用仍按无钱包 409 处理
      await assert.rejects(
        () => engine.resetWallet({ confirm: 'REMOVE_INVALID_WALLET' }),
        { status: 409, code: 'wallet_missing' },
      );
    } finally {
      await engine.drain();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('resetWallet 失败路径：磁盘为有效未加载钱包或存在活跃实盘持仓时拒绝 REMOVE_INVALID_WALLET 且不删文件', async () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-valid-unloaded-wallet-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-invalid-wallet-open-pos-'));
  const validVaultFile = {
    mode: 'vault',
    operatorPrivateKey: '0x' + '11'.repeat(32),
    vaultAddress: '0x3333333333333333333333333333333333333333',
    expectedCodeHash: '0x' + '44'.repeat(32),
    domainName: 'CustomVaultDomain',
    domainVersion: '1',
    expectedOwner: '0x2222222222222222222222222222222222222222',
  };
  try {
    // 场景 A：启动时无钱包文件，之后外部直接写入有效通用金库文件；
    // 此时 !this.wallet && filePresent 为真，但 invalidFilePresent=false，必须拒绝 REMOVE_INVALID_WALLET 且保留有效文件
    const now = 1_800_000_000_000;
    const eng1 = new ApyxExecEngine({
      dataDir: dir1,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      log: () => {},
    });
    try {
      writeFileSync(join(dir1, APYX_WALLET_FILE), JSON.stringify(validVaultFile));
      const v1 = eng1.stateView();
      assert.equal(v1.wallet.configured, false);
      assert.equal(v1.wallet.filePresent, true);
      assert.equal(v1.wallet.invalidFilePresent, false, '未加载的有效钱包文件不得标记 invalidFilePresent');
      await assert.rejects(
        () => eng1.resetWallet({ confirm: 'REMOVE_INVALID_WALLET' }),
        { status: 409, code: 'wallet_changed' },
      );
      assert.equal(existsSync(join(dir1, APYX_WALLET_FILE)), true, '有效钱包文件绝不得被绕过地址确认删除');
    } finally {
      await eng1.drain();
    }

    // 场景 B：磁盘为旧版无效钱包文件，但存在活跃实盘持仓 -> 必须拦截 409 open_positions 且不删文件
    writeFileSync(join(dir2, APYX_WALLET_FILE), JSON.stringify({
      mode: 'vault',
      operatorPrivateKey: '0x' + 'ab'.repeat(32),
      vaultAddress: '0x1111111111111111111111111111111111111111',
      expectedOwner: '0x2222222222222222222222222222222222222222',
    }));
    const eng2 = new ApyxExecEngine({
      dataDir: dir2,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      log: () => {},
    });
    try {
      eng2.store.insertPosition({
        id: 'pos-live-open-1',
        mode: 'live',
        walletMode: 'vault',
        vaultAddress: '0x1111111111111111111111111111111111111111',
        tradingAddress: '0x1111111111111111111111111111111111111111',
        status: 'hedged',
        apxQtyRaw: '1000000000000000000000',
        apxSoldRaw: '0',
        entryUsdcRaw: '950000000',
        exitUsdcRaw: '0',
        entryAvgPriceUsd: 0.95,
        exitAvgPriceUsd: null,
        anchorCrAtEntry: 0.96,
        hedgeRatio: 1,
        targetStrcQty: '10',
        hedgedStrcQty: '10',
        unwoundStrcQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsd: 0,
        realizedPnlUsd: null,
        openedAt: now - 60_000,
        closedAt: null,
        updatedAt: now - 60_000,
        attentionReason: null,
      });
      assert.equal(eng2.stateView().wallet.invalidFilePresent, true);
      await assert.rejects(
        () => eng2.resetWallet({ confirm: 'REMOVE_INVALID_WALLET' }),
        { status: 409, code: 'open_positions' },
      );
      assert.equal(existsSync(join(dir2, APYX_WALLET_FILE)), true, '存在活跃实盘持仓时不得删除无效钱包文件');
    } finally {
      await eng2.drain();
    }
  } finally {
    rmSync(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('观察会话 tick 对账历史实盘 Kyber 撤单窗口的迟到成交，仅用原金库和原账户对冲', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-observe-kyber-fill-'));
  const now = 1_805_000_000_000;
  const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000, vaultVersion: 3 });
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const cow = makeFakeCow();
  const hashes: string[] = [];
  let fillHeight = 0;
  const rpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_getLogs') {
        const f = params[0] as { address?: string; topics?: Array<string | string[] | null>; blockHash?: string; fromBlock?: string; toBlock?: string };
        if (f.address === KYBER_DSLO_CONTRACTS.protocol) {
          if (!fillHeight || (f.blockHash ? f.blockHash !== numericBlockHash(fillHeight)
            : Number(f.fromBlock) > fillHeight || Number(f.toBlock) < fillHeight)) return [];
          return hashes.map((hash, i) => ({
            address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_FILLED_TOPIC, numericBlockHash(999), hash],
            data: AbiCoder.defaultAbiCoder().encode(['uint256','uint256','uint256'], [0n, 1_000_000_000n, 1000n * 10n ** 18n]),
            transactionHash: numericBlockHash(901 + i), logIndex: toQuantity(i), blockNumber: toQuantity(fillHeight), blockHash: numericBlockHash(fillHeight),
          })).filter(log => (f.topics ?? []).every((value, i) => value === null || (Array.isArray(value) ? value : [value]).includes(log.topics[i]!)));
        }
      }
      if (method === 'eth_call') {
        const c = params[0] as { to?: string; data?: string };
        if (c.to === KYBER_DSLO_CONTRACTS.protocol && (c.data === encodeKyberNonceCall(world.vaultAddress)
          || hashes.some(hash => c.data === encodeKyberRemainingRawCall(hash)))) return AbiCoder.defaultAbiCoder().encode(['uint256'], [1n]);
      }
      return world.rpc.request(method, params);
    },
    batch: calls => world.rpc.batch(calls),
  };
  const openEngine = () => new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow.client, createRpcClient: () => rpc, now: () => now, sleep: async () => {}, log: () => {},
    fetchImpl: async () => { throw new Error('本用例不应发送外部请求'); },
  });
  let eng = openEngine();
  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
    const amounts = { makingAmountRaw: '1000000000', takingAmountRaw: (1000n * 10n ** 18n).toString() };
    hashes.push(seedExecKyberOrder(eng.store, world.vaultAddress, 801, now, { ...amounts, status: 'unknown' }),
      seedExecKyberOrder(eng.store, world.vaultAddress, 802, now, { ...amounts, binanceAccountKey: 'another-account' }),
      seedExecKyberOrder(eng.store, OTHER_ADDR, 803, now, amounts));
    const observed = seedExecKyberOrder(eng.store, world.vaultAddress, 804, now, { mode: 'observe', expiredAt: now / 1000 - 1 });
    await eng.start({ requestId: 'observing', mode: 'observe', expectedRevision: 1 }, 'test');
    world.holdFinality(true);
    // 本库的所有活单都收到尚未终局的零余量提示，仍须让人工急停推进 nonce。
    for (const hash of hashes.slice(0, 2)) eng.store.setMeta(`kyber_zero_remainder_gap:${hash}`, '9000:0x' + 'ef'.repeat(32));
    await eng.emergencyCancel({ requestId: 'stop-open-kyber' }, 'test');
    assert.equal(eng.store.getKyberOrder(hashes[0]!)?.status, 'canceling');
    const mined = await world.rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    fillHeight = Number(BigInt(mined.number));
    world.advanceBlock();
    await eng.start({ requestId: 'resume-observing', mode: 'observe', expectedRevision: 1 }, 'test');
    await eng.tick();
    const positions = () => hashes.map(hash => eng.store.getPosition(eng.store.listKyberFillEventsByOrder(hash)[0]!.positionId!)!);
    assert.deepEqual(positions().map(p => p.status), ['provisional_hedged','provisional_hedging','provisional_hedging']);
    assert.ok(positions()[0]!.hedgedStrcQty !== '0');
    assert.equal(bn.placed.length, 1);
    assert.equal(eng.store.getKyberOrder(observed)?.status, 'expired');
    assert.ok(hashes.every(hash => eng.store.getKyberOrder(hash)?.status === 'filled'));

    eng.close();
    eng = openEngine();
    world.holdFinality(false);
    await eng.tick();
    assert.ok(hashes.every(hash => eng.store.listKyberFillEventsByOrder(hash)[0]?.state === 'finalized'));
    assert.deepEqual(positions().map(p => p.hedgedStrcQty !== '0'), [true,false,false]);
    assert.equal(bn.placed.length, 1);
    assert.equal(cow.postCalls, 0);
    assert.equal(eng.store.listRecentKyberOrders(20, 'live').length, hashes.length);
    assert.deepEqual(world.broadcastVaultCalls.map(call => call.fn), ['advanceProtocolNonce']);
  } finally {
    eng.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Kyber 暂停及全撤使用规范回执块 nonce，重启后恢复核验并保留硬撤出口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-pause-'));
  let now = 1_805_000_000_000;
  const world = await createVmVaultWorld({ ownerAddr: OTHER_ADDR, operatorAddr: TEST_ADDR, nowSec: now / 1000, vaultVersion: 3 });
  const reads: unknown[] = [];
  const nonceAtBlock = new Map<string, bigint>();
  const rpc: RpcClient = {
    async request(method, params) {
      const call = params[0] as { to?: string; data?: string } | undefined;
      if (method === 'eth_call' && call?.to === KYBER_DSLO_CONTRACTS.protocol) {
        assert.equal(call.data, encodeKyberNonceCall(world.vaultAddress));
        const ref = params[1] as { blockHash: string; requireCanonical: boolean };
        reads.push(ref);
        const nonce = nonceAtBlock.get(ref.blockHash);
        if (!ref.requireCanonical || nonce === undefined) throw new Error('规范块上的历史 nonce 暂时不可读');
        return AbiCoder.defaultAbiCoder().encode(['uint256'], [nonce]);
      }
      return world.rpc.request(method, params);
    },
    batch: calls => world.rpc.batch(calls),
  };
  const openEngine = () => new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: makeFakeBinance({ now: () => now }).connector,
    binanceBinding: BINANCE_BINDING, cowClient: makeFakeCow().client, createRpcClient: () => rpc, now: () => now, log: () => {},
  });
  let eng = openEngine();
  const reconcile = () => (eng as unknown as {
    reconcilePendingVaultTxs(signal: AbortSignal): Promise<Set<number>>;
  }).reconcilePendingVaultTxs(new AbortController().signal);
  const addOrder = (n: number, overrides: Partial<ApyxKyberOrderRecord> = {}) => {
    const orderHash = seedExecKyberOrder(eng.store, world.vaultAddress, n, now, overrides);
    return () => eng.store.getKyberOrder(orderHash)!;
  };
  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: TEST_PK });
    const uncertain = addOrder(1, { status: 'unknown' });
    const partial = addOrder(2, { status: 'partial', filledMakingRaw: '20' });
    const protectedOrder = addOrder(3);
    const individuallyCanceled = addOrder(7, { status: 'canceling', cancelRequestedAt: now });
    const higherNonce = addOrder(10, { protocolNonce: '1' });
    const observed = addOrder(4, { mode: 'observe' });
    const foreign = addOrder(5, { owner: OTHER_ADDR, vaultAddress: OTHER_ADDR });
    const foreignBefore = foreign();
    await eng.vaultEmergencyPause({ requestId: 'pause-kyber-1', confirmWallet: world.vaultAddress }, 'test');
    assert.equal(uncertain().status, 'canceling');
    assert.equal(observed().status, 'open');
    assert.deepEqual(foreign(), foreignBefore);

    const pauseTx = eng.store.listPendingVaultTxs()[0]!;
    const receipt = await world.rpc.request('eth_getTransactionReceipt', [pauseTx.txHash]) as { blockHash: string };
    const sibling = { ...pauseTx, txHash: numericBlockHash(200), kind: 'cancel_kyber_orders' as const, orderUids: [uncertain().orderHash] };
    const independent = { ...sibling, txHash: numericBlockHash(201), nonce: 10, orderUids: [protectedOrder().orderHash] };
    eng.store.insertVaultTx(sibling);
    eng.store.insertVaultTx(independent);
    await reconcile();
    assert.deepEqual(reads, [{ blockHash: receipt.blockHash, requireCanonical: true }]);
    const pending = eng.store.listPendingVaultTxs().find(tx => tx.txHash === pauseTx.txHash)!;
    assert.equal(pending.status, 'sent');
    assert.equal(pending.blockHash, receipt.blockHash);
    assert.match(uncertain().error!, /暂无法核实/);

    // 历史 Operator 的逐单撤单已经拿到最终回执。随后恢复的旧暂停只说明该块的 nonce 相同。
    const explicit = { ...sibling, txHash: numericBlockHash(202), operatorAddress: OTHER_ADDR, orderUids: [individuallyCanceled().orderHash] };
    eng.store.insertVaultTx(explicit);
    eng.store.updateVaultTx({ ...explicit, status: 'confirmed', blockNumber: pending.blockNumber, blockHash: pending.blockHash }, true);
    eng.store.updateKyberOrder({ ...individuallyCanceled(), error: '逐单硬撤已确认' });
    eng.close();
    eng = openEngine();
    nonceAtBlock.set(receipt.blockHash, 0n);
    await reconcile();
    assert.equal(eng.store.listRecentVaultTxs().find(tx => tx.txHash === pauseTx.txHash)?.status, 'confirmed');
    assert.equal(reads.length, 2);
    assert.equal(uncertain().cancelRequestedAt, null);
    assert.equal(uncertain().status, 'canceling', '#104 P1-1：vaultEmergencyPause 停机态下未证失效挂单须保持 canceling 以保留补撤与冷启动门禁');
    assert.match(uncertain().error!, /仍可能成交/);
    assert.equal(higherNonce().status, 'canceling', '#104 P1-1：停机态未证失效挂单须保持 canceling');
    assert.match(higherNonce().error!, /低于本单的 1，未证明本单失效/);
    assert.equal(partial().status, 'canceling', '#104 P1-1：停机态部分成交未证失效挂单须保持 canceling 且保留已成交量');
    assert.equal(partial().filledMakingRaw, '20');
    assert.equal(partial().cancelRequestedAt, null);
    assert.equal(protectedOrder().status, 'canceling');
    assert.match(protectedOrder().error!, /其他在途撤单/);
    assert.equal(individuallyCanceled().error, '逐单硬撤已确认');
    eng.store.updateVaultTx({ ...independent, status: 'rejected' });

    now += 1000;
    await eng.vaultEmergencyPause({ requestId: 'pause-kyber-again', confirmWallet: world.vaultAddress }, 'test');
    const repeatedPause = eng.store.listPendingVaultTxs()[0]!;
    const repeatedReceipt = await world.rpc.request('eth_getTransactionReceipt', [repeatedPause.txHash]) as { blockHash: string };
    await reconcile();
    assert.equal(eng.store.listPendingVaultTxs()[0]?.status, 'sent');
    world.advanceBlock();
    now += 1000;
    const submittedUnknown = addOrder(8, { status: 'unknown' });
    await eng.advanceKyberNonce({ requestId: 'advance-kyber-2', confirmWallet: world.vaultAddress }, 'test');
    assert.equal(submittedUnknown().status, 'canceling');
    const advanceTx = eng.store.listPendingVaultTxs().find(tx => tx.kind === 'advance_kyber_nonce')!;
    const advanceReceipt = await world.rpc.request('eth_getTransactionReceipt', [advanceTx.txHash]) as { blockHash: string };
    nonceAtBlock.set(advanceReceipt.blockHash, 1n);
    now += 1000;
    const later = addOrder(6, { protocolNonce: '1' });
    const laterBefore = later();
    const lateOld = addOrder(9, { status: 'unknown', protocolNonce: '0' });
    await reconcile();
    assert.deepEqual(reads.at(-1), { blockHash: advanceReceipt.blockHash, requireCanonical: true });
    assert.equal(reads.length, 5);
    assert.equal(uncertain().status, 'canceling');
    assert.match(uncertain().error!, /已失效，等待成交结清/);
    assert.equal(partial().filledMakingRaw, '20');
    assert.deepEqual(later(), laterBefore);
    assert.match(lateOld().error!, /已失效/);
    assert.match(higherNonce().error!, /仍为下单值 1，本单仍可能成交/);
    assert.deepEqual(foreign(), foreignBefore);

    // 暂停的历史读取在后续硬撤确认之后才恢复，即使再重启，旧 nonce 也不能覆盖已证失效的挂单。
    eng.close();
    eng = openEngine();
    nonceAtBlock.set(repeatedReceipt.blockHash, 0n);
    await reconcile();
    assert.equal(eng.store.listPendingVaultTxs().length, 0);
    assert.match(uncertain().error!, /已失效/);
    assert.deepEqual(later(), laterBefore);
    eng.store.updateKyberOrder({ ...later(), status: 'unknown' });
    await eng.emergencyCancel({ requestId: 'halt-kyber-3' }, 'test');
    assert.equal(later().status, 'canceling');
    assert.equal(eng.store.listPendingVaultTxs()[0]?.kind, 'advance_kyber_nonce');
    assert.equal(observed().status, 'canceled');
    assert.deepEqual(foreign(), foreignBefore);
  } finally {
    eng.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计 P1/P2/P3：v3 金库 apyUSD 实盘 CoW 买卖与单档签名异常隔离、Kyber 回滚/替代恢复及 vaultReadHistory 防跳变', async () => {
  const OP_PK = '0x' + '91'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '92'.repeat(32)).address.toLowerCase();

  function makeFakeKyber(): { client: KyberClient; posted: string[] } {
    const posted: string[] = [];
    let salt = 5000n;
    const client: KyberClient = {
      async requestSignMessage(req) {
        const making = BigInt(req.makingAmount);
        const taking = BigInt(req.takingAmount);
        const getters = encodeKyberLinearGetters(making, taking);
        const order: KyberDsloOrder = {
          salt: salt++,
          makerAsset: req.makerAsset.toLowerCase(),
          takerAsset: req.takerAsset.toLowerCase(),
          maker: req.maker.toLowerCase(),
          receiver: req.maker.toLowerCase(),
          allowedSender: ZERO_ADDR,
          makingAmount: making,
          takingAmount: taking,
          feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, KYBER_DSLO_DEFAULT_FEE_UNITS, false),
          makerAssetData: '0x',
          takerAssetData: '0x',
          getMakerAmount: getters.getMakerAmount,
          getTakerAmount: getters.getTakerAmount,
          predicate: encodeKyberStandardPredicate(req.maker.toLowerCase(), 0n, req.expiredAt),
          interaction: '0x',
        };
        return { order, orderHash: computeKyberOrderDigest(order), rawMessage: {} };
      },
      async postOrder(_req, expectedOrderHash) {
        posted.push(expectedOrderHash);
        return { id: `kyb-${posted.length}`, orderHash: expectedOrderHash };
      },
      async listAccountOrders() { return []; },
    };
    return { client, posted };
  }

  // 1) v2 金库启用 apyUsdEnabled 时：apyUSD 档位签名被白名单拒绝并被单档 try/catch 隔离告警，apxUSD 档位正常挂单、整拍不中断
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-p1-v2-isolation-'));
    let nowSec = 1_805_000_000;
    let now = nowSec * 1000;
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec, vaultVersion: 2 });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now });
    const alerts: Array<{ category: string; text: string }> = [];
    let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.965 });
    snap = { ...snap, protocol: { ...snap.protocol, apyVaultRate: 1.08 } };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: () => world.rpc,
      now: () => now,
      sleep: async () => {},
      onAlert: (category, text) => alerts.push({ category, text }),
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.saveConfig({
        requestId: 'audit-p1-v2-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          apyUsdEnabled: true,
          tiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
          apyUsdTiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
        },
      }, 's1');
      // v2 金库启动时前置拦截 apyUsdEnabled
      await assert.rejects(
        () => eng.start({
          requestId: 'audit-p1-v2-start-blocked', mode: 'live', expectedRevision: 2,
          confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
        }, 's1'),
        (err: unknown) => (err as { code?: string }).code === 'live_not_ready',
      );
      await eng.saveConfig({
        requestId: 'audit-p1-v2-cfg-off',
        expectedRevision: 2,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          apyUsdEnabled: false,
          tiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
          apyUsdTiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
        },
      }, 's1');
      await eng.start({
        requestId: 'audit-p1-v2-start', mode: 'live', expectedRevision: 3,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      // 运行态切换开启 apyUsdEnabled 后，apyUSD 档签名被白名单拒绝并由单档 try/catch 隔离告警，apxUSD 档仍正常挂单
      await eng.saveConfig({
        requestId: 'audit-p1-v2-cfg-on-live',
        expectedRevision: eng.stateView().configRevision,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          apyUsdEnabled: true,
          tiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
          apyUsdTiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
        },
      }, 's1');
      await eng.tick();
      const active = eng.stateView().activeOrders;
      assert.equal(active.filter(o => o.buyToken.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase()).length, 1, 'v2 金库 apxUSD 买单仍正常挂出');
      assert.equal(active.filter(o => o.buyToken.toLowerCase() === APYX_CONTRACTS.apyUsd.toLowerCase()).length, 0, 'v2 金库不得放行 apyUSD 买单');

      // 再验证单档签名抛错时 try/catch 隔离：仅第 1 档注入非法 orderEpoch 触发签名抛错 -> 告警【Apyx CoW 买单签名失败】，后续档位仍正常挂出
      await eng.saveConfig({
        requestId: 'audit-p1-v2-cfg-two-tiers',
        expectedRevision: eng.stateView().configRevision,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          maxTotalUsdc: 10_000,
          apyUsdEnabled: false,
          tiers: [
            { discountPct: 10, amountUsdc: 1000, enabled: true },
            { discountPct: 14, amountUsdc: 1000, enabled: true },
            { discountPct: 18, amountUsdc: 1000, enabled: true },
          ],
        },
      }, 's1');
      const origRefresh = (eng as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<{ onchain: unknown; vault: { orderEpoch: string | null } | null } | null>;
      }).refreshWalletOnchainState.bind(eng);
      let refreshCount = 0;
      (eng as unknown as {
        refreshWalletOnchainState: (s: AbortSignal, force?: boolean) => Promise<{ onchain: unknown; vault: { orderEpoch: string | null } | null } | null>;
      }).refreshWalletOnchainState = async (s, force) => {
        const res = await origRefresh(s, force);
        refreshCount++;
        // 第 1 次强制刷新是第 2 档（tier1，第 1 档已挂）签名前刷新 -> 放行 vaultSigningError 的两次读取后在 signVaultCowOrder 处注入负 orderEpoch
        if (refreshCount === 1 && res?.vault) {
          let reads = 0;
          const poisonedVault = { ...res.vault };
          Object.defineProperty(poisonedVault, 'orderEpoch', {
            enumerable: true,
            get: () => (++reads <= 2 ? '1' : '-1'),
          });
          return { ...res, vault: poisonedVault };
        }
        return res;
      };
      await eng.tick();
      const activeAfterFail = eng.stateView().activeOrders;
      assert.ok(
        activeAfterFail.some(o => o.tierIndex === 2),
        `第 2 档签名抛错不得阻断第 3 档继续挂单 (refreshCount=${refreshCount}, block=${eng.stateView().blockReason}, tiers=${JSON.stringify(activeAfterFail.map(o => o.tierIndex))}, alerts=${JSON.stringify(alerts.map(a => a.text))})`,
      );
      assert.ok(alerts.some(a => a.text.includes('【Apyx CoW 买单签名失败】')), '单档签名失败须记录并告警而非打断整拍');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2) v3 金库启用 apyUsdEnabled + kyberEnabled：CoW 同时挂出 apxUSD 与 apyUSD 买单、Kyber 同步正常执行、apyUSD 持仓退出卖单成功，
  //    且 reconcilePendingVaultTxs 在 emergency_pause 回滚与 cancel_kyber_orders 未覆盖替代时通过 rollbackKyberCancelingOrder 恢复 Kyber 单，
  //    并验证 vaultReadHistory 拦截 +1000 虚高跳变且保留真实滞后拦截
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-p123-v3-'));
    let nowSec = 1_806_000_000;
    let now = nowSec * 1000;
    const world = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR,
      operatorAddr: OP_ADDR,
      nowSec,
      vaultVersion: 3,
      vaultApyRaw: 1_000n * 10n ** 18n,
    });
    let spoofBlockOffset = 0;
    const wrappedRpc: RpcClient = {
      async request(method, params) {
        const res = await world.rpc.request(method, params);
        if (spoofBlockOffset !== 0 && method === 'eth_getBlockByNumber' && params[0] === 'latest' && res && typeof res === 'object') {
          const obj = res as { number: string; timestamp: string };
          const nextNum = Math.max(1, Number(BigInt(obj.number)) + spoofBlockOffset);
          return { ...obj, number: toQuantity(nextNum), timestamp: toQuantity(nowSec) };
        }
        return res;
      },
      async batch(calls) {
        const result = await world.rpc.batch(calls);
        if (spoofBlockOffset === 0) return result;
        return result.map((entry, i) => {
          const call = calls[i]!;
          const input = call.params[0] as { to?: string; data?: string } | undefined;
          if (!entry.ok || call.method !== 'eth_call' || input?.to?.toLowerCase() !== APYX_CONTRACTS.multicall3.toLowerCase()) {
            return entry;
          }
          const [reads] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', input.data!) as unknown as [Array<{ callData: string }>];
          const [answers] = MULTICALL3_IFACE.decodeFunctionResult('aggregate3', String(entry.result)) as unknown as [Array<{ success: boolean; returnData: string }>];
          const patched = answers.map((answer, j) => {
            const selector = reads[j]!.callData;
            if (selector === ABI_SELECTORS.getBlockNumber && answer.success) {
              const [origNum] = AbiCoder.defaultAbiCoder().decode(['uint256'], answer.returnData) as unknown as [bigint];
              const nextNum = origNum + BigInt(spoofBlockOffset);
              return { success: true, returnData: AbiCoder.defaultAbiCoder().encode(['uint256'], [nextNum > 0n ? nextNum : 1n]) };
            }
            if (selector === ABI_SELECTORS.getCurrentBlockTimestamp && answer.success) {
              return { success: true, returnData: AbiCoder.defaultAbiCoder().encode(['uint256'], [BigInt(nowSec)]) };
            }
            return answer;
          });
          return { ok: true as const, result: MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [patched]) };
        });
      },
    };
    const cow = makeFakeCow();
    const kyber = makeFakeKyber();
    const bnState = { now: () => now, shortQty: '0' };
    const bn = makeFakeBinance(bnState);
    let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.99 });
    snap = { ...snap, protocol: { ...snap.protocol, apyVaultRate: 1.08 } };
    const eng = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      kyberClient: kyber.client,
      createRpcClient: () => wrappedRpc,
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.saveConfig({
        requestId: 'audit-p1-v3-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          apyUsdEnabled: true,
          kyberEnabled: true,
          kyberSharePct: 50,
          maxTotalUsdc: 10_000,
          tiers: [{ discountPct: 10, amountUsdc: 2000, enabled: true }],
          apyUsdTiers: [{ discountPct: 10, amountUsdc: 2000, enabled: true }],
        },
      }, 's1');
      await eng.start({
        requestId: 'audit-p1-v3-start', mode: 'live', expectedRevision: 2,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();

      const activeCow = eng.stateView().activeOrders;
      const apxBuys = activeCow.filter(o => o.buyToken.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase());
      const apyBuys = activeCow.filter(o => o.buyToken.toLowerCase() === APYX_CONTRACTS.apyUsd.toLowerCase());
      assert.equal(apxBuys.length, 1, 'v3 金库 apxUSD CoW 买单应成功提交');
      assert.equal(apyBuys.length, 1, 'v3 金库 apyUSD CoW 买单应成功提交');
      assert.ok(kyber.posted.length >= 2, `v3 金库启用 apyUSD 后 Kyber 买单同步须照常执行，实际 ${kyber.posted.length}`);

      // 验证 apyUSD 实盘持仓退出卖单通过白名单并成功提交 CoW
      const apyPosId = 'pos-v3-apy-exit';
      const apyBuyUid = '0x' + 'aa'.repeat(32) + world.vaultAddress.slice(2) + (nowSec + 180).toString(16).padStart(8, '0');
      eng.store.insertPosition({
        id: apyPosId,
        mode: 'live',
        baseAsset: 'apyUSD',
        entryVaultRate: 1.08,
        walletMode: 'vault',
        vaultAddress: world.vaultAddress,
        tradingAddress: world.vaultAddress,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
        status: 'hedged',
        apxQtyRaw: (500n * 10n ** 18n).toString(),
        apxSoldRaw: '0',
        entryUsdcRaw: '500000000',
        exitUsdcRaw: '0',
        entryAvgPriceUsd: 1.0,
        exitAvgPriceUsd: null,
        anchorCrAtEntry: 0.99,
        hedgeRatio: 0.8,
        targetStrcQty: '4',
        hedgedStrcQty: '4',
        unwoundStrcQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsd: 0.2,
        realizedPnlUsd: null,
        openedAt: now,
        closedAt: null,
        updatedAt: now,
        attentionReason: null,
      });
      eng.store.insertCowOrder({
        orderUid: apyBuyUid,
        mode: 'live',
        baseAsset: 'apyUSD',
        entryVaultRate: 1.08,
        side: 'buy_apx',
        tierIndex: 100,
        positionId: apyPosId,
        owner: world.vaultAddress,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
        buyToken: APYX_CONTRACTS.apyUsd.toLowerCase(),
        sellAmountRaw: '500000000',
        buyAmountRaw: (500n * 10n ** 18n).toString(),
        executedSellRaw: '500000000',
        executedBuyRaw: (500n * 10n ** 18n).toString(),
        accountedApxRaw: (500n * 10n ** 18n).toString(),
        limitPriceUsd: 1.0,
        anchorCrAtCreate: 0.99,
        discountPct: 8,
        validTo: nowSec + 180,
        status: 'filled',
        createdAt: now,
        updatedAt: now,
        cancelRequestedAt: null,
        error: null,
        walletMode: 'vault',
        vaultAddress: world.vaultAddress,
        signingScheme: 'eip1271',
        operatorAddress: OP_ADDR,
        vaultEpoch: '1',
      });
      eng.store.confirmCowArchive(eng.store.getCowOrder(apyBuyUid)!, 'filled', { hash: fakeBlockHash(901), anchorHash: fakeBlockHash(901) }, now);
      bnState.shortQty = '4';
      await eng.unwindPosition({
        requestId: 'audit-p1-v3-apy-sell',
        positionId: apyPosId,
      }, 's1');
      const sellOrders = eng.store.listTrackingCowOrders('live').filter(o => o.positionId === apyPosId && o.side === 'sell_apx');
      assert.equal(sellOrders.length, 1, 'v3 金库 apyUSD 退出卖单应成功签名并提交 CoW');
      assert.equal(sellOrders[0]!.sellToken.toLowerCase(), APYX_CONTRACTS.apyUsd.toLowerCase());

      // 验证 vaultReadHistory 经 Multicall3 真实注入 +1000 虚高跳变时拒收且不毒化水位，同时保留 #14 P2-6 真实滞后（-10 块）拦截
      const goodHeight = eng.stateView().wallet.onchain!.blockNumber;
      const refreshOnchain = (s: AbortSignal, force?: boolean) =>
        (eng as unknown as { refreshWalletOnchainState(sig: AbortSignal, f?: boolean): Promise<unknown> }).refreshWalletOnchainState(s, force);
      spoofBlockOffset = 1000;
      const highRes = await refreshOnchain(new AbortController().signal, true);
      assert.equal(highRes, null, '+1000 虚高块号必须被 refreshWalletOnchainState 拒收');
      assert.equal(eng.stateView().wallet.onchain, null, '拒收虚高块号后不得把 +1000 写入 onchainWallet');
      assert.match(eng.stateView().wallet.onchainError ?? '', /跳变|滞后|超前|低于已核实/, '+1000 拒收须记录 onchainError');
      spoofBlockOffset = -10;
      const lagRes = await refreshOnchain(new AbortController().signal, true);
      assert.equal(lagRes, null, '真实滞后 -10 块仍须被 #14 P2-6 拦截');
      assert.equal(eng.stateView().wallet.onchain, null);
      assert.match(eng.stateView().wallet.onchainError ?? '', /低于已核实/, '滞后 -10 块须报错低于已核实');
      spoofBlockOffset = 0;
      const recoveredState = await refreshOnchain(new AbortController().signal, true);
      assert.ok(recoveredState !== null, '恢复正常块号后须立刻重新核验通过（证明 vaultReadHistory 未被 +1000 毒化）');
      assert.equal(eng.stateView().wallet.onchain?.blockNumber, goodHeight);
      assert.equal(eng.stateView().wallet.onchainError, null);

      // 验证 reconcilePendingVaultTxs：emergency_pause reverted 时把 Kyber canceling 单恢复到 open
      const kyberOrders = eng.store.listActiveKyberOrders('live');
      assert.ok(kyberOrders.length >= 1);
      const ko = kyberOrders[0]!;
      eng.store.updateKyberOrder({
        orderHash: ko.orderHash,
        status: 'canceling',
        cancelRequestedAt: now,
        updatedAt: now,
        error: 'test emergency pause cancel',
      });
      const revHash = '0x' + 'e1'.repeat(32);
      eng.store.insertVaultTx({
        txHash: revHash,
        vaultAddress: world.vaultAddress,
        operatorAddress: OP_ADDR,
        kind: 'emergency_pause',
        orderUids: [],
        nonce: 0,
        gasLimit: '120000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '240000000000000',
        status: 'sent',
        blockNumber: null,
        blockHash: null,
        createdAt: now,
        updatedAt: now,
        error: null,
      });
      // 用自定义 RPC 对 revHash 返回已终局 reverted 回执，测试 reconcilePendingVaultTxs 经 rollbackKyberCancelingOrder 恢复 open
      const origCreateRpc = (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient;
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = () => ({
        async request(method, params) {
          if (method === 'eth_getTransactionReceipt' && String(params[0]).toLowerCase() === revHash) {
            const latest = await world.rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string; hash: string };
            return { transactionHash: revHash, from: OP_ADDR, status: '0x0', blockNumber: latest.number, blockHash: latest.hash };
          }
          return world.rpc.request(method, params);
        },
        async batch(calls) {
          const out: RpcOutcome[] = [];
          for (const c of calls) {
            try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
            catch (err) { out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) }); }
          }
          return out;
        },
      });
      await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = origCreateRpc;
      const restoredKo = eng.store.getKyberOrder(ko.orderHash)!;
      assert.equal(restoredKo.status, 'open', 'emergency_pause 回滚后 Kyber canceling 挂单必须经 rollbackKyberCancelingOrder 恢复 open');
      assert.equal(restoredKo.cancelRequestedAt, null);

      // R3 回归 [A-P1-3 / A-P2-4]：reconcilePendingVaultTxs 的 replaced 分支（ownConfirmed 替代 emergency_pause + 外部替代 + hasPendingVaultKyberCancelFor 护栏）
      assert.ok(kyberOrders.length >= 2, '需要至少 2 笔 Kyber 挂单验证覆盖/未覆盖与在途保护');
      const koUncovered = kyberOrders[0]!;
      const koProtected = kyberOrders[1]!;
      eng.store.updateKyberOrder({ ...koUncovered, status: 'unknown', updatedAt: now, error: 'Kyber 提交响应超时' });
      const cowTarget = apxBuys[0]!;
      eng.store.updateCowOrder({
        ...eng.store.getCowOrder(cowTarget.orderUid)!,
        status: 'canceling',
        cancelRequestedAt: now,
        updatedAt: now,
      });
      eng.store.updateKyberOrder({
        orderHash: koUncovered.orderHash,
        status: 'canceling',
        cancelRequestedAt: now,
        updatedAt: now,
        error: 'pause cancel 1',
      });
      eng.store.updateKyberOrder({
        orderHash: koProtected.orderHash,
        status: 'canceling',
        cancelRequestedAt: now,
        updatedAt: now,
        error: 'pause cancel 2',
      });
      const ownConfirmedHash = '0x' + 'c1'.repeat(32);
      const replacedPauseHash = '0x' + 'c2'.repeat(32);
      const guardingPendingHash = '0x' + 'c3'.repeat(32);
      const extReplacedHash = '0x' + 'ee'.repeat(32);
      const h1 = goodHeight + 1;
      const h2 = goodHeight + 2;
      eng.store.insertVaultTx({
        txHash: ownConfirmedHash,
        vaultAddress: world.vaultAddress,
        operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders',
        orderUids: ['0x' + '99'.repeat(32)], // 未覆盖 koUncovered / koProtected / cowTarget
        nonce: 1,
        gasLimit: '120000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '240000000000000',
        status: 'confirmed',
        blockNumber: h1,
        blockHash: fakeBlockHash(h1),
        createdAt: now,
        updatedAt: now,
        error: null,
      });
      eng.store.insertVaultTx({
        txHash: replacedPauseHash,
        vaultAddress: world.vaultAddress,
        operatorAddress: OP_ADDR,
        kind: 'emergency_pause',
        orderUids: [],
        nonce: 1,
        gasLimit: '120000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '240000000000000',
        status: 'sent',
        blockNumber: null,
        blockHash: null,
        createdAt: now,
        updatedAt: now,
        error: null,
      });
      // 另一笔不同 nonce 的在途 cancel_kyber_orders 仍覆盖 koProtected，验证 hasPendingVaultKyberCancelFor 禁止提前回退
      eng.store.insertVaultTx({
        txHash: guardingPendingHash,
        vaultAddress: world.vaultAddress,
        operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders',
        orderUids: [koProtected.orderHash],
        nonce: 2,
        gasLimit: '120000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '240000000000000',
        status: 'sent',
        blockNumber: null,
        blockHash: null,
        createdAt: now,
        updatedAt: now,
        error: null,
      });
      const makeReplacedFinalityRpc = (nonce2Replaced: boolean): RpcClient => {
        const finalizedH = nonce2Replaced ? goodHeight + 4 : goodHeight + 3;
        return {
          async request(method, params) {
            if (method === 'eth_chainId') return '0x1';
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              const includeTxs = Boolean(params[1]);
              const h = tag === 'finalized' || tag === 'latest' ? finalizedH : Number(BigInt(String(tag)));
              const base = { number: toQuantity(h), hash: fakeBlockHash(h), parentHash: fakeBlockHash(h - 1), timestamp: toQuantity(nowSec) };
              if (!includeTxs) return base;
              if (h === h1) return { ...base, transactions: [{ hash: ownConfirmedHash, from: OP_ADDR, nonce: toQuantity(1) }] };
              if (nonce2Replaced && h === h2) return { ...base, transactions: [{ hash: extReplacedHash, from: OP_ADDR, nonce: toQuantity(2) }] };
              return { ...base, transactions: [] };
            }
            if (method === 'eth_getTransactionReceipt') {
              const reqHash = String(params[0]).toLowerCase();
              if (reqHash === ownConfirmedHash) {
                return {
                  transactionHash: ownConfirmedHash, from: OP_ADDR, status: '0x1',
                  blockNumber: toQuantity(h1), blockHash: fakeBlockHash(h1), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
                };
              }
              if (nonce2Replaced && reqHash === extReplacedHash) {
                return {
                  transactionHash: extReplacedHash, from: OP_ADDR, status: '0x1',
                  blockNumber: toQuantity(h2), blockHash: fakeBlockHash(h2), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
                };
              }
              return null;
            }
            if (method === 'eth_getBlockReceipts') {
              const h = Number(BigInt(String(params[0])));
              if (h === h1) {
                return [{
                  transactionHash: ownConfirmedHash, from: OP_ADDR, status: '0x1',
                  blockNumber: toQuantity(h1), blockHash: fakeBlockHash(h1), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
                }];
              }
              if (nonce2Replaced && h === h2) {
                return [{
                  transactionHash: extReplacedHash, from: OP_ADDR, status: '0x1',
                  blockNumber: toQuantity(h2), blockHash: fakeBlockHash(h2), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00',
                }];
              }
              return [];
            }
            if (method === 'eth_getTransactionCount') {
              const tag = params[1];
              const h = tag === 'latest' || tag === 'finalized' ? finalizedH : Number(BigInt(String(tag)));
              if (nonce2Replaced && h >= h2) return toQuantity(3);
              if (h >= h1) return toQuantity(2);
              return toQuantity(1);
            }
            if (method === 'eth_call') {
              const to = String((params[0] as { to?: string }).to ?? '').toLowerCase();
              if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') {
                const data = String((params[0] as { data?: string }).data ?? '');
                return fakeBlockHash(Number(BigInt(data)));
              }
            }
            return world.rpc.request(method, params);
          },
          async batch(calls) {
            const out: RpcOutcome[] = [];
            for (const c of calls) {
              try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
              catch (err) { out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) }); }
            }
            return out;
          },
        };
      };
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = () => makeReplacedFinalityRpc(false);
      await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = origCreateRpc;
      assert.equal(eng.store.listRecentVaultTxs(50).find(t => t.txHash === replacedPauseHash)?.status, 'replaced');
      assert.equal(eng.store.getCowOrder(cowTarget.orderUid)?.cancelRequestedAt, null, '[A-P1-3] ownConfirmed 非全局交易替换 emergency_pause 时，未覆盖 CoW canceling 单须重置 cancelRequestedAt');
      assert.equal(eng.store.getKyberOrder(koUncovered.orderHash)?.status, 'unknown', '[A-P2-4] 未覆盖的提交超时订单须恢复 unknown');
      assert.equal(eng.store.getKyberOrder(koProtected.orderHash)?.status, 'canceling', '[A-P2-4] 仍有其他在途 cancel_kyber_orders 覆盖时，hasPendingVaultKyberCancelFor 必须阻止提前回退');

      // 再测外部交易替换 guardingPendingHash（nonce 2 被外部消费）-> koProtected 回退 open
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = () => makeReplacedFinalityRpc(true);
      await (eng as unknown as { reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>> }).reconcilePendingVaultTxs(new AbortController().signal);
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = origCreateRpc;
      assert.equal(eng.store.listRecentVaultTxs(50).find(t => t.txHash === guardingPendingHash)?.status, 'replaced');
      assert.equal(eng.store.getKyberOrder(koProtected.orderHash)?.status, 'open', '外部替换且无其余在途撤单后 Kyber 单须回退 open');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2) R3 回归 [A-P2-3]：setupWallet 预读(recordHistory=false)失败不污染 vaultReadHistory；ApyxExecEngine 多 RPC onWatermarkHealed 同拍下调 vaultReadHistory 自愈且保留 #14 P2-6
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-r2-heal-'));
    let nowSec = 1_807_000_000;
    let now = nowSec * 1000;
    const world = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR,
      operatorAddr: OP_ADDR,
      nowSec,
      vaultVersion: 3,
      vaultApyRaw: 1_000n * 10n ** 18n,
    });
    const makeOffsetRpc = (offset: number, shouldFail: () => boolean): RpcClient => ({
      async request(method, params) {
        if (shouldFail()) throw new RpcError(-32000, 'node down', method);
        const res = await world.rpc.request(method, params);
        if (offset !== 0 && method === 'eth_getBlockByNumber' && params[0] === 'latest' && res && typeof res === 'object') {
          const obj = res as { number: string; timestamp: string };
          const nextNum = Math.max(1, Number(BigInt(obj.number)) + offset);
          return { ...obj, number: toQuantity(nextNum), timestamp: toQuantity(nowSec) };
        }
        return res;
      },
      async batch(calls) {
        if (shouldFail()) throw new RpcError(-32000, 'node down', calls[0]?.method);
        const result = await world.rpc.batch(calls);
        if (offset === 0) return result;
        return result.map((entry, i) => {
          const call = calls[i]!;
          const input = call.params[0] as { to?: string; data?: string } | undefined;
          if (!entry.ok || call.method !== 'eth_call' || input?.to?.toLowerCase() !== APYX_CONTRACTS.multicall3.toLowerCase()) {
            return entry;
          }
          const [reads] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', input.data!) as unknown as [Array<{ callData: string }>];
          const [answers] = MULTICALL3_IFACE.decodeFunctionResult('aggregate3', String(entry.result)) as unknown as [Array<{ success: boolean; returnData: string }>];
          const patched = answers.map((answer, j) => {
            const selector = reads[j]!.callData;
            if (selector === ABI_SELECTORS.getBlockNumber && answer.success) {
              const [origNum] = AbiCoder.defaultAbiCoder().decode(['uint256'], answer.returnData) as unknown as [bigint];
              const nextNum = origNum + BigInt(offset);
              return { success: true, returnData: AbiCoder.defaultAbiCoder().encode(['uint256'], [nextNum > 0n ? nextNum : 1n]) };
            }
            if (selector === ABI_SELECTORS.getCurrentBlockTimestamp && answer.success) {
              return { success: true, returnData: AbiCoder.defaultAbiCoder().encode(['uint256'], [BigInt(nowSec)]) };
            }
            return answer;
          });
          return { ok: true as const, result: MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [patched]) };
        });
      },
    });
    let rogueDown = false;
    let peersDown = true;
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
    const engHeal = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.99 }),
      binance: bn.connector,
      binanceBinding: BINANCE_BINDING,
      cowClient: cow.client,
      createRpcClient: url => {
        if (url.includes('rogue-a')) return makeOffsetRpc(5000, () => rogueDown);
        if (url.includes('good-b')) return makeOffsetRpc(0, () => peersDown);
        return makeOffsetRpc(1, () => peersDown);
      },
      now: () => now,
      sleep: async () => {},
      log: () => {},
    });
    try {
      // (a) setupWallet 预读(recordHistory=false)通过但因预期 Owner 失配拒收时，绝不把 +5000 写入 vaultReadHistory
      await assert.rejects(
        () => engHeal.setupWallet({
          ...world.binding,
          expectedOwner: '0x000000000000000000000000000000000000dEaD',
          operatorPrivateKey: OP_PK,
          rpcUrl: 'https://rogue-a.rpc.test',
          rpcUrls: ['https://rogue-a.rpc.test'],
        }),
        /Owner|所有权|不一致|校验/,
      );
      const historyMap = (engHeal as unknown as { vaultReadHistory: Map<string, { height: number }> }).vaultReadHistory;
      assert.equal(historyMap.size, 0, '[A-P2-3] setupWallet 失败前预读(recordHistory=false)绝不得污染 vaultReadHistory');

      // (b) 冷启动单源 rogueA(+5000) 落盘写入 vaultReadHistory -> 随后 rogueA 下线、goodB(+0)/goodC(+1) 恢复 -> 多节点共识触发 onWatermarkHealed 当拍下调并恢复健康
      await engHeal.setupWallet({
        ...world.binding,
        operatorPrivateKey: OP_PK,
        rpcUrl: 'https://rogue-a.rpc.test',
        rpcUrls: ['https://rogue-a.rpc.test', 'https://good-b.rpc.test', 'https://good-c.rpc.test'],
      });
      const poisonedHeight = engHeal.stateView().wallet.onchain!.blockNumber;
      assert.ok(poisonedHeight > 5000, '冷启动单源应记录 rogueA 虚高块号');

      rogueDown = true;
      peersDown = false;
      now += 5_000;
      nowSec = Math.floor(now / 1000);
      world.setTimestamp(nowSec - 2);
      const healedRes = await (engHeal as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<unknown>;
      }).refreshWalletOnchainState(new AbortController().signal, true);
      assert.ok(healedRes !== null, '[A-P2-3] 2 节点共识自愈触发 onWatermarkHealed 后须当拍恢复健康读取');
      assert.equal(engHeal.stateView().wallet.onchainError, null);
      assert.equal(engHeal.stateView().wallet.onchain!.blockNumber, poisonedHeight - 5000 + 1);
    } finally {
      await engHeal.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('F04 + F13 回归：Kyber 异常占位仓只在规范终局核清后归档，拒绝本地到期、候选撤单和未终局成交', async () => {
  const OP_PK = '0x' + '93'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = new Wallet('0x' + '94'.repeat(32)).address.toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-f04-f13-'));
  let nowSec = 1_808_000_000;
  let now = nowSec * 1000;
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    vaultVersion: 3,
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const eng = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.99 }),
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
    await eng.recoverOnBoot(new AbortController().signal);

    // 1) F04：无关联持仓 Kyber 单触发 markKyberConservationMismatch -> 同事务自动补建 0 数量 attention 占位仓并阻断实盘启动
    const ord1 = seedExecKyberOrder(eng.store, world.vaultAddress, 9101, now, {
      operatorAddress: OP_ADDR,
      positionId: null,
      expiredAt: nowSec + 300,
    });
    eng.store.markKyberConservationMismatch({
      orderHash: ord1,
      positionId: null,
      reason: 'remainingRaw 与累计成交不守恒',
      updatedAt: now,
    });
    assert.equal(eng.store.getKyberOrder(ord1)?.status, 'attention');
    assert.equal(eng.store.hasAttentionKyberOrder('live'), true);

    const activeAfterMismatch = eng.store.listActivePositions('live');
    assert.equal(activeAfterMismatch.length, 1, '无仓位 Kyber 单转入 attention 须自动生成可见占位仓');
    const placeholder1 = activeAfterMismatch[0]!;
    assert.equal(placeholder1.venue, 'kyber');
    assert.equal(placeholder1.status, 'attention');
    assert.equal(placeholder1.kyberOrderHash, ord1);
    assert.equal(placeholder1.apxQtyRaw, '0');
    assert.equal(placeholder1.entryUsdcRaw, '0');
    assert.equal(placeholder1.realizedPnlUsd, null);
    assert.match(placeholder1.attentionReason ?? '', /不守恒/);

    assert.ok(eng.stateView().liveBlockers.some(b => b.includes('待人工核对')), 'liveBlockers 须包含异常仓/异常 Kyber 单拦截');
    await assert.rejects(
      () => eng.start({
        requestId: 'f04-start-blocked-1',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: world.vaultAddress,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'attention_pending',
    );

    // 未到期且未完成链上撤单确认前，即使传 force=true 也必须抛 409 open_orders 拒绝归档
    await assert.rejects(
      () => eng.dismissPosition({
        requestId: 'f04-dismiss-early-1',
        positionId: placeholder1.id,
        force: true,
        note: '尝试在链上挂单未到期前强行归档',
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'open_orders',
    );
    assert.equal(eng.store.getPosition(placeholder1.id)?.status, 'attention');
    assert.equal(eng.store.getKyberOrder(ord1)?.status, 'attention');

    // 1b) R3 审查回归 [A-P1-1]：范围扫描未核实候选高度 kyberCancelBlockKey 绝不得绕过未到期 open_orders 拦截，到期后亦按 expired 而非伪造 canceled 归档
    eng.store.setMeta(kyberCancelBlockKey(ord1), '26600001');
    await assert.rejects(
      () => eng.dismissPosition({
        requestId: 'f04-dismiss-unverified-cancel-hint',
        positionId: placeholder1.id,
        force: true,
        note: '范围扫描候选高度未完成 EIP-2935 终局与余量守恒证明，禁止提前归档',
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'open_orders',
    );

    // 本地时间、未核实撤单和手动强制都不能替代原单终局与规范余量核对。
    nowSec += 360;
    now = nowSec * 1000;
    for (const force of [false, true]) {
      await assert.rejects(() => eng.dismissPosition({
        requestId: `f04-dismiss-unproven-${force}`, positionId: placeholder1.id, force, note: '本机时间已过',
      }, 's1'), (err: unknown) => err instanceof ContractError && err.code === 'open_orders');
    }
    const rpc = world.rpc.request.bind(world.rpc);
    let remainingReads = 0;
    world.rpc.request = async (method, params) => {
      if (method === 'eth_call') {
        const call = params[0] as { to?: string; data?: string };
        if (call.to?.toLowerCase() === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()
          && call.data?.startsWith(encodeKyberRemainingRawCall(ord1).slice(0, 10))) {
          assert.equal((params[1] as { requireCanonical: boolean }).requireCanonical, true);
          remainingReads++;
          return AbiCoder.defaultAbiCoder().encode(['uint256'], [0n]);
        }
      }
      return rpc(method, params);
    };
    await eng.tick();
    assert.equal(remainingReads, 0, '节点滞后时不能把本机到期当作最终区块到期');
    assert.equal(eng.store.getKyberOrder(ord1)?.status, 'attention');
    nowSec += 12;
    now = nowSec * 1000;
    world.setTimestamp(nowSec);
    await eng.tick();
    assert.equal(remainingReads, 1);
    assert.equal(eng.store.getKyberOrder(ord1)?.status, 'expired');
    assert.equal(eng.store.getPosition(placeholder1.id)?.status, 'attention');
    await eng.dismissPosition({
      requestId: 'f04-dismiss-expired-1',
      positionId: placeholder1.id,
      note: '订单链上自然到期后核清归档',
    }, 's1');
    const closed1 = eng.store.getPosition(placeholder1.id)!;
    assert.equal(closed1.status, 'closed');
    assert.equal(closed1.realizedPnlUsd, null);
    assert.equal(eng.store.getKyberOrder(ord1)?.status, 'expired');
    assert.equal(eng.store.hasAttentionKyberOrder('live'), false);

    // 1c) 已落库终局撤单证明 verifiedKyberCancelKey 时，未到期异常占位仓允许按 canceled 结清
    const ordVerifiedCancel = seedExecKyberOrder(eng.store, world.vaultAddress, 9109, now, {
      operatorAddress: OP_ADDR,
      positionId: null,
      expiredAt: nowSec + 300,
    });
    eng.store.markKyberConservationMismatch({
      orderHash: ordVerifiedCancel,
      positionId: null,
      reason: '已终局证明撤单后待核归档测试',
      updatedAt: now,
    });
    const placeholderVerified = eng.store.listActivePositions('live').find(p => p.kyberOrderHash === ordVerifiedCancel)!;
    eng.store.setMeta(verifiedKyberCancelKey(ordVerifiedCancel), '26600005');
    await eng.dismissPosition({
      requestId: 'f04-dismiss-verified-cancel',
      positionId: placeholderVerified.id,
      note: '已完成 EIP-2935 终局撤单核验归档',
    }, 's1');
    assert.equal(eng.store.getKyberOrder(ordVerifiedCancel)?.status, 'canceled');

    // 1d) R3 审查回归 [A-P2-3]：sanitizeExecError 同步脱敏 wss://、Bearer、apiKey= 与 >64 位 hex 签名
    const scrubbed = sanitizeExecError(new Error(
      `ws fail wss://eth-mainnet.example.com/v2/WS_SECRET_TOKEN_111 auth=Bearer BEARER_SECRET_222 apiKey=BINANCE_ALNUM_KEY_333 sig=0x${'cd'.repeat(65)}`,
    ), 500);
    assert.doesNotMatch(scrubbed, /WS_SECRET_TOKEN_111|BEARER_SECRET_222|BINANCE_ALNUM_KEY_333|cdcdcdcd/i);

    // 2) F04：无关联持仓碎单成交触发 revertKyberProvisionalReorg -> 同样自动生成 attention 占位仓阻断实盘，到期归档同步结清为 expired
    const ord2 = seedExecKyberOrder(eng.store, world.vaultAddress, 9102, now, {
      operatorAddress: OP_ADDR,
      positionId: null,
      makingAmountRaw: '100000000',
      takingAmountRaw: '110000000000000000000',
      expiredAt: nowSec + 300,
    });
    const dustTx = '0x' + 'b2'.repeat(32);
    eng.store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: ord2,
      txHash: dustTx,
      logIndex: 0,
      makingAmountRaw: '4000000',
      takingAmountRaw: '4400000000000000000',
      feeAmountRaw: '4000',
      blockNumber: 26_600_010,
      blockHash: '0x' + 'c2'.repeat(32),
      confirmations: 2,
      updatedAt: now,
    });
    const reverted = eng.store.revertKyberProvisionalReorg({
      txHash: dustTx,
      logIndex: 0,
      reason: '区块重组回退无仓位碎单成交',
      updatedAt: now,
    });
    assert.equal(reverted, true);
    assert.equal(eng.store.getKyberOrder(ord2)?.status, 'attention');
    const activeAfterReorg = eng.store.listActivePositions('live');
    assert.equal(activeAfterReorg.length, 1, '无仓位碎单重组回退须自动生成 attention 占位仓');
    const placeholder2 = activeAfterReorg[0]!;
    assert.equal(placeholder2.kyberOrderHash, ord2);
    assert.equal(placeholder2.apxQtyRaw, '0');
    assert.equal(placeholder2.realizedPnlUsd, null);

    await assert.rejects(
      () => eng.start({
        requestId: 'f04-start-blocked-2',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: world.vaultAddress,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'attention_pending',
    );
    await assert.rejects(
      () => eng.dismissPosition({
        requestId: 'f04-dismiss-early-2',
        positionId: placeholder2.id,
        force: true,
        note: '未到期强归档',
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'open_orders',
    );

    nowSec += 372;
    now = nowSec * 1000;
    world.setTimestamp(nowSec);
    await eng.tick();
    assert.equal(remainingReads, 2);
    await eng.dismissPosition({
      requestId: 'f04-dismiss-expired-2',
      positionId: placeholder2.id,
      note: '重组碎单到期核清',
    }, 's1');
    assert.equal(eng.store.getKyberOrder(ord2)?.status, 'expired');
    assert.equal(eng.store.hasAttentionKyberOrder('live'), false);

    // 3) F13：存在未终局 provisional fill 时，dismissPosition（含 force=true）必须抛 409 provisional_fill_pending
    const ord3 = seedExecKyberOrder(eng.store, world.vaultAddress, 9103, now, {
      operatorAddress: OP_ADDR,
      makingAmountRaw: '500000000',
      takingAmountRaw: '550000000000000000000',
      expiredAt: nowSec - 10,
    });
    const provTx = '0x' + 'd3'.repeat(32);
    const opened = eng.store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: ord3,
      txHash: provTx,
      logIndex: 0,
      makingAmountRaw: '500000000',
      takingAmountRaw: '550000000000000000000',
      feeAmountRaw: '500000',
      blockNumber: 26_600_020,
      blockHash: '0x' + 'e3'.repeat(32),
      confirmations: 2,
      updatedAt: now,
      openPosition: {
        positionId: 'pos-f13-provisional',
        hedgeRatio: 0.75,
        provisional: true,
      },
    });
    assert.ok(opened?.position);
    const pos3 = opened!.position!;
    eng.store.updatePosition({
      ...pos3,
      status: 'attention',
      attentionReason: '模拟对冲异常转入人工核对（链上成交仍未终局）',
      updatedAt: now,
    });
    assert.equal(eng.store.hasActiveProvisionalOrderForPosition(pos3.id), true);

    await assert.rejects(
      () => eng.dismissPosition({
        requestId: 'f13-dismiss-provisional-blocked',
        positionId: pos3.id,
        force: true,
        note: '尝试在 provisional fill 未终局时强制归档',
      }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'provisional_fill_pending',
    );
    assert.equal(eng.store.getPosition(pos3.id)?.status, 'attention');

    // 晋升成交至 finalized 并结清挂单后，即可正常归档并解锁实盘启动
    assert.equal(eng.store.promoteKyberProvisionalFill(provTx, 0, now), true);
    eng.store.updateKyberOrder({ orderHash: ord3, status: 'filled', updatedAt: now, cancelRequestedAt: null, error: null });
    await eng.dismissPosition({
      requestId: 'f13-dismiss-after-finalized',
      positionId: pos3.id,
      note: '区块终局确认后核实归档',
    }, 's1');
    assert.equal(eng.store.getPosition(pos3.id)?.status, 'closed');

    const started = await eng.start({
      requestId: 'f04-f13-start-ok',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: world.vaultAddress,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    assert.equal(started.status, 'running');
    await eng.stop({ requestId: 'f04-f13-stop', expectedSessionId: started.sessionId }, 's1');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('全链路审计回归（P0-3 / P0-4 / P1-D2 / P1-D3 / P1-D15 / P1-D16 / P1-D25 / P1-D26）：CoW 阻断禁穿透 Kyber、同 nonce 逐单防吞噬、L207 换盘拒删、自愈与退出定价', async () => {
  const OWNER_ADDR = new Wallet('0x' + 'b1'.repeat(32)).address.toLowerCase();
  const OP_PK = '0x' + 'b2'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OP_PK_B = '0x' + 'b3'.repeat(32);
  const OP_ADDR_B = new Wallet(OP_PK_B).address.toLowerCase();

  // 1) P0-3 + P0-4(Vault) + P1-D16 + P1-D25 + P1-D26：
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-batch1-cow-'));
    let now = 1_806_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({
      ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3,
      operatorEthWei: 2n * 10n ** 18n, vaultUsdcRaw: 10_000_000_000n, usdcAllowRaw: 10_000_000_000n,
      cr1e8: 98_500_000n, nowSec,
    });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
    let kyberSignCalls = 0;
    const fakeKyber: KyberClient = {
      async requestSignMessage() { kyberSignCalls++; throw new Error('must not sign kyber when CoW blocked'); },
      async postOrder() { kyberSignCalls++; throw new Error('must not post kyber'); },
      async listAccountOrders() { return []; },
    };
    let snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '901', strcMark: 100, strcOracleUsd: 100 });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => snap, binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, kyberClient: fakeKyber, createRpcClient: () => world.rpc,
      now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      await eng.recoverOnBoot(new AbortController().signal);
      await eng.saveConfig({
        requestId: 'p03-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          kyberEnabled: true,
          kyberSharePct: 50,
          maxTotalUsdc: 2000,
          minEthGas: 0.05,
          tiers: [{ discountPct: 10, amountUsdc: 1000, enabled: true }],
        },
      }, 's1');
      // P0-3：注入金库代码指纹漂移（codeHashMismatch）触发 cowTierJobs 全局阻断 -> 必须 return，绝不穿透调用 kyber.requestSignMessage
      const badCodeRpc: RpcClient = {
        async request(m, p) {
          if (m === 'eth_getCode' && String(p[0] ?? '').toLowerCase() === world.vaultAddress.toLowerCase()) return '0x60016000';
          return world.rpc.request(m, p);
        },
        async batch(calls) {
          const replies = await world.rpc.batch(calls);
          return replies.map((r, i) => {
            if (calls[i]!.method === 'eth_getCode' && String(calls[i]!.params[0] ?? '').toLowerCase() === world.vaultAddress.toLowerCase()) {
              return { ok: true as const, result: '0x60016000' };
            }
            return r;
          });
        },
      };
      await eng.start({
        requestId: 'p03-start', mode: 'live', expectedRevision: 2,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      (eng as unknown as { customCreateRpcClient: () => RpcClient }).customCreateRpcClient = () => badCodeRpc;
      await eng.tick();
      assert.equal(kyberSignCalls, 0, 'P0-3：CoW 命中 codeHashMismatch 全局阻断时必须 return，严禁穿透至 Kyber 挂单');
      (eng as unknown as { customCreateRpcClient: () => RpcClient }).customCreateRpcClient = () => world.rpc;
      await eng.stop({ requestId: 'p03-stop', expectedSessionId: eng.stateView().sessionId! }, 's1');

      // P0-4：Vault 同 nonce 已有 pending cancel_kyber_orders([hashA]) 时，不相交 cancel_kyber_orders([hashB]) 必拒 409 vault_tx_pending
      const mkKyber = (salt: bigint): KyberDsloOrder => {
        const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
        return {
          salt, makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
          maker: world.vaultAddress.toLowerCase(), receiver: world.vaultAddress.toLowerCase(), allowedSender: ZERO_ADDR,
          makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
          feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
          makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
          predicate: encodeKyberStandardPredicate(world.vaultAddress, 0n, nowSec + 300), interaction: '0x',
        };
      };
      const kOrdA = mkKyber(601n), kOrdB = mkKyber(602n);
      const kHashA = computeKyberOrderDigest(kOrdA);
      eng.store.insertVaultTx({
        txHash: '0x' + 'd1'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders', orderUids: [kHashA], nonce: 0, gasLimit: '100000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      await assert.rejects(
        (eng as unknown as { executeVaultOperatorTx(a: { kind: 'cancel_kyber_orders'; orders: KyberDsloOrder[] },
          o: { reason: string; signal: AbortSignal; urgentGas: boolean; allowAfterTipReceipt: boolean; throwOnError: boolean }): Promise<unknown>; })
          .executeVaultOperatorTx({ kind: 'cancel_kyber_orders', orders: [kOrdB] },
            { reason: 'disjoint kyber rbf', signal: new AbortController().signal, urgentGas: true, allowAfterTipReceipt: true, throwOnError: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'vault_tx_pending',
        'P0-4：同 nonce 不相交 cancel_kyber_orders RBF 必须拒发 409 vault_tx_pending',
      );
      eng.store.db.prepare('DELETE FROM apyx_vault_txs WHERE tx_hash = ?').run('0x' + 'd1'.repeat(32));

      // P1-D25：busy() / busySymbols() / L205 readLedger 覆盖 attention Kyber 单、provisional Kyber 成交与非零碎单桶
      assert.equal(eng.busy().length, 0);
      assert.equal(eng.busySymbols().size, 0);
      const attHash = seedExecKyberOrder(eng.store, world.vaultAddress, 603, now, { status: 'attention', error: 'mismatch' });
      assert.ok(eng.busy().length > 0, 'P1-D25：attention Kyber 挂单须使 busy() 非空');
      assert.equal(eng.busySymbols().has(APYX_HEDGE_SYMBOL), true);
      eng.store.archiveAttentionKyberOrder(attHash, 'canceled', now);
      assert.equal(eng.busy().length, 0);
      const dustHash = seedExecKyberOrder(eng.store, world.vaultAddress, 604, now, { status: 'canceled', expiredAt: nowSec - 10 });
      eng.store.accumulateKyberDustAndMaybeOpenPosition({
        orderHash: dustHash, txHash: '0x' + 'd2'.repeat(32), logIndex: 0,
        makingAmountRaw: '5000000', takingAmountRaw: String(5n * 10n ** 18n), feeAmountRaw: '0',
        blockNumber: 100, blockHash: fakeBlockHash(100), confirmations: 2, updatedAt: now,
      });
      assert.ok(eng.busy().length > 0, 'P1-D25：provisional Kyber 成交与非零碎单桶须使 busy() 非空');
      eng.store.promoteKyberProvisionalFill('0x' + 'd2'.repeat(32), 0, now);
      assert.ok(eng.busy().length > 0, 'P1-D25：终局但尚未清桶的非零碎单余额仍须使 busy() 非空');

      // P1-D26：automaticExitTargetRatio 遵守小于 0.95 的用户 exitTargetRatio=0.90（不再被硬夹至 0.95）
      const dummyPos: ApyxPositionRecord = {
        ...heldApxPosition('pos-p1d26', now),
        walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
        entryUsdcRaw: '500000000', apxQtyRaw: String(600n * 10n ** 18n), anchorCrAtEntry: 1,
      };
      const lowTargetCfg = { ...DEFAULT_APYX_EXEC_CONFIG, exitTargetRatio: 0.90, exitTimeoutHours: 1000 };
      const ratio = automaticExitTargetRatio(lowTargetCfg, dummyPos, snap, now);
      assert.ok(Math.abs(ratio - 0.90) < 1e-9, `P1-D26：exitTargetRatio=0.90 不得被硬下限 0.95 抬高，实为 ${ratio}`);
      // P1-D16：Step 2 超预算裁剪须跳过已过期 open 买单并撤销未过期超额活买单
      await eng.saveConfig({
        requestId: 'p1d16-cfg',
        expectedRevision: 2,
        config: {
          ...DEFAULT_APYX_EXEC_CONFIG,
          kyberEnabled: false,
          kyberSharePct: 0,
          maxTotalUsdc: 600,
          tiers: [
            { discountPct: 10, amountUsdc: 400, enabled: true },
            { discountPct: 14, amountUsdc: 400, enabled: true },
          ],
        },
      }, 's1');
      const expBuy = historicalCowOrder(world.vaultAddress, nowSec - 20, 400_000_000n, 430n * 10n ** 18n, false, OP_PK);
      const liveBuy1 = historicalCowOrder(world.vaultAddress, nowSec + 300, 400_000_000n, 430n * 10n ** 18n, false, OP_PK);
      const liveBuy2 = historicalCowOrder(world.vaultAddress, nowSec + 300, 400_000_000n, 450n * 10n ** 18n, false, OP_PK);
      for (const [ti, r, vt] of [[0, expBuy, nowSec - 20], [0, liveBuy1, nowSec + 300], [1, liveBuy2, nowSec + 300]] as const) {
        cow.orders.set(r.uid, r);
        eng.store.insertCowOrder({
          orderUid: r.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
          owner: world.vaultAddress, operatorAddress: OP_ADDR, vaultEpoch: '1', signingScheme: 'eip1271',
          binanceAccountKey: TEST_BINANCE_KEY, side: 'buy_apx', tierIndex: ti, positionId: null,
          sellToken: r.sellToken, buyToken: r.buyToken, sellAmountRaw: r.sellAmount, buyAmountRaw: r.buyAmount,
          executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
          limitPriceUsd: 0.92, anchorCrAtCreate: 0.985, discountPct: ti === 0 ? 6 : 10, validTo: vt,
          status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
        });
      }
      // 模拟单查 503 让已过期单暂保留在 open，验证 Step 2 裁剪跳过它并撤掉未过期的 liveBuy2
      const origGet = cow.client.getOrder;
      cow.client.getOrder = async (uid, sig) => {
        if (uid === expBuy.uid) throw new CowApiError('uncertain', '503');
        return origGet(uid, sig);
      };
      // 清除上面测试残留的碎单桶以解锁 start('live')
      eng.store.db.prepare('DELETE FROM apyx_kyber_fill_events; DELETE FROM apyx_kyber_dust_buffer; DELETE FROM apyx_kyber_orders').run();
      await eng.start({
        requestId: 'p1d16-start', mode: 'live', expectedRevision: 3,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1');
      await eng.tick();
      assert.equal(eng.store.getCowOrder(expBuy.uid)?.status, 'open', 'P1-D16：已过期 503 买单不纳入撤单目标');
      const liveCanceledCount = [liveBuy1.uid, liveBuy2.uid].filter(uid => {
        const st = eng.store.getCowOrder(uid)?.status;
        return st === 'canceling' || st === 'canceled';
      }).length;
      assert.ok(liveCanceledCount >= 1, 'P1-D16：超预算时须跳过已过期单并撤销未过期活买单');
      cow.client.getOrder = origGet;
      await eng.stop({ requestId: 'p1d16-stop', expectedSessionId: eng.stateView().sessionId! }, 's1');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2) P1-D2（L207 磁盘换钱包后 resetWallet 拒删新钱包 & ownerCalldata 拒产 & 删文件后允许新绑）
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-p1d2-'));
    const now = 1_806_100_000_000;
    const nowSec = Math.floor(now / 1000);
    const worldA = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const worldB = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR_B, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => worldA.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    const dirB = mkdtempSync(join(tmpdir(), 'apyx-audit-p1d2-b-'));
    try {
      await eng.setupWallet({ ...worldA.binding, operatorPrivateKey: OP_PK });
      // 在独立目录生成合法钱包 B 文件并替换磁盘上的 apyx-wallet.json（避免 Windows 下双句柄同开一个 SQLite）
      const engB = new ApyxExecEngine({
        dataDir: dirB, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
        cowClient: cow.client, createRpcClient: () => worldB.rpc, now: () => now, sleep: async () => {}, log: () => {},
      });
      await engB.setupWallet({ ...worldB.binding, operatorPrivateKey: OP_PK_B });
      await engB.drain();
      engB.close();
      writeFileSync(join(dir, APYX_WALLET_FILE), readFileSync(join(dirB, APYX_WALLET_FILE)));
      // 旧引擎内存仍持钱包 A：先调 ownerCalldata 必拒 409 wallet_changed；即使重开旧内存视图再调 resetWallet(A) 亦必拒且不删磁盘钱包 B
      await assert.rejects(
        () => eng.ownerCalldata({ action: 'pause' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_changed',
        'P1-D2：磁盘已替换钱包后 ownerCalldata 必须拒绝 wallet_changed',
      );
      await assert.rejects(
        () => eng.resetWallet({ confirmAddress: worldA.vaultAddress }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && (err.code === 'wallet_changed' || err.code === 'confirm_mismatch'),
        'P1-D2：磁盘已被替换为钱包 B 时，按旧地址 A 调 resetWallet 必须拒绝且不得误删 B',
      );
      assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), true);
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
      rmSync(dirB, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
    }
  }

  // 3) P1-D3（单源毒化 vaultReadHistory -> 换健康 2 节点 RPC 后自愈下调）
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-p1d3-'));
    let now = 1_806_200_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      // 模拟单源毒化历史高水位 H + 5000（corroborated=false）
      const histMap = (eng as unknown as {
        vaultReadHistory: Map<string, { height: number; observedAtMs: number; budget: unknown; corroborated: boolean }>;
      }).vaultReadHistory;
      const key = [...histMap.keys()][0]!;
      const prev = histMap.get(key)!;
      histMap.set(key, { ...prev, height: prev.height + 5000, corroborated: false });
      // 换用返回 >=2 节点新鲜共识的 RPC 刷新 -> 应直接自愈回落至当前规范高度
      const consensusRpc = Object.assign(Object.create(world.rpc), {
        request: world.rpc.request.bind(world.rpc),
        batch: world.rpc.batch.bind(world.rpc),
        getHeadConsensus: () => ({ corroboratedCount: 2, highestBlock: prev.height }),
      }) as RpcClient;
      (eng as unknown as { customCreateRpcClient: () => RpcClient }).customCreateRpcClient = () => consensusRpc;
      await (eng as unknown as { refreshWalletOnchainState: (s: AbortSignal, force: boolean) => Promise<void> })
        .refreshWalletOnchainState(new AbortController().signal, true);
      assert.equal(histMap.get(key)?.height, prev.height, 'P1-D3：单源毒化高水位在 >=2 节点新鲜共识下须自愈回落');
      assert.equal(histMap.get(key)?.corroborated, true);
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4) P1-D15（unwindPosition(forceCloseShortOnly) 挂起期间卖单认领 apxSoldRaw/exitUsdcRaw 不被覆写清零）
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-p1d15-'));
    const now = 1_806_300_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '5' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const pos: ApyxPositionRecord = {
        ...heldApxPosition('pos-p1d15', now),
        walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
        binanceAccountKey: TEST_BINANCE_KEY, status: 'hedged',
        apxQtyRaw: String(500n * 10n ** 18n), entryUsdcRaw: '450000000',
        hedgedStrcQty: '5', targetStrcQty: '5',
      };
      eng.store.insertPosition(pos);
      recordProvenBuy(eng, pos.id, now);
      // 在 eng.checkPositionForExecution 挂起窗口内模拟另一协程已落账卖单 apxSoldRaw / exitUsdcRaw
      const hostObj = (eng as unknown as { eng: { checkPositionForExecution: (...args: unknown[]) => Promise<boolean> } }).eng;
      const origCheck = hostObj.checkPositionForExecution;
      let injected = false;
      hostObj.checkPositionForExecution = async (...args: unknown[]) => {
        const res = await origCheck(...args);
        if (!injected) {
          injected = true;
          const cur = eng.store.getPosition(pos.id)!;
          eng.store.updatePosition({
            ...cur,
            apxSoldRaw: String(200n * 10n ** 18n),
            exitUsdcRaw: '196000000',
            updatedAt: now + 100,
          });
        }
        return res;
      };
      await eng.unwindPosition({
        requestId: 'p1d15-force-short', positionId: pos.id, forceCloseShortOnly: true,
      }, 's1');
      const after = eng.store.getPosition(pos.id)!;
      assert.equal(after.apxSoldRaw, String(200n * 10n ** 18n), 'P1-D15：事务内重读仓位不得覆写并发入账的 apxSoldRaw');
      assert.equal(after.exitUsdcRaw, '196000000', 'P1-D15：事务内重读仓位不得覆写并发入账的 exitUsdcRaw');
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('全链路审计回归（P1-D18 / P1-D22 / P2-32 / P2-41 / P2-42 / P2-46 / P2-48）：Kyber 冷启动多成员核验与孤儿撤单、waitForPeer 预对冲重试、多成员 dismiss 与视图隔离', async () => {
  const OWNER_ADDR = new Wallet('0x' + 'c1'.repeat(32)).address.toLowerCase();
  const OP_PK = '0x' + 'c2'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  const dir = mkdtempSync(join(tmpdir(), 'apyx-audit-batch2-'));
  let now = 1_807_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3,
    operatorEthWei: 2n * 10n ** 18n, vaultUsdcRaw: 10_000_000_000n, usdcAllowRaw: 10_000_000_000n,
    cr1e8: 98_500_000n, nowSec,
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1', shortQty: '0' });
  let remoteKyberList: Array<{
    id: string; orderHash: string; maker: string; makerAsset: string; takerAsset: string;
    makingAmount: string; takingAmount: string; filledMakingAmount: string; filledTakingAmount: string;
    expiredAt: number; createdAt: number; status: string;
  }> = [];
  const fakeKyber: KyberClient = {
    async requestSignMessage() { throw new Error('unused'); },
    async postOrder() { throw new Error('unused'); },
    async listAccountOrders() { return remoteKyberList; },
  };
  const snap = makeSnapshot({ now, cappedCr: 0.985, cappedCrRoundId: '905', strcMark: 100, strcOracleUsd: 100 });
  snap.protocol.apyVaultRate = 1.2;
  const testCoord = createApyxL205Coordinator({});
  const eng = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => snap, binance: bn.connector, binanceBinding: BINANCE_BINDING,
    cowClient: cow.client, kyberClient: fakeKyber, createRpcClient: () => world.rpc, l205Coordinator: testCoord,
    now: () => now, sleep: async () => {}, log: () => {},
  });
  try {
    await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });

    // 1) P1-D22：远端 Kyber 孤儿单探针（kyber_channel_used=1）检测到未入库活跃买单 -> 触发 advance_kyber_nonce 硬撤
    eng.store.setMeta('kyber_channel_used', '1');
    remoteKyberList = [{
      id: 'orphan-1', orderHash: '0x' + 'fa'.repeat(32), maker: world.vaultAddress.toLowerCase(),
      makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      makingAmount: '100000000', takingAmount: String(110n * 10n ** 18n),
      filledMakingAmount: '0', filledTakingAmount: '0', expiredAt: nowSec + 300, createdAt: nowSec - 10, status: 'active',
    }];
    await eng.recoverOnBoot(new AbortController().signal);
    assert.ok(world.broadcastVaultCalls.some(c => c.fn === 'advanceProtocolNonce'), 'P1-D22：远端 Kyber 孤儿买单须触发链上 advanceProtocolNonce 硬撤');
    assert.equal(eng.stateView().bootRecovered, true);
    remoteKyberList = [];

    // 2) P2-41：paused 会话状态下尝试切模式 start({ mode: 'observe' }) 必须拒绝 409，防止覆盖挂起会话
    await eng.saveConfig({
      requestId: 'p241-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 2000, tiers: [{ discountPct: 10, amountUsdc: 500, enabled: true }] },
    }, 's1');
    const startedLive = await eng.start({
      requestId: 'p241-start-live', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await eng.pause({ requestId: 'p241-pause-live', expectedSessionId: startedLive.sessionId }, 's1');
    assert.equal(eng.stateView().status, 'paused');
    await assert.rejects(
      () => eng.start({ requestId: 'p241-switch-obs', mode: 'observe', expectedRevision: 2 }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409,
      'P2-41：paused 状态下禁止直接切模式启动',
    );
    await eng.stop({ requestId: 'p241-stop-live', expectedSessionId: startedLive.sessionId }, 's1');

    // 3) P2-48：stateView().summary 按 eng.mode 隔离（observe 视图不混入 live 持仓），且 apyUSD 按 apyVaultRate=1.2 折算至 heldApxUsd
    const obsPos: ApyxPositionRecord = {
      ...heldApxPosition('pos-p248-obs', now),
      mode: 'observe', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      baseAsset: 'apyUSD', entryVaultRate: 1.2,
      apxQtyRaw: String(100n * 10n ** 18n), apxSoldRaw: '0', entryUsdcRaw: '110000000',
      status: 'hedged', hedgedStrcQty: '1.1', targetStrcQty: '1.1',
    };
    const livePos: ApyxPositionRecord = {
      ...heldApxPosition('pos-p248-live', now),
      mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      binanceAccountKey: TEST_BINANCE_KEY, baseAsset: 'apxUSD',
      apxQtyRaw: String(500n * 10n ** 18n), apxSoldRaw: '0', entryUsdcRaw: '450000000',
      status: 'hedged', hedgedStrcQty: '5', targetStrcQty: '5',
    };
    eng.store.insertPosition(obsPos);
    eng.store.insertPosition(livePos);
    const obsStart = await eng.start({ requestId: 'p248-obs', mode: 'observe', expectedRevision: 2 }, 's1');
    const obsView = eng.stateView();
    assert.equal(obsView.summary.openPositionCount, 1, 'P2-48：observe 模式 summary.openPositionCount 不得混入 live 持仓');
    assert.ok(Math.abs(obsView.summary.heldApxUsd - 120) < 1e-4, `P2-48：100 apyUSD 须按 apyVaultRate=1.2 折算为 120 apxUSD 等值，实为 ${obsView.summary.heldApxUsd}`);
    await eng.stop({ requestId: 'p248-stop', expectedSessionId: obsStart.sessionId }, 's1');
    eng.store.db.prepare('DELETE FROM apyx_positions WHERE id IN (?, ?)').run(obsPos.id, livePos.id);

    // 4) P2-42：多订单合仓的 Kyber 持仓 dismissPosition 检查 apyx_kyber_fill_events 的全部成员订单（不仅 kyberOrderHash）
    const hMem1 = seedExecKyberOrder(eng.store, world.vaultAddress, 9501, now, { status: 'attention', expiredAt: nowSec + 300, error: 'mismatch' });
    const hMem2 = seedExecKyberOrder(eng.store, world.vaultAddress, 9502, now, { status: 'filled', expiredAt: nowSec - 10 });
    const txM1 = '0x' + 'e1'.repeat(32), txM2 = '0x' + 'e2'.repeat(32);
    eng.store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: hMem1, txHash: txM1, logIndex: 0, makingAmountRaw: '50000000', takingAmountRaw: String(50n * 10n ** 18n),
      feeAmountRaw: '0', blockNumber: 100, blockHash: fakeBlockHash(100), confirmations: 2, updatedAt: now,
    });
    const merged = eng.store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: hMem2, txHash: txM2, logIndex: 0, makingAmountRaw: '60000000', takingAmountRaw: String(60n * 10n ** 18n),
      feeAmountRaw: '0', blockNumber: 101, blockHash: fakeBlockHash(101), confirmations: 2, updatedAt: now,
      openPosition: { positionId: 'pos-p242-multi', hedgeRatio: 1, provisional: false },
    })!;
    assert.ok(merged.position);
    assert.equal(eng.store.promoteKyberProvisionalFill(txM1, 0, now), true);
    eng.store.updatePosition({ ...merged.position!, status: 'attention', attentionReason: 'test multi-order dismiss', updatedAt: now });
    // kyberOrderHash 是已终局的 hMem2，但成员 hMem1 仍是未到期且未证实撤单的 attention 单 -> dismissPosition 必须拦截！
    await assert.rejects(
      () => eng.dismissPosition({ requestId: 'p242-dismiss-blocked', positionId: 'pos-p242-multi', force: true, note: 'try dismiss' }, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'open_orders',
      'P2-42：合仓成员订单 hMem1 处于未核清 attention，dismissPosition 不得仅查 kyberOrderHash 放行',
    );
    eng.store.setMeta(verifiedKyberCancelKey(hMem1), '101');
    await eng.dismissPosition({ requestId: 'p242-dismiss-ok', positionId: 'pos-p242-multi', note: 'all members terminal' }, 's1');
    assert.equal(eng.store.getPosition('pos-p242-multi')?.status, 'closed');
    assert.equal(eng.store.getKyberOrder(hMem1)?.status, 'canceled', 'P2-42：归档多成员异常仓须同步归档成员异常订单 hMem1');

    // 5) P2-32：hedger waitForPeer 在 allowProvisionalHedge=true 遇到同账户另一持仓未结原单（ApyxPeerOrderPendingError）时写 strc_peer_wait 而非升级 attention 停机
    const peerPos: ApyxPositionRecord = {
      ...heldApxPosition('pos-p232-peer', now),
      walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      binanceAccountKey: TEST_BINANCE_KEY, status: 'hedging',
      apxQtyRaw: String(450n * 10n ** 18n), entryUsdcRaw: '400000000',
      hedgedStrcQty: '0', targetStrcQty: '4',
    };
    eng.store.insertPosition(peerPos);
    eng.store.insertHedge({
      clientOrderId: 'apyx-peer-unsettled-1', positionId: peerPos.id, mode: 'live', role: 'hedge', attempt: 1,
      binanceAccountKey: TEST_BINANCE_KEY,
      symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
      limitPrice: '100', qty: '4', filledQty: '0', avgPrice: null, feeUsd: 0, status: 'unknown', remoteId: 'rem-peer-1',
      sentAt: now - 1000, ackAt: null, error: 'timeout',
    });
    const provBuy = historicalCowOrder(world.vaultAddress, nowSec + 180, 400_000_000n, 450n * 10n ** 18n, false, OP_PK);
    eng.store.insertCowOrder({
      orderUid: provBuy.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
      owner: world.vaultAddress, operatorAddress: OP_ADDR, vaultEpoch: '1', signingScheme: 'eip1271',
      binanceAccountKey: TEST_BINANCE_KEY, side: 'buy_apx', tierIndex: 0, positionId: null,
      sellToken: provBuy.sellToken, buyToken: provBuy.buyToken,
      sellAmountRaw: provBuy.sellAmount, buyAmountRaw: provBuy.buyAmount,
      executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.88, anchorCrAtCreate: 1, discountPct: 12, validTo: provBuy.validTo,
      status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
    });
    assert.ok(eng.store.claimProvisionalBuyFill({
      orderUid: provBuy.uid, positionId: 'pos-p232-prov', hedgeRatio: 1,
      executedSellRaw: provBuy.sellAmount, executedBuyRaw: provBuy.buyAmount,
      blockNumber: 120, blockHash: fakeBlockHash(120), updatedAt: now,
    }));
    const peerOut = await eng.hedger.hedgePosition('pos-p232-prov', DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal, { provisional: true });
    assert.equal(peerOut.ok, false);
    assert.equal(eng.store.getPosition('pos-p232-prov')?.status, 'provisional_hedging', 'P2-32：预对冲遇 ApyxPeerOrderPendingError 不得升级 attention');
    assert.equal(eng.store.getMeta('strc_peer_wait:pos-p232-prov'), 'hedge', 'P2-32：须写入 strc_peer_wait 待下拍自动重试');

    // 6) P2-46：refreshL205Status 并发过期响应不得覆盖更新的 l205BlockedReason
    eng.store.db.prepare('DELETE FROM apyx_hedges; DELETE FROM apyx_positions; DELETE FROM apyx_cow_orders').run();
    let resolveSlow!: (v: { status: 'blocked'; reason: string }) => void;
    let callIdx = 0;
    const origVerify = testCoord.verifyAccount.bind(testCoord);
    (testCoord as unknown as { verifyAccount: (...args: unknown[]) => Promise<unknown> }).verifyAccount = () => {
      callIdx++;
      if (callIdx === 1) return new Promise(r => { resolveSlow = r; });
      return Promise.resolve({ status: 'ok', reason: null });
    };
    const refreshFn = (eng as unknown as { refreshL205Status: (s: AbortSignal, force?: boolean) => Promise<void> }).refreshL205Status;
    const pSlow = refreshFn.call(eng, new AbortController().signal, true);
    const pFast = refreshFn.call(eng, new AbortController().signal, true);
    await pFast;
    assert.equal((eng as unknown as { l205BlockedReason: string | null }).l205BlockedReason, null);
    resolveSlow({ status: 'blocked', reason: '陈旧的旧响应阻断' });
    await pSlow;
    assert.equal((eng as unknown as { l205BlockedReason: string | null }).l205BlockedReason, null, 'P2-46：先发起后返回的过期 L205 检查不得覆盖更新状态');
    (testCoord as unknown as { verifyAccount: typeof origVerify }).verifyAccount = origVerify;
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 #90 复审闭环（P1-1 / P1-2 / P1-3 / P2-1 CoW）：历史已结案碎单不反复停机、停机态 Kyber 失败/回滚/替换保 canceling、>=2 链尖确认放行 Kyber 补撤与 CoW 同 nonce 精准 RBF', async () => {
  const OP_PK = '0x' + '95'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = '0x0000000000000000000000000000000000009501';

  // ---- 1) P1-1：已人工结案的历史 Kyber 碎单重组（!fill.positionId）在重启恢复/recoverConfirmedExposure 时不再反复 triggerHalt；未结案或归属匹配仍补完停机，异金库/异账户不误停 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p11-'));
    const now = 1_807_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const hostObj = (eng as unknown as {
        eng: {
          status: string;
          haltReason: string | null;
        };
      }).eng;

      // 1a) 同金库异账户未结案碎单重组 -> 不得误停当前账户
      const foreignAcctHash = seedExecKyberOrder(eng.store, world.vaultAddress, 9801, now, {
        status: 'attention', binanceAccountKey: 'other-binance-acct', expiredAt: nowSec - 60,
      });
      eng.store.accumulateKyberDustAndMaybeOpenPosition({
        orderHash: foreignAcctHash, txHash: '0x' + 'f1'.repeat(32), logIndex: 0,
        makingAmountRaw: '5000000', takingAmountRaw: String(5n * 10n ** 18n), feeAmountRaw: '0',
        blockNumber: 100, blockHash: fakeBlockHash(100), confirmations: 2, updatedAt: now,
      });
      eng.store.revertKyberProvisionalReorg({
        txHash: '0x' + 'f1'.repeat(32), logIndex: 0, reason: 'foreign dust reorg', updatedAt: now,
      });
      eng.store.setMeta('halt_reason', null);
      hostObj.haltReason = null;
      hostObj.status = 'running';
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(hostObj.status, 'running', '异 Binance 账户的历史碎单重组不得误停当前账户');
      assert.equal(hostObj.haltReason, null);

      // 1b) 当前金库 + 当前账户未结案碎单重组 -> 首次恢复必须补完 triggerHalt
      const ownHash = seedExecKyberOrder(eng.store, world.vaultAddress, 9802, now, {
        status: 'open', binanceAccountKey: TEST_BINANCE_KEY, expiredAt: nowSec - 60,
      });
      const ownTx = '0x' + 'f2'.repeat(32);
      eng.store.accumulateKyberDustAndMaybeOpenPosition({
        orderHash: ownHash, txHash: ownTx, logIndex: 0,
        makingAmountRaw: '5000000', takingAmountRaw: String(5n * 10n ** 18n), feeAmountRaw: '0',
        blockNumber: 101, blockHash: fakeBlockHash(101), confirmations: 2, updatedAt: now,
      });
      eng.store.revertKyberProvisionalReorg({
        txHash: ownTx, logIndex: 0, reason: 'own dust reorg', updatedAt: now,
      });
      // 模拟崩溃前未完成 triggerHalt
      eng.store.setMeta('halt_reason', null);
      hostObj.haltReason = null;
      hostObj.status = 'running';
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(hostObj.status, 'halted', '未人工结案的当前金库/账户碎单重组必须补完 triggerHalt');
      assert.match(hostObj.haltReason ?? '', /Kyber 碎单成交/);

      // 1c) 人工 dismissPosition 结案（占位仓转 closed + 原单归档 canceled）并重开实盘后，重启/恢复绝不再反复 triggerHalt
      const placeholder = eng.store.listActivePositions('live').find(p => p.kyberOrderHash === ownHash);
      assert.ok(placeholder, 'revertKyberProvisionalReorg 应已创建占位异常仓');
      eng.store.setMeta(verifiedKyberCancelKey(ownHash), '102');
      await eng.dismissPosition({ requestId: 'p11-dismiss', positionId: placeholder.id, note: '已人工核实结案' }, 's1');
      assert.equal(eng.store.getPosition(placeholder.id)?.status, 'closed');
      assert.equal(eng.store.getKyberOrder(ownHash)?.status, 'canceled');
      eng.store.setMeta('halt_reason', null);
      hostObj.haltReason = null;
      hostObj.status = 'running';
      await eng.recoverOnBoot(new AbortController().signal);
      assert.equal(hostObj.status, 'running', '已人工结案的历史 Kyber 碎单重组重启恢复后绝不可再次触发 triggerHalt');
      assert.equal(hostObj.haltReason, null);
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) P1-2：停机/急停下 Kyber 硬撤预检失败、reverted、replaced 全部保持 status='canceling' 且仅清 cancelRequestedAt=null ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p12-'));
    const now = 1_807_100_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const hostObj = (eng as unknown as {
        eng: {
          status: string;
          haltReason: string | null;
          cancelAllActiveBuyOrders: (reason: string, signal: AbortSignal, waitMs?: number, opts?: { urgentGas?: boolean }) => Promise<void>;
          executeVaultOperatorTx: (...args: unknown[]) => Promise<unknown>;
          reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>>;
        };
      }).eng;
      const origExecTx = hostObj.executeVaultOperatorTx;
      const mkKyber = (salt: number, status: 'open' | 'canceling', cancelRequestedAt: number | null = null) => {
        const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
        const ord: KyberDsloOrder = {
          salt: BigInt(salt), makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
          maker: world.vaultAddress.toLowerCase(), receiver: world.vaultAddress.toLowerCase(), allowedSender: ZERO_ADDR,
          makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
          feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
          makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
          predicate: encodeKyberStandardPredicate(world.vaultAddress.toLowerCase(), 0n, nowSec + 300), interaction: '0x',
        };
        const h = computeKyberOrderDigest(ord);
        eng.store.insertKyberOrder({
          orderHash: h, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
          binanceAccountKey: TEST_BINANCE_KEY, baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
          owner: world.vaultAddress, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
          makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
          filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
          salt: String(salt), predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
          limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
          expiredAt: nowSec + 300, protocolNonce: '0', status, createdAt: now, updatedAt: now, cancelRequestedAt, error: null,
        });
        return h;
      };

      // 2a) cancelAllActiveBuyOrders(urgentGas: true) 遇 vault_tx_pending -> 必须透传 keepCancelingOnFailure 保持 canceling + cancelRequestedAt=null
      const koUrgent = mkKyber(9811, 'open', null);
      hostObj.status = 'halted';
      hostObj.haltReason = '测试熔断停机';
      hostObj.executeVaultOperatorTx = async () => ({ tx: null, errorCode: 'vault_tx_pending', error: 'busy' });
      await hostObj.cancelAllActiveBuyOrders('急停全撤', new AbortController().signal, 0, { urgentGas: true });
      hostObj.executeVaultOperatorTx = origExecTx;
      assert.equal(eng.store.getKyberOrder(koUrgent)?.status, 'canceling', 'P1-2：停机/急停硬撤失败不得误回退 open');
      assert.equal(eng.store.getKyberOrder(koUrgent)?.cancelRequestedAt, null);

      // 2b) reconcilePendingVaultTxs 停机态下：reverted 与 replaced（含 ownConfirmed 未覆盖替换与外部替换）全部保持 canceling 仅清 cancelRequestedAt=null
      const koReverted = mkKyber(9812, 'canceling', now);
      const koOwnReplaced = mkKyber(9813, 'canceling', now);
      const koExtReplaced = mkKyber(9814, 'canceling', now);
      const revertedTx = '0x' + 'b1'.repeat(32);
      const ownConfirmedTx = '0x' + 'b2'.repeat(32);
      const replacedByOwnTx = '0x' + 'b3'.repeat(32);
      const replacedByExtTx = '0x' + 'b4'.repeat(32);
      const extWinnerTx = '0x' + 'b5'.repeat(32);
      const baseH = 20_001_000;
      eng.store.insertVaultTx({
        txHash: revertedTx, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders', orderUids: [koReverted], nonce: 10, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      eng.store.insertVaultTx({
        txHash: ownConfirmedTx, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders', orderUids: ['0x' + '99'.repeat(32)], nonce: 11, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'confirmed', blockNumber: baseH + 1, blockHash: fakeBlockHash(baseH + 1), createdAt: now, updatedAt: now, error: null,
      });
      eng.store.insertVaultTx({
        txHash: replacedByOwnTx, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders', orderUids: [koOwnReplaced], nonce: 11, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      eng.store.insertVaultTx({
        txHash: replacedByExtTx, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders', orderUids: [koExtReplaced], nonce: 12, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      const finalizedH = baseH + 5;
      const fakeRpc: RpcClient = {
        async request(method, params) {
          if (method === 'eth_chainId') return '0x1';
          if (method === 'eth_getBlockByNumber') {
            const tag = params[0];
            const includeTxs = Boolean(params[1]);
            const h = tag === 'finalized' || tag === 'latest' ? finalizedH : Number(BigInt(String(tag)));
            const base = { number: toQuantity(h), hash: fakeBlockHash(h), parentHash: fakeBlockHash(h - 1), timestamp: toQuantity(nowSec) };
            if (!includeTxs) return base;
            if (h === baseH) return { ...base, transactions: [{ hash: revertedTx, from: OP_ADDR, nonce: toQuantity(10) }] };
            if (h === baseH + 1) return { ...base, transactions: [{ hash: ownConfirmedTx, from: OP_ADDR, nonce: toQuantity(11) }] };
            if (h === baseH + 2) return { ...base, transactions: [{ hash: extWinnerTx, from: OP_ADDR, nonce: toQuantity(12) }] };
            return { ...base, transactions: [] };
          }
          if (method === 'eth_getTransactionReceipt') {
            const reqHash = String(params[0]).toLowerCase();
            if (reqHash === revertedTx) {
              return { transactionHash: revertedTx, from: OP_ADDR, status: '0x0', blockNumber: toQuantity(baseH), blockHash: fakeBlockHash(baseH), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' };
            }
            if (reqHash === ownConfirmedTx) {
              return { transactionHash: ownConfirmedTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(baseH + 1), blockHash: fakeBlockHash(baseH + 1), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' };
            }
            if (reqHash === extWinnerTx) {
              return { transactionHash: extWinnerTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(baseH + 2), blockHash: fakeBlockHash(baseH + 2), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' };
            }
            return null;
          }
          if (method === 'eth_getBlockReceipts') {
            const h = Number(BigInt(String(params[0])));
            if (h === baseH) return [{ transactionHash: revertedTx, from: OP_ADDR, status: '0x0', blockNumber: toQuantity(baseH), blockHash: fakeBlockHash(baseH), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' }];
            if (h === baseH + 1) return [{ transactionHash: ownConfirmedTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(baseH + 1), blockHash: fakeBlockHash(baseH + 1), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' }];
            if (h === baseH + 2) return [{ transactionHash: extWinnerTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(baseH + 2), blockHash: fakeBlockHash(baseH + 2), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' }];
            return [];
          }
          if (method === 'eth_getTransactionCount') {
            const tag = params[1];
            const h = tag === 'latest' || tag === 'finalized' ? finalizedH : Number(BigInt(String(tag)));
            if (h >= baseH + 2) return toQuantity(13);
            if (h >= baseH + 1) return toQuantity(12);
            if (h >= baseH) return toQuantity(11);
            return toQuantity(10);
          }
          if (method === 'eth_call') {
            const to = String((params[0] as { to?: string }).to ?? '').toLowerCase();
            if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') {
              const data = String((params[0] as { data?: string }).data ?? '');
              return fakeBlockHash(Number(BigInt(data)));
            }
          }
          return world.rpc.request(method, params);
        },
        async batch(calls) {
          const out: RpcOutcome[] = [];
          for (const c of calls) {
            try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
            catch (err) { out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) }); }
          }
          return out;
        },
      };
      const origCreateRpc = (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient;
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = () => fakeRpc;
      await hostObj.reconcilePendingVaultTxs(new AbortController().signal);
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = origCreateRpc;

      for (const [label, h] of [
        ['reverted', koReverted],
        ['ownConfirmed 未覆盖替换', koOwnReplaced],
        ['外部替换', koExtReplaced],
      ] as const) {
        const rec = eng.store.getKyberOrder(h)!;
        assert.equal(rec.status, 'canceling', `P1-2(${label})：停机态下必须保持 status='canceling' 留在补撤与冷启动门禁集合`);
        assert.equal(rec.cancelRequestedAt, null, `P1-2(${label})：必须清 cancelRequestedAt=null 以便后续补撤`);
      }
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) P1-3 + P2-1(CoW)：retryUidOnlyCowCancels 不再被 listPendingVaultTxs.length===0 阻塞 13 分钟，且 CoW RBF 仅聚合当前 operator 最高 nonce ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-p13-'));
    let now = 1_807_200_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const hostObj = (eng as unknown as {
        eng: {
          retryUidOnlyCowCancels: (s: AbortSignal) => Promise<void>;
          cancelOrderBatch: (orders: readonly unknown[], reason: string, signal: AbortSignal, opts?: { urgentGas?: boolean }) => Promise<void>;
          executeVaultOperatorTx: (action: { kind: string; orderUids?: string[]; orders?: KyberDsloOrder[] }, opts: { allowAfterTipReceipt?: boolean }) => Promise<unknown>;
        };
      }).eng;

      // 3a) P1-3：在途 CoW invalidate_orders（nonce 0）仍留在 listPendingVaultTxs 等待 finalized；
      //     未送达 Kyber canceling 单先遇 0 确认 vault_tx_pending（并进入短冷却防刷），冷却过后 >=2 链尖确认时由 allowAfterTipReceipt=true 立即放行！
      const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
      const ord: KyberDsloOrder = {
        salt: 9831n, makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
        maker: world.vaultAddress.toLowerCase(), receiver: world.vaultAddress.toLowerCase(), allowedSender: ZERO_ADDR,
        makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
        makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
        predicate: encodeKyberStandardPredicate(world.vaultAddress.toLowerCase(), 0n, nowSec + 300), interaction: '0x',
      };
      const kHash = computeKyberOrderDigest(ord);
      eng.store.insertKyberOrder({
        orderHash: kHash, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY, baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
        owner: world.vaultAddress, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
        makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
        filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
        salt: '9831', predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
        limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
        expiredAt: nowSec + 300, protocolNonce: '0', status: 'canceling', createdAt: now, updatedAt: now,
        cancelRequestedAt: null, error: 'waiting nonce',
      });
      eng.store.insertVaultTx({
        txHash: '0x' + 'c1'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'invalidate_orders', orderUids: ['0x' + '11'.repeat(56)], nonce: 0, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      assert.equal(eng.store.listPendingVaultTxs(world.vaultAddress).length, 1);

      let tipConfirmed = false;
      const kyberTxCalls: Array<{ kind: string; allowAfterTipReceipt?: boolean }> = [];
      const origExecTx = hostObj.executeVaultOperatorTx;
      hostObj.executeVaultOperatorTx = async (action, opts) => {
        kyberTxCalls.push({ kind: action.kind, allowAfterTipReceipt: opts.allowAfterTipReceipt });
        if (!tipConfirmed) {
          return { tx: null, errorCode: 'vault_tx_pending', error: 'nonce 0 尚为 0 确认' };
        }
        return {
          tx: {
            txHash: '0x' + 'c2'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
            kind: 'cancel_kyber_orders', orderUids: [kHash], nonce: 1, gasLimit: '120000',
            maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
            status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
          },
          broadcastOutcome: 'sent',
        };
      };
      // 首次调用：即使 listPendingVaultTxs.length===1 也不再被硬拦截，透传 allowAfterTipReceipt=true
      await hostObj.retryUidOnlyCowCancels(new AbortController().signal);
      assert.equal(kyberTxCalls.length, 1);
      assert.equal(kyberTxCalls[0]!.kind, 'cancel_kyber_orders');
      assert.equal(kyberTxCalls[0]!.allowAfterTipReceipt, true);
      assert.equal(eng.store.getKyberOrder(kHash)?.cancelRequestedAt, null);

      // 冷却窗口内再次调用（仅推进 2s < 10s 冷却）-> 抑制重复刷日志
      now += 2_000;
      await hostObj.retryUidOnlyCowCancels(new AbortController().signal);
      assert.equal(kyberTxCalls.length, 1, '0 确认短冷却期内不得刷日志重发');

      // 冷却结束后且 nonce 0 已获 >=2 链尖确认（仍留在 listPendingVaultTxs 等 finalized）-> 立即放行 nonce 1 补撤！
      now += 10_000;
      tipConfirmed = true;
      await hostObj.retryUidOnlyCowCancels(new AbortController().signal);
      assert.equal(kyberTxCalls.length, 2);
      assert.notEqual(eng.store.getKyberOrder(kHash)?.cancelRequestedAt, null, 'P1-3：>=2 链尖确认后须立即放行 Kyber 补撤，不得等 13 分钟 finalized');

      // 3b) P2-1(CoW)：cancelOrderBatch 同 nonce 并集 RBF 仅聚合当前 operator 最高 nonce 的 invalidate_orders
      eng.store.db.prepare('DELETE FROM apyx_vault_txs').run();
      const OLD_OP = '0x8888888888888888888888888888888888888888';
      const oldNonceUids = Array.from({ length: 5 }, (_, i) => `0x${(10 + i).toString(16).padStart(112, '0')}`);
      const oldOpUids = Array.from({ length: 5 }, (_, i) => `0x${(20 + i).toString(16).padStart(112, '0')}`);
      const curMaxUid = `0x${'31'.repeat(56)}`;
      const newCow = historicalCowOrder(world.vaultAddress, nowSec + 300, 400_000_000n, 450n * 10n ** 18n, false, OP_PK);
      eng.store.insertCowOrder({
        orderUid: newCow.uid, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress,
        owner: world.vaultAddress, operatorAddress: OP_ADDR, vaultEpoch: '1', signingScheme: 'eip1271',
        binanceAccountKey: TEST_BINANCE_KEY, side: 'buy_apx', tierIndex: 0, positionId: null,
        sellToken: newCow.sellToken, buyToken: newCow.buyToken,
        sellAmountRaw: newCow.sellAmount, buyAmountRaw: newCow.buyAmount,
        executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.88, anchorCrAtCreate: 1, discountPct: 12, validTo: newCow.validTo,
        status: 'open', createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      });
      eng.store.insertVaultTx({
        txHash: '0x' + 'e1'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'invalidate_orders', orderUids: oldNonceUids, nonce: 1, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      eng.store.insertVaultTx({
        txHash: '0x' + 'e2'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OLD_OP,
        kind: 'invalidate_orders', orderUids: oldOpUids, nonce: 50, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      eng.store.insertVaultTx({
        txHash: '0x' + 'e3'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: 'invalidate_orders', orderUids: [curMaxUid], nonce: 2, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });
      const cowDispatches: Array<{ kind: string; orderUids?: string[] }> = [];
      hostObj.executeVaultOperatorTx = async action => {
        cowDispatches.push({ kind: action.kind, orderUids: action.orderUids ? [...action.orderUids].sort() : undefined });
        if (cowDispatches.length === 1) return { tx: null, errorCode: 'vault_tx_pending', error: '同 nonce 逐单撤单未覆盖原批' };
        return {
          tx: {
            txHash: '0x' + 'e4'.repeat(32), vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
            kind: action.kind, orderUids: action.orderUids ?? [], nonce: 2, gasLimit: '140000',
            maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000', worstFeeWei: '420000000000000',
            status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
          },
          broadcastOutcome: 'sent',
        };
      };
      await hostObj.cancelOrderBatch([eng.store.getCowOrder(newCow.uid)!], 'CoW 精准 RBF 聚合', new AbortController().signal, { urgentGas: true });
      hostObj.executeVaultOperatorTx = origExecTx;
      assert.equal(cowDispatches.length, 2);
      assert.equal(cowDispatches[1]!.kind, 'invalidate_orders', '若错误聚合低 nonce/旧 operator 超过 8 单会无谓升级 bump_epoch');
      assert.deepEqual(
        cowDispatches[1]!.orderUids,
        [curMaxUid.toLowerCase(), newCow.uid.toLowerCase()].sort(),
        'P2-1(CoW)：RBF 并集只能聚合当前 operator 最高 nonce(2) 的在途 invalidate_orders',
      );
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('R3 复审 #104 P1-1：recordVaultReceipt 遇回执块 Kyber 协议 nonce 未推进时，停机态保持 canceling 仅清 cancelRequestedAt，运行态仍回退 open', async () => {
  const OP_PK = '0x' + '96'.repeat(32);
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const OWNER_ADDR = '0x0000000000000000000000000000000000009601';
  const runScenario = async (halted: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), `apyx-r3-p11-${halted ? 'halt' : 'run'}-`));
    const now = 1_807_300_000_000;
    const nowSec = Math.floor(now / 1000);
    const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, vaultVersion: 3, nowSec });
    const cow = makeFakeCow();
    const bn = makeFakeBinance({ now: () => now, bid: '100', ask: '100.1' });
    const eng = new ApyxExecEngine({
      dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }), binance: bn.connector, binanceBinding: BINANCE_BINDING,
      cowClient: cow.client, createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log: () => {},
    });
    try {
      await eng.setupWallet({ ...world.binding, operatorPrivateKey: OP_PK });
      const hostObj = (eng as unknown as {
        eng: {
          status: string;
          haltReason: string | null;
          reconcilePendingVaultTxs: (s: AbortSignal) => Promise<Set<number>>;
        };
      }).eng;
      if (halted) {
        hostObj.status = 'halted';
        hostObj.haltReason = '急停测试';
      } else {
        hostObj.status = 'running';
        hostObj.haltReason = null;
      }

      const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
      const ord: KyberDsloOrder = {
        salt: halted ? 9851n : 9852n,
        makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
        takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
        maker: world.vaultAddress.toLowerCase(),
        receiver: world.vaultAddress.toLowerCase(),
        allowedSender: ZERO_ADDR,
        makingAmount: 500_000_000n,
        takingAmount: 550n * 10n ** 18n,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
        makerAssetData: '0x',
        takerAssetData: '0x',
        getMakerAmount: g.getMakerAmount,
        getTakerAmount: g.getTakerAmount,
        predicate: encodeKyberStandardPredicate(world.vaultAddress.toLowerCase(), 0n, nowSec + 300),
        interaction: '0x',
      };
      const kHash = computeKyberOrderDigest(ord);
      eng.store.insertKyberOrder({
        orderHash: kHash, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        binanceAccountKey: TEST_BINANCE_KEY, baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
        owner: world.vaultAddress, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
        makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
        filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
        salt: ord.salt.toString(), predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
        limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
        expiredAt: nowSec + 300, protocolNonce: '0', status: 'open', createdAt: now, updatedAt: now,
        cancelRequestedAt: null, error: null,
      });
      eng.store.updateKyberOrder({
        orderHash: kHash, status: 'canceling', cancelRequestedAt: now, updatedAt: now, error: '急停撤单在途',
      });
      const pauseTx = '0x' + (halted ? 'f1' : 'f2').repeat(32);
      const txH = 20_002_000;
      const finH = txH + 4;
      eng.store.insertVaultTx({
        txHash: pauseTx, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR,
        kind: halted ? 'emergency_pause' : 'advance_kyber_nonce', orderUids: [], nonce: 20, gasLimit: '120000',
        maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '240000000000000',
        status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
      });

      const fakeRpc: RpcClient = {
        async request(method, params) {
          if (method === 'eth_chainId') return '0x1';
          if (method === 'eth_getBlockByNumber') {
            const tag = params[0];
            const h = tag === 'finalized' || tag === 'latest' ? finH : Number(BigInt(String(tag)));
            return { number: toQuantity(h), hash: fakeBlockHash(h), parentHash: fakeBlockHash(h - 1), timestamp: toQuantity(nowSec) };
          }
          if (method === 'eth_getTransactionReceipt') {
            if (String(params[0]).toLowerCase() === pauseTx) {
              return { transactionHash: pauseTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(txH), blockHash: fakeBlockHash(txH), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' };
            }
            return null;
          }
          if (method === 'eth_getBlockReceipts') {
            const h = Number(BigInt(String(params[0])));
            if (h === txH) {
              return [{ transactionHash: pauseTx, from: OP_ADDR, status: '0x1', blockNumber: toQuantity(txH), blockHash: fakeBlockHash(txH), gasUsed: '0xc350', effectiveGasPrice: '0xb2d05e00' }];
            }
            return [];
          }
          if (method === 'eth_getTransactionCount') return toQuantity(21);
          if (method === 'eth_call') {
            const to = String((params[0] as { to?: string }).to ?? '').toLowerCase();
            if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') {
              return fakeBlockHash(Number(BigInt(String((params[0] as { data?: string }).data ?? '0x0'))));
            }
            // 回执块读取到的 Kyber 协议 nonce 仍为 0（<= order.protocolNonce 0），未证实失效
            if (to === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
              return '0x' + '0'.repeat(64);
            }
          }
          return world.rpc.request(method, params);
        },
        async batch(calls) {
          const out: RpcOutcome[] = [];
          for (const c of calls) {
            try { out.push({ ok: true, result: await this.request(c.method, c.params) }); }
            catch (err) { out.push({ ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) }); }
          }
          return out;
        },
      };
      const origCreateRpc = (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient;
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = () => fakeRpc;
      await hostObj.reconcilePendingVaultTxs(new AbortController().signal);
      (eng as unknown as { customCreateRpcClient?: (u: string, s: AbortSignal) => RpcClient }).customCreateRpcClient = origCreateRpc;

      const updated = eng.store.getKyberOrder(kHash)!;
      assert.equal(updated.cancelRequestedAt, null, '回执 nonce 未推进时应清空 cancelRequestedAt 以便后续补撤');
      if (halted) {
        assert.equal(updated.status, 'canceling', '#104 P1-1：停机态 recordVaultReceipt 不得把 canceling 回退为 open');
        assert.match(updated.error ?? '', /停机态保持 canceling/);
      } else {
        assert.equal(updated.status, 'open', '运行态 recordVaultReceipt 遇 nonce 未推进仍回退为 open');
      }
    } finally {
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  await runScenario(true);
  await runScenario(false);
});
