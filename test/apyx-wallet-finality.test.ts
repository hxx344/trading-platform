import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { FinalityProofPending, parseFinalityBlockHeader, resolveFinalizedAncestor, type FinalityCursor } from '../src/chain-finality.ts';
import type { ApyxApproveTxRecord, ApyxVaultTxRecord } from '../src/apyx/exec-types.ts';
import { inspectWalletTx } from '../src/apyx/inspect-wallet-tx.ts';
import { AbiCoder, Interface } from 'ethers';
import {
  COW_TRADE_BLOCK_LOOKBACK,
  COW_TRADE_MAX_BLOCK_LOOKBACK,
  resolveCowTradeBlockLookback,
  restoreCowProof,
} from '../src/apyx/cow-finality.ts';
import {
  FailoverBroadcastError,
  MAX_APPROVE_FEE_WEI,
  MAX_VAULT_URGENT_OP_FEE_WEI,
  MAX_VAULT_URGENT_SIMPLE_FEE_WEI,
  broadcastSignedTransaction,
  checkApproveReceipt,
  checkLegacyNonceBeforeSigning,
  checkProvisionalBlockStillCanonical,
  createFailoverEthMainnetRpc,
  matchesFinalizedCowTrade,
  parseApyxWalletRpcConfig,
  parseApyxWalletSetup,
  planApproveTransaction,
  planVaultOperatorTx,
  readOnchainCowProvisionalFill,
  readOnchainVaultWalletState,
  recoverOriginalWalletTx,
  resetFailoverHeadState,
  resolveWalletRpcUrls,
  signApproveTransaction,
  signVaultOperatorTx,
  writeApyxWallet,
  type ApyxReceiptSearches,
} from '../src/apyx/wallet.ts';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../src/apyx/contracts.ts';
import { packCowOrderUid } from '../src/apyx/cow-eip712.ts';
import { computeRuntimeCodeHash } from '../src/apyx/vault-codec.ts';
import { abiEncode, addressOf, bytesOf, eventTopic, toQuantity } from '../src/mev/codec.ts';
import { RpcError, RpcTransportError, type RpcClient } from '../src/mev/rpc.ts';

const sender = '0x' + '11'.repeat(20);
const original = '0x' + '22'.repeat(32);
const other = '0x' + '33'.repeat(32);
const vault = '0x' + '44'.repeat(20);
const blockHash = (height: number) => '0x' + height.toString(16).padStart(64, '0');
const header = (height: number) => ({ number: toQuantity(height), hash: blockHash(height),
  parentHash: blockHash(Math.max(0, height - 1)), timestamp: toQuantity(1700000000 + height * 12) });
const receipt = (height: number, status: '0x0' | '0x1') => ({
  transactionHash: original, from: sender, status, blockNumber: toQuantity(height), blockHash: blockHash(height),
});

function isolatedRpc(read: (method: string, params: readonly unknown[]) => unknown): RpcClient {
  return {
    request: async (method, params) => read(method, params),
    batch: async calls => calls.map(({ method, params }) => {
      try { return { ok: true, result: read(method, params) }; }
      catch { return { ok: false, error: new RpcError(-32601, '节点不支持该读取', null) }; }
    }),
  };
}

function vaultRow(hash: string, nonce: number, status: ApyxVaultTxRecord['status']): ApyxVaultTxRecord {
  return { txHash: hash, vaultAddress: vault, operatorAddress: sender, kind: 'invalidate_orders',
    orderUids: ['0x' + 'ab'.repeat(32) + vault.slice(2) + 'ffffffff'], nonce, gasLimit: '100000', maxFeePerGas: '100', maxPriorityFeePerGas: '1',
    worstFeeWei: '10000000', status, blockNumber: 10, blockHash: blockHash(10), createdAt: 1, updatedAt: 1, error: null };
}

