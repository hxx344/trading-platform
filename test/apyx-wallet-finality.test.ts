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
  MAX_APPROVE_FEE_WEI,
  MAX_VAULT_URGENT_OP_FEE_WEI,
  MAX_VAULT_URGENT_SIMPLE_FEE_WEI,
  checkApproveReceipt,
  checkLegacyNonceBeforeSigning,
  checkProvisionalBlockStillCanonical,
  createFailoverEthMainnetRpc,
  parseApyxWalletRpcConfig,
  parseApyxWalletSetup,
  planApproveTransaction,
  planVaultOperatorTx,
  readOnchainCowProvisionalFill,
  readOnchainVaultWalletState,
  recoverOriginalWalletTx,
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
    for (let i = 0; i < 9; i++) {
      const [row] = store.legacyReceipts(sender, vault, now);
      assert.ok(row);
      const searches: ApyxReceiptSearches = new Map([[original, row.search]]);
      const result = await checkApproveReceipt(rpc, sender, original, 3, { searches });
      store.updateLegacyReceipt(row, result, searches.get(original), now);
      if (result.state === 'reverted') break;
      assert.equal(result.state, 'pending');
      assert.equal(searches.get(original)?.paths?.find(path => path.target === 10)?.root, 60);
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
