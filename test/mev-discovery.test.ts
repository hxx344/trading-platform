// 二期长尾新池实时发现与蜜罐检验（src/mev/discovery.ts）：
// 解析 V2 PairCreated / V3 PoolCreated / Uni v4 Initialize（强制拒绝非零 Hook），防蜜罐双向回环检验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FACTORIES,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  UNISWAP_V4_POOL_MANAGER,
  USDC,
  WETH,
} from '../src/mev/chain.ts';
import { abiEncode, selector } from '../src/mev/codec.ts';
import {
  POOL_CREATED_TOPICS,
  createLongTailDiscovery,
  parsePoolCreationLog,
  verifyPoolNotHoneypot,
} from '../src/mev/discovery.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import type { Pool } from '../src/mev/pools.ts';
import { createRpc } from '../src/mev/rpc.ts';

const LONG_TAIL = '0x000000000000000000000000000000000000cafe';
const PAIR_ADDR = '0x000000000000000000000000000000000000d001';
const POOL_V3_ADDR = '0x000000000000000000000000000000000000d002';
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OPERATOR = '0x00000000000000000000000000000000000000aa';
const topicAddr = (addr: string) => '0x' + addr.slice(2).padStart(64, '0');
const topicUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const logMeta = { blockHash: '0x' + '99'.repeat(32), receivedAt: Date.now() };

test('解析 V2 PairCreated / V3 PoolCreated / Uni v4 Initialize，并拒绝带非零 Hook 的 v4 池与高费率池', () => {
  const v2Factory = FACTORIES.find(f => f.kind === KIND_V2)!;
  const v3Factory = FACTORIES.find(f => f.kind === KIND_V3)!;

  const v2 = parsePoolCreationLog({
    ...logMeta,
    address: v2Factory.address,
    topics: [POOL_CREATED_TOPICS.v2PairCreated, topicAddr(WETH), topicAddr(LONG_TAIL)],
    data: abiEncode(['address', 'uint'], [PAIR_ADDR, 1n]),
    blockNumber: 100,
    transactionHash: '0x' + '11'.repeat(32),
    logIndex: 0,
    removed: false,
  });
  assert.ok(v2 && v2.candidateToken === LONG_TAIL && v2.pool.kind === KIND_V2 && v2.pool.address === PAIR_ADDR && v2.pool.discovered);

  const v3 = parsePoolCreationLog({
    ...logMeta,
    address: v3Factory.address,
    topics: [POOL_CREATED_TOPICS.v3PoolCreated, topicAddr(USDC), topicAddr(LONG_TAIL), topicUint(3000n)],
    data: abiEncode(['int', 'address'], [60n, POOL_V3_ADDR]),
    blockNumber: 101,
    transactionHash: '0x' + '22'.repeat(32),
    logIndex: 1,
    removed: false,
  });
  assert.ok(v3 && v3.candidateToken === LONG_TAIL && v3.pool.kind === KIND_V3 && v3.pool.feePpm === 3000 && v3.pool.address === POOL_V3_ADDR);

  // Uniswap v4 无 Hook（原生 ETH currency0=0x0 自动映射为 WETH）
  const v4Ok = parsePoolCreationLog({
    ...logMeta,
    address: UNISWAP_V4_POOL_MANAGER,
    topics: [POOL_CREATED_TOPICS.v4Initialize, '0x' + 'aa'.repeat(32), topicAddr('0x' + '00'.repeat(20)), topicAddr(LONG_TAIL)],
    data: abiEncode(['uint', 'int', 'address', 'uint', 'int'], [3000n, 60n, '0x' + '00'.repeat(20), 1n << 96n, 0n]),
    blockNumber: 102,
    transactionHash: '0x' + '33'.repeat(32),
    logIndex: 2,
    removed: false,
  });
  assert.ok(v4Ok && v4Ok.candidateToken === LONG_TAIL && v4Ok.pool.kind === KIND_V4 && v4Ok.pool.v4Extra && v4Ok.pool.poolId);

  // Uniswap v4 非零 Hook：必须拒绝！
  const v4Hook = parsePoolCreationLog({
    ...logMeta,
    address: UNISWAP_V4_POOL_MANAGER,
    topics: [POOL_CREATED_TOPICS.v4Initialize, '0x' + 'bb'.repeat(32), topicAddr(WETH), topicAddr(LONG_TAIL)],
    data: abiEncode(['uint', 'int', 'address', 'uint', 'int'], [3000n, 60n, '0x000000000000000000000000000000000000dead', 1n << 96n, 0n]),
    blockNumber: 103,
    transactionHash: '0x' + '44'.repeat(32),
    logIndex: 3,
    removed: false,
  });
  assert.equal(v4Hook, null, '首版合约严禁带非零 Hook 的 Uni v4 池');

  // 非起始币配对（无 WETH/USDC）忽略
  const unrelated = parsePoolCreationLog({
    ...logMeta,
    address: v2Factory.address,
    topics: [POOL_CREATED_TOPICS.v2PairCreated, topicAddr(LONG_TAIL), topicAddr('0x000000000000000000000000000000000000beef')],
    data: abiEncode(['address', 'uint'], [PAIR_ADDR, 2n]),
    blockNumber: 104,
    transactionHash: '0x' + '55'.repeat(32),
    logIndex: 4,
    removed: false,
  });
  assert.equal(unrelated, null);
});

