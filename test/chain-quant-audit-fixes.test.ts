// 链上执行审计修复与手算真值回归（#42 P1-1、P1-2、P2-18、P2-19、P2-20、P2-21）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import { createFailoverFlashLoopRpc } from '../src/apyx/flash-loop-wallet.ts';
import { submitMevShareBackrunBundle as submitApyxMevShareBackrunBundle } from '../src/apyx/mev-share.ts';
import type { GateDepositSource } from '../src/chain-arb/gate-deposit-proof.ts';
import { createChainArbMarket } from '../src/chain-arb/read.ts';
import type { BuilderEndpointResult } from '../src/eth/builder-client.ts';
import { submitMevShareBackrunBundle } from '../src/eth/mev-share.ts';
import { createEthNodeStream, type WebSocketLike } from '../src/eth/node-stream.ts';
import { createMevShareBackrunner } from '../src/mev/backrun.ts';
import { ETH_CHAIN_ID, FACTORIES, KIND_V3, USDC, WETH } from '../src/mev/chain.ts';
import { addressOf, signTransaction } from '../src/mev/codec.ts';
import type { Cycle } from '../src/mev/cycles.ts';
import { SEND_REJECT_LIMIT } from '../src/mev/engine.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import type { Pool } from '../src/mev/pools.ts';
import { DEFAULT_SETTINGS } from '../src/mev/risk.ts';
import { createRpc, RpcTransportError, type RpcCall, type RpcOutcome } from '../src/mev/rpc.ts';
import { contractAddress, writeWallet } from '../src/mev/setup.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { withChainArbLedger } from '../src/service/chain-arb-ledger.ts';
import { openDomainRequestJournal } from '../src/service/domain-request-journal.ts';
import { openMev } from '../src/service/mev.ts';
import { mevStopReceipts } from '../src/service/mev-stop-receipts.ts';
import { ARB_ADDRESS, chainArbFixture, TEST_DEPOSIT, testGateLedger } from './chain-arb-fake.ts';

const ID_KEY = '0x' + '22'.repeat(32);
const HOT_KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(HOT_KEY);
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';
const RAW_TX_A = '0x02f86b0101843b9aca008502540be4008252089411111111111111111111111111111111111111118080c001a0'
  + '11'.repeat(32) + 'a0' + '22'.repeat(32);

