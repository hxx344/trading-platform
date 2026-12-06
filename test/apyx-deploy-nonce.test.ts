import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ApyxExecStore, type ApyxDeployNonceRecord } from '../src/apyx/exec-store.ts';
import type { ApyxApproveTxRecord, ApyxVaultTxRecord } from '../src/apyx/exec-types.ts';
import { DEFAULT_VAULT_GUARD_CONFIG } from '../src/apyx/vault-deploy.ts';
import { checkLegacyNonceBeforeSigning, computeCreateAddress, serializeVaultGuardConfig, vaultDeployIntentHash } from '../src/apyx/wallet.ts';

const sender = '0x' + 'ab'.repeat(20), other = '0x' + 'cd'.repeat(20), owner = '0x' + 'ef'.repeat(20);
const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const guard = serializeVaultGuardConfig(DEFAULT_VAULT_GUARD_CONFIG);
const intent = vaultDeployIntentHash(sender, owner, guard);
const conflict = { code: 'wallet_tx_unverified', status: 409 };
const candidate = (n: number, at = n): ApyxDeployNonceRecord => ({ sender, nonce: 3, txHash: hash(n), intentHash: intent, at });
const replace = (row: ApyxDeployNonceRecord) => ({ nonce: row.nonce, previousHash: row.txHash, intentHash: row.intentHash });
const base = { nonce: 3, status: 'prepared' as const, gasLimit: '80000', maxFeePerGas: '100',
  maxPriorityFeePerGas: '10', worstFeeWei: '8000000', blockNumber: null, blockHash: null, createdAt: 1, updatedAt: 1, error: null };
const approval: ApyxApproveTxRecord = { ...base, txHash: hash(4), owner: sender, token: 'USDC', spender: owner, amountRaw: '1000' };
const vault: ApyxVaultTxRecord = { ...base, txHash: hash(5), operatorAddress: sender, vaultAddress: owner, kind: 'bump_epoch', orderUids: [] };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-deploy-nonce-'));
  let store = ApyxExecStore.openInDir(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, reopen() { store.close(); store = ApyxExecStore.openInDir(dir); } };
}

test('CREATE 原号与部署意图跨重启占号，明确拒收只撤本次候选', t => {
  const f = fixture(t), a = candidate(1), b = candidate(2), c = candidate(3);
  f.store.reserveDeployNonce(a);
  assert.equal(f.store.highestUnverifiedNonce(sender), 3);
  assert.equal(f.store.highestUnverifiedNonce(other), null);
  f.store.reserveDeployNonce({ ...a, sender: other, txHash: hash(30) });
  assert.throws(() => f.store.reserveDeployNonce(b), conflict);
  assert.throws(() => f.store.reserveDeployNonce({ ...b, intentHash: hash(500) }, a.txHash), conflict);
  f.store.reserveDeployNonce(b, a.txHash);
  assert.throws(() => f.store.reserveDeployNonce(c, a.txHash), conflict);
  f.store.reserveDeployNonce(c, b.txHash);
  assert.equal(f.store.rejectDeployNonce(other, 3, c.txHash), false);
  assert.equal(f.store.rejectDeployNonce(sender, 3, c.txHash), true);
  f.reopen();
  f.store.importDeployNonce(c);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(c)), 3);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(a)), 3);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), null);
  assert.throws(() => f.store.importDeployNonce({ ...b, sender: other }), conflict);
  f.store.rejectDeployNonce(sender, 3, b.txHash);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(a)), null);
  const changed = vaultDeployIntentHash(sender, other, guard);
  assert.throws(() => f.store.reserveDeployNonce({ ...c, intentHash: changed }, a.txHash), conflict);
  f.store.consumeDeployNoncesThrough(sender, 3);
  assert.equal(f.store.highestUnverifiedNonce(sender), null);
  assert.equal(f.store.highestUnverifiedNonce(other), 3);
});

test('部署与授权、不同金库共用原发送者的 nonce，已证实的更高 nonce 解除较低占用', t => {
  const f = fixture(t), deploy = candidate(1);
  f.store.reserveDeployNonce(deploy);
  assert.throws(() => f.store.insertApproveTx(approval, true), conflict);
  assert.throws(() => f.store.insertVaultTx(vault, true), conflict);
  f.store.insertVaultTx({ ...vault, operatorAddress: other }, true);
  f.store.insertApproveTx({ ...approval, status: 'sent' });
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(deploy)), 3);
  assert.throws(() => f.store.reserveDeployNonce(candidate(6), deploy.txHash), conflict);
  const later = { ...vault, txHash: hash(8), nonce: 8, status: 'sent' as const };
  f.store.insertVaultTx(later);
  f.store.updateVaultTx({ ...later, status: 'confirmed' }, true);
  assert.equal(f.store.highestUnverifiedNonce(sender), null);
  assert.equal(f.store.highestUnverifiedNonce(other), 3);
  assert.throws(() => f.store.reserveDeployNonce(candidate(9), deploy.txHash), conflict);
  assert.throws(() => f.store.insertApproveTx({ ...approval, txHash: hash(15), nonce: 7 }, true), conflict);
  assert.throws(() => f.store.insertVaultTx({ ...vault, txHash: hash(16), nonce: 8 }, true), conflict);
});