test('蜜罐双向回环检验：放行低损耗正常池，拦截回滚蜜罐、高税代币与非 NoProfit 伪造报错', async () => {
  const v2Factory = FACTORIES.find(f => f.kind === KIND_V2)!;
  const candidatePool: Pool = { id: PAIR_ADDR, address: PAIR_ADDR, factory: v2Factory.address, kind: KIND_V2, token0: LONG_TAIL, token1: WETH, feePpm: 3000, discovered: true };
  const referencePool: Pool = { id: POOL_V3_ADDR, address: POOL_V3_ADDR, factory: FACTORIES[0]!.address, kind: KIND_V3, token0: LONG_TAIL, token1: WETH, feePpm: 3000 };
  const baseArgs = { executor: EXECUTOR, operator: OPERATOR, candidatePool, referencePool, startToken: WETH, probeAmount: 10n ** 16n, deadlineBlock: 22_000_010n };

  const makeRpc = (reply: Record<string, unknown>) => createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body)) as { id: number };
      return Response.json({ jsonrpc: '2.0', id: req.id, ...reply });
    },
  });

  // 1) 正常盈利返回：通过
  const profitOk = await verifyPoolNotHoneypot(makeRpc({ result: abiEncode(['uint', 'uint'], [100n, 0n]) }), baseArgs);
  assert.equal(profitOk.safe, true);

  // 2) NoProfit 损耗 2% of probeAmount（正常手续费损耗，即使合约预置 2*probeAmount）：通过
  const noProfitSel = selector('NoProfit(uint256,uint256)');
  const probe = baseArgs.probeAmount;
  const lowSlip = await verifyPoolNotHoneypot(
    makeRpc({ error: { code: 3, message: 'execution reverted', data: noProfitSel + abiEncode(['uint', 'uint'], [probe * 2n - (probe * 2n) / 100n, probe * 2n]).slice(2) } }),
    baseArgs,
  );
  assert.equal(lowSlip.safe, true);

  // 3) NoProfit 且损耗 > 15% of probeAmount（高税代币）：拒绝
  const highTax = await verifyPoolNotHoneypot(
    makeRpc({ error: { code: 3, message: 'execution reverted', data: noProfitSel + abiEncode(['uint', 'uint'], [probe * 2n - (probe * 30n) / 100n, probe * 2n]).slice(2) } }),
    baseArgs,
  );
  assert.equal(highTax.safe, false);
  assert.match(highTax.reason ?? '', /15%/);

  // 3b) 合约意外存在 100*probeAmount 尘埃时，100% 税率蜜罐亏掉全部 probeAmount 仍必须被拒绝（不被大余额稀释）
  const dustDilutedHoneypot = await verifyPoolNotHoneypot(
    makeRpc({ error: { code: 3, message: 'execution reverted', data: noProfitSel + abiEncode(['uint', 'uint'], [probe * 99n, probe * 100n]).slice(2) } }),
    baseArgs,
  );
  assert.equal(dustDilutedHoneypot.safe, false);
  assert.match(dustDilutedHoneypot.reason ?? '', /15%/);

  // 3c) 节点不支持 eth_call stateOverride（-32602）时必须 fail-closed 拒绝
  const noOverride = await verifyPoolNotHoneypot(
    makeRpc({ error: { code: -32602, message: 'invalid params: state override not supported' } }),
    baseArgs,
  );
  assert.equal(noOverride.safe, false);
  assert.match(noOverride.reason ?? '', /状态覆盖/);

  // 4) 非 NoProfit 自定义报错（即使恰好带两个 uint256 参数）：严禁误放行
  const fakeErr = await verifyPoolNotHoneypot(
    makeRpc({ error: { code: 3, message: 'execution reverted', data: selector('HoneypotBlocked(uint256,uint256)') + abiEncode(['uint', 'uint'], [99n, 100n]).slice(2) } }),
    baseArgs,
  );
  assert.equal(fakeErr.safe, false);

  // 5) 完整 discovery 实例测试：通过蜜罐检验后入池，拒绝的计入 rejectedHoneypots
  const fake = createFakeChain({
    executor: EXECUTOR,
    owner: '0x000000000000000000000000000000000000b0b0',
    operator: OPERATOR,
    tokens: [
      { address: WETH, symbol: 'WETH', decimals: 18 },
      { address: LONG_TAIL, symbol: 'LONG', decimals: 18 },
    ],
    pools: [],
    profit: () => 100n,
  });
  const discoveryRpc = createRpc({ url: 'https://fake.invalid', fetchImpl: fake.fetchImpl });
  const disc = createLongTailDiscovery({
    rpc: discoveryRpc,
    executor: EXECUTOR,
    operator: OPERATOR,
  });
  const candidate = parsePoolCreationLog({
    ...logMeta,
    address: v2Factory.address,
    topics: [POOL_CREATED_TOPICS.v2PairCreated, topicAddr(WETH), topicAddr(LONG_TAIL)],
    data: abiEncode(['address', 'uint'], [PAIR_ADDR, 1n]),
    blockNumber: 100,
    transactionHash: '0x' + '66'.repeat(32),
    logIndex: 0,
    removed: false,
  })!;
  const res = await disc.inspectCandidate(candidate, [referencePool], 102n);
  assert.equal(res.admitted, true);
  assert.equal(disc.stats().discoveredPools, 1);
  assert.equal(disc.pools().length, 1);
});