test('P1-1: MEV-Share HTTP 200 JSON-RPC -32000 确定性拒绝判 rejected 并触发 SEND_REJECT_LIMIT 熔断，不确定错误保持 unknown', async t => {
  const targetTxHash = '0x' + 'ab'.repeat(32);
  const backrunTxHash = '0x' + '11'.repeat(32);

  const deterministicCases: Array<{ code: number; message: string }> = [
    { code: -32000, message: 'simulation failed: execution reverted' },
    { code: -32000, message: 'bundle reverted' },
    { code: -32000, message: 'Target block is in the past' },
    { code: -32000, message: 'invalid bundle' },
  ];
  for (const item of deterministicCases) {
    const ethRes = await submitMevShareBackrunBundle({
      relayUrl: 'https://relay.flashbots.net',
      identityPrivateKey: ID_KEY,
      targetTxHash,
      backrunRawTx: RAW_TX_A,
      backrunTxHash,
      targetBlockNumber: 22_000_001,
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: item }, { status: 200 }),
    });
    assert.equal(ethRes.ok, false, item.message);
    assert.equal(ethRes.notSent, false, item.message);
    assert.equal(ethRes.disposition, 'rejected', `eth/mev-share 对 -32000 "${item.message}" 须判 rejected`);

    const apyxRes = await submitApyxMevShareBackrunBundle({
      relayUrl: 'https://relay.flashbots.net',
      identityPrivateKey: ID_KEY,
      targetTxHash,
      backrunRawTx: RAW_TX_A,
      backrunTxHash,
      targetBlockNumber: 22_000_001,
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: item }, { status: 200 }),
    });
    assert.equal(apyxRes.disposition, 'rejected', `apyx/mev-share 对 -32000 "${item.message}" 须判 rejected`);
  }

  const uncertainCases: Array<{ code: number; message: string }> = [
    { code: -32000, message: 'already known' },
    { code: -32000, message: 'nonce too low: next nonce 9, tx nonce 8' },
    { code: -32000, message: 'replacement transaction underpriced' },
    { code: -32603, message: 'internal error: simulation failed' },
  ];
  for (const item of uncertainCases) {
    const res = await submitMevShareBackrunBundle({
      relayUrl: 'https://relay.flashbots.net',
      identityPrivateKey: ID_KEY,
      targetTxHash,
      backrunRawTx: RAW_TX_A,
      backrunTxHash,
      targetBlockNumber: 22_000_001,
      fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, error: item }, { status: 200 }),
    });
    assert.equal(res.disposition, 'unknown', `不确定错误 "${item.message}" 必须保持 unknown（L213）`);
  }

  // 验证 backrun.ts:320 rejected 透传使连续 3 次（SEND_REJECT_LIMIT = 3）确定性拒收触发熔断
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-p1-1-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const poolAddr = '0x00000000000000000000000000000000feed0001';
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
  const clock = chain.state.timestamp * 1000;

  let sendRejects = 0;
  let haltedReason: string | null = null;
  const recordedOutcomes: Array<{ rejected: boolean; builderResults: readonly BuilderEndpointResult[] }> = [];
  const backrunner = createMevShareBackrunner({
    rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => clock,
    sign: (...args) => signTransaction(...args),
    getHead: () => ({ number: chain.state.block, hash: '0x' + 'aa'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
    getAccount: () => ({ head: chain.state.block, nonce: sendRejects, balance: 2n * 10n ** 17n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => haltedReason === null,
    currentLiveSession: () => 'sess-p1-1',
    canSend: () => null,
    onSendOutcome: outcome => {
      recordedOutcomes.push({ rejected: outcome.rejected, builderResults: outcome.builderResults ?? [] });
      if (outcome.rejected && ++sendRejects >= SEND_REJECT_LIMIT) {
        haltedReason = `连续 ${sendRejects} 次确定性拒收：${outcome.error}`;
      }
    },
    pathText: () => 'WETH -> USDC -> WETH',
    relayUrl: 'https://relay.flashbots.net',
    fetchImpl: async () => Response.json(
      { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'simulation failed: execution reverted' } },
      { status: 200 },
    ),
  });

  assert.equal(SEND_REJECT_LIMIT, 3);
  for (let i = 1; i <= SEND_REJECT_LIMIT; i++) {
    const hintHash = ('0x' + i.toString(16).padStart(2, '0').repeat(32)) as `0x${string}`;
    const out = await backrunner.handleHint({
      hash: hintHash,
      txs: [],
      logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
      matchedAddresses: [poolAddr],
      matchedPoolIds: [],
      hasSwapTopic: true,
      mevGasPrice: null,
      gasUsed: null,
      receivedAt: clock,
    });
    assert.equal(out.attempted, true);
    assert.equal(out.submitted, false);
  }
  assert.equal(recordedOutcomes.length, 3);
  assert.ok(recordedOutcomes.every(o => o.rejected === true && o.builderResults[0]?.disposition === 'rejected'));
  assert.equal(sendRejects, 3);
  assert.match(haltedReason ?? '', /连续 3 次确定性拒收.*simulation failed: execution reverted/);
});

test('P1-2: createFailoverFlashLoopRpc 补 L223 第一层主网准入（0x2105@28,000,000 与伪造 0x1 空合约均冷却切换，不毒化 highWatermark=21,501,888）', async () => {
  const nowMs = 1_800_000_000_000;
  const freshTsHex = '0x' + (Math.floor(nowMs / 1000) - 2).toString(16);
  // 手算真值：28_000_000 = 0x1ab3f00；21_501_888 = 0x14817c0
  assert.equal((28_000_000).toString(16), '1ab3f00');
  assert.equal((21_501_888).toString(16), '14817c0');

  // 1) 双节点：节点 0 为 Base 0x2105 @ 28,000,000，节点 1 为以太坊主网 0x1 @ 21,501,888
  {
    let wrongL2Calls = 0;
    let mainnetCalls = 0;
    const rpc = createFailoverFlashLoopRpc({
      urls: ['https://wrong-l2', 'https://mainnet-1'],
      now: () => nowMs,
      cooldownMs: 30_000,
      createClient: url => ({
        async request(method) {
          if (url.includes('wrong-l2')) {
            wrongL2Calls++;
            if (method === 'eth_chainId') return '0x2105';
            return { number: '0x1ab3f00', timestamp: freshTsHex };
          }
          mainnetCalls++;
          if (method === 'eth_chainId') return '0x1';
          return { number: '0x14817c0', timestamp: freshTsHex };
        },
        async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
          const isWrong = url.includes('wrong-l2');
          if (isWrong) wrongL2Calls++; else mainnetCalls++;
          return calls.map(c => {
            if (c.method === 'eth_chainId') return { ok: true, result: isWrong ? '0x2105' : '0x1' };
            if (c.method === 'eth_getCode') return { ok: true, result: isWrong ? '0x' : '0x6080604052' };
            if (c.method === 'eth_getBlockByNumber') {
              return { ok: true, result: { number: isWrong ? '0x1ab3f00' : '0x14817c0', timestamp: freshTsHex } };
            }
            return { ok: true, result: '0x' };
          });
        },
      }),
    });

    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
    ]);
    assert.equal(replies.length, 2);
    assert.equal(replies[0]?.ok && replies[0].result, '0x1');
    assert.equal(replies[1]?.ok && (replies[1].result as { number: string }).number, '0x14817c0');
    assert.equal(rpc.activeEndpointLabel(), 'mainnet-1');
    assert.equal(rpc.getHighWatermark(), 21_501_888, '外链 28,000,000 绝不得毒化 highWatermark');
    assert.equal(wrongL2Calls, 1);
    assert.equal(mainnetCalls, 1);

    // 冷却期内第 2 次请求直接命中节点 1，不再打错链节点 0
    const second = await rpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
    assert.equal(second[0]?.ok, true);
    assert.equal(wrongL2Calls, 1, '错链节点 0 须处于 cooldown 冷却中');
    assert.equal(mainnetCalls, 2);
  }

  // 2) 伪造 eth_chainId === '0x1' 但缺少主网核心合约字节码（如空分叉 / 代理覆写 chainId 的外链节点）-> 同样冷却切换且不毒化水位
  {
    let spoofCalls = 0;
    let realCalls = 0;
    const seenCoreCodeTargets = new Set<string>();
    const rpc = createFailoverFlashLoopRpc({
      urls: ['https://spoof-fork', 'https://mainnet-real'],
      now: () => nowMs,
      cooldownMs: 30_000,
      createClient: url => ({
        async request() {
          if (url.includes('spoof')) {
            spoofCalls++;
            return { number: '0x19bfcc0', timestamp: freshTsHex }; // 27_000_000
          }
          realCalls++;
          return { number: '0x14817c0', timestamp: freshTsHex }; // 21_501_888
        },
        async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
          const isSpoof = url.includes('spoof');
          if (isSpoof) spoofCalls++; else realCalls++;
          return calls.map(c => {
            if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
            if (c.method === 'eth_getCode') {
              const addr = String(c.params[0] ?? '').toLowerCase();
              seenCoreCodeTargets.add(addr);
              // 模拟即使存在通用 CREATE2 Multicall/Morpho，但缺少以太坊主网专属 apyUSD 核心合约代码
              if (isSpoof && addr === APYX_CONTRACTS.apyUsd.toLowerCase()) return { ok: true, result: '0x' };
              return { ok: true, result: '0x6080604052' };
            }
            if (c.method === 'eth_getBlockByNumber') {
              return { ok: true, result: { number: isSpoof ? '0x19bfcc0' : '0x14817c0', timestamp: freshTsHex } };
            }
            return { ok: true, result: '0x' };
          });
        },
      }),
    });

    // 不带 eth_chainId 的裸 eth_getBlockByNumber 同样触发第一层端点准入拦截
    const head = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(head.number, '0x14817c0');
    assert.equal(rpc.activeEndpointLabel(), 'mainnet-real');
    assert.equal(rpc.getHighWatermark(), 21_501_888);
    assert.ok(seenCoreCodeTargets.has(APYX_CONTRACTS.apyUsd.toLowerCase()));
    assert.ok(seenCoreCodeTargets.has(APYX_CONTRACTS.morphoBlue.toLowerCase()));

    const beforeSpoof = spoofCalls;
    await rpc.request('eth_getBlockByNumber', ['latest', false]);
    assert.equal(spoofCalls, beforeSpoof, '缺少主网核心合约代码的节点须进入 cooldown');
  }

  // 3) 失败路径：全部节点均非主网时 fail-closed 抛 RpcTransportError 且高水位保持 0
  {
    const allBad = createFailoverFlashLoopRpc({
      urls: ['https://base-l2', 'https://arb-l2'],
      now: () => nowMs,
      createClient: url => ({
        async request() { return { number: '0x1ab3f00', timestamp: freshTsHex }; },
        async batch(calls) {
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_chainId'
              ? (url.includes('base') ? '0x2105' : '0xa4b1')
              : { number: '0x1ab3f00', timestamp: freshTsHex },
          }));
        },
      }),
    });
    await assert.rejects(
      () => allBad.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
      ]),
      (err: unknown) => err instanceof RpcTransportError && /非以太坊主网/.test(err.message),
    );
    assert.equal(allBad.getHighWatermark(), 0);
  }
});

