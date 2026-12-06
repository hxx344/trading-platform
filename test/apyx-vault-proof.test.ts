import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCreateAddress, Interface } from 'ethers';
import { VAULT_ABI, VAULT_CREATION_CODE } from '../src/apyx/vault-artifact.ts';
import type { VaultGuardConfig } from '../src/apyx/vault-deploy.ts';
import { verifyVaultCreation } from '../src/apyx/vault-proof.ts';
import type { RpcClient } from '../src/mev/rpc.ts';
import type { CurrentFinalityCursor } from '../src/chain-finality.ts';
import { inspectVaultOnchain } from '../scripts/deploy-apyx-vault.ts';

const owner = '0x' + 'a1'.repeat(20);
const operator = '0x' + 'b2'.repeat(20);
const payer = '0x' + 'c3'.repeat(20);
const nonce = 130;
const vaultAddress = getCreateAddress({ from: payer, nonce }).toLowerCase();
const hash = '0x' + 'd4'.repeat(32);
const blockHash = '0x' + 'e5'.repeat(32);
const otherHash = '0x' + 'f6'.repeat(32);
const guardConfig: VaultGuardConfig = {
  minOracleCr: 76_000_000n, maxOracleCr: 101_000_000n, maxOracleStaleSec: 420_000,
  ownerMaxBuyPrice: 88_000_000n, minBuyDiscountBps: 1_200, maxOrderDuration: 360,
  allowSellOrders: true, ownerMinSellPrice: 98_000_000n, minSellCrRatioBps: 9_600,
};
const expected = { owner, operator, guardConfig };
const abi = new Interface(VAULT_ABI);
const deployInput = (initialOwner: string, initialOperator: string, config: VaultGuardConfig) =>
  VAULT_CREATION_CODE + abi.encodeDeploy([initialOwner, initialOperator, config]).slice(2);
const input = deployInput(owner, operator, guardConfig);
const location = { blockHash, blockNumber: '0x64', transactionIndex: '0x1' };
const transaction = { ...location, from: payer, to: null, value: '0x0', chainId: '0x1', nonce: '0x82', input, hash };
const receipt = { ...location, from: payer, to: null, status: '0x1', contractAddress: vaultAddress, transactionHash: hash };
const canonical = { number: location.blockNumber, hash: blockHash, timestamp: '0x600', transactions: [otherHash, hash] };
const finalized = { number: '0x65', hash: otherHash, parentHash: blockHash, timestamp: '0x60c' };

type ProofResponses = { chainId?: unknown; tx?: unknown; receipt?: unknown; canonical?: unknown; finalized?: unknown };

function proofRpc(overrides: ProofResponses = {}, requestedHash = hash): RpcClient {
  const data = { chainId: '0x1', tx: transaction, receipt, canonical, finalized, ...overrides };
  function respond(method: string, params: readonly unknown[]): unknown {
    switch (method) {
      case 'eth_chainId': return data.chainId;
      case 'eth_getTransactionByHash':
        assert.deepEqual(params, [requestedHash]);
        return data.tx;
      case 'eth_getTransactionReceipt':
        assert.deepEqual(params, [requestedHash]);
        return data.receipt;
      case 'eth_getBlockByNumber':
        assert.equal(params[1], false);
        if (params[0] === 'finalized') return data.finalized;
        assert.equal(params[0], location.blockNumber);
        return data.canonical;
      default: throw new Error(`意外 RPC 方法 ${method}`);
    }
  }
  return {
    async request(method, params) { return respond(method, params); },
    async batch(calls) { return calls.map(call => ({ ok: true, result: respond(call.method, call.params) })); },
  };
}

