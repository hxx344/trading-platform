import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder, Interface, keccak256, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_EXEC_DB_FILE,
  APYX_REFERENCE,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_WALLET_FILE,
} from '../src/apyx/contracts.ts';
import type { CowClient, CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { COW_MAINNET_DOMAIN_SEPARATOR_HEX, packCowOrderUid, type CowCancellationsPayload } from '../src/apyx/cow-eip712.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { APYX_EXEC_SCHEMA_VERSION } from '../src/apyx/exec-store.ts';
import { DEFAULT_APYX_EXEC_CONFIG, hedgeAccountKey } from '../src/apyx/exec-types.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  encodeGetPositionStateCall,
  encodeGetStateCall as encodeFlGetStateCall,
  encodeIsRouterAllowedCall,
} from '../src/apyx/flash-loop-codec.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import { FLASH_LOOP_SCHEMA_VERSION } from '../src/apyx/flash-loop-store.ts';
import { DEFAULT_FLASH_LOOP_CONFIG } from '../src/apyx/flash-loop-types.ts';
import type { WebSocketConstructor, WebSocketLike } from '../src/apyx/flash-loop-watcher.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  encodeGetStateCall,
} from '../src/apyx/vault-codec.ts';
import { computeCreateAddress } from '../src/apyx/wallet.ts';
import { bytesOf, hexOf } from '../src/mev/codec.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../src/contracts.ts';
import type { OrderReport, OrderRequest, VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { openApyx } from '../src/service/apyx.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';

const EOA_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const EOA_ADDR = new Wallet(EOA_PK).address.toLowerCase();
const FL_OP_PK = '0x3333333333333333333333333333333333333333333333333333333333333333';
const FL_OP_ADDR = new Wallet(FL_OP_PK).address.toLowerCase();
const OWNER_ADDR = '0x4444444444444444444444444444444444444444';
const FL_VAULT_ADDR = '0x5555555555555555555555555555555555555555';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

const BINANCE_A: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'ar-acc-1',
  accountMode: 'standard',
  credentialVersion: 1,
};
const BINANCE_A_ROTATED: AccountBinding = {
  ...BINANCE_A,
  credentialVersion: 2,
};
const BINANCE_B: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'ar-acc-2',
  accountMode: 'standard',
  credentialVersion: 1,
};

const coder = AbiCoder.defaultAbiCoder();
const MULTICALL3_IFACE = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function getBlockNumber() view returns (uint256)',
  'function getCurrentBlockTimestamp() view returns (uint256)',
  'function getEthBalance(address addr) view returns (uint256)',
]);
const GET_POS_STATE_SEL = encodeGetPositionStateCall().toLowerCase();
const COW_GET_STATE_SEL = encodeGetStateCall().toLowerCase();
const MOCK_COW_VAULT_CODE = '0x6080604052' + 'ab'.repeat(64);
const MOCK_COW_VAULT_CODE_HASH = computeRuntimeCodeHash(MOCK_COW_VAULT_CODE);
const MOCK_COW_DOMAIN_NAME = 'VaultCore';
const MOCK_COW_DOMAIN_VERSION = '1';

function tempDir(prefix = 'apyx-ar-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSnapshot(now: number, overrides: { morphoBorrowApy?: number; rpcOk?: boolean } = {}): ApyxSnapshotView {
  return {
    generatedAt: now,
    blockNumber: 25_000_000,
    blockTimestamp: now,
    staleAfterMs: 180_000,
    stale: false,
    pollIntervalMs: 30_000,
    activeViewer: true,
    sources: {
      rpc: { ok: overrides.rpcOk ?? true, at: now, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at: now, error: null, detail: 'mock' },
      strc: { ok: true, at: now, error: null, detail: 'mock' },
    },
    storage: {
      persisted: true, degraded: false, error: null, oracleRounds: 10, sampleCount: 10,
      backfillState: 'done', oldestOracleAt: now - 86_400_000, latestOracleAt: now, oldestSampleAt: now - 3_600_000, latestSampleAt: now,
    },
    protocol: {
      apxTotalSupply: 70_000_000, apyTotalSupply: 40_000_000, apyTotalAssetsInApx: 58_000_000,
      apyVaultRate: 1.45, stakedSharePct: 82, cappedCr: 0.99, cappedCrRoundId: '100',
      cappedCrUpdatedAt: now - 60_000, cappedCrOffHours: false, cappedCrAtCap: false,
      strcOracleUsd: 100, strcOracleUpdatedAt: now - 60_000,
      strcRefUsd: 100, strcRefAt: now - 60_000, strcRefSource: 'chainlink', strcVsRefPct: null,
      apyOfficialNavUsd: 0.99 * 1.45,
      estimatedLiveCr: 0.99, estimatedLiveBeta: 0.8,
    },
    ratios: {
      apxToCr: 0.97, apxToCrDiscountPct: -3, zone: 'normal',
      apxToEstimatedCr: 0.97, apxToEstimatedCrDiscountPct: -3,
      apyToVault: 0.99, apyToVaultDiscountPct: -1, apyImpliedUsd: 1.40,
      apyToOfficialNav: 0.97, apyToOfficialNavDiscountPct: -3, apxToStrc100: 0.96, apxToStrc100DiscountPct: -4,
      reversionToMedianPct: 2,
    },
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: {
        id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
        baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000,
        spotBuyPrice: 0.962, spotSellPrice: 0.96, spotMidPrice: 0.961, spotSpreadBps: 20, tiers: [],
      },
      apyApx: {
        id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
        baseBalance: 1_000_000, quoteBalance: 1_000_000, quoteSharePct: 50, tvlUsd: 2_000_000,
        spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449, spotSpreadBps: 14, tiers: [],
      },
    },
    morpho: {
      flashLoanCaps: { apyUsd: 1_000_000, apxUsd: 1_000_000, usdc: 1_000_000, apyUsdValueUsd: 1_400_000 },
      markets: [{
        marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
        label: 'apyUSD / USDC',
        source: 'graphql',
        listed: true,
        collateralSymbol: 'apyUSD',
        collateralAddress: APYX_CONTRACTS.apyUsd,
        loanSymbol: 'USDC',
        loanAddress: APYX_CONTRACTS.usdc,
        lltv: 0.86,
        oraclePrice: 1.43,
        oracleVsSpotPct: 2,
        supplyAssets: 2_000_000,
        borrowAssets: 800_000,
        liquidityAssets: 1_200_000,
        supplyUsd: 2_000_000,
        borrowUsd: 800_000,
        liquidityUsd: 1_200_000,
        utilization: 0.4,
        borrowApy: overrides.morphoBorrowApy ?? 0.08,
        supplyApy: 0.03,
      }],
    },
    strc: {
      source: 'monitor', primaryVenue: 'binance', markPrice: 100, fundingAnnualized: 0.05,
      oraclePrice: 100, perpVsOraclePct: 0, venues: [],
    },
  };
}

function makeFakeCow(opts: { failList?: () => boolean } = {}) {
  const orders = new Map<string, CowRemoteOrder>();
  const canceledBatches: string[][] = [];
  let postCalls = 0;

  const client: CowClient = {
    async postOrder(payload, uid) {
      postCalls++;
      orders.set(uid, {
        ...payload,
        uid,
        owner: payload.from.toLowerCase(),
        settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
        executedSellAmount: '0',
        executedBuyAmount: '0',
        executedSellAmountBeforeFees: '0',
        executedFeeAmount: '0',
        status: 'open',
        creationDate: new Date().toISOString(),
      });
      return uid;
    },
    async cancelOrders(payload: CowCancellationsPayload) {
      const uids = [...payload.orderUids];
      canceledBatches.push(uids);
      for (const uid of uids) {
        const cur = orders.get(uid);
        if (cur && cur.status === 'open') cur.status = 'cancelled';
      }
    },
    async getOrder(uid) {
      return orders.get(uid) ?? null;
    },
    async listAccountOrders(owner) {
      if (opts.failList?.()) throw new Error('cow api down');
      return [...orders.values()].filter(o => o.owner.toLowerCase() === owner.toLowerCase());
    },
  };
  return { client, orders, canceledBatches, get postCalls() { return postCalls; } };
}

function makeFakeBinance(state: { now: () => number; shortQty?: string; failBook?: boolean; failNative?: boolean }): { connector: VenueConnector } {
  const connector = {
    venue: 'binance' as const,
    capabilities: {
      transport: 'live' as const,
      clientOrderId: true,
      queryByClientOrderId: true,
      cancelByClientOrderId: true,
      maxClientOrderIdLength: 36,
      requestValidityMs: 10_000,
    },
    async instrument(symbol: string): Promise<Instrument> {
      return {
        venue: 'binance',
        symbol,
        kind: 'linear-perpetual',
        settleAsset: 'USDT',
        contractSize: '1',
        tickSize: '0.01',
        quantityStep: '0.01',
        minQuantity: '0.1',
        maxQuantity: '100000',
        maxMarketQuantity: '50000',
        minNotional: '5',
        catalogVersion: 'test-1',
        assetClass: 'equity',
      };
    },
    async quote(symbol: string): Promise<Quote> {
      if (state.failBook) throw new Error('binance book unavailable');
      return {
        venue: 'binance',
        symbol,
        bid: '100.00',
        ask: '100.10',
        receivedAt: state.now(),
        sourceTime: state.now(),
        connectionGeneration: 1,
        sequence: 1,
        complete: true,
      };
    },
    async account(binding: AccountBinding): Promise<AccountSnapshot> {
      const shortQty = state.shortQty ?? '0';
      return {
        venue: 'binance',
        accountId: binding.accountId,
        positionModes: { STRCUSDT: 'one-way' },
        receivedAt: state.now(),
        positions: Number(shortQty) > 0 ? [{ symbol: 'STRCUSDT', side: 'short', quantity: shortQty }] : [],
        openOrders: [],
      };
    },
    async nativePositions(binding: AccountBinding) {
      if (state.failNative) throw new Error('binance positions unavailable');
      const shortQty = state.shortQty ?? '0';
      return {
        venue: 'binance' as const,
        accountId: binding.accountId,
        receivedAt: state.now(),
        positions: Number(shortQty) > 0
          ? [{ symbol: 'STRCUSDT', side: 'short' as const, quantity: shortQty }]
          : [],
      };
    },
    async allOpenOrderSymbols() {
      return [] as string[];
    },
    async place(_binding: AccountBinding, req: OrderRequest): Promise<OrderReport> {
      return {
        clientOrderId: req.clientOrderId,
        remoteId: `rm-${req.clientOrderId}`,
        symbol: req.symbol,
        side: req.side,
        quantity: req.quantity,
        status: 'filled',
        terminal: true,
        filledQuantity: req.quantity,
        averagePrice: '100.00',
        updatedAt: state.now(),
      };
    },
    async query(): Promise<OrderReport | null> { return null; },
  } as unknown as VenueConnector;
  return { connector };
}