test('旧结论独立分批复核，跨重启沿原最终锚继续，CAS 保留其他在途、原 UID 与不同账户', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-receipt-history-'));
  let store = ApyxExecStore.openInDir(dir);
  let final = 60, now = 1000;
  const rpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionReceipt') return receipt(10, '0x0');
    if (method === 'eth_getBlockByNumber') return header(params[0] === 'finalized' ? final : Number(params[0]));
    if (method === 'eth_getTransactionCount') return '0x5';
    throw Error(method);
  });
  try {
    const old = vaultRow(original, 3, 'replaced');
    store.insertVaultTx(old);
    // 已有同一条未证明的终态，回到部署前 v2 表结构，再由正常入口升级。
    store.db.exec('DROP INDEX idx_vault_receipt_queue; DROP INDEX idx_vault_receipt_nonce; DROP INDEX idx_vault_proved_nonce; ALTER TABLE apyx_vault_txs DROP COLUMN receipt_recheck_at; ALTER TABLE apyx_vault_txs DROP COLUMN receipt_search_json; ALTER TABLE apyx_vault_txs DROP COLUMN broadcast_started');
    store.close(); store = ApyxExecStore.openInDir(dir);
    store.insertVaultTx(vaultRow(other, 4, 'sent'));
    store.insertVaultTx({ ...vaultRow(blockHash(300), 7, 'confirmed'), vaultAddress: '0x' + '55'.repeat(20) });
    store.insertVaultTx({ ...vaultRow(blockHash(301), 9, 'confirmed'), operatorAddress: '0x' + '66'.repeat(20) });
    assert.equal(ApyxExecStore.walletTxByHash(store.db, original).status, 'unverified');
    assert.equal(store.legacyReceipts(sender, null, now).length, 0);
    const first = store.legacyReceipts(sender, vault, now)[0]!;
    assert.equal(first.hash, original);
    for (let i = 0; i < 18; i++) {
      const [row] = store.legacyReceipts(sender, vault, now);
      assert.ok(row);
      const searches: ApyxReceiptSearches = new Map([[original, row.search]]);
      const result = await checkApproveReceipt(rpc, sender, original, 3, { searches });
      store.updateLegacyReceipt(row, result, searches.get(original), now);
      if (result.state === 'reverted') break;
      assert.equal(result.state, 'pending');
      assert.equal(searches.get(original)?.currentPaths?.find(work => work.target === 10)?.anchor.number, 60);
      assert.equal(store.legacyReceipts(sender, vault, now).length, 0);
      store.close();
      store = ApyxExecStore.openInDir(dir);
      now += 6000;
      if (i < 2) final += 30;
    }
    const checked = ApyxExecStore.walletTxByHash(store.db, original) as ApyxVaultTxRecord;
    assert.equal(checked.status, 'reverted');
    assert.deepEqual(checked.orderUids, old.orderUids);
    store.updateLegacyReceipt(first, { state: 'confirmed', blockNumber: 40, blockHash: blockHash(40) }, undefined, now);
    assert.equal(ApyxExecStore.walletTxByHash(store.db, original).status, 'reverted');
    assert.equal(ApyxExecStore.walletTxByHash(store.db, other).status, 'sent');
    assert.equal(ApyxExecStore.walletTxByHash(store.db, blockHash(300)).status, 'unverified');
    assert.equal(store.legacyReceipts(sender, vault, now).length, 0);
    assert.equal(store.highestUnverifiedNonce(sender), 7);
    await assert.rejects(checkLegacyNonceBeforeSigning(rpc, sender, 7, 7), /尚可能生效/);
    await assert.rejects(checkLegacyNonceBeforeSigning(rpc, sender, 3, 4), { code: 'wallet_tx_unverified' });
    assert.equal(await checkLegacyNonceBeforeSigning(rpc, sender, 3, 5), 4);
    const progressed = vaultRow(blockHash(302), 8, 'sent');
    store.insertVaultTx(progressed);
    store.updateVaultTx({ ...progressed, status: 'confirmed' }, true);
    assert.equal(store.highestUnverifiedNonce(sender), null);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('准备阶段断点和可疑广播分开；本机仅导出同一原哈希，不覆盖文件、不更改在途状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-local-proof-'));
  const store = ApyxExecStore.openInDir(dir);
  const key = '0x' + '12'.repeat(32), account = addressOf(key).toLowerCase();
  const rpc = isolatedRpc((method) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return { ...header(10), baseFeePerGas: '0x100' };
    if (method === 'eth_getBalance') return '0x1000000000000000';
    if (method === 'eth_getTransactionCount') return '0x5';
    if (method === 'eth_maxPriorityFeePerGas') return '0x50';
    if (method === 'eth_estimateGas') return '0x1000';
    if (method === 'eth_getCode') return '0x600160005260206000f3';
    throw Error(method);
  });
  try {
    const plan = await planApproveTransaction(rpc, account, 'USDC', 567n);
    const signed = signApproveTransaction(plan, key);
    const row: ApyxApproveTxRecord = { ...plan, txHash: signed.hash, owner: account, spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
      status: 'prepared', blockNumber: null, blockHash: null, updatedAt: 1, createdAt: 1, error: null };
    writeApyxWallet(dir, { privateKey: key });
    const args = ['--data-dir', dir, '--hash', signed.hash], out = join(dir, 'original.hex');
    const exportArgs = [...args, '--signed-file', out, '--confirm-sender', account];
    store.insertApproveTx(row, true);
    assert.equal(inspectWalletTx(args).transaction.status, 'prepared');
    assert.throws(() => inspectWalletTx(exportArgs), /准备/);
    assert.equal(existsSync(out), false);
    assert.equal(store.closeNeverBroadcast('approve', signed.hash, 2), true);
    assert.throws(() => inspectWalletTx(exportArgs), /恢复/);
    assert.equal(store.listPendingApproveTxs().length, 0);
    store.insertApproveTx(row, true);
    store.beginWalletBroadcast('approve', signed.hash);
    assert.throws(() => inspectWalletTx(exportArgs), /准备/, '节点仍可能明确拒收正在广播的交易');
    assert.equal(existsSync(out), false);
    assert.equal(store.closeNeverBroadcast('approve', signed.hash, 3), false);
    const sent = { ...row, status: 'sent' as const };
    store.updateApproveTx(sent);
    store.insertVaultTx(vaultRow(original, 3, 'prepared'));
    assert.equal(store.closeNeverBroadcast('vault', original, 3), false, '旧版 prepared 没有广播边界证据');
    assert.equal(inspectWalletTx(args).sender, account);
    assert.throws(() => inspectWalletTx([...args, '--signed-file', out, '--confirm-sender', sender]), /原发送者/);
    inspectWalletTx(exportArgs);
    assert.equal(readFileSync(out, 'utf8').trim(), signed.raw);
    assert.throws(() => inspectWalletTx(exportArgs), /EEXIST/);
    assert.throws(() => recoverOriginalWalletTx({ ...sent, amountRaw: '568' }, { privateKey: key }), /原交易哈希不符/);
    assert.throws(() => recoverOriginalWalletTx({ ...sent, spender: APYX_CONTRACTS.apxUsd }, { privateKey: key }), /授权地址/);
    const mockCodeHash = computeRuntimeCodeHash('0x600160005260206000f3');
    const vaultWallet = {
      mode: 'vault' as const,
      operatorPrivateKey: key,
      vaultAddress: vault,
      expectedCodeHash: mockCodeHash,
      domainName: 'VaultCore',
      domainVersion: '1',
    };
    const uid = vaultRow(original, 5, 'prepared').orderUids[0]!;
    const vaultPlan = await planVaultOperatorTx(rpc, vault, account, mockCodeHash, { kind: 'invalidate_orders', orderUids: [uid] });
    await assert.rejects(
      () => planVaultOperatorTx(rpc, vault, account, '0x' + 'ee'.repeat(32), { kind: 'invalidate_orders', orderUids: [uid] }),
      /expectedCodeHash/,
    );
    const signedVault = signVaultOperatorTx(vaultPlan, key);
    const vaultTx = { ...vaultRow(signedVault.hash, 5, 'prepared'), ...vaultPlan };
    store.insertVaultTx(vaultTx, true);
    writeApyxWallet(dir, vaultWallet);
    const vaultArgs = ['--data-dir', dir, '--hash', signedVault.hash, '--signed-file', join(dir, 'vault.hex'), '--confirm-sender', account];
    assert.throws(() => inspectWalletTx(vaultArgs), /准备/);
    store.beginWalletBroadcast('vault', signedVault.hash);
    assert.throws(() => inspectWalletTx(vaultArgs), /准备/);
    assert.equal(existsSync(join(dir, 'vault.hex')), false);
    store.updateVaultTx({ ...vaultTx, status: 'replaced' });
    assert.equal(inspectWalletTx(vaultArgs).transaction.status, 'unverified');
    assert.equal(readFileSync(join(dir, 'vault.hex'), 'utf8').trim(), signedVault.raw);
    assert.equal(store.closeNeverBroadcast('vault', signedVault.hash, 4), false);
    const unverified = { ...vaultTx, status: 'unverified' as const };
    assert.throws(() => recoverOriginalWalletTx(unverified, { ...vaultWallet, vaultAddress: sender }), /所属 Vault/);
    assert.throws(() => recoverOriginalWalletTx(unverified, vaultWallet, 0xffffffff * 1000), /过期 UID/);
    assert.equal(store.listPendingApproveTxs()[0]?.txHash, signed.hash);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('深历史的原块线索与同 nonce 归属可跨重启结清，迁移旧单游标并共用每轮父块预算', async () => {
  for (const indexedOrphan of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-old-replacement-'));
    let store = ApyxExecStore.openInDir(dir);
    const mined = 10, final = 122, recorded = indexedOrphan ? 23 : mined;
    let fullReads = 0, now = 1_000, indexedHeight = 17;
    const heads: number[] = [];
    const rpc = isolatedRpc((method, params) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionReceipt') return indexedOrphan ? { ...receipt(indexedHeight, '0x1'), blockHash: blockHash(317) } : null;
      if (method === 'eth_getTransactionCount') return Number(params[1]) >= mined ? '0x4' : '0x3';
      if (method === 'eth_getBlockReceipts') return [];
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'finalized') return header(final);
        const n = Number(params[0]);
        if (params[1] === true) {
          fullReads++;
          assert.equal(n, mined);
          return { ...header(n), transactions: [{ from: sender, nonce: '0x3', hash: other }] };
        }
        heads.push(n);
        return header(n);
      }
      throw Error(method);
    });
    try {
      const old = { ...vaultRow(original, 3, 'replaced'), blockNumber: recorded, blockHash: blockHash(recorded) };
      store.insertVaultTx(old);
      if (!indexedOrphan) {
        const saved = { target: mined, root: final, rootHash: blockHash(final), height: 74, hash: blockHash(74), parentHash: blockHash(73) };
        store.db.prepare('UPDATE apyx_vault_txs SET receipt_search_json = ? WHERE tx_hash = ?').run(JSON.stringify({ ancestry: saved }), original);
      }
      for (let round = 0; round < 30; round++, now += 61_000) {
        const [row] = store.legacyReceipts(sender, vault, now);
        assert.ok(row);
        const searches: ApyxReceiptSearches = new Map([[original, row.search]]);
        heads.length = 0;
        indexedHeight = 17 + round % 4;
        const proof = await checkApproveReceipt(rpc, sender, original, 3, {
          searches, now: () => now, knownBlock: { number: row.blockNumber!, hash: row.blockHash! },
        });
        if (round === 0 && !indexedOrphan) assert.equal(heads[0], 73, '沿旧单游标已验证的父哈希续读');
        assert.ok(heads.length <= 16, '不同来源共用每笔每轮 16 个连续块头的预算');
        store.updateLegacyReceipt(row, proof, searches.get(original), now);
        if (proof.state !== 'pending') break;
        assert.equal(ApyxExecStore.walletTxByHash(store.db, original).status, 'unverified');
        if (round === 2) { store.close(); store = ApyxExecStore.openInDir(dir); }
      }
      const verified = ApyxExecStore.walletTxByHash(store.db, original) as ApyxVaultTxRecord;
      assert.equal(verified.status, 'replaced');
      assert.equal(verified.blockHash, blockHash(mined));
      assert.match(verified.error!, new RegExp(other));
      assert.deepEqual(verified.orderUids, old.orderUids);
      assert.equal(fullReads, 1);
      assert.equal(store.legacyReceipts(sender, vault, now).length, 0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('链尖的成功及回滚经过浅重组后，结论取自原哈希的最终规范回执', async () => {
  for (const status of ['0x0', '0x1'] as const) {
    let finalized: number | null = 98;
    let indexed: ReturnType<typeof receipt> | null = receipt(100, status);
    const rpc = isolatedRpc((method, params) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'finalized') return finalized === null ? null : header(finalized);
        return header(Number(params[0]));
      }
      if (method === 'eth_getTransactionReceipt') return indexed;
      if (method === 'eth_getTransactionCount') return '0x3';
      throw Error(method);
    });
    const reconcile = () => checkApproveReceipt(rpc, sender, original, 3);
    assert.equal((await reconcile()).state, 'pending');
    finalized = 102;
    indexed.blockHash = '0x' + 'ff'.repeat(32);
    assert.equal((await reconcile()).state, 'pending');
    indexed = null;
    assert.equal((await reconcile()).state, 'pending');
    indexed = receipt(101, status === '0x1' ? '0x0' : '0x1');
    finalized = null;
    assert.match((await reconcile()).detail!, /切换.*finalized/);
    finalized = 103;
    const result = await reconcile();
    assert.equal(result.state, status === '0x1' ? 'reverted' : 'confirmed');
    assert.equal(result.blockHash, blockHash(101));
  }
});

test('相邻高度上的孤块即使回执与完整区块相互吻合，也不能越过 finalized 父哈希', async () => {
  const orphan = '0x' + 'ff'.repeat(32);
  for (const status of ['0x0', '0x1', 'absent']) {
    let fork = true;
    const rpc = isolatedRpc((method, params) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionCount') return Number(params[1]) < 10 ? '0x3' : '0x4';
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'finalized') return header(11);
        const b = header(Number(params[0]));
        if (fork && b.number === '0xa') b.hash = orphan;
        return params[1] ? { ...b, transactions: [{ from: sender, nonce: '0x3', hash: other }] } : b;
      }
      if (method === 'eth_getTransactionReceipt') return status === 'absent' ? null : { ...receipt(10, status as '0x0' | '0x1'), blockHash: fork ? orphan : blockHash(10) };
      if (method === 'eth_getBlockReceipts') return [{ ...receipt(10, '0x1'), blockHash: orphan }];
      throw Error(method);
    });
    assert.equal((await checkApproveReceipt(rpc, sender, original, 3, { knownBlock: { number: 10, hash: orphan } })).state, 'pending');
    fork = false;
    assert.equal((await checkApproveReceipt(rpc, sender, original, 3)).state, status === 'absent' ? 'replaced' : status === '0x1' ? 'confirmed' : 'reverted');
  }
});

test('未指定历史合约的链仅按父哈希续读，新的最终头直接反证旧锚点时撤回游标', async () => {
  const rpc = isolatedRpc((method, params) => {
    assert.equal(method, 'eth_getBlockByNumber');
    return header(Number(params[0]));
  });
  const cursor: FinalityCursor = {};
  await assert.rejects(resolveFinalizedAncestor(rpc, 10, parseFinalityBlockHeader(header(60)), cursor), FinalityProofPending);
  assert.equal(cursor.ancestry?.height, 44);
  const inconsistent = { ...header(61), parentHash: '0x' + 'aa'.repeat(32) };
  await assert.rejects(resolveFinalizedAncestor(rpc, 10, parseFinalityBlockHeader(inconsistent), cursor), /最终锚点有冲突/);
  assert.equal(cursor.ancestry, undefined);
});

