import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder, Interface, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_REFERENCE,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_WALLET_FILE,
} from '../src/apyx/contracts.ts';
import {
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
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import { ApyxFlashLoopStore } from '../src/apyx/flash-loop-store.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, type FlashLoopConfig } from '../src/apyx/flash-loop-types.ts';
import type { WebSocketConstructor, WebSocketLike } from '../src/apyx/flash-loop-watcher.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { openApyx } from '../src/service/apyx.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../src/contracts.ts';
import type { OrderReport, OrderRequest, VenueConnector } from '../src/connector.ts';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { addressOf, keccak256 } from '../src/aster/eip712.ts';
import { hexOf, selector } from '../src/mev/codec.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createHarness } from './harness.ts';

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
const GET_STATE_SEL = encodeGetStateCall().toLowerCase();
const GET_POSITION_STATE_SEL = encodeGetPositionStateCall().toLowerCase();
const IS_ROUTER_PARASWAP_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).toLowerCase();
const IS_ROUTER_PENDLE_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.pendleV4).toLowerCase();
const UNLOCK_OWNER_OF_SEL = selector('ownerOf(uint256)').toLowerCase();
const UNLOCK_GET_RECEIPT_SEL = selector('getReceipt(uint256)').toLowerCase();
const UNLOCK_PREVIEW_CLAIM_SEL = selector('previewClaim(uint256)').toLowerCase();
const UNLOCK_IS_CLAIMABLE_SEL = selector('isClaimable(uint256)').toLowerCase();
const MULTICALL3_IFACE = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function getEthBalance(address addr) view returns (uint256)',
]);

const coder = AbiCoder.defaultAbiCoder();

