import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Transaction, keccak256 } from 'ethers';
import { ApyxExecStore, type ApyxDeployNonceRecord } from '../src/apyx/exec-store.ts';
import type { ApyxApproveTxRecord, ApyxCommandRecord, ApyxVaultTxRecord } from '../src/apyx/exec-types.ts';
import { readLegacyDeployIdentity } from '../src/apyx/legacy-deploy.ts';
import { rebuildLegacyVaultDeploymentData } from '../src/apyx/legacy-vault-deploy.ts';
import { DEFAULT_VAULT_GUARD_CONFIG, encodeVaultDeploymentData } from '../src/apyx/vault-deploy.ts';
import { checkLegacyNonceBeforeSigning, computeCreateAddress, matchesStoredVaultDeployment, serializeVaultGuardConfig, storedVaultDeploymentIntentHash,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS, vaultDeployIntentHash } from '../src/apyx/wallet.ts';
import { addressOf, signTransaction, toQuantity } from '../src/mev/codec.ts';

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
const snapshot = (row: ApyxDeployNonceRecord) => ({ operatorAddress: row.sender, expectedOwner: owner, guardConfig: guard,
  deploy: { hash: row.txHash, nonce: row.nonce, expectedVaultAddress: computeCreateAddress(row.sender, row.nonce), at: row.at } });
const emptyWallet = { configured: false, vaultSetup: null, error: null, operatorAddress: null };
function receipt(n: number, overrides: Partial<ApyxCommandRecord> = {}): ApyxCommandRecord {
  const requestId = overrides.requestId ?? 'old-deploy-' + n;
  const payloadHash = createHash('sha256').update('vault-deploy:' + JSON.stringify({ requestId, confirmOperator: sender })).digest('hex');
  return { requestId, subject: 'same-controller', operation: 'vault-deploy', state: 'accepted', rejectionCode: null,
    referenceKind: 'apyx-vault-deploy', referenceId: hash(n), payloadHash, responseJson: JSON.stringify({ wallet: emptyWallet }), acceptedAt: n, ...overrides };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-deploy-nonce-'));
  let store = ApyxExecStore.openInDir(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, get store() { return store; }, reopen() { store.close(); store = ApyxExecStore.openInDir(dir); } };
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

test('暂存已删的 v0.196.0 命令按原时间恢复占号，同 nonce 各个候选的意图都经原签名核实后才允许加价', t => {
  const f = fixture(t);
  function save(id: string, referenceId: string, setup: unknown, acceptedAt: number, operation = 'vault-deploy', kind = 'apyx-vault-deploy') {
    f.store.saveCommand({ requestId: id, subject: 'test', operation, state: 'accepted', rejectionCode: null, referenceKind: kind,
      referenceId, payloadHash: hash(91), responseJson: JSON.stringify({ wallet: { ...emptyWallet, vaultSetup: setup }, unrelated: 'private-fixture-marker' }), acceptedAt });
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
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), 3);
  assert.equal(f.store.hasDeployNonce(a), false);
  assert.equal(f.store.hasDeployNonce(b), false);
  assert.equal(f.store.highestUnverifiedNonce(other, replace(incomplete)), 4);
  assert.equal(f.store.hasDeployNonce(incomplete), false);
  assert.equal(f.store.getCommandAnySubject('no-snapshot')?.referenceId, hash(5));
  const older = candidate(7, 10);
  f.store.importDeployNonce(older);
  f.store.importDeployNonce(b);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), 3);
  f.store.importDeployNonce(a);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(b)), null);
  f.store.rejectDeployNonce(sender, 3, b.txHash);
  f.reopen();
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(a)), null);
  const rows = f.store.db.prepare('SELECT * FROM apyx_deploy_nonces').all();
  assert.equal(rows.length, 4);
  assert.ok(!JSON.stringify(rows).includes('private-fixture-marker'));
});

