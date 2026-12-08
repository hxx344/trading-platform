import assert from 'node:assert/strict';
import test from 'node:test';
import { AbiCoder } from 'ethers';
import { FinalityProofPending, type FinalityBlockHeader } from '../src/chain-finality.ts';
import type { Hex } from '../src/mev/codec.ts';
import type { RpcClient } from '../src/mev/rpc.ts';
import { APYX_CONTRACTS, KYBER_DSLO_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  KYBER_FEE_COLLECTED_TOPIC,
  KYBER_ORDER_CANCELED_TOPIC,
  KYBER_ORDER_FILLED_TOPIC,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  type RawRpcLogLike,
} from '../src/apyx/kyber-eip712.ts';
import {
  readKyberNonceAtBlock,
  readKyberRemainingRawAtBlock,
  readFinalizedKyberOrderCancel,
  verifyKyberBlockFinalized,
  verifyKyberOrderFinality,
} from '../src/apyx/kyber-finality.ts';

const abiCoder = AbiCoder.defaultAbiCoder();
const HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
const ORDER_HASH = ('0x' + 'ab'.repeat(32)) as Hex;
const TAKER_ADDR = '0x9999999999999999999999999999999999999999';
const MAKER_ADDR = '0x5555555555555555555555555555555555555555';

function blockHashFor(num: number, salt = 0): Hex {
  const body = (BigInt(salt) * 1_000_000_000n + BigInt(num)).toString(16).padStart(64, '0');
  return `0x${body}` as Hex;
}

function makeOrderFilledLog(opts: {
  orderHash: Hex;
  remainingMakerAmount: bigint;
  makingAmount: bigint;
  takingAmount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}): RawRpcLogLike {
  return {
    address: KYBER_DSLO_CONTRACTS.protocol,
    topics: [
      KYBER_ORDER_FILLED_TOPIC,
      `0x000000000000000000000000${TAKER_ADDR.slice(2)}`,
      opts.orderHash,
    ],
    data: abiCoder.encode(
      ['uint256', 'uint256', 'uint256'],
      [opts.remainingMakerAmount, opts.makingAmount, opts.takingAmount],
    ),
    transactionHash: opts.txHash,
    logIndex: `0x${opts.logIndex.toString(16)}`,
    blockNumber: `0x${opts.blockNumber.toString(16)}`,
    blockHash: opts.blockHash,
  };
}

function makeFeeLog(opts: {
  amount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}): RawRpcLogLike {
  return {
    address: KYBER_DSLO_CONTRACTS.protocol,
    topics: [
      KYBER_FEE_COLLECTED_TOPIC,
      `0x000000000000000000000000${KYBER_DSLO_CONTRACTS.feeRecipient.slice(2)}`,
      `0x000000000000000000000000${APYX_CONTRACTS.usdc.slice(2)}`,
    ],
    data: abiCoder.encode(['uint256'], [opts.amount]),
    transactionHash: opts.txHash,
    logIndex: `0x${opts.logIndex.toString(16)}`,
    blockNumber: `0x${opts.blockNumber.toString(16)}`,
    blockHash: opts.blockHash,
  };
}

