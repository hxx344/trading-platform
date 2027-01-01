// MEV 套利引擎（src/mev/engine.ts）对着替身节点（src/mev/fake-chain.ts）的全流程：观察、开始实盘的确认、先入库再发送、
// 按回执与 nonce 结清、结果不明不重发、过期后同 nonce 加价、连续回滚与外来 nonce 的熔断、重启恢复、预算与余额。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transaction } from 'ethers';
import { DEFAULT_MIDDLE_TOKENS, ETH_CHAIN_ID, FACTORIES, KIND_CURVE_STABLE, KIND_V2, KIND_V3, USDC, WETH, type FactoryInfo, type PoolKind, type TokenInfo } from '../src/mev/chain.ts';
import { AbiReader, abiEncode, addressOf, signTransaction } from '../src/mev/codec.ts';
import { cycleEdgeBps, tokenPricesUsd } from '../src/mev/cycles.ts';
import { DEADLINE_BLOCKS, FEE_FLOOR_WINDOW_MS, MAX_HEAD_LAG_SEC, MevError, REVERIFY_MS, RPC_DOWN_HALT_MS, createMevEngine } from '../src/mev/engine.ts';
import { createFakeChain, type FakeExecute, type FakePool } from '../src/mev/fake-chain.ts';
import { receiptHandoff } from '../src/mev/http.ts';
import { DEFAULT_SETTINGS, SettingsError, type Settings } from '../src/mev/risk.ts';
import { createRpc, RpcError, type FetchLike } from '../src/mev/rpc.ts';
import { EXPIRE_GRACE_BLOCKS, MISSING_LIMIT, RECEIPT_RECHECK_MS, sendRecorded, settleOpen } from '../src/mev/sender.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { BATCH_CHUNKS, MAX_TOKENS, MULTICALL_CHUNK, multicall, readPoolSnapshot, type Pool } from '../src/mev/pools.ts';
import { callData, selector } from '../src/mev/codec.ts';
import { POOL_CREATED_TOPICS } from '../src/mev/discovery.ts';
import type { WebSocketLike } from '../src/eth/node-stream.ts';

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(KEY), EXECUTOR = '0x00000000000000000000000000000000004d4556', OWNER = '0x000000000000000000000000000000000000b0b0';
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';
const TOKENS: TokenInfo[] = [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }, { address: AERO, symbol: 'AERO', decimals: 18 }];
const USD: Record<string, number> = { [WETH]: 3_400, [USDC]: 1, [AERO]: 1.1 };
// v0.131.0 的原始写入列。使用旧版的 UPDATE 与 upsert，以便 SQLite 观察到与实际降级一致的操作。
function legacyState(db: DatabaseSync, key: string, value: unknown, at: number) {
  db.prepare('INSERT INTO state(key,json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at')
    .run(key, JSON.stringify(value), at);
}
function legacySettle(db: DatabaseSync, hash: string, status: 'success' | 'reverted', at: number, block: number, fee: string, profit: string | null) {
  db.prepare('UPDATE transactions SET status=?,settled_at=?,block=?,fee_wei=?,profit=?,error=? WHERE hash=?')
    .run(status, at, block, fee, profit, null, hash);
}
const decimalsOf = (address: string): number => TOKENS.find(token => token.address === address)!.decimals;
const factoryNamed = (label: string): FactoryInfo => FACTORIES.find(factory => factory.label === label)!;
const uniswap = factoryNamed('Uniswap v3'), sushiV3 = factoryNamed('SushiSwap v3'), uniV2 = factoryNamed('Uniswap v2');
const TEST_SETTINGS: Settings = { ...DEFAULT_SETTINGS, submitMode: 'public_rpc', bribeShare: 0.3, minNetUsd: 0.3, dailyGasBudgetEth: 0.003, minWalletEth: 0.002 };

function makePools(includeAeroCycle = false): FakePool[] {
  let serial = 0;
  const pool = (factory: FactoryInfo, a: string, b: string, tier: bigint | undefined, fee: bigint, depthUsd: number, skew = 0): FakePool => {
    const [token0, token1] = a < b ? [a, b] : [b, a];
    const price = USD[token0]! / USD[token1]! * 10 ** (decimalsOf(token1) - decimalsOf(token0)) * (1 + skew);
    const reserve0 = depthUsd / USD[token0]! * 10 ** decimalsOf(token0);
    return { address: '0x' + (0xfeed0000 + ++serial).toString(16).padStart(40, '0'), factory, token0, token1, ...(tier === undefined ? {} : { tier }), fee, price,
      depth: factory.kind === KIND_V2 ? reserve0 : reserve0 * Math.sqrt(price) };
  };
  // 两个 WETH/USDC 池子之间留了约 32 个基点的价差。
  const pools = [pool(uniswap, WETH, USDC, 500n, 500n, 6_000_000), pool(sushiV3, WETH, USDC, 100n, 400n, 4_500_000, 0.0032), pool(uniV2, WETH, AERO, undefined, 30n, 1_400_000)];
  if (includeAeroCycle) pools.push(pool(uniswap, WETH, AERO, 500n, 500n, 900_000, 0.02));
  return pools;
}
/** 两跳环路的利润随输入先增后减，约在 5000 美元名义处最大（约 5 美元）。 */
const profitable = (call: FakeExecute): bigint | null => {
  if (call.pools.length !== 2) return null;
  const unit = 10 ** decimalsOf(call.start), notional = Number(call.amountIn) / unit * USD[call.start]!;
  const usd = notional * 0.0021 - notional ** 2 / 4_800_000;
  return usd > 0 ? BigInt(Math.floor(usd / USD[call.start]! * unit)) : null;
};

function setup(t: TestContext, options: { dir?: string; profit?: (call: FakeExecute) => bigint | null; pools?: FakePool[]; chainTokens?: TokenInfo[] } = {}) {
  let clock = Date.UTC(2026, 10, 25, 12);
  const now = () => clock;
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'tp-mev-engine-'));
  const engines = new Set<ReturnType<typeof createMevEngine>>();
  t.after(() => {
    for (const engine of engines) engine.close();
    if (!options.dir) rmSync(dir, { recursive: true, force: true });
  });
  const chain = createFakeChain({ executor: EXECUTOR, owner: OWNER, operator: OPERATOR, tokens: options.chainTokens ?? TOKENS, pools: options.pools ?? makePools(), now, profit: options.profit ?? profitable });
  chain.state.balance = 10n ** 16n;
  chain.state.baseFee = 5_000_000n;
  const logs: string[] = [], notices: string[] = [];
  const attempts = { signs: 0, broadcasts: 0 };
  const open = (privateKey = KEY) => {
    const store = openMevStore(join(dir, MEV_FILE));
    // 白名单已就绪：不去读默认的中间代币。
    if (!store.tokens().length) { for (const token of TOKENS) store.putToken(token, now()); store.writeState('seeded', true, now()); store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], now()); }
    if (!store.readState('settings')) store.writeState('settings', TEST_SETTINGS, now());
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const sendRpc = { ...rpc, request: (...args: Parameters<typeof rpc.request>) => { attempts.broadcasts++; return rpc.request(...args); } };
    const engine = createMevEngine({ store, rpc, sendRpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey,
      sign: (...args) => { attempts.signs++; return signTransaction(...args); },
      now, log: line => logs.push(line), notify: (_key, text) => { notices.push(text); } });
    engines.add(engine);
    return { store, engine, rpc };
  };
  const first = open();
  const close = (engine: typeof first.engine) => { engine.close(); engines.delete(engine); };
  /** 出若干个新区块（时钟每块走两秒），引擎处理一轮。 */
  const step = async (engine = first.engine, blocks = 1): Promise<void> => { clock += 2_000 * blocks; chain.advance(blocks); await engine.tick(); };
  return {
    ...first, chain, dir, logs, notices, attempts, step, open,
    advanceClock(ms: number): void { clock += ms; },
    close, closeFirst(): void { close(first.engine); },
    /** 核对合约并走到目录就绪。 */
    async ready(engine = first.engine): Promise<void> { await engine.verify(); await step(engine); await step(engine); },
    async goLive(engine = first.engine): Promise<void> { const seen = engine.views.state(); assert.deepEqual(await engine.views.start({ confirm: OPERATOR, fault: seen.fault, haltReason: seen.haltReason }), { mode: 'live' }); },
  };
}
const sends = (chain: ReturnType<typeof createFakeChain>): number => chain.state.calls.filter(method => method === 'eth_sendRawTransaction').length;
const rejectsWith = (code: string, status: number) => (error: unknown): boolean => error instanceof MevError && error.code === code && error.status === status;

/** Hold just the next node reply so another operator can act before that verification completes. */
function holdNextVerification(s: ReturnType<typeof setup>): (fail?: boolean) => void {
  const batch = s.rpc.batch;
  let release!: (fail?: boolean) => void;
  const held = new Promise<boolean | undefined>(resolve => { release = resolve; });
  s.rpc.batch = async (...args) => {
    s.rpc.batch = batch;
    const reply = await batch(...args);
    if (await held) throw new Error('测试节点暂不可读');
    return reply;
  };
  return release;
}

test('观察模式：发现并记录机会，不签名也不发送；合约核对通过', async t => {
  const s = setup(t);
  await s.ready();
  for (let i = 0; i < 3; i++) await s.step();
  const view = s.engine.views.state();
  assert.equal(view.mode, 'observe');
  assert.deepEqual(view.verification.ok, true);
  assert.equal(view.operator, OPERATOR);
  assert.equal(view.chainId, 1);
  assert.ok(view.directory.pools === 3 && view.directory.cycles > 0, '目录应含三个池子与若干环路');
  assert.ok(view.opportunities.length > 0 && view.opportunities.every(entry => entry.outcome === 'observed'), '应记录到观察到的机会');
  assert.ok(view.opportunities[0]!.netUsd > 0.3);
  assert.equal(sends(s.chain), 0);
  assert.equal(s.store.recentTxs(10).length, 0);
  assert.ok(view.wallet && view.wallet.eth === 0.01 && view.wallet.nonce === 0);
  assert.ok(view.tokens.some(token => token.symbol === 'WETH' && token.start && token.priceUsd !== null && Math.abs(token.priceUsd - 3_400) < 40));
  // 序列化给页面时不含私钥，也没有 bigint。
  const text = JSON.stringify(view);
  assert.ok(!text.includes(KEY.slice(2)));
});

test('没有盈利的档位时不记录机会，环路进入冷却', async t => {
  const s = setup(t, { profit: () => null });
  await s.ready();
  await s.step();
  const simulated = s.engine.views.state().counters.simulated;
  assert.ok(simulated > 0);
  await s.step();
  assert.equal(s.engine.views.state().counters.simulated, simulated, '冷却期内不再模拟同一条环路');
  assert.equal(s.engine.views.state().opportunities.length, 0);
});

test('开始实盘须带热钱包地址确认；发送一笔、等结论、上链成功后结清并继续', async t => {
  const s = setup(t);
  await s.ready();
  await assert.rejects(async () => s.engine.views.start({}), rejectsWith('confirm_required', 400));
  await assert.rejects(async () => s.engine.views.start({ confirm: OWNER }), rejectsWith('confirm_required', 400));
  assert.equal(s.engine.isLive(), false);
  await s.goLive();
  assert.ok(s.notices.some(text => text.includes('开始实盘')));
  await s.step();
  assert.equal(sends(s.chain), 1, '一个区块只发一笔');
  const [stored] = s.store.recentTxs(10);
  assert.ok(stored && stored.status === 'sent' && stored.nonce === 0);
  const parsed = Transaction.from(stored!.raw);
  assert.equal(parsed.hash, stored!.hash);
  assert.equal(parsed.from?.toLowerCase(), OPERATOR);
  assert.equal(parsed.to?.toLowerCase(), EXECUTOR);
  assert.equal(parsed.chainId, 1n);
  assert.equal(parsed.value, 0n);
  assert.ok(parsed.gasLimit <= BigInt(DEFAULT_SETTINGS.maxGasLimit));
  // V2 execute(Hop[], ExecParams): word 1=flashSource, word 2=amountIn, word 3=minProfit, word 4=bribeWei, word 5=bribeBps, word 6=deadlineBlock
  const args = new AbiReader('0x' + parsed.data.slice(10));
  assert.equal(args.uint(192), BigInt(s.chain.state.block + DEADLINE_BLOCKS));
  assert.equal(Number(args.uint(192)), stored!.deadlineBlock);
  assert.ok(args.uint(96) > 0n && args.uint(96) <= stored!.expectedProfit);
  // 上一笔没有结论之前不发下一笔。
  await s.step();
  assert.equal(sends(s.chain), 1);
  s.chain.mine(stored!.hash, 'success', { profit: stored!.expectedProfit });
  await s.step();
  const settled = s.store.recentTxs(10).find(tx => tx.hash === stored!.hash)!;
  assert.equal(settled.status, 'success');
  assert.equal(settled.profit, stored!.expectedProfit);
  assert.ok(settled.feeWei !== null && settled.feeWei > 0n);
  assert.equal(sends(s.chain), 2, '结清后的同一轮里可以发下一笔');
  assert.equal(s.store.openTxs()[0]!.nonce, 1);
  const view = s.engine.views.state();
  assert.equal(view.mode, 'live');
  assert.equal(view.today.success, 1);
  assert.ok(view.today.gasSpentEth > 0 && view.today.reservedEth > 0);
  assert.ok(view.transactions.some(tx => tx.status === 'success' && tx.profit !== null));
  // 用户停止：回到观察，未结清的照常核对。
  assert.deepEqual(s.engine.views.stop(), { mode: 'observe' });
  s.chain.mine(s.store.openTxs()[0]!.hash, 'reverted');
  await s.step();
  assert.equal(s.store.openTxs().length, 0);
  assert.equal(sends(s.chain), 2);
  assert.equal(s.engine.views.state().today.reverted, 1);
});

test('以太坊主网回执未最终确认时跨重启保留预算，最终确认后只结算一次并计入 bribeWei', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const [tx] = s.store.openTxs();
  assert.ok(tx);
  s.chain.state.finalized = s.chain.state.block - 1;
  s.chain.state.finalizedNonce = 0;
  s.chain.mine(tx.hash, 'success', { profit: 4n * 10n ** 15n, bribeWei: 1n * 10n ** 15n });
  s.engine.views.stop();
  await s.step();
  const receipt = s.chain.state.receipts.get(tx.hash)!;
  s.closeFirst();
  const restored = s.open();
  await s.step(restored.engine);
  assert.equal(restored.store.openTxs()[0]?.hash, tx.hash);
  assert.equal(restored.store.openTxs()[0]?.receiptStatus, 'success');
  assert.equal(restored.engine.views.state().today.reservedEth, Number(tx.worstCostWei) / 1e18);
  assert.equal(restored.engine.views.state().today.success, 0);
  s.chain.state.finalized = null;
  s.chain.state.finalizedNonce = null;
  await s.step(restored.engine);
  await s.step(restored.engine);
  assert.equal(restored.store.openTxs().length, 0);
  assert.equal(restored.store.settledSince(0).feeWei, receipt.gasUsed * receipt.gasPrice);
  assert.equal(restored.store.settledSince(0).bribeWei, 1n * 10n ** 15n);
  assert.equal(restored.engine.views.state().today.success, 1);
  assert.equal(restored.engine.views.state().today.bribeEth, 0.001);
});

test('发送结果不明时不重发；过期后在同一个 nonce 上加价重发，先上链的一笔成功，另一笔记为被替换', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.chain.state.send = 'drop';
  await s.step();
  const [first] = s.store.recentTxs(10);
  assert.ok(first && first.status === 'unknown' && first.error);
  const before = sends(s.chain);
  s.chain.state.send = 'accept';
  for (let i = 0; i < 3; i++) await s.step();
  assert.equal(sends(s.chain), before, '结果不明的交易不重发，也不发新的');
  assert.equal(s.engine.isLive(), true);
  // 截止区块过去 EXPIRE_GRACE_BLOCKS 之后记为过期，同一轮里在同一个 nonce 上加价发新的一笔。
  await s.step(s.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  const txs = s.store.recentTxs(10);
  assert.equal(txs.length, 2);
  const second = txs.find(tx => tx.hash !== first!.hash)!;
  assert.equal(txs.find(tx => tx.hash === first!.hash)!.status, 'expired');
  assert.equal(second.nonce, first!.nonce);
  assert.equal(second.status, 'sent');
  assert.ok(second.maxFeePerGas * 100n >= first!.maxFeePerGas * 125n && second.maxPriorityFeePerGas * 100n >= first!.maxPriorityFeePerGas * 125n, '替换交易两项费用都至少加 25%');
  s.chain.mine(second.hash, 'success', { profit: 5n });
  await s.step();
  const after = s.store.recentTxs(10);
  assert.equal(after.find(tx => tx.hash === second.hash)!.status, 'success');
  assert.equal(after.find(tx => tx.hash === first!.hash)!.status, 'replaced');
});

test('短重组与重启：撤回旧回执的预留和利润，原 nonce 能重新替换并最终结清', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const first = s.store.openTxs()[0]!;
  const minedAt = s.chain.state.block;
  s.chain.state.finalized = minedAt - 1;
  s.chain.state.finalizedNonce = 0;
  s.chain.mine(first.hash, 'success', { profit: 19n });
  await s.step();
  assert.equal(s.store.maxMinedNonce(), null);
  assert.equal(s.store.settledSince(0).success, 0);
  assert.equal(s.store.openTxs().find(tx => tx.hash === first.hash)?.blockHash, s.chain.state.receipts.get(first.hash)?.blockHash);
  assert.deepEqual(s.store.openTxs().map(tx => tx.nonce), [0, 1]);
  s.closeFirst();
  const again = s.open();
  s.chain.state.blockHashes.set(minedAt, '0x' + 'ab'.repeat(32));
  s.chain.state.receipts.delete(first.hash);
  s.chain.state.nonce = 0;
  await s.ready(again.engine);
  const orphan = again.store.openTxs().find(tx => tx.hash === first.hash)!;
  assert.equal(orphan.receiptStatus, null);
  assert.equal(orphan.feeWei, null);
  assert.ok(again.engine.views.state().today.reservedEth > 0);
  await s.goLive(again.engine);
  await s.step(again.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 2);
  const replacement = again.store.openTxs().find(tx => tx.hash !== first.hash && tx.nonce === 0)!;
  assert.ok(replacement);
  s.chain.mine(replacement.hash, 'success', { profit: 7n });
  s.chain.state.finalized = null; s.chain.state.finalizedNonce = null;
  await s.step(again.engine);
  assert.equal(again.store.recentTxs(20).find(tx => tx.hash === first.hash)?.status, 'replaced');
  assert.deepEqual([...again.store.settledSince(0).profits.values()], [7n]);
});

test('旧账本的孤块成交可在最终区块证明 nonce 未被使用后恢复', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  s.engine.views.stop();
  const first = s.store.openTxs()[0]!;
  s.store.settleTx(first.hash, 'success', first.createdAt, { block: s.chain.state.block, profit: 8n, feeWei: 3n });
  assert.equal(s.store.maxMinedNonce(), 0);
  await s.step();
  assert.equal(s.store.maxMinedNonce(), null);
  assert.equal(s.store.openTxs()[0]?.hash, first.hash);
  assert.equal(s.store.settledSince(0).feeWei, 0n);
});

test('旧账本逐原哈希复核：nonce 已用时，规范链可能是本笔回滚或另一笔替换', async t => {
  for (const replaced of [false, true]) {
    const s = setup(t);
    await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
    const tx = s.store.openTxs()[0]!;
    const nextHash = '0x' + 'ab'.repeat(32);
    if (replaced) {
      s.store.recordTx({ ...tx, hash: nextHash });
      s.store.settleTx(nextHash, 'replaced', tx.createdAt);
    }
    s.store.settleTx(tx.hash, 'success', tx.createdAt, { block: s.chain.state.block, profit: 73n, feeWei: 6n });
    s.chain.mine(replaced ? nextHash : tx.hash, 'reverted');
    s.closeFirst();
    const again = s.open();
    await s.step(again.engine);
    assert.equal(again.store.recentTxs(10).find(row => row.hash === tx.hash)?.status, replaced ? 'replaced' : 'reverted');
    assert.equal(again.store.settledSince(0).success, 0);
    assert.equal(again.store.settledSince(0).reverted, 1);
    assert.equal(again.engine.views.state().consecutiveReverts, 1);
    assert.equal(again.store.hasLegacyReceipts(), false);
  }
});

test('升级时同 nonce 已有 16 条过期替换，观察模式仍推进更早的旧账核对', async t => {
  const s = setup(t);
  await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
  const first = s.store.openTxs()[0]!;
  s.chain.mine(first.hash, 'success');
  s.store.settleTx(first.hash, 'success', first.createdAt, { block: s.chain.state.block, profit: 0n });
  for (let i = 1; i <= 16; i++) {
    const hash = '0x' + i.toString(16).padStart(64, '0');
    s.store.recordTx({ ...first, hash, nonce: 1, deadlineBlock: 900 });
    s.store.expireTx(hash);
  }
  await s.step();
  assert.equal(s.store.hasLegacyReceipts(), false);
  assert.equal(s.store.openTxs().length, 16);
  await s.goLive();
});

test('回执乱序时按规范 nonce 计算连续回滚，迟到的旧成功不能重置新计数', async t => {
  const s = setup(t);
  await s.ready(); s.engine.views.settings({ settings: { ...TEST_SETTINGS, maxConsecutiveReverts: 2 } });
  await s.goLive(); await s.step();
  const first = s.store.openTxs()[0]!;
  s.chain.state.finalized = s.chain.state.block - 1; s.chain.state.finalizedNonce = 0;
  s.chain.mine(first.hash, 'success');
  await s.step();
  const second = s.store.openTxs().find(tx => tx.nonce === 1)!;
  s.chain.mine(second.hash, 'reverted');
  const missing = s.chain.state.receipts.get(first.hash)!;
  s.chain.state.receipts.delete(first.hash);
  s.chain.state.finalized = null; s.chain.state.finalizedNonce = null;
  await s.step();
  assert.equal(s.store.settledSince(0).reverted, 0);
  s.chain.state.receipts.set(first.hash, missing);
  await s.step();
  assert.equal(s.engine.views.state().consecutiveReverts, 1);
  const third = s.store.openTxs().find(tx => tx.nonce === 2)!;
  s.chain.mine(third.hash, 'reverted');
  await s.step();
  assert.equal(s.engine.isLive(), false);
  assert.equal(sends(s.chain), 3);
  s.closeFirst();
  assert.equal(s.open().engine.views.state().consecutiveReverts, 2);
});