test('P2-18: mev/backrun.ts 模拟目标锁定 toQuantity(head.number)，head.number=22_000_000 时 blockTag 恒为 0x14fb180', async t => {
  // 手算真值：22_000_000 = 1*16^6 + 4*16^5 + 15*16^4 + 11*16^3 + 1*16^2 + 8*16 + 0 = 0x14fb180
  assert.equal('0x' + (22_000_000).toString(16), '0x14fb180');

  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-p2-18-'));
  const store = openMevStore(join(dir, MEV_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const [uniswap, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const poolAddr = '0x00000000000000000000000000000000feed0018';
  const p1: Pool = { id: poolAddr, address: poolAddr, factory: uniswap!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const p2: Pool = { id: '0x00000000000000000000000000000000feed0019', address: '0x00000000000000000000000000000000feed0019', factory: sushiV3!.address, kind: KIND_V3, token0: USDC, token1: WETH, feePpm: 500 };
  const cycle: Cycle = { id: `${p1.id}>${p2.id}`, start: WETH, hops: [{ pool: p1, tokenIn: WETH, tokenOut: USDC }, { pool: p2, tokenIn: USDC, tokenOut: WETH }] };
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [],
    profit: call => call.amountIn / 40n,
  });
  chain.state.block = 22_000_000;
  const clock = chain.state.timestamp * 1000;

  const observedBlockTags: Array<{ method: string; blockTag: unknown }> = [];
  const rpc = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as unknown;
      const items = Array.isArray(body) ? body : [body];
      for (const req of items as Array<{ method?: string; params?: unknown[] }>) {
        if (req.method === 'eth_call' || req.method === 'eth_estimateGas') {
          observedBlockTags.push({ method: req.method, blockTag: req.params?.[1] });
        }
      }
      return chain.fetchImpl(url, init);
    },
  });

  const backrunner = createMevShareBackrunner({
    rpc, store, chainId: ETH_CHAIN_ID, executor: EXECUTOR, operator: OPERATOR, privateKey: HOT_KEY, identityPrivateKey: ID_KEY,
    now: () => clock,
    sign: (...args) => signTransaction(...args),
    getHead: () => ({ number: 22_000_000, hash: '0x' + 'bb'.repeat(32), timestamp: chain.state.timestamp, baseFee: 500_000_000n }),
    getAccount: () => ({ head: 22_000_000, nonce: 0, balance: 2n * 10n ** 17n }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, mevShareEnabled: true, submitMode: 'bundle', minNetUsd: 1 }),
    getCycles: () => [cycle],
    getTokens: () => new Map([[WETH, { address: WETH, symbol: 'WETH', decimals: 18 }], [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }]]),
    getPrices: () => new Map([[WETH, 3_400 / 1e18], [USDC, 1 / 1e6]]),
    getUsable: () => new Set([p1.id, p2.id]),
    isLive: () => false,
    canSend: () => null,
    pathText: () => 'WETH -> USDC -> WETH',
    relayUrl: 'https://relay.flashbots.net',
  });

  // 模拟 RPC 节点最新块已推进到 N+1 = 22_000_001，但缓存 head 仍为 22_000_000
  chain.state.block = 22_000_001;
  const res = await backrunner.handleHint({
    hash: '0x' + '18'.repeat(32),
    txs: [],
    logs: [{ address: poolAddr, topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'], data: '0x' }],
    matchedAddresses: [poolAddr],
    matchedPoolIds: [],
    hasSwapTopic: true,
    mevGasPrice: null,
    gasUsed: null,
    receivedAt: clock,
  });
  assert.equal(res.attempted, true);
  assert.ok(observedBlockTags.some(x => x.method === 'eth_call'), '须观测到 eth_call');
  assert.ok(observedBlockTags.some(x => x.method === 'eth_estimateGas'), '须观测到 eth_estimateGas');
  for (const item of observedBlockTags) {
    assert.equal(item.blockTag, '0x14fb180', `${item.method} blockTag 须锁定为 0x14fb180 而非 latest`);
  }
});