test('旧产物和快照按真实签名恢复占号，换 Owner、护栏或产物时不能按原意图加价', t => {
  const testKey = '0x' + '55'.repeat(32);
  const operator = addressOf(testKey).toLowerCase(), nonce = 3, at = 100;
  const tx = { chainId: 1n, nonce: BigInt(nonce), gasLimit: 4_200_000n, maxFeePerGas: 5_000_000_000n,
    maxPriorityFeePerGas: 1_500_000_000n, to: null, value: 0n, data: rebuildLegacyVaultDeploymentData(owner, operator, DEFAULT_VAULT_GUARD_CONFIG) };
  const original = signTransaction(tx, testKey);
  const pending = { hash: original.hash, nonce, at, expectedVaultAddress: computeCreateAddress(operator, nonce),
    gasLimit: tx.gasLimit.toString(), maxFeePerGas: tx.maxFeePerGas.toString(), maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString() };
  const record = { sender: operator, nonce, at, txHash: original.hash, intentHash: keccak256(tx.data) };
  const currentIntentHash = vaultDeployIntentHash(operator, owner, guard);
  assert.notEqual(record.intentHash, currentIntentHash);
  const bumped = signTransaction({ ...tx, maxFeePerGas: 7_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n }, testKey);
  const next = { ...record, at: at + VAULT_DEPLOY_REDEPLOY_AFTER_MS + 1, txHash: bumped.hash };
  for (const changed of [
    { expectedOwner: other, guardConfig: DEFAULT_VAULT_GUARD_CONFIG },
    { expectedOwner: owner, guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true } },
  ]) {
    const f = fixture(t);
    const changedGuard = serializeVaultGuardConfig(changed.guardConfig);
    const wrong = { ...record, intentHash: vaultDeployIntentHash(operator, changed.expectedOwner, changedGuard) };
    const oldSetup = { stage: 'deploying', operatorAddress: operator, expectedOwner: changed.expectedOwner, guardConfig: changedGuard, deploy: pending };
    f.store.saveCommand(receipt(33, { referenceId: original.hash, responseJson: JSON.stringify({ wallet: { ...emptyWallet, vaultSetup: oldSetup } }) }));
    f.reopen();
    const stored = f.store.db.prepare('SELECT sender, nonce, intent_hash, observed_at FROM apyx_deploy_nonces WHERE tx_hash = ?').get(original.hash);
    assert.deepEqual({ ...stored }, { sender: operator, nonce, intent_hash: null, observed_at: at });
    assert.equal(f.store.highestUnverifiedNonce(operator, replace(wrong)), nonce);
    assert.equal(f.store.highestUnverifiedNonce(operator, replace(record)), nonce);
    assert.throws(() => f.store.reserveDeployNonce({ ...next, intentHash: wrong.intentHash }, original.hash), conflict);
    f.store.db.exec("CREATE TRIGGER already_located BEFORE INSERT ON apyx_deploy_nonces BEGIN SELECT RAISE(ABORT, 'repeat migration'); END");
    f.reopen();
    f.store.db.exec('DROP TRIGGER already_located');
    assert.equal(storedVaultDeploymentIntentHash(pending, testKey, changed.expectedOwner, changed.guardConfig), null);
    assert.equal(storedVaultDeploymentIntentHash(pending, testKey, owner, DEFAULT_VAULT_GUARD_CONFIG), record.intentHash);
    assert.equal(matchesStoredVaultDeployment(pending, testKey, owner, DEFAULT_VAULT_GUARD_CONFIG), false);
    f.store.importDeployNonce(record);
    f.reopen();
    assert.equal(f.store.hasDeployNonce(record), true);
    assert.equal(f.store.hasDeployNonce(wrong), false);
    assert.equal(f.store.highestUnverifiedNonce(operator, replace(record)), null);
    assert.equal(f.store.highestUnverifiedNonce(operator, { ...replace(record), intentHash: currentIntentHash }), nonce);
    assert.throws(() => f.store.reserveDeployNonce({ ...next, intentHash: wrong.intentHash }, original.hash), conflict);
    assert.throws(() => f.store.reserveDeployNonce({ ...next, intentHash: currentIntentHash }, original.hash), conflict);
    f.store.reserveDeployNonce(next, original.hash);
    assert.equal(f.store.hasDeployNonce(next), true);
    assert.equal(f.store.highestUnverifiedNonce(operator, replace(record)), nonce);
  }
});

