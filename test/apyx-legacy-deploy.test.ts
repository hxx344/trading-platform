import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Transaction, Wallet, getCreateAddress, keccak256, toBeHex, toQuantity, type TransactionRequest } from 'ethers';
import { readLegacyDeployIdentity } from '../src/apyx/legacy-deploy.ts';
import { DEFAULT_VAULT_GUARD_CONFIG, encodeVaultDeploymentData } from '../src/apyx/vault-deploy.ts';
import { serializeVaultGuardConfig, signVaultDeployment, vaultDeployIntentHash } from '../src/apyx/wallet.ts';

const operator = new Wallet('0x' + '11'.repeat(32));
const other = new Wallet('0x' + '22'.repeat(32));
const owner = '0x' + '33'.repeat(20);
const guard = {
  ...DEFAULT_VAULT_GUARD_CONFIG, minBuyDiscountBps: 825, allowSellOrders: true, ownerMinSellPrice: 96_000_000n, minSellCrRatioBps: 9800,
};

function deployTx(signer = operator) {
  return {
    type: 2, chainId: 1n, nonce: 1, maxPriorityFeePerGas: 1_000_000_000n, maxFeePerGas: 10_000_000_000n,
    gasLimit: 4_000_000n, to: null, value: 0n, data: encodeVaultDeploymentData(owner, signer.address, guard), accessList: [],
  };
}

function rpcResult(raw: string) {
  const tx = Transaction.from(raw);
  const sig = tx.signature!;
  return {
    hash: tx.hash!, from: tx.from!, to: tx.to, type: toQuantity(tx.type!), chainId: toQuantity(tx.chainId),
    nonce: toQuantity(tx.nonce), gas: toQuantity(tx.gasLimit), maxPriorityFeePerGas: toQuantity(tx.maxPriorityFeePerGas!),
    maxFeePerGas: toQuantity(tx.maxFeePerGas!), value: toQuantity(tx.value), accessList: tx.accessList, input: tx.data,
    r: sig.r, s: sig.s, v: toQuantity(sig.yParity), yParity: toQuantity(sig.yParity),
    blockNumber: null, blockHash: null, transactionIndex: null,
  };
}

test('本地白名单签出的原部署在待打包、已打包和两种签名字段表示下恢复同一身份', () => {
  const tx = deployTx();
  const signed = signVaultDeployment({
    operatorAddress: operator.address, expectedOwner: owner, expectedVaultAddress: getCreateAddress({ from: operator.address, nonce: tx.nonce }),
    guardConfig: guard, nonce: tx.nonce, gasLimit: tx.gasLimit.toString(), maxFeePerGas: tx.maxFeePerGas.toString(),
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(), worstFeeWei: (tx.gasLimit * tx.maxFeePerGas).toString(),
    balanceWei: '1000000000000000000', tx: { ...tx, nonce: BigInt(tx.nonce) },
  }, operator.privateKey, owner, guard);
  const rpc = rpcResult(signed.raw);
  const intentHash = keccak256(tx.data);
  assert.equal(rpc.hash, signed.hash);
  assert.equal(intentHash, vaultDeployIntentHash(operator.address, owner, serializeVaultGuardConfig(guard)));
  const identity = { sender: operator.address.toLowerCase(), nonce: tx.nonce, intentHash };
  assert.deepEqual(readLegacyDeployIdentity(rpc, signed.hash), identity);
  assert.ok(rpc.r.startsWith('0x0')); // 此固定交易的 r 在 QUANTITY 表示下确实比 DATA 短。
  const { yParity, v, ...withoutParity } = rpc;
  assert.deepEqual(readLegacyDeployIdentity({ ...withoutParity, v, r: toQuantity(rpc.r) }, signed.hash), identity);
  assert.deepEqual(readLegacyDeployIdentity({
    ...withoutParity, yParity, blockNumber: '0x12', blockHash: '0x' + '55'.repeat(32), transactionIndex: '0x0', gasPrice: '0x3b9aca00',
  }, signed.hash), identity);
});