test('金库创建证明还原九项初始护栏，浏览器付费地址可与冷热角色均不同', async () => {
  const proof = { ...expected, hash, blockHash, blockNumber: 100 };
  assert.deepEqual(await verifyVaultCreation(proofRpc(), { hash, vaultAddress }), proof);
  const upperBody = (hex: string) => '0x' + hex.slice(2).toUpperCase();
  const rpc = proofRpc({
    tx: { ...transaction, type: '0x0', chainId: null, input: upperBody(input), hash: upperBody(hash), from: upperBody(payer) },
    finalized: canonical,
  });
  assert.deepEqual(await verifyVaultCreation(rpc, {
    hash: upperBody(hash), vaultAddress: upperBody(vaultAddress), expected, sender: payer, nonce,
  }), proof);
});

test('金库创建证明同时绑定期望角色和全部九项护栏', async () => {
  await assert.rejects(verifyVaultCreation(proofRpc(), {
    hash, vaultAddress,
    // @ts-expect-error 运行时来源也必须提供全部护栏，不能隐式采用默认值。
    expected: { owner, operator },
  }), { code: 'invalid_vault_creation' });
  for (const roles of [{ owner: payer }, { operator: payer }]) {
    await assert.rejects(verifyVaultCreation(proofRpc(), { hash, vaultAddress, expected: { ...expected, ...roles } }), /所选配置/);
  }
  for (const [key, val] of Object.entries(guardConfig)) {
    const changed = typeof val === 'boolean' ? !val : typeof val === 'bigint' ? val + 1n : val + 1;
    const other = { ...expected, guardConfig: { ...guardConfig, [key]: changed } };
    await assert.rejects(verifyVaultCreation(proofRpc(), { hash, vaultAddress, expected: other }), /所选配置/, key);
  }
  await assert.rejects(verifyVaultCreation(proofRpc(), { hash, vaultAddress, sender: operator }), /部署者或 nonce/);
  await assert.rejects(verifyVaultCreation(proofRpc(), { hash, vaultAddress, nonce: nonce + 1 }), /部署者或 nonce/);
});

test('历史绑定同样校验精确创建字节码、完整 ABI 和构造护栏', async () => {
  const wordAt = (index: number, word: bigint): string => {
    const start = VAULT_CREATION_CODE.length + index * 64;
    return input.slice(0, start) + word.toString(16).padStart(64, '0') + input.slice(start + 64);
  };
  for (const data of [
    input.slice(0, -2),
    input + '00',
    '0x00' + input.slice(4),
    wordAt(0, 1n << 160n),
    wordAt(8, 2n),
    wordAt(6, 65_536n),
    wordAt(4, 3n),
    deployInput(owner, owner, guardConfig),
    deployInput(vaultAddress, operator, guardConfig),
    deployInput(owner, vaultAddress, guardConfig),
  ]) {
    await assert.rejects(verifyVaultCreation(proofRpc({ tx: { ...transaction, input: data } }), { hash, vaultAddress }), {
      code: 'vault_creation_mismatch',
    });
  }
});

test('金库创建证明拒绝失败回执、非 CREATE 交易和指向其他账户的证据', async () => {
  const invalid: ProofResponses[] = [
    { tx: { ...transaction, to: vaultAddress }, receipt: { ...receipt, to: vaultAddress, contractAddress: null } },
    { tx: { ...transaction, value: '0x1' } },
  ];
  for (const data of invalid) {
    await assert.rejects(verifyVaultCreation(proofRpc(data), { hash, vaultAddress }), { code: 'vault_creation_mismatch' });
  }
  const reverted = { ...receipt, status: '0x0', contractAddress: null };
  const differentGuard = deployInput(owner, operator, { ...guardConfig, maxOrderDuration: 361 });
  await assert.rejects(verifyVaultCreation(proofRpc({ receipt: reverted, tx: { ...transaction, input: differentGuard } }), {
    hash, vaultAddress, sender: payer, nonce, expected,
  }), { code: 'vault_creation_mismatch' });
  await assert.rejects(verifyVaultCreation(proofRpc({ receipt: reverted }), { hash, vaultAddress }), { code: 'vault_creation_reverted' });
  await assert.rejects(verifyVaultCreation(proofRpc({ receipt: { ...reverted, contractAddress: vaultAddress } }), { hash, vaultAddress }), { code: 'vault_creation_reverted' });
  await assert.rejects(verifyVaultCreation(proofRpc({ receipt: reverted, finalized: { ...finalized, number: '0x63' } }), { hash, vaultAddress }), { code: 'vault_creation_pending' });
  await assert.rejects(verifyVaultCreation(proofRpc({ receipt: reverted }), { hash, vaultAddress, sender: owner }), { code: 'vault_creation_mismatch' });
  await assert.rejects(verifyVaultCreation(proofRpc(), { hash, vaultAddress: owner }), { code: 'vault_creation_mismatch' });
  await assert.rejects(verifyVaultCreation(proofRpc(), { hash: '0x', vaultAddress }), { code: 'invalid_vault_creation' });
});