test('哈希索引不可用时分批找到较早的同 nonce 最终交易，原哈希从区块回执核实', async () => {
  const final = 26_000_000, mined = 12_345_678;
  let included = other, finalStatus: '0x1' | '0x0' = '0x1';
  let duplicate = false, missingIndex = false, wrongSender = false, mismatchBlock = false;
  let fullBlocks = 0, accountQueries = 0, now = 1000;
  const rpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') throw Error(method);
    if (method === 'eth_call') {
      const pivot = params[1] as { requireCanonical: boolean; blockHash: string };
      const n = Number((params[0] as { data: string }).data);
      assert.equal(pivot.requireCanonical, true);
      assert.ok(n < Number(pivot.blockHash) && Number(pivot.blockHash) - n <= 8000);
      return blockHash(n);
    }
    if (method === 'eth_getTransactionCount') {
      accountQueries++;
      return Number(params[1]) >= mined ? '0x4' : '0x3';
    }
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'finalized' ? final : Number(params[0]);
      if (params[1] !== true) return header(n);
      fullBlocks++;
      assert.equal(n, mined);
      const tx = { from: wrongSender ? '0x' + 'ff'.repeat(20) : sender, nonce: '0x3', hash: included, blockNumber: toQuantity(n), blockHash: blockHash(n) };
      return { ...header(n), hash: mismatchBlock ? blockHash(n - 1) : blockHash(n), transactions: duplicate ? [tx, { ...tx, hash: original }] : [tx] };
    }
    if (method === 'eth_getBlockReceipts') return missingIndex ? [] : [receipt(mined, finalStatus)];
    throw Error(method);
  });
  let searches: ApyxReceiptSearches = new Map();
  const tick = async () => {
    accountQueries = 0;
    const result = await checkApproveReceipt(rpc, sender, original, 3, { searches, now: () => now });
    assert.ok(accountQueries <= 16, '单次轮询最多读取 16 个账户 nonce');
    return result;
  };
  async function throughFullBlock() {
    searches = new Map();
    const before = fullBlocks;
    for (let i = 0; i < 500; i++) {
      const result = await tick();
      if (fullBlocks > before) return result;
      assert.equal(result.state, 'pending');
    }
    assert.fail('有限轮次须找到深历史中的候选区块');
  }
  const replacement = await throughFullBlock();
  assert.equal(replacement.state, 'replaced');
  assert.equal(replacement.blockHash, blockHash(mined));
  assert.ok(replacement.detail?.includes(other));

  for (const key of ['wrongSender', 'mismatchBlock', 'duplicate']) {
    wrongSender = key === 'wrongSender'; mismatchBlock = key === 'mismatchBlock'; duplicate = key === 'duplicate';
    assert.equal((await throughFullBlock()).state, 'pending');
  }
  wrongSender = mismatchBlock = duplicate = false;
  included = original;
  assert.equal((await throughFullBlock()).state, 'confirmed');
  finalStatus = '0x0';
  assert.equal((await throughFullBlock()).state, 'reverted');
  missingIndex = true;
  const unresolved = await throughFullBlock();
  assert.equal(unresolved.state, 'pending');
  assert.match(unresolved.detail!, /切换.*主网 RPC/);
  now += 5000;
  const attempts = fullBlocks;
  assert.equal((await tick()).state, 'pending');
  assert.equal(fullBlocks, attempts);
  assert.equal(accountQueries, 0);
  now += 60_000;
  missingIndex = false;
  for (let i = 0; i < 500; i++) {
    const recovered = await tick();
    if (recovered.state === 'reverted') return;
    assert.equal(recovered.state, 'pending');
  }
  assert.fail('节点历史回执恢复后须自动结清原记录');
});

test('P1-12 多 RPC 故障转移、P1-10 L084 高 Gas 减险预算与 eth_feeHistory、P3-8 脱敏及红线 #2 两确认快轨探针', async () => {
  // 1) P1-12：多 RPC 解析、去重与自动故障转移（确定性 revert 不误切，冷却跨调用复用）
  const rpcCfg = parseApyxWalletRpcConfig({
    rpcUrl: 'https://eth-primary.example/v1',
    rpcUrls: ['https://eth-backup1.example/v1', 'https://eth-primary.example/v1', 'https://eth-backup2.example/v1'],
  });
  assert.equal(rpcCfg.rpcUrl, 'https://eth-primary.example/v1');
  assert.equal(rpcCfg.rpcUrls?.length, 3);
  const resolved = resolveWalletRpcUrls(rpcCfg);
  assert.equal(resolved[0], 'https://eth-primary.example/v1');
  assert.equal(resolved[1], 'https://eth-backup1.example/v1');

  let primaryCalls = 0;
  let backupCalls = 0;
  let primaryFail = true;
  let now = 1_800_000_000_000;
  const cooldowns = new Map<string, number>();
  const makeFailover = () => createFailoverEthMainnetRpc(
    ['https://primary.rpc.test', 'https://backup.rpc.test'],
    {
      now: () => now,
      cooldownMs: 30_000,
      cooldowns,
      createClient: url => ({
        async request(method) {
          if (url.includes('primary')) {
            primaryCalls++;
            if (primaryFail) throw new RpcError(-32005, '429 rate limit exceeded', undefined);
            return `primary:${method}`;
          }
          backupCalls++;
          return `backup:${method}`;
        },
        async batch(calls) {
          if (url.includes('primary')) {
            primaryCalls++;
            if (primaryFail) return calls.map(() => ({ ok: false as const, error: new RpcError(-32005, '503 service unavailable', undefined) }));
            return calls.map(c => ({ ok: true as const, result: `primary:${c.method}` }));
          }
          backupCalls++;
          return calls.map(c => ({ ok: true as const, result: `backup:${c.method}` }));
        },
      }),
    },
  );
  assert.equal(await makeFailover().request('eth_blockNumber', []), 'backup:eth_blockNumber');
  assert.equal(primaryCalls, 1);
  assert.equal(backupCalls, 1);
  // 冷却期内新实例复用 cooldowns，不再反复打已挂主 RPC
  assert.equal(await makeFailover().request('eth_chainId', []), 'backup:eth_chainId');
  assert.equal(primaryCalls, 1);
  assert.equal(backupCalls, 2);
  // 冷却过期且主 RPC 恢复后自动切回主 RPC
  now += 31_000;
  primaryFail = false;
  assert.equal(await makeFailover().request('eth_chainId', []), 'primary:eth_chainId');
  assert.equal(primaryCalls, 2);

  // 2) P1-10 (L084)：高 Gas + eth_feeHistory p75 场景下，approve 维持 0.02 ETH 硬顶拦截，Vault 减险交易放宽至独立高预算并正常签名/复原
  const opPk = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const opAddr = addressOf(opPk).toLowerCase();
  const vaultAddr = '0x7777777777777777777777777777777777777777';
  const vaultCode = '0x600160005260206000f3';
  const vaultCodeHash = computeRuntimeCodeHash(vaultCode);
  const highGasRpc = isolatedRpc((method) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') return { number: '0x100', hash: blockHash(256), parentHash: blockHash(255), timestamp: '0x67000000', baseFeePerGas: toQuantity(150_000_000_000n) }; // 150 gwei baseFee
    if (method === 'eth_getTransactionCount') return '0x3';
    if (method === 'eth_getBalance') return toQuantity(2_000_000_000_000_000_000n); // 2 ETH
    if (method === 'eth_maxPriorityFeePerGas') return toQuantity(15_000_000_000n); // 15 gwei
    if (method === 'eth_feeHistory') return { reward: [[toQuantity(40_000_000_000n)], [toQuantity(55_000_000_000n)], [toQuantity(60_000_000_000n)]] }; // p75 = 55 gwei
    if (method === 'eth_estimateGas') return toQuantity(90_000n);
    if (method === 'eth_getCode') return vaultCode;
    throw new Error(method);
  });
  await assert.rejects(
    planApproveTransaction(highGasRpc, opAddr, 'USDC', 1_000_000n),
    /fee_too_high|0\.02 ETH/,
  );
  const urgentPlan = await planVaultOperatorTx(highGasRpc, vaultAddr, opAddr, vaultCodeHash, { kind: 'emergency_pause' });
  assert.ok(BigInt(urgentPlan.maxPriorityFeePerGas) >= 55_000_000_000n, 'L084 紧急减险应采纳 eth_feeHistory p75 tip，不锁死在 10 gwei');
  assert.ok(BigInt(urgentPlan.worstFeeWei) > MAX_APPROVE_FEE_WEI && BigInt(urgentPlan.worstFeeWei) <= MAX_VAULT_URGENT_SIMPLE_FEE_WEI);
  const signedUrgent = signVaultOperatorTx(urgentPlan, opPk);
  const recovered = recoverOriginalWalletTx({
    txHash: signedUrgent.hash,
    vaultAddress: vaultAddr,
    operatorAddress: opAddr,
    kind: 'emergency_pause',
    orderUids: [],
    nonce: signedUrgent.nonce,
    gasLimit: signedUrgent.gasLimit,
    maxFeePerGas: signedUrgent.maxFeePerGas,
    maxPriorityFeePerGas: signedUrgent.maxPriorityFeePerGas,
    worstFeeWei: signedUrgent.worstFeeWei,
    status: 'sent',
    blockNumber: null,
    blockHash: null,
    createdAt: now,
    updatedAt: now,
    error: null,
  }, {
    mode: 'vault',
    operatorPrivateKey: opPk,
    vaultAddress: vaultAddr,
    expectedCodeHash: vaultCodeHash,
    domainName: 'VaultCore',
    domainVersion: '1',
    expectedOwner: '0x9999999999999999999999999999999999999999',
  }, now);
  assert.equal(recovered, signedUrgent.raw);
  assert.ok(MAX_VAULT_URGENT_OP_FEE_WEI >= MAX_VAULT_URGENT_SIMPLE_FEE_WEI);

  // 3) P3-8：readOnchainVaultWalletState 对原始 RPC 报错 URL/密钥路径脱敏
  const coder = AbiCoder.defaultAbiCoder();
  const mcIface = new Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  ]);
  const leakyRpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionCount') return '0x1';
    if (method === 'eth_getCode') {
      throw new RpcError(-32000, 'upstream https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_KEY failed', undefined);
    }
    if (method === 'eth_call') {
      const callObj = params[0] as { to?: string };
      if (callObj.to?.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase()) {
        const res = [
          { success: true, returnData: coder.encode(['uint256'], [25_000_000n]) },
          { success: true, returnData: coder.encode(['uint256'], [1_800_000_000n]) },
          { success: true, returnData: coder.encode(['uint256'], [10n ** 17n]) },
          { success: true, returnData: coder.encode(['uint256'], [10_000_000_000n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [10_000_000_000n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
          { success: true, returnData: coder.encode(['uint256'], [0n]) },
        ];
        return mcIface.encodeFunctionResult('aggregate3', [res]);
      }
      throw new RpcError(-32000, 'rpc error https://secret.node/key123', undefined);
    }
    throw new Error(method);
  });
  const leakyState = await readOnchainVaultWalletState(
    leakyRpc,
    vaultAddr,
    opAddr,
    vaultCodeHash,
    { domainName: 'VaultCore', domainVersion: '1' },
    () => now,
  );
  assert.ok(leakyState.vault.error && leakyState.vault.error.includes('读取金库合约代码失败'));
  assert.ok(!leakyState.vault.error.includes('SUPER_SECRET_KEY'), '原始 RPC 错误中的 API 密钥 URL 必须经 sanitizeExecError 脱敏');
  assert.ok(!leakyState.vault.error.includes('https://'), '原始 RPC 错误中的完整 URL 必须脱敏');
  const parsedSetup = parseApyxWalletSetup({
    privateKey: opPk,
    rpcUrl: 'https://eth-primary.example/v1',
    rpcUrls: ['https://eth-backup.example/v1'],
  }, []);
  assert.deepEqual(parsedSetup.wallet.rpcUrls, ['https://eth-backup.example/v1']);

  // 4) 红线 #2：readOnchainCowProvisionalFill 严格要求 >=2 确认、规范块哈希与 filledAmount===sold；checkProvisionalBlockStillCanonical 检测重组
  const tradeOwner = vaultAddr;
  const uid = packCowOrderUid(bytesOf('0x' + '44'.repeat(32)), tradeOwner, 1_800_000_500);
  const sold = 1_000_000_000n;
  const bought = 1_100n * 10n ** 18n;
  const tradeTopic = eventTopic('Trade(address,address,address,uint256,uint256,uint256,bytes)');
  const ownerTopic = abiEncode(['address'], [tradeOwner]);
  const tradeData = abiEncode(
    ['address', 'address', 'uint', 'uint', 'uint', 'bytes'],
    [APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, sold, bought, 0n, uid],
  );
  let latestNum = 101;
  let canonHash100 = blockHash(100);
  const provRpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      const tag = params[0];
      const n = tag === 'latest' ? latestNum : Number(tag);
      return { ...header(n), hash: n === 100 ? canonHash100 : blockHash(n) };
    }
    if (method === 'eth_getLogs') {
      return [{
        removed: false,
        address: COW_CONTRACTS.settlement.toLowerCase(),
        topics: [tradeTopic, ownerTopic],
        data: tradeData,
        blockNumber: toQuantity(100),
        blockHash: blockHash(100),
      }];
    }
    if (method === 'eth_call') {
      return '0x' + sold.toString(16).padStart(64, '0');
    }
    throw new Error(method);
  });
  const ordRef = { orderUid: uid, owner: tradeOwner, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase() };
  assert.equal(await readOnchainCowProvisionalFill(provRpc, ordRef, sold, bought, 2), null, '仅 1 确认不得触发预对冲');
  latestNum = 102;
  const prov = await readOnchainCowProvisionalFill(provRpc, ordRef, sold, bought, 2);
  assert.ok(prov && prov.blockNumber === 100 && prov.confirmations === 2 && prov.blockHash === blockHash(100));
  assert.equal(await checkProvisionalBlockStillCanonical(provRpc, 100, blockHash(100)), 'canonical');
  canonHash100 = '0x' + 'ee'.repeat(32);
  assert.equal(await checkProvisionalBlockStillCanonical(provRpc, 100, blockHash(100)), 'reorged');
  assert.equal(await readOnchainCowProvisionalFill(provRpc, ordRef, sold, bought, 2), null, '非规范分叉块不得触发预对冲');
});

