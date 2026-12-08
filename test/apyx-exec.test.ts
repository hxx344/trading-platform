import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AbiCoder, getCreateAddress, id, Interface, recoverAddress, toQuantity, Transaction, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_HEDGE_SYMBOL,
  APYX_REFERENCE,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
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
import {
  computeCowOrderDigest,
  COW_DEFAULT_APP_DATA_HASH,
  hashCowOrderStruct,
  signCowOrder,
  signVaultCowOrder,
} from '../src/apyx/cow-eip712.ts';
import { createCowClient, CowApiError, type CowClient, type CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import {
  ApyxExecEngine,
  computeBuyLadderBudget,
  COW_ROLLOVER_CANCEL_REASON,
  FINALIZING_TAIL_POLL_INTERVAL_MS,
  isFinalizingRolloverTail,
  MAX_FINALIZING_TAIL_AGE_SEC,
} from '../src/apyx/exec-engine.ts';
import { ApyxExecStore, cowProofKey } from '../src/apyx/exec-store.ts';
import { restoreCowProof } from '../src/apyx/cow-finality.ts';
import { settleArchivedHedge } from '../src/apyx/settle-archived-hedge.ts';
import {
  APYX_MAX_SUPPLY_SPIKE_PCT,
  computeConservativeAnchor,
  computeExitSellPricing,
  DEFAULT_APYX_EXEC_CONFIG,
  evaluateProtocolFundamentals,
  hedgeAccountKey,
  type ApyxKyberOrderRecord,
  type ApyxHedgeRecord,
  type ApyxPositionRecord,
} from '../src/apyx/exec-types.ts';
import { ApyxStrcHedger } from '../src/apyx/hedger.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import {
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  computeVaultOrderApprovalDigest,
  decodeVaultState,
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeApproveRelayerCall,
  encodeCancelOwnershipTransferCall,
  encodeGetStateCall,
  encodeInvalidateOrdersCall,
  encodeIsValidSignatureCall,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeTransferOwnershipCall,
  encodeWithdrawTokenCall,
  VAULT_BALANCE_ERC20,
  VAULT_KIND_SELL,
  type VaultGuardConfig,
} from '../src/apyx/vault-codec.ts';
import {
  broadcastSignedTransaction,
  buildVaultOwnerCalldata,
  checkApproveReceipt,
  matchesFinalizedCowTrade,
  planVaultOperatorTx,
  readLegacyDeployIdentity,
  readOnchainCowFilledAmount,
  readOnchainVaultWalletState,
  readOnchainWalletState,
  verifyCowOrphanApproval,
} from '../src/apyx/wallet.ts';
import { hexOf } from '../src/mev/codec.ts';
import { openApyx } from '../src/service/apyx.ts';
import { ContractError, type AccountBinding, type AccountSnapshot, type Instrument, type Quote } from '../src/contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';
import {
  cowReport,
  createExecMockRpc,
  createFlashLoopMockRpc,
  defaultFlashLoopMockChain,
  EIP2935_HISTORY_ADDR as historyAddress,
  executeMockAggregate3,
  logsForBlock,
  makeExecFakeBinance,
  makeExecSnapshot as makeSnapshot,
  makeFakeCow,
  MULTICALL3_IFACE,
  numericBlockHash,
  numericHistoryHash,
  tradeLog,
  type ExecMockRpcState,
  type SyntheticCowOrder,
} from './helpers/apyx-fixtures.ts';

const TEST_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TEST_WALLET = new Wallet(TEST_PK);
const TEST_ADDR = TEST_WALLET.address.toLowerCase();
const OTHER_PK = '0x2222222222222222222222222222222222222222222222222222222222222222';
const OTHER_ADDR = new Wallet(OTHER_PK).address.toLowerCase();
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TEST_VAULT_DOMAIN_NAME = 'VaultCore';
const TEST_VAULT_DOMAIN_VERSION = '1';
const TEST_VAULT_RUNTIME_CODE = '0x600160005260206000f3';
const TEST_VAULT_CODE_HASH = computeRuntimeCodeHash(TEST_VAULT_RUNTIME_CODE);

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '99887766',
  accountMode: 'standard',
  credentialVersion: 1,
};
const TEST_BINANCE_KEY = hedgeAccountKey(BINANCE_BINDING)!;

const fakeBlockHash = (n: number) => n === 25_000_000 ? '0x' + 'aa'.repeat(32) : numericBlockHash(n);
const makeFakeRpc = (state: ExecMockRpcState): RpcClient =>
  createExecMockRpc(state, { mode: 'exec', receiptFrom: TEST_ADDR });

function historicalCowOrder(owner: string, validTo: number, sellAmount: bigint, buyAmount: bigint, sellApx = false, operatorPrivateKey = '0x' + '33'.repeat(32)): SyntheticCowOrder {
  const params = { sellToken: sellApx ? APYX_CONTRACTS.apxUsd : APYX_CONTRACTS.usdc,
    buyToken: sellApx ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd, receiver: owner, sellAmount, buyAmount, validTo };
  const signed = owner === TEST_ADDR ? signCowOrder(params, TEST_PK, validTo - 180)
    : signVaultCowOrder(params, {
      vaultAddress: owner,
      operatorPrivateKey,
      orderEpoch: 1n,
      domainName: TEST_VAULT_DOMAIN_NAME,
      domainVersion: TEST_VAULT_DOMAIN_VERSION,
      nowSec: validTo - 180,
    });
  return cowReport(signed.payload, signed.orderUid);
}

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

function fillCowReport(remote: CowRemoteOrder, bought = remote.buyAmount): void {
  remote.status = 'fulfilled';
  remote.executedSellAmount = remote.executedSellAmountBeforeFees = remote.sellAmount;
  remote.executedBuyAmount = bought;
}

