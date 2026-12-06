import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder, getCreateAddress, Interface, Transaction, Wallet } from 'ethers';
import { compile, VAULT_MOCKS_SOURCE, VAULT_SOURCE } from '../scripts/apyx-compile.ts';
import {
  APYX_CONTRACTS,
  APYX_REFERENCE,
  APYX_VAULT_KNOWN_FILE,
  APYX_VAULT_SETUP_FILE,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
} from '../src/apyx/contracts.ts';
import { signVaultCowOrder } from '../src/apyx/cow-eip712.ts';
import { createCowClient, type CowClient, type CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import {
  computeConservativeAnchor,
  computeExitSellPricing,
  DEFAULT_APYX_EXEC_CONFIG,
} from '../src/apyx/exec-types.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import {
  decodeVaultState,
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeApproveRelayerCall,
  encodeIsValidSignatureCall,
  encodeSetOperatorCall,
  encodeVaultDeploymentData,
  type VaultGuardConfig,
} from '../src/apyx/vault-deploy.ts';
import {
  buildVaultOwnerCalldata,
  checkApproveReceipt,
  computeCreateAddress,
  findExistingVaultContract,
  MAX_VAULT_DEPLOY_FEE_WEI,
  MAX_VAULT_DEPLOY_GAS_LIMIT,
  planVaultDeployment,
  readApyxVaultSetup,
  readOnchainVaultWalletState,
  signVaultDeployment,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  writeApyxVaultSetup,
} from '../src/apyx/wallet.ts';
import { VAULT_RUNTIME_CODE } from '../src/apyx/vault-artifact.ts';
import { openApyx } from '../src/service/apyx.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../src/contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';

const TEST_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TEST_WALLET = new Wallet(TEST_PK);
const TEST_ADDR = TEST_WALLET.address.toLowerCase();
const OTHER_PK = '0x2222222222222222222222222222222222222222222222222222222222222222';
const OTHER_ADDR = new Wallet(OTHER_PK).address.toLowerCase();

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '99887766',
  accountMode: 'standard',
  credentialVersion: 1,
};

function makeSnapshot(overrides: {
  now?: number;
  cappedCr?: number;
  cappedCrRoundId?: string;
  cappedCrOffHours?: boolean;
  strcOracleUsd?: number;
  strcMark?: number | null;
  curveSell?: number;
  curveBuy?: number;
  rpcOk?: boolean;
  rpcAt?: number;
} = {}): ApyxSnapshotView {
  const t = overrides.now ?? 1_800_000_000_000;
  const cappedCr = overrides.cappedCr ?? 0.99;
  const curveSell = overrides.curveSell ?? 0.96;
  const curveBuy = overrides.curveBuy ?? 0.962;
  const curveMid = (curveSell + curveBuy) / 2;
  const strcOracleUsd = overrides.strcOracleUsd ?? 100;
  const strcMark = overrides.strcMark === undefined ? 100 : overrides.strcMark;
  return {
    generatedAt: t,
    blockNumber: 25_000_000,
    blockTimestamp: t,
    staleAfterMs: 180_000,
    stale: false,
    pollIntervalMs: 30_000,
    activeViewer: true,
    sources: {
      rpc: { ok: overrides.rpcOk ?? true, at: overrides.rpcAt ?? t, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at: t, error: null, detail: 'mock' },
      strc: { ok: strcMark !== null, at: strcMark !== null ? t : null, error: null, detail: 'mock' },
    },
    storage: {
      persisted: true, degraded: false, error: null, oracleRounds: 10, sampleCount: 10,
      backfillState: 'done', oldestOracleAt: t - 86_400_000, latestOracleAt: t, oldestSampleAt: t - 3_600_000, latestSampleAt: t,
    },
    protocol: {
      apxTotalSupply: 70_000_000, apyTotalSupply: 40_000_000, apyTotalAssetsInApx: 58_000_000,
      apyVaultRate: 1.45, stakedSharePct: 82, cappedCr, cappedCrRoundId: overrides.cappedCrRoundId ?? '100',
      cappedCrUpdatedAt: overrides.cappedCrOffHours ? t - 3 * 3_600_000 : t - 60_000,
      cappedCrOffHours: overrides.cappedCrOffHours ?? false,
      cappedCrAtCap: cappedCr >= 0.9999,
      strcOracleUsd, strcOracleUpdatedAt: t - 60_000, apyOfficialNavUsd: cappedCr * 1.45,
      estimatedLiveCr: strcMark !== null ? cappedCr * (1 + 0.8 * (strcMark - strcOracleUsd) / strcOracleUsd) : null,
      estimatedLiveBeta: 0.8,
    },
    ratios: {
      apxToCr: curveMid / cappedCr, apxToCrDiscountPct: ((curveMid / cappedCr) - 1) * 100, zone: 'normal',
      apxToEstimatedCr: curveMid / cappedCr, apxToEstimatedCrDiscountPct: ((curveMid / cappedCr) - 1) * 100,
      apyToVault: 0.99, apyToVaultDiscountPct: -1, apyImpliedUsd: curveMid * 1.44,
      apyToOfficialNav: 0.96, apyToOfficialNavDiscountPct: -4, apxToStrc100: curveMid, apxToStrc100DiscountPct: -4,
      reversionToMedianPct: 2,
    },
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: {
        id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
        baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000,
        spotBuyPrice: curveBuy, spotSellPrice: curveSell, spotMidPrice: curveMid, spotSpreadBps: 20, tiers: [],
      },
      apyApx: {
        id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
        baseBalance: 1_000_000, quoteBalance: 1_000_000, quoteSharePct: 50, tvlUsd: 2_000_000,
        spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449, spotSpreadBps: 14, tiers: [],
      },
    },
    morpho: { flashLoanCaps: { apyUsd: 1_000_000, apxUsd: 1_000_000, usdc: 1_000_000, apyUsdValueUsd: 1_400_000 }, markets: [] },
    strc: {
      source: strcMark !== null ? 'monitor' : 'none',
      primaryVenue: strcMark !== null ? 'binance' : null,
      markPrice: strcMark, fundingAnnualized: 0.05, oraclePrice: strcOracleUsd, perpVsOraclePct: 0, venues: [],
    },
  };
}