test('P1 #1：多 RPC 故障转移广播严禁被后续节点明确拒收覆盖先前节点超时/不确定，仅全节点明确拒收才判 rejected', async () => {
  const signed = { raw: '0x02f800' as const, hash: original, nonce: 12 };

  // 1) Endpoint A 超时（unknown）+ Endpoint B 明确拒收（insufficient funds）-> 必须判 unknown（保留双节点诊断与 txHash/nonce）
  const rpcATimeoutBReject = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcTransportError('RPC 请求超过 12000 毫秒');
          throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
        },
        async batch() { return []; },
      }),
    },
  );
  const resATimeoutBReject = await broadcastSignedTransaction(rpcATimeoutBReject, signed);
  assert.equal(resATimeoutBReject.outcome, 'unknown', 'A 超时 + B 明确拒收绝不能覆盖成 rejected');
  assert.equal(resATimeoutBReject.txHash, original);
  assert.equal(resATimeoutBReject.nonce, 12);
  assert.equal(resATimeoutBReject.hasUnknownOutcome, true);
  assert.equal(resATimeoutBReject.allDeterministicRejected, false);
  assert.equal(resATimeoutBReject.attempts.length, 2);
  assert.equal(resATimeoutBReject.attempts[0]?.endpointLabel, 'rpc-a.example.test');
  assert.equal(resATimeoutBReject.attempts[0]?.disposition, 'unknown');
  assert.equal(resATimeoutBReject.attempts[1]?.endpointLabel, 'rpc-b.example.test');
  assert.equal(resATimeoutBReject.attempts[1]?.disposition, 'rejected');

  // 直接走 failoverRpc.request('eth_sendRawTransaction', ...)（全新实例，A 超时 + B 明确拒收）同样抛出结构化 FailoverBroadcastError（非原始 RpcError）
  const rpcATimeoutBRejectDirect = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcTransportError('RPC 请求超过 12000 毫秒');
          throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
        },
        async batch() { return []; },
      }),
    },
  );
  await assert.rejects(
    () => rpcATimeoutBRejectDirect.request('eth_sendRawTransaction', [signed.raw]),
    (err: unknown) => {
      assert.ok(err instanceof FailoverBroadcastError);
      assert.equal(err.disposition, 'unknown');
      assert.equal(err.hasUnknownOutcome, true);
      assert.equal(err.allDeterministicRejected, false);
      assert.equal(err.attempts.length, 2);
      return true;
    },
  );

  // 2) Endpoint A 断连/503 + Endpoint B 返回 -32602（不可重试错误）-> 仍须保留 A 的 unknown，绝不判 rejected
  const rpcA503BInvalid = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcTransportError('RPC 返回 HTTP 503');
          throw new RpcError(-32602, 'invalid params', null);
        },
        async batch() { return []; },
      }),
    },
  );
  const resA503BInvalid = await broadcastSignedTransaction(rpcA503BInvalid, signed);
  assert.equal(resA503BInvalid.outcome, 'unknown');
  assert.equal(resA503BInvalid.attempts.map(a => a.disposition).join(','), 'unknown,rejected');

  // 3) Endpoint A 明确拒收 + Endpoint B 超时 -> 同样必须判 unknown
  const rpcARejectBTimeout = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
          throw new RpcTransportError('RPC 连接失败：ECONNRESET');
        },
        async batch() { return []; },
      }),
    },
  );
  const resARejectBTimeout = await broadcastSignedTransaction(rpcARejectBTimeout, signed);
  assert.equal(resARejectBTimeout.outcome, 'unknown');
  assert.equal(resARejectBTimeout.attempts.map(a => a.disposition).join(','), 'rejected,unknown');

  // 4) Endpoint A 明确拒收 + Endpoint B 明确拒收（全部尝试均确定性拒收且零不确定）-> 唯一合法 rejected
  const rpcAllReject = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
          throw new RpcError(-32000, 'max fee per gas less than block base fee', null);
        },
        async batch() { return []; },
      }),
    },
  );
  const resAllReject = await broadcastSignedTransaction(rpcAllReject, signed);
  assert.equal(resAllReject.outcome, 'rejected');
  assert.equal(resAllReject.txHash, original);
  assert.equal(resAllReject.nonce, 12);
  assert.equal(resAllReject.attempts.length, 2);
  assert.ok(resAllReject.attempts.every(a => a.disposition === 'rejected'));

  // 5) Endpoint A 超时 + Endpoint B 受理并回显匹配哈希 -> sent，同时保留 A 的超时诊断
  const rpcATimeoutBSent = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) throw new RpcTransportError('RPC 请求超过 12000 毫秒');
          return original;
        },
        async batch() { return []; },
      }),
    },
  );
  const resATimeoutBSent = await broadcastSignedTransaction(rpcATimeoutBSent, signed);
  assert.equal(resATimeoutBSent.outcome, 'sent');
  assert.equal(resATimeoutBSent.hash, original);
  assert.equal(resATimeoutBSent.attempts.map(a => a.disposition).join(','), 'unknown,sent');

  // 6) Endpoint A 回显错号哈希 + Endpoint B 明确拒收 -> 必须判 unknown（L213）
  const rpcAMismatchBReject = createFailoverEthMainnetRpc(
    ['https://rpc-a.example.test', 'https://rpc-b.example.test'],
    {
      createClient: url => ({
        async request() {
          if (url.includes('rpc-a')) return other;
          throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
        },
        async batch() { return []; },
      }),
    },
  );
  const resAMismatchBReject = await broadcastSignedTransaction(rpcAMismatchBReject, signed);
  assert.equal(resAMismatchBReject.outcome, 'unknown');
  assert.equal(resAMismatchBReject.txHash, original);
  assert.equal(resAMismatchBReject.attempts[0]?.disposition, 'unknown');
  assert.equal(resAMismatchBReject.attempts[1]?.disposition, 'rejected');

  // 7) 单普通 RPC 返回 nonce too low 或错号 -> 同样返回 unknown 且保留 txHash/nonce
  const plainNonceLow: RpcClient = {
    async request() { throw new RpcError(-32000, 'nonce too low', null); },
    async batch() { return []; },
  };
  const resNonceLow = await broadcastSignedTransaction(plainNonceLow, signed);
  assert.equal(resNonceLow.outcome, 'unknown');
  assert.equal(resNonceLow.txHash, original);
  assert.equal(resNonceLow.nonce, 12);
  assert.match(resNonceLow.reason, /nonce too low/i);
});