function padTopicAddr(addr: string): string {
  return `0x${addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

function makePositionAdjustedLog(
  vaultAddress: string,
  caller: string,
  actionType: 1 | 2 | 3 | 4,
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

function tempDir(prefix = 'apyx-fl-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSnapshot(overrides: {
  now?: number;
  blockNumber?: number;
  cappedCr?: number;
  cappedCrOffHours?: boolean;
  strcOracleUsd?: number;
  strcMark?: number | null;
  apxBuy?: number;
  apxSell?: number;
  apyInApx?: number;
  vaultRate?: number;
  morphoLiquidityUsdc?: number;
  morphoUtilization?: number;
  morphoBorrowApy?: number | null;
  morphoOraclePrice?: number;
  rpcOk?: boolean;
  rpcAt?: number;
} = {}): ApyxSnapshotView {
  const t = overrides.now ?? 1_800_000_000_000;
  const cappedCr = overrides.cappedCr ?? 0.99;
  const apxBuy = overrides.apxBuy ?? 0.88;
  const apxSell = overrides.apxSell ?? 0.875;
  const apxMid = (apxBuy + apxSell) / 2;
  const vaultRate = overrides.vaultRate ?? 1.45;
  const apyInApx = overrides.apyInApx ?? 1.43;
  const strcOracleUsd = overrides.strcOracleUsd ?? 100;
  const strcMark = overrides.strcMark === undefined ? 100 : overrides.strcMark;
  const morphoOraclePrice = overrides.morphoOraclePrice ?? cappedCr * vaultRate;
  const morphoLiquidityUsdc = overrides.morphoLiquidityUsdc ?? 500_000;
  const morphoUtilization = overrides.morphoUtilization ?? 0.85;
  const morphoBorrowApy = overrides.morphoBorrowApy === undefined ? 0.14 : overrides.morphoBorrowApy;
  return {
    generatedAt: t,
    blockNumber: overrides.blockNumber ?? 26_572_500,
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
      apyVaultRate: vaultRate, stakedSharePct: 82, cappedCr, cappedCrRoundId: '100',
      cappedCrUpdatedAt: overrides.cappedCrOffHours ? t - 3 * 3_600_000 : t - 60_000,
      cappedCrOffHours: overrides.cappedCrOffHours ?? false,
      cappedCrAtCap: cappedCr >= 0.9999,
      strcOracleUsd, strcOracleUpdatedAt: t - 60_000,
      strcRefUsd: strcOracleUsd, strcRefAt: t - 60_000, strcRefSource: 'chainlink', strcVsRefPct: null,
      apyOfficialNavUsd: cappedCr * vaultRate,
      estimatedLiveCr: strcMark !== null ? cappedCr * (1 + 0.8 * (strcMark - strcOracleUsd) / strcOracleUsd) : null,
      estimatedLiveBeta: 0.8,
    },
    ratios: {
      apxToCr: apxMid / cappedCr, apxToCrDiscountPct: ((apxMid / cappedCr) - 1) * 100, zone: 'dip_watch',
      apxToEstimatedCr: apxMid / cappedCr, apxToEstimatedCrDiscountPct: ((apxMid / cappedCr) - 1) * 100,
      apyToVault: apyInApx / vaultRate, apyToVaultDiscountPct: ((apyInApx / vaultRate) - 1) * 100,
      apyImpliedUsd: apxMid * apyInApx,
      apyToOfficialNav: (apxMid * apyInApx) / (cappedCr * vaultRate),
      apyToOfficialNavDiscountPct: (((apxMid * apyInApx) / (cappedCr * vaultRate)) - 1) * 100,
      apxToStrc100: apxMid, apxToStrc100DiscountPct: (apxMid - 1) * 100,
      reversionToMedianPct: 10,
    },
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: {
        id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
        baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000,
        spotBuyPrice: apxBuy, spotSellPrice: apxSell, spotMidPrice: apxMid, spotSpreadBps: 20, tiers: [],
      },
      apyApx: {
        id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
        baseBalance: 5_000_000, quoteBalance: 7_000_000, quoteSharePct: 50, tvlUsd: 12_000_000,
        spotBuyPrice: apyInApx, spotSellPrice: apyInApx - 0.004, spotMidPrice: apyInApx - 0.002, spotSpreadBps: 14, tiers: [],
      },
    },
    morpho: {
      flashLoanCaps: { apyUsd: 28_000_000, apxUsd: 1_700_000, usdc: 180_000_000, apyUsdValueUsd: 35_000_000 },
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
        oraclePrice: morphoOraclePrice,
        oracleVsSpotPct: 8,
        supplyAssets: 10_000_000,
        borrowAssets: 10_000_000 - morphoLiquidityUsdc,
        liquidityAssets: morphoLiquidityUsdc,
        supplyUsd: 10_000_000,
        borrowUsd: 10_000_000 - morphoLiquidityUsdc,
        liquidityUsd: morphoLiquidityUsdc,
        utilization: morphoUtilization,
        borrowApy: morphoBorrowApy,
        supplyApy: morphoBorrowApy !== null ? morphoBorrowApy * 0.9 : null,
      }],
    },
    strc: {
      source: strcMark !== null ? 'monitor' : 'none',
      primaryVenue: strcMark !== null ? 'binance' : null,
      markPrice: strcMark, fundingAnnualized: 0.05, oraclePrice: strcOracleUsd, perpVsOraclePct: 0, venues: [],
    },
  };
}

interface MockChainState {
  chainId: bigint;
  blockNumber: number;
  blockTimestampSec?: number;
  failGetBlockByNumber?: boolean;
  rawParaswapReply?: string;
  overrideLoanToken?: string;
  blockHashes: Map<number, string>;
  baseFeePerGas: bigint;
  operatorEthWei: bigint;
  operatorNonce: number;
  vaultAddress: string;
  vaultDeployed: boolean;
  runtimeCode?: string;
  vaultOwner: string;
  pendingOwner: string;
  vaultOperator: string;
  vaultPaused: boolean;
  paraswapAllowed: boolean;
  pendleAllowed: boolean;
  guardConfig: FlashLoopGuardConfig;
  collateralApy: bigint;
  borrowShares: bigint;
  debtUsdc: bigint;
  oraclePrice: bigint;
  vaultRate: bigint;
  cr: bigint;
  crValid: boolean;
  ltvBps: bigint;
  healthFactor1e4: bigint;
  usdcBalance: bigint;
  apyBalance: bigint;
  apxBalance: bigint;
  morphoAvailableUsdc: bigint;
  simulateRevertReason: string | null;
  receipts: Map<string, Record<string, unknown>>;
  sendRawTxCalls: number;
  broadcastReject: string | null;
  unlocks: Map<string, { owner: string; assets: bigint; feeInAssets: bigint; createdAt: bigint; claimableAt: bigint; previewClaim: bigint; isClaimable: boolean }>;
  unlockRpcError?: RpcError | null;
  stateReadError?: RpcError | null;
  positionStateError?: RpcError | null;
  morphoMarket?: { totalSupplyAssets: bigint; totalSupplyShares: bigint; totalBorrowAssets: bigint; totalBorrowShares: bigint; lastUpdate: bigint; fee: bigint };
  onReadState?: () => void;
}

function defaultMockChain(overrides: Partial<MockChainState> = {}): MockChainState {
  const blockNumber = overrides.blockNumber ?? 26_572_500;
  const blockHashes = overrides.blockHashes ?? new Map<number, string>();
  if (!blockHashes.has(blockNumber)) blockHashes.set(blockNumber, '0x' + 'ab'.repeat(32));
  return {
    chainId: 1n,
    blockNumber,
    blockHashes,
    baseFeePerGas: 10_000_000_000n, // 10 gwei
    operatorEthWei: 500_000_000_000_000_000n, // 0.5 ETH
    operatorNonce: 5,
    vaultAddress: VAULT_ADDR,
    vaultDeployed: true,
    vaultOwner: OWNER_ADDR,
    pendingOwner: '0x0000000000000000000000000000000000000000',
    vaultOperator: OP_ADDR,
    vaultPaused: false,
    paraswapAllowed: true,
    pendleAllowed: true,
    guardConfig: { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, maxTotalDebt: 500_000n * 1_000_000n, maxEquityPerTx: 100_000n * 1_000_000n },
    collateralApy: 0n,
    borrowShares: 0n,
    debtUsdc: 0n,
    oraclePrice: 1_435_500_000_000_000_000_000_000n, // 1.4355e24 (0.99 * 1.45)
    vaultRate: 1_450_000_000_000_000_000n, // 1.45e18
    cr: 99_000_000n, // 0.99e8
    crValid: true,
    ltvBps: 0n,
    healthFactor1e4: (1n << 256n) - 1n,
    usdcBalance: 100_000n * 1_000_000n,
    apyBalance: 0n,
    apxBalance: 0n,
    morphoAvailableUsdc: 500_000n * 1_000_000n,
    simulateRevertReason: null,
    receipts: new Map(),
    sendRawTxCalls: 0,
    broadcastReject: null,
    unlocks: new Map(),
    unlockRpcError: null,
    morphoMarket: {
      totalSupplyAssets: 10_000_000n * 1_000_000n,
      totalSupplyShares: 10_000_000n * 1_000_000n * 1_000_000n,
      totalBorrowAssets: 9_000_000n * 1_000_000n,
      totalBorrowShares: 8_100_000n * 1_000_000n * 1_000_000n, // ~1.1111 USDC per 1e6 shares
      lastUpdate: 1_800_000_000n,
      fee: 0n,
    },
    ...overrides,
  };
}

function makeMorphoBorrowLog(vaultAddress: string, assets: bigint, shares: bigint): Record<string, unknown> {
  const paddedVault = `0x${vaultAddress.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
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

function encodeVaultStateReturn(st: MockChainState): string {
  const g = st.guardConfig;
  return coder.encode(
    [
      'address', 'address', 'address', 'bool',
      'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
      'uint256', 'uint256', 'uint16', 'uint256', 'uint256', 'uint256', 'bool',
    ],
    [
      st.vaultOwner, st.pendingOwner, st.vaultOperator, st.vaultPaused,
      APYX_CONTRACTS.morphoBlue, MOCK_MARKET_ID, st.overrideLoanToken ?? APYX_MORPHO_MARKET_PARAMS.loanToken, APYX_MORPHO_MARKET_PARAMS.collateralToken,
      6, 18, APYX_MORPHO_MARKET_PARAMS.lltv,
      g.maxBuyPrice, g.minSellPrice, g.maxLtvBps, g.maxTotalDebt, g.maxEquityPerTx, g.maxEquityTopUpPerTx, g.allowOperatorDeLoop,
    ],
  );
}

function encodePositionStateReturn(st: MockChainState): string {
  return coder.encode(
    [
      'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256',
    ],
    [
      st.collateralApy, st.borrowShares, st.debtUsdc, st.oraclePrice,
      st.ltvBps, st.healthFactor1e4,
      st.usdcBalance, st.apyBalance, st.morphoAvailableUsdc,
    ],
  );
}

function makeFakeRpc(st: MockChainState): RpcClient {
  const handle = (method: string, params: readonly unknown[]): unknown => {
    if (method === 'eth_chainId') return `0x${st.chainId.toString(16)}`;
    if (method === 'eth_blockNumber') return `0x${st.blockNumber.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      if (st.failGetBlockByNumber) throw new RpcError(-32000, 'rpc node unavailable', method);
      const tag = String(params[0] ?? 'latest');
      const num = tag === 'latest' ? st.blockNumber : Number(BigInt(tag));
      const hash = st.blockHashes.get(num) ?? `0x${num.toString(16).padStart(64, '0')}`;
      const tsHex = `0x${(st.blockTimestampSec ?? 1_800_000_000).toString(16)}`;
      return {
        number: `0x${num.toString(16)}`,
        timestamp: tsHex,
        baseFeePerGas: `0x${st.baseFeePerGas.toString(16)}`,
        hash,
      };
    }
    if (method === 'eth_getBalance') {
      const addr = String(params[0] ?? '').toLowerCase();
      return addr === st.vaultAddress.toLowerCase() ? '0x0' : `0x${st.operatorEthWei.toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') return `0x${st.operatorNonce.toString(16)}`;
    if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'; // 2 gwei
    if (method === 'eth_estimateGas') {
      const req = params[0] as { to?: string; data?: string } | undefined;
      if (!req?.to) return '0x4c4b40';
      if (req.data && req.data.toLowerCase().startsWith(selector('emergencyPause()').toLowerCase())) {
        return '0xc350'; // 50k gas
      }
      return '0xd6d80'; // 880k for flash/deloop
    }
    if (method === 'eth_getCode') {
      const addr = String(params[0] ?? '').toLowerCase();
      return st.vaultDeployed && addr === st.vaultAddress.toLowerCase() ? (st.runtimeCode ?? MOCK_RUNTIME_CODE) : '0x';
    }
    if (method === 'eth_call') {
      const req = params[0] as { from?: string; to?: string; data?: string };
      const from = (req.from ?? '').toLowerCase();
      const to = (req.to ?? '').toLowerCase();
      const data = (req.data ?? '').toLowerCase();
      if (to === st.vaultAddress.toLowerCase()) {
        if (
          data === GET_STATE_SEL
          || data === GET_POSITION_STATE_SEL
          || data === IS_ROUTER_PARASWAP_CALL
          || data === IS_ROUTER_PENDLE_CALL
        ) {
          const authorized = from === st.vaultOwner.toLowerCase() || from === st.vaultOperator.toLowerCase();
          if (!authorized) {
            throw new RpcError(3, `execution reverted: ${MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR}`, method);
          }
        }
        if (data === GET_STATE_SEL) {
          st.onReadState?.();
          if (st.stateReadError) throw st.stateReadError;
          return encodeVaultStateReturn(st);
        }
        if (data === GET_POSITION_STATE_SEL) {
          if (st.positionStateError) throw st.positionStateError;
          return encodePositionStateReturn(st);
        }
        if (data === IS_ROUTER_PARASWAP_CALL) {
          return st.rawParaswapReply ?? coder.encode(['bool'], [st.paraswapAllowed]);
        }
        if (data === IS_ROUTER_PENDLE_CALL) {
          return coder.encode(['bool'], [st.pendleAllowed]);
        }
        if (st.simulateRevertReason) throw new RpcError(3, st.simulateRevertReason, method);
        return '0x';
      }
      if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
        const [calls] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; allowFailure: boolean; callData: string }>];
        const results = calls.map(c => {
          const t = c.target.toLowerCase();
          const cd = c.callData.toLowerCase();
          if (t === APYX_CONTRACTS.multicall3.toLowerCase() && cd.startsWith(ABI_SELECTORS.getEthBalance)) {
            const [addr] = MULTICALL3_IFACE.decodeFunctionData('getEthBalance', cd) as unknown as [string];
            const bal = addr.toLowerCase() === st.vaultAddress.toLowerCase() ? 0n : st.operatorEthWei;
            return { success: true, returnData: coder.encode(['uint256'], [bal]) };
          }
          if (t === APYX_CONTRACTS.apxUsd.toLowerCase() && cd.startsWith(ABI_SELECTORS.balanceOf)) {
            return { success: true, returnData: coder.encode(['uint256'], [st.apxBalance]) };
          }
          if (t === APYX_CONTRACTS.apyUsd.toLowerCase() && cd.startsWith(ABI_SELECTORS.convertToAssets)) {
            return { success: true, returnData: coder.encode(['uint256'], [st.vaultRate]) };
          }
          if (t === APYX_CONTRACTS.crOracle.toLowerCase() && cd.startsWith(ABI_SELECTORS.latestRoundData)) {
            if (!st.crValid) return { success: false, returnData: '0x' };
            return {
              success: true,
              returnData: coder.encode(
                ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
                [100n, st.cr, 1_799_999_900n, 1_799_999_900n, 100n],
              ),
            };
          }
          return { success: true, returnData: coder.encode(['uint256'], [0n]) };
        });
        return MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [results]);
      }
      if (to === APYX_CONTRACTS.morphoBlue.toLowerCase() && data.startsWith(ABI_SELECTORS.morphoMarket) && st.morphoMarket) {
        const m = st.morphoMarket;
        return coder.encode(
          ['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128'],
          [m.totalSupplyAssets, m.totalSupplyShares, m.totalBorrowAssets, m.totalBorrowShares, m.lastUpdate, m.fee],
        );
      }
      if (to === FLASH_LOOP_CONTRACTS.unlockReceipt.toLowerCase()) {
        if (st.unlockRpcError) throw st.unlockRpcError;
        const tokenId = BigInt('0x' + data.slice(10, 74)).toString();
        const u = st.unlocks.get(tokenId);
        if (!u) throw new RpcError(3, 'ERC721NonexistentToken', method);
        if (data.startsWith(UNLOCK_OWNER_OF_SEL)) return coder.encode(['address'], [u.owner]);
        if (data.startsWith(UNLOCK_GET_RECEIPT_SEL)) {
          return coder.encode(['uint208', 'uint208', 'uint48', 'uint48'], [u.assets, u.feeInAssets, u.createdAt, u.claimableAt]);
        }
        if (data.startsWith(UNLOCK_PREVIEW_CLAIM_SEL)) return coder.encode(['uint256'], [u.previewClaim]);
        if (data.startsWith(UNLOCK_IS_CLAIMABLE_SEL)) return coder.encode(['bool'], [u.isClaimable]);
      }
      return '0x';
    }
    if (method === 'eth_sendRawTransaction') {
      st.sendRawTxCalls++;
      if (st.broadcastReject) throw new RpcError(-32000, st.broadcastReject, method);
      return '0x' + 'de'.repeat(32);
    }
    if (method === 'eth_getTransactionReceipt') {
      const hash = String(params[0] ?? '').toLowerCase();
      return st.receipts.get(hash) ?? null;
    }
    if (method === 'eth_getTransactionByHash') {
      return null;
    }
    throw new RpcError(-32601, `unexpected method ${method}`, method);
  };

  return {
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(call => {
        try {
          return { ok: true, result: handle(call.method, call.params) };
        } catch (error) {
          const err = error instanceof RpcError ? error : new RpcError(-32000, error instanceof Error ? error.message : String(error), call.method);
          return { ok: false, error: err };
        }
      });
    },
    async request(method: string, params: readonly unknown[] = []): Promise<unknown> {
      return handle(method, params);
    },
  };
}