test('三次旧 CREATE 须逐笔核实，首笔按公开费用复算，第二笔从完整 RPC 签名恢复后才可沿末笔加价', t => {
  const f = fixture(t), testKey = '0x' + '77'.repeat(32), operator = addressOf(testKey).toLowerCase(), nonce = 3;
  const expectedVaultAddress = computeCreateAddress(operator, nonce);
  const data = encodeVaultDeploymentData(owner, operator, DEFAULT_VAULT_GUARD_CONFIG);
  const intentHash = vaultDeployIntentHash(operator, owner, guard);
  const deployment = (n: number) => {
    const at = 10 + n * (VAULT_DEPLOY_REDEPLOY_AFTER_MS + 1);
    const fee = BigInt(n + 4) * 1_000_000_000n;
    const tx = { data, chainId: 1n, to: null, nonce: BigInt(nonce), value: 0n, gasLimit: 4_200_000n, maxFeePerGas: fee, maxPriorityFeePerGas: fee / 2n };
    const signed = signTransaction(tx, testKey);
    const staged = { hash: signed.hash, nonce, expectedVaultAddress, gasLimit: String(tx.gasLimit),
      maxFeePerGas: String(fee), maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas), at };
    return { signed, staged, record: { sender: operator, nonce, txHash: signed.hash, intentHash, at } };
  };
  const first = deployment(0), second = deployment(1), last = deployment(2), next = deployment(3);
  let id = 100;
  function save(txHash: string, deploy: unknown, fields: Partial<ApyxCommandRecord> = {}, operatorAddress = operator) {
    const setup = { operatorAddress, expectedOwner: other, guardConfig: { ...guard, allowSellOrders: true }, deploy };
    f.store.saveCommand(receipt(id++, { referenceId: txHash, responseJson: JSON.stringify({ wallet: { ...emptyWallet, vaultSetup: setup } }), ...fields }));
  }
  save(first.record.txHash, { ...first.staged, gasLimit: 4_200_000 });
  save(first.record.txHash, { ...first.staged, requestId: 'unexpected-extra-field' });
  for (const partial of [
    { maxFeePerGas: '9'.repeat(79) }, { maxFeePerGas: '1.5' }, { gasLimit: '5500001' },
    { gasLimit: '0' }, { maxFeePerGas: '0' }, { maxFeePerGas: '250000000000000000' },
    { maxPriorityFeePerGas: '-1' }, { maxPriorityFeePerGas: '99999999999' }, { maxPriorityFeePerGas: null },
    { at: -1 }, { at: '10' }, { nonce: nonce + 1 }, { expectedVaultAddress: owner }, { hash: first.record.txHash },
  ]) save(second.record.txHash, { ...second.staged, ...partial });
  save(second.record.txHash, { ...second.staged, expectedVaultAddress: computeCreateAddress(other, nonce) }, {}, other);
  save(second.record.txHash, second.staged, { operation: 'vault-cancel' });
  save(second.record.txHash, second.staged, { referenceKind: 'apyx-vault-tx' });
  save(second.record.txHash, second.staged, { state: 'rejected' });
  save(second.record.txHash, second.staged, { rejectionCode: 'precondition_failed' });
  save(last.record.txHash, last.staged);
  f.reopen();
  assert.deepEqual(f.store.unprovenDeploys(other, nonce), []);
  assert.deepEqual(f.store.unprovenDeploys(operator, nonce + 1), []);
  const earlier = f.store.unprovenDeploys(operator, nonce);
  assert.deepEqual(earlier, [
    { txHash: first.record.txHash, at: first.record.at, staged: first.staged },
    { txHash: second.record.txHash, at: second.record.at, staged: null },
    { txHash: last.record.txHash, at: last.record.at, staged: last.staged },
  ]);
  assert.ok(earlier.every(row => !f.store.hasDeployNonce({ ...first.record, txHash: row.txHash })));
  assert.equal(storedVaultDeploymentIntentHash(last.staged, testKey, owner, DEFAULT_VAULT_GUARD_CONFIG), intentHash);
  assert.ok(matchesStoredVaultDeployment(last.staged, testKey, owner, DEFAULT_VAULT_GUARD_CONFIG));
  f.store.importDeployNonce(last.record);
  assert.throws(() => f.store.reserveDeployNonce(next.record, last.record.txHash), conflict);
  assert.equal(storedVaultDeploymentIntentHash(earlier[0]!.staged!, testKey, other, DEFAULT_VAULT_GUARD_CONFIG), null);
  assert.equal(storedVaultDeploymentIntentHash(earlier[0]!.staged!, testKey, owner, DEFAULT_VAULT_GUARD_CONFIG), intentHash);
  f.store.importDeployNonce(first.record);
  f.store.db.prepare('DELETE FROM apyx_commands WHERE reference_id = ?').run(second.record.txHash);
  f.reopen();
  assert.deepEqual(f.store.unprovenDeploys(operator, nonce), [earlier[1]]);
  assert.throws(() => f.store.reserveDeployNonce(next.record, last.record.txHash), conflict);
  const tx = Transaction.from(second.signed.raw), sig = tx.signature!;
  const reply = { hash: tx.hash, input: tx.data, nonce: toQuantity(BigInt(tx.nonce)), from: tx.from, to: null, chainId: '0x1',
    type: '0x2', value: '0x0', gas: toQuantity(tx.gasLimit), maxFeePerGas: toQuantity(tx.maxFeePerGas!),
    maxPriorityFeePerGas: toQuantity(tx.maxPriorityFeePerGas!), accessList: [], yParity: toQuantity(BigInt(sig.yParity)), r: sig.r, s: sig.s };
  assert.equal(readLegacyDeployIdentity({ ...reply, maxFeePerGas: '0x1' }, second.record.txHash), null);
  const recovered = readLegacyDeployIdentity(reply, second.record.txHash);
  assert.ok(recovered);
  f.store.importDeployNonce({ ...recovered, txHash: second.record.txHash, at: second.record.at });
  assert.deepEqual(f.store.unprovenDeploys(operator, nonce), []);
  f.store.reserveDeployNonce(next.record, last.record.txHash);
  assert.equal(f.store.hasDeployNonce(next.record), true);
});