test('P2：CoW 多 RPC 故障转移自动识别并降级返回 HTTP 200 但区块落后或时间戳陈旧的滞后节点', async () => {
  let now = 1_800_000_000_000;
  const nowSec = () => Math.floor(now / 1000);
  const cooldowns = new Map<string, number>();

  // 1) 主节点返回 HTTP 200 但 eth_blockNumber 落后备节点 50 块 -> 首轮跨节点比对即识别滞后、冷却主节点并切至备节点
  let laggingCalls = 0;
  let freshCalls = 0;
  let laggingHeight = 20_000_000;
  const freshHeight = 20_000_050;
  const makeHeightFailover = () => createFailoverEthMainnetRpc(
    ['https://lagging.rpc.test', 'https://fresh.rpc.test'],
    {
      now: () => now,
      cooldownMs: 30_000,
      cooldowns,
      maxBlockLag: 2,
      createClient: url => ({
        async request(method) {
          if (url.includes('lagging')) {
            laggingCalls++;
            if (method === 'eth_blockNumber') return toQuantity(laggingHeight);
            if (method === 'eth_chainId') return '0x1';
            return 'lagging';
          }
          freshCalls++;
          if (method === 'eth_blockNumber') return toQuantity(freshHeight);
          if (method === 'eth_chainId') return '0x1';
          return 'fresh';
        },
        async batch(calls) {
          if (url.includes('lagging')) {
            laggingCalls++;
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_blockNumber'
                ? toQuantity(laggingHeight)
                : c.method === 'eth_getBlockByNumber'
                  ? { number: toQuantity(laggingHeight), timestamp: toQuantity(nowSec() - 6) }
                  : '0x1',
            }));
          }
          freshCalls++;
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_blockNumber'
              ? toQuantity(freshHeight)
              : c.method === 'eth_getBlockByNumber'
                ? { number: toQuantity(freshHeight), timestamp: toQuantity(nowSec() - 6) }
                : '0x1',
          }));
        },
      }),
    },
  );

  const bn1 = await makeHeightFailover().request('eth_blockNumber', []);
  assert.equal(bn1, toQuantity(freshHeight), '滞后 50 块的主节点即使返回 HTTP 200 也必须被降级切至备节点');
  assert.equal(makeHeightFailover().getHighWatermark(), freshHeight);
  // 冷却期内后续普通请求（eth_chainId）不再命中滞后主节点
  const lagBefore = laggingCalls;
  assert.equal(await makeHeightFailover().request('eth_chainId', []), '0x1');
  assert.equal(laggingCalls, lagBefore, '滞后主节点冷却期间应跳过');

  // 冷却过期后，新建实例经共享 cooldowns 保留最高水位：主节点仍落后时直接拒收并再次冷却
  now += 31_000;
  laggingHeight = 20_000_010;
  const bn2 = await makeHeightFailover().request('eth_blockNumber', []);
  assert.equal(bn2, toQuantity(freshHeight));
  assert.ok((cooldowns.get('https://lagging.rpc.test') ?? 0) > now, '仍落后的主节点须被重新冷却');

  // 2) 主节点 eth_getBlockByNumber('latest') 与 Multicall3 区块时间戳陈旧（>120s）-> 自动切换至新鲜备节点
  const tsCooldowns = new Map<string, number>();
  const staleTsSec = nowSec() - 300;
  const freshTsSec = nowSec() - 6;
  const tsFailover = createFailoverEthMainnetRpc(
    ['https://stale-ts.rpc.test', 'https://good-ts.rpc.test'],
    {
      now: () => now,
      cooldowns: tsCooldowns,
      createClient: url => ({
        async request(method) {
          if (method === 'eth_getBlockByNumber') {
            return url.includes('stale-ts')
              ? { number: toQuantity(20_000_000), timestamp: toQuantity(staleTsSec) }
              : { number: toQuantity(20_000_060), timestamp: toQuantity(freshTsSec) };
          }
          if (method === 'eth_blockNumber') {
            return url.includes('stale-ts') ? toQuantity(20_000_000) : toQuantity(20_000_060);
          }
          return '0x1';
        },
        async batch(calls) {
          return calls.map(c => {
            if (c.method === 'eth_getBlockByNumber') {
              return {
                ok: true as const,
                result: url.includes('stale-ts')
                  ? { number: toQuantity(20_000_000), timestamp: toQuantity(staleTsSec) }
                  : { number: toQuantity(20_000_060), timestamp: toQuantity(freshTsSec) },
              };
            }
            return { ok: true as const, result: '0x1' };
          });
        },
      }),
    },
  );
  const latestBlock = await tsFailover.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
  assert.equal(latestBlock.number, toQuantity(20_000_060));
  assert.ok((tsCooldowns.get('https://stale-ts.rpc.test') ?? 0) > now);

  // 2b) Multicall3 (readOnchainVaultWalletState) 批量读取命中时间戳陈旧的主节点 -> 自动冷却并故障转移至新鲜备节点
  const mcCoder = AbiCoder.defaultAbiCoder();
  const mcIface2 = new Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  ]);
  const mcCooldowns = new Map<string, number>();
  const vaultCodeHex = '0x600160005260206000f3';
  const vaultCodeHash2 = computeRuntimeCodeHash(vaultCodeHex);
  const mcFailover = createFailoverEthMainnetRpc(
    ['https://mc-stale.rpc.test', 'https://mc-fresh.rpc.test'],
    {
      now: () => now,
      cooldowns: mcCooldowns,
      createClient: url => ({
        async request(method) {
          if (method === 'eth_blockNumber') return url.includes('mc-stale') ? toQuantity(20_000_000) : toQuantity(20_000_070);
          return '0x1';
        },
        async batch(calls) {
          return calls.map(c => {
            if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
            if (c.method === 'eth_getTransactionCount') return { ok: true as const, result: '0x2' };
            if (c.method === 'eth_getCode') return { ok: true as const, result: vaultCodeHex };
            if (c.method === 'eth_call') {
              const callObj = c.params[0] as { to?: string };
              if (callObj.to?.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase()) {
                const isStale = url.includes('mc-stale');
                const res = [
                  { success: true, returnData: mcCoder.encode(['uint256'], [isStale ? 20_000_000n : 20_000_070n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [BigInt(isStale ? staleTsSec : freshTsSec)]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [10n ** 18n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [1_000_000n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [1_000_000n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                  { success: true, returnData: mcCoder.encode(['uint256'], [0n]) },
                ];
                return { ok: true as const, result: mcIface2.encodeFunctionResult('aggregate3', [res]) };
              }
              return { ok: false as const, error: new RpcError(3, 'execution reverted', null) };
            }
            return { ok: true as const, result: '0x0' };
          });
        },
      }),
    },
  );
  const mcState = await readOnchainVaultWalletState(
    mcFailover,
    vault,
    sender,
    vaultCodeHash2,
    { domainName: 'VaultCore', domainVersion: '1' },
    () => now,
  );
  assert.equal(mcState.onchain.blockNumber, 20_000_070, 'Multicall3 命中陈旧主节点须自动切到新鲜备节点');
  assert.ok((mcCooldowns.get('https://mc-stale.rpc.test') ?? 0) > now);

  // 3) 全部节点均返回陈旧时间戳 -> fail-closed 抛出 RpcTransportError（绝不静默采信陈旧链头）
  const allStaleRpc = createFailoverEthMainnetRpc(
    ['https://stale-1.rpc.test', 'https://stale-2.rpc.test'],
    {
      now: () => now,
      createClient: () => ({
        async request() {
          return { number: toQuantity(20_000_000), timestamp: toQuantity(staleTsSec) };
        },
        async batch() { return []; },
      }),
    },
  );
  await assert.rejects(
    () => allStaleRpc.request('eth_getBlockByNumber', ['latest', false]),
    err => err instanceof RpcTransportError && /区块时间滞后/.test(err.message),
  );
});

test('轨道 A 回归 [P1-7]：自定义 RPC 不追加公共节点、peer 头探测严验 chainId 与块新鲜度、resetFailoverHeadState 清除旧水位', async () => {
  const prevSingle = process.env.APYX_ETH_RPC_URL;
  const prevMulti = process.env.APYX_ETH_RPC_URLS;
  delete process.env.APYX_ETH_RPC_URL;
  delete process.env.APYX_ETH_RPC_URLS;
  try {
    // 1) 无任何自定义 RPC 时回退默认公共节点列表
    const fallbackOnly = resolveWalletRpcUrls(null);
    assert.ok(fallbackOnly.length >= 1 && fallbackOnly[0]!.startsWith('https://'));

    // 2) 配置了任意自定义 rpcUrl / rpcUrls 时绝不追加默认公共节点
    const customSingle = resolveWalletRpcUrls({ rpcUrl: 'https://my-private-eth.example/v1' });
    assert.deepEqual(customSingle, ['https://my-private-eth.example/v1']);

    const customMulti = resolveWalletRpcUrls({
      rpcUrl: 'https://my-primary.example/v1',
      rpcUrls: ['https://my-backup.example/v1', 'https://my-primary.example/v1'],
    });
    assert.deepEqual(customMulti, ['https://my-primary.example/v1', 'https://my-backup.example/v1']);

    // 3) 环境变量自定义 RPC 同样不追加默认公共节点
    process.env.APYX_ETH_RPC_URL = 'https://env-private.example/v1';
    assert.deepEqual(resolveWalletRpcUrls(null), ['https://env-private.example/v1']);
  } finally {
    if (prevSingle === undefined) delete process.env.APYX_ETH_RPC_URL;
    else process.env.APYX_ETH_RPC_URL = prevSingle;
    if (prevMulti === undefined) delete process.env.APYX_ETH_RPC_URLS;
    else process.env.APYX_ETH_RPC_URLS = prevMulti;
  }

  // 4) maybeProbePeerHeads：恶意/错链/陈旧 peer 绝不可污染 highestBlock
  const now = 1_800_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const cooldowns = new Map<string, number>();
  const probeRpc = createFailoverEthMainnetRpc(
    ['https://honest.rpc.test', 'https://wrong-chain.rpc.test', 'https://stale-peer.rpc.test'],
    {
      now: () => now,
      cooldowns,
      maxBlockLag: 2,
      createClient: url => ({
        async request(method) {
          if (method === 'eth_blockNumber') return toQuantity(20_000_100);
          return '0x1';
        },
        async batch(calls) {
          return calls.map(c => {
            if (url.includes('wrong-chain')) {
              if (c.method === 'eth_chainId') return { ok: true as const, result: '0x89' }; // Polygon 非主网
              return { ok: true as const, result: { number: toQuantity(99_999_999), timestamp: toQuantity(nowSec - 3) } };
            }
            if (url.includes('stale-peer')) {
              if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
              return { ok: true as const, result: { number: toQuantity(88_888_888), timestamp: toQuantity(nowSec - 600) } };
            }
            if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
            return { ok: true as const, result: { number: toQuantity(20_000_100), timestamp: toQuantity(nowSec - 4) } };
          });
        },
      }),
    },
  );
  const res = await probeRpc.request('eth_blockNumber', []);
  assert.equal(res, toQuantity(20_000_100), '错链与陈旧 peer 不得污染主节点请求');
  assert.equal(probeRpc.getHighWatermark(), 20_000_100, '恶意/错链/陈旧 peer 的超高块号绝不可写入 highestBlock');

  // 5) resetFailoverHeadState 清除旧水位，换至较低测试/新链高度时不再误判滞后
  resetFailoverHeadState(cooldowns);
  const afterResetRpc = createFailoverEthMainnetRpc(
    ['https://new-node.rpc.test'],
    {
      now: () => now,
      cooldowns,
      createClient: () => ({
        async request(method) {
          if (method === 'eth_blockNumber') return toQuantity(19_000_000);
          return '0x1';
        },
        async batch() { return []; },
      }),
    },
  );
  assert.equal(afterResetRpc.getHighWatermark(), 0);
  assert.equal(await afterResetRpc.request('eth_blockNumber', []), toQuantity(19_000_000));
  assert.equal(afterResetRpc.getHighWatermark(), 19_000_000);
});

test('轨道 A 回归 [P1-3]：COW_TRADE_BLOCK_LOOKBACK 覆盖时钟偏斜、按 createdAt 有界扩展至 360 块并放宽 validTradeMap', async () => {
  // 默认至少覆盖 COW_MAX_TTL_SEC(600) + 180s = 780s -> 65 块；上限 360 块
  assert.ok(COW_TRADE_BLOCK_LOOKBACK >= 65);
  assert.equal(COW_TRADE_MAX_BLOCK_LOOKBACK, 360);
  const refSec = 1_800_010_000;
  assert.equal(resolveCowTradeBlockLookback(refSec, undefined), COW_TRADE_BLOCK_LOOKBACK);
  assert.equal(resolveCowTradeBlockLookback(refSec, (refSec - 2400) * 1000), Math.ceil((2400 + 180) / 12)); // 215 块
  assert.equal(resolveCowTradeBlockLookback(refSec, (refSec - 10_000) * 1000), 360, '超长跨度必须受 360 块硬上限截断');

  // validTradeMap 放行 <= 360 块（如 220 块），仍拦截 > 360 块
  const anchor = { number: 20_000_500, hash: blockHash(20_000_500), parentHash: blockHash(20_000_499), timestamp: refSec };
  const ok220 = restoreCowProof(JSON.stringify({
    anchor,
    tradeHashes: { [String(anchor.number - 220)]: blockHash(anchor.number - 220) },
  }));
  assert.equal(ok220.work?.tradeHashes?.[String(anchor.number - 220)], blockHash(anchor.number - 220));
  const reject400 = restoreCowProof(JSON.stringify({
    anchor,
    tradeHashes: { [String(anchor.number - 400)]: blockHash(anchor.number - 400) },
  }));
  assert.equal(reject400.work?.tradeHashes, undefined, '超过最大回溯上限 360 块的 tradeHashes 必须丢弃');

  // matchesFinalizedCowTrade 与 readOnchainCowProvisionalFill 按 order.createdAt 动态回溯找到 200 块前的 Trade
  const tradeBlock = 20_000_300;
  const tipBlock = 20_000_500; // 距 tradeBlock 200 块（> 旧固定 50/150 块，<= 360 块）
  const orderValidTo = refSec - 100;
  const orderUid = packCowOrderUid(bytesOf('0x' + 'aa'.repeat(32)), sender, orderValidTo);
  const sold = 500_000_000n;
  const bought = 510n * 10n ** 18n;
  const tradeTopic = eventTopic('Trade(address,address,address,uint256,uint256,uint256,bytes)');
  const ownerTopic = abiEncode(['address'], [sender]);
  const tradeData = abiEncode(
    ['address', 'address', 'uint', 'uint', 'uint', 'bytes'],
    [APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, sold, bought, 0n, orderUid],
  );
  const tradeLog = {
    removed: false,
    address: COW_CONTRACTS.settlement,
    topics: [tradeTopic, ownerTopic],
    data: tradeData,
    blockNumber: toQuantity(tradeBlock),
    blockHash: blockHash(tradeBlock),
  };
  const rpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      const tag = params[0];
      const h = tag === 'latest' ? tipBlock : Number(BigInt(String(tag)));
      return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(refSec - (tipBlock - h) * 12) };
    }
    if (method === 'eth_getLogs') {
      const f = params[0] as { fromBlock?: string; toBlock?: string; blockHash?: string };
      if (f.blockHash) return f.blockHash.toLowerCase() === blockHash(tradeBlock) ? [tradeLog] : [];
      const from = Number(BigInt(f.fromBlock!));
      const to = Number(BigInt(f.toBlock!));
      return tradeBlock >= from && tradeBlock <= to ? [tradeLog] : [];
    }
    if (method === 'eth_call') {
      // EIP-2935 历史块哈希或 GPv2Settlement.filledAmount
      const callObj = params[0] as { to?: string };
      if (callObj.to?.toLowerCase() === COW_CONTRACTS.settlement.toLowerCase()) {
        return abiEncode(['uint'], [sold]);
      }
      return blockHash(tradeBlock);
    }
    throw new RpcError(-32601, 'unsupported', null);
  });

  const orderObj = {
    orderUid,
    owner: sender,
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    createdAt: (refSec - 3000) * 1000, // 50 分钟前创建，动态窗口扩展至 ~265 块覆盖 200 块前的 Trade
  };
  const prov = await readOnchainCowProvisionalFill(rpc, orderObj, sold, bought, 2);
  assert.ok(prov && prov.blockNumber === tradeBlock && prov.confirmations === 200);

  const finalizedMatch = await matchesFinalizedCowTrade(
    rpc,
    { orderUid, amount: sold, number: tipBlock, hash: blockHash(tipBlock), parentHash: blockHash(tipBlock - 1), timestamp: refSec, anchorHash: blockHash(tipBlock), coversExpiry: true },
    orderObj,
    sold,
    bought,
    { work: { anchor, tradeHashes: { [String(tradeBlock)]: blockHash(tradeBlock) } } },
  );
  assert.equal(finalizedMatch, true, '动态扩展回溯窗口后应精准匹配 200 块前的 finalized Trade 日志');
});