function makeMockFinalityRpc(opts: {
  canonicalBlockHashes: Map<number, Hex>;
  logsByBlockHash: Map<string, RawRpcLogLike[]>;
  remainingRawAtFinalized: bigint;
  nonceAtFinalized?: bigint;
}): RpcClient {
  return {
    async request(method: string, params?: unknown[]) {
      if (method === 'eth_call') {
        const call = (params?.[0] ?? {}) as { to?: string; data?: string };
        const to = String(call.to ?? '').toLowerCase();
        const data = String(call.data ?? '').toLowerCase();
        if (to === HISTORY_STORAGE) {
          const requestedBlock = Number(BigInt(data));
          const hash = opts.canonicalBlockHashes.get(requestedBlock);
          if (!hash) throw new Error(`missing EIP-2935 hash for block ${requestedBlock}`);
          return hash;
        }
        if (to === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
          if (data === encodeKyberRemainingRawCall(ORDER_HASH)) {
            return abiCoder.encode(['uint256'], [opts.remainingRawAtFinalized]);
          }
          if (data === encodeKyberNonceCall(MAKER_ADDR)) {
            return abiCoder.encode(['uint256'], [opts.nonceAtFinalized ?? 9n]);
          }
        }
        throw new Error(`unexpected eth_call to=${to} data=${data}`);
      }
      if (method === 'eth_getBlockByNumber') {
        const num = Number(BigInt(String(params?.[0] ?? '0x0')));
        const h = opts.canonicalBlockHashes.get(num);
        if (!h) return null;
        return {
          number: `0x${num.toString(16)}`,
          hash: h,
          parentHash: opts.canonicalBlockHashes.get(num - 1) ?? blockHashFor(num - 1),
          timestamp: `0x${(1_800_000_000 + num * 12).toString(16)}`,
        };
      }
      if (method === 'eth_getBlockByHash') {
        const hash = String(params?.[0] ?? '').toLowerCase();
        for (const [num, h] of opts.canonicalBlockHashes.entries()) {
          if (h.toLowerCase() === hash) {
            return {
              number: `0x${num.toString(16)}`,
              hash: h,
              parentHash: opts.canonicalBlockHashes.get(num - 1) ?? blockHashFor(num - 1),
              timestamp: `0x${(1_800_000_000 + num * 12).toString(16)}`,
            };
          }
        }
        return null;
      }
      if (method === 'eth_getLogs') {
        const filter = (params?.[0] ?? {}) as { blockHash?: string; topics?: Array<string | null> };
        const blockHash = String(filter.blockHash ?? '').toLowerCase();
        const topic0 = filter.topics?.[0]?.toLowerCase() ?? null;
        assert.notEqual(topic0, KYBER_FEE_COLLECTED_TOPIC, '单笔订单费用应能由其规范成交流水计算');
        const list = opts.logsByBlockHash.get(blockHash) ?? [];
        return list.filter(l => !topic0 || l.topics?.[0]?.toLowerCase() === topic0);
      }
      throw new Error(`unexpected rpc method ${method}`);
    },
    async batch() {
      throw new Error('batch not used');
    },
  } as unknown as RpcClient;
}

test('verifyKyberBlockFinalized 使用 EIP-2935 历史根验证规范块，未到达 finalized 时抛 FinalityProofPending', async () => {
  const canonical = new Map<number, Hex>([
    [100, blockHashFor(100)],
    [101, blockHashFor(101)],
    [110, blockHashFor(110)],
  ]);
  const finalHeader: FinalityBlockHeader = {
    number: 110,
    hash: blockHashFor(110),
    parentHash: blockHashFor(109),
    timestamp: 1_800_000_000 + 110 * 12,
  };
  const rpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map(),
    remainingRawAtFinalized: 1n,
    nonceAtFinalized: 12n,
  });

  const progress = {};
  const h100 = await verifyKyberBlockFinalized(rpc, 100, finalHeader, progress);
  assert.equal(h100, blockHashFor(100));
  // 命中缓存
  const h100Again = await verifyKyberBlockFinalized(rpc, 100, finalHeader, progress);
  assert.equal(h100Again, blockHashFor(100));
  // 尚未到达 finalized
  await assert.rejects(verifyKyberBlockFinalized(rpc, 111, finalHeader, progress), FinalityProofPending);

  assert.equal(await readKyberRemainingRawAtBlock(rpc, ORDER_HASH, finalHeader.hash), 1n);
  assert.equal(await readKyberNonceAtBlock(rpc, MAKER_ADDR, finalHeader.hash), 12n);
});