test('短重组把前两笔改为回滚，后续成功同轮或次轮确认都不能盖过已触发的熔断', async t => {
  for (const split of [false, true]) {
    const s = setup(t);
    await s.ready(); s.engine.views.settings({ settings: { ...TEST_SETTINGS, maxConsecutiveReverts: 2 } });
    await s.goLive(); await s.step();
    const tx = (nonce: number) => s.store.openTxs().find(row => row.nonce === nonce)!;
    s.chain.state.finalized = s.chain.state.block - 1; s.chain.state.finalizedNonce = 0;
    const first = tx(0); s.chain.mine(first.hash, 'success'); await s.step();
    const second = tx(1); s.chain.mine(second.hash, 'success'); await s.step();
    const third = tx(2); s.chain.mine(third.hash, 'success');
    for (const item of [first, second]) {
      const receipt = s.chain.state.receipts.get(item.hash)!;
      receipt.blockHash = '0x' + (90 + item.nonce).toString(16).repeat(32);
      s.chain.state.blockHashes.set(receipt.block, receipt.blockHash);
      s.chain.state.transactions.get(item.hash)!.blockHash = receipt.blockHash;
      receipt.status = 'reverted';
    }
    if (split) {
      s.chain.state.finalized = s.chain.state.receipts.get(first.hash)!.block; s.chain.state.finalizedNonce = 1;
      await s.step(); assert.equal(s.engine.views.state().consecutiveReverts, 1);
    }
    s.chain.state.finalized = null; s.chain.state.finalizedNonce = null;
    await s.step();
    assert.deepEqual(s.store.revertRuns(), { tail: 0, peak: 2 });
    assert.match(s.engine.views.state().haltReason ?? '', /连续 2 笔/);
    assert.equal(s.engine.isLive(), false); assert.equal(sends(s.chain), 3);
    await s.step(); assert.equal(sends(s.chain), 3);
    s.closeFirst();
    const again = s.open(); await s.ready(again.engine);
    assert.match(again.engine.views.state().haltReason ?? '', /连续 2 笔/);
    await s.goLive(again.engine); assert.deepEqual(again.store.revertRuns(), { tail: 0, peak: 0 });
    await s.step(again.engine); assert.equal(sends(s.chain), 4);
  }
});

test('迟到的未决 nonce 隔开回滚段，规范结果补齐后跨原缺口连接；换钱包同毫秒从新台账起算', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
  const first = s.store.openTxs()[0]!, canonical = { block: 101, blockHash: '0x' + '12'.repeat(32), feeWei: 1n };
  const hashes = [first.hash, '0x' + 'a1'.repeat(32), '0x' + 'a2'.repeat(32)];
  for (let nonce = 1; nonce < hashes.length; nonce++) s.store.recordTx({ ...first, nonce, hash: hashes[nonce]! });
  s.store.settleTx(hashes[0]!, 'reverted', first.createdAt, canonical);
  s.store.settleTx(hashes[2]!, 'reverted', first.createdAt, canonical);
  assert.deepEqual(s.store.revertRuns(), { tail: 1, peak: 1 });
  s.store.settleTx(hashes[1]!, 'reverted', first.createdAt, canonical);
  assert.deepEqual(s.store.revertRuns(), { tail: 3, peak: 3 });
  s.store.writeState('revertResetNonce', 2, first.createdAt);
  s.store.recordTx({ ...first, nonce: 3, hash: '0x' + 'a3'.repeat(32) });
  s.store.settleTx('0x' + 'a3'.repeat(32), 'reverted', first.createdAt, canonical);
  s.store.settleTx(hashes[0]!, 'success', first.createdAt, canonical);
  assert.deepEqual(s.store.revertRuns(), { tail: 1, peak: 1 }, '迟到的旧单不越过人工启动检查点');
  s.closeFirst();
  const next = s.open('0x' + '11'.repeat(32));
  assert.deepEqual(next.store.revertRuns(), { tail: 0, peak: 0 });
  assert.equal(next.store.maxMinedNonce(), null);
  const newHash = '0x' + 'b1'.repeat(32);
  next.store.recordTx({ ...first, hash: newHash });
  next.store.settleTx(newHash, 'reverted', first.createdAt, canonical);
  assert.deepEqual(next.store.revertRuns(), { tail: 1, peak: 1 });
});

test('旧 nonce 的大量替换与多高度回执在限批节点分别拆批，中间任何一批失败都不部分记账', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
  const first = s.store.openTxs()[0]!, hash = (i: number) => '0x' + i.toString(16).padStart(64, '0');
  s.store.settleTx(first.hash, 'success', first.createdAt, { block: s.chain.state.block, feeWei: 1n });
  for (let i = 1; i <= 47; i++) {
    s.store.recordTx({ ...first, hash: hash(i) });
    s.store.settleTx(hash(i), 'replaced', first.createdAt);
  }
  s.chain.mine(hash(47), 'reverted');
  for (let nonce = 1; nonce <= 22; nonce++) {
    s.store.recordTx({ ...first, nonce, hash: hash(100 + nonce) });
    s.chain.advance(); s.chain.mine(hash(100 + nonce), 'success');
  }
  let down: 'receipt' | 'block' | null = 'receipt';
  const widths: number[] = [];
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: async (url, init) => {
    const items = JSON.parse(String(init.body)) as { method: string }[];
    widths.push(items.length);
    if (items.length > 25) return new Response('batch limit', { status: 400 });
    if (down === 'receipt' && items.every(item => item.method === 'eth_getTransactionReceipt')
      || down === 'block' && items.every(item => item.method === 'eth_getBlockByNumber')) return new Response('incomplete batch', { status: 503 });
    return s.chain.fetchImpl(url, init);
  } });
  const before = s.store.recentTxs(100);
  for (const phase of ['receipt', 'block'] as const) {
    down = phase; await assert.rejects(settleOpen(rpc, s.store, OPERATOR, first.createdAt), /503/);
    assert.deepEqual(s.store.recentTxs(100), before); assert.ok(s.store.hasLegacyReceipts());
  }
  down = null; await settleOpen(rpc, s.store, OPERATOR, first.createdAt);
  assert.equal(s.store.hasLegacyReceipts(), false); assert.equal(s.store.openTxs().length, 0);
  assert.deepEqual(s.store.txTotals(), { replaced: 47, reverted: 1, success: 22 });
  assert.ok(Math.max(...widths) <= 20);
});

test('UTC 午夜之后补全的回执会更新原交易日汇总，重启后不丢失或重复投递', async t => {
  const s = setup(t);
  s.advanceClock(12 * 3_600_000 - 20_000);
  await s.ready();
  await s.goLive();
  await s.step();
  const first = s.store.openTxs()[0]!;
  s.chain.mine(first.hash, 'success');
  await s.step();
  const second = s.store.openTxs()[0]!;
  s.chain.state.finalized = s.chain.state.block - 1;
  s.chain.state.finalizedNonce = 1;
  s.chain.mine(second.hash, 'reverted');
  s.engine.views.stop();
  await s.step(s.engine, 7);
  const reports = () => s.notices.filter(text => text.includes('日汇总'));
  assert.match(reports()[0]!, /2026-11-25.*成功 1、回滚 0/);
  s.closeFirst();
  s.chain.state.finalized = null;
  s.chain.state.finalizedNonce = null;
  const again = s.open();
  await s.step(again.engine);
  await s.step(again.engine);
  assert.equal(reports().length, 2);
  assert.match(reports()[1]!, /汇总更新.*2026-11-25.*成功 1、回滚 1/);
  assert.equal(again.engine.views.state().today.reverted, 0);
});

test('已有新版日报表后回退旧版：午夜前再次升级照报原日，旧版已报告的日期只在新增结算后更正一次', async t => {
  for (const previouslyReported of [false, true]) {
    const s = setup(t); await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
    const first = s.store.openTxs()[0]!, extra = '0x' + 'dc'.repeat(32);
    const day = Date.UTC(2026, 10, 25), nextDay = day + 86_400_000;
    s.store.recordTx({ ...first, hash: extra, nonce: 1 });
    s.chain.mine(first.hash, 'success');
    const receipt = s.chain.state.receipts.get(first.hash)!;
    const fee = String(receipt.gasUsed * receipt.gasPrice);
    // v0.131.0 只写这些交易字段和 summaryDay，不会更新已存在的 daily_reports 表。
    function oldSettlement(hash: string, status: 'success' | 'reverted') {
      const db = new DatabaseSync(join(s.dir, MEV_FILE));
      try {
        legacySettle(db, hash, status, first.createdAt, receipt.block, fee, status === 'success' ? '0' : null);
      } finally { db.close(); }
    }
    function oldDate(value: number) {
      const db = new DatabaseSync(join(s.dir, MEV_FILE));
      try { legacyState(db, 'summaryDay', value, value); } finally { db.close(); }
    }
    s.closeFirst();
    oldDate(day);
    oldSettlement(first.hash, 'success');
    if (previouslyReported) oldDate(nextDay);
    if (previouslyReported) { s.advanceClock(12 * 3_600_000); s.chain.advance(21_600); }
    const upgraded = s.open();
    await s.step(upgraded.engine);
    const reports = () => s.notices.filter(text => text.includes('日汇总'));
    assert.deepEqual(reports(), []);
    if (!previouslyReported) {
      await s.step(upgraded.engine, 21_600);
      assert.equal(reports().length, 1); assert.match(reports()[0]!, /日汇总】2026-11-25.*成功 1、回滚 0/);
    }
    const restarted = s.open();
    await s.step(restarted.engine);
    assert.equal(reports().length, previouslyReported ? 0 : 1);
    // 再次回退期间旧程序补了一笔同日成交。此前已投递的日报需要更正。
    if (!previouslyReported) oldDate(nextDay);
    s.chain.state.receipts.set(extra, { ...receipt, status: 'reverted' });
    s.chain.state.transactions.set(extra, { ...s.chain.state.transactions.get(first.hash)!, hash: extra, nonce: '0x1' });
    s.chain.state.nonce = 2;
    oldSettlement(extra, 'reverted');
    const corrected = s.open();
    await s.step(corrected.engine);
    assert.match(reports().at(-1)!, /日汇总更新】2026-11-25.*成功 1、回滚 1/);
    await s.step(s.open().engine);
    assert.equal(reports().length, previouslyReported ? 1 : 2);
  }
});

test('回退旧版结算观察回执：同高度同状态也要最终证明，孤块不入最终账', async t => {
  for (const previousSchema of [false, true]) {
    const s = setup(t); await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
    const tx = s.store.openTxs()[0]!;
    s.chain.state.finalized = s.chain.state.block - 1;
    s.chain.state.finalizedNonce = 0;
    s.chain.mine(tx.hash, 'success');
    const receipt = s.chain.state.receipts.get(tx.hash)!;
    await s.step();
    assert.equal(s.store.openTxs()[0]!.blockHash, receipt.blockHash);
    s.closeFirst();
    const db = new DatabaseSync(join(s.dir, MEV_FILE));
    try {
      if (previousSchema) {
        // 早期新版曾写观察区块哈希，但没有独立的最终确认字段。
        db.exec('DROP TRIGGER legacy_summary_first; DROP TRIGGER legacy_summary_coverage; DROP INDEX transactions_unverified; ALTER TABLE transactions DROP COLUMN receipt_final;');
      }
      legacySettle(db, tx.hash, 'success', tx.createdAt, receipt.block, String(receipt.gasUsed * receipt.gasPrice), '0');
    } finally { db.close(); }
    const restored = s.open();
    assert.ok(restored.store.hasLegacyReceipts());
    assert.equal(restored.store.hasMinedNonce(0), false);
    assert.equal(restored.store.settledSince(0).success, 0);
    await s.step(restored.engine);
    assert.equal(restored.store.openTxs()[0]?.hash, tx.hash);
    assert.equal(restored.store.settledSince(0).success, 0);
    receipt.status = 'reverted'; receipt.gasUsed = receipt.gasUsed + 100n; receipt.blockHash = '0x' + 'ad'.repeat(32);
    s.chain.state.blockHashes.set(receipt.block, receipt.blockHash);
    s.chain.state.transactions.get(tx.hash)!.blockHash = receipt.blockHash;
    s.chain.state.finalized = null; s.chain.state.finalizedNonce = null;
    await s.step(restored.engine);
    const verified = restored.store.recentTxs(1)[0]!;
    assert.deepEqual([verified.status, verified.blockHash, verified.feeWei], ['reverted', receipt.blockHash, receipt.gasUsed * receipt.gasPrice]);
    assert.deepEqual(restored.store.revertRuns(), { tail: 1, peak: 1 });
    const reopening = s.open();
    assert.equal(reopening.store.hasLegacyReceipts(), false);
    const reads = s.chain.state.calls.filter(method => method === 'eth_getTransactionReceipt').length;
    await s.step(reopening.engine);
    assert.equal(s.chain.state.calls.filter(method => method === 'eth_getTransactionReceipt').length, reads);
  }
});

test('旧版午夜已报告新版 A 与旧版 B 时再次升级不会重复，晚到的同日费用仍更正', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
  const a = s.store.openTxs()[0]!, b = '0x' + 'b8'.repeat(32), late = '0x' + 'c8'.repeat(32);
  s.chain.mine(a.hash, 'success'); await s.step();
  const day = Date.UTC(2026, 10, 25), nextDay = day + 86_400_000;
  assert.deepEqual(s.store.dueReports(nextDay).map(row => ({ ...row })), [{ day, revision: 1, reported: 0 }]);
  s.store.recordTx({ ...a, hash: b, nonce: 1 });
  s.store.recordTx({ ...a, hash: late, nonce: 2 });
  s.chain.mine(b, 'success');
  s.chain.mine(late, 'reverted');
  const br = s.chain.state.receipts.get(b)!;
  const lateReceipt = s.chain.state.receipts.get(late)!;
  s.chain.state.receipts.delete(late);
  s.closeFirst();
  const db = new DatabaseSync(join(s.dir, MEV_FILE));
  try {
    legacyState(db, 'summaryDay', day, day);
    legacySettle(db, b, 'success', a.createdAt, br.block, String(br.gasUsed * br.gasPrice), '0');
    legacyState(db, 'summaryDay', nextDay, nextDay);
  } finally { db.close(); }
  const again = s.open();
  s.advanceClock(12 * 3_600_000); s.chain.advance(21_600); await s.step(again.engine);
  const reports = () => s.notices.filter(text => text.includes('日汇总'));
  assert.deepEqual(reports(), []);
  assert.equal(again.store.settledSince(day, nextDay).success, 2);
  s.chain.state.receipts.set(late, lateReceipt);
  await s.step(again.engine);
  assert.equal(reports().length, 1); assert.match(reports()[0]!, /日汇总更新】2026-11-25.*成功 2、回滚 1/);
  await s.step(s.open().engine); assert.equal(reports().length, 1);
});

function walletTx(key: string, nonce: number, at: number) {
  const signed = signTransaction({ chainId: ETH_CHAIN_ID, nonce: BigInt(nonce), maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gasLimit: 21_000n, to: EXECUTOR, value: 0n, data: '0x' }, key);
  return { ...signed, nonce, createdAt: at, deadlineBlock: 25, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, worstCostWei: 42_000n, opportunityId: null, start: WETH, path: '', expectedProfit: 0n };
}

const BEIJING_DAY = Date.UTC(2026, 10, 24, 16);
/** 直接写入一笔已核对规范链的终态交易，createdAt 与 settledAt 相同。 */
function putSettled(s: ReturnType<typeof setup>, nonce: number, status: 'success' | 'reverted', at: number, detail: { start?: string; feeWei?: bigint | null; profit?: bigint | null; bribeWei?: bigint; final?: boolean }): void {
  const tx = { ...walletTx(KEY, nonce, at), start: detail.start ?? WETH };
  s.store.recordTx(tx);
  s.store.settleTx(tx.hash, status, at, {
    block: 100, ...(detail.final === false ? {} : { blockHash: '0x' + 'cd'.repeat(32) }),
    feeWei: detail.feeWei === undefined ? 0n : detail.feeWei, profit: detail.profit ?? null, bribeWei: detail.bribeWei ?? null,
  });
}
const near = (actual: number | null, expected: number): void => {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-6, `${actual} 应约等于 ${expected}`);
};

test('当日净额按北京日统计全部结清交易：超过 60 笔不漏，成功扣 Gas 不重复扣贿赂，回滚计亏损', async t => {
  const s = setup(t);
  await s.ready();
  const price = s.engine.views.state().tokens.find(token => token.address === WETH)!.priceUsd!;
  const fee = 10n ** 14n;
  putSettled(s, 0, 'reverted', BEIJING_DAY, { feeWei: 10n ** 17n });
  putSettled(s, 1, 'success', BEIJING_DAY + 1, { start: USDC, feeWei: fee, profit: 7_000_000n });
  for (let i = 0; i < 70; i++) putSettled(s, 2 + i, 'success', BEIJING_DAY + 60_000 + i, { feeWei: fee, profit: 10n ** 15n, bribeWei: 9n * 10n ** 15n });
  const view = s.engine.views.state();
  assert.equal(view.transactions.length, 60);
  assert.ok(view.transactions.every(tx => tx.status === 'success' && tx.symbol === 'WETH'), '最早的回滚与 USDC 成交已不在近期列表');
  assert.equal(view.dailyLoss.dayStartMs, BEIJING_DAY);
  assert.equal(view.dailyLoss.complete, true);
  assert.equal(view.dailyLoss.note, null);
  near(view.dailyLoss.netUsd, 7 + (70 * 0.001 - 0.1 - 71 * 0.0001) * price);
  assert.ok(view.dailyLoss.netUsd! < 0);
});

test('当日净额在北京零点换日，不受 UTC today 口径影响', async t => {
  const s = setup(t);
  await s.ready();
  const price = s.engine.views.state().tokens.find(token => token.address === WETH)!.priceUsd!;
  const nextDay = BEIJING_DAY + 86_400_000;
  putSettled(s, 0, 'reverted', BEIJING_DAY - 1, { feeWei: 10n ** 18n });
  putSettled(s, 1, 'reverted', BEIJING_DAY, { feeWei: 10n ** 15n });
  putSettled(s, 2, 'reverted', nextDay - 1, { feeWei: 10n ** 15n });
  putSettled(s, 3, 'reverted', nextDay, { feeWei: 3n * 10n ** 15n });
  const before = s.engine.views.state();
  near(before.dailyLoss.netUsd, -0.002 * price);
  s.advanceClock(nextDay - before.checkedAt - 1);
  assert.equal(s.engine.views.state().dailyLoss.dayStartMs, BEIJING_DAY);
  s.advanceClock(1);
  const after = s.engine.views.state();
  assert.equal(after.dailyLoss.dayStartMs, nextDay);
  near(after.dailyLoss.netUsd, -0.003 * price);
  assert.equal(after.today.reverted, 2, 'today 仍从 UTC 零点起算');
});

test('当日净额：已上链但未最终确认的交易标不完整，已知亏损照计', async t => {
  const s = setup(t);
  await s.ready();
  putSettled(s, 0, 'reverted', BEIJING_DAY, { feeWei: 10n ** 15n });
  const tx = { ...walletTx(KEY, 1, BEIJING_DAY), start: WETH };
  s.store.recordTx(tx);
  const daily = () => s.engine.views.state().dailyLoss;
  assert.equal(daily().complete, true, '尚未上链的交易没有手续费');
  s.store.observeReceipt(tx.hash, 100, '0x' + 'cd'.repeat(32), 'success', 10n ** 15n, '等待最终确认');
  const waiting = daily();
  assert.equal(waiting.complete, false);
  assert.ok(waiting.netUsd! < 0);
  assert.match(waiting.note!, /1 笔交易已上链，等待最终确认/);
});

test('当日净额缺价格或缺金额时返回 null，不当作 0；无交易时为完整的 0', async t => {
  const s = setup(t);
  const daily = () => s.engine.views.state().dailyLoss;
  // 没有池子状态时重算价格，只剩 USDC 自身有价。
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, minNetUsd: 0.4 } });
  const priceOf = (address: string) => s.engine.views.state().tokens.find(token => token.address === address)!.priceUsd;
  assert.equal(priceOf(WETH), null);
  assert.equal(priceOf(USDC), 1);
  assert.deepEqual(daily(), { dayStartMs: BEIJING_DAY, netUsd: 0, complete: true, note: null });
  putSettled(s, 0, 'success', BEIJING_DAY, { start: USDC, feeWei: 1n, profit: 5_000_000n });
  assert.equal(daily().netUsd, null);
  assert.equal(daily().complete, false);
  assert.match(daily().note!, /WETH/);

  const priced = async (put: (s: ReturnType<typeof setup>) => void) => {
    const next = setup(t);
    await next.ready();
    putSettled(next, 0, 'reverted', BEIJING_DAY, { feeWei: 10n ** 15n });
    assert.equal(next.engine.views.state().dailyLoss.complete, true);
    put(next);
    return next.engine.views.state().dailyLoss;
  };
  const cases: [string, (s: ReturnType<typeof setup>) => void, RegExp][] = [
    ['利润代币没有价格', x => putSettled(x, 1, 'success', BEIJING_DAY, { start: '0x' + 'de'.repeat(20), profit: 1n }), /美元价格/],
    ['成功但没有利润事件', x => putSettled(x, 1, 'success', BEIJING_DAY, { profit: null }), /1 笔/],
    ['缺手续费', x => putSettled(x, 1, 'reverted', BEIJING_DAY, { feeWei: null }), /1 笔/],
    ['旧版回执待核对', x => putSettled(x, 1, 'reverted', BEIJING_DAY, { feeWei: 1n, final: false }), /尚未核对/],
  ];
  for (const [name, put, note] of cases) {
    const result = await priced(put);
    assert.equal(result.netUsd, null, name);
    assert.equal(result.complete, false, name);
    assert.match(result.note!, note, name);
  }
});

test('新版与旧版往返及直接升级旧库：同毫秒切换或时间回拨仍保留 C 的交易，排除 B 的 nonce 和熔断', t => {
  const bKey = '0x' + '22'.repeat(32), cKey = '0x' + '33'.repeat(32), c = addressOf(cKey), at = Date.UTC(2026, 10, 25, 12);
  for (const captured of [true, false]) for (const offset of [0, -60_000]) {
    const s = setup(t); s.closeFirst();
    const b = s.open(bKey), txB = walletTx(bKey, 18, at), txC = walletTx(cKey, 0, at + offset), pendingC = walletTx(cKey, 1, at + offset);
    b.store.recordTx(txB);
    const db = new DatabaseSync(join(s.dir, MEV_FILE));
    try {
      if (!captured) { db.exec("DROP TRIGGER mev_wallet_changed; DELETE FROM state WHERE key='identityTxScope'"); }
      if (captured) b.store.settleTx(txB.hash, 'reverted', at, { block: 22, blockHash: '0x' + 'aa'.repeat(32), feeWei: 1n });
      else legacySettle(db, txB.hash, 'reverted', at, 22, '1', null);
      b.store.writeState('revertResetNonce', 17, at); b.store.writeState('revertHalt', '旧钱包连续回滚', at);
      for (const [key, value] of [['consecutiveReverts', 0], ['fault', null], ['identityAt', at + offset], ['identity', c]] as const) legacyState(db, key, value, at + offset);
      if (captured) assert.deepEqual(b.store.readState('identityTxScope'), { owner: c, at: at + offset, row: 1 });
      b.store.recordTx(txC); legacySettle(db, txC.hash, 'success', at + offset, 24, '7', '0');
      b.store.recordTx(pendingC);
    } finally { db.close(); }
    const restored = s.open(cKey);
    assert.equal(restored.store.maxMinedNonce(), 0); assert.equal(restored.store.hasMinedNonce(18), false);
    assert.deepEqual(restored.store.legacyGroups().map(tx => tx.hash), [txC.hash]);
    assert.deepEqual(restored.store.openTxs().map(tx => tx.hash), [pendingC.hash]);
    assert.deepEqual(restored.store.revertRuns(), { tail: 0, peak: 0 });
    assert.equal(restored.store.readState('revertResetNonce'), -1); assert.equal(restored.engine.views.state().haltReason, null);
  }
});