interface FakeBinanceState {
  bid: string;
  ask: string;
  now: () => number;
  shortQty: string;
  longQty: string;
  openOrders: Array<{ symbol: string }>;
  placed: OrderRequest[];
  unknownNext?: boolean;
  queryResponses?: Array<OrderReport | null>;
}

function makeFakeBinance(st: FakeBinanceState): VenueConnector {
  let seq = 1;
  return {
    venue: 'binance',
    capabilities: {
      transport: 'live',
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
      return {
        venue: 'binance',
        symbol,
        bid: st.bid,
        ask: st.ask,
        receivedAt: st.now(),
        sourceTime: st.now(),
        connectionGeneration: 1,
        sequence: 1,
        complete: true,
      };
    },
    async place(_binding: AccountBinding, req: OrderRequest, opts?: { beforeSend?: () => void }): Promise<OrderReport> {
      opts?.beforeSend?.();
      st.placed.push(req);
      if (st.unknownNext) {
        st.unknownNext = false;
        throw new Error('socket hang up');
      }
      const fillPrice = req.side === 'sell' ? st.bid : st.ask;
      const delta = Number(req.quantity);
      const cur = Number(st.shortQty);
      st.shortQty = (req.side === 'sell' ? cur + delta : Math.max(0, cur - delta)).toFixed(2);
      return {
        clientOrderId: req.clientOrderId,
        remoteId: `bn-${seq++}`,
        symbol: req.symbol,
        side: req.side,
        quantity: req.quantity,
        status: 'filled',
        terminal: true,
        filledQuantity: req.quantity,
        averagePrice: fillPrice,
        updatedAt: st.now(),
      };
    },
    async query(): Promise<OrderReport | null> {
      if (st.queryResponses && st.queryResponses.length > 0) {
        return st.queryResponses.shift() ?? null;
      }
      return null;
    },
    async account(): Promise<AccountSnapshot> {
      return {
        venue: 'binance',
        accountId: BINANCE_BINDING.accountId,
        positionModes: { STRCUSDT: 'one-way' },
        receivedAt: st.now(),
        positions: [
          ...(Number(st.shortQty) > 0 ? [{ symbol: 'STRCUSDT', side: 'short' as const, quantity: st.shortQty }] : []),
          ...(Number(st.longQty) > 0 ? [{ symbol: 'STRCUSDT', side: 'long' as const, quantity: st.longQty }] : []),
        ],
        openOrders: st.openOrders.map((o, i) => ({
          symbol: o.symbol,
          clientOrderId: `ext-${i}`,
          remoteId: `ext-r-${i}`,
          side: 'sell',
          quantity: '1',
          filledQuantity: '0',
          price: st.bid,
          status: 'open',
        })),
      };
    },
    async nativePositions() {
      return {
        receivedAt: st.now(),
        positions: [
          ...(Number(st.shortQty) > 0 ? [{ symbol: 'STRCUSDT', side: 'short' as const, quantity: st.shortQty }] : []),
          ...(Number(st.longQty) > 0 ? [{ symbol: 'STRCUSDT', side: 'long' as const, quantity: st.longQty }] : []),
        ],
      };
    },
    async allOpenOrderSymbols() {
      return st.openOrders.map(o => o.symbol);
    },
  } as unknown as VenueConnector;
}

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly url: string;
  sent: string[] = [];
  private listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  send(data: string): void {
    this.sent.push(data);
    const parsed = JSON.parse(data) as { id?: number; method?: string };
    if (parsed.method === 'eth_subscribe' && parsed.id !== undefined) {
      queueMicrotask(() => {
        this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0xsub1' }) });
      });
    }
  }
  close(): void {
    this.readyState = 3;
    this.emit('close', {});
  }
  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  openNow(): void {
    this.readyState = 1;
    this.emit('open', {});
  }
  pushBlock(blockNumber: number): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsub1', result: { number: `0x${blockNumber.toString(16)}` } },
      }),
    });
  }
}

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
      return new Response(JSON.stringify({
        to: FLASH_LOOP_CONTRACTS.paraswapV62,
        value: '0',
        data: '0xe3ead59e' + '11'.repeat(64),
        gas: '700000',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // Pendle V4
    if (url.startsWith('https://api-v2.pendle.finance/core/v3/sdk/1/convert')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: Array<{ token?: string }> };
      const isOpen = body.inputs?.[0]?.token?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase();
      const outAmt = isOpen ? opts.pendleOpenOut : opts.pendleCloseOut;
      return new Response(JSON.stringify({
        action: 'pendle-swap',
        routes: [{
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, data: '0xa373cf1a' + '22'.repeat(64), value: '0' },
          outputs: [{ token: isOpen ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.usdc, amount: outAmt.toString() }],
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

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.fail('waitFor timed out');
}

test('flash-loop store: WAL/NORMAL/busy_timeout/schema-version fail-closed, optimistic config & (requestId, subject) isolation', () => {
  const dir = tempDir();
  try {
    const store = ApyxFlashLoopStore.openInDir(dir);
    const mode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const ver = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(mode.journal_mode.toLowerCase(), 'wal');
    assert.equal(ver.user_version, 1);

    const cfg1 = store.loadConfig(() => 1_700_000_000_000);
    assert.equal(cfg1.revision, 1);
    const updated: FlashLoopConfig = { ...cfg1.config, minDiscountPct: 9.5 };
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
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_950n * 10n ** 18n,
      paraswapCloseOut: 6_200n * 1_000_000n,
      pendleCloseOut: 6_800n * 1_000_000n,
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
    assert.equal(FakeWebSocket.instances.length, 1);

    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_572_501);

    await waitFor(() => engine.stateView().activePositions.length === 1);
    const afterOpen = engine.stateView();
    assert.equal(afterOpen.activePositions[0]!.mode, 'observe');
    assert.equal(afterOpen.activePositions[0]!.status, 'hedged');
    assert.equal(afterOpen.activePositions[0]!.routerUsed, 'paraswap');
    assert.equal(binanceState.placed.length, 0, 'observe mode must never place live Binance orders');
    assert.equal(builderCalls.length, 0, 'observe mode must never call builders');
    assert.equal(chain.sendRawTxCalls, 0, 'observe mode must never call eth_sendRawTransaction');

    // Now simulate reversion -> auto deloop via Pendle V4
    nowMs += 120_000;
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.965 }); // 96.5/99 = 97.47% >= 96.5%
    ws.pushBlock(26_572_502);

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

    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_572_500);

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
        makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, addedCol, addedDebt),
      ],
    });

    nowMs += 12_000;
    ws.pushBlock(confirmBlock);

    // Wait for confirmed tx + position created + Binance STRCUSDT short hedge executed!
    await waitFor(() => engine.stateView().activePositions.some(p => p.status === 'hedged'));
    const hedgedPos = engine.stateView().activePositions[0]!;
    assert.equal(hedgedPos.openTxHash, openTx.txHash.toLowerCase());
    assert.equal(hedgedPos.borrowSharesRaw, addedShares.toString());
    assert.equal(hedgedPos.entryVaultRate18, chain.vaultRate.toString());
    assert.equal(binanceState.placed.length, 1);
    assert.equal(binanceState.placed[0]!.side, 'sell');
    assert.equal(binanceState.placed[0]!.reduceOnly, false);
    assert.ok(Number(hedgedPos.hedgeQty) > 0);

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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, addedDebt, 158_000n * 1_000_000n)],
    });

    nowMs += 12_000;
    ws.pushBlock(closeBlock);
    await waitFor(() => engine.stateView().activePositions.length === 0);

    assert.equal(binanceState.placed.length, 2);
    assert.equal(binanceState.placed[1]!.side, 'buy');
    assert.equal(binanceState.placed[1]!.reduceOnly, true);
    const hist = engine.historyView({ before: null, limit: 10, mode: 'live' });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0]!.status, 'closed');
    assert.ok((hist.items[0]!.realizedPnlUsdc ?? 0) > 0, `expected positive realized PnL, got ${hist.items[0]!.realizedPnlUsdc}`);
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('weekend stale CR anti-liquidation LTV clamping, off-hours fail-closed, Morpho APY/liquidity gates, and builder-all-fail zero public mempool fallback', async () => {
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
      morphoBorrowApy: 0.45, // 45% > maxMorphoBorrowApyPct 30%!
    });
    const viewStaleCr = engine.stateView();
    assert.ok(viewStaleCr.anchor.realAnchorLtvCapBps !== null && viewStaleCr.anchor.realAnchorLtvCapBps < 6000);
    assert.ok(viewStaleCr.blockers.some(b => b.includes('借款年化')), 'high Morpho borrow APY must appear in blockers');

    // Verify quote preview sizing also applies clamped LTV cap
    const q = await engine.quotePreview({ direction: 'open', equityUsdc: 2_000 });
    assert.ok(q.sizing && q.sizing.targetOracleLtvCapBps < 6000);

    // 3) Low Morpho liquidity gate
    chain.morphoAvailableUsdc = 50_000n * 1_000_000n; // below minMorphoAvailableUsdc 100k
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88, morphoLiquidityUsdc: 50_000, morphoBorrowApy: 0.15 });
    await engine.setupWallet(BASE_WALLET);
    await assert.rejects(
      () => engine.start({
        requestId: '33333333-3333-4333-8333-333333333331',
        mode: 'live',
        expectedRevision: 1,
        confirmWallet: VAULT_ADDR,
        confirmBinanceAccount: BINANCE_BINDING.accountId,
      }, 'sess-gate'),
      /Morpho 池可用 USDC/,
    );

    // 4) Restore liquidity -> start live -> ALL builders fail -> MUST NOT fall back to public mempool!
    chain.morphoAvailableUsdc = 500_000n * 1_000_000n;
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.88, morphoLiquidityUsdc: 500_000, morphoBorrowApy: 0.15 });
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
    logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 4_500n * 10n ** 18n, 4_000n * 1_000_000n)],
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
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 10 },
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, debt1, 6_500n * 1_000_000n)],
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, totalRepaid, totalSwap)],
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
    borrowSharesRaw: (7_200n * 1_000_000n * 1_000_000n).toString(),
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