test('R3 P0：estimateEip1559Plan 拦截低于链上已确认 nonce 的 overrideNonce，且 checkApproveReceipt 返回 replacementTxHash', async () => {
  const vaultAddr = '0x9999999999999999999999999999999999999999';
  const opAddr = '0x8888888888888888888888888888888888888888';
  const mockCode = '0x6080604052';
  const mockCodeHash = computeRuntimeCodeHash(mockCode);
  const rpc = isolatedRpc((method) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      return { number: '0x100', hash: blockHash(0x100), parentHash: blockHash(0xff), timestamp: '0x67000000', baseFeePerGas: '0x3b9aca00' };
    }
    if (method === 'eth_getTransactionCount') return '0x5';
    if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
    if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
    if (method === 'eth_getCode') return mockCode;
    if (method === 'eth_estimateGas') return '0x186a0';
    if (method === 'eth_feeHistory') return { reward: [['0x3b9aca00']] };
    throw new RpcError(-32601, 'unsupported', null);
  });

  await assert.rejects(
    () => planVaultOperatorTx(rpc, vaultAddr, opAddr, mockCodeHash, { kind: 'emergency_pause' }, { overrideNonce: 4 }),
    { status: 409, code: 'nonce_too_low' },
    'overrideNonce < chainNonce 必须抛出 409 nonce_too_low，防止向已消耗死 nonce 广播 RBF',
  );
  await assert.rejects(
    () => planVaultOperatorTx(rpc, vaultAddr, opAddr, mockCodeHash, { kind: 'emergency_pause' }, { overrideNonce: -1 }),
    { status: 409, code: 'nonce_too_low' },
  );
  const okPlan = await planVaultOperatorTx(rpc, vaultAddr, opAddr, mockCodeHash, { kind: 'emergency_pause' }, { overrideNonce: 5 });
  assert.equal(okPlan.nonce, 5);

  const replRpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionReceipt') return null;
    if (method === 'eth_call') {
      const n = Number((params[0] as { data: string }).data);
      return blockHash(n);
    }
    if (method === 'eth_getTransactionCount') {
      return Number(params[1]) >= 10 ? '0x4' : '0x3';
    }
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'finalized' ? 12 : Number(params[0]);
      if (params[1] !== true) return header(n);
      return {
        ...header(n),
        transactions: n === 10
          ? [{ from: sender, nonce: '0x3', hash: other, blockNumber: toQuantity(n), blockHash: blockHash(n) }]
          : [],
      };
    }
    throw new RpcError(-32601, 'unsupported', null);
  });
  const replRes = await checkApproveReceipt(replRpc, sender, original, 3);
  assert.equal(replRes.state, 'replaced');
  assert.equal(replRes.replacementTxHash, other.toLowerCase(), 'checkApproveReceipt 返回 replaced 时须携带 replacementTxHash');
});