test('无行号的旧钱包原始交易逐批核对，重启从已核对位置继续', async t => {
  const s = setup(t), cKey = '0x' + '33'.repeat(32), at = Date.UTC(2026, 10, 25, 12);
  const previous = walletTx(KEY, 28, at);
  s.store.recordTx(previous); s.store.settleTx(previous.hash, 'reverted', at, { block: 20, blockHash: '0x' + 'aa'.repeat(32), feeWei: 1n });
  const db = new DatabaseSync(join(s.dir, MEV_FILE));
  try {
    db.exec("DROP TRIGGER mev_wallet_changed; DELETE FROM state WHERE key='identityTxScope'");
    legacyState(db, 'identityAt', at, at); legacyState(db, 'identity', addressOf(cKey), at);
  } finally { db.close(); }
  for (let nonce = 0; nonce < 20; nonce++) { const tx = walletTx(cKey, nonce, at); s.store.recordTx(tx); s.store.settleTx(tx.hash, 'lost', at); }
  s.closeFirst();
  const first = s.open(cKey);
  assert.equal(first.store.readState<{ row: number }>('identityTxScope')?.row, 13); assert.equal(first.store.hasLegacyReceipts(), true);
  const next = s.open(cKey);
  assert.equal(next.store.readState<{ row: number }>('identityTxScope')?.row, 5);
  await s.step(next.engine);
  assert.equal(next.store.readState<{ row: number }>('identityTxScope')?.row, 1);
  assert.equal(next.store.hasLegacyReceipts(), false); assert.equal(next.store.maxMinedNonce(), null);
  assert.deepEqual(s.open(cKey).store.readState('identityTxScope'), next.store.readState('identityTxScope'));
});

test('替换费用按 nonce 取最大值；另一个 nonce 单独预留，实际余额不够时仍拦截', async t => {
  for (const [nonce, walletShort] of [[0, false], [1, false], [0, true]] as const) {
    const s = setup(t);
    await s.ready();
    await s.goLive();
    const old = 3_000_000_000_000_000n;
    if (walletShort) s.chain.state.balance = old - 1n;
    const hash = '0x' + '01'.repeat(32);
    s.store.recordTx({ hash, raw: '0x', nonce, deadlineBlock: 900, createdAt: Date.UTC(2026, 10, 25, 9), maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n, worstCostWei: old, start: WETH, expectedProfit: 1n, path: '', opportunityId: null });
    s.store.expireTx(hash);
    await s.step();
    assert.equal(sends(s.chain), nonce === 0 && !walletShort ? 1 : 0);
  }
});

test('节点拒绝发送：记为结果不明并等过期；连续拒绝到上限停实盘', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.chain.state.send = 'reject';
  for (let round = 0; round < 3; round++) {
    assert.equal(s.engine.isLive(), true);
    await s.step(s.engine, round === 0 ? 1 : DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  }
  assert.equal(s.engine.isLive(), false);
  assert.match(s.engine.views.state().haltReason ?? '', /连续 3 次(?:拒绝发送|确定性拒收)/);
  assert.ok(s.notices.some(text => text.includes('已停止实盘')));
});

test('MEV 恢复矩阵：过期熔断后重新确认，时钟回拨也只数新会话；旧哈希继续核对', async t => {
  const s = setup(t);
  await s.ready();
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, bribeShare: 0 } });
  await s.goLive();
  s.chain.state.send = 'drop';
  await s.step();
  for (let i = 0; i < 3; i++) await s.step(s.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  assert.match(s.engine.views.state().haltReason ?? '', /3 笔.*过期/);
  assert.equal(s.notices.filter(text => text.includes('已停止实盘')).length, 1);
  const previous = s.store.openTxs();
  assert.deepEqual(previous.map(tx => tx.status), ['expired', 'expired', 'expired']);
  assert.deepEqual(s.attempts, { signs: 3, broadcasts: 3 });

  s.advanceClock(-120_000);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR, haltReason: s.engine.views.state().haltReason }), rejectsWith('lagging', 409));
  await s.step(); // 时钟回拨后等节点给出时间匹配的区块，仍用原台账核对过期尝试。
  await s.goLive();
  s.chain.state.send = 'accept';
  await s.step();
  assert.deepEqual(s.attempts, { signs: 4, broadcasts: 4 });
  assert.equal(s.store.openTxs().length, 4);
  assert.equal(s.engine.views.state().today.reservedEth, Number(s.store.openTxs().reduce((max, tx) => tx.worstCostWei > max ? tx.worstCostWei : max, 0n)) / 1e18);
  s.closeFirst();
  const again = s.open();
  assert.equal(again.engine.isLive(), false);
  assert.equal(again.store.openTxs().length, 4);
  s.chain.mine(previous[0]!.hash, 'reverted');
  await s.step(again.engine);
  assert.deepEqual(again.store.txTotals(), { replaced: 3, reverted: 1 });
  assert.equal(again.engine.views.state().today.reservedEth, 0);
  assert.deepEqual(s.attempts, { signs: 4, broadcasts: 4 });
});

test('MEV 恢复矩阵：定期核对连续两次读不到仍重试，成功清零；连续第三次停，恢复后保持观察', async t => {
  const s = setup(t, { profit: () => null });
  await s.ready(); await s.goLive();
  const verification = () => s.engine.views.state().verification;
  async function untilDue() {
    const at = verification().checkedAt;
    while (s.engine.views.state().checkedAt - at + 52_000 < REVERIFY_MS) {
      s.advanceClock(50_000); await s.step();
    }
    s.chain.state.failCall = true;
    s.advanceClock(50_000); await s.step();
    assert.equal(verification().checkedAt, at);
    assert.equal(s.engine.isLive(), true);
    await s.step();
    assert.equal(verification().checkedAt, at);
    assert.equal(s.engine.isLive(), true);
  }
  await untilDue();
  s.chain.state.failCall = false;
  await s.step();
  assert.equal(verification().ok, true);
  await untilDue();
  await s.step();
  assert.equal(verification().ok, false);
  assert.equal(s.engine.isLive(), false);
  s.chain.state.failCall = false;
  s.advanceClock(60_000); await s.step();
  assert.equal(verification().ok, true);
  assert.equal(s.engine.isLive(), false);
  assert.equal(s.notices.filter(text => text.includes('已停止实盘')).length, 1);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  assert.deepEqual(s.store.openTxs(), []);
});

for (const action of ['移出路径代币', '停止后重新开始'] as const) test(`MEV 恢复矩阵：估费途中${action}，旧报价不签名、不发送`, async t => {
  const pools = makePools(true).filter((_, i) => i !== 1);
  const s = setup(t, { pools });
  await s.ready(); await s.goLive();
  let started!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { started = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const request = s.rpc.request;
  s.rpc.request = async (method, ...args) => {
    const result = await request(method, ...args);
    if (method === 'eth_estimateGas') {
      started(); await resume;
    }
    return result;
  };
  s.advanceClock(31_000);
  const tick = s.step();
  await arrived;
  if (action === '移出路径代币') {
    await s.engine.views.tokens({ action: 'remove', address: AERO });
  } else {
    s.engine.views.stop(s.engine.currentLiveSession()!);
    await s.goLive();
  }
  release(); await tick;
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  assert.deepEqual(s.store.txTotals(), {});
  if (action === '移出路径代币') {
    assert.ok(s.engine.views.state().opportunities.some(o => o.reason?.includes('已移出白名单')));
  } else {
    await s.step();
    assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
  }
});

for (const [stage, key, value] of [
  ['报价', 'maxNotionalUsd', 100],
  ['估费', 'maxNotionalUsd', 100],
  ['估费', 'minDepthUsd', 100_000_000],
  ['估费', 'maxNotionalUsd', DEFAULT_SETTINGS.maxNotionalUsd],
] as const) test(`MEV 恢复矩阵：${stage}期间保存 ${key}=${value} 后按当前风控签发`, async t => {
  const s = setup(t, { profit: call => call.amountIn / 50n });
  const previous = { ...TEST_SETTINGS, bribeShare: 0 };
  s.engine.views.settings({ settings: previous });
  await s.ready(); await s.goLive();
  const next = { ...previous, [key]: value };
  let saved = false;
  const batch = s.rpc.batch;
  const request = s.rpc.request;
  if (stage === '估费') {
    s.rpc.request = async (method, ...args) => {
      const result = await request(method, ...args);
      if (!saved && method === 'eth_estimateGas') {
        saved = true;
        s.engine.views.settings({ settings: next });
      }
      return result;
    };
  } else {
    s.rpc.batch = async (calls, timeout) => {
      const results = await batch(calls, timeout);
      if (!saved && calls.some(call => call.method === 'eth_call' && (call.params[0] as { to?: string }).to === EXECUTOR)) {
        saved = true;
        s.engine.views.settings({ settings: next });
      }
      return results;
    };
  }
  await s.step();
  assert.equal(saved, true);
  if (previous[key] === value) {
    assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 }, '重复保存相同参数仍可发本块报价');
    return;
  }
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  assert.deepEqual(s.store.openTxs(), []);

  await s.step();
  if (key === 'minDepthUsd') {
    assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 }, '新深度门槛筛掉全部旧路径');
    return;
  }
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
  const [tx] = s.store.openTxs();
  const amount = new AbiReader('0x' + Transaction.from(tx!.raw).data.slice(10)).uint(64);
  const price = s.engine.views.state().tokens.find(token => token.address === tx!.start)!.priceUsd!;
  assert.ok(amount > 0n && amount <= BigInt(Math.floor(value / price * 10 ** decimalsOf(tx!.start))));
  s.closeFirst();
  const reopened = s.open();
  assert.equal(reopened.engine.isLive(), false);
  assert.equal(reopened.engine.views.state().settings.maxNotionalUsd, value);
  assert.equal(reopened.store.openTxs()[0]?.hash, tx!.hash);
});

test('MEV 恢复矩阵：underpriced 跨重启分别取同 nonce 历史两项最高费用；nonce 落后时保留预留并拒发', async t => {
  const s = setup(t);
  await s.ready(); s.engine.views.settings({ settings: { ...TEST_SETTINGS, bribeShare: 0 } });
  const at = Date.UTC(2026, 10, 25, 10);
  const oldFees = [{ cap: 600_000_000n, tip: 1n }, { cap: 300_000_000n, tip: 250_000_000n }];
  for (const [index, fee] of oldFees.entries()) {
    const hash = '0x' + String(index + 1).repeat(64);
    s.store.recordTx({ ...walletTx(KEY, 0, at), hash, maxFeePerGas: fee.cap, maxPriorityFeePerGas: fee.tip });
    s.store.expireTx(hash);
  }
  await s.goLive();
  const request = s.rpc.request;
  s.rpc.request = (method, ...args) => {
    if (method === 'eth_sendRawTransaction') throw new RpcError(-32000, 'replacement transaction underpriced', null);
    return request(method, ...args);
  };
  await s.step();
  const rejected = s.store.openTxs().find(tx => tx.status === 'unknown')!;
  assert.match(rejected.error ?? '', /underpriced/);
  assert.ok(rejected.maxFeePerGas < oldFees[0].cap);
  s.closeFirst();
  const again = s.open();
  await s.ready(again.engine); await s.goLive(again.engine);
  await s.step(again.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  const replacement = again.store.openTxs().find(tx => tx.status === 'sent')!;
  assert.equal(replacement.nonce, 0);
  assert.equal(replacement.maxFeePerGas, oldFees[0].cap * 5n / 4n + 1n);
  assert.equal(replacement.maxPriorityFeePerGas, oldFees[1].tip * 5n / 4n + 1n);
  assert.ok(again.engine.views.state().today.reservedEth > 0);
  again.engine.views.stop();
  s.chain.mine(replacement.hash, 'success'); await s.step(again.engine);
  assert.deepEqual(again.store.txTotals(), { replaced: 3, success: 1 });
  assert.equal(again.engine.views.state().today.reservedEth, 0);
  s.chain.state.nonce = 0;
  await s.goLive(again.engine); s.advanceClock(31_000); await s.step(again.engine);
  assert.deepEqual(s.attempts, { signs: 2, broadcasts: 2 });
  assert.ok(again.engine.views.state().opportunities.some(o => o.reason?.includes('nonce 落后')));
  s.chain.state.nonce = 1; await s.step(again.engine);
  assert.equal(again.store.openTxs()[0]?.nonce, 1);
  assert.deepEqual(s.attempts, { signs: 3, broadcasts: 3 });
});

test('MEV 恢复矩阵：旧会话发送的迟到拒收仍落原行，不消耗新会话的连续拒收次数', async t => {
  const s = setup(t);
  await s.ready(); await s.goLive();
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, bribeShare: 0 } });
  const request = s.rpc.request;
  let entered!: () => void, release!: () => void;
  const sent = new Promise<void>(resolve => { entered = resolve; });
  const reply = new Promise<void>(resolve => { release = resolve; });
  s.rpc.request = async (method, ...args) => {
    if (method !== 'eth_sendRawTransaction') return request(method, ...args);
    entered(); await reply;
    throw new RpcError(-32000, 'mock rejection', null);
  };
  const pending = s.step();
  await sent;
  const [old] = s.store.openTxs();
  assert.equal(old?.status, 'recorded');
  s.engine.views.stop(s.engine.currentLiveSession()!); await s.goLive();
  release(); await pending;
  assert.equal(s.store.openTxs()[0]?.status, 'unknown');
  for (let i = 0; i < 2; i++) await s.step(s.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  assert.equal(s.engine.isLive(), true);
  assert.deepEqual(s.attempts, { signs: 3, broadcasts: 3 });
  await s.step(s.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  assert.match(s.engine.views.state().haltReason ?? '', /连续 3 次(?:拒绝|确定性拒收)/);
});

test('MEV 广播回显错号或 unknown transaction 时保留原哈希核对，明确 already known 才记为已发送', async t => {
  for (const result of ['mismatch', 'unknown transaction', 'already known']) {
    const s = setup(t);
    await s.ready(); await s.goLive();
    const request = s.rpc.request;
    s.rpc.request = async (method, ...args) => {
      if (method !== 'eth_sendRawTransaction') return request(method, ...args);
      if (result === 'mismatch') return '0x' + '22'.repeat(32);
      throw new RpcError(-32000, result, null);
    };
    await s.step(); await s.step();
    const [tx] = s.store.openTxs();
    assert.equal(tx?.status, result === 'already known' ? 'sent' : 'unknown');
    assert.notEqual(tx?.hash, '0x' + '22'.repeat(32));
    assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
  }
});

test('久远的过期交易不再抬高加价的底', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.chain.state.send = 'drop';
  await s.step();
  const [old] = s.store.openTxs();
  assert.ok(old);
  // 过了加价窗口它才过期：同一轮里发出的新一笔按正常费用出价，不以那笔过期交易为底。
  // 时钟分步走（两轮之间超过 60 秒会按节点无应答停实盘），期间区块号不推进以保持未过期。
  const rounds = Math.ceil(FEE_FLOOR_WINDOW_MS / 50_000);
  for (let i = 0; i < rounds; i++) { s.advanceClock(50_000); s.chain.advance(0); await s.engine.tick(); }
  assert.deepEqual(s.store.openTxs().map(tx => tx.status), ['unknown']);
  assert.equal(s.engine.isLive(), true);
  await s.step(s.engine, DEADLINE_BLOCKS + EXPIRE_GRACE_BLOCKS + 1);
  if (s.store.openTxs().length === 1) await s.step();
  assert.deepEqual(s.store.openTxs().map(tx => tx.status), ['expired', 'unknown']);
  const fresh = s.store.recentTxs(1)[0]!;
  assert.notEqual(fresh.hash, old.hash);
  assert.ok(fresh.maxPriorityFeePerGas < old.maxPriorityFeePerGas * 5n / 4n, '没有按 25% 加价');
});

test('开始实盘的确认绑定页面所见：故障记录或停止原因已变时拒绝，不清除故障', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.engine.views.stop();
  const halted = s.engine.views.state().haltReason;
  assert.ok(halted);
  // 旧页面（还没看到停止原因）的请求。
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR }), rejectsWith('stale', 409));
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR, fault: '别的故障', haltReason: halted }), rejectsWith('stale', 409));
  assert.equal(s.engine.isLive(), false);
  assert.equal(s.engine.views.state().haltReason, halted);
  await s.goLive();
  assert.equal(s.engine.isLive(), true);
});

test('换了热钱包：旧钱包的未结清交易直接结清，它的上链记录不挡新钱包从 nonce 0 发送', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const [mined] = s.store.openTxs();
  assert.ok(mined);
  s.chain.mine(mined.hash, 'success', { profit: 5n });
  await s.step();
  assert.equal(s.store.maxMinedNonce(), 0);
  s.chain.state.send = 'drop';
  await s.step();
  assert.equal(s.store.openTxs().length, 1);
  s.closeFirst();
  // 旧钱包在链上已到 nonce 1；新钱包从 0 开始。
  const otherKey = '0x' + '11'.repeat(32), other = addressOf(otherKey);
  s.chain.state.operator = other;
  s.chain.state.nonce = 0;
  s.chain.state.send = 'accept';
  s.advanceClock(60_000);
  const next = s.open(otherKey);
  assert.equal(next.store.openTxs().length, 0);
  assert.deepEqual(next.store.recentTxs(1).map(tx => [tx.status, tx.error]), [['lost', '热钱包已更换，这笔交易不再核对']]);
  assert.equal(next.store.maxMinedNonce(), null, '旧钱包的上链记录不算进新钱包的 nonce 比较');
  assert.deepEqual([next.engine.views.state().operator, next.engine.views.state().fault], [other, null]);
  await s.ready(next.engine);
  const before = sends(s.chain), seen = next.engine.views.state();
  assert.deepEqual(await next.engine.views.start({ confirm: other, fault: seen.fault, haltReason: seen.haltReason }), { mode: 'live' });
  await s.step(next.engine);
  assert.equal(sends(s.chain), before + 1);
  assert.deepEqual(next.store.openTxs().map(tx => tx.nonce), [0]);
});

test('停服：quiesce 之后不再发送', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.engine.quiesce();
  for (let i = 0; i < 3; i++) await s.step();
  assert.equal(sends(s.chain), 0);
  assert.equal(s.store.recentTxs(5).length, 0);
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR, fault: null, haltReason: null }), rejectsWith('stopping', 503));
  assert.ok(!s.notices.some(text => text.includes('已停止实盘')), '停服不发熔断通知');
});

test('开始核对途中停止或停服：迟到的开始不能开启实盘', async t => {
  const s = setup(t);
  await s.ready();
  let release = holdNextVerification(s);
  const start = s.engine.views.start({ confirm: OPERATOR });
  assert.deepEqual(s.engine.views.stop(), { mode: 'observe' });
  assert.deepEqual(s.engine.views.stop(), { mode: 'observe' });
  release();
  await assert.rejects(start, rejectsWith('stale', 409));
  await s.step();
  assert.equal(s.engine.views.state().mode, 'observe');
  assert.equal(sends(s.chain), 0);
  release = holdNextVerification(s);
  const shuttingDown = s.engine.views.start({ confirm: OPERATOR });
  s.engine.quiesce();
  release();
  await assert.rejects(shuttingDown, rejectsWith('stopping', 503));
  assert.equal(s.notices.filter(n => n.includes('开始实盘')).length, 0);
});

for (const stopBetween of [false, true]) {
  test(`并发开始${stopBetween ? '、中途停止再开始' : ''}：只有最新确认能创建实盘会话`, async t => {
    const s = setup(t);
    await s.ready();
    const release = holdNextVerification(s);
    const old = s.engine.views.start({ confirm: OPERATOR });
    if (stopBetween) s.engine.views.stop();
    await s.goLive();
    const since = s.engine.views.state().liveSince;
    s.advanceClock(1_000);
    release(stopBetween);
    await assert.rejects(old, rejectsWith('stale', 409));
    assert.equal(s.engine.views.state().mode, 'live');
    assert.equal(s.engine.views.state().liveSince, since);
    assert.equal(s.engine.views.state().verification.ok, true);
    assert.equal(s.notices.filter(n => n.includes('开始实盘')).length, 1);
    await s.step();
    assert.equal(sends(s.chain), 1);
  });
}

test('启动与后台同时重查合约时使用同一份核对结果', async t => {
  const s = setup(t);
  await s.ready();
  s.chain.state.operator = OWNER;
  await s.engine.verify();
  assert.equal(s.engine.views.state().verification.ok, false);
  for (const matches of [false, true]) {
    // 等到 60 秒重查时，节点仍正常出块。停块跨过时限另测。
    s.advanceClock(50_000);
    await s.step();
    s.advanceClock(8_001);
    if (matches) s.chain.state.operator = OPERATOR;
    const reads = () => s.chain.state.calls.filter(method => method === 'eth_chainId').length;
    const before = reads();
    const release = holdNextVerification(s);
    const start = s.engine.views.start({ confirm: OPERATOR });
    const tick = s.engine.tick();
    release();
    if (matches) assert.deepEqual(await start, { mode: 'live' });
    else await assert.rejects(start, rejectsWith('not_verified', 409));
    await tick;
    assert.equal(reads() - before, 1);
    assert.equal(s.engine.isLive(), matches);
    assert.equal(s.engine.views.state().verification.ok, matches);
  }
});

test('连续上链回滚到上限即停实盘；重新开始后计数清零', async t => {
  const s = setup(t);
  await s.ready();
  const settings: Settings = { ...TEST_SETTINGS, maxConsecutiveReverts: 2 };
  assert.deepEqual(s.engine.views.settings({ settings }), { settings });
  await s.goLive();
  await s.step();
  s.chain.mine(s.store.openTxs()[0]!.hash, 'reverted');
  await s.step();
  assert.equal(s.engine.isLive(), true);
  assert.equal(s.engine.views.state().consecutiveReverts, 1);
  s.chain.mine(s.store.openTxs()[0]!.hash, 'reverted');
  await s.step();
  assert.equal(s.engine.isLive(), false);
  assert.match(s.engine.views.state().haltReason ?? '', /连续 2 笔上链回滚/);
  const sentBefore = sends(s.chain);
  await s.step();
  assert.equal(sends(s.chain), sentBefore, '停实盘后不再发送');
  assert.equal(s.store.openTxs().length, 0);
  await s.goLive();
  assert.equal(s.engine.views.state().consecutiveReverts, 0);
  assert.equal(s.engine.views.state().haltReason, null);
});

test('nonce 被不属于本模块的交易占用：核对几轮后记为丢失、停实盘并留下故障记录，重启后仍在', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const [tx] = s.store.openTxs();
  assert.ok(tx);
  const foreignHash = '0x' + 'fa'.repeat(32);
  s.chain.mine(foreignHash, 'success');
  for (let i = 0; i < MISSING_LIMIT - 1; i++) { await s.step(); assert.equal(s.engine.isLive(), true, '回执可能只是滞后，先不下结论'); }
  await s.step();
  assert.equal(s.engine.isLive(), false);
  const lost = s.store.recentTxs(10).find(entry => entry.hash === tx.hash)!;
  assert.equal(lost.status, 'lost');
  assert.equal(lost.blockHash, s.chain.state.transactions.get(foreignHash)!.blockHash);
  assert.ok(lost.error?.includes(foreignHash));
  assert.equal(s.engine.views.state().today.reservedEth, 0);
  assert.match(s.engine.views.state().fault ?? '', /nonce 0 被不属于本模块的交易占用/);
  assert.equal(sends(s.chain), 1);
  s.closeFirst();
  const again = s.open();
  assert.match(again.engine.views.state().fault ?? '', /nonce 0/);
  assert.equal(again.engine.isLive(), false, '重启后总是观察模式');
  await s.ready(again.engine);
  await s.goLive(again.engine);
  assert.equal(again.engine.views.state().fault, null, '用户确认开始后清掉故障记录');
  s.chain.state.nonce = tx.nonce; await s.step(again.engine);
  assert.equal(sends(s.chain), 1, '落后节点不能让已证实的外部占号再被签发');
  s.chain.state.nonce++; await s.step(again.engine);
  assert.equal(again.store.openTxs()[0]?.nonce, tx.nonce + 1);
});