test('金库创建证明要求最终确认、规范区块和相同的块内交易序号', async () => {
  const unconfirmed: ProofResponses[] = [
    { tx: null }, { receipt: null }, { tx: { ...transaction, blockHash: null } },
    { receipt: { ...receipt, status: '0x0' }, finalized: { ...finalized, number: '0x63' } },
    { tx: { ...transaction, input: '0x' }, canonical: { ...canonical, hash: otherHash } },
  ];
  for (const data of unconfirmed) {
    await assert.rejects(verifyVaultCreation(proofRpc(data), { hash, vaultAddress }), { code: 'vault_creation_pending' });
  }
  const incomplete: ProofResponses[] = [
    { chainId: '0x5' }, { tx: { ...transaction, chainId: '0x5' } },
    { tx: { ...transaction, hash: otherHash } }, { receipt: { ...receipt, transactionHash: otherHash } },
    { tx: { ...transaction, to: vaultAddress } }, { receipt: { ...receipt, to: undefined } },
    { tx: { ...transaction, from: owner } }, { receipt: { ...receipt, from: owner } },
    { tx: { ...transaction, nonce: '0x83' } }, { receipt: { ...receipt, contractAddress: owner } },
    { receipt: { ...receipt, status: undefined } }, { tx: { ...transaction, value: '0x00' } },
    { tx: { ...transaction, input: undefined } }, { tx: { ...transaction, input: input.slice(0, -2) + 'xx' } },
    { tx: { ...transaction, blockHash: otherHash } }, { tx: { ...transaction, blockNumber: '0x65' } },
    { receipt: { ...receipt, transactionIndex: '0x0' } }, { finalized: { ...finalized, number: '0x64' } },
    { canonical: { ...canonical, number: '0x65' } },
    { canonical: { ...canonical, transactions: [hash, otherHash] } }, { canonical: { ...canonical, transactions: undefined } },
    { finalized: null }, { canonical: null }, { finalized: { number: '0x65' } }, { receipt: { ...receipt, blockNumber: '0x20000000000000' } },
  ];
  for (const data of incomplete) {
    await assert.rejects(verifyVaultCreation(proofRpc(data), { hash, vaultAddress }), { status: 502, code: 'rpc_incomplete' });
  }
});

test('同一发送者同 nonce 的两个 CREATE 块只接受 finalized 父链上的交易，成功与回滚遵守相同标准', async () => {
  const canonicalTx = '0x' + '91'.repeat(32);
  const orphanHash = '0x' + '72'.repeat(32);
  for (const status of ['0x1', '0x0']) {
    const orphan = proofRpc({
      tx: { ...transaction, blockHash: orphanHash },
      receipt: { ...receipt, blockHash: orphanHash, status, contractAddress: status === '0x0' ? null : vaultAddress },
      canonical: { ...canonical, hash: orphanHash },
    });
    await assert.rejects(verifyVaultCreation(orphan, { hash, vaultAddress }), { code: 'rpc_incomplete' });
  }
  const main = proofRpc({
    tx: { ...transaction, hash: canonicalTx },
    receipt: { ...receipt, transactionHash: canonicalTx },
    canonical: { ...canonical, transactions: [otherHash, canonicalTx] },
  }, canonicalTx);
  const proof = await verifyVaultCreation(main, { hash: canonicalTx, vaultAddress });
  assert.equal(proof.hash, canonicalTx);
  assert.equal(proof.blockHash, blockHash);
});