test('审计 P3：CoW 多 RPC 高水位拦截虚高块号跳变、冷却离群 peer，并支持多节点共识与单节点陈旧自愈（同时保留真实滞后拦截）', async () => {
  let now = 1_800_000_000_000;
  const nowSec = () => Math.floor(now / 1000);

  // 1) 主节点正常返回 20_000_000 后突然返回虚高 +1000（即便 chainId=0x1 且时间戳新鲜）-> 拒收、不毒化高水位、切至健康备节点
  {
    const cooldowns = new Map<string, number>();
    let aHeight = 20_000_000;
    const bHeight = 20_000_002;
    const rpc = createFailoverEthMainnetRpc(
      ['https://rogue-a.rpc.test', 'https://healthy-b.rpc.test'],
      {
        now: () => now,
        cooldowns,
        cooldownMs: 30_000,
        maxHeadJumpBlocks: 64,
        probePeerHeads: false,
        createClient: url => ({
          async request(method) {
            const h = url.includes('rogue-a') ? aHeight : bHeight;
            if (method === 'eth_chainId') return '0x1';
            if (method === 'eth_blockNumber') return toQuantity(h);
            if (method === 'eth_getBlockByNumber') {
              return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 4) };
            }
            return '0x1';
          },
          async batch(calls) {
            const h = url.includes('rogue-a') ? aHeight : bHeight;
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_chainId'
                ? '0x1'
                : c.method === 'eth_blockNumber'
                  ? toQuantity(h)
                  : { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 4) },
            }));
          },
        }),
      },
    );

    const first = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(first.number)), 20_000_000);
    assert.equal(rpc.getHighWatermark(), 20_000_000);

    aHeight = 20_001_000;
    const second = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(second.number)), bHeight, '主节点跳变 +1000 须被拒收并故障转移到健康备节点');
    assert.equal(rpc.getHighWatermark(), bHeight, '高水位不得被虚高块号毒化');
    assert.ok((cooldowns.get('https://rogue-a.rpc.test') ?? 0) > now, '返回虚高块号的节点须被冷却');
  }

  // 2) peer 交叉探测遇到虚高离群 peer（+1000）-> 冷却离群 peer，绝不毒化高水位
  {
    const cooldowns = new Map<string, number>();
    const rpc = createFailoverEthMainnetRpc(
      ['https://good-main.rpc.test', 'https://outlier-peer.rpc.test'],
      {
        now: () => now,
        cooldowns,
        cooldownMs: 30_000,
        maxHeadJumpBlocks: 64,
        probePeerHeads: true,
        createClient: url => ({
          async request(method) {
            const h = url.includes('outlier') ? 20_001_000 : 20_000_000;
            if (method === 'eth_chainId') return '0x1';
            if (method === 'eth_getBlockByNumber') {
              return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 4) };
            }
            return toQuantity(h);
          },
          async batch(calls) {
            const h = url.includes('outlier') ? 20_001_000 : 20_000_000;
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_chainId'
                ? '0x1'
                : { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 4) },
            }));
          },
        }),
      },
    );
    const blk = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(blk.number)), 20_000_000);
    assert.equal(rpc.getHighWatermark(), 20_000_000, '离群 peer 探测绝不可抬高高水位');
    assert.ok((cooldowns.get('https://outlier-peer.rpc.test') ?? 0) > now, '离群 peer 须被冷却');
  }

  // 3) 单源冷启动高水位被毒化（20_005_000）后，两个健康节点在 maxBlockLag 内一致返回新鲜 20_000_010 / 20_000_011 -> 多节点共识自愈并触发 onWatermarkHealed；真实 50 块滞后仍被拦截
  {
    const cooldowns = new Map<string, number>();
    const healedEvents: number[] = [];
    const rpc = createFailoverEthMainnetRpc(
      ['https://good-b.rpc.test', 'https://good-c.rpc.test'],
      {
        now: () => now,
        cooldowns,
        initialHighWatermark: 20_005_000,
        maxBlockLag: 2,
        maxHeadJumpBlocks: 64,
        probePeerHeads: false,
        onWatermarkHealed: h => { healedEvents.push(h); },
        createClient: url => ({
          async request(method) {
            const h = url.includes('good-b') ? 20_000_010 : 20_000_011;
            if (method === 'eth_chainId') return '0x1';
            if (method === 'eth_getBlockByNumber') {
              return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 4) };
            }
            return toQuantity(h);
          },
          async batch(calls) {
            const h = url.includes('good-b') ? 20_000_010 : 20_000_011;
            return calls.map(c => ({ ok: true as const, result: c.method === 'eth_chainId' ? '0x1' : toQuantity(h) }));
          },
        }),
      },
    );
    const healed = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(healed.number)), 20_000_011, '两健康节点新鲜共识应自愈单源毒化高水位');
    assert.equal(rpc.getHighWatermark(), 20_000_011);
    assert.deepEqual(healedEvents, [20_000_011], '多节点共识自愈须触发 onWatermarkHealed 回调');

    // 自愈后高水位已有 2 节点背书：单个真实滞后 50 块的节点仍须被拒收
    const laggingSingle = createFailoverEthMainnetRpc(
      ['https://lagging-d.rpc.test'],
      {
        now: () => now,
        cooldowns,
        maxBlockLag: 2,
        maxHeadJumpBlocks: 64,
        probePeerHeads: false,
        createClient: () => ({
          async request() {
            return { number: toQuantity(19_999_960), hash: blockHash(19_999_960), parentHash: blockHash(19_999_959), timestamp: toQuantity(nowSec() - 4) };
          },
          async batch() { return []; },
        }),
      },
    );
    await assert.rejects(() => laggingSingle.request('eth_getBlockByNumber', ['latest', false]), /滞后|落后|区块/);
  }

  // 4) 单节点场景下单源毒化高水位陈旧超过 poisonResetStaleMs 后，连续两拍严格递增新鲜块触发单节点自愈
  {
    const cooldowns = new Map<string, number>();
    let h = 20_000_020;
    const rpc = createFailoverEthMainnetRpc(
      ['https://sole.rpc.test'],
      {
        now: () => now,
        cooldowns,
        initialHighWatermark: 20_005_000,
        maxHeadJumpBlocks: 64,
        poisonResetStaleMs: 120_000,
        probePeerHeads: false,
        createClient: () => ({
          async request() {
            return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 3) };
          },
          async batch() { return []; },
        }),
      },
    );
    // 未满 120s 陈旧期先拒收
    await assert.rejects(() => rpc.request('eth_getBlockByNumber', ['latest', false]));
    // 超过 120s 后第 1 拍记录候选（仍拒收）
    now += 125_000;
    await assert.rejects(() => rpc.request('eth_getBlockByNumber', ['latest', false]));
    // 第 2 拍严格递增新鲜块 -> 触发自愈成功
    now += 12_000;
    h = 20_000_021;
    const recovered = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(recovered.number)), 20_000_021);
    assert.equal(rpc.getHighWatermark(), 20_000_021);
  }

  // 5) R3 回归 [A-P1-1]：3 节点冷启动主节点返回虚高 +10000（probePeerHeads=true）-> 经同伴共识立即拒绝 rogueA 并切至健康备节点，不得毒化高水位或污染 corroboratedUrls
  {
    const cooldowns = new Map<string, number>();
    const rpc = createFailoverEthMainnetRpc(
      ['https://cold-rogue-a.rpc.test', 'https://cold-good-b.rpc.test', 'https://cold-good-c.rpc.test'],
      {
        now: () => now,
        cooldowns,
        maxBlockLag: 2,
        maxHeadJumpBlocks: 64,
        probePeerHeads: true,
        createClient: url => ({
          async request(method) {
            const h = url.includes('rogue-a') ? 20_010_000 : 20_000_000;
            if (method === 'eth_chainId') return '0x1';
            return { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 2) };
          },
          async batch(calls) {
            const h = url.includes('rogue-a') ? 20_010_000 : 20_000_000;
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_chainId'
                ? '0x1'
                : { number: toQuantity(h), hash: blockHash(h), parentHash: blockHash(h - 1), timestamp: toQuantity(nowSec() - 2) },
            }));
          },
        }),
      },
    );
    const first = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(first.number)), 20_000_000, '3 节点冷启动主节点虚高 +10000 须立即被同伴共识拒绝并切至健康备节点');
    assert.equal(rpc.getHighWatermark(), 20_000_000, '高水位必须停在健康共识高度，绝不可被 rogueA 穿透');
    assert.ok((cooldowns.get('https://cold-rogue-a.rpc.test') ?? 0) > now, '离群主节点须被立即冷却');
    // 后续调用持续由健康备节点正常服务
    const second = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(second.number)), 20_000_000);
  }
});