test('P2-19: eth/node-stream.ts onConnected 任一订阅 sendJson 同步抛错时保持 http_fallback 与 lastError，绝不假在线', () => {
  for (const failOnSendIdx of [1, 2, 3] as const) {
    let sendCount = 0;
    class ThrowingSendWs implements WebSocketLike {
      readyState = 1;
      private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor(_url: string) {
        // 留待外部手动触发 open
      }
      addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void {
        let set = this.listeners.get(type);
        if (!set) { set = new Set(); this.listeners.set(type, set); }
        set.add(listener);
      }
      removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: unknown) => void): void {
        this.listeners.get(type)?.delete(listener);
      }
      send(_data: string): void {
        sendCount += 1;
        if (sendCount === failOnSendIdx) {
          this.readyState = 3;
          throw new Error(`WebSocket is already in CLOSING or CLOSED state (#${failOnSendIdx})`);
        }
      }
      close(): void {
        this.readyState = 3;
      }
      triggerOpen(): void {
        for (const fn of this.listeners.get('open') ?? []) fn({});
      }
    }

    let lastInstance: ThrowingSendWs | null = null;
    const WsCtor = class extends ThrowingSendWs {
      constructor(url: string) {
        super(url);
        lastInstance = this;
      }
    };

    const stream = createEthNodeStream({
      wsUrl: 'wss://eth-ws.example.invalid',
      WebSocketImpl: WsCtor,
      reconnectBackoffMs: [60_000],
      logFilter: { address: ['0x00000000000000000000000000000000feed0001'] },
      subscribePendingTx: true,
      onNewHead: () => undefined,
      onLog: () => undefined,
      onPendingTx: () => undefined,
    });
    try {
      stream.start();
      assert.ok(lastInstance);
      (lastInstance as ThrowingSendWs).triggerOpen();
      const st = stream.getStatus();
      assert.equal(st.state, 'http_fallback', `第 ${failOnSendIdx} 次 send 抛错后 state 不得被覆写为 connected`);
      assert.equal(st.connected, false, `第 ${failOnSendIdx} 次 send 抛错后 connected 必须为 false`);
      assert.ok(st.lastError && /发送订阅指令失败/.test(st.lastError), `第 ${failOnSendIdx} 次 send 抛错后须保留 lastError`);
      assert.equal(st.reconnectAttempts, 1);
    } finally {
      stream.stop();
    }
  }
});

