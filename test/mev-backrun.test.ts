// 以太坊主网 PBS Builder 签名与多 Builder 提交（src/eth/builder-client.ts）、
// 二期 MEV-Share SSE 反跑（src/eth/mev-share.ts、src/mev/backrun.ts）、
// 本地节点 Mempool 反跑与多笔模拟回退链（src/mev/mempool.ts、src/mev/simulate.ts）及 Unix/NamedPipe IPC RPC（src/eth/node-stream.ts）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyMessage } from 'ethers';
import {
  cancelEthBundle,
  eip191PersonalSign,
  signFlashbotsBody,
  submitEthBundle,
  submitEthPrivateTx,
} from '../src/eth/builder-client.ts';
import { validBuilderUrl } from '../src/eth/endpoints.ts';
import {
  buildMevShareBackrunPayload,
  createEthMevShareStream,
  submitMevShareBackrunBundle,
} from '../src/eth/mev-share.ts';
import { createIpcRpc, type WebSocketLike } from '../src/eth/node-stream.ts';
import { assertStrictBackrunPayload, createMevShareBackrunner } from '../src/mev/backrun.ts';
import { buildMempoolBackrunBundle, createMempoolBackrunner, isInterestingPendingTx, selectMempoolCycles } from '../src/mev/mempool.ts';
import { DEFAULT_MIDDLE_TOKENS, ETH_CHAIN_ID, FACTORIES, KIND_V2, KIND_V3, KIND_V4, MAINNET_DEX_ROUTERS, UNISWAP_V4_POOL_MANAGER, USDC, WETH } from '../src/mev/chain.ts';
import { AbiReader, abiEncode, addressOf, signTransaction } from '../src/mev/codec.ts';
import { createMevEngine } from '../src/mev/engine.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import { DEFAULT_SETTINGS } from '../src/mev/risk.ts';
import { createRpc } from '../src/mev/rpc.ts';
import { COINBASE_BRIBE_GAS_OVERHEAD, estimateCosts, gridSizes, refineSizes, simulateBundleLocal } from '../src/mev/simulate.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import type { Cycle } from '../src/mev/cycles.ts';
import type { Pool } from '../src/mev/pools.ts';

const ID_KEY = '0x' + '22'.repeat(32);
const HOT_KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(HOT_KEY);
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';
const RAW_TX_A = '0x02f86b0101843b9aca008502540be4008252089411111111111111111111111111111111111111118080c001a0' + '11'.repeat(32) + 'a0' + '22'.repeat(32);
const RAW_TX_B = '0x02f86b0102843b9aca008502540be4008252089422222222222222222222222222222222222222228080c001a0' + '33'.repeat(32) + 'a0' + '44'.repeat(32);

test('Flashbots X-Flashbots-Signature：EIP-191 personal_sign 与 ethers verifyMessage 严格一致', () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendBundle', params: [] });
  const signed = signFlashbotsBody(body, ID_KEY);
  const [addr, sig] = signed.headerValue.split(':');
  assert.equal(addr?.toLowerCase(), addressOf(ID_KEY));
  assert.equal(verifyMessage(signed.bodyHash, sig!).toLowerCase(), addressOf(ID_KEY));
  const direct = eip191PersonalSign('hello-builder', ID_KEY);
  assert.equal(verifyMessage('hello-builder', direct).toLowerCase(), addressOf(ID_KEY));
});

test('多 Builder 扇出聚合（L220）：部分成功记 accepted、全明确拒收记 rejected、含超时记 unknown 且绝不回退公共池', async () => {
  let publicCalls = 0;
  const accepted = await submitEthBundle({
    builderEndpoints: ['https://b1.example.invalid', 'https://b2.example.invalid'],
    txs: [RAW_TX_A],
    txHash: '0x' + '11'.repeat(32),
    targetBlockNumber: 22_000_001,
    identityPrivateKey: ID_KEY,
    fetchImpl: async url => {
      if (String(url).includes('public')) { publicCalls++; throw new Error('must not touch public'); }
      if (String(url).includes('b1')) return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'aa'.repeat(32) } });
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'invalid bundle params' } });
    },
  });
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.results.find(r => r.disposition === 'accepted')?.bundleHash, '0x' + 'aa'.repeat(32));
  assert.equal(accepted.acceptedCount, 1);
  assert.equal(accepted.results.filter(r => r.disposition === 'rejected').length, 1);
  assert.equal(publicCalls, 0);

  const allRejected = await submitEthBundle({
    builderEndpoints: ['https://b1.example.invalid', 'https://b2.example.invalid'],
    txs: [RAW_TX_A],
    txHash: '0x' + '11'.repeat(32),
    targetBlockNumber: 22_000_001,
    identityPrivateKey: ID_KEY,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' } }),
  });
  assert.equal(allRejected.outcome, 'rejected');
  assert.equal(allRejected.allDeterministicRejected, true);

  const mixedUnknown = await submitEthBundle({
    builderEndpoints: ['https://b1.example.invalid', 'https://b2.example.invalid'],
    txs: [RAW_TX_A],
    txHash: '0x' + '11'.repeat(32),
    targetBlockNumber: 22_000_001,
    identityPrivateKey: ID_KEY,
    fetchImpl: async url => {
      if (String(url).includes('b1')) return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid params' } });
      throw new Error('network timeout');
    },
  });
  assert.equal(mixedUnknown.outcome, 'unknown', 'L220：只要有节点结果不明就不得按拒收清除在途状态');
  assert.equal(mixedUnknown.hasUnknownOutcome, true);

  const priv = await submitEthPrivateTx({
    builderEndpoints: ['https://relay.flashbots.net'],
    rawTx: RAW_TX_A,
    txHash: '0x' + 'bb'.repeat(32),
    targetBlockNumber: 22_000_003,
    identityPrivateKey: ID_KEY,
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      assert.equal(req.method, 'eth_sendPrivateTransaction');
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + 'bb'.repeat(32) });
    },
  });
  assert.equal(priv.outcome, 'accepted');

  const cancel = await cancelEthBundle({
    builderEndpoints: ['https://relay.flashbots.net'],
    replacementUuid: 'uuid-1',
    identityPrivateKey: ID_KEY,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: true }),
  });
  assert.equal(cancel.filter(r => r.accepted).length, 1);
});

test('反夹击硬不变量：MEV-Share 与 Mempool Backrun 严禁抢跑、同 tx 或 3-tx 夹击', () => {
  const targetHash = '0x' + 'ab'.repeat(32);
  const payload = assertStrictBackrunPayload({
    targetTxHash: targetHash,
    backrunRawTx: RAW_TX_A,
    targetBlockNumber: 22_000_005,
    refundPercent: 80,
  });
  assert.equal(payload.body.length, 2);
  assert.deepEqual(payload.body[0], { hash: targetHash });
  assert.deepEqual(payload.body[1], { tx: RAW_TX_A, canRevert: false });
  assert.equal(payload.validity?.refund[0]?.percent, 80);

  assert.throws(() => buildMevShareBackrunPayload({ targetTxHash: '0x1234', backrunRawTx: RAW_TX_A, targetBlockNumber: 1 }), /哈希/);
  assert.throws(() => buildMevShareBackrunPayload({ targetTxHash: targetHash, backrunRawTx: RAW_TX_A, targetBlockNumber: 1, refundPercent: 100 }), /refundPercent/);

  const pair = buildMempoolBackrunBundle(RAW_TX_A, RAW_TX_B);
  assert.equal(pair.length, 2);
  assert.equal(pair[0], RAW_TX_A);
  assert.equal(pair[1], RAW_TX_B);
  assert.throws(() => buildMempoolBackrunBundle(RAW_TX_A, RAW_TX_A), /不可相同/);
  assert.throws(() => buildMempoolBackrunBundle('0x12', RAW_TX_B), /rawTx 无效/);

  const uniRouter = [...MAINNET_DEX_ROUTERS][0]!;
  const pendingBase = { from: OWNER, value: 0n, maxFeePerGas: null, maxPriorityFeePerGas: null, nonce: 0n, gas: 200_000n, gasPrice: null, type: 2, raw: RAW_TX_A, receivedAt: Date.now() };
  assert.equal(isInterestingPendingTx({ ...pendingBase, hash: targetHash, to: uniRouter, input: '0x3593564c00' }, new Set()), true);
  assert.equal(isInterestingPendingTx({ ...pendingBase, hash: targetHash, to: OWNER, input: '0x' }, new Set()), false);
});

