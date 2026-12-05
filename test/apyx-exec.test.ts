import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AbiCoder, Wallet } from 'ethers';
import { APYX_CONTRACTS, APYX_REFERENCE, COW_CONTRACTS } from '../src/apyx/contracts.ts';
import { createCowClient, type CowClient, type CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../src/apyx/exec-types.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import { checkApproveReceipt } from '../src/apyx/wallet.ts';
import { openApyx } from '../src/service/apyx.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../src/contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import type { RpcCall, RpcClient, RpcOutcome } from '../src/mev/rpc.ts';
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
      async listAccountOrders(owner) {
        return [...orders.values()].filter(o => o.owner === owner.toLowerCase());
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