function makeFakeRpc(state: {
  chainId?: bigint;
  ethWei?: bigint;
  nonce?: number;
  usdcBal?: bigint;
  apxBal?: bigint;
  usdcAllow?: bigint;
  apxAllow?: bigint;
  receiptStatus?: 'pending' | '0x1' | '0x0';
  txInMempool?: boolean;
  filledAmounts?: Map<string, bigint>;
  broadcastReject?: string | null;
}): RpcClient {
  const coder = AbiCoder.defaultAbiCoder();
  const handle = (method: string, params: readonly unknown[]): unknown => {
    if (method === 'eth_chainId') return `0x${(state.chainId ?? 1n).toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      return {
        number: '0x17d7840',
        timestamp: '0x6b49d200',
        baseFeePerGas: '0x3b9aca00', // 1 gwei
        hash: '0x' + 'aa'.repeat(32),
      };
    }
    if (method === 'eth_getBalance') return `0x${(state.ethWei ?? 100_000_000_000_000_000n).toString(16)}`;
    if (method === 'eth_getTransactionCount') return `0x${(state.nonce ?? 3).toString(16)}`;
    if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
    if (method === 'eth_estimateGas') return '0xc350'; // 50,000
    if (method === 'eth_sendRawTransaction') {
      if (state.broadcastReject) throw new Error(state.broadcastReject);
      return '0x' + 'cc'.repeat(32);
    }
    if (method === 'eth_getTransactionReceipt') {
      if (!state.receiptStatus || state.receiptStatus === 'pending') return null;
      return {
        transactionHash: params[0],
        from: TEST_ADDR,
        status: state.receiptStatus,
        blockNumber: '0x17d7840',
        blockHash: '0x' + 'aa'.repeat(32),
        gasUsed: '0xc350',
        effectiveGasPrice: '0x59682f00',
      };
    }
    if (method === 'eth_getTransactionByHash') {
      if (state.receiptStatus && state.receiptStatus !== 'pending') return { hash: params[0] };
      return state.txInMempool === false ? null : { hash: params[0] };
    }
    if (method === 'eth_call') {
      const callObj = params[0] as { to: string; data: string };
      const to = callObj.to.toLowerCase();
      const sel = callObj.data.slice(0, 10).toLowerCase();
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === '0x70a08231') {
        return coder.encode(['uint256'], [state.usdcBal ?? 10_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === '0x70a08231') {
        return coder.encode(['uint256'], [state.apxBal ?? 0n]);
      }
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === '0xdd62ed3e') {
        return coder.encode(['uint256'], [state.usdcAllow ?? 10_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === '0xdd62ed3e') {
        return coder.encode(['uint256'], [state.apxAllow ?? 10_000n * 10n ** 18n]);
      }
      if (to === COW_CONTRACTS.settlement.toLowerCase()) {
        // filledAmount(bytes) -> check map or return 0
        for (const [uid, amt] of state.filledAmounts ?? []) {
          if (callObj.data.toLowerCase().includes(uid.slice(2).toLowerCase())) {
            return coder.encode(['uint256'], [amt]);
          }
        }
        return coder.encode(['uint256'], [0n]);
      }
    }
    throw new Error(`unexpected rpc ${method}`);
  };
  return {
    async request(method: string, params: readonly unknown[]) {
      return handle(method, params);
    },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => ({ ok: true as const, result: handle(c.method, c.params) }));
    },
  };
}

function makeFakeCow(): {
  client: CowClient;
  orders: Map<string, CowRemoteOrder>;
  canceledBatches: string[][];
  postCalls: number;
  forceFailCount: number;
} {
  const orders = new Map<string, CowRemoteOrder>();
  const canceledBatches: string[][] = [];
  const bag = {
    orders,
    canceledBatches,
    postCalls: 0,
    forceFailCount: 0,
    client: {
      async postOrder(payload, expectedUid) {
        bag.postCalls++;
        if (bag.forceFailCount > 0) {
          bag.forceFailCount--;
          throw new Error('cow 503');
        }
        orders.set(expectedUid, {
          uid: expectedUid,
          owner: payload.from,
          receiver: payload.receiver,
          sellToken: payload.sellToken,
          buyToken: payload.buyToken,
          sellAmount: payload.sellAmount,
          buyAmount: payload.buyAmount,
          executedSellAmount: '0',
          executedBuyAmount: '0',
          executedSellAmountBeforeFees: '0',
          executedFeeAmount: '0',
          validTo: payload.validTo,
          kind: payload.kind,
          status: 'open',
          creationDate: new Date().toISOString(),
        });
        return expectedUid;
      },
      async getOrder(uid) {
        if (bag.forceFailCount > 0) {
          bag.forceFailCount--;
          throw new Error('cow timeout');
        }
        return orders.get(uid) ?? null;
      },
      async listAccountOrders(owner, opts) {
        const all = [...orders.values()].filter(o => o.owner === owner.toLowerCase());
        const offset = Math.max(0, opts?.offset ?? 0);
        const limit = Math.max(1, opts?.limit ?? 50);
        return all.slice(offset, offset + limit);
      },
      async cancelOrders(payload) {
        canceledBatches.push([...payload.orderUids]);
        for (const uid of payload.orderUids) {
          const rec = orders.get(uid);
          if (rec && rec.status === 'open') {
            rec.status = 'cancelled';
          }
        }
      },
    } satisfies CowClient,
  };
  return bag;
}

function makeFakeBinance(state: {
  now: () => number;
  bid?: string;
  ask?: string;
  shortQty?: string;
  longQty?: string;
  openOrders?: string[];
  placeHook?: (order: OrderRequest, attemptNum: number) => OrderReport | 'uncertain' | 'rejected';
  queryHook?: (order: OrderRequest) => OrderReport | null | 'read-failed';
}): { connector: VenueConnector; placed: OrderRequest[] } {
  const placed: OrderRequest[] = [];
  const connector: VenueConnector = {
    venue: 'binance',
    capabilities: {
      transport: 'live',
      clientOrderId: true,
      queryByClientOrderId: true,
      cancelByClientOrderId: true,
      maxClientOrderIdLength: 36,
      requestValidityMs: 10_000,
    },
    async instrument(symbol): Promise<Instrument> {
      return {
        venue: 'binance',
        symbol,
        kind: 'linear-perpetual',
        settleAsset: 'USDT',
        contractSize: '1',
        tickSize: '0.01',
        quantityStep: '0.1',
        minQuantity: '0.1',
        maxQuantity: '10000',
        maxMarketQuantity: '5000',
        minNotional: '5',
        catalogVersion: 'test-1',
        assetClass: 'equity',
      };
    },
    async quote(symbol): Promise<Quote> {
      const t = state.now();
      return {
        venue: 'binance',
        symbol,
        bid: state.bid ?? '99.90',
        ask: state.ask ?? '100.10',
        sourceTime: t,
        receivedAt: t,
        connectionGeneration: 1,
        sequence: 1,
        complete: true,
      };
    },
    async account(_binding, symbols): Promise<AccountSnapshot> {
      const positions: AccountSnapshot['positions'] = [];
      const positionModes: AccountSnapshot['positionModes'] = {};
      for (const sym of symbols) {
        positionModes[sym] = 'one-way';
        if (state.shortQty && state.shortQty !== '0') {
          positions.push({ symbol: sym, side: 'short', quantity: state.shortQty });
        }
        if (state.longQty && state.longQty !== '0') {
          positions.push({ symbol: sym, side: 'long', quantity: state.longQty });
        }
      }
      return {
        venue: 'binance',
        accountId: BINANCE_BINDING.accountId,
        positionModes,
        positions,
        openOrders: [],
        receivedAt: state.now(),
      };
    },
    async nativePositions(_binding, opts) {
      const rows = [];
      if (state.shortQty && state.shortQty !== '0') {
        rows.push({
          symbol: 'STRCUSDT',
          venueSymbol: 'STRCUSDT',
          canonicalBase: 'STRC',
          side: 'short' as const,
          quantity: state.shortQty,
          contracts: state.shortQty,
          contractSize: '1',
          entryPrice: '99.90',
          markPrice: '100.00',
          notional: String(Number(state.shortQty) * 100),
          unrealizedPnl: '0',
          quoteCurrency: 'USDT' as const,
          marginMode: 'cross' as const,
          assetClass: 'equity' as const,
          tradableNative: true,
        });
      }
      if (state.longQty && state.longQty !== '0') {
        rows.push({
          symbol: 'STRCUSDT',
          venueSymbol: 'STRCUSDT',
          canonicalBase: 'STRC',
          side: 'long' as const,
          quantity: state.longQty,
          contracts: state.longQty,
          contractSize: '1',
          entryPrice: '99.90',
          markPrice: '100.00',
          notional: String(Number(state.longQty) * 100),
          unrealizedPnl: '0',
          quoteCurrency: 'USDT' as const,
          marginMode: 'cross' as const,
          assetClass: 'equity' as const,
          tradableNative: true,
        });
      }
      void opts;
      return { venue: 'binance', accountId: BINANCE_BINDING.accountId, positions: rows, receivedAt: state.now() };
    },
    async allOpenOrderSymbols() {
      return state.openOrders ?? [];
    },
    async place(_binding, order, options): Promise<OrderReport> {
      options.beforeSend();
      placed.push(order);
      if (state.placeHook) {
        const res = state.placeHook(order, placed.length);
        if (res === 'uncertain') throw new VenueError('uncertain', 'network timeout');
        if (res === 'rejected') throw new VenueError('rejected', 'insufficient margin');
        return res;
      }
      const fillPrice = order.side === 'sell' ? (state.bid ?? '99.90') : (state.ask ?? '100.10');
      const cur = Number(state.shortQty ?? '0');
      const next = order.side === 'sell' ? cur + Number(order.quantity) : Math.max(0, cur - Number(order.quantity));
      state.shortQty = next.toFixed(1);
      return {
        clientOrderId: order.clientOrderId,
        remoteId: `bn-${placed.length}`,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        filledQuantity: order.quantity,
        averagePrice: fillPrice,
        status: 'filled',
        terminal: true,
        updatedAt: state.now(),
      };
    },
    async query(_binding, order) {
      if (state.queryHook) {
        const r = state.queryHook(order);
        if (r === 'read-failed') throw new VenueError('read-failed', 'temporary 502');
        return r;
      }
      return null;
    },
    async cancel(_binding, order): Promise<OrderReport> {
      return {
        clientOrderId: order.clientOrderId,
        remoteId: 'bn-c',
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        filledQuantity: '0',
        averagePrice: null,
        status: 'canceled',
        terminal: true,
        updatedAt: state.now(),
      };
    },
  };
  return { connector, placed };
}

test('STRC 公开兜底：Binance 451 受限时自动回落 Hyperliquid xyz:STRC 并计算 1h 年化资金费', async () => {
  const client = createApyxStrcClient({
    fetchImpl: async (url, init) => {
      if (url.includes('fapi.binance.com')) {
        return new Response('geo restricted', { status: 451 });
      }
      if (url.includes('api.hyperliquid.xyz/info')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; dex?: string };
        assert.equal(body.type, 'metaAndAssetCtxs');
        assert.equal(body.dex, 'xyz');
        return new Response(JSON.stringify([
          { universe: [{ name: 'xyz:NVDA' }, { name: 'xyz:STRC' }] },
          [{ markPx: '140.5', funding: '0.0001' }, { markPx: '88.25', midPx: '88.24', funding: '-0.00005' }],
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const outcome = await client.fetchComparison(87.1);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.comparison.source, 'hyperliquid_public');
  assert.equal(outcome.comparison.primaryVenue, 'hyperliquid');
  assert.equal(outcome.comparison.markPrice, 88.25);
  assert.equal(outcome.comparison.venues[0]?.fundingIntervalHours, 1);
  assert.equal(outcome.comparison.venues[0]?.fundingAnnualized, -0.438);
});

test('观察模式完整闭环：梯度挂单 -> 脱锚触价 -> 模拟 STRC 对冲 -> 回归退出与历史分页', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-obs-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    const startView = await engine.start({ requestId: 'obs-start-1', mode: 'observe', expectedRevision: 1 }, 'sess-1');
    assert.equal(startView.status, 'running');
    assert.equal(startView.mode, 'observe');

    // 首轮应挂出 3 档买单（-8%, -10%, -12%）
    await engine.tick();
    let view = engine.stateView();
    assert.equal(view.activeOrders.length, 3);
    assert.equal(view.summary.activeBuyNotionalUsdc, 3000);

    // apxUSD 暴跌至 0.90（击穿 -8% 档 0.9108，未击穿 -10% 档 0.891）
    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.90, curveBuy: 0.902 });
    await engine.tick();
    view = engine.stateView();
    assert.equal(view.activePositions.length, 1);
    assert.equal(view.activePositions[0]!.status, 'hedged');
    assert.ok(Number(view.activePositions[0]!.hedgedStrcQty) > 0);

    // 价格回归至 0.975 以上（0.975 * 0.99 = 0.96525 -> curveSell 0.972 触发退出卖单）
    now += 20_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.972, curveBuy: 0.975 });
    await engine.tick();
    // 卖单挂出后下一拍触价成交并平空结清
    now += 5_000;
    snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.975, curveBuy: 0.978 });
    await engine.tick();

    view = engine.stateView();
    assert.equal(view.activePositions.length, 0);
    const hist = engine.historyView({ before: null, limit: 10, mode: 'observe' });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0]!.status, 'closed');
    assert.ok((hist.items[0]!.realizedPnlUsd ?? 0) > 0);
    assert.equal(hist.items[0]!.hedges.length, 2); // 1 hedge + 1 unwind
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('实盘全链路：热钱包互斥、有界授权、CoW 买单盈余成交 -> Binance STRC 对冲 -> 30s 保护窗与晚成交不双挂', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-live-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const rpcState = { usdcBal: 10_000_000_000n, usdcAllow: 10_000_000_000n, apxBal: 0n, apxAllow: 10_000n * 10n ** 18n, receiptStatus: '0x1' as const };
  const fakeCow = makeFakeCow();
  const bnState = { now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const alerts: { cat: string; text: string }[] = [];

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    otherWallets: () => [OTHER_ADDR],
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    onAlert: (cat, text) => alerts.push({ cat, text }),
    log: () => {},
    cancelGraceMs: 30_000,
  });

  try {
    // 1) 拒绝共用 OTHER_ADDR（模拟 MEV / ASTER 钱包互斥）
    await assert.rejects(() => engine.setupWallet({ privateKey: OTHER_PK }), /已被本平台其他模块/);

    // 2) 录入专用热钱包并发出有界授权
    const afterWallet = await engine.setupWallet({ privateKey: TEST_PK, rpcUrl: 'https://eth-rpc.example.com/v2/secretToken' });
    assert.equal(afterWallet.wallet.address, TEST_ADDR);
    assert.equal(afterWallet.wallet.rpcHost, 'eth-rpc.example.com');
    assert.ok(!JSON.stringify(afterWallet).includes('secretToken'));
    assert.ok(!JSON.stringify(afterWallet).includes(TEST_PK.slice(2)));

    await engine.approveToken({ requestId: 'app-1', token: 'USDC', amount: '5000', confirmWallet: TEST_ADDR }, 'sess-1');
    await engine.tick(); // 核对 receipt 0x1 -> confirmed
    assert.equal(engine.stateView().wallet.pendingApproves.length, 0);
    assert.equal(engine.stateView().wallet.recentApproves[0]?.status, 'confirmed');

    // 3) 启动实盘并挂出 3 档 CoW 买单
    await engine.start({
      requestId: 'live-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-1');
    assert.equal(engine.busy().length > 0, true);
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);

    await engine.tick();
    assert.equal(fakeCow.postCalls, 3);
    const openOrders = engine.stateView().activeOrders;
    assert.equal(openOrders.length, 3);

    // 4) 模拟锚价下跌触发撤单重挂：检查 30s 保护窗内绝不立刻重挂
    now += 15_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();
    assert.equal(fakeCow.canceledBatches.length, 1);
    assert.equal(fakeCow.postCalls, 3, '撤销 30 秒保护窗内禁止立刻重挂');
    assert.equal(engine.stateView().activeOrders.every(o => o.status === 'canceling'), true);

    // 5) 在保护窗内第 0 档发生晚成交且带 CoW 正盈余（买入 600 apxUSD > 原挂单量）
    const tier0 = openOrders.find(o => o.tierIndex === 0)!;
    const remote0 = fakeCow.orders.get(tier0.orderUid)!;
    remote0.status = 'fulfilled';
    remote0.executedSellAmount = tier0.sellAmountRaw; // 500 USDC
    remote0.executedBuyAmount = (600n * 10n ** 18n).toString(); // 正盈余成交 600 apxUSD

    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();

    const pos = engine.stateView().activePositions[0]!;
    assert.equal(pos.status, 'hedged');
    assert.equal(pos.apxQtyRaw, (600n * 10n ** 18n).toString(), '必须按实际成交含盈余的 apxUSD 建仓');
    // 600 * 0.99 * 0.80 / 99.90 = 4.7567... -> step 0.1 -> 4.7
    assert.equal(pos.hedgedStrcQty, '4.7');
    assert.equal(fakeBn.placed[0]?.symbol, 'STRCUSDT');
    assert.equal(fakeBn.placed[0]?.side, 'sell');
    assert.equal(fakeBn.placed[0]?.reduceOnly, false);

    // 6) 满 30s 保护窗后另外两档取消单转为 canceled 并自动按剩余预算补挂
    now += 25_000;
    snap = makeSnapshot({ now, cappedCr: 0.985, curveSell: 0.95, curveBuy: 0.952 });
    await engine.tick();
    assert.ok(fakeCow.postCalls >= 5, '保护窗结束后允许重新挂单');
    assert.ok(alerts.some(a => a.cat === 'apyx-progress' && a.text.includes('接针成交并完成对冲')));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('风控熔断（STRC 急跌、CR 单轮骤降、休市缺 STRC）、Binance 未知单 L039/L091 核验与 L205 隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-risk-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '0',
    openOrders: [] as string[],
    placeHook: undefined as ((o: OrderRequest, n: number) => OrderReport | 'uncertain' | 'rejected') | undefined,
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);
  let localL205 = new Map<string, string>();

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    readLocalL205: () => localL205,
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async ms => { now += ms; },
    log: () => {},
  });

  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({
      requestId: 'r-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 'sess-1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 1) STRC 1 分钟急跌 3%（>= 2.5%）-> 立刻撤清买单进冷却
    now += 15_000;
    bnState.bid = '96.90';
    bnState.ask = '97.00';
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 96.95 });
    await engine.tick();
    assert.ok(engine.stateView().cooldownUntil !== null);
    assert.match(engine.stateView().cooldownReason ?? '', /1分钟急跌/);
    assert.equal(fakeCow.canceledBatches.length, 1);

    // 2) 冷却期满恢复，但 L205 出现本地锁定 -> 拒绝挂新单
    now += 200_000;
    bnState.bid = '97.00';
    bnState.ask = '97.10';
    localL205 = new Map([['STRCUSDT', '原生跨所规则占用 STRCUSDT']]);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '10', strcMark: 97.05 });
    await engine.tick();
    assert.match(engine.stateView().blockReason ?? '', /L205/);
    localL205 = new Map();

    // 3) 链上 CR 单轮骤降 2%（>= 1.5%）-> 立刻 halted
    now += 10_000;
    snap = makeSnapshot({ now, cappedCr: 0.968, cappedCrRoundId: '11', strcMark: 97.05 });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
    assert.match(engine.stateView().haltReason ?? '', /Capped CR 单轮骤降/);

    // 4) 未知对冲单在交易所账户发现实际空仓不符时，绝不判未创建，立即转 attention + halted（L039/L091）
    bnState.placeHook = () => 'uncertain';
    bnState.queryHook = () => null;
    bnState.shortQty = '4.5'; // 交易所实际上已成交但查单接口暂返 null
    const posId = '00000000-0000-4000-8000-000000000123';
    engine.store.insertPosition({
      id: posId,
      mode: 'live',
      status: 'hedging',
      apxQtyRaw: (500n * 10n ** 18n).toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: (450_000_000n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '4.5',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: now,
      closedAt: null,
      updatedAt: now,
      attentionReason: null,
    });
    const hRes = await engine.hedger.hedgePosition(posId, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(hRes.ok, false);
    assert.match(hRes.attentionReason ?? '', /不一致/);
    assert.equal(engine.store.getPosition(posId)?.status, 'attention');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 契约、只读令牌 403 边界、编号交易回执幂等与 4xx rejected 持久化（L204）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exec-http-'));
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'apyx-ro', scopes: ['public'] });
  const snap = makeSnapshot({});
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    sleep: async () => {},
    log: () => {},
  });

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-exec-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: () => snap,
      history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    })]),
    tradeRequests: { apyx: apyxTradeRequests(engine) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.drain();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // 只读令牌访问 /api/apyx 允许，访问 /api/apyx/exec/* 必须 403 read_only
  assert.equal((await fetch(`${base}/api/apyx`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  const roExec = await fetch(`${base}/api/apyx/exec/state`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(roExec.status, 403);
  assert.equal((await roExec.json() as { code: string }).code, 'read_only');

  // 登录会话
  const loginRes = await fetch(`${base}/login?token=apyx-exec-login`, { redirect: 'manual' });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

  // 1) 通过 v1 编号写别名启动观察模式并查询统一回执
  const reqId = '11111111-1111-4111-8111-111111111111';
  const startRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: reqId, mode: 'observe', expectedRevision: 1 }),
  });
  assert.equal(startRes.status, 200);
  const statusRes = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=start&requestId=${reqId}`, { headers: { cookie } });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json() as { state: string };
  assert.equal(statusJson.state, 'accepted');

  // 2) 同 requestId 换不同参数 -> 409 request_reused
  const reuseRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: reqId, mode: 'live', expectedRevision: 1 }),
  });
  assert.equal(reuseRes.status, 409);

  // 3) 4xx 业务拒绝（非法折价 < 8%）须持久化为 rejected 回执，防前端 DomainTradeRecovery 永久挂起
  const badId = '22222222-2222-4222-8222-222222222222';
  const badRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/config`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      requestId: badId,
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, tiers: [{ discountPct: 5, amountUsdc: 500, enabled: true }] },
    }),
  });
  assert.equal(badRes.status, 400);
  const badStatus = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=config&requestId=${badId}`, { headers: { cookie } });
  const badJson = await badStatus.json() as { state: string; code?: string };
  assert.equal(badJson.state, 'rejected');
  assert.equal(badJson.code, 'invalid_request');

  // 4) approve 前置 400 校验入库 rejected；只读令牌拒绝 /api/apyx/refresh、/api/apyx/exec/* 与 /api/trade-requests/v1/*
  const badApproveId = '33333333-3333-4333-8333-333333333333';
  const badApprove = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/wallet/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requestId: badApproveId, token: 'USDC', amount: '', confirmWallet: TEST_ADDR }),
  });
  assert.equal(badApprove.status, 400);
  const badApproveSt = await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=approve&requestId=${badApproveId}`, { headers: { cookie } });
  assert.equal((await badApproveSt.json() as { state: string }).state, 'rejected');

  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/exec/nonexistent`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/trade-requests/v1/status?domain=apyx&operation=start&requestId=${reqId}`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
});

test('R3 故障路径 A：冷启动断点恢复（inflight 对冲、hedging 续对冲、unwinding 续平空、远端孤儿单）与 CoW 不可达 fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-boot-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '4.0',
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);

  // 先初始化库与热钱包，再写入模拟崩溃残留记录
  const prep = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  await prep.setupWallet({ privateKey: TEST_PK });

  // 1) 断点持仓 1：处于 hedging 且关联一笔已发往 Binance 的 inflight 对冲单（实际已成交 4.0）
  const pHedge = '00000000-0000-4000-8000-000000000201';
  prep.store.insertPosition({
    id: pHedge, mode: 'live', status: 'hedging',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
    entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
    hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 5_000, closedAt: null, updatedAt: now - 5_000, attentionReason: null,
  });
  prep.store.insertHedge({
    clientOrderId: 'apx-h1-boot000001', positionId: pHedge, mode: 'live', role: 'hedge', attempt: 1,
    symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
    limitPrice: '99.75', qty: '3.9', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight',
    remoteId: 'bn-boot-1', sentAt: now - 4_000, ackAt: null, error: null,
  });

  // 2) 断点持仓 2：处于 unwinding，apxUSD 已全部卖出但平空中断残留净空单 2.0
  const pUnwind = '00000000-0000-4000-8000-000000000202';
  prep.store.insertPosition({
    id: pUnwind, mode: 'live', status: 'unwinding',
    apxQtyRaw: (250n * 10n ** 18n).toString(), apxSoldRaw: (250n * 10n ** 18n).toString(),
    entryUsdcRaw: '225000000', exitUsdcRaw: '245000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.98,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '2.0',
    hedgedStrcQty: '2.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
    hedgeFeeUsd: 0.09, realizedPnlUsd: null, openedAt: now - 20_000, closedAt: null, updatedAt: now - 2_000, attentionReason: null,
  });

  // 3) 远端孤儿 CoW open 买单
  const orphanUid = '0x' + '11'.repeat(32) + TEST_ADDR.slice(2) + (Math.floor(now / 1000) + 180).toString(16).padStart(8, '0');
  fakeCow.orders.set(orphanUid, {
    uid: orphanUid, owner: TEST_ADDR, receiver: TEST_ADDR,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmount: '500000000', buyAmount: (550n * 10n ** 18n).toString(),
    executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0', executedFeeAmount: '0',
    validTo: Math.floor(now / 1000) + 180, kind: 'sell', status: 'open', creationDate: new Date(now).toISOString(),
  });
  await prep.drain();

  // 重启加载
  bnState.queryHook = order => order.clientOrderId === 'apx-h1-boot000001' ? {
    clientOrderId: order.clientOrderId, remoteId: 'bn-boot-1', symbol: 'STRCUSDT', side: 'sell',
    quantity: '3.9', filledQuantity: '3.9', averagePrice: '100.00', status: 'filled', terminal: true, updatedAt: now,
  } : null;

  let listOrdersFails = true;
  const cowWrapper: CowClient = {
    ...fakeCow.client,
    async listAccountOrders(owner, opts, signal) {
      if (listOrdersFails) throw new Error('cow down');
      return fakeCow.client.listAccountOrders(owner, opts, signal);
    },
  };

  const restarted = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapper,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    // 有热钱包但 CoW API 不可达时必须 fail-closed 拒绝 bootRecovered 与实盘启动
    await restarted.recoverOnBoot(new AbortController().signal);
    assert.equal(restarted.stateView().bootRecovered, false);
    await assert.rejects(() => restarted.start({
      requestId: 'boot-fail-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /冷启动核对尚未完成/);

    // CoW 恢复后重新 boot：核清 inflight 对冲并推进 pHedge -> hedged，续平 pUnwind -> closed，撤销孤儿单
    listOrdersFails = false;
    await restarted.recoverOnBoot(new AbortController().signal);
    assert.equal(restarted.stateView().bootRecovered, true);
    assert.equal(restarted.store.getPosition(pHedge)?.status, 'hedged');
    assert.equal(restarted.store.getPosition(pHedge)?.hedgedStrcQty, '3.9');
    assert.equal(restarted.store.getPosition(pUnwind)?.status, 'closed');
    assert.equal(restarted.store.getPosition(pUnwind)?.unwoundStrcQty, '2');
    assert.ok(fakeCow.canceledBatches.some(b => b.includes(orphanUid)));
  } finally {
    await restarted.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 B：Binance 非终态回执不双发、-1021 二次 beforeSend 幂等、裸仓低于 minQty 转 attention、5 轮减险残仓不误关', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-hedge-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now });
  let queryCalls = 0;
  const bnState = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '0',
    placeHook: undefined as ((o: OrderRequest, n: number) => OrderReport | 'uncertain' | 'rejected') | undefined,
    queryHook: undefined as ((o: OrderRequest) => OrderReport | null | 'read-failed') | undefined,
  };
  const fakeBn = makeFakeBinance(bnState);
  // 包装 place：模拟 -1021 时钟同步触发两次 beforeSend
  const origPlace = fakeBn.connector.place;
  fakeBn.connector.place = async (binding, order, options) => {
    options.beforeSend(); // 第一次（如 -1021 前）
    now += 100;
    return origPlace(binding, order, options); // 内部会再调一次 beforeSend
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    now: () => now,
    sleep: async ms => { now += ms; },
    log: () => {},
  });
  try {
    // 1) 非终态 NEW 回执 -> 不得归为 canceled 立刻重发，须经 query 核至终态仅发 1 单且账本准确
    const p1 = '00000000-0000-4000-8000-000000000301';
    engine.store.insertPosition({
      id: p1, mode: 'live', status: 'hedging',
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    bnState.placeHook = order => ({
      clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
      quantity: order.quantity, filledQuantity: '0', averagePrice: null, status: 'new', terminal: false, updatedAt: now,
    });
    bnState.queryHook = order => {
      queryCalls++;
      if (queryCalls === 1) {
        return {
          clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
          quantity: order.quantity, filledQuantity: '1.5', averagePrice: '100.00', status: 'partially-filled', terminal: false, updatedAt: now,
        };
      }
      return {
        clientOrderId: order.clientOrderId, remoteId: 'bn-working-9', symbol: 'STRCUSDT', side: 'sell',
        quantity: order.quantity, filledQuantity: order.quantity, averagePrice: '100.00', status: 'filled', terminal: true, updatedAt: now,
      };
    };
    const r1 = await engine.hedger.hedgePosition(p1, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(r1.ok, true);
    assert.equal(fakeBn.placed.length, 1, '非终态回执严禁重复发新单造成双倍空仓');
    assert.equal(engine.store.getPosition(p1)?.hedgedStrcQty, '3.9');

    // 2) 折算量低于 minQty（0.1）且仓位完全未对冲（hedgedStrcQty=0）-> 严禁判 ok:true，须转 attention
    const pTiny = '00000000-0000-4000-8000-000000000302';
    engine.store.insertPosition({
      id: pTiny, mode: 'live', status: 'hedging',
      apxQtyRaw: (5n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '4500000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    const rTiny = await engine.hedger.hedgePosition(pTiny, DEFAULT_APYX_EXEC_CONFIG, new AbortController().signal);
    assert.equal(rTiny.ok, false);
    assert.equal(engine.store.getPosition(pTiny)?.status, 'attention');

    // 3) unwindShort 5 轮通道：剩余 0.1 STRC（>= minQty 但 < $15）仍须转 attention，且 forceCloseShortOnly 不落 rejected
    const pUnwind = '00000000-0000-4000-8000-000000000303';
    engine.store.insertPosition({
      id: pUnwind, mode: 'live', status: 'hedged',
      apxQtyRaw: (50n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '45000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0.2',
      hedgedStrcQty: '0.2', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now, closedAt: null, updatedAt: now, attentionReason: null,
    });
    let unwindCalls = 0;
    bnState.placeHook = order => {
      unwindCalls++;
      // 首轮只成 0.1，余下 4 轮均被拒（剩余 0.1 >= minQty 且约 $10 < $15）
      if (unwindCalls === 1) {
        return {
          clientOrderId: order.clientOrderId, remoteId: 'bn-u1', symbol: 'STRCUSDT', side: 'buy',
          quantity: order.quantity, filledQuantity: '0.1', averagePrice: '100.10', status: 'canceled', terminal: true, updatedAt: now,
        };
      }
      return 'rejected';
    };
    const unwindView = await engine.unwindPosition({
      requestId: 'force-short-partial-1', positionId: pUnwind, forceCloseShortOnly: true,
    }, 's1');
    assert.equal(unwindCalls, 5, '减险平空必须具备独立 5 轮通道');
    assert.equal(unwindView.activePositions.find(p => p.id === pUnwind)?.status, 'attention');
    // L204：已发往交易所的平空指令不得落盘 rejected
    assert.equal(engine.command('force-short-partial-1', 's1')?.state, 'accepted');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 C：CoW 撤单失败重撤、60s 链上到期宽限、晚成交建 attention 阻断重启、缺成交量解析拦截', async () => {
  // 1) CoW API 返回缺 executedBuyAmount 时 parseRemoteOrder 必须拒绝静默回退 '0'
  const badCow = createCowClient({
    fetchImpl: async () => new Response(JSON.stringify({
      uid: '0x' + '11'.repeat(32) + TEST_ADDR.slice(2) + '6b49d200',
      owner: TEST_ADDR, receiver: TEST_ADDR,
      sellToken: APYX_CONTRACTS.usdc, buyToken: APYX_CONTRACTS.apxUsd,
      sellAmount: '500000000', buyAmount: (550n * 10n ** 18n).toString(),
      validTo: 1_800_000_180, kind: 'sell', status: 'fulfilled',
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(() => badCow.getOrder('0x' + '11'.repeat(32) + TEST_ADDR.slice(2) + '6b49d200'), /结构异常/);

  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-cow-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  let failCancelOnce = true;
  const origCancel = fakeCow.client.cancelOrders;
  fakeCow.client.cancelOrders = async (payload, signal) => {
    if (failCancelOnce) {
      failCancelOnce = false;
      throw new Error('cow cancel 503');
    }
    return origCancel(payload, signal);
  };
  const filledMap = new Map<string, bigint>();
  const bnState = { now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow.client,
    createRpcClient: () => makeFakeRpc({ filledAmounts: filledMap }),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    await engine.start({
      requestId: 'c-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 触发 pause -> 首次 cancelOrders 503 失败 -> 订单停在 canceling 且 cancelRequestedAt=null
    const sid = engine.stateView().sessionId!;
    await engine.pause({ requestId: 'c-pause-1', expectedSessionId: sid }, 's1');
    assert.equal(engine.stateView().activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt === null), true);

    // 下一拍发现远端仍 open -> 自动重发撤单成功并补记 cancelRequestedAt
    now += 5_000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.ok(fakeCow.canceledBatches.length >= 1, '撤单失败后下一拍必须重发 CoW 撤单');
    assert.equal(engine.stateView().activeOrders.every(o => o.cancelRequestedAt !== null), true);

    // 模拟 0 号订单到期但 API 报 expired/0，链上 GPv2Settlement.filledAmount > 0（晚成交！）
    const ord0 = engine.stateView().activeOrders[0]!;
    const remote0 = fakeCow.orders.get(ord0.orderUid)!;
    remote0.status = 'expired';
    remote0.executedSellAmount = '0';
    remote0.executedBuyAmount = '0';
    filledMap.set(ord0.orderUid, BigInt(ord0.sellAmountRaw));

    // 刚过 validTo + 10s：尚在 60s 链上宽限期内，不得判 expired
    now = (ord0.validTo + 10) * 1000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.notEqual(engine.store.getCowOrder(ord0.orderUid)?.status, 'expired');

    // 满 validTo + 65s：触发链上 filledAmount 核查 -> 检出晚成交 -> 建 attention 持仓 + halted + 阻断重启实盘
    now = (ord0.validTo + 65) * 1000;
    snap = makeSnapshot({ now });
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
    const attPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(attPos, '链上晚成交必须生成 attention 持仓阻断误重启');
    await assert.rejects(() => engine.start({
      requestId: 'c-restart-blocked', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /待人工核对/);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 D/E/F/G：停机禁盲卖、L205 空仓归零检测、stateView 盘口时效、急停并发、service drain 先撤单后关库、建库失败 fail-closed 与回执防短重组', async () => {
  // 1) checkApproveReceipt 校验非主网 chainId 与 finalized nonce 防短重组误判 replaced
  await assert.rejects(
    () => checkApproveReceipt(makeFakeRpc({ chainId: 8453n }), TEST_ADDR, '0x' + 'cc'.repeat(32), 3),
    /并非以太坊主网/,
  );
  const reorgRpc: RpcClient = {
    async request(method, params) { return makeFakeRpc({ nonce: 4 }).request(method, params); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
        if (c.method === 'eth_getTransactionReceipt') return { ok: true as const, result: null };
        if (c.method === 'eth_getTransactionCount' && c.params[1] === 'latest') return { ok: true as const, result: '0x4' };
        if (c.method === 'eth_getTransactionCount' && c.params[1] === 'finalized') return { ok: true as const, result: '0x3' };
        return { ok: true as const, result: null };
      });
    },
  };
  const rPending = await checkApproveReceipt(reorgRpc, TEST_ADDR, '0x' + 'cc'.repeat(32), 3);
  assert.equal(rPending.state, 'pending', 'latest nonce 超前但 finalized 未确认时不得误判 replaced');

  // 2) openApyx 建库失败时 busy()/busySymbols() 必须 fail-closed 阻断 STRCUSDT 与 oil 开关
  const badDir = mkdtempSync(join(tmpdir(), 'apyx-r3-baddb-'));
  writeFileSync(join(badDir, 'apyx-exec.sqlite'), 'not a valid sqlite file');
  const degraded = openApyx(badDir, { enableExec: true }, { log: () => {} });
  assert.ok(degraded.busy().length > 0, 'apyx-exec.sqlite 损坏时 busy() 必须 fail-closed');
  assert.equal(degraded.busySymbols().has('STRCUSDT'), true, 'apyx-exec.sqlite 损坏时 busySymbols() 必须包含 STRCUSDT');
  await degraded.drain();
  rmSync(badDir, { recursive: true, force: true });

  // 3) 停机禁盲卖、L205 外部平空归零检出、stateView 盘口过期隐藏、resetWallet 持仓保护、并发 request_reused、tick 并发急停、service loop -> shutdown -> drain 先撤单后关库
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-drain-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);

  const mockFeedRpc = {
    async fetchOnchainSnapshot() {
      return {
        endpointLabel: 'mock-eth',
        blockNumber: 25_000_000,
        blockTimestamp: now,
        apxTotalSupply: 70_000_000,
        apyTotalSupply: 40_000_000,
        apyTotalAssetsInApx: 58_000_000,
        apyVaultRate: 1.45,
        stakedSharePct: 82,
        cappedCr: 0.99,
        cappedCrRoundId: '100',
        cappedCrUpdatedAt: now - 30_000,
        strcOracleUsd: 100,
        strcOracleUpdatedAt: now - 30_000,
        flashLoanCaps: { apyUsd: 1_000_000, apxUsd: 1_000_000, usdc: 1_000_000 },
        curves: { apxUsdc: snap.curves.apxUsdc, apyApx: snap.curves.apyApx },
        morphoCoreMarkets: new Map(),
      };
    },
    async fetchOracleRoundsBatch() { return []; },
  };
  const mockMorpho = { async fetchMarkets() { return { ok: true, markets: [], error: null }; } };
  const mockStrc = { async fetchComparison() { return { ok: true, comparison: snap.strc, error: null }; } };

  const svc = openApyx(dir, {
    enableExec: true,
    enableBackfill: false,
    rpc: mockFeedRpc as never,
    morpho: mockMorpho as never,
    strc: mockStrc as never,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    now: () => now,
    execOverrides: {
      cowClient: fakeCow.client,
      createRpcClient: () => makeFakeRpc({}),
      sleep: async () => {},
    },
  }, { log: () => {} });
  const engine = svc.exec!;
  try {
    await engine.setupWallet({ privateKey: TEST_PK });

    // 插入一笔已超时持仓，在 stopped 状态下 tick() 绝不能盲目挂退出卖单
    const pOld = '00000000-0000-4000-8000-000000000401';
    engine.store.insertPosition({
      id: pOld, mode: 'live', status: 'hedged',
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 100 * 3_600_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    await engine.tick();
    assert.equal(fakeCow.postCalls, 0, 'stopped 状态且 feed 未就绪绝不自动发退出卖单');

    // 有活跃实盘持仓时禁止移除热钱包
    await assert.rejects(() => engine.resetWallet({ confirm: TEST_ADDR }), /未平仓实盘持仓/);

    // L205 检出 Binance 外部平空归零（本地 4 vs 远端 [] -> 0）
    await assert.rejects(() => engine.start({
      requestId: 'l205-zero-check', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /空仓（0）与本模块账本（4）不一致/);

    // 刷新一次监控快照使 RPC 就绪，同步远端空仓后启动实盘挂单
    await svc.views.refresh();
    bnState.shortQty = '4.0';
    // 并发同 requestId 不同参数 / 跨 subject 必须立即 409 request_reused
    const startP1 = engine.start({
      requestId: 'drain-live-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await assert.rejects(() => engine.start({
      requestId: 'drain-live-start', mode: 'observe', expectedRevision: 1,
    }, 's1'), /requestId/);
    await assert.rejects(() => engine.start({
      requestId: 'drain-live-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's2'), /requestId/);
    await startP1;
    assert.equal(engine.command('drain-live-start', 's2'), null, 'command() 必须按 subject 隔离');

    // 移走 pOld 释放满预算并验证 tick() 中途触发 emergencyCancel 不再发出后续档位买单
    engine.store.updatePosition({ ...engine.store.getPosition(pOld)!, status: 'closed', closedAt: now });
    bnState.shortQty = '0';
    let releaseFirstPost!: () => void;
    let pausedFirst = false;
    const origPost = fakeCow.client.postOrder;
    fakeCow.client.postOrder = async (payload, expectedUid, sig) => {
      if (!pausedFirst) {
        pausedFirst = true;
        await new Promise<void>(resolve => { releaseFirstPost = resolve; });
      }
      return origPost(payload, expectedUid, sig);
    };
    const tickP = engine.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    const emgP = engine.emergencyCancel({ requestId: 'emg-race-1' }, 's1');
    releaseFirstPost();
    await Promise.all([tickP, emgP]);
    assert.equal(fakeCow.postCalls, 1, 'emergencyCancel 触发后 tick() 严禁继续发出后续档位买单');
    assert.equal(engine.stateView().status, 'halted');
    assert.ok(fakeCow.canceledBatches.length >= 1, 'emergencyCancel 须等在途首单落定并撤销');
    fakeCow.client.postOrder = origPost;

    // 越过 30s 撤单保护窗后恢复实盘挂满 3 档买单，随后验证 stateView 盘口过期隐藏 + service loop -> shutdown -> drain 关库前撤单
    now += 35_000;
    await svc.views.refresh();
    await engine.start({
      requestId: 'drain-live-start-2', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.filter(o => o.status === 'open').length, 3);

    // 超过 maxStrcStaleSec 后 stateView() 隐藏过期 Binance 盘口
    now += 30_000;
    assert.equal(engine.stateView().binance.book, null);
    assert.equal(engine.stateView().anchor.strcRefPrice, null);

    // 模拟真实服务停机顺序：loop 退出 -> onStopped 调用 svc.drain() -> 必须仍能读库并撤清全部活动 CoW 买单
    let stopped = false;
    const loopPromise = svc.loop({ stopped: () => stopped, pause: async () => {} });
    stopped = true;
    svc.shutdown();
    await loopPromise;
    const beforeCancels = fakeCow.canceledBatches.length;
    await svc.drain();
    assert.ok(fakeCow.canceledBatches.length > beforeCancels, 'loop 退出后 drain() 必须在关库前撤清活动 CoW 买单');
  } finally {
    await svc.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 故障路径 H：CoW 连续 3 次挂单失败触发熔断不死锁、CoW 不可达仍抢救已落盘裸仓、unwinding 99.8%+平空归零跨重启结清', async () => {
  // 1) CoW 连续 3 次 postOrder 异常触发 triggerHalt：必须有界返回不自等待死锁，且随后 emergencyCancel/drain 均正常完成
  const dir1 = mkdtempSync(join(tmpdir(), 'apyx-r3-deadlock-'));
  let now = 1_800_000_000_000;
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const fakeCow1 = makeFakeCow();
  fakeCow1.forceFailCount = 3;
  const bn1 = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const eng1 = new ApyxExecEngine({
    dataDir: dir1,
    getMonitorSnapshot: () => snap,
    binance: bn1.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow1.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => alerts.push(text),
    log: () => {},
  });
  try {
    await eng1.setupWallet({ privateKey: TEST_PK });
    await eng1.start({
      requestId: 'dl-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    // 若存在 submitWork -> triggerHalt 自等待死锁，此处会永久挂起
    await eng1.tick();
    assert.equal(eng1.stateView().status, 'halted');
    assert.match(eng1.stateView().haltReason ?? '', /CoW 挂单连续异常 3 次/);
    assert.ok(alerts.some(t => t.includes('熔断停机') && t.includes('CoW 挂单连续异常')));
    assert.ok(fakeCow1.canceledBatches.length >= 1, '连续失败停机后须尝试撤销已落盘的 unknown 买单');
    await eng1.emergencyCancel({ requestId: 'dl-emg-after' }, 's1');
  } finally {
    await eng1.drain();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2) CoW listAccountOrders 故障期间仍须立即抢救 SQLite 中已落盘的 hedging 裸仓 + 核清 inflight 平空单归零后结清 99.8% unwinding 仓
  const dir2 = mkdtempSync(join(tmpdir(), 'apyx-r3-boot2-'));
  const bnState2 = {
    now: () => now,
    bid: '100.00',
    ask: '100.10',
    shortQty: '2.0',
    queryHook: (order: OrderRequest): OrderReport | null => order.clientOrderId === 'apx-u1-done000001' ? {
      clientOrderId: order.clientOrderId, remoteId: 'bn-u-done', symbol: 'STRCUSDT', side: 'buy',
      quantity: '2.0', filledQuantity: '2.0', averagePrice: '100.10', status: 'filled', terminal: true, updatedAt: now,
    } : null,
  };
  const bn2 = makeFakeBinance(bnState2);
  const prep = new ApyxExecEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => snap,
    binance: bn2.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: makeFakeCow().client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  await prep.setupWallet({ privateKey: TEST_PK });

  const pNaked = '00000000-0000-4000-8000-000000000501';
  prep.store.insertPosition({
    id: pNaked, mode: 'live', status: 'hedging',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
    entryUsdcRaw: '450000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null,
    hedgeFeeUsd: 0, realizedPnlUsd: null, openedAt: now - 5_000, closedAt: null, updatedAt: now - 5_000, attentionReason: null,
  });

  // 卖出 99.8%（499/500 apxUSD）且平空单在崩溃前处于 inflight，重启核清后 netShort 归 0
  const pAlmostSold = '00000000-0000-4000-8000-000000000502';
  prep.store.insertPosition({
    id: pAlmostSold, mode: 'live', status: 'unwinding',
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: (499n * 10n ** 18n).toString(),
    entryUsdcRaw: '450000000', exitUsdcRaw: '489000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.98,
    anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '2.0',
    hedgedStrcQty: '2.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
    hedgeFeeUsd: 0.09, realizedPnlUsd: null, openedAt: now - 15_000, closedAt: null, updatedAt: now - 2_000, attentionReason: null,
  });
  prep.store.insertHedge({
    clientOrderId: 'apx-u1-done000001', positionId: pAlmostSold, mode: 'live', role: 'unwind', attempt: 1,
    symbol: 'STRCUSDT', side: 'buy', positionSide: 'short', reduceOnly: true, orderType: 'LIMIT_IOC',
    limitPrice: '100.25', qty: '2.0', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight',
    remoteId: 'bn-u-done', sentAt: now - 1_500, ackAt: null, error: null,
  });
  await prep.drain();

  const failingCow: CowClient = {
    ...makeFakeCow().client,
    async listAccountOrders() { throw new Error('cow 503 unavailable'); },
  };
  const eng2 = new ApyxExecEngine({
    dataDir: dir2,
    getMonitorSnapshot: () => snap,
    binance: bn2.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: failingCow,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng2.recoverOnBoot(new AbortController().signal);
    // CoW 不可达仍保持 bootRecovered=false 阻断重启实盘，但已抢救本地裸仓与已平清 unwinding 仓
    assert.equal(eng2.stateView().bootRecovered, false);
    assert.equal(eng2.store.getPosition(pNaked)?.status, 'hedged', 'CoW 不可达时已落盘裸仓必须立刻在 Binance 续对冲');
    assert.equal(eng2.store.getPosition(pNaked)?.hedgedStrcQty, '3.9');
    assert.equal(eng2.store.getPosition(pAlmostSold)?.status, 'closed', '99.8% 卖出且平空核清归零的 unwinding 仓须自动结清');
    assert.equal(eng2.store.getPosition(pAlmostSold)?.unwoundStrcQty, '2');
  } finally {
    await eng2.drain();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3) 单笔 postOrder 挂起超 DRAIN_WAIT_MS 时，drain() 必须以独立未中止 signal 撤清兄弟 open 买单与挂起 prepared 买单
  const dir3 = mkdtempSync(join(tmpdir(), 'apyx-r3-hung-drain-'));
  const fakeCow3 = makeFakeCow();
  let releaseHungPost!: () => void;
  let postIdx = 0;
  let cancelSignalAbortedOnCall: boolean | null = null;
  let canceledUidsOnDrain: string[] = [];
  const origPost3 = fakeCow3.client.postOrder;
  const origCancel3 = fakeCow3.client.cancelOrders;
  fakeCow3.client.postOrder = async (payload, expectedUid, sig) => {
    postIdx++;
    if (postIdx === 2) {
      await new Promise<void>(resolve => { releaseHungPost = resolve; });
    }
    return origPost3(payload, expectedUid, sig);
  };
  fakeCow3.client.cancelOrders = async (payload, sig) => {
    cancelSignalAbortedOnCall = sig?.aborted ?? false;
    canceledUidsOnDrain = [...payload.orderUids];
    return origCancel3(payload, sig);
  };
  const bn3 = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const eng3 = new ApyxExecEngine({
    dataDir: dir3,
    getMonitorSnapshot: () => snap,
    binance: bn3.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: fakeCow3.client,
    createRpcClient: () => makeFakeRpc({}),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await eng3.setupWallet({ privateKey: TEST_PK });
    await eng3.start({
      requestId: 'hung-drain-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    const tickP = eng3.tick();
    await new Promise(resolve => setTimeout(resolve, 25));
    // 第 1 档已 open，第 2 档挂起在 postOrder -> 调用 drain()
    await eng3.drain();
    releaseHungPost();
    await tickP;
    assert.equal(cancelSignalAbortedOnCall, false, 'drain() 发撤单时 signal 必须尚未中止');
    assert.equal(canceledUidsOnDrain.length, 2, '挂起单与兄弟 open 买单均须在 drain() 中被撤销');
  } finally {
    releaseHungPost?.();
    await eng3.drain();
    rmSync(dir3, { recursive: true, force: true });
  }
});

// ---- Vault 冷热分权端到端真实 EVM VM（@ethereumjs/vm）+ SQLite 迁移 + HTTP 路由集成测试 ----

const requireExecVm = createRequire(import.meta.url);
const fromExecVm = createRequire(requireExecVm.resolve('@ethereumjs/vm'));
/* eslint-disable @typescript-eslint/no-explicit-any */
const { createVM: createExecVM } = requireExecVm('@ethereumjs/vm') as any;
const execVmUtil = fromExecVm('@ethereumjs/util') as any;
const { createBlock: createExecBlock } = fromExecVm('@ethereumjs/block') as any;
const { Common: ExecCommon, Mainnet: ExecMainnet, Hardfork: ExecHardfork } = fromExecVm('@ethereumjs/common') as any;
const execCompiled = compile([VAULT_SOURCE, VAULT_MOCKS_SOURCE]);

async function createVmVaultWorld(options: {
  ownerAddr: string;
  operatorAddr: string;
  guardConfig?: VaultGuardConfig;
  nowSec: number;
  cr1e8?: bigint;
  vaultUsdcRaw?: bigint;
  usdcAllowRaw?: bigint;
  apxAllowRaw?: bigint;
  operatorEthWei?: bigint;
  deferReceipts?: boolean;
}) {
  const common = new ExecCommon({ chain: ExecMainnet, hardfork: ExecHardfork.Cancun });
  const vm = await createExecVM({ common });
  const deployer = '0x' + '99'.repeat(20);
  const usdcIface = new Interface(execCompiled.get('MockApyxERC20')!.abi as unknown as any[]);
  const oracleIface = new Interface(execCompiled.get('MockChainlinkCrOracle')!.abi as unknown as any[]);
  const relayerIface = new Interface(execCompiled.get('MockVaultRelayer')!.abi as unknown as any[]);
  const settlementIface = new Interface(execCompiled.get('MockGPv2Settlement')!.abi as unknown as any[]);
  const vaultIface = new Interface(execCompiled.get('ApyxCowVault')!.abi as unknown as any[]);
  const abiCoder = AbiCoder.defaultAbiCoder();

  let blockNumber = 26_600_000n;
  let blockTimestamp = BigInt(options.nowSec);
  let deferReceipts = options.deferReceipts ?? false;

  const nonces = new Map<string, number>();
  const finalizedNonces = new Map<string, number>();
  const receipts = new Map<string, Record<string, unknown>>();
  const blocks = new Map<string, Record<string, unknown>>();
  const pendingTxs: { rawHex: string }[] = [];
  const broadcastVaultCalls: { fn: string; txHash: string; to: string; value: bigint }[] = [];

  const toQty = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
  const mkBlock = () => createExecBlock({ header: { number: blockNumber, timestamp: blockTimestamp } }, { common });

  const putCodeAt = async (addr: string, name: string) => {
    await vm.stateManager.putCode(
      execVmUtil.createAddressFromString(addr),
      execVmUtil.hexToBytes(execCompiled.get(name)!.runtime),
    );
  };
  await putCodeAt(APYX_CONTRACTS.usdc, 'MockApyxERC20');
  await putCodeAt(APYX_CONTRACTS.apxUsd, 'MockApyxERC20');
  await putCodeAt(APYX_CONTRACTS.crOracle, 'MockChainlinkCrOracle');
  await putCodeAt(COW_CONTRACTS.vaultRelayer, 'MockVaultRelayer');
  await putCodeAt(COW_CONTRACTS.settlement, 'MockGPv2Settlement');

  const setEthBalance = async (addr: string, wei: bigint) => {
    const a = execVmUtil.createAddressFromString(addr);
    const acc = (await vm.stateManager.getAccount(a)) ?? new (fromExecVm('@ethereumjs/util').Account)();
    await vm.stateManager.putAccount(a, acc);
    await vm.stateManager.modifyAccountFields(a, { balance: wei });
  };
  const getEthBalance = async (addr: string): Promise<bigint> => {
    const acc = await vm.stateManager.getAccount(execVmUtil.createAddressFromString(addr));
    return acc ? acc.balance : 0n;
  };
  const callVm = async (from: string, to: string | null, data: string, isStatic = false) => {
    const r = await vm.evm.runCall({
      caller: execVmUtil.createAddressFromString(from),
      ...(to ? { to: execVmUtil.createAddressFromString(to) } : {}),
      data: execVmUtil.hexToBytes(data),
      value: 0n,
      isStatic,
      gasLimit: 10_000_000n,
      block: mkBlock(),
    });
    return {
      ok: r.execResult.exceptionError === undefined,
      data: execVmUtil.bytesToHex(r.execResult.returnValue).toLowerCase() as string,
      created: r.createdAddress ? String(r.createdAddress).toLowerCase() : null,
      gasUsed: r.execResult.executionGasUsed ?? 65_000n,
    };
  };

  await setEthBalance(deployer, 100n * 10n ** 18n);
  await setEthBalance(options.ownerAddr, 100n * 10n ** 18n);
  await setEthBalance(options.operatorAddr, options.operatorEthWei ?? 10n ** 18n);

  await callVm(deployer, APYX_CONTRACTS.usdc, usdcIface.encodeFunctionData('configure', [6, false, false]));
  await callVm(deployer, APYX_CONTRACTS.apxUsd, usdcIface.encodeFunctionData('configure', [18, false, false]));
  await callVm(deployer, COW_CONTRACTS.vaultRelayer, relayerIface.encodeFunctionData('init', [COW_CONTRACTS.settlement]));
  await callVm(deployer, COW_CONTRACTS.settlement, settlementIface.encodeFunctionData('init', [COW_CONTRACTS.vaultRelayer]));
  await callVm(
    deployer,
    APYX_CONTRACTS.crOracle,
    oracleIface.encodeFunctionData('setRoundData', [
      (1n << 64n) | 100n,
      options.cr1e8 ?? 99_000_000n,
      blockTimestamp - 20n,
      blockTimestamp - 10n,
      (1n << 64n) | 100n,
    ]),
  );

  const deploy = await callVm(
    options.ownerAddr,
    null,
    encodeVaultDeploymentData(options.ownerAddr, options.operatorAddr, options.guardConfig ?? DEFAULT_VAULT_GUARD_CONFIG),
  );
  assert.ok(deploy.ok && deploy.created, 'deploy real ApyxCowVault in VM');
  const vaultAddress = deploy.created!;

  if ((options.vaultUsdcRaw ?? 20_000_000_000n) > 0n) {
    await callVm(deployer, APYX_CONTRACTS.usdc, usdcIface.encodeFunctionData('mint', [vaultAddress, options.vaultUsdcRaw ?? 20_000_000_000n]));
  }
  const usdcAllow = options.usdcAllowRaw ?? 20_000_000_000n;
  const apxAllow = options.apxAllowRaw ?? 20_000n * 10n ** 18n;
  if (usdcAllow > 0n) {
    const appRes = await callVm(options.ownerAddr, vaultAddress, encodeApproveRelayerCall('USDC', usdcAllow));
    assert.ok(appRes.ok, 'owner approveRelayer USDC');
  }
  if (apxAllow > 0n) {
    const appRes = await callVm(options.ownerAddr, vaultAddress, encodeApproveRelayerCall('apxUSD', apxAllow));
    assert.ok(appRes.ok, 'owner approveRelayer apxUSD');
  }

  const executeSignedRawTx = async (rawHex: string) => {
    const tx = Transaction.from(rawHex);
    const from = tx.from!.toLowerCase();
    const txHash = tx.hash!.toLowerCase();
    const to = tx.to?.toLowerCase() ?? '';
    const res = await callVm(from, to || null, tx.data);
    blockNumber += 1n;
    const bHex = toQty(blockNumber);
    const bHash = `0x${blockNumber.toString(16).padStart(64, '0')}`;
    blocks.set(bHex, {
      number: bHex,
      hash: bHash,
      timestamp: toQty(blockTimestamp),
      baseFeePerGas: '0x3b9aca00',
    });
    receipts.set(txHash, {
      transactionHash: txHash,
      from,
      blockNumber: bHex,
      blockHash: bHash,
      status: res.ok ? '0x1' : '0x0',
      gasUsed: toQty(res.gasUsed),
      effectiveGasPrice: '0x59682f00',
    });
    const nextNonce = tx.nonce + 1;
    nonces.set(from, nextNonce);
    finalizedNonces.set(from, nextNonce);
    try {
      const fn = vaultIface.parseTransaction({ data: tx.data })?.name ?? tx.data.slice(0, 10);
      broadcastVaultCalls.push({ fn, txHash, to, value: tx.value });
    } catch {
      broadcastVaultCalls.push({ fn: tx.data.slice(0, 10), txHash, to, value: tx.value });
    }
    return { txHash, ok: res.ok };
  };

  const rpc: RpcClient = {
    async request(method: string, params: readonly unknown[]) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
      if (method === 'eth_getBlockByNumber') {
        const tag = String(params[0]);
        if (tag === 'latest') {
          return {
            number: toQty(blockNumber),
            hash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
            timestamp: toQty(blockTimestamp),
            baseFeePerGas: '0x3b9aca00',
          };
        }
        return blocks.get(tag.toLowerCase()) ?? null;
      }
      if (method === 'eth_getBalance') {
        return toQty(await getEthBalance(String(params[0])));
      }
      if (method === 'eth_getTransactionCount') {
        const addr = String(params[0]).toLowerCase();
        const tag = String(params[1] ?? 'latest');
        return toQty(tag === 'finalized' ? (finalizedNonces.get(addr) ?? 0) : (nonces.get(addr) ?? 0));
      }
      if (method === 'eth_getCode') {
        const code = await vm.stateManager.getCode(execVmUtil.createAddressFromString(String(params[0])));
        return execVmUtil.bytesToHex(code).toLowerCase();
      }
      if (method === 'eth_call') {
        const callObj = params[0] as { from?: string; to: string; data: string };
        const res = await callVm(callObj.from ?? deployer, callObj.to, callObj.data, true);
        if (!res.ok) throw new Error(`eth_call reverted: ${res.data}`);
        return res.data;
      }
      if (method === 'eth_estimateGas') {
        const callObj = params[0] as { from?: string; to?: string; data: string };
        const from = (callObj.from ?? deployer).toLowerCase();
        const bal = await getEthBalance(from);
        if (bal <= 0n) throw new Error('insufficient funds for gas');
        await vm.stateManager.checkpoint();
        let res: { ok: boolean; data: string; gasUsed: bigint };
        try {
          res = await callVm(from, callObj.to ?? null, callObj.data, false);
        } finally {
          await vm.stateManager.revert();
        }
        if (!res.ok) throw new Error(`eth_estimateGas reverted: ${res.data}`);
        return toQty(res.gasUsed + 40_000n);
      }
      if (method === 'eth_getTransactionReceipt') {
        return receipts.get(String(params[0]).toLowerCase()) ?? null;
      }
      if (method === 'eth_getTransactionByHash') {
        const hashLower = String(params[0]).toLowerCase();
        if (receipts.has(hashLower)) return { hash: hashLower };
        if (pendingTxs.some(p => Transaction.from(p.rawHex).hash!.toLowerCase() === hashLower)) {
          return { hash: hashLower };
        }
        return null;
      }
      if (method === 'eth_sendRawTransaction') {
        const rawHex = String(params[0]);
        const tx = Transaction.from(rawHex);
        const from = tx.from!.toLowerCase();
        const bal = await getEthBalance(from);
        if (bal < tx.gasLimit * (tx.maxFeePerGas ?? 0n)) {
          throw new Error('insufficient funds for gas * price + value');
        }
        const txHash = tx.hash!.toLowerCase();
        if (deferReceipts) {
          nonces.set(from, Math.max(nonces.get(from) ?? 0, tx.nonce + 1));
          pendingTxs.push({ rawHex });
          try {
            const fn = vaultIface.parseTransaction({ data: tx.data })?.name ?? tx.data.slice(0, 10);
            broadcastVaultCalls.push({ fn, txHash, to: tx.to?.toLowerCase() ?? '', value: tx.value });
          } catch { /* ignore */ }
          return txHash;
        }
        await executeSignedRawTx(rawHex);
        return txHash;
      }
      throw new Error(`unexpected rpc method: ${method}`);
    },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await this.request(c.method, c.params) });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          out.push({ ok: false, error: new RpcError(-32000, msg, undefined) });
        }
      }
      return out;
    },
  };

  return {
    rpc,
    vaultAddress,
    ownerAddr: options.ownerAddr.toLowerCase(),
    operatorAddr: options.operatorAddr.toLowerCase(),
    broadcastVaultCalls,
    setDeferReceipts(v: boolean) { deferReceipts = v; },
    async minePending() {
      const batch = pendingTxs.splice(0, pendingTxs.length);
      for (const item of batch) await executeSignedRawTx(item.rawHex);
    },
    setTimestamp(sec: number) { blockTimestamp = BigInt(sec); },
    async updateOracleCr(cr1e8: bigint, sec = Number(blockTimestamp)) {
      blockTimestamp = BigInt(sec);
      await callVm(deployer, APYX_CONTRACTS.crOracle, oracleIface.encodeFunctionData('setRoundData', [
        (1n << 64n) | BigInt(sec),
        cr1e8,
        BigInt(sec - 20),
        BigInt(sec - 5),
        (1n << 64n) | BigInt(sec),
      ]));
    },
    setOperatorEthWei: (wei: bigint) => setEthBalance(options.operatorAddr, wei),
    async mintApxToVault(amountRaw: bigint) {
      await callVm(deployer, APYX_CONTRACTS.apxUsd, usdcIface.encodeFunctionData('mint', [vaultAddress, amountRaw]));
    },
    async setVaultOperator(op: string) {
      await callVm(options.ownerAddr, vaultAddress, encodeSetOperatorCall(op));
    },
    async verifyOrderOnVault(order: {
      sellToken: string; buyToken: string; receiver: string; sellAmount: bigint; buyAmount: bigint; validTo: number; signature: string;
    }, nowSecForUid: number): Promise<boolean> {
      const tmp = signVaultCowOrder({
        sellToken: order.sellToken,
        buyToken: order.buyToken,
        receiver: order.receiver,
        sellAmount: order.sellAmount,
        buyAmount: order.buyAmount,
        validTo: order.validTo,
      }, { vaultAddress, operatorPrivateKey: '0x' + '33'.repeat(32), orderEpoch: 1n, nowSec: nowSecForUid });
      const res = await callVm(deployer, vaultAddress, encodeIsValidSignatureCall(tmp.orderDigest, order.signature), true);
      if (!res.ok) return false;
      return abiCoder.decode(['bytes4'], res.data)[0] === '0x1626ba7e';
    },
    async getVaultStateView() {
      const res = await callVm(deployer, vaultAddress, vaultIface.encodeFunctionData('getVaultState'), true);
      assert.ok(res.ok);
      return decodeVaultState(res.data);
    },
  };
}

test('Vault 冷热分权实盘全生命周期（真实 @ethereumjs/vm 合约）：eip1271 签名、上行/临期零作废、下行 invalidate + 立即结清、卖出开关与 emergencyPause', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.985, strcMark: 100, strcOracleUsd: 100, curveSell: 0.96, curveBuy: 0.962 });

  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    cr1e8: 98_500_000n,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: false },
    deferReceipts: true,
  });

  const cow = makeFakeCow();
  const origPost = cow.client.postOrder;
  cow.client.postOrder = async (payload, expectedUid, signal) => {
    assert.equal(payload.from.toLowerCase(), world.vaultAddress);
    assert.equal(payload.receiver.toLowerCase(), world.vaultAddress);
    assert.equal(payload.signingScheme, 'eip1271');
    const valid = await world.verifyOrderOnVault({
      sellToken: payload.sellToken,
      buyToken: payload.buyToken,
      receiver: payload.receiver,
      sellAmount: BigInt(payload.sellAmount),
      buyAmount: BigInt(payload.buyAmount),
      validTo: payload.validTo,
      signature: payload.signature,
    }, nowSec);
    assert.equal(valid, true, '每一笔 Vault CoW 委托签名必须通过真实 ApyxCowVault.isValidSignature() 校验');
    return origPost(payload, expectedUid, signal);
  };

  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-vm-life-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    otherWallets: () => [TEST_ADDR],
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    // 1) Vault 录入：拦截冷热同地址 / expectedOwner 不匹配 / 跨模块占用
    await assert.rejects(engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: OTHER_ADDR,
    }), /Owner/);
    assert.equal(engine.stateView().wallet.configured, false, 'Owner 不一致回滚后不得遗留钱包');
    await assert.rejects(engine.setupWallet({
      mode: 'vault', operatorPrivateKey: TEST_PK, vaultAddress: world.vaultAddress,
    }), /已被本平台其他模块/);

    const afterSetup = await engine.setupWallet({
      mode: 'vault',
      operatorPrivateKey: OP_PK,
      vaultAddress: world.vaultAddress,
      expectedOwner: OWNER_ADDR,
    });
    assert.equal(afterSetup.wallet.mode, 'vault');
    assert.equal(afterSetup.wallet.address, world.vaultAddress);
    assert.equal(afterSetup.wallet.tradingAddress, world.vaultAddress);
    assert.equal(afterSetup.wallet.operatorAddress, OP_ADDR);
    assert.equal(afterSetup.wallet.vaultAddress, world.vaultAddress);
    assert.equal(afterSetup.wallet.approveSupported, false);
    assert.equal(afterSetup.wallet.vault?.codeVerified, true);

    // 2) Vault 模式严格禁止热钱包代发 approve（L204 rejected 收据 + 403）
    await assert.rejects(
      engine.approveToken({
        requestId: 'vault-no-approve', token: 'USDC', amount: '1000', confirmWallet: world.vaultAddress,
      }, 's1'),
      /Vault 冷热分权/,
    );
    assert.equal(engine.command('vault-no-approve', 's1')?.state, 'rejected');

    // 3) Owner calldata 只读生成
    const ownerCall = engine.ownerCalldata({ action: 'approveRelayer', token: 'USDC', amount: '5000' });
    assert.equal(ownerCall.to, world.vaultAddress);
    assert.equal(ownerCall.value, '0');

    // 4) 启动实盘必须二次确认 Vault 地址（传 Operator 地址应报错）
    await engine.recoverOnBoot(new AbortController().signal);
    await assert.rejects(engine.start({
      requestId: 'start-wrong-confirm', mode: 'live', expectedRevision: 1,
      confirmWallet: OP_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1'), /金库地址/);
    await engine.start({
      requestId: 'start-vault-ok', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 首拍挂出三档 EIP-1271 买单
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const tier0Order = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    assert.equal(tier0Order.walletMode, 'vault');
    assert.equal(tier0Order.signingScheme, 'eip1271');
    assert.equal(tier0Order.owner, world.vaultAddress);
    assert.equal(tier0Order.vaultEpoch, '1');
    assert.equal(world.broadcastVaultCalls.length, 0);

    // 5) 锚价上行 +152bps（0.985 -> 1.00，保持在 maxOracleCr=1.00 内）与临近到期（nearExpiry）：Vault 模式零链上作废 Gas 消耗！
    now += 60_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(100_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 1.00, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '锚价上行绝不发链上 invalidateCowOrders');

    // 推进至临期（validTo - 40s，仍未过期） -> 仍零链上作废
    now = (tier0Order.validTo - 40) * 1000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(100_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 1.00, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0, '临近到期绝不发链上作废，省主网 Gas');
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 6) 锚价分两轮温和下移至 0.975（每轮跌幅 < 1.5% 不触发 CR 熔断，但相对创建锚 0.985 下跌 101bps >= 50bps 触发下行撤单）：发起链上 invalidateCowOrders
    now += 15_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.988, cappedCrRoundId: '102', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 0);

    now += 15_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 1);
    assert.equal(world.broadcastVaultCalls[0]!.fn, 'invalidateCowOrders');
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 1);
    assert.ok(engine.stateView().activeOrders.every(o => o.status === 'canceling'));

    // 确认 pending 期间 CoW 仍返回 open -> 绝不重发第二笔链上 tx
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(world.broadcastVaultCalls.length, 1, 'pending/sent 期内绝不重复发链上作废');

    // 7) 矿工打包 invalidateCowOrders 后：readOnchainCowFilledAmount == COW_INVALIDATED_FILLED_AMOUNT -> 立即转为 canceled 并按新锚重挂！
    await world.minePending();
    world.setDeferReceipts(false);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 0);
    assert.equal(engine.stateView().wallet.recentVaultTxs[0]?.status, 'confirmed');
    const oldOrderAfterInv = engine.store.getCowOrder(tier0Order.orderUid)!;
    assert.equal(oldOrderAfterInv.status, 'canceled', '链上 invalidateCowOrders 确认且 filledAmount=max 后立即释放并结清');
    assert.equal(cow.postCalls, 6, '撤清后按新锚挂出新一轮三档买单');

    // 8) 买单成交 -> 开仓并 STRC 对冲；allowSellOrders=false 拦截平仓卖单，仅平空仍允许
    const liveBuy = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const remoteBuy = cow.orders.get(liveBuy.orderUid)!;
    remoteBuy.status = 'fulfilled';
    remoteBuy.executedSellAmount = liveBuy.sellAmountRaw;
    remoteBuy.executedBuyAmount = liveBuy.buyAmountRaw;
    await world.mintApxToVault(BigInt(liveBuy.buyAmountRaw));

    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activePositions.length, 1);
    const pos = engine.stateView().activePositions[0]!;
    assert.equal(pos.walletMode, 'vault');
    assert.equal(pos.tradingAddress, world.vaultAddress);

    await assert.rejects(engine.unwindPosition({
      requestId: 'unwind-blocked-by-guard', positionId: pos.id,
    }, 's1'), /allowSellOrders=false/);
    await engine.unwindPosition({
      requestId: 'unwind-short-only', positionId: pos.id, forceCloseShortOnly: true,
    }, 's1');
    assert.equal(engine.store.getPosition(pos.id)?.status, 'closed');

    // 9) 显式触发 Vault.emergencyPause()（绝不自动在普通 pause() 中触发）
    const callsBeforePause = world.broadcastVaultCalls.length;
    await engine.pause({ requestId: 'normal-pause', expectedSessionId: engine.stateView().sessionId! }, 's1');
    assert.equal((await world.getVaultStateView()).paused, false, '普通 pause() 绝不自动调用 emergencyPause');
    assert.ok(world.broadcastVaultCalls.length > callsBeforePause);
    // 下一拍核对完 pause 产生的 invalidateCowOrders 回执后再发起独立的 emergencyPause
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_500_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.975, cappedCrRoundId: '103', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.pendingVaultTxs.length, 0);

    await engine.vaultEmergencyPause({ requestId: 'explicit-emg-pause', confirmWallet: world.vaultAddress }, 's1');
    assert.equal(engine.stateView().status, 'halted');
    assert.equal((await world.getVaultStateView()).paused, true, 'ApyxCowVault 链上已进入 paused=true');
    assert.ok(alerts.some(a => a.includes('emergencyPause')));
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault minEthGas=0 缺 Gas fail-closed 冻结开仓不崩溃、recoverOnBoot 孤儿单、allowSellOrders=true 退出与手动 invalidate', async () => {
  const OWNER_PK = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });

  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, minSellCrRatioBps: 9800, ownerMinSellPrice: 96_000_000n },
  });

  const cow = makeFakeCow();
  // 预置一笔远端孤儿 Vault CoW 买单测试 recoverOnBoot 自动作废
  const orphanSigned = signVaultCowOrder({
    sellToken: APYX_CONTRACTS.usdc,
    buyToken: APYX_CONTRACTS.apxUsd,
    receiver: world.vaultAddress,
    sellAmount: 1_000_000_000n,
    buyAmount: 1_100n * 10n ** 18n,
    validTo: nowSec + 240,
  }, { vaultAddress: world.vaultAddress, operatorPrivateKey: OP_PK, orderEpoch: 1n, nowSec });
  cow.orders.set(orphanSigned.orderUid, {
    uid: orphanSigned.orderUid,
    owner: world.vaultAddress,
    receiver: world.vaultAddress,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmount: '1000000000',
    buyAmount: (1_100n * 10n ** 18n).toString(),
    executedSellAmount: '0',
    executedBuyAmount: '0',
    executedSellAmountBeforeFees: '0',
    executedFeeAmount: '0',
    validTo: nowSec + 240,
    kind: 'sell',
    status: 'open',
    creationDate: new Date(now).toISOString(),
  });

  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-gas-boot-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
  });

  try {
    await engine.setupWallet({ mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress });
    // 允许 minEthGas = 0
    await engine.saveConfig({
      requestId: 'cfg-min-eth-0',
      expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');

    // 先将 Operator ETH 清零测试 recoverOnBoot fail-closed
    await world.setOperatorEthWei(0n);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, false, 'Operator 无 Gas 作废孤儿单失败必须 fail-closed');

    // 补回 ETH 后恢复并挂单
    await world.setOperatorEthWei(10n ** 18n);
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, true);
    assert.ok(world.broadcastVaultCalls.some(c => c.fn === 'invalidateCowOrders'));

    // 启动前先消化一拍把孤儿作废回执转为 canceled
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(orphanSigned.orderUid)?.status, 'canceled');

    await engine.start({
      requestId: 'start-gas0', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 3);

    // 测试手动 bump_epoch 作废
    await engine.vaultInvalidateOrders({
      requestId: 'manual-bump', confirmWallet: world.vaultAddress, mode: 'bump_epoch',
    }, 's1');
    assert.equal((await world.getVaultStateView()).orderEpoch, 2n, 'bumpOrderEpoch 后 Vault orderEpoch 必须递增为 2');

    // 让上一批过期收敛后重开，再测试缺 Gas 时下行撤单 fail-closed 不崩溃且限流告警
    const bumpT = Math.max(...engine.stateView().activeOrders.map(o => o.validTo)) + 65;
    now = bumpT * 1000;
    nowSec = bumpT;
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick(); // 过期核验清零并按 epoch=2 重挂 3 档

    // 掏空 Operator ETH，随后 CR 下跌 1.21%（< 1.5% 不停机，但触发下行重挂撤单）-> 不得抛出异常，必须冻结并告警
    await world.setOperatorEthWei(0n);
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const viewLowGas = engine.stateView();
    assert.equal(viewLowGas.liveReady, false);
    assert.ok(viewLowGas.activeOrders.every(o => o.status === 'canceling' && o.cancelRequestedAt === null));

    // 到 validTo + 60s 仍可无 Gas 凭 GPv2Settlement.filledAmount 收敛为 expired
    const maxV = Math.max(...viewLowGas.activeOrders.map(o => o.validTo)) + 65;
    now = maxV * 1000;
    nowSec = maxV;
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '202', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 0);

    // 补足 ETH，模拟买单成交 -> allowSellOrders=true 挂出 eip1271 卖单并通过 Vault 验签完成平仓
    await world.setOperatorEthWei(10n ** 18n);
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(98_900_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.989, cappedCrRoundId: '203', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    const buyOrd = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    cow.orders.get(buyOrd.orderUid)!.status = 'fulfilled';
    cow.orders.get(buyOrd.orderUid)!.executedSellAmount = buyOrd.sellAmountRaw;
    cow.orders.get(buyOrd.orderUid)!.executedBuyAmount = buyOrd.buyAmountRaw;
    await world.mintApxToVault(BigInt(buyOrd.buyAmountRaw));
    now += 6_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, cappedCrRoundId: '203', strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
    await engine.tick();
    const pos = engine.stateView().activePositions[0]!;
    await engine.unwindPosition({ requestId: 'vault-sell-ok', positionId: pos.id }, 's1');
    const sellOrder = engine.stateView().activeOrders.find(o => o.side === 'sell_apx')!;
    assert.equal(sellOrder.signingScheme, 'eip1271');
    assert.equal(sellOrder.walletMode, 'vault');
    assert.equal(await world.verifyOrderOnVault({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOrder.sellAmountRaw),
      buyAmount: BigInt(sellOrder.buyAmountRaw),
      validTo: sellOrder.validTo,
      signature: cow.orders.get(sellOrder.orderUid)?.status === 'open'
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.apxUsd,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: world.vaultAddress,
          sellAmount: BigInt(sellOrder.sellAmountRaw),
          buyAmount: BigInt(sellOrder.buyAmountRaw),
          validTo: sellOrder.validTo,
        }, { vaultAddress: world.vaultAddress, operatorPrivateKey: OP_PK, orderEpoch: BigInt(sellOrder.vaultEpoch!), nowSec }).signature
        : '0x',
    }, nowSec), true);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite v1->v2 无损迁移、跨钱包订单/持仓隔离与 Vault HTTP/只读令牌 403 边界', async () => {
  // 1) 构造纯 v1 SQLite（无 wallet_mode / vault_address / trading_address / apyx_vault_txs）并验证无损升级与隔离
  const dir = mkdtempSync(join(tmpdir(), 'apyx-sqlite-v1-'));
  const dbPath = join(dir, 'apyx-exec.sqlite');
  const legacyOrder = signCowOrderCompatPlaceholder(TEST_ADDR);
  const v1Db = new DatabaseSync(dbPath);
  v1Db.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE apyx_exec_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE apyx_exec_config (id INTEGER PRIMARY KEY, config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE apyx_cow_orders (
      order_uid TEXT PRIMARY KEY, mode TEXT NOT NULL, side TEXT NOT NULL, tier_index INTEGER, position_id TEXT,
      owner TEXT NOT NULL, sell_token TEXT NOT NULL, buy_token TEXT NOT NULL, sell_amount_raw TEXT NOT NULL,
      buy_amount_raw TEXT NOT NULL, executed_sell_raw TEXT NOT NULL, executed_buy_raw TEXT NOT NULL,
      accounted_apx_raw TEXT NOT NULL, limit_price_usd REAL NOT NULL, anchor_cr_at_create REAL NOT NULL,
      discount_pct REAL, valid_to INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, cancel_requested_at INTEGER, error TEXT
    );
    CREATE TABLE apyx_positions (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, apx_qty_raw TEXT NOT NULL, apx_sold_raw TEXT NOT NULL,
      entry_usdc_raw TEXT NOT NULL, exit_usdc_raw TEXT NOT NULL, entry_avg_price_usd REAL NOT NULL, exit_avg_price_usd REAL,
      anchor_cr_at_entry REAL NOT NULL, hedge_ratio REAL NOT NULL, target_strc_qty TEXT NOT NULL,
      hedged_strc_qty TEXT NOT NULL, unwound_strc_qty TEXT NOT NULL, hedge_avg_price TEXT, unwind_avg_price TEXT,
      hedge_fee_usd REAL NOT NULL, realized_pnl_usd REAL, opened_at INTEGER NOT NULL, closed_at INTEGER,
      updated_at INTEGER NOT NULL, attention_reason TEXT
    );
    CREATE TABLE apyx_strc_hedges (
      client_order_id TEXT PRIMARY KEY, position_id TEXT NOT NULL, mode TEXT NOT NULL, role TEXT NOT NULL,
      attempt INTEGER NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, position_side TEXT NOT NULL,
      reduce_only INTEGER NOT NULL, order_type TEXT NOT NULL, limit_price TEXT, qty TEXT NOT NULL,
      filled_qty TEXT NOT NULL, avg_price TEXT, fee_usd REAL, status TEXT NOT NULL, remote_id TEXT,
      sent_at INTEGER NOT NULL, ack_at INTEGER, error TEXT
    );
    CREATE TABLE apyx_approve_txs (
      tx_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, spender TEXT NOT NULL,
      amount_raw TEXT NOT NULL, nonce INTEGER NOT NULL, gas_limit TEXT NOT NULL, max_fee_per_gas TEXT NOT NULL,
      max_priority_fee_per_gas TEXT NOT NULL, worst_fee_wei TEXT NOT NULL, status TEXT NOT NULL,
      block_number INTEGER, block_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, error TEXT
    );
    CREATE TABLE apyx_commands (
      request_id TEXT PRIMARY KEY, subject TEXT NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL,
      rejection_code TEXT, reference_kind TEXT NOT NULL, reference_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
      response_json TEXT NOT NULL, accepted_at INTEGER NOT NULL
    );
  `);
  const nowSec = 1_800_000_000;
  const now = nowSec * 1000;
  v1Db.prepare(`
    INSERT INTO apyx_cow_orders (
      order_uid, mode, side, tier_index, position_id, owner, sell_token, buy_token, sell_amount_raw, buy_amount_raw,
      executed_sell_raw, executed_buy_raw, accounted_apx_raw, limit_price_usd, anchor_cr_at_create, discount_pct,
      valid_to, status, created_at, updated_at, cancel_requested_at, error
    ) VALUES (?, 'live', 'buy_apx', 0, NULL, ?, ?, ?, '1000000000', '1100000000000000000000', '0', '0', '0', 0.909, 0.99, 8, ?, 'open', ?, ?, NULL, NULL)
  `).run(legacyOrder, TEST_ADDR, APYX_CONTRACTS.usdc.toLowerCase(), APYX_CONTRACTS.apxUsd.toLowerCase(), nowSec + 180, now, now);
  v1Db.prepare(`
    INSERT INTO apyx_positions (
      id, mode, status, apx_qty_raw, apx_sold_raw, entry_usdc_raw, exit_usdc_raw, entry_avg_price_usd, exit_avg_price_usd,
      anchor_cr_at_entry, hedge_ratio, target_strc_qty, hedged_strc_qty, unwound_strc_qty, hedge_avg_price, unwind_avg_price,
      hedge_fee_usd, realized_pnl_usd, opened_at, closed_at, updated_at, attention_reason
    ) VALUES ('v1-pos-1', 'live', 'hedged', '1000000000000000000000', '0', '900000000', '0', 0.9, NULL, 0.99, 0.8, '8', '8', '0', '100', NULL, 1, NULL, ?, NULL, ?, NULL)
  `).run(now, now);
  v1Db.close();

  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet('0x6666666666666666666666666666666666666666666666666666666666666666').address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  const world = await createVmVaultWorld({ ownerAddr: OWNER_ADDR, operatorAddr: OP_ADDR, nowSec });
  const snap = makeSnapshot({ now });
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '8' });
  const cow = makeFakeCow();

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  // 2) 验证 v1 数据无损保留且带上向后兼容默认值
  const migratedOrd = engine.store.getCowOrder(legacyOrder)!;
  assert.equal(migratedOrd.walletMode, 'eoa');
  assert.equal(migratedOrd.signingScheme, 'eip712');
  assert.equal(migratedOrd.vaultAddress, null);
  const migratedPos = engine.store.getPosition('v1-pos-1')!;
  assert.equal(migratedPos.walletMode, 'eoa');
  assert.equal(migratedPos.tradingAddress, null);

  // 配置 Vault（模拟切换钱包）：禁止启动实盘且禁止用 Vault 卖出旧 EOA 持仓
  await engine.setupWallet({ mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress });
  await engine.recoverOnBoot(new AbortController().signal);
  assert.equal(engine.stateView().liveReady, false);
  await assert.rejects(engine.unwindPosition({ requestId: 'cross-wallet-sell', positionId: 'v1-pos-1' }, 's1'), /所属交易钱包/);

  // 3) HTTP + 只读令牌对新路由 /vault/owner-calldata、/vault/emergency-pause、/vault/invalidate-orders 鉴权与功能核验
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'ro', scopes: ['public'] });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'vault-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: () => snap,
      history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    })]),
    tradeRequests: { apyx: apyxTradeRequests(engine) },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const roRes = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(roRes.status, 403);

    const loginRes = await fetch(`${base}/login?token=vault-login`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { Cookie: cookie, 'X-Pa-Executor': '1', 'Content-Type': 'application/json' };
    const callRes = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'unpause' }),
    });
    assert.equal(callRes.status, 200);
    const callBody = await callRes.json() as { to: string; data: string };
    assert.equal(callBody.to, world.vaultAddress);
    assert.ok(callBody.data.startsWith('0x'));

    const bumpHttpRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/invalidate-orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'http-bump-epoch', confirmWallet: world.vaultAddress, mode: 'bump_epoch' }),
    });
    assert.equal(bumpHttpRes.status, 200);
    assert.equal((await world.getVaultStateView()).orderEpoch, 2n);
    const bumpStatusRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=vault-invalidate&requestId=http-bump-epoch`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(bumpStatusRes.status, 200);
    assert.equal(((await bumpStatusRes.json()) as { state: string }).state, 'accepted');
    await engine.tick(); // 核对确认 bump_epoch 交易以释放队列

    const emgRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/emergency-pause`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'http-emg-pause', confirmWallet: world.vaultAddress }),
    });
    assert.equal(emgRes.status, 200);
    const emgState = await emgRes.json() as { status: string; wallet: { pendingVaultTxs: unknown[] } };
    assert.equal(emgState.status, 'halted');
    assert.equal(emgState.wallet.pendingVaultTxs.length, 1);
    await engine.tick();
    assert.equal(engine.stateView().wallet.vault?.paused, true);

    const emgStatusRes = await fetch(
      `${base}/api/trade-requests/v1/status?domain=apyx&operation=vault-emergency-pause&requestId=http-emg-pause`,
      { headers: { Cookie: cookie } },
    );
    assert.equal(emgStatusRes.status, 200);
    const emgStatus = await emgStatusRes.json() as { state: string };
    assert.equal(emgStatus.state, 'accepted');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.drain();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