test('MEV-Share SSE 流动态更新监听目标 + 反跑处理发出带签名的 2-tx mev_sendBundle', async t => {
  const poolAddr = '0x00000000000000000000000000000000feed0001';
  const targetHash = '0x' + 'cd'.repeat(32);
  const sseServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const event = {
      hash: targetHash,
      logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
    };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { sseServer.close(() => resolve()); sseServer.closeAllConnections?.(); }));
  const ssePort = (sseServer.address() as { port: number }).port;

  const received: { hash: string; pools: readonly string[] }[] = [];
  const stream = createEthMevShareStream({
    sseUrl: `http://127.0.0.1:${ssePort}`,
    watchAddresses: ['0x0000000000000000000000000000000000000001'],
    onHint: hint => { received.push({ hash: hint.hash, pools: hint.matchedAddresses }); },
  });
  t.after(() => stream.stop());
  // 动态切换监听目标后再启动流，验证热更新能力
  stream.setWatchTargets([poolAddr]);
  stream.start();
  for (let i = 0; i < 100 && received.length === 0; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(received.length, 1);
  assert.equal(received[0]!.hash, targetHash);

  // 验证 backrunner 处理该 hint 并构造严格 2-tx mev_sendBundle
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-backrun-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const p1: Pool = { id: poolAddr, address: poolAddr, factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: '0x00000000000000000000000000000000feed0002', address: '0x00000000000000000000000000000000feed0002', factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [],
    profit: call => call.amountIn / 50n,
  });
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
  let capturedBody: { method?: string; params?: { body: unknown[] }[] } | null = null;
  let capturedSig = '';
  let clock = chain.state.timestamp * 1000, signs = 0;
  const backrunner = createMevShareBackrunner({
    rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => clock,
    sign: (...args) => { signs++; return signTransaction(...args); },
    getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
    getAccount: () => ({ head: chain.state.block, nonce: 0, balance: 2n * 10n ** 17n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => true,
    canSend: () => null,
    pathText: () => 'WETH -> USDC -> WETH',
    relayUrl: 'https://relay.flashbots.net',
    fetchImpl: async (_url, init) => {
      capturedSig = String((init?.headers as Record<string, string>)?.['X-Flashbots-Signature'] ?? '');
      capturedBody = JSON.parse(String(init?.body)) as { method?: string; params?: { body: unknown[] }[] };
      return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'ee'.repeat(32) } });
    },
  });
  const hint = {
    hash: targetHash,
    txs: [],
    logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
    matchedAddresses: [poolAddr],
    matchedPoolIds: [],
    hasSwapTopic: true,
    mevGasPrice: null,
    gasUsed: null,
    receivedAt: Date.now(),
  };
  chain.state.hook = method => { if (method === 'eth_estimateGas') clock += 25_000; };
  const expired = await backrunner.handleHint({ ...hint, hash: '0x' + 'dd'.repeat(32) });
  assert.equal(expired.submitted, false);
  assert.equal(signs, 0, 'MEV-Share 估费中区块过期后不签名');
  assert.equal(store.openTxs().length, 0);
  assert.equal(capturedBody, null);
  chain.state.hook = null;
  chain.advance();
  clock = chain.state.timestamp * 1000;
  const outcome = await backrunner.handleHint(hint);
  assert.equal(outcome.submitted, true);
  assert.ok(capturedSig.startsWith(`${addressOf(ID_KEY)}:0x`));
  const bodyObj = capturedBody as { method?: string; params?: { body: unknown[] }[] } | null;
  assert.equal(bodyObj?.method, 'mev_sendBundle');
  const params0 = bodyObj!.params![0]!;
  assert.equal(params0.body.length, 2);
  assert.deepEqual(params0.body[0], { hash: targetHash });
  assert.equal((params0.body[1] as { canRevert: boolean }).canRevert, false);
  // 同一 hash 去重不再重复发送
  const dup = await backrunner.handleHint({ hash: targetHash, txs: [], logs: [], matchedAddresses: [poolAddr], matchedPoolIds: [], hasSwapTopic: false, mevGasPrice: null, gasUsed: null, receivedAt: Date.now() });
  assert.equal(dup.attempted, false);

  // 直接验证 submitMevShareBackrunBundle 签名校验
  const directRes = await submitMevShareBackrunBundle({
    relayUrl: 'https://relay.flashbots.net',
    identityPrivateKey: ID_KEY,
    targetTxHash: targetHash,
    backrunRawTx: RAW_TX_A,
    backrunTxHash: '0x' + '11'.repeat(32),
    targetBlockNumber: 100,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'ff'.repeat(32) } }),
  });
  assert.equal(directRes.disposition, 'accepted');

  // 缺少 result 字段不得误判 accepted
  const missingResult = await submitMevShareBackrunBundle({
    relayUrl: 'https://relay.flashbots.net',
    identityPrivateKey: ID_KEY,
    targetTxHash: targetHash,
    backrunRawTx: RAW_TX_A,
    backrunTxHash: '0x' + '11'.repeat(32),
    targetBlockNumber: 100,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1 }),
  });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.disposition, 'unknown');
});