test('verifyKyberOrderFinality：完全成交逐笔计费，同交易其他订单费用单列；部分成交守恒通过；链上硬撤单 remainingRaw=1 通过', async () => {
  const h100 = blockHashFor(100);
  const h105 = blockHashFor(105);
  const h110 = blockHashFor(110);
  const canonical = new Map<number, Hex>([[100, h100], [105, h105], [110, h110]]);
  const finalHeader: FinalityBlockHeader = {
    number: 110,
    hash: h110,
    parentHash: blockHashFor(109),
    timestamp: 1_800_000_000 + 110 * 12,
  };
  const tx1 = ('0x' + '11'.repeat(32)) as Hex;
  const tx2 = ('0x' + '22'.repeat(32)) as Hex;

  // 1) 两笔部分成交凑齐 1000 USDC，remainingRawAtFinalized = 1
  const fullRpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map([
      [h100, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 600_000_000n,
          makingAmount: 400_000_000n,
          takingAmount: 440_000_000_000_000_000_000n,
          txHash: tx1,
          logIndex: 2,
          blockNumber: 100,
          blockHash: h100,
        }),
        makeFeeLog({ amount: 400_000n, txHash: tx1, logIndex: 3, blockNumber: 100, blockHash: h100 }),
        makeFeeLog({ amount: 75_000n, txHash: tx1, logIndex: 4, blockNumber: 100, blockHash: h100 }), // 同笔交易另一订单
      ]],
      [h105, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 0n,
          makingAmount: 600_000_000n,
          takingAmount: 660_000_000_000_000_000_000n,
          txHash: tx2,
          logIndex: 1,
          blockNumber: 105,
          blockHash: h105,
        }),
        makeFeeLog({ amount: 600_000n, txHash: tx2, logIndex: 2, blockNumber: 105, blockHash: h105 }),
      ]],
    ]),
    remainingRawAtFinalized: 1n,
  });
  const fullRes = await verifyKyberOrderFinality(fullRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100, 105],
    finalHeader,
  });
  assert.equal(fullRes.conservationOk, true);
  assert.equal(fullRes.terminalOnchain, true);
  assert.equal(fullRes.totalMakingRaw, 1_000_000_000n);
  assert.equal(fullRes.totalTakingRaw, 1_100_000_000_000_000_000_000n);
  assert.equal(fullRes.totalFeeRaw, 1_000_000n);

  // 2) 部分成交（400 USDC），remainingRawAtFinalized = 600_000_001 -> 守恒通过
  const partialRpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map([
      [h100, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 600_000_000n,
          makingAmount: 400_000_000n,
          takingAmount: 440_000_000_000_000_000_000n,
          txHash: tx1,
          logIndex: 2,
          blockNumber: 100,
          blockHash: h100,
        }),
      ]],
    ]),
    remainingRawAtFinalized: 600_000_001n,
  });
  const partialRes = await verifyKyberOrderFinality(partialRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100],
    finalHeader,
  });
  assert.equal(partialRes.conservationOk, true);
  assert.equal(partialRes.remainingMakerAtFinalized, 600_000_000n);
  assert.equal(partialRes.totalFeeRaw, 400_000n);

  // 3) 部分成交后取得了最终撤单事件，撤前余量与已核实的成交相符
  const canceledRpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map([
      [h100, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 600_000_000n,
          makingAmount: 400_000_000n,
          takingAmount: 440_000_000_000_000_000_000n,
          txHash: tx1,
          logIndex: 2,
          blockNumber: 100,
          blockHash: h100,
        }),
      ]],
      [h105, [{
        address: KYBER_DSLO_CONTRACTS.protocol,
        topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [MAKER_ADDR])],
        data: abiCoder.encode(['bytes32', 'uint256'], [ORDER_HASH, 600_000_001n]),
        transactionHash: tx2, logIndex: 0, blockNumber: 105, blockHash: h105,
      }]],
    ]),
    remainingRawAtFinalized: 1n,
  });
  const canceledRes = await verifyKyberOrderFinality(canceledRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100],
    finalHeader,
    cancelEvidence: { owner: MAKER_ADDR, candidateHeight: '105' },
  });
  assert.equal(canceledRes.conservationOk, true);

  const inconsistent = await readFinalizedKyberOrderCancel(canceledRpc, {
    orderHash: ORDER_HASH, owner: MAKER_ADDR, makingAmountRaw: '1000000000', filledMakingRaw: '200000000',
  }, finalHeader, '105');
  assert.equal(inconsistent.status, 'mismatch');
  if (inconsistent.status === 'mismatch') {
    assert.equal(inconsistent.blockHash, h105);
    assert.match(inconsistent.reason, /600000001.*800000001/);
  }
  const missed = await verifyKyberOrderFinality(canceledRpc, { orderHash: ORDER_HASH, makingAmountRaw: 1_000_000_000n,
    feeUnits: 100, candidateBlockNumbers: [], finalHeader, cancelEvidence: { owner: MAKER_ADDR, candidateHeight: '105' } });
  assert.equal(missed.awaitingCancelEvidence, false);
  assert.equal(missed.cancelMismatch?.blockNumber, 105);

  // 4) 同场景缺少链上撤单证据时，保留待核状态
  const missingFillRes = await verifyKyberOrderFinality(canceledRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100],
    finalHeader,
  });
  assert.equal(missingFillRes.conservationOk, false);
  assert.equal(missingFillRes.awaitingCancelEvidence, true);
  assert.equal(missingFillRes.cancelMismatch, null);
  assert.match(missingFillRes.conservationError ?? '', /疑似漏扫/);

  // 5) remainingRaw=0（从未成交）却出现成交日志 -> fail-closed
  const zeroRemRpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map([
      [h100, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 600_000_000n,
          makingAmount: 400_000_000n,
          takingAmount: 440_000_000_000_000_000_000n,
          txHash: tx1,
          logIndex: 2,
          blockNumber: 100,
          blockHash: h100,
        }),
      ]],
    ]),
    remainingRawAtFinalized: 0n,
  });
  const zeroRemRes = await verifyKyberOrderFinality(zeroRemRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100],
    finalHeader,
  });
  assert.equal(zeroRemRes.conservationOk, false);
  assert.match(zeroRemRes.conservationError ?? '', /remainingRaw=0/);

  // 6) remainingRaw 与 makingAmount - sum(fills) 不一致 -> fail-closed
  const mismatchRpc = makeMockFinalityRpc({
    canonicalBlockHashes: canonical,
    logsByBlockHash: new Map([
      [h100, [
        makeOrderFilledLog({
          orderHash: ORDER_HASH,
          remainingMakerAmount: 600_000_000n,
          makingAmount: 400_000_000n,
          takingAmount: 440_000_000_000_000_000_000n,
          txHash: tx1,
          logIndex: 2,
          blockNumber: 100,
          blockHash: h100,
        }),
      ]],
    ]),
    remainingRawAtFinalized: 500_000_001n, // 差 100 USDC
  });
  const mismatchRes = await verifyKyberOrderFinality(mismatchRpc, {
    orderHash: ORDER_HASH,
    makingAmountRaw: 1_000_000_000n,
    feeUnits: 100,
    candidateBlockNumbers: [100],
    finalHeader,
  });
  assert.equal(mismatchRes.conservationOk, false);
  assert.match(mismatchRes.conservationError ?? '', /不一致/);
});