test('R3 [P0-4 / P1-1 / P2-1 / P2-3]: legacy wsRpcUrl stripping, Morpho Borrow log / lagging RPC retry / market() fallback, ethPriceUsd routing, and 18d entryVaultRate18', async () => {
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 5_000n * 10n ** 18n, 10_000n * 1_000_000n)],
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
    const posLag = engine.store.getPositionByOpenTxHash(txHashLag)!;
    assert.equal(posLag.borrowSharesRaw, '9123456789012345', 'lagging RPC retry must capture true post-block borrowShares');
    assert.equal(posLag.entryVaultRate18, preciseVaultRate18.toString(), 'full 18-decimal entryVaultRate18 must be persisted');

    // P1-1 Case 3: Receipt WITHOUT Borrow log AND RPC stays stuck below confirm block -> falls back to Morpho.market() SharesMathLib conversion (1e6 scale, NOT raw 6d)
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 1, FLASH_LOOP_CONTRACTS.paraswapV62, 5_000n * 10n ** 18n, debtMkt)],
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
    const posMkt = engine.store.getPositionByOpenTxHash(txHashMkt)!;
    // market has 9M assets / 8.1M*1e6 shares => 10_000e6 * 0.9e6 = ~9_000_000_000_000_000n
    const m = chain.morphoMarket!;
    const expectedShares = (debtMkt * (m.totalBorrowShares + 1_000_000n) + m.totalBorrowAssets) / (m.totalBorrowAssets + 1n);
    assert.equal(posMkt.borrowSharesRaw, expectedShares.toString());
    assert.ok(BigInt(posMkt.borrowSharesRaw) > debtMkt * 100_000n, 'must NEVER fall back to unscaled 6d debtDelta');
  } finally {
    await engine.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 [P1-2 / P1-4]: reset-reverts HTTP endpoint & receipt, legacy direct config in-memory normalization, and bundle 2-poll deadline+2 drop guard', async () => {
  const dir = tempDir('apyx-fl-p12-');
  const harness = createHarness();
  const nowMs = 1_800_000_000_000;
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
    // At block deadline+3, 2nd consecutive null check: NOW transitions to dropped!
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
    await engine.resetConsecutiveReverts({
      requestId: 'e1500000-0000-4000-8000-000000000006',
      confirmWallet: VAULT_ADDR,
    }, 'sess-p15');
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
      createdAt: nowMs,
      updatedAt: nowMs,
      closedAt: null,
    });
    assert.equal(engine.busySymbols().has('STRCUSDT'), true, 'hedging live position must lock STRCUSDT');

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
          logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, 4_000n * 1_000_000n, 6_600n * 1_000_000n)],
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