test('P2-20: mev.sqlite 写锁繁忙致 live-stop 暂存回执期间，tradeRequestStatus 立即回退返回 accepted 且严格隔离 subject', async t => {
  // 1) 直接验证 mevStopReceipts.pendingStatus（含跨重启与补记库锁冲突 fail-closed）
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-audit-p2-20-unit-'));
    const file = join(dir, 'mev.sqlite');
    const primaryDb = new DatabaseSync(file);
    openDomainRequestJournal(primaryDb);
    let at = 1_800_000_000_500;
    let receipts = mevStopReceipts(file, () => at, () => {});
    let sideDb: DatabaseSync | undefined;
    t.after(() => {
      receipts.close();
      sideDb?.close();
      primaryDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const reqId = '11111111-2222-4333-8444-555555555555';
    const sessId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    primaryDb.exec('BEGIN IMMEDIATE');
    await receipts.stop({ requestId: reqId, subject: 'operator-a' }, sessId, () => ({ mode: 'observe' }), () => undefined);

    const hit = receipts.pendingStatus(reqId, 'operator-a');
    assert.equal(hit.state, 'accepted', '主库写锁未释放前 pendingStatus 应立即返回 accepted');
    if (hit.state === 'accepted') {
      assert.deepEqual(hit.receipt, { reference: { kind: 'mev-live-session', id: sessId }, acceptedAt: at });
      assert.deepEqual(hit.result, { state: 'available', value: { mode: 'observe' } });
    }
    assert.deepEqual(receipts.pendingStatus(reqId, 'operator-b'), { state: 'unknown' }, '异 subject 不得读取他人停止回执');
    assert.deepEqual(receipts.pendingStatus('99999999-2222-4333-8444-555555555555', 'operator-a'), { state: 'unknown' });

    // 模拟重启后从 mev-stop-retries.sqlite 懒加载读取（主库仍被锁）
    receipts.close();
    receipts = mevStopReceipts(file, () => at, () => {});
    const afterReopen = receipts.pendingStatus(reqId, 'operator-a');
    assert.equal(afterReopen.state, 'accepted', '重启后主库尚未补刷前仍可从补记库读回 accepted');

    // 补记库被 EXCLUSIVE 锁住且尚未加载时，fail-closed 返回 unavailable 而非误判 unknown
    receipts.close();
    sideDb = new DatabaseSync(join(dir, 'mev-stop-retries.sqlite'));
    sideDb.exec('BEGIN EXCLUSIVE');
    receipts = mevStopReceipts(file, () => at, () => {});
    assert.deepEqual(receipts.pendingStatus(reqId, 'operator-a'), { state: 'unavailable' });
    sideDb.exec('ROLLBACK');
    primaryDb.exec('ROLLBACK');
  }

  // 2) 通过 openMev 端到端验证 views.tradeRequestStatus('live-stop', requestId, subject) 回退与 current 状态投影
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-audit-p2-20-svc-'));
    let clock = 1_800_000_000_000;
    const execAddr = contractAddress(OPERATOR, 0);
    const chain = createFakeChain({
      executor: execAddr, owner: OWNER, operator: OPERATOR, now: () => clock, profit: () => null,
      tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }], pools: [],
    });
    chain.state.deployed = true;
    chain.state.nonce = 1;

    let stopped = false;
    writeWallet(dir, { privateKey: HOT_KEY, owner: OWNER, executor: execAddr, rpcUrl: 'http://127.0.0.1:8545' });
    const mev = openMev(
      {},
      dir,
      { fetchImpl: chain.fetchImpl, now: () => clock, pollMs: 5 },
      { log: () => {}, notify: () => {} },
    );
    const loopP = mev.loop({ stopped: () => stopped, pause: ms => new Promise(r => setTimeout(r, Math.min(ms, 5))) });
    let lockerDb: DatabaseSync | undefined;
    t.after(async () => {
      if (lockerDb?.isOpen) {
        try { lockerDb.exec('ROLLBACK'); } catch { /* ignore */ }
        lockerDb.close();
      }
      stopped = true;
      mev.shutdown();
      await loopP;
      rmSync(dir, { recursive: true, force: true });
    });

    for (let i = 0; i < 600; i++) {
      const s = mev.views.state() as { mode?: string; head?: unknown; verification?: { ok: boolean } };
      if (s.mode === 'observe' && s.head != null && s.verification?.ok === true) break;
      if (i === 20) chain.advance();
      await new Promise(r => setTimeout(r, 5));
    }

    const curState = mev.views.state() as { fault?: string | null; haltReason?: string | null };
    const startReqId = '22222222-3333-4444-8555-666666666666';
    const started = await mev.views.start(
      { requestId: startReqId, confirm: OPERATOR, fault: curState.fault ?? null, haltReason: curState.haltReason ?? null },
      'operator-a',
    ) as { mode: string };
    assert.equal(started.mode, 'live');
    const liveSession = (mev.views.state() as { liveSession: string | null }).liveSession;
    assert.ok(liveSession);

    // 对 mev.sqlite 加写锁，触发 live-stop 暂存回执
    lockerDb = new DatabaseSync(join(dir, MEV_FILE));
    lockerDb.exec('BEGIN IMMEDIATE');

    const stopReqId = '33333333-4444-4555-8666-777777777777';
    const stopRes = await mev.views.stop({ requestId: stopReqId, liveSession }, 'operator-a') as { mode: string };
    assert.equal(stopRes.mode, 'observe');

    const statusWhileLocked = await mev.views.tradeRequestStatus!('live-stop', stopReqId, 'operator-a');
    assert.equal(statusWhileLocked.state, 'accepted', 'mev.sqlite 写锁期间 tradeRequestStatus 必须回退返回 accepted');
    if (statusWhileLocked.state === 'accepted') {
      assert.equal(statusWhileLocked.receipt.reference.id, liveSession);
      assert.deepEqual(statusWhileLocked.result, {
        state: 'available',
        value: { mode: 'observe', current: 'inactive' },
      });
    }
    const statusWrongSubject = await mev.views.tradeRequestStatus!('live-stop', stopReqId, 'operator-b');
    assert.deepEqual(statusWrongSubject, { state: 'unknown' });

    lockerDb.exec('ROLLBACK');
    lockerDb.close();
    lockerDb = undefined;
  }
});