test('最终区块已有原哈希但回执迟到：保留同 nonce 预留，冷重启后低频查原号并按完整费用结算', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step();
  const tx = s.store.openTxs()[0]!, reserved = s.engine.views.state().today.reservedEth;
  s.chain.mine(tx.hash, 'success', { profit: 713n });
  const receipt = s.chain.state.receipts.get(tx.hash)!;
  s.chain.state.receipts.delete(tx.hash);
  for (let i = 0; i < MISSING_LIMIT; i++) await s.step();
  assert.ok(s.chain.state.calls.includes('eth_getTransactionByHash'));
  const reads = () => s.chain.state.calls.filter(method => method === 'eth_getTransactionReceipt').length;
  const before = reads();
  assert.equal(s.store.openTxs()[0]?.hash, tx.hash);
  assert.equal(s.engine.views.state().fault, null);
  assert.equal(s.engine.views.state().today.reservedEth, reserved);
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
  s.closeFirst();
  const again = s.open();
  await s.ready(again.engine);
  assert.equal(reads(), before);
  assert.equal(again.engine.views.state().today.reservedEth, reserved);
  s.chain.state.finalized = receipt.block - 1;
  s.chain.state.finalizedNonce = 0;
  s.chain.state.receipts.set(tx.hash, receipt);
  await s.step(again.engine, Math.ceil(RECEIPT_RECHECK_MS / 2_000));
  assert.equal(again.store.openTxs()[0]?.receiptStatus, 'success');
  assert.equal(again.engine.views.state().today.reservedEth, reserved);
  s.chain.state.finalized = null;
  s.chain.state.finalizedNonce = null;
  await s.step(again.engine); await s.step(again.engine);
  assert.equal(again.store.openTxs().length, 0);
  assert.equal(again.store.settledSince(0).feeWei, receipt.gasUsed * receipt.gasPrice);
  assert.deepEqual([...again.store.settledSince(0).profits.values()], [713n]);
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
});

test('占号交易的 RPC 缺失、错号、错块或错误发送者均保留预算，证据补齐后才处理真实替换', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step();
  const tx = s.store.openTxs()[0]!, reserved = s.engine.views.state().today.reservedEth;
  s.chain.state.nonce = 1; // 尚无任何可核对的区块交易。
  let at = tx.createdAt;
  const check = () => settleOpen(s.rpc, s.store, OPERATOR, at += RECEIPT_RECHECK_MS);
  const pending = () => {
    assert.equal(s.store.openTxs()[0]?.hash, tx.hash); assert.equal(s.engine.views.state().today.reservedEth, reserved);
    assert.equal(s.store.settledSince(0).feeWei, 0n);
  };
  for (let i = 0; i < MISSING_LIMIT + 1; i++) { assert.equal((await check()).fault, null); pending(); }
  const foreign = '0x' + 'ef'.repeat(32);
  s.chain.state.nonce = 0; s.chain.mine(foreign, 'success'); s.chain.advance();
  const batch = s.rpc.batch;
  s.rpc.batch = async (calls, timeout) => calls[0]?.method === 'eth_getTransactionByHash'
    ? calls.map(() => ({ ok: true, result: s.chain.state.transactions.get(foreign) })) : batch(calls, timeout);
  assert.equal((await check()).fault, null); pending();
  s.rpc.batch = batch;
  let brokenReceiptReads = 0;
  s.rpc.batch = async (calls, timeout) => {
    const results = await batch(calls, timeout);
    const index = calls.findIndex(call => call.method === 'eth_getTransactionReceipt');
    if (index >= 0) { brokenReceiptReads++; results[index] = { ok: true, result: { transactionHash: foreign } }; }
    return results;
  };
  await assert.rejects(check(), /交易哈希对不上/); pending();
  await settleOpen(s.rpc, s.store, OPERATOR, at + 2_000);
  assert.equal(brokenReceiptReads, 1, '回执格式异常也沿用低频重试时间');
  s.rpc.batch = batch;
  const request = s.rpc.request;
  for (const mode of ['archive-error', 'wrong-block', 'wrong-nonce', 'wrong-from', 'conflicting-hash']) {
    s.rpc.request = async (method, params, timeout) => {
      if (mode === 'archive-error' && method === 'eth_getTransactionCount') throw new Error('历史状态不可用');
      const raw = await request(method, params, timeout);
      if (method !== 'eth_getBlockByNumber' || params[1] !== true) return raw;
      const block = raw as { transactions: Record<string, unknown>[] };
      const included = block.transactions[0]!;
      if (mode === 'wrong-block') included.blockHash = '0x' + '01'.repeat(32);
      if (mode === 'wrong-nonce') included.nonce = '0x1';
      if (mode === 'wrong-from') included.from = OWNER;
      if (mode === 'conflicting-hash') included.hash = '0x' + 'ab'.repeat(32);
      return block;
    };
    assert.equal((await check()).fault, null, mode); pending();
  }
  s.rpc.request = request;
  assert.ok((await check()).fault?.includes(foreign));
  assert.equal(s.store.openTxs().length, 0);
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
});

test('区块中占号的是库内早期替换单：恢复该原号等待回执，同 nonce 只结清一次', async t => {
  const s = setup(t); await s.ready(); await s.goLive(); await s.step();
  const tx = s.store.openTxs()[0]!, winner = walletTx(KEY, tx.nonce, tx.createdAt);
  s.store.recordTx(winner); s.store.settleTx(winner.hash, 'replaced', winner.createdAt);
  s.chain.mine(winner.hash, 'reverted');
  const receipt = s.chain.state.receipts.get(winner.hash)!;
  s.chain.state.receipts.delete(winner.hash);
  for (let i = 0; i < MISSING_LIMIT; i++) await s.step();
  assert.deepEqual(new Set(s.store.openTxs().map(row => row.hash)), new Set([tx.hash, winner.hash]));
  assert.equal(s.engine.views.state().fault, null);
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
  s.closeFirst(); const again = s.open();
  s.chain.state.receipts.set(winner.hash, receipt);
  await s.ready(again.engine);
  assert.equal(again.store.recentTxs(2).find(row => row.hash === winner.hash)?.status, 'reverted');
  assert.deepEqual(again.store.txTotals(), { replaced: 1, reverted: 1 });
  assert.equal(again.store.settledSince(0).feeWei, receipt.gasUsed * receipt.gasPrice);
});

for (const depth of [1, 37]) for (const origin of ['原单回执', '旧版成交', '外部占号', '旧版占号'] as const) {
  test(`最终锚祖先：${depth} 块之外的${origin}来自旧分叉时，SQLite 保留预留并在恢复后结清`, async t => {
    const s = setup(t), height = s.chain.state.block, tag = '0x' + height.toString(16);
    const at = s.chain.state.timestamp * 1000, forkHash = '0x' + 'ab'.repeat(32);
    const tx = { ...walletTx(KEY, 0, at), worstCostWei: 10n ** 16n };
    const own = origin === '原单回执' || origin === '旧版成交';
    const winner = own ? tx.hash : '0x' + 'fe'.repeat(32);
    s.store.recordTx(tx); s.chain.mine(winner, 'reverted'); s.chain.advance(depth);
    s.chain.state.historyStorage = false; // 连续父块路径必须有界且能跨进程续读。
    const receipt = s.chain.state.receipts.get(winner)!;
    const fee = receipt.gasUsed * receipt.gasPrice;
    if (origin === '旧版成交') s.store.settleTx(tx.hash, 'reverted', at, { block: height, blockHash: forkHash, feeWei: fee });
    if (origin === '旧版占号') s.store.settleTx(tx.hash, 'lost', at, { block: height, blockHash: forkHash, error: '旧节点按高度判断占号' });
    s.closeFirst();
    const db = new DatabaseSync(join(s.dir, MEV_FILE));
    db.prepare('UPDATE transactions SET ancestor_hash=NULL WHERE hash=?').run(tx.hash);
    db.close();
    let session = s.open(), fork = true, hideMembership = false, clock = at, headerReads = 0;
    const calls: string[] = [];
    // 最终标签与其父链保持一致。历史副本返回同高度另一分叉的块、交易列表和回执，互相也吻合。
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body));
      const queries: { id: number; method: string; params: unknown[] }[] = Array.isArray(body) ? body : [body];
      calls.push(...queries.map(q => q.method));
      headerReads += queries.filter(q => q.method === 'eth_getBlockByNumber' && q.params[0] !== 'finalized' && q.params[1] === false).length;
      const response = await s.chain.fetchImpl(url, init), replies = await response.json();
      for (const reply of Array.isArray(replies) ? replies : [replies]) {
        const q = queries.find(item => item.id === reply.id)!;
        if (hideMembership && q.method === 'eth_getBlockByNumber' && q.params[0] === tag) reply.result.transactions = [];
        if (!fork || !reply.result) continue;
        if (q.method === 'eth_getBlockByNumber' && q.params[0] === tag) {
          reply.result.hash = forkHash;
          if (q.params[1]) for (const included of reply.result.transactions) included.blockHash = forkHash;
        }
        if (q.method === 'eth_getTransactionReceipt' || q.method === 'eth_getTransactionByHash') reply.result.blockHash = forkHash;
      }
      return Response.json(replies);
    } });
    async function poll() {
      headerReads = 0;
      const result = await settleOpen(rpc, session.store, OPERATOR, clock += RECEIPT_RECHECK_MS);
      assert.ok(headerReads <= 20, '每次只增加一批祖先头，另有回执、占号和锚的复读');
      return result;
    }
    for (let i = 0; i < MISSING_LIMIT + 4; i++) {
      assert.equal(session.engine.views.state().today.reservedEth, 0.01);
      assert.equal((await poll()).fault, null);
      assert.equal(session.store.settledSince(0).feeWei, 0n);
    }
    if (depth > 16) {
      const progress = session.store.proofProgress(tx.hash, own ? 'receipt' : 'occupant', height).ancestry;
      assert.ok(progress && progress.height < height + depth - 16 && progress.height > height);
    }
    s.close(session.engine); session = s.open();
    assert.equal(session.engine.views.state().today.reservedEth, 0.01);
    fork = false;
    if (own) {
      hideMembership = true; await poll(); hideMembership = false;
      assert.equal(session.engine.views.state().today.reservedEth, 0.01, '只有正确块哈希、区块交易列表缺原号时仍保留预算');
    }
    for (let i = 0; i < 4 && session.store.openTxs().length; i++) await poll();
    assert.equal(session.store.recentTxs(1)[0]?.status, own ? 'reverted' : 'lost');
    assert.equal(session.store.recentTxs(1)[0]?.blockHash, receipt.blockHash);
    assert.equal(session.engine.views.state().today.reservedEth, 0);
    assert.equal(session.store.settledSince(0).feeWei, own ? fee : 0n);
    assert.ok(!calls.includes('eth_call'), '部署代码不符时不能使用历史合约');
    assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  });
}

for (const changeHeight of [false, true]) test(`最终锚双目标：${changeHeight ? '旧游标升级后原回执换高度' : '原回执持续在孤块'}，重启仍能结清较低的真实占号`, async t => {
  const s = setup(t), at = s.chain.state.timestamp * 1000, winnerHeight = s.chain.state.block;
  const tx = { ...walletTx(KEY, 0, at), worstCostWei: 10n ** 16n };
  const winner = '0x' + 'ea'.repeat(32);
  s.store.recordTx(tx); s.chain.mine(winner, 'reverted'); s.chain.advance(60);
  s.chain.state.historyStorage = !changeHeight;
  const winnerReceipt = s.chain.state.receipts.get(winner)!;
  const final = s.chain.state.block, tag = (n: number) => '0x' + n.toString(16);
  let staleHeight = winnerHeight + 23;
  function publishStaleReceipt(height: number) {
    staleHeight = height;
    const blockHash = '0x' + 'ab'.repeat(28) + height.toString(16).padStart(8, '0');
    s.chain.state.receipts.set(tx.hash, { ...winnerReceipt, block: height, blockHash });
    s.chain.state.transactions.set(tx.hash, { hash: tx.hash, from: OPERATOR, nonce: '0x0', blockNumber: tag(height), blockHash });
  }
  publishStaleReceipt(staleHeight);
  s.closeFirst();
  if (changeHeight) {
    // 5a8e33c6 在上一批已从 1060 连到 1044，旧列没有记录这条路径用于查哪种证据。
    const header = async (height: number) => await s.rpc.request('eth_getBlockByNumber', [tag(height), false]) as { hash: string; parentHash: string };
    const root = await header(final), checkpoint = await header(final - 16);
    const old = new DatabaseSync(join(s.dir, MEV_FILE));
    old.prepare('UPDATE transactions SET ancestor_progress=? WHERE hash=?').run(JSON.stringify({ at,
      ancestry: { target: staleHeight, root: final, rootHash: root.hash, height: final - 16, hash: checkpoint.hash, parentHash: checkpoint.parentHash } }), tx.hash);
    old.close();
  }
  let session = s.open(), fullReads = 0, changed = false, reopened = false;
  const batches: number[][] = [], jumps: number[] = [];
  const rpc = {
    request: async (...args: Parameters<typeof s.rpc.request>) => {
      const [method, params] = args;
      if (method === 'eth_getBlockByNumber' && params[0] === tag(winnerHeight) && params[1] === true) fullReads++;
      if (method === 'eth_call') jumps.push(Number(BigInt((params[0] as { data: string }).data)));
      return s.rpc.request(...args);
    },
    batch: async (...args: Parameters<typeof s.rpc.batch>) => {
      const [calls] = args, replies = await s.rpc.batch(...args);
      if (calls.every(q => q.method === 'eth_getBlockByNumber')) batches.push(calls.map(q => Number(BigInt(String(q.params[0])))));
      // 回执索引及它读取的历史块均来自孤块；沿最终头查到的真实祖先和占号块仍然可读。
      if (calls[0]?.method === 'eth_getTransactionCount') {
        const index = calls.findIndex(q => q.method === 'eth_getBlockByNumber' && q.params[0] === tag(staleHeight)), reply = replies[index];
        if (reply?.ok) reply.result = { ...reply.result as object, hash: s.chain.state.receipts.get(tx.hash)!.blockHash, transactions: [tx.hash] };
      }
      return replies;
    },
  };
  for (let poll = 1; poll <= 32 && session.store.openTxs().length; poll++) {
    const before = batches.length, callsBefore = jumps.length, fullBefore = fullReads;
    assert.equal(session.engine.views.state().today.reservedEth, 0.01);
    assert.equal(session.store.settledSince(0).feeWei, 0n);
    await settleOpen(rpc, session.store, OPERATOR, at + poll * RECEIPT_RECHECK_MS);
    assert.ok(batches.length - before <= 1 && (batches[before]?.length ?? 0) <= 16);
    assert.ok(jumps.length - callsBefore <= 1, '60 块内只需对一个深目标读取历史哈希');
    if (poll === 1 && changeHeight) assert.equal(batches[0][0], final - 17, '旧库中相同目标的半程游标应续读');
    if (poll === 2) {
      s.close(session.engine); session = s.open();
    }
    if (changeHeight && !changed && fullReads > fullBefore && batches[before]?.[0] === final - 1) {
      const receipt = session.store.proofProgress(tx.hash, 'receipt', staleHeight);
      const occupant = session.store.proofProgress(tx.hash, 'occupant', winnerHeight);
      assert.equal(receipt.ancestry?.target, staleHeight);
      assert.equal(occupant.ancestry?.height, final - 16);
      publishStaleReceipt(staleHeight + 1); changed = true;
      s.close(session.engine); session = s.open();
      assert.deepEqual(session.store.proofProgress(tx.hash, 'occupant', winnerHeight), occupant);
      assert.deepEqual(session.store.proofProgress(tx.hash, 'receipt', staleHeight), { at: receipt.at });
    } else if (changed && !reopened) {
      assert.equal(session.store.proofProgress(tx.hash, 'receipt', staleHeight).ancestry?.target, staleHeight);
      assert.equal(session.store.proofProgress(tx.hash, 'occupant', winnerHeight).ancestry?.height, final - 16);
      reopened = true;
    }
  }
  const row = session.store.recentTxs(1)[0];
  assert.equal(row.status, 'lost', '孤块仍可见时也应查证实际占号');
  assert.equal(row.block, winnerHeight); assert.equal(row.blockHash, winnerReceipt.blockHash);
  assert.match(row.error!, new RegExp(winner));
  assert.equal(session.store.settledSince(0).feeWei, 0n);
  assert.equal(session.engine.views.state().today.reservedEth, 0);
  assert.ok(fullReads > 0 && s.chain.state.receipts.has(tx.hash));
  if (changeHeight) assert.ok(changed && reopened);
  else assert.ok(jumps.includes(staleHeight) && jumps.includes(winnerHeight));
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
});

test('同钱包 A→B→A：旧代次原号上链时保留新组预留，费用齐全后只按旧行入账', async t => {
  const s = setup(t), at = s.chain.state.timestamp * 1000;
  const original = walletTx(KEY, 0, at);
  s.store.recordTx(original); s.closeFirst();
  const other = s.open('0x' + '33'.repeat(32)); s.close(other.engine);
  let current = s.open();
  const different = signTransaction({ chainId: ETH_CHAIN_ID, nonce: 0n, maxPriorityFeePerGas: 2n, maxFeePerGas: 8n, gasLimit: 21_000n, to: EXECUTOR, value: 0n, data: '0x' }, KEY);
  current.store.recordTx({ ...original, ...different, worstCostWei: 168_000n });
  s.chain.mine(original.hash, 'reverted'); s.chain.advance();
  const receipt = s.chain.state.receipts.get(original.hash)!;
  s.chain.state.receipts.delete(original.hash);
  let clock = at;
  const poll = () => settleOpen(current.rpc, current.store, OPERATOR, clock += RECEIPT_RECHECK_MS);
  for (let i = 0; i <= MISSING_LIMIT; i++) assert.equal((await poll()).fault, null);
  assert.equal(current.store.knownOccupant(original.hash, 0)?.current, false);
  assert.deepEqual(new Set(current.store.openTxs().map(row => row.hash)), new Set([different.hash, original.hash]));
  const reserved = current.engine.views.state().today.reservedEth;
  assert.ok(reserved > 0);
  s.chain.state.finalized = receipt.block - 1;
  s.chain.state.finalizedNonce = 0;
  s.chain.state.receipts.set(original.hash, receipt);
  await poll();
  assert.ok(current.engine.views.state().today.reservedEth >= reserved);
  s.close(current.engine); current = s.open();
  s.chain.state.finalized = null;
  s.chain.state.finalizedNonce = null;
  assert.equal((await poll()).fault, null);
  await poll();
  assert.equal(current.store.knownOccupant(original.hash, 0)?.current, false);
  assert.equal(current.store.knownOccupant(original.hash, 0)?.tx.status, 'reverted');
  assert.equal(current.store.knownOccupant(different.hash, 0)?.tx.status, 'replaced');
  assert.equal(current.store.revertRuns().peak, 0);
  assert.equal(current.store.maxMinedNonce(), 0);
  assert.equal(current.store.settledSince(0).feeWei, receipt.gasUsed * receipt.gasPrice);
  assert.equal(current.engine.views.state().today.reservedEth, 0);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
});

test('逐块核对归档原号与孤块回执：原号回执迟到时其他 nonce、池状态和日报仍推进，补齐后只结清一次', async t => {
  const s = setup(t);
  s.advanceClock(12 * 3_600_000 - 20_000); s.chain.advance(0);
  const at = s.chain.state.timestamp * 1000, height = s.chain.state.block;
  const earlier = walletTx(KEY, 0, at), original = walletTx(KEY, 1, at), later = walletTx(KEY, 2, at);
  s.store.recordTx(original); s.closeFirst();
  s.close(s.open('0x' + '33'.repeat(32)).engine);
  const current = s.open(), { engine, store, rpc } = current;
  const replacement = signTransaction({ chainId: ETH_CHAIN_ID, nonce: 1n, maxPriorityFeePerGas: 2n, maxFeePerGas: 8n, gasLimit: 21_000n, to: EXECUTOR, value: 0n, data: '0x' }, KEY);
  store.recordTx({ ...original, ...replacement, worstCostWei: 10n ** 16n });
  s.chain.mine(earlier.hash, 'success', { profit: 9n });
  s.chain.mine(original.hash, 'reverted');
  const oldReceipt = s.chain.state.receipts.get(original.hash)!;
  s.chain.state.receipts.delete(original.hash);
  s.chain.mine(later.hash, 'success', { gasUsed: 21_000n, gasPrice: 1n }); s.chain.advance(60);
  await engine.verify();
  for (let i = 0; i < MISSING_LIMIT; i++) await s.step(engine);
  assert.equal(store.knownOccupant(original.hash, 1)?.tx.status, 'unknown', '最终块占号应恢复旧代次的真实原号');

  const staleHeight = height + 23, staleTag = '0x' + staleHeight.toString(16), fork = '0x' + 'bc'.repeat(32);
  s.chain.state.receipts.set(replacement.hash, { ...oldReceipt, block: staleHeight, blockHash: fork, status: 'success' });
  s.chain.state.transactions.set(replacement.hash, { hash: replacement.hash, from: OPERATOR, nonce: '0x1', blockNumber: staleTag, blockHash: fork });
  const batch = rpc.batch;
  rpc.batch = async (calls, timeout) => {
    const replies = await batch(calls, timeout);
    if (calls[0]?.method === 'eth_getTransactionCount') {
      const row = replies[calls.findIndex(q => q.method === 'eth_getBlockByNumber' && q.params[0] === staleTag)];
      if (row?.ok) row.result = { ...row.result as object, hash: fork, transactions: [replacement.hash] };
    }
    return replies;
  };
  store.recordTx(earlier); store.recordTx(later);
  s.advanceClock(RECEIPT_RECHECK_MS); // 越过 UTC 午夜，两笔同 nonce 候选均到期。
  const reports = () => s.notices.filter(text => text.includes('日汇总'));
  for (let i = 0; i < 6; i++) {
    await s.step(engine);
    assert.ok(engine.views.state().directory.usable > 0, '这一块的池状态应已刷新');
    assert.equal(store.knownOccupant(original.hash, 1)?.current, false);
    assert.equal(store.openTxs().filter(tx => tx.nonce === 1).length, 2);
  }
  const earlierReceipt = s.chain.state.receipts.get(earlier.hash)!;
  const earlierFee = earlierReceipt.gasUsed * earlierReceipt.gasPrice;
  assert.equal(store.knownOccupant(earlier.hash, 0)?.tx.status, 'success');
  const waiting = store.knownOccupant(later.hash, 2)!.tx;
  assert.equal(waiting.receiptStatus, 'success'); assert.equal(waiting.feeWei, 21_000n);
  assert.equal(waiting.settledAt, null, '较高 nonce 继续核对回执，并按原有顺序等待结账');
  assert.equal(store.settledSince(0).feeWei, earlierFee);
  assert.equal(engine.views.state().today.reservedEth, Number(10n ** 16n + later.worstCostWei) / 1e18);
  assert.equal(reports().length, 1); assert.match(reports()[0], /2026-11-25.*成功 1、回滚 0/);

  s.chain.state.receipts.set(original.hash, oldReceipt);
  for (let i = 0; i < 4; i++) { s.advanceClock(RECEIPT_RECHECK_MS); await s.step(engine); }
  // 冷启动后再处理一个区块，原费用、日报和代次归属均应保持。
  s.close(engine); const restored = s.open(); await s.step(restored.engine);
  assert.equal(restored.store.openTxs().length, 0);
  assert.equal(restored.store.knownOccupant(original.hash, 1)?.current, false);
  assert.equal(restored.store.knownOccupant(original.hash, 1)?.tx.status, 'reverted');
  assert.equal(restored.store.knownOccupant(replacement.hash, 1)?.tx.status, 'replaced');
  assert.equal(restored.store.knownOccupant(later.hash, 2)?.tx.status, 'success');
  assert.equal(restored.store.revertRuns().peak, 0);
  assert.equal(restored.store.settledSince(0).feeWei, earlierFee + oldReceipt.gasUsed * oldReceipt.gasPrice + 21_000n);
  assert.equal(restored.engine.views.state().today.reservedEth, 0);
  assert.equal(reports().length, 2); assert.match(reports()[1], /汇总更新.*2026-11-25.*成功 2、回滚 1/);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
});