test('深历史创建证明通过已钉住的 EIP-2935 读取，缺历史状态时跨 RPC 票据分批续查，CLI 一次核完', async () => {
  const target = 24_000_000;
  const tag = (n: number) => '0x' + n.toString(16);
  const hashAt = (n: number) => '0x' + n.toString(16).padStart(64, '0');
  const heightsRead: number[][] = [];
  const jumps: number[] = [];
  const historyAddress = '0x0000f90827f1c53a10cb7a02335b175320002935';
  const timestamp = tag(Math.floor(Date.now() / 1_000));
  let distance = 38;
  let historyAvailable = false;
  let inconsistentBody = false;
  const rpc = (): RpcClient => {
    const reply = (method: string, params: readonly unknown[], batched: boolean): unknown => {
      if (method === 'eth_chainId') return '0x1';
      const included = { blockNumber: tag(target), blockHash: inconsistentBody ? otherHash : hashAt(target) };
      if (method === 'eth_getTransactionByHash') return { ...transaction, ...included };
      if (method === 'eth_getTransactionReceipt') return { ...receipt, ...included };
      if (method === 'eth_getBlockByNumber') {
        const n = ['finalized', 'latest'].includes(String(params[0])) ? target + distance : Number(BigInt(String(params[0])));
        return { number: tag(n), hash: n === target && !batched ? included.blockHash : hashAt(n), parentHash: hashAt(n - 1),
          timestamp, transactions: n === target ? [otherHash, hash] : [] };
      }
      if (method === 'eth_call' && (params[0] as { to: string }).to === historyAddress) {
        const data = (params[0] as { data: string }).data;
        const n = Number(BigInt(data));
        const anchor = Number(BigInt((params[1] as { blockHash: string }).blockHash));
        assert.equal(data, hashAt(n));
        assert.deepEqual(params[1], { blockHash: hashAt(anchor), requireCanonical: true });
        assert.ok(anchor > n && anchor - n <= 8191);
        jumps.push(n);
        return historyAvailable ? hashAt(n) : '0x';
      }
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_call') return hashAt(0);
      if (method === 'eth_getBalance') return '0x0';
      throw new Error('意外 RPC 方法 ' + method);
    };
    return {
      async request(method, params) { return reply(method, params, false); },
      async batch(calls) {
        if (calls.every(c => c.method === 'eth_getBlockByNumber')) heightsRead.push(calls.map(c => Number(BigInt(String(c.params[0])))));
        return calls.map(c => ({ ok: true, result: reply(c.method, c.params, true) }));
      },
    };
  };
  const cursor: CurrentFinalityCursor = {};
  for (const remaining of [22, 6]) {
    await assert.rejects(verifyVaultCreation(rpc(), { hash, vaultAddress }, { cursor }), { code: 'vault_creation_pending' });
    assert.equal(cursor.work?.ancestry?.height, target + remaining);
  }
  assert.equal((await verifyVaultCreation(rpc(), { hash, vaultAddress }, { cursor })).blockHash, hashAt(target));
  assert.deepEqual(heightsRead.map(part => part.length), [16, 16, 6]);
  assert.equal(new Set(heightsRead.flat()).size, 38);
  assert.equal(cursor.work, undefined);

  inconsistentBody = true;
  await assert.rejects(verifyVaultCreation(rpc(), { hash, vaultAddress }, { completeHistory: true }), { code: 'rpc_incomplete' });
  inconsistentBody = false;
  historyAvailable = true;
  distance = 33_000;
  heightsRead.length = jumps.length = 0;
  const report = await inspectVaultOnchain(rpc(), vaultAddress, '历史节点', { creationTxHash: hash });
  assert.equal(report.creationProof?.blockHash, hashAt(target));
  assert.deepEqual(jumps, [target + 25_000, target + 17_000, target + 9000, target + 1000, target]);
  assert.deepEqual(heightsRead, []);
});

