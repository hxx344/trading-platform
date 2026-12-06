import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { FinalityProofPending, parseFinalityBlockHeader, resolveFinalizedAncestor, type FinalityCursor } from '../src/chain-finality.ts';
import type { ApyxApproveTxRecord, ApyxVaultTxRecord } from '../src/apyx/exec-types.ts';
import { inspectWalletTx } from '../src/apyx/inspect-wallet-tx.ts';
import { checkApproveReceipt, checkLegacyNonceBeforeSigning, planApproveTransaction, planVaultOperatorTx, recoverOriginalWalletTx, signApproveTransaction, signVaultOperatorTx, writeApyxWallet, type ApyxReceiptSearches } from '../src/apyx/wallet.ts';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../src/apyx/contracts.ts';
import { addressOf, toQuantity } from '../src/mev/codec.ts';
import { RpcError, type RpcClient } from '../src/mev/rpc.ts';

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
    for (let i = 0; i < 6; i++) {
      const [row] = store.legacyReceipts(sender, vault, now);
      assert.ok(row);
      const searches: ApyxReceiptSearches = new Map([[original, row.search]]);
      const result = await checkApproveReceipt(rpc, sender, original, 3, { searches });
      store.updateLegacyReceipt(row, result, searches.get(original), now);
      if (result.state === 'reverted') break;
      assert.equal(result.state, 'pending');
      assert.equal(searches.get(original)?.ancestry?.root, 60);
      assert.equal(store.legacyReceipts(sender, vault, now).length, 0);
      store.close();
      store = ApyxExecStore.openInDir(dir);
      now += 6000; final += 30;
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
    await checkLegacyNonceBeforeSigning(rpc, sender, 3, 5);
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
    throw Error(method);
  });
  try {
    const plan = await planApproveTransaction(rpc, account, 'USDC', 567n);
    const signed = signApproveTransaction(plan, key);
    const row: ApyxApproveTxRecord = { ...plan, txHash: signed.hash, owner: account, spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
      status: 'prepared', blockNumber: null, blockHash: null, updatedAt: 1, createdAt: 1, error: null };
    store.insertApproveTx(row, true);
    assert.equal(store.closeNeverBroadcast('approve', signed.hash, 2), true);
    assert.equal(store.listPendingApproveTxs().length, 0);
    store.insertApproveTx(row, true);
    store.beginWalletBroadcast('approve', signed.hash);
    assert.equal(store.closeNeverBroadcast('approve', signed.hash, 3), false);
    store.insertVaultTx(vaultRow(original, 3, 'prepared'));
    assert.equal(store.closeNeverBroadcast('vault', original, 3), false, '旧版 prepared 没有广播边界证据');
    writeApyxWallet(dir, { privateKey: key });
    const args = ['--data-dir', dir, '--hash', signed.hash], out = join(dir, 'original.hex');
    assert.equal(inspectWalletTx(args).sender, account);
    assert.throws(() => inspectWalletTx([...args, '--signed-file', out, '--confirm-sender', sender]), /原发送者/);
    inspectWalletTx([...args, '--signed-file', out, '--confirm-sender', account]);
    assert.equal(readFileSync(out, 'utf8').trim(), signed.raw);
    assert.throws(() => inspectWalletTx([...args, '--signed-file', out, '--confirm-sender', account]), /EEXIST/);
    assert.throws(() => recoverOriginalWalletTx({ ...row, amountRaw: '568' }, { privateKey: key }), /原交易哈希不符/);
    assert.throws(() => recoverOriginalWalletTx({ ...row, spender: APYX_CONTRACTS.apxUsd }, { privateKey: key }), /授权地址/);
    const vaultWallet = { mode: 'vault' as const, operatorPrivateKey: key, vaultAddress: vault };
    const uid = vaultRow(original, 5, 'prepared').orderUids[0]!;
    const vaultPlan = await planVaultOperatorTx(rpc, vault, account, { kind: 'invalidate_orders', orderUids: [uid] });
    const signedVault = signVaultOperatorTx(vaultPlan, key);
    const vaultTx = { ...vaultRow(signedVault.hash, 5, 'prepared'), ...vaultPlan };
    assert.equal(recoverOriginalWalletTx(vaultTx, vaultWallet), signedVault.raw);
    assert.throws(() => recoverOriginalWalletTx(vaultTx, { ...vaultWallet, vaultAddress: sender }), /所属 Vault/);
    assert.throws(() => recoverOriginalWalletTx(vaultTx, vaultWallet, 0xffffffff * 1000), /过期 UID/);
    assert.equal(store.listPendingApproveTxs()[0]?.txHash, signed.hash);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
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