test('L213/L220 保守分类：HTTP 400 JSON/纯文本返回 already known 与 nonce too low 等不确定错误一律判 unknown', async () => {
  const targetHash = '0x' + 'cd'.repeat(32);
  const backrunTxHash = '0x' + '11'.repeat(32);
  const uncertainHttp400Bodies: Array<{ label: string; body: string; contentType: string }> = [
    { label: 'JSON error.message already known', body: JSON.stringify({ error: { message: 'already known in pool' } }), contentType: 'application/json' },
    { label: 'JSON error.message nonce too low', body: JSON.stringify({ error: { message: 'nonce too low: next nonce 5, tx nonce 4' } }), contentType: 'application/json' },
    { label: 'JSON string error already known', body: JSON.stringify({ error: 'already known' }), contentType: 'application/json' },
    { label: 'JSON string error nonce too low', body: JSON.stringify({ error: 'nonce too low' }), contentType: 'application/json' },
    { label: 'JSON message already submitted', body: JSON.stringify({ message: 'bundle already submitted' }), contentType: 'application/json' },
    { label: 'JSON string error duplicate/busy', body: JSON.stringify({ error: 'duplicate bundle, relay busy' }), contentType: 'application/json' },
    { label: 'plain text already known', body: 'already known', contentType: 'text/plain' },
    { label: 'plain text nonce too low', body: 'nonce too low', contentType: 'text/plain' },
    { label: 'plain text temporary overload rate-limit', body: 'temporary overload: rate-limit exceeded', contentType: 'text/plain' },
  ];

  for (const item of uncertainHttp400Bodies) {
    const mevShareRes = await submitMevShareBackrunBundle({
      relayUrl: 'https://relay.flashbots.net',
      identityPrivateKey: ID_KEY,
      targetTxHash: targetHash,
      backrunRawTx: RAW_TX_A,
      backrunTxHash,
      targetBlockNumber: 22_000_010,
      fetchImpl: async () => new Response(item.body, { status: 400, headers: { 'content-type': item.contentType } }),
    });
    assert.equal(mevShareRes.ok, false, item.label);
    assert.equal(mevShareRes.httpStatus, 400, item.label);
    assert.equal(mevShareRes.disposition, 'unknown', `MEV-Share ${item.label} 必须保守判 unknown`);

    const builderRes = await submitEthBundle({
      builderEndpoints: ['https://relay.flashbots.net'],
      txs: [RAW_TX_A],
      txHash: backrunTxHash,
      targetBlockNumber: 22_000_010,
      identityPrivateKey: ID_KEY,
      fetchImpl: async () => new Response(item.body, { status: 400, headers: { 'content-type': item.contentType } }),
    });
    assert.equal(builderRes.ok, false, item.label);
    assert.equal(builderRes.outcome, 'unknown', `Builder ${item.label} 必须保守判 unknown`);
    assert.equal(builderRes.hasUnknownOutcome, true, item.label);
    assert.equal(builderRes.allDeterministicRejected, false, item.label);
    assert.equal(builderRes.results[0]?.disposition, 'unknown', `Builder 单路 ${item.label} 必须保守判 unknown`);
  }

  // 对照：确定性 4xx 签名/参数拒绝仍准确判 rejected
  for (const body of [JSON.stringify({ error: { message: 'invalid bundle signature' } }), 'invalid signature']) {
    const mevShareDet = await submitMevShareBackrunBundle({
      relayUrl: 'https://relay.flashbots.net',
      identityPrivateKey: ID_KEY,
      targetTxHash: targetHash,
      backrunRawTx: RAW_TX_A,
      backrunTxHash,
      targetBlockNumber: 22_000_010,
      fetchImpl: async () => new Response(body, { status: 400 }),
    });
    assert.equal(mevShareDet.ok, false);
    assert.equal(mevShareDet.disposition, 'rejected');

    const builderDet = await submitEthBundle({
      builderEndpoints: ['https://relay.flashbots.net'],
      txs: [RAW_TX_A],
      txHash: backrunTxHash,
      targetBlockNumber: 22_000_010,
      identityPrivateKey: ID_KEY,
      fetchImpl: async () => new Response(body, { status: 400 }),
    });
    assert.equal(builderDet.ok, false);
    assert.equal(builderDet.outcome, 'rejected');
    assert.equal(builderDet.allDeterministicRejected, true);
    assert.equal(builderDet.results[0]?.disposition, 'rejected');
  }

  // 4xx 响应流中途异常中断必须按传输异常保守判 unknown（L213/L220）
  const brokenStream = () => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('invalid'));
      controller.error(new Error('stream reset mid-body'));
    },
  });
  const mevShareBroken = await submitMevShareBackrunBundle({
    relayUrl: 'https://relay.flashbots.net',
    identityPrivateKey: ID_KEY,
    targetTxHash: targetHash,
    backrunRawTx: RAW_TX_A,
    backrunTxHash,
    targetBlockNumber: 22_000_010,
    fetchImpl: async () => new Response(brokenStream(), { status: 400 }),
  });
  assert.equal(mevShareBroken.ok, false);
  assert.equal(mevShareBroken.disposition, 'unknown', 'MEV-Share 4xx 流中断必须保守判 unknown');

  const builderBroken = await submitEthBundle({
    builderEndpoints: ['https://relay.flashbots.net'],
    txs: [RAW_TX_A],
    txHash: backrunTxHash,
    targetBlockNumber: 22_000_010,
    identityPrivateKey: ID_KEY,
    fetchImpl: async () => new Response(brokenStream(), { status: 400 }),
  });
  assert.equal(builderBroken.ok, false);
  assert.equal(builderBroken.outcome, 'unknown', 'Builder 4xx 流中断必须保守判 unknown');
  assert.equal(builderBroken.allDeterministicRejected, false);

  // 超过 16KB 的 4xx 错误正文按 16KB 上限截断且不崩溃，保留头部关键错因识别
  const hugeBody = 'already known: ' + 'x'.repeat(32 * 1024);
  const mevShareHuge = await submitMevShareBackrunBundle({
    relayUrl: 'https://relay.flashbots.net',
    identityPrivateKey: ID_KEY,
    targetTxHash: targetHash,
    backrunRawTx: RAW_TX_A,
    backrunTxHash,
    targetBlockNumber: 22_000_010,
    fetchImpl: async () => new Response(hugeBody, { status: 400, headers: { 'content-type': 'text/plain' } }),
  });
  assert.equal(mevShareHuge.ok, false);
  assert.equal(mevShareHuge.disposition, 'unknown', '超 16KB 4xx 正文仍应识别头部 already known 判 unknown');
});

for (const reason of ['停实盘', '签名前过期', '签名后过期', '同高度换块', '亏损熔断'] as const) test(`Mempool Backrun 跨 await 复核：模拟期间${reason}不广播或落库`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-mempool-race-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let live = true, blocked: string | null = null;
  let sendCalls = 0;
  let simStep = 0;
  let clock = 1_800_000_000_000, signs = 0, hash = '0x' + 'ab'.repeat(32);
  const router = [...MAINNET_DEX_ROUTERS][0]!;
  const pool: Pool = { id: '0x' + 'aa'.repeat(20), address: '0x' + 'aa'.repeat(20), factory: '0x' + 'bb'.repeat(20), kind: KIND_V2, token0: WETH, token1: USDC, feePpm: 3000 };
  const cycle: Cycle = { id: 'c1', start: WETH, hops: [{ pool, tokenIn: WETH, tokenOut: USDC }, { pool, tokenIn: USDC, tokenOut: WETH }] };
  const rpc = createRpc({
    url: 'https://local.invalid',
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string };
      if (req.method === 'eth_callMany') {
        if (reason === '签名前过期') clock += 25_000;
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: [[{ value: '0x' }, { value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }]],
        });
      }
      if (req.method === 'eth_callBundle') {
        simStep += 1;
        if (reason === '停实盘') live = false;
        if (reason === '亏损熔断') blocked = '当日亏损熔断已触发';
        if (reason === '签名后过期') clock += 25_000;
        if (reason === '同高度换块') hash = '0x' + 'cd'.repeat(32);
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: { results: [{ gasUsed: 50_000, value: '0x' }, { gasUsed: 200_000, value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } });
    },
  });
  const runner = createMempoolBackrunner({
    rpc, sendRpc: rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR,
    privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => clock,
    sign: () => { signs++; return { raw: RAW_TX_B, hash: '0x' + '77'.repeat(32) }; },
    getHead: () => ({ number: 22_000_000, hash, timestamp: 1_800_000_000, baseFee: 10n ** 9n }),
    getAccount: () => ({ head: 22_000_000, nonce: 7, balance: 10n ** 18n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mempoolBackrunEnabled: true, submitMode: 'bundle', builderEndpoints: ['https://b.invalid'] }),
    getWatchedAddresses: () => new Set([pool.address]),
    getTopCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3000 / 1e18], [USDC, 1 / 1e6]]),
    isLive: () => live,
    currentLiveSession: () => (live ? 'sess-1' : null),
    canSend: () => blocked,
    pathText: () => 'WETH -> USDC -> WETH',
    fetchImpl: async () => { sendCalls += 1; return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x11' } }); },
  });

  const out = await runner.handlePendingTx({
    hash: '0x' + '99'.repeat(32), from: '0x' + 'dd'.repeat(20), to: router, input: '0x38ed1739' + '00'.repeat(64),
    value: 0n, nonce: 1n, gas: 200_000n, gasPrice: null, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n,
    type: 2, raw: RAW_TX_A, receivedAt: Date.now(),
  });
  assert.equal(out.submitted, false);
  assert.match(out.reason ?? '', reason === '停实盘' ? /实盘已停止/ : reason === '亏损熔断' ? /亏损熔断/ : /区块/);
  assert.equal(signs, reason === '签名前过期' ? 0 : 1);
  assert.equal(simStep, signs);
  assert.equal(sendCalls, 0);
  assert.equal(store.openTxs().length, 0);
});

test('本地多笔模拟回退链：eth_callBundle -> eth_callMany -> eth_simulateV1', async () => {
  const methods: string[] = [];
  const rpc = createRpc({
    url: 'https://local-node.invalid',
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body)) as { id: number; method: string };
      methods.push(req.method);
      if (req.method === 'eth_callBundle' || req.method === 'eth_callMany') {
        return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
      }
      if (req.method === 'eth_simulateV1') {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: [{
            calls: [
              { status: '0x1', gasUsed: '0x10000', returnData: '0x' },
              { status: '0x1', gasUsed: '0x20000', returnData: abiEncode(['uint', 'uint'], [5n * 10n ** 15n, 0n]) },
            ],
          }],
        });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unknown' } });
    },
  });
  const sim = await simulateBundleLocal(rpc, {
    signedTxs: [RAW_TX_A, RAW_TX_B],
    calls: [{ to: EXECUTOR, data: '0x12345678' }, { to: EXECUTOR, data: '0x12345678' }],
    blockNumber: 22_000_000,
  });
  assert.ok(sim && sim.ok && sim.method === 'eth_simulateV1');
  assert.deepEqual(methods, ['eth_callBundle', 'eth_callMany', 'eth_simulateV1']);
  assert.equal(sim.totalGasUsed, 0x30000n);
});