function recordClaimedOrder(engine: ApyxExecEngine, positionId: string, now: number, sellApx: boolean,
  sold: bigint, bought: bigint, binanceAccountKey: string | null = TEST_BINANCE_KEY): string {
  const validTo = Math.floor(now / 1000) + 180;
  const pos = engine.store.getPosition(positionId)!;
  const owner = pos.tradingAddress ?? TEST_ADDR;
  const signed = historicalCowOrder(owner, validTo, sold, bought, sellApx);
  assert.equal(engine.store.insertCowOrder({
    orderUid: signed.uid, positionId, mode: 'live', side: sellApx ? 'sell_apx' : 'buy_apx', tierIndex: sellApx ? null : 0,
    owner, walletMode: pos.walletMode, vaultAddress: pos.vaultAddress, binanceAccountKey,
    sellToken: signed.sellToken, buyToken: signed.buyToken, validTo, status: 'filled',
    sellAmountRaw: signed.sellAmount, buyAmountRaw: signed.buyAmount, executedSellRaw: sold.toString(), executedBuyRaw: bought.toString(),
    accountedApxRaw: (sellApx ? sold : bought).toString(), limitPriceUsd: 0.9, anchorCrAtCreate: 0.99, discountPct: sellApx ? null : 8,
    createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
  }), true);
  engine.store.confirmCowArchive(engine.store.getCowOrder(signed.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
  return signed.uid;
}

function recordProvenBuy(engine: ApyxExecEngine, positionId: string, now: number): void {
  const pos = engine.store.getPosition(positionId)!;
  recordClaimedOrder(engine, positionId, now, false, BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw), pos.binanceAccountKey);
}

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

const makeFakeBinance = (state: Parameters<typeof makeExecFakeBinance>[0]) =>
  makeExecFakeBinance(state, BINANCE_BINDING.accountId);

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

    // 4) 模拟锚价下跌触发撤单重挂：检查 30s 保护窗内绝不立刻重挂
    now += 15_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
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

function heldApxPosition(id: string, now: number) {
  return {
    id, mode: 'live' as const, status: 'hedged' as const, tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '450000000', exitUsdcRaw: '0',
    entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '3.9', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 0,
    realizedPnlUsd: null, openedAt: now, updatedAt: now, closedAt: null, attentionReason: null,
  };
}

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
    let lookupFailures = 0, gasRefusals = 0, expensiveGas = preHedged;
    const getOrder = cow.client.getOrder;
    cow.client.getOrder = async (uid, signal) => {
      if (peerUids.has(uid)) { lookupFailures++; throw new Error('CoW 单查 503'); }
      return getOrder(uid, signal);
    };
    const rpc: RpcClient = { ...world.rpc, async batch(calls) {
      const replies = await world.rpc.batch(calls);
      return calls.map((call, i) => {
        if (expensiveGas && call.method === 'eth_estimateGas') {
          gasRefusals++;
          return { ok: true, result: toQuantity(8_000_000n) };
        }
        return replies[i]!;
      });
    } };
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
        kyberHashes.push(seedExecKyberOrder(engine.store, world.vaultAddress, 54001, now),
          seedExecKyberOrder(engine.store, world.vaultAddress, 54002, now, { binanceAccountKey: 'another-account' }));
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
        for (const hash of kyberHashes) assert.equal(engine.store.getKyberOrder(hash)?.status, 'open');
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
          // 已登记的同 nonce 签名可以部分覆盖原批次；使用相同执行入口生成真实签名和在途记录。
          await (engine as unknown as { executeVaultOperatorTx(a: { kind: 'invalidate_orders'; orderUids: string[] },
            o: { reason: string; signal: AbortSignal; urgentGas: boolean; allowAfterTipReceipt: boolean; throwOnError: boolean }): Promise<unknown>; })
            .executeVaultOperatorTx({ kind: 'invalidate_orders', orderUids: [shared!, y.uid] },
              { reason: '部分覆盖的同 nonce 撤单', signal: ctrl.signal, urgentGas: true, allowAfterTipReceipt: true, throwOnError: true });
        } else {
          await engine.emergencyCancel({ requestId: 'other-live-buy' }, 'test');
          assert.equal(engine.stateView().status, 'halted');
        }
        const winner = engine.store.listPendingVaultTxs(world.vaultAddress).find(tx => tx.txHash !== first!.txHash)!;
        assert.equal(winner.nonce, first!.nonce);
        assert.deepEqual(winner.orderUids.toSorted(), (overlap ? [shared!, y.uid] : [y.uid]).sort());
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
        await waitFor(() => engine.store.listRecentVaultTxs().some(tx => tx.nonce === first!.nonce + 1));
        assert.ok(matchingChecks > 0, '只有重新读到与原交易替代证明一致的最终回执才补撤');
        const txs = engine.store.listRecentVaultTxs();
        assert.deepEqual(txs.find(tx => tx.nonce === first!.nonce + 1)?.orderUids, [missing!]);
        assert.equal(txs.find(tx => tx.txHash === first!.txHash)?.status, 'replaced');
        assert.equal(txs.find(tx => tx.txHash === winner.txHash)?.status, 'sent', '保留胜者原记录待巡检结算');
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
        assert.equal(new Set(world.broadcastVaultCalls.map(tx => tx.txHash)).size, 3);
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
      const pos = { ...heldApxPosition(`quote-${change}`, now - (change === 'timeout' ? 80 : 48) * 3_600_000),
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
          ...(change === 'target' ? { exitTargetRatio: 1 } : { maxHoldHours: 120 }) } }, 's1');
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

