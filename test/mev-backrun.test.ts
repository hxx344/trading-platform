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
import {
  buildMevShareBackrunPayload,
  createEthMevShareStream,
  submitMevShareBackrunBundle,
} from '../src/eth/mev-share.ts';
import { createIpcRpc } from '../src/eth/node-stream.ts';
import { assertStrictBackrunPayload, createMevShareBackrunner } from '../src/mev/backrun.ts';
import { buildMempoolBackrunBundle, createMempoolBackrunner, isInterestingPendingTx } from '../src/mev/mempool.ts';
import { ETH_CHAIN_ID, FACTORIES, KIND_V2, KIND_V3, MAINNET_DEX_ROUTERS, USDC, WETH } from '../src/mev/chain.ts';
import { abiEncode, addressOf, signTransaction } from '../src/mev/codec.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import { DEFAULT_SETTINGS } from '../src/mev/risk.ts';
import { createRpc } from '../src/mev/rpc.ts';
import { gridSizes, refineSizes, simulateBundleLocal } from '../src/mev/simulate.ts';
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

for (const reason of ['停实盘', '签名前过期', '签名后过期', '同高度换块'] as const) test(`Mempool Backrun 跨 await 复核：模拟期间${reason}不广播或落库`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-mempool-race-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let live = true;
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
    canSend: () => null,
    pathText: () => 'WETH -> USDC -> WETH',
    fetchImpl: async () => { sendCalls += 1; return Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x11' } }); },
  });

  const out = await runner.handlePendingTx({
    hash: '0x' + '99'.repeat(32), from: '0x' + 'dd'.repeat(20), to: router, input: '0x38ed1739' + '00'.repeat(64),
    value: 0n, nonce: 1n, gas: 200_000n, gasPrice: null, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n,
    type: 2, raw: RAW_TX_A, receivedAt: Date.now(),
  });
  assert.equal(out.submitted, false);
  assert.match(out.reason ?? '', reason === '停实盘' ? /实盘已停止/ : /区块/);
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
