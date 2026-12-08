import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AbiCoder, id, Interface, recoverAddress, Transaction } from 'ethers';
import { ABI_SELECTORS } from '../../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_HEDGE_SYMBOL,
  APYX_REFERENCE,
  COW_CONTRACTS,
  FLASH_LOOP_CONTRACTS,
  MORPHO_CORE_MARKETS,
} from '../../src/apyx/contracts.ts';
import type { CowClient, CowRemoteOrder } from '../../src/apyx/cow-client.ts';
import {
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  type CowCancellationsPayload,
  type CowOrderCreationPayload,
} from '../../src/apyx/cow-eip712.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  encodeGetPositionStateCall,
  encodeGetStateCall as encodeFlGetStateCall,
  encodeIsRouterAllowedCall,
  type FlashLoopGuardConfig,
} from '../../src/apyx/flash-loop-codec.ts';
import { PARASWAP_V62_ROUTER, PENDLE_OFFICIAL_SWAP_ADDRESSES } from '../../src/apyx/flash-loop-router.ts';
import type { WebSocketConstructor, WebSocketLike } from '../../src/apyx/flash-loop-watcher.ts';
import { computeApyxRatios, type ApyxSnapshotView } from '../../src/apyx/model.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  computeVaultDomainSeparator,
  encodeGetStateCall as encodeCowGetStateCall,
} from '../../src/apyx/vault-codec.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../../src/connector.ts';
import type { AccountBinding, AccountSnapshot, Instrument, OpenOrder, Quote } from '../../src/contracts.ts';
import { add, cmp, isZero, sub } from '../../src/decimal.ts';
import { hexOf, selector } from '../../src/mev/codec.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../../src/mev/rpc.ts';

const coder = AbiCoder.defaultAbiCoder();

export const ZERO_ETH_ADDRESS = '0x0000000000000000000000000000000000000000';
export const EIP2935_HISTORY_ADDR = '0x0000f90827f1c53a10cb7a02335b175320002935';

const COW_GET_STATE_SEL = encodeCowGetStateCall().toLowerCase();
const FL_GET_STATE_SEL = encodeFlGetStateCall().toLowerCase();
const FL_GET_POS_STATE_SEL = encodeGetPositionStateCall().toLowerCase();
const FL_IS_ROUTER_ALLOWED_SEL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).slice(0, 10).toLowerCase();
const FL_IS_ROUTER_PARASWAP_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).toLowerCase();
const FL_IS_ROUTER_PENDLE_CALL = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.pendleV4).toLowerCase();
const FL_IS_ROUTER_CURVE_NG_CALL = encodeIsRouterAllowedCall(APYX_CONTRACTS.curveRouterNg).toLowerCase();
const UNLOCK_OWNER_OF_SEL = selector('ownerOf(uint256)').toLowerCase();
const UNLOCK_GET_RECEIPT_SEL = selector('getReceipt(uint256)').toLowerCase();
const UNLOCK_PREVIEW_CLAIM_SEL = selector('previewClaim(uint256)').toLowerCase();
const UNLOCK_IS_CLAIMABLE_SEL = selector('isClaimable(uint256)').toLowerCase();

export const tempDir = (prefix = 'apyx-test-'): string => mkdtempSync(join(tmpdir(), prefix));

export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = tempDir(prefix);
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

export const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const numericBlockHash = (n: number | bigint): string => '0x' + BigInt(n).toString(16).padStart(64, '0');

export function numericHistoryHash(data: string, block: unknown, tip: number | bigint): string {
  const anchor = block as { blockHash: string; requireCanonical: boolean };
  assert.equal(anchor.requireCanonical, true);
  assert.match(anchor.blockHash, /^0x[0-9a-f]{64}$/);
  assert.match(data, /^0x[0-9a-f]{64}$/);
  const height = BigInt(anchor.blockHash);
  const target = BigInt(data);
  assert.ok(height <= BigInt(tip) && target < height && height - target <= 8191n);
  return numericBlockHash(target);
}