test('风控熔断（STRC 急跌、CR 单轮骤降、休市缺 STRC）、Binance 未知单 L039/L091 核验与 L205 隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-risk-'));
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

    // 1) STRC 1 分钟急跌 3%（>= 2.5%）-> 立刻撤清买单进冷却
    now += 15_000;
    bnState.bid = '96.90';
    bnState.ask = '97.00';
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 96.95 });
    await engine.tick();
    assert.ok(engine.stateView().cooldownUntil !== null);
    assert.match(engine.stateView().cooldownReason ?? '', /1分钟急跌/);
    assert.equal(fakeCow.canceledBatches.length, 1);

    // 2) 冷却期满恢复，但 L205 出现本地锁定 -> 拒绝挂新单
    now += 200_000;
    bnState.bid = '97.00';
    bnState.ask = '97.10';
    localL205 = new Map([['STRCUSDT', '原生跨所规则占用 STRCUSDT']]);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 97.05 });
    await engine.tick();
    assert.match(engine.stateView().blockReason ?? '', /L205/);
    localL205 = new Map();

    // 3) 链上 CR 单轮骤降 6%（>= 默认 5.0%）-> 立刻 halted
    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.925, cappedCrRoundId: '11', strcMark: 97.05 });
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

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-exec-login',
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
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.drain();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // 只读令牌访问 /api/apyx 允许，访问 /api/apyx/exec/* 必须 403 read_only
  assert.equal((await fetch(`${base}/api/apyx`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  const roExec = await fetch(`${base}/api/apyx/exec/state`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(roExec.status, 403);
  assert.equal((await roExec.json() as { code: string }).code, 'read_only');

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

// ---- 通用无特征金库（CowSignerVault）纯 TS ABI/EIP-1271 模拟世界 + SQLite 迁移 + HTTP 集成测试 ----

const MOCK_VAULT_IFACE = new Interface([
  'function invalidateOrders(bytes[] orderUids)',
  'function invalidateOrder(bytes orderUid)',
  'function bumpOrderEpoch()',
  'function emergencyPause()',
  'function advanceProtocolNonce()',
  'function pause()',
  'function unpause()',
  'function setOperator(address newOperator)',
  'function setGuardConfig((uint256,uint256,uint16,bool) newConfig)',
  'function approveRelayer(address token, uint256 expectedAllowance, uint256 amount)',
  'function revokeRelayerApprovals()',
  'function transferOwnership(address newOwner)',
  'function cancelOwnershipTransfer()',
  'function acceptOwnership()',
  'function withdrawToken(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to)',
  'function withdrawETH(address to, uint256 amount)',
  'function isValidSignature(bytes32 orderDigest, bytes signature) view returns (bytes4)',
]);
const MOCK_SETTLEMENT_IFACE = new Interface([
  'function filledAmount(bytes orderUid) view returns (uint256)',
]);
const MOCK_ERC20_IFACE = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const MAX_UINT256 = (1n << 256n) - 1n;

async function createVmVaultWorld(options: {
  ownerAddr: string;
  operatorAddr: string;
  guardConfig?: VaultGuardConfig;
  nowSec: number;
  cr1e8?: bigint;
  vaultUsdcRaw?: bigint;
  usdcAllowRaw?: bigint;
  apxAllowRaw?: bigint;
  operatorEthWei?: bigint;
  deferReceipts?: boolean;
  domainName?: string;
  domainVersion?: string;
  runtimeCodeHex?: string;
  vaultVersion?: 2 | 3;
  vaultApyRaw?: bigint;
  apyAllowRaw?: bigint;
  kyberUsdcAllowRaw?: bigint;
}) {
  const vaultVersion = options.vaultVersion ?? 2;
  const abiCoder = AbiCoder.defaultAbiCoder();
  const owner0 = options.ownerAddr.toLowerCase();
  let owner = owner0;
  const vaultAddress = getCreateAddress({ from: owner0, nonce: 1 }).toLowerCase();
  const domainName = options.domainName ?? TEST_VAULT_DOMAIN_NAME;
  const domainVersion = options.domainVersion ?? TEST_VAULT_DOMAIN_VERSION;
  let runtimeCodeHex = (options.runtimeCodeHex ?? TEST_VAULT_RUNTIME_CODE).toLowerCase();
  const expectedCodeHash = computeRuntimeCodeHash(runtimeCodeHex);
  let codeError: Error | null = null;
  const domainSeparator = hexOf(computeVaultDomainSeparator(vaultAddress, domainName, domainVersion)).toLowerCase();

  let pendingOwner = ZERO_ADDR;
  let operator = options.operatorAddr.toLowerCase();
  let paused = false;
  let orderEpoch = 1n;
  let protocolNonce = 0n;
  let guard: VaultGuardConfig = { ...(options.guardConfig ?? DEFAULT_VAULT_GUARD_CONFIG) };

  let blockNumber = 26_600_000n;
  let heldFinalizedHeight: bigint | null = null;
  let blockTimestamp = BigInt(options.nowSec);
  let deferReceipts = options.deferReceipts ?? false;

  const ethBalances = new Map<string, bigint>([
    [owner, 100n * 10n ** 18n],
    [operator, options.operatorEthWei ?? 10n ** 18n],
    [vaultAddress, 0n],
  ]);
  const usdcBalances = new Map<string, bigint>([[vaultAddress, options.vaultUsdcRaw ?? 20_000_000_000n]]);
  const apxBalances = new Map<string, bigint>([[vaultAddress, 0n]]);
  const apyBalances = new Map<string, bigint>([[vaultAddress, options.vaultApyRaw ?? 0n]]);
  let usdcAllow = options.usdcAllowRaw ?? 20_000_000_000n;
  let apxAllow = options.apxAllowRaw ?? 20_000n * 10n ** 18n;
  let apyAllow = options.apyAllowRaw ?? (vaultVersion === 3 ? 20_000n * 10n ** 18n : 0n);
  let kyberUsdcAllow = options.kyberUsdcAllowRaw ?? (vaultVersion === 3 ? 20_000_000_000n : 0n);
  const filledAmounts = new Map<string, bigint>();

  const nonces = new Map<string, number>();
  const pendingNonces = new Map<string, number>();
  const finalizedNonces = new Map<string, number>();
  const transactions = new Map<string, Record<string, unknown>>();
  const receipts = new Map<string, Record<string, unknown>>();
  const blocks = new Map<string, Record<string, unknown>>();
  const settlementLogs: ReturnType<typeof tradeLog>[] = [];
  const pendingTxs: { rawHex: string }[] = [];
  const broadcastVaultCalls: { fn: string; txHash: string; to: string; value: bigint }[] = [];

  const toQty = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
  const getEthBalance = (addr: string): bigint => ethBalances.get(addr.toLowerCase()) ?? 0n;
  const setEthBalance = (addr: string, wei: bigint) => { ethBalances.set(addr.toLowerCase(), wei); };

  const encodeVaultState = (): string => {
    if (vaultVersion === 3) {
      return abiCoder.encode(
        [
          'address', 'address', 'address', 'bool', 'uint256',
          'address', 'address', 'address', 'address', 'uint8', 'uint8',
          'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32',
          'address', 'bytes32', 'address', 'uint32', 'address', 'uint8',
          'uint256', 'uint256', 'bool', 'uint256', 'uint8',
        ],
        [
          owner, pendingOwner, operator, paused, orderEpoch,
          COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
          guard.maxBuyPrice, guard.minSellPrice, guard.maxOrderDuration, guard.allowSellOrders,
          domainSeparator, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
          KYBER_DSLO_CONTRACTS.protocol, KYBER_DSLO_DOMAIN_SEPARATOR_HEX, KYBER_DSLO_CONTRACTS.feeRecipient,
          100, APYX_CONTRACTS.apyUsd, 18, 125_000_000n, 90_000_000n, true, protocolNonce, 3,
        ],
      ).toLowerCase();
    }
    return abiCoder.encode(
      [
        'address', 'address', 'address', 'bool', 'uint256',
        'address', 'address', 'address', 'address', 'uint8', 'uint8',
        'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32',
      ],
      [
        owner, pendingOwner, operator, paused, orderEpoch,
        COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
        guard.maxBuyPrice, guard.minSellPrice, guard.maxOrderDuration, guard.allowSellOrders,
        domainSeparator, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
      ],
    ).toLowerCase();
  };

  const validateErc1271 = (orderDigest: string, sigHex: string): boolean => {
    try {
      if (paused || operator === ZERO_ADDR) return false;
      const cleanDigest = orderDigest.toLowerCase();
      const [orderTuple, epochRaw, validFromRaw, opSig] = abiCoder.decode(
        ['(address,address,address,uint256,uint256,uint32,bytes32,uint256,bytes32,bool,bytes32,bytes32)', 'uint256', 'uint32', 'bytes'],
        sigHex,
      ) as unknown as [
        readonly [string, string, string, bigint, bigint, bigint, string, bigint, string, boolean, string, string],
        bigint,
        bigint,
        string,
      ];
      if (epochRaw !== orderEpoch) return false;
      const validFrom = Number(validFromRaw);
      const sellToken = orderTuple[0].toLowerCase();
      const buyToken = orderTuple[1].toLowerCase();
      const receiver = orderTuple[2].toLowerCase();
      const sellAmount = orderTuple[3];
      const buyAmount = orderTuple[4];
      const validTo = Number(orderTuple[5]);
      const appData = orderTuple[6].toLowerCase();
      const feeAmount = orderTuple[7];
      const kind = orderTuple[8].toLowerCase();
      const partiallyFillable = orderTuple[9];
      const sellTokenBalance = orderTuple[10].toLowerCase();
      const buyTokenBalance = orderTuple[11].toLowerCase();

      if (receiver !== vaultAddress) return false;
      if (feeAmount !== 0n || kind !== VAULT_KIND_SELL || partiallyFillable) return false;
      if (sellTokenBalance !== VAULT_BALANCE_ERC20 || buyTokenBalance !== VAULT_BALANCE_ERC20) return false;
      if (sellAmount <= 0n || buyAmount <= 0n) return false;

      const isBuyApx = sellToken === APYX_CONTRACTS.usdc.toLowerCase() && buyToken === APYX_CONTRACTS.apxUsd.toLowerCase();
      const isSellApx = sellToken === APYX_CONTRACTS.apxUsd.toLowerCase() && buyToken === APYX_CONTRACTS.usdc.toLowerCase();
      const isBuyApy = vaultVersion === 3 && sellToken === APYX_CONTRACTS.usdc.toLowerCase() && buyToken === APYX_CONTRACTS.apyUsd.toLowerCase();
      const isSellApy = vaultVersion === 3 && sellToken === APYX_CONTRACTS.apyUsd.toLowerCase() && buyToken === APYX_CONTRACTS.usdc.toLowerCase();
      const isBuy = isBuyApx || isBuyApy;
      const isSell = isSellApx || isSellApy;
      if (!isBuy && !isSell) return false;
      if (isSellApx && !guard.allowSellOrders) return false;
      if (BigInt(validTo) <= blockTimestamp) return false;
      if (validFrom > 0) {
        if (blockTimestamp < BigInt(validFrom) || BigInt(validTo) > BigInt(validFrom) + BigInt(guard.maxOrderDuration)) {
          return false;
        }
      } else if (BigInt(validTo) > blockTimestamp + BigInt(guard.maxOrderDuration)) {
        return false;
      }

      if (isBuy) {
        const cap = isBuyApy ? 125_000_000n : guard.maxBuyPrice;
        if (cap <= 0n || sellAmount * 10n ** 20n > buyAmount * cap) return false;
      } else {
        const floor = isSellApy ? 90_000_000n : guard.minSellPrice;
        if (floor <= 0n || buyAmount * 10n ** 20n < sellAmount * floor) return false;
      }

      const recomputed = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken,
        buyToken,
        receiver,
        sellAmount,
        buyAmount,
        validTo,
        appDataHash: appData,
      }))).toLowerCase();
      if (recomputed !== cleanDigest) return false;

      const approvalDigest = hexOf(computeVaultOrderApprovalDigest(
        vaultAddress,
        cleanDigest,
        epochRaw,
        domainName,
        domainVersion,
        1n,
        validFrom,
      ));
      const recovered = recoverAddress(approvalDigest, opSig).toLowerCase();
      return recovered === operator;
    } catch {
      return false;
    }
  };

  let revertExecution: string | null = null;
  const runVaultMutation = (from: string, data: string, commit: boolean): { ok: boolean; fn: string; gasUsed: bigint } => {
    const parsed = MOCK_VAULT_IFACE.parseTransaction({ data });
    if (!parsed) return { ok: false, fn: data.slice(0, 10), gasUsed: 30_000n };
    if (commit && revertExecution === parsed.name) { revertExecution = null; return { ok: false, fn: parsed.name, gasUsed: 30_000n }; }
    const sender = from.toLowerCase();
    const isAuth = sender === owner || (operator !== ZERO_ADDR && sender === operator);
    if (parsed.name === 'invalidateOrders') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const uids = parsed.args[0] as readonly string[];
      if (commit) {
        for (const uid of uids) {
          const key = uid.toLowerCase();
          if ((filledAmounts.get(key) ?? 0n) === 0n) filledAmounts.set(key, MAX_UINT256);
        }
      }
      return { ok: true, fn: 'invalidateOrders', gasUsed: 65_000n };
    }
    if (parsed.name === 'invalidateOrder') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const key = String(parsed.args[0]).toLowerCase();
      if (commit && (filledAmounts.get(key) ?? 0n) === 0n) filledAmounts.set(key, MAX_UINT256);
      return { ok: true, fn: 'invalidateOrder', gasUsed: 55_000n };
    }
    if (parsed.name === 'bumpOrderEpoch') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) orderEpoch += 1n;
      return { ok: true, fn: 'bumpOrderEpoch', gasUsed: 45_000n };
    }
    if (parsed.name === 'emergencyPause') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && !paused) { paused = true; orderEpoch += 1n; }
      return { ok: true, fn: 'emergencyPause', gasUsed: 45_000n };
    }
    if (parsed.name === 'advanceProtocolNonce') {
      if (!isAuth || vaultVersion !== 3) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) protocolNonce++;
      return { ok: true, fn: parsed.name, gasUsed: 45_000n };
    }
    if (parsed.name === 'pause') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && !paused) { paused = true; orderEpoch += 1n; }
      return { ok: true, fn: 'pause', gasUsed: 45_000n };
    }
    if (parsed.name === 'unpause') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && paused) { paused = false; orderEpoch += 1n; }
      return { ok: true, fn: 'unpause', gasUsed: 45_000n };
    }
    if (parsed.name === 'setOperator') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const next = String(parsed.args[0]).toLowerCase();
      if (next === owner || next === vaultAddress) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && next !== operator) { operator = next; orderEpoch += 1n; }
      return { ok: true, fn: 'setOperator', gasUsed: 45_000n };
    }
    if (parsed.name === 'setGuardConfig') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const cfg = parsed.args[0] as readonly [bigint, bigint, bigint, boolean];
      if (commit) {
        const nextGuard = {
          maxBuyPrice: BigInt(cfg[0]),
          minSellPrice: BigInt(cfg[1]),
          maxOrderDuration: Number(cfg[2]),
          allowSellOrders: Boolean(cfg[3]),
        };
        const changed = nextGuard.maxBuyPrice !== guard.maxBuyPrice
          || nextGuard.minSellPrice !== guard.minSellPrice
          || nextGuard.maxOrderDuration !== guard.maxOrderDuration
          || nextGuard.allowSellOrders !== guard.allowSellOrders;
        guard = nextGuard;
        if (changed) orderEpoch += 1n;
      }
      return { ok: true, fn: 'setGuardConfig', gasUsed: 55_000n };
    }
    if (parsed.name === 'approveRelayer') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      const expected = BigInt(parsed.args[1]);
      const amount = BigInt(parsed.args[2]);
      if (token === APYX_CONTRACTS.usdc.toLowerCase()) {
        if (amount !== 0n && usdcAllow !== expected) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) usdcAllow = amount;
        return { ok: true, fn: 'approveRelayer', gasUsed: 55_000n };
      }
      if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) {
        if (amount !== 0n && apxAllow !== expected) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) apxAllow = amount;
        return { ok: true, fn: 'approveRelayer', gasUsed: 55_000n };
      }
      return { ok: false, fn: parsed.name, gasUsed: 30_000n };
    }
    if (parsed.name === 'revokeRelayerApprovals') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) { usdcAllow = 0n; apxAllow = 0n; }
      return { ok: true, fn: 'revokeRelayerApprovals', gasUsed: 55_000n };
    }
    if (parsed.name === 'transferOwnership') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const next = String(parsed.args[0]).toLowerCase();
      if (next === ZERO_ADDR || next === vaultAddress || next === operator) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) pendingOwner = next;
      return { ok: true, fn: 'transferOwnership', gasUsed: 45_000n };
    }
    if (parsed.name === 'cancelOwnershipTransfer') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) pendingOwner = ZERO_ADDR;
      return { ok: true, fn: 'cancelOwnershipTransfer', gasUsed: 45_000n };
    }
    if (parsed.name === 'acceptOwnership') {
      if (sender !== pendingOwner || pendingOwner === ZERO_ADDR) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) { owner = pendingOwner; pendingOwner = ZERO_ADDR; }
      return { ok: true, fn: 'acceptOwnership', gasUsed: 45_000n };
    }
    if (parsed.name === 'withdrawToken') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      const amount = BigInt(parsed.args[2]);
      if (token === APYX_CONTRACTS.usdc.toLowerCase()) {
        const cur = usdcBalances.get(vaultAddress) ?? 0n;
        if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) usdcBalances.set(vaultAddress, cur - amount);
        return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
      }
      if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) {
        const cur = apxBalances.get(vaultAddress) ?? 0n;
        if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) apxBalances.set(vaultAddress, cur - amount);
        return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
      }
      return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
    }
    if (parsed.name === 'rescueERC20') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      if (commit) {
        if (token === APYX_CONTRACTS.usdc.toLowerCase()) usdcBalances.set(vaultAddress, 0n);
        if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) apxBalances.set(vaultAddress, 0n);
      }
      return { ok: true, fn: 'rescueERC20', gasUsed: 55_000n };
    }
    if (parsed.name === 'withdrawETH') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const amount = BigInt(parsed.args[1]);
      const cur = getEthBalance(vaultAddress);
      if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) setEthBalance(vaultAddress, cur - amount);
      return { ok: true, fn: 'withdrawETH', gasUsed: 45_000n };
    }
    return { ok: false, fn: parsed.name, gasUsed: 30_000n };
  };

  const executeSignedRawTx = async (rawHex: string) => {
    const tx = Transaction.from(rawHex);
    const from = tx.from!.toLowerCase();
    const txHash = tx.hash!.toLowerCase();
    const to = tx.to?.toLowerCase() ?? '';
    const res = to === vaultAddress
      ? runVaultMutation(from, tx.data, true)
      : { ok: false, fn: tx.data.slice(0, 10), gasUsed: 30_000n };
    blockNumber += 1n;
    const bHex = toQty(blockNumber);
    const bHash = `0x${blockNumber.toString(16).padStart(64, '0')}`;
    blocks.set(bHex, {
      number: bHex,
      hash: bHash,
      parentHash: numericBlockHash(blockNumber - 1n),
      transactions: [txHash],
      timestamp: toQty(blockTimestamp),
      baseFeePerGas: '0x3b9aca00',
    });
    receipts.set(txHash, {
      transactionHash: txHash,
      from,
      to: tx.to,
      transactionIndex: '0x0',
      blockNumber: bHex,
      blockHash: bHash,
      status: res.ok ? '0x1' : '0x0',
      gasUsed: toQty(res.gasUsed),
      effectiveGasPrice: '0x59682f00',
    });
    transactions.set(txHash, {
      hash: txHash, from, to: tx.to, nonce: toQty(tx.nonce), input: tx.data, value: toQty(tx.value), chainId: toQty(tx.chainId),
      blockNumber: bHex, blockHash: bHash, transactionIndex: '0x0',
    });
    const nextNonce = tx.nonce + 1;
    nonces.set(from, Math.max(nonces.get(from) ?? 0, nextNonce));
    pendingNonces.set(from, Math.max(pendingNonces.get(from) ?? 0, nextNonce));
    finalizedNonces.set(from, Math.max(finalizedNonces.get(from) ?? 0, nextNonce));
    broadcastVaultCalls.push({ fn: res.fn, txHash, to, value: tx.value });
    return { txHash, ok: res.ok };
  };

  const handleEthCall = (callObj: { from?: string; to: string; data: string }, blockParam?: unknown): string => {
    const to = callObj.to.toLowerCase();
    const data = callObj.data.toLowerCase();
    const sel = data.slice(0, 10);

    if (to === historyAddress) return numericHistoryHash(data, blockParam, blockNumber);
    if (to === '0x0000000000000000000000000000000000000001') {
      const [digest, v, r, s] = abiCoder.decode(['bytes32', 'uint256', 'bytes32', 'bytes32'], data);
      return abiCoder.encode(['address'], [recoverAddress(digest, { r, s, v: Number(v) })]).toLowerCase();
    }
    if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
      return executeMockAggregate3(data, {
        blockNumber,
        blockTimestamp,
        getEthBalance,
        callSub: (subTo, subData) => {
          try {
            return {
              ok: true,
              result: handleEthCall({ from: APYX_CONTRACTS.multicall3, to: subTo, data: subData }, blockParam),
            };
          } catch {
            return { ok: false, result: '0x' };
          }
        },
      });
    }
    if (to === APYX_CONTRACTS.usdc.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [usdcBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const sp = spender.toLowerCase();
        const allow = holder.toLowerCase() !== vaultAddress
          ? 0n
          : sp === COW_CONTRACTS.vaultRelayer.toLowerCase()
            ? usdcAllow
            : sp === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()
              ? kyberUsdcAllow
              : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === APYX_CONTRACTS.apxUsd.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [apxBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const allow = holder.toLowerCase() === vaultAddress && spender.toLowerCase() === COW_CONTRACTS.vaultRelayer.toLowerCase()
          ? apxAllow : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === APYX_CONTRACTS.apyUsd.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [apyBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const allow = holder.toLowerCase() === vaultAddress && spender.toLowerCase() === COW_CONTRACTS.vaultRelayer.toLowerCase()
          ? apyAllow : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === COW_CONTRACTS.settlement.toLowerCase()) {
      const [uid] = MOCK_SETTLEMENT_IFACE.decodeFunctionData('filledAmount', data) as unknown as [string];
      return abiCoder.encode(['uint256'], [filledAmounts.get(uid.toLowerCase()) ?? 0n]);
    }
    if (to === vaultAddress) {
      if (runtimeCodeHex === '0x') return '0x';
      if (sel === encodeGetStateCall()) {
        const caller = (callObj.from ?? '').toLowerCase();
        const isAuth = caller === owner || (operator !== ZERO_ADDR && caller === operator);
        if (!isAuth) throw new RpcError(3, 'execution reverted: NotAuthorized', '0xea8e4eb5');
        return encodeVaultState();
      }
      if (sel === encodeIsValidSignatureCall('0x' + '00'.repeat(32), '0x').slice(0, 10)) {
        const [digest, sigHex] = MOCK_VAULT_IFACE.decodeFunctionData('isValidSignature', data) as unknown as [string, string];
        const magic = validateErc1271(digest, sigHex) ? '0x1626ba7e' : '0xffffffff';
        return abiCoder.encode(['bytes4'], [magic]).toLowerCase();
      }
    }
    throw new RpcError(3, `eth_call reverted: ${to} ${sel}`, undefined);
  };

  const rpc: RpcClient = {
    async request(method: string, params: readonly unknown[]) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
      if (method === 'eth_getLogs') {
        return logsForBlock(settlementLogs, params[0] as Parameters<typeof logsForBlock>[1]);
      }
      if (method === 'eth_getBlockByNumber' || method === 'eth_getBlockByHash') {
        const tag = String(params[0]);
        const height = tag === 'latest' ? blockNumber : tag === 'finalized' ? heldFinalizedHeight ?? blockNumber : BigInt(tag);
        if (height > blockNumber || (method === 'eth_getBlockByHash' && numericBlockHash(height) !== tag)) return null;
        const number = toQty(height);
        const txs = (blocks.get(number)?.transactions ?? []) as string[];
        return {
          number, hash: numericBlockHash(height), parentHash: numericBlockHash(height - 1n),
          timestamp: toQty(blockTimestamp - (blockNumber - height) * 12n),
          baseFeePerGas: '0x3b9aca00',
          transactions: params[1] === true ? txs.map(hash => transactions.get(hash)) : txs,
        };
      }
      if (method === 'eth_getBalance') {
        return toQty(getEthBalance(String(params[0])));
      }
      if (method === 'eth_getTransactionCount') {
        const addr = String(params[0]).toLowerCase();
        const tag = String(params[1] ?? 'latest');
        if (tag.startsWith('0x')) {
          let count = 0;
          for (const [height, block] of blocks) {
            if (BigInt(height) > BigInt(tag)) continue;
            for (const hash of block.transactions as string[]) {
              const tx = transactions.get(hash);
              if (tx?.from === addr) count = Math.max(count, Number(tx.nonce) + 1);
            }
          }
          return toQty(count);
        }
        return toQty(
          tag === 'finalized'
            ? (finalizedNonces.get(addr) ?? 0)
            : tag === 'pending'
              ? (pendingNonces.get(addr) ?? nonces.get(addr) ?? 0)
              : (nonces.get(addr) ?? 0),
        );
      }
      if (method === 'eth_getCode') {
        if (codeError) throw codeError;
        const target = String(params[0]).toLowerCase();
        return target === vaultAddress ? runtimeCodeHex : '0x';
      }
      if (method === 'eth_call') {
        return handleEthCall(params[0] as { from?: string; to: string; data: string }, params[1]);
      }
      if (method === 'eth_estimateGas') {
        const callObj = params[0] as { from?: string; to?: string; data: string };
        const from = (callObj.from ?? owner).toLowerCase();
        if (getEthBalance(from) <= 0n) throw new Error('insufficient funds for gas');
        const to = (callObj.to ?? '').toLowerCase();
        const res = to === vaultAddress
          ? runVaultMutation(from, callObj.data, false)
          : { ok: false, fn: '', gasUsed: 0n };
        if (!res.ok) throw new RpcError(3, 'eth_estimateGas reverted', undefined);
        return toQty(res.gasUsed + 40_000n);
      }
      if (method === 'eth_getTransactionReceipt') {
        return receipts.get(String(params[0]).toLowerCase()) ?? null;
      }
      if (method === 'eth_getTransactionByHash') {
        const hashLower = String(params[0]).toLowerCase();
        if (transactions.has(hashLower)) return transactions.get(hashLower);
        if (pendingTxs.some(p => Transaction.from(p.rawHex).hash!.toLowerCase() === hashLower)) {
          return { hash: hashLower };
        }
        return null;
      }
      if (method === 'eth_sendRawTransaction') {
        const rawHex = String(params[0]);
        const tx = Transaction.from(rawHex);
        const from = tx.from!.toLowerCase();
        if (getEthBalance(from) < tx.gasLimit * (tx.maxFeePerGas ?? 0n)) {
          throw new Error('insufficient funds for gas * price + value');
        }
        const txHash = tx.hash!.toLowerCase();
        if (deferReceipts) {
          pendingNonces.set(from, Math.max(pendingNonces.get(from) ?? 0, tx.nonce + 1));
          pendingTxs.push({ rawHex });
          const parsed = MOCK_VAULT_IFACE.parseTransaction({ data: tx.data });
          broadcastVaultCalls.push({ fn: parsed?.name ?? tx.data.slice(0, 10), txHash, to: tx.to?.toLowerCase() ?? '', value: tx.value });
          return txHash;
        }
        await executeSignedRawTx(rawHex);
        return txHash;
      }
      throw new Error(`unexpected rpc method: ${method}`);
    },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await this.request(c.method, c.params) });
        } catch (err) {
          if (err instanceof RpcError) {
            out.push({ ok: false, error: err });
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            out.push({ ok: false, error: new RpcError(-32000, msg, undefined) });
          }
        }
      }
      return out;
    },
  };

  return {
    rpc,
    vaultAddress,
    binding: {
      mode: 'vault' as const,
      expectedOwner: owner0,
      vaultAddress,
      expectedCodeHash,
      domainName,
      domainVersion,
    },
    ownerAddr: owner0,
    operatorAddr: operator,
    expectedCodeHash,
    domainName,
    domainVersion,
    broadcastVaultCalls,
    revertNextExecution(name: 'bumpOrderEpoch' | 'invalidateOrders') { revertExecution = name; },
    setDeferReceipts(v: boolean) { deferReceipts = v; },
    holdFinality(hold: boolean) { heldFinalizedHeight = hold ? blockNumber : null; },
    setMockCodeHex(hex: string) { runtimeCodeHex = hex.toLowerCase(); },
    setVaultRuntime(hex: string) { runtimeCodeHex = hex.toLowerCase(); },
    setCodeError(err: Error | null) { codeError = err; },
    setGuardConfig(next: VaultGuardConfig) { guard = { ...next }; },
    setOrderEpoch(next: bigint) { orderEpoch = next; },
    async minePending() {
      const batch = pendingTxs.splice(0, pendingTxs.length);
      // 模拟真实以太坊内存池：同一 (from, nonce) 仅最高 maxFeePerGas（同价取后者）胜出入块，落选 RBF 交易不生成回执
      const winnerByKey = new Map<string, { rawHex: string; fee: bigint; nonce: number }>();
      for (const item of batch) {
        const parsed = Transaction.from(item.rawHex);
        const key = `${parsed.from!.toLowerCase()}:${parsed.nonce}`;
        const fee = parsed.maxFeePerGas ?? 0n;
        const prev = winnerByKey.get(key);
        if (!prev || fee >= prev.fee) {
          winnerByKey.set(key, { rawHex: item.rawHex, fee, nonce: parsed.nonce });
        }
      }
      const winners = [...winnerByKey.values()].sort((a, b) => a.nonce - b.nonce);
      for (const item of winners) await executeSignedRawTx(item.rawHex);
    },
    setTimestamp(sec: number) { blockTimestamp = BigInt(sec); },
    advanceBlock() { blockNumber++; },
    async updateOracleCr(_cr1e8: bigint, sec = Number(blockTimestamp)) { blockTimestamp = BigInt(sec); },
    async setOperatorEthWei(wei: bigint) { setEthBalance(options.operatorAddr, wei); },
    async settle(order: SyntheticCowOrder, bought = order.buyAmount) {
      const digest = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken: order.sellToken,
        buyToken: order.buyToken,
        receiver: order.receiver ?? vaultAddress,
        sellAmount: BigInt(order.sellAmount),
        buyAmount: BigInt(order.buyAmount),
        validTo: order.validTo,
        appDataHash: order.appDataHash ?? COW_DEFAULT_APP_DATA_HASH,
      })));
      assert.ok(validateErc1271(digest, order.signature), '离线 Vault 结算验签失败');
      const uid = order.uid.toLowerCase();
      assert.equal(filledAmounts.get(uid) ?? 0n, 0n, '订单已成交或已作废');
      const sellRaw = BigInt(order.sellAmount);
      const buyRaw = BigInt(bought);
      if (order.sellToken.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase()) {
        assert.ok((usdcBalances.get(vaultAddress) ?? 0n) >= sellRaw && usdcAllow >= sellRaw, 'USDC 余额或授权不足');
        usdcBalances.set(vaultAddress, (usdcBalances.get(vaultAddress) ?? 0n) - sellRaw);
        usdcAllow -= sellRaw;
        apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) + buyRaw);
      } else {
        assert.ok((apxBalances.get(vaultAddress) ?? 0n) >= sellRaw && apxAllow >= sellRaw, 'apxUSD 余额或授权不足');
        apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) - sellRaw);
        apxAllow -= sellRaw;
        usdcBalances.set(vaultAddress, (usdcBalances.get(vaultAddress) ?? 0n) + buyRaw);
      }
      filledAmounts.set(uid, sellRaw);
      fillCowReport(order, bought);
      settlementLogs.push(tradeLog(order, toQty(blockNumber), numericBlockHash(blockNumber)));
    },
    async mintApxToVault(amountRaw: bigint) {
      apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) + amountRaw);
    },
    async setVaultOperator(op: string) {
      const next = op.toLowerCase();
      if (next !== operator) { operator = next; orderEpoch += 1n; }
    },
    async bumpOrderEpoch() {
      orderEpoch += 1n;
    },
    async pauseVault() {
      if (!paused) { paused = true; orderEpoch += 1n; }
    },
    async applyOwnerCall(data: string, sender = owner) {
      const result = runVaultMutation(sender, data, true);
      assert.ok(result.ok, `Owner 调用 ${result.fn} 应执行成功`);
    },
    async verifyOrderOnVault(order: {
      sellToken: string; buyToken: string; receiver: string; sellAmount: bigint; buyAmount: bigint; validTo: number; signature: string;
    }, _nowSecForUid: number): Promise<boolean> {
      const digest = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken: order.sellToken,
        buyToken: order.buyToken,
        receiver: order.receiver,
        sellAmount: order.sellAmount,
        buyAmount: order.buyAmount,
        validTo: order.validTo,
        appDataHash: COW_DEFAULT_APP_DATA_HASH,
      })));
      return validateErc1271(digest, order.signature);
    },
    async getVaultStateView() {
      return decodeVaultState(encodeVaultState());
    },
  };
}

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

    // 锚价继续下移至 0.975（相对旧锚 0.985 跌 101bps、相对新锚 0.988 跌 131bps >= 35bps）：单笔链上 invalidateOrders 全撤 6 张重叠买单
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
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
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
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

    // 掏空 Operator ETH，随后 CR 下跌 1.21%（< 1.5% 不停机，但触发下行重挂撤单）-> 不得抛出异常，必须冻结并告警
    await world.setOperatorEthWei(0n);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const viewLowGas = engine.stateView();
    assert.equal(viewLowGas.liveReady, false);
    assert.ok(viewLowGas.activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt === null));

    // 到 validTo + 60s 仍可无 Gas 凭 GPv2Settlement.filledAmount 收敛为 expired
    const maxV = Math.max(...viewLowGas.activeOrders.map(o => o.validTo)) + 65;
    now = maxV * 1000;
    nowSec = maxV;
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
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
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().liveReady, false);
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const alertCountAfterFirstFail = alerts.length;
    // 下一拍（仍在 60s 内，ETH 未增加）不重复告警、且阻断重挂
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(alerts.length, alertCountAfterFirstFail);

    // 订单自然到期+60s 结清后（已无活动单），仍保持 fail-closed 冻结新买单直至 ETH 补足
    const expSec = Math.max(...engine.stateView().activeOrders.map(o => o.validTo)) + 65;
    now = expSec * 1000;
    nowSec = expSec;
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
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
    async query(binding, order) {
      if (pauseQuery) {
        await new Promise<void>(resolve => { releaseQuery = resolve; });
      }
      return {
        clientOrderId: order.clientOrderId,
        remoteId: 'bn-stale-1',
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
    await liveEngine.start({
      requestId: 'live-anchor-start', mode: 'live', expectedRevision: 1,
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

    // 边界 B（liveEstimatedCr 跌破默认 minCappedCr=0.80）：STRC=70 -> liveEstimatedCr=0.7524 < 0.80 -> fail-closed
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
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 73 * 3_600_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    recordProvenBuy(liveEngine, posTimeout, now - 73 * 3_600_000);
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
    engine.store.insertPosition({ ...basePos, id: posTimeout, status: 'hedged', openedAt: now - 73 * 3_600_000 });
    recordProvenBuy(engine, posTimeout, now - 73 * 3_600_000);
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

/** 改写 Multicall3.aggregate3 返回中的区块号 / USDC 余额 / USDC 授权（兼容 v0.196.3 合并钱包读取）。 */
function patchMulticall3WalletReply(
  rawHex: string,
  patch: { blockDelta?: bigint; blockNumber?: bigint; usdcBalRaw?: bigint; usdcAllowRaw?: bigint },
): string {
  const coder = AbiCoder.defaultAbiCoder();
  const decoded = coder.decode(['tuple(bool success, bytes returnData)[]'], rawHex);
  const rows = decoded[0] as unknown as Array<{ success: boolean; returnData: string }>;
  const next = rows.map((row, idx) => {
    if (!row.success) return [row.success, row.returnData] as const;
    if (idx === 0 && (patch.blockNumber !== undefined || patch.blockDelta !== undefined)) {
      const curBlock = coder.decode(['uint256'], row.returnData)[0] as bigint;
      const patched = patch.blockNumber !== undefined
        ? patch.blockNumber
        : (curBlock + patch.blockDelta! >= 0n ? curBlock + patch.blockDelta! : 0n);
      return [true, coder.encode(['uint256'], [patched])] as const;
    }
    if (idx === 3 && patch.usdcBalRaw !== undefined) {
      return [true, coder.encode(['uint256'], [patch.usdcBalRaw])] as const;
    }
    if (idx === 5 && patch.usdcAllowRaw !== undefined) {
      return [true, coder.encode(['uint256'], [patch.usdcAllowRaw])] as const;
    }
    return [row.success, row.returnData] as const;
  });
  return coder.encode(['tuple(bool success, bytes returnData)[]'], [next]);
}

function isMulticall3WalletCall(call: RpcCall): boolean {
  if (call.method !== 'eth_call') return false;
  const req = call.params[0] as { to?: string } | undefined;
  return req?.to?.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase();
}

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
});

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
    await engine.start({
      requestId: 'start-unloc', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.ok(engine.stateView().activeOrders.length > 0);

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

test('红线 #1 & P1-10：Vault 35–80bps 温和下移走短 validTo=120s 零 Gas 接力，>=80bps 才链上作废，高 Gas 自动回退 O(1) bumpOrderEpoch', async () => {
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

    // 2) 锚价温和下移 50 bps（0.99 -> 0.98505，落在 35–80 bps 区间）：红线 #1 严禁发链上 invalidateOrders！
    now += 30_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_505_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.98505, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '35–80 bps 温和下移绝不发链上 invalidateOrders');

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

    // 4) 锚价急跌 >= 80 bps（0.985 -> 0.974，跌 112 bps）且主网高 Gas 导致 invalidateOrders 超 0.05 ETH 上限 -> 自动回退 O(1) bumpOrderEpoch()！
    highGasInvalidate = true;
    await world.setOperatorEthWei(2n * 10n ** 18n);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_400_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.974, cappedCrRoundId: '102', strcMark: 100, strcOracleUsd: 100 });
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
  let fundingAnn = -0.55; // 极端负资金费率 < -40%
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

    // (a) 极端负资金费率 < -40% 拦截新买单（不 halt）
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
      cappedCr2 = 0.80; // 跌破 minCappedCr -> triggerHalt -> cancelAllActiveBuyOrders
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

test('v0.206.0 复审修复 [P1 #6]：供应量基线过期刷新防停机死锁、10% 阈值对齐与 resetSupplyBaseline / resetVaultRatePeak', async () => {
  // 1) 阈值对齐 10%（与 docs/apyx.md:567、alerts.ts、flash-loop-engine.ts 一致）
  assert.equal(APYX_MAX_SUPPLY_SPIKE_PCT, 10.0);
  const spike11 = evaluateProtocolFundamentals({
    apyVaultRate: 1.45, peakApyVaultRate: 1.45, apxTotalSupply: 77_700_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.99,
  });
  assert.ok(spike11.haltReason && spike11.haltReason.includes('10%'), '+11% 增发必须按 10% 阈值触发熔断');
  const growth9 = evaluateProtocolFundamentals({
    apyVaultRate: 1.45, peakApyVaultRate: 1.45, apxTotalSupply: 76_300_000, baselineApxTotalSupply: 70_000_000, apyToVault: 0.99,
  });
  assert.equal(growth9.haltReason, null, '+9% 正常增长不应误熔断');

  const dir = mkdtempSync(join(tmpdir(), 'apyx-p1-6-supply-base-'));
  let now = 1_800_000_000_000;
  let curSupply = 84_000_000; // 相对旧基线 70M 增长 +20%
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

  // 2) 长停机 >24h 自然增长 +20%：重启后不得在首拍死锁熔断，须先刷新过期基线再检查
  let eng = openEng();
  try {
    eng.store.setMeta('baseline_apx_supply', '70000000');
    eng.store.setMeta('baseline_apx_supply_at', String(now - 30 * 3_600_000)); // 30h 前过期基线
    eng.close();

    eng = openEng();
    await eng.start({ requestId: 'p1-6-downtime', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', '长停机 >24h 后的过期基线必须先刷新，不得死锁启动');
    assert.equal(eng.store.getMeta('baseline_apx_supply'), '84000000');

    // 3) 若停机期间 feed 一直运行并提供未超期滚动基线（2h 前 70M -> 当前 84M，短窗真增发 +20%），仍须精准熔断
    eng.store.setMeta('baseline_apx_supply', '60000000');
    eng.store.setMeta('baseline_apx_supply_at', String(now - 30 * 3_600_000));
    eng.close();
    snapBase = 70_000_000;
    snapBaseAt = now - 2 * 3_600_000;
    eng = openEng();
    await eng.start({ requestId: 'p1-6-real-spike', mode: 'observe', expectedRevision: 1 }, 's1');
    await eng.tick();
    assert.equal(eng.stateView().status, 'halted', '未超期滚动快照显示 2h 内增发 +20% 必须触发熔断');
    assert.match(eng.stateView().haltReason ?? '', /异常增发/);

    // 4) 人工确认合法铸币后调用 resetSupplyBaseline()：重置基线至当前 84M（不自动解停），再次手动 start 后可正常运行
    snapBase = null;
    snapBaseAt = null;
    const resetRes = await eng.resetSupplyBaseline();
    assert.equal(resetRes.previousSupply, 70_000_000);
    assert.equal(resetRes.baselineSupply, 84_000_000);
    assert.equal(resetRes.baselineAt, now);
    assert.equal(resetRes.state.status, 'halted', 'resetSupplyBaseline 仅重置基线，不得静默自恢复运行');
    assert.equal(eng.store.getMeta('baseline_apx_supply'), '84000000');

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
    assert.equal(eng.stateView().status, 'halted', '真实回撤相对已确认峰值仍须精准熔断');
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
      eng.store.insertVaultTx({
        txHash: epochWinHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'bump_epoch',
        orderUids: [], nonce: 8, gasLimit: '100000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000',
        worstFeeWei: '300000000000000', status: 'confirmed', blockNumber: 9, blockHash: fakeBlockHash(9),
        createdAt: now - 3_000, updatedAt: now - 2_000, error: null,
      });
      eng.store.insertVaultTx({
        txHash: epochLoseHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
        orderUids: [uidE], nonce: 8, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'sent', blockNumber: null, blockHash: null,
        createdAt: now - 3_500, updatedAt: now - 3_500, error: null,
      });
      eng.store.insertVaultTx({
        txHash: winHash, vaultAddress: world.vaultAddress, operatorAddress: OP_ADDR, kind: 'invalidate_orders',
        orderUids: [uidA], nonce: 9, gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '200000000000000', status: 'confirmed', blockNumber: 10, blockHash: fakeBlockHash(10),
        createdAt: now - 2_000, updatedAt: now - 1_000, error: null,
      });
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

function seedExecKyberOrder(store: ApyxExecStore, vault: string, n: number, now: number, overrides: Partial<ApyxKyberOrderRecord> = {}) {
  const orderHash = numericBlockHash(n);
  store.insertKyberOrder({
    orderHash, mode: 'live', walletMode: 'vault', vaultAddress: vault, operatorAddress: TEST_ADDR,
    baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null, owner: vault, binanceAccountKey: TEST_BINANCE_KEY,
    makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd, makingAmountRaw: '100', takingAmountRaw: '110',
    filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0', salt: String(n),
    predicateHex: '0x', orderJson: '{}', limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
    expiredAt: Math.floor(now / 1000) + 300, protocolNonce: '0', status: 'open', createdAt: now, updatedAt: now,
    cancelRequestedAt: null, error: null, ...overrides,
  });
  return orderHash;
}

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
    assert.equal(uncertain().status, 'unknown');
    assert.match(uncertain().error!, /仍可能成交/);
    assert.equal(higherNonce().status, 'open');
    assert.match(higherNonce().error!, /低于本单的 1，未证明本单失效/);
    assert.equal(partial().status, 'partial');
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