test('最终账户计数大于旧在途 nonce 后，重启切到滞后节点也不能重新占用该区间', async t => {
  const f = fixture(t);
  const a = candidate(1), b = candidate(2), rejected = candidate(3);
  f.store.reserveDeployNonce(a);
  f.store.reserveDeployNonce(b, a.txHash);
  f.store.reserveDeployNonce(rejected, b.txHash);
  f.store.rejectDeployNonce(sender, 3, rejected.txHash);
  f.store.importDeployNonce({ ...a, sender: other, txHash: hash(30) });
  f.store.insertApproveTx({ ...approval, nonce: 8, status: 'sent' });
  const highest = f.store.highestUnverifiedNonce(sender);
  assert.equal(highest, 8);
  await checkLegacyNonceBeforeSigning({
    batch: async () => [{ ok: true, result: '0x1' }, { ok: true, result: { number: '0x100', timestamp: '0x123', hash: hash(100) } }],
    request: async (method, params) => {
      assert.equal(method, 'eth_getTransactionCount');
      assert.deepEqual(params, [sender, { blockHash: hash(100), requireCanonical: true }]);
      return '0x9';
    },
  }, sender, highest, 9);
  const newer = { ...candidate(9), nonce: 9 };
  f.store.importDeployNonce(newer);
  f.store.consumeDeployNoncesThrough(sender, highest!);
  f.store.consumeDeployNoncesThrough(sender, 2);
  f.reopen();
  f.store.importDeployNonce({ ...candidate(11), nonce: 1 });
  const states = f.store.db.prepare('SELECT tx_hash, state FROM apyx_deploy_nonces WHERE sender = ? ORDER BY tx_hash').all(sender);
  assert.deepEqual(states.map(row => [row.tx_hash, row.state]), [
    [a.txHash, 'consumed'], [b.txHash, 'consumed'], [rejected.txHash, 'rejected'], [newer.txHash, 'pending'], [hash(11), 'consumed'],
  ]);
  assert.equal(f.store.highestUnverifiedNonce(sender), 9);
  f.store.rejectDeployNonce(sender, 9, newer.txHash);
  assert.equal(f.store.highestUnverifiedNonce(sender), null);
  for (const nonce of [3, 8]) {
    assert.throws(() => f.store.reserveDeployNonce({ ...candidate(21), nonce }), conflict);
    assert.throws(() => f.store.insertApproveTx({ ...approval, txHash: hash(22), nonce }, true), conflict);
    assert.throws(() => f.store.insertVaultTx({ ...vault, txHash: hash(23), nonce }, true), conflict);
  }
  f.store.reserveDeployNonce({ ...candidate(24), nonce: 9 });
  assert.equal(f.store.highestUnverifiedNonce(other), 3);
  f.store.insertApproveTx({ ...approval, txHash: hash(31), owner: other, nonce: 8 }, true);
});

test('暂存已删的 v0.196.0 命令按原时间恢复，户主、CREATE 地址、意图和引用逐笔核对', t => {
  const f = fixture(t);
  const snapshot = (row: ApyxDeployNonceRecord) => ({ operatorAddress: row.sender, expectedOwner: owner, guardConfig: guard,
    deploy: { hash: row.txHash, nonce: row.nonce, expectedVaultAddress: computeCreateAddress(row.sender, row.nonce), at: row.at } });
  function save(id: string, referenceId: string, setup: unknown, acceptedAt: number, operation = 'vault-deploy', kind = 'apyx-vault-deploy') {
    f.store.saveCommand({ requestId: id, subject: 'test', operation, state: 'accepted', rejectionCode: null, referenceKind: kind,
      referenceId, payloadHash: hash(91), responseJson: JSON.stringify({ wallet: { vaultSetup: setup }, unrelated: 'private-fixture-marker' }), acceptedAt });
  }
  const a = candidate(1, 100), b = candidate(2, 200);
  save('later', b.txHash, snapshot(b), 200);
  save('earlier', a.txHash, snapshot(a), 100);
  const bad = { ...candidate(3), sender: other, nonce: 20 };
  save('hash-mismatch', hash(4), snapshot(bad), 300);
  save('owner-mismatch', bad.txHash, { ...snapshot(bad), operatorAddress: sender }, 301);
  save('other-operation', bad.txHash, snapshot(bad), 302, 'vault-cancel');
  save('other-kind', bad.txHash, snapshot(bad), 303, 'apyx-vault-tx');
  save('no-snapshot', hash(5), null, 304);
  const incomplete = { ...candidate(6), sender: other, nonce: 4 };
  const noGuard = { ...snapshot(incomplete), guardConfig: { allowSellOrders: false } };
  save('unknown-intent', incomplete.txHash, noGuard, 305);
  f.reopen();
  assert.equal(f.store.highestUnverifiedNonce(sender), 3);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(a)), 3);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), null);
  assert.equal(f.store.highestUnverifiedNonce(other, replace(incomplete)), 4);
  assert.equal(f.store.getCommandAnySubject('no-snapshot')?.referenceId, hash(5));
  const older = candidate(7, 10);
  f.store.importDeployNonce(older);
  f.store.importDeployNonce(b);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), null);
  f.store.rejectDeployNonce(sender, 3, b.txHash);
  f.reopen();
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(a)), null);
  const rows = f.store.db.prepare('SELECT * FROM apyx_deploy_nonces').all();
  assert.equal(rows.length, 4);
  assert.ok(!JSON.stringify(rows).includes('private-fixture-marker'));
});