test('同 nonce 的两份候选回执不放行新签名，仅当两个哈希均获最终证明才报冲突', async t => {
  const s = setup(t); await s.ready(); await s.goLive();
  const tx = walletTx(KEY, 0, s.chain.state.timestamp * 1000), second = '0x' + 'b2'.repeat(32);
  s.store.recordTx(tx); s.store.recordTx({ ...tx, hash: second });
  s.chain.state.finalized = s.chain.state.block - 1; s.chain.state.finalizedNonce = 0;
  s.chain.mine(tx.hash, 'success'); s.chain.state.nonce = 0; s.chain.mine(second, 'success');
  const before = s.engine.views.state().counters.simulated;
  await s.step();
  assert.ok(s.engine.views.state().counters.simulated > before);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  assert.equal(s.store.openTxs().length, 2);
  s.chain.state.finalized = null; s.chain.state.finalizedNonce = null;
  await assert.rejects(s.step(), /同一 nonce 的规范回执互相冲突/);
  assert.equal(s.store.settledSince(0).feeWei, 0n);
  assert.equal(s.store.openTxs().length, 2);
});

test('跨四万块的旧原号：核对 Isthmus 代码并按块哈希读取历史，冷重启接续已证实的祖先', async t => {
  const s = setup(t), at = s.chain.state.timestamp * 1000, height = s.chain.state.block;
  const tx = walletTx(KEY, 0, at);
  s.store.recordTx(tx); s.chain.mine(tx.hash, 'success', { profit: 91n }); s.chain.advance(40_003);
  const anchors: string[] = [];
  let codeReads = 0;
  const rpc = { ...s.rpc, request: async (...args: Parameters<typeof s.rpc.request>) => {
    const [method, params] = args;
    if (method === 'eth_call' || method === 'eth_getCode') {
      const ref = params[1] as { blockHash: string; requireCanonical: boolean };
      assert.ok(/^0x[0-9a-f]{64}$/.test(ref.blockHash));
      assert.equal(ref.requireCanonical, true);
      if (method === 'eth_call') anchors.push(ref.blockHash);
      else codeReads++;
    }
    return s.rpc.request(...args);
  } };
  await settleOpen(rpc, s.store, OPERATOR, at);
  assert.equal(anchors.length, 4);
  const path = s.store.proofProgress(tx.hash, 'receipt', height).ancestry!;
  assert.equal(path.height, height + 8_003);
  assert.equal(s.store.settledSince(0).success, 0);
  s.closeFirst(); const again = s.open();
  s.chain.advance(3);
  await settleOpen(rpc, again.store, OPERATOR, at + RECEIPT_RECHECK_MS);
  assert.equal(codeReads, 6);
  assert.equal(anchors[4], path.hash);
  assert.equal(anchors.length, 6);
  assert.equal(again.store.openTxs().length, 0);
  assert.equal(again.store.settledSince(0).profits.get(WETH), 91n);
});

test('归档代次原单费用已结清：同钱包新组取得占号证明后只解除自己的预留', async t => {
  const s = setup(t), at = s.chain.state.timestamp * 1000, original = walletTx(KEY, 0, at);
  s.store.recordTx(original); s.chain.mine(original.hash, 'reverted');
  await settleOpen(s.rpc, s.store, OPERATOR, at);
  const fee = s.store.settledSince(0).feeWei, revisions = s.store.dueReports(at + 86_400_000);
  assert.ok(fee > 0n);
  s.closeFirst(); s.close(s.open('0x' + '33'.repeat(32)).engine);
  const again = s.open(), currentHash = '0x' + 'f0'.repeat(32);
  again.store.recordTx({ ...original, hash: currentHash });
  for (let i = 1; i <= MISSING_LIMIT; i++) await settleOpen(again.rpc, again.store, OPERATOR, at + i * RECEIPT_RECHECK_MS);
  assert.equal(again.store.knownOccupant(currentHash, 0)?.tx.status, 'replaced');
  assert.equal(again.store.knownOccupant(original.hash, 0)?.current, false);
  assert.equal(again.store.settledSince(0).feeWei, fee);
  assert.deepEqual(again.store.dueReports(at + 86_400_000), revisions);
  assert.equal(again.store.maxMinedNonce(), 0);
  assert.equal(again.engine.views.state().today.reservedEth, 0);
});

test('旧库误记 lost 的当前钱包交易恢复原号及费用，先前钱包的同 nonce 交易仍归原钱包', async t => {
  const s = setup(t);
  const oldReason = '该 nonce 已被占用，但查不到本模块这笔交易的回执';
  const previous = walletTx('0x' + '33'.repeat(32), 0, Date.UTC(2026, 10, 25, 10));
  s.store.recordTx(previous); s.store.settleTx(previous.hash, 'lost', previous.createdAt, { error: oldReason });
  s.store.writeState('identityTxScope', { owner: OPERATOR, at: 0, row: s.store.lastTxRow() }, previous.createdAt);
  await s.ready(); await s.goLive(); await s.step(); s.engine.views.stop();
  const tx = s.store.openTxs()[0]!;
  s.store.settleTx(tx.hash, 'lost', tx.createdAt, { error: oldReason });
  s.closeFirst();
  const old = new DatabaseSync(join(s.dir, MEV_FILE));
  old.exec('ALTER TABLE transactions DROP COLUMN next_receipt_check_at'); old.close();
  const again = s.open();
  assert.deepEqual(again.store.openTxs().map(row => row.hash), [tx.hash]);
  assert.ok(again.engine.views.state().today.reservedEth > 0);
  s.chain.mine(tx.hash, 'reverted');
  await s.ready(again.engine);
  assert.deepEqual(again.store.txTotals(), { lost: 1, reverted: 1 });
  assert.equal(again.store.recentTxs(2).find(row => row.hash === previous.hash)?.error, oldReason);
  assert.equal(again.engine.views.state().today.reservedEth, 0);
  assert.ok(again.store.settledSince(0).feeWei > 0n);
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
});

test('重启恢复：入库后还没发出去就退出的交易，重启后按回执结清，不重发、不自动恢复实盘', async t => {
  const s = setup(t);
  const signed = signTransaction({ chainId: ETH_CHAIN_ID, nonce: 0n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 16_000_000n, gasLimit: 494_000n, to: EXECUTOR, value: 0n, data: '0x' }, KEY);
  s.store.recordTx({ hash: signed.hash, nonce: 0, raw: signed.raw, createdAt: Date.UTC(2026, 10, 25, 11), deadlineBlock: 900, maxFeePerGas: 16_000_000n, maxPriorityFeePerGas: 1_000_000n, worstCostWei: 10n ** 13n,
    opportunityId: null, start: WETH, path: 'WETH → USDC → WETH', expectedProfit: 10n ** 15n });
  s.closeFirst();
  const again = s.open();
  assert.equal(again.store.openTxs()[0]!.status, 'recorded');
  assert.ok(again.engine.views.state().today.reservedEth > 0, '未结清的交易占着预算');
  s.chain.mine(signed.hash, 'success', { profit: 9n * 10n ** 14n });
  await s.ready(again.engine);
  const [settled] = again.store.recentTxs(10);
  assert.equal(settled!.status, 'success');
  assert.equal(settled!.profit, 9n * 10n ** 14n);
  assert.equal(sends(s.chain), 0);
  assert.equal(again.engine.isLive(), false);
});

test('合约核对不过不能开始实盘：链号、operator、代码任一不符', async t => {
  const s = setup(t);
  s.chain.state.operator = OWNER;
  await s.ready();
  assert.match(s.engine.views.state().verification.reason ?? '', /operator 不是配置的热钱包/);
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR }), rejectsWith('not_verified', 409));
  assert.equal(s.engine.views.state().opportunities.length, 0, '核对不过时不做发现');
  s.chain.state.operator = OPERATOR;
  s.chain.state.chainId = 8453n;
  await s.engine.verify();
  assert.match(s.engine.views.state().verification.reason ?? '', /链号是 8453/);
  s.chain.state.chainId = 1n;
  await s.engine.verify();
  assert.equal(s.engine.views.state().verification.ok, true);
});

test('实盘中合约核对转为不过（owner 换了热钱包）时在开始前被拦下；余额低于下限不能开始、实盘中跌破即停', async t => {
  const s = setup(t);
  await s.ready();
  s.chain.state.balance = 10n ** 15n;
  await s.step();
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR }), rejectsWith('low_balance', 409));
  s.chain.state.balance = 10n ** 16n;
  await s.step();
  await s.goLive();
  s.chain.state.balance = 10n ** 15n;
  await s.step();
  assert.equal(s.engine.isLive(), false);
  assert.match(s.engine.views.state().haltReason ?? '', /热钱包余额 .* 低于下限/);
  assert.equal(sends(s.chain), 0);
  s.chain.state.balance = 10n ** 16n;
  s.chain.state.operator = OWNER;
  await s.step();
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR }), rejectsWith('not_verified', 409));
});

test('实盘中定期核对读到 operator 已被换掉：停实盘并通知，之后核对恢复也不自动重开', async t => {
  const s = setup(t, { profit: () => null });
  await s.ready();
  await s.goLive();
  s.chain.state.operator = OWNER;
  for (let i = 0; i < Math.ceil(REVERIFY_MS / 50_000); i++) { s.advanceClock(50_000); await s.step(); }
  assert.equal(s.engine.isLive(), false);
  assert.match(s.engine.views.state().haltReason ?? '', /operator 不是配置的热钱包/);
  assert.ok(s.notices.some(text => text.includes('已停止实盘')));
  s.chain.state.operator = OPERATOR;
  for (let i = 0; i < 3; i++) { s.advanceClock(50_000); await s.step(); }
  assert.equal(s.engine.views.state().verification.ok, true);
  assert.equal(s.engine.isLive(), false);
});

test('每日 gas 预算放不下这一笔时跳过并记录原因，不停实盘；节点长时间不应答则停', async t => {
  const s = setup(t);
  await s.ready();
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, dailyGasBudgetEth: 0.0005 } });
  // 小费封顶在预算的四分之一，光靠小费撑不破预算：把基础费抬到这一笔的费用上限本身就超过预算。
  s.chain.state.baseFee = 2_000_000_000n;
  await s.goLive();
  // 同一条环路 30 秒内只记一条机会：让它过去，这一轮被拦下的原因才会入库。
  s.advanceClock(31_000);
  await s.step();
  assert.equal(sends(s.chain), 0);
  assert.equal(s.engine.isLive(), true);
  assert.ok(s.engine.views.state().opportunities.some(entry => entry.outcome === 'blocked' && /今日 gas 预算/.test(entry.reason ?? '')));
  s.chain.state.down = true;
  await assert.rejects(async () => s.step());
  assert.equal(s.engine.isLive(), true);
  s.advanceClock(61_000);
  await assert.rejects(async () => s.step());
  assert.equal(s.engine.isLive(), false);
  assert.match(s.engine.views.state().haltReason ?? '', /没有成功应答/);
  // 节点地址不出现在报错里。
  assert.ok(!JSON.stringify(s.engine.views.state()).includes('fake.invalid'));
});

test('区块时效：停在同块 60 秒，即使 RPC 一直应答也不能开始，追上新块后恢复', async t => {
  const s = setup(t);
  await s.ready();
  const first = s.engine.views.state();
  s.advanceClock(MAX_HEAD_LAG_SEC * 1000);
  assert.equal(s.engine.views.state().lagging, false);
  s.advanceClock(1);
  assert.equal(s.engine.views.state().lagging, true, '两次轮询之间也按当前时间判定');
  s.advanceClock(60_000 - MAX_HEAD_LAG_SEC * 1000 - 1);
  await s.engine.tick();
  const stalled = s.engine.views.state();
  assert.equal(stalled.head?.ageSec, 60);
  assert.equal(stalled.lagging, true);
  assert.ok(stalled.lastOkAt! > first.lastOkAt!, '节点可达与区块时效独立');
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  assert.equal(s.engine.isLive(), false);
  await s.step();
  assert.equal(s.engine.views.state().lagging, false);
  await s.goLive();
});

test('区块时效：启动核对期间过期，不创建实盘会话', async t => {
  const s = setup(t);
  await s.ready();
  const release = holdNextVerification(s);
  const start = s.engine.views.start({ confirm: OPERATOR });
  s.advanceClock(MAX_HEAD_LAG_SEC * 1000 + 1);
  release();
  await assert.rejects(start, rejectsWith('lagging', 409));
  assert.equal(s.engine.currentLiveSession(), null);
});

test('区块时效：高度回退立即阻断，回到同一哈希不续期，同高度重组按新块时间判断', async t => {
  const s = setup(t);
  await s.ready();
  const height = s.chain.state.block;
  s.chain.advance(-1);
  await s.engine.tick();
  assert.equal(s.engine.views.state().head?.number, height);
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  s.advanceClock(30_000);
  s.chain.advance(1); // 同哈希却返回更新的时间戳。
  await s.engine.tick();
  assert.equal(s.engine.views.state().head?.ageSec, 30);
  assert.equal(s.engine.views.state().lagging, true);
  s.chain.state.blockHashes.set(height, '0x' + 'bc'.repeat(32));
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, false);
  s.chain.state.blockHashes.set(height, '0x' + 'cd'.repeat(32));
  s.chain.state.blockTimestamps.set(height, s.chain.state.timestamp - 60);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
});

test('区块时效：估费期间刚超过 24 秒，仍在本地报价窗口内也不得签发', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  s.chain.advance();
  s.advanceClock(MAX_HEAD_LAG_SEC * 1000);
  let estimates = 0;
  s.chain.state.hook = method => {
    if (method === 'eth_estimateGas') { estimates++; s.advanceClock(1); }
  };
  await s.engine.tick();
  assert.ok(estimates > 0);
  assert.equal(s.engine.views.state().lagging, true);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  assert.deepEqual(s.store.txTotals(), {});
});

for (const offset of [-1, 1]) test(`区块时效：账户高度比块头${offset < 0 ? '落后' : '超前'}，追平后同块重核才能恢复`, async t => {
  const s = setup(t);
  await s.ready();
  s.chain.state.hook = method => {
    if (method === 'eth_blockNumber') { s.chain.advance(offset); s.chain.state.nonce = 1; }
  };
  await s.step();
  s.chain.state.hook = null;
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  s.chain.advance(-offset);
  s.chain.state.nonce = 0;
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, false);
  assert.equal(s.engine.views.state().wallet?.nonce, 0);
  await s.goLive();
});

for (const kind of ['未来 120 秒', '误用毫秒'] as const) test(`区块时效：时间戳${kind}不能启动或交易`, async t => {
  const s = setup(t);
  await s.ready();
  s.chain.advance();
  const { block, timestamp } = s.chain.state;
  s.chain.state.blockTimestamps.set(block, kind === '误用毫秒' ? timestamp * 1000 : timestamp + 120);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  s.advanceClock(60_000);
  await s.engine.tick();
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  s.advanceClock(60_000);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true, '本机时钟追上首次读到的异常时间戳时仍不得启用旧块');
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  await s.step();
  await s.goLive();
  await s.step();
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
});

for (const future of [true, false]) test(`区块时效：同高度切叉并回退后重见 A，${future ? '时钟已追上' : '时间戳被改写'}也不续期`, async t => {
  const s = setup(t);
  await s.ready();
  s.chain.advance();
  const { block, timestamp, blockHashes, blockTimestamps } = s.chain.state;
  const a = '0x' + 'aa'.repeat(32);
  // 改写场景两份时间戳都在 24 秒内，只能由同哈希时间矛盾拦截。
  const intervalSec = future ? 60 : 5;
  blockHashes.set(block, a);
  blockTimestamps.set(block, timestamp + (future ? 120 : 0));
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, future);
  s.advanceClock(intervalSec * 1000);
  blockHashes.set(block, '0x' + 'bb'.repeat(32));
  blockTimestamps.set(block, timestamp + intervalSec);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, false, '新分叉独立核对');
  s.chain.advance(-1);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  s.advanceClock(intervalSec * 1000);
  s.chain.advance();
  blockHashes.set(block, a);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
  await s.step();
  await s.goLive();
});

test('区块时效：同高度哈希过多时仍结清旧单，不以淘汰或重见旧哈希解锁交易', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const [sent] = s.store.openTxs();
  assert.ok(sent);
  s.engine.views.stop();
  const { block, blockHashes } = s.chain.state;
  const first = '0x' + block.toString(16).padStart(64, '0');
  for (let i = 1; i <= 16; i++) {
    blockHashes.set(block, '0x' + i.toString(16).padStart(64, '0'));
    if (i === 16) s.chain.mine(sent.hash, 'success');
    await s.engine.tick();
    assert.equal(s.engine.views.state().lagging, i === 16);
  }
  assert.deepEqual(s.store.txTotals(), { success: 1 });
  blockHashes.set(block, first);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
  await s.step();
  await s.goLive();
});

test('区块时效：迟到的新块仍结清旧单，不补发新单', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  await s.step();
  const [sent] = s.store.openTxs();
  assert.ok(sent);
  s.chain.advance();
  s.chain.mine(sent.hash, 'success');
  s.advanceClock(30_000);
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  assert.equal(s.engine.isLive(), true);
  assert.deepEqual(s.store.txTotals(), { success: 1 });
  assert.deepEqual(s.attempts, { signs: 1, broadcasts: 1 });
});

test('节点的最新区块落后时不发现也不能开始', async t => {
  const s = setup(t);
  await s.ready();
  s.advanceClock(60_000);
  await s.engine.tick();
  s.chain.state.block++;
  await s.engine.tick();
  assert.equal(s.engine.views.state().lagging, true);
  await assert.rejects(async () => s.engine.views.start({ confirm: OPERATOR }), rejectsWith('lagging', 409));
});

test('参数与白名单：越界的参数整份拒绝；起始代币不能删；加入的代币从链上读符号与精度', async t => {
  const s = setup(t);
  await s.ready();
  assert.throws(() => s.engine.views.settings({ settings: { ...TEST_SETTINGS, bribeShare: 0.99 } }), SettingsError);
  assert.throws(() => s.engine.views.settings({ settings: { ...TEST_SETTINGS, extra: 1 } }), /不认识的参数/);
  assert.throws(() => s.engine.views.settings(null), rejectsWith('invalid_body', 400));
  assert.deepEqual(s.engine.views.state().settings, TEST_SETTINGS);
  await assert.rejects(async () => s.engine.views.tokens({ action: 'remove', address: WETH }), rejectsWith('start_token', 400));
  await assert.rejects(async () => s.engine.views.tokens({ action: 'add', address: '0x12' }), rejectsWith('invalid_address', 400));
  await assert.rejects(async () => s.engine.views.tokens({ action: 'add', address: '0x' + '9'.repeat(40) }), rejectsWith('not_token', 400));
  await assert.rejects(async () => s.engine.views.tokens({ action: 'drop', address: AERO }), rejectsWith('invalid_action', 400));
  const expectedStart = [...TOKENS.slice(0, 2)].sort((a, b) => (a.address < b.address ? -1 : 1));
  assert.deepEqual(await s.engine.views.tokens({ action: 'remove', address: AERO.toUpperCase().replace('0X', '0x') }), { tokens: expectedStart });
  await assert.rejects(async () => s.engine.views.tokens({ action: 'remove', address: AERO }), rejectsWith('not_found', 404));
  assert.equal(s.engine.views.state().directory.pools, 2, '移出立即生效，不等目录刷新');
  await s.step();
  assert.equal(s.engine.views.state().directory.pools, 2, '去掉代币后目录里不再有它的池子');
  const added = await s.engine.views.tokens({ action: 'add', address: AERO }) as { tokens: TokenInfo[] };
  assert.deepEqual(added.tokens.find(token => token.address === AERO), TOKENS[2]);
  await s.step();
  assert.equal(s.engine.views.state().directory.pools, 3);
});

test('默认代币：已种过又被用户移除的默认代币不再加回，新增的默认代币自动补入', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-engine-'));
  const FIRST_DEFAULT = DEFAULT_MIDDLE_TOKENS[0]!, LAST_DEFAULT = DEFAULT_MIDDLE_TOKENS.at(-1)!;
  // 已初始化的库：记录了 FIRST_DEFAULT 曾种过但被用户移除；LAST_DEFAULT 是新版新增的默认代币。
  const legacy = openMevStore(join(dir, MEV_FILE));
  for (const token of TOKENS) legacy.putToken(token, Date.UTC(2026, 10, 1));
  legacy.writeState('seeded', true, Date.UTC(2026, 10, 1));
  legacy.writeState('seededTokens', [FIRST_DEFAULT], Date.UTC(2026, 10, 1));
  legacy.close();
  const chainTokens = [...TOKENS, { address: FIRST_DEFAULT, symbol: 'USDT', decimals: 6 }, { address: LAST_DEFAULT, symbol: 'UNI', decimals: 18 }];
  const s = setup(t, { dir, chainTokens });
  // 在 setup 的清理（关库）之后再删目录。
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await s.ready();
  const listed = () => s.store.tokens().map(token => token.address);
  assert.ok(listed().includes(LAST_DEFAULT), '新加的默认代币应补入');
  assert.ok(!listed().includes(FIRST_DEFAULT), '旧默认代币用户移除过，不再加回');
  assert.deepEqual(new Set(s.store.readState<string[]>('seededTokens')), new Set(DEFAULT_MIDDLE_TOKENS));
  await s.engine.views.tokens({ action: 'remove', address: LAST_DEFAULT });
  s.advanceClock(11 * 60_000);
  await s.step();
  await s.step();
  assert.ok(!listed().includes(LAST_DEFAULT), '移除后刷新目录也不再加回');
  // 重启后同样不加回。
  s.closeFirst();
  const again = s.open();
  await again.engine.verify();
  await s.step(again.engine);
  assert.ok(!again.store.tokens().some(token => token.address === LAST_DEFAULT));
});

test('新池型与目录筛选：v2 登记费率与场所正确，降低深度后在下个新区块发现浅池', async t => {
  const v2 = FACTORIES.find(factory => factory.label === 'SushiSwap v2')!;
  const pools = makePools();
  const pool = (factory: FactoryInfo, tier: bigint | undefined, fee: bigint, depthUsd: number, serial: number): FakePool => {
    const [token0, token1] = WETH < USDC ? [WETH, USDC] : [USDC, WETH];
    const price = USD[token0]! / USD[token1]! * 10 ** (decimalsOf(token1) - decimalsOf(token0));
    const reserve0 = depthUsd / USD[token0]! * 10 ** decimalsOf(token0);
    return { address: '0x' + (0xbeef0000 + serial).toString(16).padStart(40, '0'), factory, token0, token1, ...(tier === undefined ? {} : { tier }), fee, price,
      depth: factory.kind === KIND_V2 ? reserve0 : reserve0 * Math.sqrt(price) };
  };
  const deepV2 = pool(v2, undefined, 0n, 900_000, 1), shallow = pool(uniswap, 3000n, 3000n, 1_000, 2);
  const s = setup(t, { pools: [...pools, deepV2, shallow] });
  await s.ready();
  const view = s.engine.views.state();
  assert.equal(view.directory.pools, 4, '三个原有池子加 v2 池子；过浅的不进目录');
  const listed = view.pools.find(entry => entry.address === deepV2.address);
  assert.ok(listed && listed.kind === 'SushiSwap v2' && listed.feePpm === 3_000 && listed.usable, JSON.stringify(listed));
  assert.ok(!view.pools.some(entry => entry.address === shallow.address));
  assert.ok(view.pools.some(entry => entry.kind === 'SushiSwap v3'));
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, minDepthUsd: 1_000 } });
  assert.ok(!s.engine.views.state().pools.some(entry => entry.address === shallow.address));
  await s.step();
  assert.ok(s.store.pools().some(entry => entry.address === shallow.address), '首个新区块重查并持久化，省去十分钟等待');
  assert.equal(s.engine.views.state().pools.find(p => p.address === shallow.address)?.usable, false, '目录快照不能替代出价区块的深度');
  const refreshed = s.engine.views.state().directory.at;
  await s.step();
  assert.equal(s.engine.views.state().directory.at, refreshed, '目录发现后下一块按新池子读状态');
  assert.equal(s.engine.views.state().pools.find(p => p.address === shallow.address)?.usable, true);
  s.engine.views.settings({ settings: TEST_SETTINGS });
  assert.equal(s.engine.views.state().pools.find(p => p.address === shallow.address)?.usable, false);
  s.engine.views.settings({ settings: TEST_SETTINGS });
  await s.step();
  assert.equal(s.engine.views.state().directory.at, refreshed, '提高或重复保存门槛均不额外发现目录');
});