export const padTopicAddr = (addr: string): string => `0x${addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;

const encodeRoundData = (cr: bigint, tsSec: bigint): string =>
  coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [100n, cr, tsSec, tsSec, 100n]);

const makeBlockHeader = (
  num: number, hash: string, parentHash: string, tsSec: number, baseFeeHex: string, transactions?: unknown[],
) => ({
  number: `0x${num.toString(16)}`,
  hash,
  parentHash,
  timestamp: `0x${tsSec.toString(16)}`,
  baseFeePerGas: baseFeeHex,
  ...(transactions !== undefined ? { transactions } : {}),
});

export function wrapRpcHandler(
  handle: (method: string, params: readonly unknown[]) => unknown,
  opts: { catchBatchErrors?: boolean; errorData?: 'method' | 'undefined' } = {},
): RpcClient {
  const catchBatch = opts.catchBatchErrors ?? true;
  const errData = opts.errorData ?? 'undefined';
  return {
    async request(method: string, params: readonly unknown[] = []): Promise<unknown> { return handle(method, params); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      if (!catchBatch) return calls.map(c => ({ ok: true as const, result: handle(c.method, c.params) }));
      return calls.map(c => {
        try { return { ok: true as const, result: handle(c.method, c.params) }; }
        catch (err) {
          const error = err instanceof RpcError
            ? err
            : new RpcError(-32000, errData === 'method' && err instanceof Error ? err.message : String(err), errData === 'method' ? c.method : undefined);
          return { ok: false as const, error };
        }
      });
    },
  };
}

// ============================================================================
// Multicall3 mock helper
// ============================================================================

export const MULTICALL3_IFACE = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function getBlockNumber() view returns (uint256)',
  'function getCurrentBlockTimestamp() view returns (uint256)',
  'function getEthBalance(address addr) view returns (uint256)',
]);

export function executeMockAggregate3(
  data: string,
  opts: {
    blockNumber?: bigint;
    blockTimestamp?: bigint;
    getEthBalance?: (addr: string) => bigint;
    callSub: (target: string, callData: string, allowFailure: boolean) => { ok: boolean; result: string };
    throwOnDisallowedFailure?: boolean;
  },
): string {
  const [calls] = MULTICALL3_IFACE.decodeFunctionData('aggregate3', data) as unknown as [
    Array<{ target: string; allowFailure: boolean; callData: string }>,
  ];
  const mcAddr = APYX_CONTRACTS.multicall3.toLowerCase();
  const throwOnFail = opts.throwOnDisallowedFailure ?? true;
  const results = calls.map(c => {
    const target = c.target.toLowerCase();
    const subData = c.callData.toLowerCase();
    if (target === mcAddr) {
      const sel = subData.slice(0, 10);
      if (sel === ABI_SELECTORS.getBlockNumber && opts.blockNumber !== undefined) {
        return { success: true, returnData: coder.encode(['uint256'], [opts.blockNumber]) };
      }
      if (sel === ABI_SELECTORS.getCurrentBlockTimestamp && opts.blockTimestamp !== undefined) {
        return { success: true, returnData: coder.encode(['uint256'], [opts.blockTimestamp]) };
      }
      if (sel === ABI_SELECTORS.getEthBalance && opts.getEthBalance) {
        const [addr] = MULTICALL3_IFACE.decodeFunctionData('getEthBalance', subData) as unknown as [string];
        return { success: true, returnData: coder.encode(['uint256'], [opts.getEthBalance(addr.toLowerCase())]) };
      }
    }
    const r = opts.callSub(target, subData, c.allowFailure);
    if (!r.ok && !c.allowFailure && throwOnFail) throw new RpcError(-32000, 'Multicall3: call failed', undefined);
    return { success: r.ok, returnData: r.ok ? r.result : '0x' };
  });
  return MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [results]);
}

// ============================================================================
// ApyxSnapshotView factories
// ============================================================================

type MorphoMarket = ApyxSnapshotView['morpho']['markets'][number];

function makeMorphoMarket(p: Partial<MorphoMarket> & Pick<MorphoMarket, 'marketId' | 'label' | 'oraclePrice' | 'borrowApy'>): MorphoMarket {
  const supply = p.supplyAssets ?? 2_000_000;
  const borrow = p.borrowAssets ?? 800_000;
  const liq = p.liquidityAssets ?? Math.max(0, supply - borrow);
  return {
    source: 'graphql',
    listed: true,
    collateralSymbol: 'apyUSD',
    collateralAddress: APYX_CONTRACTS.apyUsd,
    loanSymbol: 'USDC',
    loanAddress: APYX_CONTRACTS.usdc,
    lltv: 0.86,
    oracleVsSpotPct: 2,
    supplyAssets: supply,
    borrowAssets: borrow,
    liquidityAssets: liq,
    supplyUsd: p.supplyUsd ?? supply,
    borrowUsd: p.borrowUsd ?? borrow,
    liquidityUsd: p.liquidityUsd ?? liq,
    utilization: p.utilization ?? 0.4,
    supplyApy: p.supplyApy !== undefined ? p.supplyApy : (p.borrowApy !== null ? p.borrowApy * 0.9 : null),
    ...p,
  };
}

function buildSnapshotBase(params: {
  at: number;
  blockNumber?: number;
  blockTimestamp?: number;
  stale?: boolean;
  sources?: Partial<ApyxSnapshotView['sources']>;
  storage?: Partial<ApyxSnapshotView['storage']>;
  protocol?: Partial<ApyxSnapshotView['protocol']>;
  ratios: ApyxSnapshotView['ratios'];
  apxUsdc: Partial<ApyxSnapshotView['curves']['apxUsdc']> & { spotBuyPrice: number; spotSellPrice: number; spotMidPrice: number };
  apyApx: Partial<ApyxSnapshotView['curves']['apyApx']> & { spotBuyPrice: number; spotSellPrice: number; spotMidPrice: number };
  flashLoanCaps?: ApyxSnapshotView['morpho']['flashLoanCaps'];
  markets?: MorphoMarket[];
  strc?: Partial<ApyxSnapshotView['strc']>;
}): ApyxSnapshotView {
  const { at } = params;
  const cappedCr = params.protocol?.cappedCr ?? 0.99;
  const vaultRate = params.protocol?.apyVaultRate ?? 1.45;
  const strcOracleUsd = params.protocol?.strcOracleUsd ?? 100;
  const strcMark = params.strc?.markPrice === undefined ? 100 : params.strc.markPrice;
  return {
    generatedAt: at,
    blockNumber: params.blockNumber ?? 25_000_000,
    blockTimestamp: params.blockTimestamp ?? at,
    staleAfterMs: 180_000,
    stale: params.stale ?? false,
    pollIntervalMs: 30_000,
    activeViewer: true,
    sources: {
      rpc: { ok: true, at, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at, error: null, detail: 'mock' },
      strc: { ok: strcMark !== null, at: strcMark !== null ? at : null, error: null, detail: 'mock' },
      ...params.sources,
    },
    storage: {
      persisted: true, degraded: false, error: null, oracleRounds: 10, sampleCount: 10,
      backfillState: 'done', oldestOracleAt: at - 86_400_000, latestOracleAt: at, oldestSampleAt: at - 3_600_000, latestSampleAt: at,
      ...params.storage,
    },
    protocol: {
      apxTotalSupply: 70_000_000, apyTotalSupply: 40_000_000, apyTotalAssetsInApx: 58_000_000,
      apyVaultRate: vaultRate, stakedSharePct: 82, cappedCr, cappedCrRoundId: '100',
      cappedCrUpdatedAt: at - 60_000, cappedCrOffHours: false, cappedCrAtCap: cappedCr >= 0.9999,
      strcOracleUsd, strcOracleUpdatedAt: at - 60_000,
      strcRefUsd: strcOracleUsd, strcRefAt: at - 60_000, strcRefSource: 'chainlink', strcVsRefPct: null,
      apyOfficialNavUsd: cappedCr * vaultRate,
      estimatedLiveCr: strcMark !== null ? cappedCr * (1 + 0.8 * (strcMark - strcOracleUsd) / strcOracleUsd) : null,
      estimatedLiveBeta: 0.8,
      ...params.protocol,
    },
    ratios: params.ratios,
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: {
        id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
        baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
        baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000, spotSpreadBps: 20, tiers: [],
        ...params.apxUsdc,
      },
      apyApx: {
        id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
        baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
        baseBalance: 1_000_000, quoteBalance: 1_000_000, quoteSharePct: 50, tvlUsd: 2_000_000, spotSpreadBps: 14, tiers: [],
        ...params.apyApx,
      },
    },
    morpho: {
      flashLoanCaps: params.flashLoanCaps ?? { apyUsd: 1_000_000, apxUsd: 1_000_000, usdc: 1_000_000, apyUsdValueUsd: 1_400_000 },
      markets: params.markets ?? [],
    },
    strc: {
      source: strcMark !== null ? 'monitor' : 'none',
      primaryVenue: strcMark !== null ? 'binance' : null,
      markPrice: strcMark, fundingAnnualized: 0.05, oraclePrice: strcOracleUsd, perpVsOraclePct: 0, venues: [],
      ...params.strc,
    },
  };
}

export interface AlertsSnapshotOverrides {
  at?: number; blockNumber?: number; stale?: boolean; rpcOk?: boolean; rpcError?: string | null;
  coinsVerified?: boolean; apyCoinsVerified?: boolean; apxMid?: number; cappedCr?: number;
  cappedCrRoundId?: string; cappedCrUpdatedAt?: number; estimatedLiveCr?: number | null;
  strcOk?: boolean; strcMark?: number | null; apyVaultRate?: number; apyInApx?: number;
  curveUsdcSharePct?: number; curveUsdcBalance?: number; morphoOk?: boolean; morphoError?: string | null;
  morphoMarketsEmpty?: boolean; morphoUsdcUtil?: number; morphoApxUtil?: number;
  morphoUsdcBorrowApy?: number; morphoUsdcOracleDevPct?: number;
  extraHighTvlMarket?: { marketId: string; label: string; supplyUsd: number; utilization: number; borrowApy: number; oracleVsSpotPct?: number | null };
  strcError?: string | null; strcFundingAnnualized?: number | null; apxTotalSupply?: number;
  apyVaultRatePeak?: number | null; apyVaultRateDrawdownBps?: number | null;
  apxSupplyBaseline?: number | null; apxSupplyBaselineAt?: number | null; apxSupplyChangePct?: number | null;
}

export function makeAlertsSnapshot(o: AlertsSnapshotOverrides = {}): ApyxSnapshotView {
  const at = o.at ?? 1_775_400_000_000;
  const apxMid = o.apxMid ?? 0.94;
  const cappedCr = o.cappedCr ?? 0.96;
  const estimatedLiveCr = o.estimatedLiveCr === undefined ? 0.95 : o.estimatedLiveCr;
  const apyVaultRate = o.apyVaultRate ?? 1.47;
  const apyInApx = o.apyInApx ?? 1.455;
  const strcMark = o.strcMark === undefined ? 95.0 : o.strcMark;
  const extra = o.extraHighTvlMarket;
  return buildSnapshotBase({
    at,
    blockNumber: o.blockNumber ?? 24_811_600,
    blockTimestamp: at - 5_000,
    stale: o.stale,
    sources: {
      rpc: { ok: o.rpcOk ?? true, at, error: o.rpcError ?? null, detail: 'mock-rpc' },
      morpho: { ok: o.morphoOk ?? true, at, error: o.morphoError ?? null, detail: 'mock-morpho' },
      strc: { ok: o.strcOk ?? true, at, error: o.strcError ?? null, detail: 'mock-strc' },
    },
    storage: { latestOracleAt: at - 60_000, oldestSampleAt: at - 86_400_000, latestSampleAt: at - 60_000 },
    protocol: {
      apxTotalSupply: o.apxTotalSupply ?? 70_000_000, apyTotalAssetsInApx: 58_800_000,
      apyVaultRate, stakedSharePct: 84, cappedCr,
      cappedCrRoundId: o.cappedCrRoundId ?? '18446744073709552407',
      cappedCrUpdatedAt: o.cappedCrUpdatedAt ?? at - 120_000,
      strcOracleUsd: 96, strcOracleUpdatedAt: at - 120_000, strcRefUsd: 96, strcRefAt: at - 120_000,
      estimatedLiveCr,
      ...(o.apyVaultRatePeak !== undefined ? { apyVaultRatePeak: o.apyVaultRatePeak } : {}),
      ...(o.apyVaultRateDrawdownBps !== undefined ? { apyVaultRateDrawdownBps: o.apyVaultRateDrawdownBps } : {}),
      ...(o.apxSupplyBaseline !== undefined ? { apxSupplyBaseline: o.apxSupplyBaseline } : {}),
      ...(o.apxSupplyBaselineAt !== undefined ? { apxSupplyBaselineAt: o.apxSupplyBaselineAt } : {}),
      ...(o.apxSupplyChangePct !== undefined ? { apxSupplyChangePct: o.apxSupplyChangePct } : {}),
    },
    ratios: computeApyxRatios({ apxSpotMid: apxMid, apyInApxMid: apyInApx, cappedCr, estimatedLiveCr, apyVaultRate, strcPerpUsd: strcMark }),
    apxUsdc: {
      coinsVerified: o.coinsVerified ?? true, baseBalance: 2_500_000, quoteBalance: o.curveUsdcBalance ?? 1_000_000,
      quoteSharePct: o.curveUsdcSharePct ?? 30, tvlUsd: 3_350_000,
      spotBuyPrice: apxMid + 0.001, spotSellPrice: apxMid - 0.001, spotMidPrice: apxMid,
    },
    apyApx: {
      coinsVerified: o.apyCoinsVerified ?? true, baseBalance: 1_100_000, quoteBalance: 1_400_000,
      quoteSharePct: 45, tvlUsd: 2_800_000,
      spotBuyPrice: apyInApx + 0.001, spotSellPrice: apyInApx - 0.001, spotMidPrice: apyInApx,
    },
    flashLoanCaps: { apyUsd: 27_000_000, apxUsd: 1_800_000, usdc: 150_000_000, apyUsdValueUsd: 37_000_000 },
    markets: o.morphoMarketsEmpty ? [] : [
      makeMorphoMarket({
        marketId: MORPHO_CORE_MARKETS[0].marketId.toLowerCase(), label: MORPHO_CORE_MARKETS[0].label,
        source: 'onchain_irm', oraclePrice: 1.4, oracleVsSpotPct: o.morphoUsdcOracleDevPct ?? 1,
        supplyAssets: 25_000_000, borrowAssets: 22_000_000, liquidityAssets: 3_000_000,
        utilization: o.morphoUsdcUtil ?? 0.88, borrowApy: o.morphoUsdcBorrowApy ?? 0.15, borrowApySource: 'onchain_irm', supplyApy: 0.13,
      }),
      makeMorphoMarket({
        marketId: MORPHO_CORE_MARKETS[1].marketId.toLowerCase(), label: MORPHO_CORE_MARKETS[1].label,
        source: 'onchain_irm', loanSymbol: 'apxUSD', loanAddress: APYX_CONTRACTS.apxUsd,
        oraclePrice: 1.47, oracleVsSpotPct: 0.5,
        supplyAssets: 3_000_000, borrowAssets: 2_400_000, liquidityAssets: 600_000,
        supplyUsd: 2_800_000, borrowUsd: 2_250_000, liquidityUsd: 550_000,
        utilization: o.morphoApxUtil ?? 0.80, borrowApy: 0.11, borrowApySource: 'onchain_irm', supplyApy: 0.09,
      }),
      ...(extra ? [makeMorphoMarket({
        marketId: extra.marketId, label: extra.label, source: 'graphql',
        collateralSymbol: 'apxUSD', collateralAddress: APYX_CONTRACTS.apxUsd,
        oraclePrice: 0.99, oracleVsSpotPct: extra.oracleVsSpotPct ?? 0.5,
        supplyAssets: extra.supplyUsd, borrowAssets: extra.supplyUsd * extra.utilization,
        liquidityAssets: extra.supplyUsd * (1 - extra.utilization),
        utilization: extra.utilization, borrowApy: extra.borrowApy, borrowApySource: 'graphql',
        supplyApy: extra.borrowApy * extra.utilization,
      })] : []),
    ],
    strc: {
      source: o.strcOk === false ? 'none' : 'monitor', primaryVenue: o.strcOk === false ? null : 'binance',
      markPrice: strcMark, fundingAnnualized: o.strcFundingAnnualized === undefined ? -0.2 : o.strcFundingAnnualized,
      oraclePrice: 96, perpVsOraclePct: strcMark !== null ? Math.round(((strcMark - 96) / 96) * 10_000) / 100 : null,
    },
  });
}

export interface ExecSnapshotOverrides {
  now?: number; cappedCr?: number; cappedCrRoundId?: string; cappedCrOffHours?: boolean;
  strcOracleUsd?: number; strcMark?: number | null; curveSell?: number; curveBuy?: number;
  rpcOk?: boolean; rpcAt?: number;
}

export function makeExecSnapshot(o: ExecSnapshotOverrides = {}): ApyxSnapshotView {
  const t = o.now ?? 1_800_000_000_000;
  const cappedCr = o.cappedCr ?? 0.99;
  const curveSell = o.curveSell ?? 0.96;
  const curveBuy = o.curveBuy ?? 0.962;
  const curveMid = (curveSell + curveBuy) / 2;
  const strcOracleUsd = o.strcOracleUsd ?? 100;
  const strcMark = o.strcMark === undefined ? 100 : o.strcMark;
  const oracleTs = o.cappedCrOffHours ? t - 3 * 3_600_000 : t - 60_000;
  return buildSnapshotBase({
    at: t,
    sources: {
      rpc: { ok: o.rpcOk ?? true, at: o.rpcAt ?? t, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at: t, error: null, detail: 'mock' },
      strc: { ok: strcMark !== null, at: strcMark !== null ? t : null, error: null, detail: 'mock' },
    },
    protocol: {
      cappedCr, cappedCrRoundId: o.cappedCrRoundId ?? '100', cappedCrUpdatedAt: oracleTs,
      cappedCrOffHours: o.cappedCrOffHours ?? false, strcOracleUsd, strcOracleUpdatedAt: oracleTs, strcRefAt: oracleTs,
    },
    ratios: {
      apxToCr: curveMid / cappedCr, apxToCrDiscountPct: ((curveMid / cappedCr) - 1) * 100, zone: 'normal',
      apxToEstimatedCr: curveMid / cappedCr, apxToEstimatedCrDiscountPct: ((curveMid / cappedCr) - 1) * 100,
      apyToVault: 0.99, apyToVaultDiscountPct: -1, apyImpliedUsd: curveMid * 1.44,
      apyToOfficialNav: 0.96, apyToOfficialNavDiscountPct: -4, apxToStrc100: curveMid, apxToStrc100DiscountPct: -4,
      reversionToMedianPct: 2,
    },
    apxUsdc: { spotBuyPrice: curveBuy, spotSellPrice: curveSell, spotMidPrice: curveMid },
    apyApx: { spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449 },
    strc: { markPrice: strcMark, oraclePrice: strcOracleUsd },
  });
}

export function makeAutoResumeSnapshot(
  now: number,
  o: { morphoBorrowApy?: number; rpcOk?: boolean } = {},
): ApyxSnapshotView {
  return buildSnapshotBase({
    at: now,
    sources: {
      rpc: { ok: o.rpcOk ?? true, at: now, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at: now, error: null, detail: 'mock' },
      strc: { ok: true, at: now, error: null, detail: 'mock' },
    },
    protocol: { cappedCrAtCap: false, estimatedLiveCr: 0.99 },
    ratios: {
      apxToCr: 0.97, apxToCrDiscountPct: -3, zone: 'normal',
      apxToEstimatedCr: 0.97, apxToEstimatedCrDiscountPct: -3,
      apyToVault: 0.99, apyToVaultDiscountPct: -1, apyImpliedUsd: 1.40,
      apyToOfficialNav: 0.97, apyToOfficialNavDiscountPct: -3, apxToStrc100: 0.96, apxToStrc100DiscountPct: -4,
      reversionToMedianPct: 2,
    },
    apxUsdc: { spotBuyPrice: 0.962, spotSellPrice: 0.96, spotMidPrice: 0.961 },
    apyApx: { spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449 },
    markets: [makeMorphoMarket({
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId, label: 'apyUSD / USDC',
      oraclePrice: 1.43, borrowApy: o.morphoBorrowApy ?? 0.08, supplyApy: 0.03,
    })],
  });
}

export interface FlashLoopSnapshotOverrides {
  now?: number; blockNumber?: number; cappedCr?: number; cappedCrOffHours?: boolean;
  cappedCrUpdatedAt?: number; strcOracleUsd?: number; strcOracleUpdatedAt?: number;
  strcMark?: number | null; fundingAnnualized?: number | null; apxTotalSupply?: number;
  apxBuy?: number; apxSell?: number; apyInApx?: number; vaultRate?: number;
  apyVaultRatePeak?: number | null; apyVaultRateDrawdownBps?: number | null;
  morphoLiquidityUsdc?: number; morphoUtilization?: number; morphoBorrowApy?: number | null;
  morphoOraclePrice?: number; includeApyApxMarket?: boolean; rpcOk?: boolean; rpcAt?: number;
  stale?: boolean; cappedCrSampleFresh?: boolean; cappedCrState?: 'active' | 'off_hours' | 'stale_feed' | 'unknown';
}

export function makeFlashLoopSnapshot(o: FlashLoopSnapshotOverrides = {}): ApyxSnapshotView {
  const t = o.now ?? 1_800_000_000_000;
  const cappedCr = o.cappedCr ?? 0.99;
  const apxBuy = o.apxBuy ?? 0.88;
  const apxSell = o.apxSell ?? 0.875;
  const apxMid = (apxBuy + apxSell) / 2;
  const vaultRate = o.vaultRate ?? 1.45;
  const apyInApx = o.apyInApx ?? 1.43;
  const strcOracleUsd = o.strcOracleUsd ?? 100;
  const strcMark = o.strcMark === undefined ? 100 : o.strcMark;
  const cappedCrUpdatedAt = o.cappedCrUpdatedAt ?? (o.cappedCrOffHours ? t - 3 * 3_600_000 : t - 100_000);
  const morphoLiquidityUsdc = o.morphoLiquidityUsdc ?? 500_000;
  const morphoUtilization = o.morphoUtilization ?? 0.85;
  const morphoSupplyAssets = Math.round(morphoLiquidityUsdc / Math.max(0.01, 1 - morphoUtilization));
  const morphoBorrowAssets = Math.max(0, morphoSupplyAssets - morphoLiquidityUsdc);
  const morphoBorrowApy = o.morphoBorrowApy === undefined ? 0.14 : o.morphoBorrowApy;
  const sharedMarketStats = {
    supplyAssets: morphoSupplyAssets, borrowAssets: morphoBorrowAssets, liquidityAssets: morphoLiquidityUsdc,
    utilization: morphoUtilization, borrowApy: morphoBorrowApy,
  };
  return buildSnapshotBase({
    at: t,
    blockNumber: o.blockNumber ?? 26_572_500,
    stale: o.stale,
    sources: {
      rpc: { ok: o.rpcOk ?? true, at: o.rpcAt ?? t, error: null, detail: 'mock-rpc' },
      morpho: { ok: true, at: t, error: null, detail: 'mock' },
      strc: { ok: strcMark !== null, at: strcMark !== null ? t : null, error: null, detail: 'mock' },
    },
    protocol: {
      apxTotalSupply: o.apxTotalSupply ?? 70_000_000, apyVaultRate: vaultRate, cappedCr,
      apyVaultRatePeak: o.apyVaultRatePeak !== undefined
        ? o.apyVaultRatePeak
        : (Number.isFinite(vaultRate) && vaultRate > 0 && vaultRate <= 100 ? vaultRate : null),
      ...(o.apyVaultRateDrawdownBps !== undefined ? { apyVaultRateDrawdownBps: o.apyVaultRateDrawdownBps } : {}),
      cappedCrUpdatedAt, cappedCrOffHours: o.cappedCrOffHours ?? false,
      ...(o.cappedCrSampleFresh !== undefined ? { cappedCrSampleFresh: o.cappedCrSampleFresh } : {}),
      ...(o.cappedCrState !== undefined ? { cappedCrState: o.cappedCrState } : {}),
      strcOracleUsd, strcOracleUpdatedAt: o.strcOracleUpdatedAt ?? cappedCrUpdatedAt, strcRefAt: cappedCrUpdatedAt,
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
    apxUsdc: { spotBuyPrice: apxBuy, spotSellPrice: apxSell, spotMidPrice: apxMid },
    apyApx: {
      baseBalance: 5_000_000, quoteBalance: 7_000_000, tvlUsd: 12_000_000,
      spotBuyPrice: apyInApx, spotSellPrice: apyInApx - 0.004, spotMidPrice: apyInApx - 0.002,
    },
    flashLoanCaps: { apyUsd: 28_000_000, apxUsd: 1_700_000, usdc: 180_000_000, apyUsdValueUsd: 35_000_000 },
    markets: [
      makeMorphoMarket({
        marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId, label: 'apyUSD / USDC',
        oraclePrice: o.morphoOraclePrice ?? cappedCr * vaultRate, oracleVsSpotPct: 8, ...sharedMarketStats,
      }),
      ...(o.includeApyApxMarket ? [makeMorphoMarket({
        marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId, label: 'apyUSD / apxUSD',
        source: 'onchain_irm', loanSymbol: 'apxUSD', loanAddress: APYX_CONTRACTS.apxUsd,
        lltv: 0.915, oraclePrice: vaultRate, oracleVsSpotPct: 0, ...sharedMarketStats,
      })] : []),
    ],
    strc: {
      markPrice: strcMark, oraclePrice: strcOracleUsd,
      fundingAnnualized: o.fundingAnnualized === undefined ? 0.05 : o.fundingAnnualized,
    },
  });
}

// ============================================================================
// CoW mock client
// ============================================================================

export type SyntheticCowOrder = CowRemoteOrder & { signature: string };

export const cowReport = (payload: CowOrderCreationPayload, uid: string): SyntheticCowOrder => ({
  ...payload, uid, owner: payload.from.toLowerCase(), settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
  executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0', executedFeeAmount: '0',
  status: 'open' as const, creationDate: new Date().toISOString(),
});

export function makeFakeCow(opts: { failList?: () => boolean } = {}): {
  client: CowClient; orders: Map<string, SyntheticCowOrder>; canceledBatches: string[][];
  postCalls: number; forceFailCount: number;
} {
  const orders = new Map<string, SyntheticCowOrder>();
  const canceledBatches: string[][] = [];
  const bag = {
    orders, canceledBatches, postCalls: 0, forceFailCount: 0,
    client: {
      async postOrder(payload, expectedUid) {
        bag.postCalls++;
        if (bag.forceFailCount > 0) { bag.forceFailCount--; throw new Error('cow 503'); }
        orders.set(expectedUid, cowReport(payload, expectedUid));
        return expectedUid;
      },
      async getOrder(uid) {
        if (bag.forceFailCount > 0) { bag.forceFailCount--; throw new Error('cow timeout'); }
        return orders.get(uid) ?? null;
      },
      async listAccountOrders(owner, listOpts) {
        if (opts.failList?.()) throw new Error('cow api down');
        const all = [...orders.values()].filter(o => o.owner.toLowerCase() === owner.toLowerCase());
        if (listOpts?.offset === undefined && listOpts?.limit === undefined) return all;
        const offset = Math.max(0, listOpts?.offset ?? 0);
        return all.slice(offset, offset + Math.max(1, listOpts?.limit ?? 50));
      },
      async cancelOrders(payload: CowCancellationsPayload) {
        const uids = [...payload.orderUids];
        canceledBatches.push(uids);
        for (const uid of uids) { const rec = orders.get(uid); if (rec?.status === 'open') rec.status = 'cancelled'; }
      },
    } satisfies CowClient,
  };
  return bag;
}

// ============================================================================
// Binance mock VenueConnector
// ============================================================================

export interface FakeBinanceConnectorState {
  now: () => number; accountId?: string; bid?: string; ask?: string; shortQty?: string; longQty?: string;
  openOrders?: Array<string | { symbol: string } | OpenOrder>; placed?: OrderRequest[]; canceled?: OrderRequest[];
  failBook?: boolean; failNative?: boolean; unknownNext?: boolean; gtxOpenThenFill?: boolean;
  postOnly?: boolean; rejectLimitOrders?: boolean;
  placeHook?: (order: OrderRequest, attemptNum: number) => OrderReport | 'uncertain' | 'rejected';
  queryHook?: (order: OrderRequest) => OrderReport | null | 'read-failed';
  queryResponses?: Array<OrderReport | null>;
  accountError?: () => Error | null;
  accountBalance?: { equity?: string; available?: string | null; maintMargin?: string | null };
  shortLiquidationPrice?: string | null; shortMarkPrice?: string | null;
  onBeforePlace?: (req: OrderRequest) => void;
  onAfterPlace?: (req: OrderRequest, rep: OrderReport) => void;
  onAfterCancel?: (req: OrderRequest) => void;
}

export interface FakeBinanceConnectorOptions {
  defaultAccountId?: string; useBindingAccountId?: boolean; defaultBid?: string; defaultAsk?: string;
  positionMode?: 'one-way' | 'hedge'; iterateAccountSymbols?: boolean; instrument?: Partial<Instrument>;
  capabilities?: Record<string, unknown>; rejectLimitStatus?: 'canceled' | 'expired';
  shortQtyUpdateMode?: 'none' | 'fixed1' | 'fixed2' | 'decimal';
  remoteIdStyle?: 'bn-seq' | 'rm-seq' | 'rm-coid'; cancelRemoteId?: 'bn-c' | 'bn-c-seq' | 'rm-cancel';
  nativePositionShape?: 'minimal' | 'full' | 'flash-loop'; fixedFillPrice?: string;
  includeAccountBalance?: boolean; openOrderMode?: 'raw' | 'simple' | 'detailed';
}

export function createFakeBinanceConnector(
  state: FakeBinanceConnectorState,
  opts: FakeBinanceConnectorOptions = {},
): { connector: VenueConnector; placed: OrderRequest[] } {
  const placed = state.placed ?? [];
  let seq = 0;
  const defaultBid = opts.defaultBid ?? '99.90';
  const defaultAsk = opts.defaultAsk ?? '100.10';
  const posMode = opts.positionMode ?? 'one-way';
  const updateMode = opts.shortQtyUpdateMode ?? 'fixed1';
  const remoteIdStyle = opts.remoteIdStyle ?? 'bn-seq';
  const cancelRemoteId = opts.cancelRemoteId ?? 'bn-c';
  const nativeShape = opts.nativePositionShape ?? 'minimal';
  const openOrderMode = opts.openOrderMode ?? 'simple';

  const accountIdOf = (b?: AccountBinding): string =>
    state.accountId ?? (opts.useBindingAccountId && b ? b.accountId : (opts.defaultAccountId ?? b?.accountId ?? 'test-acc'));
  const nextRid = (coid: string): string =>
    remoteIdStyle === 'rm-coid' ? `rm-${coid}` : `${remoteIdStyle === 'rm-seq' ? 'rm' : 'bn'}-${++seq}`;
  const makeReport = (req: OrderRequest, remoteId: string, status: OrderReport['status'], terminal: boolean, filledQuantity: string, averagePrice: string | null): OrderReport => ({
    clientOrderId: req.clientOrderId, remoteId, symbol: req.symbol, side: req.side, quantity: req.quantity,
    status, terminal, filledQuantity, averagePrice, updatedAt: state.now(),
  });
  const hasQty = (q: string | undefined): q is string =>
    q !== undefined && q !== '' && (updateMode === 'decimal' ? !isZero(q) : q !== '0' && Number(q) > 0);

  const connector = {
    venue: 'binance' as const,
    capabilities: opts.capabilities ?? {
      transport: 'live' as const, clientOrderId: true, queryByClientOrderId: true,
      cancelByClientOrderId: true, maxClientOrderIdLength: 36, requestValidityMs: 10_000,
      ...(state.postOnly ? { postOnly: true } : {}),
    },
    async instrument(symbol: string): Promise<Instrument> {
      return {
        venue: 'binance', symbol, kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1',
        tickSize: '0.01', quantityStep: '0.01', minQuantity: '0.1', maxQuantity: '100000',
        maxMarketQuantity: '50000', minNotional: '5', catalogVersion: 'test-1', assetClass: 'equity',
        ...opts.instrument,
      };
    },
    async quote(symbol: string): Promise<Quote> {
      if (state.failBook) throw new Error('binance book unavailable');
      const t = state.now();
      return {
        venue: 'binance', symbol, bid: state.bid ?? defaultBid, ask: state.ask ?? defaultAsk,
        sourceTime: t, receivedAt: t, connectionGeneration: 1, sequence: 1, complete: true,
      };
    },
    async account(binding: AccountBinding, symbols?: readonly string[]): Promise<AccountSnapshot> {
      const err = state.accountError?.();
      if (err) throw err;
      const positions: AccountSnapshot['positions'] = [];
      const positionModes: AccountSnapshot['positionModes'] = {};
      if (opts.iterateAccountSymbols && symbols) {
        for (const sym of symbols) {
          positionModes[sym] = posMode;
          if (state.shortQty && state.shortQty !== '0') positions.push({ symbol: sym, side: 'short', quantity: state.shortQty });
          if (state.longQty && state.longQty !== '0') positions.push({ symbol: sym, side: 'long', quantity: state.longQty });
        }
      } else {
        positionModes[APYX_HEDGE_SYMBOL] = posMode;
        if (hasQty(state.shortQty)) positions.push({ symbol: APYX_HEDGE_SYMBOL, side: 'short', quantity: state.shortQty });
        if (hasQty(state.longQty)) positions.push({ symbol: APYX_HEDGE_SYMBOL, side: 'long', quantity: state.longQty });
      }
      const rawOpen = state.openOrders ?? [];
      const openOrders = openOrderMode === 'raw' ? (rawOpen as OpenOrder[]) : rawOpen.map((item, i) => {
        const symbol = typeof item === 'string' ? item : item.symbol;
        return openOrderMode === 'detailed'
          ? ({ symbol, clientOrderId: `ext-${i}`, remoteId: `ext-r-${i}`, side: 'sell', quantity: '1', filledQuantity: '0', price: state.bid ?? defaultBid, status: 'open' } as unknown as OpenOrder)
          : ({ symbol, clientOrderId: null, remoteId: 'bn-open' } as OpenOrder);
      });
      return { venue: 'binance', accountId: accountIdOf(binding), positionModes, positions, openOrders, receivedAt: state.now() };
    },
    ...(opts.includeAccountBalance ? {
      async accountBalance(binding?: AccountBinding) {
        const b = state.accountBalance;
        return {
          venue: 'binance' as const, accountId: accountIdOf(binding), currency: 'USDT' as const, receivedAt: state.now(),
          equity: b?.equity ?? '100000', available: b?.available === undefined ? '80000' : b.available,
          walletBalance: b?.equity ?? '100000', unrealizedPnl: '0', initialMargin: '1000',
          maintMargin: b?.maintMargin === undefined ? '1000' : b.maintMargin, usdt: null,
        };
      },
    } : {}),
    async nativePositions(binding: AccountBinding) {
      const err = state.accountError?.();
      if (err) throw err;
      if (state.failNative) throw new Error('binance positions unavailable');
      const rows: Record<string, unknown>[] = [];
      for (const [side, qty] of [['short', state.shortQty], ['long', state.longQty]] as const) {
        if (!qty || qty === '0' || (nativeShape !== 'full' && Number(qty) <= 0)) continue;
        if (nativeShape === 'full') {
          rows.push({
            symbol: APYX_HEDGE_SYMBOL, venueSymbol: APYX_HEDGE_SYMBOL, canonicalBase: 'STRC', side, quantity: qty,
            contracts: qty, contractSize: '1', entryPrice: '99.90', markPrice: '100.00', notional: String(Number(qty) * 100),
            unrealizedPnl: '0', quoteCurrency: 'USDT' as const, marginMode: 'cross' as const, assetClass: 'equity' as const, tradableNative: true,
          });
        } else if (nativeShape === 'flash-loop' && side === 'short') {
          rows.push({
            symbol: APYX_HEDGE_SYMBOL, side, quantity: qty,
            markPrice: state.shortMarkPrice ?? (state.ask ?? defaultAsk),
            liquidationPrice: state.shortLiquidationPrice === undefined ? '200' : state.shortLiquidationPrice,
          });
        } else {
          rows.push({ symbol: APYX_HEDGE_SYMBOL, side, quantity: qty });
        }
      }
      return { venue: 'binance' as const, accountId: accountIdOf(binding), positions: rows, receivedAt: state.now() };
    },
    async allOpenOrderSymbols(): Promise<string[]> {
      return (state.openOrders ?? []).map(o => (typeof o === 'string' ? o : o.symbol));
    },
    async place(_binding: AccountBinding, req: OrderRequest, placeOpts?: { beforeSend?: () => void }): Promise<OrderReport> {
      placeOpts?.beforeSend?.();
      state.onBeforePlace?.(req);
      placed.push(req);
      if (state.placeHook) {
        const res = state.placeHook(req, placed.length);
        if (res === 'uncertain') throw new VenueError('uncertain', 'network timeout');
        if (res === 'rejected') throw new VenueError('rejected', 'insufficient margin');
        return res;
      }
      if (state.unknownNext) { state.unknownNext = false; throw new Error('socket hang up'); }
      if (req.timeInForce === 'gtx' && state.gtxOpenThenFill) {
        const rep = makeReport(req, nextRid(req.clientOrderId), 'new', false, '0', null);
        state.onAfterPlace?.(req, rep);
        return rep;
      }
      if (state.rejectLimitOrders && req.type === 'limit') {
        const rep = makeReport(req, nextRid(req.clientOrderId), opts.rejectLimitStatus ?? 'canceled', true, '0', null);
        state.onAfterPlace?.(req, rep);
        return rep;
      }
      const fillPrice = opts.fixedFillPrice ?? (req.side === 'sell' ? (state.bid ?? defaultBid) : (state.ask ?? defaultAsk));
      if (updateMode === 'decimal') {
        const cur = state.shortQty ?? '0';
        state.shortQty = req.side === 'sell' ? add(cur, req.quantity) : (cmp(sub(cur, req.quantity), '0') > 0 ? sub(cur, req.quantity) : '0');
      } else if (updateMode === 'fixed1' || updateMode === 'fixed2') {
        const cur = Number(state.shortQty ?? '0');
        const next = req.side === 'sell' ? cur + Number(req.quantity) : Math.max(0, cur - Number(req.quantity));
        state.shortQty = next.toFixed(updateMode === 'fixed1' ? 1 : 2);
      }
      const rep = makeReport(req, nextRid(req.clientOrderId), 'filled', true, req.quantity, fillPrice);
      state.onAfterPlace?.(req, rep);
      return rep;
    },
    async query(_binding: AccountBinding, order: OrderRequest): Promise<OrderReport | null> {
      if (state.queryHook) {
        const r = state.queryHook(order);
        if (r === 'read-failed') throw new VenueError('read-failed', 'temporary 502');
        return r;
      }
      return state.queryResponses?.length ? (state.queryResponses.shift() ?? null) : null;
    },
    async cancel(_binding: AccountBinding, req: OrderRequest): Promise<OrderReport> {
      state.canceled?.push(req);
      state.onAfterCancel?.(req);
      return makeReport(req, cancelRemoteId === 'bn-c-seq' ? `bn-c-${++seq}` : cancelRemoteId, 'canceled', true, '0', null);
    },
  } as unknown as VenueConnector;

  return { connector, placed };
}

export const makeExecFakeBinance = (
  state: Pick<FakeBinanceConnectorState, 'now' | 'bid' | 'ask' | 'shortQty' | 'longQty' | 'placeHook' | 'queryHook'> & { openOrders?: string[] },
  defaultAccountId = '99887766',
): { connector: VenueConnector; placed: OrderRequest[] } => createFakeBinanceConnector(state, {
  defaultAccountId, defaultBid: '99.90', defaultAsk: '100.10', iterateAccountSymbols: true,
  instrument: { quantityStep: '0.1', maxQuantity: '10000', maxMarketQuantity: '5000' },
  shortQtyUpdateMode: 'fixed1', remoteIdStyle: 'bn-seq', cancelRemoteId: 'bn-c', nativePositionShape: 'full', openOrderMode: 'simple',
});

export const makeAutoResumeFakeBinance = (
  state: Pick<FakeBinanceConnectorState, 'now' | 'shortQty' | 'failBook' | 'failNative'>,
): { connector: VenueConnector } => ({
  connector: createFakeBinanceConnector(state, {
    useBindingAccountId: true, defaultBid: '100.00', defaultAsk: '100.10',
    shortQtyUpdateMode: 'none', remoteIdStyle: 'rm-coid', fixedFillPrice: '100.00', nativePositionShape: 'minimal',
  }).connector,
});

export type FakeFlashLoopBinanceState = Omit<FakeBinanceConnectorState, 'bid' | 'ask' | 'shortQty' | 'longQty' | 'openOrders' | 'placed'> & {
  bid: string; ask: string; shortQty: string; longQty: string;
  openOrders: Array<{ symbol: string }>; placed: OrderRequest[];
};

export const makeFlashLoopFakeBinance = (st: FakeFlashLoopBinanceState, defaultAccountId = 'fl-test-acc-1'): VenueConnector =>
  createFakeBinanceConnector(st, {
    defaultAccountId, shortQtyUpdateMode: 'fixed2', remoteIdStyle: 'bn-seq', cancelRemoteId: 'bn-c-seq',
    nativePositionShape: 'flash-loop', includeAccountBalance: true, openOrderMode: 'detailed', rejectLimitStatus: 'canceled',
  }).connector;

export interface FakeL205BinanceState {
  now: () => number; bid: string; ask: string; shortQty: string; longQty?: string;
  openOrders?: OpenOrder[]; rejectLimitOrders?: boolean;
}

export const makeL205FakeBinance = (state: FakeL205BinanceState): { connector: VenueConnector; placed: OrderRequest[] } =>
  createFakeBinanceConnector(state, {
    useBindingAccountId: true, positionMode: 'hedge',
    capabilities: { supportsMarket: true, supportsLimitIoc: true, postOnly: true, requestValidityMs: 10_000 },
    instrument: { quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '10000', maxMarketQuantity: '10000', catalogVersion: '1' },
    rejectLimitStatus: 'expired', shortQtyUpdateMode: 'decimal', remoteIdStyle: 'rm-seq', cancelRemoteId: 'rm-cancel', openOrderMode: 'raw',
  });

// ============================================================================
// Exec & Auto-Resume Mock RPC
// ============================================================================

export function tradeLog(order: CowRemoteOrder, height: string, hash: string) {
  return {
    address: COW_CONTRACTS.settlement.toLowerCase(), removed: false, blockNumber: height, blockHash: hash,
    topics: [id('Trade(address,address,address,uint256,uint256,uint256,bytes)'), coder.encode(['address'], [order.owner])],
    data: coder.encode(['address', 'address', 'uint256', 'uint256', 'uint256', 'bytes'],
      [order.sellToken, order.buyToken, order.executedSellAmount, order.executedBuyAmount, 0, order.uid]),
  };
}

export const logsForBlock = (logs: ReturnType<typeof tradeLog>[], filter: { fromBlock?: string; toBlock?: string; blockHash?: string }) =>
  logs.filter(log => filter.blockHash
    ? log.blockHash === filter.blockHash
    : Number(log.blockNumber) >= Number(filter.fromBlock) && Number(log.blockNumber) <= Number(filter.toBlock));

export interface ExecMockRpcState {
  chainId?: bigint; now?: () => number; blockTime?: () => number; finalizedTime?: () => number | null;
  ethWei?: bigint; nonce?: number; usdcBal?: bigint; usdcRaw?: bigint; apxBal?: bigint;
  usdcAllow?: bigint; usdcAllowRaw?: bigint; apxAllow?: bigint; receiptStatus?: 'pending' | '0x1' | '0x0';
  txInMempool?: boolean; filledAmounts?: Map<string, bigint>; latestAmounts?: Map<string, bigint>;
  trades?: ReturnType<typeof tradeLog>[]; historySupported?: boolean; broadcastReject?: string | null;
  failRpc?: boolean; failGetCode?: boolean;
  vault?: { address: string; owner: string; operator: string; paused: boolean; domainName?: string; domainVersion?: string; runtimeCode?: string };
}

export interface ExecMockRpcOptions {
  mode?: 'exec' | 'auto-resume'; receiptFrom?: string;
  defaultCowVaultCode?: string; defaultCowDomainName?: string; defaultCowDomainVersion?: string;
}

export function createExecMockRpc(state: ExecMockRpcState, opts: ExecMockRpcOptions = {}): RpcClient {
  const isAuto = opts.mode === 'auto-resume';
  const blockNum = 25_000_000;
  const hashOf = (n: number): string => (!isAuto && n === blockNum ? '0x' + 'aa'.repeat(32) : numericBlockHash(Math.max(0, n)));
  const usdcLower = APYX_CONTRACTS.usdc.toLowerCase();
  const apxLower = APYX_CONTRACTS.apxUsd.toLowerCase();
  const mcLower = APYX_CONTRACTS.multicall3.toLowerCase();
  const defEth = isAuto ? 200_000_000_000_000_000n : 100_000_000_000_000_000n;
  const defUsdc = isAuto ? 50_000n * 10n ** 6n : 10_000_000_000n;
  const defApxAllow = isAuto ? 50_000n * 10n ** 18n : 10_000n * 10n ** 18n;
  const blockSecOf = (): number => state.blockTime ? state.blockTime() : (state.now ? Math.floor(state.now() / 1000) : 1_800_000_000);

  const callSub = (target: string, data: string, blockParam: unknown, fromAddr?: string): { ok: boolean; result: string } => {
    const sel = data.slice(0, 10);
    if (target === EIP2935_HISTORY_ADDR) return { ok: true, result: state.historySupported === false ? '0x' : hashOf(Number(BigInt(data))) };
    if (target === '0x0000000000000000000000000000000000000001') {
      const [digest, v, r, s] = coder.decode(['bytes32', 'uint256', 'bytes32', 'bytes32'], data);
      return { ok: true, result: coder.encode(['address'], [recoverAddress(digest, { r, s, v: Number(v) })]) };
    }
    if (target === usdcLower) {
      if (sel === ABI_SELECTORS.balanceOf) return { ok: true, result: coder.encode(['uint256'], [state.usdcBal ?? state.usdcRaw ?? defUsdc]) };
      if (sel === ABI_SELECTORS.allowance) return { ok: true, result: coder.encode(['uint256'], [state.usdcAllow ?? state.usdcAllowRaw ?? defUsdc]) };
    }
    if (target === apxLower) {
      if (sel === ABI_SELECTORS.balanceOf) return { ok: true, result: coder.encode(['uint256'], [state.apxBal ?? 0n]) };
      if (sel === ABI_SELECTORS.allowance) return { ok: true, result: coder.encode(['uint256'], [state.apxAllow ?? defApxAllow]) };
    }
    if (target === APYX_CONTRACTS.crOracle.toLowerCase()) {
      return { ok: true, result: encodeRoundData(99_000_000n, BigInt(blockSecOf() - 30)) };
    }
    if (state.vault && target === state.vault.address.toLowerCase() && sel === COW_GET_STATE_SEL) {
      const caller = (fromAddr ?? '').toLowerCase();
      if (caller !== state.vault.owner.toLowerCase() && caller !== state.vault.operator.toLowerCase()) {
        throw new RpcError(3, 'execution reverted: NotAuthorized()', '0xea8e4eb5');
      }
      const g = DEFAULT_VAULT_GUARD_CONFIG;
      const domainSep = hexOf(computeVaultDomainSeparator(
        state.vault.address, state.vault.domainName ?? opts.defaultCowDomainName ?? 'VaultCore', state.vault.domainVersion ?? opts.defaultCowDomainVersion ?? '1',
      ));
      return {
        ok: true,
        result: coder.encode(
          ['address', 'address', 'address', 'bool', 'uint64', 'address', 'address', 'address', 'address', 'uint8', 'uint8',
            'uint256', 'uint256', 'uint32', 'bool', 'bytes32', 'bytes32'],
          [state.vault.owner, ZERO_ETH_ADDRESS, state.vault.operator, state.vault.paused, 1n,
            COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
            g.maxBuyPrice, g.minSellPrice, g.maxOrderDuration, g.allowSellOrders, domainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX],
        ),
      };
    }
    if (target === COW_CONTRACTS.settlement.toLowerCase()) {
      const amounts = blockParam === 'latest' ? state.latestAmounts ?? state.filledAmounts : state.filledAmounts;
      for (const [uid, amt] of amounts ?? []) {
        if (data.includes(uid.slice(2).toLowerCase())) return { ok: true, result: coder.encode(['uint256'], [amt]) };
      }
      return { ok: true, result: coder.encode(['uint256'], [0n]) };
    }
    if (isAuto) return { ok: true, result: coder.encode(['uint256'], [0n]) };
    throw new Error('unexpected rpc eth_call');
  };

  const handle = (method: string, params: readonly unknown[] = []): unknown => {
    if (state.failRpc) throw new Error('rpc timeout');
    const blockSec = blockSecOf();
    if (method === 'eth_chainId') return `0x${(state.chainId ?? 1n).toString(16)}`;
    if (method === 'eth_blockNumber') return `0x${blockNum.toString(16)}`;
    if (method === 'eth_getBalance') return `0x${(state.ethWei ?? defEth).toString(16)}`;
    if (method === 'eth_getTransactionCount') return `0x${(state.nonce ?? (isAuto ? 5 : 3)).toString(16)}`;
    if (method === 'eth_getCode') {
      if (state.failGetCode) throw new Error('429 rate limited getCode');
      const addr = String(params[0] ?? '').toLowerCase();
      return state.vault && addr === state.vault.address.toLowerCase()
        ? (state.vault.runtimeCode ?? opts.defaultCowVaultCode ?? ('0x6080604052' + 'ab'.repeat(64)))
        : '0x';
    }
    if (method === 'eth_getBlockByNumber') {
      if (isAuto) {
        const tag = String(params[0] ?? 'latest');
        const n = tag === 'finalized' || tag === 'safe' || tag === 'latest' ? blockNum : Number(tag);
        return makeBlockHeader(n, hashOf(n), hashOf(n - 1), blockSec, '0x3b9aca00', []);
      }
      const finalTime = state.finalizedTime ? state.finalizedTime() : blockSec;
      if (params[0] === 'finalized' && finalTime === null) throw new Error('finalized unavailable');
      const h = params[0] === 'latest' ? blockNum : params[0] === 'finalized'
        ? blockNum - Math.ceil((blockSec - finalTime!) / 12) : Number(params[0]);
      return makeBlockHeader(h, hashOf(h), hashOf(Math.max(0, h - 1)), blockSec - (blockNum - h) * 12, '0x3b9aca00');
    }
    if (method === 'eth_getBlockByHash') {
      const h = String(params[0] ?? '');
      const n = Number(BigInt(h));
      return makeBlockHeader(n, h, hashOf(n - 1), blockSec, '0x3b9aca00', []);
    }
    if (method === 'eth_getLogs') return logsForBlock(state.trades ?? [], (params[0] ?? {}) as Parameters<typeof logsForBlock>[1]);
    if (method === 'eth_maxPriorityFeePerGas') return isAuto ? '0x3b9aca00' : '0x59682f00';
    if (method === 'eth_estimateGas') return '0xc350';
    if (method === 'eth_sendRawTransaction') {
      if (state.broadcastReject) throw new Error(state.broadcastReject);
      return isAuto ? '0x' + 'ee'.repeat(32) : Transaction.from(String(params[0])).hash!;
    }
    if (method === 'eth_getTransactionReceipt') {
      if (!state.receiptStatus || state.receiptStatus === 'pending') return null;
      return {
        transactionHash: params[0], from: opts.receiptFrom ?? ZERO_ETH_ADDRESS, status: state.receiptStatus,
        blockNumber: '0x17d7840', blockHash: '0x' + 'aa'.repeat(32), gasUsed: '0xc350', effectiveGasPrice: '0x59682f00',
      };
    }
    if (method === 'eth_getTransactionByHash') {
      if (isAuto) return null;
      if (state.receiptStatus && state.receiptStatus !== 'pending') return { hash: params[0] };
      return state.txInMempool === false ? null : { hash: params[0] };
    }
    if (method === 'eth_call') {
      const callObj = (params[0] ?? {}) as { from?: string; to?: string; data?: string };
      const to = (callObj.to ?? '').toLowerCase();
      const data = (callObj.data ?? '').toLowerCase();
      if (to === mcLower) {
        return executeMockAggregate3(data, {
          blockNumber: BigInt(blockNum), blockTimestamp: BigInt(blockSec),
          getEthBalance: () => state.ethWei ?? defEth,
          callSub: (subTo, subData) => callSub(subTo, subData, 'latest', undefined),
        });
      }
      return callSub(to, data, params[1], callObj.from).result;
    }
    if (isAuto) throw new RpcError(-32601, `unsupported ${method}`, undefined);
    throw new Error(`unexpected rpc ${method}`);
  };

  return wrapRpcHandler(handle, { catchBatchErrors: isAuto });
}

// ============================================================================
// FlashLoop Mock Chain & RPC
// ============================================================================

export interface FlashLoopMockChainState {
  chainId: bigint; blockNumber: number; finalizedBlockNumber?: number; blockTimestampSec?: number;
  now?: () => number; failRpc?: boolean; failGetBlockByNumber?: boolean; rawParaswapReply?: string;
  overrideLoanToken?: string; overrideMarketId?: string; overrideLoanDecimals?: number; overrideLltv?: bigint;
  blockHashes: Map<number, string>; blockTxs?: Map<number, Array<{ hash: string; from: string; nonce: string }>>;
  nonceAtBlock?: (blockNumber: number) => number; txByHash?: Map<string, Record<string, unknown>>;
  baseFeePerGas: bigint; operatorEthWei: bigint; operatorNonce: number;
  vaultAddress: string; vaultDeployed: boolean; runtimeCode?: string;
  vaultOwner: string; pendingOwner: string; vaultOperator: string; vaultPaused: boolean;
  paraswapAllowed: boolean; pendleAllowed: boolean; curveNgAllowed?: boolean;
  adapterAddress?: string | null; adapterAllowed?: boolean;
  guardConfig: FlashLoopGuardConfig; remainingEquityBudget?: bigint;
  collateralApy: bigint; borrowShares: bigint; debtUsdc: bigint; oraclePrice: bigint;
  vaultRate: bigint; cr: bigint; crValid: boolean; crUpdatedAtSec?: bigint;
  ltvBps: bigint; healthFactor1e4: bigint; usdcBalance: bigint; apyBalance: bigint; apxBalance: bigint;
  morphoAvailableUsdc: bigint; morphoSingletonLoanBalance?: bigint; simulateRevertReason: string | null;
  receipts: Map<string, Record<string, unknown>>; sendRawTxCalls: number; broadcastReject: string | null;
  unlocks: Map<string, { owner: string; assets: bigint; feeInAssets: bigint; createdAt: bigint; claimableAt: bigint; previewClaim: bigint; isClaimable: boolean }>;
  unlockRpcError?: RpcError | null; stateReadError?: RpcError | null; positionStateError?: RpcError | null;
  morphoMarket?: { totalSupplyAssets: bigint; totalSupplyShares: bigint; totalBorrowAssets: bigint; totalBorrowShares: bigint; lastUpdate: bigint; fee: bigint };
  onReadState?: () => void; onEstimateGas?: (req: { to?: string; data?: string }) => void;
}

export function defaultFlashLoopMockChain(
  defaults: { vaultAddress: string; vaultOwner: string; vaultOperator: string; runtimeCode?: string },
  overrides: Partial<FlashLoopMockChainState> = {},
): FlashLoopMockChainState {
  const blockNumber = overrides.blockNumber ?? 26_572_500;
  const blockHashes = overrides.blockHashes ?? new Map<number, string>();
  if (!blockHashes.has(blockNumber)) blockHashes.set(blockNumber, '0x' + 'ab'.repeat(32));
  return {
    chainId: 1n, blockNumber, blockHashes, baseFeePerGas: 10_000_000_000n,
    operatorEthWei: 500_000_000_000_000_000n, operatorNonce: 5,
    vaultAddress: defaults.vaultAddress, vaultDeployed: true, runtimeCode: defaults.runtimeCode,
    vaultOwner: defaults.vaultOwner, pendingOwner: ZERO_ETH_ADDRESS, vaultOperator: defaults.vaultOperator, vaultPaused: false,
    paraswapAllowed: true, pendleAllowed: true, curveNgAllowed: false,
    guardConfig: { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, maxTotalDebt: 500_000n * 1_000_000n, maxDebtIncreasePerTx: 500_000n * 1_000_000n, maxEquityPerTx: 100_000n * 1_000_000n },
    remainingEquityBudget: 500_000n * 1_000_000n, collateralApy: 0n, borrowShares: 0n, debtUsdc: 0n,
    oraclePrice: 1_435_500_000_000_000_000_000_000n, vaultRate: 1_450_000_000_000_000_000n,
    cr: 99_000_000n, crValid: true, ltvBps: 0n, healthFactor1e4: (1n << 256n) - 1n,
    usdcBalance: 100_000n * 1_000_000n, apyBalance: 0n, apxBalance: 0n, morphoAvailableUsdc: 500_000n * 1_000_000n,
    simulateRevertReason: null, receipts: new Map(), sendRawTxCalls: 0, broadcastReject: null, unlocks: new Map(), unlockRpcError: null,
    morphoMarket: {
      totalSupplyAssets: 10_000_000n * 1_000_000n, totalSupplyShares: 10_000_000n * 1_000_000n * 1_000_000n,
      totalBorrowAssets: 9_000_000n * 1_000_000n, totalBorrowShares: 8_100_000n * 1_000_000n * 1_000_000n,
      lastUpdate: 1_800_000_000n, fee: 0n,
    },
    ...overrides,
  };
}

export function encodeFlashLoopVaultStateReturn(st: FlashLoopMockChainState): string {
  const g = st.guardConfig;
  const loanDec = st.overrideLoanDecimals ?? 6;
  return coder.encode(
    ['address', 'address', 'address', 'bool', 'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
      'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool'],
    [st.vaultOwner, st.pendingOwner, st.vaultOperator, st.vaultPaused,
      APYX_CONTRACTS.morphoBlue, st.overrideMarketId ?? FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      st.overrideLoanToken ?? APYX_MORPHO_MARKET_PARAMS.loanToken, APYX_MORPHO_MARKET_PARAMS.collateralToken,
      loanDec, 18, st.overrideLltv ?? APYX_MORPHO_MARKET_PARAMS.lltv,
      g.maxBuyPrice, g.minSellPrice, g.emergencyMinSellPrice, g.maxLtvBps, g.emergencyLtvBps, g.maxTotalDebt,
      g.maxDebtIncreasePerTx, g.maxEquityPerTx, g.maxEquityTopUpPerTx,
      st.remainingEquityBudget ?? (500_000n * 10n ** BigInt(loanDec)), g.maxBribeWei, g.allowOperatorDeLoop],
  );
}

export const encodeFlashLoopPositionStateReturn = (st: FlashLoopMockChainState): string => coder.encode(
  ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
  [st.collateralApy, st.borrowShares, st.debtUsdc, st.oraclePrice, st.ltvBps, st.healthFactor1e4, st.usdcBalance, st.apyBalance, st.morphoAvailableUsdc],
);

export function createFlashLoopMockRpc(
  st: FlashLoopMockChainState,
  opts: { defaultRuntimeCode?: string; unknownCallReturnZero?: boolean; strictRouterAuthOnlyKnown?: boolean } = {},
): RpcClient {
  const defaultCode = opts.defaultRuntimeCode ?? '0x600760005260206000f3';
  const hashOf = (n: number): string => st.blockHashes.get(n) ?? numericBlockHash(Math.max(0, n));
  const blockNumOfTag = (tag: string): number =>
    tag === 'latest' ? st.blockNumber : tag === 'finalized' ? (st.finalizedBlockNumber ?? st.blockNumber) : Number(BigInt(tag));
  const normReceipt = (hash: string, raw: Record<string, unknown>) => ({ transactionHash: hash, from: st.vaultOperator, ...raw });

  const handle = (method: string, params: readonly unknown[] = []): unknown => {
    if (st.failRpc) throw new Error('flash-loop rpc unavailable');
    const blockSec = st.blockTimestampSec ?? (st.now ? Math.floor(st.now() / 1000) : 1_800_000_000);
    if (method === 'eth_chainId') return `0x${st.chainId.toString(16)}`;
    if (method === 'eth_blockNumber') return `0x${st.blockNumber.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      if (st.failGetBlockByNumber) throw new RpcError(-32000, 'rpc node unavailable', method);
      const num = blockNumOfTag(String(params[0] ?? 'latest'));
      const txs = params[1] === true
        ? (st.blockTxs?.get(num) ?? [...st.receipts.entries()]
            .filter(([, r]) => Number(BigInt(String(r.blockNumber ?? '0x0'))) === num)
            .map(([h, r]) => ({ hash: h, from: String(r.from ?? st.vaultOperator), nonce: String(r.nonce ?? `0x${Math.max(0, st.operatorNonce - 1).toString(16)}`) })))
        : [];
      return makeBlockHeader(num, hashOf(num), hashOf(Math.max(0, num - 1)), blockSec, `0x${st.baseFeePerGas.toString(16)}`, txs);
    }
    if (method === 'eth_getBlockReceipts') {
      const num = blockNumOfTag(String(params[0] ?? 'latest'));
      return [...st.receipts].filter(([, r]) => Number(BigInt(String(r.blockNumber ?? '0x0'))) === num).map(([h, r]) => normReceipt(h, r));
    }
    if (method === 'eth_getBalance') {
      return String(params[0] ?? '').toLowerCase() === st.vaultAddress.toLowerCase() ? '0x0' : `0x${st.operatorEthWei.toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') {
      const tag = String(params[1] ?? 'latest');
      if (st.nonceAtBlock && tag !== 'latest' && tag !== 'pending') return `0x${st.nonceAtBlock(blockNumOfTag(tag)).toString(16)}`;
      return `0x${st.operatorNonce.toString(16)}`;
    }
    if (method === 'eth_maxPriorityFeePerGas') return '0x77359400';
    if (method === 'eth_estimateGas') {
      const req = params[0] as { to?: string; data?: string } | undefined;
      if (req) st.onEstimateGas?.(req);
      if (!req?.to) return '0x4c4b40';
      if (st.simulateRevertReason && req.to.toLowerCase() === st.vaultAddress.toLowerCase()) throw new RpcError(3, st.simulateRevertReason, method);
      const d = req.data?.toLowerCase() ?? '';
      if (d.startsWith(selector('emergencyPause()').toLowerCase())) return '0xc350';
      if (d.startsWith(selector('operatorRepay(uint256,uint256,uint256)').toLowerCase())) return '0x30d40';
      return '0xd6d80';
    }
    if (method === 'eth_getCode') {
      return st.vaultDeployed && String(params[0] ?? '').toLowerCase() === st.vaultAddress.toLowerCase() ? (st.runtimeCode ?? defaultCode) : '0x';
    }
    if (method === 'eth_call') {
      const req = (params[0] ?? {}) as { from?: string; to?: string; data?: string };
      const from = (req.from ?? '').toLowerCase();
      const to = (req.to ?? '').toLowerCase();
      const data = (req.data ?? '').toLowerCase();
      if (to === EIP2935_HISTORY_ADDR) return hashOf(Number(BigInt(data)));
      if (to === st.vaultAddress.toLowerCase()) {
        const isAdapter = st.adapterAddress ? data === encodeIsRouterAllowedCall(st.adapterAddress).toLowerCase() : false;
        const isRead = data === FL_GET_STATE_SEL || data === FL_GET_POS_STATE_SEL
          || data === FL_IS_ROUTER_PARASWAP_CALL || data === FL_IS_ROUTER_PENDLE_CALL || data === FL_IS_ROUTER_CURVE_NG_CALL
          || isAdapter || (!opts.strictRouterAuthOnlyKnown && data.startsWith(FL_IS_ROUTER_ALLOWED_SEL));
        if (isRead && from !== st.vaultOwner.toLowerCase() && from !== st.vaultOperator.toLowerCase()) {
          throw new RpcError(3, `execution reverted: ${MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR}`, MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR);
        }
        if (data === FL_GET_STATE_SEL) { st.onReadState?.(); if (st.stateReadError) throw st.stateReadError; return encodeFlashLoopVaultStateReturn(st); }
        if (data === FL_GET_POS_STATE_SEL) { if (st.positionStateError) throw st.positionStateError; return encodeFlashLoopPositionStateReturn(st); }
        if (data === FL_IS_ROUTER_PARASWAP_CALL) return st.rawParaswapReply ?? coder.encode(['bool'], [st.paraswapAllowed]);
        if (data === FL_IS_ROUTER_PENDLE_CALL) return coder.encode(['bool'], [st.pendleAllowed]);
        if (data === FL_IS_ROUTER_CURVE_NG_CALL) return coder.encode(['bool'], [st.curveNgAllowed === true]);
        if (isAdapter) return coder.encode(['bool'], [st.adapterAllowed === true]);
        if (data.startsWith(FL_IS_ROUTER_ALLOWED_SEL)) return coder.encode(['bool'], [false]);
        if (st.simulateRevertReason) throw new RpcError(3, st.simulateRevertReason, method);
        return opts.unknownCallReturnZero ? coder.encode(['uint256'], [0n]) : '0x';
      }
      if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
        return executeMockAggregate3(data, {
          getEthBalance: addr => (addr === st.vaultAddress.toLowerCase() ? 0n : st.operatorEthWei),
          throwOnDisallowedFailure: false,
          callSub: (t, cd, allowFailure) => {
            if ((t === APYX_CONTRACTS.apxUsd.toLowerCase() || t === APYX_CONTRACTS.usdc.toLowerCase()) && cd.startsWith(ABI_SELECTORS.balanceOf)) {
              const ownerHex = cd.length >= 74 ? ('0x' + cd.slice(34, 74)).toLowerCase() : '';
              if (ownerHex === APYX_CONTRACTS.morphoBlue.toLowerCase()) {
                const defaultSingleton = t === APYX_CONTRACTS.apxUsd.toLowerCase()
                  ? 10_000_000n * 10n ** 18n
                  : 180_000_000n * 1_000_000n;
                const bal = st.morphoSingletonLoanBalance ?? defaultSingleton;
                return { ok: true, result: coder.encode(['uint256'], [bal]) };
              }
              if (t === APYX_CONTRACTS.apxUsd.toLowerCase()) return { ok: true, result: coder.encode(['uint256'], [st.apxBalance]) };
            }
            if (t === APYX_CONTRACTS.apyUsd.toLowerCase() && cd.startsWith(ABI_SELECTORS.convertToAssets)) return { ok: true, result: coder.encode(['uint256'], [st.vaultRate]) };
            if (t === APYX_CONTRACTS.crOracle.toLowerCase() && cd.startsWith(ABI_SELECTORS.latestRoundData)) {
              if (!st.crValid) return { ok: false, result: '0x' };
              return { ok: true, result: encodeRoundData(st.cr, st.crUpdatedAtSec ?? (st.now ? BigInt(blockSec - 30) : 1_799_999_900n)) };
            }
            return allowFailure ? { ok: false, result: '0x' } : { ok: true, result: coder.encode(['uint256'], [0n]) };
          },
        });
      }
      if (to === APYX_CONTRACTS.morphoBlue.toLowerCase() && data.startsWith(ABI_SELECTORS.morphoMarket) && st.morphoMarket) {
        const m = st.morphoMarket;
        return coder.encode(['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128'],
          [m.totalSupplyAssets, m.totalSupplyShares, m.totalBorrowAssets, m.totalBorrowShares, m.lastUpdate, m.fee]);
      }
      if (to === FLASH_LOOP_CONTRACTS.unlockReceipt.toLowerCase()) {
        if (st.unlockRpcError) throw st.unlockRpcError;
        const u = st.unlocks.get(BigInt('0x' + data.slice(10, 74)).toString());
        if (!u) throw new RpcError(3, 'ERC721NonexistentToken', method);
        if (data.startsWith(UNLOCK_OWNER_OF_SEL)) return coder.encode(['address'], [u.owner]);
        if (data.startsWith(UNLOCK_GET_RECEIPT_SEL)) return coder.encode(['uint208', 'uint208', 'uint48', 'uint48'], [u.assets, u.feeInAssets, u.createdAt, u.claimableAt]);
        if (data.startsWith(UNLOCK_PREVIEW_CLAIM_SEL)) return coder.encode(['uint256'], [u.previewClaim]);
        if (data.startsWith(UNLOCK_IS_CLAIMABLE_SEL)) return coder.encode(['bool'], [u.isClaimable]);
      }
      return opts.unknownCallReturnZero ? coder.encode(['uint256'], [0n]) : '0x';
    }
    if (method === 'eth_sendRawTransaction') {
      st.sendRawTxCalls++;
      if (st.broadcastReject) throw new RpcError(-32000, st.broadcastReject, method);
      return '0x' + 'de'.repeat(32);
    }
    if (method === 'eth_getTransactionReceipt') {
      const hash = String(params[0] ?? '').toLowerCase();
      const raw = st.receipts.get(hash);
      return raw ? normReceipt(hash, raw) : null;
    }
    if (method === 'eth_getTransactionByHash') return st.txByHash?.get(String(params[0] ?? '').toLowerCase()) ?? null;
    throw new RpcError(-32601, `unexpected method ${method}`, method);
  };

  return wrapRpcHandler(handle, { catchBatchErrors: true, errorData: 'method' });
}

export function makeAutoResumeFlashLoopRpc(
  state: {
    now: () => number; vaultAddress?: string; owner?: string; operator?: string; paused?: boolean;
    usdcBalance?: bigint; collateralApy?: bigint; borrowShares?: bigint; debtUsdc?: bigint;
    ethWei?: bigint; failRpc?: boolean; paraswapAllowed?: boolean; pendleAllowed?: boolean;
  },
  defaults: { vaultAddress: string; owner: string; operator: string; runtimeCode: string },
): RpcClient {
  const blockNum = 25_000_100;
  const base = defaultFlashLoopMockChain(
    {
      vaultAddress: (state.vaultAddress ?? defaults.vaultAddress).toLowerCase(),
      vaultOwner: (state.owner ?? defaults.owner).toLowerCase(),
      vaultOperator: (state.operator ?? defaults.operator).toLowerCase(),
      runtimeCode: defaults.runtimeCode,
    },
    {
      blockNumber: blockNum, blockHashes: new Map([[blockNum, numericBlockHash(blockNum)]]),
      baseFeePerGas: 1_000_000_000n, operatorNonce: 2, guardConfig: DEFAULT_FLASH_LOOP_GUARD_CONFIG,
      remainingEquityBudget: 100_000n * 1_000_000n, oraclePrice: 1_430_000n * 10n ** 18n,
      healthFactor1e4: 100_000n, morphoAvailableUsdc: 1_200_000n * 10n ** 6n, now: state.now,
    },
  );
  const liveState: FlashLoopMockChainState = {
    ...base,
    get failRpc() { return Boolean(state.failRpc); },
    get vaultPaused() { return Boolean(state.paused); },
    get operatorEthWei() { return state.ethWei ?? 200_000_000_000_000_000n; },
    get usdcBalance() { return state.usdcBalance ?? 20_000n * 10n ** 6n; },
    get collateralApy() { return state.collateralApy ?? 0n; },
    get borrowShares() { return state.borrowShares ?? 0n; },
    get debtUsdc() { return state.debtUsdc ?? 0n; },
    get paraswapAllowed() { return state.paraswapAllowed ?? true; },
    get pendleAllowed() { return state.pendleAllowed ?? true; },
  };
  return createFlashLoopMockRpc(liveState, { defaultRuntimeCode: defaults.runtimeCode, unknownCallReturnZero: true });
}

// ============================================================================
// WebSocket mocks
// ============================================================================

export class BaseFakeWebSocket implements WebSocketLike {
  readyState = 0;
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void { this.listeners.get(type)?.delete(listener); }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; this.readyState = 3; }
  emit(type: string, event: unknown): void { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event); }
  totalListenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}

export class FakeFlashLoopWebSocket extends BaseFakeWebSocket {
  static instances: FakeFlashLoopWebSocket[] = [];
  static chainIdReply: string | null = '0x1';
  static autoOpen = true;
  constructor(url: string) {
    super(url);
    FakeFlashLoopWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (!this.closed && this.readyState === 0 && FakeFlashLoopWebSocket.autoOpen) {
        this.openNow();
      }
    });
  }
  override send(data: string): void {
    super.send(data);
    const parsed = JSON.parse(data) as { id?: number; method?: string; params?: unknown[] };
    if (parsed.method === 'eth_chainId' && parsed.id !== undefined) {
      const cid = FakeFlashLoopWebSocket.chainIdReply;
      if (cid !== null) {
        queueMicrotask(() => {
          if (!this.closed) {
            this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: cid }) });
          }
        });
      }
      return;
    }
    if (parsed.method === 'eth_subscribe' && parsed.id !== undefined) {
      const subId = parsed.params?.[0] === 'logs' ? '0xsub2' : '0xsub1';
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: subId }) });
        }
      });
    }
  }
  override close(): void { super.close(); this.emit('close', {}); }
  openNow(): void {
    if (this.closed || this.readyState === 1) return;
    this.readyState = 1;
    this.emit('open', {});
  }
  pushBlock(blockNumber: number, extra?: { hash?: string; parentHash?: string; timestamp?: number; baseFeePerGas?: bigint }): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0', method: 'eth_subscription',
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
    this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub2', result: log } }) });
  }
}

export class FakeWatcherWebSocket extends BaseFakeWebSocket {
  static instances: FakeWatcherWebSocket[] = [];
  constructor(url: string) { super(url); FakeWatcherWebSocket.instances.push(this); }
  emitOpen(): void { this.readyState = 1; this.emit('open', {}); }
  emitMessage(obj: unknown): void { this.emit('message', { data: JSON.stringify(obj) }); }
  emitClose(code = 1006): void { this.readyState = 3; this.emit('close', { code }); }
}

export function makeDummyWsClass(): { Ctor: WebSocketConstructor; created: number } {
  const tracker = { created: 0 };
  class DummyWs extends BaseFakeWebSocket {
    constructor(url: string) {
      super(url);
      this.readyState = 1;
      tracker.created++;
      queueMicrotask(() => this.emit('open', {}));
    }
    override send(data: string): void {
      try {
        const parsed = JSON.parse(data) as { id?: number; method?: string };
        if (parsed.method === 'eth_chainId' && parsed.id !== undefined) {
          queueMicrotask(() => this.emit('message', {
            data: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }),
          }));
        }
      } catch { /* ignore */ }
    }
  }
  return { Ctor: DummyWs as unknown as WebSocketConstructor, get created() { return tracker.created; } };
}

// ============================================================================
// Router calldata test encoders (ParaSwap V6.2 / Pendle V4)
// ============================================================================

export const PARASWAP_TEST_IFACE = new Interface([
  'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  'function swapExactAmountInOnCurveV1((uint256 curveData, uint256 curveAssets, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV1Data, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnCurveV2((uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnUniswapV3((address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit)',
  'function swapExactAmountInOnBalancerV2(bytes data, uint256 partnerAndFee, bytes permit)',
]);

export const PENDLE_TEST_IFACE = new Interface([
  'function redeemSyToToken(address receiver, address SY, uint256 netSyIn, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  'function swapTokenToToken(address receiver, uint256 minTokenOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  'function swapTokensToTokens(address pendleSwap, (address tokenIn, address tokenOut, uint256 minOut, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData)[] swaps, uint256[] netSwaps)',
]);

export const TEST_OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
export const TEST_PARASWAP_EXECUTOR = '0x9999999999999999999999999999999999999999';

export function encodeTestParaswapSwapData(p: {
  srcToken: string; destToken: string; fromAmount: bigint; toAmount: bigint;
  quotedAmount?: bigint; beneficiary?: string; partnerAndFee?: bigint;
  permit?: string; executor?: string; executorData?: string;
}): string {
  return PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountIn', [
    p.executor ?? TEST_PARASWAP_EXECUTOR,
    [p.srcToken, p.destToken, p.fromAmount, p.toAmount, p.quotedAmount ?? p.toAmount, '0x' + '00'.repeat(32), p.beneficiary ?? ZERO_ETH_ADDRESS],
    p.partnerAndFee ?? 0n, p.permit ?? '0x', p.executorData ?? '0x1234',
  ]).toLowerCase();
}

export function encodeTestPendleSwapData(p: {
  tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint;
  pendleSwap?: string; swapType?: number; extRouter?: string; extCalldata?: string;
}): string {
  const swapType = p.swapType ?? 0;
  return PENDLE_TEST_IFACE.encodeFunctionData('swapTokensToTokens', [
    p.pendleSwap ?? TEST_OFFICIAL_PENDLE_SWAP,
    [[p.tokenIn, p.tokenOut, p.minOut, [
      swapType, p.extRouter ?? (swapType === 0 ? ZERO_ETH_ADDRESS : PARASWAP_V62_ROUTER),
      p.extCalldata ?? (swapType === 0 ? '0x' : '0xdeadbeef'), false,
    ]]],
    [p.amountIn],
  ]).toLowerCase();
}