test('Kyber 锁块日志读取异常与空集可区分，块高或哈希不符时保留原账', async () => {
  const header = { number: 42, hash: blockHashFor(42), parentHash: blockHashFor(41), timestamp: 1_800_000_000 };
  const event = makeOrderFilledLog({ orderHash: ORDER_HASH, remainingMakerAmount: 0n, makingAmount: 1000n,
    takingAmount: 1100n, txHash: blockHashFor(9), logIndex: 1, blockNumber: 42, blockHash: header.hash });
  const params = { orderHash: ORDER_HASH, makingAmountRaw: 1000n, feeUnits: 0,
    candidateBlockNumbers: [42], finalHeader: header };
  for (const response of [null, {}, [{ ...event, blockNumber: '0x29' }], [{ ...event, blockHash: blockHashFor(41) }], [{ ...event, data: '0x' }]]) {
    const rpc = { request: async () => response } as unknown as RpcClient;
    await assert.rejects(verifyKyberOrderFinality(rpc, params), /日志/);
  }
  const rpc = makeMockFinalityRpc({ canonicalBlockHashes: new Map([[42, header.hash]]),
    logsByBlockHash: new Map(), remainingRawAtFinalized: 0n });
  const empty = await verifyKyberOrderFinality(rpc, params);
  assert.equal(empty.blockHashes.get(42), header.hash);
  assert.deepEqual(empty.canonicalFills, []);
});