test('R3 Round-2 [P0-2 / P1-2 / P1-3 / P2-1]: unconditional short unwind when hedge disabled, deloop preserves attention status, dismissPosition clears unsettled hedges, partial deloop deducts borrowSharesRaw', async () => {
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
    // Position 2: 'attention' (20k collateral, 20T borrowShares, 20 STRC short) + unsettled 'unknown' hedge!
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
    engine.store.upsertHedgeInflight({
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
      sentAt: nowMs - 5_000,
      ackAt: null,
      error: 'socket hang up',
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, 12_000n * 1_000_000n, 19_500n * 1_000_000n)],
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, 12_000n * 1_000_000n, 19_500n * 1_000_000n)],
    });
    await engine.maintenanceTick();

    assert.equal(engine.store.getPosition('pos-r2-hedged')?.status, 'closed');
    assert.equal(engine.store.getPosition('pos-r2-hedged')?.borrowSharesRaw, '0');
    assert.equal(engine.store.getPosition('pos-r2-attention')?.status, 'attention', 'full closeAll must NEVER wash away attention status');
    assert.equal(engine.store.getPosition('pos-r2-attention')?.borrowSharesRaw, '0');
    assert.equal(binanceState.shortQty, '0.00');

    // 3) P1-3: dismissPosition atomically closes attention position AND settles associated unknown hedge, unblocking resetWallet!
    assert.equal(engine.busy().length > 0, true);
    assert.equal(engine.busySymbols().has('STRCUSDT'), true);
    await assert.rejects(() => engine.resetWallet({ confirm: VAULT_ADDR }), /禁止移除钱包配置/);

    await engine.dismissPosition({
      requestId: 'f0200000-0000-4000-8000-000000000003',
      positionId: 'pos-r2-attention',
      note: '已在交易所核对无残留',
    }, 'sess-r2-p02');

    assert.equal(engine.store.getPosition('pos-r2-attention')?.status, 'closed');
    const settledHedge = engine.store.getHedge('fl-h1-r2-unknown')!;
    assert.equal(settledHedge.status, 'canceled');
    assert.equal(settledHedge.filledQty, '2.50', 'audit filledQty must be preserved');
    assert.equal(settledHedge.avgPrice, '99.60', 'audit avgPrice must be preserved');
    assert.equal(settledHedge.remoteId, 'bn-audit-77', 'audit remoteId must be preserved');
    assert.ok(settledHedge.error?.includes('随持仓人工核实归档'));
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

      // Once hedger finishes, dismissPosition succeeds cleanly!
      await eng2b.dismissPosition({
        requestId: 'd3000000-0000-4000-8000-000000000012',
        positionId: 'pos-r3-attn-2',
        note: '对冲落地后归档',
      }, 'sess-r3');
      assert.equal(eng2b.store.getPosition('pos-r3-attn-2')?.status, 'closed');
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
      return new Response(JSON.stringify({
        to: FLASH_LOOP_CONTRACTS.paraswapV62,
        value: '0',
        data: '0x1234567800000000000000000000000000000000000000000000000000000001',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/core/v3/sdk/1/convert')) {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { receiver?: string };
      pendleReceivers.push(reqBody.receiver ?? '');
      if (reqBody.receiver === '0x0000000000000000000000000000000000000001') {
        return new Response(JSON.stringify({ message: 'Invalid receiver address', statusCode: 400 }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        action: 'pendle-swap',
        routes: [{
          tx: {
            to: FLASH_LOOP_CONTRACTS.pendleV4,
            value: '0',
            data: '0xabcdef0100000000000000000000000000000000000000000000000000000002',
          },
          outputs: [{ token: APYX_CONTRACTS.apyUsd, amount: (4_597n * 10n ** 18n).toString() }],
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
      paraswapOpenOut: 5_000n * 10n ** 18n,
      pendleOpenOut: 4_900n * 10n ** 18n,
      paraswapCloseOut: 5_500n * 1_000_000n,
      pendleCloseOut: 5_700n * 1_000_000n,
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
        config: { ...DEFAULT_FLASH_LOOP_CONFIG, equityPerTradeUsdc: 1000 },
      }, 'sess-r1');
      cfgHookDone = true;
    };
    chain.blockNumber = 26_580_001;
    ws.pushBlock(26_580_001);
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
    ws.pushBlock(26_580_002);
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
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_010, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.968 });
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
    ws.pushBlock(26_580_013);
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
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_014, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.968 });
    ws.pushBlock(26_580_014);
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