function signCowOrderCompatPlaceholder(ownerAddr: string): string {
  return `${'0x'}${'aa'.repeat(32)}${ownerAddr.slice(2).toLowerCase()}6b54f480`;
}

test('Red Team R1 回归 A：Vault 伪造 cancelled 禁 30s 误放行、0<ethWei<worstFeeWei（low_eth_gas）冻结与预言机超期/越界口径', async () => {
  const OWNER_PK = '0x4444444444444444444444444444444444444444444444444444444444444444';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, maxOracleStaleSec: 3_600 },
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const alerts: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rt-p0-1-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (_cat, text) => { alerts.push(text); },
    log: () => {},
    cancelGraceMs: 30_000,
  });

  try {
    await engine.setupWallet({ mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: OWNER_ADDR });
    await engine.saveConfig({
      requestId: 'rt-cfg', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'rt-start', mode: 'live', expectedRevision: 2,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 1) Vault 伪造 cancelled 绝不凭 30s 放行重挂，必须等链上 invalidated 或 validTo+60s 结清
    await engine.tick();
    assert.equal(cow.postCalls, 3);
    const t0 = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    cow.orders.get(t0.orderUid)!.status = 'cancelled';
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(t0.orderUid)?.status, 'canceling');

    now += 40_000; // 已超 30s cancelGraceMs，但仍在 validTo 内且未链上作废
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.store.getCowOrder(t0.orderUid)?.status, 'canceling', '未经链上 invalidate 绝不可凭 30s 宽限置 canceled');
    assert.equal(cow.postCalls, 3, '不得在 30s 后误放行重挂同一档位');

    // 2) 0 < ethWei < worstFeeWei（eth_estimateGas 放行但 estimateEip1559Plan 报 low_eth_gas）须 fail-closed 冻结新开仓
    await world.setOperatorEthWei(1_000_000_000_000n); // 0.000001 ETH（>0 但不足 worstFeeWei）
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().liveReady, false);
    assert.ok(alerts.some(a => a.includes('Vault 链上风控撤单失败')));
    const alertCountAfterFirstFail = alerts.length;
    // 下一拍（仍在 60s 内，ETH 未增加）不重复告警、且阻断重挂
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(alerts.length, alertCountAfterFirstFail);

    // 订单自然到期+60s 结清后（已无活动单），仍保持 fail-closed 冻结新买单直至 ETH 补足
    const expSec = Math.max(...engine.stateView().activeOrders.map(o => o.validTo)) + 65;
    now = expSec * 1000;
    nowSec = expSec;
    await world.updateOracleCr(97_800_000n, nowSec);
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().activeOrders.length, 0);
    assert.equal(cow.postCalls, 3, '0<ethWei<worstFeeWei 撤单失败后即使旧单到期，未补 Gas 前绝不开新买单');

    // 补足 ETH 后再测试预言机超期（stale）与越界（>maxOracleCr）导致 oracleValid=false
    await world.setOperatorEthWei(10n ** 18n);
    now += 20_000;
    nowSec = Math.floor(now / 1000);
    world.setTimestamp(nowSec + 4_000); // updatedAt 距链上时间 > maxOracleStaleSec (3600)
    snap = makeSnapshot({ now, cappedCr: 0.978, cappedCrRoundId: '101', strcMark: 100, strcOracleUsd: 100 });
    await engine.tick();
    assert.equal(engine.stateView().wallet.vault?.oracleValid, false);
    assert.equal(engine.stateView().liveReady, false);
    assert.equal(cow.postCalls, 3, '预言机超合约陈旧上限时绝不挂新单');

    await world.updateOracleCr(102_000_000n, nowSec); // > maxOracleCr (100_000_000)
    await engine.tick();
    assert.equal(engine.stateView().wallet.vault?.oracleValid, false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R1 回归 B：并发卖出互斥防双卖、recoverOnBoot 全量翻页+已成交孤儿单、expectedOwner 持久化校验、观察单 walletMode 与微尘卖出拦截', async () => {
  const OWNER_PK = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  let snap = makeSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.99, curveBuy: 0.992 });
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    guardConfig: { ...DEFAULT_VAULT_GUARD_CONFIG, allowSellOrders: true, ownerMinSellPrice: 96_000_000n, minSellCrRatioBps: 9800 },
  });
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rt-p0-2-'));

  let rpcFail = true;
  let blockDelayResolve: () => void = () => {};
  let delayNextStateRead = false;
  const wrappedRpc: RpcClient = {
    async request(m, p) {
      if (rpcFail) throw new Error('rpc down during setup');
      return world.rpc.request(m, p);
    },
    async batch(calls) {
      if (rpcFail) throw new Error('rpc down during setup');
      if (delayNextStateRead && calls.some(c => c.method === 'eth_chainId')) {
        delayNextStateRead = false;
        await new Promise<void>(resolve => { blockDelayResolve = resolve; });
      }
      return world.rpc.batch(calls);
    },
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => wrappedRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    // 1) setupWallet 指定 expectedOwner 时若 RPC 不可达必须强拒并回滚删除文件
    await assert.rejects(engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: OWNER_ADDR,
    }), /expectedOwner|RPC/);
    assert.equal(engine.stateView().wallet.configured, false);

    rpcFail = false;
    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: OWNER_ADDR,
    });
    // expectedOwner 经 updateWalletRpc 保留并在本地文件中持久存在（停机态下更换 RPC）
    await engine.updateWalletRpc({ rpcUrl: 'http://127.0.0.1:8545' });
    const walletDisk = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'apyx-wallet.json'), 'utf8')) as { expectedOwner?: string };
    assert.equal(walletDisk.expectedOwner, OWNER_ADDR);

    // 观察模式即使配置了 Vault，模拟单也必须固定 walletMode='eoa'
    await engine.start({ requestId: 'obs-start', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.tick();
    assert.ok(engine.stateView().activeOrders.length > 0);
    assert.ok(engine.stateView().activeOrders.every(o => o.walletMode === 'eoa'));
    await engine.stop({ requestId: 'obs-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');

    // 2) 并发互斥测试：runTick 与 unwindPosition 同时进入 submitExitSellOrderForPosition 只能发出 1 笔卖单
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'conc-live', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    const concPosId = 'conc-pos-vault-1';
    engine.store.insertPosition({
      id: concPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: (1000n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '900000000', exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '8',
      hedgedStrcQty: '8', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 1, realizedPnlUsd: null,
      openedAt: now - 10_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    await world.mintApxToVault(1000n * 10n ** 18n);
    const sellCountBefore = [...cow.orders.values()].filter(o => o.sellToken === APYX_CONTRACTS.apxUsd.toLowerCase()).length;
    delayNextStateRead = true;
    const tickSellP = engine.tick();
    await new Promise(r => setTimeout(r, 20));
    const unwindP = engine.unwindPosition({ requestId: 'manual-unwind-conc', positionId: concPosId }, 's1');
    await new Promise(r => setTimeout(r, 20));
    blockDelayResolve();
    await Promise.all([tickSellP, unwindP]);
    const sellOrders = engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === concPosId);
    const sellCountAfter = [...cow.orders.values()].filter(o => o.sellToken === APYX_CONTRACTS.apxUsd.toLowerCase()).length;
    assert.equal(sellOrders.length, 1, '并发 tick 与手动 unwind 对同一持仓绝不能挂出两笔卖单');
    assert.equal(sellCountAfter, sellCountBefore + 1);

    // 微尘仓位（< 0.001 apxUSD）拦截卖出防除零失真
    const dustPosId = 'dust-pos-1';
    engine.store.insertPosition({
      id: dustPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: '100000000000', apxSoldRaw: '0', entryUsdcRaw: '100', exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0',
      hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0, realizedPnlUsd: null,
      openedAt: now - 5_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    await assert.rejects(engine.unwindPosition({ requestId: 'dust-sell-err', positionId: dustPosId }, 's1'), /微尘量/);

    // 3) 翻页测试：55 笔历史单中第 2 页（offset>=50）含已成交孤儿单 -> recoverOnBoot 必须发现建 attention 并停机
    for (let i = 0; i < 53; i++) {
      const uid = `0x${i.toString(16).padStart(64, '0')}${world.vaultAddress.slice(2)}${(nowSec - 1000).toString(16).padStart(8, '0')}`;
      cow.orders.set(uid, {
        uid, owner: world.vaultAddress, receiver: world.vaultAddress,
        sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmount: '1000000000', buyAmount: (1100n * 10n ** 18n).toString(),
        executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0', executedFeeAmount: '0',
        validTo: nowSec - 100, kind: 'sell', status: 'expired', creationDate: new Date(now).toISOString(),
      });
      engine.store.insertCowOrder({
        orderUid: uid, mode: 'live', side: 'buy_apx', tierIndex: null, positionId: null,
        owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        sellAmountRaw: '1000000000', buyAmountRaw: (1100n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
        limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec - 100, status: 'expired',
        createdAt: now - 100_000, updatedAt: now - 100_000, cancelRequestedAt: null, error: null,
        walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: OP_ADDR, vaultEpoch: '1',
      });
    }
    const page2FilledUid = `0x${'ff'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 120).toString(16).padStart(8, '0')}`;
    cow.orders.set(page2FilledUid, {
      uid: page2FilledUid, owner: world.vaultAddress, receiver: world.vaultAddress,
      sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmount: '500000000', buyAmount: (550n * 10n ** 18n).toString(),
      executedSellAmount: '500000000', executedBuyAmount: (550n * 10n ** 18n).toString(),
      executedSellAmountBeforeFees: '500000000', executedFeeAmount: '0',
      validTo: nowSec + 120, kind: 'sell', status: 'fulfilled', creationDate: new Date(now).toISOString(),
    });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'halted', '第 2 页远端已成交孤儿单必须触发熔断');
    assert.ok(engine.stateView().activePositions.some(p => p.status === 'attention'), '第 2 页远端已成交孤儿单必须建立 attention 持仓');
  } finally {
    blockDelayResolve();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R2 回归：晚成交/孤儿 sell_apx 闭环、submitWork 不覆盖撤单、Vault tx 互斥锁、setupWallet 预检、mempool 丢弃收敛、HTTP 校验与 1 wei 解锁防护', async () => {
  const OWNER_PK = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  const mismatchOwner = '0x3333333333333333333333333333333333333333';

  // 1) [P1] checkApproveReceipt mempool 丢弃收敛（prepared >= 30s、sent >= 120s），且 latest > nonce 短重组窗口仍保 pending
  {
    let mockNow = 1_800_000_000_000;
    const droppedRpc = makeFakeRpc({ nonce: 3, receiptStatus: 'pending', txInMempool: false });
    const h = '0x' + 'dd'.repeat(32);

    const prepEarly = await checkApproveReceipt(droppedRpc, TEST_ADDR, h, 3, { submittedAt: mockNow - 20_000, status: 'prepared', now: () => mockNow });
    assert.equal(prepEarly.state, 'pending', 'prepared 未满 30s 不得判 replaced');
    const prepDropped = await checkApproveReceipt(droppedRpc, TEST_ADDR, h, 3, { submittedAt: mockNow - 31_000, status: 'prepared', now: () => mockNow });
    assert.equal(prepDropped.state, 'replaced', 'prepared 满 30s 且 mempool=null 须收敛为 replaced');

    const sentEarly = await checkApproveReceipt(droppedRpc, TEST_ADDR, h, 3, { submittedAt: mockNow - 90_000, status: 'sent', now: () => mockNow });
    assert.equal(sentEarly.state, 'pending', 'sent 未满 120s 不得判 replaced');
    const sentDropped = await checkApproveReceipt(droppedRpc, TEST_ADDR, h, 3, { submittedAt: mockNow - 125_000, status: 'sent', now: () => mockNow });
    assert.equal(sentDropped.state, 'replaced', 'sent 满 120s 且 mempool=null 须收敛为 replaced');
  }

  let now = 1_800_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({ ownerAddr, operatorAddr: opAddr, nowSec, deferReceipts: true });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r2-'));
  let blockPostOrder = false;
  let releasePostOrder: () => void = () => {};
  let failPostOrderAfterRelease: Error | null = null;
  let slowNextNonceMs = 0;
  let hideVaultBalance = false;
  let rejectBroadcastOnce = false;
  const settlementOverride = new Map<string, bigint>();
  const rpcCoder = AbiCoder.defaultAbiCoder();
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const harness = createHarness();
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.90, curveBuy: 0.905 });

  const cowWrapped: CowClient = {
    async postOrder(payload, uid, signal) {
      if (blockPostOrder) {
        await new Promise<void>(resolve => { releasePostOrder = resolve; });
      }
      if (failPostOrderAfterRelease) {
        const err = failPostOrderAfterRelease;
        failPostOrderAfterRelease = null;
        throw err;
      }
      return cow.client.postOrder(payload, uid, signal);
    },
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    listAccountOrders: (addr, opts, signal) => cow.client.listAccountOrders(addr, opts, signal),
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const matchSettlementOverride = (params: readonly unknown[]): unknown | undefined => {
    const callObj = params[0] as { to?: string; data?: string } | undefined;
    if (!callObj || String(callObj.to ?? '').toLowerCase() !== COW_CONTRACTS.settlement.toLowerCase()) return undefined;
    const data = String(callObj.data ?? '').toLowerCase();
    for (const [uid, amt] of settlementOverride) {
      if (data.includes(uid.slice(2).toLowerCase())) {
        return rpcCoder.encode(['uint256'], [amt]);
      }
    }
    return undefined;
  };

  const rpcWrapper: RpcClient = {
    async request(method, params, timeoutMs) {
      if (method === 'eth_getTransactionCount' && slowNextNonceMs > 0) {
        const ms = slowNextNonceMs;
        slowNextNonceMs = 0;
        await new Promise(r => setTimeout(r, ms));
      }
      if (method === 'eth_sendRawTransaction' && rejectBroadcastOnce) {
        rejectBroadcastOnce = false;
        throw new RpcError(-32602, 'insufficient funds for gas * price + value', undefined);
      }
      if (hideVaultBalance && method === 'eth_getBalance') {
        throw new Error('temporary rpc outage');
      }
      if (method === 'eth_call') {
        const ov = matchSettlementOverride(params);
        if (ov !== undefined) return ov;
      }
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls, timeoutMs) {
      if (hideVaultBalance && calls.some(c => c.method === 'eth_getBalance')) {
        throw new Error('temporary rpc outage');
      }
      const mapped = new Array<RpcOutcome>(calls.length);
      const passthroughIdx: number[] = [];
      const passthroughCalls: RpcCall[] = [];
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!;
        if (c.method === 'eth_call') {
          const ov = matchSettlementOverride(c.params);
          if (ov !== undefined) {
            mapped[i] = { ok: true, result: ov };
            continue;
          }
        }
        passthroughIdx.push(i);
        passthroughCalls.push(c);
      }
      if (passthroughCalls.length > 0) {
        const res = await world.rpc.batch(passthroughCalls, timeoutMs);
        for (let j = 0; j < passthroughIdx.length; j++) {
          mapped[passthroughIdx[j]!] = res[j]!;
        }
      }
      return mapped;
    },
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => rpcWrapper,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    // 2) [P1] setupWallet expectedOwner 失败时不得先写盘、设 this.wallet 或污染 bootRecovered
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().bootRecovered, true);
    await assert.rejects(
      engine.setupWallet({
        mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: mismatchOwner,
      }),
      /不一致/,
    );
    assert.equal(engine.stateView().wallet.configured, false, 'setupWallet 校验失败不得残留 this.wallet');
    assert.equal(engine.stateView().bootRecovered, true, 'setupWallet 预检失败不得污染 bootRecovered');
    assert.equal((await import('node:fs')).existsSync(join(dir, 'apyx-wallet.json')), false, 'setupWallet 校验失败不得写入磁盘');

    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });

    // 3) [P0] 晚成交 buy_apx（dismiss 后复跑 recoverOnBoot 不再重复停机）与孤儿 sell_apx（必须建 attention 阻塞实盘）
    const lateBuyUid = `0x${'12'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec - 120).toString(16).padStart(8, '0')}`;
    const buySellRaw = 500_000_000n;
    const buyApxRaw = 550n * 10n ** 18n;
    engine.store.insertCowOrder({
      orderUid: lateBuyUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: buySellRaw.toString(), buyAmountRaw: buyApxRaw.toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec - 120, status: 'unknown',
      createdAt: now - 200_000, updatedAt: now - 200_000, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    settlementOverride.set(lateBuyUid, buySellRaw);
    await engine.tick(); // 走 reconcileUnknownExpiredOnchain 发现链上 filledAmount > 0
    assert.equal(engine.stateView().status, 'halted');
    const lateBuyPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(lateBuyPos, 'buy_apx 晚成交须建立 attention 持仓');
    const updatedBuyOrder = engine.store.getCowOrder(lateBuyUid)!;
    assert.equal(updatedBuyOrder.status, 'filled');
    assert.equal(updatedBuyOrder.accountedApxRaw, buyApxRaw.toString(), 'recordOnchainLateFillAttention 必须回写 accountedApxRaw');
    assert.equal(updatedBuyOrder.executedBuyRaw, buyApxRaw.toString());

    await engine.dismissPosition({ requestId: 'dismiss-late-buy', positionId: lateBuyPos!.id, note: 'confirmed manually' }, 's1');
    // 复跑冷启动核对（此时 CoW API 已有相同明细），绝不能再进入循环 triggerHalt
    cow.orders.set(lateBuyUid, {
      uid: lateBuyUid, owner: world.vaultAddress, receiver: world.vaultAddress,
      sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmount: buySellRaw.toString(), buyAmount: buyApxRaw.toString(),
      executedSellAmount: buySellRaw.toString(), executedBuyAmount: buyApxRaw.toString(),
      executedSellAmountBeforeFees: buySellRaw.toString(), executedFeeAmount: '0',
      validTo: nowSec - 120, kind: 'sell', status: 'fulfilled', creationDate: new Date(now).toISOString(),
    });
    // 重置 halted 到 stopped 模拟人工恢复后再次启动前冷启动扫描
    await engine.start({ requestId: 'clear-halt-1', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.stop({ requestId: 'clear-halt-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'stopped', '已人工核销的 buy_apx 晚成交复跑 recoverOnBoot 绝不能反复熔断');

    // 孤儿 sell_apx（无关联本地 position）：必须创建 attention 持仓阻止实盘启动，核销后才解除
    const orphanSellUid = `0x${'34'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 60).toString(16).padStart(8, '0')}`;
    const sellApxRaw = 400n * 10n ** 18n;
    const sellUsdcRaw = 380_000_000n;
    cow.orders.set(orphanSellUid, {
      uid: orphanSellUid, owner: world.vaultAddress, receiver: world.vaultAddress,
      sellToken: APYX_CONTRACTS.apxUsd.toLowerCase(), buyToken: APYX_CONTRACTS.usdc.toLowerCase(),
      sellAmount: sellApxRaw.toString(), buyAmount: sellUsdcRaw.toString(),
      executedSellAmount: sellApxRaw.toString(), executedBuyAmount: sellUsdcRaw.toString(),
      executedSellAmountBeforeFees: sellApxRaw.toString(), executedFeeAmount: '0',
      validTo: nowSec + 60, kind: 'sell', status: 'fulfilled', creationDate: new Date(now).toISOString(),
    });
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'halted');
    const orphanSellPos = engine.stateView().activePositions.find(p => p.status === 'attention');
    assert.ok(orphanSellPos, '孤儿已成交 sell_apx 必须创建 attention 持仓');
    assert.equal(orphanSellPos!.apxSoldRaw, sellApxRaw.toString());
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('待人工核对')));
    await engine.dismissPosition({ requestId: 'dismiss-orphan-sell', positionId: orphanSellPos!.id }, 's1');
    await engine.start({ requestId: 'clear-halt-2', mode: 'observe', expectedRevision: 1 }, 's1');
    await engine.stop({ requestId: 'clear-halt-2-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.recoverOnBoot(new AbortController().signal);
    assert.equal(engine.stateView().status, 'stopped', '核销孤儿 sell_apx 后复跑 recoverOnBoot 不再反复停机');

    // 4) [P2] HTTP exactKeys、uint256 溢出、畸形 orderUid 均须返回 400（不得 500/502）
    const readTokens = createReadTokens({ dir });
    const server = createExecutorServer({
      executor: harness.ex,
      accessToken: 'apyx-r2-login',
      readTokens,
      moduleHttp: registerModuleHttp([apyxHttp({
        view: () => snap,
        history: range => ({ range, from: 0, to: 1, generatedAt: 1, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
        refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
        exec: engine,
      })]),
      tradeRequests: { apyx: apyxTradeRequests(engine) },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const loginRes = await fetch(`${base}/login?token=apyx-r2-login`, { redirect: 'manual' });
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      const resetExtra = await fetch(`${base}/api/apyx/exec/wallet/reset`, {
        method: 'POST', headers, body: JSON.stringify({ confirm: world.vaultAddress, extra: 1 }),
      });
      assert.equal(resetExtra.status, 400, '/wallet/reset 传多余键必须返回 400');

      const calldataExtra = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'pause', bogus: true }),
      });
      assert.equal(calldataExtra.status, 400, '/vault/owner-calldata 传多余键必须返回 400');

      const overflowWei = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'withdrawETH', to: ownerAddr, amountWei: (1n << 256n).toString() }),
      });
      assert.equal(overflowWei.status, 400, 'withdrawETH >= 2^256 必须返回 400 而非 500');

      const overflowToken = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'withdrawToken', tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amountRaw: (1n << 256n).toString() }),
      });
      assert.equal(overflowToken.status, 400, 'withdrawToken >= 2^256 必须返回 400 而非 500');

      const badCalldataUid = await fetch(`${base}/api/apyx/exec/vault/owner-calldata`, {
        method: 'POST', headers,
        body: JSON.stringify({ action: 'invalidateCowOrders', orderUids: ['0x1234'] }),
      });
      assert.equal(badCalldataUid.status, 400, 'owner-calldata 畸形 orderUid 必须返回 400');

      const badInvRes = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/invalidate-orders`, {
        method: 'POST', headers,
        body: JSON.stringify({
          requestId: '44444444-4444-4444-8444-444444444444',
          confirmWallet: world.vaultAddress,
          mode: 'orders',
          orderUids: ['0xbaduid'],
        }),
      });
      assert.equal(badInvRes.status, 400, '/vault/invalidate-orders 畸形 orderUid 必须返回 400 而非 502');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      harness.dispose();
    }

    // 5) [P1] submitWork await postOrder 期间并发 emergencyCancel -> 失败不得覆盖 canceling 与 cancelRequestedAt
    await engine.recoverOnBoot(new AbortController().signal);
    await engine.start({
      requestId: 'r2-live-1', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    blockPostOrder = true;
    const tickRaceP = engine.tick();
    await new Promise(r => setTimeout(r, 25));
    const preparedOrder = engine.store.listTrackingCowOrders('live')[0]!;
    assert.ok(preparedOrder && preparedOrder.status === 'prepared');
    await engine.emergencyCancel({ requestId: 'r2-emg-race' }, 's1');
    const afterEmergency = engine.store.getCowOrder(preparedOrder.orderUid)!;
    assert.equal(afterEmergency.status, 'canceling');
    const savedCancelAt = afterEmergency.cancelRequestedAt;
    assert.ok(savedCancelAt !== null);

    // 释放并发中的 postOrder 并注入 400 拒绝：绝不能把 canceling/cancelRequestedAt 改回 rejected
    blockPostOrder = false;
    failPostOrderAfterRelease = new Error('late rejection should not overwrite canceling');
    releasePostOrder();
    await tickRaceP;
    const afterLateFail = engine.store.getCowOrder(preparedOrder.orderUid)!;
    assert.equal(afterLateFail.status, 'canceling', 'submitWork catch 不得覆盖已转入 canceling 的订单');
    assert.equal(afterLateFail.cancelRequestedAt, savedCancelAt, 'submitWork catch 不得清空 cancelRequestedAt');

    // 先收敛掉该 in-flight vault tx 与订单以便测试后续并发锁与 mempool 丢弃
    await world.minePending();
    await engine.tick();
    now += 1000;
    await engine.tick();

    // 重新切入 live running 验证 vaultEmergencyPause 节点拒收不改 status='halted'，且并发锁防撞 nonce
    await engine.start({
      requestId: 'r2-live-2', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    rejectBroadcastOnce = true;
    await assert.rejects(
      engine.vaultEmergencyPause({ requestId: 'r2-vault-pause-reject', confirmWallet: world.vaultAddress }, 's1'),
      /拒绝|tx_rejected|insufficient funds/,
    );
    assert.equal(engine.stateView().status, 'running', 'vaultEmergencyPause 节点拒收未上链时绝不得误改 status=halted');

    // 6) [P1] tick 撤单与 vaultEmergencyPause 严格互斥不撞 nonce
    const stuckUid = `0x${'78'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 300).toString(16).padStart(8, '0')}`;
    engine.store.insertCowOrder({
      orderUid: stuckUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: '500000000', buyAmountRaw: (550n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec + 300, status: 'canceling',
      createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    const callsBeforeLock = world.broadcastVaultCalls.length;
    slowNextNonceMs = 40;
    const lockTickP = engine.tick();
    await new Promise(r => setTimeout(r, 10));
    const emgPauseConcurrent = engine.vaultEmergencyPause({
      requestId: 'r2-vault-pause-conc', confirmWallet: world.vaultAddress,
    }, 's1');
    const emgErr = await emgPauseConcurrent.then(() => null, (e: unknown) => e);
    await lockTickP;
    assert.ok(emgErr, '并发进入 vaultTxQueue 后发现已有在途 invalidate tx 须拒绝 vaultEmergencyPause 防撞 nonce');
    assert.equal(world.broadcastVaultCalls.length, callsBeforeLock + 1, '互斥锁保证仅发出 1 笔链上风控交易');
    assert.equal(engine.stateView().status, 'running', '并发冲突被拒后不得改写 status=halted');

    // 清理：让这笔 in-flight vault tx 打包，停止会话并打包 stop 触发的全撤交易，再验证 mempool 丢弃收敛
    const pendingV = engine.store.listPendingVaultTxs()[0]!;
    assert.ok(pendingV);
    await world.minePending();
    await engine.tick();
    await engine.stop({ requestId: 'r2-stop-before-reset', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await world.minePending();
    await engine.tick();

    const ghostTxHash = '0x' + 'ee'.repeat(32);
    engine.store.insertVaultTx({
      txHash: ghostTxHash, vaultAddress: world.vaultAddress, operatorAddress: opAddr,
      kind: 'invalidate_orders', orderUids: [], nonce: 99,
      gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
      status: 'prepared', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: 'ghost-prepared',
    });
    const ghostSentHash = '0x' + 'ed'.repeat(32);
    engine.store.insertVaultTx({
      txHash: ghostSentHash, vaultAddress: world.vaultAddress, operatorAddress: opAddr,
      kind: 'bump_epoch', orderUids: [], nonce: 101,
      gasLimit: '100000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: 'ghost-sent',
    });
    const ghostApproveHash = '0x' + 'ef'.repeat(32);
    engine.store.insertApproveTx({
      txHash: ghostApproveHash, owner: opAddr, token: 'USDC', spender: COW_CONTRACTS.vaultRelayer.toLowerCase(),
      amountRaw: '1000000', nonce: 100, gasLimit: '60000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '120000000000000',
      status: 'prepared', blockNumber: null, blockHash: null, createdAt: now, updatedAt: now, error: null,
    });
    now += 35_000;
    await engine.tick();
    assert.equal(engine.store.listPendingApproveTxs().length, 0, '超过 30s 且 mempool=null 的 prepared approve tx 须自动收敛 replaced');
    const pendingAfter35s = engine.store.listPendingVaultTxs();
    assert.equal(pendingAfter35s.length, 1, '35s 时 prepared ghost 须已收敛 replaced，仅剩 sent ghost 待满 120s');
    assert.equal(pendingAfter35s[0]!.txHash, ghostSentHash);
    now += 90_000;
    await engine.tick();
    assert.equal(engine.store.listPendingVaultTxs().length, 0, '超过 120s 且 mempool=null 的 sent Vault tx 须自动收敛 replaced');

    // 7) [P3] onchainWallet === null 时失败不得设阈值 '0' 让 1 wei 解锁，且 status='running' tick 即使不进时钟也须强刷钱包状态
    await engine.resetWallet({ confirm: world.vaultAddress });
    hideVaultBalance = true;
    await engine.setupWallet({ mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress });
    assert.equal(engine.stateView().wallet.onchain, null, '验证 onchainWallet 初始为空');
    await engine.recoverOnBoot(new AbortController().signal);
    await world.setOperatorEthWei(0n);
    hideVaultBalance = false;
    // 用带临时断连的 RPC：planVaultOperatorTx 抛错后 refreshWalletOnchainState 仍维持 onchainWallet=null，从而走入 fallback 阈值分支
    const fakeNoBalOrderUid = `0x${'9a'.repeat(32)}${world.vaultAddress.slice(2)}${(nowSec + 400).toString(16).padStart(8, '0')}`;
    engine.store.insertCowOrder({
      orderUid: fakeNoBalOrderUid, mode: 'live', side: 'buy_apx', tierIndex: 0, positionId: null,
      owner: world.vaultAddress, sellToken: APYX_CONTRACTS.usdc.toLowerCase(), buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: '500000000', buyAmountRaw: (550n * 10n ** 18n).toString(), executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
      limitPriceUsd: 0.909, anchorCrAtCreate: 0.99, discountPct: 8, validTo: nowSec + 400, status: 'canceling',
      createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
      walletMode: 'vault', vaultAddress: world.vaultAddress, signingScheme: 'eip1271', operatorAddress: opAddr, vaultEpoch: '1',
    });
    hideVaultBalance = true;
    await (engine as unknown as {
      executeVaultOperatorTx: (a: { kind: 'emergency_pause' }, o: { reason: string; signal: AbortSignal; throwOnError?: boolean }) => Promise<unknown>;
    }).executeVaultOperatorTx({ kind: 'emergency_pause' }, { reason: 'test', signal: new AbortController().signal, throwOnError: false }).catch(() => undefined);
    (engine as unknown as { handleVaultTxFailure: (e: unknown, k: 'emergency_pause') => string }).handleVaultTxFailure(
      new Error('insufficient funds for gas'), 'emergency_pause',
    );
    // 先仅打 1 wei（<< minEthGas），绝不可解除冻结
    hideVaultBalance = false;
    await world.setOperatorEthWei(1n);
    await engine.tick(); // 同一时钟 now 未推进 >= 15s，且强制刷新应读到 ethWei=1 并继续保持 blocker
    assert.ok(engine.stateView().liveBlockers.some(b => b.includes('撤单因 Operator ETH')), '1 wei 尘埃绝不得解除 Vault ETH 失败冻结');
    // 补足 1 ETH 后同时间戳跑一拍即可强刷并解除该失败冻结
    await world.setOperatorEthWei(10n ** 18n);
    await engine.tick();
    assert.equal(engine.stateView().liveBlockers.some(b => b.includes('撤单因 Operator ETH')), false, '补充足额 ETH 后 fail-state tick 不等 15s 应立即强刷并解除冻结');

    // 验证 status='running' 时即使不推进时钟 (< WALLET_STATE_POLL_MS) 也强制刷新钱包链上余额
    engine.store.updateCowOrder({ ...engine.store.getCowOrder(fakeNoBalOrderUid)!, status: 'canceled', updatedAt: now });
    await engine.start({
      requestId: 'r2-live-poll', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await world.setOperatorEthWei(5n * 10n ** 17n);
    await engine.tick();
    assert.equal(engine.stateView().wallet.onchain?.ethWei, (5n * 10n ** 17n).toString(), 'status=running 时 tick 须绕过 15s 缓存强刷链上余额');
  } finally {
    releasePostOrder();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Red Team R3 回归：walletEpoch 代际隔离防止在途 runRecoverOnBoot / refreshWalletOnchainState 回写已更换/移除钱包', async () => {
  const OWNER_PK = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OP_PK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const ownerAddr = new Wallet(OWNER_PK).address.toLowerCase();
  const opAddr = new Wallet(OP_PK).address.toLowerCase();
  let now = 1_800_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const world = await createVmVaultWorld({ ownerAddr, operatorAddr: opAddr, nowSec });
  const dir = mkdtempSync(join(tmpdir(), 'apyx-r3-epoch-'));
  const snap = makeSnapshot({ now, cappedCr: 0.99, curveSell: 0.95, curveBuy: 0.955 });
  const cow = makeFakeCow();
  const listAccountOrdersAddrs: string[] = [];
  let failNextCowList = false;
  const heldCowLists = new Map<string, Promise<void>>();
  const releaseCowLists = new Map<string, (err?: Error) => void>();
  const holdNextCowList = (addr: string) => {
    const key = addr.toLowerCase();
    heldCowLists.set(key, new Promise<void>((resolve, reject) => {
      releaseCowLists.set(key, (err?: Error) => {
        heldCowLists.delete(key);
        releaseCowLists.delete(key);
        if (err) reject(err);
        else resolve();
      });
    }));
  };

  let pauseQuery = false;
  let releaseQuery: () => void = () => {};
  const bnState = { now: () => now, bid: '100.00', ask: '100.10', shortQty: '0' };
  const fakeBn = makeFakeBinance(bnState);
  const bnWrapped: VenueConnector = {
    ...fakeBn.connector,
    async query(binding, order) {
      if (pauseQuery) {
        await new Promise<void>(resolve => { releaseQuery = resolve; });
      }
      return {
        clientOrderId: order.clientOrderId,
        remoteId: 'bn-stale-1',
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        filledQuantity: order.quantity,
        averagePrice: '100.00',
        status: 'filled',
        terminal: true,
        updatedAt: now,
      };
    },
  };

  let deferRpcOutcome: { ok: boolean; err?: Error } | null = null;
  let holdNextBalance = false;
  let resolveHeldBalance: (outcome: { ok: boolean; err?: Error }) => void = () => {};
  const rpcWrapped: RpcClient = {
    async request(method, params, timeoutMs) {
      return world.rpc.request(method, params, timeoutMs);
    },
    async batch(calls, timeoutMs) {
      if (holdNextBalance && calls.some(c => c.method === 'eth_getBalance')) {
        holdNextBalance = false;
        deferRpcOutcome = await new Promise<{ ok: boolean; err?: Error }>(resolve => { resolveHeldBalance = resolve; });
        if (!deferRpcOutcome.ok) throw deferRpcOutcome.err ?? new Error('stale rpc error');
      }
      return world.rpc.batch(calls, timeoutMs);
    },
  };

  const cowWrapped: CowClient = {
    postOrder: (payload, uid, signal) => cow.client.postOrder(payload, uid, signal),
    getOrder: (uid, signal) => cow.client.getOrder(uid, signal),
    async listAccountOrders(addr, opts, signal) {
      const addrLower = addr.toLowerCase();
      listAccountOrdersAddrs.push(addrLower);
      const waitP = heldCowLists.get(addrLower);
      if (waitP) await waitP;
      if (failNextCowList) {
        failNextCowList = false;
        throw new Error('cow temporary unreachable');
      }
      return cow.client.listAccountOrders(addr, opts, signal);
    },
    cancelOrders: (payload, signal) => cow.client.cancelOrders(payload, signal),
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bnWrapped,
    binanceBinding: BINANCE_BINDING,
    cowClient: cowWrapped,
    createRpcClient: () => rpcWrapped,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  try {
    // 1) 在途 runRecoverOnBoot 挂起期间完成 setupWallet：旧恢复完成后 bootRecovered 仍须为 false，且 start('live') 必须重跑针对新钱包的 recoverOnBoot
    const closedPosId = 'epoch-closed-pos-1';
    engine.store.insertPosition({
      id: closedPosId, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'closed', apxQtyRaw: (100n * 10n ** 18n).toString(), apxSoldRaw: (100n * 10n ** 18n).toString(),
      entryUsdcRaw: '90000000', exitUsdcRaw: '95000000', entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.95,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '0.8', hedgedStrcQty: '0.8', unwoundStrcQty: '0.8',
      hedgeAvgPrice: '100', unwindAvgPrice: '100', hedgeFeeUsd: 0.1, realizedPnlUsd: 4.9,
      openedAt: now - 10_000, closedAt: now - 5_000, updatedAt: now - 5_000, attentionReason: null,
    });
    engine.store.insertHedge({
      clientOrderId: 'hedge-stale-epoch-1', positionId: closedPosId, mode: 'live', role: 'hedge', attempt: 1,
      symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: '0.8', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: 'bn-stale-1',
      sentAt: now - 8_000, ackAt: null, error: null,
    });

    pauseQuery = true;
    const staleRecoverP = (engine as unknown as {
      runRecoverOnBoot: (signal: AbortSignal) => Promise<void>;
    }).runRecoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });
    pauseQuery = false;
    releaseQuery();
    await staleRecoverP;

    assert.equal(engine.stateView().bootRecovered, false, '旧代次 runRecoverOnBoot 结束绝不得把新钱包 bootRecovered 置为 true');
    failNextCowList = true;
    await assert.rejects(
      engine.start({
        requestId: 'r3-live-must-recover', mode: 'live', expectedRevision: 1,
        confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 's1'),
      /冷启动核对尚未完成/,
      'start(live) 必须针对新钱包重跑 recoverOnBoot（新 walletEpoch）而非跳过',
    );
    assert.ok(listAccountOrdersAddrs.includes(world.vaultAddress), '新一轮 recoverOnBoot 必须查询新 Vault 地址挂单');

    await engine.start({
      requestId: 'r3-live-pass', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    assert.equal(engine.stateView().bootRecovered, true);
    await engine.stop({ requestId: 'r3-live-stop', expectedSessionId: engine.stateView().sessionId! }, 's1');

    // 2A) 在途 refreshWalletOnchainState 挂起期间执行 resetWallet：旧 RPC 晚到成功绝不得写回 onchainWallet / onchainVault
    holdNextBalance = true;
    const staleRefreshOkP = (engine as unknown as {
      refreshWalletOnchainState: (signal: AbortSignal, force: boolean) => Promise<void>;
    }).refreshWalletOnchainState(new AbortController().signal, true);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: world.vaultAddress });
    resolveHeldBalance({ ok: true });
    await staleRefreshOkP;

    assert.equal(engine.stateView().wallet.configured, false);
    assert.equal(engine.stateView().wallet.onchain, null, 'resetWallet 后旧 RPC 晚到成功绝不得写回 onchainWallet');
    assert.equal(engine.stateView().wallet.vault, null, 'resetWallet 后旧 RPC 晚到成功绝不得写回 onchainVault');
    assert.equal(engine.stateView().wallet.onchainError, null);

    // 2B) recoverOnBoot 等待方遇到 setupWallet 变更 walletEpoch 后应自动按新代次重跑收敛；随后 updateWalletRpc 后旧 RPC 晚到抛错绝不得污染 onchainError
    engine.store.insertHedge({
      clientOrderId: 'hedge-stale-epoch-2', positionId: closedPosId, mode: 'live', role: 'hedge', attempt: 1,
      symbol: 'STRCUSDT', side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC', limitPrice: '100',
      qty: '0.8', filledQty: '0', avgPrice: null, feeUsd: null, status: 'inflight', remoteId: 'bn-stale-2',
      sentAt: now - 4_000, ackAt: null, error: null,
    });
    const listCountBeforeConverge = listAccountOrdersAddrs.length;
    pauseQuery = true;
    const recConvergeP = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));
    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });
    pauseQuery = false;
    releaseQuery();
    await recConvergeP;
    assert.equal(engine.stateView().bootRecovered, true, 'recoverOnBoot 等待方跨 walletEpoch 变更后必须自动按新代次重跑收敛');
    assert.ok(listAccountOrdersAddrs.length > listCountBeforeConverge, '跨代次收敛后必须重查新 Vault 远端挂单');
    holdNextBalance = true;
    const staleRefreshErrP = (engine as unknown as {
      refreshWalletOnchainState: (signal: AbortSignal, force: boolean) => Promise<void>;
    }).refreshWalletOnchainState(new AbortController().signal, true);
    await new Promise(r => setTimeout(r, 20));

    await engine.updateWalletRpc({ rpcUrl: 'https://eth.llamarpc.com' });
    resolveHeldBalance({ ok: false, err: new Error('stale rpc timeout 504') });
    await staleRefreshErrP;

    assert.equal(engine.stateView().wallet.onchainError, null, '旧代次 refreshWalletOnchainState 晚到报错绝不得覆盖新 RPC 状态');
    assert.ok(engine.stateView().wallet.onchain !== null, '新 RPC 已成功读取的 onchain 状态必须保持 intact');
    assert.ok(engine.stateView().wallet.vault !== null);

    // 3) 双调用方接力分支（bootRecoveryPromise !== p）：p1(old) 先挂起 -> setupWallet(new) -> p2=start(live) 发起 epoch=new -> 释放 p1 等 p2 -> p2 成功/失败后 p1 均直接 break 不重复运行
    await engine.resetWallet({ confirm: world.vaultAddress });
    const runRecoverEpochs: number[] = [];
    const engineInternal = engine as unknown as {
      walletEpoch: number;
      runRecoverOnBoot: (s: AbortSignal, e?: number) => Promise<void>;
    };
    const origRunRecover = engineInternal.runRecoverOnBoot.bind(engine);
    engineInternal.runRecoverOnBoot = async (s, e) => {
      runRecoverEpochs.push(e ?? engineInternal.walletEpoch);
      return origRunRecover(s, e);
    };

    // 3A) p2 在新代次成功：p1 等待 p2 完成后直接 break，绝不在实盘运行后复跑 epoch=new 覆盖 bootRecovered
    await engine.setupWallet({ privateKey: OTHER_PK });
    const e1 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p1 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });
    const e2 = engineInternal.walletEpoch;
    const vaultListStartA = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p2 = engine.start({
      requestId: 'r4-handoff-ok', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    releaseCowLists.get(OTHER_ADDR)?.();
    await new Promise(r => setTimeout(r, 20));
    releaseCowLists.get(world.vaultAddress)?.();
    await Promise.all([p1, p2]);

    assert.equal(engine.stateView().bootRecovered, true);
    assert.equal(engine.stateView().status, 'running');
    assert.deepEqual(runRecoverEpochs, [e1, e2], '双调用方接力成功后 runRecoverOnBoot 只能执行 [oldEpoch, newEpoch] 各 1 次');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartA,
      1,
      '接力成功后不得对新 Vault 重复发第 2 次 listAccountOrders',
    );

    // 3B) p2 在新代次失败：p1 唤醒见 walletEpoch === awaitedEpoch 同样直接 break，绝不无意义重撞同一失败
    await engine.stop({ requestId: 'r4-stop-before-3b', expectedSessionId: engine.stateView().sessionId! }, 's1');
    await engine.resetWallet({ confirm: world.vaultAddress });
    runRecoverEpochs.length = 0;

    await engine.setupWallet({ privateKey: OTHER_PK });
    const e3 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p3 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });
    const e4 = engineInternal.walletEpoch;
    const vaultListStartB = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p4 = engine.start({
      requestId: 'r4-handoff-fail', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    releaseCowLists.get(OTHER_ADDR)?.();
    await new Promise(r => setTimeout(r, 20));
    releaseCowLists.get(world.vaultAddress)?.(new Error('cow 503 during handoff'));

    await assert.rejects(p4, /冷启动核对尚未完成/);
    await p3;

    assert.equal(engine.stateView().bootRecovered, false);
    assert.deepEqual(runRecoverEpochs, [e3, e4], '双调用方接力失败后 p1 唤醒也必须直接 break，绝不重复触发 e4');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartB,
      1,
      '接力失败后不得对新 Vault 重复发第 2 次 listAccountOrders',
    );

    // 3C) 已中止信号调用 recoverOnBoot 不得悬置 bootRecoveryPromise；且 mode='live' && !bootRecovered 时 runTick 必须直接拦截返回
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    await engine.recoverOnBoot(abortedCtrl.signal);
    assert.equal((engineInternal as unknown as { bootRecoveryPromise: unknown }).bootRecoveryPromise, null, 'aborted 信号不得留下悬置 bootRecoveryPromise');

    // 3B 后引擎仍处于 mode='live'、bootRecovered=false；注入 CoW 失败，tick() 须在 runTick 兜底拦截返回而不发挂单或误标 bootRecovered
    assert.equal(engine.stateView().mode, 'live');
    assert.equal(engine.stateView().bootRecovered, false);
    const postsBeforeBlockedTick = cow.postCalls;
    failNextCowList = true;
    await engine.tick();
    assert.equal(engine.stateView().bootRecovered, false);
    assert.equal(cow.postCalls, postsBeforeBlockedTick, 'mode=live 且 !bootRecovered 时 runTick 必须早退拦截');

    // 3D) 错序失败：新代次 p6 在旧代次 p5 醒来前先失败并清空 bootRecoveryPromise，lastAttemptedRecoveryEpoch 须阻止 p5 醒来后重跑 e6
    await engine.resetWallet({ confirm: world.vaultAddress });
    runRecoverEpochs.length = 0;
    await engine.setupWallet({ privateKey: OTHER_PK });
    const e5 = engineInternal.walletEpoch;
    holdNextCowList(OTHER_ADDR);
    const p5 = engine.recoverOnBoot(new AbortController().signal);
    await new Promise(r => setTimeout(r, 20));

    await engine.resetWallet({ confirm: OTHER_ADDR });
    await engine.setupWallet({
      mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: ownerAddr,
    });
    const e6 = engineInternal.walletEpoch;
    const vaultListStartD = listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length;
    holdNextCowList(world.vaultAddress);
    const p6 = engine.start({
      requestId: 'r5-out-of-order-fail', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');
    await new Promise(r => setTimeout(r, 20));

    // 先拒绝 p6 并等其完全结束，再释放 p5：p5 见 lastAttemptedRecoveryEpoch === walletEpoch 必须直接 break
    releaseCowLists.get(world.vaultAddress)?.(new Error('cow 503 fast fail'));
    await assert.rejects(p6, /冷启动核对尚未完成/);
    releaseCowLists.get(OTHER_ADDR)?.();
    await p5;

    assert.equal(engine.stateView().bootRecovered, false);
    assert.deepEqual(runRecoverEpochs, [e5, e6], '错序失败场景下 p5 唤醒后绝不能重复跑第 2 次 e6');
    assert.equal(
      listAccountOrdersAddrs.filter(a => a === world.vaultAddress).length - vaultListStartD,
      1,
      '错序失败下新 Vault listAccountOrders 也只允许调用 1 次',
    );
  } finally {
    pauseQuery = false;
    releaseQuery();
    resolveHeldBalance({ ok: true });
    for (const rel of [...releaseCowLists.values()]) rel();
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ApyxCowVault 一键部署原语：CREATE 地址、白名单二次硬锁与人类可读 Owner Calldata 校验', () => {
  const opPk = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const opAddr = new Wallet(opPk).address.toLowerCase();
  const ownerAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const vaultAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  for (const nonce of [0, 1, 7, 128, 4096]) {
    assert.equal(
      computeCreateAddress(opAddr, nonce),
      getCreateAddress({ from: opAddr, nonce }).toLowerCase(),
      `nonce=${nonce} CREATE 地址须与 ethers 逐字节一致`,
    );
  }

  const validData = encodeVaultDeploymentData(ownerAddr, opAddr, DEFAULT_VAULT_GUARD_CONFIG);
  const expectedAddr = computeCreateAddress(opAddr, 3);
  const basePlan = {
    operatorAddress: opAddr,
    expectedOwner: ownerAddr,
    expectedVaultAddress: expectedAddr,
    guardConfig: DEFAULT_VAULT_GUARD_CONFIG,
    nonce: 3,
    gasLimit: '4200000',
    maxFeePerGas: '5000000000',
    maxPriorityFeePerGas: '1500000000',
    worstFeeWei: (4_200_000n * 5_000_000_000n).toString(),
    balanceWei: (10n ** 18n).toString(),
    tx: {
      chainId: 1n,
      nonce: 3n,
      maxPriorityFeePerGas: 1_500_000_000n,
      maxFeePerGas: 5_000_000_000n,
      gasLimit: 4_200_000n,
      to: null,
      value: 0n,
      data: validData,
    },
  };

  const signed = signVaultDeployment(basePlan, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG);
  const parsed = Transaction.from(signed.raw);
  assert.equal(parsed.to, null);
  assert.equal(parsed.value, 0n);
  assert.equal(parsed.chainId, 1n);
  assert.equal(parsed.from?.toLowerCase(), opAddr);

  // 二次白名单篡改拦截：to 非 null / value 非 0 / chainId 非 1 / data 篡改 / gas 超限 / fee 超限
  assert.throws(() => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, to: ownerAddr } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /to 必须为 null/);
  assert.throws(() => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, value: 1n } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /value 必须为 0/);
  assert.throws(() => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, chainId: 8453n } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /以太坊主网/);
  assert.throws(() => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, data: `${validData.slice(0, -2)}ff` } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /字节码及参数不一致/);
  const overGas = MAX_VAULT_DEPLOY_GAS_LIMIT + 1n;
  assert.throws(
    () => signVaultDeployment({ ...basePlan, gasLimit: overGas.toString(), tx: { ...basePlan.tx, gasLimit: overGas } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG),
    /Gas 上限超界/,
  );
  const overFee = (MAX_VAULT_DEPLOY_FEE_WEI / 4_200_000n) + 10n;
  assert.throws(
    () => signVaultDeployment({ ...basePlan, maxFeePerGas: overFee.toString(), tx: { ...basePlan.tx, maxFeePerGas: overFee } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG),
    /0\.25 ETH/,
  );
  assert.throws(
    () => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, gasLimit: 4_100_000n } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG),
    /费用字段与交易字段不一致/,
  );

  // 人类可读 Owner Calldata：depositUsdc / withdrawToken(amount) / withdrawETH(amountEth)
  const usdcIface = new Interface(['function transfer(address to, uint256 amount)']);
  const dep = buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1234.56' });
  assert.equal(dep.to, APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(dep.data, usdcIface.encodeFunctionData('transfer', [vaultAddr, 1_234_560_000n]).toLowerCase());
  assert.throws(() => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '0' }), /大于 0/);

  const wUsdc = buildVaultOwnerCalldata({
    action: 'withdrawToken',
    vaultAddress: vaultAddr,
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amount: '250.5',
  });
  const wUsdcRaw = buildVaultOwnerCalldata({
    action: 'withdrawToken',
    vaultAddress: vaultAddr,
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '250500000',
  });
  assert.equal(wUsdc.data, wUsdcRaw.data);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'withdrawToken',
    vaultAddress: vaultAddr,
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amount: '10',
    amountRaw: '10000000',
  }), /不能同时传入/);
  assert.throws(() => buildVaultOwnerCalldata({
    action: 'withdrawToken',
    vaultAddress: vaultAddr,
    tokenAddress: '0x1234567890123456789012345678901234567890',
    to: ownerAddr,
    amount: '10',
  }), /请传入最小单位整数/);

  const wEth = buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountEth: '0.125' });
  const wEthRaw = buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountWei: '125000000000000000' });
  assert.equal(wEth.data, wEthRaw.data);
  assert.throws(() => buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: vaultAddr, to: ownerAddr, amountEth: '0.1', amountWei: '1' }), /不能同时传入/);
});

test('ApyxCowVault 一键部署状态机：暂存/互斥/拒收/超时保底/5分钟加价重发/自动转正/历史沿用/浏览器钱包直采/回执鉴权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-apyx-vault-deploy-'));
  let now = 1_800_000_000_000;
  const opPk = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const opAddr = new Wallet(opPk).address.toLowerCase();
  const ownerAddr = '0xcccccccccccccccccccccccccccccccccccccccc';
  const externalOtherAddr = '0xdddddddddddddddddddddddddddddddddddddddd';
  const zeroAddr = '0x0000000000000000000000000000000000000000';
  const coder = AbiCoder.defaultAbiCoder();

  let chainIdHex = '0x1';
  let opBalanceWei = 200_000_000_000_000_000n;
  let opNonce = 2;
  let blockNum = 25_100_000;
  let failHistoryScan = false;
  let broadcastMode: 'ok' | 'reject' | 'timeout' = 'ok';
  const broadcastedTxs: { raw: string; hash: string; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[] = [];
  const deployedContracts = new Map<string, { owner: string; operator: string; paused: boolean }>();

  const makeMockRpc = (): RpcClient => {
    const handle = (method: string, params: readonly unknown[]): unknown => {
      const blockSec = Math.floor(now / 1000);
      if (method === 'eth_chainId') return chainIdHex;
      if (method === 'eth_getBlockByNumber') {
        return { number: `0x${blockNum.toString(16)}`, timestamp: `0x${blockSec.toString(16)}`, baseFeePerGas: '0x3b9aca00', hash: `0x${'ab'.repeat(32)}` };
      }
      if (method === 'eth_getBalance') {
        const addr = String(params[0] ?? '').toLowerCase();
        return addr === opAddr ? `0x${opBalanceWei.toString(16)}` : '0x0';
      }
      if (method === 'eth_getTransactionCount') {
        return `0x${opNonce.toString(16)}`;
      }
      if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
      if (method === 'eth_estimateGas') {
        if (opBalanceWei < 5_000_000_000_000_000n) throw new RpcError(-32000, 'insufficient funds for gas', undefined);
        return `0x${(3_400_000n).toString(16)}`;
      }
      if (method === 'eth_getCode') {
        if (failHistoryScan) throw new RpcError(-32000, 'transient rpc timeout', undefined);
        const addr = String(params[0] ?? '').toLowerCase();
        return deployedContracts.has(addr) ? VAULT_RUNTIME_CODE : '0x';
      }
      if (method === 'eth_call') {
        const callObj = params[0] as { to: string; data: string };
        const to = callObj.to.toLowerCase();
        const st = deployedContracts.get(to);
        if (st) {
          const g = DEFAULT_VAULT_GUARD_CONFIG;
          return coder.encode(
            ['address', 'address', 'address', 'bool', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'bool', 'uint256', 'uint16'],
            [st.owner, zeroAddr, st.operator, st.paused, 1n, g.minOracleCr, g.maxOracleCr, g.maxOracleStaleSec, g.ownerMaxBuyPrice, g.minBuyDiscountBps, g.maxOrderDuration, g.allowSellOrders, g.ownerMinSellPrice, g.minSellCrRatioBps],
          );
        }
        if (to === APYX_CONTRACTS.crOracle.toLowerCase()) {
          const rid = (1n << 64n) | 10n;
          return coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [rid, 99_000_000n, BigInt(blockSec - 60), BigInt(blockSec - 30), rid]);
        }
        return coder.encode(['uint256'], [0n]);
      }
      if (method === 'eth_sendRawTransaction') {
        if (broadcastMode === 'reject') throw new RpcError(-32000, 'insufficient funds for gas * price + value', undefined);
        if (broadcastMode === 'timeout') throw new Error('socket hang up');
        const raw = String(params[0] ?? '');
        const tx = Transaction.from(raw);
        const hash = (tx.hash ?? `0x${'12'.repeat(32)}`).toLowerCase();
        broadcastedTxs.push({
          raw,
          hash,
          nonce: tx.nonce,
          maxFeePerGas: tx.maxFeePerGas ?? 0n,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n,
        });
        return hash;
      }
      return '0x0';
    };
    return {
      async request(method, params) { return handle(method, params); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          try { return { ok: true as const, result: handle(c.method, c.params) }; }
          catch (err) {
            return {
              ok: false as const,
              error: err instanceof RpcError ? err : new RpcError(-32000, err instanceof Error ? err.message : String(err), undefined),
            };
          }
        });
      },
    };
  };

  const mockCow: CowClient = {
    async postOrder() { return '0x00'; },
    async getOrder() { return null; },
    async listAccountOrders() { return []; },
    async cancelOrders() {},
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now }),
    otherWallets: () => [externalOtherAddr],
    cowClient: mockCow,
    createRpcClient: () => makeMockRpc(),
    now: () => now,
    log: () => {},
  });

  try {
    // 1) 暂存：拒绝 owner===operator、拒绝跨模块冲突、暂存后 walletAddress() 暴露互斥且 configured 仍为 false
    await assert.rejects(
      engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: opAddr }),
      /不能与 Operator 热钱包为同一地址/,
    );
    const collidingDir = mkdtempSync(join(tmpdir(), 'tp-apyx-collide-'));
    const collidingEngine = new ApyxExecEngine({
      dataDir: collidingDir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      otherWallets: () => [opAddr],
      cowClient: mockCow,
      createRpcClient: () => makeMockRpc(),
      now: () => now,
      log: () => {},
    });
    try {
      await assert.rejects(
        collidingEngine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr }),
        /已在本平台/,
      );
    } finally {
      await collidingEngine.drain();
      rmSync(collidingDir, { recursive: true, force: true });
    }

    const stagedView = await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    assert.equal(stagedView.wallet.configured, false);
    assert.equal(stagedView.wallet.vaultSetup?.stage, 'staged');
    assert.equal(stagedView.wallet.vaultSetup?.operatorAddress, opAddr);
    assert.equal(stagedView.wallet.vaultSetup?.expectedOwner, ownerAddr);
    assert.equal(stagedView.wallet.vaultSetup?.gasEstimated, true);
    assert.equal(engine.walletAddress(), opAddr, '暂存期间 walletAddress() 须暴露给全平台跨模块互斥检查');
    assert.equal(engine.operatorAddress(), null, '暂存期间 operatorAddress() 须维持 null 防止交易执行面误用');
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), true);
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false);

    // 2) 错链 / 低余额 / 扫描读不全 fail-closed 拦截
    chainIdHex = '0x2105';
    await assert.rejects(engine.deployVault({ requestId: 'd-wrong-chain', confirmOperator: opAddr }, 's1'), /以太坊主网/);
    chainIdHex = '0x1';

    opBalanceWei = 1000n;
    await assert.rejects(engine.deployVault({ requestId: 'd-low-eth', confirmOperator: opAddr }, 's1'), /余额不足/);
    opBalanceWei = 200_000_000_000_000_000n;

    failHistoryScan = true;
    await assert.rejects(engine.deployVault({ requestId: 'd-scan-fail', confirmOperator: opAddr }, 's1'), /节点读取不完整/);
    failHistoryScan = false;

    // 3) 节点明拒：回滚 apyx-vault-setup.json（不留 deploy）、记录 rejected，允许换号立刻重试
    broadcastMode = 'reject';
    await assert.rejects(engine.deployVault({ requestId: 'd-reject', confirmOperator: opAddr }, 's1'), /拒绝金库部署交易/);
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'staged', '明拒后须回滚回 staged');
    assert.equal(engine.command('d-reject', 's1')?.state, 'rejected');

    // 4) 广播网络不确定：L095 保留磁盘 deploy、L204 不落盘 rejected、5 分钟内拒绝重发、满 5 分钟同 nonce 加价 >=25% 重发
    broadcastMode = 'timeout';
    const timeoutView = await engine.deployVault({ requestId: 'd-timeout', confirmOperator: opAddr }, 's1');
    assert.equal(timeoutView.wallet.vaultSetup?.stage, 'deploying');
    assert.ok(timeoutView.wallet.vaultSetup?.deployError?.includes('广播结果待核对'));
    assert.equal(engine.command('d-timeout', 's1')?.state, 'accepted', '超时后必须按 accepted 保留原编号不落 rejected');
    const firstDeploy = readApyxVaultSetup(dir)!.deploy!;
    assert.equal(firstDeploy.nonce, 2);
    const expectedVaultAddr = computeCreateAddress(opAddr, 2);
    assert.equal(firstDeploy.expectedVaultAddress, expectedVaultAddr);

    // 5 分钟冷却内拒发替换交易
    await assert.rejects(engine.deployVault({ requestId: 'd-early-retry', confirmOperator: opAddr }, 's1'), /超过 5 分钟/);

    // 推进 5 分钟后同 Nonce 加价 >= 25% 重发
    now += VAULT_DEPLOY_REDEPLOY_AFTER_MS + 1_000;
    broadcastMode = 'ok';
    const retryView = await engine.deployVault({ requestId: 'd-bump-retry', confirmOperator: opAddr }, 's1');
    assert.equal(retryView.wallet.vaultSetup?.stage, 'deploying');
    assert.equal(broadcastedTxs.length, 1);
    const bumped = broadcastedTxs[0]!;
    assert.equal(bumped.nonce, 2, '替换重发须锁定原 Nonce 保证合约地址不变');
    assert.ok(bumped.maxFeePerGas > (BigInt(firstDeploy.maxFeePerGas) * 5n) / 4n, 'maxFeePerGas 须加价 >= 25%');
    assert.ok(bumped.maxPriorityFeePerGas > (BigInt(firstDeploy.maxPriorityFeePerGas) * 5n) / 4n, 'priorityFee 须加价 >= 25%');
    assert.equal(readApyxVaultSetup(dir)!.deploy?.previous?.hash, firstDeploy.hash);

    // 5) 模拟 Nonce 已被消耗但连续 3 轮无预期字节码 → 自动收敛失败并清掉 deploy 允许重发
    opNonce = 3;
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying', '第 1 轮缺码须容忍节点延迟');
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying', '第 2 轮缺码须继续容忍');
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'staged', '连续 3 轮缺码且 Nonce 已前进须收敛失败允许重发');
    assert.ok(engine.stateView().wallet.vaultSetup?.deployError?.includes('Nonce #2'));

    // 6) 重新发起部署并模拟上链成功 → tick 自动核验转正标准 apyx-wallet.json 并删暂存文件
    const depOkView = await engine.deployVault({ requestId: 'd-final-ok', confirmOperator: opAddr }, 's1');
    const finalAddr = depOkView.wallet.vaultSetup!.deploy!.expectedVaultAddress;
    assert.equal(finalAddr, computeCreateAddress(opAddr, 3));
    deployedContracts.set(finalAddr, { owner: ownerAddr, operator: opAddr, paused: false });
    opNonce = 4;
    await engine.tick();

    const readyView = engine.stateView();
    assert.equal(readyView.wallet.configured, true, '上链核验通过须自动转正为已配置 Vault');
    assert.equal(readyView.wallet.mode, 'vault');
    assert.equal(readyView.wallet.vaultAddress, finalAddr);
    assert.equal(readyView.wallet.vaultSetup, null);
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), true);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, '转正后须删除暂存文件');
    assert.equal(existsSync(join(dir, APYX_VAULT_KNOWN_FILE)), true, '转正后须写已知金库线索文件');
    // 确认 apyx-wallet.json 保持 v0.194.0 精确白名单键（零格式破坏，可无缝回滚）
    const savedWalletJson = JSON.parse(readFileSync(join(dir, APYX_WALLET_FILE), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(savedWalletJson).sort(), ['expectedOwner', 'mode', 'operatorPrivateKey', 'vaultAddress']);

    // 7) 移除金库后再用同一 Operator + Owner 重新 stage → 自动沿用历史金库（零 Gas）
    await engine.resetWallet({ confirm: finalAddr });
    assert.equal(engine.stateView().wallet.configured, false);
    const adoptedView = await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    assert.equal(adoptedView.wallet.configured, true, '重新暂存同一 Operator+Owner 须自动沿用已部署金库');
    assert.equal(adoptedView.wallet.vaultAddress, finalAddr);

    // 8) 浏览器钱包直采通道（adoptStagedVault）、更换暂存 RPC 与暂存重置
    await engine.resetWallet({ confirm: finalAddr });
    deployedContracts.clear();
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    const rpcUpdated = await engine.updateVaultSetupRpc({ rpcUrl: 'https://eth-custom.example.com/v1' });
    assert.equal(rpcUpdated.wallet.vaultSetup?.customRpc, true);
    assert.equal(rpcUpdated.wallet.vaultSetup?.rpcHost, 'eth-custom.example.com');
    const rpcCleared = await engine.updateVaultSetupRpc({ rpcUrl: null });
    assert.equal(rpcCleared.wallet.vaultSetup?.customRpc, false);

    // 取消暂存并重新录入
    await assert.rejects(engine.resetVaultSetup({ confirm: ownerAddr }), /不一致/);
    const clearedStage = await engine.resetVaultSetup({ confirm: opAddr });
    assert.equal(clearedStage.wallet.vaultSetup, null);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false);
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });

    const browserVaultAddr = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    await assert.rejects(
      engine.adoptStagedVault({ vaultAddress: browserVaultAddr, confirmOperator: opAddr }),
      /尚未部署合约代码|尚未检测到标准 ApyxCowVault/,
    );
    deployedContracts.set(browserVaultAddr, { owner: externalOtherAddr, operator: opAddr, paused: false });
    await assert.rejects(
      engine.adoptStagedVault({ vaultAddress: browserVaultAddr, confirmOperator: opAddr }),
      /不一致/,
    );
    deployedContracts.set(browserVaultAddr, { owner: ownerAddr, operator: opAddr, paused: false });
    const browserAdopted = await engine.adoptStagedVault({ vaultAddress: browserVaultAddr, confirmOperator: opAddr });
    assert.equal(browserAdopted.wallet.configured, true);
    assert.equal(browserAdopted.wallet.vaultAddress, browserVaultAddr);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false);

    // 9) 崩溃恢复：若两文件并存（写完 apyx-wallet.json 后尚未删暂存即崩溃），重启自动清理残留暂存
    writeFileSync(join(dir, APYX_VAULT_SETUP_FILE), '{"corrupted":true}');
    const restarted = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      cowClient: mockCow,
      createRpcClient: () => makeMockRpc(),
      now: () => now,
      log: () => {},
    });
    try {
      assert.equal(restarted.stateView().wallet.configured, true);
      assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, '重启见标准钱包已落盘须自动清掉残留暂存');
    } finally {
      await restarted.drain();
    }

    // 10) HTTP 路由鉴权：只读令牌访问新增 /vault/stage* 与 /vault/deploy 一律 403，会话可查 vault-deploy 回执
    const h = createHarness();
    const readTokens = createReadTokens({ dir });
    const createdTok = readTokens.generate({ name: 'ro', scopes: ['public'] });
    const snap = makeSnapshot({ now });
    const modHttp = apyxHttp({
      view: () => snap,
      history: range => ({ range, from: now - 3600_000, to: now, generatedAt: now, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: 'apyx-deploy-login',
      readTokens,
      moduleHttp: registerModuleHttp([modHttp]),
      tradeRequests: { apyx: apyxTradeRequests(engine) },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      for (const path of ['/api/apyx/exec/vault/stage', '/api/apyx/exec/vault/deploy', '/api/apyx/exec/vault/stage/adopt', '/api/apyx/exec/vault/stage/rpc', '/api/apyx/exec/vault/stage/reset']) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${createdTok.token}`, 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(res.status, 403, `只读令牌访问 ${path} 须返回 403`);
      }
      const trReader = apyxTradeRequests(engine);
      assert.ok(trReader.operations.includes('vault-deploy'));
      const receipt = await trReader.read(
        { domain: 'apyx', operation: 'vault-deploy', requestId: 'd-final-ok' },
        { subject: 's1', signal: new AbortController().signal },
      );
      assert.equal(receipt.state, 'accepted');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      h.dispose();
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault 一键部署 R3 审查回归：fail-closed 防重部署、requestId 崩溃恢复、L093 同批 Nonce、L207 删密与 HTTP exactKeys', async () => {
  const opPk = '0x6666666666666666666666666666666666666666666666666666666666666666';
  const opAddr = new Wallet(opPk).address.toLowerCase();
  const ownerAddr = '0x8888888888888888888888888888888888888888';
  const externalAddr = '0x9999999999999999999999999999999999999999';
  const abiCoder = AbiCoder.defaultAbiCoder();
  const encodeVaultStateReply = (owner: string, operator: string): string =>
    abiCoder.encode(
      ['address', 'address', 'address', 'bool', 'uint64', 'uint256', 'uint256', 'uint32', 'uint256', 'uint16', 'uint32', 'bool', 'uint256', 'uint16'],
      [owner, '0x0000000000000000000000000000000000000000', operator, false, 1n, 80_000_000n, 100_000_000n, 604_800, 92_000_000n, 800, 600, false, 94_000_000n, 9500],
    );

  // 1) buildVaultOwnerCalldata 严格校验：未知 guardConfig 键、非字符串互斥金额、apxUSD 18 位精度、depositUsdc 超上限/超小数、uint256 超上限
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'deploy', owner: ownerAddr, operator: opAddr, guardConfig: { unknownGuardField: 1 } }),
    /未支持字段/,
  );
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'withdrawToken', vaultAddress: externalAddr, tokenAddress: APYX_CONTRACTS.usdc, to: ownerAddr, amount: 100, amountRaw: '1' }),
    /amount 须为字符串/,
  );
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: externalAddr, to: ownerAddr, amountEth: 1, amountWei: '1' }),
    /amountEth 须为字符串/,
  );
  const apxWd = buildVaultOwnerCalldata({ action: 'withdrawToken', vaultAddress: externalAddr, tokenAddress: APYX_CONTRACTS.apxUsd, to: ownerAddr, amount: '1.123456789012345678' });
  assert.ok(apxWd.data.toLowerCase().includes((1_123_456_789_012_345_678n).toString(16)));
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: externalAddr, amount: '10000001' }),
    /不超过单次上限/,
  );
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'depositUsdc', vaultAddress: externalAddr, amount: '1.1234567' }),
    /小数位/,
  );
  assert.throws(
    () => buildVaultOwnerCalldata({ action: 'withdrawETH', vaultAddress: externalAddr, to: ownerAddr, amountWei: ((1n << 256n)).toString() }),
    /uint256/,
  );

  // 2) findExistingVaultContract 非十六进制 eth_getCode 须 fail-closed 返回 undefined；readOnchainVaultWalletState 归类为读取代码失败
  const dirBad = mkdtempSync(join(tmpdir(), 'apyx-badcode-'));
  try {
    const badCodeRpc: RpcClient = {
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x100', timestamp: '0x69000000', baseFeePerGas: '0x3b9aca00' } };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0xde0b6b3a7640000' };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getCode') return { ok: true, result: null };
          return { ok: true, result: '0x' + '0'.repeat(64) };
        });
      },
      async request() { throw new Error('unused'); },
    };
    const scanRes = await findExistingVaultContract(badCodeRpc, dirBad, opAddr, ownerAddr, 1);
    assert.equal(scanRes, undefined, '非十六进制 eth_getCode 必须 fail-closed 返回 undefined');
    const stRes = await readOnchainVaultWalletState(badCodeRpc, externalAddr, opAddr);
    assert.equal(stRes.vault.codeVerified, false);
    assert.ok(stRes.vault.error?.startsWith('读取金库合约代码失败'));
  } finally {
    rmSync(dirBad, { recursive: true, force: true });
  }

  // 3) planVaultDeployment floor nonce 边界与 signVaultDeployment 二次白名单断言
  const makePlanRpc = (nonceVal: number): RpcClient => ({
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getBalance') return { ok: true, result: '0xde0b6b3a7640000' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: `0x${nonceVal.toString(16)}` };
        if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x100', baseFeePerGas: '0x3b9aca00' } };
        if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x5f5e100' };
        if (c.method === 'eth_estimateGas') return { ok: true, result: '0x3567e0' };
        return { ok: true, result: '0x0' };
      });
    },
    async request() { throw new Error('unused'); },
  });
  const baseStageSetup = {
    operatorPrivateKey: opPk,
    expectedOwner: ownerAddr,
    guardConfig: {
      minOracleCr: DEFAULT_VAULT_GUARD_CONFIG.minOracleCr.toString(),
      maxOracleCr: DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr.toString(),
      maxOracleStaleSec: DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec,
      ownerMaxBuyPrice: DEFAULT_VAULT_GUARD_CONFIG.ownerMaxBuyPrice.toString(),
      minBuyDiscountBps: DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps,
      maxOrderDuration: DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration,
      allowSellOrders: DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders,
      ownerMinSellPrice: DEFAULT_VAULT_GUARD_CONFIG.ownerMinSellPrice.toString(),
      minSellCrRatioBps: DEFAULT_VAULT_GUARD_CONFIG.minSellCrRatioBps,
    },
    createdAt: 1_800_000_000_000,
  };
  const basePlan = await planVaultDeployment(makePlanRpc(3), baseStageSetup);
  const floorTx = {
    nonce: 3,
    hash: `0x${'ab'.repeat(32)}`,
    expectedVaultAddress: computeCreateAddress(opAddr, 3),
    gasLimit: basePlan.gasLimit,
    maxFeePerGas: basePlan.maxFeePerGas,
    maxPriorityFeePerGas: basePlan.maxPriorityFeePerGas,
    at: 1_800_000_000_000,
  };
  await assert.rejects(() => planVaultDeployment(makePlanRpc(4), baseStageSetup, floorTx), /已被消耗/);
  await assert.rejects(() => planVaultDeployment(makePlanRpc(2), baseStageSetup, floorTx), /落后于/);
  assert.throws(() => signVaultDeployment({ ...basePlan, expectedVaultAddress: externalAddr }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /CREATE/);
  assert.throws(() => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, nonce: 99n } }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /Nonce/);
  assert.throws(() => signVaultDeployment(basePlan, OTHER_PK, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG), /私钥/);
  assert.throws(() => signVaultDeployment(basePlan, opPk, opAddr, DEFAULT_VAULT_GUARD_CONFIG), /Owner/);
  assert.throws(
    () => signVaultDeployment({ ...basePlan, tx: { ...basePlan.tx, maxPriorityFeePerGas: basePlan.tx.maxFeePerGas + 1n }, maxPriorityFeePerGas: (basePlan.tx.maxFeePerGas + 1n).toString() }, opPk, ownerAddr, DEFAULT_VAULT_GUARD_CONFIG),
    /优先费/,
  );

  // 4) 核心状态机回归：P0、P1 #1-#4、P2 #4
  const dir = mkdtempSync(join(tmpdir(), 'apyx-deploy-r3-'));
  let now = 1_800_200_000_000;
  let opNonce = 1;
  let walletStateNonceOverride: number | null = null;
  let throwOnHistoryScan = false;
  let failSecondVaultStateRead = false;
  let alwaysFailVaultState = false;
  let broadcastCount = 0;
  let broadcastReject = false;
  const deployed = new Map<string, { owner: string; operator: string }>();

  const makeMockRpc = (): RpcClient => ({
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      const isHistoryScan = calls.some(c => c.method === 'eth_getCode') && !calls.some(c => c.method === 'eth_chainId');
      if (isHistoryScan && throwOnHistoryScan) {
        throw new Error('ECONNRESET history scan transport');
      }
      const isWalletStateRead = calls.length === 12 && calls[8]?.method === 'eth_getCode' && calls[9]?.method === 'eth_call';
      return calls.map((c, idx) => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getBalance') return { ok: true, result: '0xde0b6b3a7640000' };
        if (c.method === 'eth_getTransactionCount') {
          const n = isWalletStateRead && walletStateNonceOverride !== null ? walletStateNonceOverride : opNonce;
          return { ok: true, result: `0x${n.toString(16)}` };
        }
        if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x17d7840', timestamp: `0x${Math.floor(now / 1000).toString(16)}`, baseFeePerGas: '0x3b9aca00' } };
        if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x5f5e100' };
        if (c.method === 'eth_estimateGas') return { ok: true, result: '0x3567e0' };
        if (c.method === 'eth_getCode') {
          const addr = String(c.params?.[0] ?? '').toLowerCase();
          return { ok: true, result: deployed.has(addr) ? VAULT_RUNTIME_CODE : '0x' };
        }
        if (c.method === 'eth_call') {
          const p = (c.params?.[0] ?? {}) as { to?: string; data?: string };
          const to = (p.to ?? '').toLowerCase();
          const data = (p.data ?? '').toLowerCase();
          if (data.startsWith('0xfeaf968c')) {
            return { ok: true, result: abiCoder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1n, 90_000_000n, BigInt(Math.floor(now / 1000) - 30), BigInt(Math.floor(now / 1000) - 30), 1n]) };
          }
          if (deployed.has(to)) {
            if (alwaysFailVaultState || (isWalletStateRead && idx === 9 && failSecondVaultStateRead)) {
              return { ok: false, error: new RpcError(-32000, 'transient state pruned', undefined) };
            }
            const info = deployed.get(to)!;
            return { ok: true, result: encodeVaultStateReply(info.owner, info.operator) };
          }
          return { ok: true, result: '0x' + '0'.repeat(64) };
        }
        if (c.method === 'eth_sendRawTransaction') {
          if (broadcastReject) return { ok: false, error: new RpcError(-32000, 'replacement fee too low', undefined) };
          broadcastCount += 1;
          const parsed = Transaction.from(String(c.params?.[0] ?? ''));
          return { ok: true, result: parsed.hash! };
        }
        return { ok: true, result: '0x0' };
      });
    },
    async request(method: string, params: readonly unknown[]): Promise<unknown> {
      if (method === 'eth_sendRawTransaction') {
        if (broadcastReject) throw new RpcError(-32000, 'insufficient funds for gas * price + value', undefined);
        broadcastCount += 1;
        const parsed = Transaction.from(String(params?.[0] ?? ''));
        return parsed.hash!;
      }
      const res = await this.batch([{ method, params }]);
      const first = res[0]!;
      if (!first.ok) throw first.error;
      return first.result;
    },
  });

  const mockCow: CowClient = {
    async postOrder() { return '0x00'; },
    async getOrder() { return null; },
    async listAccountOrders() { return []; },
    async cancelOrders() {},
  };

  // 先测 P1 #4a：磁盘存在损坏 apyx-wallet.json 时 stageVaultDeploy 须 409 拒绝（禁止两文件并存）
  writeFileSync(join(dir, APYX_WALLET_FILE), '{"corrupt":true}');
  const engCorrupt = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now }),
    otherWallets: () => [externalAddr],
    cowClient: mockCow,
    createRpcClient: () => makeMockRpc(),
    now: () => now,
    log: () => {},
  });
  try {
    await assert.rejects(
      engCorrupt.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr }),
      /apyx-wallet\.json/,
    );
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, '禁止与损坏的 apyx-wallet.json 并存');
  } finally {
    await engCorrupt.drain();
    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
  }

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now }),
    otherWallets: () => [externalAddr],
    cowClient: mockCow,
    createRpcClient: () => makeMockRpc(),
    now: () => now,
    log: () => {},
  });
  try {
    // 历史合约在 nonce=0 已部署，先让 stage 期间跳过扫描（模拟稍后出现或先 stage 再存在）
    throwOnHistoryScan = true;
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });

    // P1 #1a：deployVault 扫描历史合约抛传输异常 → 必须 502 且落盘 rejected，绝不卡死 unknown
    await assert.rejects(engine.deployVault({ requestId: 'r3-scan-err', confirmOperator: opAddr }, 's1'), /扫描已有金库失败/);
    assert.equal(engine.command('r3-scan-err', 's1')?.state, 'rejected');
    assert.equal(broadcastCount, 0);

    // P0：历史合约已命中，但二次核验 getVaultState() 失败 → 必须 fail-closed 抛 502，绝不滑落发新部署！
    throwOnHistoryScan = false;
    const histAddr = computeCreateAddress(opAddr, 0);
    deployed.set(histAddr, { owner: ownerAddr, operator: opAddr });
    failSecondVaultStateRead = true;
    await assert.rejects(engine.deployVault({ requestId: 'r3-p0-no-fallthrough', confirmOperator: opAddr }, 's1'), /二次链上核验未通过/);
    assert.equal(broadcastCount, 0, '命中历史金库但二次核验失败严禁广播新部署');
    assert.equal(engine.command('r3-p0-no-fallthrough', 's1')?.state, 'rejected');
    failSecondVaultStateRead = false;
    deployed.clear();

    // P2 #4b：adoptStagedVault 须拦截与 otherWallets() 冲突的地址
    await assert.rejects(
      engine.adoptStagedVault({ vaultAddress: externalAddr, confirmOperator: opAddr }),
      /其他模块/,
    );

    // 正常发起部署（使用 80 字符合法 requestId 验证 P2 #2 128 位上限）
    const longReqId = `r3-deploy-${'a'.repeat(70)}`;
    assert.equal(longReqId.length, 80);
    await engine.deployVault({ requestId: longReqId, confirmOperator: opAddr }, 's1');
    assert.equal(broadcastCount, 1);
    const firstHash = readApyxVaultSetup(dir)!.deploy!.hash;

    // 替换加价重发明拒时必须保留原 floor（仍是 deploying 且保留原 hash，不退回 staged）
    now += VAULT_DEPLOY_REDEPLOY_AFTER_MS + 1_000;
    broadcastReject = true;
    await assert.rejects(engine.deployVault({ requestId: 'r3-bump-reject', confirmOperator: opAddr }, 's1'), /拒绝金库部署交易/);
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying');
    assert.equal(engine.stateView().wallet.vaultSetup?.deploy?.hash, firstHash);
    broadcastReject = false;

    // P1 #3a：同批次 nonce 滞后（status.nonce 已前进但 readOnchainVaultWalletState.nonce <= deploy.nonce）不得累计缺码
    opNonce = 2;
    walletStateNonceOverride = 1;
    await engine.tick();
    await engine.tick();
    await engine.tick();
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying', '同批次 nonce 未前进严禁清除 deploy');
    walletStateNonceOverride = null;

    // P1 #3b：codeVerified=true 但 getVaultState() 连续 4 轮失败 → 不得清除 deploy（L093）
    const targetAddr = computeCreateAddress(opAddr, 1);
    deployed.set(targetAddr, { owner: ownerAddr, operator: opAddr });
    alwaysFailVaultState = true;
    for (let i = 0; i < 4; i++) await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying', 'codeVerified=true 但状态读失败严禁清 deploy');
    alwaysFailVaultState = false;
    deployed.clear();

    // P1 #2：模拟写完 apyx-vault-setup.json 后、saveCommand 落库前崩溃重启
    const crashReqId = `r3-crash-${'b'.repeat(72)}`;
    const curSetup = readApyxVaultSetup(dir)!;
    const crashPayloadHash = (await import('node:crypto')).createHash('sha256')
      .update(`vault-deploy:${JSON.stringify({ requestId: crashReqId, confirmOperator: opAddr })}`)
      .digest('hex');
    writeApyxVaultSetup(dir, {
      ...curSetup,
      deploy: {
        ...curSetup.deploy!,
        requestId: crashReqId,
        subject: 's1',
        payloadHash: crashPayloadHash,
      },
    });
    const booted = new ApyxExecEngine({
      dataDir: dir,
      getMonitorSnapshot: () => makeSnapshot({ now }),
      cowClient: mockCow,
      createRpcClient: () => makeMockRpc(),
      now: () => now,
      log: () => {},
    });
    try {
      const recoveredCmd = booted.command(crashReqId, 's1');
      assert.equal(recoveredCmd?.state, 'accepted', '重启须把已落盘的 deploy.requestId 补录为 accepted');
      assert.equal(recoveredCmd?.referenceId, firstHash);
      const replay = await booted.deployVault({ requestId: crashReqId, confirmOperator: opAddr }, 's1');
      assert.equal(replay.wallet.vaultSetup?.deploy?.hash, firstHash, '原 requestId 重放须幂等返回不重复广播');
      assert.equal(broadcastCount, 1);
      await assert.rejects(
        booted.deployVault({ requestId: crashReqId, confirmOperator: externalAddr }, 's1'),
        /不同参数/,
      );
      // 取消暂存后原已广播 requestId 依然保留 accepted 回执
      await booted.resetVaultSetup({ confirm: opAddr });
      assert.equal(booted.command(crashReqId, 's1')?.state, 'accepted');
    } finally {
      await booted.drain();
    }

    // P1 #4c（L207）：运行中手工删除磁盘 apyx-vault-setup.json → tick / deployVault / updateVaultSetupRpc 均不得复活写盘或签名
    await engine.resetVaultSetup({ confirm: opAddr });
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup, null, 'L207：磁盘删密后轮询须立刻清空内存');
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, 'L207：严禁把已删私钥写回磁盘');
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });
    await assert.rejects(engine.deployVault({ requestId: 'r3-revoked-deploy', confirmOperator: opAddr }, 's1'), /已吊销|移除/);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false);

    // P1 #4b：磁盘存在损坏 apyx-vault-setup.json 时，setupWallet 成功后须无条件清理损坏暂存
    writeFileSync(join(dir, APYX_VAULT_SETUP_FILE), '{"corrupt":1}');
    await engine.setupWallet({ mode: 'eoa', privateKey: opPk });
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, 'setupWallet 须无条件清理损坏的暂存文件');
    await engine.resetWallet({ confirm: opAddr });

    // P2 #5：HTTP 登录态 exactKeys 400 + /api/trade-requests/v1/write/apyx/exec/vault/deploy 端到端
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    const h = createHarness();
    const readTokens = createReadTokens({ dir });
    const snap = makeSnapshot({ now });
    const modHttp = apyxHttp({
      view: () => snap,
      history: range => ({ range, from: now - 3600_000, to: now, generatedAt: now, storage: snap.storage, reference: APYX_REFERENCE, samples: [], oracleRounds: [] }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
      exec: engine,
    });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: 'apyx-r3-login',
      readTokens,
      moduleHttp: registerModuleHttp([modHttp]),
      tradeRequests: { apyx: apyxTradeRequests(engine) },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const loginRes = await fetch(`${base}/login?token=apyx-r3-login`, { redirect: 'manual' });
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      for (const [path, body] of [
        ['/api/apyx/exec/vault/stage', { operatorPrivateKey: opPk, expectedOwner: ownerAddr, rogue: 1 }],
        ['/api/apyx/exec/vault/deploy', { requestId: 'k1', confirmOperator: opAddr, rogue: 1 }],
        ['/api/apyx/exec/vault/stage/adopt', { vaultAddress: externalAddr, confirmOperator: opAddr, rogue: 1 }],
        ['/api/apyx/exec/vault/stage/rpc', { rpcUrl: null, rogue: 1 }],
        ['/api/apyx/exec/vault/stage/reset', { confirm: opAddr, rogue: 1 }],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(res.status, 400, `${path} 携带未知字段须返回 400`);
      }

      const trReqId = 'r3-http-write-deploy-001';
      const depHttp = await fetch(`${base}/api/trade-requests/v1/write/apyx/exec/vault/deploy`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ requestId: trReqId, confirmOperator: opAddr }),
      });
      assert.equal(depHttp.status, 200);
      const stHttp = await fetch(
        `${base}/api/trade-requests/v1/status?domain=apyx&operation=vault-deploy&requestId=${encodeURIComponent(trReqId)}`,
        { headers: { cookie } },
      );
      assert.equal(stHttp.status, 200);
      const stJson = await stHttp.json() as { state: string };
      assert.equal(stJson.state, 'accepted');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      h.dispose();
    }
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vault 一键部署 R3 二轮复核回归：并发在途不抢写 accepted、异步 L207 删密不复活、L093 间断报错清零与 EIP-55 大小写规范化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-deploy-r3-round2-'));
  const opPk = '0x7777777777777777777777777777777777777777777777777777777777777777';
  const opAddr = new Wallet(opPk).address.toLowerCase();
  const ownerMixed = '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01';
  const ownerAddr = ownerMixed.toLowerCase();
  const abiCoder = AbiCoder.defaultAbiCoder();
  const encodeVaultStateReply = (owner: string, operator: string): string =>
    abiCoder.encode(
      ['address', 'address', 'address', 'bool', 'uint64', 'uint256', 'uint256', 'uint32', 'uint256', 'uint16', 'uint32', 'bool', 'uint256', 'uint16'],
      [owner, '0x0000000000000000000000000000000000000000', operator, false, 1n, 80_000_000n, 100_000_000n, 604_800, 92_000_000n, 800, 600, false, 94_000_000n, 9500],
    );

  // 1) readApyxVaultSetup 自动把混合大小写 EIP-55 expectedOwner / deploy 地址规范化为小写
  writeApyxVaultSetup(dir, {
    operatorPrivateKey: opPk,
    expectedOwner: ownerMixed,
    guardConfig: {
      minOracleCr: DEFAULT_VAULT_GUARD_CONFIG.minOracleCr.toString(),
      maxOracleCr: DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr.toString(),
      maxOracleStaleSec: DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec,
      ownerMaxBuyPrice: DEFAULT_VAULT_GUARD_CONFIG.ownerMaxBuyPrice.toString(),
      minBuyDiscountBps: DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps,
      maxOrderDuration: DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration,
      allowSellOrders: DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders,
      ownerMinSellPrice: DEFAULT_VAULT_GUARD_CONFIG.ownerMinSellPrice.toString(),
      minSellCrRatioBps: DEFAULT_VAULT_GUARD_CONFIG.minSellCrRatioBps,
    },
    createdAt: 1_800_300_000_000,
  });
  const norm = readApyxVaultSetup(dir)!;
  assert.equal(norm.expectedOwner, ownerAddr, 'EIP-55 混合大小写 expectedOwner 须规范化为小写');
  rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });

  let now = 1_800_300_000_000;
  let opNonce = 1;
  let throwOnBatch = false;
  let onBroadcastStarted: (() => void) | null = null;
  let releaseBroadcast: ((mode: 'ok' | 'reject') => void) | null = null;
  let onHistoryScanHook: (() => void) | null = null;
  const deployed = new Map<string, { owner: string; operator: string }>();

  const makeMockRpc = (): RpcClient => ({
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      if (throwOnBatch) throw new Error('ETIMEDOUT transient rpc');
      const isHistoryScan = calls.some(c => c.method === 'eth_getCode') && !calls.some(c => c.method === 'eth_chainId');
      if (isHistoryScan && onHistoryScanHook) {
        const fn = onHistoryScanHook;
        onHistoryScanHook = null;
        fn();
      }
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getBalance') return { ok: true, result: '0xde0b6b3a7640000' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: `0x${opNonce.toString(16)}` };
        if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x17d7840', timestamp: `0x${Math.floor(now / 1000).toString(16)}`, baseFeePerGas: '0x3b9aca00' } };
        if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x5f5e100' };
        if (c.method === 'eth_estimateGas') return { ok: true, result: '0x3567e0' };
        if (c.method === 'eth_getCode') {
          const addr = String(c.params?.[0] ?? '').toLowerCase();
          return { ok: true, result: deployed.has(addr) ? VAULT_RUNTIME_CODE : '0x' };
        }
        if (c.method === 'eth_call') {
          const p = (c.params?.[0] ?? {}) as { to?: string; data?: string };
          const to = (p.to ?? '').toLowerCase();
          const data = (p.data ?? '').toLowerCase();
          if (data.startsWith('0xfeaf968c')) {
            return { ok: true, result: abiCoder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1n, 90_000_000n, BigInt(Math.floor(now / 1000) - 30), BigInt(Math.floor(now / 1000) - 30), 1n]) };
          }
          if (deployed.has(to)) {
            const info = deployed.get(to)!;
            return { ok: true, result: encodeVaultStateReply(info.owner, info.operator) };
          }
          return { ok: true, result: '0x' + '0'.repeat(64) };
        }
        return { ok: true, result: '0x0' };
      });
    },
    async request(method: string, params: readonly unknown[]): Promise<unknown> {
      if (method === 'eth_sendRawTransaction') {
        const parsed = Transaction.from(String(params?.[0] ?? ''));
        if (onBroadcastStarted) {
          const notify = onBroadcastStarted;
          onBroadcastStarted = null;
          const decision = await new Promise<'ok' | 'reject'>(resolve => {
            releaseBroadcast = resolve;
            notify();
          });
          if (decision === 'reject') {
            throw new RpcError(-32000, 'insufficient funds for gas * price + value', undefined);
          }
        }
        return parsed.hash!;
      }
      const res = await this.batch([{ method, params }]);
      const first = res[0]!;
      if (!first.ok) throw first.error;
      return first.result;
    },
  });

  const mockCow: CowClient = {
    async postOrder() { return '0x00'; },
    async getOrder() { return null; },
    async listAccountOrders() { return []; },
    async cancelOrders() {},
  };

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot({ now }),
    cowClient: mockCow,
    createRpcClient: () => makeMockRpc(),
    now: () => now,
    log: () => {},
  });

  try {
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerMixed });

    // 2) R2 P1 #1：广播挂起期间并发同号/异号 deployVault 绝不抢写 accepted，节点明拒后正确落盘 rejected
    const broadcastEntered = new Promise<void>(resolve => { onBroadcastStarted = resolve; });
    const req1Promise = engine.deployVault({ requestId: 'r2-conc-1', confirmOperator: opAddr }, 's1');
    await broadcastEntered;
    // 在 req-1 等待广播返回期间并发发起同号重试与异号请求
    const req1Dup = engine.deployVault({ requestId: 'r2-conc-1', confirmOperator: opAddr }, 's1');
    const req2Promise = engine.deployVault({ requestId: 'r2-conc-2', confirmOperator: opAddr }, 's1');
    assert.equal(engine.command('r2-conc-1', 's1'), null, '在途广播未结束前绝不能提前写入 accepted');
    releaseBroadcast!('reject');
    await assert.rejects(req1Promise, /拒绝金库部署交易/);
    await assert.rejects(req1Dup, /拒绝金库部署交易/);
    // 随后 req-2 正常执行（无挂起 hook）成功发出
    const req2View = await req2Promise;
    assert.equal(engine.command('r2-conc-1', 's1')?.state, 'rejected', '节点明拒后原编号须落盘 rejected 而非虚假 accepted');
    assert.equal(req2View.wallet.vaultSetup?.stage, 'deploying');

    // 3) R2 P2 #1（L093）：2 次空读 + 1 次整批 RPC 抛错 + 2 次空读须归零计数，不得清除 deploy
    opNonce = 2;
    await engine.tick();
    await engine.tick();
    throwOnBatch = true;
    await engine.tick();
    throwOnBatch = false;
    await engine.tick();
    await engine.tick();
    assert.equal(engine.stateView().wallet.vaultSetup?.stage, 'deploying', '中间 RPC 异常须归零缺码计数');

    // 4) R2 P1 #2a（L207）：手工删盘后、下一次轮询前立即重新 stage 或 setupWallet 均不误报 409
    rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });
    await engine.setupWallet({ mode: 'eoa', privateKey: opPk });
    assert.equal(engine.stateView().wallet.configured, true);
    await engine.resetWallet({ confirm: opAddr });

    // 5) R2 P1 #2b（L207）：deployVault 广播挂起期间运维删除磁盘文件 + 节点明拒 → 回滚严禁复活磁盘文件
    await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    const entered2 = new Promise<void>(resolve => { onBroadcastStarted = resolve; });
    const reqDel = engine.deployVault({ requestId: 'r2-del-during-bcast', confirmOperator: opAddr }, 's1');
    await entered2;
    rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });
    releaseBroadcast!('reject');
    await assert.rejects(reqDel, /拒绝金库部署交易/);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false, '广播期间删密被明拒后绝不能复活写回磁盘');
    assert.equal(engine.stateView().wallet.vaultSetup, null);

    // 6) R2 P1 #2c（L207）：stageVaultDeploy 扫描历史合约期间运维删盘 → 绝不能把已删私钥转正写为 apyx-wallet.json
    const histAddr = computeCreateAddress(opAddr, 0);
    deployed.set(histAddr, { owner: ownerAddr, operator: opAddr });
    onHistoryScanHook = () => { rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true }); };
    const stageAfterDel = await engine.stageVaultDeploy({ operatorPrivateKey: opPk, expectedOwner: ownerAddr });
    assert.equal(stageAfterDel.wallet.configured, false, '暂存 RPC 期间删密严禁自动转正写入 apyx-wallet.json');
    assert.equal(existsSync(join(dir, APYX_WALLET_FILE)), false);
    assert.equal(existsSync(join(dir, APYX_VAULT_SETUP_FILE)), false);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('退出卖单保守锚定价原语（computeExitSellPricing）：覆盖正常同口径、降级 fail-closed、盘外上涨封顶与紧急强平', () => {
  // 边界 A：美股休市/预言机滞后且 STRC 下跌 6.25% -> anchorCr = 0.99 * (1 - 0.8 * 0.0625) = 0.9405
  const anchorDown = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: true,
    strcOracleUsd: 100,
    strcLiveUsd: 93.75,
    minCappedCr: 0.85,
  });
  assert.equal(anchorDown.ok, true);
  assert.equal(anchorDown.anchorCr, 0.9405);

  // 触达回归目标（0.922 / 0.9405 = 0.9803 >= 0.975）：按保守锚底线 0.915612 计算，卖价 0.920617 可直接成交
  const pReached = computeExitSellPricing({
    curveSellPrice: 0.922,
    urgent: false,
    exitTargetRatio: 0.975,
    exitDiscountBps: 15,
    anchor: anchorDown,
    fallbackAnchorCr: 0.99,
  });
  assert.equal(pReached.ok, true);
  if (pReached.ok) {
    assert.equal(pReached.anchorCrAtCreate, 0.9405);
    assert.equal(pReached.sellLimitPrice, 0.920617);
    assert.ok(pReached.floorTarget !== null && Math.abs(pReached.floorTarget - 0.9405 * 0.975 * 0.9985) < 1e-12);
    assert.ok(pReached.sellLimitPrice < 0.96, '绝不得误按原始链上 cappedCr=0.99 抬高底线至 0.9638');
  }

  // unwinding 期间盘口短暂回落至 0.910：按保守锚底线 0.915612 托底（既不贱卖至 0.9086，也不抬高至 0.9638）
  const pFloorHold = computeExitSellPricing({
    curveSellPrice: 0.91,
    urgent: false,
    exitTargetRatio: 0.975,
    exitDiscountBps: 15,
    anchor: anchorDown,
    fallbackAnchorCr: 0.99,
  });
  assert.equal(pFloorHold.ok, true);
  if (pFloorHold.ok) {
    assert.equal(pFloorHold.sellLimitPrice, 0.915612);
    assert.equal(pFloorHold.anchorCrAtCreate, 0.9405);
  }

  // 边界 B：非紧急路径各类锚失效均须 fail-closed 拒挂
  const anchorOffHoursNoStrc = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcLiveUsd: null, minCappedCr: 0.85,
  });
  const pB1 = computeExitSellPricing({
    curveSellPrice: 0.97, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorOffHoursNoStrc, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB1.ok, false);
  if (!pB1.ok) assert.equal(pB1.code, 'anchor_unavailable');

  const anchorNullCr = computeConservativeAnchor({
    cappedCr: null, cappedCrOffHours: false, strcOracleUsd: 100, strcLiveUsd: 100, minCappedCr: 0.85,
  });
  const pB2 = computeExitSellPricing({
    curveSellPrice: 0.97, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorNullCr, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB2.ok, false);
  if (!pB2.ok) assert.equal(pB2.code, 'anchor_unavailable');

  const anchorBelowMin = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcLiveUsd: 80, minCappedCr: 0.85,
  });
  assert.equal(anchorBelowMin.ok, false);
  assert.equal(anchorBelowMin.liveEstimatedCr, 0.8316);
  const pB3 = computeExitSellPricing({
    curveSellPrice: 0.82, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorBelowMin, fallbackAnchorCr: 0.99,
  });
  assert.equal(pB3.ok, false);
  if (!pB3.ok) assert.equal(pB3.code, 'anchor_unavailable');

  const pNoSpot = computeExitSellPricing({
    curveSellPrice: null, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorDown, fallbackAnchorCr: 0.99,
  });
  assert.equal(pNoSpot.ok, false);
  if (!pNoSpot.ok) assert.equal(pNoSpot.code, 'spot_unavailable');

  // 边界 C：STRC 盘外上涨（liveEstimatedCr > cappedCr）-> 保守锚封顶 cappedCr = 0.99
  const anchorUp = computeConservativeAnchor({
    cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcLiveUsd: 106, minCappedCr: 0.85,
  });
  assert.equal(anchorUp.ok, true);
  assert.equal(anchorUp.anchorCr, 0.99);
  const pUp = computeExitSellPricing({
    curveSellPrice: 0.96, urgent: false, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorUp, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUp.ok, true);
  if (pUp.ok) {
    assert.equal(pUp.anchorCrAtCreate, 0.99);
    assert.equal(pUp.sellLimitPrice, 0.963802);
  }

  // 边界 D：urgent=true 跳过目标底线、保持 Math.max(exitDiscountBps, 60) 且锚失效时仍可执行并合理记录 anchorCrAtCreate
  const pUrgent15 = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorDown, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUrgent15.ok, true);
  if (pUrgent15.ok) {
    assert.equal(pUrgent15.floorTarget, null);
    assert.equal(pUrgent15.sellLimitPrice, 0.8946);
    assert.equal(pUrgent15.anchorCrAtCreate, 0.9405);
  }

  const pUrgent80 = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 80,
    anchor: anchorOffHoursNoStrc, fallbackAnchorCr: 0.95,
  });
  assert.equal(pUrgent80.ok, true);
  if (pUrgent80.ok) {
    assert.equal(pUrgent80.floorTarget, null);
    assert.equal(pUrgent80.sellLimitPrice, 0.8928);
    assert.equal(pUrgent80.anchorCrAtCreate, 0.99);
  }

  const pUrgentLowEst = computeExitSellPricing({
    curveSellPrice: 0.82, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorBelowMin, fallbackAnchorCr: 0.99,
  });
  assert.equal(pUrgentLowEst.ok, true);
  if (pUrgentLowEst.ok) {
    assert.equal(pUrgentLowEst.anchorCrAtCreate, 0.8316);
  }

  const pUrgentNullCr = computeExitSellPricing({
    curveSellPrice: 0.9, urgent: true, exitTargetRatio: 0.975, exitDiscountBps: 15,
    anchor: anchorNullCr, fallbackAnchorCr: 0.96,
  });
  assert.equal(pUrgentNullCr.ok, true);
  if (pUrgentNullCr.ok) {
    assert.equal(pUrgentNullCr.anchorCrAtCreate, 0.96);
  }
});

