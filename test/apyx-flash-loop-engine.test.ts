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
} from '../src/apyx/flash-loop-engine.ts';
import {
  computeEmergencyStrictRepayShares,
  computeSafeRepaySharesFromMinOut,
  planDeLeverageToTargetLtv,
  verifyDeLoopPostLtvInvariant,
} from '../src/apyx/flash-loop-math.ts';
import { ApyxFlashLoopStore } from '../src/apyx/flash-loop-store.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, type FlashLoopConfig } from '../src/apyx/flash-loop-types.ts';
import { hedgeAccountKey } from '../src/apyx/exec-types.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import type { WebSocketConstructor, WebSocketLike } from '../src/apyx/flash-loop-watcher.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { openApyx, resolveLiveEthPriceUsd } from '../src/service/apyx.ts';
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
const GET_STATE_SEL = encodeGetStateCall().toLowerCase();
const GET_POSITION_STATE_SEL = encodeGetPositionStateCall().toLowerCase();
const IS_ROUTER_PARASWAP_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).toLowerCase();
const IS_ROUTER_PENDLE_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.pendleV4).toLowerCase();
const IS_ROUTER_CURVE_NG_CALL = encodeIsRouterAllowedCall(APYX_CONTRACTS.curveRouterNg).toLowerCase();
const EIP2935_HISTORY_ADDR = '0x0000f90827f1c53a10cb7a02335b175320002935';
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
  cappedCrUpdatedAt?: number;
  strcOracleUsd?: number;
  strcOracleUpdatedAt?: number;
  strcMark?: number | null;
  fundingAnnualized?: number | null;
  apxTotalSupply?: number;
  apxBuy?: number;
  apxSell?: number;
  apyInApx?: number;
  vaultRate?: number;
  apyVaultRatePeak?: number | null;
  apyVaultRateDrawdownBps?: number | null;
  morphoLiquidityUsdc?: number;
  morphoUtilization?: number;
  morphoBorrowApy?: number | null;
  morphoOraclePrice?: number;
  includeApyApxMarket?: boolean;
  rpcOk?: boolean;
  rpcAt?: number;
  stale?: boolean;
  cappedCrSampleFresh?: boolean;
  cappedCrState?: 'active' | 'off_hours' | 'stale_feed' | 'unknown';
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
  const cappedCrUpdatedAt = overrides.cappedCrUpdatedAt ?? (overrides.cappedCrOffHours ? t - 3 * 3_600_000 : t - 100_000);
  const strcOracleUpdatedAt = overrides.strcOracleUpdatedAt ?? cappedCrUpdatedAt;
  const morphoOraclePrice = overrides.morphoOraclePrice ?? cappedCr * vaultRate;
  const morphoLiquidityUsdc = overrides.morphoLiquidityUsdc ?? 500_000;
  const morphoUtilization = overrides.morphoUtilization ?? 0.85;
  const morphoSupplyAssets = Math.round(morphoLiquidityUsdc / Math.max(0.01, 1 - morphoUtilization));
  const morphoBorrowAssets = Math.max(0, morphoSupplyAssets - morphoLiquidityUsdc);
  const morphoBorrowApy = overrides.morphoBorrowApy === undefined ? 0.14 : overrides.morphoBorrowApy;
  return {
    generatedAt: t,
    blockNumber: overrides.blockNumber ?? 26_572_500,
    blockTimestamp: t,
    staleAfterMs: 180_000,
    stale: overrides.stale ?? false,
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
      apxTotalSupply: overrides.apxTotalSupply ?? 70_000_000, apyTotalSupply: 40_000_000, apyTotalAssetsInApx: 58_000_000,
      apyVaultRate: vaultRate,
      apyVaultRatePeak: overrides.apyVaultRatePeak !== undefined
        ? overrides.apyVaultRatePeak
        : (Number.isFinite(vaultRate) && vaultRate > 0 && vaultRate <= 100 ? vaultRate : null),
      ...(overrides.apyVaultRateDrawdownBps !== undefined ? { apyVaultRateDrawdownBps: overrides.apyVaultRateDrawdownBps } : {}),
      stakedSharePct: 82, cappedCr, cappedCrRoundId: '100',
      cappedCrUpdatedAt,
      cappedCrOffHours: overrides.cappedCrOffHours ?? false,
      ...(overrides.cappedCrSampleFresh !== undefined ? { cappedCrSampleFresh: overrides.cappedCrSampleFresh } : {}),
      ...(overrides.cappedCrState !== undefined ? { cappedCrState: overrides.cappedCrState } : {}),
      cappedCrAtCap: cappedCr >= 0.9999,
      strcOracleUsd, strcOracleUpdatedAt,
      strcRefUsd: strcOracleUsd, strcRefAt: cappedCrUpdatedAt, strcRefSource: 'chainlink', strcVsRefPct: null,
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
        supplyAssets: morphoSupplyAssets,
        borrowAssets: morphoBorrowAssets,
        liquidityAssets: morphoLiquidityUsdc,
        supplyUsd: morphoSupplyAssets,
        borrowUsd: morphoBorrowAssets,
        liquidityUsd: morphoLiquidityUsdc,
        utilization: morphoUtilization,
        borrowApy: morphoBorrowApy,
        supplyApy: morphoBorrowApy !== null ? morphoBorrowApy * 0.9 : null,
      }, ...(overrides.includeApyApxMarket ? [{
        marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId,
        label: 'apyUSD / apxUSD',
        source: 'onchain_irm' as const,
        listed: true,
        collateralSymbol: 'apyUSD',
        collateralAddress: APYX_CONTRACTS.apyUsd,
        loanSymbol: 'apxUSD',
        loanAddress: APYX_CONTRACTS.apxUsd,
        lltv: 0.915,
        oraclePrice: vaultRate,
        oracleVsSpotPct: 0,
        supplyAssets: morphoSupplyAssets,
        borrowAssets: morphoBorrowAssets,
        liquidityAssets: morphoLiquidityUsdc,
        supplyUsd: morphoSupplyAssets,
        borrowUsd: morphoBorrowAssets,
        liquidityUsd: morphoLiquidityUsdc,
        utilization: morphoUtilization,
        borrowApy: morphoBorrowApy,
        supplyApy: morphoBorrowApy !== null ? morphoBorrowApy * 0.9 : null,
      }] : [])],
    },
    strc: {
      source: strcMark !== null ? 'monitor' : 'none',
      primaryVenue: strcMark !== null ? 'binance' : null,
      markPrice: strcMark, fundingAnnualized: overrides.fundingAnnualized === undefined ? 0.05 : overrides.fundingAnnualized, oraclePrice: strcOracleUsd, perpVsOraclePct: 0, venues: [],
    },
  };
}

