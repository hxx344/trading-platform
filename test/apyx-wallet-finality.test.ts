import assert from 'node:assert/strict';
import test from 'node:test';
import { checkApproveReceipt, type ApyxReceiptSearches } from '../src/apyx/wallet.ts';
import { toQuantity } from '../src/mev/codec.ts';
import { RpcError, type RpcClient } from '../src/mev/rpc.ts';

const sender = '0x' + '11'.repeat(20);
const original = '0x' + '22'.repeat(32);
const other = '0x' + '33'.repeat(32);
const blockHash = (height: number) => '0x' + height.toString(16).padStart(64, '0');
const header = (height: number) => ({ number: toQuantity(height), hash: blockHash(height), timestamp: toQuantity(1700000000 + height * 12) });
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

test('哈希索引不可用时分批找到较早的同 nonce 最终交易，原哈希从区块回执核实', async () => {
  const final = 26_000_000, mined = 12_345_678;
  let included = other, finalStatus: '0x1' | '0x0' = '0x1';
  let duplicate = false, missingIndex = false, wrongSender = false, mismatchBlock = false;
  let fullBlocks = 0, accountQueries = 0, now = 1000;
  const rpc = isolatedRpc((method, params) => {
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') throw Error(method);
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
    for (let i = 0; i < 8; i++) {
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
  for (let i = 0; i < 8; i++) {
    const recovered = await tick();
    if (recovered.state === 'reverted') return;
    assert.equal(recovered.state, 'pending');
  }
  assert.fail('节点历史回执恢复后须自动结清原记录');
});