function makeExecRpc(state: {
  now: () => number;
  ethWei?: bigint;
  usdcRaw?: bigint;
  usdcAllowRaw?: bigint;
  failRpc?: boolean;
  failGetCode?: boolean;
  vault?: {
    address: string;
    owner: string;
    operator: string;
    paused: boolean;
    domainName?: string;
    domainVersion?: string;
    runtimeCode?: string;
  };
}): RpcClient {
  const blockHashFor = (n: number) => '0x' + n.toString(16).padStart(64, '0');
  const usdcLower = APYX_CONTRACTS.usdc.toLowerCase();
  const apxLower = APYX_CONTRACTS.apxUsd.toLowerCase();
  const mcLower = APYX_CONTRACTS.multicall3.toLowerCase();

  const callSub = (target: string, data: string, fromAddr?: string): { ok: boolean; result: string } => {
    const sel = data.slice(0, 10);
    if (target === usdcLower) {
      if (sel === ABI_SELECTORS.balanceOf) return { ok: true, result: coder.encode(['uint256'], [state.usdcRaw ?? 50_000n * 10n ** 6n]) };
      if (sel === ABI_SELECTORS.allowance) return { ok: true, result: coder.encode(['uint256'], [state.usdcAllowRaw ?? 50_000n * 10n ** 6n]) };
    }
    if (target === apxLower) {
      if (sel === ABI_SELECTORS.balanceOf) return { ok: true, result: coder.encode(['uint256'], [0n]) };
      if (sel === ABI_SELECTORS.allowance) return { ok: true, result: coder.encode(['uint256'], [50_000n * 10n ** 18n]) };
    }
    if (target === APYX_CONTRACTS.crOracle.toLowerCase()) {
      const blockSec = BigInt(Math.floor(state.now() / 1000) - 30);
      return {
        ok: true,
        result: coder.encode(
          ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
          [100n, 99_000_000n, blockSec, blockSec, 100n],
        ),
      };
    }
    if (state.vault && target === state.vault.address.toLowerCase() && sel === COW_GET_STATE_SEL) {
      const caller = (fromAddr ?? '').toLowerCase();
      if (caller !== state.vault.owner.toLowerCase() && caller !== state.vault.operator.toLowerCase()) {
        throw new RpcError(3, 'execution reverted: NotAuthorized()', '0xea8e4eb5');
      }
      const g = DEFAULT_VAULT_GUARD_CONFIG;
      const domainSep = hexOf(computeVaultDomainSeparator(
        state.vault.address,
        state.vault.domainName ?? MOCK_COW_DOMAIN_NAME,
        state.vault.domainVersion ?? MOCK_COW_DOMAIN_VERSION,
      ));
      return {
        ok: true,
        result: coder.encode(
          [
            'address', 'address', 'address', 'bool', 'uint64',
            'address', 'address', 'address', 'address', 'uint8', 'uint8',
            'uint256', 'uint256', 'uint32', 'bool', 'bytes32', 'bytes32',
          ],
          [
            state.vault.owner, ZERO_ADDR, state.vault.operator, state.vault.paused, 1n,
            COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
            g.maxBuyPrice, g.minSellPrice, g.maxOrderDuration, g.allowSellOrders, domainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
          ],
        ),
      };
    }
    if (target === COW_CONTRACTS.settlement.toLowerCase()) {
      return { ok: true, result: coder.encode(['uint256'], [0n]) };
    }
    return { ok: true, result: coder.encode(['uint256'], [0n]) };
  };

  const handle = (method: string, params: readonly unknown[] = []): unknown => {
    if (state.failRpc) throw new Error('rpc timeout');
    const blockNum = 25_000_000;
    const blockSec = Math.floor(state.now() / 1000);
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_blockNumber') return `0x${blockNum.toString(16)}`;
    if (method === 'eth_getBalance') return `0x${(state.ethWei ?? 200_000_000_000_000_000n).toString(16)}`;
    if (method === 'eth_getTransactionCount') return '0x5';
    if (method === 'eth_getCode') {
      if (state.failGetCode) throw new Error('429 rate limited getCode');
      const addr = String(params[0] ?? '').toLowerCase();
      if (state.vault && addr === state.vault.address.toLowerCase()) return state.vault.runtimeCode ?? MOCK_COW_VAULT_CODE;
      return '0x';
    }
    if (method === 'eth_getBlockByNumber') {
      const tag = String(params[0] ?? 'latest');
      const n = tag === 'finalized' || tag === 'safe' || tag === 'latest' ? blockNum : Number(tag);
      return {
        number: `0x${n.toString(16)}`,
        hash: blockHashFor(n),
        parentHash: blockHashFor(n - 1),
        timestamp: `0x${blockSec.toString(16)}`,
        baseFeePerGas: '0x3b9aca00',
        transactions: [],
      };
    }
    if (method === 'eth_getBlockByHash') {
      const h = String(params[0] ?? '');
      const n = Number(BigInt(h));
      return {
        number: `0x${n.toString(16)}`,
        hash: h,
        parentHash: blockHashFor(n - 1),
        timestamp: `0x${blockSec.toString(16)}`,
        baseFeePerGas: '0x3b9aca00',
        transactions: [],
      };
    }
    if (method === 'eth_getTransactionByHash') return null;
    if (method === 'eth_getTransactionReceipt') return null;
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_sendRawTransaction') return '0x' + 'ee'.repeat(32);
    if (method === 'eth_call') {
      const callObj = (params[0] ?? {}) as { from?: string; to?: string; data?: string };
      const to = (callObj.to ?? '').toLowerCase();
      const data = (callObj.data ?? '').toLowerCase();
      if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') {
        const targetHeight = Number(BigInt(data));
        return blockHashFor(targetHeight);
      }
      if (to === mcLower) {
        const [calls] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', data) as unknown as [
          Array<{ target: string; allowFailure: boolean; callData: string }>,
        ];
        const results = calls.map(c => {
          const t = c.target.toLowerCase();
          const d = c.callData.toLowerCase();
          if (t === mcLower) {
            const s = d.slice(0, 10);
            if (s === ABI_SELECTORS.getBlockNumber) return { success: true, returnData: coder.encode(['uint256'], [BigInt(blockNum)]) };
            if (s === ABI_SELECTORS.getCurrentBlockTimestamp) return { success: true, returnData: coder.encode(['uint256'], [BigInt(blockSec)]) };
            if (s === ABI_SELECTORS.getEthBalance) return { success: true, returnData: coder.encode(['uint256'], [state.ethWei ?? 200_000_000_000_000_000n]) };
          }
          const r = callSub(t, d, undefined);
          return { success: r.ok, returnData: r.result };
        });
        return coder.encode(['tuple(bool success, bytes returnData)[]'], [results]);
      }
      return callSub(to, data, callObj.from).result;
    }
    if (method === 'eth_sendRawTransaction') {
      throw new RpcError(-32000, 'unexpected sendRawTransaction in test', undefined);
    }
    throw new RpcError(-32601, `unsupported ${method}`, undefined);
  };

  return {
    async request(method, params) { return handle(method, params); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        try { return { ok: true, result: handle(c.method, c.params) }; }
        catch (err) {
          return { ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) };
        }
      });
    },
  };
}

const MOCK_FL_VAULT_CODE = '0x600660005260206000f3';
const MOCK_FL_VAULT_CODE_HASH = computeRuntimeCodeHash(MOCK_FL_VAULT_CODE);
const MOCK_FL_MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();
const FL_GET_STATE_SEL = encodeFlGetStateCall().toLowerCase();
const FL_IS_ROUTER_ALLOWED_SEL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).slice(0, 10).toLowerCase();