interface MockChainState {
  chainId: bigint;
  blockNumber: number;
  finalizedBlockNumber?: number;
  blockTimestampSec?: number;
  failGetBlockByNumber?: boolean;
  rawParaswapReply?: string;
  overrideLoanToken?: string;
  overrideMarketId?: string;
  overrideLoanDecimals?: number;
  overrideLltv?: bigint;
  blockHashes: Map<number, string>;
  blockTxs?: Map<number, Array<{ hash: string; from: string; nonce: string }>>;
  nonceAtBlock?: (blockNumber: number) => number;
  txByHash?: Map<string, Record<string, unknown>>;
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
  curveNgAllowed?: boolean;
  adapterAddress?: string | null;
  adapterAllowed?: boolean;
  guardConfig: FlashLoopGuardConfig;
  remainingEquityBudget?: bigint;
  collateralApy: bigint;
  borrowShares: bigint;
  debtUsdc: bigint;
  oraclePrice: bigint;
  vaultRate: bigint;
  cr: bigint;
  crValid: boolean;
  crUpdatedAtSec?: bigint;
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
  onEstimateGas?: (req: { to?: string; data?: string }) => void;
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
    curveNgAllowed: false,
    guardConfig: { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, maxTotalDebt: 500_000n * 1_000_000n, maxDebtIncreasePerTx: 500_000n * 1_000_000n, maxEquityPerTx: 100_000n * 1_000_000n },
    remainingEquityBudget: 500_000n * 1_000_000n,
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
  const loanDec = st.overrideLoanDecimals ?? 6;
  return coder.encode(
    [
      'address', 'address', 'address', 'bool',
      'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
      'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool',
    ],
    [
      st.vaultOwner, st.pendingOwner, st.vaultOperator, st.vaultPaused,
      APYX_CONTRACTS.morphoBlue, st.overrideMarketId ?? MOCK_MARKET_ID, st.overrideLoanToken ?? APYX_MORPHO_MARKET_PARAMS.loanToken, APYX_MORPHO_MARKET_PARAMS.collateralToken,
      loanDec, 18, st.overrideLltv ?? APYX_MORPHO_MARKET_PARAMS.lltv,
      g.maxBuyPrice, g.minSellPrice, g.emergencyMinSellPrice, g.maxLtvBps, g.emergencyLtvBps, g.maxTotalDebt,
      g.maxDebtIncreasePerTx, g.maxEquityPerTx, g.maxEquityTopUpPerTx,
      st.remainingEquityBudget ?? (500_000n * 10n ** BigInt(loanDec)), g.maxBribeWei, g.allowOperatorDeLoop,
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
  const hashOfBlock = (num: number): string => st.blockHashes.get(num) ?? `0x${Math.max(0, num).toString(16).padStart(64, '0')}`;
  const normalizeReceipt = (hash: string, raw: Record<string, unknown>): Record<string, unknown> => ({
    transactionHash: hash,
    from: st.vaultOperator,
    ...raw,
  });
  const handle = (method: string, params: readonly unknown[]): unknown => {
    if (method === 'eth_chainId') return `0x${st.chainId.toString(16)}`;
    if (method === 'eth_blockNumber') return `0x${st.blockNumber.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      if (st.failGetBlockByNumber) throw new RpcError(-32000, 'rpc node unavailable', method);
      const tag = String(params[0] ?? 'latest');
      const fullTxs = params[1] === true;
      const num = tag === 'latest'
        ? st.blockNumber
        : tag === 'finalized'
          ? (st.finalizedBlockNumber ?? st.blockNumber)
          : Number(BigInt(tag));
      const hash = hashOfBlock(num);
      const parentHash = hashOfBlock(Math.max(0, num - 1));
      const tsHex = `0x${(st.blockTimestampSec ?? 1_800_000_000).toString(16)}`;
      const explicitTxs = st.blockTxs?.get(num);
      const txs = fullTxs
        ? (explicitTxs ?? [...st.receipts.entries()]
            .filter(([, r]) => Number(BigInt(String(r.blockNumber ?? '0x0'))) === num)
            .map(([h, r]) => ({
              hash: h,
              from: String(r.from ?? st.vaultOperator),
              nonce: String(r.nonce ?? `0x${Math.max(0, st.operatorNonce - 1).toString(16)}`),
            })))
        : [];
      return {
        number: `0x${num.toString(16)}`,
        timestamp: tsHex,
        baseFeePerGas: `0x${st.baseFeePerGas.toString(16)}`,
        hash,
        parentHash,
        transactions: txs,
      };
    }
    if (method === 'eth_getBlockReceipts') {
      const tag = String(params[0] ?? 'latest');
      const num = tag === 'latest'
        ? st.blockNumber
        : tag === 'finalized'
          ? (st.finalizedBlockNumber ?? st.blockNumber)
          : Number(BigInt(tag));
      const out: Record<string, unknown>[] = [];
      for (const [h, r] of st.receipts) {
        if (Number(BigInt(String(r.blockNumber ?? '0x0'))) === num) {
          out.push(normalizeReceipt(h, r));
        }
      }
      return out;
    }
    if (method === 'eth_getBalance') {
      const addr = String(params[0] ?? '').toLowerCase();
      return addr === st.vaultAddress.toLowerCase() ? '0x0' : `0x${st.operatorEthWei.toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') {
      const tag = String(params[1] ?? 'latest');
      if (st.nonceAtBlock && tag !== 'latest' && tag !== 'pending') {
        const blk = tag === 'finalized' ? (st.finalizedBlockNumber ?? st.blockNumber) : Number(BigInt(tag));
        return `0x${st.nonceAtBlock(blk).toString(16)}`;
      }
      return `0x${st.operatorNonce.toString(16)}`;
    }
    if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'; // 2 gwei
    if (method === 'eth_estimateGas') {
      const req = params[0] as { to?: string; data?: string } | undefined;
      if (req) st.onEstimateGas?.(req);
      if (!req?.to) return '0x4c4b40';
      if (st.simulateRevertReason && req.to.toLowerCase() === st.vaultAddress.toLowerCase()) {
        throw new RpcError(3, st.simulateRevertReason, method);
      }
      if (req.data && req.data.toLowerCase().startsWith(selector('emergencyPause()').toLowerCase())) {
        return '0xc350'; // 50k gas
      }
      if (req.data && req.data.toLowerCase().startsWith(selector('operatorRepay(uint256,uint256,uint256)').toLowerCase())) {
        return '0x30d40'; // 200k gas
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
      if (to === EIP2935_HISTORY_ADDR) {
        const blkNum = Number(BigInt(data));
        return hashOfBlock(blkNum);
      }
      if (to === st.vaultAddress.toLowerCase()) {
        const isAdapterCheck = st.adapterAddress
          ? data === encodeIsRouterAllowedCall(st.adapterAddress).toLowerCase()
          : false;
        if (
          data === GET_STATE_SEL
          || data === GET_POSITION_STATE_SEL
          || data === IS_ROUTER_PARASWAP_CALL
          || data === IS_ROUTER_PENDLE_CALL
          || data === IS_ROUTER_CURVE_NG_CALL
          || isAdapterCheck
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
        if (data === IS_ROUTER_CURVE_NG_CALL) {
          return coder.encode(['bool'], [st.curveNgAllowed === true]);
        }
        if (isAdapterCheck) {
          return coder.encode(['bool'], [st.adapterAllowed === true]);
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
            const crUpdatedAtSec = st.crUpdatedAtSec ?? 1_799_999_900n;
            return {
              success: true,
              returnData: coder.encode(
                ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
                [100n, st.cr, crUpdatedAtSec, crUpdatedAtSec, 100n],
              ),
            };
          }
          if (c.allowFailure) return { success: false, returnData: '0x' };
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
      const raw = st.receipts.get(hash);
      return raw ? normalizeReceipt(hash, raw) : null;
    }
    if (method === 'eth_getTransactionByHash') {
      const hash = String(params[0] ?? '').toLowerCase();
      return st.txByHash?.get(hash) ?? null;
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
  accountId?: string;
  bid: string;
  ask: string;
  now: () => number;
  shortQty: string;
  longQty: string;
  openOrders: Array<{ symbol: string }>;
  placed: OrderRequest[];
  canceled?: OrderRequest[];
  unknownNext?: boolean;
  gtxOpenThenFill?: boolean;
  postOnly?: boolean;
  queryResponses?: Array<OrderReport | null>;
  accountError?: () => Error | null;
  accountBalance?: {
    equity?: string;
    available?: string | null;
    maintMargin?: string | null;
  };
  shortLiquidationPrice?: string | null;
  shortMarkPrice?: string | null;
  rejectLimitOrders?: boolean;
  onBeforePlace?: (req: OrderRequest) => void;
  onAfterPlace?: (req: OrderRequest, rep: OrderReport) => void;
  onAfterCancel?: (req: OrderRequest) => void;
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
      ...(st.postOnly ? { postOnly: true } : {}),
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
      st.onBeforePlace?.(req);
      st.placed.push(req);
      if (st.unknownNext) {
        st.unknownNext = false;
        throw new Error('socket hang up');
      }
      if (req.timeInForce === 'gtx' && st.gtxOpenThenFill) {
        const rep: OrderReport = {
          clientOrderId: req.clientOrderId,
          remoteId: `bn-${seq++}`,
          symbol: req.symbol,
          side: req.side,
          quantity: req.quantity,
          status: 'new',
          terminal: false,
          filledQuantity: '0',
          averagePrice: null,
          updatedAt: st.now(),
        };
        st.onAfterPlace?.(req, rep);
        return rep;
      }
      if (st.rejectLimitOrders && req.type === 'limit') {
        const rep: OrderReport = {
          clientOrderId: req.clientOrderId,
          remoteId: `bn-${seq++}`,
          symbol: req.symbol,
          side: req.side,
          quantity: req.quantity,
          status: 'canceled',
          terminal: true,
          filledQuantity: '0',
          averagePrice: null,
          updatedAt: st.now(),
        };
        st.onAfterPlace?.(req, rep);
        return rep;
      }
      const fillPrice = req.side === 'sell' ? st.bid : st.ask;
      const delta = Number(req.quantity);
      const cur = Number(st.shortQty);
      st.shortQty = (req.side === 'sell' ? cur + delta : Math.max(0, cur - delta)).toFixed(2);
      const rep: OrderReport = {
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
      st.onAfterPlace?.(req, rep);
      return rep;
    },
    async cancel(_binding: AccountBinding, req: OrderRequest): Promise<OrderReport> {
      st.canceled?.push(req);
      st.onAfterCancel?.(req);
      return {
        clientOrderId: req.clientOrderId,
        remoteId: `bn-c-${seq++}`,
        symbol: req.symbol,
        side: req.side,
        quantity: req.quantity,
        status: 'canceled',
        terminal: true,
        filledQuantity: '0',
        averagePrice: null,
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
      const err = st.accountError?.();
      if (err) throw err;
      return {
        venue: 'binance',
        accountId: st.accountId ?? BINANCE_BINDING.accountId,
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
    async accountBalance() {
      const b = st.accountBalance;
      return {
        venue: 'binance' as const,
        accountId: st.accountId ?? BINANCE_BINDING.accountId,
        currency: 'USDT' as const,
        receivedAt: st.now(),
        equity: b?.equity ?? '100000',
        available: b?.available === undefined ? '80000' : b.available,
        walletBalance: b?.equity ?? '100000',
        unrealizedPnl: '0',
        initialMargin: '1000',
        maintMargin: b?.maintMargin === undefined ? '1000' : b.maintMargin,
        usdt: null,
      };
    },
    async nativePositions() {
      const err = st.accountError?.();
      if (err) throw err;
      return {
        venue: 'binance' as const,
        accountId: st.accountId ?? BINANCE_BINDING.accountId,
        receivedAt: st.now(),
        positions: [
          ...(Number(st.shortQty) > 0 ? [{
            symbol: 'STRCUSDT',
            side: 'short' as const,
            quantity: st.shortQty,
            markPrice: st.shortMarkPrice ?? st.ask,
            liquidationPrice: st.shortLiquidationPrice === undefined ? '200' : st.shortLiquidationPrice,
          }] : []),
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
    const parsed = JSON.parse(data) as { id?: number; method?: string; params?: unknown[] };
    if (parsed.method === 'eth_subscribe' && parsed.id !== undefined) {
      const subId = parsed.params?.[0] === 'logs' ? '0xsub2' : '0xsub1';
      queueMicrotask(() => {
        this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: subId }) });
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
  pushBlock(blockNumber: number, extra?: { hash?: string; parentHash?: string; timestamp?: number; baseFeePerGas?: bigint }): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: {
          subscription: '0xsub1',
          result: {
            number: `0x${blockNumber.toString(16)}`,
            ...(extra?.hash ? { hash: extra.hash } : {}),
            ...(extra?.parentHash ? { parentHash: extra.parentHash } : {}),
            ...(extra?.timestamp !== undefined ? { timestamp: `0x${extra.timestamp.toString(16)}` } : {}),
            ...(extra?.baseFeePerGas !== undefined ? { baseFeePerGas: `0x${extra.baseFeePerGas.toString(16)}` } : {}),
          },
        },
      }),
    });
  }
  pushSwapLog(log: Record<string, unknown>): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsub2', result: log },
      }),
    });
  }
}

const MOCK_ABI_CODER = AbiCoder.defaultAbiCoder();
const MOCK_PENDLE_OFFICIAL_SWAP = '0x633120f8a18e074b66280e92373e8c6b03953e06';

function encodeMockParaswapExactIn(params: {
  srcToken: string;
  destToken: string;
  fromAmount: bigint;
  toAmount: bigint;
  beneficiary: string;
}): string {
  const encoded = MOCK_ABI_CODER.encode(
    ['address', 'tuple(address,address,uint256,uint256,uint256,bytes32,address)', 'uint256', 'bytes', 'bytes'],
    [
      '0x000000000000000000000000000000000000dead',
      [
        params.srcToken,
        params.destToken,
        params.fromAmount,
        params.toAmount,
        params.toAmount,
        '0x' + '00'.repeat(32),
        params.beneficiary,
      ],
      0n,
      '0x',
      '0xdeadbeef',
    ],
  );
  return '0xe3ead59e' + encoded.slice(2);
}

function encodeMockPendleSwapTokens(params: {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minOut: bigint;
}): string {
  const encoded = MOCK_ABI_CODER.encode(
    ['address', 'tuple(address,address,uint256,tuple(uint8,address,bytes,bool))[]', 'uint256[]'],
    [
      MOCK_PENDLE_OFFICIAL_SWAP,
      [[
        params.tokenIn,
        params.tokenOut,
        params.minOut,
        [0, '0x0000000000000000000000000000000000000000', '0x', false],
      ]],
      [params.amountIn],
    ],
  );
  return '0xa373cf1a' + encoded.slice(2);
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

    // Now simulate reversion -> auto deloop via Pendle V4 (apyUSD/apxUSD near fair vaultRate 1.45)
    nowMs += 120_000;
    snap = makeSnapshot({ now: nowMs, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.965, apyInApx: 1.445 }); // 96.5*1.445/(0.99*1.45) = 97.14% >= 96.5%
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
      logs: [makePositionAdjustedLog(VAULT_ADDR, OP_ADDR, 2, FLASH_LOOP_CONTRACTS.pendleV4, addedDebt, 158_000n * 1_000_000n)],
    });