test('全链路审计回归（P1-D1 / P2-28 / P2-29 / P2-30）：批内部分错误故障转移、分叉锚点拒收、自愈清冷却与广播哈希防伪', async () => {
  let now = 1_805_000_000_000;
  const nowSec = () => Math.floor(now / 1000);

  // 1) P1-D1：HTTP 200 批内部分可重试错误（eth_chainId 成功 + eth_call -32005）须立即冷却主节点并切备节点；
  //    确定性合约 revert (code: 3) 与可选 eth_feeHistory 失败不得触发故障转移。
  {
    const cooldowns = new Map<string, number>();
    let backupCalls = 0;
    const rpc = createFailoverEthMainnetRpc(
      ['https://batch-primary.rpc.test', 'https://batch-backup.rpc.test'],
      {
        now: () => now,
        cooldowns,
        probePeerHeads: false,
        createClient: url => ({
          async request() { return '0x1'; },
          async batch(calls) {
            if (url.includes('backup')) {
              backupCalls++;
              return calls.map(c => ({ ok: true as const, result: c.method === 'eth_chainId' ? '0x1' : '0x1234' }));
            }
            return calls.map(c => {
              if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
              return { ok: false as const, error: new RpcError(-32005, 'rate limit exceeded', null) };
            });
          },
        }),
      },
    );
    const out = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: vault, data: '0x01' }, 'latest'] },
    ]);
    assert.equal(out[1]?.ok, true);
    assert.equal(out[1]?.ok ? out[1].result : null, '0x1234');
    assert.equal(backupCalls, 1, '批内非可选调用返 -32005 须切换到备节点');
    assert.ok((cooldowns.get('https://batch-primary.rpc.test') ?? 0) > now, '主节点须进入冷却');

    // 确定性 revert code: 3 与可选 eth_feeHistory 失败不得冷却切换
    const cdNoFailover = new Map<string, number>();
    let backupNoFailover = 0;
    const rpcDet = createFailoverEthMainnetRpc(
      ['https://det-primary.rpc.test', 'https://det-backup.rpc.test'],
      {
        now: () => now,
        cooldowns: cdNoFailover,
        probePeerHeads: false,
        createClient: url => ({
          async request() { return '0x1'; },
          async batch(calls) {
            if (url.includes('backup')) {
              backupNoFailover++;
              return calls.map(() => ({ ok: true as const, result: '0x1' }));
            }
            return calls.map(c => {
              if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
              if (c.method === 'eth_feeHistory') return { ok: false as const, error: new RpcError(-32601, 'method not found', null) };
              return { ok: false as const, error: new RpcError(3, 'execution reverted', '0x08c379a0') };
            });
          },
        }),
      },
    );
    const detOut = await rpcDet.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: vault, data: '0x02' }, 'latest'] },
      { method: 'eth_feeHistory', params: ['0x4', 'latest', [50]] },
    ]);
    assert.equal(detOut[1]?.ok, false);
    assert.equal(backupNoFailover, 0, '确定性 revert 与可选 eth_feeHistory 失败不得切换备节点');
    assert.equal(cdNoFailover.has('https://det-primary.rpc.test'), false);
  }

  // 2) P2-28：checkApproveReceipt 切节点遇到分叉旧锚点（60 不是新 final=90 的祖先）时拒绝采信旧分支，改从规范新头重新核验
  {
    const forkHash = (h: number) => '0x' + (0x900000 + h).toString(16).padStart(64, '0');
    const forkHeader = (h: number) => ({
      number: toQuantity(h),
      hash: forkHash(h),
      parentHash: forkHash(Math.max(0, h - 1)),
      timestamp: toQuantity(1700000000 + h * 12),
    });
    let onCanonical = false;
    const rpc = isolatedRpc((method, params) => {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionReceipt') {
        return { transactionHash: original, from: sender, status: '0x1', blockNumber: toQuantity(10), blockHash: onCanonical ? blockHash(10) : forkHash(10) };
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const h = tag === 'finalized' ? (onCanonical ? 90 : 60) : Number(tag);
        return onCanonical ? header(h) : forkHeader(h);
      }
      if (method === 'eth_getTransactionCount') return '0x0';
      throw Error(method);
    });
    const searches: ApyxReceiptSearches = new Map();
    // 轮 1–3 在分叉节点上推进至 block 10 之前，保留锚点 forkHash(60)
    for (let i = 0; i < 3; i++) {
      const r = await checkApproveReceipt(rpc, sender, original, 3, { searches });
      assert.equal(r.state, 'pending');
    }
    assert.equal(searches.get(original)?.currentPaths?.[0]?.anchor.hash, forkHash(60));
    // 切到规范链 final=90（不认 forkHash(60)）：checkApproveReceipt 须续证发现 60 哈希冲突并重置，最终按规范链 blockHash(10) 确认
    onCanonical = true;
    let finalRes: Awaited<ReturnType<typeof checkApproveReceipt>> | null = null;
    for (let i = 0; i < 12; i++) {
      finalRes = await checkApproveReceipt(rpc, sender, original, 3, { searches });
      if (finalRes.state !== 'pending') break;
    }
    assert.equal(finalRes?.state, 'confirmed');
    assert.equal(finalRes?.blockHash, blockHash(10), '绝不可采信旧分叉锚点的 blockHash');
  }

  // 3) P2-29：tryHealSingleSourcePoisonedWatermark 自愈下调高水位后立即清掉参与背书健康节点的 30s 冷却
  {
    const cooldowns = new Map<string, number>([
      ['https://heal-a.rpc.test', now + 30_000],
      ['https://heal-b.rpc.test', now + 30_000],
    ]);
    const healedEvents: Array<{ healedHeight: number; observedAtMs: number; corroboratedCount?: number }> = [];
    const rpc = createFailoverEthMainnetRpc(
      ['https://heal-a.rpc.test', 'https://heal-b.rpc.test'],
      {
        now: () => now,
        cooldowns,
        initialHighWatermark: 20_005_000,
        maxHeadJumpBlocks: 64,
        probePeerHeads: true,
        onWatermarkHealed: (healedHeight, observedAtMs, corroboratedCount) => healedEvents.push({ healedHeight, observedAtMs, corroboratedCount }),
        createClient: () => ({
          async request(method) {
            if (method === 'eth_chainId') return '0x1';
            return { number: toQuantity(20_000_020), hash: blockHash(20_000_020), parentHash: blockHash(20_000_019), timestamp: toQuantity(nowSec() - 2) };
          },
          async batch(calls) {
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_chainId'
                ? '0x1'
                : { number: toQuantity(20_000_020), hash: blockHash(20_000_020), parentHash: blockHash(20_000_019), timestamp: toQuantity(nowSec() - 2) },
            }));
          },
        }),
      },
    );
    const res = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(res.number)), 20_000_020);
    assert.equal(healedEvents.length, 1);
    assert.equal(healedEvents[0]?.corroboratedCount, 2);
    assert.equal(cooldowns.has('https://heal-a.rpc.test'), false, '自愈后健康背书节点 A 的冷却须立即清除');
    assert.equal(cooldowns.has('https://heal-b.rpc.test'), false, '自愈后健康背书节点 B 的冷却须立即清除');
  }

  // 4) P2-30：failoverRpc.request('eth_sendRawTransaction', [raw]) 从 raw 派生 expectedHash，严拒伪造回显哈希并判 unknown
  {
    const testPk = '0x' + '42'.repeat(32);
    const testAddr = addressOf(testPk);
    const plan = await planApproveTransaction(
      isolatedRpc((method) => {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getTransactionCount') return '0x1';
        if (method === 'eth_getBalance') return toQuantity(10n ** 18n);
        if (method === 'eth_gasPrice') return toQuantity(20_000_000_000n);
        if (method === 'eth_getBlockByNumber') return { ...header(100), baseFeePerGas: toQuantity(10_000_000_000n) };
        if (method === 'eth_maxPriorityFeePerGas') return toQuantity(1_000_000_000n);
        if (method === 'eth_estimateGas') return toQuantity(55_000n);
        if (method === 'eth_call') return '0x' + '0'.repeat(64);
        throw Error(method);
      }),
      testAddr,
      'USDC',
      1_000_000n,
    );
    const signed = signApproveTransaction(plan, testPk);
    const spoofedHash = '0x' + 'fe'.repeat(32);
    const rpc = createFailoverEthMainnetRpc(
      ['https://spoof-send.rpc.test'],
      {
        now: () => now,
        probePeerHeads: false,
        createClient: () => ({
          async request(method) {
            if (method === 'eth_sendRawTransaction') return spoofedHash;
            return '0x1';
          },
          async batch() { return []; },
        }),
      },
    );
    await assert.rejects(
      () => rpc.request('eth_sendRawTransaction', [signed.raw]),
      (err: unknown) => err instanceof FailoverBroadcastError && err.disposition === 'unknown',
      '节点返回与 keccak256(rawTx) 不符的伪造哈希必须 fail-closed 判为 unknown',
    );
  }
});