function makeFlashLoopRpc(state: {
  now: () => number;
  vaultAddress?: string;
  owner?: string;
  operator?: string;
  paused?: boolean;
  usdcBalance?: bigint;
  collateralApy?: bigint;
  borrowShares?: bigint;
  debtUsdc?: bigint;
  ethWei?: bigint;
  failRpc?: boolean;
  paraswapAllowed?: boolean;
  pendleAllowed?: boolean;
}): RpcClient {
  const vaultAddr = (state.vaultAddress ?? FL_VAULT_ADDR).toLowerCase();
  const owner = (state.owner ?? OWNER_ADDR).toLowerCase();
  const operator = (state.operator ?? FL_OP_ADDR).toLowerCase();
  const blockNum = 25_000_100;
  const blockHash = '0x' + blockNum.toString(16).padStart(64, '0');
  const mcLower = APYX_CONTRACTS.multicall3.toLowerCase();

  const handle = (method: string, params: readonly unknown[] = []): unknown => {
    if (state.failRpc) throw new Error('flash-loop rpc unavailable');
    const blockSec = Math.floor(state.now() / 1000);
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_blockNumber') return `0x${blockNum.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      return {
        number: `0x${blockNum.toString(16)}`,
        hash: blockHash,
        timestamp: `0x${blockSec.toString(16)}`,
        baseFeePerGas: '0x3b9aca00',
      };
    }
    if (method === 'eth_getCode') {
      return String(params[0] ?? '').toLowerCase() === vaultAddr ? MOCK_FL_VAULT_CODE : '0x';
    }
    if (method === 'eth_getBalance') {
      return `0x${(state.ethWei ?? 200_000_000_000_000_000n).toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') return '0x2';
    if (method === 'eth_call') {
      const callObj = (params[0] ?? {}) as { from?: string; to?: string; data?: string };
      const to = (callObj.to ?? '').toLowerCase();
      const from = (callObj.from ?? '').toLowerCase();
      const data = (callObj.data ?? '').toLowerCase();
      if (to === mcLower) {
        const [calls] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', data) as unknown as [
          Array<{ target: string; allowFailure: boolean; callData: string }>,
        ];
        const results = calls.map(c => {
          const t = c.target.toLowerCase();
          const d = c.callData.toLowerCase();
          const s = d.slice(0, 10);
          if (t === mcLower && s === ABI_SELECTORS.getEthBalance) {
            return { success: true, returnData: coder.encode(['uint256'], [state.ethWei ?? 200_000_000_000_000_000n]) };
          }
          if (t === APYX_CONTRACTS.apxUsd.toLowerCase() && s === ABI_SELECTORS.balanceOf) {
            return { success: true, returnData: coder.encode(['uint256'], [0n]) };
          }
          if (t === APYX_CONTRACTS.apyUsd.toLowerCase() && s === ABI_SELECTORS.convertToAssets) {
            return { success: true, returnData: coder.encode(['uint256'], [1_450_000_000_000_000_000n]) };
          }
          if (t === APYX_CONTRACTS.crOracle.toLowerCase() && s === ABI_SELECTORS.latestRoundData) {
            return { success: true, returnData: coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [100n, 99_000_000n, BigInt(blockSec - 30), BigInt(blockSec - 30), 100n]) };
          }
          return { success: false, returnData: '0x' };
        });
        return coder.encode(['tuple(bool success, bytes returnData)[]'], [results]);
      }
      if (to === vaultAddr) {
        if (from !== owner && from !== operator) {
          throw new RpcError(3, 'execution reverted: NotAuthorized', MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR);
        }
        if (data.startsWith(FL_GET_STATE_SEL)) {
          const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
          return coder.encode(
            [
              'address', 'address', 'address', 'bool',
              'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
              'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool',
            ],
            [
              owner, ZERO_ADDR, operator, Boolean(state.paused),
              APYX_CONTRACTS.morphoBlue, MOCK_FL_MARKET_ID, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, APYX_MORPHO_MARKET_PARAMS.lltv,
              g.maxBuyPrice, g.minSellPrice, g.emergencyMinSellPrice, g.maxLtvBps, g.emergencyLtvBps, g.maxTotalDebt,
              g.maxDebtIncreasePerTx, g.maxEquityPerTx, g.maxEquityTopUpPerTx, 100_000n * 1_000_000n, g.maxBribeWei, g.allowOperatorDeLoop,
            ],
          );
        }
        if (data.startsWith(GET_POS_STATE_SEL)) {
          return coder.encode(
            ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
            [
              state.collateralApy ?? 0n, state.borrowShares ?? 0n, state.debtUsdc ?? 0n, 1_430_000n * 10n ** 18n, 0n, 100_000n,
              state.usdcBalance ?? 20_000n * 10n ** 6n, 0n, 1_200_000n * 10n ** 6n,
            ],
          );
        }
        if (data.startsWith(FL_IS_ROUTER_ALLOWED_SEL)) {
          const [r] = coder.decode(['address'], `0x${data.slice(10)}`);
          const rl = String(r).toLowerCase();
          const ok = rl === FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase()
            ? (state.paraswapAllowed ?? true)
            : rl === FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase()
              ? (state.pendleAllowed ?? true)
              : false;
          return coder.encode(['bool'], [ok]);
        }
      }
      return coder.encode(['uint256'], [0n]);
    }
    throw new RpcError(-32601, `unsupported ${method}`, undefined);
  };

  return {
    async request(method, params) { return handle(method, params); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        try { return { ok: true, result: handle(c.method, c.params) }; }
        catch (err) {
          return { ok: false, error: err instanceof RpcError ? err : new RpcError(-32000, String(err), undefined) };
        }
      });
    },
  };
}

function makeDummyWsClass(): { Ctor: WebSocketConstructor; created: number } {
  const tracker = { created: 0 };
  class DummyWs implements WebSocketLike {
    readyState = 1;
    private listeners = new Map<string, Set<(ev: unknown) => void>>();
    constructor(_url: string) {
      tracker.created++;
      queueMicrotask(() => {
        for (const fn of this.listeners.get('open') ?? []) fn({});
      });
    }
    addEventListener(type: string, listener: (ev: unknown) => void): void {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    }
    removeEventListener(type: string, listener: (ev: unknown) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    send(_data: string): void { /* ignore */ }
    close(): void { this.readyState = 3; }
  }
  return { Ctor: DummyWs as unknown as WebSocketConstructor, get created() { return tracker.created; } };
}

test('apxUSD 重启自动恢复：observe/live(running/paused) 正常恢复、手动 stop 不恢复、同主体轮换凭据可恢复、零 schema 升级', async () => {
  const dir = tempDir('apyx-ar-cow-basic-');
  let now = 1_800_000_000_000;
  const cow = makeFakeCow();
  const bnState = { now: () => now, shortQty: '0', failBook: false, failNative: false };
  const bn = makeFakeBinance(bnState);
  const rpcState = { now: () => now, usdcRaw: 50_000n * 10n ** 6n, usdcAllowRaw: 50_000n * 10n ** 6n, failRpc: false };
  const alerts: Array<{ cat: string; text: string }> = [];

  const mkExec = (binding: AccountBinding = BINANCE_A) => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot(now),
    cowClient: cow.client,
    binance: bn.connector,
    binanceBinding: binding,
    createRpcClient: () => makeExecRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    onAlert: (cat, text) => alerts.push({ cat, text }),
    log: () => {},
  });

  let eng = mkExec();
  try {
    // 1) observe running -> drain -> 重启自动恢复
    await eng.start({ requestId: 'obs-1', mode: 'observe', expectedRevision: 1 }, 's1');
    const firstObsSid = eng.stateView().sessionId;
    await eng.drain();

    now += 1_000;
    eng = mkExec();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    assert.equal(eng.busy().length, 0, 'observe pending 不占用实盘 busy');
    assert.equal(eng.isHighFreqNeeded(), true);
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().mode, 'observe');
    assert.notEqual(eng.stateView().sessionId, firstObsSid);
    assert.equal(eng.stateView().autoResume?.state, 'resumed');

    // 2) 手动 stop -> drain -> 重启不恢复
    await eng.stop({ requestId: 'obs-stop', expectedSessionId: eng.stateView().sessionId }, 's1');
    await eng.drain();
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'idle');
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');

    // 3) live running -> saveConfig 调参 -> drain(验证 EOA 撤单保留) -> 仅凭据轮换(credentialVersion=2)重启自动恢复
    await eng.setupWallet({ privateKey: EOA_PK });
    await eng.start({
      requestId: 'live-1', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.tick();
    assert.ok(cow.postCalls >= 3, '实盘应挂出买单');
    await eng.saveConfig({
      requestId: 'cfg-2', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 12_000 },
    }, 's1');
    const prevCancelCount = cow.canceledBatches.length;
    await eng.drain();
    assert.ok(cow.canceledBatches.length > prevCancelCount, 'EOA 停机仍应撤清活动买单');

    now += 2_000;
    eng = mkExec(BINANCE_A_ROTATED);
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    assert.ok(eng.busy().length > 0, 'live pending 必须占用 busy');
    assert.equal(eng.busySymbols().has('STRCUSDT'), true, 'live pending 必须占 STRCUSDT 锁防 L205 冲突');
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().mode, 'live');
    assert.equal(eng.stateView().autoResume?.state, 'resumed');
    assert.ok(alerts.some(a => a.cat === 'apyx-progress' && a.text.includes('已自动恢复')));

    // 4) live paused + 满仓后低 USDC 余额 -> 重启仍恢复 paused（带新 sessionId）
    await eng.pause({ requestId: 'live-pause', expectedSessionId: eng.stateView().sessionId }, 's1');
    await eng.drain();
    rpcState.usdcRaw = 10n * 10n ** 6n; // 低于最小单档金额
    now += 2_000;
    eng = mkExec(BINANCE_A_ROTATED);
    await eng.tick();
    assert.equal(eng.stateView().status, 'paused');
    assert.equal(eng.stateView().mode, 'live');
    assert.ok(eng.stateView().sessionId, 'paused 恢复必须分配 sessionId 以支持停止');
    assert.equal(eng.stateView().autoResume?.state, 'resumed');

    // 核实数据库 schema 版本零升级
    const db = new DatabaseSync(join(dir, APYX_EXEC_DB_FILE), { readOnly: true });
    const ver = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    db.close();
    assert.equal(ver, APYX_EXEC_SCHEMA_VERSION);
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apxUSD 安全硬门禁与瞬态容错：halt/L207/换账户/损坏意图阻断，瞬态故障退避重试与超限放弃，cancelAutoResume 取消', async () => {
  const dir = tempDir('apyx-ar-cow-gates-');
  let now = 1_800_000_000_000;
  let cowFail = false;
  const cow = makeFakeCow({ failList: () => cowFail });
  const bnState = { now: () => now, shortQty: '0', failBook: false, failNative: false };
  const bn = makeFakeBinance(bnState);
  const rpcState = { now: () => now, usdcRaw: 50_000n * 10n ** 6n, usdcAllowRaw: 50_000n * 10n ** 6n, failRpc: false };
  const alerts: Array<{ cat: string; text: string }> = [];

  const mkExec = (opts: { binding?: AccountBinding; maxAttempts?: number } = {}) => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot(now),
    cowClient: cow.client,
    binance: bn.connector,
    binanceBinding: opts.binding ?? BINANCE_A,
    createRpcClient: () => makeExecRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    autoResumeMaxAttempts: opts.maxAttempts ?? 3,
    autoResumeBackoffMs: [1_000, 1_000],
    onAlert: (cat, text) => alerts.push({ cat, text }),
    log: () => {},
  });

  let eng = mkExec();
  try {
    await eng.setupWallet({ privateKey: EOA_PK });
    await eng.start({
      requestId: 'g-start-1', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.drain();

    // 1) 瞬态 RPC + CoW 故障 -> pending -> 退避恢复
    cowFail = true;
    rpcState.failRpc = true;
    eng = mkExec();
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    assert.equal(eng.stateView().autoResume?.attempts, 1);

    // 退避未到时不重复递增 attempts
    now += 500;
    await eng.tick();
    assert.equal(eng.stateView().autoResume?.attempts, 1);

    // 恢复网络且超过退避窗 -> 自动恢复成功
    cowFail = false;
    rpcState.failRpc = false;
    now += 1_500;
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().autoResume?.state, 'resumed');

    // 2) 超过最大重试次数 -> blocked 并清除持久化意图
    await eng.drain();
    cowFail = true;
    eng = mkExec({ maxAttempts: 2 });
    await eng.tick();
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    now += 2_000;
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.equal(eng.store.getRuntimeIntentRaw(), null);
    assert.ok(alerts.some(a => a.cat === 'apyx-fault' && a.text.includes('自动恢复已阻止')));
    cowFail = false;

    // 3) cancelAutoResume 在 pending 态直接取消
    await eng.start({
      requestId: 'g-start-2', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.drain();
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    await eng.cancelAutoResume();
    assert.equal(eng.stateView().autoResume?.state, 'idle');
    assert.equal(eng.busy().some(r => r.includes('自动恢复')), false);
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');

    // 4) emergencyCancel (halt) 清意图，即使强塞 runtime_intent 也被 halt_reason 硬阻断
    await eng.start({
      requestId: 'g-start-3', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.emergencyCancel({ requestId: 'g-emg-1' }, 's1');
    assert.equal(eng.store.getRuntimeIntentRaw(), null);
    eng.store.setMeta('runtime_intent', JSON.stringify({
      version: 1, desiredStatus: 'running', mode: 'observe', configRevision: 1,
      walletFingerprint: null, binanceAccountKey: null, updatedAt: now,
    }));
    await eng.drain();
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.equal(eng.store.getRuntimeIntentRaw(), null);
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');

    // 5) 更换 Binance 账户 -> 确定性阻断
    await eng.start({
      requestId: 'g-start-4', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.drain();
    eng = mkExec({ binding: BINANCE_B });
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.match(eng.stateView().autoResume?.message ?? '', /Binance/);
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');

    // 6) 删除磁盘钱包 (L207) -> 确定性阻断；损坏 JSON -> 确定性阻断
    await eng.drain();
    eng = mkExec({ binding: BINANCE_A });
    await eng.start({
      requestId: 'g-start-5', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.drain();
    rmSync(join(dir, APYX_WALLET_FILE), { force: true });
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.match(eng.stateView().autoResume?.message ?? '', /热钱包/);

    eng.store.setMeta('runtime_intent', '{corrupt-json');
    await eng.drain();
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.equal(eng.store.getRuntimeIntentRaw(), null);
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apxUSD Vault 零 ETH 模式 drain 不改写买单也不触发冻结，重启顺畅自动恢复；Vault paused 与旧版 creationTxHash 意图确定性阻断', async () => {
  const dir = tempDir('apyx-ar-cow-vault-');
  let now = 1_800_000_000_000;
  const vaultAddr = computeCreateAddress(EOA_ADDR, 0);
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const rpcState = {
    now: () => now,
    ethWei: 0n,
    usdcRaw: 50_000n * 10n ** 6n,
    usdcAllowRaw: 50_000n * 10n ** 6n,
    vault: {
      address: vaultAddr,
      owner: OWNER_ADDR,
      operator: EOA_ADDR,
      paused: false,
    },
  };

  const mkExec = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot(now),
    cowClient: cow.client,
    binance: bn.connector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => makeExecRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  let eng = mkExec();
  try {
    await eng.saveConfig({
      requestId: 'v-cfg', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    }, 's1');
    await eng.setupWallet({
      mode: 'vault',
      operatorPrivateKey: EOA_PK,
      vaultAddress: vaultAddr,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_COW_VAULT_CODE_HASH,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
    });
    await eng.start({
      requestId: 'v-start', mode: 'live', expectedRevision: 2,
      confirmWallet: vaultAddr, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await eng.tick();
    const openBefore = eng.store.listTrackingCowOrders('live').filter(o => o.status === 'open');
    assert.ok(openBefore.length >= 3, 'Vault 0-ETH 模式应正常挂单');

    // drain 在 Vault 0-ETH 模式下不调用 eth_sendRawTransaction，也不把 open 改写为 canceling
    await eng.drain();
    now += 2_000;
    eng = mkExec();
    const stillOpen = eng.store.listTrackingCowOrders('live').filter(o => o.status === 'open');
    assert.equal(stillOpen.length, openBefore.length, 'Vault 0-ETH 停机不得改写为 canceling 导致重启自锁');

    await eng.tick();
    assert.equal(eng.stateView().bootRecovered, true);
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().mode, 'live');
    assert.equal(eng.stateView().autoResume?.state, 'resumed');

    // Vault 链上 paused=true 时重启确定性阻断
    await eng.drain();
    rpcState.vault.paused = true;
    now += 2_000;
    eng = mkExec();
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.match(eng.stateView().autoResume?.message ?? '', /暂停状态/);

    // 旧版 v0.198.1 遗留带 creationTxHash 的 runtime_intent 必须 fail-closed 拒载并清空
    await eng.drain();
    rpcState.vault.paused = false;
    const legacyDb = new DatabaseSync(join(dir, APYX_EXEC_DB_FILE));
    legacyDb.prepare("INSERT OR REPLACE INTO apyx_exec_meta(key, value) VALUES ('runtime_intent', ?)").run(JSON.stringify({
      version: 1,
      desiredStatus: 'running',
      mode: 'live',
      configRevision: 2,
      walletFingerprint: {
        mode: 'vault',
        tradingAddress: vaultAddr,
        operatorAddress: EOA_ADDR,
        vaultAddress: vaultAddr,
        expectedOwner: OWNER_ADDR,
        creationTxHash: '0x' + 'ab'.repeat(32),
      },
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      updatedAt: now,
    }));
    legacyDb.close();
    now += 2_000;
    eng = mkExec();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.match(eng.stateView().autoResume?.message ?? '', /不兼容|损坏|expectedCodeHash/);
    assert.equal(eng.store.getRuntimeIntentRaw(), null);
  } finally {
    await eng.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apyUSD 循环贷自动恢复：live(running/paused) 恢复并拉起 WS、saveConfig 翻开对冲防绕过、L207/paused/瞬态重试与 cancelAutoResume', async () => {
  const dir = tempDir('apyx-ar-fl-');
  let now = 1_800_000_000_000;
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const rpcState = {
    now: () => now,
    vaultAddress: FL_VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: FL_OP_ADDR,
    paused: false,
    usdcBalance: 20_000n * 10n ** 6n,
    ethWei: 200_000_000_000_000_000n,
    failRpc: false,
  };
  const ws = makeDummyWsClass();

  const mkFl = (opts: { binding?: AccountBinding; maxAttempts?: number } = {}) => new ApyxFlashLoopEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: bn.connector,
    binanceBinding: opts.binding ?? BINANCE_A,
    createRpcClient: () => makeFlashLoopRpc(rpcState),
    WebSocketImpl: ws.Ctor,
    now: () => now,
    sleep: async () => {},
    autoResumeMaxAttempts: opts.maxAttempts ?? 3,
    autoResumeBackoffMs: [1_000, 1_000],
    log: () => {},
  });

  let fl = mkFl();
  try {
    await fl.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: MOCK_FL_MARKET_ID,
      wsRpcUrl: 'wss://eth-mainnet.example.invalid/ws',
    });

    // 1) live running（启用 Binance 对冲）-> drain -> 重启自动恢复并拉起 BlockHeadWatcher
    await fl.start({
      requestId: 'fl-s1', mode: 'live', expectedRevision: 1,
      confirmWallet: FL_VAULT_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    const wsBefore = ws.created;
    await fl.drain();

    // 瞬态 RPC 失败 -> pending -> 恢复后自动启动
    rpcState.failRpc = true;
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'pending');
    assert.equal(fl.busySymbols().has('STRCUSDT'), true);
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'stopped');
    assert.equal(fl.stateView().autoResume?.state, 'pending');
    assert.equal(fl.stateView().autoResume?.attempts, 1);

    rpcState.failRpc = false;
    now += 2_000;
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'running');
    assert.equal(fl.stateView().mode, 'live');
    assert.equal(fl.stateView().autoResume?.state, 'resumed');
    assert.ok(ws.created > wsBefore, '自动恢复 running 后应重新启动 WS BlockHeadWatcher');

    // 2) live paused + 低 USDC 余额 -> 重启恢复 paused（不拉起 WS）
    await fl.pause({ requestId: 'fl-p1', expectedSessionId: fl.stateView().sessionId }, 's1');
    const wsAfterPause = ws.created;
    await fl.drain();
    rpcState.usdcBalance = 50n * 10n ** 6n; // 低于单笔 equityPerTradeUsdc
    now += 2_000;
    fl = mkFl();
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'paused');
    assert.equal(fl.stateView().mode, 'live');
    assert.equal(ws.created, wsAfterPause, 'paused 恢复不应拉起 WS watcher');

    // 3) 防绕过：关闭对冲启实盘 -> 运行中 saveConfig 翻开 enableBinanceHedge=true -> 重启必须阻断
    rpcState.usdcBalance = 20_000n * 10n ** 6n;
    await fl.stop({ requestId: 'fl-stop1', expectedSessionId: fl.stateView().sessionId }, 's1');
    await fl.saveConfig({
      requestId: 'fl-cfg-off', expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 's1');
    await fl.start({
      requestId: 'fl-s2', mode: 'live', expectedRevision: 2,
      confirmWallet: FL_VAULT_ADDR,
    }, 's1');
    await fl.saveConfig({
      requestId: 'fl-cfg-on', expectedRevision: 2,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: true },
    }, 's1');
    await fl.drain();
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'blocked');
    assert.match(fl.stateView().autoResume?.message ?? '', /二次确认/);
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'stopped');

    // 4) halted 后 resetConsecutiveReverts 解除熔断但绝不自动恢复；L207 删钱包亦确定性阻断
    await fl.start({
      requestId: 'fl-s3', mode: 'live', expectedRevision: 3,
      confirmWallet: FL_VAULT_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await fl.stop({ requestId: 'fl-stop-rr', expectedSessionId: fl.stateView().sessionId }, 's1');
    await fl.resetConsecutiveReverts({ requestId: 'fl-rr1', confirmWallet: FL_VAULT_ADDR }, 's1');
    assert.equal(fl.store.getRuntimeIntentRaw(), null);

    await fl.start({
      requestId: 'fl-s4', mode: 'live', expectedRevision: 3,
      confirmWallet: FL_VAULT_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await fl.drain();
    rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'blocked');
    assert.match(fl.stateView().autoResume?.message ?? '', /热钱包/);

    // 5) 历史 3 元组遗留钱包文件（缺 expectedCodeHash / marketId）必须 fail-closed 阻断自动恢复，且不删除磁盘原文件
    await fl.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    });
    await fl.start({
      requestId: 'fl-s5-legacy', mode: 'live', expectedRevision: 3,
      confirmWallet: FL_VAULT_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await fl.drain();
    writeFileSync(
      join(dir, FLASH_LOOP_WALLET_FILE),
      JSON.stringify({
        operatorPrivateKey: FL_OP_PK,
        vaultAddress: FL_VAULT_ADDR,
        expectedOwner: OWNER_ADDR,
      }),
    );
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'blocked');
    assert.match(fl.stateView().autoResume?.message ?? '', /热钱包|旧版|profile/);
    assert.equal(existsSync(join(dir, FLASH_LOOP_WALLET_FILE)), true, '旧版钱包文件不应被删除以便回滚');

    // 核实数据库 schema 版本零升级
    const db = new DatabaseSync(join(dir, FLASH_LOOP_DB_FILE), { readOnly: true });
    const ver = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    db.close();
    assert.equal(ver, FLASH_LOOP_SCHEMA_VERSION);
  } finally {
    await fl.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('双引擎 L205 协同与 HTTP cancel-auto-resume 只读令牌隔离', async () => {
  const dir = tempDir('apyx-ar-dual-http-');
  const h = createHarness();
  let now = 1_800_000_000_000;
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const execRpc = makeExecRpc({ now: () => now });
  const flRpc = makeFlashLoopRpc({ now: () => now });

  const mkManager = (allowConcurrentSameAccount = true) => openApyx(dir, {
    enableExec: true,
    enableFlashLoop: true,
    allowConcurrentSameAccount,
    binance: bn.connector,
    binanceBinding: BINANCE_A,
    now: () => now,
    execOverrides: { cowClient: cow.client, createRpcClient: () => execRpc, sleep: async () => {} },
    flashLoopOverrides: { createRpcClient: () => flRpc, sleep: async () => {} },
  }, { log: () => {} });

  let mgr = mkManager();
  const readTokens = createReadTokens({ dir });
  const readTok = readTokens.generate({ name: 'readonly-ar', scopes: ['public'] });
  let server: ReturnType<typeof createExecutorServer> | null = null;

  try {
    assert.ok(mgr.exec && mgr.flashLoop);
    await mgr.exec.setupWallet({ privateKey: EOA_PK });
    await mgr.flashLoop.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: MOCK_FL_MARKET_ID,
    });

    // 场景 A：apxUSD 实盘(占 STRCUSDT) + apyUSD 实盘无对冲(不占 STRCUSDT) -> 重启后可双双自动恢复
    await mgr.flashLoop.saveConfig({
      requestId: 'dual-fl-off', expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false },
    }, 's1');
    await mgr.exec.start({
      requestId: 'dual-cow-s1', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await mgr.flashLoop.start({
      requestId: 'dual-fl-s1', mode: 'live', expectedRevision: 2,
      confirmWallet: FL_VAULT_ADDR,
    }, 's1');
    await mgr.drain();

    now += 2_000;
    mgr = mkManager();
    await mgr.exec!.tick();
    await mgr.flashLoop!.maintenanceTick();
    assert.equal(mgr.exec!.stateView().status, 'running');
    assert.equal(mgr.flashLoop!.stateView().status, 'running');

    // 场景 B：严格互斥模式（allowConcurrentSameAccount: false）下强造两引擎同时带 STRCUSDT 对冲意图重启 -> 双向 L205 fail-closed 拦截
    await mgr.exec!.stop({ requestId: 'dual-cow-stop', expectedSessionId: mgr.exec!.stateView().sessionId }, 's1');
    await mgr.flashLoop!.stop({ requestId: 'dual-fl-stop', expectedSessionId: mgr.flashLoop!.stateView().sessionId }, 's1');
    await mgr.flashLoop!.saveConfig({
      requestId: 'dual-fl-on', expectedRevision: 2,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: true },
    }, 's1');
    await mgr.exec!.start({
      requestId: 'dual-cow-s2', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    mgr.flashLoop!.store.saveRuntimeIntent({
      version: 1,
      desiredStatus: 'running',
      mode: 'live',
      configRevision: 3,
      walletFingerprint: {
        vaultAddress: FL_VAULT_ADDR,
        operatorAddress: FL_OP_ADDR,
        expectedOwner: OWNER_ADDR,
        expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
        marketId: MOCK_FL_MARKET_ID,
      },
      enableBinanceHedge: true,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      updatedAt: now,
    });
    await mgr.drain();

    now += 2_000;
    mgr = mkManager(false);
    assert.equal(mgr.exec!.stateView().autoResume?.state, 'pending');
    assert.equal(mgr.flashLoop!.stateView().autoResume?.state, 'pending');
    await mgr.exec!.tick();
    assert.equal(mgr.exec!.stateView().status, 'stopped');
    assert.equal(mgr.exec!.stateView().autoResume?.state, 'blocked');
    assert.match(mgr.exec!.stateView().autoResume?.message ?? '', /L205/);

    // 场景 C：HTTP 路由鉴权 — 只读令牌调 cancel-auto-resume 返回 403，登录会话返回 200 并清除 pending
    const accessToken = 'ar-test-login-pass';
    server = createExecutorServer({
      executor: h.ex,
      accessToken,
      readTokens,
      moduleHttp: registerModuleHttp([apyxHttp(mgr.views)]),
      tradeRequests: { apyx: apyxTradeRequests(mgr.exec, mgr.flashLoop) },
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    for (const path of ['/api/apyx/exec/cancel-auto-resume', '/api/apyx/flash-loop/cancel-auto-resume']) {
      const r = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${readTok.token}`,
          'content-type': 'application/json',
          'x-pa-executor': '1',
        },
        body: '{}',
      });
      assert.equal(r.status, 403, `只读令牌访问 ${path} 必须 403`);
    }

    const login = await fetch(`${base}/login?token=${accessToken}`, { redirect: 'manual' });
    assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    // 未知字段须被 exactKeys(..., []) 返回 400 拒绝（P2-1）
    const badExtra = await fetch(`${base}/api/apyx/flash-loop/cancel-auto-resume`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ extra: 1 }),
    });
    assert.equal(badExtra.status, 400);

    const cancelRes = await fetch(`${base}/api/apyx/flash-loop/cancel-auto-resume`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: '{}',
    });
    assert.equal(cancelRes.status, 200);
    const body = await cancelRes.json() as { autoResume?: { state: string } };
    assert.equal(body.autoResume?.state, 'idle');
    assert.equal(mgr.flashLoop!.stateView().autoResume?.state, 'idle');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await mgr.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 审查回归 P0-1/P0-2/P1-1/P1-2/P1-3/P1-4/P2-2/P2-3：日亏按 intent.mode、首拍不渗漏公开价、满仓与瞬态保护、cancelAutoResume 409 竞态、halt 收敛与 eth_getCode 重试', async () => {
  // ---- A. apxUSD: P0-1 日亏隔离 + P0-2 重启首拍不渗漏 observe 公开价 + P1-1 满仓保护 + P1-2 cancel 409 + P1-3 halt 收敛 + P2-2 start L207 + P2-3 pending 改参即阻断 ----
  const dirA = tempDir('apyx-ar-r3a-');
  let now = 1_800_000_000_000;
  const cow = makeFakeCow();
  let quoteReads = 0;
  const bnState = { now: () => now, shortQty: '0', failBook: false, failNative: false };
  const baseBn = makeFakeBinance(bnState).connector;
  let failFirstQuoteOnly = false;
  const bnConnector = {
    ...baseBn,
    async quote(symbol: string, opts: { signal: AbortSignal }): Promise<Quote> {
      quoteReads++;
      if (failFirstQuoteOnly && quoteReads === 1) {
        throw new Error('transient first quote fail');
      }
      return baseBn.quote(symbol, opts);
    },
  } as unknown as VenueConnector;
  const rpcState = { now: () => now, usdcRaw: 50_000n * 10n ** 6n, usdcAllowRaw: 50_000n * 10n ** 6n, failRpc: false };

  const mkExec = () => new ApyxExecEngine({
    dataDir: dirA,
    getMonitorSnapshot: () => makeSnapshot(now),
    cowClient: cow.client,
    binance: bnConnector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => makeExecRpc(rpcState),
    now: () => now,
    sleep: async () => {},
    autoResumeBackoffMs: [500, 500],
    log: () => {},
  });

  let eng = mkExec();
  try {
    await eng.setupWallet({ privateKey: EOA_PK });
    await eng.start({
      requestId: 'r3a-s1', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    // P0-1(反方向): 注入 observe 模式当日巨亏 -9999，绝不可误拦 live 自动恢复
    eng.store.insertPosition({
      id: 'obs-loss-pos',
      mode: 'observe',
      walletMode: 'eoa',
      vaultAddress: null,
      tradingAddress: EOA_ADDR,
      binanceAccountKey: null,
      status: 'closed',
      apxQtyRaw: (1000n * 10n ** 18n).toString(),
      apxSoldRaw: (1000n * 10n ** 18n).toString(),
      entryUsdcRaw: (900n * 10n ** 6n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '0',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: -9999,
      openedAt: now - 10_000,
      closedAt: now - 1_000,
      updatedAt: now - 1_000,
      attentionReason: null,
    });
    await eng.drain();

    // P0-2: 重启首拍 Step 3 quote 失败（observe 回退监控公开价），Step 4.5 恢复时 quote 成功 -> 首拍必须立刻 return 不挂单，次拍才挂实盘单
    failFirstQuoteOnly = true;
    quoteReads = 0;
    const postsBefore = cow.postCalls;
    now += 2_000;
    eng = mkExec();
    await eng.tick();
    assert.equal(eng.stateView().status, 'running');
    assert.equal(eng.stateView().mode, 'live');
    assert.equal(cow.postCalls, postsBefore, 'P0-2: 恢复当拍禁止用恢复前 observe 公开价继续挂实盘单');

    // P1-2: 自动恢复完成后调用 cancelAutoResume 必须返回 409 already_resumed 且保留运行态与 runtime_intent
    await assert.rejects(
      () => eng.cancelAutoResume(),
      (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 409,
    );
    assert.equal(eng.stateView().status, 'running');
    assert.ok(eng.store.getRuntimeIntentRaw(), '409 拒绝后不得删除运行中的 runtime_intent');

    // 次拍正常按 live Binance 盘口挂单
    failFirstQuoteOnly = false;
    now += 2_000;
    await eng.tick();
    assert.ok(cow.postCalls > postsBefore, '次拍应使用实盘盘口正常挂单');

    // P0-1(正方向): 注入 live 当日已实现亏损超过 maxDailyLossUsd -> 重启必须确定性阻断
    eng.store.insertPosition({
      id: 'live-loss-pos',
      mode: 'live',
      walletMode: 'eoa',
      vaultAddress: null,
      tradingAddress: EOA_ADDR,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      status: 'closed',
      apxQtyRaw: (5000n * 10n ** 18n).toString(),
      apxSoldRaw: (5000n * 10n ** 18n).toString(),
      entryUsdcRaw: (4500n * 10n ** 6n).toString(),
      exitUsdcRaw: (3000n * 10n ** 6n).toString(),
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '0',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: -1500,
      openedAt: now - 10_000,
      closedAt: now - 1_000,
      updatedAt: now - 1_000,
      attentionReason: null,
    });
    await eng.drain();
    now += 2_000;
    eng = mkExec();
    await eng.tick();
    assert.equal(eng.stateView().status, 'stopped');
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.match(eng.stateView().autoResume?.message ?? '', /当日已实现亏损/);

    // 跨日清除当日亏损后测试 P1-1（满仓 USDC=0 仍有活跃实盘仓时重启照常恢复 running）
    now += 86_400_000;
    await eng.start({
      requestId: 'r3a-s2', mode: 'live', expectedRevision: 1,
      confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    eng.store.insertPosition({
      id: 'live-full-pos',
      mode: 'live',
      walletMode: 'eoa',
      vaultAddress: null,
      tradingAddress: EOA_ADDR,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      status: 'hedged',
      apxQtyRaw: (5000n * 10n ** 18n).toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: (4500n * 10n ** 6n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '39.6',
      hedgedStrcQty: '39.6',
      unwoundStrcQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsd: 1.5,
      realizedPnlUsd: null,
      openedAt: now - 5_000,
      closedAt: null,
      updatedAt: now - 5_000,
      attentionReason: null,
    });
    const fullBuyValidTo = Math.floor((now - 10_000) / 1000);
    const fullBuyUid = packCowOrderUid(new Uint8Array(32).fill(0x99), EOA_ADDR, fullBuyValidTo);
    eng.store.insertCowOrder({
      orderUid: fullBuyUid,
      mode: 'live',
      walletMode: 'eoa',
      vaultAddress: null,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      side: 'buy_apx',
      tierIndex: 0,
      positionId: 'live-full-pos',
      owner: EOA_ADDR,
      sellToken: APYX_CONTRACTS.usdc,
      buyToken: APYX_CONTRACTS.apxUsd,
      sellAmountRaw: (4500n * 10n ** 6n).toString(),
      buyAmountRaw: (5000n * 10n ** 18n).toString(),
      executedSellRaw: (4500n * 10n ** 6n).toString(),
      executedBuyRaw: (5000n * 10n ** 18n).toString(),
      accountedApxRaw: (5000n * 10n ** 18n).toString(),
      limitPriceUsd: 0.9,
      anchorCrAtCreate: 0.99,
      discountPct: 9.09,
      validTo: fullBuyValidTo,
      status: 'filled',
      createdAt: now - 12_000,
      updatedAt: now - 5_000,
      cancelRequestedAt: null,
      error: null,
    });
    const proofDb = new DatabaseSync(join(dirA, APYX_EXEC_DB_FILE));
    proofDb.prepare(`
      UPDATE apyx_cow_orders
      SET finalized_proof_version = 1, finalized_anchor_hash = ?, finalized_block_hash = ?
      WHERE order_uid = ?
    `).run('0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32), fullBuyUid);
    proofDb.close();
    bnState.shortQty = '39.6';
    await eng.drain();
    rpcState.usdcRaw = 0n; // 满仓后钱包 USDC 为 0
    now += 2_000;
    eng = mkExec();
    await eng.tick();
    assert.equal(eng.stateView().status, 'running', 'P1-1: 有活跃实盘持仓时满仓低 USDC 仍应自动恢复 running 保障退出监控');
    assert.equal(eng.stateView().autoResume?.state, 'resumed');

    // P2-3: pending 期间 saveConfig 立即转为 blocked 并释放自动恢复锁
    await eng.drain();
    rpcState.failRpc = true;
    eng = mkExec();
    assert.equal(eng.stateView().autoResume?.state, 'pending');
    await eng.saveConfig({
      requestId: 'r3a-cfg-pending', expectedRevision: 1,
      config: { ...DEFAULT_APYX_EXEC_CONFIG, maxTotalUsdc: 8_000 },
    }, 's1');
    assert.equal(eng.stateView().autoResume?.state, 'blocked');
    assert.equal(eng.busy().some(r => r.includes('自动恢复')), false);
    rpcState.failRpc = false;

    // P2-2: 手动 start('live') 复核磁盘钱包 L207
    rmSync(join(dirA, APYX_WALLET_FILE), { force: true });
    await assert.rejects(
      () => eng.start({
        requestId: 'r3a-l207', mode: 'live', expectedRevision: 2,
        confirmWallet: EOA_ADDR, confirmBinanceAccount: BINANCE_A.accountId,
      }, 's1'),
      /钱包已移除或更换|L207/,
    );
  } finally {
    await eng.drain();
    rmSync(dirA, { recursive: true, force: true });
  }

  // ---- B. apxUSD Vault: P1-4 eth_getCode 瞬态 RPC 错误走重试而非永久阻断 ----
  const dirB = tempDir('apyx-ar-r3b-');
  const vaultAddr = computeCreateAddress(EOA_ADDR, 0);
  const cowB = makeFakeCow();
  const bnB = makeFakeBinance({ now: () => now, shortQty: '0' });
  const rpcB = {
    now: () => now,
    ethWei: 200_000_000_000_000_000n,
    usdcRaw: 50_000n * 10n ** 6n,
    usdcAllowRaw: 50_000n * 10n ** 6n,
    failGetCode: false,
    vault: {
      address: vaultAddr, owner: OWNER_ADDR, operator: EOA_ADDR, paused: false,
    },
  };
  const mkVaultExec = () => new ApyxExecEngine({
    dataDir: dirB,
    getMonitorSnapshot: () => makeSnapshot(now),
    cowClient: cowB.client,
    binance: bnB.connector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => makeExecRpc(rpcB),
    now: () => now,
    sleep: async () => {},
    autoResumeBackoffMs: [500, 500],
    log: () => {},
  });
  let engB = mkVaultExec();
  try {
    await engB.setupWallet({
      mode: 'vault',
      operatorPrivateKey: EOA_PK,
      vaultAddress: vaultAddr,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_COW_VAULT_CODE_HASH,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
    });
    await engB.start({ requestId: 'r3b-s1', mode: 'live', expectedRevision: 1, confirmWallet: vaultAddr, confirmBinanceAccount: BINANCE_A.accountId }, 's1');
    await engB.drain();

    rpcB.failGetCode = true;
    now += 2_000;
    engB = mkVaultExec();
    await engB.tick();
    assert.equal(engB.stateView().autoResume?.state, 'pending', 'P1-4: eth_getCode 瞬态报错不得永久销毁 runtime_intent');
    assert.ok(engB.store.getRuntimeIntentRaw());

    rpcB.failGetCode = false;
    now += 2_000;
    await engB.tick();
    assert.equal(engB.stateView().status, 'running');
    assert.equal(engB.stateView().autoResume?.state, 'resumed');
  } finally {
    await engB.drain();
    rmSync(dirB, { recursive: true, force: true });
  }

  // ---- C. apyUSD 循环贷: P1-1(无仓瞬态高利率退避重试 + 有仓满仓高利率仍恢复) + P1-2(cancel 409) + P1-3(triggerHalt 收敛) + observe 恢复 + Vault paused ----
  const dirC = tempDir('apyx-ar-r3c-');
  let borrowApy = 0.08;
  const bnC = makeFakeBinance({ now: () => now, shortQty: '0' });
  const rpcC = {
    now: () => now,
    vaultAddress: FL_VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: FL_OP_ADDR,
    paused: false,
    usdcBalance: 20_000n * 10n ** 6n,
    collateralApy: 0n,
    borrowShares: 0n,
    debtUsdc: 0n,
    ethWei: 200_000_000_000_000_000n,
    failRpc: false,
  };
  const mkFlC = () => new ApyxFlashLoopEngine({
    dataDir: dirC,
    getMonitorSnapshot: () => makeSnapshot(now, { morphoBorrowApy: borrowApy }),
    binance: bnC.connector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => makeFlashLoopRpc(rpcC),
    now: () => now,
    sleep: async () => {},
    autoResumeBackoffMs: [500, 500],
    log: () => {},
  });
  let flC = mkFlC();
  try {
    // observe 自动恢复
    await flC.start({ requestId: 'r3c-obs', mode: 'observe', expectedRevision: 1 }, 's1');
    await flC.drain();
    now += 2_000;
    flC = mkFlC();
    await flC.maintenanceTick();
    assert.equal(flC.stateView().status, 'running');
    assert.equal(flC.stateView().mode, 'observe');
    await flC.stop({ requestId: 'r3c-obs-stop', expectedSessionId: flC.stateView().sessionId }, 's1');

    // 绑定金库并开启实盘无对冲
    await flC.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: MOCK_FL_MARKET_ID,
    });
    await flC.saveConfig({
      requestId: 'r3c-cfg', expectedRevision: 1,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG, enableBinanceHedge: false, maxMorphoBorrowApyPct: 25 },
    }, 's1');
    await flC.start({ requestId: 'r3c-live', mode: 'live', expectedRevision: 2, confirmWallet: FL_VAULT_ADDR }, 's1');
    await flC.drain();

    // P1-1(无仓瞬态高利率): 走 pending 退避，利率回落后自动恢复
    borrowApy = 0.45;
    now += 2_000;
    flC = mkFlC();
    await flC.maintenanceTick();
    assert.equal(flC.stateView().status, 'stopped');
    assert.equal(flC.stateView().autoResume?.state, 'pending', '无仓高借贷利率应走瞬态重试而非永久销毁意图');
    assert.ok(flC.store.getRuntimeIntentRaw());

    borrowApy = 0.08;
    now += 2_000;
    await flC.maintenanceTick();
    assert.equal(flC.stateView().status, 'running');
    assert.equal(flC.stateView().autoResume?.state, 'resumed');

    // P1-2: 已恢复后调 cancelAutoResume 必须返回 409 already_resumed
    await assert.rejects(
      () => flC.cancelAutoResume(),
      (err: unknown) => err instanceof Error && 'status' in err && (err as { status: number }).status === 409,
    );
    assert.equal(flC.stateView().status, 'running');

    // P1-1(满仓有活跃实盘杠杆仓 + USDC=0 + 高利率 45%): 仍自动恢复 running 保护仓位
    flC.store.insertPosition({
      id: 'fl-active-1',
      mode: 'live',
      status: 'hedged',
      vaultAddress: FL_VAULT_ADDR,
      equityUsdc: 2000,
      debtUsdc: 3600,
      collateralApy: 4300,
      equityUsdcRaw: (2000n * 10n ** 6n).toString(),
      debtUsdcRaw: (3600n * 10n ** 6n).toString(),
      collateralApyRaw: (4300n * 10n ** 18n).toString(),
      borrowSharesRaw: (3600n * 10n ** 12n).toString(),
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.3,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: (145n * 10n ** 16n).toString(),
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
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      closedAt: null,
    });
    await flC.drain();
    rpcC.usdcBalance = 0n;
    rpcC.collateralApy = 4300n * 10n ** 18n;
    rpcC.borrowShares = 3600n * 10n ** 12n;
    rpcC.debtUsdc = 3600n * 10n ** 6n;
    borrowApy = 0.45;
    now += 2_000;
    flC = mkFlC();
    await flC.maintenanceTick();
    assert.equal(flC.stateView().status, 'running', 'P1-1: 有活跃杠杆仓时满仓与高借贷利率仍应恢复 running 保障防强平保护');

    // P1-3 + Vault paused: 连续回滚触发或 Vault paused 时收敛为 blocked，绝不滞留 pending
    await flC.drain();
    rpcC.paused = true;
    now += 2_000;
    flC = mkFlC();
    await flC.maintenanceTick();
    assert.equal(flC.stateView().status, 'stopped');
    assert.equal(flC.stateView().autoResume?.state, 'blocked');
    assert.match(flC.stateView().autoResume?.message ?? '', /暂停状态/);
  } finally {
    await flC.drain();
    rmSync(dirC, { recursive: true, force: true });
  }
});

test('R3 Round-1 回归 [P1-1 / P1-5]：pendingAutoResume 期间 L207 删盘吊销立即清空 runtime_intent 并转 blocked，且 cancelAutoResume 并发打断在途预检', async () => {
  // 1) ApyxFlashLoopEngine P1-1：重启加载 pendingAutoResume 后，首拍前删盘（L207）-> maintenanceTick 触发 purgeRevokedWalletMemory
  //    必须立即将 autoResumeView 收敛为 blocked、清除 SQLite runtime_intent 并仅发 1 条告警，重新拷回钱包再重启也不会复活实盘！
  const dirFl = tempDir('apyx-ar-r1-fl-l207-');
  let now = 1_800_000_000_000;
  const bn = makeFakeBinance({ now: () => now });
  const flRpc = makeFlashLoopRpc({ now: () => now });
  const flAlerts: Array<{ cat: string; text: string }> = [];
  const mkFl = (customBinance?: VenueConnector) => new ApyxFlashLoopEngine({
    dataDir: dirFl,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: customBinance ?? bn.connector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => flRpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (cat, text) => flAlerts.push({ cat, text }),
    log: () => {},
  });
  let fl = mkFl();
  try {
    await fl.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    });
    await fl.start({
      requestId: 'r1-fl-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: FL_VAULT_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    const savedWalletRaw = readFileSync(join(dirFl, FLASH_LOOP_WALLET_FILE), 'utf8');
    await fl.drain();

    // 重启进入 pendingAutoResume，但首拍前删除磁盘钱包文件（L207）
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'pending');
    flAlerts.length = 0;
    rmSync(join(dirFl, FLASH_LOOP_WALLET_FILE), { force: true });
    now += 35_000;
    await fl.maintenanceTick();
    assert.equal(fl.stateView().status, 'stopped');
    assert.equal(fl.stateView().autoResume?.state, 'blocked', 'P1-1: L207 删盘后 autoResume 必须立即转 blocked 而非永久卡死 pending');
    assert.equal(fl.store.getRuntimeIntentRaw(), null, 'P1-1: L207 删盘必须同步清空 SQLite runtime_intent');
    assert.equal(flAlerts.filter(a => a.cat === 'apyx-fault').length, 1, 'P1-1: L207 阻断告警应只发 1 条');

    // 将旧钱包文件拷回磁盘再重启 -> 不得自动复活实盘
    writeFileSync(join(dirFl, FLASH_LOOP_WALLET_FILE), savedWalletRaw);
    await fl.drain();
    fl = mkFl();
    assert.equal(fl.stateView().autoResume?.state, 'idle');
    assert.equal(fl.stateView().status, 'stopped');

    // 2) ApyxFlashLoopEngine P1-5：tryAutoResume 阻塞在慢速 Binance readRules 预检期间，并发 cancelAutoResume 必须立刻中止并返回 200（绝不切为 running 再抛 409）
    await fl.start({
      requestId: 'r1-fl-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: FL_VAULT_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await fl.drain();

    let rulesStartedResolve!: () => void;
    const rulesStarted = new Promise<void>(resolve => { rulesStartedResolve = resolve; });
    const slowBinanceFl: VenueConnector = {
      ...bn.connector,
      async instrument(symbol: string, opts: Parameters<VenueConnector['instrument']>[1]): Promise<Instrument> {
        rulesStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          if (opts.signal.aborted) { reject(new Error('aborted')); return; }
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return bn.connector.instrument(symbol, opts);
      },
    } as unknown as VenueConnector;
    fl = mkFl(slowBinanceFl);
    assert.equal(fl.stateView().autoResume?.state, 'pending');
    const tickPromise = fl.maintenanceTick();
    await rulesStarted;
    const cancelRes = await fl.cancelAutoResume();
    await tickPromise;
    assert.equal(cancelRes.status, 'stopped', 'P1-5: 并发 cancelAutoResume 必须阻止在途预检切入 running');
    assert.equal(cancelRes.autoResume?.state, 'idle');
    assert.equal(fl.store.getRuntimeIntentRaw(), null);
  } finally {
    await fl.drain();
    rmSync(dirFl, { recursive: true, force: true });
  }

  // 3) ApyxExecEngine P1-1 & P1-5 同构核验
  const dirEx = tempDir('apyx-ar-r1-exec-l207-');
  const cow = makeFakeCow();
  const execRpc = makeExecRpc({ now: () => now });
  const execAlerts: Array<{ cat: string; text: string }> = [];
  const mkExec = (customBinance?: VenueConnector) => new ApyxExecEngine({
    dataDir: dirEx,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: customBinance ?? bn.connector,
    binanceBinding: BINANCE_A,
    cowClient: cow.client,
    createRpcClient: () => execRpc,
    now: () => now,
    sleep: async () => {},
    onAlert: (cat, text) => execAlerts.push({ cat, text }),
    log: () => {},
  });
  let ex = mkExec();
  try {
    await ex.setupWallet({ mode: 'eoa', privateKey: EOA_PK });
    await ex.start({
      requestId: 'r1-ex-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    const savedExWallet = readFileSync(join(dirEx, APYX_WALLET_FILE), 'utf8');
    await ex.drain();

    // P1-1: 重启 pending 后删盘 -> 触发 start('live') 经 verifyDiskWalletForLive -> purgeRevokedWalletMemory 收敛 blocked 并清 intent
    ex = mkExec();
    assert.equal(ex.stateView().autoResume?.state, 'pending');
    execAlerts.length = 0;
    rmSync(join(dirEx, APYX_WALLET_FILE), { force: true });
    await assert.rejects(
      () => ex.start({
        requestId: 'r1-ex-start-after-del',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: EOA_ADDR,
        confirmBinanceAccount: BINANCE_A.accountId,
      }, 's1'),
      /L207|移除|吊销/,
    );
    assert.equal(ex.stateView().autoResume?.state, 'blocked');
    assert.equal(ex.store.getRuntimeIntentRaw(), null);
    assert.equal(execAlerts.filter(a => a.cat === 'apyx-fault').length, 1);

    // 拷回旧钱包再重启，intent 不复活；重开实盘测 P1-5 并发 cancelAutoResume 打断慢预检
    writeFileSync(join(dirEx, APYX_WALLET_FILE), savedExWallet);
    await ex.drain();
    ex = mkExec();
    assert.equal(ex.stateView().autoResume?.state, 'idle');
    await ex.start({
      requestId: 'r1-ex-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await ex.drain();

    let exRulesStartedResolve!: () => void;
    const exRulesStarted = new Promise<void>(resolve => { exRulesStartedResolve = resolve; });
    const slowBinanceEx: VenueConnector = {
      ...bn.connector,
      async instrument(symbol: string, opts: Parameters<VenueConnector['instrument']>[1]): Promise<Instrument> {
        exRulesStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          if (opts.signal.aborted) { reject(new Error('aborted')); return; }
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return bn.connector.instrument(symbol, opts);
      },
    } as unknown as VenueConnector;
    ex = mkExec(slowBinanceEx);
    const exTickPromise = ex.tick(new AbortController().signal);
    await exRulesStarted;
    const exCancel = await ex.cancelAutoResume();
    await exTickPromise;
    assert.equal(exCancel.status, 'stopped', 'P1-5: CoW 并发 cancelAutoResume 必须打断在途预检并保持 stopped');
    assert.equal(exCancel.autoResume?.state, 'idle');
    assert.equal(ex.store.getRuntimeIntentRaw(), null);
  } finally {
    await ex.drain();
    rmSync(dirEx, { recursive: true, force: true });
  }

  // 4) ApyxExecEngine P1-D：Vault 模式下 tryAutoResume 阻塞在慢速预检时，并发 vaultEmergencyPause 必须立即打断并直接转 halted（不先切 running）
  const dirVault = tempDir('apyx-ar-r2-p1d-');
  const vaultAddr = '0x6666666666666666666666666666666666666666';
  const vaultRpc = makeExecRpc({
    now: () => now,
    vault: {
      address: vaultAddr,
      owner: OWNER_ADDR,
      operator: EOA_ADDR,
      paused: false,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
      runtimeCode: MOCK_COW_VAULT_CODE,
    },
  });
  const mkVaultExec = (customBinance?: VenueConnector) => new ApyxExecEngine({
    dataDir: dirVault,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: customBinance ?? bn.connector,
    binanceBinding: BINANCE_A,
    cowClient: cow.client,
    createRpcClient: () => vaultRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  let vex = mkVaultExec();
  try {
    await vex.setupWallet({
      mode: 'vault',
      operatorPrivateKey: EOA_PK,
      vaultAddress: vaultAddr,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_COW_VAULT_CODE_HASH,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
    });
    await vex.start({
      requestId: 'r2-p1d-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: vaultAddr,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await vex.drain();

    let vRulesStartedResolve!: () => void;
    const vRulesStarted = new Promise<void>(resolve => { vRulesStartedResolve = resolve; });
    const slowBinanceVault: VenueConnector = {
      ...bn.connector,
      async instrument(symbol: string, opts: Parameters<VenueConnector['instrument']>[1]): Promise<Instrument> {
        vRulesStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          if (opts.signal.aborted) { reject(new Error('aborted')); return; }
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return bn.connector.instrument(symbol, opts);
      },
    } as unknown as VenueConnector;
    vex = mkVaultExec(slowBinanceVault);
    assert.equal(vex.stateView().autoResume?.state, 'pending');
    const vTickPromise = vex.tick(new AbortController().signal);
    await vRulesStarted;
    const pausedRes = await vex.vaultEmergencyPause({ requestId: 'r2-p1d-ep', confirmWallet: vaultAddr }, 's1');
    await vTickPromise;
    assert.equal(pausedRes.status, 'halted', 'P1-D: vaultEmergencyPause 必须立即打断在途自动恢复并转 halted');
    assert.equal(pausedRes.autoResume?.state, 'idle');
    assert.equal(vex.store.getRuntimeIntentRaw(), null);
  } finally {
    await vex.drain();
    rmSync(dirVault, { recursive: true, force: true });
  }

  // 5) Round-3 回归 [P1-1 / P1-2]：
  //    (a) ApyxHedger.recoverUnsettledHedges 在中止信号下不误把健康仓升级为 attention/halted；
  //    (b) vaultEmergencyPause 传错 confirmWallet 或幂等重放不破坏 pending 态；RPC 502 失败时不残留僵尸 pending 或死锁 busy()。
  const dirR3 = tempDir('apyx-ar-r3-p1-');
  const r3VaultAddr = '0x7777777777777777777777777777777777777777';
  const baseVaultRpc = makeExecRpc({
    now: () => now,
    vault: {
      address: r3VaultAddr,
      owner: OWNER_ADDR,
      operator: EOA_ADDR,
      paused: false,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
      runtimeCode: MOCK_COW_VAULT_CODE,
    },
  });
  let failEstimateGas = false;
  const r3Rpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_estimateGas' && failEstimateGas) throw new RpcError(-32000, 'estimateGas unavailable', method);
      return baseVaultRpc.request(method, params);
    },
    async batch(calls) {
      const results = await baseVaultRpc.batch(calls);
      if (!failEstimateGas) return results;
      return calls.map((c, i) => c.method === 'eth_estimateGas'
        ? { ok: false, error: new RpcError(-32000, 'estimateGas unavailable', c.method) }
        : results[i]!);
    },
  };
  let queryAbortResolve!: () => void;
  const queryAbortStarted = new Promise<void>(resolve => { queryAbortResolve = resolve; });
  const slowQueryBinance: VenueConnector = {
    ...bn.connector,
    async query(_binding: AccountBinding, _ref: unknown, opts?: { signal?: AbortSignal }): Promise<OrderReport | null> {
      queryAbortResolve();
      await new Promise<void>((_resolve, reject) => {
        if (opts?.signal?.aborted) { reject(new Error('aborted')); return; }
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return null;
    },
  } as unknown as VenueConnector;
  const mkR3Exec = (customBinance?: VenueConnector) => new ApyxExecEngine({
    dataDir: dirR3,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: customBinance ?? bn.connector,
    binanceBinding: BINANCE_A,
    cowClient: cow.client,
    createRpcClient: () => r3Rpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  let r3ex = mkR3Exec();
  try {
    await r3ex.setupWallet({
      mode: 'vault',
      operatorPrivateKey: EOA_PK,
      vaultAddress: r3VaultAddr,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_COW_VAULT_CODE_HASH,
      domainName: MOCK_COW_DOMAIN_NAME,
      domainVersion: MOCK_COW_DOMAIN_VERSION,
    });
    await r3ex.start({
      requestId: 'r3-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: r3VaultAddr,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await r3ex.drain();

    // (b1) 重启 pending 期间：错填 confirmWallet 不破坏 pendingAutoResume
    r3ex = mkR3Exec();
    assert.equal(r3ex.stateView().autoResume?.state, 'pending');
    await assert.rejects(
      () => r3ex.vaultEmergencyPause({ requestId: 'r3-ep-wrong', confirmWallet: OWNER_ADDR }, 's1'),
      /确认地址与当前 Vault 金库地址不一致/,
    );
    assert.equal(r3ex.stateView().autoResume?.state, 'pending', 'P1-2: 参数错配不得误取消 pendingAutoResume');
    // 幂等重放先前已落库的 requestId（携带有效 confirmWallet，真正命中 isFreshCommandRequest）同样不得破坏 pendingAutoResume
    await assert.rejects(
      () => r3ex.vaultEmergencyPause({ requestId: 'r3-start-1', confirmWallet: r3VaultAddr }, 's1'),
      /request_reused|已被用于不同操作/,
    );
    assert.equal(r3ex.stateView().autoResume?.state, 'pending', 'R4 P2-2: 有效地址但已落库 requestId 重放不得误取消 pendingAutoResume');
    // emergencyCancel 携带非法格式 expectedSessionId 同样不得误取消 pendingAutoResume
    await assert.rejects(
      () => r3ex.emergencyCancel({ requestId: 'r4-ec-bad-session', expectedSessionId: 'bad' }, 's1'),
      /invalid_session_id|expectedSessionId/,
    );
    assert.equal(r3ex.stateView().autoResume?.state, 'pending', 'R4 P2-1: 非法 expectedSessionId 不得误取消 pendingAutoResume');

    // (b2) 有效 vaultEmergencyPause 遇到链上 RPC 502 失败 -> 自动恢复必须收敛为 blocked（清空 runtime_intent 并释放 busy()，绝不残留僵尸 pending！）
    failEstimateGas = true;
    await assert.rejects(
      () => r3ex.vaultEmergencyPause({ requestId: 'r3-ep-rpc502', confirmWallet: r3VaultAddr }, 's1'),
      /估算 Vault 链上交易失败|rpc_failed|vault_tx_failed/,
    );
    failEstimateGas = false;
    assert.equal(r3ex.stateView().autoResume?.state, 'blocked', 'P1-2: 急停失败后绝不可残留僵尸 pending');
    assert.equal(r3ex.store.getRuntimeIntentRaw(), null, 'P1-2: 急停失败后必须同步清空 runtime_intent');
    assert.equal(r3ex.busy().length, 0, 'P1-2: 急停失败后不得死锁 busy() 与 STRCUSDT');

    // (a) ApyxHedger.recoverUnsettledHedges 在中止信号下不得误标健康仓 attention 或 triggerHalt
    r3ex.store.insertPosition({
      id: 'pos-r3-hedge-abort',
      mode: 'live',
      walletMode: 'vault',
      vaultAddress: r3VaultAddr,
      tradingAddress: r3VaultAddr,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      status: 'hedging',
      apxQtyRaw: (1000n * 10n ** 18n).toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: (900n * 10n ** 6n).toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '8.00',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: now - 5_000,
      closedAt: null,
      updatedAt: now - 5_000,
      attentionReason: null,
    });
    r3ex.store.upsertHedgeInflight({
      clientOrderId: 'apx-r3-abort-h1',
      positionId: 'pos-r3-hedge-abort',
      mode: 'live',
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      role: 'hedge',
      attempt: 1,
      symbol: 'STRCUSDT',
      side: 'sell',
      positionSide: 'short',
      reduceOnly: false,
      orderType: 'LIMIT_IOC',
      limitPrice: '99.50',
      qty: '8.00',
      filledQty: '0',
      avgPrice: null,
      feeUsd: 0,
      status: 'unknown',
      remoteId: 'rm-r3-1',
      sentAt: now - 4_000,
      ackAt: null,
      error: 'timeout',
    });
    await r3ex.drain();
    r3ex = mkR3Exec(slowQueryBinance);
    const abortCtrl = new AbortController();
    const recovPromise = r3ex.recoverOnBoot(abortCtrl.signal);
    await queryAbortStarted;
    abortCtrl.abort();
    await recovPromise;
    assert.equal(r3ex.store.getPosition('pos-r3-hedge-abort')?.status, 'hedging', 'P1-1: 中止 recoverOnBoot 不得将未结对冲仓误标 attention');
    assert.notEqual(r3ex.stateView().status, 'halted', 'P1-1: 中止 recoverOnBoot 不得误触发 halted');
  } finally {
    await r3ex.drain();
    rmSync(dirR3, { recursive: true, force: true });
  }

  // (c) R4 [P1 / P2-2]：ApyxFlashLoopEngine.vaultEmergencyPause 在途同 (subject, requestId) 冲突不误抢占，且有效急停遇到 RPC 失败时必须收敛为 blocked 并释放 busy()
  const dirFlR4 = tempDir('apyx-ar-r4-fl-ep-');
  const baseFlRpc = makeFlashLoopRpc({ now: () => now });
  let failFlEstimateGas = false;
  const r4FlRpc: RpcClient = {
    async request(method, params) {
      if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
      if (method === 'eth_estimateGas') {
        if (failFlEstimateGas) throw new RpcError(-32000, 'estimateGas unavailable', 'eth_estimateGas');
        return '0x30d40';
      }
      return baseFlRpc.request(method, params);
    },
    async batch(calls) {
      const results: RpcOutcome[] = [];
      for (const c of calls) {
        if (c.method === 'eth_maxPriorityFeePerGas') {
          results.push({ ok: true, result: '0x3b9aca00' });
        } else if (c.method === 'eth_estimateGas') {
          results.push(failFlEstimateGas
            ? { ok: false, error: new RpcError(-32000, 'estimateGas unavailable', c.method) }
            : { ok: true, result: '0x30d40' });
        } else {
          const [single] = await baseFlRpc.batch([c]);
          results.push(single!);
        }
      }
      return results;
    },
  };
  let flInstrStartedResolve!: () => void;
  const flInstrStarted = new Promise<void>(resolve => { flInstrStartedResolve = resolve; });
  let flInstrAborted = false;
  const slowFlBinance: VenueConnector = {
    ...bn.connector,
    async instrument(symbol: string, opts: Parameters<VenueConnector['instrument']>[1]): Promise<Instrument> {
      flInstrStartedResolve();
      await new Promise<void>((_resolve, reject) => {
        if (opts.signal.aborted) { flInstrAborted = true; reject(new Error('aborted')); return; }
        opts.signal.addEventListener('abort', () => { flInstrAborted = true; reject(new Error('aborted')); }, { once: true });
      });
      return bn.connector.instrument(symbol, opts);
    },
  } as unknown as VenueConnector;
  const mkR4Fl = (customBinance?: VenueConnector) => new ApyxFlashLoopEngine({
    dataDir: dirFlR4,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: customBinance ?? bn.connector,
    binanceBinding: BINANCE_A,
    createRpcClient: () => r4FlRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  let r4fl = mkR4Fl();
  try {
    await r4fl.setupWallet({
      operatorPrivateKey: FL_OP_PK,
      vaultAddress: FL_VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_FL_VAULT_CODE_HASH,
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
    });
    await r4fl.start({
      requestId: 'r4-fl-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: FL_VAULT_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await r4fl.drain();

    r4fl = mkR4Fl(slowFlBinance);
    assert.equal(r4fl.stateView().autoResume?.state, 'pending');
    const tickP = r4fl.maintenanceTick();
    await flInstrStarted;

    // 排队一个同 (subject, requestId) 但必败（expectedRevision=999 -> 409 config_changed，不触发 saveConfig 自己的 blockAutoResume）的在途命令进入 inFlightCommands
    const queuedCfgP = r4fl.saveConfig({
      requestId: 'r4-fl-inflight-1',
      expectedRevision: 999,
      config: { ...DEFAULT_FLASH_LOOP_CONFIG },
    }, 's1');
    // 提前挂上拒绝捕手，避免排队失败在 await 之前成为未处理 rejection
    const queuedCfgErrP = queuedCfgP.then(() => null, (err: unknown) => err);

    // (c1) 并发同 (subject, requestId) 携带有效 confirmWallet 触发 vaultEmergencyPause -> 必须抛 409 且绝不抢占 pending 或中止在途预检
    await assert.rejects(
      () => r4fl.vaultEmergencyPause({ requestId: 'r4-fl-inflight-1', confirmWallet: FL_VAULT_ADDR }, 's1'),
      /正在用于不同操作|request_reused/,
    );
    assert.equal(flInstrAborted, false, 'R4 P1: 同 (subject, requestId) 在途冲突不得触发 preemptAutoResumeForEmergency');
    assert.equal(r4fl.stateView().autoResume?.state, 'pending');

    // (c2) 重放已落库 requestId（有效 confirmWallet）同样不得抢占
    await assert.rejects(
      () => r4fl.vaultEmergencyPause({ requestId: 'r4-fl-start-1', confirmWallet: FL_VAULT_ADDR }, 's1'),
      /已被用于不同操作|request_reused/,
    );
    assert.equal(flInstrAborted, false, 'R4 P1: 已落库 requestId 重放不得触发 preemptAutoResumeForEmergency');
    assert.equal(r4fl.stateView().autoResume?.state, 'pending');

    // (c3) 全新有效 vaultEmergencyPause 遇到 RPC 失败 -> 必须抢占中止在途预检，并由 vaultEmergencyPause 自身的 finalizePreempt 收敛为 blocked、清空 runtime_intent 并释放 busy()
    failFlEstimateGas = true;
    await assert.rejects(
      () => r4fl.vaultEmergencyPause({ requestId: 'r4-fl-ep-fail', confirmWallet: FL_VAULT_ADDR }, 's1'),
      /estimateGas|rpc_failed|估算|失败/,
    );
    failFlEstimateGas = false;
    await tickP;
    const queuedCfgErr = await queuedCfgErrP;
    assert.ok(queuedCfgErr instanceof Error && /已被其他页面修改|config_changed/.test(queuedCfgErr.message), 'R5 P2: 排队 saveConfig 应仅因版本冲突失败，不得掩蔽急停自身的 finalizePreempt');
    assert.equal(flInstrAborted, true, 'R4 P2-2: 有效急停应立即中止在途自动恢复预检');
    assert.equal(r4fl.stateView().autoResume?.state, 'blocked', 'R4 P2-2: 循环贷急停失败后必须收敛为 blocked，不残留僵尸 pending');
    assert.match(r4fl.stateView().autoResume?.message ?? '', /急停/, 'R5 P2: blocked 原因必须来自急停自身的 finalizePreempt 而非参数保存');
    assert.equal(r4fl.store.getRuntimeIntentRaw(), null, 'R4 P2-2: 循环贷急停失败后必须清空 runtime_intent');
    assert.equal(r4fl.busy().length, 0, 'R4 P2-2: 循环贷急停失败后必须释放 busy()');

    // (d) R5 [P1]：部分平仓遗留 unwinding 在 recoverOnBoot 执行 unwindShort 时被中止 -> 必须保留 unwinding 供下次恢复继续平掉超额空单，绝不可误改回 hedged 或 attention
    r4fl.store.insertPosition({
      id: 'pos-r5-partial-unwind-abort',
      mode: 'live',
      status: 'unwinding',
      vaultAddress: FL_VAULT_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_A),
      equityUsdc: 1000,
      debtUsdc: 1500,
      collateralApy: 2000,
      equityUsdcRaw: (1000n * 10n ** 6n).toString(),
      debtUsdcRaw: (1500n * 10n ** 6n).toString(),
      collateralApyRaw: (2000n * 10n ** 18n).toString(),
      borrowSharesRaw: (750n * 10n ** 12n).toString(),
      closedCollateralApyRaw: (1000n * 10n ** 18n).toString(),
      repaidDebtUsdcRaw: (750n * 10n ** 6n).toString(),
      entryPriceUsdc: 1.25,
      entryAnchorCr: 0.99,
      entryVaultRate: 1.45,
      entryVaultRate18: (1_450_000_000_000_000_000n).toString(),
      routerUsed: 'paraswap',
      openTxHash: '0x' + '11'.repeat(32),
      closeTxHash: '0x' + '22'.repeat(32),
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '20.00',
      hedgeQty: '20.00',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '100.00',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 0,
      realizedPnlUsdc: 0,
      attentionReason: null,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      closedAt: null,
    });
    await r4fl.drain();

    let unwindInstrStartedResolve!: () => void;
    const unwindInstrStarted = new Promise<void>(resolve => { unwindInstrStartedResolve = resolve; });
    const slowUnwindBinance: VenueConnector = {
      ...bn.connector,
      async instrument(symbol: string, opts: Parameters<VenueConnector['instrument']>[1]): Promise<Instrument> {
        unwindInstrStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          if (opts.signal.aborted) { reject(new Error('aborted')); return; }
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return bn.connector.instrument(symbol, opts);
      },
    } as unknown as VenueConnector;
    r4fl = mkR4Fl(slowUnwindBinance);
    const r5AbortCtrl = new AbortController();
    const r5RecovP = r4fl.recoverOnBoot(r5AbortCtrl.signal);
    await unwindInstrStarted;
    r5AbortCtrl.abort();
    await r5RecovP;
    const afterAbortPos = r4fl.store.getPosition('pos-r5-partial-unwind-abort');
    assert.equal(afterAbortPos?.status, 'unwinding', 'R5 P1: 部分平仓 unwindShort 被中止后必须保留 unwinding 供下次恢复重试，严禁误标回 hedged 或 attention');
    assert.equal(afterAbortPos?.attentionReason, null);
  } finally {
    await r4fl.drain();
    rmSync(dirFlR4, { recursive: true, force: true });
  }
});

test('P1-7 + S5 共享 L205 子账本协调器与同步占号锁：双引擎并发实盘、互斥 TOCTOU 阻断、busy_inflight 不清错与降级 fail-closed', async () => {
  const dir = tempDir('apyx-ar-l205-shared-');
  let now = 1_800_000_000_000;
  const cow = makeFakeCow();
  const bnState = { now: () => now, shortQty: '5.00', longQty: '0' };
  const bnBase = makeFakeBinance(bnState);
  const bnConnector: VenueConnector = {
    ...bnBase.connector,
    async account(binding, symbols, opts) {
      const snap = await bnBase.connector.account(binding, symbols, opts);
      return {
        ...snap,
        positions: [
          ...(bnState.shortQty !== '0' ? [{ symbol: 'STRCUSDT', side: 'short' as const, quantity: bnState.shortQty, entryPrice: '100', unrealizedPnl: '0' }] : []),
          ...(bnState.longQty !== '0' ? [{ symbol: 'STRCUSDT', side: 'long' as const, quantity: bnState.longQty, entryPrice: '100', unrealizedPnl: '0' }] : []),
        ],
      };
    },
  };
  const execRpc = makeExecRpc({ now: () => now });
  const coordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });

  // 模拟兄弟引擎 flash_loop 在同一 Binance 账户持有 3.00 STRCUSDT 空仓
  let flOwnShort = '3.00';
  let flActive = true;
  coordinator.registerParticipant({
    engineId: 'flash_loop',
    accountKey: () => 'binance:mainnet:ar-acc-1:standard',
    readLedger: () => ({
      hasUnknownBinding: false,
      hasAttention: false,
      ownNetShort: flOwnShort,
      ledgerError: null,
      unsettledOrders: [],
      inFlightCount: 0,
      activeOnAccount: flActive,
    }),
    isExternallyBusy: () => flActive,
  });

  const engine = new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => makeSnapshot(now),
    binance: bnConnector,
    binanceBinding: BINANCE_A,
    l205Coordinator: coordinator,
    cowClient: cow.client,
    createRpcClient: () => execRpc,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });
  try {
    await engine.setupWallet({ mode: 'eoa', privateKey: EOA_PK });
    // 注入 CoW 自身 2.00 STRCUSDT 空仓及其已核实原买单（与 flash_loop 3.00 合并 = 5.00 == remoteShort）
    const buyApxRaw = (250n * 10n ** 18n).toString();
    const buyUsdcRaw = (225n * 10n ** 6n).toString();
    const buyUid = packCowOrderUid(bytesOf('0x' + '55'.repeat(32)), EOA_ADDR, Math.floor(now / 1000) + 120);
    engine.store.insertPosition({
      id: 'pos-l205-cow',
      mode: 'live',
      walletMode: 'eoa',
      vaultAddress: null,
      tradingAddress: EOA_ADDR,
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      status: 'hedged',
      apxQtyRaw: buyApxRaw,
      apxSoldRaw: '0',
      entryUsdcRaw: buyUsdcRaw,
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0.9,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: 0.99,
      hedgeRatio: 0.8,
      targetStrcQty: '2.00',
      hedgedStrcQty: '2.00',
      unwoundStrcQty: '0',
      hedgeAvgPrice: '100',
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: now - 5_000,
      closedAt: null,
      updatedAt: now - 5_000,
      attentionReason: null,
    });
    engine.store.insertCowOrder({
      orderUid: buyUid,
      mode: 'live',
      side: 'buy_apx',
      tierIndex: 0,
      positionId: 'pos-l205-cow',
      binanceAccountKey: 'binance:mainnet:ar-acc-1:standard',
      owner: EOA_ADDR,
      sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
      buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
      sellAmountRaw: buyUsdcRaw,
      buyAmountRaw: buyApxRaw,
      executedSellRaw: buyUsdcRaw,
      executedBuyRaw: buyApxRaw,
      accountedApxRaw: buyApxRaw,
      limitPriceUsd: 0.9,
      anchorCrAtCreate: 0.99,
      discountPct: 8,
      validTo: Math.floor(now / 1000) + 120,
      status: 'filled',
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      cancelRequestedAt: null,
      error: null,
    });
    const fakeHash = '0x' + (25_000_000).toString(16).padStart(64, '0');
    engine.store.confirmCowArchive(engine.store.getCowOrder(buyUid)!, 'filled', { hash: fakeHash, anchorHash: fakeHash }, now - 5_000);
    // 1) 同账户共享子账本核对通过（2.00 + 3.00 = 5.00）-> 解除双引擎粗粒度互锁，允许并发实盘启动！
    await engine.start({
      requestId: 'l205-shared-start',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    assert.equal(engine.stateView().status, 'running');
    assert.equal(engine.stateView().binance.l205BlockedReason, null);

    // 2) 外部额外空仓（remoteShort=6.00 > 5.00）零容忍立即阻断
    bnState.shortQty = '6.00';
    now += 20_000;
    await engine.tick();
    assert.match(engine.stateView().binance.l205BlockedReason ?? '', /超出 Apyx 合并账本/);

    // 3) 兄弟引擎在途对冲期间（busy_inflight），后台轮询严禁清空既有 l205BlockedReason！
    bnState.shortQty = '5.00';
    let releasePeerHedge!: () => void;
    const peerEntered = new Promise<void>(resolve => {
      void coordinator.enqueueHedge('binance:mainnet:ar-acc-1:standard', 'flash_loop', async () => {
        resolve();
        await new Promise<void>(r => { releasePeerHedge = r; });
      });
    });
    await peerEntered;
    now += 20_000;
    await engine.tick();
    assert.match(engine.stateView().binance.l205BlockedReason ?? '', /超出 Apyx 合并账本/, '在途对冲 busy_inflight 严禁 fail-open 清空既有 L205 阻断');
    releasePeerHedge();
    await coordinator.waitAccountIdle('binance:mainnet:ar-acc-1:standard', 2_000);
    now += 20_000;
    await engine.tick();
    assert.equal(engine.stateView().binance.l205BlockedReason, null, '远端恢复一致且无在途对冲后正常解除阻断');

    // 4) 兄弟引擎降级 fail-closed
    coordinator.markDegraded('flash_loop', 'flash-loop sqlite locked');
    now += 20_000;
    await engine.tick();
    assert.match(engine.stateView().binance.l205BlockedReason ?? '', /降级不可用/);
    coordinator.markDegraded('flash_loop', null);

    // 5) 严格互斥模式下同步占号锁彻底消除并发 start() TOCTOU
    const exclusiveCoord = createApyxL205Coordinator({ allowConcurrentSameAccount: false });
    const c1 = exclusiveCoord.beginActivation('flash_loop', 'binance:mainnet:ar-acc-1:standard');
    assert.equal(c1.ok, true);
    const c2 = exclusiveCoord.beginActivation('cow', 'binance:mainnet:ar-acc-1:standard');
    assert.equal(c2.ok, false);
    if (!c2.ok) assert.match(c2.reason, /并发启动/);
    if (c1.ok) exclusiveCoord.releaseActivation('flash_loop', c1.token);
    const c3 = exclusiveCoord.beginActivation('cow', 'binance:mainnet:ar-acc-1:standard');
    assert.equal(c3.ok, true);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#14 P2-3 / P3-3 回归：runtime_intent drainedAt 30m TTL 超期拒恢复、OOM 崩溃循环持久化上限与 tryAutoResume cappedCr 预检', async () => {
  const dir = tempDir('apyx-ar-p23-ttl-');
  let now = 1_800_000_000_000;
  let cappedCr = 0.99;
  let rpcOk = true;
  const cow = makeFakeCow();
  const bn = makeFakeBinance({ now: () => now, shortQty: '0' });
  const execRpc = makeExecRpc({ now: () => now });
  const mkEngine = (opts: { crashMax?: number } = {}) => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => {
      const s = makeSnapshot(now, { rpcOk });
      return { ...s, protocol: { ...s.protocol, cappedCr } };
    },
    binance: bn.connector,
    binanceBinding: BINANCE_A,
    cowClient: cow.client,
    createRpcClient: () => execRpc,
    now: () => now,
    sleep: async () => {},
    crashResumeMaxCount: opts.crashMax ?? 5,
    log: () => {},
  });

  let engine = mkEngine();
  try {
    await engine.setupWallet({ mode: 'eoa', privateKey: EOA_PK });
    await engine.start({
      requestId: 'ttl-start-1',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await engine.drain();

    // 1) drainedAt 超过 30 分钟 TTL -> 启动即确定性阻断自动恢复
    now += 31 * 60_000;
    engine = mkEngine();
    assert.equal(engine.stateView().autoResume?.state, 'blocked');
    assert.match(engine.stateView().autoResume?.message ?? '', /分钟.*拒绝自动恢复/);

    // 2) 手动 start() 重置崩溃计数；随后模拟 30 分钟内连续 3 次异常崩溃（不走 drain，上限设为 2）-> 第 3 次必须触发崩溃循环阻断
    await engine.start({
      requestId: 'ttl-start-2',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    engine.close(); // 模拟 OOM 异常崩溃
    now += 5_000;
    engine = mkEngine({ crashMax: 2 });
    assert.equal(engine.stateView().autoResume?.state, 'pending'); // 第 1 次崩溃恢复
    await engine.tick();
    assert.equal(engine.stateView().status, 'running');
    engine.close();

    now += 5_000;
    engine = mkEngine({ crashMax: 2 });
    assert.equal(engine.stateView().autoResume?.state, 'pending'); // 第 2 次崩溃恢复
    await engine.tick();
    assert.equal(engine.stateView().status, 'running');
    engine.close();

    now += 5_000;
    engine = mkEngine({ crashMax: 2 });
    assert.equal(engine.stateView().autoResume?.state, 'blocked', '连续崩溃次数达上限必须确定性阻断，防 OOM 无限循环自启');
    assert.match(engine.stateView().autoResume?.message ?? '', /崩溃循环/);

    // 3) P3-3 tryAutoResume cappedCr 预检：CR 跌破 minCappedCr 确定性阻断；rpcOk=false 瞬态退避
    await engine.start({
      requestId: 'ttl-start-3',
      mode: 'live',
      expectedRevision: 1,
      confirmWallet: EOA_ADDR,
      confirmBinanceAccount: BINANCE_A.accountId,
    }, 's1');
    await engine.drain();

    now += 5_000;
    rpcOk = false;
    engine = mkEngine();
    await engine.tick();
    assert.equal(engine.stateView().status, 'stopped');
    assert.equal(engine.stateView().autoResume?.state, 'pending', '主网监控暂不可用时应走瞬态退避重试');

    rpcOk = true;
    cappedCr = 0.80; // 低于默认 minCappedCr=0.88
    now += 10_000;
    await engine.tick();
    assert.equal(engine.stateView().status, 'stopped');
    assert.equal(engine.stateView().autoResume?.state, 'blocked', 'Capped CR 跌破安全下限时应确定性阻断自动恢复');
    assert.match(engine.stateView().autoResume?.message ?? '', /Capped CR.*跌破安全下限/);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#48 P2-1 回归：L205 协调器对已切走子账户的兄弟引擎仍核查目标 accountKey 历史账本，且 commitActivation 二次复核 ledgerError/hasUnknownBinding', () => {
  const ACC_A = 'binance:mainnet:acc-a:standard';
  const ACC_B = 'binance:mainnet:acc-b:standard';
  const coord = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
  let peerUnknown = false;
  let peerUnsettledOnA = true;
  coord.registerParticipant({
    engineId: 'cow',
    accountKey: () => ACC_A,
    readLedger: () => ({
      hasUnknownBinding: false,
      hasAttention: false,
      ownNetShort: '0',
      ledgerError: null,
      unsettledOrders: [],
      inFlightCount: 0,
      activeOnAccount: false,
    }),
    isExternallyBusy: () => false,
  });
  coord.registerParticipant({
    engineId: 'flash_loop',
    // 兄弟引擎当前已切到独立子账户 ACC_B，但在 ACC_A 的 SQLite 仍有未结委托/未知绑定！
    accountKey: () => ACC_B,
    readLedger: key => ({
      hasUnknownBinding: peerUnknown,
      hasAttention: false,
      ownNetShort: '0',
      ledgerError: null,
      unsettledOrders: key === ACC_A && peerUnsettledOnA ? [{ clientOrderId: 'fl-old-on-a', remoteId: 'rm-a' }] : [],
      inFlightCount: 0,
      activeOnAccount: false,
    }),
    isExternallyBusy: () => false,
  });

  // 1) evaluateAccountSnapshot 必须检出已切走子账户的兄弟引擎留在 ACC_A 的未结委托
  const evalRes = coord.evaluateAccountSnapshot({
    engineId: 'cow',
    accountKey: ACC_A,
    snapshot: {
      venue: 'binance',
      accountId: 'acc-a',
      positionModes: {},
      positions: [],
      openOrders: [],
      receivedAt: 1_800_000_000_000,
    },
    blockOnPeerUnsettled: true,
  });
  assert.equal(evalRes.status, 'blocked', 'P2-1：即使兄弟引擎已切至 ACC_B，其留在 ACC_A 的历史未结委托也绝不可漏检');
  assert.equal(evalRes.driftKind, 'participant_issue');
  assert.match(evalRes.reason ?? '', /fl-old-on-a/);

  // 2) commitActivation 在 allowConcurrentSameAccount=true 下必须二次复核兄弟引擎的 hasUnknownBinding
  peerUnsettledOnA = false;
  const claimed = coord.beginActivation('cow', ACC_A);
  assert.equal(claimed.ok, true);
  peerUnknown = true;
  if (claimed.ok) {
    const committed = coord.commitActivation('cow', ACC_A, claimed.token);
    assert.equal(committed.ok, false, 'P2-1：commitActivation 须二次复核共享模式下兄弟引擎的未知绑定');
    assert.match(committed.reason ?? '', /原 Binance 账户不明/);
  }
});

test('v0.206.0 复审回归 [P1 #6]：长停机重启后 CoW 过期供应量基线自动刷新不死锁，且 24h 内未超期快照仍抓真增发', async () => {
  const dir = tempDir('apyx-ar-p1-6-');
  let now = 1_800_000_000_000;
  let supply = 85_000_000; // 相对 30h 前旧基线 70M 自然增长 +21.4%
  const mkEngine = () => new ApyxExecEngine({
    dataDir: dir,
    getMonitorSnapshot: () => {
      const base = makeSnapshot(now);
      return {
        ...base,
        protocol: {
          ...base.protocol,
          apxTotalSupply: supply,
        },
      };
    },
    cowClient: makeFakeCow().client,
    now: () => now,
    sleep: async () => {},
    log: () => {},
  });

  let engine = mkEngine();
  try {
    await engine.start({ requestId: 'ar-p1-6-start', mode: 'observe', expectedRevision: 1 }, 's1');
    engine.store.setMeta('baseline_apx_supply', '70000000');
    engine.store.setMeta('baseline_apx_supply_at', String(now - 30 * 3_600_000));
    await engine.drain();

    now += 5_000;
    engine = mkEngine();
    await engine.tick(); // 自动恢复至 running
    assert.equal(engine.stateView().status, 'running');
    now += 5_000;
    await engine.tick(); // 首拍执行风控检查：过期供应量基线须刷新至 85M，绝不熔断死锁
    assert.equal(engine.stateView().status, 'running');
    assert.equal(engine.store.getMeta('baseline_apx_supply'), '85000000');

    // 同一 24h 窗口内突然暴增 +12%（>=10%）-> 必须立即熔断，随后 resetSupplyBaseline 重置可恢复
    supply = 95_200_000;
    now += 5_000;
    await engine.tick();
    assert.equal(engine.stateView().status, 'halted');
    const reset = await engine.resetSupplyBaseline();
    assert.equal(reset.baselineSupply, 95_200_000);
    await engine.start({ requestId: 'ar-p1-6-restart', mode: 'observe', expectedRevision: 1 }, 's1');
    now += 5_000;
    await engine.tick();
    assert.equal(engine.stateView().status, 'running');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});