test('自动退出卖单保守定价锚（观察与实盘 EOA）：休市/滞后 STRC 下跌可成交、盘外上涨封顶、缺 STRC fail-closed、在途竞态与紧急强平', async () => {
  // ---- 1) 观察模式：边界 A（休市 STRC 下跌可挂单可成交 + unwinding 底线托底）与边界 B（休市缺 STRC / 缺 cappedCr fail-closed） ----
  const obsDir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-obs-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
  });
  const obsEngine = new ApyxExecEngine({
    dataDir: obsDir,
    getMonitorSnapshot: () => snap,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await obsEngine.start({ requestId: 'obs-anchor-start', mode: 'observe', expectedRevision: 1 }, 's1');
    const obsPosA = 'obs-pos-anchor-a';
    obsEngine.store.insertPosition({
      id: obsPosA, mode: 'observe', walletMode: 'eoa', vaultAddress: null, tradingAddress: null,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });

    // 触发自动退出：anchorCr = 0.9405，curveSell = 0.922 -> 0.922 / 0.9405 = 0.9803 >= 0.975
    await obsEngine.tick();
    const obsSellA = obsEngine.store.listTrackingCowOrders('observe').find(o => o.side === 'sell_apx' && o.positionId === obsPosA);
    assert.ok(obsSellA, '休市 STRC 下跌触达保守锚回归目标时应自动挂出观察卖单');
    assert.equal(obsSellA.anchorCrAtCreate, 0.9405, '观察模式退出卖单须记录实际生效保守锚 0.9405');
    assert.ok(Math.abs(obsSellA.limitPriceUsd - 0.920617) < 1e-4, `卖价应按保守锚口径挂在 0.920617 而非 0.9638，实际 ${obsSellA.limitPriceUsd}`);

    // 下一拍 curveBuy=0.924 >= 0.920617，直接成交并平清仓位（不再陷入 180s 重挂死循环）
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await obsEngine.tick();
    assert.equal(obsEngine.store.getPosition(obsPosA)?.status, 'closed', '按保守锚挂出的退出卖单应在下一拍正常成交并结清');

    // 观察模式 unwinding 持仓：休市缺 STRC 时 fail-closed 不挂单；缺 cappedCr 时也不得无底线挂单；恢复后按保守锚底线 0.915612 托底
    const obsPosB = 'obs-pos-anchor-b';
    obsEngine.store.insertPosition({
      id: obsPosB, mode: 'observe', walletMode: 'eoa', vaultAddress: null, tradingAddress: null,
      status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: null, curveSell: 0.91, curveBuy: 0.912,
    });
    await obsEngine.tick();
    assert.equal(
      obsEngine.store.listTrackingCowOrders('observe').filter(o => o.side === 'sell_apx' && o.positionId === obsPosB).length,
      0,
      '休市缺 STRC 时 unwinding 非紧急续挂必须 fail-closed 拒挂',
    );

    now += 5_000;
    const baseNullSnap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 100, curveSell: 0.91, curveBuy: 0.912,
    });
    snap = { ...baseNullSnap, protocol: { ...baseNullSnap.protocol, cappedCr: null, estimatedLiveCr: null } };
    await obsEngine.tick();
    assert.equal(
      obsEngine.store.listTrackingCowOrders('observe').filter(o => o.side === 'sell_apx' && o.positionId === obsPosB).length,
      0,
      '链上 cappedCr 缺失时 unwinding 非紧急续挂必须 fail-closed，绝不跳过底线贱卖',
    );

    // STRC 恢复后，curveSell=0.910 低于 0.9405*0.975 -> 应按保守锚底线 0.915612 托底挂单
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.91, curveBuy: 0.912,
    });
    await obsEngine.tick();
    const obsSellB = obsEngine.store.listTrackingCowOrders('observe').find(o => o.side === 'sell_apx' && o.positionId === obsPosB);
    assert.ok(obsSellB, 'STRC 恢复后 unwinding 持仓应自动续挂卖单');
    assert.equal(obsSellB.anchorCrAtCreate, 0.9405);
    assert.ok(Math.abs(obsSellB.limitPriceUsd - 0.915612) < 1e-4, `unwinding 盘口回落应按保守锚底线 0.915612 托底，实际 ${obsSellB.limitPriceUsd}`);
  } finally {
    await obsEngine.drain();
    rmSync(obsDir, { recursive: true, force: true });
  }

  // ---- 2) 实盘 EOA 模式：边界 A / B（含 Hyperliquid 隔离与异步在途竞态）/ C / D ----
  const liveDir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-live-'));
  now = 1_800_000_000_000;
  snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
  });
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '93.70', ask: '93.80', shortQty: '4.0' };
  const fakeBn = makeFakeBinance(bnState);
  let quoteMode: 'normal' | 'throw' | 'stale' = 'normal';
  let onQuoteAfterFirstInTick: (() => void) | null = null;
  const origQuote = fakeBn.connector.quote.bind(fakeBn.connector);
  fakeBn.connector.quote = async (symbol, opts) => {
    if (quoteMode === 'throw') throw new VenueError('read-failed', 'binance quote down');
    const q = await origQuote(symbol, opts);
    if (quoteMode === 'stale') {
      return { ...q, sourceTime: now - 60_000, receivedAt: now - 60_000 };
    }
    if (onQuoteAfterFirstInTick) {
      const hook = onQuoteAfterFirstInTick;
      onQuoteAfterFirstInTick = null;
      hook();
    }
    return q;
  };

  const liveRpc = makeFakeRpc({
    usdcBal: 10_000_000_000n,
    usdcAllow: 10_000_000_000n,
    apxBal: 2000n * 10n ** 18n,
    apxAllow: 10_000n * 10n ** 18n,
  });

  const liveLogs: string[] = [];
  const liveEngine = new ApyxExecEngine({
    dataDir: liveDir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => liveRpc,
    now: () => now,
    sleep: async () => {},
    log: line => { liveLogs.push(line); },
  });

  try {
    await liveEngine.setupWallet({ mode: 'eoa', privateKey: TEST_PK });
    const posA = 'live-pos-anchor-a';
    liveEngine.store.insertPosition({
      id: posA, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    await liveEngine.start({
      requestId: 'live-anchor-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // 边界 A（实盘）：休市且 Binance STRC=93.75 -> anchorCr=0.9405，curveSell=0.922 触发并挂出 0.920617 卖单
    await liveEngine.tick();
    const liveSellA = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posA);
    assert.ok(liveSellA, '实盘休市 STRC 下跌触达回归目标时应挂出 CoW 退出卖单');
    assert.equal(liveSellA.anchorCrAtCreate, 0.9405, '实盘退出卖单必须记录保守锚 0.9405');
    assert.ok(Math.abs(liveSellA.limitPriceUsd - 0.920617) < 1e-4, `实盘卖价应为 0.920617 而非 0.9638，实际 ${liveSellA.limitPriceUsd}`);

    // 标记 posA 已关闭，测试边界 B（实盘休市 Binance 故障、监控 Hyperliquid 新鲜仍必须 fail-closed）
    liveEngine.store.updateCowOrder({ ...liveSellA, status: 'canceled', updatedAt: now });
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posA)!, status: 'closed', closedAt: now });
    const posB = 'live-pos-anchor-b';
    liveEngine.store.insertPosition({
      id: posB, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      status: 'unwinding', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    quoteMode = 'throw';
    now += 5_000;
    // 监控快照带有看似新鲜的公开/Hyperliquid STRC=93.75，但实盘严禁采信
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '实盘休市 Binance 盘口不可用时严禁回落监控公开报价，unwinding 非紧急卖单必须 fail-closed',
    );

    // 边界 B（liveEstimatedCr 跌破 minCappedCr=0.85）：STRC=80 -> liveEstimatedCr=0.8316 < 0.85 -> fail-closed
    quoteMode = 'normal';
    bnState.bid = '79.95';
    bnState.ask = '80.05';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 80, curveSell: 0.82, curveBuy: 0.822,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '保守实时锚跌破 minCappedCr 时非紧急退出必须 fail-closed 拒挂',
    );

    // 边界 B（异步在途竞态 1 — L091/L100）：sampleStrcPrice + evaluateExitPositions 判定达标，但进入互斥块复读 STRC 盘口时已过期
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posB)!, status: 'hedged', updatedAt: now });
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    quoteMode = 'normal';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let race1Triggered = false;
    onQuoteAfterFirstInTick = () => { race1Triggered = true; quoteMode = 'stale'; };
    await liveEngine.tick();
    assert.equal(race1Triggered, true, '竞态 1 钩子必须在首轮采样返回新鲜 STRC 后触发');
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '互斥块内复读 Binance STRC 盘口已过期时须 fail-closed 中止非紧急挂单',
    );
    assert.equal(liveEngine.store.getPosition(posB)?.status, 'hedged', '在途锚失效拒挂后持仓状态须保持 hedged');
    assert.ok(liveLogs.some(l => l.includes('Binance STRCUSDT 实时盘口过期或不可用')), '在途 STRC 盘口失效须记录清晰失败日志');

    // 边界 B（异步在途竞态 2 — L091/L100）：evaluateExitPositions 达标后互斥块复读时 STRC 迅速反弹至 100，最新比率 0.922/0.99=0.931 < 0.975 -> 放弃翻转 unwinding
    quoteMode = 'normal';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let race2Triggered = false;
    onQuoteAfterFirstInTick = () => { race2Triggered = true; bnState.bid = '99.95'; bnState.ask = '100.05'; };
    await liveEngine.tick();
    assert.equal(race2Triggered, true, '竞态 2 钩子必须在首轮采样返回新鲜 STRC 后触发');
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      '异步刷新后 STRC 反弹导致最新比率跌回目标下方时，hedged 持仓不得误挂卖单',
    );
    assert.equal(liveEngine.store.getPosition(posB)?.status, 'hedged');

    // 边界 C：STRC 盘外上涨（106.0 -> liveEstimatedCr=1.0 > cappedCr=0.99），触发与底线均封顶 cappedCr=0.99
    bnState.bid = '105.95';
    bnState.ask = '106.05';
    now += 5_000;
    // 0.960 / 0.99 = 0.9697 < 0.975 -> 不触发
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 106, curveSell: 0.96, curveBuy: 0.962,
    });
    await liveEngine.tick();
    assert.equal(
      liveEngine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posB).length,
      0,
      'STRC 盘外上涨但 curveSell/cappedCr 未达 0.975 时不触发退出',
    );
    // 0.970 / 0.99 = 0.9798 >= 0.975 -> 触发且 anchorCrAtCreate === 0.99
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 106, curveSell: 0.97, curveBuy: 0.972,
    });
    await liveEngine.tick();
    const liveSellC = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posB);
    assert.ok(liveSellC, 'STRC 盘外上涨且达标时应按 cappedCr=0.99 挂单');
    assert.equal(liveSellC.anchorCrAtCreate, 0.99);
    assert.ok(Math.abs(liveSellC.limitPriceUsd - 0.968545) < 1e-4);

    // 边界 D1：超时强平（urgent=true）即使休市且 Binance 盘口不可用也跳过目标底线并按 >=60 bps 让利挂单
    liveEngine.store.updateCowOrder({ ...liveSellC, status: 'canceled', updatedAt: now });
    liveEngine.store.updatePosition({ ...liveEngine.store.getPosition(posB)!, status: 'closed', closedAt: now });
    const posTimeout = 'live-pos-anchor-timeout';
    liveEngine.store.insertPosition({
      id: posTimeout, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 73 * 3_600_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    quoteMode = 'throw';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: null, curveSell: 0.9, curveBuy: 0.902,
    });
    await liveEngine.tick();
    const sellTimeout = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posTimeout);
    assert.ok(sellTimeout, '超期强平（urgent=true）即使休市缺 STRC 也必须跳过目标底线正常挂出卖单');
    assert.ok(Math.abs(sellTimeout.limitPriceUsd - 0.8946) < 1e-4, `超时强平应按 60 bps 让利至 0.8946，实际 ${sellTimeout.limitPriceUsd}`);
    assert.equal(sellTimeout.anchorCrAtCreate, 0.99);

    // 边界 D2：手动平仓（urgent=true）跳过底线按 60 bps 让利，同时在 STRC 新鲜时记录真实保守锚 0.9405
    const posManual = 'live-pos-anchor-manual';
    liveEngine.store.insertPosition({
      id: posManual, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: TEST_ADDR,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    await liveEngine.unwindPosition({ requestId: 'manual-urgent-anchor', positionId: posManual }, 's1');
    const sellManual = liveEngine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posManual);
    assert.ok(sellManual, '手动平仓（urgent=true）应成功挂出退出卖单');
    assert.ok(Math.abs(sellManual.limitPriceUsd - 0.8946) < 1e-4, `手动平仓应按 60 bps 让利至 0.8946，实际 ${sellManual.limitPriceUsd}`);
    assert.equal(sellManual.anchorCrAtCreate, 0.9405, '手动平仓在保守锚有效时应记录实时保守锚 0.9405');
  } finally {
    await liveEngine.drain();
    rmSync(liveDir, { recursive: true, force: true });
  }
});