test('目录发现途中降低深度：丢弃旧代结果，下块发现失败保留完整目录，30 秒后自愈', async t => {
  const s = setup(t);
  await s.ready();
  s.engine.views.settings({ settings: { ...TEST_SETTINGS, minDepthUsd: 100_000_000 } });
  s.advanceClock(10 * 60_000); await s.step();
  assert.deepEqual(s.store.pools(), []);
  let lowered = false;
  s.chain.state.poolReply = (_address, method) => {
    if (!lowered && method === selector('getReserves()')) {
      lowered = true;
      s.engine.views.settings({ settings: { ...TEST_SETTINGS, minDepthUsd: 1_000 } });
    }
    return undefined;
  };
  s.advanceClock(10 * 60_000); await s.step();
  assert.ok(lowered);
  assert.deepEqual(s.store.pools(), []);
  s.chain.state.poolReply = (_address, method) => method === selector('getReserves()') ? null : undefined;
  await s.step();
  const failed = s.engine.views.state().directory;
  assert.match(failed.error ?? '', /状态读取不完整/);
  assert.deepEqual(s.store.pools(), []);
  s.chain.state.poolReply = null;
  await s.step();
  assert.equal(s.engine.views.state().directory.at, failed.at);
  s.advanceClock(30_000); await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.equal(s.store.pools().length, 3);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
});

test('合约登记的 v2 类费率与本版本不一致时核对不过', async t => {
  const s = setup(t);
  const v2 = FACTORIES.find(factory => factory.kind === KIND_V2)!;
  s.chain.state.factoryFees.set(v2.address, BigInt(v2.feeBps + 1));
  await s.ready();
  assert.match(s.engine.views.state().verification.reason ?? '', new RegExp(`${v2.label} 费率与本版本不一致`));
  s.chain.state.factoryFees.clear();
  await s.engine.verify();
  assert.equal(s.engine.views.state().verification.ok, true);
});

test('目录刷新时池子状态的子调用失败（推不出美元价）：按刷新失败处理，沿用旧目录并报错，不清空', async t => {
  const s = setup(t);
  await s.ready();
  const before = s.engine.views.state().directory.pools;
  assert.ok(before > 0);
  s.chain.state.failPoolState = true;
  s.advanceClock(11 * 60_000);
  await s.step();
  const directory = s.engine.views.state().directory;
  assert.equal(directory.pools, before);
  assert.match(directory.error ?? '', /推不出 WETH 的美元价/);
  assert.equal(s.store.pools().length, before, '库里的目录也没被清空');
  s.chain.state.failPoolState = false;
  s.advanceClock(11 * 60_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
});

test('MEV 部分目录读取：定价锚可用时保留完整目录，失败后继续逐块筛选，30 秒后重试', async t => {
  const pools = makePools(true), target = pools[2]!.address;
  const simulated = new Set<string>();
  const s = setup(t, { pools, profit: call => { for (const address of call.pools) simulated.add(address); return profitable(call); } });
  await s.ready();
  const before = s.store.pools();
  assert.equal(before.length, 4);
  assert.ok(simulated.has(target), '非锚池原先有进入模拟的环路');
  let slow = true;
  s.chain.state.poolReply = (address, method) => {
    if (address !== target || method !== selector('getReserves()')) return;
    if (slow) { s.advanceClock(45_000); slow = false; }
    return null;
  };
  s.advanceClock(10 * 60_000);
  await s.step();
  const partial = s.engine.views.state();
  assert.match(partial.directory.error ?? '', /状态读取不完整/);
  assert.equal(partial.directory.pools, before.length);
  assert.deepEqual(s.store.pools(), before);
  assert.equal(partial.pools.find(pool => pool.address === target)?.usable, false);

  simulated.clear();
  await s.step();
  const nextBlock = s.engine.views.state();
  assert.equal(nextBlock.directory.at, partial.directory.at, '慢刷新完成后给逐区块读取留出时间');
  assert.equal(nextBlock.pools.find(pool => pool.address === target)?.usable, false);
  assert.ok(simulated.has(pools[0]!.address), '健康的 WETH/USDC 环路继续模拟');
  assert.ok(!simulated.has(target), '缺少当前区块状态的环路没有进入模拟');
  s.advanceClock(26_000);
  await s.step();
  const retry = s.engine.views.state().directory;
  assert.ok(retry.at! > partial.directory.at!);
  assert.match(retry.error ?? '', /状态读取不完整/);
  assert.deepEqual(s.store.pools(), before);

  s.chain.state.poolReply = null;
  s.advanceClock(28_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  await s.step();
  assert.ok(simulated.has(target));
  assert.equal(sends(s.chain), 0);
});

test('MEV 部分目录读取：v2 储备缺一项、v3 价格或流动性无法解码均报错，成功读到零深度可以剔除', async t => {
  const pools = makePools(true), reserve = pools[2]!, concentrated = pools[3]!;
  const s = setup(t, { pools });
  await s.ready();
  for (const [address, method, reply] of [
    [reserve.address, 'getReserves()', '0x' + '0'.repeat(64)],
    [concentrated.address, 'slot0()', '0x01'],
    [concentrated.address, 'liquidity()', '0x'],
  ] as const) {
    s.chain.state.poolReply = (target, data) => target === address && data === selector(method) ? reply : undefined;
    s.advanceClock(10 * 60_000);
    await s.step();
    assert.match(s.engine.views.state().directory.error ?? '', /状态读取不完整/, method);
    assert.equal(s.store.pools().length, 4);
  }
  s.chain.state.poolReply = null;
  reserve.depth = 0;
  concentrated.depth = 0;
  s.advanceClock(30_000);
  await s.step();
  const complete = s.engine.views.state();
  assert.equal(complete.directory.error, null);
  assert.equal(complete.directory.pools, 2);
  assert.deepEqual(s.store.pools().map(pool => pool.address), pools.slice(0, 2).map(pool => pool.address));
});

for (const earns of [false, true]) test(`MEV 目录失败重试保留健康环路的${earns ? '机会记录间隔' : '无盈利模拟冷却'}`, async t => {
  const pools = makePools(), s = setup(t, { pools, profit: earns ? profitable : () => null });
  const count = () => earns ? s.store.recentOpportunities(60).length : s.engine.views.state().counters.simulated;
  await s.ready();
  s.chain.state.poolReply = (address, method) => address === pools[2]!.address && method === selector('getReserves()') ? null : undefined;
  s.advanceClock(10 * 60_000);
  await s.step();
  const failed = s.engine.views.state().directory;
  assert.match(failed.error ?? '', /读取不完整/);
  const initial = count();
  s.advanceClock(26_000);
  await s.step(); // 失败后第 28 秒，健康环路正常处理。
  const beforeRetry = count();
  assert.ok(beforeRetry > initial);
  await s.step(); // 第 30 秒，目录重试仍然失败。
  const retried = s.engine.views.state().directory;
  assert.ok(retried.at! > failed.at!);
  assert.match(retried.error ?? '', /读取不完整/);
  await s.step();
  assert.equal(count(), beforeRetry, '距上次处理只有 4 秒');
  s.advanceClock(24_000);
  await s.step();
  assert.ok(count() > beforeRetry, '满 30 秒后恢复处理');
});

for (const earns of [false, true]) test(`MEV 环路在模拟中移出后重新加入，不继承旧环路的${earns ? '记录时间' : '冷却时间'}`, async t => {
  const pools = makePools(true), target = pools[2]!.address, s = setup(t, { pools });
  let removal: Promise<unknown> | undefined, simulations = 0;
  s.chain.state.profit = call => {
    if (call.pools.includes(target)) {
      simulations++;
      removal ??= s.engine.views.tokens({ action: 'remove', address: AERO });
    }
    return earns ? profitable(call) : null;
  };
  await s.ready();
  assert.ok(removal && simulations > 0);
  await removal;
  const count = () => earns ? s.store.recentOpportunities(60).filter(row => row.cycleId.includes(target)).length : simulations;
  const before = count();
  await s.engine.views.tokens({ action: 'add', address: AERO });
  await s.step();
  await s.step();
  assert.ok(count() > before, '重新进目录的环路应立即使用当前区块处理');
});

test('MEV 目录发现不完整：工厂查询、非锚池费率或代币读取失败时保留完整目录并重试', async t => {
  const pools = makePools(true), s = setup(t, { pools });
  await s.ready();
  const before = s.store.pools(), factories = new Set(FACTORIES.map(factory => factory.address));
  assert.equal(before.length, 4);
  for (const [address, signature, answer] of [
    [uniV2.address, 'getPair(address,address)', null],
    [factoryNamed('SushiSwap v2').address, 'getPair(address,address)', '0x12'],
    [pools[3]!.address, 'fee()', null],
    [pools[2]!.address, 'token0()', '0x12'],
    [pools[3]!.address, 'token1()', '0x' + 'ff'.repeat(32)],
  ] as const) {
    s.chain.state.poolReply = (target, method) => target === address && method === selector(signature) ? answer : undefined;
    s.advanceClock(10 * 60_000);
    await s.step();
    assert.match(s.engine.views.state().directory.error ?? '', /读取不完整/, signature);
    assert.deepEqual(s.store.pools(), before, signature);
  }
  s.chain.state.poolReply = target => factories.has(target) ? null : undefined;
  s.advanceClock(30_000);
  await s.step();
  assert.match(s.engine.views.state().directory.error ?? '', /读取不完整/);
  assert.deepEqual(s.store.pools(), before, '全部工厂读取失败时也不能写成空目录');
  s.chain.state.poolReply = null;
  s.advanceClock(28_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.deepEqual(s.store.pools(), before);
});

test('MEV 目录发现完整：排除自报代币不符或费率过高的池子，工厂全回零地址可写入空目录', async t => {
  const pools = makePools(true), s = setup(t, { pools });
  await s.ready();
  const zero = '0x' + '0'.repeat(64);
  s.chain.state.poolReply = (address, method) => {
    if (address === pools[2]!.address && method === selector('token1()')) return zero;
    if (address === pools[3]!.address && method === selector('fee()')) return '0x' + (100_000).toString(16).padStart(64, '0');
    return undefined;
  };
  s.advanceClock(10 * 60_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.deepEqual(s.store.pools().map(pool => pool.address), pools.slice(0, 2).map(pool => pool.address));
  const factories = new Set(FACTORIES.map(factory => factory.address));
  s.chain.state.poolReply = target => factories.has(target) ? zero : undefined;
  s.advanceClock(10 * 60_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.deepEqual(s.store.pools(), []);
});

test('MEV 目录定宽整数：单个池子应答的高位非零时保留目录并重试，合法边界按池型筛选', async t => {
  const pools = makePools(true), aero = pools[2]!, concentrated = pools[3]!;
  const classic = { ...aero, factory: factoryNamed('SushiSwap v2'), address: '0x' + '05'.repeat(20) };
  const s = setup(t, { pools: [...pools, classic] });
  await s.ready();
  const before = s.store.pools();
  assert.equal(before.length, 5);
  const words = (...values: bigint[]): string => abiEncode(values.map(() => 'uint'), values);
  const limit24 = 1n << 24n, limit112 = 1n << 112n, limit128 = 1n << 128n, limit160 = 1n << 160n;
  for (const [label, pool, signature, answer] of [
    ['v3 费率', concentrated, 'fee()', words(limit24)],
    ['SushiSwap v3 费率', pools[1]!, 'fee()', words(limit24)],
    ['价格', concentrated, 'slot0()', words(limit160)],
    ['流动性', concentrated, 'liquidity()', words(limit128)],
    ['第一项储备', classic, 'getReserves()', words(limit112, 1n)],
    ['第二项储备', classic, 'getReserves()', words(1n, limit112)],
  ] as const) await t.test(label, async () => {
    s.chain.state.poolReply = (address, method) => address === pool.address && method === selector(signature) ? answer : undefined;
    s.advanceClock(10 * 60_000);
    await s.step();
    assert.match(s.engine.views.state().directory.error ?? '', /读取不完整/);
    assert.deepEqual(s.store.pools(), before);
    if (signature !== 'fee()') {
      await s.step();
      assert.equal(s.engine.views.state().pools.find(entry => entry.address === pool.address)?.usable, false);
    }
    s.chain.state.poolReply = null;
    s.advanceClock(28_000);
    await s.step();
    assert.equal(s.engine.views.state().directory.error, null);
    assert.deepEqual(s.store.pools(), before);
  });

  s.chain.state.poolReply = (address, method) => {
    if (address === classic.address && method === selector('getReserves()')) return words(limit112 - 1n, limit112 - 1n);
    if (address === aero.address && method === selector('getReserves()')) return words(limit112 - 1n, limit112 - 1n);
    if (address === concentrated.address && method === selector('liquidity()')) return words(limit128 - 1n);
    if (address === concentrated.address && method === selector('slot0()')) return words(limit160 - 1n);
    return undefined;
  };
  s.advanceClock(10 * 60_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.deepEqual(s.store.pools(), before, '只读需要的字段，合法上界应能进入目录');

  s.chain.state.poolReply = (address, method) => {
    if (address === pools[1]!.address && method === selector('fee()')) return words(limit24 - 1n);
    if (address === concentrated.address && method === selector('fee()')) return words(100_000n);
    return undefined;
  };
  s.advanceClock(10 * 60_000);
  await s.step();
  assert.equal(s.engine.views.state().directory.error, null);
  assert.deepEqual(new Set(s.store.pools().map(pool => pool.address)), new Set([pools[0]!.address, aero.address, classic.address]));
});

for (const fails of [false, true]) test(`MEV 目录刷新期间移出代币：${fails ? '失败' : '成功'}应答到达后，内存和磁盘均保留最新白名单`, async t => {
  const s = setup(t);
  await s.ready();
  let removal: Promise<unknown> | undefined;
  s.chain.state.poolReply = (_address, method) => {
    if (method === selector('getReserves()')) removal = s.engine.views.tokens({ action: 'remove', address: AERO });
    if (fails && (method === selector('slot0()') || method === selector('getReserves()'))) return null;
  };
  s.advanceClock(10 * 60_000);
  await s.step();
  assert.ok(removal);
  await removal;
  assert.equal(s.engine.views.state().directory.pools, 2);
  assert.equal(s.store.pools().length, 2);
  s.closeFirst();
  const again = s.open();
  assert.equal(again.engine.views.state().directory.pools, 2, '重启后首轮读取之前也不能出现已移出的池子');
});

test('MEV 目录重启兼容旧库：清理旧刷新写回的已移出代币池子', async t => {
  const s = setup(t);
  await s.ready();
  const oldPools = s.store.pools();
  await s.engine.views.tokens({ action: 'remove', address: AERO });
  s.store.replacePools(oldPools, 0); // 旧版本在移出之后收到刷新应答，按旧名单写回。
  s.closeFirst();
  const again = s.open();
  assert.equal(again.engine.views.state().directory.pools, 2);
  assert.equal(again.store.pools().length, 2);
});

test('实盘中目录刷新很慢（超过节点失联判定）：刷新期间的成功应答算节点可用，不停实盘', async t => {
  const s = setup(t, { profit: () => null });
  await s.ready();
  await s.goLive();
  await s.engine.views.tokens({ action: 'remove', address: AERO });
  // 每个 eth_call 走 25 秒：一轮刷新远超 RPC_DOWN_HALT_MS。
  let elapsed = 0;
  s.chain.state.hook = method => { if (method === 'eth_call') { s.advanceClock(25_000); elapsed += 25_000; } };
  await s.step();
  s.chain.state.hook = null;
  assert.ok(elapsed > RPC_DOWN_HALT_MS, `刷新只走了 ${elapsed} 毫秒，测不到停机条件`);
  await s.step();
  assert.equal(s.engine.isLive(), true, s.engine.views.state().haltReason ?? '');
});

test('multicall 超过一个批量请求的块数：分批发出，结果按子调用顺序对齐', async () => {
  const chain = createFakeChain({ executor: EXECUTOR, owner: OWNER, operator: OPERATOR, tokens: TOKENS, pools: makePools() });
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
  const count = MULTICALL_CHUNK * BATCH_CHUNKS * 2 + 7;
  // 替身代币的 balanceOf(x) 回显 x：每个子调用的应答都是自己的序号，整块或整批错位都看得出来。
  const holder = (index: number): string => '0x' + (index + 1).toString(16).padStart(40, '0');
  const calls = Array.from({ length: count }, (_, index) => ({ target: TOKENS[index % TOKENS.length]!.address, data: callData('balanceOf(address)', ['address'], [holder(index)]) }));
  const results = await multicall(rpc, calls, 'latest');
  assert.equal(results.length, count);
  results.forEach((result, index) => assert.equal(new AbiReader(result.data).uint(0), BigInt(index + 1), `第 ${index} 个`));
  assert.equal(chain.state.calls.filter(method => method === 'eth_call').length, Math.ceil(count / MULTICALL_CHUNK));
});

test('手动加代币：读代币期间白名单被补满时，加入前重查上限并拒绝', async t => {
  const extra = { address: '0x' + 'ab'.repeat(20), symbol: 'EXTRA', decimals: 18 };
  const s = setup(t, { chainTokens: [...TOKENS, extra] });
  await s.ready();
  let filled = false;
  s.chain.state.hook = method => {
    if (method !== 'eth_call' || filled) return;
    filled = true;
    for (let index = 0; s.store.tokens().length < MAX_TOKENS; index++) s.store.putToken({ address: '0x' + (0xf00d0000 + index).toString(16).padStart(40, '0'), symbol: `F${index}`, decimals: 18 }, 0);
  };
  await assert.rejects(async () => s.engine.views.tokens({ action: 'add', address: extra.address }), rejectsWith('too_many', 409));
  s.chain.state.hook = null;
  assert.equal(s.store.tokens().length, MAX_TOKENS);
  assert.ok(!s.store.tokens().some(token => token.address === extra.address));
});

test('MEV 视图热路径缓存、池子预排序不改原始顺序、minDepthUsd 调整实时生效、事务回滚与 UTC 跨日失效', async t => {
  const s = setup(t);
  await s.ready();
  await s.goLive();
  const rawOrderBefore = s.store.pools().map(p => p.address);
  await s.step();
  assert.deepEqual(s.store.pools().map(p => p.address), rawOrderBefore, '预排序不得修改 store.pools 顺序');

  const firstView = s.engine.views.state();
  assert.ok(firstView.pools.length >= 2);
  for (let i = 1; i < firstView.pools.length; i++) {
    assert.ok(firstView.pools[i - 1]!.depthUsd >= firstView.pools[i]!.depthUsd, 'pools 应按深度降序预排');
  }
  const usableBefore = firstView.directory.usable;
  assert.ok(usableBefore > 0);

  // 调高 minDepthUsd 超过最大池子深度后，views.state() 必须立刻刷新 usable 与 pools[i].usable
  const maxDepth = firstView.pools[0]!.depthUsd;
  s.engine.views.settings({ settings: { ...firstView.settings, minDepthUsd: Math.ceil(maxDepth) + 10_000 } });
  const tightView = s.engine.views.state();
  assert.equal(tightView.directory.usable, 0);
  assert.ok(tightView.pools.every(p => !p.usable));
  s.engine.views.settings({ settings: firstView.settings });
  assert.equal(s.engine.views.state().directory.usable, usableBefore);

  // 事务回滚绝不能残留脏缓存
  const oppsBefore = s.engine.views.state().opportunities.length;
  const obsBefore = s.engine.views.state().today.observed.count;
  assert.throws(() => {
    s.store.transaction(() => {
      s.store.addOpportunity({
        at: firstView.checkedAt, block: 999, cycleId: 'rollback-cycle', path: 'ROLL -> BACK', start: WETH,
        edgeBps: 50, amountIn: 10n ** 18n, profit: 10n ** 15n, profitUsd: 10, costUsd: 1, netUsd: 9, outcome: 'observed', reason: null,
      });
      throw new Error('force rollback');
    });
  }, /force rollback/);
  assert.equal(s.engine.views.state().opportunities.length, oppsBefore, '回滚后不得在缓存中残留机会记录');
  assert.equal(s.engine.views.state().today.observed.count, obsBefore);

  // 直接写入库（旁路 engine）及跨 UTC 零点必须立即体现
  const [tx] = s.store.recentTxs(1);
  assert.ok(tx);
  s.chain.mine(tx!.hash, 'success', { profit: 10n ** 15n });
  await s.step();
  const sameDay = s.engine.views.state();
  assert.equal(sameDay.today.success, 1);
  assert.ok(sameDay.totals.success >= 1);

  s.advanceClock(2 * 86_400_000);
  const nextUtcDay = s.engine.views.state();
  assert.equal(nextUtcDay.today.success, 0, '跨 UTC 日后 today 统计必须归零重算');
  assert.equal(nextUtcDay.totals.success, sameDay.totals.success, '历史累计 totals 保持不变');

  // 新区块触发 lagging 且早退（states.clear 后未重读池子）时，价格与池子可用态须立即清零，不滞留旧块缓存
  s.chain.advance(1);
  s.advanceClock(30_000);
  await s.engine.tick();
  const clearedView = s.engine.views.state();
  assert.equal(clearedView.lagging, true);
  assert.equal(clearedView.directory.usable, 0);
  assert.ok(clearedView.pools.every(p => p.depthUsd === 0 && !p.usable));
  assert.ok(clearedView.tokens.filter(tk => tk.address !== USDC).every(tk => tk.priceUsd === null));

  // tokens 移出与直接 putToken 均联动更新 tokens 与 pools 视图
  await s.engine.views.tokens({ action: 'remove', address: AERO });
  const afterRemove = s.engine.views.state();
  assert.ok(!afterRemove.tokens.some(tk => tk.address === AERO));
  assert.ok(afterRemove.pools.every(p => p.token0 !== 'AERO' && p.token1 !== 'AERO'));

  // prune 清理超过保留期机会须触发 oppVer 失效
  const oldAt = nextUtcDay.checkedAt - 30 * 86_400_000;
  s.store.addOpportunity({
    at: oldAt, block: 1, cycleId: 'old-cycle', path: 'OLD -> PRUNE', start: WETH,
    edgeBps: 10, amountIn: 10n ** 18n, profit: 10n ** 15n, profitUsd: 3, costUsd: 1, netUsd: 2, outcome: 'observed', reason: null,
  });
  assert.ok(s.engine.views.state().opportunities.some(o => o.path === 'OLD -> PRUNE'));
  s.store.prune(nextUtcDay.checkedAt + 100_000);
  assert.ok(!s.engine.views.state().opportunities.some(o => o.path === 'OLD -> PRUNE'));

  // P3 浅拷贝防御：修改返回副本中的对象字段不得污染后续 state() 缓存
  const snapA = s.engine.views.state();
  if (snapA.pools[0]) snapA.pools[0].depthUsd = -999;
  snapA.today.observed.count = -1;
  const snapB = s.engine.views.state();
  assert.notEqual(snapB.pools[0]?.depthUsd, -999);
  assert.notEqual(snapB.today.observed.count, -1);
});

test('以太坊主网 PBS 私有 Bundle 模式：走多 Builder 扇出、记 bribeWei 与 Builder 统计，全失败也绝不滑落公开内存池', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-pbs-'));
  let clock = Date.UTC(2026, 11, 1, 12);
  const now = () => clock;
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR, tokens: TOKENS, pools: makePools(), now,
    profit: call => call.amountIn / 50n,
  });
  chain.state.balance = 5n * 10n ** 17n;
  chain.state.baseFee = 500_000_000n;
  const store = openMevStore(join(dir, MEV_FILE));
  for (const token of TOKENS) store.putToken(token, now());
  store.writeState('seeded', true, now());
  store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], now());
  const pbsSettings: Settings = {
    ...DEFAULT_SETTINGS,
    submitMode: 'bundle',
    bribeShare: 0.7,
    minNetUsd: 1,
    builderEndpoints: ['https://b1.example.invalid', 'https://b2.example.invalid'],
  };
  store.writeState('settings', pbsSettings, now());
  const builderCalls: { url: string; method: string; sig: string }[] = [];
  let failAllBuilders = false;
  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
  const engine = createMevEngine({
    store, rpc, sendRpc: rpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: KEY,
    identityPrivateKey: '0x' + '55'.repeat(32),
    fetchImpl: async (url, init) => {
      const req = JSON.parse(String(init?.body)) as { id: number; method: string };
      const sig = String((init?.headers as Record<string, string>)?.['X-Flashbots-Signature'] ?? '');
      builderCalls.push({ url: String(url), method: req.method, sig });
      if (failAllBuilders) {
        return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'invalid bundle' } });
      }
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { bundleHash: '0x' + 'aa'.repeat(32) } });
    },
    now, log() {}, notify() {},
  });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });

  await engine.verify();
  clock += 12_000; chain.advance(1); await engine.tick();
  clock += 12_000; chain.advance(1); await engine.tick();
  const seen = engine.views.state();
  await engine.views.start({ confirm: OPERATOR, fault: seen.fault, haltReason: seen.haltReason });
  clock += 12_000; chain.advance(1); await engine.tick();

  assert.equal(sends(chain), 0, 'PBS 私有 Bundle 模式绝不调用公开 eth_sendRawTransaction');
  assert.equal(builderCalls.length, 2, '向 2 个 Builder 端点并发扇出 eth_sendBundle');
  assert.ok(builderCalls.every(c => c.method === 'eth_sendBundle' && c.sig.includes(':0x')));
  const view = engine.views.state();
  assert.equal(view.builders.length, 2);
  assert.ok(view.builders.every(b => b.accepted === 1));
  const [tx] = store.openTxs();
  assert.ok(tx && tx.submitMode === 'bundle' && tx.bundleHash === '0x' + 'aa'.repeat(32));
  const parsed = Transaction.from(tx.raw);
  assert.equal(parsed.maxPriorityFeePerGas, 0n, 'WETH PBS 私有 Bundle 优先费为 0，改走 block.coinbase 贿赂');

  // 上链结清计入 bribeWei
  chain.mine(tx.hash, 'success', { profit: 3n * 10n ** 15n, bribeWei: 7n * 10n ** 15n });
  // 下一轮全部 Builder 确定性拒收：同样绝不滑落公开内存池
  failAllBuilders = true;
  clock += 12_000; chain.advance(1); await engine.tick();
  assert.equal(sends(chain), 0, 'Builder 全拒收也严禁滑落公开内存池');
  assert.equal(engine.views.state().today.bribeEth, 0.007);
});