test('另一 Operator 在相同 nonce 的独立签名只按该笔原哈希恢复', async () => {
  const original = rpcResult(await operator.signTransaction(deployTx()));
  const second = rpcResult(await other.signTransaction(deployTx(other)));
  const recovered = readLegacyDeployIdentity(second, second.hash);
  assert.deepEqual(recovered, { sender: other.address.toLowerCase(), nonce: 1, intentHash: keccak256(second.input) });
  assert.notEqual(recovered.intentHash, keccak256(original.input));
  assert.equal(readLegacyDeployIdentity(second, original.hash), null);
  assert.equal(readLegacyDeployIdentity({ ...second, hash: original.hash }, original.hash), null);
  assert.equal(readLegacyDeployIdentity({ ...original, from: other.address }, original.hash), null);
});

test('仍声称同一原哈希时，每个可变签名字段与有效构造意图都须重建出原字节', async () => {
  const rpc = rpcResult(await operator.signTransaction(deployTx()));
  const flipped = rpc.v === '0x0' ? '0x1' : '0x0';
  const overrides = [
    { nonce: '0x2' }, { gas: toQuantity(BigInt(rpc.gas) + 1n) },
    { maxFeePerGas: toQuantity(BigInt(rpc.maxFeePerGas) + 1n) }, { maxPriorityFeePerGas: toQuantity(BigInt(rpc.maxPriorityFeePerGas) + 1n) },
    { r: toQuantity(BigInt(rpc.r) + 1n) }, { s: toQuantity(BigInt(rpc.s) + 1n) },
    { v: flipped, yParity: flipped }, { v: flipped }, { yParity: flipped },
    { input: encodeVaultDeploymentData(owner, operator.address, { ...guard, minBuyDiscountBps: 826 }) },
  ];
  for (const fields of overrides) {
    assert.equal(readLegacyDeployIdentity({ ...rpc, ...fields }, rpc.hash), null, Object.keys(fields).join('/'));
  }
});

test('其他链、普通调用、有金额或 accessList 的部署及不符合旧白名单的构造与费用均拒绝', async () => {
  const tx = deployTx();
  const boolOffset = tx.data.length - 3 * 64;
  const nonCanonicalBool = tx.data.slice(0, boolOffset) + toBeHex(2, 32).slice(2) + tx.data.slice(boolOffset + 64);
  const alternatives: TransactionRequest[] = [
    { chainId: 8453 }, { to: owner }, { value: 1n }, { accessList: [{ address: owner, storageKeys: [] }] },
    { data: '0x60006000f3' }, { data: tx.data.slice(0, -2) }, { data: tx.data + '00' }, { data: nonCanonicalBool },
    { data: encodeVaultDeploymentData(owner, other.address, guard) }, { gasLimit: 5_500_001n }, { maxFeePerGas: 62_500_000_001n },
  ];
  for (const fields of alternatives) {
    const rpc = rpcResult(await operator.signTransaction({ ...tx, ...fields }));
    assert.equal(readLegacyDeployIdentity(rpc, rpc.hash), null, Object.keys(fields).join('/'));
  }
});

test('不完整、格式错误、超界或未知类型的普通 RPC 回应返回 null', async () => {
  const rpc = rpcResult(await operator.signTransaction(deployTx()));
  for (const value of [null, undefined, false, [], {}, { result: rpc }, { error: { code: -32000 } }]) {
    assert.equal(readLegacyDeployIdentity(value, rpc.hash), null);
  }
  for (const key of ['hash', 'from', 'to', 'type', 'chainId', 'nonce', 'gas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'value', 'accessList', 'input', 'r', 's']) {
    const incomplete: Record<string, unknown> = { ...rpc };
    delete incomplete[key];
    assert.equal(readLegacyDeployIdentity(incomplete, rpc.hash), null, key);
  }
  const malformed = [
    { hash: '0x00' }, { from: '0x00' }, { type: '0x3' }, { nonce: 1 }, { nonce: '0x01' }, { nonce: '0x20000000000000' },
    { v: undefined, yParity: undefined }, { v: '0x1b', yParity: '0x1b' }, { gas: '0x0' }, { maxFeePerGas: '0x0' },
    { maxPriorityFeePerGas: toQuantity(BigInt(rpc.maxFeePerGas) + 1n) }, { r: '0x' + 'ab'.repeat(33) },
    { r: '0x00xx' }, { r: '0x0' }, { s: '0x' + 'ff'.repeat(32) }, { gas: '0x' + 'f'.repeat(1000) },
  ];
  for (const fields of malformed) {
    assert.equal(readLegacyDeployIdentity({ ...rpc, ...fields }, rpc.hash), null, Object.keys(fields).join('/'));
  }
  assert.equal(readLegacyDeployIdentity(rpc, '0x1234'), null);
});