test('P2-21: chain-arb-ledger 地址已核实但买入量 < minDeposit（amount=50, minDeposit=100）保留 deposit=true 与最低充值量文案且扫描不计 failed', async t => {
  const start = 1_795_600_000_000;
  const signal = new AbortController().signal;
  let at = start;
  let recipientAddr = TEST_DEPOSIT;
  let minDeposit = '1000'; // fixture 中 amount='50' 约买 ~500 枚 ARB < minDeposit='1000'；若用 amount='5' 买 ~50 枚 < minDeposit='100'
  const now = () => at;
  const base = chainArbFixture(now);
  const ledger: GateDepositSource = {
    ...testGateLedger(now),
    async gateDepositProof(symbol, chain) {
      return { symbol, chain, at: now(), expiresAt: now() + 60_000, minDeposit };
    },
    gateDepositCurrent: proof => now() < proof.expiresAt,
    gateDepositRecipient: () => recipientAddr || undefined,
  };
  const market = createChainArbMarket({ fetchImpl: base, now });
  const service = withChainArbLedger(market, undefined, now, ledger, base);
  t.after(() => { market.closeChainArb(); service.close(); });

  // fixture 价格 ~0.10 USDT/ARB：amount='5' 税前买入约 50 ARB < minDeposit='100'
  minDeposit = '100';
  const lowQuery = {
    chain: 'arbitrum',
    symbol: 'ARB',
    address: ARB_ADDRESS,
    amount: '5',
    spotFeeBps: '10',
    perpFeeBps: '5',
    spotCosts: '0',
    perpCosts: '0',
    swapGas: 'auto',
  };
  const view = await service.chainArb(lowQuery, signal);
  assert.ok(view.dex.quantity > 0 && view.dex.quantity < 100, `买入量(${view.dex.quantity})须 < minDeposit(100)`);
  assert.equal(view.deposit, true, '地址与网络充值已核实时不得将 deposit 抹为 null');
  assert.deepEqual(view.spot, { error: '预计到账数量低于该网络最低充值量' });
  assert.deepEqual(view.perp, { error: '预计到账数量低于该网络最低充值量' });

  // 后台扫描下：已核实地址但买入量 < minDeposit 正常略过，不误计入 profile.failed
  const scanView = await service.scanChainArb({
    chain: 'arbitrum',
    amount: '5',
    spotFeeBps: '10',
    perpFeeBps: '5',
    spotCosts: '0',
    perpCosts: '0',
  }, 'p2-21-low', signal, true);
  assert.equal(scanView.checked, 1);
  assert.equal(scanView.failed, 0, '数量低于最低充值额不应计入扫描读取失败 failed');
  assert.deepEqual(scanView.rows, []);

  // 对照失败路径：地址未核实（空地址）时仍须抹除 deposit=null、报错 noRecipient 并计入 failed=1
  at += 2_000;
  recipientAddr = '';
  const unverified = await service.chainArb(lowQuery, signal);
  assert.equal(unverified.deposit, null);
  assert.ok('error' in unverified.spot && /未能核实当前账户在此链的实际充值地址/.test(unverified.spot.error));
  const failedScan = await service.scanChainArb({
    chain: 'arbitrum',
    amount: '5',
    spotFeeBps: '10',
    perpFeeBps: '5',
    spotCosts: '0',
    perpCosts: '0',
  }, 'p2-21-no-addr', signal, true);
  assert.equal(failedScan.checked, 1);
  assert.equal(failedScan.failed, 1);
});