test('旧库只收已受理且引用非零交易哈希的部署，残缺投影保留待核，重复回执不覆盖已知交易', t => {
  const f = fixture(t);
  const setupResponse = (setup: unknown) => JSON.stringify({ wallet: { ...emptyWallet, vaultSetup: setup } });
  const inconsistent = snapshot(candidate(11));
  for (const rec of [
    receipt(16, { responseJson: JSON.stringify({ recovered: true, referenceId: hash(16), wallet: { ...emptyWallet, vaultSetup: snapshot(candidate(16)) } }) }),
    receipt(15, { responseJson: JSON.stringify({ recovered: true, referenceId: hash(15) }) }),
    receipt(14, { responseJson: '{' }), receipt(13, { payloadHash: 'invalid-private-marker' }),
    receipt(12), receipt(11, { responseJson: setupResponse({ ...inconsistent, deploy: { ...inconsistent.deploy, expectedVaultAddress: owner } }) }),
    receipt(10, { responseJson: setupResponse(inconsistent) }),
    receipt(20, { state: 'rejected' }), receipt(21, { rejectionCode: 'precondition_failed' }),
    receipt(22, { operation: 'vault-cancel' }), receipt(23, { referenceKind: 'apyx-vault-tx' }),
    receipt(24, { referenceId: sender }), receipt(25, { referenceId: hash(0) }),
    receipt(26, { referenceId: '0x' + 'z'.repeat(64) }),
  ]) f.store.saveCommand(rec);
  const known = candidate(30);
  f.store.saveCommand(receipt(30, { responseJson: setupResponse(snapshot(known)) }));
  f.store.saveCommand(receipt(31, { referenceId: known.txHash, responseJson: setupResponse(snapshot({ ...known, sender: other })) }));
  f.store.saveCommand(receipt(32, { referenceId: known.txHash }));
  for (let n = 71; n <= 76; n++) {
    f.store.saveCommand(receipt(n, { responseJson: setupResponse(snapshot({ ...candidate(n), sender: other, nonce: 7 })) }));
  }
  // v0.196.0 已保存命令，尚未建立待定位队列。
  f.store.db.exec('DROP TABLE apyx_unlocated_deploys');
  f.reopen();
  const first = f.store.unlocatedDeploys(sender, 99);
  assert.deepEqual(first.map(r => r.txHash), [10, 11, 12, 13].map(hash));
  assert.deepEqual(first[0], { txHash: hash(10), requestId: '', payloadHash: '', at: 10, sender: null });
  assert.deepEqual(first[2], { txHash: hash(12), requestId: receipt(12).requestId, payloadHash: receipt(12).payloadHash, at: 12, sender: null });
  assert.deepEqual(first[3], { txHash: hash(13), requestId: '', payloadHash: '', at: 13, sender: null });
  assert.deepEqual(f.store.unlocatedDeploys(other), first);
  assert.deepEqual(f.store.unlocatedDeploys(sender, 0), []);
  assert.deepEqual(f.store.unprovenDeploys(other, 7).map(r => r.txHash), [71, 72, 73, 74].map(hash));
  f.store.rejectDeployNonce(other, 7, hash(71));
  assert.deepEqual(f.store.unprovenDeploys(other, 7).map(r => r.txHash), [72, 73, 74, 75].map(hash));
  f.store.consumeDeployNoncesThrough(other, 7);
  assert.deepEqual(f.store.unprovenDeploys(other, 7), []);
  assert.equal(f.store.hasDeployNonce(known), false);
  assert.equal(f.store.highestUnverifiedNonce(sender, replace(known)), known.nonce);
  assert.throws(() => f.store.importDeployNonce({ ...known, sender: other }), conflict);
  f.store.importDeployNonce(known);
  assert.equal(f.store.hasDeployNonce(known), true);
  assert.equal(f.store.hasDeployNonce({ ...known, sender: other }), false);
  assert.equal(f.store.hasDeployNonce({ ...known, nonce: known.nonce + 1 }), false);
  assert.equal(f.store.hasDeployNonce({ ...known, intentHash: hash(99) }), false);
  assert.equal(f.store.hasDeployNonce(candidate(10)), false);
  const rows = f.store.db.prepare('SELECT tx_hash FROM apyx_unlocated_deploys ORDER BY accepted_at').all();
  assert.deepEqual(rows.map(r => r.tx_hash), [10, 11, 12, 13, 14, 15, 16].map(hash));
  for (const r of first) f.store.importDeployNonce(candidate(Number(BigInt(r.txHash))));
  f.reopen();
  assert.deepEqual(f.store.unlocatedDeploys(other), [14, 15, 16].map(n => ({
    txHash: hash(n), requestId: '', payloadHash: '', at: n, sender: null,
  })));
  assert.equal(f.store.hasDeployNonce(candidate(16)), false);
});

