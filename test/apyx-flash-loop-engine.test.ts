import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AbiCoder, Interface, Transaction, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_REFERENCE,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_WALLET_FILE,
} from '../src/apyx/contracts.ts';
import {
  APYX_MORPHO_APY_APX_MARKET_PARAMS,
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
  computeRuntimeCodeHash,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  type FlashLoopGuardConfig,
} from '../src/apyx/flash-loop-codec.ts';
import {
  ApyxFlashLoopEngine,
  FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS,
  FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS,
  FlashLoopStrcHedger,
  parseReceiptMorphoRepayEvent,
} from '../src/apyx/flash-loop-engine.ts';
import {
  computeEmergencyStrictRepayShares,
  computeSafeRepaySharesFromMinOut,
  planDeLeverageToTargetLtv,
  verifyDeLoopPostLtvInvariant,
} from '../src/apyx/flash-loop-math.ts';
import { decodeLoopSettlement } from '../src/apyx/flash-loop-receipt.ts';
import { ApyxFlashLoopStore, type FlashLoopTxRecord } from '../src/apyx/flash-loop-store.ts';
import {
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_DISCOUNT_LADDER_PRESETS,
  getDefaultFlashLoopConfigForMarket,
  parsePersistedFlashLoopConfig,
  resolveFlashLoopEntryPolicy,
  type FlashLoopConfig,
} from '../src/apyx/flash-loop-types.ts';
import { hedgeAccountKey } from '../src/apyx/exec-types.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import type { WebSocketConstructor, WebSocketLike } from '../src/apyx/flash-loop-watcher.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { openApyx, resolveLiveEthPriceUsd } from '../src/service/apyx.ts';
import { ContractError, type AccountBinding, type AccountSnapshot, type Instrument, type Quote } from '../src/contracts.ts';
import type { OrderReport, OrderRequest, VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { addressOf, keccak256 } from '../src/aster/eip712.ts';
import { bytesOf, eventTopic, hexOf, selector } from '../src/mev/codec.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';
import {
  createFlashLoopMockRpc,
  defaultFlashLoopMockChain,
  encodeFlashLoopPositionStateReturn as encodePositionStateReturn,
  encodeFlashLoopVaultStateReturn as encodeVaultStateReturn,
  encodeTestParaswapSwapData,
  encodeTestPendleSwapData,
  FakeFlashLoopWebSocket as FakeWebSocket,
  makeFlashLoopFakeBinance,
  makeFlashLoopSnapshot as makeSnapshot,
  padTopicAddr,
  tempDir as makeTempDir,
  type FakeFlashLoopBinanceState as FakeBinanceState,
  type FlashLoopMockChainState as MockChainState,
} from './helpers/apyx-fixtures.ts';

const OP_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
const OWNER_ADDR = '0x3333333333333333333333333333333333333333';
const VAULT_ADDR = '0x4444444444444444444444444444444444444444';
const COW_PK = '0x2222222222222222222222222222222222222222222222222222222222222222';
const COW_ADDR = new Wallet(COW_PK).address.toLowerCase();

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'fl-test-acc-1',
  accountMode: 'standard',
  credentialVersion: 1,
};
const BINANCE_ACCOUNT_KEY = hedgeAccountKey(BINANCE_BINDING)!;

const utf8 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'utf8'));
const MOCK_RUNTIME_CODE = '0x600760005260206000f3';
const MOCK_CODE_HASH = computeRuntimeCodeHash(MOCK_RUNTIME_CODE);
const MOCK_MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();
const BASE_WALLET = {
  operatorPrivateKey: OP_PK,
  vaultAddress: VAULT_ADDR,
  expectedOwner: OWNER_ADDR,
  expectedCodeHash: MOCK_CODE_HASH,
  marketId: MOCK_MARKET_ID,
} as const;
const MORPHO_BORROW_TOPIC = hexOf(
  keccak256(utf8('Borrow(bytes32,address,address,address,uint256,uint256)')),
).toLowerCase();
const coder = AbiCoder.defaultAbiCoder();

function makePositionAdjustedLog(
  vaultAddress: string,
  caller: string,
  actionType: 1 | 2 | 3 | 4 | 5,
  router: string,
  amount0: bigint,
  amount1: bigint,
): Record<string, unknown> {
  return {
    address: vaultAddress.toLowerCase(),
    topics: [
      MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
      padTopicAddr(caller),
      `0x${BigInt(actionType).toString(16).padStart(64, '0')}`,
      padTopicAddr(router),
    ],
    data: coder.encode(['uint256', 'uint256'], [amount0, amount1]),
  };
}

function openSupplyAndBudget(collateral: bigint, equity: bigint): Array<Record<string, unknown>> {
  const vaultWord = padTopicAddr(VAULT_ADDR);
  return [
    { address: APYX_CONTRACTS.morphoBlue, topics: [eventTopic('SupplyCollateral(bytes32,address,address,uint256)'), MOCK_MARKET_ID, vaultWord, vaultWord],
      data: coder.encode(['uint256'], [collateral]) },
    { address: VAULT_ADDR, topics: [eventTopic('EquityBudgetUpdated(uint256,uint256)')], data: coder.encode(['uint256', 'uint256'], [equity + 10n, 10n]) },
  ];
}

function repayLog(assets: bigint, shares: bigint, market: string = MOCK_MARKET_ID) {
  const vaultWord = padTopicAddr(VAULT_ADDR);
  return { address: APYX_CONTRACTS.morphoBlue, topics: [eventTopic('Repay(bytes32,address,address,uint256,uint256)'), market, vaultWord, vaultWord],
    data: coder.encode(['uint256', 'uint256'], [assets, shares]) };
}

function operatorRepayLogs(assets: bigint, shares: bigint, market: string = MOCK_MARKET_ID) {
  return [...(assets > 0n ? [repayLog(assets, shares, market)] : []),
    makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 5, APYX_CONTRACTS.morphoBlue, assets, shares)];
}

function deloopLogs(withdrawn: bigint, assets: bigint, shares: bigint, proceeds: bigint, router: string = FLASH_LOOP_CONTRACTS.pendleV4, sold = withdrawn) {
  const vaultWord = padTopicAddr(VAULT_ADDR);
  return [
    ...(shares > 0n ? [repayLog(assets, shares)] : []),
    { address: APYX_CONTRACTS.morphoBlue, topics: [eventTopic('WithdrawCollateral(bytes32,address,address,address,uint256)'), MOCK_MARKET_ID, vaultWord, vaultWord],
      data: coder.encode(['address', 'uint256'], [VAULT_ADDR, withdrawn]) },
    { address: VAULT_ADDR, topics: [eventTopic('CollateralSaleSettled(uint256,uint256)')], data: coder.encode(['uint256', 'uint256'], [withdrawn, sold]) },
    makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, router, assets, proceeds),
  ];
}

const tempDir = (prefix = 'apyx-fl-test-'): string => makeTempDir(prefix);

const defaultMockChain = (overrides: Partial<MockChainState> = {}): MockChainState =>
  defaultFlashLoopMockChain(
    { vaultAddress: VAULT_ADDR, vaultOwner: OWNER_ADDR, vaultOperator: OP_ADDR, runtimeCode: MOCK_RUNTIME_CODE },
    overrides,
  );

function makeMorphoBorrowLog(vaultAddress: string, assets: bigint, shares: bigint): Record<string, unknown> {
  const paddedVault = padTopicAddr(vaultAddress);
  return {
    address: APYX_CONTRACTS.morphoBlue.toLowerCase(),
    topics: [
      MORPHO_BORROW_TOPIC,
      FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      paddedVault,
      paddedVault,
    ],
    data: coder.encode(['address', 'uint256', 'uint256'], [vaultAddress, assets, shares]),
  };
}

const makeFakeRpc = (st: MockChainState): RpcClient =>
  createFlashLoopMockRpc(st, { defaultRuntimeCode: MOCK_RUNTIME_CODE, strictRouterAuthOnlyKnown: true });

const makeFakeBinance = (st: FakeBinanceState): VenueConnector =>
  makeFlashLoopFakeBinance(st, BINANCE_BINDING.accountId);

const encodeMockParaswapExactIn = (params: {
  srcToken: string;
  destToken: string;
  fromAmount: bigint;
  toAmount: bigint;
  beneficiary: string;
}): string => encodeTestParaswapSwapData({
  ...params,
  executor: '0x000000000000000000000000000000000000dead',
  executorData: '0xdeadbeef',
});

const encodeMockPendleSwapTokens = (params: {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minOut: bigint;
}): string => encodeTestPendleSwapData(params);

function makeRouterAndBuilderFetch(opts: {
  paraswapOpenOut: bigint;
  pendleOpenOut: bigint;
  paraswapCloseOut: bigint;
  pendleCloseOut: bigint;
  builderAccepts?: boolean;
  builderMode?: 'accept' | 'reject' | 'http503' | 'mixed_unknown';
  builderCalls?: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }>;
}): typeof fetch {
  let builderReqIndex = 0;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    // ParaSwap V6.2
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const parsed = new URL(url);
      const isOpen = parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase();
      const destAmount = isOpen ? opts.paraswapOpenOut : opts.paraswapCloseOut;
      return new Response(JSON.stringify({
        priceRoute: {
          destAmount: destAmount.toString(),
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          gasCost: '700000',
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://api.paraswap.io/transactions/1')) {
      const txReq = JSON.parse(String(init?.body ?? '{}')) as {
        srcToken?: string;
        destToken?: string;
        srcAmount?: string;
        receiver?: string;
        userAddress?: string;
        priceRoute?: { destAmount?: string };
      };
      const srcToken = txReq.srcToken ?? APYX_CONTRACTS.usdc;
      const destToken = txReq.destToken ?? APYX_CONTRACTS.apyUsd;
      const fromAmount = BigInt(txReq.srcAmount ?? '1');
      const toAmount = BigInt(txReq.priceRoute?.destAmount ?? '1');
      const beneficiary = txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR;
      return new Response(JSON.stringify({
        to: FLASH_LOOP_CONTRACTS.paraswapV62,
        value: '0',
        data: encodeMockParaswapExactIn({ srcToken, destToken, fromAmount, toAmount, beneficiary }),
        gas: '700000',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // Pendle V4
    if (url.startsWith('https://api-v2.pendle.finance/core/v3/sdk/1/convert')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        inputs?: Array<{ token?: string; amount?: string }>;
        outputs?: string[];
      };
      const tokenIn = body.inputs?.[0]?.token ?? APYX_CONTRACTS.usdc;
      const isOpen = tokenIn.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase();
      const tokenOut = body.outputs?.[0] ?? (isOpen ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.usdc);
      const amountIn = BigInt(body.inputs?.[0]?.amount ?? '1');
      const outAmt = isOpen ? opts.pendleOpenOut : opts.pendleCloseOut;
      return new Response(JSON.stringify({
        action: 'pendle-swap',
        routes: [{
          tx: {
            to: FLASH_LOOP_CONTRACTS.pendleV4,
            data: encodeMockPendleSwapTokens({ tokenIn, tokenOut, amountIn, minOut: outAmt }),
            value: '0',
          },
          outputs: [{ token: tokenOut, amount: outAmt.toString() }],
          data: { aggregatorType: 'KYBERSWAP' },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // Builders
    const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const headers = init?.headers as Record<string, string> | undefined;
    opts.builderCalls?.push({
      url,
      method: String(bodyObj.method ?? ''),
      sig: headers?.['X-Flashbots-Signature'] ?? null,
      body: bodyObj,
    });
    const idx = builderReqIndex++;
    const mode = opts.builderMode ?? (opts.builderAccepts === false ? 'reject' : 'accept');
    if (mode === 'http503') {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (mode === 'mixed_unknown') {
      if (idx % 3 === 0) return new Response('Gateway Timeout', { status: 504 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (mode === 'reject') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'ee'.repeat(32) } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

/** 单档阶梯配置：入场参数只从阶梯读取，基础三项同步写成首档镜像。 */
function singleRung(base: FlashLoopConfig, rung: Partial<FlashLoopConfig['discountLadder'][number]>): FlashLoopConfig {
  const first = { ...base.discountLadder[0]!, ...rung };
  return {
    ...base,
    discountLadder: [first],
    minDiscountPct: first.minDiscountPct,
    targetSafeLtvPct: first.targetSafeLtvPct,
    offHoursMaxSafeLtvPct: first.offHoursMaxSafeLtvPct,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000, detail?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.fail(detail ? `waitFor timed out: ${detail()}` : 'waitFor timed out');
}

test('flash-loop store: WAL/NORMAL/busy_timeout/schema-version fail-closed, optimistic config & (requestId, subject) isolation', () => {
  const dir = tempDir();
  try {
    const store = ApyxFlashLoopStore.openInDir(dir);
    const mode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const sync = store.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    const ver = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(mode.journal_mode.toLowerCase(), 'wal');
    assert.equal(sync.synchronous, 2, 'P2-7: SQLite must enforce PRAGMA synchronous = FULL (2)');
    assert.equal(ver.user_version, 1);

    const cfg1 = store.loadConfig(() => 1_700_000_000_000);
    assert.equal(cfg1.revision, 1);
    const updated: FlashLoopConfig = singleRung(cfg1.config, { minDiscountPct: 9.5 });
    const cfg2 = store.saveConfig(updated, 1, 1_700_000_001_000);
    assert.equal(cfg2.revision, 2);
    assert.throws(() => store.saveConfig(updated, 1, 1_700_000_002_000), /revision_mismatch/);

    // (requestId, subject) isolation
    store.saveCommand({
      requestId: 'req-same-1',
      subject: 'session-A',
      operation: 'fl-config',
      state: 'accepted',
      rejectionCode: null,
      referenceKind: 'apyx-fl-config',
      referenceId: 'rev-2',
      payloadHash: 'a'.repeat(64),
      responseJson: '{"ok":true}',
      acceptedAt: 1_700_000_001_000,
    });
    assert.equal(store.getCommand('req-same-1', 'session-B'), null);
    assert.equal(store.getCommand('req-same-1', 'session-A')?.referenceId, 'rev-2');
    store.close();

    // Schema version > 1 must fail closed
    const dbFile = join(dir, FLASH_LOOP_DB_FILE);
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec('PRAGMA user_version = 2');
    rawDb.close();
    assert.throws(() => ApyxFlashLoopStore.openInDir(dir), /高于当前程序支持版本/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Morpho 同库 Operator 换钥保留未平仓账本与其他密钥，拒绝未终局、市场冲突和迟到覆盖', async () => {
  const dir = tempDir('apyx-fl-rotation-');
  const now = 1_800_000_000_000;
  const chain = defaultMockChain();
  const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
    createRpcClient: () => makeFakeRpc(chain), now: () => now, log: () => {} });
  const path = join(dir, FLASH_LOOP_WALLET_FILE);
  const req = { confirmVault: VAULT_ADDR, previousOperator: OP_ADDR, operatorPrivateKey: COW_PK };
  try {
    await engine.setupWallet({ ...BASE_WALLET, rpcUrl: 'https://rotation.invalid', adapterAddress: '0x' + 'c8'.repeat(20) });
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const id = 'retained';
    const openHash = '0x' + '8b'.repeat(32);
    const hash = chain.blockHashes.get(chain.blockNumber)!;
    engine.store.insertPosition({ id, mode: 'live', status: 'hedged', vaultAddress: VAULT_ADDR, binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID, equityUsdc: 500, debtUsdc: 500, collateralApy: 1000,
      equityUsdcRaw: '500000000', debtUsdcRaw: '500000000', collateralApyRaw: (1000n * 10n ** 18n).toString(), borrowSharesRaw: '500000000',
      closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', entryPriceUsdc: 1, entryAnchorCr: 0.99, entryVaultRate: 1.45,
      routerUsed: 'paraswap', openTxHash: openHash, closeTxHash: null, hedgeSymbol: 'STRCUSDT', hedgeRatio: 1,
      targetHedgeQty: '5', hedgeQty: '5', unwoundHedgeQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsdc: 0,
      realizedPnlUsdc: null, attentionReason: null, createdAt: now, updatedAt: now, closedAt: null });
    engine.store.insertTx({ id: 'open', kind: 'open', mode: 'live', positionId: id, status: 'confirmed', finalityState: 'tip_confirmed',
      txHash: openHash, nonce: 3, targetBlock: null, blockNumber: chain.blockNumber, blockHash: hash, submitMode: 'bundle',
      routerMode: 'paraswap', builderSummaryJson: null, gasUsed: '500000', effectiveGasPriceWei: '1000000000', feeEth: 0.0005,
      equityUsdc: 500, debtDeltaUsdc: 500, apyDelta: 1000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      deadlineBlock: null, contextJson: null, error: null, createdAt: now, updatedAt: now });
    await assert.rejects(engine.rotateOperator(req), { code: 'unsettled_writes' });
    engine.store.updateTx({ ...engine.store.getTx('open')!, finalityState: 'finalized', finalizedBlockHash: hash });
    const pos = engine.store.getPosition(id)!;
    const open = engine.store.getTx('open')!;
    await assert.rejects(engine.resetWallet({ confirm: VAULT_ADDR }), { code: 'active_live_state' });
    await assert.rejects(engine.rotateOperator({ ...req, flashbotsIdentityKey: COW_PK }), { code: 'unknown_field' });
    await assert.rejects(engine.rotateOperator(req), { code: 'operator_mismatch' });
    chain.vaultOperator = COW_ADDR;
    chain.overrideMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId;
    await assert.rejects(engine.rotateOperator(req), { code: 'market_mismatch' });
    delete chain.overrideMarketId;
    chain.onReadState = () => engine.store.updatePosition({ ...pos, status: 'hedging' });
    await assert.rejects(engine.rotateOperator(req), { code: 'unsettled_position' });
    delete chain.onReadState;
    engine.store.updatePosition(pos);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), file);
    const state = await engine.rotateOperator(req);
    assert.equal(state.status, 'stopped');
    assert.equal(state.wallet.operatorAddress, COW_ADDR);
    assert.deepEqual(engine.store.getTx('open'), open);
    assert.deepEqual(engine.store.getPosition(id), pos);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...file, operatorPrivateKey: COW_PK });
    assert.ok(!JSON.stringify(state).includes(COW_PK));
    chain.vaultOperator = OP_ADDR;
    const replaced = { ...file, operatorPrivateKey: COW_PK, rpcUrl: 'https://changed.invalid' };
    chain.onReadState = () => writeFileSync(path, JSON.stringify(replaced));
    await assert.rejects(engine.rotateOperator({ ...req, previousOperator: COW_ADDR, operatorPrivateKey: OP_PK }), { code: 'wallet_changed' });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), replaced);
    assert.equal(chain.sendRawTxCalls, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observe mode: full 3-way route quote & simulated open/exit without real txs or Binance orders', async () => {
  const dir = tempDir();
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  let snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88, apxSell: 0.875 }); // ~11.1% discount
  const chain = defaultMockChain();
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 7_400n * 1_000_000n,
      pendleCloseOut: 8_200n * 1_000_000n,
      builderCalls,
    }),
    directQuote: async (_dir, amt) => ({ expectedOutRaw: amt, directSubpath: 'curve_2hop' }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // Cold start is always stopped
    assert.equal(engine.stateView().status, 'stopped');

    // P0-4: wsRpcUrl lives strictly in 0o600 wallet/setup file, never in FlashLoopConfig
    await engine.setupWallet({
      ...BASE_WALLET,
      wsRpcUrl: 'ws://127.0.0.1:8546',
    });
    assert.equal('wsRpcUrl' in engine.stateView().config, false);

    const cfgRes = await engine.saveConfig({
      requestId: '11111111-1111-4111-8111-111111111111',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG },
    }, 'sess-1');
    assert.equal(cfgRes.revision, 2);

    const started = await engine.start({
      requestId: '11111111-1111-4111-8111-111111111112',
      mode: 'observe',
      expectedRevision: 2,
    }, 'sess-1');
    assert.equal(started.status, 'running');
    assert.equal(started.mode, 'observe');
    assert.equal(FakeWebSocket.instances.length, 2);

    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_572_501, { timestamp: Math.floor(nowMs / 1000) });

    await waitFor(() => engine.stateView().activePositions.length === 1);
    const afterOpen = engine.stateView();
    assert.equal(afterOpen.activePositions[0]!.mode, 'observe');
    assert.equal(afterOpen.activePositions[0]!.status, 'hedged');
    assert.equal(afterOpen.activePositions[0]!.routerUsed, 'paraswap');
    assert.equal(binanceState.placed.length, 0, 'observe mode must never place live Binance orders');
    assert.equal(builderCalls.length, 0, 'observe mode must never call builders');
    assert.equal(chain.sendRawTxCalls, 0, 'observe mode must never call eth_sendRawTransaction');

    // Now simulate reversion -> auto deloop via Pendle V4 (apyUSD/apxUSD near fair vaultRate 1.45)
    nowMs += 120_000;
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.975, apxSell: 0.972, apyInApx: 1.448 }); // 97.2*1.448/(0.99*1.45) = 98.05% >= 97.5%
    ws.pushBlock(26_572_502, { timestamp: Math.floor(nowMs / 1000) });

    await waitFor(() => engine.stateView().activePositions.length === 0);
    const hist = engine.historyView({ before: null, limit: 10, mode: 'observe' });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0]!.status, 'closed');
    assert.equal(binanceState.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自动开仓不经求解器定规模时仍按持有期借款利息复核净期望收益', async () => {
  const dir = tempDir();
  FakeWebSocket.instances = [];
  const nowMs = 1_800_000_000_000;
  // 默认快照不带 Curve 池数学参数，自动开仓走 planFlashLoopSizing；借款年化 3000% 时 3 天利息远超折价收益
  const snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88, apxSell: 0.875, morphoBorrowApy: 30 });
  const chain = defaultMockChain();
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  let routeQuotes = 0;
  const routerFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 6_200n * 10n ** 18n,
    pendleOpenOut: 6_100n * 10n ** 18n,
    paraswapCloseOut: 7_400n * 1_000_000n,
    pendleCloseOut: 8_200n * 1_000_000n,
    builderCalls: [],
  });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (...args: Parameters<typeof fetch>) => {
      routeQuotes++;
      return routerFetch(...args);
    }) as typeof fetch,
    directQuote: async (_dir, amt) => {
      routeQuotes++;
      return { expectedOutRaw: amt, directSubpath: 'curve_2hop' };
    },
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
    const started = await engine.start({
      requestId: '11111111-1111-4111-8111-1111111111a2',
      mode: 'observe',
      expectedRevision: 1,
    }, 'sess-ev');
    assert.equal(started.status, 'running');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_572_501, { timestamp: Math.floor(nowMs / 1000) });

    await waitFor(() => /按交易后借款利率/.test(engine.stateView().lastError ?? ''));
    assert.equal(engine.stateView().activePositions.length, 0);
    assert.equal(routeQuotes, 0, '净期望收益不达标时不应再去询价');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live mode: WS newHeads N+1 open + Morpho liquidity dynamic shrinking + ParaSwap/Pendle winner + multi-builder fanout + Binance hedge + Pendle deloop + reduceOnly unwind', async () => {
  const dir = tempDir();
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  // Tight Morpho available USDC ($120,000, buffer 85% -> $102,000 cap vs larger ideal borrow for $45,000 equity)
  const chain = defaultMockChain({
    blockNumber: 26_572_500,
    usdcBalance: 60_000n * 1_000_000n,
    morphoAvailableUsdc: 120_000n * 1_000_000n,
  });
  let snap = makeSnapshot({
    now: nowMs,
    blockNumber: 26_572_500,
    cappedCr: 0.99,
    apxBuy: 0.88,
    apxSell: 0.875,
    morphoLiquidityUsdc: 120_000,
    morphoUtilization: 0.15,
    morphoBorrowApy: 0.16,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      // Open: ParaSwap beats Pendle
      paraswapOpenOut: 118_000n * 10n ** 18n,
      pendleOpenOut: 117_000n * 10n ** 18n,
      // Close: Pendle decisively beats ParaSwap (mirrors mainnet finding!)
      paraswapCloseOut: 145_000n * 1_000_000n,
      pendleCloseOut: 158_000n * 1_000_000n,
      builderAccepts: true,
      builderCalls,
    }),
    directQuote: async dir => ({
      expectedOutRaw: dir === 'open' ? 100_000n * 10n ** 18n : 140_000n * 1_000_000n,
      directSubpath: 'curve_2hop',
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({
      ...BASE_WALLET,
      wsRpcUrl: 'ws://127.0.0.1:8546',
    });
    // Ensure stateView is 100% JSON serializable (no BigInt leak)
    assert.doesNotThrow(() => JSON.stringify(engine.stateView()));

    const cfgSave = await engine.saveConfig({
      requestId: '22222222-2222-4222-8222-222222222221',
      expectedRevision: 1,
      config: {
        ...DEFAULT_FLASH_LOOP_CONFIG,
        equityPerTradeUsdc: 45_000,
        maxTotalDebtUsdc: 300_000,
        minMorphoAvailableUsdc: 100_000,
        morphoLiquidityBufferPct: 85,
      },
    }, 'sess-live');
    assert.equal(cfgSave.revision, 2);

    const started = await engine.start({
      requestId: '22222222-2222-4222-8222-222222222222',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-live');
    assert.equal(started.status, 'running');
    assert.equal(started.mode, 'live');

    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_572_500, { timestamp: Math.floor(nowMs / 1000) });

    // Wait for inflight open tx submitted via multi-builder bundle fanout
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'open' && t.status === 'inflight'));
    const openTx = engine.stateView().recentTxs.find(t => t.kind === 'open')!;
    assert.equal(openTx.routerMode, 'paraswap');
    assert.equal(openTx.targetBlock, 26_572_501);
    // Morpho available 120k * 85% = 102,000 USDC -> dynamically shrunk!
    assert.ok((openTx.debtDeltaUsdc ?? 0) <= 102_000, `expected shrunk debt <= 102000, got ${openTx.debtDeltaUsdc}`);
    assert.equal(engine.stateView().latestQuote?.sizing?.cappedBy, 'morpho_liquidity_buffer');
    assert.ok(builderCalls.length >= 3, 'must fan out to all 3 builders');
    assert.ok(builderCalls.every(c => c.method === 'eth_sendBundle' && c.sig && c.sig.includes(':0x')));
    assert.equal(chain.sendRawTxCalls, 0, 'bundle mode must NEVER touch public eth_sendRawTransaction');

    // Simulate block N+1 confirming openTx with canonical blockHash & FlashLoopExecuted event
    const confirmBlock = 26_572_501;
    const confirmHash = '0x' + '1b'.repeat(32);
    chain.blockNumber = confirmBlock;
    chain.blockHashes.set(confirmBlock, confirmHash);
    chain.operatorNonce = 6;
    const addedCol = 118_000n * 10n ** 18n;
    const addedDebt = 102_000n * 1_000_000n;
    const addedShares = addedDebt * 900_000n; // Realistic Morpho 1e6-scaled shares
    chain.collateralApy = addedCol;
    chain.borrowShares = addedShares;
    chain.debtUsdc = addedDebt;
    chain.usdcBalance = 15_000n * 1_000_000n;
    chain.ltvBps = 6020n;
    chain.receipts.set(openTx.txHash.toLowerCase(), {
      transactionHash: openTx.txHash,
      blockNumber: `0x${confirmBlock.toString(16)}`,
      blockHash: confirmHash,
      status: '0x1',
      gasUsed: '0xc3500',
      effectiveGasPrice: '0x2cb417800', // 12 gwei
      logs: [
        makeMorphoBorrowLog(VAULT_ADDR, addedDebt, addedShares),
        ...openSupplyAndBudget(addedCol, 2_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, addedCol, addedDebt),
      ],
    });

    nowMs += 12_000;
    ws.pushBlock(confirmBlock, { timestamp: Math.floor(nowMs / 1000) });

    // Wait for confirmed tx + position created + Binance STRCUSDT short hedge executed!
    await waitFor(() => engine.stateView().activePositions.some(p => p.status === 'hedged'));
    const hedgedPos = engine.stateView().activePositions[0]!;
    assert.equal(hedgedPos.openTxHash, openTx.txHash.toLowerCase());
    assert.equal(hedgedPos.borrowSharesRaw, addedShares.toString());
    assert.equal(hedgedPos.entryVaultRate18, chain.vaultRate.toString());
    assert.ok(binanceState.placed.length >= 1, 'large >$10k STRC hedge splits into slices');
    assert.ok(binanceState.placed.every(o => o.side === 'sell' && o.reduceOnly === false));
    assert.ok(Number(hedgedPos.hedgeQty) > 0);
    const hedgeOrderCount = binanceState.placed.length;

    // Now manual DeLoop -> Pendle V4 wins close routing -> canonical receipt -> Binance reduceOnly buy unwind
    builderCalls.length = 0;
    await engine.manualDeLoop({
      requestId: '22222222-2222-4222-8222-222222222223',
      confirmWallet: VAULT_ADDR,
      positionId: hedgedPos.id,
    }, 'sess-live');

    const deloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop')!;
    assert.equal(deloopTx.status, 'inflight');
    assert.equal(deloopTx.routerMode, 'pendle', 'close route must select Pendle V4 when it outperforms ParaSwap');

    const closeBlock = 26_572_502;
    const closeHash = '0x' + '2c'.repeat(32);
    chain.blockNumber = closeBlock;
    chain.blockHashes.set(closeBlock, closeHash);
    chain.operatorNonce = 7;
    chain.collateralApy = 0n;
    chain.borrowShares = 0n;
    chain.debtUsdc = 0n;
    chain.ltvBps = 0n;
    chain.usdcBalance = 71_000n * 1_000_000n;
    chain.receipts.set(deloopTx.txHash.toLowerCase(), {
      transactionHash: deloopTx.txHash,
      blockNumber: `0x${closeBlock.toString(16)}`,
      blockHash: closeHash,
      status: '0x1',
      gasUsed: '0xbb800',
      effectiveGasPrice: '0x2cb417800',
      logs: deloopLogs(addedCol, addedDebt, addedShares, 158_000n * 1_000_000n, FLASH_LOOP_CONTRACTS.pendleV4),
    });

    nowMs += 12_000;
    ws.pushBlock(closeBlock, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().activePositions.length === 0);

    const unwindOrders = binanceState.placed.slice(hedgeOrderCount);
    assert.ok(unwindOrders.length >= 1);
    assert.ok(unwindOrders.every(o => o.side === 'buy' && o.reduceOnly === true));
    assert.equal(binanceState.shortQty, '0.00');
    const hist = engine.historyView({ before: null, limit: 10, mode: 'live' });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0]!.status, 'closed');
    assert.ok((hist.items[0]!.realizedPnlUsdc ?? 0) > 0, `expected positive realized PnL, got ${hist.items[0]!.realizedPnlUsdc}`);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('weekend stale CR anti-liquidation LTV clamping, off-hours fail-closed, no Morpho APY/liquidity gates, and builder-all-fail zero public mempool fallback', async () => {
  const dir = tempDir();
  FakeWebSocket.instances = [];
  const nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({
    morphoAvailableUsdc: 500_000n * 1_000_000n,
    usdcBalance: 50_000n * 1_000_000n,
  });
  let snap = makeSnapshot({
    now: nowMs,
    cappedCr: 0.99,
    cappedCrOffHours: true,
    strcOracleUsd: 100,
    strcMark: null, // off-hours WITHOUT fresh STRC -> fail-closed!
    apxBuy: 0.85,
  });
  const binanceState: FakeBinanceState = { bid: '90.00', ask: '90.20', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_100n * 1_000_000n,
      builderAccepts: false, // ALL builders reject!
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // 1) Off-hours with NO fresh STRC -> effectiveAnchorCr is null (fail-closed)
    assert.equal(engine.stateView().anchor.effectiveAnchorCr, null);

    // 2) Off-hours WITH fresh STRC dropped -10% (100 -> 90, beta 0.8 -> liveEstimatedCr = 0.99 * 0.92 = 0.9108)
    //    realAnchorLtvCapBps = floor(6500 * 0.9108 / 0.99) = 5980 (clamped well below 6500!)
    snap = makeSnapshot({
      now: nowMs,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      strcOracleUsd: 100,
      strcMark: 90,
      apxBuy: 0.80,
      morphoBorrowApy: 0.45, // 高于旧 maxMorphoBorrowApyPct 30%，不再作为门禁
    });
    const viewStaleCr = engine.stateView();
    assert.ok(viewStaleCr.anchor.realAnchorLtvCapBps !== null && viewStaleCr.anchor.realAnchorLtvCapBps < 6000);
    assert.ok(!viewStaleCr.blockers.some(b => b.includes('借款年化')), '借款利率不再作为门禁，交给求解器扣利息判断');

    // Verify quote preview sizing also applies clamped LTV cap
    const q = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
    assert.ok(q.sizing && q.sizing.targetOracleLtvCapBps < 6000);

    // 3) Morpho 可用流动性低于旧 10 万门槛、借款利率高于旧 30% 上限都不再拦截启动与开仓
    //    -> start live -> ALL builders fail -> MUST NOT fall back to public mempool!
    chain.morphoAvailableUsdc = 50_000n * 1_000_000n;
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88, morphoLiquidityUsdc: 50_000, morphoBorrowApy: 0.45 });
    await engine.setupWallet(BASE_WALLET);
    const gateView = engine.stateView();
    assert.ok(!gateView.blockers.some(b => b.includes('Morpho 池可用') || b.includes('借款年化')), gateView.blockers.join(' | '));
    const started = await engine.start({
      requestId: '33333333-3333-4333-8333-333333333332',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-gate');
    assert.equal(started.status, 'running');

    await assert.rejects(
      () => engine.manualTrigger({
        requestId: '33333333-3333-4333-8333-333333333333',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-gate'),
      /全部.*拒绝/,
    );
    assert.equal(chain.sendRawTxCalls, 0, 'when all builders reject in bundle mode, eth_sendRawTransaction MUST remain 0');
    assert.equal(engine.stateView().recentTxs[0]!.status, 'rejected');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash-restart recovery (L095/L212/L213): reorg blockHash guard, idempotent settlement, and canonical nonce consecutive reverts halt', async () => {
  const dir = tempDir();
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88 });
  const chain = defaultMockChain({ blockNumber: 26_572_600, operatorNonce: 10 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  // Pre-seed wallet + crashed inflight open tx
  const eng1 = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  await eng1.setupWallet(BASE_WALLET);
  const inflightHash = '0x' + 'fa'.repeat(32);
  eng1.store.insertTx({
    id: 'tx-crash-1',
    kind: 'open',
    mode: 'live',
    positionId: null,
    status: 'inflight',
    txHash: inflightHash,
    nonce: 9,
    targetBlock: 26_572_599,
    blockNumber: null,
    blockHash: null,
    submitMode: 'bundle',
    routerMode: 'paraswap',
    builderSummaryJson: null,
    gasUsed: null,
    effectiveGasPriceWei: null,
    feeEth: null,
    equityUsdc: 2_000,
    debtDeltaUsdc: 4_000,
    apyDelta: 4_500,
    walletAddress: VAULT_ADDR,
    operatorAddress: OP_ADDR,
    deadlineBlock: 26_572_605,
    contextJson: JSON.stringify({
      kind: 'open',
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      flashAmountUsdcRaw: (4_000n * 1_000_000n).toString(),
      minApyOutRaw: (4_500n * 10n ** 18n).toString(),
      routerMode: 'paraswap',
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
      hedgeRatio: 0.8,
      enableBinanceHedge: true,
      preCollateralApyRaw: '0',
      preDebtUsdcRaw: '0',
      preBorrowSharesRaw: '0',
    }),
    error: null,
    createdAt: nowMs - 5_000,
    updatedAt: nowMs - 5_000,
  });
  await eng1.drain();

  // Receipt exists, but canonical block hash mismatches (reorg!)
  const reorgHash = '0x' + '99'.repeat(32);
  const canonicalHash = '0x' + '88'.repeat(32);
  chain.blockHashes.set(26_572_599, canonicalHash);
  chain.receipts.set(inflightHash, {
    transactionHash: inflightHash,
    blockNumber: `0x${(26_572_599).toString(16)}`,
    blockHash: reorgHash, // mismatch!
    status: '0x1',
    gasUsed: '0xc3500',
    effectiveGasPrice: '0x2cb417800',
    logs: [...openSupplyAndBudget(4_500n * 10n ** 18n, 2_000n * 10n ** 6n), makeMorphoBorrowLog(VAULT_ADDR, 4_000n * 10n ** 6n, 4_000n * 10n ** 12n), makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 4_500n * 10n ** 18n, 4_000n * 1_000_000n)],
  });

  const eng2 = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    assert.equal(eng2.stateView().status, 'stopped');
    await eng2.recoverOnBoot(new AbortController().signal);
    // Must NOT have settled because blockHash did not match canonical chain!
    assert.equal(eng2.store.getTx('tx-crash-1')?.status, 'inflight');
    assert.equal(eng2.stateView().activePositions.length, 0);

    // Now canonical chain matches receipt blockHash -> settles and hedges!
    chain.blockHashes.set(26_572_599, reorgHash);
    chain.collateralApy = 4_500n * 10n ** 18n;
    chain.debtUsdc = 4_000n * 1_000_000n;
    chain.borrowShares = 4_000n * 1_000_000n;
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-crash-1')?.status, 'confirmed');
    assert.equal(eng2.stateView().activePositions.length, 1);
    assert.equal(eng2.stateView().activePositions[0]!.status, 'hedged');
    assert.equal(binanceState.placed.length, 1);

    // L213: 3 consecutive reverted txs in nonce order -> triggers halted!
    for (let i = 0; i < 3; i++) {
      const h = `0x${(100 + i).toString(16).padStart(64, '0')}`;
      const blk = 26_572_601 + i;
      const bHash = `0x${(200 + i).toString(16).padStart(64, '0')}`;
      chain.blockNumber = blk;
      chain.blockHashes.set(blk, bHash);
      chain.operatorNonce = 11 + i;
      chain.receipts.set(h, {
        transactionHash: h,
        blockNumber: `0x${blk.toString(16)}`,
        blockHash: bHash,
        status: '0x0',
        gasUsed: '0x50000',
        effectiveGasPrice: '0x2cb417800',
        logs: [],
      });
      eng2.store.insertTx({
        id: `tx-rev-${i}`,
        kind: 'open',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        txHash: h,
        nonce: 10 + i,
        targetBlock: blk,
        blockNumber: null,
        blockHash: null,
        submitMode: 'public_rpc',
        routerMode: 'direct',
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: 2_000,
        debtDeltaUsdc: 4_000,
        apyDelta: 4_500,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: blk + 2,
        contextJson: null,
        error: null,
        createdAt: nowMs + i,
        updatedAt: nowMs + i,
      });
    }
    await eng2.maintenanceTick();
    assert.equal(eng2.stateView().status, 'halted');
    assert.equal(eng2.stateView().stats.consecutiveReverts, 3);
  } finally {
    await eng2.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5-tuple vault binding, privacy NotAuthorized/codeHash/router blockers, UnlockReceipt tracking (owner or vault), and L207 disk wallet deletion revocation', async () => {
  const dir = tempDir();
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({
    vaultAddress: VAULT_ADDR,
    vaultDeployed: true,
    operatorNonce: 5,
    paraswapAllowed: false,
    pendleAllowed: false,
  });
  const snap = makeSnapshot({ now: nowMs });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // 1) Bind with 5-tuple succeeds; router whitelist both false shows blocker
    const bound = await engine.setupWallet(BASE_WALLET);
    assert.equal(bound.wallet.configured, true);
    assert.equal(bound.wallet.vaultAddress, VAULT_ADDR);
    assert.equal(bound.wallet.expectedCodeHash, MOCK_CODE_HASH);
    assert.equal(bound.wallet.marketId, MOCK_MARKET_ID);
    assert.equal(bound.wallet.onchain?.codeVerified, true);
    assert.equal(bound.wallet.onchain?.paraswapAllowed, false);
    assert.equal(bound.wallet.onchain?.pendleAllowed, false);
    assert.ok(bound.blockers.some(b => b.includes('白名单')), 'both routers disallowed must block live start');

    // 2) Enable ParaSwap -> whitelist blocker clears; rotate operator onchain -> NotAuthorized blocker fires!
    chain.paraswapAllowed = true;
    nowMs += 35_000;
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.onchain?.paraswapAllowed, true);
    assert.equal(engine.stateView().blockers.some(b => b.includes('白名单')), false);

    chain.vaultOperator = '0x5555555555555555555555555555555555555555';
    nowMs += 35_000;
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.onchain?.stateReadUnauthorized, true);
    assert.ok(engine.stateView().blockers.some(b => b.includes('隐私读取') || b.includes('NotAuthorized') || b.includes('拒绝')));
    chain.vaultOperator = OP_ADDR;

    // 3) Code hash mismatch fails closed
    chain.runtimeCode = '0x600160005260206000f3';
    nowMs += 35_000;
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.onchain?.codeHashMismatch, true);
    assert.ok(engine.stateView().blockers.some(b => b.includes('指纹') || b.includes('expectedCodeHash')));
    chain.runtimeCode = undefined;
    nowMs += 35_000;
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.onchain?.codeVerified, true);

    // 4) Track UnlockReceipt #42 owned by expectedOwner (external owner withdrawal) AND #43 owned by vaultAddress
    chain.unlocks.set('42', {
      owner: OWNER_ADDR,
      assets: 10_000n * 10n ** 18n,
      feeInAssets: 260n * 10n ** 18n,
      createdAt: BigInt(Math.floor((nowMs - 86_400_000) / 1000)),
      claimableAt: BigInt(Math.floor((nowMs + 2 * 86_400_000) / 1000)),
      previewClaim: 9_740n * 10n ** 18n,
      isClaimable: false,
    });
    const afterTrack = await engine.trackUnlockReceipt({ tokenId: '42' });
    assert.equal(afterTrack.unlocks.length, 1);
    assert.equal(afterTrack.unlocks[0]!.tokenId, '42');
    assert.equal(afterTrack.unlocks[0]!.status, 'locked');
    assert.equal(afterTrack.unlocks[0]!.previewClaimAssets, (9_740n * 10n ** 18n).toString());

    chain.unlocks.set('43', {
      owner: VAULT_ADDR,
      assets: 5_000n * 10n ** 18n,
      feeInAssets: 130n * 10n ** 18n,
      createdAt: BigInt(Math.floor((nowMs - 86_400_000) / 1000)),
      claimableAt: BigInt(Math.floor((nowMs + 86_400_000) / 1000)),
      previewClaim: 4_870n * 10n ** 18n,
      isClaimable: false,
    });
    const afterTrack2 = await engine.trackUnlockReceipt({ tokenId: '43' });
    assert.equal(afterTrack2.unlocks.length, 2);

    // 5) L207: deleting apyx-flash-loop-wallet.json from disk revokes memory wallet on next check
    rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.configured, false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openApyx: bidirectional L205 & wallet mutual exclusion with CoW ApyxExecEngine + independent fail-closed degradation', async () => {
  const dir = tempDir();
  const nowMs = 1_800_000_000_000;
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const chain = defaultMockChain();

  const mgr = openApyx(dir, {
    enableExec: true,
    enableFlashLoop: true,
    enableBackfill: false,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    now: () => nowMs,
    flashLoopOverrides: {
      createRpcClient: () => makeFakeRpc(chain),
      sleep: async () => undefined,
    },
    execOverrides: {
      createRpcClient: () => makeFakeRpc(chain),
      sleep: async () => undefined,
    },
  }, { log: () => undefined });

  try {
    assert.ok(mgr.exec);
    assert.ok(mgr.flashLoop);

    // 1) Bind flash-loop wallet first -> CoW exec must reject reusing same operator address!
    await mgr.flashLoop.setupWallet(BASE_WALLET);
    assert.ok(mgr.walletAddresses().includes(OP_ADDR));
    assert.ok(mgr.walletAddresses().includes(VAULT_ADDR));

    await assert.rejects(
      () => mgr.exec!.setupWallet({ mode: 'eoa', privateKey: OP_PK }),
      /已被本平台其他模块/,
    );

    // CoW binds its own dedicated wallet -> flash-loop and CoW coexist cleanly
    await mgr.exec.setupWallet({ mode: 'eoa', privateKey: COW_PK });
    assert.ok(mgr.walletAddresses().includes(COW_ADDR));

    // 2) L205 bidirectional mutual exclusion: insert an active live position into CoW exec -> flashLoop cannot start live!
    mgr.exec.store.insertPosition({
      id: 'cow-pos-1',
      mode: 'live',
      walletMode: 'eoa',
      vaultAddress: null,
      tradingAddress: COW_ADDR,
      status: 'hedged',
      apxQtyRaw: (1_000n * 10n ** 18n).toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: (900n * 1_000_000n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '7.20',
      hedgedStrcQty: '7.20',
      unwoundStrcQty: '0',
      hedgeAvgPrice: '99.90',
      unwindAvgPrice: null,
      hedgeFeeUsd: 0.3,
      realizedPnlUsd: null,
      openedAt: nowMs,
      closedAt: null,
      updatedAt: nowMs,
      attentionReason: null,
    });
    assert.equal(mgr.exec.busySymbols().has('STRCUSDT'), true);
    assert.equal(mgr.busySymbols().has('STRCUSDT'), true);
    await assert.rejects(
      () => mgr.flashLoop!.start({
        requestId: '55555555-5555-4555-8555-555555555551',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-l205'),
      /L205 冲突/,
    );
  } finally {
    await mgr.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // 3) Independent fail-closed degradation: corrupt apyx-flash-loop.sqlite only -> CoW exec stays available while busy() fails closed!
  const badDir = tempDir('apyx-fl-bad-');
  try {
    const rawDb = new DatabaseSync(join(badDir, FLASH_LOOP_DB_FILE));
    rawDb.exec('PRAGMA user_version = 99');
    rawDb.close();
    const degraded = openApyx(badDir, { enableExec: true, enableFlashLoop: true, enableBackfill: false }, { log: () => undefined });
    assert.ok(degraded.views.exec, 'CoW exec must stay available when only flash-loop DB is corrupt');
    assert.equal(degraded.views.flashLoop, undefined);
    assert.ok(degraded.views.flashLoopError);
    assert.ok(degraded.busy().length > 0, 'corrupt flash-loop DB must fail-closed busy()');
    assert.equal(degraded.busySymbols().has('STRCUSDT'), true, 'corrupt flash-loop DB must fail-closed busySymbols()');
    await degraded.drain();
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('HTTP routes: /api/apyx/flash-loop/* strict 403 for read-only token, exactKeys, L202 session binding, and apyxTradeRequests fl-* receipts', async () => {
  const dir = tempDir();
  const harness = createHarness();
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs });
  const chain = defaultMockChain();

  const fl = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_200n * 1_000_000n,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  const readTokens = createReadTokens({ dir });
  const issued = readTokens.generate({ name: 'mcp-ro', scopes: ['public'] });

  const moduleHttp = registerModuleHttp([
    apyxHttp({
      view: () => snap,
      history: range => ({
        range,
        from: nowMs - 86_400_000,
        to: nowMs,
        generatedAt: nowMs,
        storage: snap.storage,
        reference: APYX_REFERENCE,
        samples: [],
        oracleRounds: [],
      }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      flashLoop: fl,
    }),
  ]);

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'fl-test-login',
    readTokens,
    moduleHttp,
    tradeRequests: { apyx: apyxTradeRequests(undefined, fl) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));

  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1) Read-only token MUST get 403 on ALL /api/apyx/flash-loop/* endpoints (GET & POST & unknown fallback)
    const roHeaders = { authorization: `Bearer ${issued.token}` };
    for (const [method, path] of [
      ['GET', '/api/apyx/flash-loop/state'],
      ['GET', '/api/apyx/flash-loop/history?limit=10'],
      ['POST', '/api/apyx/flash-loop/quote'],
      ['POST', '/api/apyx/flash-loop/config'],
      ['POST', '/api/apyx/flash-loop/review-strc'],
      ['POST', '/api/apyx/exec/review-strc'],
      ['POST', '/api/trade-requests/v1/write/apyx/flash-loop/review-strc'],
      ['POST', '/api/trade-requests/v1/write/apyx/exec/review-strc'],
      ['POST', '/api/apyx/flash-loop/wallet/rotate-operator'],
      ['POST', '/api/apyx/exec/wallet/rotate-operator'],
      ['GET', '/api/apyx/flash-loop/nonexistent'],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: method === 'POST' ? { ...roHeaders, 'content-type': 'application/json', 'x-pa-executor': '1' } : roHeaders,
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 403, `read-only token must get 403 on ${method} ${path}, got ${res.status}`);
    }

    // 2) Login as authenticated web session
    const loginRes = await fetch(`${base}/login?token=fl-test-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const sesHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

    const withManualQty = await fetch(`${base}/api/trade-requests/v1/write/apyx/flash-loop/review-strc`, {
      method: 'POST', headers: sesHeaders,
      body: JSON.stringify({ requestId: 'review-strc-fixed', clientOrderId: 'test', positionId: 'test', expectedEvidence: 'a'.repeat(64), qty: '1' }),
    });
    assert.equal(withManualQty.status, 400, '不能手填成交量解冻');

    // 3) GET state & POST quote
    const stateRes = await fetch(`${base}/api/apyx/flash-loop/state`, { headers: { cookie } });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json() as { status: string; revision: number };
    assert.equal(stateJson.status, 'stopped');
    assert.equal(stateJson.revision, 1);

    const quoteRes = await fetch(`${base}/api/apyx/flash-loop/quote`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ direction: 'close', withdrawApy: '5000' }),
    });
    assert.equal(quoteRes.status, 200);
    const quoteJson = await quoteRes.json() as { ok: boolean; selected: { routerMode: string } };
    assert.equal(quoteJson.ok, true);
    assert.equal(quoteJson.selected.routerMode, 'pendle');

    // 4) exactKeys rejects extra fields with 400
    const badKeyRes = await fetch(`${base}/api/apyx/flash-loop/quote`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ direction: 'open', unexpectedKey: 1 }),
    });
    assert.equal(badKeyRes.status, 400);

    // 5) POST config -> check apyxTradeRequests receipt at /api/trade-requests/v1/status
    const cfgReqId = '66666666-6666-4666-8666-666666666661';
    const cfgRes = await fetch(`${base}/api/apyx/flash-loop/config`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: cfgReqId,
        expectedRevision: 1,
        config: singleRung(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 10 }),
      }),
    });
    assert.equal(cfgRes.status, 200);

    const receiptRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=fl-config&requestId=${cfgReqId}`,
      { headers: { cookie } },
    );
    assert.equal(receiptRes.status, 200);
    const receiptJson = await receiptRes.json() as { state: string; receipt?: { reference?: { id: string } } };
    assert.equal(receiptJson.state, 'accepted');
    assert.equal(receiptJson.receipt?.reference?.id, 'fl-rev-2');

    // 6) Start observe -> L202 wrong sessionId on pause returns 409 -> right sessionId succeeds -> stop succeeds
    const startRes = await fetch(`${base}/api/apyx/flash-loop/start`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: '66666666-6666-4666-8666-666666666662',
        mode: 'observe',
        expectedRevision: 2,
      }),
    });
    assert.equal(startRes.status, 200);
    const startedJson = await startRes.json() as { sessionId: string };

    const wrongPause = await fetch(`${base}/api/apyx/flash-loop/pause`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: '66666666-6666-4666-8666-666666666663',
        expectedSessionId: 'stale-session-id',
      }),
    });
    assert.equal(wrongPause.status, 409);

    const goodStop = await fetch(`${base}/api/apyx/flash-loop/stop`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: '66666666-6666-4666-8666-666666666664',
        expectedSessionId: startedJson.sessionId,
      }),
    });
    assert.equal(goodStop.status, 200);
    assert.equal((await goodStop.json() as { status: string }).status, 'stopped');

    // 7) routerPreference: 'direct' rejected with 400; owner-calldata requires bound wallet & encodes MorphoLoopVault.setRouter
    const badRouterRes = await fetch(`${base}/api/apyx/flash-loop/config`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: '66666666-6666-4666-8666-666666666665',
        expectedRevision: 2,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, routerPreference: 'direct' },
      }),
    });
    assert.equal(badRouterRes.status, 400);

    await fl.setupWallet(BASE_WALLET);
    const cdRes = await fetch(`${base}/api/apyx/flash-loop/vault/owner-calldata`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        action: 'setRouter',
        vaultAddress: VAULT_ADDR,
        router: FLASH_LOOP_CONTRACTS.paraswapV62,
        allowed: true,
      }),
    });
    assert.equal(cdRes.status, 200);
    const cdJson = await cdRes.json() as { to: string; data: string; action: string };
    assert.equal(cdJson.to, VAULT_ADDR);
    assert.ok(cdJson.data.startsWith('0x'));
    assert.equal(cdJson.action, 'setRouter');
    chain.vaultOperator = COW_ADDR;
    const rotated = await fetch(`${base}/api/apyx/flash-loop/wallet/rotate-operator`, { method: 'POST', headers: sesHeaders,
      body: JSON.stringify({ confirmVault: VAULT_ADDR, previousOperator: OP_ADDR, operatorPrivateKey: COW_PK }) });
    assert.equal(rotated.status, 200);
    assert.equal((await rotated.json() as { wallet: { operatorAddress: string } }).wallet.operatorAddress, COW_ADDR);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fl.drain();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 [P0-1 / P1-4]: builder uncertain outcome (HTTP 503/504) keeps inflight/unwinding for onchain reconciliation & emergencyPause deadlineBlock is null', async () => {
  const dir = tempDir('apyx-fl-p01-');
  const nowMs = 1_800_000_000_000;
  // Use apxBuy: 0.96 (~3% discount < 8% minDiscountPct) so auto watcher does not race with explicit manualTrigger
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_572_700, cappedCr: 0.99, apxBuy: 0.96 });
  const chain = defaultMockChain({ blockNumber: 26_572_700, operatorNonce: 12 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const alerts: Array<{ category: string; text: string }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 6_200n * 1_000_000n,
      pendleCloseOut: 6_500n * 1_000_000n,
      builderMode: 'mixed_unknown', // 1 endpoint 504 timeout + 2 deterministic reject -> hasUnknownOutcome=true, allDeterministicRejected=false
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    onAlert: (category, text) => alerts.push({ category, text }),
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    const started = await engine.start({
      requestId: 'a0100000-0000-4000-8000-000000000001',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p01');

    // 1) Open with uncertain builder outcome -> MUST stay inflight (never mark rejected)
    const afterOpen = await engine.manualTrigger({
      requestId: 'a0100000-0000-4000-8000-000000000002',
      expectedSessionId: started.sessionId!,
      confirmWallet: VAULT_ADDR,
    }, 'sess-p01');
    const openTx = afterOpen.recentTxs.find(t => t.kind === 'open')!;
    assert.equal(openTx.status, 'inflight', 'uncertain builder outcome must stay inflight');
    assert.ok(openTx.error && openTx.error.length > 0);
    assert.ok(alerts.some(a => a.category === 'apyx-fault' && a.text.includes('不确定')));
    assert.equal(chain.sendRawTxCalls, 0);

    // 2) Confirm open tx on chain -> position created & hedged
    const blk1 = 26_572_701;
    const h1 = '0x' + 'a1'.repeat(32);
    chain.blockNumber = blk1;
    chain.blockHashes.set(blk1, h1);
    chain.operatorNonce = 13;
    const col1 = 5_000n * 10n ** 18n;
    const debt1 = 4_000n * 1_000_000n;
    const shares1 = 3_600n * 1_000_000n * 1_000_000n;
    chain.collateralApy = col1;
    chain.debtUsdc = debt1;
    chain.borrowShares = shares1;
    chain.receipts.set(openTx.txHash.toLowerCase(), {
      transactionHash: openTx.txHash,
      blockNumber: `0x${blk1.toString(16)}`,
      blockHash: h1,
      status: '0x1',
      gasUsed: '0xc3500',
      effectiveGasPrice: '0x2cb417800',
      logs: [
        makeMorphoBorrowLog(VAULT_ADDR, debt1, shares1),
        ...openSupplyAndBudget(col1, 2_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, col1, debt1),
      ],
    });
    await engine.maintenanceTick();
    assert.equal(engine.stateView().activePositions.length, 1);
    const pos = engine.stateView().activePositions[0]!;
    assert.equal(pos.status, 'hedged');

    // 3) DeLoop with uncertain builder outcome -> MUST keep tx inflight AND position unwinding (NOT rolled back to hedged)
    const afterDeLoop = await engine.manualDeLoop({
      requestId: 'a0100000-0000-4000-8000-000000000003',
      confirmWallet: VAULT_ADDR,
      positionId: pos.id,
    }, 'sess-p01');
    const deloopTx = afterDeLoop.recentTxs.find(t => t.kind === 'deloop')!;
    assert.equal(deloopTx.status, 'inflight', 'uncertain deloop outcome must stay inflight');
    assert.equal(afterDeLoop.activePositions[0]!.status, 'unwinding', 'uncertain deloop must NOT revert position back to hedged');

    // Confirm deloop -> closes position & unwinds short
    const blk2 = 26_572_702;
    const h2 = '0x' + 'a2'.repeat(32);
    chain.blockNumber = blk2;
    chain.blockHashes.set(blk2, h2);
    chain.operatorNonce = 14;
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.receipts.set(deloopTx.txHash.toLowerCase(), {
      transactionHash: deloopTx.txHash,
      blockNumber: `0x${blk2.toString(16)}`,
      blockHash: h2,
      status: '0x1',
      gasUsed: '0xbb800',
      effectiveGasPrice: '0x2cb417800',
      logs: deloopLogs(col1, debt1, shares1, 6_500n * 1_000_000n, FLASH_LOOP_CONTRACTS.pendleV4),
    });
    await engine.maintenanceTick();
    assert.equal(engine.stateView().activePositions.length, 0);

    // 4) emergencyPause sets deadlineBlock = null and keeps inflight + halts on uncertain builder outcome
    const afterPause = await engine.vaultEmergencyPause({
      requestId: 'a0100000-0000-4000-8000-000000000004',
      confirmWallet: VAULT_ADDR,
    }, 'sess-p01');
    assert.equal(afterPause.status, 'halted');
    const pauseTx = afterPause.recentTxs.find(t => t.kind === 'emergency_pause')!;
    assert.equal(pauseTx.status, 'inflight');
    assert.equal(pauseTx.deadlineBlock, null, 'emergencyPause has no onchain deadlineBlock and must store null');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 [P0-2 / P0-3]: multi-position closeAll BigInt pro-rata conservation, concurrent reconcile single-flight, and crashed unwinding boot recovery', async () => {
  const dir = tempDir('apyx-fl-p02-');
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_572_800, cappedCr: 0.99, apxBuy: 0.88 });
  const chain = defaultMockChain({
    blockNumber: 26_572_800,
    operatorNonce: 20,
    collateralApy: 30_000n * 10n ** 18n,
    debtUsdc: 24_000n * 1_000_000n,
    borrowShares: 21_600n * 1_000_000n * 1_000_000n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '30.00', longQty: '0', openOrders: [], placed: [] };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 38_000n * 1_000_000n,
      pendleCloseOut: 39_001n * 1_000_000n,
      builderMode: 'accept',
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // Seed 2 active live positions (1:2 collateral ratio)
    const basePos = {
      mode: 'live' as const,
      status: 'hedged' as const,
      vaultAddress: VAULT_ADDR,
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap' as const,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: null,
    };
    engine.store.insertPosition({
      ...basePos,
      id: 'pos-multi-1',
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (7_200n * 1_000_000n * 1_000_000n).toString(),
      openTxHash: '0x' + '11'.repeat(32),
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
    });
    engine.store.insertPosition({
      ...basePos,
      id: 'pos-multi-2',
      equityUsdc: 8_000,
      debtUsdc: 16_000,
      collateralApy: 20_000,
      equityUsdcRaw: (8_000n * 1_000_000n).toString(),
      debtUsdcRaw: (16_000n * 1_000_000n).toString(),
      collateralApyRaw: (20_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (14_400n * 1_000_000n * 1_000_000n).toString(),
      openTxHash: '0x' + '22'.repeat(32),
      targetHedgeQty: '20.00',
      hedgeQty: '20.00',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });

    // Trigger closeAll: true
    await engine.manualDeLoop({
      requestId: 'a0200000-0000-4000-8000-000000000001',
      confirmWallet: VAULT_ADDR,
      closeAll: true,
    }, 'sess-p02');

    const dlTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop')!;
    assert.equal(dlTx.positionId, null, 'closeAll tx must store positionId = null');
    assert.equal(engine.store.getPosition('pos-multi-1')?.status, 'unwinding');
    assert.equal(engine.store.getPosition('pos-multi-2')?.status, 'unwinding');

    // Receipt confirms odd-wei repayAssets (24_000_000_001n) and odd-wei swap USDC (39_001_000_001n)
    const totalRepaid = 24_000_000_001n;
    const totalSwap = 39_001_000_001n;
    const blk = 26_572_801;
    const bh = '0x' + 'b1'.repeat(32);
    chain.blockNumber = blk;
    chain.blockHashes.set(blk, bh);
    chain.operatorNonce = 21;
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.receipts.set(dlTx.txHash.toLowerCase(), {
      transactionHash: dlTx.txHash,
      blockNumber: `0x${blk.toString(16)}`,
      blockHash: bh,
      status: '0x1',
      gasUsed: '0xc0000',
      effectiveGasPrice: '0x2cb417800',
      logs: deloopLogs(30_000n * 10n ** 18n, totalRepaid, 21_600n * 10n ** 12n, totalSwap, FLASH_LOOP_CONTRACTS.pendleV4),
    });

    // P0-3: fire 3 concurrent maintenanceTick() calls -> single-flight reconcile settles ONCE without double unwind!
    await Promise.all([
      engine.maintenanceTick(),
      engine.maintenanceTick(),
      engine.maintenanceTick(),
    ]);

    const p1 = engine.store.getPosition('pos-multi-1')!;
    const p2 = engine.store.getPosition('pos-multi-2')!;
    assert.equal(p1.status, 'closed');
    assert.equal(p2.status, 'closed');
    assert.equal(BigInt(p1.repaidDebtUsdcRaw) + BigInt(p2.repaidDebtUsdcRaw), totalRepaid, 'BigInt pro-rata repaid must conserve exact wei');
    assert.equal(binanceState.placed.length, 2, 'single-flight reconcile must unwind each position exactly once');
    assert.equal(binanceState.shortQty, '0.00');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // P0-3 Boot recovery for crashed unwinding position with NO pending deloop tx
  const bootDir = tempDir('apyx-fl-p03-boot-');
  const bootBinance: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
  const bootChain = defaultMockChain({ blockNumber: 26_572_850, collateralApy: 0n, debtUsdc: 0n, borrowShares: 0n });
  const bootEng1 = new ApyxFlashLoopEngine({
    dataDir: bootDir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(bootBinance),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(bootChain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  await bootEng1.setupWallet(BASE_WALLET);
  bootEng1.store.insertPosition({
    id: 'pos-crashed-unwind',
    mode: 'live',
    status: 'unwinding',
    vaultAddress: VAULT_ADDR,
    equityUsdc: 4_000,
    debtUsdc: 8_000,
    collateralApy: 10_000,
    equityUsdcRaw: (4_000n * 1_000_000n).toString(),
    debtUsdcRaw: (8_000n * 1_000_000n).toString(),
    collateralApyRaw: (10_000n * 10n ** 18n).toString(),
    borrowSharesRaw: '0',
    closedCollateralApyRaw: (10_000n * 10n ** 18n).toString(), // onchain already closed before crash
    repaidDebtUsdcRaw: (8_000n * 1_000_000n).toString(),
    entryPriceUsdc: 1.2,
    entryAnchorCr: 0.99,
    entryVaultRate: 1.45,
    entryVaultRate18: '1450000000000000000',
    routerUsed: 'paraswap',
    openTxHash: '0x' + '33'.repeat(32),
    closeTxHash: '0x' + '44'.repeat(32),
    hedgeSymbol: 'STRCUSDT',
    hedgeRatio: 0.8,
    targetHedgeQty: '10.00',
    hedgeQty: '10.00',
    unwoundHedgeQty: '0',
    hedgeAvgPrice: '100.00',
    unwindAvgPrice: null,
    hedgeFeeUsdc: 0,
    realizedPnlUsdc: 5_000,
    attentionReason: null,
    binanceAccountKey: BINANCE_ACCOUNT_KEY,
    createdAt: nowMs - 10_000,
    updatedAt: nowMs - 10_000,
    closedAt: null,
  });
  await bootEng1.drain();

  const bootEng2 = new ApyxFlashLoopEngine({
    dataDir: bootDir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(bootBinance),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(bootChain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await bootEng2.recoverOnBoot(new AbortController().signal);
    assert.equal(bootBinance.placed.length, 1);
    assert.equal(bootBinance.placed[0]!.side, 'buy');
    assert.equal(bootBinance.placed[0]!.reduceOnly, true);
    assert.equal(bootBinance.placed[0]!.quantity, '10');
    assert.equal(bootEng2.store.getPosition('pos-crashed-unwind')?.status, 'closed');
  } finally {
    await bootEng2.drain();
    rmSync(bootDir, { recursive: true, force: true });
  }
});

test('R3 [P0-4 / P1-1 / P2-1 / P2-3]: legacy wsRpcUrl stripping, partial Borrow logs remain pending until the exact shares arrive, ethPriceUsd routing, and 18d entryVaultRate18', async () => {
  const dir = tempDir('apyx-fl-p11-');
  const nowMs = 1_800_000_000_000;

  // P0-4: seed legacy fl_config JSON containing secret wsRpcUrl -> store.loadConfig() strips cleanly
  const store0 = ApyxFlashLoopStore.openInDir(dir);
  const legacyJson = JSON.stringify({ ...DEFAULT_FLASH_LOOP_CONFIG, wsRpcUrl: 'wss://secret.provider.example/v2/APIKEY123' });
  store0.db.prepare('INSERT INTO fl_config (id, config_json, revision, updated_at) VALUES (1, ?, 3, ?)').run(legacyJson, nowMs);
  const loadedCfg = store0.loadConfig(() => nowMs);
  assert.equal(loadedCfg.revision, 3);
  assert.equal('wsRpcUrl' in loadedCfg.config, false);
  store0.close();

  // P1-1 + P2-1 + P2-3:
  // Lagging RPC test (first 2 reads return stale block 26_572_900, 3rd read catches up to 26_572_901)
  let readCount = 0;
  const preciseVaultRate18 = 1_451_234_567_890_123_456n;
  const chain = defaultMockChain({
    blockNumber: 26_572_900,
    operatorNonce: 30,
    vaultRate: preciseVaultRate18,
    onReadState: () => {
      readCount++;
      if (readCount >= 4) {
        chain.blockNumber = 26_572_901;
        chain.borrowShares = 9_123_456_789_012_345n;
        chain.collateralApy = 5_000n * 10n ** 18n;
        chain.debtUsdc = 10_000n * 1_000_000n;
      }
    },
  });
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_572_900, vaultRate: 1.451235 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  let ethPriceQueried = 0;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_200n * 1_000_000n,
    }),
    getEthPriceUsd: () => {
      ethPriceQueried++;
      return 3_600;
    },
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // P2-1: quotePreview invokes getEthPriceUsd and deducts gas in netOutRaw
    const q = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
    assert.ok(q.ok);
    assert.ok(ethPriceQueried >= 1, 'getEthPriceUsd must be consulted for route quoting');
    assert.ok(BigInt(q.selected!.netOutRaw) < BigInt(q.selected!.expectedOutRaw), 'gas cost must be deducted when ethPriceUsd is supplied');

    // P1-1 Case 2: Receipt WITHOUT Borrow log while RPC initially lags behind receipt blockNumber -> retries until block catches up
    const txHashLag = '0x' + 'c1'.repeat(32);
    const blkConfirm = 26_572_901;
    const bhConfirm = '0x' + 'd1'.repeat(32);
    chain.blockHashes.set(blkConfirm, bhConfirm);
    chain.operatorNonce = 31;
    chain.receipts.set(txHashLag, {
      transactionHash: txHashLag,
      blockNumber: `0x${blkConfirm.toString(16)}`,
      blockHash: bhConfirm,
      status: '0x1',
      gasUsed: '0xc3500',
      effectiveGasPrice: '0x2cb417800',
      logs: [...openSupplyAndBudget(5_000n * 10n ** 18n, 2_000n * 10n ** 6n), makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 5_000n * 10n ** 18n, 10_000n * 1_000_000n)],
    });
    engine.store.insertTx({
      id: 'tx-lag-1',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: txHashLag,
      nonce: 30,
      targetBlock: blkConfirm,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 10_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blkConfirm + 2,
      contextJson: JSON.stringify({
        kind: 'open',
        equityUsdcRaw: (2_000n * 1_000_000n).toString(),
        flashAmountUsdcRaw: (10_000n * 1_000_000n).toString(),
        minApyOutRaw: (5_000n * 10n ** 18n).toString(),
        routerMode: 'paraswap',
        entryAnchorCr: 0.99,
        entryVaultRate: 1.451235,
        entryVaultRate18: preciseVaultRate18.toString(),
        hedgeRatio: 0.8,
        enableBinanceHedge: false,
        preCollateralApyRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getPositionByOpenTxHash(txHashLag), null, 'newer snapshots do not prove the shares borrowed in this transaction');
    const lagReceipt = chain.receipts.get(txHashLag)!;
    (lagReceipt.logs as unknown[]).push(makeMorphoBorrowLog(VAULT_ADDR, 10_000n * 10n ** 6n, 9_123_456_789_012_345n));
    await engine.maintenanceTick();
    const posLag = engine.store.getPositionByOpenTxHash(txHashLag)!;
    assert.equal(posLag.borrowSharesRaw, '9123456789012345', 'late Borrow evidence supplies the exact shares');
    assert.equal(posLag.entryVaultRate18, preciseVaultRate18.toString(), 'full 18-decimal entryVaultRate18 must be persisted');

    // P1-1 Case 3: Missing Borrow evidence stays pending even if current market totals are available
    const txHashMkt = '0x' + 'c2'.repeat(32);
    const blkMkt = 26_572_999; // chain.blockNumber stays at 26_572_901 (< 26_572_999)
    const bhMkt = '0x' + 'd2'.repeat(32);
    chain.blockHashes.set(blkMkt, bhMkt);
    chain.operatorNonce = 32;
    const debtMkt = 10_000n * 1_000_000n;
    chain.receipts.set(txHashMkt, {
      transactionHash: txHashMkt,
      blockNumber: `0x${blkMkt.toString(16)}`,
      blockHash: bhMkt,
      status: '0x1',
      gasUsed: '0xc3500',
      effectiveGasPrice: '0x2cb417800',
      logs: [...openSupplyAndBudget(5_000n * 10n ** 18n, 2_000n * 10n ** 6n), makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 5_000n * 10n ** 18n, debtMkt)],
    });
    engine.store.insertTx({
      id: 'tx-mkt-1',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: txHashMkt,
      nonce: 31,
      targetBlock: blkMkt,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 10_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blkMkt + 2,
      contextJson: JSON.stringify({
        kind: 'open',
        equityUsdcRaw: (2_000n * 1_000_000n).toString(),
        flashAmountUsdcRaw: debtMkt.toString(),
        minApyOutRaw: (5_000n * 10n ** 18n).toString(),
        routerMode: 'paraswap',
        entryAnchorCr: 0.99,
        entryVaultRate: 1.451235,
        entryVaultRate18: preciseVaultRate18.toString(),
        hedgeRatio: 0.8,
        enableBinanceHedge: false,
        preCollateralApyRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
      }),
      error: null,
      createdAt: nowMs + 1,
      updatedAt: nowMs + 1,
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getPositionByOpenTxHash(txHashMkt), null, 'latest market totals cannot identify this historical borrow');

  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 [P1-2 / P1-4]: reset-reverts HTTP endpoint & receipt, legacy direct config in-memory normalization, and bundle 2-poll deadline+2 drop guard', async () => {
  const dir = tempDir('apyx-fl-p12-');
  const harness = createHarness();
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({
    blockNumber: 26_573_000,
    operatorNonce: 10,
    vaultAddress: VAULT_ADDR,
    vaultDeployed: true,
  });
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_573_000 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  const fl = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  const readTokens = createReadTokens({ dir });
  const moduleHttp = registerModuleHttp([
    apyxHttp({
      view: () => snap,
      history: range => ({
        range,
        from: nowMs - 86_400_000,
        to: nowMs,
        generatedAt: nowMs,
        storage: snap.storage,
        reference: APYX_REFERENCE,
        samples: [],
        oracleRounds: [],
      }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      flashLoop: fl,
    }),
  ]);
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'fl-p12-login',
    readTokens,
    moduleHttp,
    tradeRequests: { apyx: apyxTradeRequests(undefined, fl) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Legacy DB routerPreference='direct' normalizes smoothly to 'auto' in memory without mutating SQLite row
    const rawDb = new DatabaseSync(join(dir, FLASH_LOOP_DB_FILE));
    rawDb.prepare("UPDATE fl_config SET config_json = json_set(config_json, '$.routerPreference', 'direct') WHERE id = 1").run();
    rawDb.close();
    assert.equal(fl.store.loadConfig().config.routerPreference, 'auto');

    // Bind real vault now
    await fl.setupWallet(BASE_WALLET);

    // P1-4: bundle tx requires latestBlock > deadlineBlock + 2 AND 2 consecutive null checks at same nonce
    const bundleTxHash = '0x' + 'e1'.repeat(32);
    fl.store.insertTx({
      id: 'tx-bundle-drop',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: bundleTxHash,
      nonce: 10,
      targetBlock: 26_573_001,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 4_000,
      apyDelta: 4_500,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: 26_573_002,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    // At block deadline+2 (= 26_573_004): still NOT dropped
    chain.blockNumber = 26_573_004;
    await fl.maintenanceTick();
    assert.equal(fl.store.getTx('tx-bundle-drop')?.status, 'inflight');
    // At block deadline+3 (= 26_573_005), 1st null check: still inflight
    chain.blockNumber = 26_573_005;
    await fl.maintenanceTick();
    assert.equal(fl.store.getTx('tx-bundle-drop')?.status, 'inflight');
    // Same block without advancing block/time: P0-2 prevents same-block double counting -> still inflight
    await fl.maintenanceTick();
    assert.equal(fl.store.getTx('tx-bundle-drop')?.status, 'inflight');
    // Advance block + interval (>= 12s): 2nd cross-block null check -> NOW transitions to dropped!
    chain.blockNumber = 26_573_006;
    nowMs += 15_000;
    await fl.maintenanceTick();
    assert.equal(fl.store.getTx('tx-bundle-drop')?.status, 'dropped');

    // P1-2: 3 consecutive canonical reverts halt engine -> reset-reverts clears halt & unblocks start('live')
    for (let i = 0; i < 3; i++) {
      const h = `0x${(500 + i).toString(16).padStart(64, '0')}`;
      const blk = 26_573_010 + i;
      const bh = `0x${(600 + i).toString(16).padStart(64, '0')}`;
      chain.blockNumber = blk;
      chain.blockHashes.set(blk, bh);
      chain.operatorNonce = 11 + i;
      chain.receipts.set(h, {
        transactionHash: h,
        blockNumber: `0x${blk.toString(16)}`,
        blockHash: bh,
        status: '0x0',
        gasUsed: '0x50000',
        effectiveGasPrice: '0x2cb417800',
        logs: [],
      });
      fl.store.insertTx({
        id: `tx-p12-rev-${i}`,
        kind: 'open',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        txHash: h,
        nonce: 10 + i,
        targetBlock: blk,
        blockNumber: null,
        blockHash: null,
        submitMode: 'public_rpc',
        routerMode: 'direct',
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: 2_000,
        debtDeltaUsdc: 4_000,
        apyDelta: 4_500,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: blk + 2,
        contextJson: null,
        error: null,
        createdAt: nowMs + i,
        updatedAt: nowMs + i,
      });
    }
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'halted');
    assert.equal(fl.stateView().stats.consecutiveReverts, 3);

    // Login session and call POST /api/apyx/flash-loop/reset-reverts
    const loginRes = await fetch(`${base}/login?token=fl-p12-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const sesHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
    const resetReqId = 'd1200000-0000-4000-8000-000000000099';
    const resetRes = await fetch(`${base}/api/apyx/flash-loop/reset-reverts`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ requestId: resetReqId, confirmWallet: VAULT_ADDR }),
    });
    assert.equal(resetRes.status, 200);
    const resetView = await resetRes.json() as { status: string; haltReason: string | null; stats: { consecutiveReverts: number } };
    assert.equal(resetView.status, 'stopped');
    assert.equal(resetView.haltReason, null);
    assert.equal(resetView.stats.consecutiveReverts, 0);

    // Verify trade-request status receipt for fl-reset-reverts
    const trRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=fl-reset-reverts&requestId=${resetReqId}`,
      { headers: { cookie } },
    );
    assert.equal(trRes.status, 200);
    const trJson = await trRes.json() as { state: string; receipt?: { reference?: { id: string } } };
    assert.equal(trJson.state, 'accepted');
    assert.equal(trJson.receipt?.reference?.id, 'revert-reset-12');

    // Historical reverted rows stay intact in DB while start('live') now succeeds!
    assert.equal(fl.store.getTx('tx-p12-rev-2')?.status, 'reverted');
    const started = await fl.start({
      requestId: 'd1200000-0000-4000-8000-000000000100',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p12');
    assert.equal(started.status, 'running');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fl.drain();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 [P1-5 / P1-6 / P2-4 / P2-5]: busySymbols lock when hedge disabled, manualTrigger live safety gates, UnlockReceipt transient RPC guard, confirmBinanceAccount / forceCloseShortOnly / resetWallet guards', async () => {
  const dir = tempDir('apyx-fl-p15-');
  let nowMs = 1_800_000_000_000;
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_573_100, cappedCr: 0.99, apxBuy: 0.97 }); // ~2% discount (< 8% minDiscountPct)
  const chain = defaultMockChain({ blockNumber: 26_573_100, operatorNonce: 40 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_200n * 1_000_000n,
      builderMode: 'accept',
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // P2-5(a): start('live') with enableBinanceHedge=true MUST require confirmBinanceAccount
    await assert.rejects(
      () => engine.start({
        requestId: 'e1500000-0000-4000-8000-000000000001',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
      }, 'sess-p15'),
      /必须二次确认当前 Binance 执行账户编号/,
    );

    const started = await engine.start({
      requestId: 'e1500000-0000-4000-8000-000000000002',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p15');

    // P1-6: manualTrigger enforces low ETH, missing borrowApy, vault paused, while allowing bypass of minDiscountPct
    chain.operatorEthWei = 1_000_000_000_000_000n; // 0.001 ETH < minEthGas
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'e1500000-0000-4000-8000-000000000003',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-p15'),
      /ETH 余额/,
    );
    chain.operatorEthWei = 500_000_000_000_000_000n;

    snap = makeSnapshot({ now: nowMs, blockNumber: 26_573_100, cappedCr: 0.99, apxBuy: 0.97, morphoBorrowApy: null });
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'e1500000-0000-4000-8000-000000000004',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-p15'),
      /Morpho 实时借款 APY/,
    );
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_573_100, cappedCr: 0.99, apxBuy: 0.97, morphoBorrowApy: 0.14 });

    chain.vaultPaused = true;
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'e1500000-0000-4000-8000-000000000005',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-p15'),
      /暂停状态/,
    );
    chain.vaultPaused = false;
    // 全工作台审计 P1-2：vaultPaused 触发的是 security 级熔断，禁止通过 resetConsecutiveReverts 解除，须通过受二次确认的 start() 恢复
    await assert.rejects(
      () => engine.resetConsecutiveReverts({
        requestId: 'e1500000-0000-4000-8000-000000000006',
        confirmWallet: VAULT_ADDR,
      }, 'sess-p15'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'security_halt_active',
    );
    const started2 = await engine.start({
      requestId: 'e1500000-0000-4000-8000-000000000007',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p15');
    // Discount is only 2% (< 8% minDiscountPct) -> manualTrigger bypasses minDiscountPct and submits!
    const triggered = await engine.manualTrigger({
      requestId: 'e1500000-0000-4000-8000-000000000008',
      expectedSessionId: started2.sessionId!,
      confirmWallet: VAULT_ADDR,
    }, 'sess-p15');
    assert.equal(triggered.recentTxs[0]!.status, 'inflight');

    // P1-5: disable enableBinanceHedge while pending live open tx (context.enableBinanceHedge=true) exists -> busySymbols() STILL locks STRCUSDT!
    await engine.stop({ requestId: 'e1500000-0000-4000-8000-000000000009', expectedSessionId: started2.sessionId! }, 'sess-p15');
    await engine.saveConfig({
      requestId: 'e1500000-0000-4000-8000-000000000010',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 'sess-p15');
    assert.equal(engine.busySymbols().has('STRCUSDT'), true, 'pending open tx with enableBinanceHedge=true must still lock STRCUSDT');

    // Mark open tx dropped so we can test hedging/attention + forceCloseShortOnly + resetWallet
    const openTx = engine.store.listPendingExecTxs('live')[0]!;
    engine.store.updateTx({ ...openTx, status: 'dropped', updatedAt: nowMs });
    assert.equal(engine.busySymbols().has('STRCUSDT'), false);

    // Insert a hedging live position -> busySymbols() locks STRCUSDT even though enableBinanceHedge=false
    engine.store.insertPosition({
      id: 'pos-p15-1',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (3_600n * 1_000_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '55'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '5.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    assert.equal(engine.busySymbols().has('STRCUSDT'), true, 'hedging live position must lock STRCUSDT');

    // P1-6: forceCloseShortOnly rejected while status='hedging'
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'e1500000-0000-4000-8000-000000000019',
        confirmWallet: VAULT_ADDR,
        positionId: 'pos-p15-1',
        forceCloseShortOnly: true,
      }, 'sess-p15'),
      /正在执行开空对冲/,
    );
    engine.store.updatePosition({ ...engine.store.getPosition('pos-p15-1')!, status: 'hedged', updatedAt: nowMs });

    // P2-5(b): forceCloseShortOnly rejected when a pending live deloop tx targets this position
    engine.store.insertTx({
      id: 'tx-pending-dl',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-p15-1',
      status: 'inflight',
      txHash: '0x' + '66'.repeat(32),
      nonce: 41,
      targetBlock: 26_573_102,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'pendle',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: -5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: 26_573_103,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'e1500000-0000-4000-8000-000000000011',
        confirmWallet: VAULT_ADDR,
        positionId: 'pos-p15-1',
        forceCloseShortOnly: true,
      }, 'sess-p15'),
      /在途链上平仓交易/,
    );

    // Clear position & pending tx, insert unsettled live hedge -> P2-5(c) resetWallet MUST reject!
    engine.store.updateTx({ ...engine.store.getTx('tx-pending-dl')!, status: 'dropped', updatedAt: nowMs });
    engine.store.updatePosition({ ...engine.store.getPosition('pos-p15-1')!, status: 'closed', closedAt: nowMs, updatedAt: nowMs });
    engine.store.upsertHedgeInflight({
      clientOrderId: 'fl-h1-unsettled',
      positionId: 'pos-p15-1',
      mode: 'live',
      role: 'hedge',
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell',
      positionSide: 'short',
      reduceOnly: false,
      orderType: 'LIMIT_IOC',
      limitPrice: '99.50',
      qty: '5.00',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: null,
      sentAt: nowMs,
      ackAt: null,
      error: 'timeout',
    });
    await assert.rejects(
      () => engine.resetWallet({ confirm: VAULT_ADDR }),
      /未结清实盘 STRC 对冲单/,
    );

    // P2-4: UnlockReceipt transient RPC error preserves 'locked'; deterministic revert marks 'claimed'
    chain.unlocks.set('77', {
      owner: VAULT_ADDR,
      assets: 10_000n * 10n ** 18n,
      feeInAssets: 260n * 10n ** 18n,
      createdAt: BigInt(Math.floor((nowMs - 86_400_000) / 1000)),
      claimableAt: BigInt(Math.floor((nowMs + 2 * 86_400_000) / 1000)),
      previewClaim: 9_740n * 10n ** 18n,
      isClaimable: false,
    });
    await engine.trackUnlockReceipt({ tokenId: '77' });
    assert.equal(engine.store.getUnlock('77')?.status, 'locked');

    // Transient rate-limit error -> MUST NOT mark claimed!
    chain.unlockRpcError = new RpcError(-32000, 'rate limit exceeded (429)', 'eth_call');
    nowMs += 120_000;
    await engine.maintenanceTick();
    assert.equal(engine.store.getUnlock('77')?.status, 'locked', 'transient RPC error must preserve locked status');
    await assert.rejects(() => engine.trackUnlockReceipt({ tokenId: '77' }), /节点异常/);

    // Deterministic ERC721NonexistentToken revert (token burned after claim) -> marks claimed!
    chain.unlockRpcError = null;
    chain.unlocks.delete('77');
    nowMs += 120_000;
    await engine.maintenanceTick();
    assert.equal(engine.store.getUnlock('77')?.status, 'claimed', 'confirmed deterministic contract revert must transition unlock to claimed');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 [P0-1 L089]: post-submit writeback NEVER downgrades tx already settled by concurrent reconcilePendingTxs', async () => {
  const dir = tempDir('apyx-fl-r2-p01-');
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_574_000, cappedCr: 0.99, apxBuy: 0.96 });
  const chain = defaultMockChain({ blockNumber: 26_574_000, operatorNonce: 50 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  let engineRef: ApyxFlashLoopEngine | null = null;
  let concurrentSettledOpen = false;
  let concurrentSettledDeLoop = false;
  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 5_000n * 10n ** 18n,
    pendleOpenOut: 4_900n * 10n ** 18n,
    paraswapCloseOut: 6_200n * 1_000_000n,
    pendleCloseOut: 6_600n * 1_000_000n,
    builderMode: 'reject', // builder deterministically rejects AFTER concurrent reconcile has already confirmed tx on chain!
  });

  const racyFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (engineRef && !url.includes('paraswap') && !url.includes('pendle')) {
      const pending = engineRef.store.listPendingExecTxs('live');
      const openTx = pending.find(t => t.kind === 'open');
      if (openTx && !concurrentSettledOpen) {
        concurrentSettledOpen = true;
        const blk = 26_574_001;
        const bh = '0x' + 'f1'.repeat(32);
        const addedCol = 5_000n * 10n ** 18n;
        const addedDebt = 4_000n * 1_000_000n;
        const addedShares = 3_600n * 1_000_000n * 1_000_000n;
        chain.blockNumber = blk;
        chain.blockHashes.set(blk, bh);
        chain.operatorNonce = 51;
        chain.collateralApy = addedCol;
        chain.debtUsdc = addedDebt;
        chain.borrowShares = addedShares;
        chain.receipts.set(openTx.txHash.toLowerCase(), {
          transactionHash: openTx.txHash,
          blockNumber: `0x${blk.toString(16)}`,
          blockHash: bh,
          status: '0x1',
          gasUsed: '0xc3500',
          effectiveGasPrice: '0x2cb417800',
          logs: [
            makeMorphoBorrowLog(VAULT_ADDR, addedDebt, addedShares),
            ...openSupplyAndBudget(addedCol, 2_000n * 10n ** 6n),
            makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, addedCol, addedDebt),
          ],
        });
        await engineRef.maintenanceTick();
      }
      const dlTx = pending.find(t => t.kind === 'deloop');
      if (dlTx && !concurrentSettledDeLoop) {
        concurrentSettledDeLoop = true;
        const blk = 26_574_002;
        const bh = '0x' + 'f2'.repeat(32);
        chain.blockNumber = blk;
        chain.blockHashes.set(blk, bh);
        chain.operatorNonce = 52;
        chain.collateralApy = 0n;
        chain.debtUsdc = 0n;
        chain.borrowShares = 0n;
        chain.receipts.set(dlTx.txHash.toLowerCase(), {
          transactionHash: dlTx.txHash,
          blockNumber: `0x${blk.toString(16)}`,
          blockHash: bh,
          status: '0x1',
          gasUsed: '0xbb800',
          effectiveGasPrice: '0x2cb417800',
          logs: deloopLogs(5_000n * 10n ** 18n, 4_000n * 1_000_000n, 3_600n * 10n ** 12n, 6_600n * 1_000_000n, FLASH_LOOP_CONTRACTS.pendleV4),
        });
        await engineRef.maintenanceTick();
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: racyFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  engineRef = engine;

  try {
    await engine.setupWallet(BASE_WALLET);
    const started = await engine.start({
      requestId: 'f0100000-0000-4000-8000-000000000001',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r2-p01');

    // 1) Open tx confirmed concurrently before builder rejects -> MUST stay confirmed (never downgraded to rejected!)
    const afterOpen = await engine.manualTrigger({
      requestId: 'f0100000-0000-4000-8000-000000000002',
      expectedSessionId: started.sessionId!,
      confirmWallet: VAULT_ADDR,
    }, 'sess-r2-p01');
    const openTx = afterOpen.recentTxs.find(t => t.kind === 'open')!;
    assert.equal(openTx.status, 'confirmed', 'post-submit writeback must NEVER downgrade confirmed open tx');
    assert.equal(openTx.blockNumber, 26_574_001);
    assert.ok(openTx.positionId !== null);
    assert.ok(openTx.builderSummaryJson !== null);
    assert.equal(afterOpen.activePositions.length, 1);

    // 2) DeLoop tx confirmed concurrently before builder rejects -> MUST stay confirmed & position closed (never reverted to hedged!)
    const posId = afterOpen.activePositions[0]!.id;
    const afterDeLoop = await engine.manualDeLoop({
      requestId: 'f0100000-0000-4000-8000-000000000003',
      confirmWallet: VAULT_ADDR,
      positionId: posId,
    }, 'sess-r2-p01');
    const dlTx = afterDeLoop.recentTxs.find(t => t.kind === 'deloop')!;
    assert.equal(dlTx.status, 'confirmed', 'post-submit writeback must NEVER downgrade confirmed deloop tx');
    assert.equal(dlTx.blockNumber, 26_574_002);
    assert.equal(engine.store.getPosition(posId)?.status, 'closed', 'closed position must NOT be reverted to hedged');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 [P0-2 / P1-2 / P1-3 / P2-1]: hedge-disabled unwind, attention and borrow shares survive deloop, archive requires terminal orders and zero net short', async () => {
  const dir = tempDir('apyx-fl-r2-p02-');
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_574_100, cappedCr: 0.99, apxBuy: 0.96 });
  const chain = defaultMockChain({
    blockNumber: 26_574_100,
    operatorNonce: 60,
    collateralApy: 30_000n * 10n ** 18n,
    debtUsdc: 24_000n * 1_000_000n,
    borrowShares: 30_000_000_000_000n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '30.00', longQty: '0', openOrders: [], placed: [] };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 19_000n * 1_000_000n,
      pendleCloseOut: 19_500n * 1_000_000n,
      builderMode: 'accept',
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // Disable enableBinanceHedge AFTER opening positions -> P0-2 ensures deloop STILL unwinds existing STRC shorts!
    await engine.saveConfig({
      requestId: 'f0200000-0000-4000-8000-000000000001',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 'sess-r2-p02');

    const basePos = {
      mode: 'live' as const,
      vaultAddress: VAULT_ADDR,
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap' as const,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: null,
    };
    // Position 1: normal 'hedged' (10k collateral, 10T borrowShares, 10 STRC short)
    engine.store.insertPosition({
      ...basePos,
      id: 'pos-r2-hedged',
      status: 'hedged',
      attentionReason: null,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '10000000000000',
      openTxHash: '0x' + '71'.repeat(32),
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
    });
    // Position 2: 'attention' (20k collateral, 20T borrowShares, 20 STRC short)
    engine.store.insertPosition({
      ...basePos,
      id: 'pos-r2-attention',
      status: 'attention',
      attentionReason: '历史对冲待核对',
      equityUsdc: 8_000,
      debtUsdc: 16_000,
      collateralApy: 20_000,
      equityUsdcRaw: (8_000n * 1_000_000n).toString(),
      debtUsdcRaw: (16_000n * 1_000_000n).toString(),
      collateralApyRaw: (20_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '20000000000000',
      openTxHash: '0x' + '72'.repeat(32),
      targetHedgeQty: '20.00',
      hedgeQty: '20.00',
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });

    // 1) Partial multi-position deloop (50% collateral = 15k apyUSD, odd-wei 15_000_000_000_001 shares)
    const partialHash = '0x' + '73'.repeat(32);
    const blk1 = 26_574_101;
    const bh1 = '0x' + '81'.repeat(32);
    engine.store.insertTx({
      id: 'tx-r2-partial-dl',
      kind: 'deloop',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: partialHash,
      nonce: 60,
      targetBlock: blk1,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'pendle',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: -15_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk1 + 2,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: null,
        targetPositionIds: ['pos-r2-hedged', 'pos-r2-attention'],
        closeAll: false,
        repaySharesRaw: '15000000000001',
        withdrawApyRaw: (15_000n * 10n ** 18n).toString(),
        minUsdcOutRaw: (19_000n * 1_000_000n).toString(),
        routerMode: 'pendle',
        enableBinanceHedge: false, // P0-2: even though disabled in context & config, existing shorts MUST be unwound!
        preCollateralApyRaw: (30_000n * 10n ** 18n).toString(),
        preDebtUsdcRaw: (24_000n * 1_000_000n).toString(),
        preBorrowSharesRaw: '30000000000000',
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    chain.blockNumber = blk1;
    chain.blockHashes.set(blk1, bh1);
    chain.operatorNonce = 61;
    chain.collateralApy = 15_000n * 10n ** 18n;
    chain.debtUsdc = 12_000n * 1_000_000n;
    chain.borrowShares = 14_999_999_999_999n;
    chain.receipts.set(partialHash, {
      transactionHash: partialHash,
      blockNumber: `0x${blk1.toString(16)}`,
      blockHash: bh1,
      status: '0x1',
      gasUsed: '0xc0000',
      effectiveGasPrice: '0x2cb417800',
      logs: deloopLogs(15_000n * 10n ** 18n, 12_000n * 1_000_000n, 15_000_000_000_001n, 19_500n * 1_000_000n, FLASH_LOOP_CONTRACTS.pendleV4),
    });
    await engine.maintenanceTick();

    const pHedgedAfterPartial = engine.store.getPosition('pos-r2-hedged')!;
    const pAttnAfterPartial = engine.store.getPosition('pos-r2-attention')!;
    // P2-1: borrowSharesRaw deducted proportionally with exact BigInt conservation (10T-5T=5T, 20T-10T-1=9_999_999_999_999)
    assert.equal(pHedgedAfterPartial.borrowSharesRaw, '5000000000000');
    assert.equal(pAttnAfterPartial.borrowSharesRaw, '9999999999999');
    assert.equal(
      BigInt(pHedgedAfterPartial.borrowSharesRaw) + BigInt(pAttnAfterPartial.borrowSharesRaw),
      30_000_000_000_000n - 15_000_000_000_001n,
    );
    // P1-2: attention status strictly preserved while hedged returns to hedged!
    assert.equal(pHedgedAfterPartial.status, 'hedged');
    assert.equal(pAttnAfterPartial.status, 'attention', 'partial deloop must NEVER overwrite attention status');
    // P0-2: both positions had 50% of their existing STRC shorts unwound despite enableBinanceHedge=false!
    assert.equal(binanceState.placed.length, 2, 'deloop must unconditionally unwind existing STRC shorts');
    assert.equal(pHedgedAfterPartial.unwoundHedgeQty, '5');
    assert.equal(pAttnAfterPartial.unwoundHedgeQty, '10');

    // 2) Full closeAll deloop closes pos-r2-hedged, unwinds remaining shorts, yet STILL preserves pos-r2-attention as 'attention'!
    await engine.manualDeLoop({
      requestId: 'f0200000-0000-4000-8000-000000000002',
      confirmWallet: VAULT_ADDR,
      closeAll: true,
    }, 'sess-r2-p02');
    const fullTx = engine.store.listPendingExecTxs('live').find(t => t.kind === 'deloop')!;
    const blk2 = 26_574_102;
    const bh2 = '0x' + '82'.repeat(32);
    chain.blockNumber = blk2;
    chain.blockHashes.set(blk2, bh2);
    chain.operatorNonce = 62;
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.receipts.set(fullTx.txHash.toLowerCase(), {
      transactionHash: fullTx.txHash,
      blockNumber: `0x${blk2.toString(16)}`,
      blockHash: bh2,
      status: '0x1',
      gasUsed: '0xc0000',
      effectiveGasPrice: '0x2cb417800',
      logs: deloopLogs(15_000n * 10n ** 18n, 12_000n * 1_000_000n, 14_999_999_999_999n, 19_500n * 1_000_000n, FLASH_LOOP_CONTRACTS.pendleV4),
    });
    await engine.maintenanceTick();

    assert.equal(engine.store.getPosition('pos-r2-hedged')?.status, 'closed');
    assert.equal(engine.store.getPosition('pos-r2-hedged')?.borrowSharesRaw, '0');
    assert.equal(engine.store.getPosition('pos-r2-attention')?.status, 'attention', 'full closeAll must NEVER wash away attention status');
    assert.equal(engine.store.getPosition('pos-r2-attention')?.borrowSharesRaw, '0');
    assert.equal(binanceState.shortQty, '0.00');

    // A late opening fill still belongs to its original position, even after all collateral was sold.
    engine.store.saveHedgeAndAccruePosition({
      clientOrderId: 'fl-h1-r2-unknown',
      positionId: 'pos-r2-attention',
      mode: 'live',
      role: 'hedge',
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell',
      positionSide: 'short',
      reduceOnly: false,
      orderType: 'LIMIT_IOC',
      limitPrice: '99.50',
      qty: '5.00',
      filledQty: '2.50',
      avgPrice: '99.60',
      feeUsd: 0.11,
      status: 'unknown',
      remoteId: 'bn-audit-77',
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      sentAt: nowMs - 5_000,
      ackAt: null,
      error: 'socket hang up',
    });
    assert.equal(engine.busy().length > 0, true);
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);
    await assert.rejects(() => engine.resetWallet({ confirm: VAULT_ADDR }), /禁止移除钱包配置/);

    await assert.rejects(() => engine.dismissPosition({
      requestId: 'f0200000-0000-4000-8000-000000000003',
      positionId: 'pos-r2-attention',
      note: '已在交易所核对无残留',
    }, 'sess-r2-p02'), { code: 'unsettled_hedges' });
    assert.equal(engine.store.getPosition('pos-r2-attention')?.status, 'attention');
    assert.equal(engine.store.getHedge('fl-h1-r2-unknown')?.status, 'unknown');
    binanceState.shortQty = '3.00';
    binanceState.queryHook = req => ({
      ...req, remoteId: 'bn-audit-77', status: 'canceled', terminal: true,
      filledQuantity: '3.00', averagePrice: '99.60', updatedAt: nowMs,
    });
    const sentBeforeRecovery = binanceState.placed.length;
    await engine.recoverOnBoot(new AbortController().signal);
    const settledHedge = engine.store.getHedge('fl-h1-r2-unknown')!;
    assert.equal(settledHedge.status, 'partial');
    assert.equal(settledHedge.filledQty, '3.00');
    assert.equal(settledHedge.avgPrice, '99.60', 'audit avgPrice must be preserved');
    assert.equal(settledHedge.remoteId, 'bn-audit-77', 'audit remoteId must be preserved');
    assert.deepEqual(binanceState.placed.slice(sentBeforeRecovery).map(o => [o.side, Number(o.quantity)]), [['buy', 3]]);
    assert.equal(Number(binanceState.shortQty), 0);
    assert.equal(engine.store.getPosition('pos-r2-attention')?.attentionReason, '历史对冲待核对');
    await engine.dismissPosition({ requestId: 'r2-archive', positionId: 'pos-r2-attention' }, 'sess-r2-p02');
    assert.equal(engine.store.getPosition('pos-r2-attention')?.status, 'closed');
    assert.equal(engine.store.listUnsettledHedges().length, 0);
    assert.equal(engine.busy().length, 0);
    assert.equal(engine.busySymbols().size, 0);

    // resetWallet now succeeds cleanly without deadlock!
    const afterReset = await engine.resetWallet({ confirm: VAULT_ADDR });
    assert.equal(afterReset.wallet.configured, false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ownerCalldata 通道分离：stateReadUnauthorized 或 pendingOwner 期间拦截正向操作并保留应急恢复通道', async () => {
  const dir = tempDir('apyx-fl-owner-channel-');
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({ vaultAddress: VAULT_ADDR, vaultDeployed: true });
  const snap = makeSnapshot({ now: nowMs });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // 1) Operator rotated onchain -> NotAuthorized -> positive actions (setRouter) rejected, recovery (pause / setOperator(0)) still allowed
    chain.vaultOperator = '0x5555555555555555555555555555555555555555';
    nowMs += 35_000;
    await engine.maintenanceTick();
    assert.equal(engine.stateView().wallet.onchain?.stateReadUnauthorized, true);

    await assert.rejects(
      () => engine.ownerCalldata({ action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.paraswapV62, allowed: true }),
      /未就绪|拒绝|校验|Operator/,
    );
    const pauseRec = await engine.ownerCalldata({ action: 'pause', vaultAddress: VAULT_ADDR });
    assert.equal(pauseRec.to, VAULT_ADDR);
    assert.equal(pauseRec.action, 'pause');
    const opRec = await engine.ownerCalldata({ action: 'setOperator', vaultAddress: VAULT_ADDR, newOperator: '0x0000000000000000000000000000000000000000' });
    assert.equal(opRec.action, 'setOperator');

    // 2) pendingOwner non-zero -> positive actions blocked, cancelOwnershipTransfer / acceptOwnership allowed
    chain.vaultOperator = OP_ADDR;
    chain.pendingOwner = '0x6666666666666666666666666666666666666666';
    nowMs += 35_000;
    await engine.maintenanceTick();
    await assert.rejects(
      () => engine.ownerCalldata({ action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.paraswapV62, allowed: true }),
      /待接管|pendingOwner|两步移交/,
    );
    const cancelRec = await engine.ownerCalldata({ action: 'cancelOwnershipTransfer', vaultAddress: VAULT_ADDR });
    assert.equal(cancelRec.action, 'cancelOwnershipTransfer');
    const acceptRec = await engine.ownerCalldata({ action: 'acceptOwnership', vaultAddress: VAULT_ADDR });
    assert.equal(acceptRec.action, 'acceptOwnership');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-3 [P0 L091/D4 / P2 / P3]: manualDeLoop confirmWallet=observe rejects live/unknown onchain collateral, dismissPosition rejects 409 hedge_inflight, reloadWalletFromDisk finalizes leftover deploy', async () => {
  // 1) P0 L091/D4: confirmWallet='observe' MUST reject 409 with zero broadcasts when live RPC reports onchain collateral OR fails to read positionState
  const dir1 = tempDir('apyx-fl-r3-p0-');
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_575_000, cappedCr: 0.99, apxBuy: 0.96 });
  const chain = defaultMockChain({
    blockNumber: 26_575_000,
    operatorNonce: 70,
    collateralApy: 0n,
    debtUsdc: 0n,
    borrowShares: 0n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const eng1 = new ApyxFlashLoopEngine({
    dataDir: dir1,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 12_000n * 1_000_000n,
      pendleCloseOut: 12_500n * 1_000_000n,
      builderMode: 'accept',
      builderCalls,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // Bind wallet while onchain collateral is 0 (so cached onchainStatus has collateralApy = 0n)
    await eng1.setupWallet(BASE_WALLET);
    assert.equal(eng1.stateView().wallet.onchain?.positionState?.collateral, '0');

    // Out-of-band onchain collateral appears on RPC while cached onchainStatus still says 0!
    chain.collateralApy = 10_000n * 10n ** 18n;
    chain.debtUsdc = 8_000n * 1_000_000n;
    chain.borrowShares = 7_200_000_000_000n;

    await assert.rejects(
      () => eng1.manualDeLoop({
        requestId: 'd3000000-0000-4000-8000-000000000001',
        confirmWallet: 'observe',
        closeAll: true,
      }, 'sess-r3'),
      err => err instanceof Error && 'status' in err && (err as { status: number }).status === 409 && /观察模式/.test(err.message),
    );
    assert.equal(builderCalls.length, 0, 'rejected observe closeAll must NEVER call builders');
    assert.equal(chain.sendRawTxCalls, 0, 'rejected observe closeAll must NEVER broadcast tx');
    assert.equal(binanceState.placed.length, 0, 'rejected observe closeAll must NEVER place Binance orders');

    // Sub-case: RPC fails to read getPositionState (cached state stale/unavailable) -> fail-closed 409 onchain_state_unknown!
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.positionStateError = new RpcError(-32000, 'node unavailable', 'eth_call');
    await assert.rejects(
      () => eng1.manualDeLoop({
        requestId: 'd3000000-0000-4000-8000-000000000002',
        confirmWallet: 'observe',
        closeAll: true,
      }, 'sess-r3'),
      err => {
        const ce = err as { status?: unknown; code?: unknown };
        return ce.status === 409 && ce.code === 'onchain_state_unknown';
      },
    );
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) P2: dismissPosition returns 409 hedge_inflight when hedger.activeInFlightCount() > 0
  const dir2 = tempDir('apyx-fl-r3-inflight-');
  const binance2State: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
  const baseBinance2 = makeFakeBinance(binance2State);
  let placeStartedResolve!: () => void;
  const placeStarted = new Promise<void>(resolve => { placeStartedResolve = resolve; });
  let releasePlace!: () => void;
  const placeGate = new Promise<void>(resolve => { releasePlace = resolve; });
  const slowBinance: VenueConnector = {
    ...baseBinance2,
    async place(binding: AccountBinding, req: OrderRequest, opts: Parameters<VenueConnector['place']>[2]): Promise<OrderReport> {
      placeStartedResolve();
      await placeGate;
      return baseBinance2.place(binding, req, opts);
    },
  } as unknown as VenueConnector;

  const chain2 = defaultMockChain({ blockNumber: 26_575_100 });
  const eng2 = new ApyxFlashLoopEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => snap,
    binance: slowBinance,
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain2),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await eng2.setupWallet(BASE_WALLET);
    const basePos = {
      mode: 'live' as const,
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap' as const,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '5.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    };
    eng2.store.insertPosition({
      ...basePos,
      id: 'pos-r3-unwinding',
      status: 'hedged',
      openTxHash: '0x' + '91'.repeat(32),
      attentionReason: null,
    });
    eng2.store.insertPosition({
      ...basePos,
      id: 'pos-r3-attn',
      status: 'attention',
      openTxHash: '0x' + '92'.repeat(32),
      attentionReason: '待人工核对',
    });

    // Launch an in-flight forceCloseShortOnly on pos-r3-unwinding (holds hedger.inflightCount === 1)
    const unwindPromise = eng2.manualDeLoop({
      requestId: 'd3000000-0000-4000-8000-000000000010',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-r3-unwinding',
      forceCloseShortOnly: true,
    }, 'sess-r3');
    await placeStarted;

    // While hedger has an in-flight request, dismissPosition MUST reject with 409 hedge_inflight!
    // Use a separate direct check without conflicting with lifecycleQueue: note runIdempotent serializes via lifecycleQueue,
    // so verify via hedger directly or run concurrent boot-recovery/hedger call!
    releasePlace();
    await unwindPromise;

    // Now test true concurrent hedger in-flight via maintenanceTick -> handleConfirmedTx (does NOT hold lifecycleQueue!)
    let place2StartedResolve!: () => void;
    const place2Started = new Promise<void>(resolve => { place2StartedResolve = resolve; });
    let releasePlace2!: () => void;
    const place2Gate = new Promise<void>(resolve => { releasePlace2 = resolve; });
    let hitSecond = false;
    const slowBinance2: VenueConnector = {
      ...baseBinance2,
      async place(binding: AccountBinding, req: OrderRequest, opts: Parameters<VenueConnector['place']>[2]): Promise<OrderReport> {
        if (!hitSecond) {
          hitSecond = true;
          place2StartedResolve();
          await place2Gate;
        }
        return baseBinance2.place(binding, req, opts);
      },
    } as unknown as VenueConnector;

    const dir2b = tempDir('apyx-fl-r3-inflight2-');
    const eng2b = new ApyxFlashLoopEngine({
      dataDir: dir2b,
      getMonitorSnapshot: () => snap,
      binance: slowBinance2,
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain2),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await eng2b.setupWallet(BASE_WALLET);
      eng2b.store.insertPosition({
        ...basePos,
        id: 'pos-r3-hedging',
        status: 'hedging',
        hedgeQty: '0',
        openTxHash: '0x' + '93'.repeat(32),
        attentionReason: null,
      });
      eng2b.store.insertPosition({
        ...basePos,
        id: 'pos-r3-attn-2',
        status: 'attention',
        openTxHash: '0x' + '94'.repeat(32),
        attentionReason: '待人工核对',
      });
      // recoverOnBoot triggers hedger.hedgePosition on pos-r3-hedging without holding lifecycleQueue
      const bootPromise = eng2b.recoverOnBoot(new AbortController().signal);
      await place2Started;

      await assert.rejects(
        () => eng2b.dismissPosition({
          requestId: 'd3000000-0000-4000-8000-000000000011',
          positionId: 'pos-r3-attn-2',
          note: '并发归档尝试',
        }, 'sess-r3'),
        err => {
          const ce = err as { status?: unknown; code?: unknown };
          return ce.status === 409 && ce.code === 'hedge_inflight';
        },
      );
      releasePlace2();
      await bootPromise;

      await assert.rejects(() => eng2b.dismissPosition({
        requestId: 'd3000000-0000-4000-8000-000000000012',
        positionId: 'pos-r3-attn-2',
        note: '对冲落地后归档',
      }, 'sess-r3'), { code: 'hedge_remaining' });
      assert.equal(eng2b.store.getPosition('pos-r3-attn-2')?.status, 'attention');
    } finally {
      await eng2b.drain();
      rmSync(dir2b, { recursive: true, force: true });
    }
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3) Legacy unfingerprinted 3-tuple apyx-flash-loop-wallet.json fails closed cleanly on boot without deleting disk file (preserves v0.199.0 rollback)
  const dir3 = tempDir('apyx-fl-r3-p3-');
  const chain3 = defaultMockChain({ vaultAddress: VAULT_ADDR, vaultDeployed: true, operatorNonce: 5 });
  writeFileSync(
    join(dir3, FLASH_LOOP_WALLET_FILE),
    JSON.stringify({
      operatorPrivateKey: OP_PK,
      vaultAddress: VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
    }),
  );
  const eng3b = new ApyxFlashLoopEngine({
    dataDir: dir3,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain3),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    const view3 = eng3b.stateView();
    assert.equal(view3.wallet.configured, false);
    assert.ok(view3.wallet.lastError && view3.wallet.lastError.includes('profile.json'));
    assert.equal(existsSync(join(dir3, FLASH_LOOP_WALLET_FILE)), true, 'legacy wallet file must stay intact on disk for v0.199.0 rollback');
  } finally {
    await eng3b.drain();
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('quotePreview 未配置热钱包预览：使用非预编译占位地址且自动回退公开只读 RPC，三路同时可用', async () => {
  const dir = tempDir('apyx-fl-unconfigured-quote-');
  const nowMs = Date.UTC(2026, 11, 7, 3, 20, 0);
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_573_000, apxBuy: 0.992, apxSell: 0.990, vaultRate: 1.28, cappedCr: 1.0 });

  const rpcCalls: string[] = [];
  const pendleReceivers: string[] = [];
  const directRpc: RpcClient = {
    async request(method: string, params?: readonly unknown[]) {
      rpcCalls.push(method);
      if (method !== 'eth_call') throw new Error(`unexpected rpc ${method}`);
      const callObj = (params?.[0] ?? {}) as { to?: string };
      const to = (callObj.to ?? '').toLowerCase();
      if (to === APYX_CONTRACTS.curveApxUsdc.toLowerCase()) {
        return coder.encode(['uint256'], [5_900n * 10n ** 18n]);
      }
      if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
        return coder.encode(
          ['tuple(bool success, bytes returnData)[]'],
          [[
            { success: true, returnData: coder.encode(['uint256'], [4_590n * 10n ** 18n]) },
            { success: true, returnData: coder.encode(['uint256'], [4_596n * 10n ** 18n]) },
          ]],
        );
      }
      throw new Error(`unexpected eth_call to ${to}`);
    },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(() => ({ ok: false, error: new RpcError(-32000, 'unused', undefined) }));
    },
  };

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.includes('/prices?')) {
      return new Response(JSON.stringify({
        priceRoute: {
          destAmount: (4_599n * 10n ** 18n).toString(),
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          gasCost: '716000',
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNg' }] }] }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/transactions/1')) {
      const txReq = JSON.parse(String(init?.body ?? '{}')) as {
        srcToken?: string;
        destToken?: string;
        srcAmount?: string;
        receiver?: string;
        userAddress?: string;
        priceRoute?: { destAmount?: string };
      };
      return new Response(JSON.stringify({
        to: FLASH_LOOP_CONTRACTS.paraswapV62,
        value: '0',
        data: encodeMockParaswapExactIn({
          srcToken: txReq.srcToken ?? APYX_CONTRACTS.usdc,
          destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
          fromAmount: BigInt(txReq.srcAmount ?? '1'),
          toAmount: BigInt(txReq.priceRoute?.destAmount ?? (4_599n * 10n ** 18n).toString()),
          beneficiary: txReq.receiver ?? txReq.userAddress ?? '0x1111111111111111111111111111111111111111',
        }),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/core/v3/sdk/1/convert')) {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        receiver?: string;
        inputs?: Array<{ token?: string; amount?: string }>;
        outputs?: string[];
      };
      pendleReceivers.push(reqBody.receiver ?? '');
      if (reqBody.receiver === '0x0000000000000000000000000000000000000001') {
        return new Response(JSON.stringify({ message: 'Invalid receiver address', statusCode: 400 }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const tokenIn = reqBody.inputs?.[0]?.token ?? APYX_CONTRACTS.usdc;
      const tokenOut = reqBody.outputs?.[0] ?? APYX_CONTRACTS.apyUsd;
      const amountIn = BigInt(reqBody.inputs?.[0]?.amount ?? '1');
      const outAmt = 4_597n * 10n ** 18n;
      return new Response(JSON.stringify({
        action: 'pendle-swap',
        routes: [{
          tx: {
            to: FLASH_LOOP_CONTRACTS.pendleV4,
            value: '0',
            data: encodeMockPendleSwapTokens({ tokenIn, tokenOut, amountIn, minOut: outAmt }),
          },
          outputs: [{ token: tokenOut, amount: outAmt.toString() }],
          contractParamInfo: { method: 'swapTokensToTokens' },
        }],
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => directRpc,
    fetchImpl,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    assert.equal(eng.stateView().wallet.configured, false);
    const quote = await eng.quotePreview({ direction: 'open', equityUsdc: 2000, routerPreference: 'auto' });
    assert.equal(quote.ok, true);
    assert.equal(quote.selected?.routerMode, 'paraswap');
    assert.equal(quote.candidates.length, 3);
    assert.deepEqual(
      quote.candidates.map(c => ({ mode: c.routerMode, ok: c.ok, executable: c.executable })),
      [
        { mode: 'paraswap', ok: true, executable: true },
        { mode: 'pendle', ok: true, executable: true },
        { mode: 'direct', ok: true, executable: false },
      ],
    );
    assert.equal(pendleReceivers[0], '0x1111111111111111111111111111111111111111');
    assert.ok(rpcCalls.length >= 2, '未配置钱包时 Direct 仍应经公开只读 RPC 查询链上池子');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-1 回归 [P0-1 / P1-2 / P1-3 / P1-4 / P1-6]：签名前竞态拦截、RPC 失活与畸形白名单 fail-closed、区块新鲜度与单调高度、会话内翻开对冲阻断及跨金库持仓隔离', async () => {
  const dir = tempDir('apyx-fl-r1-gates-');
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({ blockNumber: 26_580_000, blockTimestampSec: 1_800_000_000 });
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_000, cappedCr: 0.99, apxBuy: 0.96 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let onPlanHook: (() => Promise<void> | void) | null = null;

  const baseRpc = makeFakeRpc(chain);
  const hookRpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_estimateGas' && onPlanHook) {
        const fn = onPlanHook;
        onPlanHook = null;
        await fn();
      }
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (calls.some(c => c.method === 'eth_estimateGas') && onPlanHook) {
        const fn = onPlanHook;
        onPlanHook = null;
        await fn();
      }
      return baseRpc.batch(calls);
    },
  };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => hookRpc,
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 7_400n * 1_000_000n,
      pendleCloseOut: 8_200n * 1_000_000n,
      builderMode: 'accept',
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // 1) P1-3：过期区块头（滞后 > 120s）拒绝 setupWallet
    chain.blockTimestampSec = 1_800_000_000 - 180;
    await assert.rejects(() => engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' }), /区块滞后|超前|低于/);
    chain.blockTimestampSec = 1_800_000_000;
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });

    // 2) P1-3：区块高度倒退低于已确认 seenHeight -> ownerCalldata 正向 depositUsdc 拒绝、refresh 置错
    chain.blockNumber = 26_579_999;
    await assert.rejects(
      () => engine.ownerCalldata({ action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '100' }),
      /区块滞后|超前|低于/,
    );
    chain.blockNumber = 26_580_000;

    // 3) P1-2：有历史 onchainStatus 缓存但启动时 RPC 刷新失败 -> start('live') 必须 fail-closed 502，不得沿用旧缓存
    chain.failGetBlockByNumber = true;
    await assert.rejects(
      () => engine.start({
        requestId: 'r1-g-01',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-r1'),
      /无法核对循环贷金库链上状态/,
    );
    chain.failGetBlockByNumber = false;

    // 4) P1-2：isRouterAllowed 返回畸形非 0/1 ABI -> vaultError 非空且 start('live') fail-closed 拒绝
    chain.rawParaswapReply = '0x' + '00'.repeat(31) + '02';
    await assert.rejects(
      () => engine.start({
        requestId: 'r1-g-02',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-r1'),
      /解码 ParaSwap 白名单状态失败|白名单/,
    );
    chain.rawParaswapReply = undefined;

    // 5) P1-4：以 enableBinanceHedge=false 启动实盘 -> 运行中 saveConfig 翻开 true -> 当次会话内 manualTrigger 必须拦截 binance_unconfirmed
    await engine.saveConfig({
      requestId: 'r1-g-03',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 'sess-r1');
    const sNoHedge = await engine.start({
      requestId: 'r1-g-04',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
    }, 'sess-r1');
    await engine.saveConfig({
      requestId: 'r1-g-05',
      expectedRevision: 2,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: true },
    }, 'sess-r1');
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'r1-g-06',
        expectedSessionId: sNoHedge.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-r1'),
      /二次确认/,
    );
    assert.equal(builderCalls.length, 0);
    await engine.stop({ requestId: 'r1-g-07', expectedSessionId: sNoHedge.sessionId! }, 'sess-r1');

    // 6) P0-1：自动开仓 evaluateBlock -> executeOpenLoop 规划 await 期间 saveConfig 改参（L089）、stop()（L202）与删盘（L207）均在签名前拦截，零签名零广播
    const sLive = await engine.start({
      requestId: 'r1-g-08',
      mode: 'live',
      expectedRevision: 3,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r1');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_001, cappedCr: 0.99, apxBuy: 0.88 });
    let cfgHookDone = false;
    onPlanHook = async () => {
      await engine.saveConfig({
        requestId: 'r1-g-09',
        expectedRevision: 3,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, maxSlippageBps: 75 },
      }, 'sess-r1');
      cfgHookDone = true;
    };
    chain.blockNumber = 26_580_001;
    ws.pushBlock(26_580_001, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => cfgHookDone && engine.stateView().lastError !== null);
    assert.match(engine.stateView().lastError ?? '', /风控参数已修订/);
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);

    // 规划 await 期间 stop()（L202）-> 签名前拦截！
    let stopHookDone = false;
    onPlanHook = async () => {
      await engine.stop({ requestId: 'r1-g-10', expectedSessionId: sLive.sessionId! }, 'sess-r1');
      stopHookDone = true;
    };
    chain.blockNumber = 26_580_002;
    ws.pushBlock(26_580_002, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => stopHookDone && engine.stateView().status === 'stopped');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);

    // 规划 await 期间删盘（L207）-> 签名前拦截！
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_002, cappedCr: 0.99, apxBuy: 0.96 });
    const sLive2 = await engine.start({
      requestId: 'r1-g-10b',
      mode: 'live',
      expectedRevision: 4,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r1');
    onPlanHook = () => {
      rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
    };
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'r1-g-11',
        expectedSessionId: sLive2.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-r1'),
      /热钱包已吊销|L207/,
    );
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);

    // 7) P1-6：数据库存在归属旧金库的未结实盘持仓时，setupWallet 绑定新金库地址必须 409 拒绑且保留旧 3 元组磁盘文件
    const legacyVault = '0x8888888888888888888888888888888888888888';
    writeFileSync(
      join(dir, FLASH_LOOP_WALLET_FILE),
      JSON.stringify({ operatorPrivateKey: OP_PK, vaultAddress: legacyVault, expectedOwner: OWNER_ADDR }),
    );
    engine.store.insertPosition({
      id: 'pos-legacy-foreign',
      mode: 'live',
      status: 'hedged',
      vaultAddress: legacyVault,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'ab'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '5.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    await assert.rejects(
      () => engine.setupWallet(BASE_WALLET),
      err => {
        const ce = err as { status?: unknown; code?: unknown };
        return ce.status === 409 && ce.code === 'active_live_state';
      },
    );
    assert.equal(existsSync(join(dir, FLASH_LOOP_WALLET_FILE)), true, '拒绑新金库后旧 3 元组钱包文件必须完好保留');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 复审回归 [P1-A / P1-B / P1-C / P2-1]：refreshWalletOnchainState 单调高度持久生效、自动平仓签名前 L202/L089 拦截、中止冷启动不误标 bootRecovered、market_mismatch 保留 409', async () => {
  const dir = tempDir('apyx-fl-r2-recheck-');
  FakeWebSocket.instances = [];
  const nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({
    blockNumber: 26_580_010,
    blockTimestampSec: 1_800_000_000,
    collateralApy: 5_000n * 10n ** 18n,
    debtUsdc: 4_000n * 1_000_000n,
    borrowShares: 3_600_000_000_000n,
  });
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_010, cappedCr: 0.99, apxBuy: 0.975, apxSell: 0.972, apyInApx: 1.448 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let onEstimateGasHook: (() => Promise<void> | void) | null = null;
  let onBlockCallHook: (() => Promise<void> | void) | null = null;

  const baseRpc = makeFakeRpc(chain);
  const hookRpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_getBlockByNumber' && onBlockCallHook) {
        const fn = onBlockCallHook;
        onBlockCallHook = null;
        await fn();
      }
      if (method === 'eth_estimateGas' && onEstimateGasHook) {
        const fn = onEstimateGasHook;
        onEstimateGasHook = null;
        await fn();
      }
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (calls.some(c => c.method === 'eth_getBlockByNumber') && onBlockCallHook) {
        const fn = onBlockCallHook;
        onBlockCallHook = null;
        await fn();
      }
      if (calls.some(c => c.method === 'eth_estimateGas') && onEstimateGasHook) {
        const fn = onEstimateGasHook;
        onEstimateGasHook = null;
        await fn();
      }
      return baseRpc.batch(calls);
    },
  };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => hookRpc,
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_500n * 1_000_000n,
      pendleCloseOut: 5_900n * 1_000_000n,
      builderMode: 'accept',
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    // 1) P2-1：市场参数不匹配必须返回 409 market_mismatch，不得被 502 rpc_incomplete 吞掉
    chain.overrideLoanToken = '0x0000000000000000000000000000000000000099';
    await assert.rejects(
      () => engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' }),
      err => {
        const ce = err as { status?: unknown; code?: unknown };
        return ce.status === 409 && ce.code === 'market_mismatch';
      },
    );
    chain.overrideLoanToken = undefined;
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });

    // 2) P1-C：recoverOnBoot 期间信号被中止时，绝不可误将 bootRecovered 置为 true
    const bootAbort = new AbortController();
    onBlockCallHook = () => {
      bootAbort.abort();
    };
    await engine.recoverOnBoot(bootAbort.signal);
    assert.ok(
      engine.stateView().blockers.some(b => /冷启动|中止/.test(b)),
      'P1-C: 被中止的 recoverOnBoot 绝不可把 bootRecovered 标为 true',
    );
    // 随后正常完成冷启动恢复
    await engine.recoverOnBoot(new AbortController().signal);

    // 3) P1-A：refreshWalletOnchainState 经磁盘重读的新对象也必须继承单调区块高度 seenHeight
    chain.blockNumber = 26_580_009; // 倒退 1 块低于 setupWallet 确认的 26_580_010
    await assert.rejects(
      () => engine.start({
        requestId: 'r2-p1a-start',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-r2'),
      /区块滞后|超前|低于/,
    );
    chain.blockNumber = 26_580_012;
    const sLive = await engine.start({
      requestId: 'r2-p1a-start-ok',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r2');

    // start 推进到 26_580_012 后回退到 26_580_011 -> manualTrigger 必须 fail-closed 拦截
    chain.blockNumber = 26_580_011;
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'r2-p1a-trig',
        expectedSessionId: sLive.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-r2'),
      /区块滞后|超前|低于/,
    );
    chain.blockNumber = 26_580_013;

    // 4) P1-B：自动平仓 evaluateActivePositionExits -> executeDeLoopInternal 规划期间 saveConfig 改参（L089）与 stop()（L202）均在签名前拦截
    binanceState.shortQty = '5.00';
    engine.store.insertPosition({
      id: 'pos-r2-auto-exit',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'cd'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '5.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
      closedAt: null,
    });

    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    // 4a) 规划期间 saveConfig 修订 maxSlippageBps -> 签名前拦截，零广播
    let cfgDone = false;
    onEstimateGasHook = async () => {
      await engine.saveConfig({
        requestId: 'r2-p1b-cfg',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, maxSlippageBps: 50 },
      }, 'sess-r2');
      cfgDone = true;
    };
    ws.pushBlock(26_580_013, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => cfgDone);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(builderCalls.length, 0, 'P1-B: 自动平仓规划期间改参必须取消签名广播');
    assert.equal(chain.sendRawTxCalls, 0);

    // 4b) 规划期间 stop() 停机 -> 签名前拦截，零广播
    let stopDone = false;
    onEstimateGasHook = async () => {
      await engine.stop({ requestId: 'r2-p1b-stop', expectedSessionId: sLive.sessionId! }, 'sess-r2');
      stopDone = true;
    };
    chain.blockNumber = 26_580_014;
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_014, cappedCr: 0.99, apxBuy: 0.975, apxSell: 0.972, apyInApx: 1.448 });
    ws.pushBlock(26_580_014, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => stopDone && engine.stateView().status === 'stopped');
    await new Promise(r => setTimeout(r, 25));
    assert.equal(builderCalls.length, 0, 'P1-B: 自动平仓规划期间 stop() 必须取消签名广播');
    assert.equal(chain.sendRawTxCalls, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('循环贷定价锚按喂价更新时间判断基准是否同一轮，不受 CR 小数位处理差异影响', async () => {
  const dir = tempDir();
  FakeWebSocket.instances = [];
  const nowMs = 1_800_000_000_000;
  // 原始值第 7、8 位不小于 50：钱包截断得 0.927728，采集快照四舍五入得 0.927729
  const chain = defaultMockChain({ cr: 92_772_850n });
  const build = (crUpdatedAt: number) => {
    const s = makeSnapshot({ now: nowMs, cappedCr: 0.927729, strcOracleUsd: 100, strcMark: 90, apxBuy: 0.8 });
    s.protocol.cappedCrUpdatedAt = crUpdatedAt;
    return s;
  };
  const walletRoundAt = 1_799_999_900_000;
  let snap = build(walletRoundAt);
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance({ bid: '90.00', ask: '90.20', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_100n * 1_000_000n,
      builderAccepts: true,
      builderCalls: [],
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await engine.setupWallet(BASE_WALLET);
    const same = engine.stateView().anchor;
    assert.equal(same.cappedCr, 0.927728);
    assert.ok(same.liveEstimatedCr !== null && Math.abs(same.liveEstimatedCr - 0.927728 * 0.92) < 1e-5, `liveEstimatedCr=${same.liveEstimatedCr}`);

    // 采集快照还停在上一轮：基准不属于钱包读到的这一轮，按缺失处理
    snap = build(walletRoundAt - 3_600_000);
    const other = engine.stateView().anchor;
    assert.equal(other.liveEstimatedCr, null);
    assert.equal(other.effectiveAnchorCr, 0.927728);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Phase 0 & Phase 1 Comprehensive Tests (Tests 21-25)
// ============================================================================

test('Phase 0 [P0-2]: two-stage finality (tip_confirmed -> finalized), short reorg orphan STRC flatten, finalized-only revert/replace, non-deadline never dropped, and external Morpho liquidation reconciliation', async () => {
  const dir = tempDir('apyx-fl-p02-finality-');
  let nowMs = 1_800_000_000_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const chain = defaultMockChain({
    blockNumber: 26_600_000,
    finalizedBlockNumber: 26_599_990,
    operatorNonce: 10,
    usdcBalance: 50_000n * 1_000_000n,
  });
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_600_000, cappedCr: 0.99, apxBuy: 0.88 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    onAlert: (category, text) => alerts.push({ category, text }),
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.recoverOnBoot(new AbortController().signal);

    // ---- 1) Two-stage finality: open tx confirms at tip (finalized < blk) -> immediate STRC pre-hedge + tip_confirmed -> finalized ----
    const txHash1 = '0x' + 'a1'.repeat(32);
    const openBlk1 = 26_600_001;
    const openBh1 = '0x' + 'f1'.repeat(32);
    const addedCol = 6_000n * 10n ** 18n;
    const addedDebt = 4_000n * 1_000_000n;
    const addedShares = 3_600n * 1_000_000n * 1_000_000n;

    engine.store.insertTx({
      id: 'tx-p02-open-1',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: txHash1,
      nonce: 10,
      targetBlock: openBlk1,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 4_000,
      apyDelta: 6_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: openBlk1 + 2,
      contextJson: JSON.stringify({
        kind: 'open',
        equityUsdcRaw: (2_000n * 1_000_000n).toString(),
        flashAmountUsdcRaw: addedDebt.toString(),
        minApyOutRaw: addedCol.toString(),
        routerMode: 'paraswap',
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        hedgeRatio: 0.8,
        enableBinanceHedge: true,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
        preCollateralApyRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    chain.blockNumber = openBlk1;
    chain.finalizedBlockNumber = openBlk1 - 10; // NOT finalized yet!
    chain.blockHashes.set(openBlk1, openBh1);
    chain.operatorNonce = 11;
    chain.collateralApy = addedCol;
    chain.debtUsdc = addedDebt;
    chain.borrowShares = addedShares;
    chain.receipts.set(txHash1, {
      transactionHash: txHash1,
      from: OP_ADDR,
      nonce: '0xa',
      blockNumber: `0x${openBlk1.toString(16)}`,
      blockHash: openBh1,
      status: '0x1',
      gasUsed: '0xc0000',
      effectiveGasPrice: '0x2cb417800',
      logs: [
        makeMorphoBorrowLog(VAULT_ADDR, addedDebt, addedShares),
        ...openSupplyAndBudget(addedCol, 2_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, addedCol, addedDebt),
      ],
    });

    await engine.maintenanceTick();
    const tx1AfterTip = engine.store.getTx('tx-p02-open-1')!;
    assert.equal(tx1AfterTip.status, 'confirmed');
    assert.equal(tx1AfterTip.finalityState, 'tip_confirmed', 'must stay tip_confirmed until finalized advances');
    assert.equal(engine.stateView().wallet.pendingFinalityTxCount, 1);
    assert.ok(binanceState.placed.some(o => o.side === 'sell'), 'must immediately pre-hedge STRC at tip_confirmed');
    const pos1 = engine.store.listActivePositions('live')[0]!;
    assert.equal(pos1.status, 'hedged');
    assert.equal(pos1.binanceAccountKey, BINANCE_ACCOUNT_KEY);

    // Advance finalized past openBlk1 -> promotes to finalized!
    chain.finalizedBlockNumber = openBlk1 + 2;
    chain.blockNumber = openBlk1 + 3;
    await engine.maintenanceTick();
    const tx1Final = engine.store.getTx('tx-p02-open-1')!;
    assert.equal(tx1Final.finalityState, 'finalized');
    assert.equal(tx1Final.finalizedBlockHash, openBh1);
    assert.equal(engine.stateView().wallet.pendingFinalityTxCount, 0);

    // ---- 2) External Morpho liquidation reconciliation: onchain collateral drops to 0 -> security halt + auto-flatten naked STRC short! ----
    const shortBeforeLiq = Number(binanceState.shortQty);
    assert.ok(shortBeforeLiq > 0, 'must hold active STRC short before external liquidation');
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    nowMs += 35_000; // trigger wallet onchain refresh in maintenanceTick
    chain.blockNumber += 2;
    chain.finalizedBlockNumber = chain.blockNumber;
    await engine.maintenanceTick();

    assert.equal(engine.stateView().status, 'halted');
    assert.equal(engine.stateView().haltKind, 'security');
    assert.equal(binanceState.shortQty, '0.00', 'external Morpho liquidation MUST auto-flatten naked Binance STRC short');
    const pos1AfterLiq = engine.store.getPosition(pos1.id)!;
    assert.equal(pos1AfterLiq.status, 'attention');
    assert.match(pos1AfterLiq.attentionReason ?? '', /强平|异常减少/);
    assert.ok(alerts.some(a => a.category === 'apyx-fault' && /强平|异常减少/.test(a.text)));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // ---- 3) Short reorg on tip_confirmed open tx -> security halt + auto-flatten orphan STRC short ----
  const dir2 = tempDir('apyx-fl-p02-reorg-');
  const chain2 = defaultMockChain({
    blockNumber: 26_601_000,
    finalizedBlockNumber: 26_600_990,
    operatorNonce: 12,
  });
  const binance2: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const eng2 = new ApyxFlashLoopEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain2.blockNumber }),
    binance: makeFakeBinance(binance2),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain2),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await eng2.setupWallet(BASE_WALLET);
    await eng2.recoverOnBoot(new AbortController().signal);
    const reorgTxHash = '0x' + 'a2'.repeat(32);
    const blk = 26_601_001;
    const oldBh = '0x' + 'd1'.repeat(32);
    const newForkBh = '0x' + 'd2'.repeat(32);
    const col = 5_000n * 10n ** 18n;
    const debt = 3_000n * 1_000_000n;
    const shares = 2_700n * 1_000_000n * 1_000_000n;

    eng2.store.insertTx({
      id: 'tx-p02-reorg-open',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: reorgTxHash,
      nonce: 12,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 3_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 2,
      contextJson: JSON.stringify({
        kind: 'open',
        equityUsdcRaw: (2_000n * 1_000_000n).toString(),
        flashAmountUsdcRaw: debt.toString(),
        minApyOutRaw: col.toString(),
        routerMode: 'paraswap',
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        hedgeRatio: 0.8,
        enableBinanceHedge: true,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
        preCollateralApyRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    chain2.blockNumber = blk;
    chain2.finalizedBlockNumber = blk - 10;
    chain2.blockHashes.set(blk, oldBh);
    chain2.operatorNonce = 13;
    chain2.nonceAtBlock = (b: number) => (b >= blk ? 13 : 12);
    chain2.collateralApy = col;
    chain2.debtUsdc = debt;
    chain2.borrowShares = shares;
    chain2.receipts.set(reorgTxHash, {
      transactionHash: reorgTxHash,
      from: OP_ADDR,
      nonce: '0xc',
      blockNumber: `0x${blk.toString(16)}`,
      blockHash: oldBh,
      status: '0x1',
      gasUsed: '0xc0000',
      effectiveGasPrice: '0x2cb417800',
      logs: [
        makeMorphoBorrowLog(VAULT_ADDR, debt, shares),
        ...openSupplyAndBudget(col, 2_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, col, debt),
      ],
    });
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.finalityState, 'tip_confirmed');
    assert.ok(Number(binance2.shortQty) > 0, 'pre-hedge short must be open');

    // Short reorg (Phase A): block hash changes at blk, receipt disappears, chain advances to blk + 2 (<= deadlineBlock + 2!)
    // #44 P0-1: MUST NOT prematurely mark reverted/reorged or flatten STRC before deadlineBlock + 2!
    chain2.blockHashes.set(blk, newForkBh);
    chain2.receipts.delete(reorgTxHash);
    chain2.blockNumber = blk + 2;
    chain2.collateralApy = 0n;
    chain2.debtUsdc = 0n;
    chain2.borrowShares = 0n;
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.finalityState, 'tip_confirmed', 'P0-1: inside deadlineBlock+2 must stay tip_confirmed');
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.status, 'confirmed', 'P0-1: must NOT prematurely mark reverted before finalized');
    assert.ok(Number(binance2.shortQty) > 0, 'P0-1: must NOT prematurely unwind STRC while tx can still be re-included');

    // Short reorg (Phase B): chain advances past deadlineBlock + 2 (blk + 5 > blk + 4) AND tx is gone from mempool (txByHash === null)
    // -> immediate early-reorg security halt + orphan STRC flatten, while tx STAYS tip_confirmed tracking until finalized!
    chain2.blockNumber = blk + 5;
    nowMs += 30_000;
    chain2.blockTimestampSec = Math.floor(nowMs / 1000);
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.finalityState, 'tip_confirmed', 'P0-1: must remain tip_confirmed until finalized proves canonical outcome');
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.status, 'confirmed');
    assert.equal(eng2.stateView().status, 'halted');
    assert.equal(eng2.stateView().haltKind, 'security');
    assert.equal(binance2.shortQty, '0.00', 'P0-1: expired orphaned open MUST auto-flatten orphan Binance STRC short');
    const unwindOrdersBeforeFinalized = binance2.placed.length;

    // Short reorg (Phase C): finalized reaches blk + 5 with canonical replacement tx at nonce 12 in blk + 1
    const repOpenHash = '0x' + 'fa'.repeat(32);
    const repOpenBh = '0x' + 'fb'.repeat(32);
    chain2.blockHashes.set(blk + 1, repOpenBh);
    chain2.receipts.set(repOpenHash, {
      transactionHash: repOpenHash,
      from: OP_ADDR,
      nonce: '0xc',
      blockNumber: `0x${(blk + 1).toString(16)}`,
      blockHash: repOpenBh,
      status: '0x1',
    });
    chain2.finalizedBlockNumber = blk + 5;
    chain2.nonceAtBlock = (b: number) => (b >= blk + 1 ? 13 : 12);
    nowMs += 30_000;
    chain2.blockTimestampSec = Math.floor(nowMs / 1000);
    await eng2.maintenanceTick();
    // narrowNonceRange may take 2 ticks across 32-block window
    if (eng2.store.getTx('tx-p02-reorg-open')?.finalityState !== 'reorged') {
      await eng2.maintenanceTick();
    }

    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.finalityState, 'reorged');
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.status, 'replaced');
    assert.equal(eng2.store.getTx('tx-p02-reorg-open')?.replacementTxHash, repOpenHash);
    assert.equal(binance2.placed.length, unwindOrdersBeforeFinalized, 'P0-1: finalized settlement MUST NOT double-unwind already flattened orphan short');
    const reorgedOpenPos = eng2.store.getPosition(eng2.store.getTx('tx-p02-reorg-open')!.positionId!);
    assert.ok(reorgedOpenPos);
    assert.equal(reorgedOpenPos.status, 'attention');
    assert.equal(reorgedOpenPos.closedCollateralApyRaw, reorgedOpenPos.collateralApyRaw, 'P0-1: orphaned open must zero remaining collateral to prevent false liquidation');
    assert.equal(reorgedOpenPos.borrowSharesRaw, '0');
    // Subsequent maintenanceTick must NOT falsely fire Morpho external liquidation on the orphaned open
    chain2.nonceAtBlock = undefined;
    await eng2.maintenanceTick();
    assert.doesNotMatch(eng2.stateView().haltReason ?? '', /外部强平/);

    // ---- 4) Finalized-only revert & nonce replacement + non-deadline private_tx never dropped ----
    const revHash = '0x' + 'a3'.repeat(32);
    const revBlk = 26_601_005;
    const revBh = '0x' + 'e3'.repeat(32);
    eng2.store.insertTx({
      id: 'tx-p02-tip-revert',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: revHash,
      nonce: 14,
      targetBlock: revBlk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 3_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: revBlk + 2,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const privHash = '0x' + 'a4'.repeat(32);
    eng2.store.insertTx({
      id: 'tx-p02-priv-nodeadline',
      kind: 'emergency_pause',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: privHash,
      nonce: 16,
      targetBlock: revBlk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'private_tx',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const repOldHash = '0x' + 'a5'.repeat(32);
    const repWinnerHash = '0x' + 'b5'.repeat(32);
    eng2.store.insertTx({
      id: 'tx-p02-replaced',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: repOldHash,
      nonce: 15,
      targetBlock: revBlk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'private_tx',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 3_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    // At tip (finalized < revBlk): 0x0 receipt & nonce bump MUST NOT prematurely settle revert or replaced!
    chain2.blockNumber = revBlk + 1;
    chain2.finalizedBlockNumber = revBlk - 5;
    chain2.operatorNonce = 16; // bumped past 14 and 15 on latest, NOT finalized
    chain2.blockHashes.set(revBlk, revBh);
    chain2.receipts.set(revHash, {
      transactionHash: revHash,
      from: OP_ADDR,
      nonce: '0xe',
      blockNumber: `0x${revBlk.toString(16)}`,
      blockHash: revBh,
      status: '0x0',
      gasUsed: '0x50000',
      effectiveGasPrice: '0x2cb417800',
      logs: [],
    });
    chain2.blockTxs = new Map([
      [revBlk, [
        { hash: revHash, from: OP_ADDR, nonce: '0xe' },
        { hash: repWinnerHash, from: OP_ADDR, nonce: '0xf' },
      ]],
    ]);
    chain2.receipts.set(repWinnerHash, {
      transactionHash: repWinnerHash,
      from: OP_ADDR,
      nonce: '0xf',
      blockNumber: `0x${revBlk.toString(16)}`,
      blockHash: revBh,
      status: '0x1',
      gasUsed: '0x50000',
      effectiveGasPrice: '0x2cb417800',
      logs: [],
    });
    chain2.nonceAtBlock = (b: number) => (b < revBlk ? 14 : 16);
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-tip-revert')?.status, 'inflight', 'tip 0x0 must wait for finalized before reverted');
    assert.equal(eng2.store.getTx('tx-p02-replaced')?.status, 'inflight', 'latest nonce bump must wait for finalized before replaced');
    assert.equal(eng2.store.getTx('tx-p02-priv-nodeadline')?.status, 'inflight', 'non-deadline private_tx must NEVER be dropped');

    // Advance finalized past revBlk (within 32-block recent window) -> revert & replaced settle with finalized proof; advance 100 blocks -> privHash STILL inflight!
    chain2.blockNumber = revBlk + 12;
    chain2.finalizedBlockNumber = revBlk + 10;
    nowMs += 60_000;
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-tip-revert')?.status, 'reverted');
    assert.equal(eng2.store.getTx('tx-p02-tip-revert')?.finalityState, 'finalized');
    assert.equal(eng2.store.getTx('tx-p02-replaced')?.status, 'replaced');
    assert.equal(eng2.store.getTx('tx-p02-replaced')?.replacementTxHash, repWinnerHash);
    chain2.blockNumber = revBlk + 100;
    chain2.finalizedBlockNumber = revBlk + 50;
    nowMs += 600_000;
    await eng2.maintenanceTick();
    assert.equal(eng2.store.getTx('tx-p02-priv-nodeadline')?.status, 'inflight', 'non-deadline private_tx must NEVER be dropped even after 100 blocks');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('Phase 0/1 [P0-3 / S3]: weekend projected LTV pre-Monday reduction, high borrow APY ignored on exits, and full apyUSD NAV exit guard', async () => {
  const dir = tempDir('apyx-fl-p03-exits-');
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  // Position at 62% onchain LTV (below 78% emergency), off-hours weekend STRC drops $100 -> $80 => liveCr = 0.8316 => projectedLtv = 62 * (0.99/0.8316) = 73.8% > offHoursMaxSafeLtvPct(58%)!
  const chain = defaultMockChain({
    blockNumber: 26_610_000,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 8_900n * 1_000_000n,
    borrowShares: 8_000n * 1_000_000n * 1_000_000n,
    ltvBps: 6200n,
    healthFactor1e4: 13_870n,
    usdcBalance: 5_000n * 1_000_000n,
  });
  // First: check S3 full apyUSD NAV prevents premature dump when apx/CR >= 96.5% (0.97/0.99 = 97.98%) BUT apyUSD/apxUSD trades at discount (1.35 vs 1.45 vaultRate => NAV ratio = 91.2% < 96.5%)!
  let snap = makeSnapshot({
    now: nowMs,
    blockNumber: 26_610_000,
    cappedCr: 0.99,
    cappedCrOffHours: false,
    apxBuy: 0.975,
    apxSell: 0.97,
    apyInApx: 1.35, // deep secondary discount -> NAV ratio = 0.97*1.35/(0.99*1.45) = 91.22% < 96.5%
    morphoBorrowApy: 0.14,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 12_500n * 1_000_000n,
      pendleCloseOut: 13_200n * 1_000_000n,
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
    engine.store.insertPosition({
      id: 'pos-p03-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 4_000,
      debtUsdc: 8_900,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_900n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (8_000n * 1_000_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'c1'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    await engine.start({
      requestId: 'p03-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p03');

    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    // 1) S3: apx/CR = 98% >= 96.5%, BUT apyUSD/apxUSD discount keeps full NAV ratio at 91.2% < 96.5% -> NO premature deloop!
    chain.blockNumber = 26_610_001;
    ws.pushBlock(26_610_001, { timestamp: Math.floor(nowMs / 1000) });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(builderCalls.length, 0, 'S3: must NOT dump apyUSD when apyUSD/apxUSD trades at deep discount');

    // 2) P0-3: Weekend off-hours STRC drops to $80 -> projectedLtvPct (~73.8%) > offHoursMaxSafeLtvPct (58%) -> automatic pre-Monday batch reduction!
    // Clear idle USDC to verify the swap-backed executeDeLoop path (idle USDC direct operatorRepay is covered in dedicated P0 #2 tests).
    chain.usdcBalance = 0n;
    const weekendCrAtMs = nowMs - 3 * 3_600_000;
    chain.crUpdatedAtSec = BigInt(Math.floor(weekendCrAtMs / 1000));
    binanceState.bid = '79.90';
    binanceState.ask = '80.10';
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_610_002,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: weekendCrAtMs,
      strcOracleUsd: 100,
      strcMark: 80,
      apxBuy: 0.82,
      apxSell: 0.81,
      apyInApx: 1.43,
    });
    chain.blockNumber = 26_610_002;
    ws.pushBlock(26_610_002, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'deloop' && t.status === 'inflight'));
    assert.ok((engine.stateView().anchor.projectedLtvPct ?? 0) > 73, 'projectedLtvPct (~73.81%) must track crash liveEstimatedCr even below minCappedCr');
    const weekendTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop')!;
    assert.ok(builderCalls.length > 0, 'P0-3: weekend projected LTV must submit pre-Monday de-leverage bundle');
    // Verify it is a partial reduction (not 100% emergency dump since projected < 78% emergency)
    const weekendCtx = JSON.parse(weekendTx.contextJson ?? '{}') as { closeAll?: boolean; withdrawApyRaw?: string };
    assert.equal(weekendCtx.closeAll, false, 'P0-3 off-hours reduction should batch-reduce to safe LTV');
    assert.ok(BigInt(weekendCtx.withdrawApyRaw ?? '0') > 0n && BigInt(weekendCtx.withdrawApyRaw ?? '0') < 10_000n * 10n ** 18n);

    // Clear weekend tx & reset STRC to verify high borrow APY neither forces exit nor blocks normal reversion exit!
    engine.store.updateTx({ ...weekendTx, status: 'dropped', updatedAt: nowMs });
    const posReset = engine.store.getPosition('pos-p03-1')!;
    engine.store.updatePosition({ ...posReset, status: 'hedged', updatedAt: nowMs });
    builderCalls.length = 0;

    // 3) Borrow APY spike (even 150%) MUST NOT trigger auto exit or block normal reversion exit!
    chain.crUpdatedAtSec = 1_799_999_900n;
    binanceState.bid = '99.90';
    binanceState.ask = '100.10';
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_610_003,
      cappedCr: 0.99,
      cappedCrOffHours: false,
      cappedCrUpdatedAt: 1_799_999_900_000,
      strcOracleUsd: 100,
      strcMark: 100,
      apxBuy: 0.92,
      apxSell: 0.91,
      apyInApx: 1.43,
      morphoBorrowApy: 1.50, // 150% APY, but reversion < 97.5% -> MUST NOT force-close
    });
    chain.blockNumber = 26_610_003;
    ws.pushBlock(26_610_003, { timestamp: Math.floor(nowMs / 1000) });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(builderCalls.length, 0, 'High borrow APY must NOT trigger forced exit');
    assert.equal(engine.store.getPosition('pos-p03-1')?.status, 'hedged');

    // Once price reverts >= 97.5% target, normal exit proceeds regardless of 150% borrow APY!
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_610_004,
      cappedCr: 0.99,
      cappedCrOffHours: false,
      cappedCrUpdatedAt: 1_799_999_900_000,
      strcOracleUsd: 100,
      strcMark: 100,
      apxBuy: 0.985,
      apxSell: 0.98,
      apyInApx: 1.44, // 0.98*1.44 / (0.99*1.45) = 98.3% >= 97.5%
      morphoBorrowApy: 1.50,
    });
    chain.blockNumber = 26_610_004;
    ws.pushBlock(26_610_004, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => builderCalls.length > 0);
    const revTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
    assert.ok(revTx, 'Orderly reversion exit must still execute at 150% borrow APY');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 0 [P0-4 + Red Line #4]: emergency operatorRepay priority, binary-split de-leverage, and Independent Health Factor Keeper security-fault strict no-sign invariant', async () => {
  const dir = tempDir('apyx-fl-p04-keeper-');
  let nowMs = 1_800_000_000_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const chain = defaultMockChain({
    blockNumber: 26_620_000,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 11_600n * 1_000_000n,
    borrowShares: 10_440n * 1_000_000n * 1_000_000n,
    ltvBps: 8100n, // 81% >= 78% emergency!
    healthFactor1e4: 10_617n, // HF = 1.0617 < 1.08!
    usdcBalance: 4_000n * 1_000_000n, // Idle vault USDC available for zero-slippage operatorRepay!
  });
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_620_000, cappedCr: 0.99, apxBuy: 0.90, apxSell: 0.89 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let rejectLargeCloseQuote = false;

  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 6_200n * 10n ** 18n,
    pendleOpenOut: 6_100n * 10n ** 18n,
    paraswapCloseOut: 12_000n * 1_000_000n,
    pendleCloseOut: 12_500n * 1_000_000n,
    builderCalls,
  });
  const customFetch: typeof fetch = (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (rejectLargeCloseQuote && (url.startsWith('https://api.paraswap.io/prices') || url.startsWith('https://api-v2.pendle.finance/'))) {
      // Reject quotes >= 3000 apyUSD (100% and 50% of 10k), allow 25% (2500 apyUSD)!
      let amtIn = 0n;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        amtIn = BigInt(new URL(url).searchParams.get('amount') ?? '0');
      } else {
        const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: Array<{ amount?: string }> };
        amtIn = BigInt(body.inputs?.[0]?.amount ?? '0');
      }
      if (amtIn >= 3_000n * 10n ** 18n) {
        return new Response(JSON.stringify({ error: 'insufficient liquidity for large slice' }), { status: 400 });
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: customFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    onAlert: (category, text) => alerts.push({ category, text }),
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.recoverOnBoot(new AbortController().signal);
    engine.store.insertPosition({
      id: 'pos-p04-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_500,
      debtUsdc: 11_600,
      collateralApy: 10_000,
      equityUsdcRaw: (2_500n * 1_000_000n).toString(),
      debtUsdcRaw: (11_600n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (10_440n * 1_000_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.25,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'c2'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    // ---- 1) RED LINE #4: status === 'stopped' -> MUST NOT sign/send, ONLY urgent alert! ----
    assert.equal(engine.stateView().status, 'stopped');
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: stopped engine MUST NOT auto-sign');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /已停机.*未自动发单/.test(a.text)));

    // Start live then pause so status === 'paused'
    const sLive = await engine.start({
      requestId: 'p04-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p04');
    await engine.pause({ requestId: 'p04-pause-1', expectedSessionId: sLive.sessionId! }, 'sess-p04');
    assert.equal(engine.stateView().status, 'paused');

    // ---- 2) RED LINE #4: codeHashMismatch under paused -> MUST NOT sign/send, ONLY urgent alert! ----
    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.runtimeCode = '0x60ff60005260206000f3';
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: codeHashMismatch MUST NEVER auto-sign');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /codeHashMismatch|安全完整性故障/.test(a.text)));
    chain.runtimeCode = undefined;

    // ---- 3) RED LINE #4: operatorMatches === false under paused -> MUST NOT sign/send, ONLY urgent alert! ----
    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.vaultOperator = COW_ADDR;
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: operator mismatch MUST NEVER auto-sign');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /安全完整性故障|operator/.test(a.text)));
    chain.vaultOperator = OP_ADDR;

    // ---- 4) RED LINE #4: vault.paused === true under paused -> MUST NOT sign/send, ONLY urgent alert! ----
    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.vaultPaused = true;
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: vault.paused MUST NEVER auto-sign');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /vault_paused|安全校验未通过/.test(a.text)));
    chain.vaultPaused = false;

    // ---- 5) RED LINE #4: L207 disk wallet deleted under paused -> MUST NOT sign/send, ONLY urgent alert! ----
    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    const walletFile = join(dir, FLASH_LOOP_WALLET_FILE);
    const savedWalletRaw = existsSync(walletFile) ? await import('node:fs').then(fs => fs.readFileSync(walletFile, 'utf8')) : '';
    rmSync(walletFile, { force: true });
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: L207 deleted wallet MUST NEVER auto-sign');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /L207|吊销/.test(a.text)));
    writeFileSync(walletFile, savedWalletRaw);
    (engine as unknown as { reloadWalletFromDisk(): void }).reloadWalletFromDisk();

    // Re-pause cleanly with restored wallet & verify Keeper executes P0-4 Priority 1: zero-slippage operatorRepay!
    const sLive2 = await engine.start({
      requestId: 'p04-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p04');
    await engine.pause({ requestId: 'p04-pause-2', expectedSessionId: sLive2.sessionId! }, 'sess-p04');
    assert.equal(engine.stateView().status, 'paused');

    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber += 1;
    await engine.maintenanceTick();
    const repayTx = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight');
    assert.ok(repayTx, 'P0-4: Keeper under clean paused state must prioritize zero-slippage operatorRepay when idle USDC exists');
    assert.ok(builderCalls.length > 0);

    // ---- 6) P0-4 Binary-Split De-Leverage (100% -> 50% -> 25%) when idle USDC === 0 and large slices fail! ----
    engine.store.updateTx({ ...repayTx, status: 'dropped', updatedAt: nowMs });
    builderCalls.length = 0;
    chain.usdcBalance = 0n; // no idle USDC -> skip operatorRepay, go straight to binary-split deloop!
    rejectLargeCloseQuote = true; // 100% (10k) and 50% (5k) fail -> 25% (2.5k) succeeds!
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber += 1;
    await engine.maintenanceTick();
    const splitDeloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight');
    assert.ok(splitDeloopTx, 'P0-4: binary-split must recover on 25% slice when 100%/50% quotes fail');
    const splitCtx = JSON.parse(splitDeloopTx.contextJson ?? '{}') as { withdrawApyRaw?: string };
    assert.equal(splitCtx.withdrawApyRaw, (2_500n * 10n ** 18n).toString(), 'must land cleanly on the 25% binary-split slice');

    // ---- 6b) 截止块未过的在途减险交易阻塞 Keeper 时须告警；截止块过后 Keeper 以同 Nonce 接手减险 ----
    assert.notEqual(splitDeloopTx.deadlineBlock, null, 'emergency deloop must carry an on-chain deadline block');
    builderCalls.length = 0;
    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'unexpired in-flight deloop must still block keeper signing');
    assert.ok(alerts.some(a => a.text.includes('在途交易阻塞自动减险')), 'keeper blocked by in-flight tx must alert instead of returning silently');
    assert.equal(engine.stateView().recentTxs.filter(t => t.kind === 'deloop' && t.status === 'inflight').length, 1);

    // 截止块已过但链上 nonce 已推进（旧交易可能已在截止块内上链、回执尚未核实）：不得放行，否则两笔都会执行
    chain.blockNumber = splitDeloopTx.deadlineBlock! + 3;
    chain.operatorNonce = splitDeloopTx.nonce + 1;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    alerts.length = 0;
    (engine as unknown as { lastKeeperAlertAt: number }).lastKeeperAlertAt = 0;
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'advanced operator nonce means the expired tx may have landed: keeper must not sign a second deloop');
    assert.ok(alerts.some(a => a.text.includes('在途交易阻塞自动减险')), 'keeper must stop at the in-flight blocker (nonce advanced), not at some earlier guard');
    assert.equal(engine.stateView().recentTxs.filter(t => t.kind === 'deloop' && t.status === 'inflight').length, 1);
    chain.operatorNonce = splitDeloopTx.nonce;

    chain.blockNumber = splitDeloopTx.deadlineBlock! + 4;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    const takeoverTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight' && t.id !== splitDeloopTx.id);
    assert.ok(takeoverTx, 'keeper must take over once the in-flight deloop is past its deadline block');
    assert.equal(takeoverTx.nonce, splitDeloopTx.nonce, 'takeover must reuse the same nonce so only one of the two can land');
    assert.equal(engine.store.getTx(splitDeloopTx.id)?.status, 'inflight', 'expired tx keeps its record until reconciliation converges it');
    assert.equal(engine.store.getPosition('pos-p04-1')?.status, 'unwinding');
    // 旧交易随后被判丢弃时，新交易仍在平的仓位不得被改回 hedged
    (engine as unknown as { revertUnwindingTargets(tx: FlashLoopTxRecord, nowMs: number): void })
      .revertUnwindingTargets(engine.store.getTx(splitDeloopTx.id)!, nowMs);
    assert.equal(engine.store.getPosition('pos-p04-1')?.status, 'unwinding', 'dropping the expired tx must not revert positions the takeover tx is unwinding');
    engine.store.updateTx({ ...engine.store.getTx(takeoverTx.id)!, status: 'dropped', updatedAt: nowMs });

    // ---- 7) RED LINE #4: security halt (e.g. vaultEmergencyPause) -> Keeper MUST NOT sign! ----
    engine.store.updateTx({ ...splitDeloopTx, status: 'dropped', updatedAt: nowMs });
    builderCalls.length = 0;
    chain.sendRawTxCalls = 0;
    alerts.length = 0;
    await engine.vaultEmergencyPause({ requestId: 'p04-emg-pause', confirmWallet: VAULT_ADDR }, 'sess-p04');
    assert.equal(engine.stateView().status, 'halted');
    assert.equal(engine.stateView().haltKind, 'security');
    builderCalls.length = 0;
    chain.sendRawTxCalls = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'Red Line #4: security halt MUST NEVER allow Keeper auto-signing');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /安全级熔断禁止自动签名/.test(a.text)));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 0 [P0-5 / P1-5]: anti-knife-catching (maxDiscountPct, apyVaultRate drawdown, apxTotalSupply spike, crDropStepPct, 7d CR cap, 5m oracle skew) & vaultEmergencyPause local-first halt + pending nonce guard', async () => {
  const dir = tempDir('apyx-fl-p05-p15-');
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({ blockNumber: 26_630_000, operatorNonce: 30 });
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_000, cappedCr: 0.99, apxBuy: 0.65 }); // ~34% discount > 22% maxDiscountPct!
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 7_400n * 1_000_000n,
      pendleCloseOut: 8_200n * 1_000_000n,
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
    await engine.start({
      requestId: 'p05-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p05');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    // 1) maxDiscountPct (34% > 22%) freezes auto-open (anti-knife-catching)
    chain.blockNumber = 26_630_001;
    ws.pushBlock(26_630_001, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => (engine.stateView().lastError ?? '').includes('防接飞刀'));
    assert.equal(builderCalls.length, 0);

    // 2) 5m strcOracleUpdatedAt async skew (STRC/USD updated >5m AFTER Capped CR) -> anchor fail-closed & oracleSkewDetected === true
    chain.crValid = false;
    nowMs += 35_000;
    await engine.maintenanceTick();
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_630_002,
      cappedCr: 0.99,
      cappedCrUpdatedAt: nowMs - 20 * 60_000,
      strcOracleUpdatedAt: nowMs - 60_000, // STRC/USD 19m newer than Capped CR (> 5m skew)!
      apxBuy: 0.88,
    });
    assert.equal(engine.stateView().anchor.oracleSkewDetected, true);
    assert.equal(engine.stateView().anchor.effectiveAnchorCr, null);

    // 3) 7d cappedCrUpdatedAt hard cap -> anchor fail-closed
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_630_003,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: nowMs - 8 * 86_400_000, // 8d > 7d hard cap!
      strcOracleUpdatedAt: nowMs - 8 * 86_400_000,
      apxBuy: 0.88,
    });
    assert.equal(engine.stateView().anchor.effectiveAnchorCr, null, '7d stale cappedCr MUST fail-closed');
    chain.crValid = true;

    // 4) crDropStepPct (>= 10% drop: 0.99 -> 0.88) -> ops halt!
    chain.cr = 88_000_000n; // 0.88 (11.1% drop >= 10% default)
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_004, cappedCr: 0.88, apxBuy: 0.78 });
    chain.blockNumber = 26_630_004;
    ws.pushBlock(26_630_004, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().status === 'halted');
    assert.equal(engine.stateView().haltKind, 'ops', 'CR single-step drop must trigger ops halt');
    assert.match(engine.stateView().haltReason ?? '', /骤降/);

    // 5) apyVaultRate drawdown > 1 bps -> security halt!
    chain.cr = 99_000_000n;
    chain.vaultRate = 1_448_000_000_000_000_000n; // dropped from 1.45 -> 1.448 (-13.8 bps > 1 bps)
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_005, cappedCr: 0.99, vaultRate: 1.448, apxBuy: 0.88 });
    await engine.start({
      requestId: 'p05-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p05');
    const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws2.openNow();
    await new Promise(r => setTimeout(r, 10));
    chain.blockNumber = 26_630_005;
    ws2.pushBlock(26_630_005, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().status === 'halted');
    assert.equal(engine.stateView().haltKind, 'security', 'apyVaultRate drawdown MUST trigger security halt');
    assert.match(engine.stateView().haltReason ?? '', /apyVaultRate/);

    // 6) apxTotalSupply spike >= 25% (70M -> 90M) -> security halt!
    chain.vaultRate = 1_450_000_000_000_000_000n;
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_006, cappedCr: 0.99, vaultRate: 1.45, apxTotalSupply: 90_000_000, apxBuy: 0.88 });
    await engine.start({
      requestId: 'p05-start-3',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p05');
    const ws3 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws3.openNow();
    await new Promise(r => setTimeout(r, 10));
    chain.blockNumber = 26_630_006;
    ws3.pushBlock(26_630_006, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().status === 'halted');
    assert.equal(engine.stateView().haltKind, 'security', 'apxTotalSupply spike MUST trigger security halt');
    assert.match(engine.stateView().haltReason ?? '', /异常增发/);

    // 7) P1-5: vaultEmergencyPause halts locally FIRST even if pending exec tx blocks nonce collision, then tracks pause_pending_confirmation -> paused!
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_007, cappedCr: 0.99, vaultRate: 1.45, apxTotalSupply: 70_000_000, apxBuy: 0.95 });
    await engine.start({
      requestId: 'p05-start-4',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p05');
    assert.equal(engine.stateView().status, 'running');
    assert.equal(engine.stateView().emergencyPauseState, 'none');

    // Insert pending exec tx -> vaultEmergencyPause must STILL locally halt(security) first, then reject 409 nonce collision!
    engine.store.insertTx({
      id: 'tx-p15-pending-blocker',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: '0x' + 'f9'.repeat(32),
      nonce: 30,
      targetBlock: 26_630_008,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 2_000,
      debtDeltaUsdc: 4_000,
      apyDelta: 5_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: 26_630_010,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await assert.rejects(
      () => engine.vaultEmergencyPause({ requestId: 'p15-pause-blocked', confirmWallet: VAULT_ADDR }, 'sess-p05'),
      /在途.*交易|Nonce/i,
    );
    assert.equal(engine.stateView().status, 'halted', 'P1-5: vaultEmergencyPause MUST halt locally FIRST even on 409 pending tx');
    assert.equal(engine.stateView().haltKind, 'security');

    // Drop blocker tx -> vaultEmergencyPause broadcasts -> pause_pending_confirmation -> onchain confirmed -> paused!
    engine.store.updateTx({ ...engine.store.getTx('tx-p15-pending-blocker')!, status: 'dropped', updatedAt: nowMs });
    const afterPauseReq = await engine.vaultEmergencyPause({ requestId: 'p15-pause-ok', confirmWallet: VAULT_ADDR }, 'sess-p05');
    assert.equal(afterPauseReq.emergencyPauseState, 'pause_pending_confirmation');
    const pauseTx = engine.stateView().recentTxs.find(t => t.kind === 'emergency_pause')!;
    const pBlk = 26_630_009;
    const pBh = '0x' + 'aa'.repeat(32);
    chain.blockNumber = pBlk;
    chain.finalizedBlockNumber = pBlk;
    chain.blockHashes.set(pBlk, pBh);
    chain.vaultPaused = true;
    chain.operatorNonce = 31;
    chain.receipts.set(pauseTx.txHash.toLowerCase(), {
      transactionHash: pauseTx.txHash,
      from: OP_ADDR,
      nonce: '0x1e',
      blockNumber: `0x${pBlk.toString(16)}`,
      blockHash: pBh,
      status: '0x1',
      gasUsed: '0xc350',
      effectiveGasPrice: '0x2cb417800',
      logs: [],
    });
    await engine.maintenanceTick();
    assert.equal(engine.stateView().emergencyPauseState, 'paused');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 0/1 [P1-6 / P1-7 / P1-8 / P1-9 / P2 / P3-9 / S4 / S5 / A2]: hedger UID/ADL/GTX/abort, shared L205 concurrent CoW+FL + busy_inflight guard, store assertions & partial avg, explicit withdrawApy, live ETH price, and apyUSD/apxUSD zero-STRC market', async () => {
  // ---- 1) S4: resolveLiveEthPriceUsd prefers Binance ETH over fallback ----
  assert.equal(resolveLiveEthPriceUsd([
    { exchange: 'bybit', symbol: 'ETHUSDT', base: 'ETH', mark: 3100 },
    { exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', mark: 3215.45 },
    { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', mark: 95000 },
  ]), 3215.45);
  assert.equal(resolveLiveEthPriceUsd([{ exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', mark: 3200, delisting: true }]), null);

  // ---- 2) P2-7: store upsertHedgeInflight assertions & orderValueDelta partial fill weighted average ----
  const storeDir = tempDir('apyx-fl-p27-store-');
  const store = ApyxFlashLoopStore.openInDir(storeDir);
  try {
    const nowMs = 1_800_000_000_000;
    store.insertPosition({
      id: 'pos-p27-1',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'd1'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    // First partial fill: 4 @ 100.00 -> total value = 400
    const baseHedge = {
      clientOrderId: 'fl-h1-partial-avg',
      positionId: 'pos-p27-1',
      mode: 'live' as const,
      role: 'hedge' as const,
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell' as const,
      positionSide: 'short' as const,
      reduceOnly: false,
      orderType: 'LIMIT_IOC' as const,
      limitPrice: '99.50',
      qty: '10.00',
      filledQty: '0',
      avgPrice: null as string | null,
      feeUsd: null as number | null,
      status: 'inflight' as const,
      remoteId: 'bn-p1',
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      sentAt: nowMs,
      ackAt: null as number | null,
      error: null as string | null,
    };
    store.upsertHedgeInflight(baseHedge);
    // Cross-position clientOrderId overwrite MUST throw!
    assert.throws(
      () => store.upsertHedgeInflight({ ...baseHedge, positionId: 'pos-other-evil' }),
      /持仓或账户冲突|归属/,
    );
    const r1 = store.saveHedgeAndAccruePosition({
      ...baseHedge,
      filledQty: '4',
      avgPrice: '100',
      feeUsd: 0.18,
      status: 'unknown',
    }, nowMs);
    assert.equal(r1.deltaQty, '4');
    assert.equal(store.getPosition('pos-p27-1')?.hedgeAvgPrice, '100');
    // Second cumulative fill on SAME order: 10 @ 106.00 (means second 6 filled at 110.00 -> total value 1060, delta value 660)
    // Exact orderValueDelta formula yields 106.00 (NOT naive 103.60!)
    const r2 = store.saveHedgeAndAccruePosition({
      ...baseHedge,
      filledQty: '10',
      avgPrice: '106',
      feeUsd: 0.45,
      status: 'filled',
      ackAt: nowMs + 1_000,
    }, nowMs + 1_000);
    assert.equal(r2.deltaQty, '6');
    assert.equal(store.getPosition('pos-p27-1')?.hedgeQty, '10');
    assert.equal(store.getPosition('pos-p27-1')?.hedgeAvgPrice, '106', 'orderValueDelta must preserve exact cumulative average 106');
  } finally {
    store.close();
    rmSync(storeDir, { recursive: true, force: true });
  }

  // ---- 3) P1-6 (UID mismatch, ADL cap, non-urgent GTX) + P1-7 (shared L205 concurrent CoW+FL & busy_inflight never clears) + P2-8 (explicit withdrawApy) ----
  const dir = tempDir('apyx-fl-p16-s5-');
  let nowMs = 1_800_000_000_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const chain = defaultMockChain({ blockNumber: 26_640_000 });
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_640_000, cappedCr: 0.99, apxBuy: 0.88 });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '6.00', // ADL deficit vs local 10.00!
    longQty: '0',
    openOrders: [],
    placed: [],
    canceled: [],
  };
  const sharedCoordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
  // Simulate sibling CoW engine holding 2.00 STRC short on the SAME Binance account!
  sharedCoordinator.registerParticipant({
    engineId: 'cow',
    accountKey: () => BINANCE_ACCOUNT_KEY,
    readLedger: () => ({
      hasUnknownBinding: false,
      hasAttention: false,
      ownNetShort: '2.00',
      ledgerError: null,
      unsettledOrders: [],
      inFlightCount: 0,
      activeOnAccount: true,
    }),
    isExternallyBusy: () => true,
  });

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    l205Coordinator: sharedCoordinator,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 7_400n * 1_000_000n,
      pendleCloseOut: 8_200n * 1_000_000n,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    onAlert: (category, text) => alerts.push({ category, text }),
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.recoverOnBoot(new AbortController().signal);

    // P2-8: quotePreview rejects mutually exclusive withdrawApy & withdrawApyRaw, and does NOT apply 1e12 heuristic on explicit withdrawApy!
    await assert.rejects(
      () => engine.quotePreview({ direction: 'close', withdrawApy: '10', withdrawApyRaw: '10000000000000000000' }),
      /不能同时传入/,
    );
    const qHumanLarge = await engine.quotePreview({ direction: 'close', withdrawApy: '1000000000000' }); // explicit human 1e12 apyUSD => 1e30 raw!
    assert.equal(qHumanLarge.inputAmountRaw, (1_000_000_000_000n * 10n ** 18n).toString(), 'P2-8: no 1e12 heuristic on explicit human withdrawApy');
    const qRawExact = await engine.quotePreview({ direction: 'close', withdrawApyRaw: '15000000000000000000' });
    assert.equal(qRawExact.inputAmountRaw, '15000000000000000000');

    // S5: Shared L205 concurrent start succeeds when remoteShort (2.00) === cow(2.00) + fl(0)!
    binanceState.shortQty = '2.00';
    const started = await engine.start({
      requestId: 's5-concurrent-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-s5');
    assert.equal(started.status, 'running', 'S5: CoW + Flash-Loop MUST run concurrently on shared STRCUSDT sub-ledger');
    await engine.stop({ requestId: 's5-stop-1', expectedSessionId: started.sessionId! }, 'sess-s5');

    // P1-6: UID mismatch on Binance account() blocks live start & unwind!
    binanceState.accountId = 'wrong-account-999';
    await assert.rejects(
      () => engine.start({
        requestId: 'p16-uid-mismatch',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-s5'),
      /真实账户与原绑定不一致/,
    );
    binanceState.accountId = BINANCE_BINDING.accountId;

    // P0 #1 / P1-6 ADL deficit cap on unwind: local FL holds 10.00 + CoW 2.00 = 12.00, remoteShort = 6.00 (ADL deficit 6.00) ->
    // FL MUST preserve CoW's 2.00 short and cap its own unwind at max(0, 6.00 - 2.00) = 4.00, leaving 2.00 intact & alerting!
    binanceState.shortQty = '6.00';
    engine.store.insertPosition({
      id: 'pos-adl-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: (5_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: (4_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'd5'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: null,
    });
    await engine.manualDeLoop({
      requestId: 'p16-adl-force-unwind',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-adl-1',
      forceCloseShortOnly: true,
    }, 'sess-s5');
    assert.equal(binanceState.shortQty, '2.00', 'P0 #1: ADL unwind must preserve CoW 2.00 short and only close remoteShort - otherOwnNetShort = 4.00');
    assert.equal(binanceState.placed.reduce((acc, o) => acc + Number(o.quantity), 0), 4);
    assert.ok(alerts.some(a => /ADL/.test(a.text)), 'ADL deficit must emit apyx-fault alert');

    // P1-7: busy_inflight during active hedge MUST NOT clear pre-existing l205BlockedReason!
    binanceState.longQty = '1.00'; // inject external long -> sets l205BlockedReason
    nowMs += 30_000;
    await engine.maintenanceTick();
    assert.ok(engine.stateView().binance.externalConflict?.includes('多头'), 'must detect external long');
    binanceState.longQty = '0';
    // Hold coordinator hedge queue busy while maintenanceTick refreshes L205
    let releaseQueue!: () => void;
    const queueGate = new Promise<void>(r => { releaseQueue = r; });
    let queueEnteredResolve!: () => void;
    const queueEntered = new Promise<void>(r => { queueEnteredResolve = r; });
    const holdTask = sharedCoordinator.enqueueHedge(BINANCE_ACCOUNT_KEY, 'cow', async () => {
      queueEnteredResolve();
      await queueGate;
    });
    await queueEntered;
    nowMs += 30_000;
    await engine.maintenanceTick();
    assert.ok(engine.stateView().binance.externalConflict !== null, 'P1-7: busy_inflight MUST NOT clear pre-existing l205BlockedReason');
    releaseQueue();
    await holdTask;
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // ---- 4) Phase 1 A2: apyUSD/apxUSD zero-STRC market opens & exits with zero Binance dependency ----
  const apxDir = tempDir('apyx-fl-a2-market-');
  FakeWebSocket.instances = [];
  const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
  const apxChain = defaultMockChain({
    blockNumber: 26_650_000,
    overrideMarketId: apxMarketId,
    overrideLoanToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.loanToken,
    overrideLoanDecimals: 18,
    overrideLltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxTotalDebt: 500_000n * 10n ** 18n,
      maxDebtIncreasePerTx: 500_000n * 10n ** 18n,
      maxEquityPerTx: 100_000n * 10n ** 18n,
      maxLtvBps: 8500,
      emergencyLtvBps: 8800,
    },
    remainingEquityBudget: 500_000n * 10n ** 18n,
    oraclePrice: 1_450_000_000_000_000_000_000_000_000_000_000_000n, // 1.45e36 (18->18 oracle)
    usdcBalance: 50_000n * 10n ** 18n,
    morphoAvailableUsdc: 500_000n * 10n ** 18n,
  });
  let apxSnap = makeSnapshot({
    now: nowMs,
    blockNumber: 26_650_000,
    cappedCr: 0.99,
    vaultRate: 1.45,
    apyInApx: 1.35, // ~6.9% discount relative to 1.45 vaultRate (apyUSD/apxUSD)
    strcMark: null, // NO STRC feed at all!
    includeApyApxMarket: true,
  });
  const apxEngine = new ApyxFlashLoopEngine({
    dataDir: apxDir,
    getMonitorSnapshot: () => apxSnap,
    // Deliberately NO Binance configured!
    createRpcClient: () => makeFakeRpc(apxChain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const parsed = new URL(url);
        const isOpen = parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase();
        const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
        // Open: 1 apxUSD -> 1/1.35 apyUSD; Close: 1 apyUSD -> 1.44 apxUSD
        const destAmount = isOpen ? (amtIn * 100n) / 135n : (amtIn * 144n) / 100n;
        return new Response(JSON.stringify({
          priceRoute: {
            destAmount: destAmount.toString(),
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
            gasCost: '500000',
            bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api.paraswap.io/transactions/1')) {
        const txReq = JSON.parse(String(init?.body ?? '{}')) as {
          srcToken?: string;
          destToken?: string;
          srcAmount?: string;
          receiver?: string;
          userAddress?: string;
          priceRoute?: { destAmount?: string };
        };
        return new Response(JSON.stringify({
          to: FLASH_LOOP_CONTRACTS.paraswapV62,
          value: '0',
          data: encodeMockParaswapExactIn({
            srcToken: txReq.srcToken ?? APYX_CONTRACTS.apxUsd,
            destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
            fromAmount: BigInt(txReq.srcAmount ?? '1'),
            toAmount: BigInt(txReq.priceRoute?.destAmount ?? '1'),
            beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
          }),
          gas: '500000',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return makeRouterAndBuilderFetch({
        paraswapOpenOut: 1n,
        pendleOpenOut: 1n,
        paraswapCloseOut: 1n,
        pendleCloseOut: 1n,
      })(input, init);
    }) as typeof fetch,
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await apxEngine.setupWallet({
      ...BASE_WALLET,
      marketId: apxMarketId,
      wsRpcUrl: 'ws://127.0.0.1:8546',
    });
    await apxEngine.saveConfig({
      requestId: 'a2-cfg-1',
      expectedRevision: 1,
      config: {
        ...singleRung(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 5 }),
        marketKey: 'apyusd-apxusd',
        targetExitCrRatioPct: 98.5,
        enableBinanceHedge: false,
      },
    }, 'sess-a2');
    const viewBefore = apxEngine.stateView();
    assert.equal(viewBefore.morpho.marketKey, 'apyusd-apxusd');
    assert.equal(viewBefore.morpho.loanSymbol, 'apxUSD');
    assert.equal(viewBefore.morpho.requiresStrcHedge, false);
    assert.equal(viewBefore.blockers.some(b => /Binance|CR/.test(b)), false, 'apyUSD/apxUSD must have zero Binance/CR blockers');

    await apxEngine.start({ requestId: 'a2-start-1', mode: 'observe', expectedRevision: 2 }, 'sess-a2');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_650_001, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => apxEngine.stateView().activePositions.length === 1);
    const a2Pos = apxEngine.stateView().activePositions[0]!;
    assert.equal(a2Pos.marketKey, 'apyusd-apxusd');
    assert.equal(a2Pos.hedgeQty, '0', 'apyUSD/apxUSD zero-STRC pool must place zero STRC hedges');
    assert.equal(a2Pos.status, 'hedged');
  } finally {
    await apxEngine.drain();
    rmSync(apxDir, { recursive: true, force: true });
  }
});

// ============================================================================
// #44 R3 独立审查二轮回归测试集（覆盖全部 3 P0 / 7 P1 / 5 P2 / 1 P3）
// ============================================================================

test('R3 #44 [P0-1]: deloop & operator_repay reorg roll back local ledger accurately on finalized negation', async () => {
  const dir = tempDir('apyx-fl-r44-p01-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_700_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 20,
    operatorNonce: 20,
    nonceAtBlock: (b: number) => (b >= blk ? 21 : 20),
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 8_000n * 1_000_000n,
    borrowShares: 8_000n * 1_000_000n,
    usdcBalance: 5_000n * 1_000_000n,
    ltvBps: 5_600n,
    healthFactor1e4: 15_000n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    const posCol = 10_000n * 10n ** 18n;
    const posDebt = 8_000n * 1_000_000n;
    engine.store.insertPosition({
      id: 'pos-r44-p01-deloop',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: posDebt.toString(),
      collateralApyRaw: posCol.toString(),
      borrowSharesRaw: posDebt.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '11'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    // ---- 1) operator_repay tip_confirmed -> finalized replaced rolls back borrowSharesRaw & repaidDebtUsdcRaw ----
    const repayHash = '0x' + 'b1'.repeat(32);
    const repayOldBh = '0x' + 'c1'.repeat(32);
    engine.store.insertTx({
      id: 'tx-r44-repay',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      txHash: repayHash,
      nonce: 20,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: -2_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'operator_repay',
        repayAssetsRaw: (2_000n * 1_000_000n).toString(),
        repaySharesRaw: (2_000n * 1_000_000n).toString(),
        maxAssetsInRaw: (5_000n * 1_000_000n).toString(),
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
        preDebtUsdcRaw: posDebt.toString(),
        preBorrowSharesRaw: posDebt.toString(),
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    chain.blockHashes.set(blk, repayOldBh);
    chain.operatorNonce = 21;
    chain.debtUsdc = 6_000n * 1_000_000n;
    chain.borrowShares = 6_000n * 1_000_000n;
    chain.receipts.set(repayHash, {
      transactionHash: repayHash,
      from: OP_ADDR,
      nonce: '0x14',
      blockNumber: `0x${blk.toString(16)}`,
      blockHash: repayOldBh,
      status: '0x1',
      logs: operatorRepayLogs(2_000n * 10n ** 6n, 2_000n * 10n ** 6n),
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx('tx-r44-repay')?.finalityState, 'tip_confirmed');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.borrowSharesRaw, (6_000n * 1_000_000n).toString());
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.repaidDebtUsdcRaw, (2_000n * 1_000_000n).toString());

    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.realizedPnlUsdc, -2_000);
    // Finalized reorg replaces nonce 20 with another tx -> MUST restore original borrowSharesRaw & repaidDebtUsdcRaw!
    const repRepayHash = '0x' + 'b2'.repeat(32);
    const repRepayBh = '0x' + 'c2'.repeat(32);
    chain.receipts.delete(repayHash);
    chain.blockHashes.set(blk, repRepayBh);
    chain.receipts.set(repRepayHash, {
      transactionHash: repRepayHash,
      from: OP_ADDR,
      nonce: '0x14',
      blockNumber: `0x${blk.toString(16)}`,
      blockHash: repRepayBh,
      status: '0x1',
    });
    chain.debtUsdc = posDebt;
    chain.borrowShares = posDebt;
    chain.blockNumber = blk + 5;
    chain.finalizedBlockNumber = blk + 5;
    chain.nonceAtBlock = (b: number) => (b >= blk ? 21 : 20);
    await engine.maintenanceTick();
    if (engine.store.getTx('tx-r44-repay')?.finalityState !== 'reorged') {
      await engine.maintenanceTick();
    }
    assert.equal(engine.store.getTx('tx-r44-repay')?.finalityState, 'reorged');
    assert.equal(engine.store.getTx('tx-r44-repay')?.status, 'replaced');
    const afterRepayReorg = engine.store.getPosition('pos-r44-p01-deloop')!;
    assert.equal(afterRepayReorg.status, 'attention');
    assert.equal(afterRepayReorg.borrowSharesRaw, posDebt.toString(), 'operator_repay reorg must roll back borrowSharesRaw');
    assert.equal(afterRepayReorg.repaidDebtUsdcRaw, '0', 'operator_repay reorg must roll back repaidDebtUsdcRaw');

    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.realizedPnlUsdc, null, 'orphaned cash repayment must restore the previous cash flow');

    // ---- 2) deloop tip_confirmed (closes position) -> finalized replaced rolls back closedCollateral/repaid/borrowShares/closedAt ----
    engine.store.updatePosition({ ...afterRepayReorg, status: 'hedged', attentionReason: null, updatedAt: nowMs });
    const blk2 = blk + 10;
    const deloopHash = '0x' + 'd1'.repeat(32);
    const deloopOldBh = '0x' + 'e1'.repeat(32);
    engine.store.insertTx({
      id: 'tx-r44-deloop',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r44-p01-deloop',
      status: 'inflight',
      txHash: deloopHash,
      nonce: 21,
      targetBlock: blk2,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: -8_000,
      apyDelta: -10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk2 + 2,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r44-p01-deloop',
        targetPositionIds: ['pos-r44-p01-deloop'],
        closeAll: true,
        repaySharesRaw: posDebt.toString(),
        withdrawApyRaw: posCol.toString(),
        minUsdcOutRaw: (13_000n * 1_000_000n).toString(),
        routerMode: 'paraswap',
        enableBinanceHedge: false,
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
        preCollateralApyRaw: posCol.toString(),
        preDebtUsdcRaw: posDebt.toString(),
        preBorrowSharesRaw: posDebt.toString(),
      }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    chain.blockNumber = blk2;
    chain.finalizedBlockNumber = blk2 - 3;
    chain.blockHashes.set(blk2, deloopOldBh);
    chain.operatorNonce = 22;
    chain.nonceAtBlock = (b: number) => (b >= blk2 ? 22 : 21);
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.receipts.set(deloopHash, {
      transactionHash: deloopHash,
      from: OP_ADDR,
      nonce: '0x15',
      blockNumber: `0x${blk2.toString(16)}`,
      blockHash: deloopOldBh,
      status: '0x1',
      logs: deloopLogs(posCol, posDebt, posDebt, posDebt),
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx('tx-r44-deloop')?.finalityState, 'tip_confirmed');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.status, 'unwinding', 'P0-2: deloop tip_confirmed must stay unwinding until finalized');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.closedCollateralApyRaw, posCol.toString());
    await assert.rejects(
      () => engine.resetWallet({ confirm: VAULT_ADDR }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'active_live_state',
    );

    // Finalized reorg negates deloop -> must resurrect position from closed -> attention & restore pre-deloop collateral/debt/shares!
    const repDeloopHash = '0x' + 'd2'.repeat(32);
    const repDeloopBh = '0x' + 'e2'.repeat(32);
    chain.receipts.delete(deloopHash);
    chain.blockHashes.set(blk2, repDeloopBh);
    chain.receipts.set(repDeloopHash, {
      transactionHash: repDeloopHash,
      from: OP_ADDR,
      nonce: '0x15',
      blockNumber: `0x${blk2.toString(16)}`,
      blockHash: repDeloopBh,
      status: '0x1',
    });
    chain.collateralApy = posCol;
    chain.debtUsdc = posDebt;
    chain.borrowShares = posDebt;
    chain.blockNumber = blk2 + 5;
    chain.finalizedBlockNumber = blk2 + 5;
    chain.nonceAtBlock = (b: number) => (b >= blk2 ? 22 : 21);
    await engine.maintenanceTick();
    if (engine.store.getTx('tx-r44-deloop')?.finalityState !== 'reorged') {
      await engine.maintenanceTick();
    }

    assert.equal(engine.store.getTx('tx-r44-deloop')?.finalityState, 'reorged');
    const afterDeloopReorg = engine.store.getPosition('pos-r44-p01-deloop')!;
    assert.equal(afterDeloopReorg.status, 'attention', 'deloop reorg must pull closed position back to attention');
    assert.equal(afterDeloopReorg.closedCollateralApyRaw, '0', 'deloop reorg must roll back closedCollateralApyRaw');
    assert.equal(afterDeloopReorg.repaidDebtUsdcRaw, '0', 'deloop reorg must roll back repaidDebtUsdcRaw');
    assert.equal(afterDeloopReorg.borrowSharesRaw, posDebt.toString(), 'deloop reorg must roll back borrowSharesRaw');
    assert.equal(afterDeloopReorg.closedAt, null, 'deloop reorg must clear closedAt');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 #44 [P0-2]: multi-position partial de-leverage (emergency binary-split & off-hours) passes positionId:null and allocates pro-rata without false liquidation', async () => {
  const dir = tempDir('apyx-fl-r44-p02-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_710_000;
  const colA = 6_000n * 10n ** 18n;
  const colB = 4_000n * 10n ** 18n;
  const sharesA = 6_000n * 1_000_000n;
  const sharesB = 4_000n * 1_000_000n;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 30,
    collateralApy: colA + colB,
    debtUsdc: sharesA + sharesB,
    borrowShares: sharesA + sharesB,
    usdcBalance: 5_000n * 1_000_000n,
    ltvBps: 8_200n,
    healthFactor1e4: 10_400n, // triggers emergency binary-split via Keeper
  });
  const binanceState: FakeBinanceState = { bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '100.00', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 1n,
    pendleOpenOut: 1n,
    paraswapCloseOut: 7_000n * 1_000_000n,
    pendleCloseOut: 7_200n * 1_000_000n,
    builderCalls,
  });
  let rejectFullClose = true;
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, cappedCr: 0.99, apxBuy: 0.96, strcMark: 100 }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (rejectFullClose && (url.includes('paraswap.io/prices') || url.includes('pendle.finance'))) {
        let amt = 0n;
        if (url.includes('paraswap.io/prices')) {
          amt = BigInt(new URL(url).searchParams.get('amount') ?? '0');
        } else {
          const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: Array<{ amount?: string }> };
          amt = BigInt(body.inputs?.[0]?.amount ?? '0');
        }
        // Reject 100% (10k), allow 50% (5k)
        if (amt > 6_000n * 10n ** 18n) {
          return new Response(JSON.stringify({ error: 'too big' }), { status: 400 });
        }
      }
      return baseFetch(input, init);
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    const seedPos = (id: string, col: bigint, debt: bigint, hedgeQty: string) => engine.store.insertPosition({
      id,
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      equityUsdc: 2_000,
      debtUsdc: Number(debt / 1_000_000n),
      collateralApy: Number(col / 10n ** 18n),
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt.toString(),
      collateralApyRaw: col.toString(),
      borrowSharesRaw: debt.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: `0x${id.replace(/[^a-f0-9]/g, 'a').padEnd(64, '1').slice(0, 64)}`,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: hedgeQty,
      hedgeQty,
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    seedPos('pos-multi-a', colA, sharesA, '60.00');
    seedPos('pos-multi-b', colB, sharesB, '40.00');

    const started = await engine.start({
      requestId: 'r44-p02-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-p02');
    await engine.pause({ requestId: 'r44-p02-pause', expectedSessionId: started.sessionId! }, 'sess-r44-p02');
    // Set idle USDC to 0 AFTER start/pause so Keeper bypasses operatorRepay and hits 50% binary-split deloop!
    chain.usdcBalance = 0n;
    chain.blockNumber += 1;

    // Keeper fires 50% binary-split de-leverage across both positions
    await engine.maintenanceTick();
    const deloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight');
    assert.ok(deloopTx, 'Keeper must submit 50% binary-split deloop');
    assert.equal(deloopTx.positionId, null, 'P0-2: whole-vault partial deloop MUST pass positionId === null');
    const dCtx = JSON.parse(deloopTx.contextJson ?? '{}') as { targetPositionIds?: string[]; withdrawApyRaw?: string };
    assert.deepEqual(new Set(dCtx.targetPositionIds), new Set(['pos-multi-a', 'pos-multi-b']), 'both active positions must be targeted');
    assert.equal(dCtx.withdrawApyRaw, (5_000n * 10n ** 18n).toString());

    // Confirm 50% withdrawal on-chain & finalize -> verify 60/40 pro-rata split & ZERO false Morpho liquidation!
    const confirmBlk = chain.blockNumber + 1;
    const confirmBh = '0x' + 'a9'.repeat(32);
    chain.blockNumber = confirmBlk;
    chain.finalizedBlockNumber = confirmBlk;
    chain.blockHashes.set(confirmBlk, confirmBh);
    chain.operatorNonce = 31;
    chain.collateralApy = 5_000n * 10n ** 18n;
    chain.debtUsdc = 5_000n * 1_000_000n;
    chain.borrowShares = 5_000n * 1_000_000n;
    chain.ltvBps = 6_000n;
    chain.healthFactor1e4 = 14_000n;
    chain.receipts.set(deloopTx.txHash, {
      transactionHash: deloopTx.txHash,
      from: OP_ADDR,
      nonce: `0x${deloopTx.nonce.toString(16)}`,
      blockNumber: `0x${confirmBlk.toString(16)}`,
      blockHash: confirmBh,
      status: '0x1',
      logs: deloopLogs(5_000n * 10n ** 18n, 5_000n * 10n ** 6n, 5_000n * 10n ** 6n, 5_500n * 10n ** 6n, JSON.parse(deloopTx.contextJson!).routerAddress),
    });
    await engine.maintenanceTick();
    // Next tick runs reconcileOnchainPositionConservation after finalized
    chain.blockNumber = confirmBlk + 1;
    chain.finalizedBlockNumber = confirmBlk + 1;
    await engine.maintenanceTick();

    const posA = engine.store.getPosition('pos-multi-a')!;
    const posB = engine.store.getPosition('pos-multi-b')!;
    assert.equal(posA.closedCollateralApyRaw, (3_000n * 10n ** 18n).toString(), 'posA (60%) must absorb 3,000 apyUSD withdrawal');
    assert.equal(posB.closedCollateralApyRaw, (2_000n * 10n ** 18n).toString(), 'posB (40%) must absorb 2,000 apyUSD withdrawal');
    assert.equal(posA.unwoundHedgeQty, '30', 'posA must unwind 50% (30 STRC)');
    assert.equal(posB.unwoundHedgeQty, '20', 'posB must unwind 50% (20 STRC)');
    assert.equal(engine.stateView().status, 'paused', 'P0-2: pro-rata conservation matches on-chain 5,000 apyUSD -> NO false liquidation halt!');

    // Also verify offHoursPreDeLeverage with 2 positions passes positionId: null!
    rejectFullClose = false;
    chain.usdcBalance = 5_000n * 1_000_000n;
    chain.blockNumber += 1;
    await engine.start({
      requestId: 'r44-p02-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-p02');
    // Weekend crash: currentLtv=68% (< emergency 80%), projectedLtv=74% (> offHoursSafe 70%, < emergency 80%)
    // Clear idle USDC so offHoursPreDeLeverage exercises multi-position partial executeDeLoop (zero-slippage idle operatorRepay is covered in P0 #2 tests).
    chain.usdcBalance = 0n;
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    chain.ltvBps = 6_800n;
    chain.healthFactor1e4 = 12_600n;
    const wkCrAtMs = nowMs - 3 * 3_600_000;
    chain.crUpdatedAtSec = BigInt(Math.floor(wkCrAtMs / 1000));
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    const wkSnap = makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: wkCrAtMs,
      strcMark: 80, // ~0.91 live CR -> projected LTV ~73.9% > 70%
      apxBuy: 0.90,
    });
    const ctx = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(wkSnap, 80);
    await (engine as unknown as {
      evaluateActivePositionExits(b: number, c: unknown, sig: AbortSignal, e: number, sid: string | null): Promise<void>;
    }).evaluateActivePositionExits(chain.blockNumber, ctx, new AbortController().signal, (engine as unknown as { controlEpoch: number }).controlEpoch, engine.stateView().sessionId);

    const wkTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight');
    assert.ok(wkTx, 'offHoursPreDeLeverage must emit partial deloop');
    assert.equal(wkTx.positionId, null, 'P0-2: offHoursPreDeLeverage must pass positionId === null for multi-position pro-rata allocation');
    const wkCtx = JSON.parse(wkTx.contextJson ?? '{}') as { targetPositionIds?: string[] };
    assert.deepEqual(new Set(wkCtx.targetPositionIds), new Set(['pos-multi-a', 'pos-multi-b']));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 #44 [P0-3]: Health Factor Keeper strictly isolates observe mode and re-checks stop()/security-halt synchronously before signing', async () => {
  const dir = tempDir('apyx-fl-r44-p03-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_720_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 40,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 8_000n * 1_000_000n,
    borrowShares: 8_000n * 1_000_000n,
    usdcBalance: 4_000n * 1_000_000n,
    ltvBps: 8_400n,
    healthFactor1e4: 10_200n,
  });
  const alerts: Array<{ category: string; text: string }> = [];
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 1n,
      pendleOpenOut: 1n,
      paraswapCloseOut: 13_000n * 1_000_000n,
      pendleCloseOut: 13_100n * 1_000_000n,
      builderCalls,
    }),
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    // ---- 1) observe mode running & paused MUST NEVER sign live txs even with bound wallet & LTV=84% ----
    const obsState = await engine.start({ requestId: 'r44-p03-obs', mode: 'observe', expectedRevision: 1 }, 'sess-r44-p03');
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'P0-3: Keeper MUST NOT sign live tx while mode === observe (running)');
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(alerts.some(a => /观察模式禁止自动签名/.test(a.text)), 'observe mode must still emit urgent alert');

    alerts.length = 0;
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.pause({ requestId: 'r44-p03-obs-pause', expectedSessionId: obsState.sessionId! }, 'sess-r44-p03');
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'P0-3: Keeper MUST NOT sign live tx while mode === observe (paused)');
    assert.equal(chain.sendRawTxCalls, 0);

    // ---- 2) Live paused: concurrent stop() during planFlashLoopOperatorTx MUST block signing synchronously! ----
    const liveState = await engine.start({
      requestId: 'r44-p03-live-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-p03');
    await engine.pause({ requestId: 'r44-p03-live-pause-1', expectedSessionId: liveState.sessionId! }, 'sess-r44-p03');

    let estimateCalls = 0;
    chain.onEstimateGas = () => {
      estimateCalls++;
      // Simulate concurrent stop() arriving during async eth_estimateGas in planFlashLoopOperatorTx!
      (engine as unknown as { status: string }).status = 'stopped';
    };
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.ok(estimateCalls > 0, 'Keeper must have reached planFlashLoopOperatorTx');
    assert.equal(builderCalls.length, 0, 'P0-3: concurrent stop() mid-planning MUST abort before signing operatorRepay/deloop');
    assert.equal(chain.sendRawTxCalls, 0);

    // ---- 3) Live paused: concurrent security halt mid-planning MUST also block executeDeLoop signing! ----
    chain.usdcBalance = 5_000n * 1_000_000n;
    chain.onEstimateGas = undefined;
    const liveState2 = await engine.start({
      requestId: 'r44-p03-live-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-p03');
    await engine.pause({ requestId: 'r44-p03-live-pause-2', expectedSessionId: liveState2.sessionId! }, 'sess-r44-p03');
    chain.usdcBalance = 0n; // force executeDeLoop path after start/pause!
    chain.blockNumber += 1;

    let deloopEstCalls = 0;
    chain.onEstimateGas = () => {
      deloopEstCalls++;
      (engine as unknown as { status: string; haltKind: string; haltReason: string }).status = 'halted';
      (engine as unknown as { status: string; haltKind: string; haltReason: string }).haltKind = 'security';
      (engine as unknown as { status: string; haltKind: string; haltReason: string }).haltReason = '并发安全熔断';
    };
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.ok(deloopEstCalls > 0, 'Keeper must have reached executeDeLoop planning');
    assert.equal(builderCalls.length, 0, 'P0-3: concurrent security halt mid-planning MUST abort executeDeLoop before signing');
    assert.equal(chain.sendRawTxCalls, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Health Factor Keeper：签名前强制重读链上后按新仓位重算，仓位已回到安全区就不再减险', async () => {
  const dir = tempDir('apyx-fl-keeper-reread-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_720_000;
  const risky = { debtUsdc: 8_000n * 1_000_000n, borrowShares: 8_000n * 1_000_000n, ltvBps: 8_400n, healthFactor1e4: 10_200n };
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 40,
    collateralApy: 10_000n * 10n ** 18n,
    usdcBalance: 4_000n * 1_000_000n,
    ...risky,
  });
  const alerts: Array<{ category: string; text: string }> = [];
  const logs: string[] = [];
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 1n,
      pendleOpenOut: 1n,
      paraswapCloseOut: 13_000n * 1_000_000n,
      pendleCloseOut: 13_100n * 1_000_000n,
      builderCalls,
    }),
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: line => { logs.push(String(line)); },
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    const live = await engine.start({
      requestId: 'keeper-reread-live',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-keeper-reread');
    await engine.pause({ requestId: 'keeper-reread-pause', expectedSessionId: live.sessionId! }, 'sess-keeper-reread');
    const cached = (engine as unknown as { onchainStatus: { positionState: { ltvBps: bigint } | null } | null }).onchainStatus;
    assert.equal(cached?.positionState?.ltvBps, 8_400n, '重读前的缓存仍是越线仓位');

    // 1) 守护用缓存判定越线；强制重读时链上已被冷钱包还到安全区 → 不估算、不签名、不广播。
    let estimateCalls = 0;
    let reads = 0;
    chain.onEstimateGas = () => { estimateCalls++; };
    chain.onReadState = () => {
      reads++;
      Object.assign(chain, { debtUsdc: 4_000n * 1_000_000n, borrowShares: 4_000n * 1_000_000n, ltvBps: 4_000n, healthFactor1e4: 21_000n });
    };
    alerts.length = 0;
    await (engine as unknown as { runHealthFactorKeeper(signal: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
    assert.ok(reads > 0, '守护签名前必须重读链上');
    assert.equal(estimateCalls, 0, '重读后不再越线，不得进入减险规划');
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);
    assert.ok(logs.some(line => /重读链上后不再越线/.test(line)), '放弃减险要留日志');
    assert.equal(alerts.some(a => /紧急告警/.test(a.text)), false);

    // 2) 对照：重读后仍然越线时照常进入减险规划（在估算阶段人为停机，避免真的签名）。
    chain.onReadState = undefined;
    Object.assign(chain, risky);
    chain.onEstimateGas = () => {
      estimateCalls++;
      (engine as unknown as { status: string }).status = 'stopped';
    };
    nowMs += 360_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.ok(estimateCalls > 0, '重读后仍越线时必须继续减险');
    assert.equal(builderCalls.length, 0);
    assert.equal(chain.sendRawTxCalls, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 #44 [P1-1 / P1-2 / P1-3 / P1-4]: ops attention keeps Keeper active, apyUSD/apxUSD default 8% opens at 10% discount, MEV-Share maxDiscount + minColOut floor, and cascading 2nd Morpho liquidation', async () => {
  // ---- 1) P1-1: Binance hedge operational failure -> haltKind='ops' -> Keeper STILL executes de-risking! ----
  const dir1 = tempDir('apyx-fl-r44-p11-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_730_000;
  const chain1 = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 50,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 8_000n * 1_000_000n,
    borrowShares: 8_000n * 1_000_000n,
    usdcBalance: 4_000n * 1_000_000n,
    ltvBps: 8_300n,
    healthFactor1e4: 10_300n,
  });
  const binance1: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const baseBinance1 = makeFakeBinance(binance1);
  const failingBinance: VenueConnector = {
    ...baseBinance1,
    async place() { throw new Error('binance margin temporarily insufficient'); },
  };
  const builderCalls1: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const eng1 = new ApyxFlashLoopEngine({
    dataDir: dir1,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain1.blockNumber }),
    binance: failingBinance,
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain1),
    fetchImpl: makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 13_000n * 1_000_000n, pendleCloseOut: 13_000n * 1_000_000n, builderCalls: builderCalls1 }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng1.setupWallet(BASE_WALLET);
    await eng1.start({
      requestId: 'p11-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p11');
    eng1.store.insertPosition({
      id: 'pos-p11-hedge-fail',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      equityUsdc: 2_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (8_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '33'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    // Trigger hedge failure via hedger.hedgePosition
    await (eng1 as unknown as { hedger: { hedgePosition(id: string, cfg: FlashLoopConfig, sig: AbortSignal): Promise<unknown> } }).hedger.hedgePosition(
      'pos-p11-hedge-fail',
      eng1.stateView().config,
      new AbortController().signal,
    );
    await new Promise(r => setTimeout(r, 20));
    assert.equal(eng1.stateView().status, 'halted');
    assert.equal(eng1.stateView().haltKind, 'ops', 'P1-1: Binance hedge operational failure MUST set haltKind=ops (not security)');
    // Because haltKind is ops, Health Factor Keeper MUST still be allowed to execute operatorRepay!
    await eng1.maintenanceTick();
    assert.ok(builderCalls1.length > 0, 'P1-1: Keeper MUST de-risk under ops halt after Binance hedge failure');
    assert.ok(eng1.stateView().recentTxs.some(t => t.kind === 'operator_repay' && t.status === 'inflight'));
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // ---- 2) P1-2: apyUSD/apxUSD default minDiscountPct=8% MUST open cleanly at 10% discount (apyToVaultRatio=0.90 < 0.92) ----
  const dir2 = tempDir('apyx-fl-r44-p12-');
  FakeWebSocket.instances = [];
  const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
  const apxChain = defaultMockChain({
    blockNumber: 26_740_000,
    blockTimestampSec: Math.floor(nowMs / 1000),
    overrideMarketId: apxMarketId,
    overrideLoanToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.loanToken,
    overrideLoanDecimals: 18,
    overrideLltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv,
    oraclePrice: 1_450_000_000_000_000_000_000_000_000_000_000_000n,
    usdcBalance: 50_000n * 10n ** 18n,
    remainingEquityBudget: 100_000n * 10n ** 18n,
    morphoAvailableUsdc: 200_000n * 10n ** 18n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxTotalDebt: 500_000n * 10n ** 18n,
      maxDebtIncreasePerTx: 500_000n * 10n ** 18n,
      maxEquityPerTx: 100_000n * 10n ** 18n,
      maxLtvBps: 8500,
      emergencyLtvBps: 8800,
    },
  });
  // vaultRate=1.45, apyInApx=1.305 => exact 10% discount (apyToVaultRatio = 0.90 < 0.92!)
  const apxSnap = makeSnapshot({ now: nowMs, blockNumber: 26_740_000, vaultRate: 1.45, apyInApx: 1.305, apxBuy: 0.99, strcMark: null, includeApyApxMarket: true });
  const apxEngine = new ApyxFlashLoopEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => apxSnap,
    createRpcClient: () => makeFakeRpc(apxChain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const parsed = new URL(url);
        const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
        const destAmount = (amtIn * 1000n) / 1305n; // exact 10% discount
        return new Response(JSON.stringify({
          priceRoute: {
            destAmount: destAmount.toString(),
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
            gasCost: '500000',
            bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api.paraswap.io/transactions/1')) {
        const txReq = JSON.parse(String(init?.body ?? '{}')) as {
          srcToken?: string;
          destToken?: string;
          srcAmount?: string;
          receiver?: string;
          userAddress?: string;
          priceRoute?: { destAmount?: string };
        };
        return new Response(JSON.stringify({
          to: FLASH_LOOP_CONTRACTS.paraswapV62,
          value: '0',
          data: encodeMockParaswapExactIn({
            srcToken: txReq.srcToken ?? APYX_CONTRACTS.apxUsd,
            destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
            fromAmount: BigInt(txReq.srcAmount ?? '1'),
            toAmount: BigInt(txReq.priceRoute?.destAmount ?? '1'),
            beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
          }),
          gas: '500000',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n })(input, init);
    }) as typeof fetch,
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await apxEngine.setupWallet({ ...BASE_WALLET, marketId: apxMarketId, wsRpcUrl: 'ws://127.0.0.1:8546' });
    await apxEngine.saveConfig({
      requestId: 'p12-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, marketKey: 'apyusd-apxusd', minDiscountPct: 8, enableBinanceHedge: false },
    }, 'sess-p12');
    await apxEngine.start({ requestId: 'p12-start', mode: 'observe', expectedRevision: 2 }, 'sess-p12');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_740_001, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(
      () => apxEngine.stateView().activePositions.length === 1,
      2000,
      () => JSON.stringify({ lastError: apxEngine.stateView().lastError, status: apxEngine.stateView().status, blockers: apxEngine.stateView().blockers }),
    );
    assert.equal(apxEngine.stateView().activePositions[0]?.marketKey, 'apyusd-apxusd', 'P1-2: apyUSD/apxUSD at 10% discount must open cleanly with default minDiscountPct=8%');
  } finally {
    await apxEngine.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // ---- 3) P1-3: MEV-Share Backrun MUST enforce maxDiscountPct AND raise on-chain minColOut to >= minDiscountPct floor ----
  const dir3 = tempDir('apyx-fl-r44-p13-');
  const chain3 = defaultMockChain({ blockNumber: 26_750_000, operatorNonce: 60 });
  const binance3: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls3: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let paraswapOpenOut3 = 7_500n * 10n ** 18n; // ~6.7% discount on $10k (below 8% minDiscountPct)
  let capturedOpenCalldata: string | null = null;
  chain3.onEstimateGas = req => {
    if (req.data && req.to?.toLowerCase() === VAULT_ADDR) capturedOpenCalldata = req.data;
  };
  const eng3 = new ApyxFlashLoopEngine({
    dataDir: dir3,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain3.blockNumber, cappedCr: 0.99, vaultRate: 1.45, apxBuy: 0.925 }),
    binance: makeFakeBinance(binance3),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain3),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      return makeRouterAndBuilderFetch({
        paraswapOpenOut: paraswapOpenOut3,
        pendleOpenOut: paraswapOpenOut3 - 10n * 10n ** 18n,
        paraswapCloseOut: 10_000n * 1_000_000n,
        pendleCloseOut: 10_000n * 1_000_000n,
        builderCalls: builderCalls3,
      })(input, init);
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng3.setupWallet(BASE_WALLET);
    await eng3.saveConfig({
      requestId: 'p13-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, mevShareEnabled: true, minDiscountPct: 8, maxDiscountPct: 22, equityPerTradeUsdc: 2_500 },
    }, 'sess-p13');
    const st3 = await eng3.start({
      requestId: 'p13-start',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p13');
    // 3a) Post-quote discount > maxDiscountPct (e.g. quote outputs 10,500 apyUSD for $10k => ~34% discount > 22%) MUST BE REJECTED even with mevShareHint!
    paraswapOpenOut3 = 10_500n * 10n ** 18n;
    const snap3 = makeSnapshot({ now: nowMs, blockNumber: chain3.blockNumber, cappedCr: 0.99, vaultRate: 1.45, apxBuy: 0.925 });
    const ctx3 = (eng3 as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(snap3, 100);
    await assert.rejects(
      () => (eng3 as unknown as { executeOpenLoop(p: Record<string, unknown>): Promise<unknown> }).executeOpenLoop({
        blockNumber: chain3.blockNumber,
        snap: snap3,
        ctx: ctx3,
        routerPreference: 'auto',
        equityUsdc: 2_500,
        expectedEpoch: (eng3 as unknown as { controlEpoch: number }).controlEpoch,
        expectedSessionId: st3.sessionId,
        signal: new AbortController().signal,
        manual: false,
        mevShareHint: { hash: '0x' + 'ab'.repeat(32), receivedAt: nowMs, logs: [] },
      }),
      /post_quote_discount_rejected|防接飞刀/,
      'P1-3: MEV-Share Backrun MUST NEVER bypass maxDiscountPct',
    );
    assert.equal(builderCalls3.filter(c => c.method === 'POST').length, 0);

    // 3b) Pre-hint discount ~7.9% (< minDiscountPct 8%) -> allowed for Backrun ONLY with on-chain minColOut raised >= minColForMinDiscount18!
    paraswapOpenOut3 = 6_300n * 10n ** 18n;
    capturedOpenCalldata = null;
    await (eng3 as unknown as { executeOpenLoop(p: Record<string, unknown>): Promise<unknown> }).executeOpenLoop({
      blockNumber: chain3.blockNumber,
      snap: snap3,
      ctx: ctx3,
      routerPreference: 'auto',
      equityUsdc: 2_500,
      expectedEpoch: (eng3 as unknown as { controlEpoch: number }).controlEpoch,
      expectedSessionId: st3.sessionId,
      signal: new AbortController().signal,
      manual: false,
      mevShareHint: { hash: '0x' + 'cd'.repeat(32), receivedAt: nowMs, logs: [] },
    });
    assert.ok(capturedOpenCalldata, 'executeFlashLoop calldata must be captured');
    const openTx = eng3.stateView().recentTxs.find(t => t.kind === 'open' && t.status === 'inflight')!;
    assert.ok(openTx);
    const openCtx = JSON.parse(openTx.contextJson ?? '{}') as { equityUsdcRaw: string; flashAmountUsdcRaw: string; minApyOutRaw: string };
    const totalLoan = BigInt(openCtx.equityUsdcRaw) + BigInt(openCtx.flashAmountUsdcRaw);
    // navPrice1e8 = 0.99 * 1.45 * 1e8 = 143_550_000; at 8% discount max price = 143_550_000 * 9200 / 10000
    const navPrice1e8 = (99_000_000n * 1_450_000_000_000_000_000n) / 10n ** 18n;
    const num = totalLoan * (10n ** 20n) * 10_000n;
    const den = navPrice1e8 * 9_200n;
    const expectedFloor = (num + den - 1n) / den;
    assert.ok(
      BigInt(openCtx.minApyOutRaw) >= expectedFloor,
      `P1-3: MEV-Share minColOut (${openCtx.minApyOutRaw}) must be >= BigInt minDiscountPct floor (${expectedFloor})`,
    );
    // Verify encoded 3rd uint256 param of executeFlashLoop(equity, flash, minColOut, ...) equals openCtx.minApyOutRaw
    const decodedMinCol = BigInt('0x' + (capturedOpenCalldata as string).slice(10 + 128, 10 + 192));
    assert.equal(decodedMinCol, BigInt(openCtx.minApyOutRaw), 'on-chain calldata minColOut must enforce BigInt minDiscountPct floor');
  } finally {
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }

  // ---- 4) P1-4: Cascading 2nd Morpho liquidation on already-attention position MUST still flatten remaining STRC short! ----
  const dir4 = tempDir('apyx-fl-r44-p14-');
  const chain4 = defaultMockChain({
    blockNumber: 26_760_000,
    finalizedBlockNumber: 26_760_000,
    collateralApy: 6_000n * 10n ** 18n, // 1st liquidation wiped 4,000 of 10,000 apyUSD
    debtUsdc: 4_000n * 1_000_000n,
    borrowShares: 4_000n * 1_000_000n,
  });
  const binance4: FakeBinanceState = { bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '100.00', longQty: '0', openOrders: [], placed: [] };
  const eng4 = new ApyxFlashLoopEngine({
    dataDir: dir4,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain4.blockNumber }),
    binance: makeFakeBinance(binance4),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain4),
    fetchImpl: makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng4.setupWallet(BASE_WALLET);
    eng4.store.insertPosition({
      id: 'pos-p14-cascade',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      equityUsdc: 2_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (8_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '44'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '100.00',
      hedgeQty: '100.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    // 1st partial liquidation (10k -> 6k): moves position to attention & unwinds 40 STRC
    await eng4.maintenanceTick();
    assert.equal(eng4.store.getPosition('pos-p14-cascade')?.status, 'attention');
    assert.equal(binance4.shortQty, '60.00', '1st partial liquidation must unwind 40 STRC leaving 60 STRC');

    // 2nd cascading liquidation (6k -> 0): position is ALREADY attention, MUST still detect & unwind remaining 60 STRC!
    nowMs += 30_000;
    chain4.blockTimestampSec = Math.floor(nowMs / 1000);
    chain4.blockNumber += 2;
    chain4.finalizedBlockNumber = chain4.blockNumber;
    chain4.collateralApy = 0n;
    chain4.debtUsdc = 0n;
    chain4.borrowShares = 0n;
    await eng4.maintenanceTick();
    assert.equal(binance4.shortQty, '0.00', 'P1-4: 2nd cascading Morpho liquidation on attention position MUST flatten remaining 60 STRC!');
    assert.equal(eng4.store.getPosition('pos-p14-cascade')?.closedCollateralApyRaw, (10_000n * 10n ** 18n).toString());
  } finally {
    await eng4.drain();
    rmSync(dir4, { recursive: true, force: true });
  }
});

test('R3 #44 [P1-5 / P1-6 / P1-7 / P2-1 / P2-2 / P2-4 / P2-5 / P2-6]: 5-block bundle window & pause public_rpc fallback, recovery setRemainingEquityBudget(0), 18d ownerCalldata, /deloop withdrawApy/withdrawApyRaw, unpause state, 0.2% repay buffer, maxEquityPerTx precheck, boot hedging recovery', async () => {
  const dir = tempDir('apyx-fl-r44-p15-p2-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_770_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 70,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 5_000n * 1_000_000n,
    borrowShares: 5_000n * 1_000_000n,
    usdcBalance: 5_000n * 1_000_000n, // exact === debt (NO 0.2% buffer yet!)
    ltvBps: 8_300n,
    healthFactor1e4: 10_300n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let rejectAllBuilders = false;
  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 7_800n * 10n ** 18n,
    pendleOpenOut: 7_700n * 10n ** 18n,
    paraswapCloseOut: 13_000n * 1_000_000n,
    pendleCloseOut: 13_000n * 1_000_000n,
    builderCalls,
  });
  let estimateGasCalls = 0;
  let lastRepayCalldata: string | null = null;
  chain.onEstimateGas = req => {
    estimateGasCalls++;
    if (req.data && req.data.toLowerCase().startsWith(selector('operatorRepay(uint256,uint256,uint256)').toLowerCase())) {
      lastRepayCalldata = req.data;
    }
  };
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrUpdatedAt: 1_799_999_900_000,
      apxBuy: 0.88,
    }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (rejectAllBuilders && (url.includes('flashbots') || url.includes('beaver') || url.includes('titan') || url.includes('rsync') || url.includes('builder'))) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid bundle' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // ---- 1) P2-4: operatorRepay 0.2% interest buffer ----
    const live1 = await engine.start({
      requestId: 'r44-s1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-all');
    await engine.pause({ requestId: 'r44-p1', expectedSessionId: live1.sessionId! }, 'sess-r44-all');
    await engine.maintenanceTick();
    assert.ok(lastRepayCalldata, 'Keeper must call operatorRepay');
    const repayTx1 = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    const repayCtx1 = JSON.parse(repayTx1.contextJson ?? '{}') as { repayAssetsRaw: string; repaySharesRaw: string; bundleEndBlock?: number };
    assert.equal(repayCtx1.repayAssetsRaw, (5_000n * 1_000_000n).toString(), 'P2-4: exact balance===debt (no 0.2% buffer) MUST use repayAssets');
    assert.equal(repayCtx1.repaySharesRaw, '0', 'P2-4: must NOT use repayShares without >=0.2% headroom');
    assert.equal(repayCtx1.bundleEndBlock, repayTx1.targetBlock! + 4, 'P1-5: 5-block bundle must record bundleEndBlock = targetBlock + 4');

    // ---- 2) P1-5a: 5-block bundle operator_repay MUST NOT drop inside blocks targetBlock..bundleEndBlock+2 ----
    nowMs += 30_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber = repayTx1.targetBlock! + 4; // still inside 5-block bundle!
    await engine.maintenanceTick();
    nowMs += 30_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber = repayTx1.targetBlock! + 6; // == bundleEndBlock + 2 (boundary, not >)
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(repayTx1.id)?.status, 'inflight', 'P1-5: 5-block bundle must stay inflight through bundleEndBlock + 2');
    nowMs += 30_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber = repayTx1.targetBlock! + 7; // > bundleEndBlock + 2 (poll 1)
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(repayTx1.id)?.status, 'inflight', '1st poll past bundleEndBlock + 2 stays inflight');
    nowMs += 30_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber = repayTx1.targetBlock! + 8; // > bundleEndBlock + 2 (poll 2)
    // Raise balance >= 100.2% BEFORE poll 2 so the immediate Keeper follow-up in the same tick tests P2-4 full-repay by shares!
    chain.usdcBalance = 5_015n * 1_000_000n; // 100.3% >= 100.2%
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(repayTx1.id)?.status, 'dropped', '2nd spaced poll past bundleEndBlock + 2 cleanly drops');

    // P2-4 positive case: loanBalance >= ceil(debt * 1.002) -> uses repayShares full repay!
    const repayTx2 = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    assert.ok(repayTx2, 'Keeper must submit follow-up operatorRepay once repayTx1 dropped');
    const repayCtx2 = JSON.parse(repayTx2.contextJson ?? '{}') as { repayAssetsRaw: string; repaySharesRaw: string };
    assert.equal(repayCtx2.repayAssetsRaw, '0', 'P2-4: with >=0.2% buffer must pass repayAssets=0');
    assert.equal(repayCtx2.repaySharesRaw, (5_000n * 1_000_000n).toString(), 'P2-4: with >=0.2% buffer must full-repay via repayShares');
    engine.store.updateTx({ ...repayTx2, status: 'dropped', updatedAt: nowMs });

    // ---- 3) P1-5b: vaultEmergencyPause deterministic bundle rejection -> fallback public_rpc persists submitMode='public_rpc' & never bundle-drops ----
    rejectAllBuilders = true;
    await engine.vaultEmergencyPause({ requestId: 'r44-pause-fb', confirmWallet: VAULT_ADDR }, 'sess-r44-all');
    const pauseTx = engine.stateView().recentTxs.find(t => t.kind === 'emergency_pause' && t.status === 'inflight')!;
    assert.ok(pauseTx);
    assert.equal(pauseTx.submitMode, 'public_rpc', 'P1-5: public_rpc fallback MUST persist submitMode=public_rpc in SQLite');
    assert.equal(chain.sendRawTxCalls, 1);
    // Keep pauseTx visible in mempool so this P1-5 subtest verifies no premature bundle-drop (P1-12 RBF is tested separately when mempool returns null)
    chain.txByHash = new Map([[pauseTx.txHash.toLowerCase(), { hash: pauseTx.txHash }]]);
    nowMs += 60_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber += 20;
    await engine.maintenanceTick();
    nowMs += 60_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber += 20;
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(pauseTx.id)?.status, 'inflight', 'P1-5: public_rpc fallback pause tx must NEVER be dropped by bundle expiry');
    rejectAllBuilders = false;

    // ---- 4) P2-2: confirmed emergency_pause followed by on-chain unpause (paused === false at >= block) -> emergencyPauseState === 'none' ----
    engine.store.updateTx({ ...pauseTx, status: 'confirmed', finalityState: 'finalized', blockNumber: chain.blockNumber - 2, updatedAt: nowMs });
    chain.vaultPaused = false;
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    assert.equal(engine.stateView().emergencyPauseState, 'none', 'P2-2: once on-chain paused===false at newer block, emergencyPauseState must reset to none');

    // ---- 5) P1-6: stateReadUnauthorized allows recovery setRemainingEquityBudget(0) (newBudget & newBudgetRaw) and blocks non-zero ----
    chain.vaultOperator = COW_ADDR; // triggers stateReadUnauthorized!
    const recZero = await engine.ownerCalldata({ action: 'setRemainingEquityBudget', expectedBudget: '1000', newBudget: '0' });
    assert.equal(recZero.action, 'setRemainingEquityBudget');
    const recZeroRaw = await engine.ownerCalldata({ action: 'setRemainingEquityBudget', expectedBudgetRaw: '0', newBudgetRaw: '0' });
    assert.equal(recZeroRaw.action, 'setRemainingEquityBudget');
    await assert.rejects(
      () => engine.ownerCalldata({ action: 'setRemainingEquityBudget', expectedBudget: '0', newBudget: '500' }),
      (err: unknown) => (err as { code?: string })?.code === 'operator_mismatch',
      'P1-6: non-zero setRemainingEquityBudget must still be rejected during stateReadUnauthorized',
    );
    chain.vaultOperator = OP_ADDR;

    // ---- 6) P2-5: maxEquityPerTx === 0n rejects early BEFORE eth_estimateGas (zero simConsecutiveReverts) ----
    chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 0n };
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.ltvBps = 0n;
    chain.healthFactor1e4 = 999_999n;
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    const live2 = await engine.start({
      requestId: 'r44-s2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r44-all');
    const estBefore = estimateGasCalls;
    await assert.rejects(
      () => engine.manualTrigger({
        requestId: 'r44-trig-zero-max',
        expectedSessionId: live2.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-r44-all'),
      /maxEquityPerTx|单笔自有本金上限/,
      'P2-5: maxEquityPerTx === 0n must reject early with 409',
    );
    assert.equal(estimateGasCalls, estBefore, 'P2-5: MUST reject before calling eth_estimateGas');
    assert.equal((engine as unknown as { simConsecutiveReverts: number }).simConsecutiveReverts, 0);

    // ---- 7) P2-1: manualDeLoop aligns withdrawApy (human 18d) vs withdrawApyRaw (raw 18d) mutually exclusively ----
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r44-deloop-both',
        confirmWallet: VAULT_ADDR,
        repayShares: '100',
        withdrawApy: '10',
        withdrawApyRaw: '10000000000000000000',
      }, 'sess-r44-all'),
      /互斥/,
    );
    chain.collateralApy = 20_000n * 10n ** 18n;
    chain.debtUsdc = 5_000n * 1_000_000n;
    chain.borrowShares = 5_000n * 1_000_000n;
    chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 100_000n * 1_000_000n };
    await engine.manualDeLoop({
      requestId: 'r44-deloop-human',
      confirmWallet: VAULT_ADDR,
      repayShares: '1000000',
      withdrawApy: '12.5',
    }, 'sess-r44-all');
    const humanDeloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
    const humanCtx = JSON.parse(humanDeloopTx.contextJson ?? '{}') as { withdrawApyRaw?: string };
    assert.equal(humanCtx.withdrawApyRaw, (12_500_000_000_000_000_000n).toString(), 'P2-1: withdrawApy human 12.5 must scale to 12.5e18');
    engine.store.updateTx({ ...humanDeloopTx, status: 'dropped', updatedAt: nowMs });

    await engine.manualDeLoop({
      requestId: 'r44-deloop-raw',
      confirmWallet: VAULT_ADDR,
      repayShares: '1000000',
      withdrawApyRaw: '15000000000000000000',
    }, 'sess-r44-all');
    const rawDeloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
    const rawCtx = JSON.parse(rawDeloopTx.contextJson ?? '{}') as { withdrawApyRaw?: string };
    assert.equal(rawCtx.withdrawApyRaw, '15000000000000000000', 'P2-1: withdrawApyRaw must pass exact raw 18d uint');
    engine.store.updateTx({ ...rawDeloopTx, status: 'dropped', updatedAt: nowMs });

    // ---- 8) P1-7: ownerCalldata on apyUSD/apxUSD (18d) vault passes loanDecimals=18 & loanSymbol='apxUSD' ----
    const apxDir = tempDir('apyx-fl-r44-p17-');
    const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
    const apxChain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      overrideMarketId: apxMarketId,
      overrideLoanToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.loanToken,
      overrideLoanDecimals: 18,
      overrideLltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxTotalDebt: 500_000n * 10n ** 18n,
        maxDebtIncreasePerTx: 500_000n * 10n ** 18n,
        maxEquityPerTx: 100_000n * 10n ** 18n,
        maxLtvBps: 8500,
        emergencyLtvBps: 8800,
      },
    });
    const apxEng = new ApyxFlashLoopEngine({
      dataDir: apxDir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: blk }),
      createRpcClient: () => makeFakeRpc(apxChain),
      fetchImpl: baseFetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await apxEng.setupWallet({ ...BASE_WALLET, marketId: apxMarketId });
      const guardCall = await apxEng.ownerCalldata({ action: 'setGuardConfig', guardConfig: {} });
      assert.match(guardCall.description, /apxUSD/, 'P1-7: 18d apyUSD/apxUSD setGuardConfig description must format with apxUSD');
      assert.doesNotMatch(guardCall.description, /USDC/);
      const repayCall = await apxEng.ownerCalldata({
        action: 'ownerRepay',
        assets: (2_500n * 10n ** 18n).toString(),
        shares: '0',
      });
      assert.match(repayCall.description, /2500(?:\.0+)?\s*apxUSD|2,500.*apxUSD/, 'P1-7: 18d ownerRepay description must format with 18d apxUSD');
    } finally {
      await apxEng.drain();
      rmSync(apxDir, { recursive: true, force: true });
    }

    // ---- 9) P2-6: boot recovery with enableBinanceHedge=false resolves stuck hedging positions ----
    const bootDir = tempDir('apyx-fl-r44-p26-');
    const bootChain = defaultMockChain({ blockNumber: blk, blockTimestampSec: Math.floor(nowMs / 1000), finalizedBlockNumber: blk });
    const seedStore = ApyxFlashLoopStore.openInDir(bootDir);
    seedStore.loadConfig(() => nowMs);
    seedStore.saveConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false }, 1, nowMs);
    seedStore.insertPosition({
      id: 'pos-p26-usdc-hedging',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (4_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '77'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    seedStore.insertPosition({
      id: 'pos-p26-apx-hedging',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: null,
      marketKey: 'apyusd-apxusd',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase(),
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 10n ** 18n).toString(),
      debtUsdcRaw: (4_000n * 10n ** 18n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (4_000n * 10n ** 18n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 1,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '88'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    seedStore.close();

    const bootEng = new ApyxFlashLoopEngine({
      dataDir: bootDir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: blk }),
      createRpcClient: () => makeFakeRpc(bootChain),
      fetchImpl: baseFetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await bootEng.recoverOnBoot(new AbortController().signal);
      assert.equal(bootEng.store.getPosition('pos-p26-usdc-hedging')?.status, 'attention', 'P2-6: hedged-required position with hedge disabled must transition to attention');
      assert.equal(bootEng.store.getPosition('pos-p26-apx-hedging')?.status, 'hedged', 'P2-6: zero-hedge apyusd-apxusd position must promote to hedged');
      await new Promise(r => setTimeout(r, 20));
      assert.equal(bootEng.stateView().status, 'halted');
      assert.equal(bootEng.stateView().haltKind, 'ops');
    } finally {
      await bootEng.drain();
      rmSync(bootDir, { recursive: true, force: true });
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// v0.206.0 R3 Remediation Regression Suite (P0 #1, P0 #2, P1 #1, P1 #4, P1 #8, All 8 P2s)
// ============================================================================

function makeJsonRpcFetchFromChain(
  chain: MockChainState,
  override?: (url: string, method: string, params: unknown[]) => Promise<Response | null> | Response | null,
): typeof fetch {
  const fakeRpc = makeFakeRpc(chain);
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const parsed = rawBody ? JSON.parse(rawBody) as unknown : null;
    if (Array.isArray(parsed)) {
      if (override && parsed.length > 0) {
        const first = parsed[0] as { method: string; params?: unknown[] };
        const probe = await override(url, first.method, first.params ?? []);
        if (probe && !probe.ok) return probe;
      }
      const results = await Promise.all(parsed.map(async (item: { id?: unknown; method: string; params?: unknown[] }) => {
        if (override) {
          const ov = await override(url, item.method, item.params ?? []);
          if (ov) {
            if (!ov.ok) throw new Error(`HTTP ${ov.status}`);
            const j = await ov.json() as Record<string, unknown>;
            return { ...j, id: item.id ?? 1 };
          }
        }
        try {
          const result = await fakeRpc.request(item.method, item.params ?? []);
          return { jsonrpc: '2.0', id: item.id ?? 1, result };
        } catch (err) {
          const code = err instanceof RpcError ? err.code : -32000;
          const message = err instanceof Error ? err.message : String(err);
          return { jsonrpc: '2.0', id: item.id ?? 1, error: { code, message } };
        }
      }));
      return new Response(JSON.stringify(results), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const req = parsed as { id?: unknown; method: string; params?: unknown[] };
    if (override) {
      const ov = await override(url, req.method, req.params ?? []);
      if (ov) return ov;
    }
    try {
      const result = await fakeRpc.request(req.method, req.params ?? []);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id ?? 1, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : -32000;
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id ?? 1, error: { code, message } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
  }) as typeof fetch;
}

test('v0.206.0 [P0 #1]: shared Binance account ADL preserves CoW short via max(0, remoteShort - otherOwnNetShort)', async () => {
  const dir = tempDir('apyx-fl-v206-p01-');
  const nowMs = 1_800_000_000_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const sharedCoordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
  // CoW owns 10.00 STRC short on the same Binance account
  sharedCoordinator.registerParticipant({
    engineId: 'cow',
    accountKey: () => BINANCE_ACCOUNT_KEY,
    readLedger: () => ({
      hasUnknownBinding: false,
      hasAttention: false,
      ownNetShort: '10.00',
      ledgerError: null,
      unsettledOrders: [],
      inFlightCount: 0,
      activeOnAccount: true,
    }),
    isExternallyBusy: () => true,
  });

  const chain = defaultMockChain({ blockNumber: 26_800_000 });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '12.00', // CoW(10) + FlashLoop(10) = 20, ADL reduced 8 -> remoteShort = 12
    longQty: '0',
    openOrders: [],
    placed: [],
  };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    l205Coordinator: sharedCoordinator,
    createRpcClient: () => makeFakeRpc(chain),
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    engine.store.insertPosition({
      id: 'pos-p01-adl-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: (5_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: (4_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'a1'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: null,
    });

    await engine.manualDeLoop({
      requestId: 'p01-adl-1',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-p01-adl-1',
      forceCloseShortOnly: true,
    }, 'sess-p01');

    assert.equal(binanceState.shortQty, '10.00', 'P0 #1: Flash-Loop MUST close ONLY 12 - 10 = 2.00, preserving CoW 10.00 short intact');
    assert.equal(binanceState.placed.reduce((acc, o) => acc + Number(o.quantity), 0), 2);
    assert.ok(alerts.some(a => /ADL/.test(a.text)), 'P0 #1: ADL cap must emit apyx-fault alert');
    assert.equal(engine.store.getPosition('pos-p01-adl-1')?.status, 'attention', 'unclosed ADL deficit must leave position in attention for reconciliation');

    // Case 2: remoteShort (8.00) <= CoW otherOwnNetShort (10.00) -> Flash-Loop cap = 0 (MUST NOT touch remoteShort!)
    engine.store.updatePosition({ ...engine.store.getPosition('pos-p01-adl-1')!, status: 'closed', closedAt: nowMs });
    binanceState.shortQty = '8.00';
    binanceState.placed.length = 0;
    engine.store.insertPosition({
      id: 'pos-p01-adl-2',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: (5_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: (4_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'a2'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
      closedAt: null,
    });
    await engine.manualDeLoop({
      requestId: 'p01-adl-2',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-p01-adl-2',
      forceCloseShortOnly: true,
    }, 'sess-p01');

    assert.equal(binanceState.shortQty, '8.00', 'P0 #1: when remoteShort <= otherOwnNetShort, Flash-Loop MUST close 0');
    assert.equal(binanceState.placed.length, 0);
    assert.equal(engine.store.getPosition('pos-p01-adl-2')?.status, 'attention');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 [P0 #2]: off-hours de-leveraging genuinely lowers LTV below cap (no 2nd-block retrigger), prioritizes zero-slippage idle repay, syncs open LTV cap, and ignores stale feed RPC', async () => {
  // (i) Pure BigInt math invariants matching MorphoLoopVault._runDeLoop
  const col0 = 10_000n * 10n ** 18n;
  const debt0 = 8_900n * 1_000_000n;
  const shares0 = 8_000n * 1_000_000n * 1_000_000n;
  const oracle24 = 1_435_500_000_000_000_000_000_000n; // 0.99 * 1.45 * 1e24
  const plan = planDeLeverageToTargetLtv({
    collateralRaw: col0,
    debtRaw: debt0,
    borrowSharesRaw: shares0,
    morphoOraclePrice: oracle24,
    cappedCr: 0.99,
    projectionAnchorCr: 0.8316, // STRC -20% => projectedLtv ~73.81% > 58%
    targetLtvBps: 5_500,
    estimatedSellPrice1e8: 115_830_000n, // 0.81 * 1.43 = 1.1583 USDC/apyUSD
    loanDecimals: 6,
    maxSlippageBps: 80,
    idleLoanBalanceRaw: 0n,
  });
  assert.equal(plan.alreadySafe, false);
  assert.equal(plan.closeAll, false);
  assert.ok(plan.withdrawCollateralRaw > 0n && plan.withdrawCollateralRaw < col0);
  assert.ok(plan.repaySharesRaw > 0n && plan.repaySharesRaw <= shares0);
  // Key invariant: repay ratio MUST strictly exceed collateral-withdraw ratio (otherwise LTV stays unchanged!)
  assert.ok(
    plan.repaySharesRaw * col0 > plan.withdrawCollateralRaw * shares0,
    'P0 #2 math: repayShares/borrowShares MUST strictly exceed withdrawCol/collateral',
  );
  // MorphoLoopVault._runDeLoop strictlyReducedDebtAndLtv: afterDebt * beforeCol < beforeDebt * afterCol
  const afterDebtMath = debt0 - (debt0 * plan.repaySharesRaw) / shares0;
  const afterColMath = col0 - plan.withdrawCollateralRaw;
  assert.ok(afterDebtMath * col0 < debt0 * afterColMath, 'MorphoLoopVault strictlyReducedDebtAndLtv invariant must hold');
  assert.ok(plan.expectedPostProjectedLtvBps <= 5_500, `expectedPostProjectedLtvBps=${plan.expectedPostProjectedLtvBps} must be <= 5500`);

  const safeFull = computeSafeRepaySharesFromMinOut({ minLoanOutRaw: 9_000n * 1_000_000n, debtRaw: debt0, borrowSharesRaw: shares0 });
  assert.equal(safeFull.fullDebtRepay, true);
  assert.equal(safeFull.repaySharesRaw, shares0);
  const safePart = computeSafeRepaySharesFromMinOut({ minLoanOutRaw: 4_000n * 1_000_000n, debtRaw: debt0, borrowSharesRaw: shares0 });
  assert.equal(safePart.fullDebtRepay, false);
  assert.ok(safePart.repaySharesRaw > 0n && safePart.repaySharesRaw < shares0);

  // (ii) Engine test with zero idle USDC: block 1 drops projectedLtv < 58%, block 2 does NOT re-trigger!
  const dir = tempDir('apyx-fl-v206-p02-');
  FakeWebSocket.instances = [];
  let nowMs = 1_800_000_000_000;
  const weekendCrAtMs = nowMs - 3 * 3_600_000;
  const chain = defaultMockChain({
    blockNumber: 26_810_000,
    finalizedBlockNumber: 26_809_990,
    blockTimestampSec: Math.floor(nowMs / 1000),
    crUpdatedAtSec: BigInt(Math.floor(weekendCrAtMs / 1000)),
    collateralApy: col0,
    debtUsdc: debt0,
    borrowShares: shares0,
    ltvBps: 6_200n,
    healthFactor1e4: 13_870n,
    usdcBalance: 5_000n * 1_000_000n,
  });
  let snap = makeSnapshot({
    now: nowMs,
    blockNumber: chain.blockNumber,
    cappedCr: 0.99,
    cappedCrOffHours: true,
    cappedCrUpdatedAt: weekendCrAtMs,
    cappedCrSampleFresh: true,
    cappedCrState: 'off_hours',
    strcOracleUsd: 100,
    strcMark: 80,
    apxBuy: 0.82,
    apxSell: 0.81,
    apyInApx: 1.43,
  });
  const binanceState: FakeBinanceState = { bid: '79.90', ask: '80.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  let capturedDeLoopData: string | null = null;
  chain.onEstimateGas = req => {
    if (req.data && req.to?.toLowerCase() === VAULT_ADDR) capturedDeLoopData = req.data;
  };
  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 6_200n * 10n ** 18n,
    pendleOpenOut: 6_100n * 10n ** 18n,
    paraswapCloseOut: 1n,
    pendleCloseOut: 1n,
    builderCalls,
  });
  // Dynamic proportional close quote at 1.1583 USDC/apyUSD so swap proceeds match withdrawCol realistically
  const dynamicCloseFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const parsed = new URL(url);
      if (parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.apyUsd.toLowerCase()) {
        const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
        const outUsdc6 = (amtIn * 1_158_300n) / 10n ** 18n;
        return new Response(JSON.stringify({
          priceRoute: {
            destAmount: outUsdc6.toString(),
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
            gasCost: '700000',
            bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (url.startsWith('https://api-v2.pendle.finance/core/v3/sdk/1/convert')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: Array<{ token?: string; amount?: string }>; outputs?: string[] };
      if (body.inputs?.[0]?.token?.toLowerCase() === APYX_CONTRACTS.apyUsd.toLowerCase()) {
        const amtIn = BigInt(body.inputs[0].amount ?? '0');
        const outUsdc6 = (amtIn * 1_150_000n) / 10n ** 18n;
        return new Response(JSON.stringify({
          action: 'pendle-swap',
          routes: [{
            tx: {
              to: FLASH_LOOP_CONTRACTS.pendleV4,
              data: encodeMockPendleSwapTokens({
                tokenIn: APYX_CONTRACTS.apyUsd,
                tokenOut: APYX_CONTRACTS.usdc,
                amountIn: amtIn,
                minOut: outUsdc6,
              }),
              value: '0',
            },
            outputs: [{ token: APYX_CONTRACTS.usdc, amount: outUsdc6.toString() }],
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: dynamicCloseFetch,
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
    engine.store.insertPosition({
      id: 'pos-p02-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 4_000,
      debtUsdc: 8_900,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt0.toString(),
      collateralApyRaw: col0.toString(),
      borrowSharesRaw: shares0.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'b1'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    await engine.start({
      requestId: 'p02-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p02');

    // (iv) Open gate MUST sync LTV cap to offHoursMaxSafeLtvPct (58%) & block reopening while projectedLtv >= 58%
    // Test with flat STRC ($100, liveEstimatedCr = 0.99 >= minCappedCr) so anchor is active during off-hours!
    const crashSnap = snap;
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: weekendCrAtMs,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcOracleUsd: 100,
      strcMark: 100,
      apxBuy: 0.85,
    });
    const prevBid = binanceState.bid;
    const prevAsk = binanceState.ask;
    binanceState.bid = '99.90';
    binanceState.ask = '100.10';
    await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
    const flatOffCtx = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): { realAnchorLtvCapBps: number | null; offHours: boolean; projectedLtvPct: number | null } }).deriveMarketContext(snap, 100);
    assert.equal(flatOffCtx.offHours, true);
    assert.equal(flatOffCtx.realAnchorLtvCapBps, 5_800, 'P0 #2(b): flat STRC off-hours must clamp open LTV cap to 5800 (not 6500)');
    const previewOff = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
    assert.ok(
      previewOff.sizing && previewOff.sizing.targetOracleLtvCapBps <= 5_800,
      `P0 #2(b): offHours quotePreview LTV cap (${previewOff.sizing?.targetOracleLtvCapBps}) must respect offHoursMaxSafeLtvPct`,
    );
    // Existing position with projectedLtv >= 58% blocks new open with off_hours_ltv_exceeded
    const openGate = (engine as unknown as {
      checkOpenSafetyGates(s: ApyxSnapshotView, sf: boolean, c: unknown, t: number, o: { checkOpportunity: boolean }): { ok: boolean; code?: string };
    }).checkOpenSafetyGates(snap, true, flatOffCtx, nowMs, { checkOpportunity: false });
    assert.equal(openGate.ok, false);
    assert.equal(openGate.code, 'off_hours_ltv_exceeded', 'P0 #2(b): open gate must reject when projectedLtvPct >= offHoursMaxSafeLtvPct');
    // Restore weekend STRC crash snapshot ($80 -> projectedLtvPct ~73.81% > 58%)
    binanceState.bid = prevBid;
    binanceState.ask = prevAsk;
    snap = crashSnap;
    await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);

    // Clear idle USDC to test swap-backed executeDeLoop lowering LTV on Block 1 -> no retrigger on Block 2!
    chain.usdcBalance = 0n;
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    chain.blockNumber = 26_810_001;
    ws.pushBlock(26_810_001, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'deloop' && t.status === 'inflight'));
    const deloopTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
    const deloopCtx = JSON.parse(deloopTx.contextJson ?? '{}') as { closeAll: boolean; withdrawApyRaw: string; repaySharesRaw: string };
    assert.equal(deloopCtx.closeAll, false);
    const wdCol = BigInt(deloopCtx.withdrawApyRaw);
    const repShares = BigInt(deloopCtx.repaySharesRaw);
    assert.ok(repShares * col0 > wdCol * shares0, 'P0 #2(a): submitted deloop repayShares ratio MUST exceed withdrawCol ratio');
    assert.ok(capturedDeLoopData, 'executeDeLoop calldata must be captured');

    // Simulate block 1 confirming on-chain with exact MorphoLoopVault._runDeLoop state transition!
    const repaidUsdc = (debt0 * repShares) / shares0;
    chain.collateralApy = col0 - wdCol;
    chain.debtUsdc = debt0 - repaidUsdc;
    chain.borrowShares = shares0 - repShares;
    const market = chain.morphoMarket!;
    market.totalBorrowAssets -= repaidUsdc;
    market.totalBorrowShares -= repShares;
    // Morpho oracleScale = 36 + loanDecimals - collateralDecimals; loanRaw / collateralValueRaw uses 1e36.
    const currentLtvBps = () => chain.debtUsdc * 10n ** 36n * 10_000n / (chain.collateralApy * chain.oraclePrice);
    chain.ltvBps = currentLtvBps();
    chain.operatorNonce += 1;
    const confirmBlk = 26_810_002;
    const confirmHash = '0x' + 'b2'.repeat(32);
    chain.blockNumber = confirmBlk;
    chain.finalizedBlockNumber = confirmBlk;
    chain.blockHashes.set(confirmBlk, confirmHash);
    chain.receipts.set(deloopTx.txHash!, {
      transactionHash: deloopTx.txHash,
      status: '0x1',
      blockNumber: `0x${confirmBlk.toString(16)}`,
      blockHash: confirmHash,
      gasUsed: '0x90000',
      effectiveGasPrice: '0x3b9aca00',
      logs: deloopLogs(wdCol, repaidUsdc, repShares, repaidUsdc, JSON.parse(deloopTx.contextJson!).routerAddress),

    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(deloopTx.id)?.status, 'confirmed');
    const postProjectedLtv = engine.stateView().anchor.projectedLtvPct;
    assert.ok(
      postProjectedLtv !== null && postProjectedLtv !== undefined && postProjectedLtv > 50 && postProjectedLtv < 58,
      `P0 #2(d): after step 1, projectedLtvPct (${postProjectedLtv}%) MUST drop strictly below 58%`,
    );

    // Block 2: push identical weekend block -> MUST NOT re-trigger another deloop!
    builderCalls.length = 0;
    const txCountBeforeBlk2 = engine.stateView().recentTxs.length;
    chain.blockNumber = 26_810_003;
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: weekendCrAtMs,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcOracleUsd: 100,
      strcMark: 80,
      apxBuy: 0.82,
      apxSell: 0.81,
      apyInApx: 1.43,
    });
    ws.pushBlock(26_810_003, { timestamp: Math.floor(nowMs / 1000) });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(builderCalls.length, 0, 'P0 #2(d): 2nd block MUST NOT re-trigger de-leveraging once LTV dropped below cap');
    assert.equal(engine.stateView().recentTxs.length, txCountBeforeBlk2);

    // (iii) STRC falls again while idle USDC arrives at the same partially unwound vault.
    const beforeRepay = engine.store.getPosition('pos-p02-1')!;
    assert.equal(beforeRepay.status, 'hedged');
    assert.equal(beforeRepay.unwoundHedgeQty, '4.78');
    assert.equal(BigInt(beforeRepay.borrowSharesRaw), chain.borrowShares);
    assert.equal(BigInt(beforeRepay.collateralApyRaw) - BigInt(beforeRepay.closedCollateralApyRaw), chain.collateralApy);
    const proportional = BigInt(beforeRepay.closedCollateralApyRaw) * 1000n;
    assert.ok(proportional > col0 * 478n && proportional < col0 * 479n, '不足 0.01 STRC 的本次比例余量仍计入本仓，后续减仓继续累计');
    const hedgeOrders = engine.store.listHedgesByPosition(beforeRepay.id);
    const previousOrderCount = binanceState.placed.length;
    assert.equal(Number(binanceState.shortQty), 5.22);
    chain.usdcBalance += 3_000n * 1_000_000n;
    chain.blockNumber = 26_810_004;
    nowMs += 12_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    binanceState.bid = '59.90';
    binanceState.ask = '60.10';
    snap = makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, cappedCr: 0.99, cappedCrOffHours: true,
      cappedCrUpdatedAt: weekendCrAtMs, cappedCrSampleFresh: true, cappedCrState: 'off_hours',
      strcOracleUsd: 100, strcMark: 60, apxBuy: 0.82, apxSell: 0.81, apyInApx: 1.43 });
    ws.pushBlock(26_810_004, { timestamp: Math.floor(nowMs / 1000) });
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'operator_repay' && t.status === 'inflight'));
    const idleRepayTx = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    const idleRepayCtx = JSON.parse(idleRepayTx.contextJson!);
    const paid = BigInt(idleRepayCtx.repayAssetsRaw);
    assert.equal(idleRepayCtx.preBorrowSharesRaw, beforeRepay.borrowSharesRaw);
    assert.equal(idleRepayCtx.repaySharesRaw, '0');
    assert.ok(paid > 0n && paid <= chain.usdcBalance && paid < chain.debtUsdc);
    const burned = paid * (market.totalBorrowShares + 1_000_000n) / (market.totalBorrowAssets + 1n);
    assert.ok(burned > 0n && burned < chain.borrowShares);
    chain.usdcBalance -= paid;
    chain.debtUsdc -= paid;
    chain.borrowShares -= burned;
    market.totalBorrowAssets -= paid;
    market.totalBorrowShares -= burned;
    chain.ltvBps = currentLtvBps();
    chain.operatorNonce++;
    chain.blockNumber = chain.finalizedBlockNumber = 26_810_005;
    const repayBlockHash = '0x' + 'b5'.repeat(32);
    chain.blockHashes.set(chain.blockNumber, repayBlockHash);
    chain.receipts.set(idleRepayTx.txHash, { transactionHash: idleRepayTx.txHash, from: OP_ADDR, to: VAULT_ADDR, status: '0x1',
      blockNumber: '0x' + chain.blockNumber.toString(16), blockHash: repayBlockHash, logs: operatorRepayLogs(paid, burned) });
    await engine.maintenanceTick();
    const settledRepay = engine.store.getTx(idleRepayTx.id)!;
    assert.equal(settledRepay.status, 'confirmed');
    assert.equal(settledRepay.finalityState, 'finalized');
    const repayEvidence = JSON.parse(settledRepay.contextJson!);
    assert.equal(repayEvidence.repaidAssetsRaw, paid.toString());
    assert.equal(repayEvidence.repaidSharesRaw, burned.toString());
    const afterRepay = engine.store.getPosition(beforeRepay.id)!;
    assert.equal(afterRepay.status, 'hedged');
    assert.equal(afterRepay.borrowSharesRaw, chain.borrowShares.toString());
    assert.equal(BigInt(afterRepay.repaidDebtUsdcRaw), repaidUsdc + paid);
    assert.equal(afterRepay.closedCollateralApyRaw, beforeRepay.closedCollateralApyRaw);
    assert.equal(afterRepay.collateralApyRaw, beforeRepay.collateralApyRaw);
    assert.equal(afterRepay.hedgeQty, beforeRepay.hedgeQty);
    assert.equal(afterRepay.unwoundHedgeQty, '4.78');
    assert.equal(afterRepay.hedgeFeeUsdc, beforeRepay.hedgeFeeUsdc);
    assert.deepEqual(engine.store.listHedgesByPosition(beforeRepay.id), hedgeOrders);
    assert.equal(binanceState.placed.length, previousOrderCount);
    assert.equal(Number(binanceState.shortQty), 5.22);

    // (v) Stale feed RPC (>2h offline) MUST NOT falsely trigger market-closed offHours de-leveraging!
    builderCalls.length = 0;
    chain.crValid = false; // wallet RPC has no fresh CR either
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_810_006,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: nowMs - 4 * 3_600_000,
      cappedCrSampleFresh: false,
      cappedCrState: 'stale_feed',
      rpcOk: false,
      rpcAt: nowMs - 3 * 3_600_000,
      stale: true,
      strcOracleUsd: 100,
      strcMark: 90,
    });
    const staleCtx = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): { offHours: boolean } }).deriveMarketContext(snap, 90);
    assert.equal(staleCtx.offHours, false, 'P0 #2(c): stale feed RPC (>2h) MUST NEVER set offHours=true');
    await (engine as unknown as {
      evaluateActivePositionExits(b: number, c: unknown, sig: AbortSignal, e: number, sid: string | null): Promise<void>;
    }).evaluateActivePositionExits(26_810_006, staleCtx, new AbortController().signal, (engine as unknown as { controlEpoch: number }).controlEpoch, engine.stateView().sessionId);
    assert.equal(builderCalls.length, 0, 'P0 #2(c): stale feed RPC must submit ZERO off-hours de-leveraging txs');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 [P1 #1]: failover ambiguous send (Endpoint A timeout + Endpoint B explicit reject) keeps tx inflight and converges when confirmed on-chain', async () => {
  const dir = tempDir('apyx-fl-v206-p11-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_820_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk - 10,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 15,
    usdcBalance: 50_000n * 1_000_000n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const rpcA = 'https://rpc-a-p11.invalid';
  const rpcB = 'https://rpc-b-p11.invalid';
  let sendAttemptsA = 0;
  let sendAttemptsB = 0;
  const baseRouterFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 6_200n * 10n ** 18n,
    pendleOpenOut: 6_100n * 10n ** 18n,
    paraswapCloseOut: 5_000n * 1_000_000n,
    pendleCloseOut: 5_000n * 1_000_000n,
  });
  const rpcFetch = makeJsonRpcFetchFromChain(chain, (url, method) => {
    if (method === 'eth_sendRawTransaction') {
      if (url === rpcA) {
        sendAttemptsA++;
        return new Response('Gateway Timeout', { status: 504 }); // unknown outcome!
      }
      if (url === rpcB) {
        sendAttemptsB++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }); // deterministic explicit reject!
      }
    }
    return null;
  });
  const combinedFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === rpcA || url === rpcB) return rpcFetch(input, init);
    return baseRouterFetch(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, cappedCr: 0.99, apxBuy: 0.88 }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    // Intentionally omit createRpcClient so engine runs REAL createFailoverFlashLoopRpc!
    fetchImpl: combinedFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({
      ...BASE_WALLET,
      rpcUrl: rpcA,
      rpcUrls: [rpcA, rpcB],
    });
    await engine.saveConfig({
      requestId: 'p11-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, submitMode: 'public_rpc' },
    }, 'sess-p11');
    const started = await engine.start({
      requestId: 'p11-start',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p11');

    // Submit via failover public_rpc: A times out (504 unknown), B rejects -> MUST NOT drop tx as rejected!
    const trig = await engine.manualTrigger({
      requestId: 'p11-trig',
      expectedSessionId: started.sessionId!,
      confirmWallet: VAULT_ADDR,
    }, 'sess-p11');
    assert.equal(sendAttemptsA, 1, 'Endpoint A must be attempted');
    assert.equal(sendAttemptsB, 1, 'Endpoint B must be attempted after Endpoint A unknown');
    const inflightTx = engine.store.getTx(trig.recentTxs[0]!.id)!;
    assert.equal(inflightTx.status, 'inflight', 'P1 #1: mixed unknown(A) + reject(B) MUST keep tx inflight (NEVER rejected)');
    assert.equal(inflightTx.nonce, 15);
    assert.ok(inflightTx.txHash && inflightTx.txHash.startsWith('0x'));

    // Later, Endpoint A's tx mines on-chain!
    const ctx = JSON.parse(inflightTx.contextJson ?? '{}') as { equityUsdcRaw: string; flashAmountUsdcRaw: string };
    const eqRaw = BigInt(ctx.equityUsdcRaw);
    const flRaw = BigInt(ctx.flashAmountUsdcRaw);
    const mintedCol = 5_200n * 10n ** 18n;
    const mineBlk = blk + 1;
    const mineHash = '0x' + 'c9'.repeat(32);
    chain.blockNumber = mineBlk;
    chain.finalizedBlockNumber = mineBlk;
    chain.blockHashes.set(mineBlk, mineHash);
    chain.operatorNonce = 16;
    chain.collateralApy = mintedCol;
    chain.debtUsdc = flRaw;
    chain.borrowShares = flRaw;
    chain.receipts.set(inflightTx.txHash!, {
      transactionHash: inflightTx.txHash,
      status: '0x1',
      blockNumber: `0x${mineBlk.toString(16)}`,
      blockHash: mineHash,
      gasUsed: '0x90000',
      effectiveGasPrice: '0x3b9aca00',
      logs: [...openSupplyAndBudget(mintedCol, eqRaw), makeMorphoBorrowLog(VAULT_ADDR, flRaw, flRaw),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, JSON.parse(inflightTx.contextJson!).routerAddress, mintedCol, flRaw)],

    });

    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(inflightTx.id)?.status, 'confirmed', 'P1 #1: on-chain receipt MUST converge inflight tx to confirmed');
    const positions = engine.store.listActivePositions('live');
    assert.equal(positions.length, 1, 'P1 #1: local position ledger must converge from confirmed receipt');
    assert.equal(positions[0]!.status, 'hedged', 'P1 #1: Binance hedge must execute and converge cleanly');
    assert.ok(Number(binanceState.shortQty) > 0, 'STRC short must be opened on Binance');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 [P1 #4]: restart after ops circuit-breaker preserves Health-Factor Keeper eligibility while isolating observe/security/stopped', async () => {
  const dir = tempDir('apyx-fl-v206-p14-');
  const nowMs = 1_800_000_000_000;
  const blk = 26_830_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 10,
    operatorNonce: 25,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 5_000n * 1_000_000n,
    borrowShares: 5_000n * 1_000_000n,
    usdcBalance: 5_500n * 1_000_000n,
    ltvBps: 5_500n,
    healthFactor1e4: 15_600n,
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const makeEng = () => new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 5_000n * 10n ** 18n,
      paraswapCloseOut: 12_000n * 1_000_000n,
      pendleCloseOut: 12_000n * 1_000_000n,
      builderCalls,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  // 1) Live engine hits ops circuit-breaker -> restarts -> Keeper MUST still de-risk!
  const eng1 = makeEng();
  try {
    await eng1.setupWallet(BASE_WALLET);
    await eng1.start({
      requestId: 'p14-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p14');
    await (eng1 as unknown as { triggerHalt(r: string, k: 'ops' | 'security'): Promise<void> }).triggerHalt('ops breaker test', 'ops');
    assert.equal(eng1.stateView().status, 'halted');
    assert.equal(eng1.stateView().haltKind, 'ops');
    assert.equal(eng1.store.getMeta('halt_mode'), 'live');
  } finally {
    await eng1.drain();
  }

  const eng2 = makeEng();
  try {
    assert.equal(eng2.stateView().status, 'halted', 'P1 #4: restart must restore halted status');
    assert.equal(eng2.stateView().haltKind, 'ops', 'P1 #4: restart must restore ops haltKind');
    assert.equal(eng2.stateView().mode, 'live', 'P1 #4: restart after live ops halt MUST NOT downgrade mode to observe');
    chain.ltvBps = 8_300n;
    chain.healthFactor1e4 = 10_360n;
    await eng2.maintenanceTick();
    assert.ok(builderCalls.length > 0, 'P1 #4: Health-Factor Keeper MUST execute de-risking after restart from live ops halt');
    assert.ok(eng2.stateView().recentTxs.some(t => t.kind === 'operator_repay' && t.status === 'inflight'));
    // Clear inflight tx for legacy DB check
    const tx = eng2.stateView().recentTxs.find(t => t.kind === 'operator_repay')!;
    eng2.store.updateTx({ ...tx, status: 'dropped', updatedAt: nowMs });
    // 2) Legacy DB (no halt_mode persisted) with live on-chain debt > 0 -> Keeper restores live mode from on-chain position!
    eng2.store.setMeta('halt_mode', null);
  } finally {
    await eng2.drain();
  }

  builderCalls.length = 0;
  const eng3 = makeEng();
  try {
    await eng3.maintenanceTick();
    assert.equal(eng3.stateView().mode, 'live', 'P1 #4: legacy DB ops halt with live on-chain debt must restore Keeper eligibility');
    assert.ok(builderCalls.length > 0, 'P1 #4: legacy DB ops halt must still allow Keeper de-risking');
    const tx = eng3.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    eng3.store.updateTx({ ...tx, status: 'dropped', updatedAt: nowMs });
  } finally {
    await eng3.drain();
  }

  // 3) Negative invariants after restart: observe ops halt, security halt, and manual stop MUST block Keeper!
  for (const scenario of [
    { label: 'observe_ops_halt', haltReason: 'obs ops', haltKind: 'ops', haltMode: 'observe' },
    { label: 'live_security_halt', haltReason: 'sec fault', haltKind: 'security', haltMode: 'live' },
    { label: 'manual_stopped', haltReason: null, haltKind: null, haltMode: null },
  ] as const) {
    const store = ApyxFlashLoopStore.openInDir(dir);
    store.setMeta('halt_reason', scenario.haltReason);
    store.setMeta('halt_kind', scenario.haltKind);
    store.setMeta('halt_mode', scenario.haltMode);
    store.close();
    builderCalls.length = 0;
    const engCheck = makeEng();
    try {
      await engCheck.maintenanceTick();
      assert.equal(builderCalls.length, 0, `P1 #4 negative [${scenario.label}]: Keeper MUST NEVER sign`);
    } finally {
      await engCheck.drain();
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test('v0.206.0 [P1 #8]: MEV-Share hint honors circuit-breaker, never overwrites CR baseline, and persists CR baseline across restart', async () => {
  const dir = tempDir('apyx-fl-v206-p18-');
  const nowMs = 1_800_000_000_000;
  const blk = 26_840_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    cr: 99_000_000n, // 0.99
    usdcBalance: 50_000n * 1_000_000n,
  });
  let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.88 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const makeEng = () => new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_200n * 10n ** 18n,
      pendleOpenOut: 5_100n * 10n ** 18n,
      paraswapCloseOut: 5_000n * 1_000_000n,
      pendleCloseOut: 5_000n * 1_000_000n,
      builderCalls,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  const eng1 = makeEng();
  try {
    await eng1.setupWallet(BASE_WALLET);
    await eng1.saveConfig({
      requestId: 'p18-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, mevShareEnabled: true, crDropStepPct: 3 },
    }, 'sess-p18');
    await eng1.start({
      requestId: 'p18-start',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p18');

    // Establish CR baseline = 0.99 via normal fundamental check
    const ctxBase = (eng1 as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(snap, 100);
    const baseRes = (eng1 as unknown as { checkFundamentalAnomalies(s: ApyxSnapshotView, c: unknown): { ok: boolean } }).checkFundamentalAnomalies(snap, ctxBase);
    assert.equal(baseRes.ok, true);
    assert.equal(eng1.store.getLastKnownCappedCr(), 0.99, 'P1 #8: CR baseline 0.99 must be persisted in SQLite');

    // Sudden CR drop: 0.99 -> 0.95 (4.04% >= 3% crDropStepPct) arriving on MEV-Share hint path!
    chain.cr = 95_000_000n;
    snap = makeSnapshot({ now: nowMs, blockNumber: blk + 1, cappedCr: 0.95, apxBuy: 0.85 });
    await (eng1 as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    await (eng1 as unknown as { onMevShareHint(h: { hash: string; receivedAt: number; logs: unknown[] }): Promise<void> }).onMevShareHint({
      hash: '0x' + 'fa'.repeat(32),
      receivedAt: nowMs,
      logs: [],
    });

    assert.equal(eng1.stateView().status, 'halted', 'P1 #8: MEV-Share hint path MUST trigger circuit-breaker halt');
    assert.equal(eng1.stateView().haltKind, 'ops');
    assert.equal(
      builderCalls.filter(c => c.method !== '').length,
      0,
      'P1 #8: must submit zero bundles when hint trips breaker',
    );
    assert.equal(eng1.store.getLastKnownCappedCr(), 0.99, 'P1 #8: MUST NOT overwrite persisted CR baseline 0.99 with dropped 0.95');
  } finally {
    await eng1.drain();
  }

  // Restart: persisted CR baseline (0.99) survives restart and STILL trips cr_step_drop against 0.95!
  const eng2 = makeEng();
  try {
    assert.equal(eng2.store.getLastKnownCappedCr(), 0.99, 'P1 #8: CR baseline 0.99 must survive restart');
    const ctxDrop = (eng2 as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(snap, 100);
    const dropRes = (eng2 as unknown as {
      checkFundamentalAnomalies(s: ApyxSnapshotView, c: unknown): { ok: boolean; code?: string; halt?: boolean; haltKind?: string };
    }).checkFundamentalAnomalies(snap, ctxDrop);
    assert.equal(dropRes.ok, false);
    assert.equal(dropRes.code, 'cr_step_drop');
    assert.equal(dropRes.halt, true);
    assert.equal(dropRes.haltKind, 'ops');
    assert.equal(eng2.store.getLastKnownCappedCr(), 0.99, 'P1 #8: repeated breaker check after restart still preserves 0.99 baseline');
  } finally {
    await eng2.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 [P2 Batch 1]: page equityPerTradeUsdc cap, conservation reconciliation under tip_confirmed/unsettled/partial-deloop, atomic reorg rollback, and pure repay when allowOperatorDeLoop=false', async () => {
  const dir = tempDir('apyx-fl-v206-p2a-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_850_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk - 10,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 30,
    usdcBalance: 100_000n * 1_000_000n,
    remainingEquityBudget: 500_000n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxEquityPerTx: 50_000n * 1_000_000n,
      maxTotalDebt: 500_000n * 1_000_000n,
      maxDebtIncreasePerTx: 500_000n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const makeSnapWithMath = () => {
    const s = makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, cappedCr: 0.99, apxBuy: 0.88, apyInApx: 1.43 });
    s.curves.apxUsdc.math = {
      amp: '5',
      feeRaw: '4000000',
      offpegFeeMultiplierRaw: '20000000000',
      baseBalanceRaw: (4_000_000n * 10n ** 18n).toString(),
      quoteBalanceRaw: (2_000_000n * 1_000_000n).toString(),
      baseDecimals: 18,
      quoteDecimals: 6,
    };
    s.curves.apyApx.math = {
      amp: '500',
      feeRaw: '4000000',
      offpegFeeMultiplierRaw: '20000000000',
      baseBalanceRaw: (4_000_000n * 10n ** 18n).toString(),
      quoteBalanceRaw: (6_000_000n * 10n ** 18n).toString(),
      baseDecimals: 18,
      quoteDecimals: 18,
    };
    return s;
  };
  let snap = makeSnapWithMath();

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const parsed = new URL(url);
        if (parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase()) {
          const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
          // ~15% discount: 1.22 USDC / apyUSD (better than local Curve estimate so post-quote LTV stays safely <= 65%)
          const out18 = (amtIn * 10n ** 18n) / 1_220_000n;
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: out18.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '700000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return makeRouterAndBuilderFetch({
        paraswapOpenOut: 5_000n * 10n ** 18n,
        pendleOpenOut: 1n,
        paraswapCloseOut: 12_000n * 1_000_000n,
        pendleCloseOut: 12_000n * 1_000_000n,
        builderCalls,
      })(input, init);
    }) as typeof fetch,
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    // 1) P2 :4533 — Page equityPerTradeUsdc (1,500 USDC) MUST cap Net EV solver even when vault has 100k bal & 50k onchain maxEquityPerTx!
    await engine.saveConfig({
      requestId: 'p2a-cfg-1',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, equityPerTradeUsdc: 1_500 },
    }, 'sess-p2a');
    const st = await engine.start({
      requestId: 'p2a-start-1',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p2a');

    // Run automatic executeOpenLoop (manual: false) so Net EV solveOptimalFlashLoopSize runs!
    const ctxOpen = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(snap, 100);
    const openRes = await (engine as unknown as { executeOpenLoop(p: Record<string, unknown>): Promise<{ tx: { id: string; contextJson: string | null } }> }).executeOpenLoop({
      blockNumber: blk,
      snap,
      ctx: ctxOpen,
      routerPreference: 'auto',
      equityUsdc: 1_500,
      expectedEpoch: (engine as unknown as { controlEpoch: number }).controlEpoch,
      expectedSessionId: st.sessionId,
      signal: new AbortController().signal,
      manual: false,
    });
    const openCtx = JSON.parse(openRes.tx.contextJson ?? '{}') as { equityUsdcRaw: string };
    assert.ok(
      BigInt(openCtx.equityUsdcRaw) > 0n && BigInt(openCtx.equityUsdcRaw) <= 1_500n * 1_000_000n,
      `P2 :4533: submitted equityUsdcRaw (${openCtx.equityUsdcRaw}) MUST respect page equityPerTradeUsdc=1500 (not 50000 onchain cap)`,
    );
    engine.store.updateTx({ ...engine.store.getTx(openRes.tx.id)!, status: 'dropped', updatedAt: nowMs });

    // 2) P2 :6669 — Conservation reconciliation MUST detect external Morpho liquidation even when tip_confirmed open tx & unsettled hedge exist!
    const tipBlk = blk;
    const tipHash = '0x' + 'd1'.repeat(32);
    chain.blockHashes.set(tipBlk, tipHash);
    chain.finalizedBlockNumber = blk - 20; // tipBlk is unfinalized (tip_confirmed)
    nowMs += 15_000;
    chain.blockNumber = blk + 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.collateralApy = 6_000n * 10n ** 18n; // 4,000 of 10,000 apyUSD externally liquidated!
    chain.debtUsdc = 4_000n * 1_000_000n;
    chain.borrowShares = 4_000n * 1_000_000n;
    binanceState.shortQty = '100.00';
    binanceState.placed.length = 0;

    engine.store.insertPosition({
      id: 'pos-p2-cons-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (8_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (8_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'd2'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '100.00',
      hedgeQty: '100.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 30_000,
      updatedAt: nowMs - 30_000,
      closedAt: null,
    });
    // Canonical tip_confirmed open tx (with canonical on-chain receipt matching tipHash!): MUST detect liquidation AND unwind 40 STRC immediately!
    const tipOpenHash = '0x' + 'd2'.repeat(32);
    chain.receipts.set(tipOpenHash, {
      status: '0x1',
      blockNumber: `0x${tipBlk.toString(16)}`,
      blockHash: tipHash,
      gasUsed: '0x7a120',
      effectiveGasPrice: '0x3b9aca00',
      logs: [...openSupplyAndBudget(10_000n * 10n ** 18n, 4_000n * 10n ** 6n),
        makeMorphoBorrowLog(VAULT_ADDR, 8_000n * 10n ** 6n, 8_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 10_000n * 10n ** 18n, 8_000n * 10n ** 6n)],
    });
    engine.store.insertTx({
      id: 'tx-p2-tip-open',
      mode: 'live',
      kind: 'open',
      positionId: 'pos-p2-cons-1',
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      nonce: 29,
      txHash: tipOpenHash,
      submitMode: 'bundle',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      finalizedBlockHash: null,
      replacementTxHash: null,
      targetBlock: tipBlk,
      deadlineBlock: tipBlk + 5,
      blockNumber: tipBlk,
      blockHash: tipHash,
      gasUsed: '500000',
      effectiveGasPriceWei: '1000000000',
      feeEth: 0.0005,
      equityUsdc: 4_000,
      debtDeltaUsdc: 8_000,
      apyDelta: 10_000,
      routerMode: 'paraswap',
      builderSummaryJson: null,
      contextJson: JSON.stringify({ equityUsdcRaw: '4000000000', flashAmountUsdcRaw: '8000000000' }),
      error: null,
      createdAt: nowMs - 30_000,
      updatedAt: nowMs - 30_000,
    });

    await engine.maintenanceTick();
    const afterCons1 = engine.store.getPosition('pos-p2-cons-1')!;
    assert.equal(afterCons1.status, 'attention', 'P2 :6669: MUST detect Morpho liquidation even with canonical tip_confirmed open tx');
    assert.equal(binanceState.shortQty, '60.00', 'P2 :6669: MUST unwind 40% (40 STRC) of short immediately on liquidation');

    // Sub-case 2a2: Even when an unsettled hedge (status='unknown') ALSO exists on fl_hedges, conservation MUST STILL detect liquidation & mark attention (not blindly skip!)
    engine.store.updatePosition({
      ...afterCons1,
      status: 'hedged',
      closedCollateralApyRaw: '0',
      unwoundHedgeQty: '0',
      attentionReason: null,
      updatedAt: nowMs,
    });
    engine.store.insertHedge({
      clientOrderId: 'fl-unsettled-1',
      positionId: 'pos-p2-cons-1',
      mode: 'live',
      role: 'hedge',
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell',
      positionSide: 'short',
      reduceOnly: false,
      orderType: 'MARKET',
      limitPrice: null,
      qty: '1.00',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'unknown',
      remoteId: null,
      sentAt: nowMs - 20_000,
      ackAt: null,
      error: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.status, 'attention', 'P2 :6669: MUST NOT skip liquidation detection when an unsettled hedge exists');
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.closedCollateralApyRaw, (4_000n * 10n ** 18n).toString(), 'P2 :6669: liquidation collateral drop must be recorded even with unsettled hedge');

    // Clean up for sub-case 2b (in-flight partial deloop accounting)
    engine.store.updateTx({ ...engine.store.getTx('tx-p2-tip-open')!, finalityState: 'finalized', updatedAt: nowMs });
    engine.store.updateHedge({ ...engine.store.listUnsettledHedges()[0]!, status: 'canceled', ackAt: nowMs });
    engine.store.updatePosition({
      ...afterCons1,
      status: 'hedged',
      closedCollateralApyRaw: '0',
      unwoundHedgeQty: '0',
      attentionReason: null,
      updatedAt: nowMs,
    });
    engine.store.setMeta('halt_reason', null);
    engine.store.setMeta('halt_kind', null);
    binanceState.shortQty = '100.00';
    // Pending deloop withdrawing 2,000 apyUSD: on-chain drops by 2,000 -> NO false positive!
    nowMs += 15_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.collateralApy = 8_000n * 10n ** 18n;
    engine.store.insertTx({
      id: 'tx-p2-pending-deloop',
      mode: 'live',
      kind: 'deloop',
      positionId: 'pos-p2-cons-1',
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      nonce: 30,
      txHash: '0x' + 'd3'.repeat(32),
      submitMode: 'bundle',
      status: 'inflight',
      finalityState: 'pending',
      finalizedBlockHash: null,
      replacementTxHash: null,
      targetBlock: blk + 1,
      deadlineBlock: blk + 5,
      blockNumber: null,
      blockHash: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      routerMode: 'paraswap',
      builderSummaryJson: null,
      contextJson: JSON.stringify({ closeAll: false, withdrawApyRaw: (2_000n * 10n ** 18n).toString(), repaySharesRaw: '1500000000' }),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.status, 'hedged', 'P2 :6669: drop matching pending deloop withdrawApyRaw must NOT false-positive');
    assert.equal(binanceState.shortQty, '100.00');
    // Now on-chain drops further to 5,000 apyUSD (3,000 unexpected beyond pending 2,000 deloop!) -> DETECTS 3,000 liquidation!
    nowMs += 15_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.collateralApy = 5_000n * 10n ** 18n;
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.status, 'attention', 'P2 :6669: collateral drop exceeding pending deloop MUST trigger liquidation unwind');
    assert.equal(binanceState.shortQty, '70.00', 'P2 :6669: must unwind 30% (30 STRC) for the 3,000 unexpected collateral drop');
    engine.store.updateTx({ ...engine.store.getTx('tx-p2-pending-deloop')!, status: 'dropped', updatedAt: nowMs });

    // 3) P2 :6472 — Atomic single SQLite transaction for reorg marking + ledger rollback!
    const reorgBlk = blk - 5;
    const oldHash = '0x' + 'e1'.repeat(32);
    const newHash = '0x' + 'e2'.repeat(32);
    chain.blockHashes.set(reorgBlk, newHash); // canonical hash diverged from oldHash!
    chain.finalizedBlockNumber = reorgBlk + 2; // finalized past reorgBlk
    engine.store.updatePosition({
      ...engine.store.getPosition('pos-p2-cons-1')!,
      status: 'hedged',
      closedCollateralApyRaw: (3_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: (2_500n * 1_000_000n).toString(),
      updatedAt: nowMs,
    });
    engine.store.insertTx({
      id: 'tx-p2-reorg-atomic',
      mode: 'live',
      kind: 'deloop',
      positionId: 'pos-p2-cons-1',
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      nonce: 28,
      txHash: '0x' + 'e3'.repeat(32),
      submitMode: 'bundle',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      finalizedBlockHash: null,
      replacementTxHash: null,
      targetBlock: reorgBlk,
      deadlineBlock: reorgBlk + 5,
      blockNumber: reorgBlk,
      blockHash: oldHash,
      gasUsed: '400000',
      effectiveGasPriceWei: '1000000000',
      feeEth: 0.0004,
      equityUsdc: null,
      debtDeltaUsdc: -2_500,
      apyDelta: -3_000,
      routerMode: 'paraswap',
      builderSummaryJson: null,
      contextJson: JSON.stringify({
        closeAll: false,
        withdrawApyRaw: (3_000n * 10n ** 18n).toString(),
        repaySharesRaw: '2500000000',
        appliedDeloopWithdrawRaw: (3_000n * 10n ** 18n).toString(),
        appliedDeloopRepaidRaw: (2_500n * 1_000_000n).toString(),
        appliedDeloopAllocations: [{
          positionId: 'pos-p2-cons-1',
          withdrawApyRaw: (3_000n * 10n ** 18n).toString(),
          repaidDebtRaw: (2_500n * 1_000_000n).toString(),
          repaySharesRaw: '2500000000',
        }],
      }),
      error: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    });
    engine.store.setMeta('deloop_applied:tx-p2-reorg-atomic', '1');
    engine.store.setMeta('halt_reason', null);
    // Inject mid-transaction crash inside updatePosition -> entire SQLite tx MUST roll back!
    const origUpdatePos = engine.store.updatePosition.bind(engine.store);
    let failOnce = true;
    engine.store.updatePosition = (pos) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated crash mid-reorg-rollback');
      }
      return origUpdatePos(pos);
    };
    await assert.rejects(
      () => (engine as unknown as {
        handleReorgedTx(
          tx: ReturnType<ApyxFlashLoopStore['getTx']>,
          outcome: 'reverted' | 'replaced',
          finalizedHash: string | null,
          replacementHash: string | null,
          reason: string,
          sig: AbortSignal,
        ): Promise<void>;
      }).handleReorgedTx(engine.store.getTx('tx-p2-reorg-atomic'), 'reverted', newHash, null, 'finalized blockHash diverged', new AbortController().signal),
      /simulated crash mid-reorg-rollback/,
    );
    engine.store.updatePosition = origUpdatePos;
    assert.equal(engine.store.getTx('tx-p2-reorg-atomic')?.status, 'confirmed', 'P2 :6472: crashed rollback MUST NOT leave fl_txs half-marked reorged');
    assert.equal(engine.store.getTx('tx-p2-reorg-atomic')?.finalityState, 'tip_confirmed');
    assert.equal(engine.store.getMeta('deloop_applied:tx-p2-reorg-atomic'), '1', 'P2 :6472: deloop_applied marker must roll back cleanly');
    assert.equal(engine.store.getMeta('halt_reason'), null, 'P2 :6472: halt_reason must not partially commit on rollback failure');
    // Retry without fault -> succeeds atomically!
    await (engine as unknown as {
      handleReorgedTx(
        tx: ReturnType<ApyxFlashLoopStore['getTx']>,
        outcome: 'reverted' | 'replaced',
        finalizedHash: string | null,
        replacementHash: string | null,
        reason: string,
        sig: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(engine.store.getTx('tx-p2-reorg-atomic'), 'reverted', newHash, null, 'finalized blockHash diverged', new AbortController().signal);
    assert.equal(engine.store.getTx('tx-p2-reorg-atomic')?.finalityState, 'reorged');
    assert.equal(engine.store.getTx('tx-p2-reorg-atomic')?.status, 'reverted');
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.closedCollateralApyRaw, (3_000n * 10n ** 18n).toString(),
      'a legacy marker without a complete position snapshot cannot establish the previous collateral');
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.status, 'attention');
    assert.ok(engine.store.getMeta('reorg_ledger_hold:pos-p2-cons-1'));

    // 4) P2 :4311 — When cold wallet disables allowOperatorDeLoop=false, Keeper MUST still allow pure debt repay (operatorRepay) while refusing executeDeLoop!
    // Clear prior security halt from reorg test by restarting cleanly, then triggering an ops halt (security halts intentionally never downgrade to ops).
    engine.store.setMeta('halt_reason', null);
    engine.store.setMeta('halt_kind', null);
    engine.store.setMeta('halt_mode', null);
    (engine as unknown as { haltReason: string | null; haltKind: string | null; status: string }).haltReason = null;
    (engine as unknown as { haltReason: string | null; haltKind: string | null; status: string }).haltKind = null;
    (engine as unknown as { haltReason: string | null; haltKind: string | null; status: string }).status = 'running';
    await (engine as unknown as { triggerHalt(r: string, k: 'ops' | 'security'): Promise<void> }).triggerHalt('ops fault for keeper test', 'ops');
    nowMs += 15_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.guardConfig = { ...chain.guardConfig, allowOperatorDeLoop: false };
    chain.collateralApy = 10_000n * 10n ** 18n;
    chain.debtUsdc = 5_000n * 1_000_000n;
    chain.borrowShares = 5_000n * 1_000_000n;
    chain.ltvBps = 8_300n;
    chain.healthFactor1e4 = 10_360n;
    chain.usdcBalance = 5_500n * 1_000_000n;
    builderCalls.length = 0;
    await engine.maintenanceTick();
    const pureRepayTx = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight');
    assert.ok(pureRepayTx, 'P2 :4311: Keeper MUST execute pure operatorRepay even when allowOperatorDeLoop === false');
    assert.ok(builderCalls.length > 0);
    engine.store.updateTx({ ...pureRepayTx, status: 'dropped', updatedAt: nowMs });

    // With idle USDC = 0 and allowOperatorDeLoop = false, Keeper MUST refuse executeDeLoop & alert!
    chain.usdcBalance = 0n;
    builderCalls.length = 0;
    alerts.length = 0;
    nowMs += 120_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.equal(builderCalls.length, 0, 'P2 :4311: with zero idle balance & allowOperatorDeLoop=false, Keeper MUST NOT sign executeDeLoop');
    assert.ok(alerts.some(a => /operator_deloop_disabled/.test(a.text)), 'P2 :4311: must emit alert explaining operator_deloop_disabled');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 [P2 Batch 2 + Emergency Gas + Peer Helpers]: margin pre-check & GTX abort cancel, transient Binance read retry, missing-signal fail-closed, persistent failover cooldown, urgentGas at 300 gwei, resetVaultRatePeak & unknown-key loadConfig', async () => {
  const dir = tempDir('apyx-fl-v206-p2b-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_860_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk - 10,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 40,
    usdcBalance: 50_000n * 1_000_000n,
  });
  let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.88, fundingAnnualized: 0.05 });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '0',
    longQty: '0',
    openOrders: [],
    placed: [],
    canceled: [],
  };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 6_200n * 10n ** 18n,
      pendleOpenOut: 6_100n * 10n ** 18n,
      paraswapCloseOut: 12_000n * 1_000_000n,
      pendleCloseOut: 12_000n * 1_000_000n,
      builderCalls,
    }),
    WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
    const st = await engine.start({
      requestId: 'p2b-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p2b');

    // 1) P2 :1627a — Margin pre-check blocks opening on low available margin (<25% notional), high MMR (>=70%), or close liquidation distance (<15%)
    binanceState.accountBalance = { equity: '100000', available: '500', maintMargin: '5000' }; // $500 < 25% of ~$7k hedge notional
    await assert.rejects(
      () => engine.manualTrigger({ requestId: 'p2b-m1', expectedSessionId: st.sessionId!, confirmWallet: VAULT_ADDR }, 'sess-p2b'),
      /可用保证金.*低于|insufficient_hedge_margin/,
      'P2 :1627: low available margin (<25% notional) must block opening',
    );
    binanceState.accountBalance = { equity: '100000', available: '80000', maintMargin: '75000' }; // 75% >= 70%
    await assert.rejects(
      () => engine.manualTrigger({ requestId: 'p2b-m2', expectedSessionId: st.sessionId!, confirmWallet: VAULT_ADDR }, 'sess-p2b'),
      /维持保证金率|insufficient_hedge_margin/,
      'P2 :1627: high MMR (>=70%) must block opening',
    );
    binanceState.accountBalance = { equity: '100000', available: '80000', maintMargin: '5000' };
    binanceState.shortQty = '10.00';
    binanceState.shortLiquidationPrice = '108'; // 8% above mark $100 (< 15%)
    binanceState.shortMarkPrice = '100';
    // Register a dummy local position matching the 10.00 short so L205 passes and margin precheck is exercised
    engine.store.insertPosition({
      id: 'pos-p2b-margin-base',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'f1'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      closedAt: null,
    });
    await assert.rejects(
      () => engine.manualTrigger({ requestId: 'p2b-m3', expectedSessionId: st.sessionId!, confirmWallet: VAULT_ADDR }, 'sess-p2b'),
      /强平距离|insufficient_hedge_margin/,
      'P2 :1627: close liquidation distance (<15%) must block opening',
    );
    // Risk-reducing unwindShort MUST still succeed even under stressed margin!
    binanceState.accountBalance = { equity: '100000', available: '100', maintMargin: '80000' };
    engine.store.updatePosition({
      ...engine.store.getPosition('pos-p2b-margin-base')!,
      closedCollateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '0',
    });
    await engine.manualDeLoop({
      requestId: 'p2b-unwind-stressed',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-p2b-margin-base',
      forceCloseShortOnly: true,
    }, 'sess-p2b');
    assert.equal(binanceState.shortQty, '0.00', 'P2 :1627: stressed margin must NOT block risk-reducing unwindShort');
    // Restore healthy margin
    binanceState.accountBalance = { equity: '100000', available: '80000', maintMargin: '1000' };
    binanceState.shortLiquidationPrice = '200';
    binanceState.shortMarkPrice = null;

    // 2) P2 :1627b — Resting GTX maker order MUST be canceled when caller signal aborts mid-sleep!
    const dirGtx = tempDir('apyx-fl-v206-gtx-');
    const gtxBinance: FakeBinanceState = {
      bid: '99.90',
      ask: '100.10',
      now: () => nowMs,
      shortQty: '5.00',
      longQty: '0',
      openOrders: [],
      placed: [],
      canceled: [],
      gtxOpenThenFill: true,
      postOnly: true,
    };
    const abortCtrl = new AbortController();
    const gtxEng = new ApyxFlashLoopEngine({
      dataDir: dirGtx,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(gtxBinance),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      now: () => nowMs,
      sleep: async () => {
        // Abort signal mid-GTX-wait!
        abortCtrl.abort();
      },
      log: () => undefined,
    });
    try {
      await gtxEng.setupWallet(BASE_WALLET);
      gtxEng.store.insertPosition({
        id: 'pos-p2b-gtx',
        mode: 'live',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        equityUsdc: 2_000,
        debtUsdc: 4_000,
        collateralApy: 5_000,
        equityUsdcRaw: (2_000n * 1_000_000n).toString(),
        debtUsdcRaw: (4_000n * 1_000_000n).toString(),
        collateralApyRaw: (5_000n * 10n ** 18n).toString(),
        borrowSharesRaw: '3600000000000',
        closedCollateralApyRaw: (5_000n * 10n ** 18n).toString(),
        repaidDebtUsdcRaw: (4_000n * 1_000_000n).toString(),
        entryPriceUsdc: 1.24,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'f2'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '5.00',
        hedgeQty: '5.00',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100.00',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        createdAt: nowMs,
        updatedAt: nowMs,
        closedAt: null,
      });
      await (gtxEng as unknown as {
        hedger: { unwindShort(id: string, qty: string, cfg: FlashLoopConfig, sig: AbortSignal, fb?: number | null, urgent?: boolean): Promise<unknown> };
      }).hedger.unwindShort('pos-p2b-gtx', '5.00', gtxEng.stateView().config, abortCtrl.signal, undefined, false);
      assert.ok(gtxBinance.placed.some(o => o.timeInForce === 'gtx'), 'must have placed resting GTX order');
      assert.ok((gtxBinance.canceled?.length ?? 0) >= 1, 'P2 :1627: aborting mid-GTX-wait MUST cancel resting GTX order via independent abort controller');
    } finally {
      await gtxEng.drain();
      rmSync(dirGtx, { recursive: true, force: true });
    }

    // 3) P2 :1397 — Single transient Binance read-only failure after open confirmation uses bounded retry + next-tick recovery (NO instant attention/halt)!
    // Align on-chain collateral to match pos-p2b-retry so conservation reconciliation does not see a fake Morpho liquidation
    nowMs += 15_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.collateralApy = 5_000n * 10n ** 18n;
    chain.debtUsdc = 4_000n * 1_000_000n;
    chain.borrowShares = 4_000n * 1_000_000n;
    chain.ltvBps = 5_500n;
    chain.healthFactor1e4 = 15_600n;
    let transientReadFailuresRemaining = 3; // exhausts 3 inline attempts on tick 1 -> defers cleanly!
    binanceState.accountError = () => {
      if (transientReadFailuresRemaining > 0) {
        transientReadFailuresRemaining--;
        return new Error('Binance HTTP 503 Service Unavailable (timeout)');
      }
      return null;
    };
    engine.store.insertPosition({
      id: 'pos-p2b-retry',
      mode: 'live',
      status: 'hedging',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: (2_000n * 1_000_000n).toString(),
      debtUsdcRaw: (4_000n * 1_000_000n).toString(),
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '3600000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.24,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'f3'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    const r1 = await (engine as unknown as {
      hedger: { hedgePosition(id: string, cfg: FlashLoopConfig, sig: AbortSignal): Promise<{ ok: boolean; retryable?: boolean }> };
    }).hedger.hedgePosition('pos-p2b-retry', engine.stateView().config, new AbortController().signal);
    assert.equal(r1.ok, false);
    assert.equal(r1.retryable, true, 'P2 :1397: transient read-only failure must defer rather than escalate on first tick');
    assert.equal(engine.store.getPosition('pos-p2b-retry')?.status, 'hedging', 'position must stay hedging while deferred');
    assert.equal(engine.stateView().status, 'running', 'engine must NOT halt on single transient Binance read failure');
    // Next maintenanceTick: Binance read recovers -> position automatically hedges & promotes to hedged!
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition('pos-p2b-retry')?.status, 'hedged', 'P2 :1397: next-tick recovery must hedge & promote deferred position');
    assert.ok(Number(binanceState.shortQty) > 0, 'P2 :1397: STRC short must be opened on next-tick recovery');
    // Exhausting bounded retries (>=3 ticks) DOES escalate to attention + ops halt!
    binanceState.accountError = () => new Error('Binance HTTP 503 Service Unavailable (timeout)');
    engine.store.insertPosition({
      ...engine.store.getPosition('pos-p2b-retry')!,
      id: 'pos-p2b-retry-exhaust',
      status: 'hedging',
      hedgeQty: '0',
      openTxHash: '0x' + 'f4'.repeat(32),
    });
    for (let i = 0; i < 3; i++) {
      await (engine as unknown as {
        hedger: { hedgePosition(id: string, cfg: FlashLoopConfig, sig: AbortSignal): Promise<unknown> };
      }).hedger.hedgePosition('pos-p2b-retry-exhaust', engine.stateView().config, new AbortController().signal);
    }
    assert.equal(engine.store.getPosition('pos-p2b-retry-exhaust')?.status, 'attention', 'P2 :1397: persistent transient failures past bound MUST escalate to attention');
    binanceState.accountError = undefined;
    binanceState.shortQty = '0';
    engine.store.updatePosition({ ...engine.store.getPosition('pos-p2b-retry')!, status: 'closed', closedAt: nowMs });
    engine.store.updatePosition({ ...engine.store.getPosition('pos-p2b-retry-exhaust')!, status: 'closed', closedAt: nowMs });

    // 4) P2 :3930 — Missing funding rate, STRC samples, or liveEstimatedCr fail-closed on opening (without affecting emergency de-risking!)
    engine.store.setMeta('halt_reason', null);
    engine.store.setMeta('halt_kind', null);
    await engine.start({
      requestId: 'p2b-restart-3930',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-p2b');
    const checkGates = (s: ApyxSnapshotView, sf: boolean, ctx: unknown) => (engine as unknown as {
      checkOpenSafetyGates(s: ApyxSnapshotView, sf: boolean, c: unknown, t: number, o: { checkOpportunity: boolean }): { ok: boolean; code?: string };
    }).checkOpenSafetyGates(s, sf, ctx, nowMs, { checkOpportunity: false });
    // 4a) Missing fundingAnnualized
    const noFundSnap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: 1_799_999_900_000, apxBuy: 0.88, fundingAnnualized: null });
    const ctxNoFund = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(noFundSnap, 100);
    (engine as unknown as { strcSamples: Array<{ at: number; price: number; venue: string }> }).strcSamples = [{ at: nowMs, price: 100, venue: 'binance' }];
    assert.equal(checkGates(noFundSnap, true, ctxNoFund).code, 'strc_funding_missing', 'P2 :3930: missing fundingAnnualized must fail-closed');
    // 4a-2) Dual-venue funding gate: min(|f_binance|, |f_hyperliquid|) <= 200% passes; both > 200% fails with strc_funding_extreme
    const baseFundSnap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: 1_799_999_900_000, apxBuy: 0.88, fundingAnnualized: -2.6 });
    const dualPassSnap: ApyxSnapshotView = {
      ...baseFundSnap,
      strc: {
        ...baseFundSnap.strc,
        venues: [
          { venue: 'binance', symbol: 'STRCUSDT', markPrice: 100, bid: 99.9, ask: 100.1, spreadBps: 20, fundingAnnualized: -2.6, fundingIntervalHours: 4, fundingUpdatedAt: nowMs, updatedAt: nowMs },
          { venue: 'hyperliquid', symbol: 'xyz:STRC', markPrice: 100, bid: null, ask: null, spreadBps: null, fundingAnnualized: -0.25, fundingIntervalHours: 1, fundingUpdatedAt: nowMs, updatedAt: nowMs },
        ],
      },
    };
    const ctxDualPass = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(dualPassSnap, 100);
    assert.equal(checkGates(dualPassSnap, true, ctxDualPass).ok, true, 'min(|-260%|, |-25%|) <= 200% must allow open');
    const dualFailSnap: ApyxSnapshotView = {
      ...baseFundSnap,
      strc: {
        ...baseFundSnap.strc,
        venues: [
          { venue: 'binance', symbol: 'STRCUSDT', markPrice: 100, bid: 99.9, ask: 100.1, spreadBps: 20, fundingAnnualized: -2.6, fundingIntervalHours: 4, fundingUpdatedAt: nowMs, updatedAt: nowMs },
          { venue: 'hyperliquid', symbol: 'xyz:STRC', markPrice: 100, bid: null, ask: null, spreadBps: null, fundingAnnualized: 2.3, fundingIntervalHours: 1, fundingUpdatedAt: nowMs, updatedAt: nowMs },
        ],
      },
    };
    assert.equal(checkGates(dualFailSnap, true, ctxDualPass).code, 'strc_funding_extreme', 'both venues |funding| > 200% must block with strc_funding_extreme');
    // 4b) Missing STRC samples
    (engine as unknown as { strcSamples: Array<{ at: number; price: number }> }).strcSamples = [];
    const okSnap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: 1_799_999_900_000, apxBuy: 0.88, fundingAnnualized: 0.05 });
    const ctxOk = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(okSnap, 100);
    assert.equal(checkGates(okSnap, true, ctxOk).code, 'strc_samples_missing', 'P2 :3930: empty STRC samples must fail-closed');
    // 4c) Missing liveEstimatedCr (CR round mismatch -> liveEstimatedCr === null)
    (engine as unknown as { strcSamples: Array<{ at: number; price: number; venue: string }> }).strcSamples = [{ at: nowMs, price: 100, venue: 'binance' }];
    const mismatchSnap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: nowMs - 10_000, apxBuy: 0.88 });
    const ctxNoLive = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): { liveEstimatedCr: number | null } }).deriveMarketContext(mismatchSnap, 100);
    assert.equal(ctxNoLive.liveEstimatedCr, null);
    assert.equal(checkGates(mismatchSnap, true, ctxNoLive).code, 'live_anchor_missing', 'P2 :3930: missing liveEstimatedCr must fail-closed on opening');

    // 5) Emergency gas (urgentGas: true) at 300 gwei + Keeper still works even when fundingAnnualized & liveEstimatedCr are missing!
    nowMs += 15_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    snap = makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, cappedCr: 0.99, cappedCrUpdatedAt: nowMs - 10_000, fundingAnnualized: null });
    chain.baseFeePerGas = 300_000_000_000n; // 300 gwei >> normal maxGasGwei (80 gwei)!
    chain.collateralApy = 10_000n * 10n ** 18n;
    chain.debtUsdc = 5_000n * 1_000_000n;
    chain.borrowShares = 5_000n * 1_000_000n;
    chain.usdcBalance = 5_500n * 1_000_000n;
    chain.ltvBps = 8_300n;
    chain.healthFactor1e4 = 10_360n;
    builderCalls.length = 0;
    await engine.maintenanceTick();
    assert.ok(builderCalls.length > 0, 'Emergency Keeper MUST succeed at 300 gwei (urgentGas) even with missing funding & live anchor');
    assert.ok(engine.stateView().recentTxs.some(t => t.kind === 'operator_repay' && t.status === 'inflight'));
    // Also verify vaultEmergencyPause succeeds at 300 gwei!
    const repTx = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    engine.store.updateTx({ ...repTx, status: 'dropped', updatedAt: nowMs });
    await engine.vaultEmergencyPause({ requestId: 'p2b-pause-300gwei', confirmWallet: VAULT_ADDR }, 'sess-p2b');
    assert.ok(engine.stateView().recentTxs.some(t => t.kind === 'emergency_pause' && t.status === 'inflight'), 'vaultEmergencyPause MUST succeed at 300 gwei via urgentGas');

    // 6) Peer helpers: resetVaultRatePeak() & parsePersistedFlashLoopConfig unknown-key tolerance
    (engine as unknown as { apyVaultRatePeak: number | null }).apyVaultRatePeak = 9.99;
    const peakRes = engine.resetVaultRatePeak();
    assert.equal(peakRes.previousPeak, 9.99);
    assert.equal(peakRes.peak, 1.45, 'resetVaultRatePeak must reset to current snapshot vaultRate');
    const rawWithUnknown = JSON.stringify({ ...DEFAULT_FLASH_LOOP_CONFIG, equityPerTradeUsdc: 3_333, futureUnknownV207Field: 'hello' });
    engine.store.db.prepare('UPDATE fl_config SET config_json = ? WHERE id = 1').run(rawWithUnknown);
    const loadedCfg = engine.store.loadConfig();
    assert.equal(loadedCfg.config.equityPerTradeUsdc, 3_333, 'loadConfig must ignore unknown persisted keys and preserve known fields');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // 7) P2 :3128 — Persistent failover RPC client preserves endpoint cooldown across consecutive engine calls!
  const dirRpc = tempDir('apyx-fl-v206-rpc-cd-');
  const chainRpc = defaultMockChain({ blockNumber: blk, blockTimestampSec: Math.floor(nowMs / 1000), operatorNonce: 50 });
  const rpcDead = 'https://rpc-dead-p2.invalid';
  const rpcLive = 'https://rpc-live-p2.invalid';
  let deadCalls = 0;
  let liveCalls = 0;
  const rpcFetch = makeJsonRpcFetchFromChain(chainRpc, (url) => {
    if (url === rpcDead) {
      deadCalls++;
      return new Response('Service Unavailable', { status: 503 });
    }
    if (url === rpcLive) {
      liveCalls++;
    }
    return null;
  });
  const engRpc = new ApyxFlashLoopEngine({
    dataDir: dirRpc,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chainRpc.blockNumber }),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === rpcDead || url === rpcLive) return rpcFetch(input, init);
      return makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n })(input, init);
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await engRpc.setupWallet({
      ...BASE_WALLET,
      rpcUrl: rpcDead,
      rpcUrls: [rpcDead, rpcLive],
    });
    const deadCallsAfterSetup = deadCalls;
    assert.ok(deadCallsAfterSetup >= 1, 'initial call must probe rpcDead and put it on cooldown');
    assert.ok(liveCalls >= 1, 'initial call must fail over cleanly to rpcLive');

    // Subsequent refresh & emergency pause MUST reuse cached FailoverFlashLoopRpc and SKIP cooled-down rpcDead!
    await (engRpc as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    await engRpc.vaultEmergencyPause({ requestId: 'p2b-cd-pause', confirmWallet: VAULT_ADDR }, 'sess-cd');
    assert.equal(deadCalls, deadCallsAfterSetup, 'P2 :3128: cooled-down rpcDead MUST be skipped on subsequent refresh & emergency pause');
    assert.ok(liveCalls > 1, 'subsequent calls must go directly to healthy rpcLive');
  } finally {
    await engRpc.drain();
    rmSync(dirRpc, { recursive: true, force: true });
  }
});

test('v0.206.0 R3 #32 [P0 #1]: de-leverage post-LTV invariant (emergency high-slippage binary split Scenarios A/A2/A3 & off-hours deep-impact Scenario B2)', async () => {
  // 0) Pure BigInt unit checks for verifyDeLoopPostLtvInvariant & topUpBudgetRaw
  const col100k = 100_000n * 10n ** 18n;
  const oraclePrice24 = 1_435_500_000_000_000_000_000_000n; // 1.4355e24 -> colVal = 143,550 USDC
  const debt75Pct = 107_662_500_000n; // 75.00% oracle LTV
  const withdraw50k = 50_000n * 10n ** 18n;
  // Scenario A: spotSell = 0.80 * oracle = 1.1484 -> expectedOut = 57,420 USDC; 1000 bps minOut = 51,678 USDC
  const expectedOutA = 57_420_000_000n;
  const minOutA = 51_678_000_000n;
  const safeMinA = computeSafeRepaySharesFromMinOut({
    minLoanOutRaw: minOutA,
    debtRaw: debt75Pct,
    borrowSharesRaw: debt75Pct,
  });
  const checkMinA = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt75Pct,
    beforeBorrowSharesRaw: debt75Pct,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: safeMinA.repaySharesRaw,
    morphoOraclePrice: oraclePrice24,
  });
  assert.equal(checkMinA.ok, false, 'Scenario A: minOut-discounted 47.85% repay vs 50% withdraw MUST fail strictlyReducedLtv');
  assert.equal(checkMinA.strictlyReducedLtv, false);

  const safeExpA = computeSafeRepaySharesFromMinOut({
    minLoanOutRaw: expectedOutA,
    debtRaw: debt75Pct,
    borrowSharesRaw: debt75Pct,
    interestBufferBps: 50,
  });
  const checkExpA = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt75Pct,
    beforeBorrowSharesRaw: debt75Pct,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: safeExpA.repaySharesRaw,
    morphoOraclePrice: oraclePrice24,
  });
  assert.equal(checkExpA.ok, true, 'Scenario A: expectedOut-based repay (~53.06% > 50%) MUST satisfy strictlyReducedLtv');
  assert.equal(checkExpA.strictlyReducedLtv, true);
  assert.ok((checkExpA.afterProjectedLtvBps ?? 10_000) < 7_500, 'Scenario A: post-trade oracle LTV must strictly drop below 75%');

  // With topUpBudgetRaw (idle USDC <= maxEquityTopUpPerTx), minOut + topUp ALSO passes strictlyReducedLtv!
  const safeMinWithTopUp = computeSafeRepaySharesFromMinOut({
    minLoanOutRaw: minOutA,
    topUpBudgetRaw: 5_000_000_000n,
    debtRaw: debt75Pct,
    borrowSharesRaw: debt75Pct,
  });
  const checkMinWithTopUp = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt75Pct,
    beforeBorrowSharesRaw: debt75Pct,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: safeMinWithTopUp.repaySharesRaw,
    morphoOraclePrice: oraclePrice24,
  });
  assert.equal(checkMinWithTopUp.ok, true, 'topUpBudgetRaw must allow safeFromMin to satisfy strictlyReducedLtv');

  // 1) Engine E2E: Scenarios A, A2, A3 (emergency binary-split) + Scenario B2 (off-hours deep price impact)
  const dir = tempDir('apyx-fl-r3-p01-');
  let nowMs = 1_800_000_000_000;
  let blk = 26_910_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 10,
    collateralApy: col100k,
    debtUsdc: debt75Pct,
    borrowShares: debt75Pct,
    oraclePrice: oraclePrice24,
    usdcBalance: 5_000n * 1_000_000n, // enough for start(); zeroed below once position is open
    ltvBps: 7_500n,
    healthFactor1e4: 10_200n, // critical (< 1.03) -> emergencySlippageBps = 1000 bps
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxLtvBps: 8_200,
      maxEquityTopUpPerTx: 0n,
      maxTotalDebt: 500_000n * 1_000_000n,
      maxDebtIncreasePerTx: 500_000n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  let snap = makeSnapshot({
    now: nowMs,
    blockNumber: blk,
    cappedCr: 0.99,
    strcMark: 81.25, // projectedLtv ~ 88.24% >= emergencyDeLoopLtvPct (80%)
    apxSell: 0.80,
    apyInApx: 1.4355,
  });

  // Dynamic route pricing hook controlled per scenario
  let closeQuoteHandler: (amountInRaw: bigint) => bigint | null = () => null;
  const customFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api-v2.pendle.finance/')) {
      return new Response('disabled for deterministic paraswap pricing', { status: 500 });
    }
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const parsed = new URL(url);
      const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
      const out = closeQuoteHandler(amtIn);
      if (out === null) return new Response('no route for size', { status: 500 });
      return new Response(JSON.stringify({
        priceRoute: {
          destAmount: out.toString(),
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          gasCost: '700000',
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return makeRouterAndBuilderFetch({
      paraswapOpenOut: 1n,
      pendleOpenOut: 1n,
      paraswapCloseOut: 1n,
      pendleCloseOut: 1n,
      builderCalls,
    })(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: customFetch,
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.saveConfig({
      requestId: 'r3-p01-cfg',
      expectedRevision: 1,
      config: {
        ...singleRung(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75 }),
        maxSlippageBps: 400, // critical emergencySlippageBps = min(1000, max(1200, 500)) = 1000 bps
        emergencyDeLoopLtvPct: 80,
        targetExitCrRatioPct: 99.5,
      },
    }, 'sess-r3-p01');
    await engine.start({
      requestId: 'r3-p01-start',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r3-p01');

    chain.usdcBalance = 0n; // zero idle USDC so emergency/off-hours cannot rely on operatorRepay
    binanceState.shortQty = '100.00';
    engine.store.insertPosition({
      id: 'pos-r3-p01-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 35_887.5,
      debtUsdc: 107_662.5,
      collateralApy: 100_000,
      equityUsdcRaw: '35887500000',
      debtUsdcRaw: debt75Pct.toString(),
      collateralApyRaw: col100k.toString(),
      borrowSharesRaw: debt75Pct.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.4355,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '11'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 1,
      targetHedgeQty: '100.00',
      hedgeQty: '100.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    const resetPendingDeloop = () => {
      for (const tx of engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR)) {
        engine.store.updateTx({ ...tx, status: 'dropped', updatedAt: nowMs });
      }
      const p = engine.store.getPosition('pos-r3-p01-1')!;
      engine.store.updatePosition({ ...p, status: 'hedged', updatedAt: nowMs });
    };

    // Scenario A: oracleLtv = 75%, emergencySlippageBps = 1000, spotSell = 0.80 * oracle, 100% route fails -> 50% binary split!
    closeQuoteHandler = (amtIn) => {
      if (amtIn >= 90_000n * 10n ** 18n) return null; // force 100% fallback to 50%
      // 1.1484 USDC / apyUSD (0.80 * 1.4355)
      return (amtIn * 1_148_400n) / (10n ** 18n);
    };
    await engine.maintenanceTick();
    const txA = engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).find(t => t.kind === 'deloop');
    assert.ok(txA, 'Scenario A: emergency 50% binary split MUST submit a deloop tx');
    const ctxA = JSON.parse(txA!.contextJson ?? '{}') as { repaySharesRaw: string; withdrawApyRaw: string; closeAll: boolean };
    assert.equal(ctxA.closeAll, false);
    assert.equal(BigInt(ctxA.withdrawApyRaw), withdraw50k);
    assert.ok(
      BigInt(ctxA.repaySharesRaw) * col100k > debt75Pct * BigInt(ctxA.withdrawApyRaw),
      `Scenario A: repayShares (${ctxA.repaySharesRaw}) MUST strictly exceed 50% withdraw ratio (lower LTV < 75%, not raise to 78.21%)`,
    );
    // R3 #54 P0: repayAssets must survive 300 bps real swap slippage with topUpBudget=0!
    const repayAssetsA = (debt75Pct * BigInt(ctxA.repaySharesRaw) + debt75Pct - 1n) / debt75Pct;
    const swapOutA300Bps = (expectedOutA * 9_700n) / 10_000n;
    assert.ok(
      repayAssetsA <= swapOutA300Bps,
      `Scenario A (P0): repayAssets (${repayAssetsA}) MUST stay <= 300bps-slipped swap output (${swapOutA300Bps}) with topUpBudget=0`,
    );
    resetPendingDeloop();

    // Scenario A2: oracleLtv = 84% (> maxLtvBps = 82%), spotSell = 0.92 * oracle, emergencySlippageBps = 1000 -> 50% binary split MUST still satisfy strictlyReducedDebtAndLtv!
    const debt84Pct = 120_582_000_000n; // 84.00% oracle LTV
    nowMs += 15_000;
    blk += 1;
    chain.blockNumber = blk;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.debtUsdc = debt84Pct;
    chain.borrowShares = debt84Pct;
    chain.ltvBps = 8_400n;
    chain.healthFactor1e4 = 10_238n;
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, strcMark: 100 });
    closeQuoteHandler = (amtIn) => {
      if (amtIn >= 90_000n * 10n ** 18n) return null; // force 100% fallback to 50%
      // 0.92 * 1.4355 = 1.32066 USDC / apyUSD -> expectedOut = 66,033 USDC (~54.76%), 1000bps minOut = 59,429.7 (~49.29% < 50%!)
      return (amtIn * 1_320_660n) / (10n ** 18n);
    };
    await engine.maintenanceTick();
    const txA2 = engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).find(t => t.kind === 'deloop');
    assert.ok(txA2, 'Scenario A2: emergency 50% split above maxLtvBps MUST submit using expectedOut repay');
    const ctxA2 = JSON.parse(txA2!.contextJson ?? '{}') as { repaySharesRaw: string; withdrawApyRaw: string };
    assert.ok(
      BigInt(ctxA2.repaySharesRaw) * col100k > debt84Pct * BigInt(ctxA2.withdrawApyRaw),
      `Scenario A2: repayShares (${ctxA2.repaySharesRaw}) MUST satisfy strictlyReducedDebtAndLtv above maxLtvBps to avoid TotalLtvExceeded()`,
    );
    const expectedOutA2 = (withdraw50k * 1_320_660n) / (10n ** 18n);
    const repayAssetsA2 = (debt84Pct * BigInt(ctxA2.repaySharesRaw) + debt84Pct - 1n) / debt84Pct;
    const swapOutA2_300Bps = (expectedOutA2 * 9_700n) / 10_000n;
    assert.ok(
      repayAssetsA2 <= swapOutA2_300Bps,
      `Scenario A2 (P0): repayAssets (${repayAssetsA2}) MUST stay <= 300bps-slipped swap output (${swapOutA2_300Bps}) with topUpBudget=0`,
    );
    resetPendingDeloop();

    // Scenario A3: Extreme crash (oracleLtv = 84%, spotSell = 0.70 * oracle, topUpBudget = 0): even expectedOut cannot lower LTV -> MUST REJECT all partial slices!
    nowMs += 120_000; // advance past KEEPER_ALERT_COOLDOWN_MS
    blk += 1;
    chain.blockNumber = blk;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, strcMark: 100 });
    alerts.length = 0;
    closeQuoteHandler = (amtIn) => {
      if (amtIn >= 90_000n * 10n ** 18n) return null;
      // 0.70 * 1.4355 = 1.00485 USDC / apyUSD -> 50k sells for 50,242.5 USDC (41.67% < 50%!)
      return (amtIn * 1_004_850n) / (10n ** 18n);
    };
    await engine.maintenanceTick();
    const txA3 = engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).find(t => t.kind === 'deloop');
    assert.equal(txA3, undefined, 'Scenario A3: MUST NOT submit any LTV-raising partial deloop when even expectedOut cannot strictly reduce LTV');
    assert.ok(
      alerts.some(a => a.category === 'apyx-fault' && a.text.includes('紧急降杠杆全部档位受阻')),
      'Scenario A3: must emit apyx-fault alert when all emergency tiers fail safely',
    );

    // Scenario B2: Off-hours pre-de-leverage where 1k spot probe looks benign (~1.16 USDC/apyUSD),
    // but live large partial route has deep 18% price impact (~0.9512 USDC/apyUSD < debt/col = 1.091) ->
    // MUST NOT submit LTV-raising partial tx, MUST re-solve and escalate cleanly to closeAll!
    const debt76Pct = 109_098_000_000n; // 76.00% oracle LTV (1.09098 USDC/apyUSD)
    nowMs += 120_000;
    blk += 1;
    chain.blockNumber = blk;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.debtUsdc = debt76Pct;
    chain.borrowShares = debt76Pct;
    chain.ltvBps = 7_600n;
    chain.healthFactor1e4 = 11_315n;
    const offHoursCrUpdatedAt = nowMs - 3 * 3_600_000;
    chain.crUpdatedAtSec = BigInt(Math.floor(offHoursCrUpdatedAt / 1000));
    binanceState.bid = '96.10';
    binanceState.ask = '96.30';
    // cappedCr = 0.99, strcMark = 96.2 -> liveEstimatedCr ~ 0.96 -> projectedLtv ~ 78.38% (> 75% offHoursSafe, < 80% emergency)
    // 1k probe: apxSell = 0.812, apyInApx = 1.432 -> apySpotSellPrice ~ 1.159 > 1.091 (so initial plan is PARTIAL, not closeAll!)
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      cappedCrUpdatedAt: offHoursCrUpdatedAt,
      cappedCrOffHours: true,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcMark: 96.2,
      apxSell: 0.812,
      apxBuy: 0.816,
      apyInApx: 1.432,
    });
    const quotedAmountsB2: bigint[] = [];
    closeQuoteHandler = (amtIn) => {
      quotedAmountsB2.push(amtIn);
      if (amtIn < col100k) {
        // Deep 18% impact on large partial slice: 0.9512 USDC/apyUSD (< debt/col 1.09098 -> would raise LTV 76% -> 76.74%!)
        return (amtIn * 951_200n) / (10n ** 18n);
      }
      // closeAll full unwind succeeds cleanly (LTV -> 0%)
      return 112_000_000_000n;
    };
    await (engine as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(blk, new AbortController().signal);
    const txB2 = engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).find(t => t.kind === 'deloop');
    assert.ok(txB2, 'Scenario B2: off-hours must escalate to closeAll after rejecting deep-impact partial slice');
    const ctxB2 = JSON.parse(txB2!.contextJson ?? '{}') as { closeAll: boolean; repaySharesRaw: string; withdrawApyRaw: string };
    assert.ok(quotedAmountsB2.some(a => a < col100k), 'Scenario B2: must first attempt the partial plan derived from 1k probe');
    assert.equal(ctxB2.closeAll, true, 'Scenario B2: MUST escalate to closeAll instead of submitting an LTV-raising partial tx');
    assert.equal(BigInt(ctxB2.repaySharesRaw), debt76Pct, 'Scenario B2: closeAll must repay full borrowShares (LTV -> 0%)');
    assert.equal(BigInt(ctxB2.withdrawApyRaw), col100k, 'Scenario B2: closeAll must withdraw full collateral');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 R3 #32 [P0 #2]: L054 lagging block B-1 read never falsely liquidates block B open (tip_confirmed & finalized) & refreshWalletOnchainState minBlockNumber returns false', async () => {
  const dir = tempDir('apyx-fl-r3-p02-');
  let nowMs = 1_800_000_000_000;
  const openBlockB = 26_920_010;
  const laggingBlock = openBlockB - 1;
  const hashLag = '0x' + 'c1'.repeat(32);
  const hashB = '0x' + 'c2'.repeat(32);
  const openTxHash = '0x' + 'e4'.repeat(32);
  const chain = defaultMockChain({
    blockNumber: laggingBlock,
    finalizedBlockNumber: laggingBlock - 20,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 20,
    collateralApy: 0n, // lagging block B-1 still shows ZERO collateral!
    debtUsdc: 0n,
    borrowShares: 0n,
  });
  chain.blockHashes.set(laggingBlock, hashLag);
  chain.blockHashes.set(openBlockB, hashB);

  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const snap = makeSnapshot({ now: nowMs, blockNumber: openBlockB, cappedCr: 0.99, strcMark: 100 });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.start({
      requestId: 'r3-p02-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r3-p02');

    // 1) refreshWalletOnchainState(..., minBlockNumber = B) MUST return false when RPC lags at B - 1!
    const aligned = await (engine as unknown as {
      refreshWalletOnchainState(s: AbortSignal, f: boolean, m?: number): Promise<boolean>;
    }).refreshWalletOnchainState(new AbortController().signal, true, openBlockB);
    assert.equal(aligned, false, 'L054: refreshWalletOnchainState MUST return false when RPC block B-1 < minBlockNumber B');

    // Insert newly opened & hedged position confirmed at block B (tip_confirmed)
    binanceState.shortQty = '50.00';
    const posId = 'pos-r3-l054-open';
    const txId = 'tx-r3-l054-open';
    engine.store.insertPosition({
      id: posId,
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 5_000,
      debtUsdc: 5_000,
      collateralApy: 10_000,
      equityUsdcRaw: '5000000000',
      debtUsdcRaw: '5000000000',
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '5000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 1,
      targetHedgeQty: '50.00',
      hedgeQty: '50.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    engine.store.insertTx({
      id: txId,
      kind: 'open',
      mode: 'live',
      positionId: posId,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      finalizedBlockHash: null,
      replacementTxHash: null,
      txHash: openTxHash,
      nonce: 19,
      targetBlock: openBlockB,
      blockNumber: openBlockB,
      blockHash: hashB,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '500000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.005,
      equityUsdc: 5_000,
      debtDeltaUsdc: 5_000,
      apyDelta: 10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: openBlockB + 4,
      contextJson: null,
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    // 2) maintenanceTick with lagging RPC at block B-1 (collateralApy=0) MUST NOT falsely liquidate block-B tip_confirmed open!
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition(posId)?.status, 'hedged', 'L054: lagging B-1 read must NOT mark block-B tip_confirmed open as liquidated');
    assert.equal(engine.stateView().status, 'running', 'L054: lagging B-1 read must NOT halt engine');
    assert.equal(binanceState.placed.length, 0, 'L054: lagging B-1 read must NOT close fresh STRC short');
    assert.equal(binanceState.shortQty, '50.00');

    // 3) Even after open tx is promoted to finalized at block B, a lagging read replica at B-1 MUST STILL be guarded!
    engine.store.updateTx({
      ...engine.store.getTx(txId)!,
      finalityState: 'finalized',
      finalizedBlockHash: hashB,
      updatedAt: nowMs + 1_000,
    });
    nowMs += 15_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.equal(engine.store.getPosition(posId)?.status, 'hedged', 'L054: lagging B-1 read must NOT mark block-B finalized open as liquidated');
    assert.equal(engine.stateView().status, 'running');
    assert.equal(binanceState.placed.length, 0, 'L054: lagging B-1 read on finalized open must still preserve STRC short');

    // 4) Once RPC catches up to block >= B and collateralApy is STILL 0n (genuine liquidation!), conservation MUST trigger & unwind!
    nowMs += 15_000;
    chain.blockNumber = openBlockB;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await engine.maintenanceTick();
    assert.equal(engine.stateView().status, 'halted', 'genuine zero collateral at block >= B MUST trigger security halt');
    assert.equal(engine.stateView().haltKind, 'security');
    assert.equal(engine.store.getPosition(posId)?.status, 'attention');
    assert.equal(binanceState.shortQty, '0.00', 'genuine liquidation at block >= B MUST unwind STRC short');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 R3 #32 [P1 #3]: raw single-tick vaultRate outlier never poisons apyVaultRatePeak & resetVaultRatePeak(overridePeak)', async () => {
  const dir = tempDir('apyx-fl-r3-p13-');
  const nowMs = 1_800_000_000_000;
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_930_000, vaultRate: 1.45, apyVaultRatePeak: 1.45 });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  const checkAnom = (s: ApyxSnapshotView) => {
    const ctx = (engine as unknown as { deriveMarketContext(x: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(s, 100);
    return (engine as unknown as {
      checkFundamentalAnomalies(x: ApyxSnapshotView, c: unknown): { ok: boolean; code?: string; halt?: boolean; haltKind?: string };
    }).checkFundamentalAnomalies(s, ctx);
  };
  const getPeak = () => (engine as unknown as { apyVaultRatePeak: number | null }).apyVaultRatePeak;

  try {
    // 1) Normal confirmed peak 1.45
    assert.equal(checkAnom(snap).ok, true);
    assert.equal(getPeak(), 1.45);

    // 2) Single-tick raw RPC outlier vaultRate=5.0 while feed.ts confirmed peak stays 1.45 -> MUST NOT poison peak!
    const outlier1 = makeSnapshot({ now: nowMs + 5_000, blockNumber: 26_930_001, vaultRate: 5.0, apyVaultRatePeak: 1.45 });
    assert.equal(checkAnom(outlier1).ok, true);
    assert.equal(getPeak(), 1.45, 'P1 #3: raw single-tick vaultRate=5.0 MUST NOT advance apyVaultRatePeak');

    // 3) Insane corrupted peak > 100 (e.g. 1000) MUST ALSO be rejected by MAX_SANE_VAULT_RATE=100!
    const outlier2 = makeSnapshot({ now: nowMs + 10_000, blockNumber: 26_930_002, vaultRate: 1000, apyVaultRatePeak: 1000 });
    assert.equal(checkAnom(outlier2).ok, true);
    assert.equal(getPeak(), 1.45, 'P1 #3: insane apyVaultRatePeak > 100 MUST be ignored');

    // 4) Next normal tick (1.45) does NOT falsely trigger security drawdown halt!
    const normalAfter = makeSnapshot({ now: nowMs + 15_000, blockNumber: 26_930_003, vaultRate: 1.45, apyVaultRatePeak: 1.45 });
    assert.equal(checkAnom(normalAfter).ok, true, 'P1 #3: normal tick after single-tick outlier must NOT trigger false drawdown halt');

    // 5) Confirmed peak advances to 1.48, then genuine drawdown to 1.46 triggers security halt!
    const confirmedHigher = makeSnapshot({ now: nowMs + 20_000, blockNumber: 26_930_004, vaultRate: 1.48, apyVaultRatePeak: 1.48 });
    assert.equal(checkAnom(confirmedHigher).ok, true);
    assert.equal(getPeak(), 1.48);
    const realDrop = makeSnapshot({ now: nowMs + 25_000, blockNumber: 26_930_005, vaultRate: 1.46, apyVaultRatePeak: 1.48 });
    const dropRes = checkAnom(realDrop);
    assert.equal(dropRes.ok, false);
    assert.equal(dropRes.code, 'apy_vault_rate_drawdown');
    assert.equal(dropRes.haltKind, 'security');

    // 6) resetVaultRatePeak(overridePeak?: number | null) behavior across explicit & omitted args
    assert.deepEqual(engine.resetVaultRatePeak(null), { previousPeak: 1.48, peak: null });
    assert.deepEqual(engine.resetVaultRatePeak(1.46), { previousPeak: null, peak: 1.46 });
    assert.deepEqual(engine.resetVaultRatePeak(500), { previousPeak: 1.46, peak: null }, 'insane overridePeak > 100 must sanitize to null');

    // Omitted arg on stale / rpc-down / fresh snapshot:
    snap = makeSnapshot({ now: nowMs + 30_000, vaultRate: 1.47, apyVaultRatePeak: 1.47, stale: true, rpcOk: true });
    assert.equal(engine.resetVaultRatePeak().peak, null, 'omitted resetVaultRatePeak on stale snapshot MUST reset to null');
    snap = makeSnapshot({ now: nowMs + 30_000, vaultRate: 1.47, apyVaultRatePeak: 1.47, stale: false, rpcOk: false });
    assert.equal(engine.resetVaultRatePeak().peak, null, 'omitted resetVaultRatePeak on rpc.ok=false MUST reset to null');
    snap = makeSnapshot({ now: nowMs + 30_000, vaultRate: 5.0, apyVaultRatePeak: 1.47, stale: false, rpcOk: true });
    assert.equal(engine.resetVaultRatePeak().peak, 1.47, 'omitted resetVaultRatePeak on fresh RPC adopts confirmed apyVaultRatePeak (never raw outlier 5.0)');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.206.0 R3 #32 [P1 #4]: FlashLoopStrcHedger re-verifies shared L205 closeable cap on every unwind attempt > 1 (mid-slice ADL & post-GTX ADL)', async () => {
  const dir = tempDir('apyx-fl-r3-p14-');
  const nowMs = 1_800_000_000_000;
  const alerts: Array<{ category: string; text: string }> = [];
  const coordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
  // Register sibling CoW engine holding 10.00 STRC short on the same Binance account!
  const cowAccountKey = hedgeAccountKey(BINANCE_BINDING);
  coordinator.registerParticipant({
    engineId: 'cow',
    accountKey: () => cowAccountKey,
    readLedger: () => ({
      hasUnknownBinding: false,
      hasAttention: false,
      ownNetShort: '10.00',
      ledgerError: null,
      unsettledOrders: [],
      inFlightCount: 0,
      activeOnAccount: true,
    }),
    isExternallyBusy: () => true,
  });

  // Part A: Mid-slice ADL (> $10k -> 3+ slices; after slice 1 fills, external ADL drops remoteShort to CoW's 10.00!)
  const binanceStateA: FakeBinanceState = {
    bid: '99.95',
    ask: '100.05',
    now: () => nowMs,
    shortQty: '160.00', // CoW 10 + Flash-Loop 150
    longQty: '0',
    openOrders: [],
    placed: [],
    onAfterPlace: () => {
      // Immediately after slice 1 fills, simulate external ADL wiping all remaining FL short, leaving ONLY CoW's 10.00!
      binanceStateA.shortQty = '10.00';
    },
  };
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_940_000, cappedCr: 0.99, strcMark: 100 });
  const engineA = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceStateA),
    binanceBinding: BINANCE_BINDING,
    l205Coordinator: coordinator,
    onAlert: (category, text) => alerts.push({ category, text }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    const posA = 'pos-r3-p14-slice';
    engineA.store.insertPosition({
      id: posA,
      mode: 'live',
      status: 'unwinding',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: cowAccountKey,
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 5_000,
      debtUsdc: 10_000,
      collateralApy: 10_000,
      equityUsdcRaw: '5000000000',
      debtUsdcRaw: '10000000000',
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '10000000000',
      closedCollateralApyRaw: (10_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: '10000000000',
      entryPriceUsdc: 1.5,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '41'.repeat(32),
      closeTxHash: '0x' + '42'.repeat(32),
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 1,
      targetHedgeQty: '150.00',
      hedgeQty: '150.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    const hedgerA = (engineA as unknown as {
      hedger: {
        unwindShort(id: string, qty: string, cfg: FlashLoopConfig, s: AbortSignal, ref?: number | null, urgent?: boolean): Promise<{ ok: boolean; filledQty: string; attentionReason: string | null }>;
      };
    }).hedger;
    const resA = await hedgerA.unwindShort(posA, '150.00', DEFAULT_FLASH_LOOP_CONFIG, new AbortController().signal, 100, true);
    assert.equal(binanceStateA.placed.length, 1, 'P1 #4: MUST stop after slice 1 when mid-slice ADL leaves 0 closeable remote short');
    assert.equal(binanceStateA.shortQty, '10.00', 'P1 #4: sibling CoW 10.00 STRC short MUST remain 100% untouched after mid-slice ADL');
    assert.equal(resA.ok, false);
    assert.ok(resA.attentionReason, 'P1 #4: mid-slice ADL cutoff must escalate attentionReason');
    assert.equal(engineA.store.getPosition(posA)?.status, 'attention');
  } finally {
    await engineA.drain();
    rmSync(dir, { recursive: true, force: true });
  }

  // Part B: Post-GTX wait ADL (attempt 1 GTX cancels unfilled while ADL drops remoteShort 20 -> 12; CoW holds 10 -> attempt 2 closes ONLY 2!)
  const dirB = tempDir('apyx-fl-r3-p14-gtx-');
  const canceledB: OrderRequest[] = [];
  const binanceStateB: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10', // spreadBps = 20 >= 3 -> GTX maker on attempt 1
    now: () => nowMs,
    shortQty: '20.00', // CoW 10 + FL 10
    longQty: '0',
    openOrders: [],
    placed: [],
    canceled: canceledB,
    postOnly: true,
    gtxOpenThenFill: true,
    queryResponses: [{
      clientOrderId: 'ignored',
      remoteId: 'bn-gtx-1',
      symbol: 'STRCUSDT',
      side: 'buy',
      quantity: '10.00',
      status: 'new',
      terminal: false,
      filledQuantity: '0',
      averagePrice: null,
      updatedAt: nowMs,
    }],
    onAfterCancel: () => {
      // ADL occurred during the 2s GTX wait: remoteShort drops from 20.00 -> 12.00 (only 2.00 belongs to FL; 10.00 belongs to CoW!)
      binanceStateB.shortQty = '12.00';
    },
  };
  const binanceB = makeFakeBinance(binanceStateB);
  const cancelB = binanceB.cancel.bind(binanceB);
  binanceB.cancel = async (account, order, options) => {
    // 通用替身默认另编撤单编号。此处模拟原号查询已确认零成交终态，继续验证 ADL 后的平空上限。
    assert.equal(options.remoteId, 'bn-1');
    return { ...await cancelB(account, order, options), remoteId: 'bn-1' };
  };
  const engineB = new ApyxFlashLoopEngine({
    dataDir: dirB,
    getMonitorSnapshot: () => snap,
    binance: binanceB,
    binanceBinding: BINANCE_BINDING,
    l205Coordinator: coordinator,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    const posB = 'pos-r3-p14-gtx';
    engineB.store.insertPosition({
      id: posB,
      mode: 'live',
      status: 'unwinding',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: cowAccountKey,
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 500,
      debtUsdc: 500,
      collateralApy: 1_000,
      equityUsdcRaw: '500000000',
      debtUsdcRaw: '500000000',
      collateralApyRaw: (1_000n * 10n ** 18n).toString(),
      borrowSharesRaw: '500000000',
      closedCollateralApyRaw: (1_000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: '500000000',
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '43'.repeat(32),
      closeTxHash: '0x' + '44'.repeat(32),
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 1,
      targetHedgeQty: '10.00',
      hedgeQty: '10.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    const hedgerB = (engineB as unknown as {
      hedger: {
        unwindShort(id: string, qty: string, cfg: FlashLoopConfig, s: AbortSignal, ref?: number | null, urgent?: boolean): Promise<{ ok: boolean; filledQty: string; attentionReason: string | null }>;
      };
    }).hedger;
    const resB = await hedgerB.unwindShort(posB, '10.00', DEFAULT_FLASH_LOOP_CONFIG, new AbortController().signal, 100, false);
    assert.equal(canceledB.length, 1, 'attempt 1 GTX order must cancel after wait');
    assert.equal(binanceStateB.placed.length, 2, 'must place GTX attempt 1 (10.00) and re-clamped attempt 2 (2.00)');
    assert.equal(binanceStateB.placed[0]!.timeInForce, 'gtx');
    assert.equal(binanceStateB.placed[1]!.quantity, '2', 'P1 #4: attempt 2 after GTX wait MUST clamp to fresh maxCloseableRemoteShort (12 - 10 = 2)');
    assert.equal(binanceStateB.shortQty, '10.00', 'P1 #4: CoW 10.00 STRC short MUST stay completely untouched after post-GTX ADL');
    assert.equal(resB.filledQty, '2');
  } finally {
    await engineB.drain();
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('v0.206.0 R3 #32 [P2 #5]: final-attempt unwind spread cap (500 bps default / 1000 bps hard ceiling) rejects extreme spread, emits apyx-fault, and allows bounded emergency band', async () => {
  assert.equal(FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS, 500);
  assert.equal(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, 1_000);
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_950_000, cappedCr: 0.99, strcMark: 100 });

  const runSpreadCase = async (opts: {
    bid: string;
    ask: string;
    finalUnwindMaxSpreadBps?: number;
    allowWideIocFill?: boolean;
  }) => {
    const dir = tempDir('apyx-fl-r3-p25-');
    const alerts: Array<{ category: string; text: string }> = [];
    const binanceState: FakeBinanceState = {
      bid: opts.bid,
      ask: opts.ask,
      now: () => nowMs,
      shortQty: '10.00',
      longQty: '0',
      openOrders: [],
      placed: [],
      rejectLimitOrders: true,
      onBeforePlace: (req) => {
        // Allow ONLY the final wide-IOC order (> 400 bps over ask, avoiding attempt 3's 250 bps IOC) to fill in Case C!
        if (opts.allowWideIocFill && req.type === 'limit' && req.limitPrice && Number(req.limitPrice) > Number(opts.ask) * 1.04) {
          binanceState.rejectLimitOrders = false;
        }
      },
    };
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binanceState),
      binanceBinding: BINANCE_BINDING,
      ...(opts.finalUnwindMaxSpreadBps !== undefined ? { finalUnwindMaxSpreadBps: opts.finalUnwindMaxSpreadBps } : {}),
      onAlert: (category, text) => alerts.push({ category, text }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      const posId = 'pos-r3-p25';
      engine.store.insertPosition({
        id: posId,
        mode: 'live',
        status: 'unwinding',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
        marketKey: 'apyusd-usdc',
        marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
        equityUsdc: 500,
        debtUsdc: 500,
        collateralApy: 1_000,
        equityUsdcRaw: '500000000',
        debtUsdcRaw: '500000000',
        collateralApyRaw: (1_000n * 10n ** 18n).toString(),
        borrowSharesRaw: '500000000',
        closedCollateralApyRaw: (1_000n * 10n ** 18n).toString(),
        repaidDebtUsdcRaw: '500000000',
        entryPriceUsdc: 1.0,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        routerUsed: 'paraswap',
        openTxHash: '0x' + '51'.repeat(32),
        closeTxHash: '0x' + '52'.repeat(32),
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 1,
        targetHedgeQty: '10.00',
        hedgeQty: '10.00',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100.00',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
        closedAt: null,
      });
      const hedger = (engine as unknown as {
        hedger: {
          unwindShort(id: string, qty: string, cfg: FlashLoopConfig, s: AbortSignal, ref?: number | null, urgent?: boolean): Promise<{ ok: boolean; filledQty: string; attentionReason: string | null }>;
        };
      }).hedger;
      const res = await hedger.unwindShort(posId, '10.00', DEFAULT_FLASH_LOOP_CONFIG, new AbortController().signal, 100, true);
      const posStatus = engine.store.getPosition(posId)?.status;
      return { res, placed: binanceState.placed, shortQty: binanceState.shortQty, alerts, posStatus };
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // Case A: 5000 bps extreme spread (bid=90, ask=150) -> MUST reject final attempt, emit apyx-fault, escalate attention!
  const caseA = await runSpreadCase({ bid: '90.00', ask: '150.00' });
  assert.equal(caseA.res.ok, false, 'P2 #5 Case A: 5000 bps spread MUST be rejected on final attempt');
  assert.equal(caseA.placed.length, 3, 'Case A: only attempts 1-3 normal LIMIT_IOC tried; attempt 5 final unwind MUST NOT send order');
  assert.equal(caseA.placed.some(o => o.type === 'market'), false, 'Case A: zero market orders sent');
  assert.equal(caseA.shortQty, '10.00');
  assert.equal(caseA.posStatus, 'attention');
  assert.ok(caseA.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('极端点差拒单')), 'Case A: must emit apyx-fault extreme-spread alert');

  // Case B: Injected finalUnwindMaxSpreadBps=5000 MUST be clamped to hard 1000 bps ceiling -> 1200 bps spread STILL rejected!
  const caseB = await runSpreadCase({ bid: '94.00', ask: '106.00', finalUnwindMaxSpreadBps: 5_000 });
  assert.equal(caseB.res.ok, false, 'P2 #5 Case B: 1200 bps spread MUST still be rejected even with finalUnwindMaxSpreadBps=5000 (clamped to 1000 bps)');
  assert.equal(caseB.placed.length, 3);
  assert.equal(caseB.posStatus, 'attention');
  assert.ok(caseB.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('应急上限 1000 bps')), 'Case B: alert must reflect 1000 bps hard ceiling');

  // Case C: 600 bps spread (bid=97.00, ask=103.00, inside [500, 1000) emergency band for default hedgeMaxSpreadBps=250) -> wide LIMIT_IOC & warning!
  const caseC = await runSpreadCase({ bid: '97.00', ask: '103.00', allowWideIocFill: true });
  assert.equal(caseC.res.ok, true, 'P2 #5 Case C: 600 bps spread within [500, 1000) emergency band must succeed via wide LIMIT_IOC');
  assert.equal(caseC.placed.length, 4, 'Case C: attempts 1-3 rejected, attempt 4 skipped market, attempt 5 placed wide LIMIT_IOC');
  assert.equal(caseC.placed[3]!.type, 'limit', 'Case C: final emergency band unwind MUST use bounded wide LIMIT_IOC, never unpriced market');
  assert.equal(caseC.placed[3]!.timeInForce, 'ioc');
  assert.equal(caseC.shortQty, '0.00');
  assert.ok(caseC.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('宽点差应急平空')), 'Case C: must emit apyx-fault wide-spread warning');

  // Case D (R3 #54 P3): NaN / negative finalUnwindMaxSpreadBps MUST sanitize to default ceiling (1000 bps for default hedgeMaxSpreadBps=250) and reject 5000 bps
  const caseDNaN = await runSpreadCase({ bid: '90.00', ask: '150.00', finalUnwindMaxSpreadBps: Number.NaN });
  assert.equal(caseDNaN.res.ok, false, 'P3: NaN finalUnwindMaxSpreadBps MUST sanitize to default ceiling and reject 5000 bps spread');
  assert.equal(caseDNaN.placed.length, 3);
  assert.equal(caseDNaN.posStatus, 'attention');
  assert.ok(caseDNaN.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('应急上限 1000 bps')));
  const caseDNeg = await runSpreadCase({ bid: '90.00', ask: '150.00', finalUnwindMaxSpreadBps: -100 });
  assert.equal(caseDNeg.res.ok, false, 'P3: negative finalUnwindMaxSpreadBps MUST sanitize to default ceiling and reject 5000 bps spread');
  assert.equal(caseDNeg.placed.length, 3);
});

test('v0.206.0 R3 #54 [P0 / P1 / P2]: virtual-share asset rounding invariant, emergency topUpBudget real-slippage survival (200-300 bps), and off-hours non-quote failure never escalates to closeAll', async () => {
  // 1) [P2] 1e6 Morpho virtual-share rounding boundary (MorphoLoopVault.sol:951, 1084)
  const col100k = 100_000n * 10n ** 18n;
  const withdraw50k = 50_000n * 10n ** 18n;
  const debt100k = 100_000_000_000n; // 100,000 USDC (6d)
  const shares1e6Scale = debt100k * 1_000_000n; // Morpho 1e6 virtual share scaling
  const proportionalShares = shares1e6Scale / 2n;

  // +1 share and +999,999 shares satisfy share inequality (>), but repaidAssetsFloor is unchanged (< 1 wei USDC) -> MUST FAIL!
  const boundary1 = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt100k,
    beforeBorrowSharesRaw: shares1e6Scale,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: proportionalShares + 1n,
  });
  assert.equal(boundary1.strictlyReducedLtv, false, 'P2: +1 virtual share (< 1 wei USDC) MUST fail asset inequality matching MorphoLoopVault.sol:1084');
  assert.equal(boundary1.ok, false);

  const boundary999k = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt100k,
    beforeBorrowSharesRaw: shares1e6Scale,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: proportionalShares + 999_999n,
  });
  assert.equal(boundary999k.strictlyReducedLtv, false, 'P2: +999,999 virtual shares (< 1 wei USDC) MUST fail asset inequality');

  // +1,000,000 shares (+1 wei USDC) lowers afterDebtRaw by 1 wei -> MUST PASS!
  const boundary1Wei = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt100k,
    beforeBorrowSharesRaw: shares1e6Scale,
    withdrawCollateralRaw: withdraw50k,
    repaySharesRaw: proportionalShares + 1_000_000n,
  });
  assert.equal(boundary1Wei.strictlyReducedLtv, true, 'P2: +1e6 virtual shares (+1 wei USDC) MUST satisfy both share and asset inequalities');
  assert.equal(boundary1Wei.ok, true);

  // computeEmergencyStrictRepayShares under 1e6 virtual shares computes minStrictSharesRaw >= proportional + 1e6!
  const strictVirtual = computeEmergencyStrictRepayShares({
    beforeCollateralRaw: col100k,
    beforeDebtRaw: debt100k,
    beforeBorrowSharesRaw: shares1e6Scale,
    withdrawCollateralRaw: withdraw50k,
    expectedLoanOutRaw: 55_000_000_000n,
    topUpBudgetRaw: 0n,
  });
  assert.equal(strictVirtual.ok, true);
  assert.ok(strictVirtual.minStrictSharesRaw >= proportionalShares + 1_000_000n);
  assert.equal(strictVirtual.check.strictlyReducedLtv, true);

  // 2) [P0] Engine E2E: emergency partial deLoop with loanBalance > maxEquityTopUpPerTx > 0 survives 200-300 bps real slippage!
  const dir = tempDir('apyx-fl-r3-54-');
  let nowMs = 1_800_000_000_000;
  let blk = 26_960_000;
  const oraclePrice24 = 1_435_500_000_000_000_000_000_000n; // 1.4355e24 -> colVal = 143,550 USDC
  const debt75Pct = 107_662_500_000n; // 75% oracle LTV
  const debt76Pct = 109_098_000_000n; // 76% oracle LTV
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const logs: string[] = [];
  let builderMode: 'accept' | 'reject' = 'accept';
  let closeQuoteHandler: (amtIn: bigint) => bigint | null = () => null;
  const quotedSizes: bigint[] = [];

  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 30,
    collateralApy: col100k,
    debtUsdc: debt75Pct,
    borrowShares: debt75Pct * 1_000_000n, // 1e6 virtual share scaling in E2E too!
    oraclePrice: oraclePrice24,
    usdcBalance: 5_000_000_000n, // loanBalance = 5,000 USDC > maxEquityTopUpPerTx = 2,000 USDC
    ltvBps: 7_500n,
    healthFactor1e4: 10_200n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxLtvBps: 8_200,
      maxEquityTopUpPerTx: 2_000_000_000n, // 2,000 USDC cap
      maxTotalDebt: 500_000n * 1_000_000n,
      maxDebtIncreasePerTx: 500_000n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, strcMark: 100 });

  const customFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api-v2.pendle.finance/')) {
      return new Response('disabled', { status: 500 });
    }
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const parsed = new URL(url);
      const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
      quotedSizes.push(amtIn);
      const out = closeQuoteHandler(amtIn);
      if (out === null) return new Response('no route', { status: 500 });
      return new Response(JSON.stringify({
        priceRoute: {
          destAmount: out.toString(),
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          gasCost: '700000',
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return makeRouterAndBuilderFetch({
      paraswapOpenOut: 1n,
      pendleOpenOut: 1n,
      paraswapCloseOut: 1n,
      pendleCloseOut: 1n,
      builderMode,
      builderCalls,
    })(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: customFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: (line) => logs.push(line),
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.saveConfig({
      requestId: 'r3-54-cfg-1',
      expectedRevision: 1,
      config: {
        ...singleRung(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75 }),
        emergencyDeLoopLtvPct: 80,
        maxSlippageBps: 400,
        targetExitCrRatioPct: 99.5,
      },
    }, 'sess-r3-54');
    const st = await engine.start({
      requestId: 'r3-54-start',
      mode: 'live',
      expectedRevision: 2,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r3-54');

    binanceState.shortQty = '50.00';
    engine.store.insertPosition({
      id: 'pos-r3-54-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 35_887.5,
      debtUsdc: 107_662.5,
      collateralApy: 100_000,
      equityUsdcRaw: '35887500000',
      debtUsdcRaw: debt75Pct.toString(),
      collateralApyRaw: col100k.toString(),
      borrowSharesRaw: (debt75Pct * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.4355,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + '61'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 1,
      targetHedgeQty: '50.00',
      hedgeQty: '50.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    const resetTxAndPos = () => {
      for (const tx of engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR)) {
        engine.store.updateTx({ ...tx, status: 'dropped', updatedAt: nowMs });
      }
      const p = engine.store.getPosition('pos-r3-54-1')!;
      engine.store.updatePosition({ ...p, status: 'hedged', updatedAt: nowMs });
    };

    const callEmergencyDeLoop = (expectedOutUsdc: bigint) => {
      closeQuoteHandler = () => expectedOutUsdc;
      return (engine as unknown as {
        executeDeLoopInternal(p: Record<string, unknown>): Promise<{ contextJson: string | null } | null>;
      }).executeDeLoopInternal({
        blockNumber: chain.blockNumber,
        positionId: null,
        closeAll: false,
        repaySharesOverride: (chain.borrowShares) / 2n,
        withdrawApyOverride: withdraw50k,
        repayFromSwapProceeds: true,
        routerPreference: 'auto',
        signal: new AbortController().signal,
        reason: 'P0 emergency slippage buffer test',
        throwOnError: false,
        manual: false,
        urgent: true,
        emergencyFee: true,
        maxSlippageBpsOverride: 1_000,
        expectedEpoch: (engine as unknown as { controlEpoch: number }).controlEpoch,
        expectedSessionId: st.sessionId,
      });
    };

    // (2a) loanBalance=5,000 > maxEquityTopUpPerTx=2,000 (topUpBudget=2,000), expectedOut=57,420 (Scenario A):
    //      minOut=51,678 -> safeFromMin(51,678+2,000)*0.997 = 53,517 < 53,831 -> enters emergency strict branch!
    //      MUST NOT pre-consume topUpBudget (59,122 would revert EquityLimitExceeded at 60 bps slippage!);
    //      repayAssets must stay <= loanFromSwap even at 300 bps real slippage (AND <= loanFromSwap + 2,000 at 800 bps)!
    const expectedOut2a = 57_420_000_000n;
    const tx2a = await callEmergencyDeLoop(expectedOut2a);
    assert.ok(tx2a, 'P0 (2a): emergency partial deloop must succeed');
    const ctx2a = JSON.parse(tx2a!.contextJson ?? '{}') as { repaySharesRaw: string };
    const repayShares2a = BigInt(ctx2a.repaySharesRaw);
    const repayAssets2a = (debt75Pct * repayShares2a + chain.borrowShares - 1n) / chain.borrowShares;
    const check2a = verifyDeLoopPostLtvInvariant({
      beforeCollateralRaw: col100k,
      beforeDebtRaw: debt75Pct,
      beforeBorrowSharesRaw: chain.borrowShares,
      withdrawCollateralRaw: withdraw50k,
      repaySharesRaw: repayShares2a,
    });
    assert.equal(check2a.ok, true, 'P0 (2a): must satisfy both share & asset strict LTV reduction');
    assert.ok(
      repayAssets2a <= (expectedOut2a * 9_700n) / 10_000n,
      `P0 (2a): repayAssets (${repayAssets2a}) must survive 300 bps slippage (${(expectedOut2a * 9_700n) / 10_000n}) with ZERO topUp consumed`,
    );
    assert.ok(
      repayAssets2a <= (expectedOut2a * 9_200n) / 10_000n + 2_000_000_000n,
      'P0 (2a): must even survive 800 bps real slippage within topUpBudget=2,000',
    );
    resetTxAndPos();

    // (2b) expectedOut=53,000 (< minStrictAssets=53,831.25), loanBalance=5,000, maxEquityTopUpPerTx=4,000 (topUpBudget=4,000):
    //      Needs minimal portion of topUpBudget (~966 USDC at 0% slip) to cross strict threshold, keeping >3,000 USDC buffer ->
    //      MUST survive 300 bps real slippage (loanFromSwap=51,410, topUp <= 4,000)!
    chain.guardConfig = { ...chain.guardConfig, maxEquityTopUpPerTx: 4_000_000_000n };
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    const expectedOut2b = 53_000_000_000n;
    const tx2b = await callEmergencyDeLoop(expectedOut2b);
    assert.ok(tx2b, 'P0 (2b): minimal-topUp emergency partial deloop must succeed');
    const ctx2b = JSON.parse(tx2b!.contextJson ?? '{}') as { repaySharesRaw: string };
    const repayShares2b = BigInt(ctx2b.repaySharesRaw);
    const repayAssets2b = (debt75Pct * repayShares2b + chain.borrowShares - 1n) / chain.borrowShares;
    const check2b = verifyDeLoopPostLtvInvariant({
      beforeCollateralRaw: col100k,
      beforeDebtRaw: debt75Pct,
      beforeBorrowSharesRaw: chain.borrowShares,
      withdrawCollateralRaw: withdraw50k,
      repaySharesRaw: repayShares2b,
    });
    assert.equal(check2b.ok, true, 'P0 (2b): minimal-topUp repayShares must satisfy strict LTV reduction');
    const swapOut2b_300Bps = (expectedOut2b * 9_700n) / 10_000n; // 51,410 USDC
    assert.ok(
      repayAssets2b <= swapOut2b_300Bps + 4_000_000_000n,
      `P0 (2b): repayAssets (${repayAssets2b}) MUST satisfy repayAssets <= loanFromSwap_300bps (${swapOut2b_300Bps}) + topUpBudget (4000)`,
    );
    resetTxAndPos();

    // 3) [P1] Off-hours non-quote failures (builder_rejected / block_advanced / config_changed / secondTx builder_rejected) MUST NEVER escalate to closeAll!
    nowMs += 30_000;
    blk += 1;
    chain.blockNumber = blk;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.usdcBalance = 0n;
    chain.debtUsdc = debt76Pct;
    chain.borrowShares = debt76Pct;
    chain.ltvBps = 7_600n;
    chain.healthFactor1e4 = 11_315n;
    const offHoursCrUpdatedAt = nowMs - 3 * 3_600_000;
    chain.crUpdatedAtSec = BigInt(Math.floor(offHoursCrUpdatedAt / 1000));
    binanceState.bid = '96.10';
    binanceState.ask = '96.30';
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      cappedCrUpdatedAt: offHoursCrUpdatedAt,
      cappedCrOffHours: true,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcMark: 96.2,
      apxSell: 0.812,
      apxBuy: 0.816,
      apyInApx: 1.432,
    });
    // Healthy partial route price: 1.25 USDC/apyUSD (easily lowers projected LTV < 75%)
    closeQuoteHandler = (amtIn) => (amtIn * 1_250_000n) / (10n ** 18n);

    // (3a) Transient builder_rejected on partial slice -> MUST NOT escalate to closeAll!
    builderMode = 'reject';
    quotedSizes.length = 0;
    builderCalls.length = 0;
    await (engine as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(blk, new AbortController().signal);
    assert.ok(quotedSizes.length >= 1 && quotedSizes.every(q => q < col100k), 'P1 (3a): builder_rejected on partial slice MUST NOT quote or escalate to closeAll');
    assert.equal(engine.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).length, 0);

    // (3b) block_advanced during quote -> planFlashLoopOperatorTx sees block >= deadlineBlock -> MUST NOT escalate to closeAll!
    builderMode = 'accept';
    quotedSizes.length = 0;
    builderCalls.length = 0;
    logs.length = 0;
    let advancedOnce = false;
    closeQuoteHandler = (amtIn) => {
      if (!advancedOnce) {
        advancedOnce = true;
        chain.blockNumber += 20; // advance chain head while quote is in-flight -> plan.blockNumber >= deadlineBlock -> block_advanced!
      }
      return (amtIn * 1_250_000n) / (10n ** 18n);
    };
    await (engine as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(chain.blockNumber, new AbortController().signal);
    closeQuoteHandler = (amtIn) => (amtIn * 1_250_000n) / (10n ** 18n);
    assert.ok(quotedSizes.length >= 1 && quotedSizes.every(q => q < col100k), 'P1 (3b): block_advanced on partial slice MUST NOT escalate to closeAll');
    assert.equal(builderCalls.length, 0, 'P1 (3b): zero bundles sent on block_advanced');
    assert.ok(logs.some(l => l.includes('已达截止块')), 'P1 (3b): must fail specifically with block_advanced');

    // (3c) config_changed (L089: user edits config raising offHoursMaxSafeLtvPct while partial slice is planning) -> MUST NOT escalate to closeAll!
    nowMs += 30_000;
    chain.blockNumber += 1;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrUpdatedAt: offHoursCrUpdatedAt,
      cappedCrOffHours: true,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcMark: 96.2,
      apxSell: 0.812,
      apxBuy: 0.816,
      apyInApx: 1.432,
    });
    quotedSizes.length = 0;
    builderCalls.length = 0;
    logs.length = 0;
    let bumpedCfg = false;
    chain.onEstimateGas = () => {
      if (!bumpedCfg) {
        bumpedCfg = true;
        // Simulate concurrent user config revision (L089) during tx planning
        const curRev = engine.stateView().revision;
        const nextCfg = { ...singleRung(engine.stateView().config, { targetSafeLtvPct: 77, offHoursMaxSafeLtvPct: 77 }), emergencyDeLoopLtvPct: 82 };
        engine.store.saveConfig(nextCfg, curRev, nowMs);
        (engine as unknown as { configState: { config: FlashLoopConfig; revision: number } }).configState = engine.store.loadConfig();
      }
    };
    await (engine as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(chain.blockNumber, new AbortController().signal);
    chain.onEstimateGas = undefined;
    assert.ok(quotedSizes.length >= 1 && quotedSizes.every(q => q < col100k), 'P1 (3c): L089 config_changed on partial slice MUST NOT bypass L089 or escalate to closeAll');
    assert.equal(builderCalls.length, 0, 'P1 (3c): zero bundles sent after config_changed');
    assert.ok(logs.some(l => l.includes('L089')), 'P1 (3c): must abort specifically via L089 config_changed');

    // (3d) secondTx builder_rejected after valid deloop_ltv_not_reduced re-solve -> MUST NOT fall through to closeAll!
    // Restore offHoursMaxSafeLtvPct=75 & maxSlippageBps=50 so partial triggers; first quote gives 1.115 (fails postLtvGuard < 75% -> deloop_ltv_not_reduced),
    // re-solve at 1.115 produces a larger PARTIAL plan (~82.8% < 100%), second quote gives 1.25 (passes checkMin), then hits builder_rejected!
    const revBefore3d = engine.stateView().revision;
    await engine.saveConfig({
      requestId: 'r3-54-cfg-3d',
      expectedRevision: revBefore3d,
      config: { ...singleRung(engine.stateView().config, { targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75 }), emergencyDeLoopLtvPct: 80, maxSlippageBps: 50 },
    }, 'sess-r3-54');
    builderMode = 'reject';
    quotedSizes.length = 0;
    let quoteCallIdx = 0;
    closeQuoteHandler = (amtIn) => {
      quoteCallIdx += 1;
      if (quoteCallIdx === 1) {
        // 1.115 USDC/apyUSD: weaker than 1.16 probe (post-LTV ~76.85% > 75% -> deloop_ltv_not_reduced),
        // yet net 1.109 > debt/col 1.091 so re-solve stays strictly PARTIAL (~82.8% < 100%)!
        return (amtIn * 1_115_000n) / (10n ** 18n);
      }
      // Second (re-solved larger partial) quote passes checkMin, then hits builder_rejected!
      return (amtIn * 1_250_000n) / (10n ** 18n);
    };
    await (engine as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(chain.blockNumber, new AbortController().signal);
    assert.equal(quotedSizes.length, 2, 'P1 (3d): must quote first partial and re-solved second partial, then stop on secondTx builder_rejected');
    assert.ok(quotedSizes.every(q => q < col100k), 'P1 (3d): secondTx builder_rejected MUST NOT fall through to closeAll');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 轨道 B 深度安全审计回归测试集（P0-4 / P0-5 / P1-10~13 / P2-1,3,4,7 / 原P2-2 / resetSupplyBaseline）
// ============================================================================

test('安全审计 [P0-4 / P1-10 / P1-11]：多笔 tip_confirmed 倒序回滚、良性重组重解 rec.logs 同步账本、链尖 0x0 经重组 finalized 变为 0x1 拉取规范回执', async () => {
  // ---- 1) P0-4：同一仓位连续两笔 tip_confirmed 部分平仓（nonce 10, nonce 11）同时被 finalized 否定 -> 必须按 nonce DESC 倒序回滚恢复至最早快照 ----
  const dir1 = tempDir('apyx-fl-audit-p04-');
  const nowMs1 = 1_810_000_000_000;
  const blk1 = 26_800_000;
  const tx10Hash = '0x' + '10'.repeat(32);
  const tx11Hash = '0x' + '11'.repeat(32);
  const rep10Hash = '0x' + 'a0'.repeat(32);
  const rep11Hash = '0x' + 'a1'.repeat(32);
  const chain1 = defaultMockChain({
    blockNumber: blk1 + 6,
    blockTimestampSec: Math.floor(nowMs1 / 1000),
    finalizedBlockNumber: blk1 + 6,
    operatorNonce: 12,
    nonceAtBlock: (b: number) => (b >= blk1 + 2 ? 12 : (b >= blk1 + 1 ? 11 : 10)),
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 6_000n * 1_000_000n,
    borrowShares: 6_000n * 1_000_000n,
  });
  // 规范链块 blk1+1 和 blk1+2 已被替换交易 rep10Hash / rep11Hash 占号（nonce 10, 11）
  const canonBh10 = `0x${(blk1 + 1).toString(16).padStart(64, '0')}`;
  const canonBh11 = `0x${(blk1 + 2).toString(16).padStart(64, '0')}`;
  chain1.blockHashes.set(blk1 + 1, canonBh10);
  chain1.blockHashes.set(blk1 + 2, canonBh11);
  chain1.receipts.set(rep10Hash, {
    transactionHash: rep10Hash,
    from: OP_ADDR,
    nonce: '0xa',
    blockNumber: `0x${(blk1 + 1).toString(16)}`,
    blockHash: canonBh10,
    status: '0x1',
  });
  chain1.receipts.set(rep11Hash, {
    transactionHash: rep11Hash,
    from: OP_ADDR,
    nonce: '0xb',
    blockNumber: `0x${(blk1 + 2).toString(16)}`,
    blockHash: canonBh11,
    status: '0x1',
  });
  chain1.blockTxs = new Map([
    [blk1 + 1, [{ hash: rep10Hash, from: OP_ADDR, nonce: '0xa' }]],
    [blk1 + 2, [{ hash: rep11Hash, from: OP_ADDR, nonce: '0xb' }]],
  ]);
  const bin1: FakeBinanceState = { bid: '100.00', ask: '100.00', now: () => nowMs1, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const eng1 = new ApyxFlashLoopEngine({
    dataDir: dir1,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs1, blockNumber: chain1.blockNumber }),
    binance: makeFakeBinance(bin1),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain1),
    now: () => nowMs1,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng1.setupWallet(BASE_WALLET);
    const posId = 'pos-p04-multi-reorg';
    eng1.store.insertPosition({
      id: posId,
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 6_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (6_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (1_000n * 1_000_000n).toString(), // 经过两笔部分平仓后剩余 1000 shares
      closedCollateralApyRaw: (7_000n * 10n ** 18n).toString(), // 0 -> 3000 (tx10) -> 7000 (tx11)
      repaidDebtUsdcRaw: (5_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '09'.repeat(32),
      closeTxHash: tx11Hash,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: 35,
      attentionReason: null,
      createdAt: nowMs1 - 10_000,
      updatedAt: nowMs1 - 1_000,
      closedAt: null,
    });
    // 插入两笔 tip_confirmed 平仓交易（nonce 10 在前，nonce 11 在后）及各自操作前快照
    eng1.store.insertTx({
      id: 'tx-p04-n10',
      kind: 'deloop',
      mode: 'live',
      positionId: posId,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: tx10Hash,
      nonce: 10,
      targetBlock: blk1 + 1,
      blockNumber: blk1 + 1,
      blockHash: '0x' + 'f0'.repeat(32),
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '400000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.004,
      equityUsdc: null,
      debtDeltaUsdc: -2_000,
      apyDelta: -3_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk1 + 5,
      contextJson: null,
      error: null,
      createdAt: nowMs1 - 5_000,
      updatedAt: nowMs1 - 5_000,
    });
    eng1.store.insertTx({
      id: 'tx-p04-n11',
      kind: 'deloop',
      mode: 'live',
      positionId: posId,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: tx11Hash,
      nonce: 11,
      targetBlock: blk1 + 2,
      blockNumber: blk1 + 2,
      blockHash: '0x' + 'f1'.repeat(32),
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '400000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.004,
      equityUsdc: null,
      debtDeltaUsdc: -3_000,
      apyDelta: -4_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk1 + 6,
      contextJson: null,
      error: null,
      createdAt: nowMs1 - 2_000,
      updatedAt: nowMs1 - 2_000,
    });
    eng1.store.setMeta('deloop_applied:tx-p04-n10', JSON.stringify([{
      positionId: posId,
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: '0',
      prevRepaidDebtUsdcRaw: '0',
      prevBorrowSharesRaw: (6_000n * 1_000_000n).toString(),
      prevCloseTxHash: null,
      prevRealizedPnlUsdc: null,
      prevClosedAt: null,
      prevAttentionReason: null,
    }]));
    eng1.store.setMeta('deloop_applied:tx-p04-n11', JSON.stringify([{
      positionId: posId,
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: (3_000n * 10n ** 18n).toString(),
      prevRepaidDebtUsdcRaw: (2_000n * 1_000_000n).toString(),
      prevBorrowSharesRaw: (4_000n * 1_000_000n).toString(),
      prevCloseTxHash: tx10Hash,
      prevRealizedPnlUsdc: 12,
      prevClosedAt: null,
      prevAttentionReason: null,
    }]));

    // 调用 reconcileTipConfirmedFinality（若首轮二分定位仍在推进则补一轮，确保两笔在同一轮内同时判定 replaced 并按 nonce DESC 倒序回滚）
    for (let round = 0; round < 3; round++) {
      await (eng1 as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
      if (eng1.store.getTx('tx-p04-n10')?.finalityState === 'reorged' && eng1.store.getTx('tx-p04-n11')?.finalityState === 'reorged') break;
    }
    const posAfter = eng1.store.getPosition(posId)!;
    assert.equal(posAfter.closedCollateralApyRaw, '0', 'P0-4: 必须按 nonce DESC 倒序回滚（先11再10），最终还原至 nonce 10 前的 0 撤押！');
    assert.equal(posAfter.borrowSharesRaw, (6_000n * 1_000_000n).toString(), 'P0-4: borrowSharesRaw 须恢复为最早快照 6000e6');
    assert.equal(posAfter.repaidDebtUsdcRaw, '0', 'P0-4: repaidDebtUsdcRaw 须恢复为 0');
    assert.equal(eng1.store.getTx('tx-p04-n10')?.finalityState, 'reorged');
    assert.equal(eng1.store.getTx('tx-p04-n11')?.finalityState, 'reorged');
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // ---- 2) P1-10：良性重组重入新规范块（status=0x1）重解 rec.logs 同步账本（微变同步 & 大变 >1% 标 attention + 告警 & 无日志标 attention） ----
  const dir2 = tempDir('apyx-fl-audit-p110-');
  const nowMs2 = 1_810_000_000_000;
  const blk2 = 26_810_000;
  const benignHashSmall = '0x' + '21'.repeat(32);
  const benignHashBig = '0x' + '22'.repeat(32);
  const benignHashNoLog = '0x' + '23'.repeat(32);
  const alerts2: string[] = [];
  const chain2 = defaultMockChain({
    blockNumber: blk2 + 3,
    blockTimestampSec: Math.floor(nowMs2 / 1000),
    finalizedBlockNumber: blk2 - 32,
    operatorNonce: 25,
    nonceAtBlock: () => 22,
  });
  const newBlockHash2 = `0x${(blk2 + 2).toString(16).padStart(64, '0')}`;
  // 小幅变动：原 10,000 apyUSD -> 新块 10,020 apyUSD（+0.2% <= 1%）
  chain2.receipts.set(benignHashSmall, {
    transactionHash: benignHashSmall,
    from: OP_ADDR,
    blockNumber: `0x${(blk2 + 2).toString(16)}`,
    blockHash: newBlockHash2,
    status: '0x1',
    gasUsed: '0x7a120',
    effectiveGasPrice: '0x2540be400',
    logs: [
      ...openSupplyAndBudget(10_020n * 10n ** 18n, 4_000n * 10n ** 6n),
      makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 10_020n * 10n ** 18n, 6_010n * 1_000_000n),
      {
        address: APYX_CONTRACTS.morphoBlue.toLowerCase(),
        topics: [MORPHO_BORROW_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)],
        data: coder.encode(['address', 'uint256', 'uint256'], [VAULT_ADDR, 6_010n * 1_000_000n, 6_015n * 1_000_000n]),
      },
    ],
  });
  // 大幅变动：原 10,000 -> 新块 10,350（+3.5% > 1% 对冲误差阈值）
  chain2.receipts.set(benignHashBig, {
    transactionHash: benignHashBig,
    from: OP_ADDR,
    blockNumber: `0x${(blk2 + 2).toString(16)}`,
    blockHash: newBlockHash2,
    status: '0x1',
    gasUsed: '0x7a120',
    effectiveGasPrice: '0x2540be400',
    logs: [
      ...openSupplyAndBudget(10_350n * 10n ** 18n, 4_000n * 10n ** 6n),
      makeMorphoBorrowLog(VAULT_ADDR, 6_000n * 10n ** 6n, 6_000n * 10n ** 6n),
      makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 10_350n * 10n ** 18n, 6_000n * 1_000_000n),
    ],
  });
  // 无日志
  chain2.receipts.set(benignHashNoLog, {
    transactionHash: benignHashNoLog,
    from: OP_ADDR,
    blockNumber: `0x${(blk2 + 2).toString(16)}`,
    blockHash: newBlockHash2,
    status: '0x1',
    gasUsed: '0x7a120',
    effectiveGasPrice: '0x2540be400',
    logs: [],
  });
  const eng2 = new ApyxFlashLoopEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs2, blockNumber: chain2.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs2, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain2),
    onAlert: (_cat, text) => alerts2.push(text),
    now: () => nowMs2,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng2.setupWallet(BASE_WALLET);
    const seedOpen = (id: string, txHash: string, nonce: number) => {
      eng2.store.insertPosition({
        id,
        mode: 'live',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        equityUsdc: 4_000,
        debtUsdc: 6_000,
        collateralApy: 10_000,
        equityUsdcRaw: (4_000n * 1_000_000n).toString(),
        debtUsdcRaw: (6_000n * 1_000_000n).toString(),
        collateralApyRaw: (10_000n * 10n ** 18n).toString(),
        borrowSharesRaw: (6_000n * 1_000_000n).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.0,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        routerUsed: 'paraswap',
        openTxHash: txHash,
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '80',
        hedgeQty: '80',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs2 - 10_000,
        updatedAt: nowMs2 - 10_000,
        closedAt: null,
      });
      eng2.store.insertTx({
        id: `tx-${id}`,
        kind: 'open',
        mode: 'live',
        positionId: id,
        status: 'confirmed',
        finalityState: 'tip_confirmed',
        txHash,
        nonce,
        targetBlock: blk2 + 1,
        blockNumber: blk2 + 1,
        blockHash: '0x' + 'ee'.repeat(32),
        submitMode: 'bundle',
        routerMode: 'paraswap',
        builderSummaryJson: null,
        gasUsed: '400000',
        effectiveGasPriceWei: '10000000000',
        feeEth: 0.004,
        equityUsdc: 4_000,
        debtDeltaUsdc: 6_000,
        apyDelta: 10_000,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: blk2 + 5,
        contextJson: null,
        error: null,
        createdAt: nowMs2 - 10_000,
        updatedAt: nowMs2 - 10_000,
      });
    };
    seedOpen('pos-small', benignHashSmall, 22);
    seedOpen('pos-big', benignHashBig, 23);
    seedOpen('pos-nolog', benignHashNoLog, 24);

    await (eng2 as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const pSmall = eng2.store.getPosition('pos-small')!;
    assert.equal(pSmall.collateralApyRaw, (10_020n * 10n ** 18n).toString(), 'P1-10: 微变良性重组须同步新抵押量');
    assert.equal(pSmall.borrowSharesRaw, (6_015n * 1_000_000n).toString(), 'P1-10: 微变良性重组须同步新 borrowShares');
    assert.equal(pSmall.status, 'hedged', 'P1-10: <=1% 误差内不误标 attention');
    assert.equal(eng2.store.getTx('tx-pos-small')?.blockNumber, blk2 + 2);

    const pBig = eng2.store.getPosition('pos-big')!;
    assert.equal(pBig.collateralApyRaw, (10_350n * 10n ** 18n).toString(), 'P1-10: 大变仍同步账本防守恒假阳性');
    assert.equal(pBig.status, 'attention', 'P1-10: >1% 抵押偏移必须标 attention');
    const pNoLog = eng2.store.getPosition('pos-nolog')!;
    assert.equal(pNoLog.status, 'attention', 'P1-10: 无法解析新日志必须标 attention');
    assert.ok(alerts2.length >= 2, 'P1-10: 大变与无日志均须发 apyx-fault 告警');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // ---- 3) P1-11：链尖曾见 status=0x0（logs=[]），经重组在 finalized 变为 confirmed(0x1) 时从规范块拉取真实成功回执与日志入账 ----
  const dir3 = tempDir('apyx-fl-audit-p111-');
  const nowMs3 = 1_810_000_000_000;
  const blk3 = 26_820_000;
  const flipTxHash = '0x' + '31'.repeat(32);
  const canonBlk3 = blk3 + 1;
  const canonHash3 = `0x${canonBlk3.toString(16).padStart(64, '0')}`;
  const forkBlk3 = blk3;
  const forkHash3 = `0x${forkBlk3.toString(16).padStart(64, '0')}`;
  const chain3 = defaultMockChain({
    blockNumber: blk3 + 70,
    blockTimestampSec: Math.floor(nowMs3 / 1000),
    finalizedBlockNumber: blk3 + 40,
    operatorNonce: 31,
    nonceAtBlock: (b: number) => (b >= canonBlk3 ? 31 : 30),
    collateralApy: 9_876n * 10n ** 18n,
    debtUsdc: 5_555n * 1_000_000n,
    borrowShares: 5_555n * 1_000_000n,
  });
  const baseRpc3 = makeFakeRpc(chain3);
  let receiptReadCount = 0;
  const realCanonReceipt = {
    transactionHash: flipTxHash,
    from: OP_ADDR,
    blockNumber: `0x${canonBlk3.toString(16)}`,
    blockHash: canonHash3,
    status: '0x1',
    gasUsed: '0x927c0', // 600,000
    effectiveGasPrice: '0x4a817c800', // 20 gwei
    logs: [
      ...openSupplyAndBudget(9_876n * 10n ** 18n, 4_000n * 10n ** 6n),
      makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 9_876n * 10n ** 18n, 5_555n * 1_000_000n),
      {
        address: APYX_CONTRACTS.morphoBlue.toLowerCase(),
        topics: [MORPHO_BORROW_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)],
        data: coder.encode(['address', 'uint256', 'uint256'], [VAULT_ADDR, 5_555n * 1_000_000n, 5_560n * 1_000_000n]),
      },
    ],
  };
  chain3.receipts.set(flipTxHash, realCanonReceipt);
  const customRpc3: RpcClient = {
    async request(method, params, timeout) {
      if (method === 'eth_getBlockReceipts' && BigInt(String(params[0])) === BigInt(canonBlk3)) {
        return [realCanonReceipt];
      }
      return baseRpc3.request(method, params, timeout);
    },
    async batch(calls, timeout) {
      const res = await baseRpc3.batch(calls, timeout);
      return calls.map((c, idx) => {
        if (c.method === 'eth_getTransactionReceipt' && String(c.params[0]).toLowerCase() === flipTxHash) {
          receiptReadCount++;
          if (receiptReadCount === 1) {
            // 首次链尖读取返回 status=0x0 的旧分叉回执（无日志），触发 checkApproveReceipt 查 finalized 规范链！
            return {
              ok: true,
              result: {
                transactionHash: flipTxHash,
                from: OP_ADDR,
                blockNumber: `0x${forkBlk3.toString(16)}`,
                blockHash: forkHash3,
                status: '0x0',
                gasUsed: '0x186a0',
                effectiveGasPrice: '0x3b9aca00',
                logs: [],
              },
            };
          }
        }
        return res[idx]!;
      });
    },
  };
  const eng3 = new ApyxFlashLoopEngine({
    dataDir: dir3,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs3, blockNumber: chain3.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs3, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => customRpc3,
    now: () => nowMs3,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await eng3.setupWallet(BASE_WALLET);
    eng3.store.insertTx({
      id: 'tx-p111-flip',
      kind: 'open',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      finalityState: 'pending',
      txHash: flipTxHash,
      nonce: 30,
      targetBlock: forkBlk3,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: 3_000,
      debtDeltaUsdc: 5_555,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk3 + 5,
      contextJson: JSON.stringify({
        kind: 'open',
        equityUsdcRaw: (3_000n * 1_000_000n).toString(),
        flashAmountUsdcRaw: (5_555n * 1_000_000n).toString(),
        minApyOutRaw: (9_000n * 10n ** 18n).toString(),
        routerMode: 'paraswap',
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        hedgeRatio: 0.8,
        enableBinanceHedge: false,
        preCollateralApyRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
      }),
      error: null,
      createdAt: nowMs3 - 60_000,
      updatedAt: nowMs3 - 60_000,
    });
    await (eng3 as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    const settledTx = eng3.store.getTx('tx-p111-flip')!;
    assert.equal(settledTx.status, 'confirmed');
    assert.equal(settledTx.finalityState, 'finalized');
    assert.equal(settledTx.blockNumber, canonBlk3, 'P1-11: 必须更新为规范块高度');
    assert.equal(settledTx.blockHash, canonHash3, 'P1-11: 必须更新为规范块哈希');
    assert.equal(settledTx.gasUsed, '600000', 'P1-11: 必须采用规范块真实成功回执 gasUsed 而非旧 0x0 回执');
    const createdPos = eng3.store.getPositionByOpenTxHash(flipTxHash)!;
    assert.ok(createdPos, 'P1-11: 必须按规范块真实 logs 入账新持仓');
    assert.equal(createdPos.collateralApyRaw, (9_876n * 10n ** 18n).toString());
    assert.equal(createdPos.borrowSharesRaw, (5_560n * 1_000_000n).toString(), 'P1-11: 须精确提取规范回执 Borrow 日志的 shares');
  } finally {
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }
});

test('安全审计 [P0-5 / P1-12 / P1-13]：四入口透传 dynamicFee 走实时 eth_maxPriorityFeePerGas、无 deadlineBlock 受控 RBF 与 MEV-Share 单飞去重及零惩罚降级估算', async () => {
  const dir = tempDir('apyx-fl-audit-p05-p12-');
  let nowMs = 1_820_000_000_000;
  const blk = 26_850_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 32,
    operatorNonce: 50,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 6_000n * 1_000_000n,
    borrowShares: 6_000n * 1_000_000n,
    usdcBalance: 5_000n * 1_000_000n,
    crUpdatedAtSec: BigInt(Math.floor(nowMs / 1000) - 60),
  });
  const baseRpc = makeFakeRpc(chain);
  let liveTipGwei = 25n; // 高网络小费 25 gwei -> emergency 应达 50 gwei！
  let maxPriorityFeeQueries = 0;
  const broadcastedRawTxs: string[] = [];
  const wrappedRpc: RpcClient = {
    async request(method, params, timeout) {
      if (method === 'eth_maxPriorityFeePerGas') {
        maxPriorityFeeQueries++;
        return `0x${(liveTipGwei * 1_000_000_000n).toString(16)}`;
      }
      if (method === 'eth_sendRawTransaction') {
        const raw = String(params[0] ?? '');
        broadcastedRawTxs.push(raw);
        chain.sendRawTxCalls++;
        return Transaction.from(raw).hash!;
      }
      return baseRpc.request(method, params, timeout);
    },
    async batch(calls, timeout) {
      const res = await baseRpc.batch(calls, timeout);
      return calls.map((c, idx) => {
        if (c.method === 'eth_maxPriorityFeePerGas') {
          maxPriorityFeeQueries++;
          return { ok: true, result: `0x${(liveTipGwei * 1_000_000_000n).toString(16)}` };
        }
        return res[idx]!;
      });
    },
  };
  const alerts: string[] = [];
  const builderSubmittedRawTxs: string[] = [];
  let lastOpenExpectedOutRaw = 0n;
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrUpdatedAt: Number(chain.crUpdatedAtSec ?? 0n) * 1000,
      vaultRate: 1.45,
      apxBuy: 0.925,
      apyInApx: 1.43,
    }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => wrappedRpc,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('mev-share') || url.includes('flashbots') || url.includes('builder') || url.includes('beaver') || url.includes('rsync') || url.includes('titan')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: unknown[] };
        if (body.method === 'mev_sendBundle') {
          const p0 = (body.params?.[0] as { body?: Array<{ tx?: string }> })?.body;
          if (p0?.[1]?.tx) builderSubmittedRawTxs.push(p0[1].tx);
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0xmev_ok' } }), { status: 200 });
        }
        const p0 = body.params?.[0];
        if (typeof p0 === 'string') builderSubmittedRawTxs.push(p0);
        else if (p0 && typeof p0 === 'object' && 'tx' in p0 && typeof (p0 as { tx?: unknown }).tx === 'string') {
          builderSubmittedRawTxs.push((p0 as { tx: string }).tx);
        } else if (p0 && typeof p0 === 'object' && 'txs' in p0 && Array.isArray((p0 as { txs: unknown[] }).txs)) {
          builderSubmittedRawTxs.push(String((p0 as { txs: unknown[] }).txs[0]));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: true }), { status: 200 });
      }
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const u = new URL(url);
        const amtIn = BigInt(u.searchParams.get('amount') ?? '1');
        const srcTok = (u.searchParams.get('srcToken') ?? '').toLowerCase();
        // 开仓 USDC -> apyUSD 按 1.33 USDC/apyUSD（折价 ~7.35% < minDiscountPct=9%，触发 P1-13 抬高 effectiveMinColOut）；平仓按 1.25 USDC/apyUSD
        const destAmt = srcTok === APYX_CONTRACTS.usdc.toLowerCase()
          ? (amtIn * (10n ** 18n)) / 1_330_000n
          : (amtIn * 1_250_000n) / (10n ** 18n);
        if (srcTok === APYX_CONTRACTS.usdc.toLowerCase()) lastOpenExpectedOutRaw = destAmt;
        return new Response(JSON.stringify({
          priceRoute: {
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            srcToken: u.searchParams.get('srcToken'),
            destToken: u.searchParams.get('destToken'),
            srcAmount: amtIn.toString(),
            destAmount: destAmt.toString(),
            gasCost: '500000',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api.paraswap.io/transactions/1')) {
        const txReq = JSON.parse(String(init?.body ?? '{}')) as {
          srcToken?: string;
          destToken?: string;
          srcAmount?: string;
          receiver?: string;
          userAddress?: string;
          priceRoute?: { destAmount?: string };
        };
        const minOut = (BigInt(txReq.priceRoute?.destAmount ?? '1') * 9850n) / 10000n;
        return new Response(JSON.stringify({
          to: FLASH_LOOP_CONTRACTS.paraswapV62,
          value: '0',
          data: encodeMockParaswapExactIn({
            srcToken: txReq.srcToken ?? APYX_CONTRACTS.usdc,
            destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
            fromAmount: BigInt(txReq.srcAmount ?? '1'),
            toAmount: minOut,
            beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
          }),
          gas: '500000',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('pendle')) return new Response(JSON.stringify({ message: 'skip' }), { status: 500 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: true }), { status: 200 });
    }) as typeof fetch,
    onAlert: (_cat, text) => alerts.push(text),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.saveConfig({
      requestId: 'audit-cfg-1',
      expectedRevision: 1,
      config: {
        ...DEFAULT_FLASH_LOOP_CONFIG,
        submitMode: 'public_rpc',
        dynamicPriorityFee: true,
        priorityFeeGwei: 2,
        maxGasGwei: 120,
        discountLadder: [{ ...DEFAULT_FLASH_LOOP_CONFIG.discountLadder[0]!, minDiscountPct: 9 }],
        minDiscountPct: 9,
        maxDiscountPct: 22,
        maxSlippageBps: 150,
        equityPerTradeUsdc: 2_000,
        enableBinanceHedge: false,
        mevShareEnabled: true,
      },
    }, 'sess-audit');

    // 1) P0-5：vaultEmergencyPause 必须透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas（25 gwei * 2 = 50 gwei）
    maxPriorityFeeQueries = 0;
    broadcastedRawTxs.length = 0;
    await engine.vaultEmergencyPause({ requestId: 'audit-pause-1', confirmWallet: VAULT_ADDR }, 'sess-audit');
    assert.ok(maxPriorityFeeQueries >= 1, 'P0-5: vaultEmergencyPause 必须调用实时 eth_maxPriorityFeePerGas');
    assert.equal(broadcastedRawTxs.length, 1);
    const pauseDecoded = Transaction.from(broadcastedRawTxs[0]!);
    assert.equal(pauseDecoded.maxPriorityFeePerGas, 50_000_000_000n, 'P0-5: emergencyPause 优先费应走实时 2x = 50 gwei 而非静态 5 gwei');

    // 2) P1-12：无 deadlineBlock 的 emergency_pause 经 public_rpc 滞留 >= 120s 且 mempool 返回 null -> 发告警 + 保留原行 inflight + 提价 >=25% 同 Nonce RBF！
    const origPauseTx = engine.stateView().recentTxs.find(t => t.kind === 'emergency_pause' && t.status === 'inflight')!;
    assert.ok(origPauseTx && origPauseTx.deadlineBlock === null);
    nowMs += 125_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.blockNumber += 10;
    await (engine as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.ok(alerts.some(a => a.includes('滞留告警')), 'P1-12: 必须发出 apyx-fault 滞留告警');
    assert.equal(engine.store.getTx(origPauseTx.id)?.status, 'inflight', 'P1-12 (L213): 原交易绝不得标 dropped');
    assert.equal(broadcastedRawTxs.length, 2, 'P1-12: 必须发出第 1 次同 Nonce RBF 重发 emergencyPause');
    const rbfPauseDecoded = Transaction.from(broadcastedRawTxs[1]!);
    assert.equal(rbfPauseDecoded.nonce, pauseDecoded.nonce, 'P1-12: RBF 须保持相同 nonce');
    assert.ok(rbfPauseDecoded.maxPriorityFeePerGas! >= (pauseDecoded.maxPriorityFeePerGas! * 125n) / 100n, 'P1-12: RBF 优先费须提价 >=25%');

    // 清理 emergency_pause，测试 operator_repay 的 P0-5 + P1-12（0-ETH 自转取消 + 上限 2 次 + finalized 收敛）
    for (const ptx of engine.store.listPendingExecTxs('live')) {
      engine.store.updateTx({ ...ptx, status: 'replaced', finalityState: 'finalized', updatedAt: nowMs });
    }
    engine.store.setMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:50`, null);
    engine.store.setMeta('halt_reason', null);
    engine.store.setMeta('halt_kind', null);
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).status = 'stopped';
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).haltReason = null;
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).haltKind = null;
    await engine.start({ requestId: 'audit-start-1', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR }, 'sess-audit');

    maxPriorityFeeQueries = 0;
    broadcastedRawTxs.length = 0;
    liveTipGwei = 20n; // 20 gwei -> emergency = 40 gwei
    const repayRec = await (engine as unknown as {
      executeOperatorRepayInternal(p: Record<string, unknown>): Promise<{ id: string; txHash: string; nonce: number } | null>;
    }).executeOperatorRepayInternal({
      blockNumber: chain.blockNumber,
      repayAssets: 1_000n * 1_000_000n,
      repayShares: 0n,
      maxAssetsIn: 1_000n * 1_000_000n,
      reason: 'audit p0-5 & p1-12',
      signal: new AbortController().signal,
      keeperMode: true,
    });
    assert.ok(repayRec, 'operatorRepay 应成功发送');
    assert.ok(maxPriorityFeeQueries >= 1, 'P0-5: executeOperatorRepayInternal 必须走实时 eth_maxPriorityFeePerGas');
    const repayDecoded = Transaction.from(broadcastedRawTxs[0]!);
    assert.equal(repayDecoded.maxPriorityFeePerGas, 40_000_000_000n, 'P0-5: operatorRepay 优先费应走实时 2x = 40 gwei');

    // 推进 125s 触发第 1 次 RBF -> 必须发 0-ETH 自转取消 (to=OP_ADDR, value=0, data='0x') 且保留原行 inflight
    nowMs += 125_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await (engine as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(engine.store.getTx(repayRec.id)?.status, 'inflight', 'P1-12: 原 operator_repay 绝不得标 dropped');
    assert.equal(broadcastedRawTxs.length, 2, 'P1-12: operator_repay 滞留应发出第 1 次 0-ETH 自转取消');
    const cancel1 = Transaction.from(broadcastedRawTxs[1]!);
    assert.equal(cancel1.to?.toLowerCase(), OP_ADDR, 'P1-12: operator_repay RBF 须为自转取消 to=operator');
    assert.equal(cancel1.value, 0n, 'P1-12: 自转取消 value 必须为 0');
    assert.equal(cancel1.data, '0x', 'P1-12: 自转取消 data 必须为空 0x');
    assert.equal(cancel1.nonce, repayDecoded.nonce);
    assert.ok(cancel1.maxPriorityFeePerGas! >= (repayDecoded.maxPriorityFeePerGas! * 125n) / 100n);

    // 推进 125s 触发第 2 次 RBF，再推进 125s 不得超过最大 2 次 RBF 上限
    nowMs += 125_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await (engine as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 3, 'P1-12: 最多允许第 2 次 RBF');
    nowMs += 125_000;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    await (engine as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 3, 'P1-12: 已达最多 2 次 RBF 上限，绝不再继续无限发单');

    // 清理未决交易，先校验第 3 个入口 executeDeLoopInternal 的 P0-5 动态优先费，再测 P1-13
    for (const ptx of engine.store.listPendingExecTxs('live')) {
      engine.store.updateTx({ ...ptx, status: 'replaced', finalityState: 'finalized', updatedAt: nowMs });
    }
    maxPriorityFeeQueries = 0;
    broadcastedRawTxs.length = 0;
    liveTipGwei = 18n; // 18 gwei -> urgent emergency = 36 gwei
    const deLoopTx = await (engine as unknown as {
      executeDeLoopInternal(p: Record<string, unknown>): Promise<{ id: string } | null>;
    }).executeDeLoopInternal({
      blockNumber: chain.blockNumber,
      positionId: null,
      closeAll: true,
      routerPreference: 'auto',
      signal: new AbortController().signal,
      reason: 'audit p0-5 deloop',
      throwOnError: true,
      manual: true,
      urgent: true,
      emergencyFee: true,
    });
    assert.ok(deLoopTx, 'executeDeLoopInternal 应成功发送');
    assert.ok(maxPriorityFeeQueries >= 1, 'P0-5: executeDeLoopInternal 必须走实时 eth_maxPriorityFeePerGas');
    const deloopDecoded = Transaction.from(broadcastedRawTxs[0]!);
    assert.equal(deloopDecoded.maxPriorityFeePerGas, 36_000_000_000n, 'P0-5: urgent executeDeLoop 优先费应走实时 2x = 36 gwei');
    for (const ptx of engine.store.listPendingExecTxs('live')) {
      engine.store.updateTx({ ...ptx, status: 'replaced', finalityState: 'finalized', updatedAt: nowMs });
    }
    nowMs += 60_000;
    chain.blockNumber += 2;
    chain.blockTimestampSec = Math.floor(nowMs / 1000);
    chain.crUpdatedAtSec = BigInt(Math.floor(nowMs / 1000) - 30);
    chain.collateralApy = 0n;
    chain.debtUsdc = 0n;
    chain.borrowShares = 0n;
    chain.ltvBps = 0n;
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);

    // 让 eth_estimateGas 对抬高后的 minColOut (> lastOpenExpectedOutRaw) 回滚，但对 selected.minOutRaw (<= lastOpenExpectedOutRaw) 通过！
    let simRevertTriggered = 0;
    chain.onEstimateGas = req => {
      if (req.to?.toLowerCase() === VAULT_ADDR && req.data && req.data.length >= 10 + 192 && lastOpenExpectedOutRaw > 0n) {
        const minColOut = BigInt('0x' + req.data.slice(10 + 128, 10 + 192));
        if (minColOut > lastOpenExpectedOutRaw) {
          simRevertTriggered++;
          throw new RpcError(3, 'execution reverted: SlippageExceeded()', 'eth_estimateGas');
        }
      }
    };
    builderSubmittedRawTxs.length = 0;
    liveTipGwei = 12n;
    maxPriorityFeeQueries = 0;
    const hintHash = ('0x' + '9a'.repeat(32)) as `0x${string}`;
    const hint: { hash: `0x${string}`; matchedPools: string[]; hasCurveSwapTopic: boolean; logs: []; txs: []; mevGasPrice: null; gasUsed: null; receivedAt: number } = {
      hash: hintHash,
      matchedPools: [APYX_CONTRACTS.curveApxUsdc.toLowerCase()],
      hasCurveSwapTopic: true,
      logs: [],
      txs: [],
      mevGasPrice: null,
      gasUsed: null,
      receivedAt: nowMs,
    };
    // 同一 hash 并发触发两次 -> 单飞锁与 LRU 去重只执行 1 次
    await Promise.all([
      (engine as unknown as { onMevShareHint(h: typeof hint): Promise<void> }).onMevShareHint(hint),
      (engine as unknown as { onMevShareHint(h: typeof hint): Promise<void> }).onMevShareHint(hint),
    ]);
    assert.equal(simRevertTriggered, 1, 'P1-13: 首轮按抬高 minColOut 模拟回滚后应自动降级用 selected.minOutRaw 估算 Gas');
    assert.equal((engine as unknown as { simConsecutiveReverts: number }).simConsecutiveReverts, 0, 'P1-13: MEV-Share 模拟回滚绝不得递增 simConsecutiveReverts');
    assert.equal(engine.stateView().status, 'running', 'P1-13: MEV-Share 模拟回滚绝不得触发 halt');
    assert.ok(maxPriorityFeeQueries >= 1, 'P0-5: executeOpenLoop 开启动态费必须调用实时 eth_maxPriorityFeePerGas');
    assert.equal(builderSubmittedRawTxs.length, 1, 'P1-13: 单飞锁与去重须仅提交 1 笔 Backrun');
    // 校验最终签名发送的 calldata 仍严格写入抬高后的 effectiveMinColOut (> lastOpenExpectedOutRaw) 保护 canRevert=false 底线！
    const backrunDecoded = Transaction.from(builderSubmittedRawTxs[0]!);
    const finalMinColOut = BigInt('0x' + backrunDecoded.data.slice(10 + 128, 10 + 192));
    assert.ok(lastOpenExpectedOutRaw > 0n && finalMinColOut > lastOpenExpectedOutRaw, 'P1-13: 最终签名交易必须恢复写入抬高后的 effectiveMinColOut');

    // 清理 pending 后 500ms 内发新 hash -> 被 2s 节流拦截
    for (const ptx of engine.store.listPendingExecTxs('live')) {
      engine.store.updateTx({ ...ptx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
    }
    nowMs += 500;
    await (engine as unknown as { onMevShareHint(h: typeof hint): Promise<void> }).onMevShareHint({ ...hint, hash: ('0x' + '9b'.repeat(32)) as `0x${string}`, receivedAt: nowMs });
    assert.equal(builderSubmittedRawTxs.length, 1, 'P1-13: 2s 内高频 hint 必须被节流拦截');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('安全审计 [P1-7 / P2-1 / P2-3 / P2-4 / P2-7 / 原P2-2 / resetSupplyBaseline]：块缺失回退、RPC 链ID核验、hedging 强平+shares同步、写库安全熔断、休市10%边界与重算、uint256边界及供给基线重置', async () => {
  const dir = tempDir('apyx-fl-audit-p2-');
  let nowMs = 1_830_000_000_000;
  const blk = 26_900_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 32,
    operatorNonce: 70,
    collateralApy: 5_000n * 10n ** 18n,
    debtUsdc: 3_000n * 1_000_000n,
    borrowShares: 3_000n * 1_000_000n,
  });
  const baseRpc = makeFakeRpc(chain);
  let failExplicitBlockTagOnce = false;
  let explicitTagFailedCount = 0;
  const peerChainIds = new Map<string, string>();
  let currentSnap = makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber, apxTotalSupply: 50_000_000 });

  const binState: FakeBinanceState = { bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '40.00', longQty: '0', openOrders: [], placed: [] };
  const fakeBinance = makeFakeBinance(binState);

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => currentSnap,
    binance: fakeBinance,
    binanceBinding: BINANCE_BINDING,
    createRpcClient: (url) => ({
      async request(method, params, timeout) {
        if (method === 'eth_chainId' && peerChainIds.has(url)) {
          return peerChainIds.get(url)!;
        }
        return baseRpc.request(method, params, timeout);
      },
      async batch(calls, timeout) {
        if (failExplicitBlockTagOnce && calls.some(c => c.method === 'eth_getTransactionCount' && typeof c.params[1] === 'string' && c.params[1].startsWith('0x'))) {
          failExplicitBlockTagOnce = false;
          explicitTagFailedCount++;
          throw new RpcError(-32000, 'header not found', 'eth_getTransactionCount');
        }
        return baseRpc.batch(calls, timeout);
      },
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);

    // 1) 跨轨道契约：resetSupplyBaseline（带 override 与无参回读新鲜快照 + 持久化）
    const r1 = await engine.resetSupplyBaseline(42_000_000);
    assert.deepEqual(r1, { previousSupply: null, baselineSupply: 42_000_000 });
    assert.equal(engine.store.getMeta('apx_supply_baseline'), '42000000');
    const r2 = await engine.resetSupplyBaseline();
    assert.deepEqual(r2, { previousSupply: 42_000_000, baselineSupply: 50_000_000 });
    assert.equal(engine.store.getMeta('apx_supply_baseline'), '50000000');
    const r3 = await engine.resetSupplyBaseline(null);
    assert.deepEqual(r3, { previousSupply: 50_000_000, baselineSupply: null });
    assert.equal(engine.store.getMeta('apx_supply_baseline'), null);

    // 2) P2-1：refreshWalletOnchainState 在 allowHeadReuse 遇 header not found 时立即用 'latest' 重试一次成功
    (engine as unknown as { lastBlockHead: { number: number; hash: string; parentHash: string | null; timestamp: number; baseFeePerGasWei: bigint } }).lastBlockHead = {
      number: blk + 1,
      hash: '0x' + 'aa'.repeat(32),
      parentHash: null,
      timestamp: nowMs,
      baseFeePerGasWei: 1_000_000_000n,
    };
    chain.blockNumber = blk + 1;
    failExplicitBlockTagOnce = true;
    const okFallback = await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean, m?: number, h?: boolean): Promise<boolean> })
      .refreshWalletOnchainState(new AbortController().signal, true, undefined, true);
    assert.equal(explicitTagFailedCount, 1, 'P2-1: 应先走显式 blockTag 并捕获 header not found');
    assert.equal(okFallback, true, 'P2-1: 捕获 header not found 后必须立即用 latest 重试成功');

    // 3) P1-7 / P2-1：updateWalletRpc 校验全部 peer 的 eth_chainId === '0x1'，非主网节点直接拒存
    peerChainIds.set('https://sepolia-bad.example.com', '0xaa36a7');
    await assert.rejects(
      () => engine.updateWalletRpc({ rpcUrl: 'https://sepolia-bad.example.com' }),
      (err: unknown) => (err as { code?: string })?.code === 'wrong_chain',
      'P1-7: 非主网 eth_chainId (Sepolia) 必须被 updateWalletRpc 拒绝',
    );
    peerChainIds.set('https://mainnet-ok.example.com', '0x1');
    await engine.updateWalletRpc({ rpcUrl: 'https://mainnet-ok.example.com' });
    assert.equal((engine as unknown as { cachedFailoverRpc: unknown }).cachedFailoverRpc, null, 'P2-1: 切换单一自定义 RPC 后不保留旧 failover 缓存');

    // 4) 原行情/接口 P2-2：parseOptionalRawUint (>uint256 / >78位) 与 parseOptionalApyHumanAmount (整数位 >30位) 严格返回 400 invalid_amount
    const tooLargeUint = (1n << 256n).toString();
    await assert.rejects(
      () => engine.quotePreview({ direction: 'close', withdrawApyRaw: tooLargeUint }, new AbortController().signal),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 400 && (err as { code?: string })?.code === 'invalid_amount',
      '原P2-2: 超过 uint256.max 的 withdrawApyRaw 必须返回 400 invalid_amount',
    );
    await assert.rejects(
      () => engine.quotePreview({ direction: 'close', withdrawApy: '1'.repeat(31) }, new AbortController().signal),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 400 && (err as { code?: string })?.code === 'invalid_amount',
      '原P2-2: 整数部分 >30 位的 withdrawApy 必须返回 400 invalid_amount',
    );
    await assert.rejects(
      () => engine.quotePreview({ direction: 'open', amountRaw: '9'.repeat(79) }, new AbortController().signal),
      (err: unknown) => (err as { status?: number; code?: string })?.status === 400 && (err as { code?: string })?.code === 'invalid_amount',
      '原P2-2: 超过 78 位的 amountRaw 必须返回 400 invalid_amount',
    );

    // 5) P2-3：外部强平守恒对账纳入已确认 hedging 仓位，且部分强平时同步扣减本地 borrowSharesRaw 对齐链上剩余份额
    const hedgingPosId = 'pos-p23-hedging';
    engSetPos: {
      engine.store.insertPosition({
        id: hedgingPosId,
        mode: 'live',
        status: 'hedging',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        equityUsdc: 4_000,
        debtUsdc: 6_000,
        collateralApy: 10_000,
        equityUsdcRaw: (4_000n * 1_000_000n).toString(),
        debtUsdcRaw: (6_000n * 1_000_000n).toString(),
        collateralApyRaw: (10_000n * 10n ** 18n).toString(),
        borrowSharesRaw: (6_000n * 1_000_000n).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.0,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        routerUsed: 'paraswap',
        openTxHash: '0x' + '55'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '40',
        hedgeQty: '40',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
        closedAt: null,
      });
      break engSetPos;
    }
    // 链上剩余抵押 5,000 apyUSD、剩余 borrowShares 3,000e6（被部分外部强平了一半）
    await (engine as unknown as { reconcileOnchainPositionConservation(s: AbortSignal): Promise<void> }).reconcileOnchainPositionConservation(new AbortController().signal);
    const afterLiq = engine.store.getPosition(hedgingPosId)!;
    assert.equal(afterLiq.status, 'attention', 'P2-3: hedging 仓位遭外部强平必须被守恒对账检出并转 attention');
    assert.equal(afterLiq.closedCollateralApyRaw, (5_000n * 10n ** 18n).toString());
    assert.equal(afterLiq.borrowSharesRaw, (3_000n * 1_000_000n).toString(), 'P2-3: 部分强平必须同步校正本地 borrowSharesRaw');
    assert.equal(engine.stateView().status, 'halted');
    assert.equal(engine.stateView().haltKind, 'security');

    // 6) P2-4：reconcileUnknownHedge 遇到 SQLite 写库异常立即触发 security 熔断并带「落库失败」终止重试
    engine.store.setMeta('halt_reason', null);
    engine.store.setMeta('halt_kind', null);
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).status = 'stopped';
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).haltReason = null;
    (engine as unknown as { status: string; haltReason: string | null; haltKind: string | null }).haltKind = null;
    const origSaveHedge = engine.store.saveHedgeAndAccruePosition.bind(engine.store);
    let queryCount = 0;
    const origQuery = fakeBinance.query.bind(fakeBinance);
    fakeBinance.query = async () => {
      queryCount++;
      return {
        clientOrderId: 'fl-h1-db-fail',
        remoteId: 'rmt-1',
        symbol: 'STRCUSDT',
        side: 'sell',
        quantity: '10',
        status: 'filled',
        filledQuantity: '10',
        averagePrice: '100',
        terminal: true,
        updatedAt: nowMs,
      };
    };
    engine.store.saveHedgeAndAccruePosition = () => {
      throw new Error('SQLITE_FULL: database or disk is full');
    };
    try {
      const hedger = (engine as unknown as {
        hedger: {
          reconcileUnknownHedge(
            h: Record<string, unknown>,
            req: OrderRequest,
            posId: string,
            s: AbortSignal,
          ): Promise<{ settled: boolean; reason: string | null }>;
        };
      }).hedger;
      // 原单在发送前已落盘，只有后续成交与持仓的事务会失败。
      const pending = {
        clientOrderId: 'fl-h1-db-fail', positionId: hedgingPosId, mode: 'live', role: 'hedge', attempt: 1,
        symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
        limitPrice: '99.5', qty: '10', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown',
        remoteId: null, sentAt: nowMs - 10_000, ackAt: null, error: null, binanceAccountKey: BINANCE_ACCOUNT_KEY,
      } as const;
      engine.store.insertHedge(pending);
      const res = await hedger.reconcileUnknownHedge(
        pending,
        { symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', type: 'limit', quantity: '10', limitPrice: '99.5', timeInForce: 'ioc', clientOrderId: 'fl-h1-db-fail', reduceOnly: false },
        hedgingPosId,
        new AbortController().signal,
      );
      assert.equal(res.settled, false);
      assert.match(res.reason ?? '', /落库失败/, 'P2-4: 写库异常必须带「落库失败」关键字');
      assert.equal(queryCount, 1, 'P2-4: 写库异常必须立即终止循环重试');
      await new Promise(r => setTimeout(r, 20));
      assert.equal(engine.stateView().status, 'halted', 'P2-4: 写库异常必须触发熔断');
      assert.equal(engine.stateView().haltKind, 'security', 'P2-4: 写库异常必须触发 security 级熔断');
      assert.match(engine.stateView().haltReason ?? '', /落库失败/);
    } finally {
      engine.store.saveHedgeAndAccruePosition = origSaveHedge;
      fakeBinance.query = origQuery;
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('安全审计 [P2-7]：offHoursPreDeLeverage 在 actualSellPrice >= estSellPrice 遇 deloop_ltv_not_reduced 时仍先重算再决定是否升级 closeAll', async () => {
  const dir = tempDir('apyx-fl-audit-p27-');
  const nowMs = 1_835_000_000_000;
  const offHoursCrUpdatedAt = nowMs - 4 * 3_600_000;
  const col100k = 100_000n * 10n ** 18n;
  const debt110k = 110_000n * 1_000_000n;
  const chain = defaultMockChain({
    blockNumber: 26_920_000,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: 26_919_960,
    operatorNonce: 90,
    collateralApy: col100k,
    debtUsdc: debt110k,
    borrowShares: debt110k,
    oraclePrice: 1_435_500_000_000_000_000_000_000n,
    ltvBps: 7_663n,
    healthFactor1e4: 11_220n,
    usdcBalance: 3_000n * 1_000_000n,
    cr: 99_000_000n,
    crUpdatedAtSec: BigInt(Math.floor(offHoursCrUpdatedAt / 1000)),
  });
  const quotedSizes: bigint[] = [];
  let engRef: ApyxFlashLoopEngine | null = null;
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({
      now: nowMs,
      blockNumber: chain.blockNumber,
      cappedCr: 0.99,
      cappedCrUpdatedAt: offHoursCrUpdatedAt,
      cappedCrOffHours: true,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcMark: 96.2,
      // 估价 estSellPrice = 0.85 * 1.428 = 1.2138 USDC/apyUSD；首轮规划 withdraw ≈ 52,558 (<100k, closeAll=false)
      // 路由报价 1.2150 >= estSellPrice，模拟首轮询价期间债务小幅计息增长导致首轮 postLtv=75.43%>74.99% 触发 deloop_ltv_not_reduced；
      // P2-7 在 actualSellPrice >= estSellPrice 时不再跳过重算直奔 closeAll，重算后扩大至 ~63k (<100k) 即可以同一路由价达标！
      apxSell: 0.85,
      apxBuy: 0.855,
      apyInApx: 1.432,
    }),
    binance: makeFakeBinance({ bid: '96.20', ask: '96.20', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const u = new URL(url);
        const amtIn = BigInt(u.searchParams.get('amount') ?? '1');
        quotedSizes.push(amtIn);
        // 首轮询价期间模拟链上债务因计息/区块同步略增 2,200 USDC，使首轮即使 actualSellPrice(1.2150) >= estSellPrice(1.2138) 仍触发 deloop_ltv_not_reduced
        if (quotedSizes.length === 1 && engRef) {
          const oc = (engRef as unknown as { onchainStatus?: { positionState?: { debt: bigint; borrowShares: bigint } } }).onchainStatus;
          if (oc?.positionState) {
            oc.positionState.debt = 112_200n * 1_000_000n;
            oc.positionState.borrowShares = 112_200n * 1_000_000n;
          }
          chain.debtUsdc = 112_200n * 1_000_000n;
          chain.borrowShares = 112_200n * 1_000_000n;
        }
        const dest = (amtIn * 1_215_000n) / (10n ** 18n);
        return new Response(JSON.stringify({
          priceRoute: {
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            srcToken: u.searchParams.get('srcToken'),
            destToken: u.searchParams.get('destToken'),
            srcAmount: amtIn.toString(),
            destAmount: dest.toString(),
            gasCost: '500000',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api.paraswap.io/transactions/1')) {
        const txReq = JSON.parse(String(init?.body ?? '{}')) as {
          srcToken?: string;
          destToken?: string;
          srcAmount?: string;
          receiver?: string;
          userAddress?: string;
          priceRoute?: { destAmount?: string };
        };
        const minOut = (BigInt(txReq.priceRoute?.destAmount ?? '1') * 9800n) / 10000n;
        return new Response(JSON.stringify({
          to: FLASH_LOOP_CONTRACTS.paraswapV62,
          value: '0',
          data: encodeMockParaswapExactIn({
            srcToken: txReq.srcToken ?? APYX_CONTRACTS.apyUsd,
            destToken: txReq.destToken ?? APYX_CONTRACTS.usdc,
            fromAmount: BigInt(txReq.srcAmount ?? '1'),
            toAmount: minOut,
            beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
          }),
          gas: '500000',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('pendle')) return new Response(JSON.stringify({ message: 'skip' }), { status: 500 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0xb_p27' } }), { status: 200 });
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  engRef = eng;

  try {
    await eng.setupWallet(BASE_WALLET);
    await eng.saveConfig({
      requestId: 'p27-cfg',
      expectedRevision: 1,
      config: {
        ...singleRung(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75 }),
        emergencyDeLoopLtvPct: 82,
        maxSlippageBps: 200,
        enableBinanceHedge: false,
      },
    }, 'sess-p27');
    await eng.start({ requestId: 'p27-start', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR }, 'sess-p27');
    chain.usdcBalance = 0n;
    // 在 start() 完成后再写入测试持仓，避免 start() 内部首拍 watcher 与本次显式 evaluateBlock 抢跑
    eng.store.insertPosition({
      id: 'pos-p27',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: null,
      equityUsdc: 35_000,
      debtUsdc: 110_000,
      collateralApy: 100_000,
      equityUsdcRaw: (35_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt110k.toString(),
      collateralApyRaw: col100k.toString(),
      borrowSharesRaw: debt110k.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.45,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '66'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    await (eng as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    await (eng as unknown as { evaluateBlock(b: number, s: AbortSignal): Promise<void> }).evaluateBlock(chain.blockNumber, new AbortController().signal);
    assert.equal(quotedSizes.length, 2, 'P2-7: actualSellPrice >= estSellPrice 遇 deloop_ltv_not_reduced 时须先重算，不应跳过重算直奔 closeAll');
    assert.ok(quotedSizes[1]! > quotedSizes[0]!, 'P2-7: 重算后的撤押量须比首轮更充分');
    assert.ok(quotedSizes[1]! < col100k, 'P2-7: 重算后部分减仓即可达标，绝不误升级 100% closeAll');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 审查回归 [P1-1]：handleReorgedTx 识别 operator_repay 自转取消（isSelfCancel）绝不误标仓位，被己方同 Nonce 交易替代时不触发安全熔断', async () => {
  const dir = tempDir('apyx-fl-r3-p11-selfcancel-');
  const nowMs = 1_840_000_000_000;
  const blk = 26_930_000;
  const chain = defaultMockChain({
    blockNumber: blk + 10,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk + 10,
    operatorNonce: 43,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 6_000n * 1_000_000n,
    borrowShares: 6_000n * 1_000_000n,
  });
  const logs: string[] = [];
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: (msg) => logs.push(msg),
  });

  try {
    await eng.setupWallet(BASE_WALLET);
    await eng.saveConfig({
      requestId: 'r3-p11-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 'sess-r3-p11');
    await eng.start({ requestId: 'r3-p11-start', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR }, 'sess-r3-p11');

    // 插入活跃 hedged 仓位，用于验证自转取消重组绝不将其改标 attention
    eng.store.insertPosition({
      id: 'pos-r3-p11-active',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 6_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (6_000n * 1_000_000n).toString(),
      collateralApyRaw: (10_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (6_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '11'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    // 1) 原 operator_repay（nonce=40）胜出上链替代伴生自转取消（isSelfCancel=true）-> 不标仓位 attention 且不触发 security 熔断
    const origRepayHash = '0x' + 'a1'.repeat(32);
    const selfCancelOwnHash = '0x' + 'a2'.repeat(32);
    const canonBh40 = '0x' + 'b1'.repeat(32);
    eng.store.insertTx({
      id: 'tx-r3-p11-orig-repay-40',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'finalized',
      txHash: origRepayHash,
      nonce: 40,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: canonBh40,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '120000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0012,
      equityUsdc: null,
      debtDeltaUsdc: -1_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'operator_repay',
        repayAssetsRaw: (1_000n * 1_000_000n).toString(),
        repaySharesRaw: (1_000n * 1_000_000n).toString(),
        maxAssetsInRaw: (1_000n * 1_000_000n).toString(),
        preDebtUsdcRaw: (6_000n * 1_000_000n).toString(),
        preBorrowSharesRaw: (6_000n * 1_000_000n).toString(),
      }),
      error: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
    });
    const selfCancelTx40 = {
      id: 'tx-r3-p11-selfcancel-40',
      kind: 'operator_repay' as const,
      mode: 'live' as const,
      positionId: null,
      status: 'confirmed' as const,
      finalityState: 'tip_confirmed' as const,
      finalizedBlockHash: null,
      replacementTxHash: null,
      txHash: selfCancelOwnHash,
      nonce: 40,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: '0x' + 'c0'.repeat(32),
      submitMode: 'public_rpc' as const,
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '21000',
      effectiveGasPriceWei: '20000000000',
      feeEth: 0.00042,
      equityUsdc: null,
      debtDeltaUsdc: 0,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'operator_repay',
        repayAssetsRaw: '0',
        repaySharesRaw: '0',
        maxAssetsInRaw: '0',
        preDebtUsdcRaw: '0',
        preBorrowSharesRaw: '0',
        rbfForTxId: 'tx-r3-p11-orig-repay-40',
        rbfAttempt: 1,
        isSelfCancel: true,
      }),
      error: null,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    };
    eng.store.insertTx(selfCancelTx40);

    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof selfCancelTx40,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(
      selfCancelTx40,
      'replaced',
      canonBh40,
      origRepayHash,
      `同 nonce 的最终交易为 ${origRepayHash}`,
      new AbortController().signal,
    );

    const sc40After = eng.store.getTx('tx-r3-p11-selfcancel-40')!;
    assert.equal(sc40After.status, 'replaced');
    assert.equal(sc40After.finalityState, 'reorged');
    assert.equal(sc40After.replacementTxHash, origRepayHash);
    assert.equal(eng.store.getPosition('pos-r3-p11-active')?.status, 'hedged', '自转取消被己方替代绝不得将活跃仓位改标 attention');
    assert.equal(eng.stateView().status, 'running', '自转取消被己方同 Nonce 交易替代绝不得触发 security 熔断');
    assert.equal(eng.stateView().haltKind, null);
    assert.equal(eng.store.getMeta('halt_reason'), null);
    assert.ok(logs.some(m => m.includes('伴生自转取消') && m.includes('己方交易')), '应写日志记录被己方同 Nonce 交易替代');

    // 2) 自转取消（nonce=41）被未知外部交易替代 -> 仍绝不改标任何活跃仓位，但必须触发 security 级熔断
    const selfCancelExtHash = '0x' + 'a3'.repeat(32);
    const unknownExtHash = '0x' + 'ff'.repeat(32);
    const canonBh41 = '0x' + 'b2'.repeat(32);
    const selfCancelTx41 = {
      ...selfCancelTx40,
      id: 'tx-r3-p11-selfcancel-41',
      txHash: selfCancelExtHash,
      nonce: 41,
    };
    eng.store.insertTx(selfCancelTx41);
    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof selfCancelTx41,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(
      selfCancelTx41,
      'replaced',
      canonBh41,
      unknownExtHash,
      `同 nonce 的最终交易为 ${unknownExtHash}`,
      new AbortController().signal,
    );

    const sc41After = eng.store.getTx('tx-r3-p11-selfcancel-41')!;
    assert.equal(sc41After.status, 'replaced');
    assert.equal(sc41After.finalityState, 'reorged');
    assert.equal(sc41After.replacementTxHash, unknownExtHash);
    assert.equal(eng.store.getPosition('pos-r3-p11-active')?.status, 'hedged', '自转取消被外部替代也绝不得将活跃仓位改标 attention');
    assert.equal(eng.stateView().status, 'halted', '未知外部交易抢占同 Nonce 必须触发熔断');
    assert.equal(eng.stateView().haltKind, 'security');

    // 3) 自转取消（nonce=42）发生 reverted -> 同样绝不改标活跃仓位
    const selfCancelRevHash = '0x' + 'a4'.repeat(32);
    const selfCancelTx42 = {
      ...selfCancelTx40,
      id: 'tx-r3-p11-selfcancel-42',
      txHash: selfCancelRevHash,
      nonce: 42,
    };
    eng.store.insertTx(selfCancelTx42);
    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof selfCancelTx42,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(
      selfCancelTx42,
      'reverted',
      '0x' + 'b3'.repeat(32),
      null,
      '自转取消交易在 finalized 块回滚',
      new AbortController().signal,
    );
    const sc42After = eng.store.getTx('tx-r3-p11-selfcancel-42')!;
    assert.equal(sc42After.status, 'reverted');
    assert.equal(sc42After.finalityState, 'reorged');
    assert.equal(eng.store.getPosition('pos-r3-p11-active')?.status, 'hedged', '自转取消 reverted 亦绝不得将活跃仓位改标 attention');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 审查回归 [P1-2]：syncBenignReorgReceipt 保护已闭仓 deloop 完整盈亏并拦截多笔 tip_confirmed 并发快照覆写', async () => {
  const dir = tempDir('apyx-fl-r3-p12-benign-');
  const nowMs = 1_845_000_000_000;
  const blk = 26_940_000;
  const alerts: string[] = [];
  const chain = defaultMockChain({
    blockNumber: blk + 5,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 32,
    operatorNonce: 36,
    nonceAtBlock: () => 30,
    collateralApy: 0n,
    debtUsdc: 0n,
    borrowShares: 0n,
  });
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    onAlert: (_cat, text) => alerts.push(text),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await eng.setupWallet(BASE_WALLET);
    const col10k = 10_000n * 10n ** 18n;
    const debt8k = 8_000n * 1_000_000n;

    // ---- Part A: 已闭仓 deloop 良性重组（含连续两次良性重组 + 旧格式无 applied 字段快照）严禁抹掉 -equityUsdc + hedgePnl - hedgeFeeUsdc ----
    // 仓位：equity=4000, hedgeQty=80 @ 100, unwound=80 @ 102.5 -> hedgePnl = (100 - 102.5) * 80 = -200, hedgeFee = 10
    eng.store.insertPosition({
      id: 'pos-r3-p12-closed',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt8k.toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: debt8k.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '21'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '80',
      hedgeQty: '80',
      unwoundHedgeQty: '80',
      hedgeAvgPrice: '100',
      unwindAvgPrice: '102.5',
      hedgeFeeUsdc: 10,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    const closedDeloopHash = '0x' + '31'.repeat(32);
    const oldBh = '0x' + '41'.repeat(32);
    eng.store.insertTx({
      id: 'tx-r3-p12-closed-deloop',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r3-p12-closed',
      status: 'inflight',
      txHash: closedDeloopHash,
      nonce: 20,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: -8_000,
      apyDelta: -10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 5,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r3-p12-closed',
        targetPositionIds: ['pos-r3-p12-closed'],
        closeAll: true,
        repaySharesRaw: debt8k.toString(),
        withdrawApyRaw: col10k.toString(),
        minUsdcOutRaw: (12_500n * 1_000_000n).toString(),
        routerMode: 'paraswap',
        enableBinanceHedge: false,
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
        preCollateralApyRaw: col10k.toString(),
        preDebtUsdcRaw: debt8k.toString(),
        preBorrowSharesRaw: debt8k.toString(),
      }),
      error: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
    });
    // 首次 tip_confirmed：swap=13,000, repaid=8,000 -> net=5,000 -> tryFinalizePosition 闭仓 realizedPnl = 5000 - 4000 - 200 - 10 = 790
    chain.blockHashes.set(blk, oldBh);
    chain.receipts.set(closedDeloopHash, {
      transactionHash: closedDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${blk.toString(16)}`,
      blockHash: oldBh,
      status: '0x1',
      gasUsed: '0x7a120',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(col10k, 8_000n * 1_000_000n, debt8k, 13_000n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    const posAfterInitialClose = eng.store.getPosition('pos-r3-p12-closed')!;
    assert.equal(posAfterInitialClose.status, 'unwinding', 'P0-2: tip_confirmed deloop must stay unwinding until finalized');
    assert.equal(posAfterInitialClose.realizedPnlUsdc, 5000, '未终局 unwinding 阶段先记链上净回收 5000，终局闭仓再扣 equity/hedgePnl/hedgeFee');

    // 良性重组 #1：重入块 blk+1，swap=12,940, repaid=8,005 -> net=4,935 (deltaNet=-65)
    const bhReorg1 = `0x${(blk + 1).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk + 1, bhReorg1);
    chain.receipts.set(closedDeloopHash, {
      transactionHash: closedDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 1).toString(16)}`,
      blockHash: bhReorg1,
      status: '0x1',
      gasUsed: '0x7a120',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(col10k, 8_005n * 1_000_000n, debt8k, 12_940n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const posAfterReorg1 = eng.store.getPosition('pos-r3-p12-closed')!;
    assert.equal(posAfterReorg1.status, 'unwinding');
    assert.equal(posAfterReorg1.realizedPnlUsdc, 4935, '未终局良性重组 #1 链上净回收更新为 4935');
    assert.equal(posAfterReorg1.repaidDebtUsdcRaw, (8_005n * 1_000_000n).toString());

    // 良性重组 #2：再重入块 blk+2，swap=12,980, repaid=8,002 -> net=4,978 (deltaNet=+43)
    const bhReorg2 = `0x${(blk + 2).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk + 2, bhReorg2);
    chain.receipts.set(closedDeloopHash, {
      transactionHash: closedDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 2).toString(16)}`,
      blockHash: bhReorg2,
      status: '0x1',
      gasUsed: '0x7a120',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(col10k, 8_002n * 1_000_000n, debt8k, 12_980n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getPosition('pos-r3-p12-closed')?.realizedPnlUsdc, 4978, '连续两次良性重组必须保持幂等增量准确（4978）');

    // 模拟历史旧快照（不含 appliedSwapUsdcRaw/appliedRepaidUsdcRaw）经历良性重组 #3 -> 仍按准确差额重算并在 finalized 结仓保留 equity/hedgePnl/hedgeFee
    const rawOldSnap = JSON.parse(eng.store.getMeta('deloop_applied:tx-r3-p12-closed-deloop')!) as Array<Record<string, unknown>>;
    delete rawOldSnap[0]!.appliedSwapUsdcRaw;
    delete rawOldSnap[0]!.appliedRepaidUsdcRaw;
    eng.store.setMeta('deloop_applied:tx-r3-p12-closed-deloop', JSON.stringify(rawOldSnap));
    const bhReorg3 = `0x${(blk + 3).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk + 3, bhReorg3);
    chain.receipts.set(closedDeloopHash, {
      transactionHash: closedDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 3).toString(16)}`,
      blockHash: bhReorg3,
      status: '0x1',
      gasUsed: '0x7a120',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(col10k, 8_000n * 1_000_000n, debt8k, 12_950n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getPosition('pos-r3-p12-closed')?.realizedPnlUsdc, 4950, '旧格式快照良性重组 #3 链上净回收须为 4950');
    assert.equal(eng.store.getPosition('pos-r3-p12-closed')?.status, 'unwinding');

    // 推进 finalized 到达 blk+3：tx 晋升 finalized 后自动触发 tryFinalizePosition，完整公式结仓 realizedPnl = 4950 - 4000 - 200 - 10 = 740
    chain.blockNumber = blk + 3;
    chain.finalizedBlockNumber = blk + 3;
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getTx('tx-r3-p12-closed-deloop')?.finalityState, 'finalized');
    assert.equal(eng.store.getPosition('pos-r3-p12-closed')?.status, 'closed');
    assert.equal(eng.store.getPosition('pos-r3-p12-closed')?.realizedPnlUsdc, 740, 'finalized 闭仓须按完整公式保留 equity/hedgePnl/hedgeFee（4950-4000-200-10=740）');
    chain.blockNumber = blk;
    chain.finalizedBlockNumber = blk - 10;
    alerts.length = 0;

    // ---- Part B: 多笔 tip_confirmed 并发快照保护（deloop#30 + deloop#31；repay#32 + repay#33；open#34 + repay#35） ----
    // B1: deloop #30（部分平仓）与 deloop #31（全平关闭）同时处于 tip_confirmed，低 nonce #30 良性重组严禁用前置快照覆盖 #31 已记账变化！
    eng.store.insertPosition({
      id: 'pos-r3-p12-multi-deloop',
      mode: 'live',
      status: 'closed',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt8k.toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: '0',
      closedCollateralApyRaw: col10k.toString(),
      repaidDebtUsdcRaw: debt8k.toString(),
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '22'.repeat(32),
      closeTxHash: '0x' + '33'.repeat(32),
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: 950,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 10_000,
      closedAt: nowMs - 10_000,
    });
    const deloopLowHash = '0x' + '32'.repeat(32);
    const deloopHighHash = '0x' + '33'.repeat(32);
    const newBhMulti = `0x${(blk + 4).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk + 4, newBhMulti);
    eng.store.insertTx({
      id: 'tx-r3-p12-deloop-30',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r3-p12-multi-deloop',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: deloopLowHash,
      nonce: 30,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: '0x' + '42'.repeat(32),
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '350000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0035,
      equityUsdc: null,
      debtDeltaUsdc: -3_000,
      apyDelta: -4_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 5,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r3-p12-multi-deloop',
        targetPositionIds: ['pos-r3-p12-multi-deloop'],
        closeAll: false,
        repaySharesRaw: (3_000n * 1_000_000n).toString(),
        withdrawApyRaw: (4_000n * 10n ** 18n).toString(),
        minUsdcOutRaw: (5_000n * 1_000_000n).toString(),
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
      }),
      error: null,
      createdAt: nowMs - 15_000,
      updatedAt: nowMs - 15_000,
    });
    eng.store.setMeta('deloop_applied:tx-r3-p12-deloop-30', JSON.stringify([{
      positionId: 'pos-r3-p12-multi-deloop',
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: '0',
      prevRepaidDebtUsdcRaw: '0',
      prevBorrowSharesRaw: debt8k.toString(),
      prevCloseTxHash: null,
      prevRealizedPnlUsdc: null,
      prevClosedAt: null,
      prevAttentionReason: null,
      appliedSwapUsdcRaw: (5_000n * 1_000_000n).toString(),
      appliedRepaidUsdcRaw: (3_000n * 1_000_000n).toString(),
    }]));
    eng.store.insertTx({
      id: 'tx-r3-p12-deloop-31',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r3-p12-multi-deloop',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: deloopHighHash,
      nonce: 31,
      targetBlock: blk + 1,
      blockNumber: blk + 1,
      blockHash: bhReorg1,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '350000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0035,
      equityUsdc: null,
      debtDeltaUsdc: -5_000,
      apyDelta: -6_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 6,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r3-p12-multi-deloop',
        targetPositionIds: ['pos-r3-p12-multi-deloop'],
        closeAll: true,
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
      }),
      error: null,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });
    // 让 #30 在新块 blk+4 良性重入，#31 保持在原块 bhReorg1
    chain.receipts.set(deloopLowHash, {
      transactionHash: deloopLowHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 4).toString(16)}`,
      blockHash: newBhMulti,
      status: '0x1',
      gasUsed: '0x55730',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(4_000n * 10n ** 18n, 3_050n * 1_000_000n, 3_000n * 10n ** 6n, 5_020n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    chain.receipts.set(deloopHighHash, {
      transactionHash: deloopHighHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 1).toString(16)}`,
      blockHash: bhReorg1,
      status: '0x1',
      logs: [],
    });

    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const tx30After = eng.store.getTx('tx-r3-p12-deloop-30')!;
    assert.equal(tx30After.blockNumber, blk + 4, 'fl_txs 必须更新到新规范块号');
    assert.equal(tx30After.blockHash, newBhMulti);
    assert.equal(tx30After.debtDeltaUsdc, -3_050, 'fl_txs 必须同步新回执实际还债数据');
    const posMultiAfter = eng.store.getPosition('pos-r3-p12-multi-deloop')!;
    assert.equal(posMultiAfter.status, 'attention', '存在更高 Nonce 未终局交易时须标记 attention 交人工核对');
    assert.equal(posMultiAfter.closedCollateralApyRaw, col10k.toString(), '严禁用低 Nonce 快照冲掉高 Nonce #31 的 closedCollateralApyRaw');
    assert.equal(posMultiAfter.borrowSharesRaw, '0', '严禁用低 Nonce 快照冲掉高 Nonce #31 的 borrowSharesRaw');
    assert.equal(posMultiAfter.repaidDebtUsdcRaw, debt8k.toString(), '严禁用低 Nonce 快照冲掉高 Nonce #31 的 repaidDebtUsdcRaw');
    assert.equal(posMultiAfter.realizedPnlUsdc, 950, '严禁用低 Nonce 快照冲掉高 Nonce #31 的 realizedPnlUsdc');
    assert.ok(alerts.some(a => a.includes('并发冲突告警') && a.includes('deloop#31')), '必须发出 apyx-fault 并发冲突告警');

    // 清理 B1，验证 B2（operator_repay #32 + operator_repay #33）与 B3（open #34 + operator_repay #35）
    eng.store.updateTx({ ...tx30After, finalityState: 'finalized', updatedAt: nowMs });
    eng.store.updateTx({ ...eng.store.getTx('tx-r3-p12-deloop-31')!, finalityState: 'finalized', updatedAt: nowMs });
    alerts.length = 0;

    eng.store.insertPosition({
      id: 'pos-r3-p12-multi-repay',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt8k.toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: (5_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: (3_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '23'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 10_000,
      closedAt: null,
    });
    const repayLowHash = '0x' + '34'.repeat(32);
    const repayHighHash = '0x' + '35'.repeat(32);
    eng.store.insertTx({
      id: 'tx-r3-p12-repay-32',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: repayLowHash,
      nonce: 32,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: '0x' + '43'.repeat(32),
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '120000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0012,
      equityUsdc: null,
      debtDeltaUsdc: -2_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'operator_repay', marketId: MOCK_MARKET_ID, loanDecimals: 6 }),
      error: null,
      createdAt: nowMs - 15_000,
      updatedAt: nowMs - 15_000,
    });
    eng.store.setMeta('repay_applied:tx-r3-p12-repay-32', JSON.stringify([{
      positionId: 'pos-r3-p12-multi-repay',
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: '0',
      prevRepaidDebtUsdcRaw: '0',
      prevBorrowSharesRaw: debt8k.toString(),
      prevCloseTxHash: null,
      prevRealizedPnlUsdc: null,
      prevClosedAt: null,
      prevAttentionReason: null,
    }]));
    eng.store.insertTx({
      id: 'tx-r3-p12-repay-33',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: repayHighHash,
      nonce: 33,
      targetBlock: blk + 1,
      blockNumber: blk + 1,
      blockHash: bhReorg1,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '120000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0012,
      equityUsdc: null,
      debtDeltaUsdc: -1_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'operator_repay', marketId: MOCK_MARKET_ID, loanDecimals: 6 }),
      error: null,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });
    chain.receipts.set(repayLowHash, {
      transactionHash: repayLowHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 4).toString(16)}`,
      blockHash: newBhMulti,
      status: '0x1',
      logs: [
        ...operatorRepayLogs( 2_010n * 1_000_000n, 2_010n * 1_000_000n),
      ],
    });
    chain.receipts.set(repayHighHash, {
      transactionHash: repayHighHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 1).toString(16)}`,
      blockHash: bhReorg1,
      status: '0x1',
      logs: [],
    });

    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getTx('tx-r3-p12-repay-32')?.blockNumber, blk + 4);
    assert.equal(eng.store.getTx('tx-r3-p12-repay-32')?.debtDeltaUsdc, -2_010);
    const posRepayAfter = eng.store.getPosition('pos-r3-p12-multi-repay')!;
    assert.equal(posRepayAfter.status, 'attention');
    assert.equal(posRepayAfter.borrowSharesRaw, (5_000n * 1_000_000n).toString(), '严禁用低 Nonce operator_repay 快照冲掉高 Nonce #33 的 borrowSharesRaw');
    assert.equal(posRepayAfter.repaidDebtUsdcRaw, (3_000n * 1_000_000n).toString(), '严禁用低 Nonce operator_repay 快照冲掉高 Nonce #33 的 repaidDebtUsdcRaw');
    assert.ok(alerts.some(a => a.includes('并发冲突告警') && a.includes('operator_repay#33')));

    // 清理 B2，验证 B3（open #34 + operator_repay #35）：open 良性重组绝不得覆盖高 Nonce operator_repay 已扣减的 borrowSharesRaw
    eng.store.updateTx({ ...eng.store.getTx('tx-r3-p12-repay-32')!, finalityState: 'finalized', updatedAt: nowMs });
    eng.store.updateTx({ ...eng.store.getTx('tx-r3-p12-repay-33')!, finalityState: 'finalized', updatedAt: nowMs });
    alerts.length = 0;

    const openLowHash = '0x' + '36'.repeat(32);
    const repayOverOpenHash = '0x' + '37'.repeat(32);
    eng.store.insertPosition({
      id: 'pos-r3-p12-open-conflict',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 6_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (6_000n * 1_000_000n).toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: (4_000n * 1_000_000n).toString(), // 已被 nonce #35 operator_repay 扣减了 2,000
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: (2_000n * 1_000_000n).toString(),
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: openLowHash,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 10_000,
      closedAt: null,
    });
    eng.store.insertTx({
      id: 'tx-r3-p12-open-34',
      kind: 'open',
      mode: 'live',
      positionId: 'pos-r3-p12-open-conflict',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: openLowHash,
      nonce: 34,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: '0x' + '44'.repeat(32),
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '400000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.004,
      equityUsdc: 4_000,
      debtDeltaUsdc: 6_000,
      apyDelta: 10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 5,
      contextJson: null,
      error: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
    });
    eng.store.insertTx({
      id: 'tx-r3-p12-repay-35',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: repayOverOpenHash,
      nonce: 35,
      targetBlock: blk + 1,
      blockNumber: blk + 1,
      blockHash: bhReorg1,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '120000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0012,
      equityUsdc: null,
      debtDeltaUsdc: -2_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'operator_repay', marketId: MOCK_MARKET_ID, loanDecimals: 6 }),
      error: null,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });
    chain.receipts.set(openLowHash, {
      transactionHash: openLowHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 4).toString(16)}`,
      blockHash: newBhMulti,
      status: '0x1',
      logs: [
        ...openSupplyAndBudget(10_010n * 10n ** 18n, 4_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 10_010n * 10n ** 18n, 6_005n * 1_000_000n),
        {
          address: APYX_CONTRACTS.morphoBlue.toLowerCase(),
          topics: [MORPHO_BORROW_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)],
          data: coder.encode(['address', 'uint256', 'uint256'], [VAULT_ADDR, 6_005n * 1_000_000n, 6_005n * 1_000_000n]),
        },
      ],
    });
    chain.receipts.set(repayOverOpenHash, {
      transactionHash: repayOverOpenHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 1).toString(16)}`,
      blockHash: bhReorg1,
      status: '0x1',
      logs: [],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getTx('tx-r3-p12-open-34')?.blockNumber, blk + 4);
    assert.equal(eng.store.getTx('tx-r3-p12-open-34')?.debtDeltaUsdc, 6_005);
    const posOpenAfter = eng.store.getPosition('pos-r3-p12-open-conflict')!;
    assert.equal(posOpenAfter.status, 'attention');
    assert.equal(posOpenAfter.borrowSharesRaw, (4_000n * 1_000_000n).toString(), 'open 良性重组绝不得覆盖高 Nonce operator_repay #35 已扣减的 borrowSharesRaw');
    assert.equal(posOpenAfter.collateralApyRaw, col10k.toString(), '并发冲突时不得覆写仓位数值字段');
    assert.ok(alerts.some(a => a.includes('并发冲突告警') && a.includes('operator_repay#35')));
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 审查回归 [P1-3]：maybeRbfStuckNoDeadlineTx 遇欠价上限拒签时不消耗 RBF 配额、不写幽灵 inflight 行并保留告警', async () => {
  const dir = tempDir('apyx-fl-r3-p13-rbf-guard-');
  let nowMs = 1_850_000_000_000;
  const blk = 26_950_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk - 32,
    operatorNonce: 60,
    operatorEthWei: 5n * 10n ** 18n,
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 6_000n * 1_000_000n,
    borrowShares: 6_000n * 1_000_000n,
  });
  const baseRpc = makeFakeRpc(chain);
  const broadcastedRawTxs: string[] = [];
  const wrappedRpc: RpcClient = {
    async request(method, params, timeout) {
      if (method === 'eth_maxPriorityFeePerGas') return '0x12a05f200'; // 5 gwei
      if (method === 'eth_sendRawTransaction') {
        const raw = String(params[0] ?? '');
        broadcastedRawTxs.push(raw);
        chain.sendRawTxCalls++;
        return Transaction.from(raw).hash!;
      }
      return baseRpc.request(method, params, timeout);
    },
    async batch(calls, timeout) {
      const res = await baseRpc.batch(calls, timeout);
      return calls.map((c, idx) => {
        if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x12a05f200' };
        return res[idx]!;
      });
    },
  };
  const alerts: string[] = [];
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => wrappedRpc,
    onAlert: (_cat, text) => alerts.push(text),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await eng.setupWallet(BASE_WALLET);
    await eng.saveConfig({
      requestId: 'r3-p13-cfg',
      expectedRevision: 1,
      config: {
        ...DEFAULT_FLASH_LOOP_CONFIG,
        submitMode: 'public_rpc',
        maxGasGwei: 120,
        priorityFeeGwei: 5,
        enableBinanceHedge: false,
      },
    }, 'sess-r3-p13');

    // 1) emergency_pause 原交易 maxFeePerGasWei = 1,400 gwei -> +25% 替换门槛 = 1,750 gwei > 默认 1,500 gwei 上限
    //    planFlashLoopOperatorTx 必须拒签 409 gas_too_high，不消耗 RBF 配额、不写幽灵 inflight 行且保留告警！
    eng.store.insertTx({
      id: 'tx-r3-p13-stuck-pause',
      kind: 'emergency_pause',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      finalityState: 'pending',
      txHash: '0x' + '61'.repeat(32),
      nonce: 60,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'emergency_pause',
        maxFeePerGasWei: (1_400n * 1_000_000_000n).toString(),
        maxPriorityFeePerGasWei: (20n * 1_000_000_000n).toString(),
      }),
      error: null,
      createdAt: nowMs - 130_000,
      updatedAt: nowMs - 130_000,
    });

    await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 0, '超 maxGasWeiCap 欠价 RBF 必须被拒签，严禁广播');
    assert.equal(eng.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).length, 1, '拒签时绝不得写入幽灵 inflight 行');
    const rbfMetaPause = JSON.parse(eng.store.getMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:60`)!) as { attempts: number };
    assert.equal(rbfMetaPause.attempts, 0, '拒签时绝不得消耗 MAX_STUCK_RBF_ATTEMPTS 配额');
    assert.ok(alerts.some(a => a.includes('滞留告警')), '必须保留滞留告警');
    assert.ok(alerts.some(a => a.includes('RBF 提价受限告警')), '应发出 RBF 提价受限告警提示');

    // 2) emergency_pause 因 Operator ETH 余额偏紧触发 capByBalance < minMaxFeePerGasWei（500 gwei）拒签 -> 不消耗配额；
    //    随后补足 ETH 余额，保留的配额应能顺利签发达标 RBF（maxFeePerGas >= 500 gwei）
    for (const ptx of eng.store.listPendingExecTxs('live')) {
      eng.store.updateTx({ ...ptx, status: 'replaced', finalityState: 'finalized', updatedAt: nowMs });
    }
    broadcastedRawTxs.length = 0;
    alerts.length = 0;
    chain.operatorNonce = 62;
    // emergencyPause gasLimit = 62,500; 余额设为 62,500 * 200 gwei -> capByBalance=200 gwei (< 500 gwei 门槛, >= baseFee+25 gwei)
    chain.operatorEthWei = 62_500n * 200_000_000_000n;
    eng.store.insertTx({
      id: 'tx-r3-p13-stuck-pause-bal',
      kind: 'emergency_pause',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      finalityState: 'pending',
      txHash: '0x' + '63'.repeat(32),
      nonce: 62,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'emergency_pause',
        maxFeePerGasWei: (400n * 1_000_000_000n).toString(), // +25% = 500 gwei
        maxPriorityFeePerGasWei: (20n * 1_000_000_000n).toString(),
      }),
      error: null,
      createdAt: nowMs - 130_000,
      updatedAt: nowMs - 130_000,
    });
    await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 0, 'capByBalance 钳制低于 500 gwei 门槛必须拒签');
    assert.equal(eng.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).length, 1, 'capByBalance 拒签绝不写幽灵 inflight 行');
    assert.equal((JSON.parse(eng.store.getMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:62`)!) as { attempts: number }).attempts, 0, 'capByBalance 拒签绝不消耗配额');

    // 补足 ETH 后重跑：未消耗的配额顺利签发达标 RBF（>= 500 gwei）
    chain.operatorEthWei = 5n * 10n ** 18n;
    await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 1, '补足 ETH 后保留配额应成功签发第 1 次达标 RBF');
    const decodedPauseRbf = Transaction.from(broadcastedRawTxs[0]!);
    assert.ok(decodedPauseRbf.maxFeePerGas! >= 500n * 1_000_000_000n, '达标 RBF maxFeePerGas 须 >= 500 gwei');
    assert.equal((JSON.parse(eng.store.getMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:62`)!) as { attempts: number }).attempts, 1);

    // 3) operator_repay 滞留同样验证 planFlashLoopSelfCancelTx 拒签 409 gas_too_high 不消耗配额、不写幽灵行
    for (const ptx of eng.store.listPendingExecTxs('live')) {
      eng.store.updateTx({ ...ptx, status: 'replaced', finalityState: 'finalized', updatedAt: nowMs });
    }
    broadcastedRawTxs.length = 0;
    alerts.length = 0;
    chain.operatorNonce = 61;
    eng.store.insertTx({
      id: 'tx-r3-p13-stuck-repay',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'inflight',
      finalityState: 'pending',
      txHash: '0x' + '62'.repeat(32),
      nonce: 61,
      targetBlock: blk,
      blockNumber: null,
      blockHash: null,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: null,
      debtDeltaUsdc: -1_000,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({
        kind: 'operator_repay',
        repayAssetsRaw: (1_000n * 1_000_000n).toString(),
        repaySharesRaw: (1_000n * 1_000_000n).toString(),
        maxAssetsInRaw: (1_000n * 1_000_000n).toString(),
        preDebtUsdcRaw: (6_000n * 1_000_000n).toString(),
        preBorrowSharesRaw: (6_000n * 1_000_000n).toString(),
        maxFeePerGasWei: (1_400n * 1_000_000_000n).toString(),
        maxPriorityFeePerGasWei: (20n * 1_000_000_000n).toString(),
      }),
      error: null,
      createdAt: nowMs - 130_000,
      updatedAt: nowMs - 130_000,
    });
    await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
    assert.equal(broadcastedRawTxs.length, 0, 'self-cancel 欠价 RBF 必须被拒签');
    assert.equal(eng.store.listPendingExecTxs('live', VAULT_ADDR, OP_ADDR).length, 1, 'self-cancel 拒签时绝不得写幽灵 inflight 行');
    const rbfMetaRepay = JSON.parse(eng.store.getMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:61`)!) as { attempts: number };
    assert.equal(rbfMetaRepay.attempts, 0, 'self-cancel 拒签时绝不得消耗配额');
    assert.ok(alerts.some(a => a.includes('滞留告警')), 'self-cancel 拒签时必须保留滞留告警');
    assert.ok(alerts.some(a => a.includes('RBF 提价受限告警')), 'self-cancel 拒签时应发出提价受限告警');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 回归 [P1-1]：良性重组直达 finalized 须先校验并重算账本（RPC 抖动留 tip_confirmed 不删快照）且 findHigherNonceTipConflicts 覆盖已 finalized 更高 Nonce', async () => {
  const dir = tempDir('apyx-fl-r3-r2-p11-benign-finalized-');
  const nowMs = 1_855_000_000_000;
  const blk = 26_960_000;
  const col10k = 10_000n * 10n ** 18n;
  const debt8k = 8_000n * 1_000_000n;
  const alerts: string[] = [];
  const logs: string[] = [];
  const chain = defaultMockChain({
    blockNumber: blk + 20,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk + 15,
    operatorNonce: 65,
    nonceAtBlock: () => 65,
    collateralApy: 0n,
    debtUsdc: 0n,
    borrowShares: 0n,
  });
  const baseRpc = makeFakeRpc(chain);
  let failFullReceiptFetch = false;
  const customRpc: RpcClient = {
    async request(method, params, timeout) {
      if (failFullReceiptFetch && (method === 'eth_getBlockReceipts' || method === 'eth_getTransactionReceipt')) {
        throw new RpcError(-32000, 'transient rpc timeout', method);
      }
      return baseRpc.request(method, params, timeout);
    },
    async batch(calls, timeout) {
      return baseRpc.batch(calls, timeout);
    },
  };
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => customRpc,
    onAlert: (_cat, text) => alerts.push(text),
    now: () => nowMs,
    sleep: async () => undefined,
    log: (m) => logs.push(m),
  });

  try {
    await eng.setupWallet(BASE_WALLET);

    // ---- 1A: 良性重组直达 finalized（blockNumber + blockHash 变化）：RPC 抖动须留 tip_confirmed 不删快照；恢复后重算闭仓账本再晋升 finalized ----
    // 仓位：equity=4000, hedgePnl=(100-102.5)*80=-200, hedgeFee=10；初始 tip_confirmed 闭仓 swap=13000, repaid=8000 -> realizedPnl=790
    eng.store.insertPosition({
      id: 'pos-r2-p11-direct-final',
      mode: 'live',
      status: 'closed',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt8k.toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: '0',
      closedCollateralApyRaw: col10k.toString(),
      repaidDebtUsdcRaw: debt8k.toString(),
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '71'.repeat(32),
      closeTxHash: '0x' + '72'.repeat(32),
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '80',
      hedgeQty: '80',
      unwoundHedgeQty: '80',
      hedgeAvgPrice: '100',
      unwindAvgPrice: '102.5',
      hedgeFeeUsdc: 10,
      realizedPnlUsdc: 790,
      attentionReason: null,
      createdAt: nowMs - 120_000,
      updatedAt: nowMs - 60_000,
      closedAt: nowMs - 60_000,
    });
    const directDeloopHash = '0x' + '72'.repeat(32);
    const oldBh50 = '0x' + '81'.repeat(32);
    const newBlk50 = blk + 2;
    const newBh50 = `0x${newBlk50.toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(newBlk50, newBh50);
    eng.store.insertTx({
      id: 'tx-r2-p11-deloop-50',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r2-p11-direct-final',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: directDeloopHash,
      nonce: 50,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: oldBh50,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '500000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.005,
      equityUsdc: null,
      debtDeltaUsdc: -8_000,
      apyDelta: -10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 5,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r2-p11-direct-final',
        targetPositionIds: ['pos-r2-p11-direct-final'],
        closeAll: true,
        repaySharesRaw: debt8k.toString(),
        withdrawApyRaw: col10k.toString(),
        minUsdcOutRaw: (12_500n * 1_000_000n).toString(),
        routerMode: 'paraswap',
        enableBinanceHedge: false,
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
      }),
      error: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    });
    eng.store.setMeta('deloop_applied:tx-r2-p11-deloop-50', JSON.stringify([{
      positionId: 'pos-r2-p11-direct-final',
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: '0',
      prevRepaidDebtUsdcRaw: '0',
      prevBorrowSharesRaw: debt8k.toString(),
      prevCloseTxHash: null,
      prevRealizedPnlUsdc: null,
      prevClosedAt: null,
      prevAttentionReason: null,
      appliedSwapUsdcRaw: (13_000n * 1_000_000n).toString(),
      appliedRepaidUsdcRaw: debt8k.toString(),
    }]));
    // 良性重组直达 finalized 块 newBlk50：swap=12,920, repaid=8,010 -> net=4,910 -> realizedPnl = 4910 - 4000 - 200 - 10 = 700
    chain.receipts.set(directDeloopHash, {
      transactionHash: directDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${newBlk50.toString(16)}`,
      blockHash: newBh50,
      status: '0x1',
      gasUsed: '0x7c830', // 510,000
      effectiveGasPrice: '0x2540be400', // 10 gwei
      logs: [
        ...deloopLogs(col10k, 8_010n * 1_000_000n, debt8k, 12_920n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });

    // 第 1 拍：拉取完整回执遇瞬态 RPC 抖动 -> 严禁直接晋升 finalized 或删除快照！
    failFullReceiptFetch = true;
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    assert.equal(eng.store.getTx('tx-r2-p11-deloop-50')?.finalityState, 'tip_confirmed', '拉取完整回执失败时严禁晋升 finalized');
    assert.notEqual(eng.store.getMeta('deloop_applied:tx-r2-p11-deloop-50'), null, '拉取完整回执失败时严禁提前清理 deloop_applied 快照');
    assert.equal(eng.store.getPosition('pos-r2-p11-direct-final')?.realizedPnlUsdc, 790);

    // 第 2 拍：RPC 恢复 -> 先重解新回执更新账本，再晋升 finalized 并清理快照
    failFullReceiptFetch = false;
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const tx50After = eng.store.getTx('tx-r2-p11-deloop-50')!;
    assert.equal(tx50After.finalityState, 'finalized');
    assert.equal(tx50After.blockNumber, newBlk50);
    assert.equal(tx50After.blockHash, newBh50);
    assert.equal(tx50After.finalizedBlockHash, newBh50);
    assert.equal(tx50After.gasUsed, '510000', '须保留 syncBenignReorgReceipt 写入的新 gasUsed');
    assert.equal(tx50After.debtDeltaUsdc, -8_010, '须保留 syncBenignReorgReceipt 写入的新 debtDeltaUsdc');
    assert.equal(eng.store.getMeta('deloop_applied:tx-r2-p11-deloop-50'), null, '重算并晋升 finalized 后再清理快照');
    const pos50After = eng.store.getPosition('pos-r2-p11-direct-final')!;
    assert.equal(pos50After.realizedPnlUsdc, 700, '良性重组直达 finalized 须按新规范回执重算已闭仓 realizedPnl（700）');
    assert.equal(pos50After.repaidDebtUsdcRaw, (8_010n * 1_000_000n).toString());

    // ---- 1B: 同块高但 blockHash 变化的良性重组直达 finalized -> 触发 open 抵押偏移 attention 与告警，且不被后续 updateTx 抹掉 ----
    alerts.length = 0;
    const openDirectHash = '0x' + '73'.repeat(32);
    const blk51 = blk + 3;
    const oldBh51 = '0x' + '82'.repeat(32);
    const newBh51 = `0x${blk51.toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk51, newBh51);
    eng.store.insertPosition({
      id: 'pos-r2-p11-open-same-height',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 6_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: (6_000n * 1_000_000n).toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: (6_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.0,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: openDirectHash,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '80',
      hedgeQty: '80',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 5,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 50_000,
      updatedAt: nowMs - 50_000,
      closedAt: null,
    });
    eng.store.insertTx({
      id: 'tx-r2-p11-open-51',
      kind: 'open',
      mode: 'live',
      positionId: 'pos-r2-p11-open-same-height',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: openDirectHash,
      nonce: 51,
      targetBlock: blk51,
      blockNumber: blk51,
      blockHash: oldBh51,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '400000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.004,
      equityUsdc: 4_000,
      debtDeltaUsdc: 6_000,
      apyDelta: 10_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk51 + 5,
      contextJson: JSON.stringify({ kind: 'open', marketId: MOCK_MARKET_ID, loanDecimals: 6 }),
      error: null,
      createdAt: nowMs - 50_000,
      updatedAt: nowMs - 50_000,
    });
    chain.receipts.set(openDirectHash, {
      transactionHash: openDirectHash,
      from: OP_ADDR,
      blockNumber: `0x${blk51.toString(16)}`,
      blockHash: newBh51,
      status: '0x1',
      gasUsed: '0x64190', // 410,000
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...openSupplyAndBudget(10_300n * 10n ** 18n, 4_000n * 10n ** 6n),
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 10_300n * 10n ** 18n, 6_050n * 1_000_000n),
        {
          address: APYX_CONTRACTS.morphoBlue.toLowerCase(),
          topics: [MORPHO_BORROW_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)],
          data: coder.encode(['address', 'uint256', 'uint256'], [VAULT_ADDR, 6_050n * 1_000_000n, 6_055n * 1_000_000n]),
        },
      ],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const tx51After = eng.store.getTx('tx-r2-p11-open-51')!;
    assert.equal(tx51After.finalityState, 'finalized');
    assert.equal(tx51After.blockHash, newBh51);
    assert.equal(tx51After.finalizedBlockHash, newBh51);
    assert.equal(tx51After.apyDelta, 10_300);
    const pos51After = eng.store.getPosition('pos-r2-p11-open-same-height')!;
    assert.equal(pos51After.status, 'attention', '同块高换哈希良性重组直达 finalized 引发的 attention 不得被覆盖');
    assert.equal(pos51After.collateralApyRaw, (10_300n * 10n ** 18n).toString());
    assert.equal(pos51After.borrowSharesRaw, (6_055n * 1_000_000n).toString());
    assert.ok(alerts.some(a => a.includes('对冲偏移告警')), '必须发出对冲偏移告警');

    // ---- 1C: findHigherNonceTipConflicts 必须检测已 finalized 的更高 Nonce 交易，防止低 Nonce 直达 finalized 良性重组用前置快照覆盖后续账本 ----
    alerts.length = 0;
    const deloop60Hash = '0x' + '74'.repeat(32);
    const deloop61Hash = '0x' + '75'.repeat(32);
    const oldBh60 = '0x' + '83'.repeat(32);
    const newBlk60 = blk + 5;
    const newBh60 = `0x${newBlk60.toString(16).padStart(64, '0')}`;
    const bh61 = `0x${(blk + 6).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(newBlk60, newBh60);
    chain.blockHashes.set(blk + 6, bh61);
    eng.store.insertPosition({
      id: 'pos-r2-p11-finalized-higher',
      mode: 'live',
      status: 'closed',
      vaultAddress: VAULT_ADDR,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      equityUsdc: 4_000,
      debtUsdc: 8_000,
      collateralApy: 10_000,
      equityUsdcRaw: (4_000n * 1_000_000n).toString(),
      debtUsdcRaw: debt8k.toString(),
      collateralApyRaw: col10k.toString(),
      borrowSharesRaw: '0',
      closedCollateralApyRaw: col10k.toString(),
      repaidDebtUsdcRaw: debt8k.toString(),
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      routerUsed: 'paraswap',
      openTxHash: '0x' + '76'.repeat(32),
      closeTxHash: deloop61Hash,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0,
      targetHedgeQty: '0',
      hedgeQty: '0',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: 950,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 10_000,
      closedAt: nowMs - 10_000,
    });
    // 更高 Nonce #61 已经处于 finalized（快照已删），仅保留 contextJson/positionId
    eng.store.insertTx({
      id: 'tx-r2-p11-deloop-61-final',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r2-p11-finalized-higher',
      status: 'confirmed',
      finalityState: 'finalized',
      finalizedBlockHash: bh61,
      txHash: deloop61Hash,
      nonce: 61,
      targetBlock: blk + 6,
      blockNumber: blk + 6,
      blockHash: bh61,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '350000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0035,
      equityUsdc: null,
      debtDeltaUsdc: -5_000,
      apyDelta: -6_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 10,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r2-p11-finalized-higher',
        targetPositionIds: ['pos-r2-p11-finalized-higher'],
        closeAll: true,
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
      }),
      error: null,
      createdAt: nowMs - 15_000,
      updatedAt: nowMs - 10_000,
    });
    // 更低 Nonce #60 仍处于 tip_confirmed，本拍良性重组直达 finalized
    eng.store.insertTx({
      id: 'tx-r2-p11-deloop-60-tip',
      kind: 'deloop',
      mode: 'live',
      positionId: 'pos-r2-p11-finalized-higher',
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: deloop60Hash,
      nonce: 60,
      targetBlock: blk + 4,
      blockNumber: blk + 4,
      blockHash: oldBh60,
      submitMode: 'bundle',
      routerMode: 'paraswap',
      builderSummaryJson: null,
      gasUsed: '350000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0035,
      equityUsdc: null,
      debtDeltaUsdc: -3_000,
      apyDelta: -4_000,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: blk + 9,
      contextJson: JSON.stringify({
        kind: 'deloop',
        positionId: 'pos-r2-p11-finalized-higher',
        targetPositionIds: ['pos-r2-p11-finalized-higher'],
        closeAll: false,
        repaySharesRaw: (3_000n * 1_000_000n).toString(),
        withdrawApyRaw: (4_000n * 10n ** 18n).toString(),
        minUsdcOutRaw: (5_000n * 1_000_000n).toString(),
        marketId: MOCK_MARKET_ID,
        loanDecimals: 6,
      }),
      error: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
    });
    eng.store.setMeta('deloop_applied:tx-r2-p11-deloop-60-tip', JSON.stringify([{
      positionId: 'pos-r2-p11-finalized-higher',
      prevStatus: 'hedged',
      prevClosedCollateralApyRaw: '0',
      prevRepaidDebtUsdcRaw: '0',
      prevBorrowSharesRaw: debt8k.toString(),
      prevCloseTxHash: null,
      prevRealizedPnlUsdc: null,
      prevClosedAt: null,
      prevAttentionReason: null,
      appliedSwapUsdcRaw: (5_000n * 1_000_000n).toString(),
      appliedRepaidUsdcRaw: (3_000n * 1_000_000n).toString(),
    }]));
    chain.receipts.set(deloop60Hash, {
      transactionHash: deloop60Hash,
      from: OP_ADDR,
      blockNumber: `0x${newBlk60.toString(16)}`,
      blockHash: newBh60,
      status: '0x1',
      gasUsed: '0x55730',
      effectiveGasPrice: '0x2540be400',
      logs: [
        ...deloopLogs(4_000n * 10n ** 18n, 3_080n * 1_000_000n, 3_000n * 10n ** 6n, 5_040n * 1_000_000n, FLASH_LOOP_CONTRACTS.paraswapV62),
      ],
    });
    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    const tx60After = eng.store.getTx('tx-r2-p11-deloop-60-tip')!;
    assert.equal(tx60After.finalityState, 'finalized');
    assert.equal(tx60After.blockNumber, newBlk60);
    assert.equal(tx60After.blockHash, newBh60);
    assert.equal(tx60After.debtDeltaUsdc, -3_080);
    assert.ok(eng.store.getMeta('deloop_applied:tx-r2-p11-deloop-60-tip'), 'the conflicting finalized receipt retains its original allocation snapshot');
    const pos60After = eng.store.getPosition('pos-r2-p11-finalized-higher')!;
    assert.equal(pos60After.status, 'attention', '命中已 finalized 更高 Nonce #61 时须标 attention');
    assert.equal(pos60After.borrowSharesRaw, '0', '严禁用低 Nonce #60 前置快照覆写已 finalized 高 Nonce #61 的 borrowSharesRaw');
    assert.equal(pos60After.closedCollateralApyRaw, col10k.toString(), '严禁覆写已 finalized 高 Nonce #61 的 closedCollateralApyRaw');
    assert.equal(pos60After.realizedPnlUsdc, 950, '严禁覆写已 finalized 高 Nonce #61 的 realizedPnlUsdc');
    assert.ok(alerts.some(a => a.includes('并发冲突告警') && a.includes('deloop#61')), '并发冲突告警须指出已 finalized 的 deloop#61');
    assert.ok(logs.some(m => m.includes('拉取规范完整回执失败')), '瞬态 RPC 抖动时应记录保留 tip_confirmed 重试日志');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 Round-2 回归 [P2-1]：runReconcileTipConfirmedFinality 优先取 finalRes.replacementTxHash，emergency_pause 己方同 Nonce RBF 替换跳过 security 熔断', async () => {
  const dir = tempDir('apyx-fl-r3-r2-p21-ep-rbf-');
  const nowMs = 1_856_000_000_000;
  const blk = 26_970_000;
  const canonBlk = blk + 1;
  const epOrigHash = '0x' + '91'.repeat(32);
  const epRbfHash = '0x' + '92'.repeat(32);
  const epNonEpHash = '0x' + '93'.repeat(32);
  const epOrig71Hash = '0x' + '94'.repeat(32);
  const epOrig72Hash = '0x' + '95'.repeat(32);
  const canonBh = `0x${canonBlk.toString(16).padStart(64, '0')}`;
  const chain = defaultMockChain({
    blockNumber: blk + 20,
    blockTimestampSec: Math.floor(nowMs / 1000),
    finalizedBlockNumber: blk + 15,
    operatorNonce: 73,
    nonceAtBlock: (b: number) => (b >= canonBlk ? 73 : 70),
    collateralApy: 10_000n * 10n ** 18n,
    debtUsdc: 6_000n * 1_000_000n,
    borrowShares: 6_000n * 1_000_000n,
  });
  chain.blockHashes.set(canonBlk, canonBh);
  chain.blockTxs = new Map([
    [canonBlk, [{ hash: epRbfHash.toUpperCase().replace('0X', '0x'), from: OP_ADDR, nonce: `0x${(70).toString(16)}` }]],
  ]);
  const logs: string[] = [];
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100.00', ask: '100.00', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    now: () => nowMs,
    sleep: async () => undefined,
    log: (m) => logs.push(m),
  });

  try {
    await eng.setupWallet(BASE_WALLET);
    await eng.saveConfig({
      requestId: 'r2-p21-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 'sess-r2-p21');
    await eng.start({ requestId: 'r2-p21-start', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR }, 'sess-r2-p21');
    // 预设 ops 级暂停（非 security），验证己方 emergency_pause 同 Nonce RBF 替代不会误升级为 security 熔断
    eng.store.setMeta('halt_reason', '运维手动急停');
    eng.store.setMeta('halt_kind', 'ops');

    // 1) 端到端走 runReconcileTipConfirmedFinality：tx-ep-orig (tip_confirmed, nonce=70) 被己方同 Nonce emergency_pause (epRbfHash) 替代
    eng.store.insertTx({
      id: 'tx-r2-p21-ep-orig-70',
      kind: 'emergency_pause',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'tip_confirmed',
      txHash: epOrigHash,
      nonce: 70,
      targetBlock: blk,
      blockNumber: blk,
      blockHash: '0x' + 'a0'.repeat(32),
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '50000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0005,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'emergency_pause', reason: 'test' }),
      error: null,
      createdAt: nowMs - 30_000,
      updatedAt: nowMs - 30_000,
    });
    eng.store.insertTx({
      id: 'tx-r2-p21-ep-rbf-70',
      kind: 'emergency_pause',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'finalized',
      finalizedBlockHash: canonBh,
      txHash: epRbfHash,
      nonce: 70,
      targetBlock: canonBlk,
      blockNumber: canonBlk,
      blockHash: canonBh,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '50000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0005,
      equityUsdc: null,
      debtDeltaUsdc: null,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'emergency_pause', reason: 'test', rbfForTxId: 'tx-r2-p21-ep-orig-70', rbfAttempt: 1 }),
      error: null,
      createdAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
    });

    await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    if (eng.store.getTx('tx-r2-p21-ep-orig-70')?.finalityState !== 'reorged') {
      await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
    }
    const epOrigAfter = eng.store.getTx('tx-r2-p21-ep-orig-70')!;
    assert.equal(epOrigAfter.status, 'replaced');
    assert.equal(epOrigAfter.finalityState, 'reorged');
    assert.equal(epOrigAfter.replacementTxHash, epRbfHash, '须优先采信并规范化 finalRes.replacementTxHash');
    assert.equal(eng.store.getMeta('halt_kind'), 'ops', '己方同 Nonce emergency_pause RBF 替代不得将 halt_kind 升级为 security');
    assert.equal(eng.store.getMeta('halt_reason'), '运维手动急停');
    assert.ok(logs.some(m => m.includes('伴生应急急停交易') && m.includes('不触发安全熔断')), '应写日志记录伴生应急急停交易免熔断');

    // 2) emergency_pause 被同 Nonce 己方非 emergency_pause 交易（如 operator_repay）替代 -> 仍必须触发 security 级熔断！
    eng.store.insertTx({
      id: 'tx-r2-p21-non-ep-71',
      kind: 'operator_repay',
      mode: 'live',
      positionId: null,
      status: 'confirmed',
      finalityState: 'finalized',
      txHash: epNonEpHash,
      nonce: 71,
      targetBlock: canonBlk,
      blockNumber: canonBlk,
      blockHash: canonBh,
      submitMode: 'public_rpc',
      routerMode: null,
      builderSummaryJson: null,
      gasUsed: '120000',
      effectiveGasPriceWei: '10000000000',
      feeEth: 0.0012,
      equityUsdc: null,
      debtDeltaUsdc: -500,
      apyDelta: null,
      walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      deadlineBlock: null,
      contextJson: JSON.stringify({ kind: 'operator_repay' }),
      error: null,
      createdAt: nowMs - 15_000,
      updatedAt: nowMs - 15_000,
    });
    const epOrig71 = {
      ...epOrigAfter,
      id: 'tx-r2-p21-ep-orig-71',
      status: 'confirmed' as const,
      finalityState: 'tip_confirmed' as const,
      finalizedBlockHash: null,
      replacementTxHash: null,
      txHash: epOrig71Hash,
      nonce: 71,
      error: null,
    };
    eng.store.insertTx(epOrig71);
    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof epOrig71,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(epOrig71, 'replaced', canonBh, epNonEpHash, 'replaced by operator_repay', new AbortController().signal);
    assert.equal(eng.store.getMeta('halt_kind'), 'security', 'emergency_pause 被非 emergency_pause 交易替代必须触发 security 熔断');

    // 3) emergency_pause 链上 reverted -> 必须触发 security 级熔断！
    eng.store.setMeta('halt_kind', 'ops');
    eng.store.setMeta('halt_reason', 'reset for revert test');
    const epOrig72 = {
      ...epOrig71,
      id: 'tx-r2-p21-ep-orig-72',
      txHash: epOrig72Hash,
      nonce: 72,
    };
    eng.store.insertTx(epOrig72);
    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof epOrig72,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(epOrig72, 'reverted', canonBh, null, 'reverted on finalized chain', new AbortController().signal);
    assert.equal(eng.store.getMeta('halt_kind'), 'security', 'emergency_pause 遭遇 reverted 必须触发 security 熔断');

    // 4) Round-3 P2：伴生 emergency_pause 已终局 reverted 时不得豁免 security 熔断，且 listConfirmedTxsAfterNonce 按 operatorAddress 隔离
    eng.store.setMeta('halt_kind', 'ops');
    eng.store.setMeta('halt_reason', 'reset for reverted companion ep test');
    const epRevertedRbfHash = `0x${'dd'.repeat(32)}`;
    const epOrig73Hash = `0x${'de'.repeat(32)}`;
    eng.store.insertTx({
      ...epOrig71,
      id: 'tx-r3-p2-ep-rbf-reverted',
      txHash: epRevertedRbfHash,
      nonce: 73,
      status: 'reverted',
      finalityState: 'finalized',
    });
    const epOrig73 = {
      ...epOrig71,
      id: 'tx-r3-p2-ep-orig-73',
      txHash: epOrig73Hash,
      nonce: 73,
    };
    eng.store.insertTx(epOrig73);
    await (eng as unknown as {
      handleReorgedTx(
        tx: typeof epOrig73,
        outcome: 'reverted' | 'replaced',
        finalizedBlockHash: string | null,
        replacementTxHash: string | null,
        reason: string,
        signal: AbortSignal,
      ): Promise<void>;
    }).handleReorgedTx(epOrig73, 'replaced', canonBh, epRevertedRbfHash, 'replaced by reverted companion ep', new AbortController().signal);
    assert.equal(eng.store.getMeta('halt_kind'), 'security', '伴生 emergency_pause 已 reverted 时不得豁免 security 熔断');

    const oldOpAddr = '0x9999999999999999999999999999999999999999';
    eng.store.insertTx({
      ...epOrig71,
      id: 'tx-r3-p2-old-op-nonce99',
      kind: 'operator_repay',
      operatorAddress: oldOpAddr,
      txHash: `0x${'df'.repeat(32)}`,
      nonce: 99,
      status: 'confirmed',
      finalityState: 'finalized',
    });
    const sameOpHigher = eng.store.listConfirmedTxsAfterNonce('live', epOrig71.walletAddress!, 10, epOrig71.operatorAddress);
    assert.equal(sameOpHigher.some(t => t.id === 'tx-r3-p2-old-op-nonce99'), false, '轮换 Operator 后旧 Operator 的历史高 nonce 不得误报冲突');
    const oldOpHigher = eng.store.listConfirmedTxsAfterNonce('live', epOrig71.walletAddress!, 10, oldOpAddr);
    assert.equal(oldOpHigher.some(t => t.id === 'tx-r3-p2-old-op-nonce99'), true, '同 Operator 更高 nonce 已终局交易须能检出');
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计 P2 & P3：Morpho Repay 解析器真实日志字节、WS 链 ID 拒接与 updateWalletRpc 重置、紧急降杠杆截止块自愈、在途远截止块告警与循环贷对冲落库停机', async () => {
  const MORPHO_REPAY_TOPIC = hexOf(
    keccak256(utf8('Repay(bytes32,address,address,uint256,uint256)')),
  ).toLowerCase();
  const OTHER_CALLER = '0x8888888888888888888888888888888888888888';

  // 1) parseReceiptMorphoRepayEvent：真实 Morpho Blue ABI（topics[2]=caller, topics[3]=onBehalf, data=assets+shares 两字）
  {
    const assets1 = 12_345_678n;
    const shares1 = 11_111_222_333_444n;
    const assets2 = 5_000_000n;
    const shares2 = 4_500_000_000_000n;
    const validLog1 = {
      address: APYX_CONTRACTS.morphoBlue,
      topics: [MORPHO_REPAY_TOPIC, MOCK_MARKET_ID, padTopicAddr(OTHER_CALLER), padTopicAddr(VAULT_ADDR)],
      data: coder.encode(['uint256', 'uint256'], [assets1, shares1]),
    };
    const validLog2 = {
      address: APYX_CONTRACTS.morphoBlue,
      topics: [MORPHO_REPAY_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)],
      data: coder.encode(['uint256', 'uint256'], [assets2, shares2]),
    };
    // caller === vault 但 onBehalf !== vault（旧代码错取 topics[2] 会误命中）-> 必须忽略返回 null
    const wrongOnBehalfLog = {
      address: APYX_CONTRACTS.morphoBlue,
      topics: [MORPHO_REPAY_TOPIC, MOCK_MARKET_ID, padTopicAddr(VAULT_ADDR), padTopicAddr(OTHER_CALLER)],
      data: coder.encode(['uint256', 'uint256'], [999n, 999n]),
    };
    const removedLog = { ...validLog1, removed: true };
    const threeTopicsOnly = { ...validLog1, topics: validLog1.topics.slice(0, 3) };

    assert.equal(parseReceiptMorphoRepayEvent([wrongOnBehalfLog], VAULT_ADDR, MOCK_MARKET_ID), null, 'caller=vault 但 onBehalf!=vault 不得匹配');
    assert.equal(parseReceiptMorphoRepayEvent([removedLog, threeTopicsOnly], VAULT_ADDR, MOCK_MARKET_ID), null);
    const parsedSingle = parseReceiptMorphoRepayEvent([validLog1], VAULT_ADDR, MOCK_MARKET_ID);
    assert.deepEqual(parsedSingle, { assets: assets1, shares: shares1 }, '第三方代还（caller!=vault, onBehalf=vault）须精准解码两字 data');
    const parsedMulti = parseReceiptMorphoRepayEvent([validLog1, wrongOnBehalfLog, validLog2], VAULT_ADDR, MOCK_MARKET_ID);
    assert.deepEqual(parsedMulti, { assets: assets1 + assets2, shares: shares1 + shares2 });
  }

  // 2) setupWallet / updateWalletRpc 校验 WS 链 ID 并拒绝他链 wss；updateWalletRpc 成功后重置 lastBlockNumber；
  //    runReconcilePendingTxs 对远截止块在途交易发出 60s 限频告警；紧急降杠杆遇 deadline_block_too_far 自动清高水位重算重试
  {
    const dir = tempDir('apyx-fl-audit-p2-');
    FakeWebSocket.instances = [];
    let nowMs = 1_807_000_000_000;
    const chain = defaultMockChain({
      blockNumber: 26_572_500,
      blockTimestampSec: Math.floor(nowMs / 1000),
      usdcBalance: 60_000n * 1_000_000n,
      morphoAvailableUsdc: 200_000n * 1_000_000n,
      collateralApy: 20_000n * 10n ** 18n,
      borrowShares: 10_000_000_000_000_000n,
      debtUsdc: 10_000n * 1_000_000n,
    });
    const snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_572_500,
      cappedCr: 0.99,
      apxBuy: 0.98,
      apxSell: 0.975,
      morphoLiquidityUsdc: 200_000,
      morphoUtilization: 0.3,
      morphoBorrowApy: 0.1,
    });
    const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '100', longQty: '0', openOrders: [], placed: [] };
    const alerts: Array<{ category: string; text: string }> = [];
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];

    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binanceState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeRouterAndBuilderFetch({
        paraswapOpenOut: 118_000n * 10n ** 18n,
        pendleOpenOut: 117_000n * 10n ** 18n,
        paraswapCloseOut: 12_000n * 1_000_000n,
        pendleCloseOut: 12_500n * 1_000_000n,
        builderAccepts: true,
        builderCalls,
      }),
      directQuote: async dirKind => ({
        expectedOutRaw: dirKind === 'open' ? 100_000n * 10n ** 18n : 11_000n * 1_000_000n,
        directSubpath: 'curve_2hop',
      }),
      WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
      now: () => nowMs,
      sleep: async () => undefined,
      onAlert: (category, text) => alerts.push({ category, text }),
      log: () => undefined,
    });
    try {
      // setupWallet 拒绝他链 WS
      FakeWebSocket.chainIdReply = '0x2105';
      await assert.rejects(
        () => eng.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'wss://base-wrong-chain.example.com/ws' }),
        (err: unknown) => (err as { status?: number; code?: string }).status === 400 && (err as { code?: string }).code === 'wrong_chain',
      );
      // 合法主网 WS 建库成功
      FakeWebSocket.chainIdReply = '0x1';
      await eng.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
      // 模拟 lastBlockNumber 曾被推高
      (eng as unknown as { lastBlockNumber: number | null }).lastBlockNumber = 26_599_999;
      assert.equal(eng.stateView().lastBlockNumber, 26_599_999);
      // updateWalletRpc 拒绝他链 WS
      FakeWebSocket.chainIdReply = '0x2105';
      await assert.rejects(
        () => eng.updateWalletRpc({ rpcUrl: 'http://127.0.0.1:8545', wsRpcUrl: 'wss://base-wrong-chain.example.com/ws' }),
        (err: unknown) => (err as { status?: number; code?: string }).status === 400 && (err as { code?: string }).code === 'wrong_chain',
      );
      // updateWalletRpc 切合法主网 WS 后必须清零旧污染水位并对齐新 HTTP 实时块号 26_572_500
      FakeWebSocket.chainIdReply = '0x1';
      await eng.updateWalletRpc({ rpcUrl: 'http://127.0.0.1:8545', wsRpcUrl: 'ws://127.0.0.1:8547' });
      assert.equal(eng.stateView().lastBlockNumber, 26_572_500, 'updateWalletRpc 后必须清除旧污染水位 26599999 并回归真实 HTTP 块高');

      // 3) runReconcilePendingTxs：在途交易截止块远超当前块 -> 发出 60s 限频告警
      const farTxHash = '0x' + 'fa'.repeat(32);
      eng.store.insertTx({
        id: 'tx-audit-far-deadline',
        mode: 'live',
        kind: 'open',
        positionId: null,
        txHash: farTxHash,
        nonce: 0,
        submitMode: 'bundle',
        routerMode: 'paraswap',
        builderSummaryJson: null,
        targetBlock: 26_572_990,
        deadlineBlock: 26_573_000, // 领先当前块 26_572_500 达 500 块 >> 阈值
        status: 'inflight',
        finalityState: 'pending',
        blockNumber: null,
        blockHash: null,
        finalizedBlockHash: null,
        replacementTxHash: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: 10_000,
        debtDeltaUsdc: 10_000,
        apyDelta: 20_000,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        contextJson: null,
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      await (eng as unknown as { runReconcilePendingTxs(s: AbortSignal): Promise<void> }).runReconcilePendingTxs(new AbortController().signal);
      const farAlerts1 = alerts.filter(a => a.text.includes('【Apyx 循环贷在途交易截止块过远】'));
      assert.equal(farAlerts1.length, 1, '截止块过远的在途交易必须触发告警');
      // 60s 内复查不重复刷屏
      nowMs += 10_000;
      await (eng as unknown as { runReconcilePendingTxs(s: AbortSignal): Promise<void> }).runReconcilePendingTxs(new AbortController().signal);
      assert.equal(alerts.filter(a => a.text.includes('【Apyx 循环贷在途交易截止块过远】')).length, 1, '60s 内须抑制重复远截止块告警');
      eng.store.updateTx({ ...eng.store.getTx('tx-audit-far-deadline')!, status: 'dropped', updatedAt: nowMs });

      // 4) 端到端 deloop 确认通过 Morpho Repay 日志精确读取 shares（即便链上 post-tx 仓位读数陈旧）
      const deloopPosId = 'pos-audit-repay-e2e';
      eng.store.insertPosition({
        id: deloopPosId,
        mode: 'live',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        equityUsdc: 10_000,
        debtUsdc: 10_000,
        collateralApy: 20_000,
        equityUsdcRaw: '10000000000',
        debtUsdcRaw: '10000000000',
        collateralApyRaw: (20_000n * 10n ** 18n).toString(),
        borrowSharesRaw: '10000000000000000',
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 0.95,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.08,
        entryVaultRate18: '1080000000000000000',
        routerUsed: 'pendle',
        openTxHash: '0x' + '11'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 1,
        targetHedgeQty: '100',
        hedgeQty: '100',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
        closedAt: null,
      });
      const deloopTx: FlashLoopTxRecord = {
        id: 'tx-audit-deloop-repay',
        mode: 'live',
        kind: 'deloop',
        positionId: deloopPosId,
        txHash: '0x' + 'de'.repeat(32),
        nonce: 1,
        submitMode: 'bundle',
        routerMode: 'pendle',
        builderSummaryJson: null,
        targetBlock: 26_572_501,
        deadlineBlock: 26_572_504,
        status: 'inflight',
        finalityState: 'pending',
        blockNumber: null,
        blockHash: null,
        finalizedBlockHash: null,
        replacementTxHash: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: 0,
        debtDeltaUsdc: -4_000,
        apyDelta: -8_000,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        contextJson: JSON.stringify({
          kind: 'deloop',
          positionId: deloopPosId,
          targetPositionIds: [deloopPosId],
          repaySharesRaw: '4000000000000000',
          withdrawApyRaw: (8_000n * 10n ** 18n).toString(),
          minUsdcOutRaw: '4000000000',
          preCollateralApyRaw: (20_000n * 10n ** 18n).toString(),
          preDebtUsdcRaw: '10000000000',
          preBorrowSharesRaw: '10000000000000000',
          marketId: MOCK_MARKET_ID,
          loanDecimals: 6,
          closeAll: false,
        }),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      eng.store.insertTx(deloopTx);
      const exactRepaidShares = 4_123_456_789_012_345n;
      const exactRepaidAssets = 4_123_456_789n;
      // 模拟链上读数滞后（blockNumber 26_572_500 < confirmBlock 26_572_505），验证精准采用 Morpho Repay 日志中的 exactRepaidShares
      const fakeReceipt = {
        transactionHash: deloopTx.txHash,
        blockNumber: '0x' + (26_572_505).toString(16),
        blockHash: '0x' + '55'.repeat(32),
        status: '0x1',
        logs: [
          ...deloopLogs(8_000n * 10n ** 18n, exactRepaidAssets, exactRepaidShares, 8_000n * 10n ** 6n),
          {
            address: APYX_CONTRACTS.morphoBlue,
            topics: [MORPHO_REPAY_TOPIC, MOCK_MARKET_ID, padTopicAddr(OTHER_CALLER), padTopicAddr(VAULT_ADDR)],
            data: coder.encode(['uint256', 'uint256'], [10n, 1n]),
          },
        ],
      };
      await (eng as unknown as {
        handleConfirmedTx(
          tx: FlashLoopTxRecord,
          receipt: typeof fakeReceipt,
          blockNumber: number,
          blockHash: string,
          gasUsed: bigint | null,
          effectiveGasPrice: bigint | null,
          feeEth: number | null,
          rpc: RpcClient,
          signal: AbortSignal,
          initialFinality: 'tip_confirmed' | 'finalized',
          finalizedBlockHash: string | null,
        ): Promise<void>;
      }).handleConfirmedTx(
        deloopTx,
        fakeReceipt,
        26_572_505,
        '0x' + '55'.repeat(32),
        300_000n,
        2_000_000_000n,
        0.0006,
        makeFakeRpc(chain),
        new AbortController().signal,
        'tip_confirmed',
        null,
      );
      const posAfterRepay = eng.store.getPosition(deloopPosId)!;
      assert.equal(
        posAfterRepay.borrowSharesRaw,
        (10_000_000_000_000_000n - exactRepaidShares).toString(),
        'deloop 确认在链上仓位读数不新鲜时须采用 Morpho Repay 日志精确 shares 扣减',
      );
      // [B-P3-1] 大写 marketId 入参同样精确解析
      assert.deepEqual(
        parseReceiptMorphoRepayEvent(fakeReceipt.logs, VAULT_ADDR, MOCK_MARKET_ID.toUpperCase()),
        { assets: exactRepaidAssets + 10n, shares: exactRepaidShares + 1n },
      );
      // [B-P2-2] lastBlockHead 携带真实 BigInt baseFeePerGasWei 时 JSON.stringify(stateView()) 不抛异常
      (eng as unknown as {
        lastBlockHead: { number: number; hash: string; parentHash: string; timestamp: number; baseFeePerGasWei: bigint } | null;
      }).lastBlockHead = {
        number: 26_572_505,
        hash: '0x' + '55'.repeat(32),
        parentHash: '0x' + '54'.repeat(32),
        timestamp: nowMs,
        baseFeePerGasWei: 15_000_000_000n,
      };
      assert.doesNotThrow(() => JSON.stringify(eng.stateView()), 'stateView() 序列化 BigInt baseFeePerGasWei 不得抛错');

      // [B-P1-2 / R2-P1-1] readFreshLatestBlockNumber 遇到过期或缺失(0x0)时间戳区块头均须拒绝并返回 fallback，禁止回退 eth_blockNumber 或续期 lastVerifiedHttpBlock
      const zeroTsRpc: RpcClient = {
        async request() { throw new Error('unused'); },
        async batch(calls) {
          return calls.map(c => {
            if (c.method === 'eth_getBlockByNumber') {
              return { ok: true as const, result: { number: '0x' + (26_572_605).toString(16), timestamp: '0x0' } };
            }
            if (c.method === 'eth_blockNumber') {
              return { ok: true as const, result: '0x' + (26_572_605).toString(16) };
            }
            return { ok: false as const, error: new RpcError(-32601, 'unused', null) };
          });
        },
      };
      const anchorBeforeZeroTs = (eng as unknown as { lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } | null }).lastVerifiedHttpBlock;
      const zeroTsReadRes = await (eng as unknown as {
        readFreshLatestBlockNumber(rpc: RpcClient, fallback: number): Promise<number>;
      }).readFreshLatestBlockNumber(zeroTsRpc, 0);
      assert.equal(zeroTsReadRes, 0, '[R2-P1-1] eth_getBlockByNumber 返回 0x0 时间戳时必须拒绝');
      assert.deepEqual(
        (eng as unknown as { lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } | null }).lastVerifiedHttpBlock,
        anchorBeforeZeroTs,
        '[R2-P1-1] 无效时间戳读块绝不得续期 lastVerifiedHttpBlock',
      );
      const staleHeadRpc: RpcClient = {
        async request() { throw new Error('unused'); },
        async batch(calls) {
          return calls.map(c => {
            if (c.method === 'eth_getBlockByNumber') {
              return { ok: true as const, result: { number: '0x' + (26_572_600).toString(16), timestamp: '0x' + (Math.floor(nowMs / 1000) - 600).toString(16) } };
            }
            if (c.method === 'eth_blockNumber') {
              return { ok: true as const, result: '0x' + (26_572_600).toString(16) };
            }
            return { ok: false as const, error: new RpcError(-32601, 'unused', null) };
          });
        },
      };
      const staleReadRes = await (eng as unknown as {
        readFreshLatestBlockNumber(rpc: RpcClient, fallback: number): Promise<number>;
      }).readFreshLatestBlockNumber(staleHeadRpc, 0);
      assert.equal(staleReadRes, 0, '[B-P1-2] eth_getBlockByNumber 时间戳过期时禁止 fallthrough 到 eth_blockNumber');

      // 4b) [B-P1-4] 常规自动平仓遇 deadline_block_too_far 拒绝、告警并清理脏缓存；休市/急迫/人工与紧急降杠杆自动清缓存并按 HTTP 实时块重试成功
      const engInternals = eng as unknown as {
        status: string;
        mode: string;
        controlEpoch: number;
        sessionId: string | null;
        lastBlockNumber: number | null;
      };
      const prevEngStatus = engInternals.status;
      const prevEngMode = engInternals.mode;
      engInternals.status = 'running';
      engInternals.mode = 'live';
      try {
        engInternals.lastBlockNumber = 26_572_800;
        const runDeLoop = (opts: { manual: boolean; urgent: boolean; emergencyFee: boolean }) => (eng as unknown as {
          executeDeLoopInternal(p: {
            blockNumber: number;
            positionId: string | null;
            closeAll: boolean;
            routerPreference: 'auto';
            signal: AbortSignal;
            reason: string;
            throwOnError: boolean;
            manual?: boolean;
            urgent?: boolean;
            emergencyFee?: boolean;
            expectedEpoch?: number;
            expectedSessionId?: string | null;
          }): Promise<FlashLoopTxRecord | null>;
        }).executeDeLoopInternal({
          blockNumber: 26_572_500,
          positionId: deloopPosId,
          closeAll: false,
          routerPreference: 'auto',
          signal: new AbortController().signal,
          reason: opts.emergencyFee ? 'audit-emergency-deloop-heal' : opts.urgent ? 'audit-urgent-deloop-heal' : 'audit-normal-deloop-reject',
          throwOnError: true,
          manual: opts.manual,
          urgent: opts.urgent,
          emergencyFee: opts.emergencyFee,
          expectedEpoch: engInternals.controlEpoch,
          expectedSessionId: engInternals.sessionId,
        });
        await assert.rejects(
          () => runDeLoop({ manual: false, urgent: false, emergencyFee: false }),
          (err: unknown) => (err as { code?: string }).code === 'deadline_block_too_far',
          '常规自动平仓在缓存块高被污染虚高时须拒绝 deadline_block_too_far',
        );
        assert.ok(alerts.some(a => a.text.includes('【Apyx 循环贷截止块异常】')), '命中 deadline_block_too_far 须告警');
        assert.equal(engInternals.lastBlockNumber, null, '[B-P1-4] 常规平仓遇 deadline_block_too_far 后也须清理污染的内部 lastBlockNumber 缓存');
        assert.equal(eng.stateView().lastBlockNumber, 26_572_500, '[B-P1-4] 清理污染缓存后 stateView().lastBlockNumber 须回落到健康快照高度');

        // 休市前急迫降杠杆（urgent=true, emergencyFee=false）同样自动清缓存自愈并成功投递
        engInternals.lastBlockNumber = 26_572_800;
        const urgentHealedTx = await runDeLoop({ manual: false, urgent: true, emergencyFee: false });
        assert.ok(urgentHealedTx && urgentHealedTx.deadlineBlock !== null, '[B-P1-4] 休市/急迫降杠杆遇 deadline_block_too_far 须自动自愈成功投递');
        assert.ok(urgentHealedTx!.deadlineBlock! <= 26_572_510, `休市自愈截止块须回归实时块附近，实得 ${urgentHealedTx!.deadlineBlock}`);
        assert.equal(eng.stateView().lastBlockNumber, 26_572_500);
        eng.store.updateTx({ ...eng.store.getTx(urgentHealedTx!.id)!, status: 'dropped', updatedAt: nowMs });

        // 紧急降杠杆（emergencyFee=true）同样自愈成功
        engInternals.lastBlockNumber = 26_572_800;
        const healedTx = await runDeLoop({ manual: true, urgent: true, emergencyFee: true });
        assert.ok(healedTx && healedTx.deadlineBlock !== null, '紧急降杠杆遇 deadline_block_too_far 必须自动清空污染高水位并按实时 HTTP 块重算成功投递');
        assert.ok(healedTx!.deadlineBlock! <= 26_572_510, `自愈后的截止块须回归实时块附近，实得 ${healedTx!.deadlineBlock}`);
        assert.equal(eng.stateView().lastBlockNumber, 26_572_500, '紧急自愈路径须清除被污染的 26572800 并回归真实 HTTP 块高');
      } finally {
        engInternals.status = prevEngStatus;
        engInternals.mode = prevEngMode;
      }
    } finally {
      FakeWebSocket.chainIdReply = '0x1';
      await eng.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5) FlashLoopStrcHedger 兄弟项：reconcileUnknownHedge 落库失败立即停机并告警「【Apyx 循环贷数据库写失败】」，escalateAttention 写库失败不抛未捕获异常
  {
    const dir = tempDir('apyx-fl-hedger-dbfail-');
    const store = ApyxFlashLoopStore.openInDir(dir);
    let nowMs = 1_808_000_000_000;
    try {
      store.insertPosition({
        id: 'pos-fl-dbfail',
        mode: 'live',
        status: 'hedging',
        vaultAddress: VAULT_ADDR,
        equityUsdc: 10_000,
        debtUsdc: 10_000,
        collateralApy: 20_000,
        equityUsdcRaw: '10000000000',
        debtUsdcRaw: '10000000000',
        collateralApyRaw: (20_000n * 10n ** 18n).toString(),
        borrowSharesRaw: '10000000000000000',
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 0.95,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.08,
        entryVaultRate18: '1080000000000000000',
        routerUsed: 'paraswap',
        openTxHash: '0x' + '22'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 1,
        targetHedgeQty: '10',
        hedgeQty: '0',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: null,
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        createdAt: nowMs,
        updatedAt: nowMs,
        closedAt: null,
      });
      store.insertHedge({
        clientOrderId: 'fl-unk-dbfail-1',
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        positionId: 'pos-fl-dbfail',
        mode: 'live',
        role: 'hedge',
        attempt: 1,
        symbol: 'STRCUSDT',
        side: 'sell',
        positionSide: 'short',
        reduceOnly: false,
        orderType: 'LIMIT_IOC',
        limitPrice: '99.5',
        qty: '10',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'unknown',
        remoteId: 'rem-fl-1',
        sentAt: nowMs - 20_000,
        ackAt: null,
        error: 'timeout',
      });
      const binState: FakeBinanceState = { bid: '100', ask: '100.1', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
      let queryCalls = 0;
      const baseConn = makeFakeBinance(binState);
      const customConn: VenueConnector = {
        ...baseConn,
        async query(_binding, req) {
          queryCalls++;
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'rem-fl-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'filled',
            terminal: true,
            filledQuantity: '10',
            averagePrice: '100',
            updatedAt: nowMs,
          };
        },
      };
      store.saveHedgeAndAccruePosition = () => { throw new Error('SQLITE_FULL: flash loop db write failed'); };
      store.tx = () => { throw new Error('SQLITE_FULL: flash loop tx failed'); };
      const halts: string[] = [];
      const alerts: Array<{ category: string; text: string }> = [];
      const hedger = new FlashLoopStrcHedger({
        store,
        binance: customConn,
        binanceBinding: BINANCE_BINDING,
        now: () => nowMs,
        sleep: async ms => { nowMs += ms; },
        onHaltNeeded: reason => halts.push(reason),
        onAlert: (category, text) => alerts.push({ category, text }),
        log: () => undefined,
      });
      const rep = await hedger.recoverUnsettledHedges(new AbortController().signal, 'pos-fl-dbfail');
      assert.equal(rep.settled, 0);
      assert.equal(queryCalls, 1, '循环贷对冲核查落库失败须立即中止轮询');
      assert.ok(halts.length >= 1, '循环贷对冲核查落库失败须触发停机');
      assert.ok(alerts.some(a => a.category === 'apyx-fault' && a.text.includes('【Apyx 循环贷数据库写失败】')));

      const haltsBeforeEsc = halts.length;
      const alertsBeforeEsc = alerts.length;
      assert.doesNotThrow(() => {
        (hedger as unknown as { escalateAttention(id: string, reason: string): void }).escalateAttention('pos-fl-dbfail', 'fl-esc-db-fail');
      });
      assert.ok(halts.length > haltsBeforeEsc);
      assert.ok(alerts.slice(alertsBeforeEsc).some(a => a.text.includes('【Apyx 循环贷数据库写失败】')));

      // 5b) R3 回归 [B-P0-1 / B-P0-2]：静置 LIMIT_GTX 挂单写库失败尽责撤单（runLeg 与 reconcileUnknownHedge）+ updatePosition(targetHedgeQty) 与 observe/缺仓恢复写库失败停机告警
      const origUpdatePos = store.updatePosition.bind(store);
      const origUpdateHedge = store.updateHedge.bind(store);
      store.tx = <T>(fn: () => T): T => fn();
      // 先结清前序测试遗留的 unknown 委托，避免 verifyBeforeSend 拦截新单发送
      const prevUnk = store.getHedge('fl-unk-dbfail-1');
      if (prevUnk) store.updateHedge({ ...prevUnk, status: 'canceled', ackAt: nowMs });
      let gtxRunLegCancelCalled = false;
      let gtxReconcileCancelCalled = false;
      const gtxFailConn: VenueConnector = {
        ...baseConn,
        capabilities: { ...baseConn.capabilities, postOnly: true, cancelable: true },
        async place(_binding, req, opts) {
          opts?.beforeSend?.();
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'fl-gtx-rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'new',
            terminal: false,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: nowMs,
          };
        },
        async query(_binding, req) {
          return {
            clientOrderId: req.clientOrderId,
            remoteId: 'fl-gtx-rec-rem-1',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'new',
            terminal: false,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: nowMs,
          };
        },
        async cancel(_binding, req, opts) {
          if (opts?.remoteId === 'fl-gtx-rem-1') gtxRunLegCancelCalled = true;
          if (opts?.remoteId === 'fl-gtx-rec-rem-1') gtxReconcileCancelCalled = true;
          return {
            clientOrderId: req.clientOrderId,
            remoteId: opts?.remoteId ?? 'fl-gtx-canceled',
            symbol: req.symbol,
            side: req.side,
            quantity: req.quantity,
            status: 'canceled',
            terminal: true,
            filledQuantity: '0',
            averagePrice: null,
            updatedAt: nowMs,
          };
        },
      };
      const hedgerGtx = new FlashLoopStrcHedger({
        store,
        binance: gtxFailConn,
        binanceBinding: BINANCE_BINDING,
        now: () => nowMs,
        sleep: async ms => { nowMs += ms; },
        onHaltNeeded: reason => halts.push(reason),
        onAlert: (category, text) => alerts.push({ category, text }),
        log: () => undefined,
      });
      // (a) runLeg 静置 LIMIT_GTX 写库失败 -> 必须尽责撤单 + 停机告警
      binState.shortQty = '10';
      store.updatePosition({ ...store.getPosition('pos-fl-dbfail')!, status: 'unwinding', hedgeQty: '10', updatedAt: nowMs });
      const gtxUnwindRes = await hedgerGtx.unwindShort('pos-fl-dbfail', '10', DEFAULT_FLASH_LOOP_CONFIG, new AbortController().signal, 100, false);
      assert.equal(gtxUnwindRes.ok, false);
      assert.equal(gtxRunLegCancelCalled, true, '[B-P0-1] FlashLoop runLeg 静置 LIMIT_GTX 落库失败必须尽责撤单防盘口裸挂');

      // (b) reconcileUnknownHedge 查到非终态 LIMIT_GTX 写库失败 -> 必须尽责撤单 + 停机告警
      for (const h of store.listUnsettledHedges().filter(x => x.positionId === 'pos-fl-dbfail')) {
        store.updateHedge({ ...h, status: 'canceled', ackAt: nowMs });
      }
      store.insertHedge({
        clientOrderId: 'fl-gtx-unk-rec-1',
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        positionId: 'pos-fl-dbfail',
        mode: 'live',
        role: 'unwind',
        attempt: 1,
        symbol: 'STRCUSDT',
        side: 'buy',
        positionSide: 'short',
        reduceOnly: true,
        orderType: 'LIMIT_GTX',
        limitPrice: '100',
        qty: '10',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'unknown',
        remoteId: null,
        sentAt: nowMs - 10_000,
        ackAt: null,
        error: 'gtx timeout',
      });
      await hedgerGtx.recoverUnsettledHedges(new AbortController().signal, 'pos-fl-dbfail');
      assert.equal(gtxReconcileCancelCalled, true, '[B-P0-1] FlashLoop reconcileUnknownHedge 非终态 LIMIT_GTX 落库失败必须尽责撤单');

      // (c) [B-P0-2] 开仓对冲前 updatePosition(targetHedgeQty) 写库失败 -> 立即停机告警并返回 ok=false，绝不裸抛
      binState.shortQty = '0';
      store.updatePosition({ ...store.getPosition('pos-fl-dbfail')!, status: 'hedging', targetHedgeQty: '0', hedgeQty: '0', updatedAt: nowMs });
      store.updatePosition = () => { throw new Error('SQLITE_FULL: targetHedgeQty write failed'); };
      const haltsBeforeUpd = halts.length;
      const alertsBeforeUpd = alerts.length;
      const updFailRes = await hedgerGtx.hedgePosition('pos-fl-dbfail', DEFAULT_FLASH_LOOP_CONFIG, new AbortController().signal, 100);
      store.updatePosition = origUpdatePos;
      assert.equal(updFailRes.ok, false, '[B-P0-2] updatePosition 写库失败须返回 ok=false 不得裸抛导致裸仓');
      assert.ok(halts.length > haltsBeforeUpd, '[B-P0-2] updatePosition 写库失败须触发 security 停机');
      assert.ok(alerts.slice(alertsBeforeUpd).some(a => a.text.includes('【Apyx 循环贷数据库写失败】')));

      // (d) [B-P0-2] recoverUnsettledHedges 中 observe/缺仓 updateHedge 写库失败不中断后续恢复，且触发停机告警
      store.insertHedge({
        clientOrderId: 'fl-obs-dbfail-1',
        binanceAccountKey: null,
        positionId: 'pos-obs-missing',
        mode: 'observe',
        role: 'hedge',
        attempt: 1,
        symbol: 'STRCUSDT',
        side: 'sell',
        positionSide: 'short',
        reduceOnly: false,
        orderType: 'LIMIT_IOC',
        limitPrice: '100',
        qty: '1',
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'unknown',
        remoteId: null,
        sentAt: nowMs - 5_000,
        ackAt: null,
        error: null,
      });
      store.updateHedge = () => { throw new Error('SQLITE_FULL: observe updateHedge failed'); };
      const haltsBeforeRecUpd = halts.length;
      const obsRecRes = await hedgerGtx.recoverUnsettledHedges(new AbortController().signal, 'pos-obs-missing');
      store.updateHedge = origUpdateHedge;
      assert.ok(obsRecRes.attentionIds.includes('pos-obs-missing'));
      assert.ok(halts.length > haltsBeforeRecUpd, '[B-P0-2] observe updateHedge 写库失败须停机告警');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 6) R3 回归 [B-P0-3]：引擎集成态下单源冷启动毒化 -> 多节点共识自愈同步下调 vaultSeenHeight / lastVerifiedHttpBlock / lastBlockNumber，后续读取与 createExecutionRpc 均零报错
  {
    const dir = tempDir('apyx-fl-engine-heal-');
    let nowMs = 1_809_000_000_000;
    const chainA = defaultMockChain({
      blockNumber: 26_580_000,
      blockTimestampSec: Math.floor(nowMs / 1000) - 2,
    });
    const chainB = defaultMockChain({
      blockNumber: 26_572_500,
      blockTimestampSec: Math.floor(nowMs / 1000) - 2,
    });
    const chainC = defaultMockChain({
      blockNumber: 26_572_501,
      blockTimestampSec: Math.floor(nowMs / 1000) - 2,
    });
    let rogueAFails = false;
    let peersDownOnColdStart = true;
    const rpcByUrl = (url: string): RpcClient => {
      if (url.includes('rogue-a')) {
        const base = makeFakeRpc(chainA);
        return {
          async request(m, p) {
            if (rogueAFails) throw new Error('rogue-a down');
            return base.request(m, p);
          },
          async batch(c) {
            if (rogueAFails) throw new Error('rogue-a down');
            return base.batch(c);
          },
        };
      }
      const peerBase = makeFakeRpc(url.includes('good-b') ? chainB : chainC);
      return {
        async request(m, p) {
          if (peersDownOnColdStart) throw new Error('peer booting');
          return peerBase.request(m, p);
        },
        async batch(c) {
          if (peersDownOnColdStart) throw new Error('peer booting');
          return peerBase.batch(c);
        },
      };
    };
    const snapHeal = makeSnapshot({
      now: nowMs,
      blockNumber: 26_572_500,
      cappedCr: 0.99,
      apxBuy: 0.98,
      apxSell: 0.975,
      morphoLiquidityUsdc: 200_000,
      morphoUtilization: 0.3,
      morphoBorrowApy: 0.1,
    });
    const engHeal = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snapHeal,
      createRpcClient: url => rpcByUrl(url),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await engHeal.setupWallet({
        ...BASE_WALLET,
        rpcUrl: 'https://rogue-a.rpc.test',
        rpcUrls: ['https://rogue-a.rpc.test', 'https://good-b.rpc.test', 'https://good-c.rpc.test'],
      });
      // 冷启动首拍命中 rogueA（26_580_000）写入 vaultSeenHeight / lastVerifiedHttpBlock / lastBlockNumber
      const firstOk = await (engHeal as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean>;
      }).refreshWalletOnchainState(new AbortController().signal, true);
      assert.equal(firstOk, true);
      assert.equal(engHeal.stateView().wallet.onchain?.blockNumber, 26_580_000);

      // rogueA 故障，切到健康节点 goodB(26_572_500) + goodC(26_572_501) -> 2 节点共识自愈并同步下调引擎全部水位，当拍即恢复健康无错误
      peersDownOnColdStart = false;
      rogueAFails = true;
      nowMs += 5_000;
      chainB.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      chainC.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      const healedOk = await (engHeal as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean>;
      }).refreshWalletOnchainState(new AbortController().signal, true);
      assert.equal(healedOk, true, '[B-P0-3] 引擎集成态下 2 节点共识自愈必须当拍生效，不得被 vaultSeenHeight 反杀');
      assert.equal(engHeal.stateView().wallet.lastError, null);
      assert.equal(engHeal.stateView().wallet.onchain?.error, null);
      assert.equal(engHeal.stateView().wallet.onchain?.blockNumber, 26_572_501);
      assert.equal(engHeal.stateView().lastBlockNumber, 26_572_501);

      // 下一拍再次调用 createExecutionRpc + refreshWalletOnchainState，绝不被旧 lastVerifiedHttpBlock 复毒锁死
      nowMs += 12_000;
      chainB.blockNumber = 26_572_502;
      chainB.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      chainC.blockNumber = 26_572_502;
      chainC.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      const nextOk = await (engHeal as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean>;
      }).refreshWalletOnchainState(new AbortController().signal, true);
      assert.equal(nextOk, true, '[B-P0-3] 自愈后下一拍不得被 createExecutionRpc 复毒永久锁死');
      assert.equal(engHeal.stateView().wallet.onchain?.blockNumber, 26_572_502);
      assert.equal(engHeal.stateView().wallet.lastError, null);
    } finally {
      await engHeal.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 7) R3 二轮回归 [R2-P1-1 / R2-P1-2 / B-P1-3]：
  //    (a) 运行态 watcher 遇毒化高水位后经 syncHealedWatermark 联动下调，同连接后续真实 WS 块立即被接纳；
  //    (b) HTTP 兜底轮询遇 timestamp=0x0 或回退滞后 eth_blockNumber 绝不续期 lastVerifiedHttpBlock，不误杀健康 WS；
  //    (c) updateWalletRpc 先停旧 WS 并清 pendingBlockNumber/onchainStatus；saveConfig 换 rpcUrls 重置水位并重启 watcher。
  {
    const dir = tempDir('apyx-fl-r2-watcher-');
    let nowMs = 1_810_000_000_000;
    const baseBlk = 26_600_000;
    const chainA = defaultMockChain({ blockNumber: baseBlk + 8_000, blockTimestampSec: Math.floor(nowMs / 1000) - 2 });
    const chainB = defaultMockChain({ blockNumber: baseBlk, blockTimestampSec: Math.floor(nowMs / 1000) - 2 });
    const chainC = defaultMockChain({ blockNumber: baseBlk + 1, blockTimestampSec: Math.floor(nowMs / 1000) - 2 });
    let rogueAFails = false;
    let peersDownOnColdStart = true;
    let forceHttpMode: 'normal' | 'zero_ts' | 'blocknum_only' = 'normal';
    let laggingBlockNumOnly = baseBlk + 5;
    const wrapNode = (base: RpcClient): RpcClient => ({
      async request(m, p) {
        if (peersDownOnColdStart) throw new Error('peer booting');
        return base.request(m, p);
      },
      async batch(calls) {
        if (peersDownOnColdStart) throw new Error('peer booting');
        if (forceHttpMode !== 'normal') {
          if (calls.length === 1 && calls[0]!.method === 'eth_getBlockByNumber') {
            if (forceHttpMode === 'zero_ts') {
              return [{ ok: true as const, result: { number: '0x' + (baseBlk + 5).toString(16), timestamp: '0x0' } }];
            }
            return [{ ok: false as const, error: new RpcError(-32601, 'method not found', null) }];
          }
          if (calls.length === 1 && calls[0]!.method === 'eth_blockNumber' && forceHttpMode === 'blocknum_only') {
            return [{ ok: true as const, result: '0x' + laggingBlockNumOnly.toString(16) }];
          }
          // HTTP 降级期其他批量读链（如 evaluateBlock 触发的 refreshWalletOnchainState）亦失败，隔离验证兜底轮询本身绝不续期 lastVerifiedHttpBlock
          return calls.map(() => ({ ok: false as const, error: new RpcError(-32000, 'http degraded', null) }));
        }
        return base.batch(calls);
      },
    });
    const rpcByUrl = (url: string): RpcClient => {
      if (url.includes('rogue-a')) {
        const base = makeFakeRpc(chainA);
        return {
          async request(m, p) {
            if (rogueAFails) throw new Error('rogue-a down');
            return base.request(m, p);
          },
          async batch(c) {
            if (rogueAFails) throw new Error('rogue-a down');
            return base.batch(c);
          },
        };
      }
      return wrapNode(makeFakeRpc(url.includes('good-b') ? chainB : chainC));
    };
    const engRun = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({
        now: nowMs,
        blockNumber: baseBlk,
        cappedCr: 0.99,
        apxBuy: 0.985,
        apxSell: 0.98,
        morphoLiquidityUsdc: 200_000,
        morphoUtilization: 0.3,
        morphoBorrowApy: 0.1,
      }),
      binance: makeFakeBinance({ bid: '100', ask: '100.1', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: url => rpcByUrl(url),
      WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      FakeWebSocket.instances = [];
      FakeWebSocket.chainIdReply = '0x1';
      await engRun.setupWallet({
        ...BASE_WALLET,
        rpcUrl: 'https://rogue-a.rpc.test',
        rpcUrls: ['https://rogue-a.rpc.test', 'https://good-b.rpc.test', 'https://good-c.rpc.test'],
        wsRpcUrl: 'ws://127.0.0.1:8546',
      });
      // 启动运行态（observe 模式即可拉起真实 BlockHeadWatcher）
      await engRun.start({ requestId: 'r2-run-1', mode: 'observe', expectedRevision: 1 }, 'sess-r2');
      const liveWs = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      assert.ok(liveWs, 'running 态应拉起 WS watcher');
      await new Promise(r => setTimeout(r, 15));

      // (a) [R2-P1-2] 离群节点在冷启动写入 baseBlk+8000，且 WS 推送也被抬升至 baseBlk+8000
      liveWs.pushBlock(baseBlk + 8_000, { hash: '0x' + 'aa'.repeat(32), timestamp: Math.floor(nowMs / 1000) - 1 });
      await new Promise(r => setTimeout(r, 15));
      assert.equal(engRun.stateView().watcher.lastBlockNumber, baseBlk + 8_000);

      // rogueA 下线 -> 多节点共识自愈至 baseBlk+1，必须联动重置运行中 watcher 的单调高水位
      peersDownOnColdStart = false;
      rogueAFails = true;
      nowMs += 5_000;
      chainB.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      chainC.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      const healed = await (engRun as unknown as {
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean>;
      }).refreshWalletOnchainState(new AbortController().signal, true);
      assert.equal(healed, true);
      assert.equal(engRun.stateView().watcher.lastBlockNumber, baseBlk + 1, '[R2-P1-2] syncHealedWatermark 须联动下调运行中 watcher 内部 lastBlockNumber');

      // 同一个运行中 WS 连接随后推送真实主网新块 baseBlk+2，绝不得被 watcher 单调护栏静默丢弃
      liveWs.pushBlock(baseBlk + 2, { hash: '0x' + 'bb'.repeat(32), timestamp: Math.floor(nowMs / 1000) - 1 });
      await new Promise(r => setTimeout(r, 15));
      assert.equal(engRun.stateView().watcher.lastBlockNumber, baseBlk + 2, '[R2-P1-2] 自愈后运行中 watcher 须立刻接纳真实新块 baseBlk+2');
      assert.equal(engRun.stateView().lastBlockNumber, baseBlk + 2);

      // (b) [R2-P1-1] 推进 10 分钟后主网已到 baseBlk+50，HTTP 兜底轮询若遇 timestamp=0x0 或回退滞后 eth_blockNumber(baseBlk+5)，绝不续期 lastVerifiedHttpBlock，且健康 WS 重连推送 baseBlk+50 须放行
      const anchorSnapshot = { ...(engRun as unknown as { lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } }).lastVerifiedHttpBlock };
      nowMs += 10 * 60_000;
      chainB.blockNumber = baseBlk + 50;
      chainB.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      chainC.blockNumber = baseBlk + 50;
      chainC.blockTimestampSec = Math.floor(nowMs / 1000) - 2;
      // 模拟 WS 临时断线触发 HTTP 兜底，但节点返回 timestamp=0x0 与 blocknum-only 滞后高度
      forceHttpMode = 'zero_ts';
      liveWs.close();
      await new Promise(r => setTimeout(r, 25));
      assert.deepEqual(
        (engRun as unknown as { lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } }).lastVerifiedHttpBlock,
        anchorSnapshot,
        '[R2-P1-1] HTTP 兜底遇到 timestamp=0x0 绝不得续期 lastVerifiedHttpBlock',
      );
      forceHttpMode = 'blocknum_only';
      laggingBlockNumOnly = baseBlk + 5;
      // 重建 watcher 并断线触发一次 HTTP fallback poll 验证 eth_blockNumber 分支同样不续期 lastVerifiedHttpBlock
      (engRun as unknown as { startBlockWatcher(): void }).startBlockWatcher();
      const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      ws2.close();
      await new Promise(r => setTimeout(r, 25));
      assert.deepEqual(
        (engRun as unknown as { lastVerifiedHttpBlock: { blockNumber: number; observedAtMs: number } }).lastVerifiedHttpBlock,
        anchorSnapshot,
        '[R2-P1-1] HTTP 兜底回退到无时间戳 eth_blockNumber 绝不得续期 lastVerifiedHttpBlock',
      );
      // 随后健康 WS 建连并推送真实高度 baseBlk+50（相对 10 分钟前 anchorSnapshot，时间推移预算 50 块 + 16 块 >= 50），绝不被误杀
      forceHttpMode = 'normal';
      (engRun as unknown as { startBlockWatcher(): void }).startBlockWatcher();
      const wsHealthy = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      await new Promise(r => setTimeout(r, 15));
      wsHealthy.pushBlock(baseBlk + 50, { hash: '0x' + 'cc'.repeat(32), timestamp: Math.floor(nowMs / 1000) - 1 });
      await new Promise(r => setTimeout(r, 15));
      assert.equal(wsHealthy.closed, false, '[R2-P1-1] 健康 WS 推送真实主网高度 baseBlk+50 不得被未校验锚点误杀');
      assert.equal(engRun.stateView().lastBlockNumber, baseBlk + 50);

      // (c) [B-P1-3] updateWalletRpc 先停旧 WS 再清 pendingBlockNumber/onchainStatus；saveConfig 换 rpcUrls 重置块高并重启 watcher
      (engRun as unknown as { pendingBlockNumber: number | null }).pendingBlockNumber = baseBlk + 999;
      await engRun.updateWalletRpc({
        rpcUrl: 'https://good-b.rpc.test',
        rpcUrls: ['https://good-b.rpc.test', 'https://good-c.rpc.test'],
        wsRpcUrl: 'ws://127.0.0.1:8548',
      });
      assert.equal(wsHealthy.closed, true, '[B-P1-3] updateWalletRpc 必须先停旧 WS watcher');
      assert.equal((engRun as unknown as { pendingBlockNumber: number | null }).pendingBlockNumber, null, '[B-P1-3] resetBlockHeightState 必须清理 pendingBlockNumber');
      const wsAfterRpcUpd = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      assert.equal(wsAfterRpcUpd.url, 'ws://127.0.0.1:8548');
      await new Promise(r => setTimeout(r, 15));
      // saveConfig 变更 rpcUrls -> 停旧 watcher、重置块高并重启新 watcher
      const wsCountBeforeCfg = FakeWebSocket.instances.length;
      const curRev = engRun.stateView().revision;
      await engRun.saveConfig({
        requestId: 'r2-cfg-rpc-change',
        expectedRevision: curRev,
        config: { ...engRun.stateView().config, rpcUrls: ['https://good-c.rpc.test', 'https://good-b.rpc.test'] },
      }, 'sess-r2');
      assert.equal(wsAfterRpcUpd.closed, true, '[B-P1-3] saveConfig 变更 rpcUrls 必须停掉旧 watcher');
      assert.ok(FakeWebSocket.instances.length > wsCountBeforeCfg, '[B-P1-3] running 态下 saveConfig 变更 rpcUrls 必须重启新 watcher');
      assert.equal((engRun as unknown as { lastBlockNumber: number | null }).lastBlockNumber, null, '[B-P1-3] saveConfig 变更 rpcUrls 必须重置块高缓存');
    } finally {
      FakeWebSocket.chainIdReply = '0x1';
      await engRun.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** 真实 SQLite 仓账和重启入口，链、账户与 Builder 都由本地替身驱动。 */
async function createLoopRecoveryFixture(t: TestContext) {
  const dir = tempDir('apyx-fl-recovery-');
  const usd = 10n ** 6n, apy = 10n ** 18n;
  const start = 26_572_950;
  let now = 1_800_000_000_000;
  const debt = 9_904_950_000n; // 10,000 × 1.4355 × 69%
  const collateral = 10_000n * apy;
  const chain = defaultMockChain({
    blockNumber: start, blockTimestampSec: now / 1000, finalizedBlockNumber: start - 10,
    crUpdatedAtSec: BigInt(now / 1000 - 4 * 3600), operatorNonce: 5,
    collateralApy: collateral, debtUsdc: debt, borrowShares: debt * usd, ltvBps: 6900n,
    healthFactor1e4: 12_463n, usdcBalance: 5_000n * usd,
  });
  chain.morphoMarket!.totalBorrowShares = chain.morphoMarket!.totalBorrowAssets * usd;
  const binance: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: '10.00',
    longQty: '0', openOrders: [], placed: [] };
  const calls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const alerts: string[] = [];
  const create = () => new ApyxFlashLoopEngine({
    dataDir: dir, binance: makeFakeBinance(binance), binanceBinding: BINANCE_BINDING,
    getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: chain.blockNumber, cappedCr: 0.99,
      cappedCrOffHours: true, cappedCrState: 'off_hours', cappedCrSampleFresh: true,
      cappedCrUpdatedAt: Number(chain.crUpdatedAtSec) * 1000, strcOracleUsd: 100, strcMark: 100,
      vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.95, apxSell: 0.94 }),
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n,
      paraswapCloseOut: 12_000n * usd, pendleCloseOut: 12_500n * usd, builderCalls: calls }),
    now: () => now, sleep: async () => {}, log() {}, onAlert: (_, text) => alerts.push(text),
  });
  let engine = create();
  t.after(async () => { await engine.drain(); rmSync(dir, { recursive: true, force: true }); });
  const id = 'recovery-pos';
  await engine.setupWallet(BASE_WALLET);
  engine.store.insertPosition({
    id, mode: 'live', status: 'hedged', vaultAddress: VAULT_ADDR, binanceAccountKey: BINANCE_ACCOUNT_KEY,
    marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID, equityUsdc: 4450.05, debtUsdc: 9904.95, collateralApy: 10_000,
    equityUsdcRaw: '4450050000', debtUsdcRaw: String(debt), collateralApyRaw: String(collateral),
    borrowSharesRaw: String(chain.borrowShares), closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0',
    entryPriceUsdc: 1.4355, entryAnchorCr: 0.99, entryVaultRate: 1.45, entryVaultRate18: String(chain.vaultRate),
    routerUsed: 'pendle', openTxHash: '0x' + '8b'.repeat(32), closeTxHash: null, hedgeSymbol: 'STRCUSDT', hedgeRatio: 0.8,
    targetHedgeQty: '10.00', hedgeQty: '10.00', unwoundHedgeQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null,
    hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null, createdAt: now - 60_000, updatedAt: now, closedAt: null,
  });
  const harness = () => engine as unknown as {
    stopBlockWatcher(): void;
    evaluateBlock(height: number, signal: AbortSignal): Promise<void>;
  };
  const restart = async () => {
    await engine.drain();
    engine = create();
    return engine;
  };
  const startLive = async () => {
    const view = await engine.start({ requestId: 'start-recovery', mode: 'live', expectedRevision: engine.stateView().revision,
      confirmWallet: VAULT_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId }, 'operator');
    harness().stopBlockWatcher();
    return view;
  };
  const advance = (blocks = 1) => {
    now += blocks * 12_000;
    chain.blockNumber += blocks;
    chain.blockTimestampSec = now / 1000;
    chain.morphoMarket!.lastUpdate = BigInt(now / 1000);
  };
  const receipt = (tx: FlashLoopTxRecord, height: number, logs: unknown[]) => {
    const hash = '0x' + height.toString(16).padStart(64, '0');
    chain.blockHashes.set(height, hash);
    chain.receipts.set(tx.txHash, { transactionHash: tx.txHash, from: OP_ADDR, to: VAULT_ADDR, nonce: '0x' + tx.nonce.toString(16),
      blockNumber: '0x' + height.toString(16), blockHash: hash, status: '0x1', logs });
  };
  const tick = async () => { await engine.maintenanceTick(); harness().stopBlockWatcher(); };
  const evaluate = () => harness().evaluateBlock(chain.blockNumber, new AbortController().signal);
  return { dir, usd, apy, id, start, debt, collateral, chain, binance, calls, alerts, restart, startLive,
    advance, receipt, tick, evaluate, get engine() { return engine; }, now: () => now };
}

type LoopRecoveryFixture = Awaited<ReturnType<typeof createLoopRecoveryFixture>>;

function insertPendingSale(f: LoopRecoveryFixture, original: boolean, nonce = 5, units = original ? 1000 : 2000) {
  const id = original ? 'original' : 'replacement';
  const createdAt = f.now() - (original ? 60_000 : 0);
  f.engine.store.updatePosition({ ...f.engine.store.getPosition(f.id)!, status: 'unwinding' });
  f.engine.store.insertTx({
    id, nonce, txHash: '0x' + (original ? 'b1' : 'b2').repeat(32), mode: 'live', status: 'inflight',
    targetBlock: f.chain.blockNumber + (original ? -4 : 1), deadlineBlock: f.chain.blockNumber + (original ? -3 : 5),
    blockNumber: null, blockHash: null, submitMode: 'bundle', routerMode: 'pendle', builderSummaryJson: null,
    gasUsed: null, effectiveGasPriceWei: null, feeEth: null, equityUsdc: 0, debtDeltaUsdc: 0, apyDelta: -units,
    walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, error: null, createdAt, updatedAt: createdAt,
    kind: 'deloop', positionId: f.id, contextJson: JSON.stringify({ closeAll: false, targetPositionIds: [f.id],
      marketId: MOCK_MARKET_ID, routerAddress: FLASH_LOOP_CONTRACTS.pendleV4, withdrawApyRaw: String(BigInt(units) * f.apy) }),
  });
  return f.engine.store.getTx(id)!;
}

test('同 nonce 减险接手经维护、回执和两次重启只记胜出的一笔', async t => {
  const cases = ['original', 'stepRemainder', 'replacement', 'dropped', 'manualHold', 'pendingReceipt', 'advanced'] as const;
  for (const scenario of cases) await t.test(scenario, async t => {
    const f = await createLoopRecoveryFixture(t);
    const { chain, id, debt, collateral, usd, apy, calls, binance } = f;
    f.engine.store.saveConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, builderEndpoints: ['https://relay.flashbots.net'] }, 1, f.now());
    await f.restart();
    const started = await f.startLive();
    await f.engine.pause({ requestId: 'pause-recovery', expectedSessionId: started.sessionId! }, 'operator');
    f.advance(30);
    chain.usdcBalance = 0n;
    chain.ltvBps = 8200n;
    chain.healthFactor1e4 = 10_400n;
    const oldUnits = scenario === 'stepRemainder' ? 1001 : 1000;
    const old = insertPendingSale(f, true, chain.operatorNonce, oldUnits);
    if (scenario === 'pendingReceipt') f.receipt(old, old.targetBlock!, []);
    if (scenario === 'advanced') chain.operatorNonce++;
    await f.tick();
    const pending = f.engine.store.listPendingExecTxs('live');
    assert.equal(f.engine.store.getTx(old.id)?.status, 'inflight');
    if (scenario === 'pendingReceipt' || scenario === 'advanced') {
      if (scenario === 'pendingReceipt') assert.ok(JSON.parse(f.engine.store.getTx(old.id)!.contextJson!).pendingReceipt);
      assert.ok(f.alerts.some(text => text.includes('在途交易阻塞自动减险')), f.alerts.join('\n'));
      assert.equal(calls.length, 0);
      assert.deepEqual(pending.map(tx => tx.id), [old.id]);
      return;
    }
    const next = pending.find(tx => tx.id !== old.id);
    assert.ok(next, f.alerts.join('\n'));
    assert.equal(next.kind, 'deloop');
    assert.equal(next.nonce, old.nonce);
    assert.ok(calls.length > 0);
    const sent = calls.length;
    chain.ltvBps = 6200n;
    chain.healthFactor1e4 = 13_870n;
    await f.restart();
    f.advance();
    if (scenario === 'dropped') {
      await f.tick();
      assert.equal(f.engine.store.getTx(old.id)?.status, 'dropped');
      assert.equal(f.engine.store.getTx(next.id)?.status, 'inflight');
      assert.equal(f.engine.store.getPosition(id)?.status, 'unwinding');
      assert.equal(binance.placed.length, 0);
      f.advance();
    }
    const [winner, loser] = scenario === 'replacement' || scenario === 'dropped' ? [next, old] : [old, next];
    const height = winner === old ? old.targetBlock! : chain.blockNumber;
    chain.operatorNonce++;
    chain.nonceAtBlock = h => h >= height ? winner.nonce + 1 : winner.nonce;
    chain.finalizedBlockNumber = height - 1;
    const withdrawn = winner === old ? BigInt(oldUnits) * apy : collateral;
    const assets = winner === old ? 1150n * usd : debt;
    chain.debtUsdc -= assets;
    chain.borrowShares -= assets * usd;
    chain.collateralApy -= withdrawn;
    const router = JSON.parse(winner.contextJson!).routerAddress;
    f.receipt(winner, height, deloopLogs(withdrawn, assets, assets * usd, (winner === old ? 1250n : 12500n) * usd, router));
    await f.tick();
    assert.equal(f.engine.store.getTx(winner.id)?.finalityState, 'tip_confirmed');
    if (winner === old) assert.equal(f.engine.store.getPosition(id)?.status, 'unwinding');
    if (scenario === 'stepRemainder') {
      // 应平 1.001，步长 0.01，剩余 0.001 未达下单门槛。终局当拍应恢复 hedged。
      assert.equal(Number(f.engine.store.getPosition(id)?.unwoundHedgeQty), 1);
      assert.equal(binance.placed.length, 1);
    }
    const holdKey = `manual_sale_unwind:${id}:${withdrawn}/${collateral}`;
    if (scenario === 'manualHold') f.engine.store.setMeta(holdKey, JSON.stringify({ reason: '核对历史对冲' }));
    await f.tick();
    chain.finalizedBlockNumber = chain.blockNumber;
    await f.tick();
    const verify = () => {
      const pos = f.engine.store.getPosition(id)!;
      assert.equal(pos.status, scenario === 'manualHold' ? 'unwinding' : winner === old ? 'hedged' : 'closed');
      if (scenario === 'manualHold') assert.ok(f.engine.store.getMeta(holdKey));
      assert.equal(BigInt(pos.debtUsdcRaw) - BigInt(pos.repaidDebtUsdcRaw), chain.debtUsdc);
      assert.equal(BigInt(pos.borrowSharesRaw), chain.borrowShares);
      assert.equal(BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw), chain.collateralApy);
      assert.equal(Number(pos.unwoundHedgeQty), winner === old ? 1 : 10);
      assert.equal(binance.placed.length, 1);
      assert.equal(calls.length, sent);
      const other = f.engine.store.getTx(loser.id)!;
      assert.equal(other.status, scenario === 'dropped' ? 'dropped' : 'replaced');
      if (scenario !== 'dropped') assert.equal(other.replacementTxHash, winner.txHash);
      assert.equal(f.engine.store.getTx(winner.id)?.status, 'confirmed');
      assert.equal(f.engine.store.getTx(winner.id)?.finalityState, 'finalized');
      assert.equal(f.engine.store.listPendingExecTxs('live').length, 0);
    };
    verify();
    // 此后旧节点补回败方回执和重复胜方回执，不得改写已核实的终局。
    f.receipt(loser, loser.targetBlock!, deloopLogs(1000n * apy, 1150n * usd, 1150n * usd * usd, 1250n * usd));
    f.advance(4);
    await f.tick();
    verify();
    await f.restart();
    await f.tick();
    await f.tick();
    verify();
  });
});

test('外部强平检测按同 nonce 最大撤押量扣除在途，跨 nonce 才相加', async t => {
  for (const nonce of [5, 6]) await t.test(String(nonce), async t => {
    const f = await createLoopRecoveryFixture(t);
    insertPendingSale(f, true);
    insertPendingSale(f, false, nonce);
    // 丢失 2500，单笔最多解释 2000，两笔共可解释 3000。
    f.chain.collateralApy = 7500n * f.apy;
    await f.tick();
    const pos = f.engine.store.getPosition(f.id)!;
    assert.equal(f.engine.store.listPendingExecTxs('live').length, 2);
    assert.equal(pos.status, nonce === 5 ? 'attention' : 'unwinding');
    assert.equal(pos.closedCollateralApyRaw, String((nonce === 5 ? 500n : 0n) * f.apy));
    assert.equal(pos.attentionReason?.includes('外部强平') ?? false, nonce === 5);
    assert.equal(f.binance.placed.length, nonce === 5 ? 1 : 0);
  });
});

test('升级旧阶梯和活动仓位，休市按新持仓线只降一次负债，回执和重启保持仓账', async t => {
  const ladder = [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']];
  for (const [scenario, base, enabled, rungs, hold] of [
    ['旧基础线高于各档', 72, true, ladder, 68],
    ['旧基础线低于各档', 58, true, ladder, 68],
    ['关闭阶梯保留旧基础线', 72, false, ladder, 72],
    ['空阶梯保留旧基础线', 72, true, [], 72],
  ] as const) await t.test(scenario, async t => {
    const f = await createLoopRecoveryFixture(t);
    const { chain, id, debt, collateral, usd, calls, binance } = f;
    const legacy = { ...DEFAULT_FLASH_LOOP_CONFIG, targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: base,
      emergencyDeLoopLtvPct: 78, discountLadderEnabled: enabled, discountLadder: [...rungs],
      builderEndpoints: ['https://relay.flashbots.net'] };
    f.engine.store.saveConfig(legacy, 1, f.now());
    await f.restart();
    const view = await f.startLive();
    assert.equal(view.anchor.offHours, true);
    assert.equal(view.anchor.projectedLtvPct, 69);
    assert.equal(view.anchor.offHoursHoldMaxSafeLtvPct, hold);
    await f.tick();
    assert.equal(f.alerts.some(text => text.includes('健康因子预警')), hold === 68);
    await f.evaluate();
    const expected = hold === 68 ? 574_200_000n : 0n; // 14,355 × (69% - 65%)，使用闲置 USDC。
    const pending = f.engine.store.listPendingExecTxs('live');
    assert.equal(pending.length, expected ? 1 : 0);
    const sent = calls.length;
    assert.equal(sent > 0, expected > 0n);
    await f.tick();
    await f.evaluate();
    assert.equal(calls.length, sent);
    if (expected) {
      const repay = pending[0]!;
      assert.equal(repay.kind, 'operator_repay');
      assert.equal(JSON.parse(repay.contextJson!).repayAssetsRaw, String(expected));
      f.advance();
      chain.operatorNonce++;
      chain.debtUsdc -= expected;
      chain.borrowShares -= expected * usd;
      chain.usdcBalance -= expected;
      chain.ltvBps = 6500n;
      f.receipt(repay, chain.blockNumber, operatorRepayLogs(expected, expected * usd));
      await f.tick();
      assert.equal(f.engine.store.getTx(repay.id)?.finalityState, 'tip_confirmed');
      chain.finalizedBlockNumber = chain.blockNumber;
    }
    await f.restart();
    await f.tick();
    await f.tick();
    const after = f.engine.store.getPosition(id)!;
    assert.equal(after.status, 'hedged');
    assert.equal(after.repaidDebtUsdcRaw, String(expected));
    assert.equal(BigInt(after.debtUsdcRaw) - BigInt(after.repaidDebtUsdcRaw), debt - expected);
    assert.equal(BigInt(after.borrowSharesRaw), chain.borrowShares);
    assert.equal(BigInt(after.collateralApyRaw) - BigInt(after.closedCollateralApyRaw), collateral);
    assert.equal(f.engine.store.listPendingExecTxs().length, 0);
    if (expected) assert.equal(f.engine.store.getTx(pending[0]!.id)?.finalityState, 'finalized');
    assert.equal(calls.length, sent);
    assert.equal(binance.placed.length, 0);
    const db = new DatabaseSync(join(f.dir, FLASH_LOOP_DB_FILE), { readOnly: true });
    try {
      const stored = db.prepare('SELECT config_json FROM fl_config WHERE id = 1').get()!;
      assert.deepEqual(JSON.parse(String(stored.config_json)), legacy, '仅升级加载不得重写旧版回滚所需配置');
    } finally { db.close(); }
  });
});

test('Morpho 同库两仓分别保留残债，规范块增加售出量时保留已执行的对冲', async t => {
  for (const scenario of ['repay', 'reinclusion', 'reopened'] as const) await t.test(scenario, async () => {
    const dir = tempDir('apyx-loop-close-debt-');
    const now = 1_810_000_000_000, block = 26_572_950;
    const usd = 10n ** 6n, apy = 10n ** 18n;
    const chain = defaultMockChain({ blockNumber: block, blockTimestampSec: now / 1000, finalizedBlockNumber: block - 10,
      collateralApy: 200n * apy, debtUsdc: 50n * usd, borrowShares: 50n * usd, operatorNonce: 2 });
    const binance: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: scenario === 'reinclusion' ? '1' : '0',
      longQty: '0', openOrders: [], placed: [] };
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance(binance), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain),
      now: () => now, sleep: async () => undefined, log: () => undefined });
    let engine = create();
    const closeHash = '0x' + 'a3'.repeat(32), repayHash = '0x' + 'a4'.repeat(32);
    function receipt(txHash: string, height: number, logs: unknown[]) {
      const hash = '0x' + BigInt(height).toString(16).padStart(64, '0');
      chain.blockNumber = height;
      chain.blockHashes.set(height, hash);
      chain.receipts.set(txHash, { transactionHash: txHash, from: OP_ADDR, to: VAULT_ADDR, blockNumber: '0x' + height.toString(16), blockHash: hash, status: '0x1', logs });
    }
    try {
      await engine.setupWallet(BASE_WALLET);
      const initial = { mode: 'live' as const, status: 'hedged' as const, vaultAddress: VAULT_ADDR, equityUsdc: 60, debtUsdc: 40,
        collateralApy: 100, equityUsdcRaw: String(60n * usd), debtUsdcRaw: String(40n * usd), collateralApyRaw: String(100n * apy),
        borrowSharesRaw: String(40n * usd), closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', entryPriceUsdc: 1, entryAnchorCr: 1,
        entryVaultRate: 1, entryVaultRate18: String(apy), routerUsed: 'pendle' as const, closeTxHash: null, hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8, targetHedgeQty: '1', hedgeQty: binance.shortQty, unwoundHedgeQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null,
        hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null, binanceAccountKey: BINANCE_ACCOUNT_KEY, marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID, createdAt: now, updatedAt: now, closedAt: null };
      engine.store.insertPosition({ ...initial, id: 'first', openTxHash: '0x' + 'a1'.repeat(32) });
      engine.store.insertPosition({ ...initial, id: 'second', openTxHash: '0x' + 'a2'.repeat(32), hedgeQty: '0', targetHedgeQty: '0',
        debtUsdc: 10, debtUsdcRaw: String(10n * usd), borrowSharesRaw: String(10n * usd) });
      const common = { mode: 'live' as const, status: 'inflight' as const, targetBlock: block, blockNumber: null, blockHash: null,
        submitMode: 'bundle' as const, routerMode: 'pendle' as const, builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: 0, debtDeltaUsdc: 0, apyDelta: -100, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, deadlineBlock: block + 10,
        error: null, createdAt: now, updatedAt: now };
      engine.store.insertTx({ ...common, id: 'sale', txHash: closeHash, nonce: 1, kind: 'deloop', positionId: 'first',
        contextJson: JSON.stringify({ closeAll: false, targetPositionIds: ['first'], marketId: MOCK_MARKET_ID, routerAddress: FLASH_LOOP_CONTRACTS.pendleV4 }) });
      const sold = scenario === 'reinclusion' ? 40n : 100n;
      const repaid = scenario === 'reopened' ? 40n * usd : 0n;
      chain.borrowShares = chain.debtUsdc = 50n * usd - repaid;
      chain.collateralApy = (200n - sold) * apy;
      receipt(closeHash, block, deloopLogs(sold * apy, repaid, repaid, sold * usd));
      await engine.recoverOnBoot(new AbortController().signal);
      const first = engine.store.getPosition('first')!;
      assert.equal(first.borrowSharesRaw, String(40n * usd - repaid));
      assert.equal(first.closedCollateralApyRaw, String(sold * apy));
      assert.equal(engine.store.getPosition('second')?.closedCollateralApyRaw, '0');
      if (scenario === 'repay') {
        assert.equal(first.status, 'unwinding');
        assert.equal(first.closedAt, null);
        chain.finalizedBlockNumber = block;
        chain.operatorNonce = 3;
        engine.store.insertTx({ ...common, id: 'repay', txHash: repayHash, nonce: 2, kind: 'operator_repay', positionId: null,
          contextJson: JSON.stringify({ marketId: MOCK_MARKET_ID }) });
        chain.debtUsdc = chain.borrowShares = 0n;
        receipt(repayHash, block + 1, operatorRepayLogs(50n * usd, 50n * usd));
        await engine.recoverOnBoot(new AbortController().signal);
        const settled = engine.store.getPosition('first')!;
        assert.equal(settled.borrowSharesRaw, '0');
        assert.equal(settled.repaidDebtUsdcRaw, String(40n * usd));
        assert.equal(settled.status, 'unwinding');
        assert.equal(settled.realizedPnlUsdc, 60);
        assert.equal(engine.store.getPosition('second')?.repaidDebtUsdcRaw, String(10n * usd));
        assert.equal(engine.store.getPosition('second')?.status, 'hedged');
        chain.debtUsdc = chain.borrowShares = 25n * usd;
        receipt(repayHash, block + 2, operatorRepayLogs(25n * usd, 25n * usd));
        await engine.recoverOnBoot(new AbortController().signal);
        const reopened = engine.store.getPosition('first')!;
        assert.equal(reopened.borrowSharesRaw, String(20n * usd));
        assert.equal(reopened.repaidDebtUsdcRaw, String(20n * usd));
        assert.equal(reopened.realizedPnlUsdc, 80);
        assert.equal(reopened.status, 'attention');
        assert.equal(reopened.closedAt, null);
      } else if (scenario === 'reinclusion') {
        assert.equal(first.status, 'hedged');
        assert.ok(Number(first.unwoundHedgeQty) > 0 && Number(first.unwoundHedgeQty) < 1);
        const placed = binance.placed.length;
        await engine.drain();
        engine = create();
        chain.collateralApy = 100n * apy;
        const canonical = deloopLogs(100n * apy, 0n, 0n, 100n * usd);
        receipt(closeHash, block + 1, canonical.filter(log => Array.isArray(log.topics) && log.topics[0] !== eventTopic('CollateralSaleSettled(uint256,uint256)')));
        await engine.maintenanceTick();
        assert.equal(engine.store.getPosition('first')?.closedCollateralApyRaw, first.closedCollateralApyRaw);
        assert.equal(engine.store.getPosition('second')?.closedCollateralApyRaw, '0');
        assert.equal(engine.store.getPosition('second')?.status, 'hedged');
        assert.equal(binance.placed.length, placed);
        receipt(closeHash, block + 1, canonical);
        await engine.recoverOnBoot(new AbortController().signal);
        const changed = engine.store.getPosition('first')!;
        assert.equal(changed.closedCollateralApyRaw, String(100n * apy));
        assert.equal(changed.unwoundHedgeQty, first.unwoundHedgeQty);
        assert.equal(changed.status, 'attention');
        assert.match(engine.store.getMeta('collateral_sale_hold:first') ?? '', /撤押量增加/);
        await engine.maintenanceTick();
        assert.equal(binance.placed.length, placed);
      } else {
        assert.equal(first.status, 'unwinding');
        assert.equal(first.realizedPnlUsdc, 60);
        chain.borrowShares = chain.debtUsdc = 30n * usd;
        receipt(closeHash, block + 1, deloopLogs(100n * apy, 20n * usd, 20n * usd, 100n * usd));
        await engine.recoverOnBoot(new AbortController().signal);
        const reopened = engine.store.getPosition('first')!;
        assert.equal(reopened.status, 'attention');
        assert.equal(reopened.borrowSharesRaw, String(20n * usd));
        assert.equal(reopened.realizedPnlUsdc, 80);
        assert.equal(reopened.closedAt, null);
      }
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('vault receipt evidence uses the actual equity, market, operator and legacy collateral transfers', () => {
  const col = 105n;
  const debt = 45n;
  const borrow = makeMorphoBorrowLog(VAULT_ADDR, debt, 46n);
  const [supply, budget] = openSupplyAndBudget(col, 7n);
  const open = makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.pendleV4, col, debt);
  const read = (kind: 'open' | 'operator_repay' | 'deloop', logs: unknown[], logsBloom?: string) =>
    decodeLoopSettlement({ logs, logsBloom }, kind, VAULT_ADDR, OP_ADDR, MOCK_MARKET_ID);
  const openResult = { kind: 'open', collateral: col, debt, shares: 46n, equity: 7n };
  assert.deepEqual(read('open', [supply, budget, borrow, open]), openResult);
  assert.equal(read('open', [budget, borrow, open]), null);
  assert.equal(read('open', [supply, budget, borrow, { ...open, topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padTopicAddr(OWNER_ADDR),
    '0x' + '1'.padStart(64, '0'), padTopicAddr(FLASH_LOOP_CONTRACTS.pendleV4)] }]), null);
  assert.equal(read('open', [supply, budget, { ...borrow, topics: [MORPHO_BORROW_TOPIC, FLASH_LOOP_CONTRACTS.morphoApyApxMarketId, padTopicAddr(VAULT_ADDR), padTopicAddr(VAULT_ADDR)] }, open]), null);
  const legacy = [supply!, borrow, open];
  const bloomBytes = Buffer.alloc(256);
  for (const log of legacy) {
    for (const value of [log.address as string, ...(log.topics as string[])]) {
      const hash = keccak256(bytesOf(value));
      for (const pair of [0, 2, 4]) {
        const bit = ((hash[pair]! << 8) + hash[pair + 1]!) % 2048;
        const byte = 255 - Math.floor(bit / 8);
        bloomBytes[byte] = bloomBytes[byte]! | (1 << (bit % 8));
      }
    }
  }
  assert.equal(read('open', legacy), null, 'an omitted budget event needs proof that the legacy transaction emitted none');
  assert.deepEqual(read('open', legacy, hexOf(bloomBytes)), { ...openResult, equity: 0n });
  assert.deepEqual(read('operator_repay', [], '0x' + '0'.repeat(512)), { kind: 'operator_repay', assets: 0n, shares: 0n });
  assert.equal(read('operator_repay', []), null);
  assert.deepEqual(read('operator_repay', operatorRepayLogs(0n, 0n)), { kind: 'operator_repay', assets: 0n, shares: 0n });
  assert.equal(read('operator_repay', [makePositionAdjustedLog(VAULT_ADDR, OWNER_ADDR, 4, APYX_CONTRACTS.morphoBlue, 30n, 31n), repayLog(30n, 31n)]), null);
  assert.equal(read('operator_repay', [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 5, APYX_CONTRACTS.morphoBlue, 30n, 32n), repayLog(30n, 31n)]), null);

  const all = deloopLogs(col, debt, 46n, 100n);
  const expected = { kind: 'deloop', withdrawn: col, spent: 100n, assets: debt, shares: 46n, proceeds: 100n };
  assert.deepEqual(read('deloop', deloopLogs(col, debt, 46n, 100n, FLASH_LOOP_CONTRACTS.pendleV4, 100n)), expected);
  const transfer = (from: string, to: string, amount: bigint, index: number) => ({ address: APYX_CONTRACTS.apyUsd,
    topics: [eventTopic('Transfer(address,address,uint256)'), padTopicAddr(from), padTopicAddr(to)],
    data: coder.encode(['uint256'], [amount]), logIndex: '0x' + index.toString(16) });
  const indexed = [
    { ...all[0], logIndex: '0x6' }, { ...all[1], logIndex: '0x7' },
    transfer(APYX_CONTRACTS.morphoBlue, VAULT_ADDR, col, 8),
    transfer(VAULT_ADDR, APYX_CONTRACTS.morphoBlue, col, 9),
    transfer(FLASH_LOOP_CONTRACTS.pendleV4, VAULT_ADDR, 5n, 10),
    { ...all[3], logIndex: '0xb' },
  ];
  assert.deepEqual(read('deloop', indexed), expected);
  assert.deepEqual(read('deloop', indexed.filter((_, i) => i !== 4)), { ...expected, spent: null });
});

test('历史归档的 40 份额与同库活仓 10 份额按证据还款，重启继续核账并隔离市场', async t => {
  for (const proved of [true, false]) await t.test(proved ? '份额已核实' : '总份额不符', async sub => {
    const dir = tempDir('apyx-archived-debt-');
    const now = 1_810_000_000_000, block = 26_572_950, usd = 10n ** 6n, apy = 10n ** 18n;
    const chain = defaultMockChain({ blockNumber: block, blockTimestampSec: now / 1000, finalizedBlockNumber: block - 10,
      collateralApy: 100n * apy, debtUsdc: 50n * usd, borrowShares: 50n * usd, operatorNonce: 2 });
    const binance: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance(binance), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain),
      now: () => now, sleep: async () => undefined, log: () => undefined });
    const hash = (n: number) => '0x' + BigInt(n).toString(16).padStart(64, '0');
    const otherMarket = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId;
    const signal = new AbortController().signal;
    let engine = create();
    function addRepayment(nonce: number, marketId: string, before: bigint | undefined, decimals: number) {
      engine.store.insertTx({ kind: 'operator_repay', id: 'pay' + nonce, txHash: hash(nonce), nonce, mode: 'live', positionId: null,
        status: 'inflight', targetBlock: block, blockNumber: null, blockHash: null, submitMode: 'bundle', routerMode: 'pendle',
        builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null, equityUsdc: 0, debtDeltaUsdc: 0, apyDelta: 0,
        walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, deadlineBlock: block + 15, error: null, createdAt: now, updatedAt: now,
        contextJson: JSON.stringify({ marketId, loanDecimals: decimals, preBorrowSharesRaw: before?.toString() }) });
    }
    function receipt(nonce: number, height: number, market: string, amount: bigint) {
      const logs = operatorRepayLogs(amount, amount, market);
      chain.blockNumber = height;
      chain.operatorNonce = nonce + 1;
      chain.blockHashes.set(height, hash(height));
      chain.receipts.set(hash(nonce), { transactionHash: hash(nonce), from: OP_ADDR, to: VAULT_ADDR, blockNumber: '0x' + height.toString(16),
        blockHash: hash(height), status: '0x1', logs });
    }
    try {
      await engine.setupWallet(BASE_WALLET);
      const base = { mode: 'live' as const, vaultAddress: VAULT_ADDR, equityUsdc: 60, debtUsdc: 40, collateralApy: 100, equityUsdcRaw: String(60n * usd),
        debtUsdcRaw: String(40n * usd), collateralApyRaw: String(100n * apy), borrowSharesRaw: String(40n * usd), closedCollateralApyRaw: String(100n * apy),
        repaidDebtUsdcRaw: '0', entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1, entryVaultRate18: String(apy), routerUsed: 'pendle' as const,
        closeTxHash: hash(80), hedgeSymbol: 'STRCUSDT', hedgeRatio: 1, targetHedgeQty: '1', hedgeQty: '1', unwoundHedgeQty: '1', hedgeAvgPrice: '100',
        unwindAvgPrice: '95', hedgeFeeUsdc: 2, realizedPnlUsdc: 45, attentionReason: null, binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID, createdAt: now - 100, updatedAt: now - 50 };
      engine.store.insertPosition({ ...base, id: 'old', openTxHash: hash(70), status: 'closed', closedAt: now - 50 });
      const active = { ...base, status: 'hedged' as const, closedAt: null, closeTxHash: null, closedCollateralApyRaw: '0', hedgeQty: '0', unwoundHedgeQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: null, debtUsdc: 10, debtUsdcRaw: String(10n * usd), borrowSharesRaw: String(10n * usd) };
      engine.store.insertPosition({ ...active, id: 'live', openTxHash: hash(71) });
      engine.store.insertPosition({ ...active, id: 'other', openTxHash: hash(72), marketKey: 'apyusd-apxusd', marketId: otherMarket,
        debtUsdc: 7, debtUsdcRaw: String(7n * apy), borrowSharesRaw: String(7n * apy) });
      await engine.drain();
      engine = create();
      addRepayment(2, MOCK_MARKET_ID, (proved ? 50n : 60n) * usd, 6);
      chain.debtUsdc = chain.borrowShares = 25n * usd;
      receipt(2, block, MOCK_MARKET_ID, 25n * usd);
      await engine.recoverOnBoot(signal);
      const old = engine.store.getPosition('old')!, live = engine.store.getPosition('live')!;
      assert.equal(JSON.parse(engine.store.getTx('pay2')!.contextJson!).repaidSharesRaw, String(25n * usd));
      if (proved) {
        assert.equal(old.borrowSharesRaw, String(20n * usd));
        assert.equal(live.borrowSharesRaw, String(5n * usd));
        assert.equal(old.repaidDebtUsdcRaw, String(20n * usd));
        assert.equal(old.realizedPnlUsdc, 82, '25 remaining net + 60 equity - 5 closed-hedge PnL + 2 fees');
        assert.equal(old.status, 'unwinding');
        assert.equal(old.closedAt, null);
        receipt(2, block + 1, MOCK_MARKET_ID, 20n * usd);
        chain.debtUsdc = chain.borrowShares = 30n * usd;
        await engine.recoverOnBoot(signal);
        assert.equal(engine.store.getPosition('old')?.borrowSharesRaw, String(24n * usd));
        assert.equal(engine.store.getPosition('old')?.realizedPnlUsdc, 86);
      } else {
        assert.equal(old.borrowSharesRaw, String(40n * usd));
        assert.equal(live.borrowSharesRaw, String(10n * usd));
        assert.equal(old.realizedPnlUsdc, 45);
        assert.equal(live.realizedPnlUsdc, null);
        assert.equal(old.status, 'attention');
        assert.ok(engine.store.getMeta('reorg_ledger_hold:old'));
        assert.ok(engine.store.getMeta('repay_applied:pay2'));
        assert.ok(engine.store.getTx('pay2')?.error);
      }
      chain.finalizedBlockNumber = chain.blockNumber;
      await engine.drain();
      engine = create();
      await engine.recoverOnBoot(signal);
      assert.equal(engine.store.getPosition('other')?.borrowSharesRaw, String(7n * apy));
      addRepayment(3, MOCK_MARKET_ID, 30n * usd, 6);
      chain.debtUsdc = chain.borrowShares = 0n;
      receipt(3, block + 2, MOCK_MARKET_ID, 30n * usd);
      await engine.recoverOnBoot(signal);
      if (proved) {
        assert.equal(engine.store.getPosition('old')?.status, 'unwinding', 'P0-2: tip_confirmed operator_repay waits for finalized');
        chain.finalizedBlockNumber = block + 2;
        await engine.recoverOnBoot(signal);
      }
      assert.equal(engine.store.getPosition('old')?.status, proved ? 'closed' : 'attention');
      assert.equal(engine.store.getPosition('old')?.realizedPnlUsdc, proved ? 5 : 45);
      assert.equal(engine.store.getPosition('old')?.repaidDebtUsdcRaw, String((proved ? 40n : 0n) * usd));
      assert.equal(engine.store.getPosition('live')?.repaidDebtUsdcRaw, String((proved ? 10n : 0n) * usd));
      addRepayment(4, otherMarket, 7n * apy, 18);
      receipt(4, block + 3, otherMarket, 7n * apy);
      await engine.recoverOnBoot(signal);
      assert.equal(engine.store.getPosition('other')?.borrowSharesRaw, '0');
      assert.equal(engine.store.getPosition('other')?.repaidDebtUsdcRaw, String(7n * apy));
      if (proved) await sub.test('三仓各一份额且末仓为零，零权重正还款持久待核', async () => {
        const ids = ['tiny1', 'tiny2', 'tiny3'];
        for (const [i, id] of ids.entries()) {
          engine.store.insertPosition({ ...active, id, openTxHash: hash(90 + i), marketKey: 'apyusd-apxusd', marketId: otherMarket,
            debtUsdcRaw: '1', borrowSharesRaw: '1', createdAt: now + i });
        }
        addRepayment(5, otherMarket, undefined, 18);
        receipt(5, block + 4, otherMarket, 2n);
        await engine.recoverOnBoot(signal);
        const rows = ids.map(id => engine.store.getPosition(id)!);
        assert.equal(rows.reduce((sum, p) => sum + BigInt(p.borrowSharesRaw), 0n), 1n);
        assert.equal(rows.reduce((sum, p) => sum + BigInt(p.repaidDebtUsdcRaw), 0n), 2n);
        assert.equal(engine.store.getPosition('other')?.repaidDebtUsdcRaw, String(7n * apy));
        addRepayment(6, otherMarket, 1n, 18);
        receipt(6, block + 5, otherMarket, 1n);
        await engine.recoverOnBoot(signal);
        const prior = ids.map(id => engine.store.getPosition(id)!.repaidDebtUsdcRaw);
        assert.deepEqual(prior, ['1', '1', '1']);
        addRepayment(7, otherMarket, 0n, 18);
        receipt(7, block + 6, otherMarket, 1n);
        await engine.recoverOnBoot(signal);
        chain.finalizedBlockNumber = chain.blockNumber;
        await engine.drain();
        engine = create();
        await engine.recoverOnBoot(signal);
        assert.deepEqual(ids.map(id => engine.store.getPosition(id)!.repaidDebtUsdcRaw), prior);
        assert.equal(engine.store.getPosition('other')?.repaidDebtUsdcRaw, String(7n * apy));
        assert.equal(engine.store.getPosition('live')?.status, 'hedged');
        assert.equal(JSON.parse(engine.store.getTx('pay7')!.contextJson!).repaidAssetsRaw, '1');
        assert.ok(engine.store.getTx('pay7')?.error);
        assert.ok(engine.store.getMeta('repay_applied:pay7'));
        engine.store.insertPosition({ ...active, id: 'last-share', openTxHash: hash(99), marketKey: 'apyusd-apxusd', marketId: otherMarket,
          debtUsdcRaw: '1', borrowSharesRaw: '1', createdAt: now + 10 });
        addRepayment(8, otherMarket, undefined, 18);
        receipt(8, block + 7, otherMarket, 2n);
        await engine.recoverOnBoot(signal);
        assert.match(engine.store.getTx('pay8')?.error ?? '', /超过仓位合计份额/);
        assert.equal(engine.store.getPosition('last-share')?.borrowSharesRaw, '1');
        addRepayment(9, otherMarket, 2n, 18);
        receipt(9, block + 8, otherMarket, 1n);
        await engine.recoverOnBoot(signal);
        assert.match(engine.store.getTx('pay9')?.error ?? '', /交易前链上总份额/);
        assert.equal(engine.store.getPosition('last-share')?.repaidDebtUsdcRaw, '0');
      });
      assert.equal(binance.placed.length, 0);
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('partial receipts survive restart, canonical equity replaces the original amount, and a collateral refund retains the STRC hedge', async t => {
  const dir = tempDir('apyx-loop-receipt-restart-');
  let now = 1_810_000_000_000;
  const block = 26_572_901;
  const usd = 10n ** 6n;
  const apy = 10n ** 18n;
  const chain = defaultMockChain({ blockNumber: block, blockTimestampSec: now / 1000, finalizedBlockNumber: block - 10, nonceAtBlock: n => n < block ? 1 : n < block + 4 ? 2 : n < block + 5 ? 3 : 4,
    collateralApy: 105n * apy, debtUsdc: 45n * usd, borrowShares: 45n * usd, operatorNonce: 2 });
  const binance: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const newEngine = (dataDir = dir, account = binance) => new ApyxFlashLoopEngine({ dataDir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance(account), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain), now: () => now, sleep: async () => undefined, log: () => undefined });
  const signal = new AbortController().signal;
  let engine = newEngine();
  const blockHash = (n: number) => '0x' + BigInt(n).toString(16).padStart(64, '0');
  const openHash = '0x' + 'c2'.repeat(32);
  const putReceipt = (hash: string, number: number, logs: unknown[], extra = {}) => {
    chain.blockNumber = number;
    chain.blockHashes.set(number, blockHash(number));
    chain.receipts.set(hash, { transactionHash: hash, from: OP_ADDR, to: VAULT_ADDR, blockNumber: '0x' + number.toString(16),
      blockHash: blockHash(number), status: '0x1', logs, ...extra });
  };
  const makeOpen = (equity: bigint, collateral = 105n * apy) => [...openSupplyAndBudget(collateral, equity), makeMorphoBorrowLog(VAULT_ADDR, 45n * usd, 45n * usd),
    makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.pendleV4, collateral, 45n * usd)];
  try {
    await engine.setupWallet(BASE_WALLET);
    const common = { mode: 'live' as const, positionId: null, status: 'inflight' as const, targetBlock: block, blockNumber: null, blockHash: null,
      submitMode: 'bundle' as const, routerMode: 'pendle' as const, builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
      equityUsdc: 100, debtDeltaUsdc: 45, apyDelta: 105, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, deadlineBlock: block + 15,
      error: null, createdAt: now, updatedAt: now };
    engine.store.insertTx({ ...common, id: 'open', nonce: 1, txHash: openHash, kind: 'open', contextJson: JSON.stringify({ equityUsdcRaw: String(100n * usd),
      marketId: MOCK_MARKET_ID, loanDecimals: 6, marketKey: 'apyusd-usdc', hedgeRatio: 1, enableBinanceHedge: false, binanceAccountKey: BINANCE_ACCOUNT_KEY }) });
    putReceipt(openHash, block, makeOpen(7n * usd), { transactionHash: '0x' + 'e4'.repeat(32) });
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPositionByOpenTxHash(openHash), null);
    putReceipt(openHash, block, makeOpen(7n * usd).slice(1));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getTx('open')?.status, 'inflight');
    assert.equal(binance.placed.length, 0);
    await engine.drain();
    engine = newEngine();
    putReceipt(openHash, block, makeOpen(7n * usd));
    await engine.recoverOnBoot(signal);
    const pos = engine.store.getPositionByOpenTxHash(openHash)!;
    assert.equal(pos.equityUsdcRaw, String(7n * usd));
    const oldTx = engine.store.getTx('open')!;
    const hedgeRunner = (engine as unknown as { hedger: FlashLoopStrcHedger }).hedger;
    engine.store.updateTx({ ...oldTx, error: '交易良性重组后规范金库或 Morpho 日志不完整，保留原账等待补证' });
    assert.equal((await hedgeRunner.hedgePosition(pos.id, DEFAULT_FLASH_LOOP_CONFIG, signal)).ok, false);
    const oldContext = JSON.parse(oldTx.contextJson!);
    delete oldContext.receiptEvidenceVersion;
    engine.store.updateTx({ ...oldTx, contextJson: JSON.stringify(oldContext) });
    engine.store.updatePosition({ ...pos, status: 'hedging', equityUsdc: 100, equityUsdcRaw: String(100n * usd) });
    putReceipt(openHash, block, makeOpen(7n * usd).slice(1));
    await engine.recoverOnBoot(signal);
    await engine.maintenanceTick(signal);
    const held = await hedgeRunner.hedgePosition(pos.id, DEFAULT_FLASH_LOOP_CONFIG, signal);
    assert.equal(held.ok, false);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedging', 'temporary evidence gaps may be retried after proof arrives');
    assert.equal(binance.placed.length, 0, 'boot, maintenance and the shared hedge entry must all defer an old unverified receipt');
    putReceipt(openHash, block, makeOpen(7n * usd));
    await engine.recoverOnBoot(signal);
    assert.equal(binance.placed.filter(order => order.side === 'sell').length, 1);
    await engine.maintenanceTick(signal);
    assert.equal(binance.placed.length, 1, 'the recovered open has one hedge');
    binance.placed.length = 0;
    assert.equal(engine.store.getPosition(pos.id)?.equityUsdcRaw, String(7n * usd), 'old, still unfinalized estimates must be rechecked in their original block');
    // On a new block the completed hedge is held temporarily while the provider indexes the evidence.
    putReceipt(openHash, block + 1, makeOpen(0n).slice(1));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    const pendingOpen = engine.store.getTx('open')!;
    const heldPos = engine.store.getPosition(pos.id)!;
    const evidence = JSON.parse(pendingOpen.contextJson!).pendingReceipt;
    assert.equal(evidence.openHedgeHoldPositionId, pos.id);
    assert.equal(evidence.openHedgeQty, heldPos.hedgeQty);
    assert.equal(evidence.openUnwoundHedgeQty, heldPos.unwoundHedgeQty);
    for (const scenario of ['抵押量小幅变化', '人工平空', '未结委托', '旧记录已平空', '其他人工原因'] as const) await t.test(scenario, async () => {
      const replayDir = tempDir('apyx-open-hedge-replay-');
      const account: FakeBinanceState = { ...binance, shortQty: heldPos.hedgeQty, placed: [], openOrders: [] };
      let replay = newEngine(replayDir, account);
      const collateral = scenario === '抵押量小幅变化' ? 105n * apy + apy / 2n + 1n : scenario === '其他人工原因' ? 108n * apy : 105n * apy;
      try {
        await replay.setupWallet(BASE_WALLET);
        const context = JSON.parse(pendingOpen.contextJson!);
        if (scenario === '旧记录已平空') {
          delete context.pendingReceipt.openHedgeHoldPositionId;
          delete context.pendingReceipt.openHedgeQty;
          delete context.pendingReceipt.openUnwoundHedgeQty;
        }
        replay.store.insertTx({ ...pendingOpen, contextJson: JSON.stringify(context) });
        replay.store.insertPosition({ ...heldPos, attentionReason: scenario === '其他人工原因' ? '账户另有人工核对事项' : heldPos.attentionReason });
        if (scenario === '人工平空' || scenario === '旧记录已平空') {
          await replay.manualDeLoop({ requestId: 'c7100000-0000-4000-8000-000000000001', confirmWallet: VAULT_ADDR, positionId: pos.id, forceCloseShortOnly: true }, 'operator');
          assert.equal(account.placed.length, 1);
          assert.equal(account.placed[0]!.side, 'buy');
          assert.equal(account.placed[0]!.reduceOnly, true);
          assert.equal(Number(replay.store.getPosition(pos.id)!.unwoundHedgeQty), Number(heldPos.hedgeQty));
        } else if (scenario === '未结委托') {
          replay.store.upsertHedgeInflight({ clientOrderId: 'fl-evidence-pending', positionId: pos.id, mode: 'live', role: 'unwind', attempt: 1,
            symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true, orderType: 'LIMIT_IOC', limitPrice: '100', qty: heldPos.hedgeQty,
            filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: null, sentAt: now, ackAt: null, error: null,
            binanceAccountKey: BINANCE_ACCOUNT_KEY });
        }
        const sent = account.placed.length;
        chain.collateralApy = collateral;
        putReceipt(openHash, block + 1, makeOpen(0n, collateral));
        const reconcileProof = () => (replay as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(signal);
        await reconcileProof();
        const confirmed = replay.store.getPosition(pos.id)!;
        assert.equal(replay.store.getTx('open')?.error, null);
        assert.equal(confirmed.status, 'attention');
        assert.equal(confirmed.collateralApyRaw, String(collateral));
        assert.notEqual(confirmed.attentionReason, heldPos.attentionReason);
        if (scenario === '抵押量小幅变化') assert.match(confirmed.attentionReason!, /105 变为 105\.500000000000000001 apyUSD.*核对已有 STRC 对冲/);
        else if (scenario === '其他人工原因') assert.equal(confirmed.attentionReason, '账户另有人工核对事项');
        else if (scenario === '未结委托') assert.match(confirmed.attentionReason!, /未结 STRC 委托/);
        else assert.match(confirmed.attentionReason!, /账面净空 0 STRC/);
        await replay.drain();
        replay = newEngine(replayDir, account);
        // Repeat the proof after reopening the SQLite ledger. Venue reconciliation is independent of receipt replay.
        await reconcileProof();
        assert.equal(replay.store.getPosition(pos.id)?.attentionReason, confirmed.attentionReason);
        assert.equal(replay.store.getPosition(pos.id)?.status, 'attention');
        assert.equal(account.placed.length, sent);
      } finally {
        await replay.drain();
        chain.collateralApy = 105n * apy;
        rmSync(replayDir, { recursive: true, force: true });
      }
    });
    await engine.drain();
    engine = newEngine();
    putReceipt(openHash, block + 1, makeOpen(0n));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
    assert.equal(engine.store.getPosition(pos.id)?.attentionReason, null);
    assert.equal(binance.placed.length, 0);

    // An older temporary record has the transaction's pending proof but no explicit transition owner field.
    const oldPendingContext = JSON.parse(pendingOpen.contextJson!);
    delete oldPendingContext.pendingReceipt.openHedgeHoldPositionId;
    delete oldPendingContext.pendingReceipt.openHedgeQty;
    delete oldPendingContext.pendingReceipt.openUnwoundHedgeQty;
    engine.store.updateTx({ ...pendingOpen, contextJson: JSON.stringify(oldPendingContext) });
    engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, status: 'attention', attentionReason: pendingOpen.error });
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'hedged');
    assert.equal(engine.store.getPosition(pos.id)?.attentionReason, null);
    engine.store.updateTx({ ...pendingOpen, contextJson: JSON.stringify(oldPendingContext) });
    const manuallyHeld = { ...engine.store.getPosition(pos.id)!, status: 'attention' as const, attentionReason: '账户另有核账事项' };
    engine.store.updatePosition(manuallyHeld);
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.attentionReason, manuallyHeld.attentionReason);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    assert.equal(binance.placed.length, 0);
    engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, status: 'hedged', attentionReason: null });
    assert.equal(engine.store.getPosition(pos.id)?.equityUsdcRaw, '0');
    assert.equal(engine.store.getTx('open')?.equityUsdc, 0);
    chain.finalizedBlockNumber = block + 1;
    await engine.recoverOnBoot(signal);
    engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, hedgeQty: '1.00', hedgeAvgPrice: '100', binanceAccountKey: BINANCE_ACCOUNT_KEY });
    binance.shortQty = '1.00';
    const noDebt = '0x' + 'd4'.repeat(32);
    engine.store.insertTx({ ...common, id: 'repay', nonce: 2, txHash: noDebt, kind: 'operator_repay', contextJson: JSON.stringify({
      repayAssetsRaw: String(75n * usd), repaySharesRaw: '0', marketId: MOCK_MARKET_ID, preBorrowSharesRaw: String(45n * usd), preDebtUsdcRaw: String(45n * usd) }) });
    chain.operatorNonce = 3;
    putReceipt(noDebt, block + 2, [], { logsBloom: '0x' + '0'.repeat(512) });
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getTx('repay')?.debtDeltaUsdc, 0);
    assert.equal(engine.store.getPosition(pos.id)?.repaidDebtUsdcRaw, '0');
    putReceipt(noDebt, block + 3, operatorRepayLogs(9n * usd, 9n * usd));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.realizedPnlUsdc, -9);
    putReceipt(noDebt, block + 4, [], { logsBloom: '0x' + '0'.repeat(512) });
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.realizedPnlUsdc, null);
    assert.equal(engine.store.getPosition(pos.id)?.borrowSharesRaw, String(45n * usd));

    const closeHash = '0x' + 'd5'.repeat(32);
    const foreign = { ...engine.store.getPosition(pos.id)!, id: 'other-market', openTxHash: '0x' + 'd6'.repeat(32), marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId };
    engine.store.insertPosition(foreign);
    engine.store.setMeta(`reorg_ledger_hold:${foreign.id}`, 'unrelated market');
    engine.store.insertTx({ ...common, id: 'close', nonce: 3, txHash: closeHash, kind: 'deloop', contextJson: JSON.stringify({
      targetPositionIds: [pos.id, foreign.id], closeAll: true, marketId: MOCK_MARKET_ID }) });
    chain.operatorNonce = 4;
    chain.collateralApy = chain.debtUsdc = chain.borrowShares = 0n;
    const saleLogs = deloopLogs(105n * apy, 45n * usd, 45n * usd, 105n * usd, FLASH_LOOP_CONTRACTS.pendleV4, 100n * apy);
    putReceipt(closeHash, block + 5, saleLogs.filter((_, index) => index !== 2));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getTx('close')?.status, 'inflight');
    assert.equal(engine.store.getPosition(pos.id)?.closedCollateralApyRaw, '0');
    assert.equal(engine.store.getMeta(`collateral_sale_hold:${pos.id}`), null);
    assert.equal(JSON.parse(engine.store.getTx('close')!.contextJson!).pendingReceipt.withdrawnCollateralRaw, String(105n * apy));
    await engine.drain();
    engine = newEngine();
    putReceipt(closeHash, block + 5, saleLogs);
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.status, 'attention');
    assert.equal(engine.store.getPosition(pos.id)?.closedCollateralApyRaw, String(105n * apy));
    assert.equal(JSON.parse(engine.store.getTx('close')!.contextJson!).collateralSpentRaw, String(100n * apy));
    assert.equal(engine.store.getPosition(foreign.id)?.closedCollateralApyRaw, '0');
    await engine.drain();
    engine = newEngine();
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getPosition(pos.id)?.unwoundHedgeQty, '0');
    assert.equal(binance.placed.length, 0);
    assert.equal(binance.shortQty, '1.00');

    // Old v1 tips already charged the withdrawal before discovering that the sale proof was incomplete.
    // A partial repeat may not release unrelated manual holds, even when the receipt block becomes final.
    const previousClose = engine.store.getTx('close')!;
    engine.store.updateTx({ ...previousClose, contextJson: JSON.stringify({ ...JSON.parse(previousClose.contextJson!), collateralSpentRaw: null }) });
    const manualHold = '账户归属另有待核事项';
    engine.store.setMeta(`collateral_sale_hold:${pos.id}`, manualHold);
    engine.store.updatePosition({ ...engine.store.getPosition(pos.id)!, status: 'attention', attentionReason: manualHold });
    putReceipt(closeHash, block + 5, saleLogs.filter((_, index) => index !== 2));
    await engine.recoverOnBoot(signal);
    assert.equal(engine.store.getTx('close')?.finalityState, 'tip_confirmed');
    assert.ok(engine.store.getMeta('deloop_applied:close'));
    putReceipt(closeHash, block + 5, saleLogs);
    await engine.recoverOnBoot(signal);
    assert.equal(JSON.parse(engine.store.getTx('close')!.contextJson!).collateralSpentRaw, String(100n * apy));
    assert.equal(engine.store.getPosition(pos.id)?.attentionReason, manualHold);
    assert.equal(engine.store.getMeta(`collateral_sale_hold:${pos.id}`), manualHold);

    // The lower repayment disappears, while the higher full withdrawal survives the new canonical block.
    const replacementHash = '0x' + 'e7'.repeat(32);
    chain.receipts.delete(noDebt);
    putReceipt(replacementHash, block + 4, [], { nonce: '0x2', blockHash: '0x' + '54'.repeat(32) });
    chain.blockHashes.set(block + 4, '0x' + '54'.repeat(32));
    putReceipt(closeHash, block + 5, saleLogs, { nonce: '0x3', blockHash: '0x' + '55'.repeat(32) });
    chain.blockHashes.set(block + 5, '0x' + '55'.repeat(32));
    chain.finalizedBlockNumber = chain.blockNumber = block + 6;
    for (let round = 0; round < 3 && engine.store.getTx('repay')?.finalityState !== 'reorged'; round++) {
      now += 120_000;
      chain.blockTimestampSec = Math.floor(now / 1000);
      await engine.recoverOnBoot(signal);
    }
    assert.equal(engine.store.getTx('repay')?.replacementTxHash, replacementHash);
    assert.equal(engine.store.getTx('close')?.finalityState, 'finalized');
    const conflict = engine.store.getPosition(pos.id)!;
    assert.equal(conflict.borrowSharesRaw, '0');
    assert.equal(conflict.repaidDebtUsdcRaw, String(45n * usd));
    assert.equal(conflict.status, 'attention');
    assert.equal(conflict.closedAt, null);
    assert.ok(engine.store.getMeta('repay_applied:repay'));
    assert.ok(engine.store.getMeta('deloop_applied:close'));
    assert.equal(JSON.parse(engine.store.getTx('close')!.contextJson!).repaidAssetsRaw, String(45n * usd));
    assert.equal(engine.store.getMeta('reorg_followup:close'), noDebt);
    assert.ok(engine.store.getMeta('reorg_conflict:repay')?.includes(closeHash));
    assert.ok(engine.store.getMeta(`reorg_ledger_hold:${pos.id}`));
    assert.equal(binance.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('共享 STRC 的循环贷累计平空、人工归属和旧委托恢复', async t => {
  const now = 1_810_000_000_000;
  const signal = new AbortController().signal;
  const position = (id: string, quantity: string) => ({
    id, mode: 'live' as const, status: 'hedged' as const, vaultAddress: VAULT_ADDR, equityUsdc: 60, debtUsdc: 40,
    collateralApy: 100, equityUsdcRaw: '60000000', debtUsdcRaw: '40000000', collateralApyRaw: String(100n * 10n ** 18n),
    borrowSharesRaw: '40000000', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', entryPriceUsdc: 1, entryAnchorCr: 1,
    entryVaultRate: 1, routerUsed: 'pendle' as const, closeTxHash: null, openTxHash: null, hedgeSymbol: 'STRCUSDT',
    hedgeRatio: 1, targetHedgeQty: quantity, hedgeQty: quantity, unwoundHedgeQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null,
    hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null, binanceAccountKey: BINANCE_ACCOUNT_KEY,
    marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID, createdAt: now, updatedAt: now, closedAt: null,
  });
  const order = (id: string, pos: string) => ({
    clientOrderId: id, positionId: pos, mode: 'live' as const, role: 'unwind' as const, attempt: 1, symbol: 'STRCUSDT',
    side: 'buy' as const, positionSide: 'short' as const, reduceOnly: true, orderType: 'LIMIT_IOC' as const, limitPrice: '101',
    qty: '6', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown' as const, remoteId: null,
    sentAt: now - 60_000, ackAt: null, error: '请求超时', binanceAccountKey: BINANCE_ACCOUNT_KEY,
  });
  const report = (req: OrderRequest, filledQuantity: string, terminal: boolean): OrderReport => ({
    clientOrderId: req.clientOrderId, remoteId: 'remote-' + req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
    status: terminal ? 'canceled' : 'new', terminal, filledQuantity, averagePrice: filledQuantity === '0' ? null : '100', updatedAt: now,
  });
  const account = (shortQty: string): FakeBinanceState => ({
    now: () => now, bid: '100', ask: '100.01', shortQty, longQty: '0', openOrders: [], placed: [],
  });
  const runner = (store: ApyxFlashLoopStore, state: FakeBinanceState) => new FlashLoopStrcHedger({
    store, binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {}, log: () => {},
  });
  const recordSale = (engine: ApyxFlashLoopEngine, chain: MockChainState, ids: string[], withdrawn: bigint, assets: bigint, proceeds: bigint) => {
    const block = chain.blockNumber, blockHash = '0x' + BigInt(block).toString(16).padStart(64, '0');
    const txHash = '0x' + 'ad'.repeat(32);
    engine.store.insertTx({ id: 'sale', kind: 'deloop', mode: 'live', positionId: null, status: 'inflight', txHash, nonce: 2,
      targetBlock: block, blockNumber: null, blockHash: null, submitMode: 'bundle', routerMode: 'pendle', builderSummaryJson: null,
      gasUsed: null, effectiveGasPriceWei: null, feeEth: null, equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR, deadlineBlock: block + 6, contextJson: JSON.stringify({ closeAll: true, targetPositionIds: ids,
        marketId: MOCK_MARKET_ID, routerAddress: FLASH_LOOP_CONTRACTS.pendleV4 }), error: null, createdAt: now, updatedAt: now });
    chain.blockHashes.set(block, blockHash);
    chain.receipts.set(txHash, { transactionHash: txHash, from: OP_ADDR, to: VAULT_ADDR, blockNumber: '0x' + block.toString(16), blockHash,
      status: '0x1', logs: deloopLogs(withdrawn * 10n ** 18n, assets * 1_000_000n, assets * 1_000_000n, proceeds * 1_000_000n) });
  };

  for (const [qty, cut] of [[4, 2], [200, 5]] as const) await t.test(`规范退仓 ${qty} STRC 第 ${cut} 次中断，五笔终态零成交后两轮巡检及重启均不重发`, async () => {
    const dir = tempDir(), state = account(String(qty)), block = 26_572_946, interrupted = new AbortController();
    let at = now;
    const chain = defaultMockChain({ blockNumber: block, finalizedBlockNumber: block - 10, blockTimestampSec: now / 1000, collateralApy: 0n, debtUsdc: 0n, borrowShares: 0n });
    state.now = () => at;
    state.placeHook = (req, n) => {
      if (n === cut) interrupted.abort();
      return report(req, '0', true);
    };
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now: at, blockNumber: block }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain),
      now: () => at, sleep: async () => {}, log: () => {} });
    let engine = create();
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition(position('held', String(qty)));
      recordSale(engine, chain, ['held'], 100n, 40n, 125n);
      await engine.recoverOnBoot(interrupted.signal);
      assert.equal(state.placed.length, cut);
      await engine.drain();
      engine = create();
      await engine.recoverOnBoot(signal);
      assert.equal(state.placed.length, 5);
      assert.equal(engine.store.getPosition('held')?.status, 'attention');
      assert.equal(engine.store.getPosition('held')?.unwoundHedgeQty, '0');
      for (let i = 0; i < 2; i++) {
        at += 31_000;
        await engine.maintenanceTick(signal);
        assert.equal(state.placed.length, 5);
      }
      await engine.drain();
      engine = create();
      await engine.recoverOnBoot(signal);
      assert.equal(state.placed.length, 5);
      assert.deepEqual(engine.store.listHedgesByPosition('held').map(h => h.attempt), [1, 2, 3, 4, 5]);
      state.placeHook = undefined;
      await engine.manualDeLoop({ requestId: 'operator-retry', positionId: 'held', confirmWallet: VAULT_ADDR, forceCloseShortOnly: true }, 'operator');
      const manual = state.placed.slice(5);
      assert.ok(manual.length > 0 && manual.every(o => o.side === 'buy' && o.reduceOnly));
      assert.equal(manual.reduce((sum, o) => sum + Number(o.quantity), 0), qty);
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('大额撤押四笔零成交后一笔部分成交，第六笔按实际剩余量完成', async () => {
    const dir = tempDir(), state = account('200'), block = 26_572_945;
    const chain = defaultMockChain({ blockNumber: block, finalizedBlockNumber: block - 10, blockTimestampSec: now / 1000, collateralApy: 0n, debtUsdc: 0n, borrowShares: 0n });
    state.placeHook = (req, n) => {
      const fill = n <= 4 ? '0' : n === 5 ? '10' : req.quantity;
      state.shortQty = String(Number(state.shortQty) - Number(fill));
      return report(req, fill, true);
    };
    const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: block }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain), now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition(position('sliced', '200'));
      recordSale(engine, chain, ['sliced'], 100n, 40n, 125n);
      await engine.recoverOnBoot(signal);
      assert.deepEqual(engine.store.listHedgesByPosition('sliced').map(h => Number(h.filledQty)), [0, 0, 0, 0, 10, 190]);
      assert.equal(state.placed.length, 6);
      assert.equal(state.shortQty, '0');
      assert.equal(engine.store.getPosition('sliced')?.status, 'unwinding', 'P0-2: waits for deloop finalized before closed');
      chain.finalizedBlockNumber = block;
      await engine.maintenanceTick(signal);
      assert.equal(engine.store.getPosition('sliced')?.status, 'closed');
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  for (const blocker of ['同库', '兄弟'] as const) await t.test(`closeAll 在${blocker}原单终局后按各仓规范售出量恢复`, async () => {
    const dir = tempDir(), state = account(blocker === '兄弟' ? '7' : '4'), block = 26_572_949;
    const chain = defaultMockChain({ blockNumber: block, finalizedBlockNumber: block - 10, blockTimestampSec: now / 1000, collateralApy: 0n, debtUsdc: 0n, borrowShares: 0n });
    const coordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
    let peerPending = blocker === '兄弟';
    coordinator.registerParticipant({ engineId: 'cow', accountKey: () => BINANCE_ACCOUNT_KEY, isExternallyBusy: () => true,
      readLedger: () => ({ hasUnknownBinding: false, hasAttention: false, ownNetShort: blocker === '兄弟' ? '3' : '0', ledgerError: null,
        inFlightCount: 0, activeOnAccount: true, unsettledOrders: peerPending ? [{ clientOrderId: 'cow-original', remoteId: '192' }] : [] }) });
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: block }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, l205Coordinator: coordinator, createRpcClient: () => makeFakeRpc(chain),
      now: () => now, sleep: async () => {}, log: () => {} });
    let engine = create();
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition(position('b', '4'));
      if (blocker === '同库') {
        engine.store.insertPosition({ ...position('a', '0'), status: 'attention', attentionReason: '原单迟报' });
        engine.store.insertHedge({ ...order('a-original', 'a'), role: 'hedge', side: 'sell', reduceOnly: false, qty: '10', remoteId: '193' });
        recordSale(engine, chain, ['a', 'b'], 200n, 80n, 250n);
      } else recordSale(engine, chain, ['b'], 100n, 40n, 125n);
      await engine.recoverOnBoot(signal);
      assert.equal(state.placed.length, 0);
      assert.ok(engine.store.getMeta('late_open_sale:b'));
      assert.equal(engine.store.getPosition('b')?.status, 'unwinding');
      if (blocker === '同库') {
        // 升级前 B 只有逐仓快照，原实现既未保存目标，也已将其置于待核。
        const tx = engine.store.getTx('sale')!, ctx = JSON.parse(tx.contextJson!);
        delete ctx.allocations;
        delete ctx.saleAllocationBlock;
        engine.store.updateTx({ ...tx, contextJson: JSON.stringify(ctx) });
        engine.store.setMeta('late_open_sale:b', null);
        engine.store.updatePosition({ ...engine.store.getPosition('b')!, status: 'attention', attentionReason: '旧仓待核' });
        state.shortQty = '14';
        state.queryHook = req => { assert.equal(req.clientOrderId, 'a-original'); return { ...report(req, '10', true), remoteId: '193', status: 'filled' }; };
      }
      peerPending = false;
      await engine.drain();
      engine = create();
      await engine.recoverOnBoot(signal);
      await engine.recoverOnBoot(signal);
      assert.equal(engine.store.getPosition('b')?.unwoundHedgeQty, '4');
      assert.equal(engine.store.getMeta('late_open_sale:b'), null);
      if (blocker === '同库') {
        assert.equal(engine.store.getPosition('a')?.unwoundHedgeQty, '10');
        assert.equal(engine.store.getPosition('b')?.attentionReason, '旧仓待核');
      }
      assert.deepEqual(state.placed.map(o => [o.side, Number(o.quantity)]).sort(), blocker === '同库' ? [['buy', 10], ['buy', 4]] : [['buy', 4]]);
      assert.equal(Number(state.shortQty), blocker === '兄弟' ? 3 : 0);
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('人工先平后全退的归档按回款、本金、对冲价差及手续费结算一次', async () => {
    const dir = tempDir(), state = account('10'), block = 26_572_947;
    const chain = defaultMockChain({ blockNumber: block, finalizedBlockNumber: block - 10, blockTimestampSec: now / 1000, collateralApy: 0n, debtUsdc: 0n, borrowShares: 0n });
    const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: block }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain), now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition({ ...position('prior', '0'), equityUsdc: 100, equityUsdcRaw: '100000000' });
      engine.store.saveHedgeAndAccruePosition({ ...order('opening', 'prior'), role: 'hedge', side: 'sell', reduceOnly: false,
        qty: '10', filledQty: '10', avgPrice: '102', feeUsd: 0.5, status: 'filled', remoteId: 'opening' }, now);
      await engine.manualDeLoop({ requestId: 'close-short', positionId: 'prior', confirmWallet: VAULT_ADDR, forceCloseShortOnly: true }, 'operator');
      recordSale(engine, chain, ['prior'], 100n, 40n, 165n);
      await engine.recoverOnBoot(signal);
      const prior = engine.store.getPosition('prior')!;
      assert.equal(prior.status, 'attention');
      assert.equal(prior.realizedPnlUsdc, 125);
      assert.equal(prior.hedgeFeeUsdc, 0.95);
      const dismiss = () => engine.dismissPosition({ requestId: 'once', positionId: 'prior', note: '成交均已核清' }, 'operator');
      await dismiss();
      await dismiss();
      assert.equal(engine.store.getPosition('prior')?.realizedPnlUsdc, 43.95); // 125 - 100 + (102 - 100.01) * 10 - 0.95
      engine.store.updatePosition({ ...prior, realizedPnlUsdc: 43.95, attentionReason: '旧版归档后重新核对' });
      await engine.dismissPosition({ requestId: 'reopened-archive', positionId: 'prior' }, 'operator');
      assert.equal(engine.store.getPosition('prior')?.realizedPnlUsdc, 43.95);
      const tx = engine.store.getTx('sale')!, hash = '0x' + 'ac'.repeat(32), ctx = JSON.parse(tx.contextJson!);
      delete ctx.allocations;
      delete ctx.saleAllocationBlock;
      engine.store.insertTx({ ...tx, id: 'zero-sale', positionId: 'zero', txHash: hash, nonce: 6,
        contextJson: JSON.stringify({ ...ctx, targetPositionIds: ['zero'] }) });
      const flat = { ...prior, hedgeQty: '0', unwoundHedgeQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0,
        equityUsdc: 125, equityUsdcRaw: '125000000', closeTxHash: hash };
      engine.store.insertPosition({ ...flat, id: 'zero' });
      await engine.dismissPosition({ requestId: 'proved-zero', positionId: 'zero' }, 'operator');
      assert.equal(engine.store.getPosition('zero')?.realizedPnlUsdc, 0);
      engine.store.insertPosition({ ...flat, id: 'unproved' });
      await engine.dismissPosition({ requestId: 'missing-proof', positionId: 'unproved' }, 'operator');
      assert.equal(engine.store.getPosition('unproved')?.realizedPnlUsdc, null);
      assert.equal(state.placed.length, 1);
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('自动平仓报价期间人工已平 10，稍后的交易登记保留最新手续费及人工待核', async () => {
    const dir = tempDir(), state = account('10'), apy = 10n ** 18n;
    const chain = defaultMockChain({ blockTimestampSec: now / 1000, collateralApy: 100n * apy, debtUsdc: 40_000_000n, borrowShares: 40_000_000n });
    const fetchQuote = makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 125_000_000n, pendleCloseOut: 125_000_000n });
    let releaseQuote!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { releaseQuote = r; }), started = new Promise<void>(r => { entered = r; });
    const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain), now: () => now, sleep: async () => {}, log: () => {},
      fetchImpl: (async (url, init) => { if (String(url).includes('pendle.finance')) { entered(); await gate; } return fetchQuote(url, init); }) as typeof fetch });
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition(position('target', '10'));
      // 分别驱动后台退仓与人工接口，隔离无关的行情 watcher 和 Keeper 时钟。
      Object.assign(engine, { mode: 'live', status: 'running', sessionId: 'sale-session' });
      const live = engine as unknown as { controlEpoch: number; executeDeLoopInternal(input: object): Promise<FlashLoopTxRecord | null> };
      const deloop = live.executeDeLoopInternal({ blockNumber: chain.blockNumber, positionId: 'target', closeAll: true,
        routerPreference: 'pendle', signal, reason: '自动平仓', throwOnError: true, manual: false, expectedEpoch: live.controlEpoch, expectedSessionId: engine.stateView().sessionId });
      try {
        await Promise.race([started, deloop.then(() => { throw new Error('未经过平仓报价'); })]);
        await engine.manualDeLoop({ requestId: 'manual-during-quote', positionId: 'target', confirmWallet: VAULT_ADDR, forceCloseShortOnly: true }, 'operator');
      } finally { releaseQuote(); }
      const manual = engine.store.getPosition('target')!;
      assert.equal(manual.unwoundHedgeQty, '10');
      assert.ok(manual.hedgeFeeUsdc > 0);
      assert.ok(await deloop);
      const saved = engine.store.getPosition('target')!;
      assert.equal(saved.unwoundHedgeQty, '10');
      assert.equal(saved.hedgeFeeUsdc, manual.hedgeFeeUsdc);
      assert.equal(saved.attentionReason, manual.attentionReason);
      assert.equal(saved.status, 'attention');
      assert.equal(state.placed.length, 1);
    } finally { releaseQuote(); await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  for (const [label, withdrawn, spent, expected] of [
    ['全退', 100, 100, 10], ['部分', 40, 40, 4], ['抵押品退回金库', 100, 90, 0],
  ] as const) await t.test(`规范减仓后开空原单迟到：${label}`, async () => {
    const dir = tempDir(), state = account('0'), block = 26_572_950, apy = 10n ** 18n;
    let at = now;
    state.now = () => at;
    const chain = defaultMockChain({ blockNumber: block, blockTimestampSec: at / 1000, finalizedBlockNumber: block - 10,
      collateralApy: BigInt(100 - withdrawn) * apy, debtUsdc: 0n, borrowShares: 0n });
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now: at, blockNumber: block }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain),
      now: () => at, sleep: async () => {}, log: () => {} });
    let engine = create();
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition({ ...position('late', '0'), status: 'attention', attentionReason: '人工待核原开空' });
      engine.store.insertHedge({ ...order('original', 'late'), role: 'hedge', side: 'sell', reduceOnly: false, qty: '10', remoteId: 'remote-original' });
      const txHash = '0x' + 'da'.repeat(32), blockHash = '0x' + BigInt(block).toString(16).padStart(64, '0');
      engine.store.insertTx({ id: 'close-late', kind: 'deloop', mode: 'live', positionId: 'late', status: 'inflight', txHash, nonce: 1,
        targetBlock: block, blockNumber: null, blockHash: null, submitMode: 'bundle', routerMode: 'pendle', builderSummaryJson: null,
        gasUsed: null, effectiveGasPriceWei: null, feeEth: null, equityUsdc: null, debtDeltaUsdc: null, apyDelta: -withdrawn, walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR, deadlineBlock: block + 6, contextJson: JSON.stringify({ positionId: 'late', targetPositionIds: ['late'],
          marketId: MOCK_MARKET_ID, routerAddress: FLASH_LOOP_CONTRACTS.pendleV4 }), error: null, createdAt: now, updatedAt: now });
      if (label === '全退') {
        for (const [index, context] of ['{', JSON.stringify({ receiptEvidenceVersion: 1, marketId: MOCK_MARKET_ID, collateralSpentRaw: 'broken', withdrawnCollateralRaw: 'broken' })].entries()) {
          const id = `unproved-${index}`, hash = '0x' + String(index + 1).repeat(64);
          engine.store.insertPosition({ ...position(id, '0'), status: 'attention', closeTxHash: hash });
          engine.store.insertTx({ ...engine.store.getTx('close-late')!, id, positionId: id, txHash: hash, nonce: 3 + index, status: 'confirmed', finalityState: 'finalized', contextJson: context });
          engine.store.setMeta(`late_open_sale:${id}`, JSON.stringify([hash, '0', String(100n * apy)]));
        }
      }
      chain.blockHashes.set(block, blockHash);
      chain.receipts.set(txHash, { transactionHash: txHash, from: OP_ADDR, to: VAULT_ADDR, blockNumber: '0x' + block.toString(16), blockHash,
        status: '0x1', logs: deloopLogs(BigInt(withdrawn) * apy, 40_000_000n, 40_000_000n, 125_000_000n, FLASH_LOOP_CONTRACTS.pendleV4, BigInt(spent) * apy) });
      await engine.recoverOnBoot(signal);
      assert.equal(engine.store.getHedge('original')?.status, 'unknown');
      assert.equal(engine.store.getPosition('late')?.closedCollateralApyRaw, String(BigInt(withdrawn) * apy));
      assert.equal(state.placed.length, 0);
      state.shortQty = '10';
      state.queryHook = req => { assert.equal(req.clientOrderId, 'original'); return { ...report(req, '10', true), status: 'filled' }; };
      if (withdrawn === 40) {
        at += 31_000;
        await engine.maintenanceTick(signal);
      } else {
        await engine.drain();
        engine = create();
        await engine.recoverOnBoot(signal);
      }
      await engine.recoverOnBoot(signal);
      assert.deepEqual(state.placed.map(o => [o.side, Number(o.quantity)]), expected ? [['buy', expected]] : []);
      assert.equal(engine.store.getPosition('late')?.hedgeQty, '10');
      assert.equal(engine.store.getPosition('late')?.unwoundHedgeQty, String(expected));
      assert.equal(engine.store.getPosition('late')?.status, 'attention');
      assert.equal(engine.store.getPosition('late')?.attentionReason, '人工待核原开空');
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('实盘已全退无对冲的 125 收回保留 25 损益，ADL 归档须原账户现场全空', async () => {
    const dir = tempDir(), state = account('4'), chain = defaultMockChain({ blockTimestampSec: now / 1000 });
    const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain), now: () => now, sleep: async () => {}, log: () => {} });
    try {
      await engine.setupWallet(BASE_WALLET);
      const zero = { ...position('zero', '0'), equityUsdc: 100, borrowSharesRaw: '0', closedCollateralApyRaw: String(100n * 10n ** 18n), realizedPnlUsdc: 125 };
      engine.store.insertPosition(zero);
      await engine.manualDeLoop({ requestId: 'zero-pnl', positionId: 'zero', confirmWallet: VAULT_ADDR, forceCloseShortOnly: true }, 'operator');
      assert.equal(engine.store.getPosition('zero')?.realizedPnlUsdc, 25);
      engine.store.insertPosition({ ...zero, id: 'adl', hedgeQty: '10', unwoundHedgeQty: '6', unwindAvgPrice: '100', status: 'attention' });
      engine.store.insertPosition(position('peer', '4'));
      const dismiss = (requestId: string) => engine.dismissPosition({ requestId, positionId: 'adl', note: '交易所账单核对完毕' }, 'operator');
      await assert.rejects(() => dismiss('peer-not-flat'), { code: 'hedge_remaining' });
      state.shortQty = '0';
      state.longQty = '1';
      await assert.rejects(() => dismiss('external-long'), { code: 'hedge_remaining' });
      state.longQty = '0';
      state.openOrders = [{ symbol: 'STRCUSDT' }];
      await assert.rejects(() => dismiss('conditional'), { code: 'hedge_remaining' });
      state.openOrders = [];
      state.accountId = 'another-uid';
      await assert.rejects(() => dismiss('wrong-uid'), /真实账户与原绑定不一致/);
      state.accountId = BINANCE_BINDING.accountId;
      engine.store.insertHedge(order('unresolved', 'peer'));
      await assert.rejects(() => dismiss('unknown-order'), { code: 'unsettled_hedges' });
      engine.store.updateHedge({ ...engine.store.getHedge('unresolved')!, status: 'canceled' });
      await dismiss('flat');
      assert.equal(engine.store.getPosition('adl')?.status, 'closed');
      assert.equal(engine.store.getPosition('adl')?.unwoundHedgeQty, '6');
      assert.equal(engine.store.getPosition('adl')?.realizedPnlUsdc, null);
      assert.equal(engine.store.getPosition('peer')?.hedgeQty, '4');
      assert.equal(JSON.parse(engine.store.getMeta('external_short_archive:adl')!).externalDifference, '4');
      assert.equal(state.placed.length, 0);
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('旧单累计 2 后查无，恢复至 4 后两次六枚目标只发 2，ADL 仍保留他仓 4', async () => {
    const dir = tempDir(), store = ApyxFlashLoopStore.openInDir(dir);
    const state = account('12'), hedger = runner(store, state);
    try {
      store.insertPosition(position('self', '10'));
      store.insertPosition(position('peer', '4'));
      store.saveHedgeAndAccruePosition({ ...order('prior', 'self'), filledQty: '2', avgPrice: '100' }, now);
      const target = () => hedger.unwindTo('self', '6', DEFAULT_FLASH_LOOP_CONFIG, signal);
      assert.equal((await target()).ok, false);
      assert.equal(store.getHedge('prior')?.status, 'unknown');
      assert.equal(state.placed.length, 0);
      state.queryHook = req => report(req, '1', true);
      assert.equal((await target()).ok, false);
      assert.equal(store.getHedge('prior')?.status, 'unknown');
      assert.equal(store.getPosition('self')?.unwoundHedgeQty, '2');
      assert.equal(state.placed.length, 0);
      state.queryHook = req => { assert.equal(req.clientOrderId, 'prior'); return report(req, '4', true); };
      state.shortQty = '7';
      await Promise.all([target(), target()]);
      assert.deepEqual(state.placed.map(o => Number(o.quantity)), [2]);
      assert.equal(store.getPosition('self')?.unwoundHedgeQty, '6');
      state.openOrders = [{ symbol: 'STRCUSDT' }];
      assert.equal((await hedger.unwindTo('self', '10', DEFAULT_FLASH_LOOP_CONFIG, signal)).ok, false);
      assert.equal(state.placed.length, 1);
      state.openOrders = [];
      await hedger.unwindTo('self', '10', DEFAULT_FLASH_LOOP_CONFIG, signal);
      assert.deepEqual(state.placed.map(o => Number(o.quantity)), [2, 1]);
      assert.equal(Number(state.shortQty), 4);
      assert.equal(store.getPosition('peer')?.unwoundHedgeQty, '0');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('零成交且无远端号的活动回执跨两次重连仍须等原单终态', async () => {
    const dir = tempDir(), state = account('10');
    let store = ApyxFlashLoopStore.openInDir(dir);
    try {
      store.insertPosition(position('self', '10'));
      store.insertHedge({ ...order('working', 'self'), ackAt: now, error: '交易所返回非终态回执，进入查证' });
      await runner(store, state).recoverUnsettledHedges(signal);
      for (let boot = 0; boot < 2; boot++) {
        store.close();
        store = ApyxFlashLoopStore.openInDir(dir);
        await runner(store, state).recoverUnsettledHedges(signal);
        assert.equal(store.getHedge('working')?.status, 'unknown');
        assert.equal(state.placed.length, 0);
      }
      state.queryHook = req => report(req, '1', true);
      await runner(store, state).recoverUnsettledHedges(signal);
      assert.equal(store.getHedge('working')?.status, 'partial');
      assert.equal(store.getPosition('self')?.unwoundHedgeQty, '1');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('首次账户快照看见客户单号，其后空快照和查无跨重启不能抹去该订单', async () => {
    const dir = tempDir(), state = account('10');
    let store = ApyxFlashLoopStore.openInDir(dir);
    try {
      store.insertPosition(position('self', '10'));
      store.insertHedge(order('seen', 'self'));
      const binance = makeFakeBinance(state);
      const read = binance.account.bind(binance);
      let visible = true;
      binance.account = async (...args) => {
        const snapshot = await read(...args);
        const openOrders = visible ? [{ symbol: 'STRCUSDT', clientOrderId: 'seen', remoteId: 'venue-22' }] : [];
        visible = false;
        return { ...snapshot, openOrders };
      };
      for (let boot = 0; boot < 2; boot++) {
        store.close();
        store = ApyxFlashLoopStore.openInDir(dir);
        const hedger = new FlashLoopStrcHedger({ store, binance, binanceBinding: BINANCE_BINDING, now: () => now, sleep: async () => {}, log: () => {} });
        await hedger.recoverUnsettledHedges(signal);
        assert.equal(store.getHedge('seen')?.remoteId, 'venue-22');
        assert.equal(store.getHedge('seen')?.status, 'unknown');
        assert.equal(state.placed.length, 0);
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('旧人工归档保留原单归属，晚到的累计成交跨两次启动只入账一次', async () => {
    const dir = tempDir(), state = account('8');
    let store = ApyxFlashLoopStore.openInDir(dir);
    try {
      for (const id of ['legacy', 'normal']) {
        store.insertPosition({ ...position(id, '10'), status: 'closed', unwoundHedgeQty: '2', unwindAvgPrice: '100',
          attentionReason: '人工核实归档：已核对', closedAt: now });
        store.insertHedge({ ...order(id + '-order', id), status: 'canceled', filledQty: '2', avgPrice: '100',
          error: id === 'legacy' ? '请求超时（随持仓人工核实归档）' : '交易所已撤销' });
      }
      for (const [id, qty, mode] of [
        ['dust', '0.010000000000000001', 'live'], ['zero', '0.010000000000000000', 'live'], ['paper', '0.010000000000000001', 'observe'],
      ] as const) {
        store.insertPosition({ ...position(id, qty), mode, status: 'closed', unwoundHedgeQty: '0.01', realizedPnlUsdc: 1, closedAt: now });
      }
      store.setMeta('reviewed_strc_archives_v1', null); // 模拟升级前尚未核过历史归档的 SQLite 库。
      for (let boot = 0; boot < 3; boot++) {
        store.close();
        store = ApyxFlashLoopStore.openInDir(dir);
        assert.equal(store.getPosition('legacy')?.status, 'attention');
        assert.equal(store.getPosition('normal')?.status, 'closed');
        assert.match(store.getPosition('dust')?.attentionReason ?? '', /净空 0\.000000000000000001 STRC/);
        assert.equal(store.getPosition('zero')?.status, 'closed');
        assert.equal(store.getPosition('paper')?.status, 'closed');
        if (boot > 0) state.queryHook = req => { assert.equal(req.clientOrderId, 'legacy-order'); return report(req, '4', true); };
        await runner(store, state).recoverUnsettledHedges(signal);
        assert.equal(store.getHedge('legacy-order')?.status, boot === 0 ? 'unknown' : 'partial');
        assert.equal(store.getPosition('legacy')?.unwoundHedgeQty, boot === 0 ? '2' : '4');
        assert.equal(store.getHedge('normal-order')?.status, 'canceled');
        assert.equal(state.placed.length, 0);
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('开空回报恢复联网后由下一轮巡检核清，重叠巡检只入账一次', async () => {
    const dir = tempDir(), state = account('0');
    let at = now, queries = 0;
    const binance = makeFakeBinance(state);
    const engine = new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now: at }),
      binance, binanceBinding: BINANCE_BINDING, now: () => at, sleep: async () => {}, log: () => {} });
    try {
      engine.store.insertPosition({ ...position('offline', '0'), status: 'hedging' });
      engine.store.insertHedge({ ...order('opening', 'offline'), role: 'hedge', side: 'sell', reduceOnly: false, remoteId: 'remote-opening' });
      state.accountError = () => new Error('暂时掉线');
      await engine.recoverOnBoot(signal);
      assert.equal(engine.store.getHedge('opening')?.status, 'unknown');
      delete state.accountError;
      state.shortQty = '2';
      state.queryHook = req => { queries++; return report(req, '2', true); };
      at += 31_000;
      await Promise.all([engine.maintenanceTick(signal), engine.maintenanceTick(signal)]);
      assert.equal(engine.store.getPosition('offline')?.hedgeQty, '2');
      assert.equal(engine.store.getPosition('offline')?.status, 'attention');
      assert.equal(engine.store.getHedge('opening')?.status, 'partial');
      assert.equal(queries, 1);
      assert.equal(state.placed.length, 0);
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('人工仅平空在首笔成交 3 后重启，原无 ID 请求只补本仓 7，第二仓及观察仓保留', async () => {
    const dir = tempDir(), state = account('10');
    const chain = defaultMockChain({ blockTimestampSec: now / 1000, collateralApy: 300n * 10n ** 18n });
    const create = () => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance: makeFakeBinance(state), binanceBinding: BINANCE_BINDING, createRpcClient: () => makeFakeRpc(chain),
      now: () => now, sleep: async () => {}, log: () => {} });
    let engine = create();
    const input = { requestId: 'implicit-manual', confirmWallet: VAULT_ADDR, forceCloseShortOnly: true };
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition(position('first', '10'));
      engine.store.insertPosition({ ...position('simulation', '8'), mode: 'observe', binanceAccountKey: null });
      engine.store.insertPosition({ ...position('other-account', '8'), binanceAccountKey: 'other-account' });
      engine.store.insertPosition(position('never-hedged', '0'));
      await engine.manualDeLoop({ ...input, requestId: 'empty', positionId: 'never-hedged' }, 'operator');
      assert.equal(engine.store.getPosition('never-hedged')?.status, 'hedged');
      assert.equal(engine.store.getMeta('manual_short_close:never-hedged'), null);
      state.placeHook = req => {
        state.shortQty = '7';
        (engine as unknown as { ioStopCtrl: AbortController }).ioStopCtrl.abort();
        return report(req, '3', true);
      };
      engine.store.saveCommand = () => { throw new Error('连接关闭，命令响应未保存'); };
      await assert.rejects(() => engine.manualDeLoop(input, 'operator'), /命令响应未保存/);
      assert.equal(engine.store.getPosition('first')?.unwoundHedgeQty, '3');
      await engine.drain();
      engine = create();
      delete state.placeHook;
      engine.store.insertPosition(position('second', '4'));
      state.shortQty = '11';
      await engine.recoverOnBoot(signal);
      const held = engine.store.getPosition('first')!;
      assert.equal(held.status, 'attention');
      assert.match(held.attentionReason!, /净空 7 STRC/);
      assert.equal(state.placed.length, 1);
      await assert.rejects(() => engine.manualDeLoop({ ...input, requestId: 'ambiguous' }, 'operator'), { code: 'position_required' });
      await assert.rejects(() => engine.manualDeLoop({ ...input, requestId: 'wrong-mode', confirmWallet: 'observe', positionId: 'first' }, 'operator'), { code: 'wallet_mismatch' });
      await engine.manualDeLoop(input, 'operator');
      await engine.manualDeLoop(input, 'operator');
      await engine.recoverOnBoot(signal);
      const attemptOpen = await (engine as unknown as { hedger: FlashLoopStrcHedger }).hedger.hedgePosition('first', DEFAULT_FLASH_LOOP_CONFIG, signal);
      assert.equal(attemptOpen.ok, false);
      assert.deepEqual(state.placed.map(o => [o.side, Number(o.quantity)]), [['buy', 10], ['buy', 7]]);
      assert.equal(Number(state.shortQty), 4);
      assert.equal(engine.store.getPosition('first')?.unwoundHedgeQty, '10');
      for (const id of ['second', 'simulation', 'other-account']) assert.equal(engine.store.getPosition(id)?.unwoundHedgeQty, '0');
    } finally { await engine.drain(); rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('旧实例退出保留新代次占用，排队和即将发送的开空都要核对当前持仓', async () => {
    const firstDir = tempDir(), secondDir = tempDir(), state = account('0');
    const binance = makeFakeBinance(state), coordinator = createApyxL205Coordinator();
    const create = (dir: string) => new ApyxFlashLoopEngine({ dataDir: dir, getMonitorSnapshot: () => makeSnapshot({ now }),
      binance, binanceBinding: BINANCE_BINDING, l205Coordinator: coordinator, now: () => now, sleep: async () => {}, log: () => {} });
    const old = create(firstDir), current = create(secondDir);
    try {
      const claim = coordinator.beginActivation('flash_loop', BINANCE_ACCOUNT_KEY);
      assert.ok(claim.ok);
      assert.equal(coordinator.commitActivation('flash_loop', BINANCE_ACCOUNT_KEY, claim.token).ok, true);
      old.close();
      assert.equal(coordinator.busySymbols().has('STRCUSDT'), true);
      const hedger = (current as unknown as { hedger: FlashLoopStrcHedger }).hedger;
      current.store.insertPosition({ ...position('queued', '0'), status: 'hedging' });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const peer = coordinator.enqueueHedge(BINANCE_ACCOUNT_KEY, 'cow', () => gate);
      const queued = hedger.hedgePosition('queued', DEFAULT_FLASH_LOOP_CONFIG, signal);
      current.store.updatePosition({ ...current.store.getPosition('queued')!, status: 'attention' });
      try {
        await assert.rejects(() => current.dismissPosition({ requestId: 'while-queued', positionId: 'queued' }, 'operator'), { code: 'hedge_inflight' });
      } finally { release(); }
      await peer;
      assert.equal((await queued).ok, false);
      assert.equal(state.placed.length, 0);
      current.store.updatePosition({ ...current.store.getPosition('queued')!, status: 'hedging' });
      const place = binance.place.bind(binance);
      binance.place = (...args) => {
        current.store.updatePosition({ ...current.store.getPosition('queued')!, status: 'closed', closedAt: now });
        return place(...args);
      };
      assert.equal((await hedger.hedgePosition('queued', DEFAULT_FLASH_LOOP_CONFIG, signal)).ok, false);
      assert.equal(current.store.getPosition('queued')?.status, 'closed');
      assert.equal(state.placed.length, 0);
    } finally {
      old.close(); current.close();
      rmSync(firstDir, { recursive: true, force: true }); rmSync(secondDir, { recursive: true, force: true });
    }
  });
});

// 金库离线替身只消费真正签发给 Builder 的 calldata。以路由返回前后余额差模拟最少实收检查。
function checkSignedOpenFloor(calls: Array<{ body: Record<string, unknown> }>, priceRaw: bigint, floorPriceRaw: bigint) {
  const params = calls.at(-1)!.body.params as Array<{ txs: string[] }>;
  const tx = Transaction.from(params[0]!.txs[0]!);
  assert.equal(tx.to?.toLowerCase(), VAULT_ADDR);
  const vault = new Interface(['function executeFlashLoop(uint256,uint256,uint256,address,bytes,uint256)']);
  const [equity, flash, minOut] = vault.decodeFunctionData('executeFlashLoop', tx.data) as unknown as [bigint, bigint, bigint];
  const spend = equity + flash;
  const wad = 10n ** 18n;
  const expected = spend * wad / priceRaw;
  const routeMin = expected * 9920n / 10_000n;
  const floor = (spend * wad + floorPriceRaw - 1n) / floorPriceRaw;
  assert.ok(routeMin < floor - 1n && floor <= expected);
  assert.equal(minOut, floor);
  const settle = (before: bigint, after: bigint) => {
    if (after - before < minOut) throw new Error('minColOut');
    return after - before;
  };
  assert.throws(() => settle(wad, wad + floor - 1n), /minColOut/);
  assert.equal(settle(wad, wad + floor), floor);
  return { flash, minOut };
}

test('R3 动态折价阶梯入场：渐进负债解锁、休市双口径防震荡、0ms本地与路由大单滑点降档、vaultMaxLtvBps硬钳制及MEV-Share/manual/quotePreview行为', async () => {
  const ladder = [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']];
  // 辅助函数：构造按 USDC srcAmount / apyUSD closeAmount 动态计算输出的 Mock 路由 + Builder
  const makeDynamicFetch = (opts: {
    getOpenPriceUsdcPerApy: (usdcInRaw: bigint, router?: 'paraswap' | 'pendle') => number;
    getExactOut18?: (usdcInRaw: bigint) => bigint | undefined;
    afterOpenQuote?: () => Promise<void>;
    builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }>;
    paraswapCalls?: bigint[];
  }): typeof fetch => {
    const baseFetch = makeRouterAndBuilderFetch({
      paraswapOpenOut: 1n,
      pendleOpenOut: 1n,
      paraswapCloseOut: 1n,
      pendleCloseOut: 1n,
      builderCalls: opts.builderCalls,
    });
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const parsed = new URL(url);
        const srcToken = parsed.searchParams.get('srcToken')?.toLowerCase();
        const amtRaw = BigInt(parsed.searchParams.get('amount') ?? '0');
        if (srcToken === APYX_CONTRACTS.usdc.toLowerCase()) {
          opts.paraswapCalls?.push(amtRaw);
          const priceUsdcPerApy = opts.getOpenPriceUsdcPerApy(amtRaw, 'paraswap');
          const price6 = BigInt(Math.max(1, Math.round(priceUsdcPerApy * 1_000_000)));
          const destOut18 = opts.getExactOut18?.(amtRaw) ?? (amtRaw * 10n ** 18n) / price6;
          if (opts.afterOpenQuote) await opts.afterOpenQuote();
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: destOut18.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '700000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const closeOut6 = (amtRaw * 1_200_000n) / 10n ** 18n;
        return new Response(JSON.stringify({
          priceRoute: {
            destAmount: closeOut6.toString(),
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
            tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
            gasCost: '700000',
            bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('https://api-v2.pendle.finance/core/v3/sdk/1/convert')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: Array<{ token?: string; amount?: string }> };
        const srcToken = body.inputs?.[0]?.token?.toLowerCase();
        const amtRaw = BigInt(body.inputs?.[0]?.amount ?? '0');
        if (srcToken === APYX_CONTRACTS.usdc.toLowerCase()) {
          const priceUsdcPerApy = opts.getOpenPriceUsdcPerApy(amtRaw, 'pendle') * 1.03; // 比 ParaSwap 差 3%，确保选 ParaSwap
          const price6 = BigInt(Math.max(1, Math.round(priceUsdcPerApy * 1_000_000)));
          const destOut18 = (amtRaw * 10n ** 18n) / price6;
          return new Response(JSON.stringify({
            action: 'pendle-swap',
            routes: [{
              tx: {
                to: FLASH_LOOP_CONTRACTS.pendleV4,
                data: encodeMockPendleSwapTokens({
                  tokenIn: APYX_CONTRACTS.usdc,
                  tokenOut: APYX_CONTRACTS.apyUsd,
                  amountIn: amtRaw,
                  minOut: destOut18,
                }),
                value: '0',
              },
              outputs: [{ token: APYX_CONTRACTS.apyUsd, amount: destOut18.toString() }],
            }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return baseFetch(input, init);
    }) as typeof fetch;
  };

  // (a) 渐进式负债解锁（9% 命中 0 档 50% 上限 -> ladder_rung_cap_reached 静默拦截 -> 10.8% 升入 1 档 80%/70% LTV）与 vaultMaxLtvBps=6800 硬钳制
  {
    const dir = makeTempDir('apyx-fl-ladder-a-');
    let nowMs = 1_840_000_000_000;
    const crAtMs = nowMs - 100_000;
    const blk = 27_100_000;
    // 距第一档上限还差 0.01 USDC，单靠份额取整余量仍可借，计入未结利息后已超过上限。
    const debt50Pct = 25_000n * 1_000_000n - 10_000n;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      crUpdatedAtSec: BigInt(Math.floor(crAtMs / 1000)),
      operatorNonce: 10,
      debtUsdc: debt50Pct,
      borrowShares: debt50Pct * 1_000_000n,
      collateralApy: 35_000n * 10n ** 18n,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxLtvBps: 7_600,
        emergencyLtvBps: 7_800,
        maxTotalDebt: 100_000n * 1_000_000n,
        maxDebtIncreasePerTx: 100_000n * 1_000_000n,
        maxEquityPerTx: 50_000n * 1_000_000n,
      },
      usdcBalance: 50_000n * 1_000_000n,
      remainingEquityBudget: 100_000n * 1_000_000n,
    });
    // 0.9135 * 1.43 = 1.306305 vs NAV 1.4355 -> discount = 9.00% (命中 Rung 0: min=8%, maxShare=50%, targetLtv=65%)
    let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.9135, apxSell: 0.91 });
    const lastUpdate = nowMs - 3_600_000;
    chain.morphoMarket!.lastUpdate = BigInt(lastUpdate / 1_000);
    snap.morpho.markets[0]!.lastUpdate = lastUpdate;
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const paraswapCalls: bigint[] = [];
    let currentOpenPrice = 1.306305; // 9% discount
    let quoteDelay = 0;
    let simulationDelay = 0;
    let simulationCount = 0;
    let afterQuote: (() => Promise<void>) | undefined;
    let afterSimulation: (() => Promise<void>) | undefined;
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => {
        const rpc = makeFakeRpc(chain);
        return { ...rpc, async batch(calls) {
          const result = await rpc.batch(calls);
          if (calls.some(call => call.method === 'eth_estimateGas')) {
            simulationCount++;
            nowMs += simulationDelay;
            if (afterSimulation) await afterSimulation();
          }
          return result;
        } };
      },
      fetchImpl: makeDynamicFetch({ getOpenPriceUsdcPerApy: (_input, router) => {
        if (router === 'paraswap') nowMs += quoteDelay;
        return currentOpenPrice;
      }, afterOpenQuote: async () => { await afterQuote?.(); }, builderCalls, paraswapCalls }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'ladder-a-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_FLASH_LOOP_CONFIG,
          discountLadderEnabled: true,
          discountLadder: ladder,
          maxTotalDebtUsdc: 50_000,
          equityPerTradeUsdc: 2_000,
          emergencyDeLoopLtvPct: 78,
          builderEndpoints: ['https://relay.flashbots.net'],
          rpcUrls: ['http://127.0.0.1:8545'],
        },
      }, 'sess-ladder-a');
      await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);

      const started = await engine.start({
        requestId: 'ladder-a-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-ladder-a');
      assert.equal(started.status, 'running');
      (engine as unknown as { stopBlockWatcher(): void }).stopBlockWatcher();
      await (engine as unknown as { blockEvalInFlight: Promise<void> | null }).blockEvalInFlight;

      // 1) 9% 折价命中第 0 档（50% = 25,000 USDC），计息后达上限，静默拦截，零路由请求。
      const ctxRung0 = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): Record<string, unknown> }).deriveMarketContext(snap, 100);
      const accruedDebt = ctxRung0.accruedDebtRaw as bigint;
      assert.ok(accruedDebt > 25_000n * 1_000_000n);
      assert.equal(ctxRung0.activeLadderRungIndex, 0);
      assert.equal(ctxRung0.realAnchorLtvCapBps, 6_500);
      assert.equal(ctxRung0.vaultMaxLtvClamped, false);
      const gateRung0 = (engine as unknown as {
        checkOpenSafetyGates(s: ApyxSnapshotView, sf: boolean, c: unknown, t: number, o: { checkOpportunity: boolean }): { ok: boolean; code?: string; silent?: boolean };
      }).checkOpenSafetyGates(snap, true, ctxRung0, nowMs, { checkOpportunity: true });
      assert.equal(gateRung0.ok, false);
      assert.equal(gateRung0.code, 'ladder_rung_cap_reached');
      assert.equal(gateRung0.silent, true);
      assert.equal(paraswapCalls.length, 0);

      // 2) 折价升至 10.8% -> 命中第 1 档（80% = 40,000 USDC, 70% LTV），剩余负债空间 15,000 USDC -> 允许 quotePreview & evaluateBlock 开仓
      snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.89543, apxSell: 0.892 });
      snap.morpho.markets[0]!.lastUpdate = lastUpdate;
      currentOpenPrice = 1.280466; // 10.8% discount
      const prev1 = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
      assert.equal(prev1.ok, true);
      assert.equal(prev1.sizing?.targetOracleLtvCapBps, 7_000, '第 1 档 quotePreview 目标 LTV 应为 7000 bps');
      const budgetedDebt = BigInt(prev1.sizing!.projectedDebtUsdc6) - BigInt(prev1.sizing!.flashAmountUsdc6);
      assert.ok(budgetedDebt > accruedDebt, '开仓预览须预留目标块打包窗口的利息');
      assert.equal(engine.stateView().anchor.activeLadderRungIndex, 1);
      assert.equal(engine.stateView().anchor.activeLadderMaxDebtSharePct, 80);

      assert.ok(paraswapCalls.length >= 1);
      const sentBefore = builderCalls.length;
      currentOpenPrice = 1.285; // 报价仍在 10% 档，按 80 bps 滑点最坏会掉到仅余 50% 额度的 8% 档。
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 1, new AbortController().signal,
      );
      assert.ok(builderCalls.length > sentBefore, '命中第 1 档且有负债余量时应发出开仓交易');
      const liveSizing = engine.stateView().latestQuote!.sizing!;
      assert.equal(BigInt(liveSizing.projectedDebtUsdc6) - BigInt(liveSizing.flashAmountUsdc6), budgetedDebt);
      const openedTx = engine.stateView().recentTxs.find(t => t.kind === 'open')!;
      assert.ok(openedTx && (openedTx.debtDeltaUsdc ?? 0) > 0);
      const savedOpen = JSON.parse(engine.store.getTx(openedTx.id)!.contextJson!);
      assert.equal(savedOpen.preDebtUsdcRaw, debt50Pct.toString());
      const signedOpen = checkSignedOpenFloor(builderCalls, 1_285_000n, 1_291_950n);
      assert.equal(savedOpen.minApyOutRaw, signedOpen.minOut.toString());
      assert.ok(budgetedDebt + signedOpen.flash > 25_000_000_000n && budgetedDebt + signedOpen.flash <= 40_000_000_000n);

      // 清理 inflight 并检查第 2 档受合约 maxLtvBps=6800 硬钳制
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      chain.guardConfig.maxLtvBps = 6_800;
      chain.guardConfig.emergencyLtvBps = 7_800;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      // 13.0% 折价 -> 命中 Rung 2 (75% = 7500 bps > 合约 6800 bps)
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 2, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.873346, apxSell: 0.87 });
      currentOpenPrice = 1.248885;
      const prev2 = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
      assert.equal(prev2.ok, true);
      assert.equal(prev2.sizing?.targetOracleLtvCapBps, 6_800, '第 2 档 75% 必须被合约 vaultMaxLtvBps=6800 严格钳制');
      assert.equal(engine.stateView().anchor.vaultMaxLtvClamped, true, 'anchor.vaultMaxLtvClamped 必须置 true');
      assert.equal(engine.stateView().anchor.realAnchorLtvCapBps, 6_800);

      // 当前块刚结息，按上限附近的存量负债规划。等待超出预留窗口时，询价后和模拟后都不能继续发送。
      const exec = engine as unknown as {
        deriveMarketContext(s: ApyxSnapshotView, p: number): unknown;
        executeOpenLoop(p: Record<string, unknown>): Promise<unknown>;
        refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean>;
      };
      chain.debtUsdc = 24_900_000_000n;
      chain.borrowShares = chain.debtUsdc * 1_000_000n;
      currentOpenPrice = 1.306305;
      for (const delayedStep of ['quote', 'simulation'] as const) {
        nowMs += 30_000;
        chain.blockTimestampSec = Math.floor(nowMs / 1000);
        chain.morphoMarket!.lastUpdate = BigInt(chain.blockTimestampSec);
        snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.9135, apxSell: 0.91 });
        snap.morpho.markets[0]!.lastUpdate = nowMs;
        snap.morpho.markets[0]!.borrowRatePerSecondRaw = '3000000000';
        await exec.refreshWalletOnchainState(new AbortController().signal, true);
        const preview = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
        assert.ok(preview.sizing?.ok);
        assert.ok(BigInt(preview.sizing.flashAmountUsdc6) < 100_000_000n - 2n);
        const sent = builderCalls.length;
        const simulations = simulationCount;
        quoteDelay = delayedStep === 'quote' ? 24_000 : 0;
        simulationDelay = delayedStep === 'simulation' ? 24_000 : 0;
        await assert.rejects(() => exec.executeOpenLoop({
          blockNumber: blk, snap, ctx: exec.deriveMarketContext(snap, 100),
          routerPreference: 'auto', equityUsdc: 2_000, expectedEpoch: 1, expectedSessionId: started.sessionId,
          signal: new AbortController().signal, manual: false,
        }), /打包窗口/);
        assert.equal(simulationCount - simulations, delayedStep === 'quote' ? 0 : 1);
        assert.equal(builderCalls.length, sent);
        quoteDelay = 0;
        simulationDelay = 0;
      }

      const refresh = async () => {
        await exec.refreshWalletOnchainState(new AbortController().signal, true);
      };
      const runOpen = (ctx = exec.deriveMarketContext(snap, 100)) => exec.executeOpenLoop({
        blockNumber: chain.blockNumber, snap, ctx, routerPreference: 'auto', equityUsdc: 2_000,
        expectedEpoch: 1, expectedSessionId: started.sessionId, signal: new AbortController().signal, manual: false,
      });
      // 预模拟时 CR 或汇率变动。原交易编码的 minOut 只能保住旧 NAV 的 10% 档，不能沿用其 4 万额度。
      const savedSnap = snap;
      chain.debtUsdc = 26_000_000_000n;
      chain.borrowShares = chain.debtUsdc * 1_000_000n;
      currentOpenPrice = 1.285;
      const daytime = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45,
        apyInApx: 1.43, apxBuy: 0.89543, apxSell: 0.892 });
      for (const change of ['cr', 'vaultRate', 'invalidAnchor', 'rateUp', 'offHours'] as const) {
        snap = daytime;
        chain.crUpdatedAtSec = BigInt(crAtMs / 1000);
        if (change === 'offHours') {
          // 35,000 × 1.45 × 0.99 × 64%。10% 档日盘可以加仓，休市上限为 63%。
          chain.debtUsdc = 32_155_200_000n;
          chain.borrowShares = chain.debtUsdc * 1_000_000n;
          chain.ltvBps = 6400n;
        }
        chain.cr = 99_000_000n;
        chain.vaultRate = 1_450_000_000_000_000_000n;
        await refresh();
        const sent = builderCalls.length, simulations = simulationCount;
        afterSimulation = async () => {
          if (change === 'cr') chain.cr = 98_000_000n;
          else if (change === 'invalidAnchor') chain.cr = 10_000_000n;
          else if (change === 'rateUp') chain.vaultRate = 1_460_000_000_000_000_000n;
          else if (change === 'offHours') {
            const updated = nowMs - 3 * 3_600_000;
            chain.crUpdatedAtSec = BigInt(updated / 1000);
            snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: updated, cappedCr: 0.99,
              cappedCrOffHours: true, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.89543, apxSell: 0.892 });
          }
          else chain.vaultRate = 1_440_000_000_000_000_000n;
          await refresh();
          if (change === 'offHours') {
            const ctx = exec.deriveMarketContext(snap, 100) as typeof ctxRung0;
            assert.equal(ctx.offHours, true);
            assert.equal(ctx.effectiveAnchorCr, 0.99);
            assert.equal(ctx.realAnchorLtvCapBps, 6300);
            assert.equal(ctx.projectedLtvPct, 64);
          }
        };
        const rejection = change === 'invalidAnchor' ? /签名前缺少有效的净值锚/
          : change === 'rateUp' || change === 'offHours' ? /签名前.*预检基准已变化/ : /签名前.*折价/;
        await assert.rejects(() => runOpen(), rejection);
        assert.equal(simulationCount, simulations + 1);
        assert.equal(builderCalls.length, sent);
        assert.equal(engine.store.listPendingExecTxs('live').length, 0);
        afterSimulation = undefined;
      }
      snap = savedSnap;
      chain.cr = 99_000_000n;
      chain.crUpdatedAtSec = BigInt(crAtMs / 1000);
      chain.ltvBps = 0n;
      chain.vaultRate = 1_450_000_000_000_000_000n;

      // 配置 5 万、金库 10 万时首档可借到 2.5 万，降为 4 万后首档限额只有 2 万。
      chain.debtUsdc = 19_000_000_000n;
      chain.borrowShares = chain.debtUsdc * 1_000_000n;
      currentOpenPrice = 1.306305;
      for (const step of ['simulation', 'quote', 'queued', 'position'] as const) {
        chain.guardConfig.maxTotalDebt = 100_000_000_000n;
        await refresh();
        const initial = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
        assert.ok(initial.sizing?.ok && BigInt(initial.sizing.projectedDebtUsdc6) > 20_000_000_000n);
        const before = builderCalls.length;
        const simulations = simulationCount;
        const captured = exec.deriveMarketContext(snap, 100);
        const change = async () => {
          if (step === 'position') chain.borrowShares += 1n;
          else chain.guardConfig.maxTotalDebt = 40_000_000_000n;
          await refresh();
        };
        if (step === 'queued') await change();
        if (step === 'quote') afterQuote = change;
        if (step === 'simulation' || step === 'position') afterSimulation = change;
        await assert.rejects(() => runOpen(captured), /金库仓位或开仓限额已变化/);
        assert.equal(simulationCount - simulations, step === 'simulation' || step === 'position' ? 1 : 0);
        assert.equal(builderCalls.length, before);
        assert.equal(engine.store.listPendingExecTxs('live').length, 0);
        afterQuote = undefined;
        afterSimulation = undefined;
      }
      // 下一轮按新限额重新规划。仅刷新块高、值相同，交易应继续。
      chain.guardConfig.maxTotalDebt = 40_000_000_000n;
      await refresh();
      afterQuote = async () => { chain.blockNumber++; await refresh(); };
      const beforeRefresh = builderCalls.length;
      await runOpen();
      assert.ok(builderCalls.length > beforeRefresh);
      const newPlan = engine.stateView().latestQuote!.sizing!;
      assert.ok(BigInt(newPlan.projectedDebtUsdc6) + 2n <= 20_000_000_000n);
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // (b) 休市双口径防开平震荡：现货回落至 0 档 (58%)，老仓 67.5% <= maxHold(68%) 不误减仓且 Keeper 不误报警，同时拒绝对 0 档加仓，升至 69% > 68% 立即报警+减仓
  {
    const dir = makeTempDir('apyx-fl-ladder-b-');
    let nowMs = 1_841_000_000_000;
    const weekendCrAtMs = nowMs - 4 * 3_600_000;
    const blk = 27_200_000;
    // col = 10,000 apyUSD * 1.4355 = 14,355 USDC；debt = 9,689 USDC => LTV = 67.4956% (> 58%, < 68%)
    const col0 = 10_000n * 10n ** 18n;
    const debt0 = 9_689n * 1_000_000n;
    const shares0 = 9_689n * 1_000_000n * 1_000_000n;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      crUpdatedAtSec: BigInt(Math.floor(weekendCrAtMs / 1000)),
      operatorNonce: 20,
      collateralApy: col0,
      debtUsdc: debt0,
      borrowShares: shares0,
      ltvBps: 6_750n,
      healthFactor1e4: 13_555n,
      usdcBalance: 5_000n * 1_000_000n,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxLtvBps: 7_600,
        emergencyLtvBps: 7_800,
        maxTotalDebt: 100_000n * 1_000_000n,
      },
    });
    // 9.0% spot discount -> 命中 Rung 0 (offHours=58%)，但全阶梯最高 offHoursHoldMaxSafeLtvPct=68%
    let snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: weekendCrAtMs,
      cappedCrSampleFresh: true,
      cappedCrState: 'off_hours',
      strcOracleUsd: 100,
      strcMark: 100,
      vaultRate: 1.45,
      apyInApx: 1.43,
      apxBuy: 0.9135,
      apxSell: 0.91,
    });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '10.00', longQty: '0', openOrders: [], placed: [] };
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const alerts: Array<{ category: string; text: string }> = [];
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeDynamicFetch({ getOpenPriceUsdcPerApy: () => 1.306305, builderCalls }),
      now: () => nowMs,
      sleep: async () => undefined,
      onAlert: (category, text) => alerts.push({ category, text }),
      log: () => undefined,
    });
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'ladder-b-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_FLASH_LOOP_CONFIG,
          discountLadderEnabled: true,
          discountLadder: ladder,
          maxTotalDebtUsdc: 50_000,
          emergencyDeLoopLtvPct: 78,
          builderEndpoints: ['https://relay.flashbots.net'],
          rpcUrls: ['http://127.0.0.1:8545'],
        },
      }, 'sess-ladder-b');
      engine.store.insertPosition({
        id: 'pos-ladder-hold',
        mode: 'live',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        equityUsdc: 4_666,
        debtUsdc: 9_689,
        collateralApy: 10_000,
        equityUsdcRaw: (4_666n * 1_000_000n).toString(),
        debtUsdcRaw: debt0.toString(),
        collateralApyRaw: col0.toString(),
        borrowSharesRaw: shares0.toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.24,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: '1450000000000000000',
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'c1'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '10.00',
        hedgeQty: '10.00',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100.00',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
        closedAt: null,
      });
      const started = await engine.start({
        requestId: 'ladder-b-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-ladder-b');
      (engine as unknown as { stopBlockWatcher(): void }).stopBlockWatcher();
      chain.usdcBalance = 0n;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
      const ctxHold = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): Record<string, unknown> }).deriveMarketContext(snap, 100);
      assert.equal(ctxHold.offHours, true);
      assert.equal(ctxHold.realAnchorLtvCapBps, 5_800, '休市新开仓口径应为当前 0 档 5800 bps');
      assert.equal(ctxHold.offHoursHoldMaxSafeLtvPct, 68, '休市存量持仓放宽口径应为全阶梯最高 68%');

      // Open gate MUST reject new 0-rung open because projectedLtv (~67.5%) >= 58%
      const openGate = (engine as unknown as {
        checkOpenSafetyGates(s: ApyxSnapshotView, sf: boolean, c: unknown, t: number, o: { checkOpportunity: boolean }): { ok: boolean; code?: string };
      }).checkOpenSafetyGates(snap, true, ctxHold, nowMs, { checkOpportunity: false });
      assert.equal(openGate.ok, false);
      assert.equal(openGate.code, 'off_hours_ltv_exceeded');

      // Exit + Keeper MUST hold quietly without deloop or alert while 67.5% <= 68%
      const txBefore = engine.stateView().recentTxs.length;
      const alertCountBefore = alerts.length;
      await (engine as unknown as { evaluateActivePositionExits(b: number, c: unknown, sig: AbortSignal, e: number, sid: string | null): Promise<void> }).evaluateActivePositionExits(
        blk, ctxHold, new AbortController().signal, (engine as unknown as { controlEpoch: number }).controlEpoch, started.sessionId,
      );
      await (engine as unknown as { runHealthFactorKeeper(sig: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(engine.stateView().recentTxs.length, txBefore, '67.5% <= 68% 时绝不可在现货回落至 0 档后误触发减仓');
      assert.equal(alerts.length, alertCountBefore, '67.5% <= 68% 时 Keeper 不得误发 LTV 告警');

      // Now push debt above 68% (9,905 / 14,355 = 69.00%) -> Keeper MUST alert AND evaluateActivePositionExits MUST deloop!
      chain.debtUsdc = 9_905n * 1_000_000n;
      chain.borrowShares = 9_905n * 1_000_000n * 1_000_000n;
      chain.ltvBps = 6_900n;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const ctxOver = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): Record<string, unknown> }).deriveMarketContext(snap, 100);
      await (engine as unknown as { runHealthFactorKeeper(sig: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.ok(alerts.some(a => a.text.includes('健康因子预警') && a.text.includes('69.00%')), '超过全阶梯持仓休市安全阈值 68% 后 Keeper 必须发出警告');
      await (engine as unknown as { evaluateActivePositionExits(b: number, c: unknown, sig: AbortSignal, e: number, sid: string | null): Promise<void> }).evaluateActivePositionExits(
        blk + 1, ctxOver, new AbortController().signal, (engine as unknown as { controlEpoch: number }).controlEpoch, started.sessionId,
      );
      assert.ok(engine.stateView().recentTxs.some(t => t.kind === 'deloop' && t.status === 'inflight'), '超过 68% 后必须执行去杠杆减仓');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // (c) 大单滑点降档（1: 外部路由实际报价滑落至 10.8% -> 放弃 Rung 2 75% LTV，按 Rung 1 70% LTV 重算重报；若降档后已有债务超 80% 则拒绝；2: 0ms 本地 Curve 池大单滑落至 Rung 1 时自动在 0ms 内回落 Rung 1 成单）+ MEV-Share / manual / quotePreview
  {
    const dir = makeTempDir('apyx-fl-ladder-c-');
    let nowMs = 1_842_000_000_000;
    const crAtMs = nowMs - 100_000;
    const blk = 27_300_000;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      crUpdatedAtSec: BigInt(Math.floor(crAtMs / 1000)),
      operatorNonce: 30,
      debtUsdc: 0n,
      borrowShares: 0n,
      collateralApy: 0n,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxLtvBps: 7_600,
        emergencyLtvBps: 7_800,
        maxTotalDebt: 100_000n * 1_000_000n,
        maxDebtIncreasePerTx: 100_000n * 1_000_000n,
        maxEquityPerTx: 50_000n * 1_000_000n,
      },
      usdcBalance: 50_000n * 1_000_000n,
      remainingEquityBudget: 100_000n * 1_000_000n,
    });
    // 先以低于首档折价（~3%）启动实盘并停掉后台轮询，防止 watcher 首拍与确定性分块测试竞争
    let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.96, apxSell: 0.955 });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const paraswapAmounts: bigint[] = [];
    let forceCloseDiscountPct: number | null = null;
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeDynamicFetch({
        getOpenPriceUsdcPerApy: (usdcInRaw) => {
          if (forceCloseDiscountPct !== null) {
            return 1.4355 * (1 - forceCloseDiscountPct / 100);
          }
          // 所有实际路由报价只给 10.8% 折价 (< Rung 2 12% 门槛，但 >= Rung 1 10% 门槛)，从而迫使从 Rung 2 顺延到 Rung 1 重算重报
          void usdcInRaw;
          return 1.280466;
        },
        getExactOut18: amount => forceCloseDiscountPct === 12 ? amount * 10n ** 18n / 1_263_240n - 1n : undefined,
        builderCalls,
        paraswapCalls: paraswapAmounts,
      }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'ladder-c-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_FLASH_LOOP_CONFIG,
          discountLadderEnabled: true,
          discountLadder: ladder,
          maxTotalDebtUsdc: 50_000,
          equityPerTradeUsdc: 2_000,
          emergencyDeLoopLtvPct: 78,
          cooldownSec: 12,
          mevShareEnabled: true,
          builderEndpoints: ['https://relay.flashbots.net'],
          rpcUrls: ['http://127.0.0.1:8545'],
        },
      }, 'sess-ladder-c');
      await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const started = await engine.start({
        requestId: 'ladder-c-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-ladder-c');
      (engine as unknown as { stopBlockWatcher(): void }).stopBlockWatcher();
      // 切至 13% 折价 -> 匹配 Rung 2 (75% LTV)，但外部路由给出 10.8% 折价，迫使从 Rung 2 降档至 Rung 1 (70% LTV)
      snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.873346, apxSell: 0.87 });

      // 1) 路由报价滑出 Rung 2 (12%) 落入 Rung 1 (10.8%) -> 必须两次报价（第 1 次按 75% LTV，第 2 次降档按 70% LTV，第 2 次金额严格更小！）
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 1, new AbortController().signal,
      );
      assert.equal(paraswapAmounts.length, 2, '从 Rung 2 滑点降档到 Rung 1 必须严格发起 2 次路由报价重算');
      assert.ok(paraswapAmounts[1]! < paraswapAmounts[0]!, `降档后 70% LTV 借款总规模 (${paraswapAmounts[1]}) 必须严格小于 Rung 2 75% LTV (${paraswapAmounts[0]})`);
      const stepDownTx = engine.stateView().recentTxs.find(t => t.kind === 'open')!;
      assert.ok(stepDownTx && (stepDownTx.debtDeltaUsdc ?? 0) > 0, '降档到 Rung 1 后应成功发送开仓交易');

      // 报价比 12% 档要求少 1 wei，显示价格与达标相同，但须降到 80% 债务上限并拒绝已有 85% 债务的加仓。
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      chain.debtUsdc = 42_500n * 1_000_000n; // 85% of 50,000
      forceCloseDiscountPct = 12;
      chain.borrowShares = chain.debtUsdc * 1_000_000n;
      chain.collateralApy = 60_000n * 10n ** 18n;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const builderCountBeforeCapReject = builderCalls.length;
      await assert.rejects(
        () => (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
          blk + 2, new AbortController().signal,
        ),
        (err: unknown) => (err as { code?: string })?.code === 'sizing_rejected',
      );
      assert.equal(builderCalls.length, builderCountBeforeCapReject, '当前债务 85% 已超 Rung 1 80% 上限时，绝不可向下越档成单');

      // 2) 若路由最终滑落到 7.5% (< 最低 Rung 0 8% 门槛)，必须彻底拒绝
      chain.debtUsdc = 0n; chain.borrowShares = 0n; chain.collateralApy = 0n;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      forceCloseDiscountPct = 7.5;
      nowMs += 20_000;
      await assert.rejects(
        () => (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
          blk + 3, new AbortController().signal,
        ),
        (err: unknown) => (err as { code?: string })?.code === 'post_quote_discount_rejected',
      );
      assert.equal(builderCalls.length, builderCountBeforeCapReject, '跌破最低入场档位 8% 时必须拒绝全部档位');

      // 3) 0ms 本地 Curve 池 (snap.curves.*.math) 大单滑点降档：现货 13%，小池子使大单实得 ~10.8% -> 0ms 内从 Rung 2 降到 Rung 1 成单
      forceCloseDiscountPct = 10.8;
      nowMs += 20_000;
      paraswapAmounts.length = 0;
      const snapWithShallowPool = makeSnapshot({ now: nowMs, blockNumber: blk + 4, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.873346, apxSell: 0.87 });
      // 用浅 apxUsdc 池（amp=5, base=100_000 apxUSD, quote=50_000 USDC）保证 ~7k USDC 买单滑点掉出 12% 落入 Rung 1 (10%..12%)；apyApx 大池保证 ~1.43 汇率
      snapWithShallowPool.curves.apxUsdc.math = {
        amp: '5',
        feeRaw: '4000000',
        offpegFeeMultiplierRaw: '20000000000',
        baseBalanceRaw: (100_000n * 10n ** 18n).toString(),
        quoteBalanceRaw: (50_000n * 1_000_000n).toString(),
        baseDecimals: 18,
        quoteDecimals: 6,
      };
      snapWithShallowPool.curves.apyApx.math = {
        amp: '500',
        feeRaw: '4000000',
        offpegFeeMultiplierRaw: '20000000000',
        baseBalanceRaw: (4_200_000n * 10n ** 18n).toString(),
        quoteBalanceRaw: (6_000_000n * 10n ** 18n).toString(),
        baseDecimals: 18,
        quoteDecimals: 18,
      };
      snap = snapWithShallowPool;
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 4, new AbortController().signal,
      );
      assert.equal(paraswapAmounts.length, 1, '0ms 本地计算已先降到 Rung 1 后再向外请求 1 次路由报价即可成功');
      assert.ok(builderCalls.length > builderCountBeforeCapReject, '0ms 本地 Curve 滑点降档到 Rung 1 后应成功提交');

      // 清理 pending 后测 manualTrigger（1: 折价低于 0 档时按首档 targetSafeLtvPct 65% 放行）与 MEV-Share Hint（7% >= entryMinDiscountPct - 2 = 6% 预瞄 Rung 0）
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 5, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.933, apxSell: 0.93 }); // ~7.0% 折价
      forceCloseDiscountPct = 7.0;
      const mevBuildersBefore = builderCalls.length;
      await (engine as unknown as { onMevShareHint(h: Record<string, unknown>): Promise<void> }).onMevShareHint({
        hash: '0x' + '9c'.repeat(32),
        matchedPools: [APYX_CONTRACTS.curveApxUsdc.toLowerCase()],
        hasCurveSwapTopic: true,
        logs: [],
        txs: [],
        mevGasPrice: null,
        gasUsed: null,
        receivedAt: nowMs,
      });
      assert.ok(builderCalls.length > mevBuildersBefore, 'MEV-Share Hint 折价 7% >= (8% - 2%) 必须放行预瞄 Rung 0');
      const lastBundleBody = builderCalls[builderCalls.length - 1]!.body as {
        params?: Array<{ txs?: string[]; body?: Array<{ tx?: string }> }>;
      };
      const mevRawTx = lastBundleBody.params?.[0]?.txs?.[0]
        ?? lastBundleBody.params?.[0]?.body?.find(b => typeof b.tx === 'string')?.tx;
      const mevDecoded = Transaction.from(mevRawTx!);
      const mevEquity6 = BigInt('0x' + mevDecoded.data.slice(10, 74));
      const mevFlash6 = BigInt('0x' + mevDecoded.data.slice(74, 138));
      const mevMinColOut = BigInt('0x' + mevDecoded.data.slice(138, 202));
      const mevTotal6 = mevEquity6 + mevFlash6;
      const expectedAt7Pct18 = (mevTotal6 * 10n ** 18n) / 1_335_015n;
      assert.ok(mevMinColOut > expectedAt7Pct18, 'MEV-Share Backrun minColOut 必须抬高至严格高于 7% 报价，以守住 Rung 0 minDiscountPct=8% 门槛');

      // 再测同档外部大单滑点收敛：现货 9.0% (Rung 0: 8%, 65% LTV)，路由仅给 8.05% (跌超 maxSlippageBps=0.8%) -> 同档按实际路由价格缩量重报一次并成功成交
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 5, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.9135, apxSell: 0.91 }); // ~9.0% spot -> 匹配 Rung 0
      forceCloseDiscountPct = 8.05;
      paraswapAmounts.length = 0;
      const sameRungBuildersBefore = builderCalls.length;
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 5, new AbortController().signal,
      );
      assert.equal(paraswapAmounts.length, 2, '同档超滑点收敛应按实际路由报价重算总规模并重报一次');
      assert.ok(paraswapAmounts[1]! < paraswapAmounts[0]!, '同档缩量重报后的总借款规模必须严格缩小以匹配 maxEquityRaw');
      assert.ok(builderCalls.length > sameRungBuildersBefore, '同档大单滑点缩量重报后应成功提交');
      checkSignedOpenFloor(builderCalls, 1_319_942n, 1_320_660n);

      // 测 manualTrigger（折价 7.0% 低于 0 档 8% 时按首档 targetSafeLtvPct 65% 与累计负债上限放行）
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 6, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.933, apxSell: 0.93 }); // ~7.0% 折价
      forceCloseDiscountPct = 7.0;
      const manView = await engine.manualTrigger({
        requestId: 'ladder-manual-fallback',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-ladder-c');
      assert.ok(manView.recentTxs.some(t => t.kind === 'open' && t.status === 'inflight'), 'manualTrigger 在折价低于 0 档时应按首档策略成功提交');

      // 额外核对 resolveFlashLoopEntryPolicy 纯函数与预设顺序
      const policyOffRung = resolveFlashLoopEntryPolicy(
        { ...DEFAULT_FLASH_LOOP_CONFIG, discountLadderEnabled: true, discountLadder: ladder, maxTotalDebtUsdc: 50_000 },
        7.0,
        { vaultMaxLtvBps: 7_600, hasOnchainVaultState: true, forceRungIndex: 0 },
      );
      assert.equal(policyOffRung.matchedRungIndex, 0, 'MEV-Share 放宽窗口应回落第 0 档');
      assert.equal(policyOffRung.activeTargetSafeLtvPct, 65);
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // (d) 独立审查 P1-1 / P1-2 / P2-1 失败路径回归：
  // 1. vaultMaxLtvBps=6800 < Rung 2 (75%) 且无 localPools 时，自动开仓与 manualTrigger 均须顺畅成交（不得 409 post_quote_ltv_exceeded）；
  // 2. 存在 localPools 且 Rung 2 本地通过，外部路由先滑出 Rung 2 至 Rung 1（10.8%），须切到外部价并经同档滑点收敛成交（含第二次微滑点至 10.4%）；
  // 3. 休市 projectedLtvPct=64% 经 Rung 2（68%）门禁后滑点降档到 Rung 1（63%），必须在循环体内拒单 off_hours_ltv_exceeded。
  {
    const dir = makeTempDir('apyx-fl-ladder-d-');
    let nowMs = 1_843_000_000_000;
    const crAtMs = nowMs - 100_000;
    const blk = 27_400_000;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      crUpdatedAtSec: BigInt(Math.floor(crAtMs / 1000)),
      operatorNonce: 40,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxLtvBps: 6_800,
        emergencyLtvBps: 7_500,
        maxTotalDebt: 100_000n * 1_000_000n,
        maxDebtIncreasePerTx: 100_000n * 1_000_000n,
        maxEquityPerTx: 50_000n * 1_000_000n,
      },
      usdcBalance: 50_000n * 1_000_000n,
      remainingEquityBudget: 100_000n * 1_000_000n,
    });
    let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.96, apxSell: 0.955 });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const paraswapCalls: bigint[] = [];
    let forceDiscountSequence: number[] = [];
    let defaultDiscount = 13.0;
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeDynamicFetch({
        getOpenPriceUsdcPerApy: (_amt, router) => {
          const disc = router === 'pendle'
            ? (forceDiscountSequence[0] ?? defaultDiscount)
            : (forceDiscountSequence.length > 0 ? forceDiscountSequence.shift()! : defaultDiscount);
          return 1.4355 * (1 - disc / 100);
        },
        builderCalls,
        paraswapCalls,
      }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'ladder-d-cfg',
        expectedRevision: 1,
        config: {
          ...DEFAULT_FLASH_LOOP_CONFIG,
          discountLadderEnabled: true,
          discountLadder: ladder,
          maxTotalDebtUsdc: 50_000,
          equityPerTradeUsdc: 2_000,
          emergencyDeLoopLtvPct: 78,
          cooldownSec: 12,
          builderEndpoints: ['https://relay.flashbots.net'],
          rpcUrls: ['http://127.0.0.1:8545'],
        },
      }, 'sess-ladder-d');
      await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const started = await engine.start({
        requestId: 'ladder-d-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-ladder-d');
      (engine as unknown as { stopBlockWatcher(): void }).stopBlockWatcher();

      // P1-1a: 无 localPools + vaultMaxLtvBps=6800 + Rung 2 (75%) -> evaluateBlock 自动开仓不得抛 post_quote_ltv_exceeded
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 1, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.873346, apxSell: 0.87 });
      defaultDiscount = 13.0;
      const beforeP11a = builderCalls.length;
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 1, new AbortController().signal,
      );
      assert.ok(builderCalls.length > beforeP11a, 'P1-1: 无 localPools 且 maxLtvBps=6800 时自动开仓必须在钳制后留够滑点裕度成交');

      // P1-1b: 相同 6800 钳制下，manualTrigger 同样须顺利提交而不抛 409 post_quote_ltv_exceeded
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      const manClamped = await engine.manualTrigger({
        requestId: 'ladder-d-manual-6800',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-ladder-d');
      assert.ok(manClamped.recentTxs.some(t => t.kind === 'open' && t.status === 'inflight'), 'P1-1: manualTrigger 在 maxLtvBps=6800 钳制下不得误拒');

      // P1-2: 存在 localPools（深池让 0ms Rung 2 通过），外部报价先滑出到 10.8%（降档到 Rung 1），后续外部报价 10.8% 再微滑到 10.4%（同档自愈收敛）
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      chain.guardConfig.maxLtvBps = 7_600;
      chain.guardConfig.emergencyLtvBps = 7_800;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);

      const deepPoolSnap = makeSnapshot({ now: nowMs, blockNumber: blk + 2, cappedCrUpdatedAt: crAtMs, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.43, apxBuy: 0.873346, apxSell: 0.87 });
      // 使用深池且充裕的 2.5:1 apxUSD/USDC 储备，确保 0ms solveOptimalFlashLoopSize 实得折价 >13% 并放行 Rung 2 (12%)
      deepPoolSnap.curves.apxUsdc.math = {
        amp: '5',
        feeRaw: '4000000',
        offpegFeeMultiplierRaw: '20000000000',
        baseBalanceRaw: (5_200_000n * 10n ** 18n).toString(),
        quoteBalanceRaw: (2_000_000n * 1_000_000n).toString(),
        baseDecimals: 18,
        quoteDecimals: 6,
      };
      deepPoolSnap.curves.apyApx.math = {
        amp: '500',
        feeRaw: '4000000',
        offpegFeeMultiplierRaw: '20000000000',
        baseBalanceRaw: (4_200_000n * 10n ** 18n).toString(),
        quoteBalanceRaw: (6_000_000n * 10n ** 18n).toString(),
        baseDecimals: 18,
        quoteDecimals: 18,
      };
      snap = deepPoolSnap;
      paraswapCalls.length = 0;
      forceDiscountSequence = [10.8, 10.8]; // Rung 2 外部报价 10.8% -> 降档并锁定外部定价 -> Rung 1 外部报价仍是 10.8% 必须一步收敛
      const beforeP12a = builderCalls.length;
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 2, new AbortController().signal,
      );
      assert.equal(paraswapCalls.length, 2, 'P1-2: localPools 降档后锁定外部价格经 planFlashLoopSizing 精确缩量，两次报价即可成交');
      assert.ok(paraswapCalls[1]! < paraswapCalls[0]!, 'P1-2: 切至 Rung 1 外部价后的借款总额须严格小于 Rung 2');
      assert.ok(builderCalls.length > beforeP12a);

      // P1-2b: 加上 maxLtvBps=6800 + 二次微滑点（Call1=10.8%, Call2=10.2%, Call3=10.2%）触发 Rung 1 同档滑点再收敛
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      chain.guardConfig.maxLtvBps = 6_800;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      paraswapCalls.length = 0;
      forceDiscountSequence = [10.8, 10.1, 10.1]; // Rung 2 外部给 10.8%，Rung 1 再滑至 10.1%（超 maxSlippageBps），同档二次收敛必须成功
      const beforeP12b = builderCalls.length;
      await (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
        blk + 3, new AbortController().signal,
      );
      assert.equal(paraswapCalls.length, 3);
      assert.ok(paraswapCalls[2]! < paraswapCalls[1]!);
      assert.ok(builderCalls.length > beforeP12b);

      // P2-1: 休市期间 projectedLtvPct=64%（过 Rung 2 68% 门禁，>= Rung 1 63%），外部报价滑落到 10.8% 时必须拒绝对 Rung 1 加仓
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      nowMs += 20_000;
      const wkCrAtMs = nowMs - 4 * 3_600_000;
      chain.crUpdatedAtSec = BigInt(Math.floor(wkCrAtMs / 1000));
      chain.guardConfig.maxLtvBps = 7_600;
      chain.collateralApy = 10_000n * 10n ** 18n;
      chain.debtUsdc = 9_188n * 1_000_000n; // 9188 / 14355 = 64.005% (>63%, <68%)
      chain.borrowShares = chain.debtUsdc * 1_000_000n;
      chain.ltvBps = 6_400n;
      chain.healthFactor1e4 = 13_437n;
      await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      snap = makeSnapshot({
        now: nowMs,
        blockNumber: blk + 4,
        cappedCr: 0.99,
        cappedCrOffHours: true,
        cappedCrUpdatedAt: wkCrAtMs,
        cappedCrSampleFresh: true,
        cappedCrState: 'off_hours',
        strcOracleUsd: 100,
        strcMark: 100,
        vaultRate: 1.45,
        apyInApx: 1.43,
        apxBuy: 0.873346,
        apxSell: 0.87,
      });
      await (engine as unknown as { sampleStrcPrice(s: ApyxSnapshotView, sig: AbortSignal): Promise<unknown> }).sampleStrcPrice(snap, new AbortController().signal);
      defaultDiscount = 10.8;
      forceDiscountSequence = [];
      const beforeP21 = builderCalls.length;
      await assert.rejects(
        () => (engine as unknown as { evaluateBlock(b: number, sig: AbortSignal): Promise<void> }).evaluateBlock(
          blk + 4, new AbortController().signal,
        ),
        (err: unknown) => (err as { code?: string })?.code === 'off_hours_ltv_exceeded',
      );
      assert.equal(builderCalls.length, beforeP21, 'P2-1: 休市投影 LTV 64% 在降档至 Rung 1 (63%) 时必须拦截 off_hours_ltv_exceeded');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Flash-Loop manualDeLoop 无视借款利息并在高 Gas (200 gwei > 80 gwei) 放行平仓，同时旧配置 exitMaxBorrowApyPct 静默兼容加载', async () => {
  const dir = tempDir('apyx-fl-manual-close-free-');
  let nowMs = 1_800_000_000_000;
  const chain = defaultMockChain({
    blockNumber: 26_800_000,
    operatorNonce: 12,
    collateralApy: 5_000n * 10n ** 18n,
    debtUsdc: 4_000n * 1_000_000n,
    borrowShares: 4_000n * 1_000_000n * 1_000_000n,
    ltvBps: 5500n,
  });
  chain.baseFeePerGas = 200_000_000_000n; // 200 gwei > 默认 maxGasGwei=80 gwei
  const snap = makeSnapshot({ now: nowMs, blockNumber: 26_800_000, cappedCr: 0.99, morphoBorrowApy: 2.5 }); // 250% APY
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '5.00', longQty: '0', openOrders: [], placed: [] };
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: makeRouterAndBuilderFetch({
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 5_000n * 10n ** 18n,
      paraswapCloseOut: 7_200n * 1_000_000n,
      pendleCloseOut: 7_300n * 1_000_000n,
      builderCalls,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet({ ...BASE_WALLET });
    const unknown: string[] = [];
    const migrated = parsePersistedFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, exitMaxBorrowApyPct: 45 }, keys => unknown.push(...keys));
    assert.deepEqual(unknown, [], '旧库 exitMaxBorrowApyPct 字段应静默兼容忽略');
    assert.equal('exitMaxBorrowApyPct' in migrated, false);

    engine.store.insertPosition({
      id: 'pos-manual-free-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      marketKey: 'apyusd-usdc',
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      equityUsdc: 2_000,
      debtUsdc: 4_000,
      collateralApy: 5_000,
      equityUsdcRaw: '2000000000',
      debtUsdcRaw: '4000000000',
      collateralApyRaw: (5_000n * 10n ** 18n).toString(),
      borrowSharesRaw: (4_000n * 1_000_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'pendle',
      openTxHash: '0x' + 'aa'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '5.00',
      hedgeQty: '5.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: null,
      attentionReason: null,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    await engine.manualDeLoop({
      requestId: 'manual-free-gas-200',
      confirmWallet: VAULT_ADDR,
      positionId: 'pos-manual-free-1',
    }, 'sess-manual');
    assert.ok(builderCalls.length > 0, '人工平仓在 200 gwei 高 Gas 与 250% 借款年化下仍须正常提交');
    const deloop = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight');
    assert.ok(deloop);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const { entry, withBook, manual, offHours } of [
  { entry: '自动', withBook: true, manual: false, offHours: false },
  { entry: '手动', withBook: true, manual: true, offHours: false },
  { entry: '未配置 Binance 的自动', withBook: false, manual: false, offHours: false },
  { entry: '休市未配置 Binance 的手动', withBook: false, manual: true, offHours: true },
]) {
  const guard = offHours ? '同源更新导致投影 LTV 越线时取消签名' : '日盘同值 capped CR 不能替代';
  test(`循环贷${entry}开仓签名前必须仍有新鲜 STRC 与实时理论 CR，${guard}`, async () => {
    const dir = tempDir();
    let now = 1_800_000_000_000;
    const snap = makeSnapshot({ now, cappedCrOffHours: offHours, apxBuy: 0.88, morphoLiquidityUsdc: 120_000, morphoUtilization: 0.15, morphoBorrowApy: 0.16 });
    const chain = defaultMockChain({
      usdcBalance: 60_000_000_000n, morphoAvailableUsdc: 120_000_000_000n,
      ...(offHours ? {
        crUpdatedAtSec: BigInt(snap.protocol.cappedCrUpdatedAt! / 1000),
        collateralApy: 10_000n * 10n ** 18n, debtUsdc: 8_182_350_000n, borrowShares: 8_182_350_000_000_000n, ltvBps: 5700n,
      } : {}),
    });
    snap.strc.primaryVenue = 'binance';
    const binance = makeFakeBinance({ bid: '99.90', ask: '100.10', now: () => now, shortQty: '0', longQty: '0', openOrders: [], placed: [] });
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir, getMonitorSnapshot: () => snap, now: () => now,
      ...(withBook ? { binance, binanceBinding: BINANCE_BINDING } : {}),
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeRouterAndBuilderFetch({
        paraswapOpenOut: 118_000n * 10n ** 18n, pendleOpenOut: 117_000n * 10n ** 18n,
        paraswapCloseOut: 1n, pendleCloseOut: 1n, builderCalls,
      }),
      sleep: async () => undefined, log: () => undefined,
    });
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'strc-cfg', expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: withBook, equityPerTradeUsdc: 45_000, maxTotalDebtUsdc: 300_000 },
      }, 'strc');
      const host = engine as unknown as {
        startBlockWatcher(): void;
        evaluateBlock(block: number, signal: AbortSignal): Promise<void>;
        deriveMarketContext(snap: ApyxSnapshotView, price: number): { projectedLtvPct: number; offHours: boolean; anchorOk: boolean };
        ensureWalletOnDisk(expected: { operatorPrivateKey: string }): { operatorPrivateKey: string } | null;
        hedger: { readBook(signal: AbortSignal): Promise<unknown>; lastQuote: unknown };
      };
      // 由用例逐次驱动真实开仓入口，避免后台首次轮询同时评估同一块。
      host.startBlockWatcher = () => {};
      const started = await engine.start({
        requestId: 'strc-start', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR,
        ...(withBook ? { confirmBinanceAccount: BINANCE_BINDING.accountId } : {}),
      }, 'strc');
      const signal = new AbortController().signal;
      let simulated = false, signingKeyReads = 0;
      const readWallet = host.ensureWalletOnDisk.bind(engine);
      host.ensureWalletOnDisk = expected => {
        const wallet = readWallet(expected);
        if (!wallet) return null;
        return { ...wallet, get operatorPrivateKey() {
          if (simulated) signingKeyReads++;
          return wallet.operatorPrivateKey;
        } };
      };
      let age = 19_999;
      const quote = binance.quote.bind(binance);
      binance.quote = async (...args) => ({ ...await quote(...args), receivedAt: now - age });
      const balance = binance.accountBalance!.bind(binance);
      const changes = offHours ? ['ltv', 'refresh'] as const : ['margin', 'simulation', 'lost', 'source', 'refresh'] as const;
      for (const change of changes) {
        if (!withBook && change === 'margin') continue;
        simulated = false;
        age = change === 'source' || change === 'lost' ? 0 : 19_999;
        snap.sources.strc.ok = true;
        snap.sources.strc.at = withBook ? now : now - age;
        snap.strc.markPrice = 100;
        snap.protocol.strcRefSource = 'binance_kline';
        const start = now;
        binance.accountBalance = async (...args) => {
          if (change === 'margin' || change === 'refresh') now += 2;
          if (change === 'refresh') {
            age = 0;
            await host.hedger.readBook(signal);
          }
          return balance(...args);
        };
        chain.onEstimateGas = () => {
          simulated = true;
          if (change === 'simulation' || change === 'source' || change === 'lost' || !withBook) now += 2;
          if (change === 'lost') {
            if (withBook) host.hedger.lastQuote = null;
            else snap.sources.strc.ok = false;
          }
          if (change === 'source') snap.protocol.strcRefSource = 'hyperliquid_kline';
          if (!withBook && (change === 'refresh' || change === 'ltv')) {
            snap.sources.strc.at = now;
            // 同一场所最新价 97 对基准 100，保守锚下调 2.4%，投影 LTV 从 57% 升至 58.40%。
            if (change === 'ltv') snap.strc.markPrice = 97;
          }
        };
        const open = () => manual
          ? engine.manualTrigger({ requestId: 'strc-' + change, confirmWallet: VAULT_ADDR, expectedSessionId: started.sessionId! }, 'strc')
          : host.evaluateBlock(chain.blockNumber, signal);
        if (change !== 'refresh') {
          const code = change === 'ltv' ? 'sizing_rejected' : change === 'source' ? 'live_anchor_missing' : 'strc_stale';
          await assert.rejects(open, { code });
          if (change === 'ltv') {
            const latest = host.deriveMarketContext(snap, snap.strc.markPrice!);
            assert.ok(latest.offHours && latest.anchorOk);
            assert.equal(latest.projectedLtvPct, 58.4);
          }
          assert.equal(signingKeyReads, 0);
          assert.equal(builderCalls.length, 0);
          assert.equal(chain.sendRawTxCalls, 0);
          assert.equal(engine.store.listPendingExecTxs('live').length, 0);
        } else {
          await open();
          assert.ok(signingKeyReads > 0);
          assert.ok(builderCalls.length > 0);
          assert.equal(engine.store.listPendingExecTxs('live').length, 1);
        }
        assert.equal(now - start, 2, change);
        assert.equal(simulated, true, change);
      }
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('executeOpenLoop 在报价、对冲规则、保证金和预模拟等待后只用新鲜资金费，签名前按实际规模复核净 EV', async () => {
  const dir = tempDir('apyx-fl-ev-hl-funding-');
  let nowMs = 1_800_000_000_000;
  let quoteDelayMs = 0;
  const blk = 26_860_000;
  const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk - 10,
    blockTimestampSec: Math.floor(nowMs / 1000),
    operatorNonce: 5,
    usdcBalance: 50_000n * 1_000_000n,
    remainingEquityBudget: 100_000n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxEquityPerTx: 50_000n * 1_000_000n,
      maxTotalDebt: 200_000n * 1_000_000n,
      maxDebtIncreasePerTx: 200_000n * 1_000_000n,
    },
  });
  const makeEvSnap = (hlFunding: number) => {
    // 只推进资金费时钟，盘口基准与链上钱包始终属于同一 CR 轮次。
    const s = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: 1_799_999_900_000,
      apxBuy: 0.905, apyInApx: 1.44, fundingAnnualized: null });
    s.curves.apxUsdc.math = {
      amp: '5', feeRaw: '4000000', offpegFeeMultiplierRaw: '20000000000',
      baseBalanceRaw: (3_550_000n * 10n ** 18n).toString(), quoteBalanceRaw: (2_000_000n * 1_000_000n).toString(),
      baseDecimals: 18, quoteDecimals: 6,
    };
    s.curves.apyApx.math = {
      amp: '500', feeRaw: '4000000', offpegFeeMultiplierRaw: '20000000000',
      baseBalanceRaw: (4_000_000n * 10n ** 18n).toString(), quoteBalanceRaw: (6_000_000n * 10n ** 18n).toString(),
      baseDecimals: 18, quoteDecimals: 18,
    };
    s.strc.fundingAnnualized = null;
    s.strc.primaryVenue = 'binance';
    s.strc.venues = [
      { venue: 'binance', symbol: 'STRCUSDT', markPrice: 100, bid: 99.9, ask: 100.1, spreadBps: 20, fundingAnnualized: null, fundingIntervalHours: null, fundingUpdatedAt: nowMs, updatedAt: nowMs },
      { venue: 'hyperliquid', symbol: 'xyz:STRC', markPrice: 100, bid: null, ask: null, spreadBps: null, fundingAnnualized: hlFunding, fundingIntervalHours: 1, fundingUpdatedAt: nowMs, updatedAt: nowMs },
    ];
    return s;
  };
  let curSnap = makeEvSnap(0);
  const binance = makeFakeBinance({ bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] });
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => curSnap,
    binance,
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeFakeRpc(chain),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.paraswap.io/prices')) {
        const parsed = new URL(url);
        if (parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase()) {
          const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
          const out18 = (amtIn * 10n ** 18n) / 1_305_000n;
          nowMs += quoteDelayMs;
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: out18.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '700000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return makeRouterAndBuilderFetch({
        paraswapOpenOut: 5_000n * 10n ** 18n,
        pendleOpenOut: 1n,
        paraswapCloseOut: 12_000n * 1_000_000n,
        pendleCloseOut: 12_000n * 1_000_000n,
        builderCalls,
      })(input, init);
    }) as typeof fetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.saveConfig({
      requestId: 'ev-hl-cfg',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 8, targetExitCrRatioPct: 92.2 },
    }, 'sess-ev-hl');
    const st = await engine.start({
      requestId: 'ev-hl-start', mode: 'live', expectedRevision: 2,
      confirmWallet: VAULT_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-ev-hl');
    const execOpen = (engine as unknown as {
      deriveMarketContext(snap: ApyxSnapshotView, p: number | null): unknown;
      executeOpenLoop(p: Record<string, unknown>): Promise<{ tx: { id: string } }>;
    });
    // 1) Hyperliquid 资费=0% 且 Binance 缺资费周期 -> 净 EV 为正，正常开仓
    const okRes = await execOpen.executeOpenLoop({
      blockNumber: blk, snap: curSnap, ctx: execOpen.deriveMarketContext(curSnap, 100),
      routerPreference: 'auto', equityUsdc: 2_000, expectedEpoch: 1, expectedSessionId: st.sessionId,
      signal: new AbortController().signal, manual: false,
    });
    assert.ok(okRes.tx.id);
    engine.store.updateTx({ ...engine.store.getTx(okRes.tx.id)!, status: 'dropped', updatedAt: nowMs });

    // 2) Hyperliquid 为 -195% 年化（<= 200% 放行门禁，但叠加持有期高额负 Carry 使净 EV 转负），Binance 仍缺资费（snap.strc.fundingAnnualized=null）：
    //    EV 求解器必须看到 -195% 并以 sizing_rejected 拒绝，绝不得因主资费 null 静默当成 0% 开出负预期单
    curSnap = makeEvSnap(-1.95);
    const open = () => execOpen.executeOpenLoop({
      blockNumber: blk, snap: curSnap, ctx: execOpen.deriveMarketContext(curSnap, 100),
      routerPreference: 'auto', equityUsdc: 2_000, expectedEpoch: 1, expectedSessionId: st.sessionId,
      signal: new AbortController().signal, manual: false,
    });
    const before = builderCalls.length;
    await assert.rejects(open, /净期望收益/);
    // 3) 主所行情还在刷新，费率已过期。不可用旧的零费率覆盖另一所还有效的负费率。
    curSnap.strc.fundingAnnualized = 0;
    Object.assign(curSnap.strc.venues[0]!, { fundingAnnualized: 0, fundingUpdatedAt: nowMs - 300_001 });
    await assert.rejects(open, /净期望收益/);
    // 4) 两所费率都失效时不得在估算中静默按零成本继续。
    curSnap.strc.venues[1]!.fundingUpdatedAt = nowMs - 300_001;
    await assert.rejects(open, /资金费率已陈旧/);
    // 5) 两家都新鲜，门禁使用较小绝对值，成本仍以实际对冲主所优先。
    curSnap = makeEvSnap(0);
    curSnap.strc.fundingAnnualized = -1.95;
    Object.assign(curSnap.strc.venues[0]!, { fundingAnnualized: -1.95, fundingIntervalHours: 8 });
    await assert.rejects(open, /净期望收益/);
    // 6) 规划时有效，外部报价返回时刚好过期，发单前须拒绝。
    curSnap = makeEvSnap(0);
    curSnap.strc.venues[1]!.fundingUpdatedAt = nowMs - 299_999;
    quoteDelayMs = 2;
    await assert.rejects(open, /资金费率已陈旧/);
    assert.equal(builderCalls.length, before);

    // 7) 报价后再推进时间。记录计划模拟结束后签名处对测试密钥的读取，区分未签名与已签但未广播。
    quoteDelayMs = 0;
    let simulated = false;
    let signingKeyReads = 0;
    const walletHost = engine as unknown as {
      ensureWalletOnDisk(expected: { operatorPrivateKey: string }): { operatorPrivateKey: string } | null;
      hedger: { cachedRules: unknown };
    };
    const readWallet = walletHost.ensureWalletOnDisk.bind(engine);
    walletHost.ensureWalletOnDisk = expected => {
      const wallet = readWallet(expected);
      if (!wallet) return null;
      return { ...wallet, get operatorPrivateKey() {
        if (simulated) signingKeyReads++;
        return wallet.operatorPrivateKey;
      } };
    };
    type WaitStep = 'rules' | 'margin' | 'simulation';
    let delayAt: WaitStep = 'rules';
    let refreshPrimary = false;
    const delay = (step: WaitStep) => {
      if (step !== delayAt) return;
      nowMs += 2;
      if (refreshPrimary) {
        curSnap = makeEvSnap(-1.95);
        Object.assign(curSnap.strc.venues[0]!, { fundingAnnualized: 0, fundingIntervalHours: 8 });
      }
    };
    const instrument = binance.instrument.bind(binance);
    const balance = binance.accountBalance!.bind(binance);
    binance.instrument = async (...args) => { delay('rules'); return instrument(...args); };
    binance.accountBalance = async (...args) => { delay('margin'); return balance(...args); };
    chain.onEstimateGas = () => { simulated = true; delay('simulation'); };
    const prepare = (backup: number | null) => {
      simulated = false;
      walletHost.hedger.cachedRules = null;
      curSnap = makeEvSnap(backup ?? 0);
      Object.assign(curSnap.strc.venues[0]!, { fundingAnnualized: 0, fundingUpdatedAt: nowMs - 299_999, fundingIntervalHours: 8 });
      if (backup === null) curSnap.strc.venues[1]!.fundingUpdatedAt = nowMs - 299_999;
    };
    for (delayAt of ['rules', 'margin', 'simulation'] as const) {
      for (const backup of [null, -1.95, -2.01]) {
        prepare(backup);
        const start = nowMs;
        await assert.rejects(open, (err: unknown) => err instanceof ContractError && err.code === (
          backup === null ? 'strc_funding_missing' : backup === -1.95 ? 'sizing_rejected' : 'strc_funding_extreme'
        ));
        assert.equal(nowMs - start, 2, delayAt);
        assert.equal(simulated, true, delayAt);
        assert.equal(signingKeyReads, 0);
        assert.equal(engine.store.listPendingExecTxs('live').length, 0);
        assert.equal(builderCalls.length, before);
      }
    }
    // 备用费率新鲜且收益合格，或预模拟期间监控替换了快照且主所同值续期，都可开仓。
    for (refreshPrimary of [false, true]) {
      prepare(refreshPrimary ? -1.95 : 0);
      const reads = signingKeyReads;
      const sent = builderCalls.length;
      const result = await open();
      assert.ok(signingKeyReads > reads);
      assert.ok(builderCalls.length > sent);
      assert.equal(engine.store.listPendingExecTxs('live').length, 1);
      engine.store.updateTx({ ...engine.store.getTx(result.tx.id)!, status: 'dropped', updatedAt: nowMs });
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('循环贷观察态跨所 STRC 不误暂停，同所 5m 急跌生效，过期数据、超窗和重启不沿用旧价', async () => {
  const dir = tempDir('apyx-fl-venue-drop-');
  let now = 1_800_000_000_000, block = 26_860_000;
  let mark = 80, stale = false, offline = false;
  const alerts: string[] = [];
  const state: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
  const binance = makeFakeBinance(state);
  const quote = binance.quote.bind(binance);
  binance.quote = async (...args) => {
    if (offline) throw new Error('Binance disconnected');
    return quote(...args);
  };
  const create = () => new ApyxFlashLoopEngine({
    dataDir: dir, binance, binanceBinding: BINANCE_BINDING, now: () => now,
    getMonitorSnapshot: () => {
      const snap = makeSnapshot({ now, apxBuy: 0.99, apyInApx: 1.45, strcMark: mark });
      snap.strc.primaryVenue = 'hyperliquid';
      snap.blockNumber = null;
      if (stale) snap.sources.strc.at = now - 120_000;
      return snap;
    },
    fetchImpl: async () => { throw new Error('不应询价或发单'); },
    onAlert: (_, text) => { if (text.includes('STRC 急跌熔断')) alerts.push(text); },
    sleep: async () => {}, log() {},
  });
  let engine = create();
  const harness = () => engine as unknown as {
    evaluateBlock(height: number, signal: AbortSignal): Promise<void>;
    stopBlockWatcher(): void;
    cooldownUntil: number | null;
  };
  const sample = async (delta: number, expectedAlerts: number) => {
    now += delta;
    await harness().evaluateBlock(++block, new AbortController().signal);
    assert.equal(alerts.length, expectedAlerts);
    assert.equal(engine.stateView().status, 'running');
    assert.equal(engine.stateView().recentTxs.length, 0);
  };
  try {
    await engine.start({ requestId: 'fl-strc-venue-start', mode: 'observe', expectedRevision: 1 }, 'obs');
    harness().stopBlockWatcher();
    await sample(0, 0);
    offline = true;
    await sample(5_000, 0); // 100 → 80 跨场所
    assert.equal(harness().cooldownUntil, null);
    mark = 40;
    stale = true;
    await sample(5_000, 0);
    offline = false;
    state.bid = '84.9';
    state.ask = '85.1';
    await sample(65_000, 1); // 切回 Binance，5 分钟内同所跌幅 15%
    assert.match(alerts[0]!, /15\.00%/);
    assert.equal(harness().cooldownUntil, now + DEFAULT_FLASH_LOOP_CONFIG.cooldownSec * 1000);
    offline = true;
    const cooldown = harness().cooldownUntil;
    await sample(5_000, 1); // 两处均断源，不得重放前次急跌、续期暂停。
    assert.equal(harness().cooldownUntil, cooldown);
    stale = false;
    await sample(301_000, 1);
    mark = 32;
    await sample(5_000, 2);
    assert.match(alerts[1]!, /20\.00%/);
    await engine.drain();
    engine = create();
    await engine.start({ requestId: 'fl-strc-venue-restart', mode: 'observe', expectedRevision: 1 }, 'obs');
    harness().stopBlockWatcher();
    mark = 25;
    await sample(5_000, 2);
    assert.equal(harness().cooldownUntil, null);
    assert.equal(state.placed.length, 0);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入场门禁放开：开仓冷却固定 12 秒、STRC 急跌暂停按 cooldownSec、本金不足按 min(余额, 预算, 链上单笔上限) 缩量且低于下限拒绝（USDC 6 位 / apxUSD 18 位）', async () => {
  const decodeEquity = (builderCalls: Array<{ body: Record<string, unknown> }>): bigint => {
    const body = builderCalls[builderCalls.length - 1]!.body as { params?: Array<{ txs?: string[]; body?: Array<{ tx?: string }> }> };
    const raw = body.params?.[0]?.txs?.[0] ?? body.params?.[0]?.body?.find(b => typeof b.tx === 'string')?.tx;
    return BigInt('0x' + Transaction.from(raw!).data.slice(10, 74));
  };
  type OpenHarness = {
    deriveMarketContext(snap: ApyxSnapshotView, p?: number | null): unknown;
    executeOpenLoop(p: Record<string, unknown>): Promise<{ tx: { id: string } }>;
    refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean>;
    stopBlockWatcher(): void;
  };

  // ---- 1) USDC 市场 ----
  {
    const dir = tempDir('apyx-fl-gates-usdc-');
    let nowMs = 1_800_000_000_000;
    const blk = 26_870_000;
    const U = 1_000_000n;
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      operatorNonce: 5,
      usdcBalance: 150n * U,
      remainingEquityBudget: 100_000n * U,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxEquityPerTx: 50_000n * U,
        maxTotalDebt: 500_000n * U,
        maxDebtIncreasePerTx: 500_000n * U,
      },
    });
    let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.88 });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://api.paraswap.io/prices')) {
          const parsed = new URL(url);
          if (parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase()) {
            const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
            const out18 = (amtIn * 10n ** 18n) / 1_305_000n;
            return new Response(JSON.stringify({
              priceRoute: {
                destAmount: out18.toString(),
                contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
                tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
                gasCost: '700000',
                bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
        }
        return makeRouterAndBuilderFetch({
          paraswapOpenOut: 5_000n * 10n ** 18n,
          pendleOpenOut: 1n,
          paraswapCloseOut: 12_000n * 1_000_000n,
          pendleCloseOut: 12_000n * 1_000_000n,
          builderCalls,
        })(input, init);
      }) as typeof fetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const h = engine as unknown as OpenHarness & {
      lastExecAt: number;
      cooldownUntil: number | null;
      strcSamples: Array<{ at: number; price: number; venue: string }>;
      evaluateBlock(b: number, s: AbortSignal): Promise<void>;
      checkOpenSafetyGates(s: ApyxSnapshotView, sf: boolean, c: unknown, t: number, o: { checkOpportunity: boolean }): { ok: boolean; code?: string };
    };
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'gates-usdc-cfg',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, equityPerTradeUsdc: 45_000, maxTotalDebtUsdc: 300_000, cooldownSec: 600 },
      }, 'sess-gates-usdc');
      // 金库余额 150 USDC 低于单笔本金 45,000 但高于下限 100：启动前检查不再拦截
      assert.ok(!engine.stateView().blockers.some(b => b.includes('余额')), engine.stateView().blockers.join(' | '));
      const st = await engine.start({
        requestId: 'gates-usdc-start', mode: 'live', expectedRevision: 2,
        confirmWallet: VAULT_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-gates-usdc');
      h.stopBlockWatcher();
      const openManual = () => h.executeOpenLoop({
        blockNumber: blk, snap, ctx: h.deriveMarketContext(snap, 100),
        routerPreference: 'auto', equityUsdc: 45_000, expectedEpoch: 1, expectedSessionId: st.sessionId,
        signal: new AbortController().signal, manual: true,
      });
      const dropPending = () => {
        for (const tx of engine.store.listPendingExecTxs('live')) {
          engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
        }
      };
      const refresh = () => h.refreshWalletOnchainState(new AbortController().signal, true);

      // 1a) 金库余额不足：按余额 150 USDC 缩量开仓
      await refresh();
      await openManual();
      assert.equal(decodeEquity(builderCalls), 150n * U);
      dropPending();

      // 1b) 剩余本金预算 120 USDC 更小：按预算缩量
      chain.usdcBalance = 50_000n * U;
      chain.remainingEquityBudget = 120n * U;
      await refresh();
      await openManual();
      assert.equal(decodeEquity(builderCalls), 120n * U);
      dropPending();

      // 1c) 链上 maxEquityPerTx 110 USDC 更小：按护栏缩量
      chain.remainingEquityBudget = 100_000n * U;
      chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 110n * U };
      await refresh();
      await openManual();
      assert.equal(decodeEquity(builderCalls), 110n * U);
      dropPending();

      // 1d) 恰好等于下限 100 USDC 放行；低 1 wei 以原错误码拒绝（L208 BigInt 精确比较）
      chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 50_000n * U };
      chain.usdcBalance = 100n * U;
      await refresh();
      await openManual();
      assert.equal(decodeEquity(builderCalls), 100n * U);
      dropPending();
      chain.usdcBalance = 100n * U - 1n;
      await refresh();
      await assert.rejects(openManual, (err: unknown) => (err as { code?: string }).code === 'insufficient_vault_usdc');
      assert.ok(engine.stateView().blockers.some(b => b.includes('余额')), '低于下限时启动前检查应提示余额不足');
      chain.usdcBalance = 50_000n * U;
      chain.remainingEquityBudget = 100n * U - 1n;
      await refresh();
      await assert.rejects(openManual, (err: unknown) => (err as { code?: string }).code === 'insufficient_equity_budget');
      chain.remainingEquityBudget = 100_000n * U;
      chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 100n * U - 1n };
      await refresh();
      await assert.rejects(openManual, (err: unknown) => (err as { code?: string }).code === 'equity_exceeds_guard');
      chain.guardConfig = { ...chain.guardConfig, maxEquityPerTx: 50_000n * U };
      await refresh();

      // 2) 开仓冷却固定 12 秒，与 cooldownSec（600）无关
      const ctx = h.deriveMarketContext(snap, 100);
      h.cooldownUntil = null;
      h.lastExecAt = nowMs - 11_999;
      assert.equal(h.checkOpenSafetyGates(snap, true, ctx, nowMs, { checkOpportunity: true }).code, 'cooldown');
      h.lastExecAt = nowMs - 12_000;
      assert.notEqual(h.checkOpenSafetyGates(snap, true, ctx, nowMs, { checkOpportunity: true }).code, 'cooldown');

      // 3) STRC 5 分钟急跌 >= maxStrcDropPct 后按 cooldownSec 暂停新开仓
      nowMs += 60_000;
      snap = makeSnapshot({ now: nowMs, blockNumber: blk + 1, cappedCr: 0.99, apxBuy: 0.88, strcMark: 85 });
      binState.bid = '84.90';
      binState.ask = '85.10';
      h.strcSamples = [{ at: nowMs - 60_000, price: 100, venue: 'binance' }];
      try {
        await h.evaluateBlock(blk + 1, new AbortController().signal);
      } catch {
        // 本段只核对急跌暂停时长，后续开仓评估的结果无关
      }
      assert.equal(h.cooldownUntil, nowMs + 600_000, 'STRC 急跌后暂停时长取 cooldownSec');
      h.lastExecAt = 0;
      const ctxAfterDrop = h.deriveMarketContext(snap, 85);
      assert.equal(h.checkOpenSafetyGates(snap, true, ctxAfterDrop, nowMs + 599_000, { checkOpportunity: true }).code, 'cooldown');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) apxUSD 市场（loanToken 18 位小数） ----
  {
    const dir = tempDir('apyx-fl-gates-apx-');
    const nowMs = 1_800_000_000_000;
    const blk = 26_880_000;
    const E = 10n ** 18n;
    const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      overrideMarketId: apxMarketId,
      overrideLoanToken: APYX_MORPHO_APY_APX_MARKET_PARAMS.loanToken,
      overrideLoanDecimals: 18,
      overrideLltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxTotalDebt: 500_000n * E,
        maxDebtIncreasePerTx: 500_000n * E,
        maxEquityPerTx: 100_000n * E,
        maxLtvBps: 8500,
        emergencyLtvBps: 8800,
      },
      remainingEquityBudget: 500_000n * E,
      oraclePrice: 1_450_000_000_000_000_000_000_000_000_000_000_000n,
      usdcBalance: 150n * E,
      morphoAvailableUsdc: 500_000n * E,
    });
    const snap = makeSnapshot({
      now: nowMs, blockNumber: blk, cappedCr: 0.99, vaultRate: 1.45, apyInApx: 1.35, strcMark: null, includeApyApxMarket: true,
    });
    let openPriceCents = 135n;
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://api.paraswap.io/prices')) {
          const parsed = new URL(url);
          const isOpen = parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase();
          const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
          const destAmount = isOpen ? (amtIn * 100n) / openPriceCents : (amtIn * 144n) / 100n;
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: destAmount.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '500000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.startsWith('https://api.paraswap.io/transactions/1')) {
          const txReq = JSON.parse(String(init?.body ?? '{}')) as {
            srcToken?: string; destToken?: string; srcAmount?: string; receiver?: string; userAddress?: string; priceRoute?: { destAmount?: string };
          };
          return new Response(JSON.stringify({
            to: FLASH_LOOP_CONTRACTS.paraswapV62,
            value: '0',
            data: encodeMockParaswapExactIn({
              srcToken: txReq.srcToken ?? APYX_CONTRACTS.apxUsd,
              destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
              fromAmount: BigInt(txReq.srcAmount ?? '1'),
              toAmount: BigInt(txReq.priceRoute?.destAmount ?? '1'),
              beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
            }),
            gas: '500000',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return makeRouterAndBuilderFetch({
          paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n, builderCalls,
        })(input, init);
      }) as typeof fetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const h = engine as unknown as OpenHarness;
    try {
      await engine.setupWallet({ ...BASE_WALLET, marketId: apxMarketId });
      await engine.saveConfig({
        requestId: 'gates-apx-cfg',
        expectedRevision: 1,
        config: { ...getDefaultFlashLoopConfigForMarket('apyusd-apxusd'), equityPerTradeUsdc: 45_000, maxTotalDebtUsdc: 300_000 },
      }, 'sess-gates-apx');
      const st = await engine.start({ requestId: 'gates-apx-start', mode: 'live', expectedRevision: 2, confirmWallet: VAULT_ADDR }, 'sess-gates-apx');
      h.stopBlockWatcher();
      const openManual = () => h.executeOpenLoop({
        blockNumber: blk, snap, ctx: h.deriveMarketContext(snap, null),
        routerPreference: 'auto', equityUsdc: 45_000, expectedEpoch: 1, expectedSessionId: st.sessionId,
        signal: new AbortController().signal, manual: true,
      });
      await h.refreshWalletOnchainState(new AbortController().signal, true);
      await openManual();
      assert.equal(decodeEquity(builderCalls), 150n * E, 'apxUSD 18 位小数下按金库余额精确缩量');
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      chain.usdcBalance = 100n * E - 1n;
      await h.refreshWalletOnchainState(new AbortController().signal, true);
      await assert.rejects(openManual, (err: unknown) => (err as { code?: string }).code === 'insufficient_vault_usdc');

      // 18 位借出币，路由约 4.14% 折价，滑点下限会跌穿 3.5% 首档。
      chain.usdcBalance = 2_000n * E;
      openPriceCents = 139n;
      await h.refreshWalletOnchainState(new AbortController().signal, true);
      await h.executeOpenLoop({
        blockNumber: blk, snap, ctx: h.deriveMarketContext(snap, null),
        routerPreference: 'auto', equityUsdc: 2_000, expectedEpoch: 1, expectedSessionId: st.sessionId,
        signal: new AbortController().signal, manual: false,
      });
      checkSignedOpenFloor(builderCalls, 139n * E / 100n, 145n * E * 965n / 100_000n);
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('F01 / F02 / F03 / F12 回归：实盘报价后复核净 EV、多仓按最高 LTV 优先退出及升级 closeAll、实盘市场失配阻断与观察模式按市场过滤、finishSaleUnwind 防并发复活', async () => {
  type EngineHarness = {
    deriveMarketContext(snap: ApyxSnapshotView, p?: number | null): unknown;
    executeOpenLoop(p: Record<string, unknown>): Promise<{ tx: { id: string } }>;
    evaluateActivePositionExits(
      b: number,
      c: unknown,
      sig: AbortSignal,
      ep: number,
      sid: string | null,
    ): Promise<void>;
    finishSaleUnwind(p: unknown): void;
    refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean>;
    stopBlockWatcher(): void;
  };

  // ---- 1) F01：前置预估净 EV 达标，但外部路由器实盘报价滑点落地后净 EV < $5 -> 409 sizing_rejected 且零广播 ----
  {
    const dir = tempDir('apyx-fl-f01-');
    const nowMs = 1_800_000_000_000;
    const blk = 26_900_000;
    const U = 1_000_000n;
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    let routerQuoteHits = 0;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      operatorNonce: 10,
      usdcBalance: 10_000n * U,
      remainingEquityBudget: 100_000n * U,
      oraclePrice: 1_435_500_000_000_000_000_000_000n, // $1.4355
    });
    // 前置现货 apxBuy=0.80 (~19.2% 折价) 在 $100 自有本金 + 50% LTV (~$200 总借款) 下毛利 ~$30 >> $5，顺利放行进入路由器询价；
    // 但外部路由器报出 $1.3135 (~8.50% 折价 >= 8% minDiscountPct)，在 targetExitCrRatioPct=93% ($1.3350) + 180% 借款年化下毛利仅 ~$3.27 < $5！
    const snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      vaultRate: 1.45,
      apxBuy: 0.80,
      apxSell: 0.795,
      morphoBorrowApy: 1.80,
    });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://api.paraswap.io/prices')) {
          routerQuoteHits++;
          const parsed = new URL(url);
          const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
          const out18 = (amtIn * 10n ** 18n) / 1_313_500n; // $1.3135 -> 8.50% 折价，满足 >=8% 折价门槛与 LTV 约束，但净 EV < $5
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: out18.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '650000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.startsWith('https://api.paraswap.io/transactions/1')) {
          const txReq = JSON.parse(String(init?.body ?? '{}')) as {
            srcToken?: string; destToken?: string; srcAmount?: string; receiver?: string; userAddress?: string; priceRoute?: { destAmount?: string };
          };
          return new Response(JSON.stringify({
            to: FLASH_LOOP_CONTRACTS.paraswapV62,
            value: '0',
            data: encodeMockParaswapExactIn({
              srcToken: txReq.srcToken ?? APYX_CONTRACTS.usdc,
              destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
              fromAmount: BigInt(txReq.srcAmount ?? '1'),
              toAmount: BigInt(txReq.priceRoute?.destAmount ?? '1'),
              beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
            }),
            gas: '650000',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return makeRouterAndBuilderFetch({
          paraswapOpenOut: 1n,
          pendleOpenOut: 1n,
          paraswapCloseOut: 10_000n * U,
          pendleCloseOut: 10_000n * U,
          builderCalls,
        })(input, init);
      }) as typeof fetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const h = engine as unknown as EngineHarness;
    try {
      await engine.setupWallet(BASE_WALLET);
      await engine.saveConfig({
        requestId: 'f01-cfg',
        expectedRevision: 1,
        config: {
          ...singleRung(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 8, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 60 }),
          equityPerTradeUsdc: 1_000,
          maxTotalDebtUsdc: 500,
          targetExitCrRatioPct: 93,
        },
      }, 'sess-f01');
      const st = await engine.start({
        requestId: 'f01-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-f01');
      h.stopBlockWatcher();
      await h.refreshWalletOnchainState(new AbortController().signal, true);

      await assert.rejects(
        () => h.executeOpenLoop({
          blockNumber: blk,
          snap,
          ctx: h.deriveMarketContext(snap, 100),
          routerPreference: 'paraswap',
          equityUsdc: 1_000,
          expectedEpoch: 1,
          expectedSessionId: st.sessionId,
          signal: new AbortController().signal,
          manual: false,
        }),
        (err: unknown) => err instanceof ContractError
          && err.status === 409
          && err.code === 'sizing_rejected'
          && /实盘路由报价与缩量落地后复核净期望收益/.test(err.message),
        'F01: 外部路由器实盘报价滑点吃穿 $5 净 EV 时必须以 409 sizing_rejected 拒单',
      );
      assert.ok(routerQuoteHits >= 1, 'F01: 前置估算已通过并实际请求外部路由器报价');
      assert.equal(builderCalls.length, 0, 'F01: 拒单后绝不向 Builder 广播任何交易');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 2) F02：多仓常态回归退出按最高 LTV(shares/remCol) 优先选仓，且同 LTV / 剩余越界时自动升级 closeAll（有非 hedged 活跃仓则不升级） ----
  {
    const dir = tempDir('apyx-fl-f02-');
    const nowMs = 1_800_000_000_000;
    const blk = 26_910_000;
    const U = 1_000_000n;
    const E = 10n ** 18n;
    const S = 10n ** 12n;
    const builderCalls: Array<{ url: string; method: string; sig: string | null; body: Record<string, unknown> }> = [];
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      operatorNonce: 20,
      oraclePrice: 1_435_500_000_000_000_000_000_000n, // $1.4355
      collateralApy: 2_000n * E,
      debtUsdc: 1_600n * U,
      borrowShares: 1_600n * S,
      ltvBps: 5_573n,
      usdcBalance: 10_000n * U,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxLtvBps: 7_600,
        emergencyLtvBps: 8_000,
      },
    });
    // 常态净值回归达标：0.98 * 1.44 / (0.99 * 1.45) = 98.31% >= 97.5%
    const snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      cappedCrOffHours: false,
      vaultRate: 1.45,
      apxBuy: 0.985,
      apxSell: 0.98,
      apyInApx: 1.44,
    });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '20', longQty: '0', openOrders: [], placed: [] };
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeRouterAndBuilderFetch({
        paraswapOpenOut: 1_000n * E,
        pendleOpenOut: 1_000n * E,
        paraswapCloseOut: 2_750n * U,
        pendleCloseOut: 2_820n * U,
        builderCalls,
      }) as typeof fetch,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const h = engine as unknown as EngineHarness;
    try {
      await engine.setupWallet(BASE_WALLET);
      const basePos = {
        mode: 'live' as const,
        status: 'hedged' as const,
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc' as const,
        marketId: MOCK_MARKET_ID,
        equityUsdc: 400,
        collateralApy: 1_000,
        equityUsdcRaw: (400n * U).toString(),
        collateralApyRaw: (1_000n * E).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.30,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
        routerUsed: 'paraswap' as const,
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '10',
        hedgeQty: '10',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        closedAt: null,
      };
      // 旧仓 LTV 低（600 / 1435.5 = 41.8%），新仓 LTV 高（1000 / 1435.5 = 69.7%）
      engine.store.insertPosition({
        ...basePos,
        id: 'pos-older-low-ltv',
        debtUsdc: 600,
        debtUsdcRaw: (600n * U).toString(),
        borrowSharesRaw: (600n * S).toString(),
        openTxHash: '0x' + 'a1'.repeat(32),
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
      });
      engine.store.insertPosition({
        ...basePos,
        id: 'pos-newer-high-ltv',
        debtUsdc: 1_000,
        debtUsdcRaw: (1_000n * U).toString(),
        borrowSharesRaw: (1_000n * S).toString(),
        openTxHash: '0x' + 'a2'.repeat(32),
        createdAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000,
      });

      const st = await engine.start({
        requestId: 'f02-start',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-f02');
      h.stopBlockWatcher();
      await h.refreshWalletOnchainState(new AbortController().signal, true);

      // Part A：必须挑更高 LTV 的新仓 pos-newer-high-ltv 单仓退出（剩余旧仓严格降杠杆且未越 maxLtvBps，closeAll=false）
      await h.evaluateActivePositionExits(
        blk,
        h.deriveMarketContext(snap, 100),
        new AbortController().signal,
        1,
        st.sessionId,
      );
      const txA = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
      assert.ok(txA, 'F02(A): 回归退出应提交 deloop 交易');
      const ctxA = JSON.parse(txA.contextJson ?? '{}') as { closeAll?: boolean; positionId?: string | null; repaySharesRaw?: string };
      assert.equal(ctxA.closeAll, false, 'F02(A): 剩余仓满足严格降杠杆与 maxLtvBps 时保持单仓平仓');
      assert.equal(txA.positionId, 'pos-newer-high-ltv', 'F02(A): 必须优先挑选 shares/remCol 最高的新仓而非 FIFO 旧仓');
      assert.equal(ctxA.repaySharesRaw, (1_000n * S).toString());

      // 清理 Part A 在途交易，切换为两笔同 LTV 活跃仓（单平任一笔均不满足严格降杠杆不等式）
      engine.store.updateTx({ ...txA, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      engine.store.updatePosition({ ...engine.store.getPosition('pos-older-low-ltv')!, status: 'hedged', debtUsdc: 900, debtUsdcRaw: (900n * U).toString(), borrowSharesRaw: (900n * S).toString() });
      engine.store.updatePosition({ ...engine.store.getPosition('pos-newer-high-ltv')!, status: 'hedged', debtUsdc: 900, debtUsdcRaw: (900n * U).toString(), borrowSharesRaw: (900n * S).toString() });
      chain.collateralApy = 2_000n * E;
      chain.debtUsdc = 1_800n * U;
      chain.borrowShares = 1_800n * S;
      chain.ltvBps = 6_270n;
      await h.refreshWalletOnchainState(new AbortController().signal, true);

      // Part B1：当同市场存在 status='attention' 仓位时，绝不升级 closeAll
      engine.store.insertPosition({
        ...basePos,
        id: 'pos-attention-guard',
        status: 'attention',
        attentionReason: '人工待核',
        debtUsdc: 100,
        debtUsdcRaw: (100n * U).toString(),
        borrowSharesRaw: (100n * S).toString(),
        collateralApy: 200,
        collateralApyRaw: (200n * E).toString(),
        openTxHash: '0x' + 'a3'.repeat(32),
        createdAt: nowMs - 5_000,
        updatedAt: nowMs - 5_000,
      });
      builderCalls.length = 0;
      await h.evaluateActivePositionExits(
        blk + 1,
        h.deriveMarketContext(snap, 100),
        new AbortController().signal,
        1,
        st.sessionId,
      );
      assert.equal(
        engine.stateView().recentTxs.some(t => t.status === 'inflight' && (JSON.parse(t.contextJson ?? '{}') as { closeAll?: boolean }).closeAll === true),
        false,
        'F02(B1): 存在非 hedged 活跃仓（如 attention/unwinding）时绝不可升级为 closeAll',
      );
      for (const tx of engine.store.listPendingExecTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      }
      engine.store.updatePosition({ ...engine.store.getPosition('pos-older-low-ltv')!, status: 'hedged', updatedAt: nowMs });
      engine.store.updatePosition({ ...engine.store.getPosition('pos-newer-high-ltv')!, status: 'hedged', updatedAt: nowMs });

      // Part B2：移除非 hedged 仓后（全部活跃仓均为 hedged），同 LTV 双仓自动升级 closeAll=true 一次性清仓
      engine.store.updatePosition({
        ...engine.store.getPosition('pos-attention-guard')!,
        status: 'closed',
        closedCollateralApyRaw: (200n * E).toString(),
        borrowSharesRaw: '0',
        closedAt: nowMs,
      });
      builderCalls.length = 0;
      await h.evaluateActivePositionExits(
        blk + 2,
        h.deriveMarketContext(snap, 100),
        new AbortController().signal,
        1,
        st.sessionId,
      );
      const txB = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
      assert.ok(txB, 'F02(B2): 同 LTV 双仓回归退出应自动升级提交合并清仓');
      const ctxB = JSON.parse(txB.contextJson ?? '{}') as { closeAll?: boolean; withdrawApyRaw?: string; repaySharesRaw?: string };
      assert.equal(ctxB.closeAll, true, 'F02(B2): 单平首仓违反严格降杠杆/maxLtvBps 时必须自动升级 closeAll=true');
      assert.equal(txB.positionId, null);
      assert.equal(ctxB.withdrawApyRaw, (2_000n * E).toString());
      assert.equal(ctxB.repaySharesRaw, (1_800n * S).toString());
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 3) F03：已绑 apyusd-usdc 金库配置 marketKey='apyusd-apxusd' 时强阻断实盘启动，观察模式遵循 cfg.marketKey 并按市场隔离持仓 ----
  {
    const dir = tempDir('apyx-fl-f03-');
    const nowMs = 1_800_000_000_000;
    const blk = 26_920_000;
    const U = 1_000_000n;
    const E = 10n ** 18n;
    const chain = defaultMockChain({
      blockNumber: blk,
      finalizedBlockNumber: blk - 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      usdcBalance: 50_000n * U,
    });
    const snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      vaultRate: 1.45,
      apyInApx: 1.33, // apyUSD/apxUSD ~8.28% 折价
      includeApyApxMarket: true,
    });
    const binState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://api.paraswap.io/prices')) {
          const parsed = new URL(url);
          const isOpen = parsed.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.apxUsd.toLowerCase();
          const amtIn = BigInt(parsed.searchParams.get('amount') ?? '0');
          const destAmount = isOpen ? (amtIn * 100n) / 133n : (amtIn * 144n) / 100n;
          return new Response(JSON.stringify({
            priceRoute: {
              destAmount: destAmount.toString(),
              contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
              tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
              gasCost: '500000',
              bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.startsWith('https://api.paraswap.io/transactions/1')) {
          const txReq = JSON.parse(String(init?.body ?? '{}')) as {
            srcToken?: string; destToken?: string; srcAmount?: string; receiver?: string; userAddress?: string; priceRoute?: { destAmount?: string };
          };
          return new Response(JSON.stringify({
            to: FLASH_LOOP_CONTRACTS.paraswapV62,
            value: '0',
            data: encodeMockParaswapExactIn({
              srcToken: txReq.srcToken ?? APYX_CONTRACTS.apxUsd,
              destToken: txReq.destToken ?? APYX_CONTRACTS.apyUsd,
              fromAmount: BigInt(txReq.srcAmount ?? '1'),
              toAmount: BigInt(txReq.priceRoute?.destAmount ?? '1'),
              beneficiary: txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR,
            }),
            gas: '500000',
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return makeRouterAndBuilderFetch({ paraswapOpenOut: 1n, pendleOpenOut: 1n, paraswapCloseOut: 1n, pendleCloseOut: 1n })(input, init);
      }) as typeof fetch,
      WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      // 绑定 apyusd-usdc 实盘金库，但配置为 apyusd-apxusd 免对冲参数
      await engine.setupWallet({ ...BASE_WALLET, wsRpcUrl: 'ws://127.0.0.1:8546' });
      await engine.saveConfig({
        requestId: 'f03-cfg',
        expectedRevision: 1,
        config: {
          ...singleRung(getDefaultFlashLoopConfigForMarket('apyusd-apxusd'), { minDiscountPct: 5 }),
          enableBinanceHedge: false,
          maxTotalDebtUsdc: 100_000,
        },
      }, 'sess-f03');

      // 即使当前处于 observe 模式，stateView().blockers 也必须暴露实盘跨市场失配阻塞，且 start('live') 必须强拦截
      const preView = engine.stateView();
      assert.equal(preView.morpho.marketKey, 'apyusd-apxusd', 'F03: 观察态下 stateView 应反映 cfg.marketKey');
      assert.equal(preView.morpho.loanSymbol, 'apxUSD');
      assert.ok(
        preView.blockers.some(b => b.includes('apyusd-apxusd') && b.includes('apyusd-usdc') && b.includes('不一致')),
        `F03: blockers 须提示跨市场失配，实际：${preView.blockers.join(' | ')}`,
      );
      await assert.rejects(
        () => engine.start({
          requestId: 'f03-live-reject',
          mode: 'live',
          expectedRevision: 2,
          confirmWallet: VAULT_ADDR,
        }, 'sess-f03'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_not_ready' && /不一致/.test(err.message),
        'F03: 禁止以 apyusd-apxusd 免对冲配置启动已绑定的 apyusd-usdc 实盘金库',
      );

      // 插入一笔历史空 marketId 的 apyusd-usdc 观察仓（负债 500,000 USDC > maxTotalDebtUsdc 100,000）
      engine.store.insertPosition({
        id: 'obs-legacy-usdc',
        mode: 'observe',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: null,
        marketKey: 'apyusd-usdc',
        marketId: '',
        equityUsdc: 150_000,
        debtUsdc: 500_000,
        collateralApy: 500_000,
        equityUsdcRaw: (150_000n * U).toString(),
        debtUsdcRaw: (500_000n * U).toString(),
        collateralApyRaw: (500_000n * E).toString(),
        borrowSharesRaw: (500_000n * U).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.30,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'b1'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0,
        targetHedgeQty: '0',
        hedgeQty: '0',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: null,
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 30_000,
        updatedAt: nowMs - 30_000,
        closedAt: null,
      });

      // 启动观察模式：历史 apyusd-usdc 观察仓不得阻塞 apyusd-apxusd 开仓，且新仓按 18 位 apxUSD 落库
      await engine.start({ requestId: 'f03-obs-start', mode: 'observe', expectedRevision: 2 }, 'sess-f03');
      const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      ws.openNow();
      await new Promise(r => setTimeout(r, 10));
      ws.pushBlock(blk + 1, { timestamp: Math.floor(nowMs / 1000) });
      await waitFor(
        () => engine.store.listActivePositions('observe').some(p => p.marketKey === 'apyusd-apxusd'),
        2000,
        () => JSON.stringify({ lastError: engine.stateView().lastError }),
      );
      const apxObsPos = engine.store.listActivePositions('observe').find(p => p.marketKey === 'apyusd-apxusd')!;
      assert.ok(BigInt(apxObsPos.equityUsdcRaw) >= 100n * E, 'F03: apyusd-apxusd 观察仓须按 18 位 apxUSD 计价');

      // 在 apyusd-apxusd 配置下尝试观察平仓 apyusd-usdc 历史观察仓必须被拒，平本市场观察仓正常通过且不误伤异市场观察仓
      await assert.rejects(
        () => engine.manualDeLoop({
          requestId: 'f03-obs-close-wrong-mkt',
          positionId: 'obs-legacy-usdc',
          confirmWallet: 'observe',
        }, 'sess-f03'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_mismatch',
        'F03: 观察平仓必须按当前市场过滤，禁止跨市场误平',
      );
      await engine.manualDeLoop({
        requestId: 'f03-obs-close-right-mkt',
        positionId: apxObsPos.id,
        confirmWallet: 'observe',
      }, 'sess-f03');
      assert.equal(engine.store.getPosition(apxObsPos.id)?.status, 'closed');
      assert.equal(engine.store.getPosition('obs-legacy-usdc')?.status, 'hedged', 'F03: 异市场历史观察仓保持原状不受影响');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 4) F12：finishSaleUnwind 落库前重读最新状态与并发在途 deloop，绝不把已 closed 或有在途 deloop 的仓位复活为 hedged ----
  {
    const dir = tempDir('apyx-fl-f12-');
    const nowMs = 1_800_000_000_000;
    const U = 1_000_000n;
    const E = 10n ** 18n;
    const chain = defaultMockChain({ blockNumber: 26_930_000, blockTimestampSec: Math.floor(nowMs / 1000) });
    const snap = makeSnapshot({ now: nowMs, blockNumber: 26_930_000, cappedCr: 0.99, apxBuy: 0.90 });
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      createRpcClient: () => makeFakeRpc(chain),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const h = engine as unknown as EngineHarness;
    try {
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition({
        id: 'pos-f12-1',
        mode: 'live',
        status: 'unwinding',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        equityUsdc: 500,
        debtUsdc: 1_000,
        collateralApy: 1_000,
        equityUsdcRaw: (500n * U).toString(),
        debtUsdcRaw: (1_000n * U).toString(),
        collateralApyRaw: (1_000n * E).toString(),
        borrowSharesRaw: (600n * U).toString(),
        closedCollateralApyRaw: (400n * E).toString(),
        repaidDebtUsdcRaw: (400n * U).toString(),
        entryPriceUsdc: 1.30,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'c1'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '10',
        hedgeQty: '10',
        unwoundHedgeQty: '4',
        hedgeAvgPrice: '100',
        unwindAvgPrice: '100',
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 20_000,
        updatedAt: nowMs - 5_000,
        closedAt: null,
      });
      const staleUnwindingSnap = engine.store.getPosition('pos-f12-1')!;

      // (a) 并发 ownerDeLoop / 紧急平仓已将该仓落库为 closed -> 用旧快照调用 finishSaleUnwind 绝不得将其复活为 hedged
      engine.store.updatePosition({
        ...staleUnwindingSnap,
        status: 'closed',
        closedCollateralApyRaw: (1_000n * E).toString(),
        borrowSharesRaw: '0',
        unwoundHedgeQty: '10',
        realizedPnlUsdc: 12.5,
        closedAt: nowMs,
        updatedAt: nowMs,
      });
      h.finishSaleUnwind(staleUnwindingSnap);
      assert.equal(engine.store.getPosition('pos-f12-1')?.status, 'closed', 'F12(a): 已 closed 持仓绝不可被旧快照复活回 hedged');

      // (b) 持仓仍为部分平仓后的 unwinding，但存在并发在途 deloop（针对该仓或 closeAll）-> 保持 unwinding 不回写 hedged
      engine.store.updatePosition({ ...staleUnwindingSnap, status: 'unwinding', updatedAt: nowMs });
      const pendingDeloop: FlashLoopTxRecord = {
        id: 'tx-f12-concurrent-deloop',
        kind: 'deloop',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        finalityState: 'pending',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: '0x' + 'd1'.repeat(32),
        nonce: 99,
        targetBlock: 26_930_001,
        blockNumber: null,
        blockHash: null,
        submitMode: 'bundle',
        routerMode: 'pendle',
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: -600,
        apyDelta: -600,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: 26_930_005,
        contextJson: JSON.stringify({ kind: 'deloop', closeAll: true, targetPositionIds: ['pos-f12-1'] }),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      engine.store.insertTx(pendingDeloop);
      h.finishSaleUnwind(engine.store.getPosition('pos-f12-1')!);
      assert.equal(engine.store.getPosition('pos-f12-1')?.status, 'unwinding', 'F12(b): 存在并发在途 deloop 时不得将 unwinding 提前回写为 hedged');

      // (c) 并发在途 deloop 终结为 dropped 后，无在途 deloop 的部分平仓位正常恢复为 hedged
      engine.store.updateTx({ ...pendingDeloop, status: 'dropped', finalityState: 'finalized', updatedAt: nowMs });
      h.finishSaleUnwind(engine.store.getPosition('pos-f12-1')!);
      assert.equal(engine.store.getPosition('pos-f12-1')?.status, 'hedged', 'F12(c): 无并发 deloop 且仍有剩余抵押时正常恢复 hedged');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- 5) R3 首轮审查回归 [B-P0-1 / B-P1-2 / B-P1-3]：
  //   (a) 实盘金库有抵押与活跃 live 持仓时，observe 会话触发自动休市降杠杆与紧急减仓绝不越权签发主网交易或平实盘空单，且不抛 wallet_mismatch；
  //   (b) live 会话运行/暂停中 saveConfig 切换异市场及 checkOpenSafetyGates/manualTrigger 市场错配必须 409 market_mismatch 阻断；
  //   (c) sampleStrcPrice -> deriveMarketContext 精确区分 fromBinanceConnector，阻断 binance_kline 与 hyperliquid 现价跨所混算并放行同所 hyperliquid_kline。
  {
    const dir = tempDir('apyx-fl-r3-b-p0-p1-');
    const nowMs = 1_800_000_000_000;
    const blk = 26_940_000;
    const U = 1_000_000n;
    const E = 10n ** 18n;
    const chain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      collateralApy: 10_000n * E,
      debtUsdc: 7_200n * U,
      borrowShares: 7_200n * U,
      usdcBalance: 10_000n * U,
    });
    const binanceState: FakeBinanceState = {
      bid: '100',
      ask: '100.1',
      now: () => nowMs,
      shortQty: '10',
      longQty: '0',
      openOrders: [],
      placed: [],
    };
    let snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk,
      cappedCr: 0.99,
      apxBuy: 0.90,
      apxSell: 0.90,
      morphoLiquidityUsdc: 500_000,
      morphoUtilization: 0.4,
      morphoBorrowApy: 0.06,
    });
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      binance: makeFakeBinance(binanceState),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      fetchImpl: makeRouterAndBuilderFetch({
        paraswapOpenOut: 3_500n * E,
        pendleOpenOut: 3_500n * E,
        paraswapCloseOut: 4_500n * U,
        pendleCloseOut: 4_500n * U,
      }),
      WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor,
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      FakeWebSocket.instances = [];
      FakeWebSocket.chainIdReply = '0x1';
      await engine.setupWallet(BASE_WALLET);
      engine.store.insertPosition({
        id: 'pos-live-protected',
        mode: 'live',
        status: 'hedged',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        equityUsdc: 2_800,
        debtUsdc: 7_200,
        collateralApy: 10_000,
        equityUsdcRaw: (2_800n * U).toString(),
        debtUsdcRaw: (7_200n * U).toString(),
        collateralApyRaw: (10_000n * E).toString(),
        borrowSharesRaw: (7_200n * U).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.0,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'e1'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '10',
        hedgeQty: '10',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 60_000,
        closedAt: null,
      });

      const mkObsPos = (id: string, txByte: string) => ({
        id,
        mode: 'observe' as const,
        status: 'hedged' as const,
        vaultAddress: null,
        binanceAccountKey: null,
        marketKey: 'apyusd-usdc' as const,
        marketId: MOCK_MARKET_ID,
        equityUsdc: 1_000,
        debtUsdc: 3_600,
        collateralApy: 3_500,
        equityUsdcRaw: (1_000n * U).toString(),
        debtUsdcRaw: (3_600n * U).toString(),
        collateralApyRaw: (3_500n * E).toString(),
        borrowSharesRaw: (3_600n * U).toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1.31,
        entryAnchorCr: 0.99,
        entryVaultRate: 1.45,
        entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
        routerUsed: 'paraswap' as const,
        openTxHash: '0x' + txByte.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.8,
        targetHedgeQty: '5',
        hedgeQty: '5',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: '100',
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs - 30_000,
        updatedAt: nowMs - 30_000,
        closedAt: null,
      });
      engine.store.insertPosition(mkObsPos('pos-obs-offhours', 'e2'));

      const obsStarted = await engine.start({ requestId: 'r3-obs-start', mode: 'observe', expectedRevision: 1 }, 'sess-r3-b');
      const internal = engine as unknown as {
        controlEpoch: number;
        refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean>;
        deriveMarketContext(s: ApyxSnapshotView, strcOverride?: number | null, forMode?: 'observe' | 'live', strcFromBinance?: boolean): {
          liveEstimatedCr: number | null;
          anchorOk: boolean;
          offHours: boolean;
          projectedLtvPct: number | null;
        } & Record<string, unknown>;
        evaluateActivePositionExits(b: number, ctx: unknown, sig: AbortSignal, epoch: number, sid: string | null): Promise<void>;
        executeEmergencyDeLeverage(p: {
          blockNumber: number;
          ctx: unknown;
          reason: string;
          signal: AbortSignal;
          expectedEpoch?: number;
          expectedSessionId?: string | null;
          keeperMode: boolean;
        }): Promise<FlashLoopTxRecord | null>;
        checkOpenSafetyGates(
          s: ApyxSnapshotView,
          strcFresh: boolean,
          ctx: unknown,
          nowMs: number,
          opts: { checkOpportunity: boolean },
        ): { ok: boolean; code?: string };
        configState: { config: FlashLoopConfig; revision: number; updatedAt: number };
      };

      // (a1) 触发美股休市投影 LTV 超限自动平仓（observe 模式）：必须仅关闭 observe 持仓，零主网发单、零实盘 Binance 平空！
      const wkCrAtMs = nowMs - 4 * 3_600_000;
      chain.ltvBps = 6_800n;
      chain.healthFactor1e4 = 12_600n;
      chain.crUpdatedAtSec = BigInt(Math.floor(wkCrAtMs / 1000));
      await internal.refreshWalletOnchainState(new AbortController().signal, true);
      const offHoursSnap = makeSnapshot({
        now: nowMs,
        blockNumber: blk,
        cappedCr: 0.99,
        cappedCrOffHours: true,
        cappedCrUpdatedAt: wkCrAtMs,
        strcMark: 90,
        apxBuy: 0.90,
        apxSell: 0.90,
      });
      offHoursSnap.protocol.strcRefUsd = 100;
      offHoursSnap.protocol.strcRefSource = 'binance_kline';
      snap = offHoursSnap;
      const obsCtx = internal.deriveMarketContext(snap, 90, 'observe', true);
      assert.equal(obsCtx.offHours, true, '休市上下文应生效');
      assert.ok(obsCtx.projectedLtvPct !== null && obsCtx.projectedLtvPct > 70 && obsCtx.projectedLtvPct < 80, '投影 LTV 应落在休市预降杠杆区间');
      await internal.evaluateActivePositionExits(blk, obsCtx, new AbortController().signal, internal.controlEpoch, obsStarted.sessionId);
      assert.equal(chain.sendRawTxCalls, 0, 'B-P0-1: observe 休市自动降杠杆绝不得动用实盘热钱包发主网交易');
      assert.equal(binanceState.placed.length, 0, 'B-P0-1: observe 休市自动降杠杆绝不得平实盘 Binance STRC 空单');
      assert.equal(engine.store.getPosition('pos-live-protected')?.status, 'hedged', 'B-P0-1: 实盘持仓必须毫发无损');
      assert.equal(engine.store.getPosition('pos-obs-offhours')?.status, 'closed', 'B-P0-1: 观察持仓应按观察模式正常平仓');

      // (a2) observe 模式下触发 executeEmergencyDeLeverage(keeperMode=false)：不得抛 wallet_mismatch，且零主网签名
      engine.store.insertPosition(mkObsPos('pos-obs-emg', 'e3'));
      const emgTx = await internal.executeEmergencyDeLeverage({
        blockNumber: blk + 1,
        ctx: obsCtx,
        reason: '模拟观察态紧急减仓',
        signal: new AbortController().signal,
        expectedEpoch: internal.controlEpoch,
        expectedSessionId: obsStarted.sessionId,
        keeperMode: false,
      });
      assert.ok(emgTx, 'B-P0-1: observe 紧急减仓必须成功产出观察演练平仓记录而非 409 wallet_mismatch');
      assert.equal(emgTx!.mode, 'observe');
      assert.equal(chain.sendRawTxCalls, 0);
      assert.equal(binanceState.placed.length, 0);
      assert.equal(engine.store.getPosition('pos-obs-emg')?.status, 'closed');

      // (c) [B-P1-3] STRC 非 Binance 连接器来源（fromBinanceConnector=false）且主场所为 hyperliquid 时：
      //     binance_kline 跨所基准必须被拒（anchorOk=false），同所 hyperliquid_kline 正常放行（anchorOk=true）
      snap.strc.primaryVenue = 'hyperliquid';
      snap.protocol.strcRefSource = 'binance_kline';
      snap.protocol.strcRefUsd = 100;
      const crossVenueCtx = internal.deriveMarketContext(snap, 96, 'observe', false);
      assert.equal(crossVenueCtx.anchorOk, false, 'B-P1-3: hyperliquid 现价与 binance_kline 跨所混算在休市必须被拒');
      snap.protocol.strcRefSource = 'hyperliquid_kline';
      const sameVenueCtx = internal.deriveMarketContext(snap, 96, 'observe', false);
      assert.equal(sameVenueCtx.anchorOk, true, 'B-P1-3: hyperliquid 现价与同所 hyperliquid_kline 基准在休市应正常放行');

      await engine.stop({ requestId: 'r3-obs-stop', expectedSessionId: obsStarted.sessionId }, 'sess-r3-b');

      // (b) [B-P1-2] 启动实盘会话后，运行中 saveConfig 切换为 apyusd-apxusd 必须被 409 market_mismatch 拦截；
      //     即使内存配置出现错配，checkOpenSafetyGates 与 manualTrigger 亦必须以 market_mismatch 阻断新开仓
      snap = makeSnapshot({
        now: nowMs,
        blockNumber: blk + 2,
        cappedCr: 0.99,
        apxBuy: 0.90,
        apxSell: 0.90,
        morphoLiquidityUsdc: 500_000,
        morphoUtilization: 0.4,
        morphoBorrowApy: 0.06,
      });
      const liveStarted = await engine.start({
        requestId: 'r3-live-start',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-r3-b');
      const apxCfg = getDefaultFlashLoopConfigForMarket('apyusd-apxusd');
      await assert.rejects(
        () => engine.saveConfig({
          requestId: 'r3-live-save-mismatch',
          expectedRevision: 1,
          config: apxCfg,
        }, 'sess-r3-b'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'market_mismatch',
        'B-P1-2: 实盘运行中严禁通过 saveConfig 切换至与绑定金库失配的市场',
      );
      internal.configState = { ...internal.configState, config: apxCfg };
      const mismatchCtx = internal.deriveMarketContext(snap, 100, 'live', true);
      const gateRes = internal.checkOpenSafetyGates(snap, true, mismatchCtx, nowMs, { checkOpportunity: false });
      assert.equal(gateRes.ok, false);
      assert.equal(gateRes.code, 'market_mismatch', 'B-P1-2: checkOpenSafetyGates 必须在实盘市场失配时拦截新开仓');
      await assert.rejects(
        () => engine.manualTrigger({
          requestId: 'r3-live-manual-mismatch',
          expectedSessionId: liveStarted.sessionId,
          confirmWallet: VAULT_ADDR,
        }, 'sess-r3-b'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'market_mismatch',
      );
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 主网小额实盘试单（开仓 / 平仓闭环）全链路、安全门禁与 HTTP 集成测试（R3）
// ============================================================================

function makeLiveTestRouterFetch(opts: {
  openPrice1e8: () => bigint;
  closePrice1e8: () => bigint;
  loanToken?: string;
  loanDecimals?: number;
  builderCalls?: Array<{ url: string; method: string; body: Record<string, unknown> }>;
  onBuilderSend?: () => Promise<void> | void;
}): typeof fetch {
  const loanTok = (opts.loanToken ?? APYX_CONTRACTS.usdc).toLowerCase();
  const loanDec = opts.loanDecimals ?? 6;
  const scale = 10n ** BigInt(26 - loanDec);
  const calcOut = (isOpen: boolean, amountIn: bigint, bonusBps: bigint): bigint => {
    if (isOpen) {
      const p = opts.openPrice1e8();
      const base = (amountIn * scale) / p;
      return (base * (10_000n + bonusBps)) / 10_000n;
    }
    const p = opts.closePrice1e8();
    const base = (amountIn * p) / scale;
    return (base * (10_000n + bonusBps)) / 10_000n;
  };
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const parsed = new URL(url);
      const src = (parsed.searchParams.get('srcToken') ?? '').toLowerCase();
      const isOpen = src === loanTok;
      const amt = BigInt(parsed.searchParams.get('amount') ?? '1');
      const destAmount = calcOut(isOpen, amt, isOpen ? 10n : 0n);
      return new Response(JSON.stringify({
        priceRoute: {
          destAmount: destAmount.toString(),
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          gasCost: '650000',
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://api.paraswap.io/transactions/1')) {
      const txReq = JSON.parse(String(init?.body ?? '{}')) as {
        srcToken?: string;
        destToken?: string;
        srcAmount?: string;
        receiver?: string;
        userAddress?: string;
        priceRoute?: { destAmount?: string };
      };
      const srcToken = txReq.srcToken ?? loanTok;
      const destToken = txReq.destToken ?? APYX_CONTRACTS.apyUsd;
      const fromAmount = BigInt(txReq.srcAmount ?? '1');
      const toAmount = BigInt(txReq.priceRoute?.destAmount ?? '1');
      const beneficiary = txReq.receiver ?? txReq.userAddress ?? VAULT_ADDR;
      return new Response(JSON.stringify({
        to: FLASH_LOOP_CONTRACTS.paraswapV62,
        value: '0',
        data: encodeMockParaswapExactIn({ srcToken, destToken, fromAmount, toAmount, beneficiary }),
        gas: '650000',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://api-v2.pendle.finance/core/v3/sdk/1/convert')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        inputs?: Array<{ token?: string; amount?: string }>;
        outputs?: string[];
      };
      const tokenIn = (body.inputs?.[0]?.token ?? loanTok).toLowerCase();
      const isOpen = tokenIn === loanTok;
      const tokenOut = body.outputs?.[0] ?? (isOpen ? APYX_CONTRACTS.apyUsd : loanTok);
      const amountIn = BigInt(body.inputs?.[0]?.amount ?? '1');
      const outAmt = calcOut(isOpen, amountIn, isOpen ? 0n : 15n);
      return new Response(JSON.stringify({
        action: 'pendle-swap',
        routes: [{
          tx: {
            to: FLASH_LOOP_CONTRACTS.pendleV4,
            data: encodeMockPendleSwapTokens({ tokenIn, tokenOut, amountIn, minOut: outAmt }),
            value: '0',
          },
          outputs: [{ token: tokenOut, amount: outAmt.toString() }],
          data: { aggregatorType: 'KYBERSWAP' },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    opts.builderCalls?.push({ url, method: String(bodyObj.method ?? ''), body: bodyObj });
    if (opts.onBuilderSend) await opts.onBuilderSend();
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'dd'.repeat(32) } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

test('主网小额实盘试单完整闭环（stopped+observe 冷启动 → 预检 → 25 USDC 开仓+STRC 对冲 → 50% 部分平仓 → 全量平仓+STRC 平空 → 18d apxUSD $5 闭环）', async () => {
  // ---- Part 1: apyUSD/USDC (6d) 冷启动 stopped + observe 完整开平仓闭环 ----
  {
    const dir = tempDir('apyx-fl-livetest-loop-');
    let nowMs = 1_800_000_000_000;
    const blk0 = 26_900_000;
    const snap = makeSnapshot({
      now: nowMs,
      blockNumber: blk0,
      cappedCr: 0.99,
      apxBuy: 0.96, // 仅 3% 折价，远低于自动入场阈值，证明试单不依赖自动插针条件
      apxSell: 0.96,
      strcMark: 100,
      morphoLiquidityUsdc: 500_000,
    });
    const chain = defaultMockChain({
      blockNumber: blk0,
      finalizedBlockNumber: blk0,
      operatorNonce: 10,
      usdcBalance: 40n * 1_000_000n, // 仅 40 USDC（< 100 正式阈值，验证小额试单可用）
      remainingEquityBudget: 40n * 1_000_000n,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxBuyPrice: 126_000_000n, // $1.26
        minSellPrice: 128_000_000n, // $1.28
        emergencyMinSellPrice: 110_000_000n,
        maxLtvBps: 7_600,
        emergencyLtvBps: 8_000,
        maxTotalDebt: 50_000n * 1_000_000n,
        maxDebtIncreasePerTx: 50_000n * 1_000_000n,
        maxEquityPerTx: 50n * 1_000_000n,
        maxEquityTopUpPerTx: 10n * 1_000_000n,
      },
    });
    const binanceState: FakeBinanceState = {
      bid: '99.90',
      ask: '100.10',
      now: () => nowMs,
      shortQty: '0',
      longQty: '0',
      openOrders: [],
      placed: [],
      accountBalance: { equity: '10000', available: '8000', maintMargin: '100' },
    };
    const openPrice1e8 = 120_000_000n; // $1.20/apyUSD <= $1.26 maxBuyPrice
    const closePrice1e8 = 130_000_000n; // $1.30/apyUSD >= $1.28 minSellPrice
    const builderCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    let wakeCount = 0;

    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      createRpcClient: () => makeFakeRpc(chain),
      binance: makeFakeBinance(binanceState),
      binanceBinding: BINANCE_BINDING,
      fetchImpl: makeLiveTestRouterFetch({
        openPrice1e8: () => openPrice1e8,
        closePrice1e8: () => closePrice1e8,
        builderCalls,
      }),
      onWakeFeed: () => { wakeCount++; },
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    const internal = engine as unknown as {
      reconcilePendingTxs: (sig: AbortSignal) => Promise<void>;
    };

    try {
      await engine.setupWallet(BASE_WALLET);
      const initView = engine.stateView();
      assert.equal(initView.status, 'stopped');
      assert.equal(initView.mode, 'observe');
      assert.equal(initView.sessionId, null);
      assert.equal(initView.latestQuote, null);

      // 1) 开仓只读预检（25 USDC）—— 不改写 latestQuote，返回完整 sizing / guardCheck / hedgeCheck
      const openPreview = await engine.liveTestPreview({
        direction: 'open',
        equityUsdc: 25,
        routerPreference: 'auto',
      });
      assert.equal(openPreview.ok, true, `开仓预检应通过，blockers=${openPreview.blockers.join(' | ')}`);
      assert.equal(openPreview.direction, 'open');
      assert.equal(openPreview.equityUsdc, 25);
      assert.equal(openPreview.guardCheck?.ok, true);
      assert.equal(openPreview.guardCheck?.limitKind, 'maxBuyPrice');
      assert.equal(openPreview.hedgeCheck?.enabled, true);
      assert.equal(openPreview.hedgeCheck?.ok, true);
      assert.equal(openPreview.hedgeCheck?.l205Ok, true);
      assert.ok(openPreview.warnings.some(w => w.includes('健康因子 Keeper')));
      assert.equal(engine.stateView().latestQuote, null, 'liveTestPreview 绝不得污染 stateView.latestQuote');

      // 2) 冷启动 stopped + observe 执行 25 USDC 实盘开仓试单
      const afterOpenSubmit = await engine.liveTestOpen({
        requestId: 'lt-open-1',
        expectedRevision: initView.revision,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'auto',
      }, 'sess-lt');
      assert.equal(afterOpenSubmit.status, 'stopped', '实盘试单绝不改动运行态 status');
      assert.equal(afterOpenSubmit.mode, 'observe', '实盘试单绝不改动默认模式 mode');
      assert.equal(afterOpenSubmit.sessionId, null, '实盘试单绝不创建自动运行 sessionId');
      assert.equal(engine.store.getMeta('runtime_intent'), null, '实盘试单绝不写入 runtime_intent');
      assert.ok(wakeCount >= 1, '提交实盘试单后应唤醒实时同步');
      assert.ok(builderCalls.length > 0, '应向私有 Builder 广播主网开仓交易');

      // 模拟链上打包终局并执行对账 + STRC 开空对冲
      const openTx = engine.store.listPendingExecTxs('live').find(t => t.kind === 'open')!;
      assert.ok(openTx, '应落盘在途 live open tx');
      const openColRaw = BigInt(openPreview.sizing!.estimatedApyOut18);
      const openFlashRaw = BigInt(openPreview.sizing!.flashAmountUsdc6);
      const openSharesRaw = openFlashRaw * 1_000_000n;
      const openBlk = blk0 + 1;
      chain.blockNumber = openBlk;
      chain.finalizedBlockNumber = openBlk;
      chain.blockHashes.set(openBlk, '0x' + '11'.repeat(32));
      chain.operatorNonce = 11;
      chain.collateralApy = openColRaw;
      chain.borrowShares = openSharesRaw;
      chain.debtUsdc = openFlashRaw;
      chain.usdcBalance = 15n * 1_000_000n;
      chain.remainingEquityBudget = 15n * 1_000_000n;
      chain.ltvBps = 7_000n;
      chain.healthFactor1e4 = 12_285n;
      chain.receipts.set(openTx.txHash.toLowerCase(), {
        transactionHash: openTx.txHash,
        status: '0x1',
        blockNumber: `0x${openBlk.toString(16)}`,
        blockHash: '0x' + '11'.repeat(32),
        effectiveGasPrice: '0x2540be400',
        gasUsed: '0x90000',
        logs: [
          makeMorphoBorrowLog(VAULT_ADDR, openFlashRaw, openSharesRaw),
          ...openSupplyAndBudget(openColRaw, 25n * 1_000_000n),
          makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, openColRaw, openFlashRaw),
        ],
      });
      await internal.reconcilePendingTxs(new AbortController().signal);
      await waitFor(() => {
        const p = engine.store.listActivePositions('live')[0];
        return Boolean(p && p.status === 'hedged');
      }, 2000, () => JSON.stringify(engine.store.listActivePositions('live')));

      const livePos = engine.store.listActivePositions('live')[0]!;
      assert.equal(livePos.status, 'hedged');
      assert.ok(Number(livePos.hedgeQty) > 0, '开仓确认后应自动完成 STRC 开空对冲');
      assert.ok(binanceState.placed.some(o => o.side === 'sell' && o.reduceOnly !== true), '应向 Binance 发送开空委托');

      // 3) 50% 按比例部分平仓预检（自动求解零补足安全 repayShares）
      const close50Preview = await engine.liveTestPreview({
        direction: 'close',
        closeRatioPct: 50,
        routerPreference: 'pendle',
      });
      assert.equal(close50Preview.ok, true, `50% 部分平仓预检应通过，blockers=${close50Preview.blockers.join(' | ')}`);
      assert.equal(close50Preview.closeAll, false);
      assert.equal(close50Preview.closeRatioPct, 50);
      assert.equal(close50Preview.guardCheck?.ok, true);
      assert.equal(close50Preview.ltvCheck?.ok, true);
      assert.equal(close50Preview.ltvCheck?.isPartialClose, true);
      assert.equal(close50Preview.topUpCheck?.ok, true);
      assert.equal(close50Preview.topUpCheck?.topUpNeededAtExpectedRaw, '0');
      assert.ok(close50Preview.resolvedWithdrawApyRaw && BigInt(close50Preview.resolvedWithdrawApyRaw) > 0n);
      assert.ok(close50Preview.resolvedRepayShares && BigInt(close50Preview.resolvedRepayShares) > 0n);
      assert.equal(close50Preview.unwindCheck?.applicable, true);
      assert.ok(Number(close50Preview.unwindCheck?.estimatedUnwindQty ?? '0') > 0);

      // 4) 按预检解析出的精确参数执行 50% 部分平仓
      const partWithdraw = BigInt(close50Preview.resolvedWithdrawApyRaw!);
      const partShares = BigInt(close50Preview.resolvedRepayShares!);
      assert.match(close50Preview.closeSnapshot ?? '', /^[0-9a-f]{64}$/);
      const ratioRequest = {
        confirmWallet: VAULT_ADDR,
        closeRatioPct: 50,
        expectedCloseSnapshot: close50Preview.closeSnapshot,
        withdrawApyRaw: partWithdraw.toString(),
        repayShares: partShares.toString(),
        routerPreference: 'pendle',
      };
      const callsBeforeClose = builderCalls.length;
      const expectRejected = async (id: string, change = {}, code = 'close_preview_changed') => {
        await assert.rejects(
          () => engine.manualDeLoop({ ...ratioRequest, requestId: id, ...change }, 'sess-lt'),
          (error: unknown) => error instanceof ContractError && error.code === code,
        );
        assert.equal(engine.store.listPendingExecTxs('live').length, 0);
        assert.equal(builderCalls.length, callsBeforeClose);
        assert.equal(engine.store.getPosition(livePos.id)?.status, 'hedged');
      };
      await expectRejected('lt-close-no-preview', { expectedCloseSnapshot: undefined }, 'invalid_close_preview');
      await expectRejected('lt-close-no-ratio', { closeRatioPct: undefined }, 'invalid_close_preview');
      await expectRejected('lt-close-ratio-changed', { closeRatioPct: 25 });
      await expectRejected('lt-close-withdraw-changed', { withdrawApyRaw: (partWithdraw - 1n).toString() });
      await expectRejected('lt-close-repay-changed', { repayShares: (partShares - 1n).toString() });
      await expectRejected('lt-close-position-changed', { positionId: livePos.id });
      // #247：GET /state 仍为旧缓存，只有执行器强制刷新才能发现抵押翻倍或借债份额变化。
      chain.collateralApy = openColRaw * 2n;
      assert.equal(engine.stateView().wallet.onchain?.positionState?.collateral, openColRaw.toString());
      await expectRejected('lt-close-collateral-changed');
      chain.collateralApy = openColRaw;
      chain.borrowShares += 1n;
      await expectRejected('lt-close-vault-shares-changed');
      chain.borrowShares = openSharesRaw;
      engine.store.updatePosition({ ...livePos, borrowSharesRaw: (openSharesRaw + 1n).toString() });
      await expectRejected('lt-close-position-shares-changed');
      engine.store.updatePosition(livePos);
      // 首次强刷匹配，模拟期间链上变化或 RPC 不可读仍须在签名前拒绝。
      chain.onEstimateGas = () => { chain.borrowShares += 1n; };
      await expectRejected('lt-close-estimate-changed');
      chain.borrowShares = openSharesRaw;
      chain.onEstimateGas = () => { chain.failRpc = true; };
      await expectRejected('lt-close-estimate-rpc', {}, 'rpc_unavailable');
      chain.failRpc = false;
      chain.onEstimateGas = undefined;
      await engine.manualDeLoop({ requestId: 'lt-close-50', ...ratioRequest }, 'sess-lt');
      const callsAfterClose = builderCalls.length;
      await engine.manualDeLoop({ requestId: 'lt-close-50', ...ratioRequest }, 'sess-lt');
      assert.equal(builderCalls.length, callsAfterClose);
      const partTx = engine.store.listPendingExecTxs('live').find(t => t.kind === 'deloop')!;
      assert.ok(partTx, '50% 部分平仓应落盘在途 live deloop tx');
      const partRepayAssets = (openFlashRaw * partShares + openSharesRaw - 1n) / openSharesRaw;
      const partProceeds = (partWithdraw * closePrice1e8) / (10n ** 20n);
      const partBlk = openBlk + 1;
      chain.blockNumber = partBlk;
      chain.finalizedBlockNumber = partBlk;
      chain.blockHashes.set(partBlk, '0x' + '22'.repeat(32));
      chain.operatorNonce = 12;
      chain.collateralApy = openColRaw - partWithdraw;
      chain.borrowShares = openSharesRaw - partShares;
      chain.debtUsdc = openFlashRaw > partRepayAssets ? openFlashRaw - partRepayAssets : 0n;
      chain.ltvBps = 5_500n;
      chain.receipts.set(partTx.txHash.toLowerCase(), {
        transactionHash: partTx.txHash,
        status: '0x1',
        blockNumber: `0x${partBlk.toString(16)}`,
        blockHash: '0x' + '22'.repeat(32),
        effectiveGasPrice: '0x2540be400',
        gasUsed: '0x80000',
        logs: deloopLogs(partWithdraw, partRepayAssets, partShares, partProceeds, FLASH_LOOP_CONTRACTS.pendleV4),
      });
      await internal.reconcilePendingTxs(new AbortController().signal);
      await waitFor(() => {
        const p = engine.store.getPosition(livePos.id)!;
        return BigInt(p.closedCollateralApyRaw) === partWithdraw && Number(p.unwoundHedgeQty) > 0;
      }, 2000);
      const afterPartPos = engine.store.getPosition(livePos.id)!;
      assert.equal(afterPartPos.status, 'hedged', '50% 部分平仓后剩余仓位保持 hedged');
      assert.ok(Number(afterPartPos.unwoundHedgeQty) > 0 && Number(afterPartPos.unwoundHedgeQty) < Number(afterPartPos.hedgeQty));

      // 5) 全量平仓预检与执行 + STRC 空单全部平清（只读预检不改写 latestQuote）
      const quoteBeforeAllPreview = engine.stateView().latestQuote;
      const closeAllPreview = await engine.liveTestPreview({
        direction: 'close',
        closeAll: true,
        routerPreference: 'auto',
      });
      assert.deepEqual(engine.stateView().latestQuote, quoteBeforeAllPreview, 'closeAll 预检不得改写 stateView.latestQuote');
      assert.equal(closeAllPreview.ok, true, `全量平仓预检应通过，blockers=${closeAllPreview.blockers.join(' | ')}`);
      assert.equal(closeAllPreview.closeAll, true);
      assert.equal(closeAllPreview.resolvedWithdrawApyRaw, chain.collateralApy.toString());
      assert.equal(closeAllPreview.resolvedRepayShares, chain.borrowShares.toString());
      assert.equal(closeAllPreview.unwindCheck?.remainingShortAfterClose, '0');

      await engine.manualDeLoop({
        requestId: 'lt-close-all',
        confirmWallet: VAULT_ADDR,
        closeAll: true,
        routerPreference: 'auto',
      }, 'sess-lt');
      const fullTx = engine.store.listPendingExecTxs('live').find(t => t.kind === 'deloop')!;
      assert.ok(fullTx);
      const remCol = chain.collateralApy;
      const remShares = chain.borrowShares;
      const remDebt = chain.debtUsdc;
      const fullProceeds = (remCol * closePrice1e8) / (10n ** 20n);
      const fullBlk = partBlk + 1;
      chain.blockNumber = fullBlk;
      chain.finalizedBlockNumber = fullBlk;
      chain.blockHashes.set(fullBlk, '0x' + '33'.repeat(32));
      chain.operatorNonce = 13;
      chain.collateralApy = 0n;
      chain.borrowShares = 0n;
      chain.debtUsdc = 0n;
      chain.ltvBps = 0n;
      const fullRouterAddr = fullTx.routerMode === 'paraswap'
        ? FLASH_LOOP_CONTRACTS.paraswapV62
        : FLASH_LOOP_CONTRACTS.pendleV4;
      chain.receipts.set(fullTx.txHash.toLowerCase(), {
        transactionHash: fullTx.txHash,
        status: '0x1',
        blockNumber: `0x${fullBlk.toString(16)}`,
        blockHash: '0x' + '33'.repeat(32),
        effectiveGasPrice: '0x2540be400',
        gasUsed: '0x80000',
        logs: deloopLogs(remCol, remDebt, remShares, fullProceeds, fullRouterAddr),
      });
      await internal.reconcilePendingTxs(new AbortController().signal);
      await waitFor(
        () => engine.store.getPosition(livePos.id)?.status === 'closed',
        2000,
        () => JSON.stringify({ pos: engine.store.getPosition(livePos.id), txs: engine.store.listRecentTxs(5), placed: binanceState.placed }),
      );

      const finalPos = engine.store.getPosition(livePos.id)!;
      assert.equal(finalPos.status, 'closed', '全量平仓后仓位与 STRC 空单应完全结清');
      assert.equal(finalPos.unwoundHedgeQty, finalPos.hedgeQty);
      const finalView = engine.stateView();
      assert.equal(finalView.status, 'stopped');
      assert.equal(finalView.mode, 'observe');
      assert.equal(finalView.sessionId, null);
      assert.equal(finalView.activePositions.length, 0);

      // 6) paused + live 与 running + live 同样支持小额实盘试单，且不改动当前 sessionId / status / mode
      // 常规 start(live) 仍要求 >= 100 USDC，先补充余额后再启动实盘并暂停
      chain.usdcBalance = 500n * 1_000_000n;
      chain.remainingEquityBudget = 500n * 1_000_000n;
      chain.guardConfig.maxEquityPerTx = 500n * 1_000_000n;
      const startedLive = await engine.start({
        requestId: 'lt-start-live',
        mode: 'live',
        expectedRevision: finalView.revision,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-lt');
      const liveSid = startedLive.sessionId!;
      await engine.pause({ requestId: 'lt-pause-live', expectedSessionId: liveSid }, 'sess-lt');
      const pausedOpen = await engine.liveTestOpen({
        requestId: 'lt-open-paused',
        expectedRevision: finalView.revision,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-lt');
      assert.equal(pausedOpen.status, 'paused');
      assert.equal(pausedOpen.mode, 'live');
      assert.equal(pausedOpen.sessionId, liveSid);
      await engine.stop({ requestId: 'lt-stop-live', expectedSessionId: liveSid }, 'sess-lt');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- Part 2: apyUSD/apxUSD (18d 免 STRC 对冲) $5 小额试单闭环 ----
  {
    const dir = tempDir('apyx-fl-livetest-apx18-');
    const nowMs = 1_800_000_000_000;
    const blk0 = 26_910_000;
    const apxMktId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
    const E18 = 10n ** 18n;
    const snap = makeSnapshot({ now: nowMs, blockNumber: blk0, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96 });
    const apxMktEntry = snap.morpho.markets.find(m => m.marketId.toLowerCase() === apxMktId);
    if (apxMktEntry) {
      apxMktEntry.borrowApy = 0.08;
      apxMktEntry.liquidityAssets = 200_000;
      apxMktEntry.liquidityUsd = 200_000;
    } else {
      snap.morpho.markets.push({
        ...snap.morpho.markets[0]!,
        marketId: apxMktId,
        label: 'apyUSD / apxUSD',
        loanSymbol: 'apxUSD',
        loanAddress: APYX_CONTRACTS.apxUsd,
        borrowApy: 0.08,
        liquidityAssets: 200_000,
        liquidityUsd: 200_000,
        oraclePrice: 1.45,
      });
    }
    const apxChain = defaultMockChain({
      blockNumber: blk0,
      finalizedBlockNumber: blk0,
      operatorNonce: 20,
      overrideMarketId: apxMktId,
      overrideLoanToken: APYX_CONTRACTS.apxUsd,
      overrideLoanDecimals: 18,
      overrideLltv: APYX_MORPHO_APY_APX_MARKET_PARAMS.lltv,
      oraclePrice: 1_450_000_000_000_000_000_000_000_000_000_000_000n, // 1.45 * 1e36 (18d loan / 18d col)
      usdcBalance: 10n * E18, // 仅 10 apxUSD
      remainingEquityBudget: 10n * E18,
      morphoAvailableUsdc: 200_000n * E18,
      guardConfig: {
        ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
        maxBuyPrice: 140_000_000n, // 1.40 apxUSD/apyUSD
        minSellPrice: 135_000_000n,
        emergencyMinSellPrice: 120_000_000n,
        maxLtvBps: 7_600,
        emergencyLtvBps: 8_000,
        maxTotalDebt: 50_000n * E18,
        maxDebtIncreasePerTx: 50_000n * E18,
        maxEquityPerTx: 100n * E18,
        maxEquityTopUpPerTx: 5n * E18,
      },
    });
    const engine = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => snap,
      createRpcClient: () => makeFakeRpc(apxChain),
      fetchImpl: makeLiveTestRouterFetch({
        openPrice1e8: () => 136_000_000n,
        closePrice1e8: () => 138_000_000n,
        loanToken: APYX_CONTRACTS.apxUsd,
        loanDecimals: 18,
      }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });
    try {
      await engine.setupWallet({ ...BASE_WALLET, marketId: apxMktId });
      const saved = await engine.saveConfig({
        requestId: 'lt-apx-cfg',
        expectedRevision: 1,
        config: { ...getDefaultFlashLoopConfigForMarket('apyusd-apxusd'), enableBinanceHedge: false },
      }, 'sess-apx');
      const prev = await engine.liveTestPreview({ direction: 'open', equityUsdc: 5 });
      assert.equal(prev.ok, true, `18d apxUSD $5 预检应通过，blockers=${prev.blockers.join(' | ')}`);
      assert.equal(prev.loanSymbol, 'apxUSD');
      assert.equal(prev.loanDecimals, 18);
      assert.equal(prev.hedgeCheck?.enabled, false);
      assert.equal(prev.hedgeCheck?.ok, true);

      // 免 Binance 确认即可直接完成 $5 实盘开仓试单
      const opened = await engine.liveTestOpen({
        requestId: 'lt-apx-open-5',
        expectedRevision: saved.revision,
        confirmWallet: VAULT_ADDR,
        equityUsdc: 5,
      }, 'sess-apx');
      assert.equal(opened.status, 'stopped');
      assert.equal(opened.mode, 'observe');
      const tx = engine.store.listPendingExecTxs('live').find(t => t.kind === 'open');
      assert.ok(tx, '18d apxUSD $5 试单应落盘实盘开仓交易');
    } finally {
      await engine.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('主网实盘试单安全门禁与失败路径（边界/运行态/价格护栏/紧急卖价/部分平仓约束/对冲门槛/hedging与Keeper分离/L205临时占号/halt_mode=live）', async () => {
  const dir = tempDir('apyx-fl-livetest-guards-');
  const nowMs = 1_800_000_000_000;
  const blk = 26_920_000;
  let strcMark = 100;
  let openPrice1e8 = 120_000_000n;
  let closePrice1e8 = 130_000_000n;
  let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark });
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk,
    operatorNonce: 30,
    usdcBalance: 500n * 1_000_000n,
    remainingEquityBudget: 500n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxBuyPrice: 126_000_000n,
      minSellPrice: 128_000_000n,
      emergencyMinSellPrice: 112_000_000n,
      maxLtvBps: 7_600,
      emergencyLtvBps: 8_000,
      maxTotalDebt: 50_000n * 1_000_000n,
      maxDebtIncreasePerTx: 50_000n * 1_000_000n,
      maxEquityPerTx: 500n * 1_000_000n,
      maxEquityTopUpPerTx: 5n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '0',
    longQty: '0',
    openOrders: [],
    placed: [],
    accountBalance: { equity: '10000', available: '8000', maintMargin: '100' },
  };
  let onBuilderSend: (() => Promise<void> | void) | undefined;
  const l205 = createApyxL205Coordinator({
    allowConcurrentSameAccount: false,
  });

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    l205Coordinator: l205,
    fetchImpl: makeLiveTestRouterFetch({
      openPrice1e8: () => openPrice1e8,
      closePrice1e8: () => closePrice1e8,
      onBuilderSend: async () => { if (onBuilderSend) await onBuilderSend(); },
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  const internal = engine as unknown as {
    bootRecovered: boolean;
    bootRecoveryError: string | null;
    rotatingOperator: boolean;
    pendingAutoResume: { targetStatus: 'running' | 'paused'; targetMode: 'observe' | 'live'; savedAt: number } | null;
    simConsecutiveReverts: number;
    status: 'stopped' | 'running' | 'paused' | 'halted';
    mode: 'observe' | 'live';
    haltReason: string | null;
    controlEpoch: number;
    sessionId: string | null;
    triggerHalt: (reason: string, kind?: 'ops' | 'security', modeOverride?: 'live' | 'observe') => void;
    deriveMarketContext: (s: ApyxSnapshotView, strcPrice: number | null, forMode?: 'live' | 'observe', fromBn?: boolean) => unknown;
    executeEmergencyDeLeverage: (params: Record<string, unknown>) => Promise<FlashLoopTxRecord | null>;
  };

  try {
    await engine.setupWallet(BASE_WALLET);

    // 1) 金额边界 (<5 / >1000) 拒 400；正式配置 saveConfig 仍维持 >=100
    for (const badEq of [4.99, 1_001, 0, -5]) {
      await assert.rejects(
        () => engine.liveTestOpen({
          requestId: `lt-bad-eq-${badEq}`,
          expectedRevision: 1,
          confirmWallet: VAULT_ADDR,
          confirmBinanceAccount: BINANCE_BINDING.accountId,
          equityUsdc: badEq,
        }, 'sess-g'),
        (e: unknown) => e instanceof ContractError && e.status === 400,
      );
    }
    await assert.rejects(
      () => engine.saveConfig({
        requestId: 'lt-save-below-100',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, equityPerTradeUsdc: 25 },
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 400,
      '正式配置 equityPerTradeUsdc 仍保持 >= 100 下限',
    );

    // 2) expectedRevision / confirmWallet / confirmBinanceAccount 校验
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-bad-rev',
        expectedRevision: 99,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'config_changed',
    );
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-bad-wallet',
        expectedRevision: 1,
        confirmWallet: '0x9999999999999999999999999999999999999999',
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'wallet_mismatch',
    );
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-bad-bn',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: 'wrong-acc',
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'binance_mismatch',
    );

    // 3) running + observe 拒 409 observe_running
    const obsSt = await engine.start({ requestId: 'lt-obs-run', mode: 'observe', expectedRevision: 1 }, 'sess-g');
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-during-obs',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'observe_running',
    );
    await engine.stop({ requestId: 'lt-obs-stop', expectedSessionId: obsSt.sessionId! }, 'sess-g');

    // 4) pendingAutoResume / halted / recovery_incomplete / foreign_live_state 拦截
    internal.pendingAutoResume = { targetStatus: 'running', targetMode: 'live', savedAt: nowMs };
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-autoresume',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'auto_resume_pending',
    );
    internal.pendingAutoResume = null;

    // 模拟冷启动恢复尚未完成（如换钥或恢复未就绪） -> 409 recovery_incomplete
    internal.bootRecovered = false;
    internal.bootRecoveryError = 'mock rpc boot fail';
    internal.rotatingOperator = true;
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-boot-err',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'recovery_incomplete',
    );
    internal.rotatingOperator = false;
    internal.bootRecovered = true;
    internal.bootRecoveryError = null;

    // 5) 买价超过金库 maxBuyPrice -> preview 报 guardCheck.ok=false，liveTestOpen 抛 409 且 simConsecutiveReverts 保持 0
    openPrice1e8 = 132_000_000n; // $1.32 > $1.26 maxBuyPrice
    const badBuyPrev = await engine.liveTestPreview({ direction: 'open', equityUsdc: 25 });
    assert.equal(badBuyPrev.ok, false);
    assert.equal(badBuyPrev.guardCheck?.ok, false);
    assert.equal(badBuyPrev.guardCheck?.code, 'price_exceeds_vault_max_buy');
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-maxbuy',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'price_exceeds_vault_max_buy',
    );
    assert.equal(internal.simConsecutiveReverts, 0, '前置买价护栏拦截不得消耗连续模拟回滚计数');
    openPrice1e8 = 120_000_000n;

    // 6) 对冲最小下单门槛（strcMark=300 时 $5 本金折算对冲量 < 0.1 minQty）与保证金不足
    strcMark = 300;
    binanceState.bid = '299.90';
    binanceState.ask = '300.10';
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark });
    const smallHedgePrev = await engine.liveTestPreview({ direction: 'open', equityUsdc: 5 });
    assert.equal(smallHedgePrev.ok, false);
    assert.equal(smallHedgePrev.hedgeCheck?.ok, false);
    assert.ok(
      smallHedgePrev.hedgeCheck?.minRequiredEquityUsdc !== null
      && smallHedgePrev.hedgeCheck!.minRequiredEquityUsdc! > 5,
      '对冲量不足时应给出建议最小试单本金 minRequiredEquityUsdc > 5',
    );
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-hedge-small',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 5,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'hedge_not_viable',
    );
    strcMark = 100;
    binanceState.bid = '99.90';
    binanceState.ask = '100.10';
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark });

    binanceState.accountBalance = { equity: '1000', available: '1', maintMargin: '50' };
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-low-margin',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'insufficient_hedge_margin',
    );
    binanceState.accountBalance = { equity: '10000', available: '8000', maintMargin: '100' };

    // 7) L205 临时占号：CoW 占号时拒 409 l205_blocked；liveTestOpen 在途期间 busy()=true / busySymbols 含 STRCUSDT；失败后 finally 干净释放
    const cowTok = l205.beginActivation('cow', BINANCE_ACCOUNT_KEY);
    assert.equal(cowTok.ok, true);
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-l205-cow',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'l205_blocked',
    );
    if (cowTok.ok) l205.releaseActivation('cow', cowTok.token);

    let sawBusyDuringOpen = false;
    let sawSymDuringOpen = false;
    let cowBlockedDuringOpen = false;
    chain.onEstimateGas = () => {
      sawBusyDuringOpen = engine.busy().length > 0;
      sawSymDuringOpen = engine.busySymbols().has('STRCUSDT');
      const probe = l205.beginActivation('cow', BINANCE_ACCOUNT_KEY);
      cowBlockedDuringOpen = !probe.ok;
      if (probe.ok) l205.releaseActivation('cow', probe.token);
    };
    chain.simulateRevertReason = 'mock revert to verify finally release';
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-finally-check',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.code === 'simulation_reverted',
    );
    chain.onEstimateGas = undefined;
    chain.simulateRevertReason = null;
    internal.simConsecutiveReverts = 0;
    assert.equal(sawBusyDuringOpen, true, '在途 liveTestOpen 期间 busy() 应非空');
    assert.equal(sawSymDuringOpen, true, '在途 liveTestOpen 期间 busySymbols() 应含 STRCUSDT');
    assert.equal(cowBlockedDuringOpen, true, '在途 liveTestOpen 期间临时 L205 令牌应阻止 CoW 并发占号');
    assert.equal(engine.busy().length, 0, '失败退出后 inFlightLiveTestOpenCount 须归零');
    const cowAfterFail = l205.beginActivation('cow', BINANCE_ACCOUNT_KEY);
    assert.equal(cowAfterFail.ok, true, '失败退出后 finally 必须干净释放临时 L205 令牌');
    if (cowAfterFail.ok) l205.releaseActivation('cow', cowAfterFail.token);

    // 8) 植入 1 笔活跃实盘持仓，验证平仓护栏、紧急卖价、部分平仓约束、hedging 互斥与 Keeper 分离、halt_mode='live'
    const col18 = 100n * 10n ** 18n; // 100 apyUSD (oracle $1.4355 -> value ~$143.55)
    const debt6 = 100n * 1_000_000n; // $100 debt -> LTV ~69.66% (< 76% maxLtvBps)
    const shares = 100n * 1_000_000n * 1_000_000n;
    chain.collateralApy = col18;
    chain.debtUsdc = debt6;
    chain.borrowShares = shares;
    chain.ltvBps = 6_966n;
    chain.healthFactor1e4 = 12_345n;
    binanceState.shortQty = '1.40';

    const livePosId = 'pos-lt-guard-1';
    engine.store.insertPosition({
      id: livePosId,
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 25,
      debtUsdc: 100,
      collateralApy: 100,
      equityUsdcRaw: '25000000',
      debtUsdcRaw: debt6.toString(),
      collateralApyRaw: col18.toString(),
      borrowSharesRaw: shares.toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap',
      openTxHash: '0x' + 'aa'.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '1.40',
      hedgeQty: '1.40',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0.05,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });

    // 8a) 卖价低于 minSellPrice -> 预览报 price_below_vault_min_sell，manualDeLoop 拒 409 price_below_vault_min_sell
    closePrice1e8 = 120_000_000n; // $1.20 < $1.28 minSellPrice
    const badSellPrev = await engine.liveTestPreview({ direction: 'close', closeAll: true });
    assert.equal(badSellPrev.ok, false);
    assert.equal(badSellPrev.guardCheck?.ok, false);
    assert.equal(badSellPrev.guardCheck?.code, 'price_below_vault_min_sell');
    await assert.rejects(
      () => engine.manualDeLoop({ requestId: 'lt-close-minsell', confirmWallet: VAULT_ADDR, closeAll: true }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'price_below_vault_min_sell',
    );

    // 8b) 紧急 LTV > emergencyLtvBps (8000 bps) 且严格降 LTV：卖价 $1.20 >= emergencyMinSellPrice ($1.12) 应放行！
    chain.debtUsdc = 120n * 1_000_000n; // 120 / 143.55 = 83.59% > 80% emergencyLtvBps
    chain.ltvBps = 8_359n;
    const emgSellPrev = await engine.liveTestPreview({
      direction: 'close',
      withdrawApyRaw: (50n * 10n ** 18n).toString(),
      repayShares: (52n * 1_000_000n * 1_000_000n).toString(), // 偿还 52% 债务 > 50% 撤押，严格降 LTV，且 50*1.20=$60 + $5 topUp >= $62.4
    });
    assert.equal(emgSellPrev.guardCheck?.limitKind, 'emergencyMinSellPrice', '超紧急 LTV 且严格降 LTV 应切换至 emergencyMinSellPrice');
    assert.equal(emgSellPrev.guardCheck?.ok, true);
    // 紧急 LTV 下不严格降 LTV（撤 50% 押仅还 40% 债） -> deloop_ltv_not_reduced
    closePrice1e8 = 130_000_000n;
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'lt-close-not-reduced',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: (50n * 10n ** 18n).toString(),
        repayShares: (40n * 1_000_000n * 1_000_000n).toString(),
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'deloop_ltv_not_reduced',
    );
    // 恢复正常 LTV
    chain.debtUsdc = debt6;
    chain.ltvBps = 6_966n;

    // 8c) 自定义越界 / 补足不足 / 部分平仓后 LTV 超 maxLtvBps
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'lt-close-over-col',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: (150n * 10n ** 18n).toString(),
        repayShares: shares.toString(),
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'invalid_deloop_amount',
    );
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'lt-close-over-shares',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: (10n * 10n ** 18n).toString(),
        repayShares: (shares + 1n).toString(),
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'invalid_deloop_amount',
    );
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'lt-close-topup-short',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: (10n * 10n ** 18n).toString(), // 卖 10 apyUSD 仅得 $13 + $5 topUp = $18 < $50 还债
        repayShares: (50n * 1_000_000n * 1_000_000n).toString(),
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'deloop_topup_insufficient',
    );
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'lt-close-post-ltv',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: (50n * 10n ** 18n).toString(), // 撤 50% 押只还 10% 债 -> 剩余 LTV ~125% > 76%
        repayShares: (10n * 1_000_000n * 1_000_000n).toString(),
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'deloop_post_ltv_exceeded',
    );

    // 8d) hedging 状态阻断 manualDeLoop (409 hedging_in_progress)，但绝不阻断 Keeper 紧急减仓 (keeperMode: true)
    const livePosNow = engine.store.getPosition(livePosId)!;
    engine.store.updatePosition({ ...livePosNow, status: 'hedging', updatedAt: nowMs });
    await assert.rejects(
      () => engine.manualDeLoop({ requestId: 'lt-close-hedging', confirmWallet: VAULT_ADDR, closeAll: true }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'hedging_in_progress',
    );
    const savedUsdcBal = chain.usdcBalance;
    chain.usdcBalance = 0n;
    chain.debtUsdc = 122n * 1_000_000n; // 122 / 143.55 = 84.99% > 80% emergencyLtvBps
    chain.ltvBps = 8_499n;
    internal.status = 'running';
    internal.mode = 'live';
    const keeperCtx = internal.deriveMarketContext(snap, 100, 'live', true);
    const keeperTx = await internal.executeEmergencyDeLeverage({
      blockNumber: blk + 1,
      ctx: keeperCtx,
      reason: 'Keeper 测试：hedging 状态不得阻断救命紧急减仓',
      signal: new AbortController().signal,
      expectedEpoch: internal.controlEpoch,
      expectedSessionId: internal.sessionId,
      keeperMode: true,
    });
    internal.status = 'stopped';
    internal.mode = 'observe';
    chain.usdcBalance = savedUsdcBal;
    chain.debtUsdc = debt6;
    chain.ltvBps = 6_966n;
    assert.ok(keeperTx, 'hedging 状态只阻断手动平仓，绝不得阻断 Keeper 紧急减仓');
    engine.store.updateTx({ ...keeperTx!, status: 'reverted', updatedAt: nowMs });
    engine.store.updatePosition({ ...livePosNow, status: 'hedged', updatedAt: nowMs });

    // 8e) 未结 role='hedge' 委托阻断 manualDeLoop (409 unsettled_hedges)
    engine.store.insertHedge({
      clientOrderId: 'coid-unsettled-hedge-1',
      positionId: livePosId,
      mode: 'live',
      role: 'hedge',
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell',
      positionSide: 'short',
      reduceOnly: false,
      orderType: 'LIMIT_IOC',
      limitPrice: '99.90',
      qty: '0.50',
      filledQty: '0',
      avgPrice: null,
      feeUsd: null,
      status: 'inflight',
      remoteId: 'rm-1',
      sentAt: nowMs,
      ackAt: null,
      error: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
    });
    await assert.rejects(
      () => engine.manualDeLoop({ requestId: 'lt-close-unsettled-h', confirmWallet: VAULT_ADDR, closeAll: true }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'unsettled_hedges',
    );

    // 8f) stopped + observe 下存在实盘持仓并触发 halt 时，必须持久化 halt_mode='live'
    internal.triggerHalt('测试实盘持仓停机', 'security');
    assert.equal(engine.store.getMeta('halt_mode'), 'live', '存在实盘敞口时 halt 必须持久化 halt_mode=live');

    // 8g) foreign_live_state：旧金库未结实盘阻止新金库开仓试单（vault_address 为不可变列，须插入旧金库持仓）
    internal.status = 'stopped';
    internal.haltReason = null;
    engine.store.insertPosition({
      ...engine.store.getPosition(livePosId)!,
      id: 'pos-lt-foreign-vault',
      openTxHash: '0x' + '77'.repeat(32),
      vaultAddress: '0x7777777777777777777777777777777777777777',
      updatedAt: nowMs,
    });
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'lt-open-foreign',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-g'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'foreign_live_state',
    );
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP routes: /api/apyx/flash-loop/live-test/preview 与 /live-test/open 只读令牌 403、CSRF、exactKeys、幂等与 fl-live-test-open 回执', async () => {
  const dir = tempDir('apyx-fl-http-livetest-');
  const harness = createHarness();
  const nowMs = 1_800_000_000_000;
  const snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark: 100 });
  const chain = defaultMockChain({
    usdcBalance: 100n * 1_000_000n,
    remainingEquityBudget: 100n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxBuyPrice: 126_000_000n,
      minSellPrice: 128_000_000n,
      maxLtvBps: 7_600,
      emergencyLtvBps: 8_000,
      maxTotalDebt: 50_000n * 1_000_000n,
      maxDebtIncreasePerTx: 50_000n * 1_000_000n,
      maxEquityPerTx: 100n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '0',
    longQty: '0',
    openOrders: [],
    placed: [],
    accountBalance: { equity: '10000', available: '8000', maintMargin: '100' },
  };
  const builderCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const fl = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => makeFakeRpc(chain),
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    fetchImpl: makeLiveTestRouterFetch({
      openPrice1e8: () => 120_000_000n,
      closePrice1e8: () => 130_000_000n,
      builderCalls,
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  await fl.setupWallet(BASE_WALLET);

  const readTokens = createReadTokens({ dir });
  const pubToken = readTokens.generate({ name: 'ro-pub', scopes: ['public'] });
  const portToken = readTokens.generate({ name: 'ro-port', scopes: ['portfolio'] });

  const moduleHttp = registerModuleHttp([
    apyxHttp({
      view: () => snap,
      history: range => ({
        range,
        from: nowMs - 86_400_000,
        to: nowMs,
        generatedAt: nowMs,
        storage: snap.storage,
        reference: APYX_REFERENCE,
        samples: [],
        oracleRounds: [],
      }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      flashLoop: fl,
    }),
  ]);
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'fl-lt-login',
    readTokens,
    moduleHttp,
    tradeRequests: { apyx: apyxTradeRequests(undefined, fl) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1) public 与 portfolio 只读令牌在两条新路由上均须返回 403
    for (const tok of [pubToken.token, portToken.token]) {
      for (const path of ['/api/apyx/flash-loop/live-test/preview', '/api/apyx/flash-loop/live-test/open']) {
        const res = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
          body: '{}',
        });
        assert.equal(res.status, 403, `只读令牌访问 ${path} 必须返回 403`);
      }
    }

    const loginRes = await fetch(`${base}/login?token=fl-lt-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const sesHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

    // 2) 缺 x-pa-executor 头须被 CSRF 拦截 403
    for (const path of ['/api/apyx/flash-loop/live-test/preview', '/api/apyx/flash-loop/live-test/open']) {
      const noCsrf = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(noCsrf.status, 403, `缺少 x-pa-executor 访问 ${path} 应被 CSRF 拦截 403`);
    }

    // 3) exactKeys 拒绝未知字段返回 400
    const badPrevKey = await fetch(`${base}/api/apyx/flash-loop/live-test/preview`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ direction: 'open', equityUsdc: 25, extraField: true }),
    });
    assert.equal(badPrevKey.status, 400);
    const badOpenKey = await fetch(`${base}/api/apyx/flash-loop/live-test/open`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({
        requestId: '77777777-7777-4777-8777-777777777701',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        bogus: 1,
      }),
    });
    assert.equal(badOpenKey.status, 400);

    // 4) POST /live-test/preview (open & close) 成功返回 200 且不改写 state.latestQuote
    const prevOpenRes = await fetch(`${base}/api/apyx/flash-loop/live-test/preview`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ direction: 'open', equityUsdc: 25, routerPreference: 'auto' }),
    });
    assert.equal(prevOpenRes.status, 200);
    const prevOpenJson = await prevOpenRes.json() as { ok: boolean; direction: string; equityUsdc: number };
    assert.equal(prevOpenJson.ok, true);
    assert.equal(prevOpenJson.direction, 'open');
    assert.equal(prevOpenJson.equityUsdc, 25);

    const prevCloseRes = await fetch(`${base}/api/apyx/flash-loop/live-test/preview`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ direction: 'close', closeAll: true }),
    });
    assert.equal(prevCloseRes.status, 200);
    const prevCloseJson = await prevCloseRes.json() as { ok: boolean; direction: string; blockers: string[] };
    assert.equal(prevCloseJson.direction, 'close');
    assert.equal(prevCloseJson.ok, false); // 无持仓应明确给出 blocker
    assert.ok(prevCloseJson.blockers.length > 0);
    assert.equal(fl.stateView().latestQuote, null);

    // #247：真实路由仍只显示缓存的 100，确认 25% 时强刷已变成 200，不得降级成固定数量提交。
    const refresh = () => (fl as unknown as { refreshWalletOnchainState(s: AbortSignal, force: boolean): Promise<boolean> })
      .refreshWalletOnchainState(new AbortController().signal, true);
    const before = { collateralApy: chain.collateralApy, borrowShares: chain.borrowShares, debtUsdc: chain.debtUsdc, ltvBps: chain.ltvBps };
    chain.collateralApy = 100n * 10n ** 18n;
    chain.borrowShares = 50n * 10n ** 12n;
    chain.debtUsdc = 50n * 10n ** 6n;
    chain.ltvBps = 3_483n;
    assert.equal(await refresh(), true);
    const preflight = await fetch(`${base}/api/apyx/flash-loop/live-test/preview`, {
      method: 'POST', headers: sesHeaders,
      body: JSON.stringify({ direction: 'close', closeRatioPct: 25, routerPreference: 'pendle' }),
    });
    assert.equal(preflight.status, 200);
    const preview = await preflight.json() as { closeSnapshot: string; resolvedWithdrawApyRaw: string; resolvedRepayShares: string };
    assert.match(preview.closeSnapshot, /^[0-9a-f]{64}$/);
    assert.equal(preview.resolvedWithdrawApyRaw, (25n * 10n ** 18n).toString());
    chain.collateralApy *= 2n;
    const cached = await fetch(`${base}/api/apyx/flash-loop/state`, { headers: sesHeaders });
    assert.equal(cached.status, 200);
    const cachedState = await cached.json() as ReturnType<typeof fl.stateView>;
    assert.equal(cachedState.wallet.onchain?.positionState?.collateral, (100n * 10n ** 18n).toString());
    const rejected = await fetch(`${base}/api/trade-requests/v1/write/apyx/flash-loop/deloop`, {
      method: 'POST', headers: sesHeaders,
      body: JSON.stringify({
        requestId: '77777777-7777-4777-8777-777777777247', confirmWallet: VAULT_ADDR,
        closeRatioPct: 25, expectedCloseSnapshot: preview.closeSnapshot, routerPreference: 'pendle',
        withdrawApyRaw: preview.resolvedWithdrawApyRaw, repayShares: preview.resolvedRepayShares,
      }),
    });
    assert.equal(rejected.status, 409);
    assert.match(await rejected.text(), /close_preview_changed/);
    assert.equal(builderCalls.length, 0);
    assert.equal(fl.store.listPendingExecTxs('live').length, 0);
    Object.assign(chain, before);
    assert.equal(await refresh(), true);

    // 5) POST /live-test/open 幂等重放 + request_reused 409 + apyxTradeRequests fl-live-test-open 回执
    const openReqId = '77777777-7777-4777-8777-777777777702';
    const openPayload = {
      requestId: openReqId,
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'auto',
    };
    const openRes1 = await fetch(`${base}/api/apyx/flash-loop/live-test/open`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify(openPayload),
    });
    assert.equal(openRes1.status, 200);
    const callsAfterFirst = builderCalls.length;
    assert.ok(callsAfterFirst > 0);

    // 相同 requestId + 相同载荷重放 -> 返回 200 且零重复广播
    const openResReplay = await fetch(`${base}/api/apyx/flash-loop/live-test/open`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify(openPayload),
    });
    assert.equal(openResReplay.status, 200);
    assert.equal(builderCalls.length, callsAfterFirst, '相同 requestId 重放不得重复向 Builder 发单');

    // 相同 requestId + 不同金额 -> 409 request_reused
    const openResMismatch = await fetch(`${base}/api/apyx/flash-loop/live-test/open`, {
      method: 'POST',
      headers: sesHeaders,
      body: JSON.stringify({ ...openPayload, equityUsdc: 30 }),
    });
    assert.equal(openResMismatch.status, 409);

    // /api/trade-requests/v1/status 查到 fl-live-test-open 已受理回执
    const trStatusRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=fl-live-test-open&requestId=${openReqId}`,
      { headers: { cookie } },
    );
    assert.equal(trStatusRes.status, 200);
    const trJson = await trStatusRes.json() as { state: string; receipt?: { reference?: { id: string } } };
    assert.equal(trJson.state, 'accepted');
    assert.ok(trJson.receipt?.reference?.id?.startsWith('0x'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fl.drain();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主网实盘试单 R3 审查回归：Kill-Switch/stop 签名前抢占、纯只读预检零污染、报价重算收敛、满额撤押欠还拦截、RPC fail-closed、maxBuyPrice=0/halted/running+live/多仓越界/L207', async () => {
  const dir = tempDir('apyx-fl-r3-reg-');
  let nowMs = 1_800_000_000_000;
  let blk = 26_920_000;
  let snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark: 100, morphoLiquidityUsdc: 500_000 });
  const chain = defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk,
    operatorNonce: 30,
    usdcBalance: 100n * 1_000_000n,
    remainingEquityBudget: 100n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxBuyPrice: 140_000_000n,
      minSellPrice: 128_000_000n,
      emergencyMinSellPrice: 112_000_000n,
      maxLtvBps: 7_600,
      emergencyLtvBps: 8_000,
      maxTotalDebt: 50_000n * 1_000_000n,
      maxDebtIncreasePerTx: 50_000n * 1_000_000n,
      maxEquityPerTx: 100n * 1_000_000n,
      maxEquityTopUpPerTx: 10n * 1_000_000n,
    },
  });
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '0',
    longQty: '0',
    openOrders: [],
    placed: [],
    accountBalance: { equity: '10000', available: '8000', maintMargin: '100' },
  };
  let openPrice1e8 = 120_000_000n;
  let closePrice1e8 = 130_000_000n;
  let failRpc = false;
  let paraswapPriceCalls = 0;
  let quotePauseHook: ((signal?: AbortSignal | null) => Promise<void>) | null = null;
  const builderCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];

  const baseRpc = makeFakeRpc(chain);
  const hookRpc: RpcClient = {
    async request(method, params) {
      if (failRpc) throw new Error('mock rpc unavailable');
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (failRpc) throw new Error('mock rpc unavailable');
      return baseRpc.batch(calls);
    },
  };
  const baseFetch = makeLiveTestRouterFetch({
    openPrice1e8: () => openPrice1e8,
    closePrice1e8: () => closePrice1e8,
    builderCalls,
  });
  const hookFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.paraswap.io/prices')) {
      paraswapPriceCalls += 1;
      if (quotePauseHook) {
        const fn = quotePauseHook;
        quotePauseHook = null;
        await fn(init?.signal);
      }
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    createRpcClient: () => hookRpc,
    binance: makeFakeBinance(binanceState),
    binanceBinding: BINANCE_BINDING,
    fetchImpl: hookFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  const internal = engine as unknown as {
    status: string;
    mode: string;
    onchainError: string | null;
    lastWalletPollAt: number;
    l205BlockedReason: string | null;
    lastL205CheckAt: number;
    strcSamples: unknown[];
    simConsecutiveReverts: number;
    haltReason: string | null;
  };

  try {
    await engine.setupWallet(BASE_WALLET);
    const pollAtBefore = internal.lastWalletPollAt;

    // 1) P1-1: liveTestPreview 正常调用与中途 abort 均零副作用（不写 strcSamples / lastWalletPollAt / onchainError / l205BlockedReason）
    assert.equal(internal.strcSamples.length, 0);
    const prevOk = await engine.liveTestPreview({ direction: 'open', equityUsdc: 25 });
    assert.equal(prevOk.ok, true, `冷启动只读预检应通过，blockers=${prevOk.blockers.join(' | ')}`);
    assert.equal(internal.strcSamples.length, 0, '只读预检不得写入 strcSamples');
    assert.equal(internal.lastWalletPollAt, pollAtBefore, '只读预检不得修改 lastWalletPollAt');
    assert.equal(internal.onchainError, null, '只读预检不得污染 onchainError');
    assert.equal(internal.l205BlockedReason, null, '只读预检不得污染 l205BlockedReason');
    assert.equal(internal.lastL205CheckAt, 0, '只读预检不得修改 lastL205CheckAt');

    const abortCtrl = new AbortController();
    quotePauseHook = async sig => {
      abortCtrl.abort();
      if (sig?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    await assert.rejects(() => engine.liveTestPreview({ direction: 'open', equityUsdc: 25 }, abortCtrl.signal));
    assert.equal(internal.onchainError, null, '中止只读预检绝不得写入 onchainError');
    assert.equal(internal.l205BlockedReason, null, '中止只读预检绝不得写入 l205BlockedReason');

    // 2) P0-1a: stopped + observe 在途 liveTestOpen 被 Kill-Switch preemptInFlightLiveTestOpens() 在签名前拦截，零签名零广播
    let releasePause!: () => void;
    let enteredPause!: () => void;
    const enteredPromise = new Promise<void>(r => { enteredPause = r; });
    const releasePromise = new Promise<void>(r => { releasePause = r; });
    quotePauseHook = async sig => {
      enteredPause();
      await new Promise<void>((resolve, reject) => {
        if (sig?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        sig?.addEventListener('abort', onAbort, { once: true });
        void releasePromise.then(() => { sig?.removeEventListener('abort', onAbort); resolve(); });
      });
    };
    const openP1 = engine.liveTestOpen({
      requestId: 'r3-preempt-1',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'paraswap',
    }, 'sess-r3');
    await enteredPromise;
    const preemptRes = engine.preemptInFlightLiveTestOpens();
    assert.equal(preemptRes.preempted, true);
    assert.equal(preemptRes.inFlightLiveTestOpens, 1);
    assert.equal(preemptRes.pendingLiveTxs, 0);
    releasePause();
    await assert.rejects(() => openP1);
    assert.equal(builderCalls.length, 0, 'Kill-Switch 签名前抢占不得向 Builder 广播');
    assert.equal(engine.store.listRecentTxs(10).length, 0, 'Kill-Switch 签名前抢占不得落盘任何交易');
    assert.equal(engine.busy().length, 0);

    // 2b) P0-R2-1a: lifecycleQueue 中排队等候的 liveTestOpen 同样被 Kill-Switch preemptInFlightLiveTestOpens() 同步抢占，零签名零广播
    let enteredQueueA!: () => void;
    let releaseQueueA!: () => void;
    const enteredQueueAP = new Promise<void>(r => { enteredQueueA = r; });
    const releaseQueueAP = new Promise<void>(r => { releaseQueueA = r; });
    quotePauseHook = async sig => {
      enteredQueueA();
      await new Promise<void>((resolve, reject) => {
        if (sig?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        sig?.addEventListener('abort', onAbort, { once: true });
        void releaseQueueAP.then(() => { sig?.removeEventListener('abort', onAbort); resolve(); });
      });
    };
    const openQueuedA = engine.liveTestOpen({
      requestId: 'r3-queue-ks-a',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'paraswap',
    }, 'sess-r3');
    await enteredQueueAP;
    // 命令 B 在命令 A 占着 lifecycleQueue 时入队等待
    const openQueuedB = engine.liveTestOpen({
      requestId: 'r3-queue-ks-b',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'paraswap',
    }, 'sess-r3');
    const preemptQueuedRes = engine.preemptInFlightLiveTestOpens();
    assert.equal(preemptQueuedRes.preempted, true);
    assert.equal(preemptQueuedRes.inFlightLiveTestOpens, 2, 'Kill-Switch 必须同时感知运行中与排队中的 liveTestOpen');
    releaseQueueA();
    await assert.rejects(() => openQueuedA);
    await assert.rejects(
      () => openQueuedB,
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'session_changed',
    );
    assert.equal(builderCalls.length, 0, '排队中的 liveTestOpen 被 Kill-Switch 抢占后绝不得签发广播');
    assert.equal(engine.store.listRecentTxs(10).length, 0);
    assert.equal(engine.busy().length, 0);

    // 3) P0-1b + P0-R2-1b: running + live 下运行中与排队中（且未传 expectedSessionId）的 liveTestOpen 均被 stop() 同步抢占
    const runSt1 = await engine.start({
      requestId: 'r3-start-for-stop',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r3');
    let enteredPause2!: () => void;
    let releasePause2!: () => void;
    const enteredP2 = new Promise<void>(r => { enteredPause2 = r; });
    const releaseP2 = new Promise<void>(r => { releasePause2 = r; });
    quotePauseHook = async sig => {
      enteredPause2();
      await new Promise<void>((resolve, reject) => {
        if (sig?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        sig?.addEventListener('abort', onAbort, { once: true });
        void releaseP2.then(() => { sig?.removeEventListener('abort', onAbort); resolve(); });
      });
    };
    const openP2 = engine.liveTestOpen({
      requestId: 'r3-stop-preempt-1',
      expectedRevision: 1,
      expectedSessionId: runSt1.sessionId!,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'paraswap',
    }, 'sess-r3');
    await enteredP2;
    const openP2QueuedNoSid = engine.liveTestOpen({
      requestId: 'r3-stop-preempt-queued-nosid',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
      routerPreference: 'paraswap',
    }, 'sess-r3');
    const stopPromise = engine.stop({ requestId: 'r3-stop-1', expectedSessionId: runSt1.sessionId! }, 'sess-r3');
    releasePause2();
    await assert.rejects(() => openP2);
    await assert.rejects(
      () => openP2QueuedNoSid,
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'session_changed',
    );
    const afterStop = await stopPromise;
    assert.equal(afterStop.status, 'stopped');
    assert.equal(builderCalls.length, 0, 'stop() 同步抢占不得签名广播运行中或排队中的在途试单');
    assert.equal(engine.store.listRecentTxs(10).length, 0);
    assert.equal(internal.onchainError, null, 'P2-R2-2: 抢占中止试单不得污染共享 onchainError');

    // 4) P1-2: 开仓预检在真实路由报价比 spot 更差时二次重算 sizing 并收敛（对齐 open-loop.ts）
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.85, apxSell: 0.85, strcMark: 100, morphoLiquidityUsdc: 500_000 });
    openPrice1e8 = 135_000_000n; // $1.35 > spot $1.2325, <= maxBuyPrice $1.40
    const beforeCalls = paraswapPriceCalls;
    const retryPrev = await engine.liveTestPreview({ direction: 'open', equityUsdc: 25, routerPreference: 'paraswap' });
    assert.equal(retryPrev.ok, true, `路由更差时二次重算预检应收敛通过，blockers=${retryPrev.blockers.join(' | ')}`);
    assert.ok(paraswapPriceCalls - beforeCalls >= 2, '报价更差触发二次重算时应再次询价');
    assert.ok(
      retryPrev.sizing && retryPrev.sizing.effectiveOracleLtvBps <= 7_600,
      '重算后有效 LTV 须落回 maxLtvBps 以内',
    );
    snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark: 100, morphoLiquidityUsdc: 500_000 });
    openPrice1e8 = 120_000_000n;

    // 5) P2-2: maxBuyPrice === 0n 必须 fail-closed 拦截且不消耗 simConsecutiveReverts
    const savedMaxBuy = chain.guardConfig.maxBuyPrice;
    chain.guardConfig.maxBuyPrice = 0n;
    const zeroMaxPrev = await engine.liveTestPreview({ direction: 'open', equityUsdc: 25 });
    assert.equal(zeroMaxPrev.ok, false);
    assert.equal(zeroMaxPrev.guardCheck?.code, 'price_exceeds_vault_max_buy');
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'r3-maxbuy-zero',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'price_exceeds_vault_max_buy',
    );
    assert.equal(internal.simConsecutiveReverts, 0);
    chain.guardConfig.maxBuyPrice = savedMaxBuy;

    // 6) P2-5: halted 态拒 409 halted；running + live 态开仓试单成功并保持 running + live + sessionId 不变
    internal.status = 'halted';
    internal.haltReason = '测试停机态';
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'r3-halted-open',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'halted',
    );
    internal.status = 'stopped';
    internal.haltReason = null;

    const runSt2 = await engine.start({
      requestId: 'r3-start-live-open',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-r3');
    const afterRunningOpen = await engine.liveTestOpen({
      requestId: 'r3-running-live-open',
      expectedRevision: 1,
      expectedSessionId: runSt2.sessionId!,
      confirmWallet: VAULT_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
      equityUsdc: 25,
    }, 'sess-r3');
    assert.equal(afterRunningOpen.status, 'running');
    assert.equal(afterRunningOpen.mode, 'live');
    assert.equal(afterRunningOpen.sessionId, runSt2.sessionId);
    assert.ok(builderCalls.length > 0);
    // 清理该笔在途交易并停止以便后续平仓测试
    for (const t of engine.store.listRecentTxs(10)) {
      if (t.status === 'inflight' || t.status === 'prepared') {
        engine.store.updateTx({ ...t, status: 'reverted', updatedAt: nowMs });
      }
    }
    await engine.stop({ requestId: 'r3-stop-after-open', expectedSessionId: runSt2.sessionId! }, 'sess-r3');

    // 7) P1-3 + P1-4 + P2-4: 植入两笔活跃实盘持仓，验证满额撤押欠还、closeAll 互斥、多仓单仓超额、RPC 失败 fail-closed
    const col18 = 100n * 10n ** 18n;
    const debt6 = 100n * 1_000_000n;
    const shares = 100n * 1_000_000n * 1_000_000n;
    chain.collateralApy = col18;
    chain.debtUsdc = debt6;
    chain.borrowShares = shares;
    chain.ltvBps = 6_966n;
    chain.healthFactor1e4 = 12_345n;
    const makePos = (id: string, txSuffix: string) => ({
      id,
      mode: 'live' as const,
      status: 'hedged' as const,
      vaultAddress: VAULT_ADDR,
      equityUsdc: 12.5,
      debtUsdc: 50,
      collateralApy: 50,
      equityUsdcRaw: '12500000',
      debtUsdcRaw: (50n * 1_000_000n).toString(),
      collateralApyRaw: (50n * 10n ** 18n).toString(),
      borrowSharesRaw: (50n * 1_000_000n * 1_000_000n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: '1450000000000000000',
      routerUsed: 'paraswap' as const,
      openTxHash: '0x' + txSuffix.repeat(32),
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '0.50',
      hedgeQty: '0.50',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0.02,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      marketKey: 'apyusd-usdc',
      marketId: MOCK_MARKET_ID,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
      closedAt: null,
    });
    engine.store.insertPosition(makePos('pos-r3-a', 'a1'));
    engine.store.insertPosition(makePos('pos-r3-b', 'b2'));

    // P1-3a: closeAll 与自定义参数/closeRatioPct 互斥 -> 400 invalid_amount
    await assert.rejects(
      () => engine.liveTestPreview({ direction: 'close', closeAll: true, withdrawApy: '50' }),
      (e: unknown) => e instanceof ContractError && e.status === 400 && e.code === 'invalid_amount',
    );
    await assert.rejects(
      () => engine.liveTestPreview({ direction: 'close', closeAll: true, closeRatioPct: 50 }),
      (e: unknown) => e instanceof ContractError && e.status === 400 && e.code === 'invalid_amount',
    );
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r3-closeall-mutex',
        confirmWallet: VAULT_ADDR,
        closeAll: true,
        withdrawApy: '50',
        repayShares: '1000',
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 400 && e.code === 'invalid_amount',
    );

    // P1-3b: 撤光全部抵押但 repayShares < borrowShares -> 预览与执行均按 deloop_post_ltv_exceeded 拒绝
    const badFullColPrev = await engine.liveTestPreview({
      direction: 'close',
      withdrawApyRaw: col18.toString(),
      repayShares: (shares / 2n).toString(),
    });
    assert.equal(badFullColPrev.ok, false);
    assert.equal(badFullColPrev.ltvCheck?.ok, false);
    assert.equal(badFullColPrev.ltvCheck?.code, 'deloop_post_ltv_exceeded');
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r3-fullcol-halfshares',
        confirmWallet: VAULT_ADDR,
        withdrawApyRaw: col18.toString(),
        repayShares: (shares / 2n).toString(),
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'deloop_post_ltv_exceeded',
    );

    // P2-4: 多仓指定 positionId 且自定义 withdrawApyRaw 超过该单仓剩余抵押（80 > 50）-> 预检与执行均拦截
    const overSinglePrev = await engine.liveTestPreview({
      direction: 'close',
      positionId: 'pos-r3-a',
      withdrawApyRaw: (80n * 10n ** 18n).toString(),
      repayShares: (80n * 1_000_000n * 1_000_000n).toString(),
    });
    assert.equal(overSinglePrev.ok, false);
    assert.ok(overSinglePrev.blockers.some(b => /超过指定持仓/.test(b)));
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r3-multi-over-single',
        confirmWallet: VAULT_ADDR,
        positionId: 'pos-r3-a',
        withdrawApyRaw: (80n * 10n ** 18n).toString(),
        repayShares: (80n * 1_000_000n * 1_000_000n).toString(),
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'invalid_deloop_amount',
    );

    // P1-4: 即使已有陈旧 onchainStatus，live manualDeLoop 刷新链上失败必须 fail-closed 返回 502 rpc_unavailable
    failRpc = true;
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r3-rpc-down-deloop',
        confirmWallet: VAULT_ADDR,
        closeAll: true,
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 502 && e.code === 'rpc_unavailable',
    );
    failRpc = false;

    // 8) P2-5: L207 删除磁盘钱包文件吊销后，liveTestOpen 与 manualDeLoop 均须拒绝
    rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
    await assert.rejects(
      () => engine.liveTestOpen({
        requestId: 'r3-l207-open',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409,
    );
    await assert.rejects(
      () => engine.manualDeLoop({
        requestId: 'r3-l207-close',
        confirmWallet: VAULT_ADDR,
        closeAll: true,
      }, 'sess-r3'),
      (e: unknown) => e instanceof ContractError && e.status === 409,
    );
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('主网实盘试单 R3 三轮边界回归：在途钱包/L205(协调器+直连)中止零污染、public_rpc submitSignal 隔离、18s 预检超时 504、无仓 confirmedLiveWallet 502 与 shutdown 排队中止', async t => {
  const dir = tempDir('apyx-fl-r3-round3-');
  const dirCoord = tempDir('apyx-fl-r3-round3-coord-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_930_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark: 100, morphoLiquidityUsdc: 500_000 });
  const getSnap = () => snap;
  const makeChain = () => defaultMockChain({
    blockNumber: blk,
    finalizedBlockNumber: blk,
    operatorNonce: 40,
    usdcBalance: 100n * 1_000_000n,
    remainingEquityBudget: 100n * 1_000_000n,
    guardConfig: {
      ...DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      maxBuyPrice: 140_000_000n,
      minSellPrice: 128_000_000n,
      emergencyMinSellPrice: 112_000_000n,
      maxLtvBps: 7_600,
      emergencyLtvBps: 8_000,
      maxTotalDebt: 50_000n * 1_000_000n,
      maxDebtIncreasePerTx: 50_000n * 1_000_000n,
      maxEquityPerTx: 100n * 1_000_000n,
      maxEquityTopUpPerTx: 10n * 1_000_000n,
    },
  });
  const chain = makeChain();
  const baseRpc = makeFakeRpc(chain);
  const binanceState: FakeBinanceState = {
    bid: '99.90',
    ask: '100.10',
    now: () => nowMs,
    shortQty: '0',
    longQty: '0',
    openOrders: [],
    placed: [],
    accountBalance: { equity: '10000', available: '8000', maintMargin: '100' },
  };
  let failRpc = false;
  let walletBatchHook: ((signal: AbortSignal) => Promise<void>) | null = null;
  let sendRawTxHook: ((signal: AbortSignal) => Promise<void>) | null = null;
  let binanceAccountHook: ((signal?: AbortSignal) => Promise<void>) | null = null;
  let quotePauseHook: ((signal?: AbortSignal | null) => Promise<void>) | null = null;
  const builderCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  let sentRawTxCount = 0;

  const baseBinance = makeFakeBinance(binanceState);
  const hookBinance: VenueConnector = {
    ...baseBinance,
    async account(binding, symbols, opts) {
      if (binanceAccountHook) {
        const fn = binanceAccountHook;
        binanceAccountHook = null;
        await fn(opts?.signal);
      }
      return baseBinance.account!(binding, symbols, opts);
    },
  };
  const baseFetch = makeLiveTestRouterFetch({
    openPrice1e8: () => 120_000_000n,
    closePrice1e8: () => 130_000_000n,
    builderCalls,
  });
  const hookFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.paraswap.io/prices') && quotePauseHook) {
      const fn = quotePauseHook;
      quotePauseHook = null;
      await fn(init?.signal);
    }
    return baseFetch(input, init);
  }) as typeof fetch;

  const createHookRpc = (_url: string, signal: AbortSignal): RpcClient => ({
    async request(method, params) {
      if (failRpc) throw new Error('mock rpc unavailable');
      if (method === 'eth_sendRawTransaction') {
        sentRawTxCount += 1;
        if (sendRawTxHook) {
          const fn = sendRawTxHook;
          sendRawTxHook = null;
          await fn(signal);
        }
      }
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (failRpc) throw new Error('mock rpc unavailable');
      if (walletBatchHook) {
        const fn = walletBatchHook;
        walletBatchHook = null;
        await fn(signal);
      }
      return baseRpc.batch(calls);
    },
  });

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: getSnap,
    createRpcClient: createHookRpc,
    binance: hookBinance,
    binanceBinding: BINANCE_BINDING,
    fetchImpl: hookFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });
  const internal = engine as unknown as {
    onchainError: string | null;
    l205BlockedReason: string | null;
    lastL205CheckAt: number;
  };

  try {
    await engine.setupWallet(BASE_WALLET);
    const waitUntilAbort = (sig?: AbortSignal | null) => new Promise<void>((_, reject) => {
      if (sig?.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
      sig?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });

    const raceEntered = async (entered: Promise<void>, op: Promise<unknown>, label: string): Promise<void> => {
      await Promise.race([
        entered,
        op.then(
          () => { throw new Error(`${label} 在到达挂起钩子前即已成功结束`); },
          err => { throw new Error(`${label} 在到达挂起钩子前即已拒绝: ${err instanceof Error ? err.message : String(err)}`); },
        ),
      ]);
    };

    // 1a) P2-R2-2: 在共享 recoverOnBoot 等待期间抢占 liveTestOpen -> 试单立即中止，但共享 recoverOnBoot 信号不被误杀、放行后正常完成恢复
    await t.test('1a) 抢占 liveTestOpen 不误杀共享 recoverOnBoot', async () => {
      let enteredBoot!: () => void;
      let releaseBoot!: () => void;
      const enteredBootP = new Promise<void>(r => { enteredBoot = r; });
      const releaseBootP = new Promise<void>(r => { releaseBoot = r; });
      let bootSigAbortedAfterPreempt = true;
      walletBatchHook = async sig => {
        enteredBoot();
        await releaseBootP;
        bootSigAbortedAfterPreempt = sig.aborted;
      };
      const openBootAbort = engine.liveTestOpen({
        requestId: 'r3-r3-boot-abort',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      await raceEntered(enteredBootP, openBootAbort, 'step1a-boot-abort');
      assert.equal(engine.preemptInFlightLiveTestOpens().preempted, true);
      await assert.rejects(() => openBootAbort);
      releaseBoot();
      await engine.maintenanceTick();
      assert.equal(bootSigAbortedAfterPreempt, false, 'P2-R2-2: 抢占单次试单绝不得中止共享 recoverOnBoot 的信号');
      assert.equal(internal.onchainError, null);
    });

    // 1b) P2-R2-2: bootRecovered=true 后在 refreshWalletOnchainState 异步等待期间抢占中止 -> 不污染共享 onchainError
    await t.test('1b) refreshWalletOnchainState 中止零污染', async () => {
      let enteredWallet!: () => void;
      const enteredWalletP = new Promise<void>(r => { enteredWallet = r; });
      walletBatchHook = async sig => {
        enteredWallet();
        await waitUntilAbort(sig);
      };
      const openWalletAbort = engine.liveTestOpen({
        requestId: 'r3-r3-wallet-abort',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      await raceEntered(enteredWalletP, openWalletAbort, 'step1b-wallet-abort');
      assert.equal(engine.preemptInFlightLiveTestOpens().preempted, true);
      await assert.rejects(() => openWalletAbort);
      assert.equal(internal.onchainError, null, 'P2-R2-2: refreshWalletOnchainState 中止不得污染共享 onchainError');
    });

    // 2a) P2-R3-1（直连 binance.account 路径）: 在 refreshL205Status 等待期间抢占中止 -> 不污染 l205BlockedReason 且回滚 lastL205CheckAt
    await t.test('2a) 直连 refreshL205Status 中止零污染', async () => {
      const prevL205CheckAt = internal.lastL205CheckAt;
      nowMs += 16_000;
      let enteredL205!: () => void;
      const enteredL205P = new Promise<void>(r => { enteredL205 = r; });
      binanceAccountHook = async sig => {
        enteredL205();
        await waitUntilAbort(sig);
      };
      const openL205Abort = engine.liveTestOpen({
        requestId: 'r3-r3-l205-direct-abort',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      await raceEntered(enteredL205P, openL205Abort, 'step2a-l205-direct');
      assert.equal(engine.preemptInFlightLiveTestOpens().preempted, true);
      await assert.rejects(() => openL205Abort);
      assert.equal(internal.l205BlockedReason, null, 'P2-R3-1: 直连 refreshL205Status 中止不得污染 l205BlockedReason');
      assert.equal(internal.lastL205CheckAt, prevL205CheckAt, 'P2-R3-1: 直连 refreshL205Status 中止须恢复 lastL205CheckAt');
    });

    // 2b) P2-R3-1（共享 l205Coordinator 路径）: verifyAccount 吞 AbortError 返回 blocked 时同样不污染共享状态
    await t.test('2b) 协调器 refreshL205Status 中止零污染', async () => {
      const coord = createApyxL205Coordinator();
      let enteredCoordL205!: () => void;
      const enteredCoordL205P = new Promise<void>(r => { enteredCoordL205 = r; });
      let coordHookOnce = true;
      const coordBinance: VenueConnector = {
        ...baseBinance,
        async account(binding, symbols, opts) {
          if (coordHookOnce) {
            coordHookOnce = false;
            enteredCoordL205();
            await waitUntilAbort(opts?.signal);
          }
          return baseBinance.account!(binding, symbols, opts);
        },
      };
      const coordEngine = new ApyxFlashLoopEngine({
        dataDir: dirCoord,
        getMonitorSnapshot: getSnap,
        createRpcClient: () => makeFakeRpc(makeChain()),
        binance: coordBinance,
        binanceBinding: BINANCE_BINDING,
        l205Coordinator: coord,
        fetchImpl: baseFetch,
        now: () => nowMs,
        sleep: async () => undefined,
        log: () => undefined,
      });
      try {
        const coordInternal = coordEngine as unknown as { l205BlockedReason: string | null; lastL205CheckAt: number };
        await coordEngine.setupWallet(BASE_WALLET);
        const prevCoordCheckAt = coordInternal.lastL205CheckAt;
        nowMs += 16_000;
        const coordAbortOpen = coordEngine.liveTestOpen({
          requestId: 'r3-r3-l205-coord-abort',
          expectedRevision: 1,
          confirmWallet: VAULT_ADDR,
          confirmBinanceAccount: BINANCE_BINDING.accountId,
          equityUsdc: 25,
          routerPreference: 'paraswap',
        }, 'sess-r3-3');
        await raceEntered(enteredCoordL205P, coordAbortOpen, 'step2b-l205-coord');
        assert.equal(coordEngine.preemptInFlightLiveTestOpens().preempted, true);
        await assert.rejects(() => coordAbortOpen);
        assert.equal(coordInternal.l205BlockedReason, null, 'P2-R3-1: 协调器 refreshL205Status 中止不得污染 l205BlockedReason');
        assert.equal(coordInternal.lastL205CheckAt, prevCoordCheckAt, 'P2-R3-1: 协调器 refreshL205Status 中止须恢复 lastL205CheckAt');
      } finally {
        await coordEngine.drain();
      }
    });

    // 3) P3-2: mode='observe' 且无活跃实盘持仓，仅显式传 confirmWallet=VAULT_ADDR 时 RPC 故障仍须返回 502 rpc_unavailable
    await t.test('3) confirmedLiveWallet 无仓 RPC 故障返回 502', async () => {
      failRpc = true;
      try {
        await assert.rejects(
          () => engine.manualDeLoop({
            requestId: 'r3-r3-confirmed-wallet-rpc-down',
            confirmWallet: VAULT_ADDR,
            closeAll: true,
          }, 'sess-r3-3'),
          (e: unknown) => e instanceof ContractError && e.status === 502 && e.code === 'rpc_unavailable',
        );
      } finally {
        failRpc = false;
      }
    });

    // 4) P3-1: liveTestPreview 内部 18s 超时必须返回 ContractError(504, 'preview_timeout')
    await t.test('4) liveTestPreview 18s 超时返回 504 preview_timeout', async st => {
      st.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        let enteredPreviewRpc!: () => void;
        const enteredPreviewRpcP = new Promise<void>(r => { enteredPreviewRpc = r; });
        walletBatchHook = async sig => {
          enteredPreviewRpc();
          await waitUntilAbort(sig);
        };
        const prevP = engine.liveTestPreview({ direction: 'open', equityUsdc: 25, routerPreference: 'paraswap' });
        await raceEntered(enteredPreviewRpcP, prevP, 'step4-preview-timeout');
        st.mock.timers.tick(18_001);
        await assert.rejects(
          () => prevP,
          (e: unknown) => e instanceof ContractError && e.status === 504 && e.code === 'preview_timeout',
        );
      } finally {
        st.mock.timers.reset();
      }
    });

    // 5) P2-R2-1: public_rpc 模式下签发广播使用的 submitRpc 绑定 submitSignal（ioStopCtrl.signal），不受预签 liveTestCtrl 抢占中止
    await t.test('5) public_rpc submitSignal 隔离不受预签抢占影响', async () => {
      await engine.saveConfig({
        requestId: 'r3-r3-cfg-public-rpc',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, submitMode: 'public_rpc' },
      }, 'sess-r3-3');
      let enteredSendRaw!: () => void;
      let releaseSendRaw!: () => void;
      const enteredSendRawP = new Promise<void>(r => { enteredSendRaw = r; });
      const releaseSendRawP = new Promise<void>(r => { releaseSendRaw = r; });
      let sendSignalAbortedAfterPreempt = true;
      sendRawTxHook = async sig => {
        enteredSendRaw();
        await releaseSendRawP;
        sendSignalAbortedAfterPreempt = sig.aborted;
      };
      const publicOpenP = engine.liveTestOpen({
        requestId: 'r3-r3-public-rpc-submit-signal',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      await raceEntered(enteredSendRawP, publicOpenP, 'step5-public-rpc-send');
      engine.preemptInFlightLiveTestOpens();
      releaseSendRaw();
      await publicOpenP;
      assert.equal(sendSignalAbortedAfterPreempt, false, 'P2-R2-1: public_rpc 签发后广播 submitRpc 不得受预签信号抢占中止');

      for (const tx of engine.store.listRecentTxs(10)) {
        if (tx.status === 'inflight' || tx.status === 'prepared') {
          engine.store.updateTx({ ...tx, status: 'reverted', updatedAt: nowMs });
        }
      }
    });

    // 6) P3-3: shutdown() 同步中止运行中与排队中的 liveTestOpen，零新增签名广播
    await t.test('6) shutdown 同步中止运行中与排队试单', async () => {
      const sentBeforeShutdown = sentRawTxCount;
      let enteredShutdownA!: () => void;
      const enteredShutdownAP = new Promise<void>(r => { enteredShutdownA = r; });
      quotePauseHook = async sig => {
        enteredShutdownA();
        await waitUntilAbort(sig);
      };
      const sdA = engine.liveTestOpen({
        requestId: 'r3-r3-shutdown-a',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      await raceEntered(enteredShutdownAP, sdA, 'step6-shutdown');
      const sdB = engine.liveTestOpen({
        requestId: 'r3-r3-shutdown-b',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
        equityUsdc: 25,
        routerPreference: 'paraswap',
      }, 'sess-r3-3');
      engine.shutdown();
      await assert.rejects(() => sdA);
      await assert.rejects(() => sdB);
      assert.equal(sentRawTxCount, sentBeforeShutdown, 'P3-3: shutdown() 同步中止运行中与排队试单，不得新增签名广播');
    });
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirCoord, { recursive: true, force: true });
  }
});

test('全工作台审计回归（Apyx P0-1 / P0-2 / P1-1 / P1-2）：急停与停机抢占 manualTrigger、未终局交易与在途对冲拦阻 resetWallet/findForeignLiveState/busy、updateWalletRpc 运行态与 L207 防复活、安全熔断禁 resetConsecutiveReverts', async t => {
  const dir = tempDir('apyx-fl-audit-p0p1-');
  let nowMs = 1_800_000_000_000;
  const blk = 26_900_000;
  const snap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, apxBuy: 0.90 });
  const chain = defaultMockChain({ blockNumber: blk, blockTimestampSec: nowMs / 1000, finalizedBlockNumber: blk - 10, operatorNonce: 50 });
  const binanceState: FakeBinanceState = { bid: '99.90', ask: '100.10', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] };

  let quotePauseHook: ((sig?: AbortSignal) => Promise<void>) | null = null;
  let chainIdHook: (() => Promise<void>) | null = null;
  let rawTxCount = 0;

  const baseFetch = makeRouterAndBuilderFetch({
    paraswapOpenOut: 5_000n * 10n ** 18n,
    pendleOpenOut: 4_900n * 10n ** 18n,
    paraswapCloseOut: 5_000n * 1_000_000n,
    pendleCloseOut: 5_200n * 1_000_000n,
    builderMode: 'accept',
  });
  const hookedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (quotePauseHook && (url.includes('paraswap') || url.includes('pendle'))) {
      const hook = quotePauseHook;
      quotePauseHook = null;
      await hook(init?.signal ?? undefined);
    }
    return baseFetch(input, init);
  };
  const makeHookedRpc = (): RpcClient => {
    const base = makeFakeRpc(chain);
    return {
      async request(method: string, params: readonly unknown[] = [], timeoutMs?: number) {
        if (method === 'eth_chainId' && chainIdHook) {
          const hook = chainIdHook;
          chainIdHook = null;
          await hook();
        }
        if (method === 'eth_sendRawTransaction') rawTxCount++;
        return base.request(method, params, timeoutMs);
      },
      async batch(calls: readonly RpcCall[]) {
        if (calls.some(c => c.method === 'eth_sendRawTransaction')) rawTxCount++;
        return base.batch(calls);
      },
    };
  };

  let holdPlaceOrder: { entered: () => void; release: Promise<void> } | null = null;
  const baseBin = makeFakeBinance(binanceState);
  const hookedBin: VenueConnector = {
    ...baseBin,
    async place(req, opts, signal) {
      if (holdPlaceOrder) {
        const h = holdPlaceOrder;
        holdPlaceOrder = null;
        h.entered();
        await h.release;
      }
      return baseBin.place(req, opts, signal);
    },
  };

  const engine = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: hookedBin,
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => makeHookedRpc(),
    fetchImpl: hookedFetch,
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await engine.setupWallet(BASE_WALLET);
    await engine.saveConfig({
      requestId: 'audit-cfg-public',
      expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, submitMode: 'public_rpc' },
    }, 'sess-audit');

    // 1) P0-1(a): manualTrigger 在外部报价 await 期间，vaultEmergencyPause 入队前同步抢占并递增 controlEpoch，manualTrigger 中止且零开仓广播，急停不撞 409 tx_pending
    await t.test('P0-1(a): vaultEmergencyPause 同步抢占在途 manualTrigger 并成功急停', async () => {
      const started = await engine.start({
        requestId: 'audit-p01a-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-audit');
      const sentBefore = rawTxCount;
      let enteredQuote!: () => void;
      const enteredQuoteP = new Promise<void>(r => { enteredQuote = r; });
      let quoteSignalAborted = false;
      quotePauseHook = async sig => {
        enteredQuote();
        await new Promise<void>((resolve, reject) => {
          if (sig?.aborted) { quoteSignalAborted = true; reject(new Error('aborted')); return; }
          const timer = setTimeout(resolve, 5_000);
          sig?.addEventListener('abort', () => { clearTimeout(timer); quoteSignalAborted = true; reject(new Error('aborted')); }, { once: true });
        });
      };
      const triggerP = engine.manualTrigger({
        requestId: 'audit-p01a-trigger',
        expectedSessionId: started.sessionId!,
        confirmWallet: VAULT_ADDR,
      }, 'sess-audit');
      const triggerErrP = triggerP.then(() => null, err => err as unknown);
      await enteredQuoteP;

      const pauseRes = await engine.vaultEmergencyPause({
        requestId: 'audit-p01a-emg',
        confirmWallet: VAULT_ADDR,
      }, 'sess-audit');
      const triggerErr = await triggerErrP;
      assert.ok(triggerErr instanceof Error, 'manualTrigger 必须被抢占中止');
      assert.match(triggerErr.message, /中止|已暂停|停机|aborted|状态已变更/);
      assert.equal(quoteSignalAborted, true, 'vaultEmergencyPause 必须在入队前同步 abort manualTrigger 信号');
      assert.equal(pauseRes.status, 'halted');
      // 仅发送了 1 笔 emergency_pause 链上交易，绝无 open 交易广播
      assert.equal(rawTxCount, sentBefore + 1);
      assert.equal(engine.store.listRecentTxs(10).some(tx => tx.kind === 'open'), false);
      // 清理 emergency_pause 交易状态以便后续子测试
      for (const tx of engine.store.listPendingTxs('live')) {
        engine.store.updateTx({ ...tx, status: 'confirmed', finalityState: 'finalized', blockNumber: blk, blockHash: '0x' + 'aa'.repeat(32), finalizedBlockHash: '0x' + 'aa'.repeat(32), updatedAt: nowMs });
      }
      chain.vaultPaused = false;
    });

    // 2) P0-1(b): pause() 与 stop() 均在入队前同步抢占 manualTrigger（即使外部报价未响应 abort，entryEpoch 复核仍拦截）
    await t.test('P0-1(b): pause() 与 stop() 抢占在途 manualTrigger 零广播', async () => {
      for (const action of ['pause', 'stop'] as const) {
        const started = await engine.start({
          requestId: `audit-p01b-start-${action}`,
          mode: 'live',
          expectedRevision: 2,
          confirmWallet: VAULT_ADDR,
          confirmBinanceAccount: BINANCE_BINDING.accountId,
        }, 'sess-audit');
        const sentBefore = rawTxCount;
        let enteredQuote!: () => void;
        let releaseQuote!: () => void;
        const enteredQuoteP = new Promise<void>(r => { enteredQuote = r; });
        const releaseQuoteP = new Promise<void>(r => { releaseQuote = r; });
        quotePauseHook = async () => {
          enteredQuote();
          await releaseQuoteP;
        };
        const triggerP = engine.manualTrigger({
          requestId: `audit-p01b-trigger-${action}`,
          expectedSessionId: started.sessionId!,
          confirmWallet: VAULT_ADDR,
        }, 'sess-audit');
        const triggerErrP = triggerP.then(() => null, err => err as unknown);
        await enteredQuoteP;

        const ctrlP = action === 'pause'
          ? engine.pause({ requestId: `audit-p01b-pause`, expectedSessionId: started.sessionId! }, 'sess-audit')
          : engine.stop({ requestId: `audit-p01b-stop`, expectedSessionId: started.sessionId! }, 'sess-audit');
        releaseQuote();
        await ctrlP;
        const triggerErr = await triggerErrP;
        assert.ok(triggerErr instanceof Error, `${action}() 必须抢占中止 manualTrigger`);
        assert.match(triggerErr.message, /中止|已暂停|停机|变更/);
        assert.equal(rawTxCount, sentBefore, `${action}() 后 manualTrigger 绝不得继续广播开仓交易`);
        if (action === 'pause') {
          await engine.stop({ requestId: 'audit-p01b-stop-after-pause', expectedSessionId: started.sessionId! }, 'sess-audit');
        }
      }
    });

    const engineInternals = engine as unknown as {
      triggerHalt(reason: string, kind?: 'ops' | 'security', modeOverride?: 'observe' | 'live'): Promise<void>;
      findForeignLiveState(targetVaultLower: string): { foreignPosCount: number; foreignTxCount: number; foreignHedgeCount: number };
      simConsecutiveReverts: number;
    };

    // 3) P1-2: ops 级熔断允许 resetConsecutiveReverts 清除，security 级熔断禁止 resetConsecutiveReverts 清除（且不被 ops 覆盖降级）
    await t.test('P1-2: resetConsecutiveReverts 拒绝 security 熔断并允许 ops 熔断重置', async () => {
      await engineInternals.triggerHalt('连续回滚熔断', 'ops', 'live');
      assert.equal(engine.stateView().status, 'halted');
      const reset = await engine.resetConsecutiveReverts({ requestId: 'audit-p12-ops', confirmWallet: VAULT_ADDR }, 'sess-audit');
      assert.equal(reset.status, 'stopped');
      assert.equal(engineInternals.simConsecutiveReverts, 0);

      await engineInternals.triggerHalt('模拟安全异常熔断', 'security', 'live');
      assert.equal(engine.stateView().status, 'halted');
      await assert.rejects(
        () => engine.resetConsecutiveReverts({ requestId: 'audit-p12-sec', confirmWallet: VAULT_ADDR }, 'sess-audit'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'security_halt_active',
      );
      assert.equal(engine.stateView().status, 'halted');
      // 必须通过带二次确认的 start() + stop() 恢复，不能走 resetConsecutiveReverts
      const recovered = await engine.start({
        requestId: 'audit-p12-start-after-sec',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-audit');
      await engine.stop({ requestId: 'audit-p12-stop-after-sec', expectedSessionId: recovered.sessionId! }, 'sess-audit');
    });

    // 4) P0-2: tip_confirmed 交易、非执行 pending 交易（如 deploy）与 hedger.activeInFlightCount() > 0 统一阻塞 resetWallet / findForeignLiveState / busy()
    await t.test('P0-2: tip_confirmed、pending live tx 与在途对冲阻塞 resetWallet / findForeignLiveState / busy()', async () => {
      const otherVault = '0x9999999999999999999999999999999999999999';
      // 4a) tip_confirmed deloop（即使无 active 持仓）仍阻塞
      engine.store.insertTx({
        id: 'audit-tx-tip',
        kind: 'deloop',
        mode: 'live',
        positionId: 'audit-pos-closed',
        status: 'confirmed',
        finalityState: 'tip_confirmed',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: '0x' + 'b1'.repeat(32),
        nonce: 51,
        targetBlock: blk,
        blockNumber: blk,
        blockHash: '0x' + 'c1'.repeat(32),
        submitMode: 'public_rpc',
        routerMode: 'paraswap',
        builderSummaryJson: null,
        gasUsed: '100000',
        effectiveGasPriceWei: '1000000000',
        feeEth: 0.0001,
        equityUsdc: null,
        debtDeltaUsdc: -1000,
        apyDelta: -1000,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5,
        contextJson: null,
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      assert.ok(engine.busy().some(tag => tag.includes('finalized')), 'busy() 须纳入未终局 tip_confirmed 实盘交易');
      assert.ok(engineInternals.findForeignLiveState(otherVault).foreignTxCount >= 1, 'findForeignLiveState 须纳入 tip_confirmed 实盘交易');
      await assert.rejects(
        () => engine.resetWallet({ confirm: VAULT_ADDR }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'active_live_state',
      );
      engine.store.updateTx({ ...engine.store.getTx('audit-tx-tip')!, finalityState: 'finalized', finalizedBlockHash: '0x' + 'c1'.repeat(32), updatedAt: nowMs });

      // 4b) listPendingTxs('live') 中的非执行交易（如 deploy）也须阻塞
      engine.store.insertTx({
        id: 'audit-tx-deploy-pending',
        kind: 'deploy',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        finalityState: null,
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: '0x' + 'b2'.repeat(32),
        nonce: 52,
        targetBlock: blk,
        blockNumber: null,
        blockHash: null,
        submitMode: 'public_rpc',
        routerMode: 'paraswap',
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: null,
        apyDelta: null,
        walletAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5,
        contextJson: null,
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      assert.ok(engine.busy().length > 0, 'busy() 须纳入非执行 pending 实盘交易');
      assert.ok(engineInternals.findForeignLiveState(otherVault).foreignTxCount >= 1);
      await assert.rejects(
        () => engine.resetWallet({ confirm: VAULT_ADDR }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'active_live_state',
      );
      engine.store.updateTx({ ...engine.store.getTx('audit-tx-deploy-pending')!, status: 'confirmed', finalityState: 'finalized', blockNumber: blk, blockHash: '0x' + 'c2'.repeat(32), finalizedBlockHash: '0x' + 'c2'.repeat(32), updatedAt: nowMs });

      // 4c) hedger.activeInFlightCount() > 0 阻塞 resetWallet / findForeignLiveState / busy()
      engine.store.insertPosition({
        id: 'audit-pos-hedge-inflight',
        mode: 'live',
        status: 'hedging',
        vaultAddress: VAULT_ADDR,
        binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc',
        marketId: MOCK_MARKET_ID,
        equityUsdc: 1000,
        debtUsdc: 1000,
        collateralApy: 2000,
        equityUsdcRaw: String(1000n * 1_000_000n),
        debtUsdcRaw: String(1000n * 1_000_000n),
        collateralApyRaw: String(2000n * 10n ** 18n),
        borrowSharesRaw: String(1000n * 1_000_000n),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc: 1,
        entryAnchorCr: 1,
        entryVaultRate: 1,
        entryVaultRate18: String(10n ** 18n),
        routerUsed: 'paraswap',
        openTxHash: '0x' + 'd1'.repeat(32),
        closeTxHash: null,
        hedgeSymbol: 'STRCUSDT',
        hedgeRatio: 0.75,
        targetHedgeQty: '15',
        hedgeQty: '0',
        unwoundHedgeQty: '0',
        hedgeAvgPrice: null,
        unwindAvgPrice: null,
        hedgeFeeUsdc: 0,
        realizedPnlUsdc: null,
        attentionReason: null,
        createdAt: nowMs,
        updatedAt: nowMs,
        closedAt: null,
      });
      let enteredHedge!: () => void;
      let releaseHedge!: () => void;
      const enteredHedgeP = new Promise<void>(r => { enteredHedge = r; });
      const releaseHedgeP = new Promise<void>(r => { releaseHedge = r; });
      holdPlaceOrder = { entered: enteredHedge, release: releaseHedgeP };
      const hedgeP = (engine as unknown as { hedger: FlashLoopStrcHedger }).hedger.hedgePosition(
        'audit-pos-hedge-inflight',
        DEFAULT_FLASH_LOOP_CONFIG,
        new AbortController().signal,
      );
      await enteredHedgeP;
      // 模拟数据库已把持仓标 closed、对冲行清掉，仅剩内存 activeInFlightCount() > 0 场景
      engine.store.updatePosition({ ...engine.store.getPosition('audit-pos-hedge-inflight')!, status: 'closed', closedAt: nowMs, updatedAt: nowMs });
      for (const h of engine.store.listUnsettledHedges()) {
        engine.store.updateHedge({ ...h, status: 'filled', filledQty: h.qty, ackAt: nowMs });
      }
      assert.ok(engine.busy().some(tag => tag.includes('在途 Binance STRC 对冲请求')), 'busy() 须纳入 hedger.activeInFlightCount() > 0');
      assert.ok(engineInternals.findForeignLiveState(otherVault).foreignHedgeCount >= 1, 'findForeignLiveState 须纳入在途对冲请求');
      await assert.rejects(
        () => engine.resetWallet({ confirm: VAULT_ADDR }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'active_live_state',
      );
      releaseHedge();
      await hedgeP;
    });

    // 5) P1-1 + §一 P1-1: 实盘运行/暂停态禁止 updateWalletRpc；异步 RPC 校验期间删磁盘热钱包必须拒绝写回不复活（L207）
    await t.test('P1-1: updateWalletRpc 拦截实盘运行态与 L207 校验期删盘防复活', async () => {
      const started = await engine.start({
        requestId: 'audit-p11-start',
        mode: 'live',
        expectedRevision: 2,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-audit');
      await assert.rejects(
        () => engine.updateWalletRpc({ rpcUrl: 'https://eth-live-block.example.invalid' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_running',
      );
      await engine.pause({ requestId: 'audit-p11-pause', expectedSessionId: started.sessionId! }, 'sess-audit');
      await assert.rejects(
        () => engine.updateWalletRpc({ adapterAddress: '0x7777777777777777777777777777777777777777' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'live_running',
      );
      await engine.stop({ requestId: 'audit-p11-stop', expectedSessionId: started.sessionId! }, 'sess-audit');

      const walletFile = join(dir, FLASH_LOOP_WALLET_FILE);
      assert.equal(existsSync(walletFile), true);
      chainIdHook = async () => {
        rmSync(walletFile, { force: true });
      };
      await assert.rejects(
        () => engine.updateWalletRpc({ rpcUrl: 'https://eth-revoked.example.invalid' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_revoked',
      );
      assert.equal(existsSync(walletFile), false, 'L207: 异步校验期删除的磁盘热钱包文件绝不可被 updateWalletRpc 复活写回');
    });
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// P1-D2 / P1-D7~D13 / P2-35~P2-39 深度审计回归测试（失败路径 / 并发 / 重组）
// ============================================================================

test('[P1-D2 / P2-38] 磁盘热钱包替换防误删、ownerCalldata 前后双重校验、setupWallet 删盘可重绑、drain 等冷启动、observe 换盘重启 watcher、saveConfig 链编号校验', async t => {
  await t.test('P1-D2: 磁盘热钱包被替换为 B 后 resetWallet 拒删 B、ownerCalldata 前后双重校验拦截、删盘后 setupWallet 可重绑', async () => {
    const dir = tempDir('apyx-fl-p1d2-');
    const nowMs = 1_860_000_000_000;
    const blk = 27_100_000;
    const chain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      collateralApy: 0n,
      debtUsdc: 0n,
      borrowShares: 0n,
    });
    const walletBAddr = '0x5555555555555555555555555555555555555555';
    let onGetCodeHook: (() => void) | null = null;
    const baseRpc = makeFakeRpc(chain);
    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => ({
        async request(method, params, timeoutMs) {
          if (method === 'eth_getCode' && onGetCodeHook) {
            const fn = onGetCodeHook;
            onGetCodeHook = null;
            fn();
          }
          return baseRpc.request(method, params, timeoutMs);
        },
        async batch(calls, timeoutMs) {
          if (onGetCodeHook && calls.some(c => c.method === 'eth_getCode')) {
            const fn = onGetCodeHook;
            onGetCodeHook = null;
            fn();
          }
          return baseRpc.batch(calls, timeoutMs);
        },
      }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      const walletFile = join(dir, FLASH_LOOP_WALLET_FILE);
      const rawA = readFileSync(walletFile, 'utf8');
      const jsonB = JSON.stringify({ ...JSON.parse(rawA), vaultAddress: walletBAddr }, null, 2);

      // 1a) ownerCalldata 异步 readBoundFlashLoopVault 期间磁盘热钱包被替换为 B -> 后置 ensureWalletOnDisk 必须拦截
      onGetCodeHook = () => { writeFileSync(walletFile, jsonB, 'utf8'); };
      await assert.rejects(
        () => eng.ownerCalldata({ action: 'pause' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_changed',
        'ownerCalldata 异步读取期间磁盘被替换为钱包 B 须报 wallet_changed',
      );
      assert.equal(JSON.parse(readFileSync(walletFile, 'utf8')).vaultAddress, walletBAddr);

      // 1b) 恢复内存指向 A，再把磁盘换成 B：前置 ensureWalletOnDisk 须在发 RPC 前即拒绝 ownerCalldata(wallet_revoked)
      const engPriv = eng as unknown as { reloadWalletFromDisk(): Promise<unknown> };
      writeFileSync(walletFile, rawA, 'utf8');
      await engPriv.reloadWalletFromDisk();
      writeFileSync(walletFile, jsonB, 'utf8');
      await assert.rejects(
        () => eng.ownerCalldata({ action: 'pause' }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_revoked',
        'ownerCalldata 前置磁盘核对发现已被替换为钱包 B 须报 wallet_revoked',
      );

      // 2) 恢复内存指向 A，再把磁盘换成 B：resetWallet({ confirm: A }) 必须拒绝且绝不可误删磁盘钱包 B！
      writeFileSync(walletFile, rawA, 'utf8');
      await engPriv.reloadWalletFromDisk();
      writeFileSync(walletFile, jsonB, 'utf8');
      await assert.rejects(
        () => eng.resetWallet({ confirm: VAULT_ADDR }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'wallet_revoked',
        '磁盘已换为钱包 B 时 resetWallet(A) 须报 wallet_revoked',
      );
      assert.equal(existsSync(walletFile), true, 'P1-D2: resetWallet(A) 绝不可删除已替换为钱包 B 的磁盘文件');
      assert.equal(JSON.parse(readFileSync(walletFile, 'utf8')).vaultAddress, walletBAddr);

      // 3) 磁盘存在不同钱包 B 时非轮换 setupWallet(A) 不得静默覆盖 B；删除磁盘文件后可重新 setupWallet(A)
      await assert.rejects(
        () => eng.setupWallet(BASE_WALLET),
        (err: unknown) => err instanceof ContractError && err.status === 409,
        '磁盘已有钱包 B 时 setupWallet 须拒绝静默覆盖',
      );
      rmSync(walletFile, { force: true });
      await eng.setupWallet(BASE_WALLET);
      assert.equal(existsSync(walletFile), true, '删除磁盘钱包后 setupWallet 应允许重新绑定');
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('P2-38: drain() 等待在途 bootRecoveryPromise、observe+running 重置钱包重启 watcher、saveConfig 校验 rpcUrls 主网链编号', async () => {
    const dir = tempDir('apyx-fl-p238-');
    const nowMs = 1_860_000_000_000;
    const blk = 27_100_100;
    const chain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      collateralApy: 0n,
      debtUsdc: 0n,
      borrowShares: 0n,
    });
    const baseRpc = makeFakeRpc(chain);
    let releaseBoot!: () => void;
    let enteredBoot!: () => void;
    const enteredBootP = new Promise<void>(r => { enteredBoot = r; });
    const releaseBootP = new Promise<void>(r => { releaseBoot = r; });
    let holdFirstBootRpc = true;

    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: (url: string) => ({
        async request(method, params, timeoutMs) {
          if (method === 'eth_chainId' && url.includes('sepolia')) return '0xaa36a7';
          return baseRpc.request(method, params, timeoutMs);
        },
        async batch(calls, timeoutMs) {
          if (holdFirstBootRpc && calls.some(c => c.method === 'eth_getCode')) {
            holdFirstBootRpc = false;
            enteredBoot();
            await releaseBootP;
          }
          return baseRpc.batch(calls, timeoutMs);
        },
      }),
      now: () => nowMs,
      sleep: (ms: number) => new Promise(r => setTimeout(r, Math.min(ms, 2_000))),
      log: () => undefined,
    });

    try {
      // 1) saveConfig 变更 rpcUrls 到非主网（Sepolia 0xaa36a7）必须拒绝 400 wrong_chain 且不推进 revision
      const revBefore = eng.stateView().revision;
      await assert.rejects(
        () => eng.saveConfig({
          requestId: 'p238-bad-rpc',
          expectedRevision: revBefore,
          config: { ...DEFAULT_FLASH_LOOP_CONFIG, rpcUrls: ['https://sepolia.rpc.example.com'] },
        }, 'sess-p238'),
        (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'wrong_chain',
        'P2-38: saveConfig 变更 rpcUrls 至非主网须报 wrong_chain',
      );
      assert.equal(eng.stateView().revision, revBefore, '拒绝保存后 revision 不得递增');

      // 2) observe + running 期间 setupWallet / resetWallet 须自动重启 block watcher（不断流）
      holdFirstBootRpc = false;
      await eng.setupWallet(BASE_WALLET);
      await eng.start({ requestId: 'p238-obs-start', mode: 'observe', expectedRevision: revBefore }, 'sess-p238');
      assert.equal(eng.stateView().status, 'running');
      await eng.resetWallet({ confirm: VAULT_ADDR });
      assert.equal((eng as unknown as { watcher: { isRunning(): boolean } | null }).watcher?.isRunning(), true, 'observe+running 下 resetWallet 后须重启 watcher');
      await eng.setupWallet(BASE_WALLET);
      assert.equal((eng as unknown as { watcher: { isRunning(): boolean } | null }).watcher?.isRunning(), true, 'observe+running 下 setupWallet 后须重启 watcher');
      await eng.stop({ requestId: 'p238-obs-stop', expectedSessionId: eng.stateView().sessionId! }, 'sess-p238');

      // 3) drain() 必须等待在途 bootRecoveryPromise 完成，不能在冷启动恢复未收口时提前返回
      holdFirstBootRpc = true;
      const bootP = eng.recoverOnBoot(new AbortController().signal);
      await enteredBootP;
      let drainResolved = false;
      const drainP = eng.drain().then(() => { drainResolved = true; });
      await new Promise(r => setTimeout(r, 40));
      assert.equal(drainResolved, false, 'P2-38: bootRecoveryPromise 尚未完成前 drain() 不可提前返回');
      releaseBoot();
      await Promise.all([bootP, drainP]);
      assert.equal(drainResolved, true);
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('[P1-D7 / P1-D8 / P1-D9] deloop 直达 finalized 清 stuck_rbf 与兄弟单、revertUnwindingTargets 防误回退、跨 6d/18d provedSaleCash 与过期 open 不阻断减险', async t => {
  await t.test('P1-D7 & P1-D8: deloop 直达 finalized 清除 stuck_rbf 并收敛兄弟 nonce、revertUnwindingTargets 保护与 6d/18d provedSaleCash', async () => {
    const dir = tempDir('apyx-fl-p1d7-');
    const nowMs = 1_861_000_000_000;
    const blk = 27_200_000;
    const finalBh = `0x${(blk + 1).toString(16).padStart(64, '0')}`;
    const chain = defaultMockChain({
      blockNumber: blk + 20,
      blockTimestampSec: Math.floor(nowMs / 1000),
      finalizedBlockNumber: blk + 15,
      collateralApy: 0n,
      debtUsdc: 0n,
      borrowShares: 0n,
    });
    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      // 1) P1-D7a: 两条同 nonce=80 deloop 在途 + stuck_rbf 元数据；#2 直达 finalized 时须清除 stuck_rbf 并把 #1 收敛为 replaced
      const stuckKey = `stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:80`;
      eng.store.setMeta(stuckKey, JSON.stringify({ attempts: 1, lastAttemptAt: nowMs - 5_000 }));
      eng.store.insertTx({
        id: 'tx-d7-deloop-1', kind: 'deloop', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: '0x' + '11'.repeat(32), nonce: 80, targetBlock: blk, blockNumber: null, blockHash: null, submitMode: 'public_rpc',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: JSON.stringify({ kind: 'deloop', closeAll: true, targetPositionIds: [] }),
        error: null, createdAt: nowMs - 20_000, updatedAt: nowMs - 20_000,
      });
      const tx2 = {
        id: 'tx-d7-deloop-2', kind: 'deloop' as const, mode: 'live' as const, positionId: null, status: 'inflight' as const, finalityState: 'pending' as const,
        txHash: '0x' + '22'.repeat(32), nonce: 80, targetBlock: blk + 1, blockNumber: null, blockHash: null, submitMode: 'public_rpc' as const,
        routerMode: 'pendle' as const, builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: JSON.stringify({ kind: 'deloop', closeAll: true, targetPositionIds: [] }),
        error: null, createdAt: nowMs - 10_000, updatedAt: nowMs - 10_000,
      };
      eng.store.insertTx(tx2);
      const validDeloopReceipt = {
        transactionHash: tx2.txHash,
        from: OP_ADDR,
        status: '0x1',
        blockNumber: `0x${(blk + 1).toString(16)}`,
        blockHash: finalBh,
        logs: deloopLogs(100n * 10n ** 18n, 50n * 1_000_000n, 50n * 1_000_000n, 100n * 1_000_000n),
      };
      await (eng as unknown as {
        handleConfirmedTx(tx: FlashLoopTxRecord, r: Record<string, unknown>, b: number, bh: string, gu: bigint | null, gp: bigint | null, fe: number | null, rpc: RpcClient, s: AbortSignal, initF?: string, fbh?: string | null): Promise<void>;
      }).handleConfirmedTx(eng.store.getTx(tx2.id)!, validDeloopReceipt, blk + 1, finalBh, 100_000n, 10n ** 10n, 0.001, makeFakeRpc(chain), new AbortController().signal, 'finalized', finalBh);
      assert.equal(eng.store.getMeta(stuckKey), null, 'P1-D7: deloop 直达 finalized 须清除 stuck_rbf 元数据');
      const sib = eng.store.getTx('tx-d7-deloop-1')!;
      assert.equal(sib.status, 'replaced', 'P1-D7: deloop 直达 finalized 须收敛同 nonce 兄弟 inflight 交易');
      assert.equal(sib.finalityState, 'finalized');

      // 2) P1-D7b: revertUnwindingTargets 对已卖足仓调 tryFinalizePosition 结仓，对 late_open_sale / 未结对冲单仓禁止回退 hedged，仅回退干净未卖足仓
      let posSeq = 1;
      const mkPos = (id: string, closedCol: bigint) => ({
        id, mode: 'live' as const, status: 'unwinding' as const, vaultAddress: VAULT_ADDR, binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc' as const, marketId: MOCK_MARKET_ID,
        equityUsdc: 1000, debtUsdc: 1000, collateralApy: 2000, equityUsdcRaw: String(1000n * 1_000_000n), debtUsdcRaw: String(1000n * 1_000_000n),
        collateralApyRaw: String(2000n * 10n ** 18n), borrowSharesRaw: '0',
        closedCollateralApyRaw: closedCol.toString(), repaidDebtUsdcRaw: String(1000n * 1_000_000n),
        entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1, entryVaultRate18: String(10n ** 18n),
        routerUsed: 'pendle' as const, openTxHash: `0x${(0xa0 + posSeq++).toString(16).repeat(32)}`, closeTxHash: tx2.txHash,
        hedgeSymbol: 'STRCUSDT', hedgeRatio: 0.8, targetHedgeQty: '0', hedgeQty: '0', unwoundHedgeQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null,
        createdAt: nowMs - 10_000, updatedAt: nowMs - 10_000, closedAt: null,
      });
      eng.store.insertPosition(mkPos('pos-d7-full', 2000n * 10n ** 18n)); // 已卖足、零对冲 -> tryFinalizePosition 结仓 closed
      eng.store.insertPosition(mkPos('pos-d7-late', 500n * 10n ** 18n));  // 有 late_open_sale -> 保持 unwinding
      eng.store.setMeta('late_open_sale:pos-d7-late', JSON.stringify({ txHash: tx2.txHash }));
      eng.store.insertPosition(mkPos('pos-d7-unsettled', 500n * 10n ** 18n)); // 有未结对冲单 -> 保持 unwinding
      eng.store.upsertHedgeInflight({
        clientOrderId: 'fl-u1-d7-unsettled', positionId: 'pos-d7-unsettled', binanceAccountKey: BINANCE_ACCOUNT_KEY,
        mode: 'live', role: 'unwind', attempt: 1, symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true,
        orderType: 'LIMIT_IOC', limitPrice: '100', qty: '1', filledQty: '0', avgPrice: null, feeUsd: null,
        status: 'unknown', remoteId: '999', sentAt: nowMs, ackAt: null, error: null,
      });
      eng.store.insertPosition(mkPos('pos-d7-clean', 500n * 10n ** 18n)); // 干净部分平仓 -> 安全回退 hedged

      const failedDeloop: FlashLoopTxRecord = {
        ...eng.store.getTx(tx2.id)!,
        id: 'tx-d7-failed',
        txHash: '0x' + '33'.repeat(32),
        contextJson: JSON.stringify({ kind: 'deloop', targetPositionIds: ['pos-d7-full', 'pos-d7-late', 'pos-d7-unsettled', 'pos-d7-clean'] }),
      };
      (eng as unknown as { revertUnwindingTargets(tx: FlashLoopTxRecord, t: number): void }).revertUnwindingTargets(failedDeloop, nowMs);
      assert.equal(eng.store.getPosition('pos-d7-full')!.status, 'closed', '已卖足仓应直接结仓 closed，不可误回退 hedged');
      assert.equal(eng.store.getPosition('pos-d7-late')!.status, 'unwinding', '有 late_open_sale 标记仓不可回退 hedged');
      assert.equal(eng.store.getPosition('pos-d7-unsettled')!.status, 'unwinding', '有未结对冲单仓不可回退 hedged');
      assert.equal(eng.store.getPosition('pos-d7-clean')!.status, 'hedged', '干净未卖足仓安全回退 hedged');

      // 3) P1-D8: 跨 6d/18d 市场 provedSaleCash 须按持仓自身 marketId / loanDecimals 缩放，严禁被当前 activeMarketMeta 错位 10^12
      const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
      const close18Hash = '0x' + '44'.repeat(32);
      const close18Bh = '0x' + '45'.repeat(32);
      const pos18d = {
        ...mkPos('pos-d8-18d', 1000n * 10n ** 18n),
        marketKey: 'apyusd-apxusd' as const,
        marketId: apxMarketId,
        repaidDebtUsdcRaw: (500n * 10n ** 18n).toString(), // 500 apxUSD (18 decimals)
        closeTxHash: close18Hash,
      };
      eng.store.insertPosition(pos18d);
      eng.store.insertTx({
        id: 'tx-d8-18d-deloop', kind: 'deloop', mode: 'live', positionId: pos18d.id, status: 'confirmed', finalityState: 'finalized',
        finalizedBlockHash: close18Bh, txHash: close18Hash, nonce: 81, targetBlock: blk + 1, blockNumber: blk + 1, blockHash: close18Bh,
        submitMode: 'public_rpc', routerMode: 'adapter', builderSummaryJson: null, gasUsed: '100000', effectiveGasPriceWei: '10000000000',
        feeEth: 0.001, equityUsdc: null, debtDeltaUsdc: -500, apyDelta: -1000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null,
        contextJson: JSON.stringify({
          kind: 'deloop',
          receiptEvidenceVersion: 1,
          marketId: apxMarketId,
          withdrawnCollateralRaw: (1000n * 10n ** 18n).toString(),
          collateralSpentRaw: (1000n * 10n ** 18n).toString(),
          swapProceedsRaw: (1500n * 10n ** 18n).toString(),
          repaidAssetsRaw: (500n * 10n ** 18n).toString(),
          saleAllocationBlock: close18Bh,
          allocations: [{
            positionId: pos18d.id,
            withdrawn: (1000n * 10n ** 18n).toString(),
            proceeds: (1500n * 10n ** 18n).toString(),
            repaid: (500n * 10n ** 18n).toString(),
            previousHash: null,
            previousClosed: '0',
          }],
        }),
        error: null, createdAt: nowMs, updatedAt: nowMs,
      });
      // 当前活跃市场为 6d apyusd-usdc，验证 18d 持仓仍按 18 decimals 换算 proceeds(1500) - repaid(500) = 1000（而非 1e15）
      const cash18 = (eng as unknown as { provedSaleCash(p: ReturnType<typeof eng.store.getPosition>): number | null }).provedSaleCash(eng.store.getPosition(pos18d.id)!);
      assert.equal(cash18, 1000, `P1-D8: 18d 持仓在 6d 活跃配置下 provedSaleCash 应为 1000，实测 ${cash18}`);
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('P1-D9: 过期无回执 open 交易不阻断 vaultEmergencyPause / 减险，未过期 open 交易仍阻断', async () => {
    const dir = tempDir('apyx-fl-p1d9-');
    const nowMs = 1_861_500_000_000;
    const blk = 27_250_000;
    const chain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      operatorNonce: 10,
      collateralApy: 10_000n * 10n ** 18n,
      debtUsdc: 6_000n * 1_000_000n,
      borrowShares: 6_000n * 1_000_000n,
    });
    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      // 1) 未过期 open 交易（deadlineBlock = blk + 5）必须阻断 vaultEmergencyPause
      eng.store.insertTx({
        id: 'tx-d9-open-live', kind: 'open', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: '0x' + '55'.repeat(32), nonce: 10, targetBlock: blk + 1, blockNumber: null, blockHash: null, submitMode: 'bundle',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: 1000, debtDeltaUsdc: 1000, apyDelta: 2000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5, contextJson: JSON.stringify({ kind: 'open' }),
        error: null, createdAt: nowMs - 2_000, updatedAt: nowMs - 2_000,
      });
      await assert.rejects(
        () => eng.vaultEmergencyPause({ requestId: 'p1d9-pause-blocked', confirmWallet: VAULT_ADDR }, 'sess-d9'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'tx_pending',
        '未过期 open 交易仍应阻断 vaultEmergencyPause',
      );

      // 2) 块高推进超过 deadlineBlock + 2 且链上无回执 -> 过期 open 不再阻断 vaultEmergencyPause
      chain.blockNumber = blk + 10;
      await (eng as unknown as { refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const pausedView = await eng.vaultEmergencyPause({ requestId: 'p1d9-pause-ok', confirmWallet: VAULT_ADDR }, 'sess-d9');
      assert.ok(pausedView.recentTxs.some(tx => tx.kind === 'emergency_pause'), 'P1-D9: 过期无回执 open 交易不得阻断 vaultEmergencyPause');
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('[P1-D10 / P1-D13] Keeper 独立减险连续回滚上限/冷钱包告警/指数退避 与 emergency_pause 重组/回滚/启停护栏', async t => {
  await t.test('P1-D10: ops 熔断下连续 5 次减险 canonical revert 触发停签+冷钱包告警，单次确认清零；本地全档失败触发 15s->30s->60s 退避', async () => {
    const dir = tempDir('apyx-fl-p1d10-');
    let nowMs = 1_862_000_000_000;
    const blk = 27_300_000;
    const chain = defaultMockChain({
      blockNumber: blk,
      blockTimestampSec: Math.floor(nowMs / 1000),
      collateralApy: 10_000n * 10n ** 18n,
      debtUsdc: 12_000n * 1_000_000n, // oraclePrice=1.4355 -> LTV ~83.6% > emergencyDeLoopLtvPct (78%)，必然触发 Keeper 紧急降杠杆
      borrowShares: 12_000n * 1_000_000n,
      ltvBps: 8360n,
      healthFactor1e4: 10280n,
    });
    const alerts: string[] = [];
    let sendRawCount = 0;
    const baseRpc = makeFakeRpc(chain);
    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => ({
        async request(method, params, timeoutMs) {
          if (method === 'eth_sendRawTransaction') sendRawCount++;
          return baseRpc.request(method, params, timeoutMs);
        },
        batch: (calls, timeoutMs) => baseRpc.batch(calls, timeoutMs),
      }),
      fetchImpl: async () => new Response('router unavailable', { status: 503 }),
      onAlert: (_cat, text) => alerts.push(text),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      await eng.saveConfig({
        requestId: 'd10-cfg',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
      }, 'sess-d10');
      await (eng as unknown as { refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      eng.store.setMeta('halt_kind', 'ops');
      eng.store.setMeta('halt_reason', 'ops halt for keeper cap test');
      (eng as unknown as { haltKind: string; haltReason: string; mode: string; status: string }).haltKind = 'ops';
      (eng as unknown as { haltKind: string; haltReason: string; mode: string; status: string }).haltReason = 'ops halt for keeper cap test';
      (eng as unknown as { mode: string; status: string }).mode = 'live';
      (eng as unknown as { mode: string; status: string }).status = 'paused';

      // 1) 插入 5 笔已终局 reverted 减险交易（deloop / operator_repay），验证独立计数达到上限 5
      for (let i = 0; i < 5; i++) {
        eng.store.insertTx({
          id: `tx-d10-rev-${i}`, kind: i % 2 === 0 ? 'deloop' : 'operator_repay', mode: 'live', positionId: null,
          status: 'reverted', finalityState: 'finalized', finalizedBlockHash: `0x${(blk - 10 + i).toString(16).padStart(64, '0')}`,
          txHash: `0x${(0x60 + i).toString(16).repeat(32)}`, nonce: 100 + i, targetBlock: blk - 10 + i,
          blockNumber: blk - 10 + i, blockHash: `0x${(blk - 10 + i).toString(16).padStart(64, '0')}`,
          submitMode: 'public_rpc', routerMode: null, builderSummaryJson: null, gasUsed: '80000', effectiveGasPriceWei: '10000000000',
          feeEth: 0.0008, equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
          deadlineBlock: null, contextJson: JSON.stringify({ kind: i % 2 === 0 ? 'deloop' : 'operator_repay' }),
          error: 'execution reverted', createdAt: nowMs - 10_000 + i, updatedAt: nowMs - 10_000 + i,
        });
      }
      assert.equal(eng.store.countCanonicalConsecutiveReduceRiskReverts(VAULT_ADDR, OP_ADDR), 5);
      await (eng as unknown as { runHealthFactorKeeper(s: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(sendRawCount, 0, 'P1-D10: 减险连续回滚 >= 5 次须禁止 Keeper 继续签名消耗 Gas');
      assert.ok(alerts.some(a => a.includes('冷钱包')), 'P1-D10: 达到减险回滚上限须推送冷钱包接管告警');

      // 2) 插入 1 笔更新 nonce 的已确认 deloop -> 连续减险回滚计数归零；模拟本地全档失败验证指数退避 15s -> 30s -> 60s
      eng.store.insertTx({
        id: 'tx-d10-ok', kind: 'deloop', mode: 'live', positionId: null, status: 'confirmed', finalityState: 'finalized',
        finalizedBlockHash: '0x' + '77'.repeat(32), txHash: '0x' + '78'.repeat(32), nonce: 105, targetBlock: blk - 1,
        blockNumber: blk - 1, blockHash: '0x' + '77'.repeat(32), submitMode: 'public_rpc', routerMode: 'pendle',
        builderSummaryJson: null, gasUsed: '120000', effectiveGasPriceWei: '10000000000', feeEth: 0.0012,
        equityUsdc: null, debtDeltaUsdc: -500, apyDelta: -500, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: JSON.stringify({ kind: 'deloop' }), error: null, createdAt: nowMs - 1000, updatedAt: nowMs - 1000,
      });
      assert.equal(eng.store.countCanonicalConsecutiveReduceRiskReverts(VAULT_ADDR, OP_ADDR), 0, '单次成功减险确认须清零回滚计数');

      // 让所有路由和 operatorRepay 都本地失败（vault usdcBalance=0 且外部路由 503 且禁用本地 curve_ng/adapter），触发本地指数退避
      chain.usdcBalance = 0n;
      chain.paraswapAllowed = true;
      chain.pendleAllowed = true;
      chain.curveNgAllowed = false;
      chain.adapterAllowed = false;
      await (eng as unknown as { refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
      const engState = eng as unknown as { keeperLocalFailStreak: number; keeperLocalBackoffUntil: number };
      await (eng as unknown as { runHealthFactorKeeper(s: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(engState.keeperLocalFailStreak, 1);
      assert.equal(engState.keeperLocalBackoffUntil, nowMs + 15_000, '第 1 次本地失败须退避 15s');

      // 退避期内立即再跑：直接跳过，streak 不增加
      nowMs += 5_000;
      await (eng as unknown as { runHealthFactorKeeper(s: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(engState.keeperLocalFailStreak, 1, '退避期内应跳过而不递增 streak');

      // 越过 15s 后第 2 次失败 -> 退避 30s
      nowMs += 11_000;
      await (eng as unknown as { runHealthFactorKeeper(s: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(engState.keeperLocalFailStreak, 2);
      assert.equal(engState.keeperLocalBackoffUntil, nowMs + 30_000, '第 2 次本地失败须退避 30s');

      // 越过 30s 后第 3 次失败 -> 退避封顶 60s
      nowMs += 31_000;
      await (eng as unknown as { runHealthFactorKeeper(s: AbortSignal): Promise<void> }).runHealthFactorKeeper(new AbortController().signal);
      assert.equal(engState.keeperLocalFailStreak, 3);
      assert.equal(engState.keeperLocalBackoffUntil, nowMs + 60_000, '第 3 次本地失败须退避 60s');
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('P1-D13: 未终局(inflight/tip_confirmed)伴生 emergency_pause 替换必触发 security 熔断、revert 计入连续回滚、pause_pending_confirmation 阻断 start(live)', async () => {
    const dir = tempDir('apyx-fl-p1d13-');
    const nowMs = 1_862_500_000_000;
    const blk = 27_350_000;
    const canonBh = `0x${(blk + 1).toString(16).padStart(64, '0')}`;
    const chain = defaultMockChain({
      blockNumber: blk + 20,
      blockTimestampSec: Math.floor(nowMs / 1000),
      finalizedBlockNumber: blk + 15,
      collateralApy: 0n,
      debtUsdc: 0n,
      borrowShares: 0n,
    });
    const eng = new ApyxFlashLoopEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => makeFakeRpc(chain),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      await eng.saveConfig({
        requestId: 'd13-cfg',
        expectedRevision: 1,
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
      }, 'sess-d13');
      await (eng as unknown as { refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);

      // 1) inflight 与 tip_confirmed 伴生 emergency_pause 均不可豁免 security 熔断！
      for (const [idx, repState] of ([['inflight', 'pending'], ['confirmed', 'tip_confirmed']] as const).entries()) {
        const nonce = 120 + idx;
        const origHash = `0x${(0x80 + idx * 2).toString(16).repeat(32)}`;
        const repHash = `0x${(0x81 + idx * 2).toString(16).repeat(32)}`;
        eng.store.setMeta('halt_kind', 'ops');
        eng.store.setMeta('halt_reason', 'pre-existing ops');
        (eng as unknown as { haltKind: string; haltReason: string }).haltKind = 'ops';
        (eng as unknown as { haltKind: string; haltReason: string }).haltReason = 'pre-existing ops';

        const origTx = {
          id: `tx-d13-orig-${idx}`, kind: 'emergency_pause' as const, mode: 'live' as const, positionId: null,
          status: 'confirmed' as const, finalityState: 'tip_confirmed' as const, txHash: origHash, nonce,
          targetBlock: blk, blockNumber: blk, blockHash: '0x' + 'a1'.repeat(32), submitMode: 'public_rpc' as const,
          routerMode: null, builderSummaryJson: null, gasUsed: '50000', effectiveGasPriceWei: '10000000000', feeEth: 0.0005,
          equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
          deadlineBlock: null, contextJson: JSON.stringify({ kind: 'emergency_pause' }), error: null,
          createdAt: nowMs - 20_000, updatedAt: nowMs - 20_000,
        };
        eng.store.insertTx(origTx);
        eng.store.insertTx({
          ...origTx,
          id: `tx-d13-rep-${idx}`,
          status: repState[0],
          finalityState: repState[1],
          txHash: repHash,
          blockNumber: repState[0] === 'confirmed' ? blk + 1 : null,
          blockHash: repState[0] === 'confirmed' ? canonBh : null,
        });
        await (eng as unknown as {
          handleReorgedTx(tx: FlashLoopTxRecord, outcome: 'reverted' | 'replaced', fbh: string | null, rep: string | null, reason: string, s: AbortSignal): Promise<void>;
        }).handleReorgedTx(eng.store.getTx(origTx.id)!, 'replaced', canonBh, repHash, 'replaced by unfinalized ep', new AbortController().signal);
        assert.equal(eng.store.getMeta('halt_kind'), 'security', `P1-D13: ${repState.join('/')} 伴生 emergency_pause 不得豁免 security 熔断`);
      }

      // 2) pause_pending_confirmation（存在在途 emergency_pause）必须阻止 start('live')
      const liveBlockers = eng.stateView().blockers;
      assert.ok(liveBlockers.some(b => b.includes('emergency_pause') || b.includes('紧急暂停')), `P1-D13: pause_pending_confirmation 须进入 liveBlockers，实际=${JSON.stringify(liveBlockers)}`);

      // 3) emergency_pause 终局回滚须计入 countCanonicalConsecutiveReverts 与 maxSettledNonce
      eng.store.insertTx({
        id: 'tx-d13-ep-rev', kind: 'emergency_pause', mode: 'live', positionId: null, status: 'reverted', finalityState: 'finalized',
        finalizedBlockHash: canonBh, txHash: '0x' + '8e'.repeat(32), nonce: 150, targetBlock: blk + 1, blockNumber: blk + 1,
        blockHash: canonBh, submitMode: 'public_rpc', routerMode: null, builderSummaryJson: null, gasUsed: '50000',
        effectiveGasPriceWei: '10000000000', feeEth: 0.0005, equityUsdc: null, debtDeltaUsdc: null, apyDelta: null,
        walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, deadlineBlock: null, contextJson: JSON.stringify({ kind: 'emergency_pause' }),
        error: 'reverted', createdAt: nowMs, updatedAt: nowMs,
      });
      assert.ok(eng.store.countCanonicalConsecutiveReverts(VAULT_ADDR, OP_ADDR) >= 1, 'P1-D13: emergency_pause reverted 须计入连续回滚');
      assert.equal(eng.store.getMaxSettledNonce(VAULT_ADDR, OP_ADDR), 150, 'P1-D13: getMaxSettledNonce 须涵盖 emergency_pause');
    } finally {
      await eng.drain();
      eng.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('[P1-D11 / P1-D12 / P2-35] 跳变/缺时间戳块不污染水位与不误判 dropped、越界 onchainStatus 不覆写、钱包陈旧回落行情快照', async () => {
  const dir = tempDir('apyx-fl-d11-d12-p35-');
  let nowMs = 1_863_000_000_000;
  const blk = 27_400_000;
  const chain = defaultMockChain({
    blockNumber: blk,
    blockTimestampSec: Math.floor(nowMs / 1000),
    collateralApy: 0n,
    debtUsdc: 0n,
    borrowShares: 0n,
  });
  let overrideLatestBlock: { number: string; timestamp?: string | null } | null = null;
  const baseRpc = makeFakeRpc(chain);
  const eng = new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
    binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
    binanceBinding: BINANCE_BINDING,
    createRpcClient: () => ({
      async request(method, params, timeoutMs) {
        if (method === 'eth_getBlockByNumber' && params[0] === 'latest' && overrideLatestBlock) {
          return { ...(await baseRpc.request(method, params, timeoutMs) as Record<string, unknown>), ...overrideLatestBlock };
        }
        return baseRpc.request(method, params, timeoutMs);
      },
      async batch(calls, timeoutMs) {
        const res = await baseRpc.batch(calls, timeoutMs);
        if (!overrideLatestBlock) return res;
        return res.map((o, idx) => {
          if (o.ok && calls[idx]?.method === 'eth_getBlockByNumber' && calls[idx]?.params[0] === 'latest') {
            return { ok: true, result: { ...(o.result as Record<string, unknown>), ...overrideLatestBlock } };
          }
          return o;
        });
      },
    }),
    now: () => nowMs,
    sleep: async () => undefined,
    log: () => undefined,
  });

  try {
    await eng.setupWallet(BASE_WALLET);
    const engRefresh = eng as unknown as { refreshWalletOnchainState(s: AbortSignal, force?: boolean): Promise<boolean> };
    await engRefresh.refreshWalletOnchainState(new AbortController().signal, true);
    const healthyOc = (eng as unknown as { onchainStatus: Record<string, unknown> | null }).onchainStatus!;
    assert.ok(healthyOc);
    const pollAtBefore = (eng as unknown as { lastWalletPollAt: number }).lastWalletPollAt;

    // 1) P1-D11: reconcilePendingTxs 遇到跳变 +50000 块或 null timestamp latest 块：绝不覆写 lastBlockNumber 且绝不误判 bundle 为 dropped
    eng.store.insertTx({
      id: 'tx-d11-bundle', kind: 'open', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
      txHash: '0x' + '9a'.repeat(32), nonce: 1, targetBlock: blk + 2, blockNumber: null, blockHash: null, submitMode: 'bundle',
      routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
      equityUsdc: 1000, debtDeltaUsdc: 1000, apyDelta: 2000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      deadlineBlock: blk + 5, contextJson: JSON.stringify({ kind: 'open' }), error: null, createdAt: nowMs - 5_000, updatedAt: nowMs - 5_000,
    });
    for (const badLatest of [
      { number: `0x${(blk + 50_000).toString(16)}`, timestamp: `0x${Math.floor(nowMs / 1000).toString(16)}` },
      { number: `0x${(blk + 50_000).toString(16)}`, timestamp: null },
    ]) {
      overrideLatestBlock = badLatest;
      await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
      await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
      assert.equal((eng as unknown as { lastBlockNumber: number | null }).lastBlockNumber, blk, 'P1-D11: 跳变/缺时间戳 latest 块不得覆写 lastBlockNumber');
      assert.equal(eng.store.getTx('tx-d11-bundle')!.status, 'inflight', 'P1-D11: 跳变/缺时间戳 latest 块绝不可误将 bundle 标 dropped');
    }

    // 2) P1-D12: refreshWalletOnchainState 遇跳变越界块（!headBoundsValid）绝不覆写 eng.onchainStatus 且不推进 lastWalletPollAt
    nowMs += 5_000;
    overrideLatestBlock = { number: `0x${(blk + 50_000).toString(16)}`, timestamp: `0x${Math.floor(nowMs / 1000).toString(16)}` };
    const refreshed = await engRefresh.refreshWalletOnchainState(new AbortController().signal, true);
    assert.equal(refreshed, false, 'P1-D12: 越界块高快照须返回 false');
    assert.equal((eng as unknown as { onchainStatus: Record<string, unknown> | null }).onchainStatus, healthyOc, 'P1-D12: 越界块高快照不得覆写健康 onchainStatus');
    assert.equal((eng as unknown as { lastWalletPollAt: number }).lastWalletPollAt, pollAtBefore, 'P1-D12: 越界块高拒绝后不得推进 lastWalletPollAt 节流');
    assert.ok((eng as unknown as { onchainError: string | null }).onchainError);
    overrideLatestBlock = null;

    // 受损 onchainStatus（error != null / !codeVerified）即使带 paused=false & 极大块高，也不得清除本地已确认 emergency_pause 状态
    eng.store.insertTx({
      id: 'tx-d12-ep-confirmed', kind: 'emergency_pause', mode: 'live', positionId: null, status: 'confirmed', finalityState: 'finalized',
      finalizedBlockHash: '0x' + 'bc'.repeat(32), txHash: '0x' + 'bd'.repeat(32), nonce: 2, targetBlock: blk, blockNumber: blk,
      blockHash: '0x' + 'bc'.repeat(32), submitMode: 'public_rpc', routerMode: null, builderSummaryJson: null, gasUsed: '50000',
      effectiveGasPriceWei: '10000000000', feeEth: 0.0005, equityUsdc: null, debtDeltaUsdc: null, apyDelta: null,
      walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR, deadlineBlock: null, contextJson: JSON.stringify({ kind: 'emergency_pause' }),
      error: null, createdAt: nowMs - 1_000, updatedAt: nowMs - 1_000,
    });
    (eng as unknown as { onchainStatus: Record<string, unknown> }).onchainStatus = {
      ...healthyOc,
      error: 'rpc corrupted',
      codeVerified: false,
      blockNumber: blk + 999,
      vaultState: { ...(healthyOc.vaultState as Record<string, unknown>), paused: false },
    };
    assert.equal(eng.stateView().emergencyPauseState, 'paused', 'P1-D12: 受损/未验码 onchainStatus 不可覆盖已确认 emergency_pause 状态');

    // 3) P2-35: 钱包 RPC 陈旧（> 60s）且链上 CR 已换轮次时，deriveMarketContext 须整体回落 snap.protocol（不置空 liveEstimatedCr、不误报 oracleSkewDetected）
    const freshSnap = makeSnapshot({ now: nowMs, blockNumber: blk });
    const newCrAt = nowMs - 10_000;
    freshSnap.protocol.cappedCr = 0.96;
    freshSnap.protocol.cappedCrUpdatedAt = newCrAt;
    freshSnap.protocol.strcOracleUpdatedAt = newCrAt;
    freshSnap.protocol.strcRefUsd = 100;
    freshSnap.protocol.strcRefSource = 'binance_kline';
    freshSnap.protocol.cappedCrOffHours = false;
    freshSnap.strc.markPrice = 100;
    freshSnap.strc.primaryVenue = 'binance';
    (eng as unknown as { onchainStatus: Record<string, unknown> }).onchainStatus = {
      ...healthyOc,
      error: null,
      codeVerified: true,
      checkedAt: nowMs - 120_000, // 超过 60s RPC_SNAP_MAX_STALE_MS
      cappedCr1e8: '92000000',
      cappedCrUpdatedAtMs: newCrAt - 3_600_000, // 旧轮次
      inlineStrcOracleUpdatedAtMs: newCrAt - 3_600_000,
    };
    const ctx = (eng as unknown as {
      deriveMarketContext(s: ApyxSnapshotView, p: number | null, m?: string): { cappedCr: number | null; liveEstimatedCr: number | null; anchorOk: boolean; oracleSkewDetected: boolean };
    }).deriveMarketContext(freshSnap, 100, 'live');
    assert.equal(ctx.cappedCr, 0.96, 'P2-35: 陈旧钱包快照须回落行情快照 cappedCr');
    assert.ok(ctx.liveEstimatedCr !== null && ctx.anchorOk, 'P2-35: 陈旧钱包快照不得因假换轮置空 liveEstimatedCr');
    assert.equal(ctx.oracleSkewDetected, false, 'P2-35: 陈旧钱包快照不得引发假 oracleSkewDetected');
  } finally {
    await eng.drain();
    eng.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P2-36 / P2-37 / P2-39] receipt_search_json 旧库热迁移与跨重启续查、低 nonce inflight 保留高 nonce 快照、open 良性重组冲突留痕、2参过滤与无截止 RBF 冷却', async () => {
  const dir = tempDir('apyx-fl-p236-39-');
  let nowMs = 1_864_000_000_000;
  const blk = 27_500_000;

  try {
    // 1) P2-36: 旧 schema_version=1 库缺失 receipt_search_json 列 -> 升级热迁移不改版本号，且进度跨重启保留
    const dbPath = join(dir, 'legacy-fl.sqlite');
    const initStore = new ApyxFlashLoopStore(dbPath);
    initStore.close();
    // 模拟旧版无 receipt_search_json 列的数据库（重建表去掉该列）
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('ALTER TABLE fl_txs DROP COLUMN receipt_search_json');
    const colsBefore = (rawDb.prepare("PRAGMA table_info(fl_txs)").all() as Array<{ name: string }>).map(c => c.name);
    assert.equal(colsBefore.includes('receipt_search_json'), false);
    rawDb.close();

    const txId = 'tx-p236-search';
    const txHash = '0x' + 'c1'.repeat(32);
    const progress = { range: { low: blk, high: blk + 8 }, nextProof: 'nonce' as const };
    const migratedStore = new ApyxFlashLoopStore(dbPath);
    try {
      const ver = (migratedStore.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      assert.equal(ver, 1, 'P2-36: 保持 schema_version = 1 兼容回滚');
      migratedStore.insertTx({
        id: txId, kind: 'deloop', mode: 'live', positionId: null, status: 'confirmed', finalityState: 'tip_confirmed',
        txHash, nonce: 10, targetBlock: blk, blockNumber: blk, blockHash: '0x' + 'c2'.repeat(32),
        submitMode: 'public_rpc', routerMode: 'pendle', builderSummaryJson: null, gasUsed: '100000', effectiveGasPriceWei: '10000000000',
        feeEth: 0.001, equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: null, error: null, createdAt: nowMs, updatedAt: nowMs,
      });
      migratedStore.savePendingReceiptSearch(txHash, progress);
    } finally {
      migratedStore.close();
    }

    const reopenedStore = new ApyxFlashLoopStore(dbPath);
    try {
      const restored = reopenedStore.loadPendingReceiptSearch(txHash);
      assert.deepEqual(restored.range, progress.range, 'P2-36: 慢查区间进度须跨重启保留');
      assert.equal(restored.nextProof, 'nonce', 'P2-36: 慢查 nextProof 须跨重启保留');

      // 2) P2-39a: 2 参 listPendingExecTxs('live', vaultA) / listTipConfirmedTxs('live', vaultA) 严格过滤不漏出 vaultB
      const vaultB = '0x6666666666666666666666666666666666666666';
      reopenedStore.insertTx({
        id: 'tx-p239-va-pending', kind: 'open', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: '0x' + 'd1'.repeat(32), nonce: 11, targetBlock: blk, blockNumber: null, blockHash: null, submitMode: 'bundle',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5, contextJson: null, error: null, createdAt: nowMs, updatedAt: nowMs,
      });
      reopenedStore.insertTx({
        id: 'tx-p239-vb-pending', kind: 'open', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: '0x' + 'd2'.repeat(32), nonce: 11, targetBlock: blk, blockNumber: null, blockHash: null, submitMode: 'bundle',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: vaultB, operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5, contextJson: null, error: null, createdAt: nowMs, updatedAt: nowMs,
      });
      reopenedStore.insertTx({
        id: 'tx-p239-vb-tip', kind: 'deloop', mode: 'live', positionId: null, status: 'confirmed', finalityState: 'tip_confirmed',
        txHash: '0x' + 'd3'.repeat(32), nonce: 12, targetBlock: blk, blockNumber: blk, blockHash: '0x' + 'd4'.repeat(32), submitMode: 'public_rpc',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: '100000', effectiveGasPriceWei: '10000000000', feeEth: 0.001,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: vaultB, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: null, error: null, createdAt: nowMs, updatedAt: nowMs,
      });
      assert.deepEqual(reopenedStore.listPendingExecTxs('live', VAULT_ADDR).map(t => t.id), ['tx-p239-va-pending'], 'P2-39: 2参 listPendingExecTxs 须过滤 vaultAddress');
      assert.deepEqual(reopenedStore.listTipConfirmedTxs('live', VAULT_ADDR).map(t => t.id), [txId], 'P2-39: 2参 listTipConfirmedTxs 须过滤 vaultAddress');
    } finally {
      reopenedStore.close();
    }

    // 3) P2-37 & P2-39b: 引擎级验证低 nonce inflight 前驱保留高 nonce deloop_applied 快照、open 良性重组冲突留痕与无截止 RBF 拒单冷却
    const engDir = tempDir('apyx-fl-p237-eng-');
    const finalBh = `0x${(blk + 2).toString(16).padStart(64, '0')}`;
    const highDeloopHash = '0x' + 'e2'.repeat(32);
    const openReorgHash = '0x' + 'e1'.repeat(32);
    const chain = defaultMockChain({
      blockNumber: blk + 10,
      blockTimestampSec: Math.floor(nowMs / 1000),
      finalizedBlockNumber: blk + 6,
      operatorNonce: 25,
      nonceAtBlock: (b: number) => (b >= blk + 3 ? 22 : b >= blk + 2 ? 22 : 19),
      collateralApy: 0n,
      debtUsdc: 0n,
      borrowShares: 0n,
    });
    const newOpenBhForMap = `0x${(blk + 3).toString(16).padStart(64, '0')}`;
    chain.blockHashes.set(blk + 2, finalBh);
    chain.blockHashes.set(blk + 3, newOpenBhForMap);
    chain.blockTxs = new Map([
      [blk + 2, [{ hash: highDeloopHash, from: OP_ADDR, nonce: `0x${(21).toString(16)}` }]],
      [blk + 3, [{ hash: openReorgHash, from: OP_ADDR, nonce: `0x${(19).toString(16)}` }]],
    ]);
    chain.receipts.set(highDeloopHash, {
      transactionHash: highDeloopHash,
      from: OP_ADDR,
      blockNumber: `0x${(blk + 2).toString(16)}`,
      blockHash: finalBh,
      status: '0x1',
      gasUsed: '0x186a0',
      effectiveGasPrice: '0x2540be400',
      logs: deloopLogs(100n * 10n ** 18n, 50n * 1_000_000n, 50n * 1_000_000n, 100n * 1_000_000n),
    });
    let rbfBroadcastAttempts = 0;
    const baseRpc = makeFakeRpc(chain);
    const eng = new ApyxFlashLoopEngine({
      dataDir: engDir,
      getMonitorSnapshot: () => makeSnapshot({ now: nowMs, blockNumber: chain.blockNumber }),
      binance: makeFakeBinance({ bid: '100', ask: '100.01', now: () => nowMs, shortQty: '0', longQty: '0', openOrders: [], placed: [] }),
      binanceBinding: BINANCE_BINDING,
      createRpcClient: () => ({
        async request(method, params, timeoutMs) {
          if (method === 'eth_sendRawTransaction') {
            rbfBroadcastAttempts++;
            throw new RpcError(-32000, 'replacement transaction underpriced', undefined);
          }
          return baseRpc.request(method, params, timeoutMs);
        },
        batch: (calls, timeoutMs) => baseRpc.batch(calls, timeoutMs),
      }),
      now: () => nowMs,
      sleep: async () => undefined,
      log: () => undefined,
    });

    try {
      await eng.setupWallet(BASE_WALLET);
      // 3a) P2-37a: nonce=20 open 为 inflight，nonce=21 deloop 由 tip_confirmed -> finalized 时须保留 deloop_applied 快照！
      eng.store.insertTx({
        id: 'tx-p237-low-inflight', kind: 'open', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: '0x' + 'e0'.repeat(32), nonce: 20, targetBlock: blk, blockNumber: null, blockHash: null, submitMode: 'bundle',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: 1000, debtDeltaUsdc: 1000, apyDelta: 2000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5, contextJson: JSON.stringify({ kind: 'open' }), error: null, createdAt: nowMs - 30_000, updatedAt: nowMs - 30_000,
      });
      eng.store.insertTx({
        id: 'tx-p237-high-deloop', kind: 'deloop', mode: 'live', positionId: null, status: 'confirmed', finalityState: 'tip_confirmed',
        txHash: highDeloopHash, nonce: 21, targetBlock: blk + 2, blockNumber: blk + 2, blockHash: finalBh, submitMode: 'public_rpc',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: '100000', effectiveGasPriceWei: '10000000000', feeEth: 0.001,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: JSON.stringify({ kind: 'deloop', receiptEvidenceVersion: 1, closeAll: true, targetPositionIds: [] }),
        error: null, createdAt: nowMs - 20_000, updatedAt: nowMs - 20_000,
      });
      eng.store.setMeta('deloop_applied:tx-p237-high-deloop', JSON.stringify([{ positionId: 'pos-snap' }]));
      await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
      assert.equal(eng.store.getTx('tx-p237-high-deloop')!.finalityState, 'finalized');
      assert.ok(eng.store.getMeta('deloop_applied:tx-p237-high-deloop'), 'P2-37: 低 nonce inflight 前驱仍在途时，高 nonce deloop_applied 快照必须保留');

      // 3b) P2-37b: nonce=19 open 良性重组到新块，与高 nonce=21 confirmed deloop 冲突 -> 必须写入 reorg_conflict / reorg_followup / reorg_ledger_hold
      const newOpenBh = `0x${(blk + 3).toString(16).padStart(64, '0')}`;
      eng.store.insertPosition({
        id: 'pos-p237-open', mode: 'live', status: 'hedged', vaultAddress: VAULT_ADDR, binanceAccountKey: BINANCE_ACCOUNT_KEY,
        marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID, equityUsdc: 1000, debtUsdc: 1000, collateralApy: 2000,
        equityUsdcRaw: String(1000n * 1_000_000n), debtUsdcRaw: String(1000n * 1_000_000n),
        collateralApyRaw: String(2000n * 10n ** 18n), borrowSharesRaw: String(1000n * 1_000_000n),
        closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1,
        entryVaultRate18: String(10n ** 18n), routerUsed: 'pendle', openTxHash: openReorgHash, closeTxHash: null,
        hedgeSymbol: 'STRCUSDT', hedgeRatio: 0.8, targetHedgeQty: '0', hedgeQty: '0', unwoundHedgeQty: '0',
        hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null,
        createdAt: nowMs - 25_000, updatedAt: nowMs - 25_000, closedAt: null,
      });
      eng.store.insertTx({
        id: 'tx-p237-open-reorg', kind: 'open', mode: 'live', positionId: 'pos-p237-open', status: 'confirmed', finalityState: 'tip_confirmed',
        txHash: openReorgHash, nonce: 19, targetBlock: blk, blockNumber: blk, blockHash: '0x' + 'aa'.repeat(32), submitMode: 'bundle',
        routerMode: 'pendle', builderSummaryJson: null, gasUsed: '100000', effectiveGasPriceWei: '10000000000', feeEth: 0.001,
        equityUsdc: 1000, debtDeltaUsdc: 1000, apyDelta: 2000, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: blk + 5, contextJson: JSON.stringify({ kind: 'open', receiptEvidenceVersion: 1, marketKey: 'apyusd-usdc', marketId: MOCK_MARKET_ID }),
        error: null, createdAt: nowMs - 25_000, updatedAt: nowMs - 25_000,
      });
      // 良性重组回执：新块中抵押与借款与原记录略有变化，且存在更高 nonce=21 的 confirmed deloop
      chain.receipts.set(openReorgHash, {
        transactionHash: openReorgHash,
        from: OP_ADDR,
        blockNumber: `0x${(blk + 3).toString(16)}`,
        blockHash: newOpenBh,
        status: '0x1',
        gasUsed: '0x186a0',
        effectiveGasPrice: '0x2540be400',
        logs: [
          ...openSupplyAndBudget(2100n * 10n ** 18n, 1000n * 1_000_000n),
          makeMorphoBorrowLog(VAULT_ADDR, 1050n * 1_000_000n, 1050n * 1_000_000n),
          makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.pendleV4, 2100n * 10n ** 18n, 1050n * 1_000_000n),
        ],
      });
      await (eng as unknown as { reconcileTipConfirmedFinality(s: AbortSignal): Promise<void> }).reconcileTipConfirmedFinality(new AbortController().signal);
      assert.ok(eng.store.getMeta('reorg_conflict:tx-p237-open-reorg'), 'P2-37: open 良性重组存在高 nonce 冲突须落盘 reorg_conflict');
      assert.ok(eng.store.getMeta('reorg_followup:tx-p237-high-deloop'), 'P2-37: open 良性重组冲突须落盘 reorg_followup');
      assert.ok(eng.store.getMeta('reorg_ledger_hold:pos-p237-open'), 'P2-37: open 良性重组冲突须落盘 reorg_ledger_hold');

      // 3c) P2-39b: 无 deadlineBlock 的 stuck emergency_pause 触发 RBF 被确定性拒收后，须记录 lastAttemptAt 并遵守 120s 冷却
      eng.store.updateTx({ ...eng.store.getTx('tx-p237-low-inflight')!, status: 'dropped', updatedAt: nowMs });
      chain.operatorNonce = 30;
      const stuckEpHash = '0x' + 'f1'.repeat(32);
      eng.store.insertTx({
        id: 'tx-p239-stuck-ep', kind: 'emergency_pause', mode: 'live', positionId: null, status: 'inflight', finalityState: 'pending',
        txHash: stuckEpHash, nonce: 30, targetBlock: blk, blockNumber: null, blockHash: null, submitMode: 'public_rpc',
        routerMode: null, builderSummaryJson: null, gasUsed: null, effectiveGasPriceWei: null, feeEth: null,
        equityUsdc: null, debtDeltaUsdc: null, apyDelta: null, walletAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        deadlineBlock: null, contextJson: JSON.stringify({ kind: 'emergency_pause', maxFeePerGasWei: '20000000000', maxPriorityFeePerGasWei: '2000000000' }),
        error: null, createdAt: nowMs - 200_000, updatedAt: nowMs - 200_000,
      });
      // 第 1 拍对账触发 RBF 广播并被拒收 -> 落盘 lastAttemptAt
      await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
      const after1 = rbfBroadcastAttempts;
      assert.equal(after1, 1, '首拍卡死超龄无截止交易应触发 1 次 RBF 广播');
      const stuckMetaRaw = eng.store.getMeta(`stuck_rbf:${VAULT_ADDR}:${OP_ADDR}:30`);
      assert.ok(stuckMetaRaw, 'RBF 拒收后仍须落盘 stuck_rbf 冷却记录');
      const stuckMeta = JSON.parse(stuckMetaRaw!) as { lastAttemptAt: number };
      assert.equal(stuckMeta.lastAttemptAt, nowMs);
      // 10s 后（< 120s 冷却）再对账 -> 严禁重复轰炸 RBF 广播！
      nowMs += 10_000;
      await (eng as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(new AbortController().signal);
      assert.equal(rbfBroadcastAttempts, after1, 'P2-39: RBF 确定性拒收后 120s 冷却期内不得每拍重复广播');
    } finally {
      await eng.drain();
      eng.close();
      rmSync(engDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