    nowMs += 12_000;
    ws.pushBlock(closeBlock);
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
      binanceAccountKey: BINANCE_ACCOUNT_KEY,
      sentAt: nowMs - 5_000,
      ackAt: null,
      error: 'socket hang up',
    });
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
  let snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_010, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.968, apyInApx: 1.445 });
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
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_580_014, cappedCr: 0.99, apxBuy: 0.97, apxSell: 0.968, apyInApx: 1.445 });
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

test('Phase 0/1 [P0-3 / P1-12 / S3]: weekend projected LTV pre-Monday reduction, exitMaxBorrowApyPct high-rate exit, and full apyUSD NAV exit guard', async () => {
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

    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    // 1) S3: apx/CR = 98% >= 96.5%, BUT apyUSD/apxUSD discount keeps full NAV ratio at 91.2% < 96.5% -> NO premature deloop!
    chain.blockNumber = 26_610_001;
    ws.pushBlock(26_610_001);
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
    ws.pushBlock(26_610_002);
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'deloop' && t.status === 'inflight'));
    assert.ok((engine.stateView().anchor.projectedLtvPct ?? 0) > 73, 'projectedLtvPct (~73.81%) must track crash liveEstimatedCr even below minCappedCr');
    const weekendTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop')!;
    assert.ok(builderCalls.length > 0, 'P0-3: weekend projected LTV must submit pre-Monday de-leverage bundle');
    // Verify it is a partial reduction (not 100% emergency dump since projected < 78% emergency)
    const weekendCtx = JSON.parse(weekendTx.contextJson ?? '{}') as { closeAll?: boolean; withdrawApyRaw?: string };
    assert.equal(weekendCtx.closeAll, false, 'P0-3 off-hours reduction should batch-reduce to safe LTV');
    assert.ok(BigInt(weekendCtx.withdrawApyRaw ?? '0') > 0n && BigInt(weekendCtx.withdrawApyRaw ?? '0') < 10_000n * 10n ** 18n);

    // Clear weekend tx & reset STRC to test P1-12 high borrow APY orderly exit!
    engine.store.updateTx({ ...weekendTx, status: 'dropped', updatedAt: nowMs });
    const posReset = engine.store.getPosition('pos-p03-1')!;
    engine.store.updatePosition({ ...posReset, status: 'hedged', updatedAt: nowMs });
    builderCalls.length = 0;

    // 3) P1-12: Morpho borrowApy spikes to 52% > exitMaxBorrowApyPct (45%) -> orderly high-rate exit!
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
      morphoBorrowApy: 0.52, // 52% > 45% exitMaxBorrowApyPct
    });
    chain.blockNumber = 26_610_003;
    ws.pushBlock(26_610_003);
    await waitFor(() => builderCalls.length > 0);
    const highRateTx = engine.stateView().recentTxs.find(t => t.kind === 'deloop' && t.status === 'inflight')!;
    assert.ok(highRateTx, 'P1-12: high borrow APY (> exitMaxBorrowApyPct) must trigger orderly de-leverage');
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
    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    // 1) maxDiscountPct (34% > 22%) freezes auto-open (anti-knife-catching)
    chain.blockNumber = 26_630_001;
    ws.pushBlock(26_630_001);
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

    // 4) crDropStepPct (>= 3% drop: 0.99 -> 0.94) -> ops halt!
    chain.cr = 94_000_000n; // 0.94
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_004, cappedCr: 0.94, apxBuy: 0.84 });
    chain.blockNumber = 26_630_004;
    ws.pushBlock(26_630_004);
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
    ws2.pushBlock(26_630_005);
    await waitFor(() => engine.stateView().status === 'halted');
    assert.equal(engine.stateView().haltKind, 'security', 'apyVaultRate drawdown MUST trigger security halt');
    assert.match(engine.stateView().haltReason ?? '', /apyVaultRate/);

    // 6) apxTotalSupply spike > 10% (70M -> 80M) -> security halt!
    chain.vaultRate = 1_450_000_000_000_000_000n;
    snap = makeSnapshot({ now: nowMs, blockNumber: 26_630_006, cappedCr: 0.99, vaultRate: 1.45, apxTotalSupply: 80_000_000, apxBuy: 0.88 });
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
    ws3.pushBlock(26_630_006);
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
        ...DEFAULT_FLASH_LOOP_CONFIG,
        marketKey: 'apyusd-apxusd',
        minDiscountPct: 5,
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
    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_650_001);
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
      logs: [],
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx('tx-r44-repay')?.finalityState, 'tip_confirmed');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.borrowSharesRaw, (6_000n * 1_000_000n).toString());
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.repaidDebtUsdcRaw, (2_000n * 1_000_000n).toString());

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
      logs: [],
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx('tx-r44-deloop')?.finalityState, 'tip_confirmed');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.status, 'closed', 'deloop tip_confirmed closed position locally');
    assert.equal(engine.store.getPosition('pos-r44-p01-deloop')?.closedCollateralApyRaw, posCol.toString());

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
      logs: [],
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
    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));
    ws.pushBlock(26_740_001);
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
    const ws = FakeWebSocket.instances[0]!;
    ws.openNow();
    await new Promise(r => setTimeout(r, 10));

    chain.blockNumber = 26_810_001;
    ws.pushBlock(26_810_001);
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
    chain.ltvBps = (chain.debtUsdc * 10n ** 24n * 10_000n) / (chain.collateralApy * chain.oraclePrice);
    chain.operatorNonce += 1;
    const confirmBlk = 26_810_002;
    const confirmHash = '0x' + 'b2'.repeat(32);
    chain.blockNumber = confirmBlk;
    chain.finalizedBlockNumber = confirmBlk;
    chain.blockHashes.set(confirmBlk, confirmHash);
    chain.receipts.set(deloopTx.txHash!, {
      status: '0x1',
      blockNumber: `0x${confirmBlk.toString(16)}`,
      blockHash: confirmHash,
      gasUsed: '0x90000',
      effectiveGasPrice: '0x3b9aca00',
      logs: [{
        address: VAULT_ADDR,
        topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, '0x0000000000000000000000000000000000000000000000000000000000000002'],
        data: MOCK_ABI_CODER.encode(
          ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
          [0n, 0n, wdCol, repaidUsdc, repShares, 0n],
        ),
      }],
    });
    await engine.maintenanceTick();
    assert.equal(engine.store.getTx(deloopTx.id)?.status, 'confirmed');
    const postProjectedLtv = engine.stateView().anchor.projectedLtvPct;
    assert.ok(
      postProjectedLtv !== null && postProjectedLtv !== undefined && postProjectedLtv < 58,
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
    ws.pushBlock(26_810_003);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(builderCalls.length, 0, 'P0 #2(d): 2nd block MUST NOT re-trigger de-leveraging once LTV dropped below cap');
    assert.equal(engine.stateView().recentTxs.length, txCountBeforeBlk2);

    // (iii) Idle USDC priority: restore high-LTV state WITH idle USDC -> MUST emit zero-slippage operator_repay instead of deloop!
    chain.collateralApy = col0;
    chain.debtUsdc = debt0;
    chain.borrowShares = shares0;
    chain.ltvBps = 6_200n;
    chain.usdcBalance = 3_000n * 1_000_000n; // enough to pay down excess debt cleanly without selling collateral
    const posRestore = engine.store.getPosition('pos-p02-1')!;
    engine.store.updatePosition({ ...posRestore, status: 'hedged', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', updatedAt: nowMs });
    chain.blockNumber = 26_810_004;
    ws.pushBlock(26_810_004);
    await waitFor(() => engine.stateView().recentTxs.some(t => t.kind === 'operator_repay' && t.status === 'inflight'));
    const idleRepayTx = engine.stateView().recentTxs.find(t => t.kind === 'operator_repay' && t.status === 'inflight')!;
    const idleRepayCtx = JSON.parse(idleRepayTx.contextJson ?? '{}') as { repayAssetsRaw: string };
    assert.ok(BigInt(idleRepayCtx.repayAssetsRaw) > 0n, 'P0 #2(a): idle USDC must be used for zero-slippage operatorRepay');
    engine.store.updateTx({ ...idleRepayTx, status: 'dropped', updatedAt: nowMs });

    // (v) Stale feed RPC (>2h offline) MUST NOT falsely trigger market-closed offHours de-leveraging!
    builderCalls.length = 0;
    chain.usdcBalance = 0n;
    chain.crValid = false; // wallet RPC has no fresh CR either
    await (engine as unknown as { refreshWalletOnchainState(s: AbortSignal, f: boolean): Promise<boolean> }).refreshWalletOnchainState(new AbortController().signal, true);
    snap = makeSnapshot({
      now: nowMs,
      blockNumber: 26_810_005,
      cappedCr: 0.99,
      cappedCrOffHours: true,
      cappedCrUpdatedAt: nowMs - 4 * 3_600_000,
      cappedCrSampleFresh: false,
      cappedCrState: 'stale_feed',
      rpcOk: false,
      rpcAt: nowMs - 3 * 3_600_000,
      stale: true,
      strcOracleUsd: 100,
      strcMark: 80,
    });
    const staleCtx = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): { offHours: boolean } }).deriveMarketContext(snap, 80);
    assert.equal(staleCtx.offHours, false, 'P0 #2(c): stale feed RPC (>2h) MUST NEVER set offHours=true');
    await (engine as unknown as {
      evaluateActivePositionExits(b: number, c: unknown, sig: AbortSignal, e: number, sid: string | null): Promise<void>;
    }).evaluateActivePositionExits(26_810_005, staleCtx, new AbortController().signal, (engine as unknown as { controlEpoch: number }).controlEpoch, engine.stateView().sessionId);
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
      status: '0x1',
      blockNumber: `0x${mineBlk.toString(16)}`,
      blockHash: mineHash,
      gasUsed: '0x90000',
      effectiveGasPrice: '0x3b9aca00',
      logs: [{
        address: VAULT_ADDR,
        topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, '0x0000000000000000000000000000000000000000000000000000000000000001'],
        data: MOCK_ABI_CODER.encode(
          ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
          [eqRaw, flRaw, mintedCol, 0n, flRaw, 0n],
        ),
      }],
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
      logs: [],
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
    assert.equal(engine.store.getPosition('pos-p2-cons-1')?.closedCollateralApyRaw, '0', 'P2 :6472: atomic rollback must restore closedCollateralApyRaw=0');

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
    (engine as unknown as { strcSamples: Array<{ at: number; price: number }> }).strcSamples = [{ at: nowMs, price: 100 }];
    assert.equal(checkGates(noFundSnap, true, ctxNoFund).code, 'strc_funding_missing', 'P2 :3930: missing fundingAnnualized must fail-closed');
    // 4b) Missing STRC samples
    (engine as unknown as { strcSamples: Array<{ at: number; price: number }> }).strcSamples = [];
    const okSnap = makeSnapshot({ now: nowMs, blockNumber: blk, cappedCr: 0.99, cappedCrUpdatedAt: 1_799_999_900_000, apxBuy: 0.88, fundingAnnualized: 0.05 });
    const ctxOk = (engine as unknown as { deriveMarketContext(s: ApyxSnapshotView, p: number | null): unknown }).deriveMarketContext(okSnap, 100);
    assert.equal(checkGates(okSnap, true, ctxOk).code, 'strc_samples_missing', 'P2 :3930: empty STRC samples must fail-closed');
    // 4c) Missing liveEstimatedCr (CR round mismatch -> liveEstimatedCr === null)
    (engine as unknown as { strcSamples: Array<{ at: number; price: number }> }).strcSamples = [{ at: nowMs, price: 100 }];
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
        ...DEFAULT_FLASH_LOOP_CONFIG,
        targetSafeLtvPct: 75,
        maxSlippageBps: 400, // critical emergencySlippageBps = min(1000, max(1200, 500)) = 1000 bps
        emergencyDeLoopLtvPct: 80,
        offHoursMaxSafeLtvPct: 75,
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
  const engineB = new ApyxFlashLoopEngine({
    dataDir: dirB,
    getMonitorSnapshot: () => snap,
    binance: makeFakeBinance(binanceStateB),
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
        // Allow ONLY the final wide-IOC order (> 250 bps over ask) to fill in Case C!
        if (opts.allowWideIocFill && req.type === 'limit' && req.limitPrice && Number(req.limitPrice) > Number(opts.ask) * 1.02) {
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

  // Case C: 300 bps spread (bid=98.50, ask=101.50, inside [250, 500) emergency band) -> relaxes with wide LIMIT_IOC & emits apyx-fault warning!
  const caseC = await runSpreadCase({ bid: '98.50', ask: '101.50', allowWideIocFill: true });
  assert.equal(caseC.res.ok, true, 'P2 #5 Case C: 300 bps spread within [250, 500) emergency band must succeed via wide LIMIT_IOC');
  assert.equal(caseC.placed.length, 4, 'Case C: attempts 1-3 rejected, attempt 4 skipped market, attempt 5 placed wide LIMIT_IOC');
  assert.equal(caseC.placed[3]!.type, 'limit', 'Case C: final emergency band unwind MUST use bounded wide LIMIT_IOC, never unpriced market');
  assert.equal(caseC.placed[3]!.timeInForce, 'ioc');
  assert.equal(caseC.shortQty, '0.00');
  assert.ok(caseC.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('宽点差应急平空')), 'Case C: must emit apyx-fault wide-spread warning');

  // Case D (R3 #54 P3): NaN / negative finalUnwindMaxSpreadBps MUST sanitize to default 500 bps cap (never bypass spread check via >= NaN!)
  const caseDNaN = await runSpreadCase({ bid: '90.00', ask: '150.00', finalUnwindMaxSpreadBps: Number.NaN });
  assert.equal(caseDNaN.res.ok, false, 'P3: NaN finalUnwindMaxSpreadBps MUST fall back to default 500 bps and reject 5000 bps spread');
  assert.equal(caseDNaN.placed.length, 3);
  assert.equal(caseDNaN.posStatus, 'attention');
  assert.ok(caseDNaN.alerts.some(a => a.category === 'apyx-fault' && a.text.includes('应急上限 500 bps')));
  const caseDNeg = await runSpreadCase({ bid: '90.00', ask: '150.00', finalUnwindMaxSpreadBps: -100 });
  assert.equal(caseDNeg.res.ok, false, 'P3: negative finalUnwindMaxSpreadBps MUST fall back to default 500 bps and reject 5000 bps spread');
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
        ...DEFAULT_FLASH_LOOP_CONFIG,
        targetSafeLtvPct: 75,
        offHoursMaxSafeLtvPct: 75,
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
        const nextCfg = { ...engine.stateView().config, targetSafeLtvPct: 77, offHoursMaxSafeLtvPct: 77, emergencyDeLoopLtvPct: 82 };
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
      config: { ...engine.stateView().config, targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 75, emergencyDeLoopLtvPct: 80, maxSlippageBps: 50 },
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