test('另一连接即时补记的未知 nonce 约束三个签名入口，按原发送者绑定、导入与出队原子且重启不复活', t => {
  const f = fixture(t), original = candidate(40), rec = receipt(40);
  const peer = ApyxExecStore.openInDir(f.dir);
  try {
    assert.deepEqual(f.store.unlocatedDeploys(other), []);
    peer.saveCommand(rec);
    peer.saveCommand({ ...rec, referenceId: hash(41) }); // 重放同一编号，不能凭失败插入创建另一条待核。
    peer.saveCommand(receipt(42, { referenceId: rec.referenceId })); // 同哈希的另一编号不能替换原元数据。
    const expected = { txHash: rec.referenceId, requestId: rec.requestId, payloadHash: rec.payloadHash, at: rec.acceptedAt, sender: null };
    assert.deepEqual(f.store.unlocatedDeploys(other), [expected]);
    assert.throws(() => f.store.insertApproveTx(approval, true), conflict);
    assert.throws(() => f.store.insertVaultTx(vault, true), conflict);
    assert.throws(() => f.store.reserveDeployNonce(candidate(45)), conflict);
    assert.equal(f.store.bindUnlocatedDeploySender(rec.referenceId, sender), true);
    assert.equal(peer.bindUnlocatedDeploySender(rec.referenceId, sender), true);
    assert.equal(peer.bindUnlocatedDeploySender(rec.referenceId, other), false);
    assert.throws(() => peer.importDeployNonce({ ...original, sender: other }), conflict);
    assert.equal(peer.hasDeployNonce({ ...original, sender: other }), false);
    const wrong = { ...original, sender: other };
    peer.saveCommand(receipt(43, { referenceId: rec.referenceId, responseJson: JSON.stringify({ wallet: { ...emptyWallet, vaultSetup: snapshot(wrong) } }) }));
    f.reopen();
    assert.deepEqual(f.store.unlocatedDeploys(sender), [{ ...expected, sender }]);
    assert.deepEqual(f.store.unlocatedDeploys(other), []);
    f.store.insertApproveTx({ ...approval, owner: other }, true);
    f.store.insertVaultTx({ ...vault, operatorAddress: other, nonce: 4 }, true);
    f.store.reserveDeployNonce({ ...candidate(44), sender: other, nonce: 5 });
    assert.throws(() => f.store.insertVaultTx(vault, true), conflict);
    // 导入的任一步 SQLite 写失败，原队列和占号记录必须一起回滚。
    f.store.db.exec("CREATE TEMP TRIGGER fail_unqueue BEFORE DELETE ON apyx_unlocated_deploys BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    assert.throws(() => f.store.importDeployNonce(original), /disk error/);
    assert.equal(peer.hasDeployNonce(original), false);
    assert.deepEqual(peer.unlocatedDeploys(sender), [{ ...expected, sender }]);
    f.store.db.exec('DROP TRIGGER fail_unqueue');
    f.store.importDeployNonce(original);
    assert.equal(peer.hasDeployNonce(original), true);
    assert.deepEqual(peer.unlocatedDeploys(sender), []);
    assert.equal(peer.bindUnlocatedDeploySender(rec.referenceId, other), false);
    peer.saveCommand(receipt(46, { referenceId: rec.referenceId }));
    f.reopen();
    assert.deepEqual(f.store.unlocatedDeploys(sender), []);
    assert.equal(f.store.highestUnverifiedNonce(sender), original.nonce);
    assert.equal(f.store.highestUnverifiedNonce(other), 5);
    const minimal = receipt(47, { responseJson: JSON.stringify({ recovered: true, referenceId: hash(47) }) });
    peer.saveCommand(minimal);
    assert.deepEqual(f.store.unlocatedDeploys(sender), [{ txHash: minimal.referenceId, requestId: '', payloadHash: '', at: 47, sender: null }]);
  } finally {
    peer.close();
  }
});

test('旧部署在暂存、已配置、错误或字段残缺的状态下补记，只按原哈希约束各账户的三个签名入口', t => {
  const f = fixture(t);
  const wallets = [
    { ...emptyWallet, vaultSetup: { stage: 'staged', operatorAddress: other, deploy: null } },
    { ...emptyWallet, configured: true },
    { ...emptyWallet, error: '旧部署文件读取失败' },
    { ...emptyWallet, operatorAddress: other },
    { ...emptyWallet, configured: 0 },
    { ...emptyWallet, configured: undefined },
    { ...emptyWallet, vaultSetup: undefined },
    { ...emptyWallet, error: undefined },
    { ...emptyWallet, operatorAddress: undefined },
  ];
  const records = wallets.map((wallet, i) => receipt(50 + i, { responseJson: JSON.stringify({ wallet }) }));
  for (const rec of records) f.store.saveCommand(rec);
  const verify = () => {
    const rows = f.store.db.prepare('SELECT tx_hash, request_id, payload_hash, sender FROM apyx_unlocated_deploys ORDER BY accepted_at').all();
    assert.deepEqual(rows.map(r => [r.tx_hash, r.request_id, r.payload_hash, r.sender]), records.map(r => [r.referenceId, '', '', null]));
    for (const rec of records) assert.equal(f.store.bindUnlocatedDeploySender(rec.referenceId, sender), false);
    for (const address of [sender, other]) {
      assert.throws(() => f.store.reserveDeployNonce({ ...candidate(70), sender: address }), conflict);
      assert.throws(() => f.store.insertApproveTx({ ...approval, owner: address }, true), conflict);
      assert.throws(() => f.store.insertVaultTx({ ...vault, operatorAddress: address }, true), conflict);
    }
  };
  verify();
  f.store.db.exec('DROP TABLE apyx_unlocated_deploys');
  f.reopen();
  verify();
});

test('前四笔原哈希长期查无，第五、第六笔在另一个连接和重启后继续轮询，签名守卫及受理时间不随轮次变化', t => {
  const f = fixture(t);
  assert.deepEqual(f.store.takeUnlocatedDeploys(other), []);
  f.store.saveCommand(receipt(80));
  assert.equal(f.store.bindUnlocatedDeploySender(hash(80), sender), true);
  for (let n = 81; n <= 86; n++) {
    f.store.saveCommand(receipt(n, { responseJson: JSON.stringify({ recovered: true, referenceId: hash(n) }) }));
  }
  const first = f.store.takeUnlocatedDeploys(other);
  assert.deepEqual(first.map(r => r.txHash), [81, 82, 83, 84].map(hash));
  assert.deepEqual(f.store.unlocatedDeploys(other), first);
  const peer = ApyxExecStore.openInDir(f.dir);
  try {
    const later = peer.takeUnlocatedDeploys(other);
    assert.deepEqual(later.map(r => [r.txHash, r.at]), [85, 86, 81, 82].map(n => [hash(n), n]));
    assert.deepEqual(f.store.unlocatedDeploys(other, 1), [first[0]]);
    assert.equal(f.store.unlocatedDeploys(sender, 1)[0]?.txHash, hash(80));
  } finally {
    peer.close();
  }
  f.reopen();
  assert.deepEqual(f.store.takeUnlocatedDeploys(other).slice(0, 2).map(r => r.txHash), [83, 84].map(hash));
  assert.deepEqual(f.store.unlocatedDeploys(other), first);
  for (const n of [85, 86]) f.store.importDeployNonce(candidate(n));
  assert.deepEqual(f.store.unlocatedDeploys(other), first);
  assert.throws(() => f.store.reserveDeployNonce({ ...candidate(90), sender: other }), conflict);
});