test('跨轮切换最终分支时丢弃旧创建证明；正常推进的最终头可在有限批次内续到最新锚', async () => {
  const at = 100;
  const oldHead = at + 30;
  const tag = (n: number) => '0x' + n.toString(16);
  const blockId = (branch: 'a' | 'b', n: number) => '0x' + branch + n.toString(16).padStart(63, '0');
  const replacementHash = '0x' + '92'.repeat(32);
  const batches: number[][] = [];
  let head = oldHead;
  let view: 'a' | 'b' | 'mixed' = 'b';
  const candidate = () => view === 'a' ? replacementHash : hash;

  const rpc = (): RpcClient => {
    const reply = (method: string, params: readonly unknown[]): unknown => {
      if (method === 'eth_chainId') return '0x1';
      const included = { blockHash: blockId(view === 'a' ? 'a' : 'b', at), blockNumber: tag(at) };
      if (method === 'eth_getTransactionByHash') return { ...transaction, ...included, hash: candidate() };
      if (method === 'eth_getTransactionReceipt') return { ...receipt, ...included, transactionHash: candidate() };
      if (method === 'eth_call') return '0x';
      if (method !== 'eth_getBlockByNumber') throw new Error('意外 RPC 方法 ' + method);
      const n = params[0] === 'finalized' ? head : Number(BigInt(String(params[0])));
      // 混合节点在旧高度仍回显 B；新 finalized 的 parentHash 链已经在 A。
      const branch = view === 'b' || (view === 'mixed' && n <= oldHead) ? 'b' : 'a';
      return { number: tag(n), hash: blockId(branch, n), parentHash: blockId(branch, n - 1),
        timestamp: tag(n * 12), transactions: n === at ? [otherHash, candidate()] : [] };
    };
    return {
      async request(method, params) { return reply(method, params); },
      async batch(calls) {
        if (calls.every(c => c.method === 'eth_getBlockByNumber')) batches.push(calls.map(c => Number(BigInt(String(c.params[0])))));
        return calls.map(c => ({ ok: true, result: reply(c.method, c.params) }));
      },
    };
  };
  const cursor: CurrentFinalityCursor = {};
  const verify = () => verifyVaultCreation(rpc(), { hash: candidate(), vaultAddress }, { cursor });
  await assert.rejects(verify(), { code: 'vault_creation_pending' });
  assert.equal(cursor.work?.ancestry?.height, oldHead - 16);
  head = oldHead + 2;
  view = 'mixed';
  await assert.rejects(verify(), { code: 'rpc_incomplete' });
  assert.deepEqual(cursor, {});
  assert.deepEqual(batches.at(-1), [oldHead + 1, oldHead]);

  view = 'a';
  batches.length = 0;
  const next = head;
  await assert.rejects(verify(), { code: 'vault_creation_pending' });
  head = next + 40;
  await assert.rejects(verify(), { code: 'vault_creation_pending' });
  assert.equal(cursor.work?.block?.hash, blockId('a', at));
  assert.equal(cursor.work?.renewal?.ancestry?.height, head - 16);
  head += 5;
  await assert.rejects(verify(), { code: 'vault_creation_pending' });
  assert.equal(cursor.work?.renewal?.ancestry?.height, next + 8);
  head += 3;
  const verified = await verify();
  assert.equal(verified.blockHash, blockId('a', at));
  assert.equal(verified.hash, replacementHash);
  assert.equal(cursor.work, undefined);
  assert.deepEqual(batches.map(batch => batch.length), [16, 16, 16, 16, 8, 8]);
});