test('旧 Base 链数据库（chainId 8453 或仅含 Base 代币的观察库）防混用：打开时明确拒绝而不污染以太坊主网台账', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-chain-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, MEV_FILE);
  const s1 = openMevStore(file);
  s1.writeState('chainId', 8453, Date.now());
  s1.close();
  assert.throws(() => openMevStore(file, 1n), /链号 8453|8453|不符/);

  // 仅在观察模式跑过的旧 Base 库（无 chainId 键、transactions 为空，但 tokens 含 Base WETH）同样必须拒绝
  const file2 = join(dir, 'base-observe.sqlite');
  const s2 = openMevStore(file2, 8453n);
  s2.putToken({ address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 }, Date.now());
  s2.close();
  // 删除 chainId 模拟早期 Base V1 未写 chainId 键的观察库
  const rawDb = new DatabaseSync(file2);
  rawDb.prepare("DELETE FROM state WHERE key = 'chainId'").run();
  rawDb.close();
  assert.throws(() => openMevStore(file2, 1n), /旧 Base 链记录/);
});

test('过期私有 Bundle 在 nonce 未被消费时不触发每块 eth_getTransactionReceipt 放大', async t => {
  const s = setup(t);
  const nowMs = Date.now();
  for (let i = 0; i < 20; i++) {
    s.store.recordTx({
      hash: `0x${(i + 100).toString(16).padStart(64, '0')}`,
      nonce: 0,
      raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
      createdAt: nowMs,
      deadlineBlock: 1,
      submitMode: 'bundle',
      maxFeePerGas: 10n ** 9n,
      maxPriorityFeePerGas: 0n,
      worstCostWei: 10n ** 14n,
      opportunityId: null,
      start: WETH,
      path: 'WETH -> USDC -> WETH',
      expectedProfit: 10n ** 15n,
    });
    s.store.expireTx(`0x${(i + 100).toString(16).padStart(64, '0')}`, 'missed auction');
  }
  const beforeCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length;
  await settleOpen(s.rpc, s.store, OPERATOR, nowMs);
  const afterCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length;
  assert.equal(afterCalls, beforeCalls, 'nonce 未被消费的过期 Bundle 不应发起每块回执轮询');
});

test('同一 nonce 累积 20 笔过期 Bundle 且被外部交易占号最终确认：有界查询并一次性结清全部 20 笔为 lost', async t => {
  const s = setup(t);
  const baseAt = Date.UTC(2026, 11, 1);
  for (let i = 0; i < 20; i++) {
    const h = `0x${(i + 200).toString(16).padStart(64, '0')}`;
    s.store.recordTx({
      hash: h, nonce: 0, raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
      createdAt: baseAt + i, deadlineBlock: s.chain.state.block - 1, submitMode: 'bundle',
      maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, worstCostWei: 10n ** 14n,
      opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n,
    });
    s.store.expireTx(h, 'missed auction');
  }
  const externalHash = '0x' + 'ee'.repeat(32);
  s.chain.advance(1);
  s.chain.mine(externalHash, 'success');
  s.chain.advance(1);
  let clock = baseAt + 10_000;
  const startCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length;
  let lastFault: string | null = null;
  for (let i = 0; i < MISSING_LIMIT + 2; i++) {
    const res = await settleOpen(s.rpc, s.store, OPERATOR, clock);
    if (res.fault) lastFault = res.fault;
    if (!s.store.openTxs().length) break;
    clock += RECEIPT_RECHECK_MS + 1_000;
  }
  const totalReceiptCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length - startCalls;
  assert.equal(s.store.openTxs().length, 0, '全部 20 笔过期 Bundle 须一次性结清');
  assert.ok(lastFault && lastFault.includes(externalHash), '须报告外部占号故障');
  assert.equal(s.store.txTotals().lost, 20);
  assert.ok(totalReceiptCalls <= 4 * (MISSING_LIMIT + 1), `回执查询必须有界，实际 ${totalReceiptCalls}`);
});

test('同一 nonce 累积 20 笔过期 Bundle 且最早被推迟的 1 笔实际最终上链：经 finalizedOccupant 恢复并结清全组', async t => {
  const s = setup(t);
  const baseAt = Date.UTC(2026, 11, 1);
  const oldestHash = `0x${(300).toString(16).padStart(64, '0')}`;
  for (let i = 0; i < 20; i++) {
    const h = `0x${(i + 300).toString(16).padStart(64, '0')}`;
    s.store.recordTx({
      hash: h, nonce: 0, raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
      createdAt: baseAt + i, deadlineBlock: s.chain.state.block - 1, submitMode: 'bundle',
      maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, worstCostWei: 10n ** 14n,
      opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n,
    });
    s.store.expireTx(h, 'missed auction');
  }
  // 最早那笔（在 deferredExpired 中）实际被 Builder 打包上链
  s.chain.advance(1);
  s.chain.mine(oldestHash, 'success', { profit: 2n * 10n ** 15n, bribeWei: 5n * 10n ** 14n });
  s.chain.advance(1);
  let clock = baseAt + 10_000;
  const startCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length;
  for (let i = 0; i < MISSING_LIMIT + 4; i++) {
    await settleOpen(s.rpc, s.store, OPERATOR, clock);
    if (!s.store.openTxs().length) break;
    clock += RECEIPT_RECHECK_MS + 1_000;
  }
  const totalReceiptCalls = s.chain.state.calls.filter(c => c === 'eth_getTransactionReceipt').length - startCalls;
  assert.equal(s.store.openTxs().length, 0, '最早被推迟的过期 Bundle 胜出后全组须结清');
  assert.deepEqual(s.store.txTotals(), { success: 1, replaced: 19 });
  assert.ok(totalReceiptCalls <= 4 * (MISSING_LIMIT + 2) + 2, `回执查询必须有界，实际 ${totalReceiptCalls}`);
});

test('tokenPricesUsd 仅从 V2/V3/V4 池推导美元参考价，不被倾斜的 Curve 储备污染', () => {
  const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
  const v3Pool = { id: 'p-v3', address: '0x' + '11'.repeat(20), factory: FACTORIES[0]!.address, kind: KIND_V3 as PoolKind, token0: DAI, token1: USDC, feePpm: 100 };
  const curvePool = { id: 'p-curve', address: '0x' + '22'.repeat(20), factory: '0x' + '33'.repeat(20), kind: KIND_CURVE_STABLE as PoolKind, token0: DAI, token1: USDC, feePpm: 400 };
  const states = new Map([
    ['p-v3', { price: 1e-12, reserve0: 1e24, reserve1: 1e12 }],       // 真实 1 DAI = 1 USDC（1e18 -> 1e6）
    ['p-curve', { price: 1.4e-12, reserve0: 1e26, reserve1: 1.4e14 }], // 深度更大但倾斜 40% 的 Curve 池
  ]);
  const prices = tokenPricesUsd([v3Pool, curvePool], states, USDC, 6);
  const daiUsd = (prices.get(DAI) ?? 0) * 1e18;
  assert.ok(Math.abs(daiUsd - 1) < 1e-6, `期望 DAI=1 USD，实际 ${daiUsd}`);
});

test('P1-4 markSendOutcome 与 expireTx 条件守卫：慢 Builder/RPC 回调不得覆写已观察回执或已结清行', async t => {
  const s = setup(t);
  const nowMs = Date.UTC(2026, 11, 1);
  const mkTx = (n: number) => ({
    hash: `0x${(0x4100 + n).toString(16).padStart(64, '0')}`,
    nonce: n,
    raw: `0x02${n.toString(16).padStart(8, '0')}`,
    createdAt: nowMs,
    deadlineBlock: s.chain.state.block + 2,
    submitMode: 'bundle' as const,
    maxFeePerGas: 10n ** 9n,
    maxPriorityFeePerGas: 0n,
    worstCostWei: 10n ** 14n,
    opportunityId: null,
    start: WETH,
    path: 'WETH -> USDC -> WETH',
    expectedProfit: 10n ** 15n,
  });

  // 1) markSendOutcome 仅对 status='recorded' 且 block IS NULL 生效
  const tx1 = mkTx(1);
  s.store.recordTx(tx1);
  assert.equal(s.store.markSendOutcome(tx1.hash, 'sent', null, '0x' + 'aa'.repeat(32)), true);
  assert.equal(s.store.markSendOutcome(tx1.hash, 'unknown', 'late error'), false, '已离开 recorded 状态后 markSendOutcome 必须无操作');
  assert.equal(s.store.recentTxs(5).find(x => x.hash === tx1.hash)?.status, 'sent');

  // 2) observeReceipt (block IS NOT NULL) 后，markSendOutcome 与 expireTx 均不得覆盖
  const tx2 = mkTx(2);
  s.store.recordTx(tx2);
  s.store.observeReceipt(tx2.hash, 100, '0x' + 'bb'.repeat(32), 'success', 500n, '等待最终确认');
  assert.equal(s.store.markSendOutcome(tx2.hash, 'unknown', 'late timeout'), false);
  assert.equal(s.store.expireTx(tx2.hash, 'expired'), false, '已有区块回执的行不得被 expireTx 改回 expired');
  assert.equal(s.store.recentTxs(5).find(x => x.hash === tx2.hash)?.block, 100);

  // 3) 终态 success/reverted/lost/replaced 行，markSendOutcome 与 expireTx 均返回 false 且不改动状态
  const tx3 = mkTx(3);
  s.store.recordTx(tx3);
  s.store.settleTx(tx3.hash, 'success', nowMs, { block: 101, blockHash: '0x' + 'cc'.repeat(32), feeWei: 800n, profit: 9000n });
  assert.equal(s.store.markSendOutcome(tx3.hash, 'unknown', 'late callback'), false);
  assert.equal(s.store.expireTx(tx3.hash, 'late expire'), false);
  assert.equal(s.store.recentTxs(5).find(x => x.hash === tx3.hash)?.status, 'success');

  // 4) 端到端并发竞态：sendRecorded 慢 Builder 超时回调晚于 settleTx 返回，绝不覆写已结清行
  const tx4 = mkTx(4);
  s.store.recordTx(tx4);
  const recorded4 = s.store.openTxs().find(x => x.hash === tx4.hash)!;
  let releaseBuilder!: () => void;
  let builderEntered!: () => void;
  const entered = new Promise<void>(r => { builderEntered = r; });
  const sendPromise = sendRecorded(s.rpc, s.store, recorded4, {
    submitMode: 'bundle',
    targetBlockNumber: s.chain.state.block + 1,
    builderEndpoints: ['https://builder.example.invalid'],
    identityPrivateKey: '0x' + '22'.repeat(32),
    fetchImpl: async () => {
      builderEntered();
      await new Promise<void>(r => { releaseBuilder = r; });
      throw new Error('slow builder timeout');
    },
  });
  await entered;
  s.store.settleTx(tx4.hash, 'success', nowMs, { block: 105, blockHash: '0x' + 'dd'.repeat(32), feeWei: 900n, profit: 7000n });
  releaseBuilder();
  await sendPromise;
  const row4 = s.store.recentTxs(10).find(x => x.hash === tx4.hash)!;
  assert.equal(row4.status, 'success', '慢 Builder 回调绝不能覆写已结清行');
  assert.equal(row4.block, 105);
  assert.equal(s.store.openTxs().some(x => x.hash === tx4.hash), false);
});

test('MEV 观察模式待核交接：旧哈希不受最近 60 笔限制，重启与换户防串单，交接不签名、不广播、不释放预留', t => {
  const s = setup(t);
  const hashOf = (i: number) => `0x${(0x5100 + i).toString(16).padStart(64, '0')}`;
  s.store.transaction(() => {
    for (let i = 0; i < 70; i++) {
      s.store.recordTx({ hash: hashOf(i), nonce: i < 65 ? 1 : 2, raw: '0x02deadbeef', createdAt: 1_799_000_000_000 + i,
        deadlineBlock: s.chain.state.block - 1, submitMode: 'bundle', maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n,
        worstCostWei: 10n ** 14n, opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n });
      s.store.expireTx(hashOf(i), 'opaque error');
    }
  });
  const seen = s.engine.views.state(), first = seen.receiptReview!.rows[0]!;
  assert.equal(first.hash, hashOf(0));
  assert.ok(!seen.transactions.some(tx => tx.hash === first.hash));
  assert.equal(seen.receiptReview!.total, 70);
  const request = { hash: first.hash, nonce: first.nonce, createdAt: first.createdAt, operator: seen.operator, instanceId: seen.worker.instanceId, executor: seen.executor };
  const snapshot = s.store.openTxs();
  const id = 'acef0f01-0000-4add-8888-ffffffffffff';
  const proof = receiptHandoff(seen, request, id);
  assert.equal(proof.reviewId, id);
  assert.equal(proof.status, 'unresolved');
  assert.equal(proof.candidates.length, 65);
  assert.equal(proof.candidates[0]!.hash, first.hash);
  assert.match(proof.candidates[0]!.missing, /回执/);
  assert.doesNotMatch(JSON.stringify(proof), /deadbeef|opaque error|privateKey|raw|rpcUrl/);
  assert.deepEqual(receiptHandoff(seen, request, id), proof);
  assert.throws(() => receiptHandoff({ ...seen, mode: 'live' }, request, id), /观察模式/);
  assert.throws(() => receiptHandoff({ ...seen, worker: { ...seen.worker, stale: true } }, request, id), /快照/);
  for (const change of [{ nonce: 2 }, { operator: OWNER }, { createdAt: 1 }, { executor: OWNER }, { hash: hashOf(75) }]) {
    assert.throws(() => receiptHandoff(seen, { ...request, ...change }, id), /变化/);
  }
  assert.deepEqual(s.store.openTxs(), snapshot);
  s.closeFirst();
  const reopened = s.open(), latest = reopened.engine.views.state();
  assert.throws(() => receiptHandoff(latest, request, id), /变化/);
  assert.equal(receiptHandoff(latest, { ...request, instanceId: latest.worker.instanceId }, id).reservedEthAllNonces, seen.today.reservedEth);
  assert.deepEqual(reopened.store.openTxs(), snapshot);
  assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
});

test('P1-5 非归档节点防死锁：轮转探测 deferredExpired 找回旧块胜出单 + 近期窗口与向下指数回退定位外部占号', async t => {
  const wrapNonArchiveRpc = (baseFetch: FetchLike, getHead: () => number, stateWindow: number, seenCountHeights: number[]) => createRpc({
    url: 'https://non-archive.invalid',
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const checkPruned = (req: { id: number; method: string; params?: unknown[] }) => {
        if (req.method !== 'eth_getTransactionCount') return null;
        const tag = req.params?.[1];
        if (typeof tag !== 'string' || !tag.startsWith('0x')) return null;
        const h = Number(BigInt(tag));
        seenCountHeights.push(h);
        if (h < getHead() - stateWindow) {
          return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: `missing trie node at block ${h}` } };
        }
        return null;
      };
      if (!Array.isArray(parsed)) {
        const err = checkPruned(parsed);
        if (err) return Response.json(err);
        return baseFetch(url, init);
      }
      // 批请求中如有裁剪高度，逐条转发并替换错误
      const baseRes = await baseFetch(url, init);
      const replies = await baseRes.json() as Record<string, unknown>[];
      const patched = items.map((req, idx) => checkPruned(req) ?? replies[idx]!);
      return Response.json(patched);
    },
  });

  // 场景 A：20 笔过期 Bundle 积压在 nonce 0，早期 deferredExpired 第 6 笔在 250 块前（远超非归档 128 块 state window）已上链，
  // 通过慢轮询轮转探测与 eth_getTransactionByHash 线索 O(1) 定位，全组结清且不触发 activePerNonce 泄漏。
  {
    const s = setup(t);
    const baseAt = Date.UTC(2026, 11, 1);
    const winnerHash = `0x${(0x5100 + 6).toString(16).padStart(64, '0')}`;
    for (let i = 0; i < 20; i++) {
      const h = `0x${(0x5100 + i).toString(16).padStart(64, '0')}`;
      s.store.recordTx({
        hash: h, nonce: 0, raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
        createdAt: baseAt + i, deadlineBlock: s.chain.state.block - 1, submitMode: 'bundle',
        maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, worstCostWei: 10n ** 14n,
        opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n,
      });
      s.store.expireTx(h, 'missed auction');
    }
    s.chain.advance(1);
    s.chain.mine(winnerHash, 'success', { profit: 3n * 10n ** 15n, bribeWei: 5n * 10n ** 14n });
    s.chain.advance(250); // 超出 128 块非归档状态窗
    const countHeights: number[] = [];
    const nonArchiveRpc = wrapNonArchiveRpc(s.chain.fetchImpl, () => s.chain.state.block, 128, countHeights);
    let clock = baseAt + 10_000;
    for (let round = 0; round < MISSING_LIMIT + 10; round++) {
      await settleOpen(nonArchiveRpc, s.store, OPERATOR, clock);
      if (!s.store.openTxs().length) break;
      clock += RECEIPT_RECHECK_MS + 1_000;
    }
    assert.equal(s.store.openTxs().length, 0, '非归档节点下早期 deferredExpired 胜出单必须经轮转探测结清');
    assert.deepEqual(s.store.txTotals(), { success: 1, replaced: 19 });
    assert.ok(!countHeights.includes(0), '严禁向非归档节点盲查 low=0');
  }

  // 先隐藏回执验证全覆盖与保留预留，再重开账本并恢复回执。线索查询不可用。
  for (const total of [11, 12, 13, 20]) {
    const s = setup(t);
    const baseAt = Date.UTC(2026, 11, 1);
    const winnerHash = `0x${(0x5100 + 6).toString(16).padStart(64, '0')}`;
    for (let i = 0; i < total; i++) {
      const h = `0x${(0x5100 + i).toString(16).padStart(64, '0')}`;
      s.store.recordTx({
        hash: h, nonce: 0, raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
        createdAt: baseAt + i, deadlineBlock: s.chain.state.block - 1, submitMode: 'bundle',
        maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, worstCostWei: 10n ** 14n,
        opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n,
      });
      s.store.expireTx(h, 'missed auction');
    }
    s.chain.advance(1);
    s.chain.mine(winnerHash, 'success', { profit: 3n * 10n ** 15n, bribeWei: 5n * 10n ** 14n });
    s.chain.advance(250); // 超出 128 块非归档状态窗
    const countHeights: number[] = [];
    const queried = new Set<string>();
    let visible = false;
    const nonArchiveRpc = wrapNonArchiveRpc(async (url, init) => {
      const parsed = JSON.parse(String(init?.body));
      const reqs = Array.isArray(parsed) ? parsed : [parsed];
      const res = await s.chain.fetchImpl(url, init);
      const replies = await res.json();
      for (const req of reqs) {
        const reply = Array.isArray(replies) ? replies.find(item => item.id === req.id) : replies;
        if (req.method === 'eth_getTransactionByHash') {
          delete reply.result;
          reply.error = { code: -32601, message: 'method not supported' };
        }
        if (req.method === 'eth_getTransactionReceipt') {
          queried.add(req.params[0]);
          if (!visible) reply.result = null;
        }
      }
      return Response.json(replies);
    }, () => s.chain.state.block, 128, countHeights);
    let clock = baseAt + 10_000;
    for (let round = 0; round < MISSING_LIMIT + 6; round++) {
      await settleOpen(nonArchiveRpc, s.store, OPERATOR, clock);
      clock += RECEIPT_RECHECK_MS + 1_000;
    }
    assert.equal(s.store.openTxs().length, total);
    assert.deepEqual(queried, new Set(s.store.openTxs().map(tx => tx.hash)));
    s.closeFirst();
    const { store } = s.open();
    visible = true;
    for (let round = 0; round < MISSING_LIMIT + 10; round++) {
      await settleOpen(nonArchiveRpc, store, OPERATOR, clock);
      if (!store.openTxs().length) break;
      clock += RECEIPT_RECHECK_MS + 1_000;
    }
    assert.equal(store.openTxs().length, 0, '非归档节点下早期 deferredExpired 胜出单必须经轮转探测结清');
    await settleOpen(nonArchiveRpc, store, OPERATOR, clock + RECEIPT_RECHECK_MS);
    assert.deepEqual(s.attempts, { signs: 0, broadcasts: 0 });
    assert.deepEqual(store.txTotals(), { success: 1, replaced: total - 1 });
    assert.ok(!countHeights.includes(0), '严禁向非归档节点盲查 low=0');
  }

  // 场景 B：20 笔过期 Bundle 的旧 deadlineBlock 已被裁剪（>500 块前），外部交易在窄状态窗（32 块）内及精确裁剪边界上占号，
  // finalizedOccupant 自 finalized.number 向下指数回退并在边界核查规范块，绝不死锁。
  for (const ageBehindFinal of [10, 32]) {
    const s = setup(t);
    const baseAt = Date.UTC(2026, 11, 2);
    for (let i = 0; i < 20; i++) {
      const h = `0x${(0x5200 + ageBehindFinal * 100 + i).toString(16).padStart(64, '0')}`;
      s.store.recordTx({
        hash: h, nonce: 0, raw: `0x02${(i + 1).toString(16).padStart(8, '0')}`,
        createdAt: baseAt + i, deadlineBlock: s.chain.state.block, submitMode: 'bundle',
        maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n, worstCostWei: 10n ** 14n,
        opportunityId: null, start: WETH, path: 'WETH -> USDC -> WETH', expectedProfit: 10n ** 15n,
      });
      s.store.expireTx(h, 'missed auction');
    }
    s.chain.advance(500); // 使旧 deadlineBlock 全部落入已裁剪历史区
    const externalHash = `0x${(0xee00 + ageBehindFinal).toString(16).padStart(64, '0')}`;
    s.chain.mine(externalHash, 'success');
    // advance(ageBehindFinal + 1) 使 final.number = minedBlock + ageBehindFinal（fake-chain finalized = head - 1）
    s.chain.advance(ageBehindFinal + 1);
    const countHeights: number[] = [];
    // stateWindow = 32（相对于 final.number 而言精确覆盖到 minedBlock）
    const nonArchiveRpc = wrapNonArchiveRpc(s.chain.fetchImpl, () => s.chain.state.block - 1, 32, countHeights);
    let clock = baseAt + 10_000;
    let lastFault: string | null = null;
    for (let round = 0; round < MISSING_LIMIT + 6; round++) {
      const res = await settleOpen(nonArchiveRpc, s.store, OPERATOR, clock);
      if (res.fault) lastFault = res.fault;
      if (!s.store.openTxs().length) break;
      clock += RECEIPT_RECHECK_MS + 1_000;
    }
    assert.equal(s.store.openTxs().length, 0, `窄状态窗（age=${ageBehindFinal}）外部占号须一次性结清全部 20 笔`);
    assert.equal(s.store.txTotals().lost, 20);
    assert.ok(lastFault && lastFault.includes(externalHash), `须记录外部占号故障（age=${ageBehindFinal}）`);
    assert.ok(!countHeights.includes(0), `绝不能盲查 low=0（age=${ageBehindFinal}）`);
  }
});