test('自动退出卖单保守定价锚（Vault 合约模式）：实时锚低于链上 CR 时高于护栏正常挂单验签，低于护栏继续报 vault_min_sell_blocked', async () => {
  const OWNER_PK = '0x5555555555555555555555555555555555555555555555555555555555555555';
  const OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
  const OWNER_ADDR = new Wallet(OWNER_PK).address.toLowerCase();
  const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();

  let nowSec = 1_800_000_000;
  let now = nowSec * 1000;
  // Vault 护栏：oracleCr = 0.99，minSellCrRatioBps = 9500，ownerMinSellPrice = 0.94 -> effectiveMinSell = max(0.94, 0.9405) = 0.9405
  const world = await createVmVaultWorld({
    ownerAddr: OWNER_ADDR,
    operatorAddr: OP_ADDR,
    nowSec,
    cr1e8: 99_000_000n,
    guardConfig: {
      ...DEFAULT_VAULT_GUARD_CONFIG,
      allowSellOrders: true,
      minSellCrRatioBps: 9500,
      ownerMinSellPrice: 94_000_000n,
    },
  });
  await world.mintApxToVault(2000n * 10n ** 18n);

  const cow = makeFakeCow();
  // 场景 E1：休市 STRC 跌至 98.0 -> anchorCr = 0.99 * (1 - 0.8 * 0.02) = 0.97416；
  // curveSell = 0.952 -> 0.952 / 0.97416 = 0.97725 >= 0.975 -> 新口径卖价 0.950572（< 旧口径 0.9638，且 >= Vault 护栏 0.9405）
  const bnState = { now: () => now, bid: '97.95', ask: '98.05', shortQty: '4.0' };
  const bn = makeFakeBinance(bnState);
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 98, curveSell: 0.952, curveBuy: 0.954,
  });

  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-anchor-vault-'));
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: bn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => world.rpc,
    now: () => now,
    sleep: async () => {},
    log: line => { logs.push(line); },
  });

  try {
    await engine.setupWallet({ mode: 'vault', operatorPrivateKey: OP_PK, vaultAddress: world.vaultAddress, expectedOwner: OWNER_ADDR });
    await engine.recoverOnBoot(new AbortController().signal);
    const posVaultOk = 'vault-pos-anchor-ok';
    engine.store.insertPosition({
      id: posVaultOk, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    await engine.start({
      requestId: 'vault-anchor-start', mode: 'live', expectedRevision: 1,
      confirmWallet: world.vaultAddress, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    await engine.tick();
    const sellOk = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posVaultOk);
    assert.ok(sellOk, 'Vault 实时锚低于链上 CR 但卖价高于合约 effectiveMinSell 时应正常挂单');
    assert.equal(sellOk.signingScheme, 'eip1271');
    assert.equal(sellOk.anchorCrAtCreate, 0.97416, 'Vault 退出卖单须记录实际生效保守锚 0.97416');
    assert.ok(Math.abs(sellOk.limitPriceUsd - 0.950572) < 1e-4, `Vault 退出卖价应为 0.950572 而非旧口径 0.9638，实际 ${sellOk.limitPriceUsd}`);

    // 验证真实 @ethereumjs/vm 合约 isValidSignature 放行该卖单
    const signedForCheck = signVaultCowOrder({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOk.sellAmountRaw),
      buyAmount: BigInt(sellOk.buyAmountRaw),
      validTo: sellOk.validTo,
    }, { vaultAddress: world.vaultAddress, operatorPrivateKey: OP_PK, orderEpoch: BigInt(sellOk.vaultEpoch!), nowSec });
    assert.equal(await world.verifyOrderOnVault({
      sellToken: APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      receiver: world.vaultAddress,
      sellAmount: BigInt(sellOk.sellAmountRaw),
      buyAmount: BigInt(sellOk.buyAmountRaw),
      validTo: sellOk.validTo,
      signature: signedForCheck.signature,
    }, nowSec), true, '高于合约 effectiveMinSell 的保守锚卖单须通过链上 ApyxCowVault.isValidSignature');

    // 场景 E2：休市 STRC 进一步跌至 92.0 -> anchorCr = 0.92664，curveSell = 0.910 -> 新口径卖价 0.908635 < Vault 护栏 0.9405 -> 正确报 vault_min_sell_blocked
    const posVaultBlocked = 'vault-pos-anchor-blocked';
    engine.store.insertPosition({
      id: posVaultBlocked, mode: 'live', walletMode: 'vault', vaultAddress: world.vaultAddress, tradingAddress: world.vaultAddress,
      status: 'hedged', apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    });
    bnState.bid = '91.95';
    bnState.ask = '92.05';
    now += 10_000;
    nowSec = Math.floor(now / 1000);
    await world.updateOracleCr(99_000_000n, nowSec);
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: true, strcOracleUsd: 100, strcMark: 92, curveSell: 0.91, curveBuy: 0.912,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posVaultBlocked).length,
      0,
      '退出卖价低于 Vault 合约 effectiveMinSell 时必须被拦截，不得挂单',
    );
    assert.equal(engine.store.getPosition(posVaultBlocked)?.status, 'hedged', '被 Vault 最低卖价拦截后持仓须保持 hedged');
    assert.ok(logs.some(l => l.includes('低于 Vault 最低卖价保护线')), '自动退出触发 Vault 保护拦截须记录清晰日志');

    // 手动触发同一仓位退出，同样准确抛出 vault_min_sell_blocked（ContractError code）
    await assert.rejects(
      engine.unwindPosition({ requestId: 'vault-min-sell-err', positionId: posVaultBlocked }, 's1'),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'vault_min_sell_blocked',
    );
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 复核回归（P1 & P2）：盘中 cappedCrOffHours=false 实盘 Binance 故障 fail-closed、并行刷新与 urgent 短超时回落 lastBook', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-exit-p1p2-'));
  let now = 1_800_000_000_000;
  let snap = makeSnapshot({
    now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 99, curveSell: 0.97, curveBuy: 0.972,
  });
  const cow = makeFakeCow();
  const bnState = { now: () => now, bid: '93.70', ask: '93.80', shortQty: '4.0' };
  const fakeBn = makeFakeBinance(bnState);

  let quoteMode: 'normal' | 'throw' | 'stale' | 'hang_until_abort' = 'normal';
  let onQuoteAfterFirstInTick: (() => void) | null = null;
  let onQuoteEnter: (() => void) | null = null;
  let lastQuoteAborted = false;
  const origQuote = fakeBn.connector.quote.bind(fakeBn.connector);
  fakeBn.connector.quote = async (symbol, opts) => {
    onQuoteEnter?.();
    if (quoteMode === 'throw') throw new VenueError('read-failed', 'binance quote down');
    if (quoteMode === 'hang_until_abort') {
      lastQuoteAborted = false;
      return await new Promise<Quote>((_resolve, reject) => {
        const sig = opts?.signal;
        if (sig?.aborted) {
          lastQuoteAborted = true;
          reject(new Error('aborted'));
          return;
        }
        sig?.addEventListener('abort', () => {
          lastQuoteAborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    }
    const q = await origQuote(symbol, opts);
    if (quoteMode === 'stale') {
      return { ...q, sourceTime: now - 60_000, receivedAt: now - 60_000 };
    }
    if (onQuoteAfterFirstInTick) {
      const hook = onQuoteAfterFirstInTick;
      onQuoteAfterFirstInTick = null;
      hook();
    }
    return q;
  };

  let rpcBatchHook: (() => Promise<void>) | null = null;
  const baseRpc = makeFakeRpc({
    usdcBal: 10_000_000_000n,
    usdcAllow: 10_000_000_000n,
    apxBal: 5000n * 10n ** 18n,
    apxAllow: 10_000n * 10n ** 18n,
  });
  const rpc: RpcClient = {
    async request(method, params) {
      return baseRpc.request(method, params);
    },
    async batch(calls) {
      if (rpcBatchHook) {
        const h = rpcBatchHook;
        rpcBatchHook = null;
        await h();
      }
      return baseRpc.batch(calls);
    },
  };

  const logs: string[] = [];
  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => snap,
    binance: fakeBn.connector,
    binanceBinding: BINANCE_BINDING,
    cowClient: cow.client,
    createRpcClient: () => rpc,
    now: () => now,
    sleep: async () => {},
    urgentStrcTimeoutMs: 40,
    log: line => { logs.push(line); },
  });

  try {
    await engine.setupWallet({ mode: 'eoa', privateKey: TEST_PK });
    const posHedged = 'live-p1-hedged';
    const posUnwinding = 'live-p1-unwinding';
    const basePos = {
      mode: 'live' as const, walletMode: 'eoa' as const, vaultAddress: null, tradingAddress: TEST_ADDR,
      apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0',
      entryUsdcRaw: '430000000', exitUsdcRaw: '0', entryAvgPriceUsd: 0.86, exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '4.0',
      hedgedStrcQty: '4.0', unwoundStrcQty: '0', hedgeAvgPrice: '100.00', unwindAvgPrice: null,
      hedgeFeeUsd: 0.2, realizedPnlUsd: null, openedAt: now - 60_000, closedAt: null, updatedAt: now, attentionReason: null,
    };
    engine.store.insertPosition({ ...basePos, id: posHedged, status: 'hedged' });
    await engine.start({
      requestId: 'p1p2-start', mode: 'live', expectedRevision: 1,
      confirmWallet: TEST_ADDR, confirmBinanceAccount: BINANCE_BINDING.accountId,
    }, 's1');

    // ---- P1-A：盘中（cappedCrOffHours=false）hedged 达标但 Binance 报错 -> 必须 fail-closed 拒挂（0 单） ----
    quoteMode = 'throw';
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 99, curveSell: 0.97, curveBuy: 0.972,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posHedged).length,
      0,
      '美股盘中 cappedCrOffHours=false 时 Binance STRC 报错仍须 fail-closed 拒绝挂出非紧急退出卖单',
    );
    assert.equal(engine.store.getPosition(posHedged)?.status, 'hedged');

    // ---- P1-B：盘中（cappedCrOffHours=false）unwinding 持仓遇 Binance 盘口过期 -> 必须 fail-closed（不得退回 cappedCr=0.99 挂 0.9638） ----
    engine.store.insertPosition({ ...basePos, id: posUnwinding, status: 'unwinding' });
    quoteMode = 'stale';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    await engine.tick();
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posUnwinding).length,
      0,
      '美股盘中 cappedCrOffHours=false 时 Binance 盘口过期，unwinding 续挂须 fail-closed 拒挂，不得静默退回 cappedCr',
    );

    // ---- P1-C：盘中（cappedCrOffHours=false）异步竞态：evaluateExitPositions 时新鲜，进互斥块复读时过期 -> 互斥块内拦截并记日志 ----
    engine.store.updatePosition({ ...engine.store.getPosition(posUnwinding)!, status: 'closed', closedAt: now });
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.922, curveBuy: 0.924,
    });
    let p1RaceHooked = false;
    onQuoteAfterFirstInTick = () => { p1RaceHooked = true; quoteMode = 'stale'; };
    await engine.tick();
    assert.equal(p1RaceHooked, true);
    assert.equal(
      engine.store.listTrackingCowOrders('live').filter(o => o.side === 'sell_apx' && o.positionId === posHedged).length,
      0,
      '盘中异步复读 Binance STRC 盘口过期时须在互斥块内 fail-closed 拒挂',
    );
    assert.equal(engine.store.getPosition(posHedged)?.status, 'hedged');
    assert.ok(logs.some(l => l.includes('Binance STRCUSDT 实时盘口过期或不可用')));

    // ---- P1-D：盘中（cappedCrOffHours=false）+ Binance 故障下，超时强平（urgent=true）不受非紧急门禁阻断（L084） ----
    const posTimeout = 'live-p1-timeout';
    engine.store.insertPosition({ ...basePos, id: posTimeout, status: 'hedged', openedAt: now - 73 * 3_600_000 });
    quoteMode = 'throw';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: null, curveSell: 0.9, curveBuy: 0.902,
    });
    await engine.tick();
    const sellTimeout = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posTimeout);
    assert.ok(sellTimeout, '盘中 Binance 故障时超时强平（urgent=true）必须正常挂出');
    assert.ok(Math.abs(sellTimeout.limitPriceUsd - 0.8946) < 1e-4);

    // ---- P2-A：实盘分支中 refreshWalletOnchainState 与 readFreshStrcBook 必须真正并行执行（而非串行） ----
    quoteMode = 'normal';
    bnState.bid = '93.70';
    bnState.ask = '93.80';
    now += 5_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    let rpcInFlight = false;
    let quoteEnteredDuringRpc = false;
    let resolveQuoteWait!: () => void;
    const quoteEnteredP = new Promise<'quote'>(resolve => {
      resolveQuoteWait = () => resolve('quote');
    });
    onQuoteEnter = () => {
      if (rpcInFlight) quoteEnteredDuringRpc = true;
      resolveQuoteWait();
    };
    let raceWinner: 'quote' | 'timeout' | null = null;
    rpcBatchHook = async () => {
      // 若为串行执行，rpcBatch 退出前 quote 永远不会进入，rpcInFlight 已置 false 且 raceWinner 为 'timeout'
      rpcInFlight = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const timeoutP = new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), 300);
        });
        raceWinner = await Promise.race([quoteEnteredP, timeoutP]);
      } finally {
        if (timer) clearTimeout(timer);
        rpcInFlight = false;
      }
    };
    await engine.unwindPosition({ requestId: 'p2-parallel-check', positionId: posHedged }, 's1');
    onQuoteEnter = null;
    assert.equal(raceWinner, 'quote', 'refreshWalletOnchainState 在途期间应收到并行 quote 进入信号而非等待超时');
    assert.equal(quoteEnteredDuringRpc, true, '实盘退出中 refreshWalletOnchainState 与 readFreshStrcBook 必须并行执行');
    const sellParallel = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posHedged);
    assert.ok(sellParallel);
    assert.equal(sellParallel.anchorCrAtCreate, 0.9405, '并行为 hedger 刷新并写入新鲜 93.75 盘口 -> anchorCrAtCreate=0.9405');

    // ---- P2-B：urgent=true 遇 Binance 黑洞挂起 -> 经 anySignal 短超时主动中止，且回落新鲜 lastBook()（3s 前 93.75 -> 0.9405） ----
    const posUrgentFreshFallback = 'live-p2-urgent-fresh';
    engine.store.insertPosition({ ...basePos, id: posUrgentFreshFallback, status: 'hedged' });
    now += 3_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    quoteMode = 'hang_until_abort';
    const t0 = Date.now();
    await engine.unwindPosition({ requestId: 'p2-urgent-fresh-fallback', positionId: posUrgentFreshFallback }, 's1');
    const elapsedFresh = Date.now() - t0;
    assert.equal(lastQuoteAborted, true, 'urgent 短超时必须经 anySignal 主动中止挂起的 Binance 请求');
    assert.ok(elapsedFresh < 1_000, `urgent 遇 Binance 黑洞应在短超时内返回，实际耗时 ${elapsedFresh}ms`);
    const sellFreshFallback = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posUrgentFreshFallback);
    assert.ok(sellFreshFallback);
    assert.ok(Math.abs(sellFreshFallback.limitPriceUsd - 0.8946) < 1e-4);
    assert.equal(sellFreshFallback.anchorCrAtCreate, 0.9405, 'urgent 超时回落仍在有效期内的 lastBook() 时应记录 0.9405');

    // ---- P2-C：urgent=true 超时且 lastBook() 已过期（28s > maxStrcStaleSec=20s） -> 拒绝陈旧缓存，回退至 cappedCr=0.99 ----
    const posUrgentStaleFallback = 'live-p2-urgent-stale';
    engine.store.insertPosition({ ...basePos, id: posUrgentStaleFallback, status: 'hedged' });
    now += 25_000;
    snap = makeSnapshot({
      now, cappedCr: 0.99, cappedCrOffHours: false, strcOracleUsd: 100, strcMark: 93.75, curveSell: 0.9, curveBuy: 0.902,
    });
    quoteMode = 'hang_until_abort';
    await engine.unwindPosition({ requestId: 'p2-urgent-stale-fallback', positionId: posUrgentStaleFallback }, 's1');
    assert.equal(lastQuoteAborted, true);
    const sellStaleFallback = engine.store.listTrackingCowOrders('live').find(o => o.side === 'sell_apx' && o.positionId === posUrgentStaleFallback);
    assert.ok(sellStaleFallback);
    assert.equal(sellStaleFallback.anchorCrAtCreate, 0.99, '已过期的 lastBook() 须被新鲜度复核淘汰，anchorCrAtCreate 回退至 cappedCr=0.99');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});