test('本地 IPC JSON-RPC 客户端（node:net Unix socket / Windows Named Pipe）', async t => {
  const id = randomBytes(6).toString('hex');
  const ipcPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tp-mev-ipc-${id}`
    : join(tmpdir(), `tp-mev-ipc-${id}.sock`);
  const server = createNetServer(socket => {
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as { id: number; method: string } | { id: number; method: string }[];
        const answer = (req: { id: number; method: string }) => req.method === 'eth_chainId'
          ? { jsonrpc: '2.0', id: req.id, result: '0x1' }
          : { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unknown' } };
        const res = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
        socket.write(`${JSON.stringify(res)}\n`);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(ipcPath, resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => { if (process.platform !== 'win32') rmSync(ipcPath, { force: true }); resolve(); })));

  const ipc = createIpcRpc({ ipcPath });
  assert.equal(await ipc.request('eth_chainId', []), '0x1');
  const batch = await ipc.batch([{ method: 'eth_chainId', params: [] }, { method: 'eth_bad', params: [] }]);
  assert.equal(batch[0]?.ok, true);
  assert.equal(batch[1]?.ok, false);
});

test('P1-4 MEV-Share 慢 Relay 回调落于已结清行之后不得覆写终态（markSendOutcome 条件守卫）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-backrun-p14-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const poolAddr = '0x00000000000000000000000000000000feed0011';
  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const p1: Pool = { id: poolAddr, address: poolAddr, factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: '0x00000000000000000000000000000000feed0012', address: '0x00000000000000000000000000000000feed0012', factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [],
    profit: call => call.amountIn / 50n,
  });
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
  let releaseRelay!: () => void;
  let relayEntered!: () => void;
  const entered = new Promise<void>(r => { relayEntered = r; });
  const backrunner = createMevShareBackrunner({
    rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => chain.state.timestamp * 1000,
    sign: signTransaction,
    getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
    getAccount: () => ({ head: chain.state.block, nonce: 0, balance: 2n * 10n ** 17n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => true,
    canSend: () => null,
    pathText: () => 'WETH -> USDC -> WETH',
    relayUrl: 'https://relay.flashbots.net',
    fetchImpl: async () => {
      relayEntered();
      await new Promise<void>(r => { releaseRelay = r; });
      throw new Error('relay response timeout');
    },
  });

  const hintPromise = backrunner.handleHint({
    hash: '0x' + 'ef'.repeat(32),
    txs: [],
    logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
    matchedAddresses: [poolAddr],
    matchedPoolIds: [],
    hasSwapTopic: true,
    mevGasPrice: null,
    gasUsed: null,
    receivedAt: Date.now(),
  });
  await entered;
  const open = store.openTxs();
  assert.equal(open.length, 1);
  const hash = open[0]!.hash;
  // 并发结清（模拟链上已先于慢 Relay 超时回包完成最终确认）
  store.settleTx(hash, 'success', chain.state.timestamp * 1000, {
    block: chain.state.block + 1, blockHash: '0x' + '99'.repeat(32), feeWei: 1000n, profit: 5000n, bribeWei: 2000n,
  });
  releaseRelay();
  await hintPromise;

  const after = store.recentTxs(5).find(tx => tx.hash === hash)!;
  assert.equal(after.status, 'success', '慢 Relay 超时回调绝不能将已结清行覆写回 unknown');
  assert.equal(after.block, chain.state.block + 1);
  assert.equal(store.openTxs().length, 0);
});

test('MEV 模拟定量网格与细化挡位：极小币价不抛 RangeError 且全部不超过 int256.max', () => {
  const int256Max = (1n << 255n) - 1n;
  const extreme = gridSizes(1e-320, 18, 1_000_000);
  assert.deepEqual(extreme, [], '溢出为 Infinity 的网格挡位必须被安全忽略');
  const refined = refineSizes(int256Max, int256Max * 2n);
  assert.ok(refined.length > 0);
  for (const s of refined) {
    assert.ok(s > 0n && s <= int256Max, `细化挡位不得超过 int256.max：${s}`);
  }
});

function decodeBribeFromExecuteCalldata(data: string): { bribeWei: bigint; bribeBps: bigint } {
  // execute(Hop[] hops, ExecParams p): word 0 = hops offset; words 1..6 = static ExecParams tuple
  const reader = new AbiReader('0x' + data.slice(10));
  return {
    bribeWei: reader.uint(128),
    bribeBps: reader.uint(160),
  };
}

test('P1-C1：MEV-Share 与 Mempool 反跑异步 RPC 超时、写库故障与停服写库竞态零 unhandledRejection 且正确复位状态', async t => {
  const rejections: unknown[] = [];
  const onReject = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onReject);
  t.after(() => { process.off('unhandledRejection', onReject); });

  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p1c1-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { try { store.close(); } catch { /* already closed in stop-race subcase */ } rmSync(dir, { recursive: true, force: true }); });

  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const poolAddr = '0x00000000000000000000000000000000feed1001';
  const pool2Addr = '0x00000000000000000000000000000000feed1002';
  const p1: Pool = { id: poolAddr, address: poolAddr, factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: pool2Addr, address: pool2Addr, factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };
  const nowMs = 1_800_000_000_000;
  const head = { number: 22_000_000, hash: '0x' + 'aa'.repeat(32), timestamp: 1_800_000_000, baseFee: 500_000_000n };
  const logs: string[] = [];

  // 1) MEV-Share：bestSize 遇瞬时 RPC 超时/502 抛错 -> 不产生 unhandledRejection、日志脱敏且 inFlight 复位
  let failRpc = true;
  let releaseHold!: () => void;
  let enteredHold!: () => void;
  let holdNext = false;
  const held = new Promise<void>(r => { enteredHold = r; });
  const rpc = createRpc({
    url: 'https://rpc.example.invalid/v2/SECRET_API_KEY_999',
    fetchImpl: async (_u, init) => {
      if (holdNext) {
        holdNext = false;
        enteredHold();
        await new Promise<void>(r => { releaseHold = r; });
      }
      if (failRpc) {
        throw new Error('upstream 502 from https://rpc.example.invalid/v2/SECRET_API_KEY_999 key 0x' + 'ab'.repeat(32));
      }
      const req = JSON.parse(String(init?.body ?? '{}'));
      const list = Array.isArray(req) ? req : [req];
      const reply = list.map((item: { id: number; method: string }) => ({
        jsonrpc: '2.0',
        id: item.id,
        result: item.method === 'eth_estimateGas' ? '0x445c0' : abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]),
      }));
      return Response.json(Array.isArray(req) ? reply : reply[0]);
    },
  });
  const stopCtrl = new AbortController();
  const backrunner = createMevShareBackrunner({
    rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => nowMs, sign: signTransaction,
    getHead: () => head, getAccount: () => ({ head: head.number, nonce: 0, balance: 10n ** 18n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => false, canSend: () => null, pathText: () => 'WETH -> USDC -> WETH',
    getSignal: () => stopCtrl.signal, log: line => logs.push(line),
  });

  const makeHint = (hex: string) => ({
    hash: '0x' + hex.repeat(32), txs: [], logs: [],
    matchedAddresses: [poolAddr], matchedPoolIds: [], hasSwapTopic: true,
    mevGasPrice: null, gasUsed: null, receivedAt: nowMs,
  });

  const first = await backrunner.handleHint(makeHint('a1'));
  assert.equal(first.submitted, false);
  assert.ok(logs.some(l => l.includes('MEV-Share 反跑异常')));
  assert.equal(logs.some(l => l.includes('SECRET_API_KEY_999') || l.includes('ab'.repeat(32))), false, '错误日志须脱敏路径凭据与长十六进制串');

  // 确认 inFlight 已复位：后续 hint 正常进入观察记录
  failRpc = false;
  const second = await backrunner.handleHint(makeHint('a2'));
  assert.equal(second.reason, '观察模式记录');

  // 2) 停服写库竞态：bestSize 飞行期间中止 signal 并关闭 store -> 跳过写库、零 unhandledRejection
  holdNext = true;
  const racing = backrunner.handleHint(makeHint('a3'));
  await held;
  stopCtrl.abort();
  store.close();
  releaseHold();
  const third = await racing;
  assert.equal(third.submitted, false);
  assert.equal(third.reason, '引擎已停止');

  // 3) 完整装配 engine + SSE / WS nodeStream：通过回调触发异步故障，断言 engine 不会 void 吞错导致 unhandledRejection
  const dir2 = mkdtempSync(join(tmpdir(), 'tp-mev-p1c1-eng-'));
  const store2 = openMevStore(join(dir2, MEV_FILE));
  store2.writeState('seeded', true, nowMs);
  store2.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], nowMs);
  store2.writeState('settings', { ...DEFAULT_SETTINGS, mevShareEnabled: true, mempoolBackrunEnabled: true, minNetUsd: 1 }, nowMs);
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [
      { address: poolAddr, factory: uniswap!, token0: USDC, token1: WETH, tier: 500n, fee: 500n, price: 1e12 / 3400, depth: 1e17 },
      { address: pool2Addr, factory: sushiV3!, token0: USDC, token1: WETH, tier: 500n, fee: 500n, price: 1e12 / 3350, depth: 1e17 },
    ],
    profit: () => 2n * 10n ** 16n,
  });
  let throwOnBackrunRpc = false;
  const engRpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (u, init) => {
      const bodyText = String(init?.body ?? '');
      if (throwOnBackrunRpc && (bodyText.includes('eth_callMany') || bodyText.includes('eth_simulateV1') || bodyText.includes('eth_call"'))) {
        throw new Error('simulated RPC timeout https://secret.invalid/key/LEAK_ME_NOT');
      }
      return chain.fetchImpl(u, init);
    },
  });

  let pushSse!: (chunk: string) => void;
  let closeSse!: () => void;
  const sseFetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(ctrl) {
      pushSse = text => ctrl.enqueue(new TextEncoder().encode(text));
      closeSse = () => { try { ctrl.close(); } catch { /* ignore */ } };
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  let pushPending!: (tx: Record<string, unknown>) => void;
  class FakePendingWs implements WebSocketLike {
    readyState = 1;
    private listeners = new Map<string, Set<(ev: unknown) => void>>();
    private pendingSub = '';
    constructor(_url: string) {
      queueMicrotask(() => this.emit('open', {}));
      pushPending = tx => this.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: this.pendingSub, result: tx } }),
      });
    }
    private emit(type: string, ev: unknown) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = this.listeners.get(type); if (!s) { s = new Set(); this.listeners.set(type, s); } s.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) { this.listeners.get(type)?.delete(fn); }
    send(raw: string) {
      const msg = JSON.parse(raw) as { id: number; method: string; params?: unknown[] };
      if (msg.method === 'eth_subscribe') {
        const subId = `0xsub-${msg.id}`;
        if (msg.params?.[0] === 'newPendingTransactions') this.pendingSub = subId;
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: subId }) }));
      }
    }
    close() { this.readyState = 3; }
  }

  const engLogs: string[] = [];
  const engine = createMevEngine({
    store: store2, rpc: engRpc, sendRpc: engRpc, chainId: ETH_CHAIN_ID,
    executor: EXECUTOR, owner: OWNER, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    wsUrl: 'ws://127.0.0.1:8546', mevShareSseUrl: 'http://127.0.0.1:18547',
    WebSocketImpl: FakePendingWs, fetchImpl: sseFetch,
    now: () => chain.state.timestamp * 1000, log: line => engLogs.push(line), pollMs: 60_000,
  });
  let loopStopped = false;
  let wake!: () => void;
  const loopDone = engine.loop({
    stopped: () => loopStopped,
    pause: () => new Promise<void>(r => { if (loopStopped) r(); else wake = r; }),
  });
  t.after(async () => {
    loopStopped = true;
    closeSse?.();
    engine.quiesce();
    wake?.();
    await loopDone;
    engine.close();
    rmSync(dir2, { recursive: true, force: true });
  });

  for (let i = 0; i < 100 && (!engine.views.state().worker.pendingTxSubscribed || !engine.views.state().worker.mevShare.connected || engine.views.state().directory.cycles === 0); i++) {
    await new Promise(r => setTimeout(r, 10));
    if (engine.views.state().directory.pools === 0 && engine.views.state().head) {
      chain.advance();
      await engine.tick();
    }
  }
  // 下一块让 states 完整填充
  chain.advance();
  await engine.tick();
  assert.equal(engine.views.state().directory.usable, 2, '两个池子均须达到 minDepthUsd 才可真实触发反跑');

  throwOnBackrunRpc = true;
  pushSse(`data: ${JSON.stringify({ hash: '0x' + 'c1'.repeat(32), logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }] })}\n\n`);
  pushPending({
    hash: '0x' + 'c2'.repeat(32), from: '0x' + 'dd'.repeat(20), to: poolAddr,
    input: '0x38ed1739' + '00'.repeat(64), value: '0x0', nonce: '0x1', gas: '0x30d40', type: '0x2',
  });
  await new Promise(r => setTimeout(r, 80));

  assert.equal(rejections.length, 0, `严禁触发 unhandledRejection，实得 ${rejections.length}`);
  assert.ok(engLogs.some(l => l.includes('MEV-Share 反跑异常')), '引擎应记录脱敏后的 MEV-Share 反跑异常日志');
  assert.equal(engLogs.some(l => l.includes('LEAK_ME_NOT')), false, '错误日志不得泄露路径凭据');
});

test('P2-15：MEV-Share 与 Mempool 反跑更新 builderStats 与 sendRejects 熔断，且 Mempool 按目标池/poolId 精准筛选环路', async t => {
  // 1) selectMempoolCycles 按目标池地址 / V4 poolId / 代币对筛选，不因仅取前 3 条遗漏目标环路
  const [uniV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const mkToken = (n: number) => '0x' + n.toString(16).padStart(40, '0');
  const mkPool = (n: number, t0: string, t1: string, extra: Partial<Pool> = {}): Pool => ({
    id: `0x${(0x2000 + n).toString(16).padStart(40, '0')}`,
    address: `0x${(0x2000 + n).toString(16).padStart(40, '0')}`,
    factory: uniV3!.address, kind: KIND_V3, token0: t0, token1: t1, feePpm: 500, ...extra,
  });
  const cycles: Cycle[] = [];
  for (let i = 1; i <= 5; i++) {
    const mid = mkToken(0x100 + i);
    const pa = mkPool(i * 2, WETH, mid);
    const pb = mkPool(i * 2 + 1, WETH, mid);
    cycles.push({ id: `cycle-${i}`, start: WETH, hops: [{ pool: pa, tokenIn: WETH, tokenOut: mid }, { pool: pb, tokenIn: mid, tokenOut: WETH }] });
  }
  const v4PoolId = '0x' + '55'.repeat(32);
  const v4Pool: Pool = {
    id: `v4:${v4PoolId}`, address: UNISWAP_V4_POOL_MANAGER, factory: UNISWAP_V4_POOL_MANAGER,
    kind: KIND_V4, token0: WETH, token1: mkToken(0x199), feePpm: 500, poolId: v4PoolId,
  };
  const v4Peer = mkPool(99, WETH, mkToken(0x199));
  cycles.push({ id: 'cycle-v4', start: WETH, hops: [{ pool: v4Pool, tokenIn: WETH, tokenOut: mkToken(0x199) }, { pool: v4Peer, tokenIn: mkToken(0x199), tokenOut: WETH }] });

  const basePending = {
    hash: '0x' + 'aa'.repeat(32), from: '0x' + 'dd'.repeat(20), value: 0n, nonce: 1n, gas: 200_000n,
    gasPrice: null, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n, type: 2, receivedAt: Date.now(),
  };
  const targetPool5 = cycles[4]!.hops[0]!.pool;
  const router = [...MAINNET_DEX_ROUTERS][0]!;

  // 直接调第 5 条环路的目标池地址 -> 命中 cycle-5，而非前 3 条
  assert.deepEqual(
    selectMempoolCycles(cycles, { ...basePending, to: targetPool5.address, input: '0x128acb08' + '00'.repeat(32) }).map(c => c.id),
    ['cycle-5'],
  );
  // 调已知路由器但 calldata 携带第 5 条环路的目标代币对 -> 命中 cycle-5
  assert.deepEqual(
    selectMempoolCycles(cycles, { ...basePending, to: router, input: '0x38ed1739' + WETH.slice(2).padStart(64, '0') + targetPool5.token1.slice(2).padStart(64, '0') }).map(c => c.id),
    ['cycle-5'],
  );
  // calldata 携带 V4 bytes32 poolId -> 命中 cycle-v4
  assert.deepEqual(
    selectMempoolCycles(cycles, { ...basePending, to: router, input: '0x3593564c' + v4PoolId.slice(2) }).map(c => c.id),
    ['cycle-v4'],
  );
  // 非路由器直接调一个不在任何环路里的监控池 -> 返回空，不盲目模拟无关环路
  assert.deepEqual(
    selectMempoolCycles(cycles, { ...basePending, to: '0x' + '99'.repeat(20), input: '0x128acb08' + '00'.repeat(32) }),
    [],
  );

  // 2) MEV-Share 反跑连续 3 次确定性拒收 -> 更新 builderStats 并触发引擎 sendRejects 熔断停实盘
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p215-'));
  const store = openMevStore(join(dir, MEV_FILE));
  const nowMs = 1_800_000_000_000;
  store.writeState('seeded', true, nowMs);
  store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], nowMs);
  const [f1, f2] = FACTORIES.filter(f => f.kind === KIND_V3);
  const poolAddr = '0x00000000000000000000000000000000feed2001';
  const pool2Addr = '0x00000000000000000000000000000000feed2002';
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [
      { address: poolAddr, factory: f1!, token0: USDC, token1: WETH, tier: 500n, fee: 500n, price: 1e12 / 3400, depth: 1e17 },
      { address: pool2Addr, factory: f2!, token0: USDC, token1: WETH, tier: 500n, fee: 500n, price: 1e12 / 3399, depth: 1e17 },
    ],
    profit: () => 2n * 10n ** 16n,
  });
  let pushSse!: (chunk: string) => void;
  let closeSse!: () => void;
  let relayPosts = 0;
  const fetchImpl = async (url: string) => {
    if (url.startsWith('http://127.0.0.1:18548')) {
      return new Response(new ReadableStream<Uint8Array>({
        start(ctrl) {
          pushSse = text => ctrl.enqueue(new TextEncoder().encode(text));
          closeSse = () => { try { ctrl.close(); } catch { /* ignore */ } };
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    relayPosts += 1;
    // 返回确定性 400 拒收（触发 disposition === 'rejected'）
    return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid bundle' } }, { status: 400 });
  };
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
  store.writeState('settings', {
    ...DEFAULT_SETTINGS,
    mevShareEnabled: true,
    minEdgeBps: 500, // 阻止常规 block_arb 发单，仅测试 MEV-Share 反跑发单熔断
    minNetUsd: 1,
    builderEndpoints: ['https://relay.flashbots.net'],
  }, nowMs);
  const engine = createMevEngine({
    store, rpc, sendRpc: rpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    mevShareSseUrl: 'http://127.0.0.1:18548', mevShareRelayUrl: 'https://relay.flashbots.net',
    fetchImpl, now: () => chain.state.timestamp * 1000, pollMs: 60_000,
  });
  let loopStopped = false;
  let wake!: () => void;
  const loopDone = engine.loop({
    stopped: () => loopStopped,
    pause: () => new Promise<void>(r => { if (loopStopped) r(); else wake = r; }),
  });
  t.after(async () => {
    loopStopped = true;
    closeSse?.();
    engine.quiesce();
    wake?.();
    await loopDone;
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 100 && (!engine.views.state().worker.mevShare.connected || engine.views.state().directory.pools === 0); i++) {
    await new Promise(r => setTimeout(r, 10));
    if (engine.views.state().head && engine.views.state().directory.pools === 0) {
      chain.advance();
      await engine.tick();
    }
  }
  chain.advance();
  await engine.tick();
  assert.equal(engine.views.state().directory.usable, 2, '两个池子均须可用');
  await engine.views.start({ confirm: OPERATOR });
  assert.equal(engine.isLive(), true);

  for (const hex of ['d1', 'd2', 'd3']) {
    const beforePosts = relayPosts;
    pushSse(`data: ${JSON.stringify({ hash: '0x' + hex.repeat(32), logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }] })}\n\n`);
    for (let i = 0; i < 100 && relayPosts === beforePosts; i++) await new Promise(r => setTimeout(r, 10));
    await new Promise(r => setTimeout(r, 40));
    // 推进 4 块使 account.head > deadlineBlock + EXPIRE_GRACE_BLOCKS_BUNDLE，由 settleOpen 自然过期释放 nonce
    if (hex !== 'd3') {
      chain.advance(4);
      await engine.tick();
    }
  }

  assert.equal(relayPosts, 3);
  const st = engine.views.state();
  const flashbotsStat = st.builders.find(b => b.endpoint === 'relay.flashbots.net');
  assert.ok(flashbotsStat && flashbotsStat.rejected >= 3, `builderStats 应累计 MEV-Share 拒收，实得 ${JSON.stringify(st.builders)}`);
  assert.equal(engine.isLive(), false, '连续 3 次确定性拒收后必须触发 sendRejects 熔断停实盘');
  assert.match(st.haltReason ?? '', /连续 3 次确定性拒收/);

  // 3) Mempool 反跑发单同样经 onSendOutcome 上报 builderResults 与 rejected 供引擎更新 builderStats / sendRejects
  const dirMp = mkdtempSync(join(tmpdir(), 'tp-mev-p215-mp-'));
  const storeMp = openMevStore(join(dirMp, MEV_FILE));
  t.after(() => { storeMp.close(); rmSync(dirMp, { recursive: true, force: true }); });
  const mpOutcomes: { accepted: boolean; rejected: boolean; endpoints: number }[] = [];
  const mpRpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      if (req.method === 'eth_callMany') {
        return Response.json({
          jsonrpc: '2.0', id: req.id,
          result: [[{ gasUsed: '0xc350', value: '0x' }, { gasUsed: '0x30d40', value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }]],
        });
      }
      if (req.method === 'eth_callBundle') {
        return Response.json({
          jsonrpc: '2.0', id: req.id,
          result: { results: [{ gasUsed: 50_000, value: '0x' }, { gasUsed: 245_000, value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } });
    },
  });
  const mpPool1: Pool = { id: poolAddr, address: poolAddr, factory: f1!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const mpPool2: Pool = { id: pool2Addr, address: pool2Addr, factory: f2!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const mpCycle: Cycle = { id: `${mpPool1.id}>${mpPool2.id}`, start: WETH, hops: [{ pool: mpPool1, tokenIn: WETH, tokenOut: USDC }, { pool: mpPool2, tokenIn: USDC, tokenOut: WETH }] };
  const mpRunner = createMempoolBackrunner({
    rpc: mpRpc, sendRpc: mpRpc, store: storeMp, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => nowMs, sign: () => ({ raw: RAW_TX_B, hash: '0x' + '88'.repeat(32) }),
    getHead: () => ({ number: 22_000_000, hash: '0x' + 'aa'.repeat(32), timestamp: 1_800_000_000, baseFee: 500_000_000n }),
    getAccount: () => ({ head: 22_000_000, nonce: 0, balance: 10n ** 18n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mempoolBackrunEnabled: true, submitMode: 'bundle', minNetUsd: 1, builderEndpoints: ['https://rpc.titanbuilder.xyz'] }),
    getWatchedAddresses: () => new Set([mpPool1.address]),
    getTopCycles: () => [mpCycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    isLive: () => true, canSend: () => null, pathText: () => 'WETH -> USDC -> WETH',
    onSendOutcome: out => { mpOutcomes.push({ accepted: out.accepted, rejected: out.rejected, endpoints: out.builderResults.length }); },
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid bundle' } }, { status: 400 }),
  });
  await mpRunner.handlePendingTx({
    hash: '0x' + 'e9'.repeat(32), from: '0x' + 'dd'.repeat(20), to: mpPool1.address, input: '0x128acb08' + '00'.repeat(32),
    value: 0n, nonce: 1n, gas: 200_000n, gasPrice: null, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n,
    type: 2, raw: RAW_TX_A, receivedAt: nowMs,
  });
  assert.deepEqual(mpOutcomes, [{ accepted: false, rejected: true, endpoints: 1 }]);
});

test('P2-17：estimateCosts、MEV-Share 与 Mempool 估气均计入 coinbase 贿赂路径 Gas 预算', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p217-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const p1: Pool = { id: '0x00000000000000000000000000000000feed3001', address: '0x00000000000000000000000000000000feed3001', factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: '0x00000000000000000000000000000000feed3002', address: '0x00000000000000000000000000000000feed3002', factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };

  // 1) estimateCosts：非零 bribe 估气被模拟 coinbase 拒收时自动回退 0 贿赂估气并加计 COINBASE_BRIBE_GAS_OVERHEAD
  const seenBribes: { bribeWei: bigint; bribeBps: bigint }[] = [];
  const fallbackRpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: [{ data: string }] };
      const decoded = decodeBribeFromExecuteCalldata(req.params[0].data);
      seenBribes.push(decoded);
      if (decoded.bribeWei > 0n || decoded.bribeBps > 0n) {
        return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: 3, message: 'execution reverted: TransferFailed' } });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, result: '0x30d40' }); // 200_000n
    },
  });
  const estFallback = await estimateCosts(
    fallbackRpc,
    { executor: EXECUTOR, operator: OPERATOR, cycle, deadlineBlock: 22_000_010n, block: 'latest' },
    10n ** 18n, 1n, 7000,
  );
  assert.equal(seenBribes.length, 2);
  assert.ok(seenBribes[0]!.bribeWei === 1n && seenBribes[0]!.bribeBps === 7000n);
  assert.ok(seenBribes[1]!.bribeWei === 0n && seenBribes[1]!.bribeBps === 0n);
  assert.equal(estFallback?.gas, 200_000n + COINBASE_BRIBE_GAS_OVERHEAD);

  // 2) MEV-Share 反跑：eth_estimateGas 携带非零 bribeWei/bribeBps
  const backrunEstimateBribes: { bribeWei: bigint; bribeBps: bigint }[] = [];
  const brRpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}'));
      const list = Array.isArray(req) ? req : [req];
      const out = list.map((item: { id: number; method: string; params: [{ data: string }] }) => {
        if (item.method === 'eth_estimateGas') {
          backrunEstimateBribes.push(decodeBribeFromExecuteCalldata(item.params[0].data));
          return { jsonrpc: '2.0', id: item.id, result: '0x493e0' }; // 300_000n
        }
        return { jsonrpc: '2.0', id: item.id, result: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) };
      });
      return Response.json(Array.isArray(req) ? out : out[0]);
    },
  });
  const nowMs = 1_800_000_000_000;
  const backrunner = createMevShareBackrunner({
    rpc: brRpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => nowMs, sign: signTransaction,
    getHead: () => ({ number: 22_000_000, hash: '0x' + 'aa'.repeat(32), timestamp: 1_800_000_000, baseFee: 500_000_000n }),
    getAccount: () => ({ head: 22_000_000, nonce: 0, balance: 10n ** 18n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', bribeShare: 0.7, minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => false, canSend: () => null, pathText: () => 'WETH -> USDC -> WETH',
  });
  await backrunner.handleHint({
    hash: '0x' + 'f1'.repeat(32), txs: [], logs: [],
    matchedAddresses: [p1.address], matchedPoolIds: [], hasSwapTopic: true,
    mevGasPrice: null, gasUsed: null, receivedAt: nowMs,
  });
  assert.equal(backrunEstimateBribes.length, 1);
  assert.ok(backrunEstimateBribes[0]!.bribeWei > 0n && backrunEstimateBribes[0]!.bribeBps === 7000n);

  // 3) Mempool 反跑：WETH + bundle 贿赂模式在模拟 gasUsed 基础上计入 COINBASE_BRIBE_GAS_OVERHEAD
  let signedGasLimit = 0n;
  const mpRpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (_u, init) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      if (req.method === 'eth_callMany') {
        return Response.json({
          jsonrpc: '2.0', id: req.id,
          result: [[{ gasUsed: '0xc350', value: '0x' }, { gasUsed: '0x30d40', value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }]],
        });
      }
      if (req.method === 'eth_callBundle') {
        return Response.json({
          jsonrpc: '2.0', id: req.id,
          result: { results: [{ gasUsed: 50_000, value: '0x' }, { gasUsed: 245_000, value: abiEncode(['uint', 'uint'], [2n * 10n ** 16n, 0n]) }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } });
    },
  });
  const mpRunner = createMempoolBackrunner({
    rpc: mpRpc, sendRpc: mpRpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => nowMs,
    sign: tx => { signedGasLimit = tx.gasLimit; return { raw: RAW_TX_B, hash: '0x' + '77'.repeat(32) }; },
    getHead: () => ({ number: 22_000_000, hash: '0x' + 'aa'.repeat(32), timestamp: 1_800_000_000, baseFee: 500_000_000n }),
    getAccount: () => ({ head: 22_000_000, nonce: 0, balance: 10n ** 18n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mempoolBackrunEnabled: true, submitMode: 'bundle', bribeShare: 0.7, minNetUsd: 1, builderEndpoints: ['https://b.invalid'] }),
    getWatchedAddresses: () => new Set([p1.address]),
    getTopCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    isLive: () => true, canSend: () => null, pathText: () => 'WETH -> USDC -> WETH',
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x11' } }),
  });
  const mpOut = await mpRunner.handlePendingTx({
    hash: '0x' + 'f2'.repeat(32), from: '0x' + 'dd'.repeat(20), to: p1.address, input: '0x128acb08' + '00'.repeat(32),
    value: 0n, nonce: 1n, gas: 200_000n, gasPrice: null, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n,
    type: 2, raw: RAW_TX_A, receivedAt: nowMs,
  });
  assert.equal(mpOut.submitted, true);
  assert.equal(signedGasLimit, (200_000n + COINBASE_BRIBE_GAS_OVERHEAD) * 13n / 10n, 'Mempool gasLimit 必须包含 coinbase 贿赂路径附加 Gas');
});

test('P2-18：private_tx 拒绝非 32B 字符串判 unknown（严守 L213），validBuilderUrl 拦截回环/私网/云元数据 SSRF', async () => {
  const expectedHash = '0x' + 'bb'.repeat(32);
  for (const badResult of ['ok', 'queued', '0x1234', 'accepted', { txHash: '0x1234' }, { status: 'ok' }]) {
    const res = await submitEthPrivateTx({
      builderEndpoints: ['https://rpc.titanbuilder.xyz'],
      rawTx: RAW_TX_A,
      txHash: expectedHash,
      targetBlockNumber: 22_000_010,
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: badResult }),
    });
    assert.equal(res.ok, false, `private_tx result=${JSON.stringify(badResult)} 不得判 accepted`);
    assert.equal(res.outcome, 'unknown');
    assert.equal(res.hasUnknownOutcome, true);
    assert.equal(res.results[0]?.disposition, 'unknown');
  }
  const okObj = await submitEthPrivateTx({
    builderEndpoints: ['https://rpc.titanbuilder.xyz'],
    rawTx: RAW_TX_A,
    txHash: expectedHash,
    targetBlockNumber: 22_000_010,
    fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { txHash: '0x' + 'BB'.repeat(32) } }),
  });
  assert.equal(okObj.ok, true);
  assert.equal(okObj.outcome, 'accepted');

  // SSRF 阻断清单
  for (const blocked of [
    'https://localhost',
    'https://sub.localhost',
    'https://127.0.0.1',
    'https://127.0.1.1:8443',
    'https://[::1]',
    'https://[::]',
    'https://0.0.0.0',
    'https://10.0.0.1',
    'https://172.16.0.1',
    'https://172.31.255.254',
    'https://192.168.1.1',
    'https://100.64.0.1',
    'https://100.127.255.254',
    'https://169.254.169.254',
    'https://[fd00:ec2::254]',
    'https://[fc00::1]',
    'https://[fe80::1]',
    'https://[::ffff:127.0.0.1]',
    'https://[::ffff:169.254.169.254]',
    'https://[::ffff:10.0.0.1]',
    'https://metadata.google.internal',
    'https://metadata.goog',
    'https://service.local',
    'https://node.internal',
    'https://intranet',
    'https://0x7f000001',
    'https://relay.flashbots.net.',
  ]) {
    assert.equal(validBuilderUrl(blocked), false, `SSRF Builder URL 必须被拦截：${blocked}`);
  }
  for (const allowed of ['https://rpc.titanbuilder.xyz', 'https://relay.flashbots.net:8443', 'https://1.1.1.1']) {
    assert.equal(validBuilderUrl(allowed), true, `合法公网 Builder URL 应放行：${allowed}`);
  }
});

test('R3 #90 P1-5: MEV-Share 反跑在途中止 liveSignal 后仍落库 markSendOutcome（sent/bundleHash、unknown、expired 及已关库容错）', async t => {
  const poolAddr = '0x00000000000000000000000000000000feed0099';
  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const p1: Pool = { id: poolAddr, address: poolAddr, factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: '0x00000000000000000000000000000000feed009a', address: '0x00000000000000000000000000000000feed009a', factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };

  const makeHint = (hash: `0x${string}`) => ({
    hash,
    txs: [],
    logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
    matchedAddresses: [poolAddr],
    matchedPoolIds: [],
    hasSwapTopic: true,
    mevGasPrice: null,
    gasUsed: null,
    receivedAt: Date.now(),
  });

  // 0) 开仓被亏损熔断拦下：不投递、不落库
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-mev-loss-'));
    const store = openMevStore(join(dir, MEV_FILE));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
      pools: [],
      profit: call => call.amountIn / 50n,
    });
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const ac = new AbortController();
    let fetchReturned = false;
    const runner = createMevShareBackrunner({
      rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
      sign: signTransaction,
      now: () => {
        if (fetchReturned) ac.abort(); // 模拟应答刚落微任务队列时 stop()/halt() 中止 liveSignal
        return chain.state.timestamp * 1000;
      },
      getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
      getAccount: () => ({ head: chain.state.block, nonce: 0, balance: 2n * 10n ** 17n }),
      getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
      getCycles: () => [cycle],
      getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
      getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
      getUsable: () => new Set([p1.id, p2.id]),
      isLive: () => !ac.signal.aborted,
      canSend: () => '当日亏损熔断已触发',
      pathText: () => 'WETH -> USDC -> WETH',
      relayUrl: 'https://relay.flashbots.net',
      getSignal: () => ac.signal,
      fetchImpl: async () => {
        fetchReturned = true;
        return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x11' } });
      },
    });
    const res = await runner.handleHint(makeHint(('0x' + '11'.repeat(32)) as `0x${string}`));
    assert.deepEqual([res.submitted, res.reason], [false, '当日亏损熔断已触发']);
    assert.equal(fetchReturned, false);
    assert.equal(store.openTxs().length, 0);
  }

  // 1) 在途收到 stop/halt 中止信号，但 Relay 已受理返回 bundleHash -> 必须落库 sent 与 bundleHash，不得停留在 recorded
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p15-ok-'));
    const store = openMevStore(join(dir, MEV_FILE));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
      pools: [],
      profit: call => call.amountIn / 50n,
    });
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const ac = new AbortController();
    let fetchReturned = false;
    const expectedBundle = '0x' + 'ab'.repeat(32);
    const runner = createMevShareBackrunner({
      rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
      sign: signTransaction,
      now: () => {
        if (fetchReturned) ac.abort(); // 模拟应答刚落微任务队列时 stop()/halt() 中止 liveSignal
        return chain.state.timestamp * 1000;
      },
      getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
      getAccount: () => ({ head: chain.state.block, nonce: 0, balance: 2n * 10n ** 17n }),
      getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
      getCycles: () => [cycle],
      getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
      getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
      getUsable: () => new Set([p1.id, p2.id]),
      isLive: () => !ac.signal.aborted,
      canSend: () => null,
      pathText: () => 'WETH -> USDC -> WETH',
      relayUrl: 'https://relay.flashbots.net',
      getSignal: () => ac.signal,
      fetchImpl: async () => {
        fetchReturned = true;
        return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: expectedBundle } });
      },
    });
    const res = await runner.handleHint(makeHint(('0x' + '11'.repeat(32)) as `0x${string}`));
    assert.equal(ac.signal.aborted, true, '本用例须确实覆盖 liveSignal 已中止路径');
    assert.equal(res.submitted, true);
    const txs = store.openTxs();
    assert.equal(txs.length, 1);
    assert.equal(txs[0]!.status, 'sent', 'liveSignal 中止后已受理交易仍须由 recorded 转为 sent');
    assert.equal(txs[0]!.bundleHash, expectedBundle, 'liveSignal 中止后不得丢失已受理 bundleHash');
  }

  // 2) 在途收到 stop/halt 中止信号且投递异常（!res.ok && !res.notSent）-> 必须落库 unknown 并保留 error
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p15-unk-'));
    const store = openMevStore(join(dir, MEV_FILE));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
      pools: [],
      profit: call => call.amountIn / 50n,
    });
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const ac = new AbortController();
    const runner = createMevShareBackrunner({
      rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
      sign: signTransaction,
      now: () => chain.state.timestamp * 1000,
      getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
      getAccount: () => ({ head: chain.state.block, nonce: 1, balance: 2n * 10n ** 17n }),
      getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
      getCycles: () => [cycle],
      getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
      getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
      getUsable: () => new Set([p1.id, p2.id]),
      isLive: () => !ac.signal.aborted,
      canSend: () => null,
      pathText: () => 'WETH -> USDC -> WETH',
      relayUrl: 'https://relay.flashbots.net',
      getSignal: () => ac.signal,
      fetchImpl: async () => {
        ac.abort();
        throw new Error('request aborted in flight');
      },
    });
    const res = await runner.handleHint(makeHint(('0x' + '22'.repeat(32)) as `0x${string}`));
    assert.equal(res.submitted, false);
    const txs = store.openTxs();
    assert.equal(txs.length, 1);
    assert.equal(txs[0]!.status, 'unknown', '中止后网络失败须由 recorded 转为 unknown');
    assert.ok(txs[0]!.error && txs[0]!.error.length > 0, '中止后网络失败须落库错误详情');
  }

  // 3) 投递未发出（notSent=true，例如无效 relayUrl）且中止信号同步触发 -> 必须立即标 expired 释放 nonce
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p15-exp-'));
    const store = openMevStore(join(dir, MEV_FILE));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
      pools: [],
      profit: call => call.amountIn / 50n,
    });
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const ac = new AbortController();
    const origRecordTx = store.recordTx.bind(store);
    const wrappedStore: typeof store = {
      ...store,
      recordTx(tx) {
        origRecordTx(tx);
        ac.abort(); // recordTx 后立即模拟 stop() 中止信号
      },
    };
    const runner = createMevShareBackrunner({
      rpc, store: wrappedStore, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
      sign: signTransaction,
      now: () => chain.state.timestamp * 1000,
      getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
      getAccount: () => ({ head: chain.state.block, nonce: 2, balance: 2n * 10n ** 17n }),
      getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
      getCycles: () => [cycle],
      getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
      getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
      getUsable: () => new Set([p1.id, p2.id]),
      isLive: () => !ac.signal.aborted,
      canSend: () => null,
      pathText: () => 'WETH -> USDC -> WETH',
      relayUrl: 'http://127.0.0.1:9999', // 触发 submitMevShareBackrunBundle 本地校验 failLocal(notSent=true)
      getSignal: () => ac.signal,
    });
    const res = await runner.handleHint(makeHint(('0x' + '33'.repeat(32)) as `0x${string}`));
    assert.equal(ac.signal.aborted, true, '本用例须确实覆盖 liveSignal 已中止路径');
    assert.equal(res.submitted, false);
    const recent = store.recentTxs(5);
    assert.equal(recent.length, 1);
    assert.equal(recent[0]!.status, 'expired', 'notSent=true 即使已中止也须由 recorded 转为 expired 释放 nonce');
  }

  // 4) 停服期间 store 已关闭 -> markSendOutcome 容错吞错，不抛未捕获异常
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p15-closed-'));
    const store = openMevStore(join(dir, MEV_FILE));
    t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
      pools: [],
      profit: call => call.amountIn / 50n,
    });
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const ac = new AbortController();
    let closedAfterFetch = false;
    const runner = createMevShareBackrunner({
      rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
      sign: signTransaction,
      now: () => {
        if (closedAfterFetch) {
          ac.abort();
          try { store.close(); } catch {}
        }
        return chain.state.timestamp * 1000;
      },
      getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
      getAccount: () => ({ head: chain.state.block, nonce: 3, balance: 2n * 10n ** 17n }),
      getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
      getCycles: () => [cycle],
      getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
      getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
      getUsable: () => new Set([p1.id, p2.id]),
      isLive: () => !ac.signal.aborted,
      canSend: () => null,
      pathText: () => 'WETH -> USDC -> WETH',
      relayUrl: 'https://relay.flashbots.net',
      getSignal: () => ac.signal,
      fetchImpl: async () => {
        closedAfterFetch = true;
        return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'ef'.repeat(32) } });
      },
    });
    const res = await runner.handleHint(makeHint(('0x' + '44'.repeat(32)) as `0x${string}`));
    assert.equal(res.submitted, true);
  }
});