test('P1-6 Curve NG 池 balances 已读通时 get_dy 返 0n 或单池回滚按空池跳过不计 unread，畸形数据仍计 unread', async () => {
  const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
  const healthyAddr = '0x00000000000000000000000000000000c0010001';
  const dustAddr = '0x00000000000000000000000000000000c0010002';
  const pausedAddr = '0x00000000000000000000000000000000c0010003';
  const corruptAddr = '0x00000000000000000000000000000000c0010004';
  const mkCurvePool = (address: string): Pool => ({
    id: `curve:${address}`, address, factory: '0x0000000000000000000000000000000000000001',
    kind: KIND_CURVE_STABLE, token0: DAI, token1: USDC, feePpm: 400, curveIndices: [0, 1],
  });
  const healthy = mkCurvePool(healthyAddr);
  const dust = mkCurvePool(dustAddr);
  const paused = mkCurvePool(pausedAddr);
  const corrupt = mkCurvePool(corruptAddr);

  const balancesSel = selector('balances(uint256)');
  const getDySel = selector('get_dy(int128,int128,uint256)');
  const rpc = createRpc({
    url: 'https://fake-curve.invalid',
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}'));
      const items = Array.isArray(req) ? req : [req];
      const handle = (call: { id: number; method: string; params: unknown[] }) => {
        const tx = call.params[0] as { data: string };
        const reader = new AbiReader('0x' + tx.data.slice(10));
        const start = reader.index(0), count = reader.index(start), base = start + 32;
        const results = Array.from({ length: count }, (_, idx) => {
          const item = base + reader.index(base + idx * 32);
          const target = reader.address(item);
          const sub = reader.bytesAt(item + reader.index(item + 64));
          const sel = sub.slice(0, 10);
          if (sel === balancesSel) {
            return [true, abiEncode(['uint'], [1_000_000n * 10n ** 6n])];
          }
          if (sel === getDySel) {
            if (target === healthyAddr) return [true, abiEncode(['uint'], [100_000_000n])];
            if (target === dustAddr) return [true, abiEncode(['uint'], [0n])];
            if (target === pausedAddr) return [false, '0x'];
            if (target === corruptAddr) return [true, '0x1234']; // success=true 但非 32 字节解码失败
          }
          return [false, '0x'];
        });
        return { jsonrpc: '2.0', id: call.id, result: abiEncode([{ array: { tuple: ['bool', 'bytes'] } }], [results]) };
      };
      return Response.json(Array.isArray(req) ? items.map(handle) : handle(items[0]!));
    },
  });

  const clean = await readPoolSnapshot(rpc, [healthy, dust, paused], 'latest');
  assert.equal(clean.unread, 0, '粉尘池 get_dy=0n 与暂停池 get_dy 回滚不得计入 unread 中止目录刷新');
  assert.equal(clean.states.has(healthy.id), true);
  assert.equal(clean.states.has(dust.id), false);
  assert.equal(clean.states.has(paused.id), false);

  const malformed = await readPoolSnapshot(rpc, [healthy, corrupt], 'latest');
  assert.equal(malformed.unread, 1, 'get_dy success=true 但返回畸形字节流仍须计入 unread');
  assert.equal(malformed.states.has(healthy.id), true);
  assert.equal(malformed.states.has(corrupt.id), false);
});

test('P1-7 长尾发现 inspectCandidate 异步回调重核开关与白名单代次，已关停或已移出代币绝不写回 tokens/目录', async t => {
  const v2Factory = FACTORIES.find(f => f.kind === KIND_V2)!;
  const topicAddr = (addr: string) => '0x' + addr.slice(2).padStart(64, '0');
  const CANDIDATE = '0x000000000000000000000000000000000000cafe';
  const NEW_PAIR = '0x000000000000000000000000000000000000d777';

  // 构造可触发自定义 logs 推送的假 WebSocket
  type Listener = (ev: unknown) => void;
  let activeWs: { pushLog: (log: Record<string, unknown>) => void } | null = null;
  class FakeWs implements WebSocketLike {
    readyState = 0;
    private listeners = new Map<string, Set<Listener>>();
    private logSubId: string | null = null;
    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit('open', {});
      });
      activeWs = {
        pushLog: log => {
          if (!this.logSubId) throw new Error('logs 尚未订阅');
          this.emit('message', {
            data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: this.logSubId, result: log } }),
          });
        },
      };
    }
    send(data: string): void {
      const msg = JSON.parse(data) as { id: number; method: string; params?: unknown[] };
      if (msg.method === 'eth_subscribe') {
        const subId = `0xsub_${msg.id}`;
        if (msg.params?.[0] === 'logs') this.logSubId = subId;
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: subId }) }));
      } else {
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: true }) }));
      }
    }
    close(): void { this.readyState = 3; this.emit('close', {}); }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) { set = new Set(); this.listeners.set(type, set); }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void { this.listeners.get(type)?.delete(fn); }
    private emit(type: string, ev: unknown): void { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
  }

  for (const mode of ['disable-toggle', 'remove-token'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `tp-mev-p17-${mode}-`));
    let clock = Date.UTC(2026, 11, 3, 12);
    const now = () => clock;
    const candidateTokens: TokenInfo[] = [...TOKENS, { address: CANDIDATE, symbol: 'CAFE', decimals: 18 }];
    const basePools = makePools();
    const [t0, t1] = WETH < CANDIDATE ? [WETH, CANDIDATE] : [CANDIDATE, WETH];
    const refPool: FakePool = {
      address: '0x00000000000000000000000000000000feed0099',
      factory: uniswap, token0: t0, token1: t1, tier: 500n, fee: 500n,
      price: t0 === WETH ? 3400 : 1 / 3400, depth: 1e22,
    };
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: candidateTokens, pools: [...basePools, refPool], now, profit: () => 100n,
    });
    let releaseHoneypot!: () => void;
    let honeypotEntered!: () => void;
    const entered = new Promise<void>(r => { honeypotEntered = r; });
    let holdHoneypot = false;

    const gatedFetch: FetchLike = async (url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      // inspectCandidate -> verifyPoolNotHoneypot 调用 eth_call 且带第 3 个参数 stateOverride
      if (holdHoneypot && !Array.isArray(parsed) && parsed.method === 'eth_call' && Array.isArray(parsed.params) && parsed.params.length >= 3) {
        holdHoneypot = false;
        honeypotEntered();
        await new Promise<void>(r => { releaseHoneypot = r; });
      }
      return chain.fetchImpl(url, init);
    };

    const store = openMevStore(join(dir, MEV_FILE));
    for (const tok of candidateTokens) store.putToken(tok, now());
    store.writeState('seeded', true, now());
    store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], now());
    store.writeState('settings', { ...TEST_SETTINGS, longTailDiscoveryEnabled: true }, now());
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: gatedFetch });
    const engine = createMevEngine({
      store, rpc, sendRpc: rpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: KEY,
      wsUrl: 'ws://127.0.0.1:8546', WebSocketImpl: FakeWs, now, pollMs: 60_000,
    });
    let loopStopped = false;
    let wakeLoop: (() => void) | null = null;
    const loopDone = engine.loop({
      stopped: () => loopStopped,
      pause: () => new Promise<void>(resolve => {
        if (loopStopped) { resolve(); return; }
        wakeLoop = resolve;
      }),
    });
    t.after(async () => {
      loopStopped = true;
      wakeLoop?.();
      await loopDone;
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 等 WS 完成 logs 订阅且引擎完成首轮 tick
    for (let i = 0; i < 100 && (!engine.views.state().worker.logsSubscribed || !engine.views.state().head); i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(engine.views.state().worker.logsSubscribed, true);

    holdHoneypot = true;
    activeWs!.pushLog({
      address: v2Factory.address,
      topics: [POOL_CREATED_TOPICS.v2PairCreated, topicAddr(WETH), topicAddr(CANDIDATE)],
      data: abiEncode(['address', 'uint'], [NEW_PAIR, 1n]),
      blockNumber: '0x' + chain.state.block.toString(16),
      blockHash: '0x' + 'aa'.repeat(32),
      transactionHash: '0x' + 'bb'.repeat(32),
      logIndex: '0x0',
      removed: false,
    });
    await entered;

    // 在 inspectCandidate 飞行途中改变发现开关或移除白名单代币
    if (mode === 'disable-toggle') {
      engine.views.settings({ settings: { ...engine.views.state().settings, longTailDiscoveryEnabled: false } });
    } else {
      await engine.views.tokens({ action: 'remove', address: CANDIDATE });
      assert.equal(store.tokens().some(tok => tok.address === CANDIDATE), false);
    }

    releaseHoneypot();
    await new Promise(r => setTimeout(r, 30));

    assert.equal(engine.views.state().worker.discovery.discoveredPools, 0, `${mode} 后竞态回调不得准入候选池`);
    if (mode === 'remove-token') {
      assert.equal(store.tokens().some(tok => tok.address === CANDIDATE), false, '已移出白名单的代币绝不能被回调写回 tokens 表');
    }
  }
});

test('P1-C2：maxControlDisconnectSec 死手开关仅在 workerMode === remote 生效，本机 local 模式不误停实盘', async t => {
  for (const workerMode of ['local', 'remote'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `tp-mev-p1c2-${workerMode}-`));
    const store = openMevStore(join(dir, MEV_FILE));
    const chain = createFakeChain({
      executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
      tokens: TOKENS, pools: makePools(), profit: () => null,
    });
    let clock = chain.state.timestamp * 1000;
    const now = () => clock;
    store.writeState('seeded', true, clock);
    store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], clock);
    store.writeState('settings', { ...TEST_SETTINGS, maxControlDisconnectSec: 60 }, clock);
    const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: chain.fetchImpl });
    const engine = createMevEngine({
      store, rpc, sendRpc: rpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: KEY,
      workerMode, now,
    });
    t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });

    await engine.verify();
    await engine.tick();
    await engine.views.start({ confirm: OPERATOR });
    assert.equal(engine.isLive(), true);

    // 推进 120 秒且永不调用 touchControl()（同时随时间出新块以防触发 RPC_DOWN_HALT_MS）
    for (let i = 0; i < 10; i++) {
      clock += 12_000;
      chain.advance(12);
      await engine.tick();
    }
    if (workerMode === 'local') {
      assert.equal(engine.isLive(), true, '本机 local 模式不得因 maxControlDisconnectSec 定时误停实盘');
      assert.equal(engine.views.state().haltReason, null);
    } else {
      assert.equal(engine.isLive(), false, '远端 remote 模式超过 maxControlDisconnectSec 未收控制心跳须触发死手开关停实盘');
      assert.match(engine.views.state().haltReason ?? '', /死手开关/);
    }
  }
});

test('P2-16：Curve get_dy 双向已扣费边际率不重复扣费或反向虚高；onNewHead 唤醒暂停循环且同块日志不重复读池状态', async t => {
  // 1) Curve 池 fee=30bp，中价 1.0：双向 get_dy 均按 0.997 扣费，配零费参考池，两方向环路 edge 均为 -30bp（不出现 -60bp 或 +0/+30bp 虚高）
  const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
  const curveAddr = '0x00000000000000000000000000000000c0020001';
  const refAddr = '0x00000000000000000000000000000000c0020002';
  const curvePool: Pool = {
    id: `curve:${curveAddr}`, address: curveAddr, factory: '0x0000000000000000000000000000000000000001',
    kind: KIND_CURVE_STABLE, token0: DAI, token1: USDC, feePpm: 3_000, curveIndices: [0, 1],
  };
  const refPool: Pool = {
    id: refAddr, address: refAddr, factory: uniswap.address,
    kind: KIND_V3, token0: DAI, token1: USDC, feePpm: 0,
  };
  const balancesSel = selector('balances(uint256)');
  const getDySel = selector('get_dy(int128,int128,uint256)');
  const curveRpc = createRpc({
    url: 'https://fake-curve-p216.invalid',
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? '{}'));
      const items = Array.isArray(req) ? req : [req];
      const handle = (call: { id: number; params: [{ data: string }] }) => {
        const reader = new AbiReader('0x' + call.params[0].data.slice(10));
        const start = reader.index(0), count = reader.index(start), base = start + 32;
        const results = Array.from({ length: count }, (_, idx) => {
          const item = base + reader.index(base + idx * 32);
          const sub = reader.bytesAt(item + reader.index(item + 64));
          const sel = sub.slice(0, 10);
          if (sel === balancesSel) return [true, abiEncode(['uint'], [10_000_000n])];
          if (sel === getDySel) {
            const subReader = new AbiReader('0x' + sub.slice(10));
            const dx = subReader.uint(64);
            // 无论正反向，Curve get_dy 均扣除 30bp 手续费：dy = dx * 9970 / 10000
            return [true, abiEncode(['uint'], [dx * 9_970n / 10_000n])];
          }
          return [false, '0x'];
        });
        return { jsonrpc: '2.0', id: call.id, result: abiEncode([{ array: { tuple: ['bool', 'bytes'] } }], [results]) };
      };
      return Response.json(Array.isArray(req) ? items.map(handle) : handle(items[0]!));
    },
  });
  const snap = await readPoolSnapshot(curveRpc, [curvePool], 'latest');
  assert.equal(snap.unread, 0);
  const cState = snap.states.get(curvePool.id)!;
  assert.ok(cState && Math.abs(cState.rate01! - 0.997) < 1e-9 && Math.abs(cState.rate10! - 0.997) < 1e-9);
  const states = new Map([[curvePool.id, cState], [refPool.id, { price: 1, reserve0: 1e12, reserve1: 1e12 }]]);
  const forwardEdge = cycleEdgeBps({
    id: 'fwd', start: DAI,
    hops: [{ pool: curvePool, tokenIn: DAI, tokenOut: USDC }, { pool: refPool, tokenIn: USDC, tokenOut: DAI }],
  }, states);
  const reverseEdge = cycleEdgeBps({
    id: 'rev', start: USDC,
    hops: [{ pool: curvePool, tokenIn: USDC, tokenOut: DAI }, { pool: refPool, tokenIn: DAI, tokenOut: USDC }],
  }, states);
  assert.ok(forwardEdge !== null && Math.abs(forwardEdge - (-30)) < 0.05, `正向应为 -30bp 而非二次扣费，实得 ${forwardEdge}`);
  assert.ok(reverseEdge !== null && Math.abs(reverseEdge - (-30)) < 0.05, `反向应为 -30bp 而非反向虚高，实得 ${reverseEdge}`);

  // 2) onNewHead 立即唤醒暂停的 loop，且同块收到 Swap 日志不再重复读该块池状态
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-p216-eng-'));
  const store = openMevStore(join(dir, MEV_FILE));
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: TOKENS, pools: makePools(), profit: () => null,
  });
  let clock = chain.state.timestamp * 1000;
  const now = () => clock;
  store.writeState('seeded', true, clock);
  store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], clock);
  store.writeState('settings', TEST_SETTINGS, clock);

  let multicallReads = 0;
  const countingFetch: FetchLike = async (u, init) => {
    const bodyText = String(init?.body ?? '');
    if (bodyText.includes('0x82ad56cb')) multicallReads += 1; // Multicall3 aggregate3 selector
    return chain.fetchImpl(u, init);
  };
  let pushHead!: (num: number, hash: string) => void;
  let pushLog!: (log: Record<string, unknown>) => void;
  class FakeHeadWs implements WebSocketLike {
    readyState = 1;
    private listeners = new Map<string, Set<(ev: unknown) => void>>();
    private headSub = '';
    private logSub = '';
    constructor(_url: string) {
      queueMicrotask(() => this.emit('open', {}));
      pushHead = (num, hash) => this.emit('message', {
        data: JSON.stringify({
          jsonrpc: '2.0', method: 'eth_subscription',
          params: { subscription: this.headSub, result: { number: '0x' + num.toString(16), hash, parentHash: '0x' + '00'.repeat(32), timestamp: '0x' + chain.state.timestamp.toString(16), baseFeePerGas: '0x3b9aca00' } },
        }),
      });
      pushLog = log => this.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: this.logSub, result: log } }),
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
        if (msg.params?.[0] === 'newHeads') this.headSub = subId;
        if (msg.params?.[0] === 'logs') this.logSub = subId;
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: subId }) }));
      }
    }
    close() { this.readyState = 3; }
  }

  const rpc = createRpc({ url: 'https://fake.invalid', fetchImpl: countingFetch });
  const engine = createMevEngine({
    store, rpc, sendRpc: rpc, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: KEY,
    wsUrl: 'ws://127.0.0.1:8546', WebSocketImpl: FakeHeadWs, now, pollMs: 60_000,
  });
  let loopStopped = false;
  let pauseCount = 0;
  const loopDone = engine.loop({
    stopped: () => loopStopped,
    pause: () => {
      pauseCount += 1;
      return new Promise<void>(() => { /* 永不自醒，验证 onNewHead 唤醒 */ });
    },
  });
  t.after(async () => {
    loopStopped = true;
    engine.quiesce();
    await loopDone;
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 等首轮目录刷新完成后进入 pause
  for (let i = 0; i < 100 && (pauseCount < 1 || !engine.views.state().worker.logsSubscribed); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(pauseCount >= 1);

  // 推进新块 N+1 并经 WS onNewHead 唤醒暂停中的 loop（pollMs=60s，绝不等 60s）
  clock += 12_000;
  chain.advance(12);
  const blockN1 = chain.state.block;
  pushHead(blockN1, chain.hashAt(blockN1));
  for (let i = 0; i < 100 && engine.views.state().head?.number !== blockN1; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(engine.views.state().head?.number, blockN1, 'onNewHead 必须立即唤醒暂停中的 loop 拉取新块');
  for (let i = 0; i < 50 && pauseCount < 2; i++) await new Promise(r => setTimeout(r, 10));

  // 在同一块 N+1 收到该块内的 Swap 日志，再手动 tick 一次 -> 不可重复发起 readPoolStates multicall
  const readsAfterBlock = multicallReads;
  const poolAddr = engine.views.state().pools[0]!.address;
  pushLog({
    address: poolAddr,
    topics: ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67'],
    data: '0x',
    blockNumber: '0x' + blockN1.toString(16),
    blockHash: chain.hashAt(blockN1),
    transactionHash: '0x' + 'ab'.repeat(32),
    logIndex: '0x0',
    removed: false,
  });
  await engine.tick();
  assert.equal(multicallReads, readsAfterBlock, '同块全量读完后收到同块 Swap 日志不得重复读池状态');

  // 3) 校验主引擎 consider() 在 WETH + bundle 模式下 eth_estimateGas 带入非零 bribe 参数（P2-17）
  const estimateDatas: string[] = [];
  const dir3 = mkdtempSync(join(tmpdir(), 'tp-mev-p217-eng-'));
  const store3 = openMevStore(join(dir3, MEV_FILE));
  const chain3 = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR,
    tokens: TOKENS, pools: makePools(), profit: () => 2n * 10n ** 16n,
  });
  let clock3 = chain3.state.timestamp * 1000;
  store3.writeState('seeded', true, clock3);
  store3.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], clock3);
  store3.writeState('settings', { ...DEFAULT_SETTINGS, submitMode: 'bundle', bribeShare: 0.7, minNetUsd: 1 }, clock3);
  const rpc3 = createRpc({
    url: 'https://fake.invalid',
    fetchImpl: async (u, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (item.method === 'eth_estimateGas' && item.params?.[0]?.data) estimateDatas.push(String(item.params[0].data));
      }
      return chain3.fetchImpl(u, init);
    },
  });
  const eng3 = createMevEngine({
    store: store3, rpc: rpc3, sendRpc: rpc3, chainId: ETH_CHAIN_ID, executor: EXECUTOR, owner: OWNER, privateKey: KEY,
    now: () => clock3,
  });
  t.after(() => { eng3.close(); rmSync(dir3, { recursive: true, force: true }); });
  await eng3.verify();
  await eng3.tick(); // 刷目录
  clock3 += 12_000;
  chain3.advance(12);
  await eng3.tick(); // 读状态并估气
  assert.ok(estimateDatas.length > 0, '应触发 eth_estimateGas');
  const reader = new AbiReader('0x' + estimateDatas[0]!.slice(10));
  assert.ok(reader.uint(128) > 0n && reader.uint(160) === 7000n, '主引擎 eth_estimateGas 须携带非零 bribeWei 与 bribeBps');
});
