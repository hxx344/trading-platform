// Apyx 独立监控与 Vault 执行页离线替身预览：仅绑定 127.0.0.1，注入逼真历史与脱锚/回退/高利用率/ERC-1271 金库场景，不访问真实外网。
//   pnpm build:web; node scripts/dev-apyx.ts [--port 4739] [--unconfigured]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AbiCoder, computeAddress, keccak256, recoverAddress, Transaction } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import { APYX_CONTRACTS, COW_CONTRACTS, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DOMAIN_SEPARATOR_HEX, MORPHO_CORE_MARKETS } from '../src/apyx/contracts.ts';
import type { CowClient, CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { COW_MAINNET_DOMAIN_SEPARATOR_HEX } from '../src/apyx/cow-eip712.ts';
import type { KyberClient } from '../src/apyx/kyber-client.ts';
import {
  computeKyberOrderDigest,
  encodeKyberLinearGetters,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  encodeKyberStandardPredicate,
  packKyberFeeConfig,
} from '../src/apyx/kyber-eip712.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { hedgeAccountKey } from '../src/apyx/exec-types.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_POSITION_ADJUSTED_TOPIC,
  encodeEmergencyPauseCall as encodeFlEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetPositionStateCall,
  encodeGetStateCall as encodeFlGetStateCall,
  encodeIsRouterAllowedCall,
} from '../src/apyx/flash-loop-codec.ts';
import { FLASH_LOOP_CONTRACTS } from '../src/apyx/flash-loop-types.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import type { DirectQuoteProvider } from '../src/apyx/flash-loop-router.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import { eventTopic, selector } from '../src/mev/codec.ts';
import type { FetchLike } from '../src/mev/rpc.ts';
import { computeCurveTier } from '../src/apyx/model.ts';
import type { MorphoMarketMetrics } from '../src/apyx/model.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG_V3,
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  encodeAdvanceProtocolNonceCall,
  encodeBumpOrderEpochCall,
  encodeEmergencyPauseCall,
  encodeGetStateCall,
  encodeInvalidateOrderCall,
  encodeInvalidateOrdersCall,
  encodeIsValidSignatureCall,
} from '../src/apyx/vault-codec.ts';
import type { AccountBinding, Instrument, Quote } from '../src/contracts.ts';
import type { OrderReport, VenueConnector } from '../src/connector.ts';
import { hexOf } from '../src/mev/codec.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4739' },
    unconfigured: { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-apyx-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

// 写入 120 轮 Chainlink Capped CR 历史与 7 天 5 分钟采样（含短时砸盘 0.916 尖峰与 1 小时断档）
const apyxStore = createApyxStore({ dir, log: () => {} });
const now = Date.now();
const rounds = Array.from({ length: 120 }, (_, i) => {
  const daysAgo = 120 - i;
  const at = now - daysAgo * 86_400_000 + 8 * 3_600_000;
  let cr = 1.0;
  if (daysAgo <= 18 && daysAgo > 4) cr = 0.996 - ((18 - daysAgo) * 0.0012);
  else if (daysAgo <= 4 && daysAgo > 1) cr = 0.955 - ((4 - daysAgo) * 0.015);
  else if (daysAgo <= 1) cr = 0.888414;
  return {
    roundId: ((1n << 64n) | BigInt(672 + i)).toString(),
    at,
    cr: Math.round(cr * 1_000_000) / 1_000_000,
  };
});
apyxStore.upsertOracleRounds(rounds);

// 7 天 5m 采样（每隔 30m 播一个点，最后 24h 加密至 5m，并刻意留 1h 断档校验断线）
const totalPoints = 240;
for (let i = 0; i < totalPoints; i++) {
  const offsetMin = (totalPoints - i) * 30;
  if (offsetMin >= 600 && offsetMin <= 690) continue;
  const at = now - offsetMin * 60_000;
  const isCrash = offsetMin <= 720 && offsetMin >= 300;
  const isDipSpike = offsetMin === 420;
  const cr = offsetMin > 1_440 ? 0.968 : 0.888414;
  const ratio = isDipSpike ? 0.9162 : isCrash ? 0.934 + Math.sin(i / 3) * 0.009 : 0.986 + Math.sin(i / 5) * 0.005;
  const apxUsd = Math.round(cr * ratio * 10_000) / 10_000;
  const vaultRate = 1.4696;
  const apyToVault = isDipSpike ? 0.968 : isCrash ? 0.979 : 0.9885;
  const apyInApx = Math.round(vaultRate * apyToVault * 10_000) / 10_000;
  const apyImpliedUsd = Math.round(apxUsd * apyInApx * 10_000) / 10_000;
  const apyToNav = Math.round((apyImpliedUsd / (cr * vaultRate)) * 10_000) / 10_000;
  apyxStore.recordSample({
    cappedCr: cr,
    apxUsd,
    apyInApx,
    apyVaultRate: vaultRate,
    apyImpliedUsd,
    strcUsd: offsetMin > 1_440 ? 94.2 : 87.1,
    apxToCr: Math.round(ratio * 10_000) / 10_000,
    apyToVault: Math.round(apyToVault * 10_000) / 10_000,
    apyToNav,
    curveUsdcBal: isCrash ? 1_240_000 : 2_180_000,
    morphoUsdcUtil: isCrash ? 0.991 : 0.875,
    morphoUsdcBorrowApy: isCrash ? 0.365 : 0.145,
    morphoApxUtil: isCrash ? 0.862 : 0.72,
    morphoApxBorrowApy: isCrash ? 0.168 : 0.088,
  }, at);
}

// 预置 2 条示例飞书监控触发历史，便于离线页面验收告警配置与历史展示
apyxStore.appendAlertHistory({
  at: now - 42 * 60_000,
  kind: 'apx_dump_tx',
  severity: 'warning',
  value: 185_000,
  threshold: 100_000,
  delivered: 'queued',
  message: '【Apyx 监控 · apxUSD 大额砸盘】Curve 主池单笔卖出 185,000 apxUSD → 153,827 USDC，成交均价 $0.8315（相对实时 CR -4.94%）｜区块 #24811420 · tx 0x7c9a3f1b…e42108',
});
apyxStore.appendAlertHistory({
  at: now - 18 * 60_000,
  kind: 'live_cr_discount',
  severity: 'warning',
  value: 4.94,
  threshold: 4,
  delivered: 'queued',
  message: '【Apyx 监控 · 低于实时 CR 超阈】apxUSD 相对实时理论 CR 折价 4.94%（阈值 ≥ 4%）｜apxUSD $0.8315｜实时理论 CR 0.87467',
});

// 与 devFlRpc.crOracle.latestRoundData 保持同轮次时间戳，避免离线替身被 sameCrRound 判定跨轮陈旧
const DEV_CR_UPDATED_AT_SEC = Math.floor(now / 1000) - 180;
const DEV_CR_UPDATED_AT_MS = DEV_CR_UPDATED_AT_SEC * 1000;

let tick = 0;
const feed = createApyxFeed({
  store: apyxStore,
  enableBackfill: false,
  refreshCooldownMs: 2_000,
  alertRobotName: '行情告警机器人（离线替身）',
  alertNotify: text => {
    process.stdout.write(`[dev-apyx 飞书入队] ${text}\n`);
    return true;
  },
  alertSendTest: async text => {
    process.stdout.write(`[dev-apyx 飞书测试] ${text}\n`);
  },
  rpc: {
    async fetchOnchainSnapshot() {
      tick++;
      const wobble = (tick % 3 - 1) * 0.0008;
      const apxMid = Math.round((0.8315 + wobble) * 10_000) / 10_000;
      const apxBuy = Math.round((apxMid + 0.0012) * 10_000) / 10_000;
      const apxSell = Math.round((apxMid - 0.0012) * 10_000) / 10_000;
      const apyMid = 1.4485;
      const apyBuy = 1.4496;
      const apySell = 1.4474;
      return {
        endpointLabel: 'dev-sim-rpc',
        blockNumber: 24_811_595 + tick,
        blockTimestamp: Date.now() - 12_000,
        apxTotalSupply: 70_420_000,
        apyTotalSupply: 40_180_000,
        apyTotalAssetsInApx: 59_048_528,
        apyVaultRate: 1.4696,
        stakedSharePct: 83.85,
        cappedCr: 0.888414,
        cappedCrRoundId: ((1n << 64n) | 791n).toString(),
        cappedCrUpdatedAt: DEV_CR_UPDATED_AT_MS,
        strcOracleUsd: 87.1004,
        strcOracleUpdatedAt: DEV_CR_UPDATED_AT_MS,
        flashLoanCaps: { apyUsd: 27_810_000, apxUsd: 1_815_000, usdc: 176_540_000 },
        curves: {
          apxUsdc: {
            id: 'apx_usdc',
            name: 'Curve apxUSD / USDC',
            address: APYX_CONTRACTS.curveApxUsdc,
            baseSymbol: 'apxUSD',
            quoteSymbol: 'USDC',
            coinsVerified: true,
            baseBalance: 2_680_000,
            quoteBalance: 810_000,
            quoteSharePct: 26.64,
            tvlUsd: 3_038_420,
            spotBuyPrice: apxBuy,
            spotSellPrice: apxSell,
            spotMidPrice: apxMid,
            spotSpreadBps: 28.9,
            tiers: [
              computeCurveTier({ amount: 10_000, spotBuy: apxBuy, spotSell: apxSell, buyOutBase: 10_000 / (apxBuy * 1.0018), buyOk: true, sellOutQuote: 10_000 * apxSell * 0.9982, sellOk: true }),
              computeCurveTier({ amount: 100_000, spotBuy: apxBuy, spotSell: apxSell, buyOutBase: 100_000 / (apxBuy * 1.016), buyOk: true, sellOutQuote: 100_000 * apxSell * 0.982, sellOk: true }),
              computeCurveTier({ amount: 500_000, spotBuy: apxBuy, spotSell: apxSell, buyOutBase: null, buyOk: false, sellOutQuote: null, sellOk: false }),
            ],
          },
          apyApx: {
            id: 'apy_apx',
            name: 'Curve apyUSD / apxUSD',
            address: APYX_CONTRACTS.curveApyApx,
            baseSymbol: 'apyUSD',
            quoteSymbol: 'apxUSD',
            coinsVerified: true,
            baseBalance: 1_120_000,
            quoteBalance: 1_310_000,
            quoteSharePct: 44.67,
            tvlUsd: 2_438_200,
            spotBuyPrice: apyBuy,
            spotSellPrice: apySell,
            spotMidPrice: apyMid,
            spotSpreadBps: 15.2,
            tiers: [
              computeCurveTier({ amount: 10_000, spotBuy: apyBuy, spotSell: apySell, buyOutBase: 10_000 / (apyBuy * 1.001), buyOk: true, sellOutQuote: 10_000 * apySell * 0.999, sellOk: true }),
              computeCurveTier({ amount: 100_000, spotBuy: apyBuy, spotSell: apySell, buyOutBase: 100_000 / (apyBuy * 1.007), buyOk: true, sellOutQuote: 100_000 * apySell * 0.993, sellOk: true }),
              computeCurveTier({ amount: 500_000, spotBuy: apyBuy, spotSell: apySell, buyOutBase: 500_000 / (apyBuy * 1.032), buyOk: true, sellOutQuote: 500_000 * apySell * 0.965, sellOk: true }),
            ],
          },
        },
        morphoCoreMarkets: new Map(),
      };
    },
    async fetchOracleRoundsBatch() { return []; },
    async fetchCurveApxUsdcSwaps(fromBlock, toBlock) {
      return {
        events: [],
        scannedFromBlock: fromBlock,
        scannedToBlock: toBlock,
        truncated: false,
        endpointLabel: 'dev-sim-rpc',
      };
    },
  },
  morpho: {
    async fetchMarkets(_core, spots) {
      const markets: MorphoMarketMetrics[] = [
        {
          marketId: MORPHO_CORE_MARKETS[0].marketId.toLowerCase(),
          label: 'apyUSD / USDC',
          source: 'graphql',
          listed: true,
          collateralSymbol: 'apyUSD',
          collateralAddress: APYX_CONTRACTS.apyUsd,
          loanSymbol: 'USDC',
          loanAddress: APYX_CONTRACTS.usdc,
          lltv: 0.86,
          oraclePrice: 1.3056,
          oracleVsSpotPct: spots.apyImpliedUsd ? Math.round(((1.3056 - spots.apyImpliedUsd) / spots.apyImpliedUsd) * 10_000) / 100 : 8.4,
          supplyAssets: 25_140_000,
          borrowAssets: 21_620_000,
          liquidityAssets: 3_520_000,
          supplyUsd: 25_140_000,
          borrowUsd: 21_620_000,
          liquidityUsd: 3_520_000,
          utilization: 0.86,
          borrowApy: 0.145,
          supplyApy: 0.124,
        },
        {
          marketId: MORPHO_CORE_MARKETS[1].marketId.toLowerCase(),
          label: 'apyUSD / apxUSD',
          source: 'graphql',
          listed: true,
          collateralSymbol: 'apyUSD',
          collateralAddress: APYX_CONTRACTS.apyUsd,
          loanSymbol: 'apxUSD',
          loanAddress: APYX_CONTRACTS.apxUsd,
          lltv: 0.86,
          oraclePrice: 1.4696,
          oracleVsSpotPct: 1.46,
          supplyAssets: 3_420_000,
          borrowAssets: 2_948_000,
          liquidityAssets: 472_000,
          supplyUsd: 2_843_730,
          borrowUsd: 2_451_262,
          liquidityUsd: 392_468,
          utilization: 0.862,
          borrowApy: 0.168,
          supplyApy: 0.139,
        },
      ];
      return { ok: true, markets, error: null, detail: 'dev-sim 2 池' };
    },
  },
  strc: {
    async fetchPriceAt(atMs) {
      return { price: 86.05, at: atMs, source: 'binance_kline' };
    },
    async fetchComparison(oraclePrice) {
      const t = Date.now();
      return {
        ok: true,
        comparison: {
          source: 'monitor',
          primaryVenue: 'binance',
          markPrice: 85.42,
          fundingAnnualized: -0.246,
          oraclePrice,
          perpVsOraclePct: oraclePrice ? Math.round(((85.42 - oraclePrice) / oraclePrice) * 10_000) / 100 : null,
          venues: [
            { venue: 'binance', symbol: 'STRCUSDT', markPrice: 85.42, bid: 85.39, ask: 85.45, spreadBps: 7.0, fundingAnnualized: -0.246, fundingIntervalHours: 4, updatedAt: t - 3_000 },
            { venue: 'hyperliquid', symbol: 'xyz:STRC', markPrice: 85.38, bid: 85.34, ask: 85.43, spreadBps: 10.5, fundingAnnualized: -0.212, fundingIntervalHours: 1, updatedAt: t - 4_000 },
            { venue: 'lighter', symbol: 'STRC-USD', markPrice: 85.40, bid: 85.37, ask: 85.44, spreadBps: 8.2, fundingAnnualized: -0.184, fundingIntervalHours: 1, updatedAt: t - 5_000 },
          ],
        },
        error: null,
        detail: '复用行情监控 3 所',
      };
    },
  },
});

await feed.pollOnce();

// 离线替身通用 ERC-1271 Vault 合约状态 / CoW / 主网 RPC / Binance 连接器（不含任何业务合约字节码）
const DEV_VAULT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEV_OWNER_ADDR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DEV_ZERO_ADDR = '0x0000000000000000000000000000000000000000';
// 离线演示专用固定占位私钥，严禁用于真实链上资产
const DEV_OPERATOR_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const DEV_OPERATOR_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const DEV_MOCK_RUNTIME_CODE = '0x600160005260206000f3';
const DEV_EXPECTED_CODE_HASH = computeRuntimeCodeHash(DEV_MOCK_RUNTIME_CODE);
const DEV_DOMAIN_NAME = 'VaultCore';
const DEV_DOMAIN_VERSION = '1';

const SEL_GET_STATE = encodeGetStateCall();
const SEL_EMERGENCY_PAUSE = encodeEmergencyPauseCall();
const SEL_BUMP_EPOCH = encodeBumpOrderEpochCall();
const SEL_ADVANCE_KYBER_NONCE = encodeAdvanceProtocolNonceCall();
const SEL_CANCEL_KYBER_ORDERS = selector(
  'cancelProtocolOrders((uint256,address,address,address,address,address,uint256,uint256,uint256,bytes,bytes,bytes,bytes,bytes,bytes)[])',
).toLowerCase();
const SEL_KYBER_NONCE = encodeKyberNonceCall(DEV_VAULT_ADDR).slice(0, 10);
const SEL_KYBER_REMAINING = encodeKyberRemainingRawCall('0x' + '00'.repeat(32)).slice(0, 10);
const DUMMY_UID = '0x' + '11'.repeat(56);
const SEL_INVALIDATE_ONE = encodeInvalidateOrderCall(DUMMY_UID).slice(0, 10);
const SEL_INVALIDATE_MANY = encodeInvalidateOrdersCall([DUMMY_UID]).slice(0, 10);
const SEL_IS_VALID_SIG = encodeIsValidSignatureCall('0x' + '00'.repeat(32), '0x').slice(0, 10);

const devVaultState = {
  owner: DEV_OWNER_ADDR,
  pendingOwner: DEV_ZERO_ADDR,
  operator: DEV_OPERATOR_ADDR,
  paused: false,
  orderEpoch: 1n,
  settlement: COW_CONTRACTS.settlement.toLowerCase(),
  vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
  quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
  baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
  quoteDecimals: 6,
  baseDecimals: 18,
  // 设 maxBuyPrice = $0.8000，使 -8% 档位（约 $0.8047）直观触发链上静态护栏拦截，同时 -10% / -12% 正常通过
  guard: {
    ...DEFAULT_VAULT_GUARD_CONFIG_V3,
    maxBuyPrice: 80_000_000n,
  },
  domainSeparator: hexOf(computeVaultDomainSeparator(DEV_VAULT_ADDR, DEV_DOMAIN_NAME, DEV_DOMAIN_VERSION)).toLowerCase(),
  cowDomainSeparator: COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase(),
  limitOrderProtocol: KYBER_DSLO_CONTRACTS.protocol.toLowerCase(),
  limitOrderDomainSeparator: KYBER_DSLO_DOMAIN_SEPARATOR_HEX.toLowerCase(),
  protocolFeeRecipient: KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase(),
  secondaryBaseToken: APYX_CONTRACTS.apyUsd.toLowerCase(),
  secondaryBaseDecimals: 18,
  protocolNonce: 1n,
  vaultVersion: 3n,
};
const devVaults = new Map<string, typeof devVaultState>([[DEV_VAULT_ADDR, devVaultState]]);
const invalidatedUids = new Set<string>();
const txReceipts = new Map<string, { blockNumber: string; blockHash: string; from: string; contractAddress: string | null }>();
const accountNonces = new Map<string, number>([[DEV_OPERATOR_ADDR, 2]]);
let devBlockNum = 25_000_000;

const cowOrders = new Map<string, CowRemoteOrder>();
const devCow: CowClient = {
  async postOrder(payload, expectedUid) {
    cowOrders.set(expectedUid, {
      partiallyFillable: payload.partiallyFillable, feeAmount: payload.feeAmount, signingScheme: payload.signingScheme,
      sellTokenBalance: payload.sellTokenBalance, buyTokenBalance: payload.buyTokenBalance,
      appDataHash: payload.appDataHash, settlementContract: COW_CONTRACTS.settlement.toLowerCase(),
      uid: expectedUid, owner: payload.from, receiver: payload.receiver, signature: payload.signature,
      sellToken: payload.sellToken, buyToken: payload.buyToken,
      sellAmount: payload.sellAmount, buyAmount: payload.buyAmount,
      executedSellAmount: '0', executedBuyAmount: '0', executedSellAmountBeforeFees: '0', executedFeeAmount: '0',
      validTo: payload.validTo, kind: payload.kind, status: 'open', creationDate: new Date().toISOString(),
    });
    return expectedUid;
  },
  async getOrder(uid) { return cowOrders.get(uid) ?? null; },
  async listAccountOrders(owner) { return [...cowOrders.values()].filter(o => o.owner === owner.toLowerCase()); },
  async cancelOrders(payload) {
    for (const uid of payload.orderUids) {
      const o = cowOrders.get(uid);
      if (o && o.status === 'open') o.status = 'cancelled';
    }
  },
};

const devKyberOrders = new Map<string, { id: string; orderHash: string; status: string }>();
let devKyberSeq = 1;
const devKyber: KyberClient = {
  async requestSignMessage(req) {
    const makingAmount = BigInt(req.makingAmount);
    const takingAmount = BigInt(req.takingAmount);
    const getters = encodeKyberLinearGetters(makingAmount, takingAmount);
    const order = {
      salt: BigInt(Date.now()) * 1000n + BigInt(devKyberSeq++),
      makerAsset: req.makerAsset.toLowerCase(),
      takerAsset: req.takerAsset.toLowerCase(),
      maker: req.maker.toLowerCase(),
      receiver: req.maker.toLowerCase(),
      allowedSender: DEV_ZERO_ADDR,
      makingAmount,
      takingAmount,
      feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 100, false),
      makerAssetData: '0x' as const,
      takerAssetData: '0x' as const,
      getMakerAmount: getters.getMakerAmount,
      getTakerAmount: getters.getTakerAmount,
      predicate: encodeKyberStandardPredicate(req.maker, devVaultState.protocolNonce, req.expiredAt),
      interaction: '0x' as const,
    };
    const orderHash = computeKyberOrderDigest(order);
    return { order, orderHash, rawMessage: {} };
  },
  async postOrder(_req, expectedOrderHash) {
    const id = `dev-kyber-${devKyberSeq++}`;
    devKyberOrders.set(expectedOrderHash.toLowerCase(), { id, orderHash: expectedOrderHash.toLowerCase(), status: 'active' });
    return { id, orderHash: expectedOrderHash };
  },
  async listAccountOrders() {
    return [];
  },
};

const coder = AbiCoder.defaultAbiCoder();
const devRpc = (): RpcClient => {
  const blockHashFor = (numHex: string): string => keccak256(Buffer.from(`dev-block-${numHex}`, 'utf8'));
  const handle = (method: string, params: readonly unknown[]): unknown => {
    const blockSec = Math.floor(Date.now() / 1000);
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getBlockByNumber') {
      const tag = String(params[0] ?? 'latest');
      const numHex = tag.startsWith('0x') ? tag : `0x${devBlockNum.toString(16)}`;
      return {
        number: numHex,
        timestamp: `0x${(blockSec - (devBlockNum - Number(numHex)) * 12).toString(16)}`,
        baseFeePerGas: '0x3b9aca00',
        hash: blockHashFor(numHex),
        parentHash: blockHashFor(`0x${(Number(numHex) - 1).toString(16)}`),
      };
    }
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') {
      const addr = String(params[0] ?? '').toLowerCase();
      return devVaults.has(addr) ? DEV_MOCK_RUNTIME_CODE : '0x';
    }
    if (method === 'eth_getBalance') {
      const addr = String(params[0] ?? '').toLowerCase();
      return devVaults.has(addr) ? '0x0' : `0x${(150_000_000_000_000_000n).toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') {
      const addr = String(params[0] ?? '').toLowerCase();
      return `0x${(accountNonces.get(addr) ?? 0).toString(16)}`;
    }
    if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
    if (method === 'eth_estimateGas') {
      return '0x15f90';
    }
    if (method === 'eth_sendRawTransaction') {
      const rawTx = String(params[0] ?? '');
      const parsed = Transaction.from(rawTx);
      const txHash = (parsed.hash ?? keccak256(rawTx)).toLowerCase();
      const fromAddr = (parsed.from ?? DEV_OPERATOR_ADDR).toLowerCase();
      const dataHex = (parsed.data ?? '0x').toLowerCase();
      const targetVault = devVaults.get((parsed.to ?? '').toLowerCase()) ?? devVaultState;
      const sel = dataHex.slice(0, 10);
      if (sel === SEL_EMERGENCY_PAUSE) {
        targetVault.paused = true;
        targetVault.orderEpoch += 1n;
        targetVault.protocolNonce += 1n;
      } else if (sel === SEL_BUMP_EPOCH) {
        targetVault.orderEpoch += 1n;
      } else if (sel === SEL_ADVANCE_KYBER_NONCE) {
        targetVault.protocolNonce += 1n;
      } else if (sel === SEL_CANCEL_KYBER_ORDERS) {
        // dev mock accepts batch cancel
      } else if (sel === SEL_INVALIDATE_MANY) {
        const uids = coder.decode(['bytes[]'], `0x${dataHex.slice(10)}`)[0] as unknown as string[];
        for (const u of uids) invalidatedUids.add(String(u).toLowerCase());
      } else if (sel === SEL_INVALIDATE_ONE) {
        const uid = String(coder.decode(['bytes'], `0x${dataHex.slice(10)}`)[0]);
        invalidatedUids.add(uid.toLowerCase());
      }
      devBlockNum += 1;
      accountNonces.set(fromAddr, Math.max(accountNonces.get(fromAddr) ?? 0, parsed.nonce + 1));
      const bHex = `0x${devBlockNum.toString(16)}`;
      txReceipts.set(txHash, {
        blockNumber: bHex,
        blockHash: blockHashFor(bHex),
        from: fromAddr,
        contractAddress: null,
      });
      return txHash;
    }
    if (method === 'eth_getTransactionReceipt') {
      const hash = String(params[0] ?? '').toLowerCase();
      const rec = txReceipts.get(hash);
      if (!rec) return null;
      return {
        transactionHash: hash,
        from: rec.from,
        status: '0x1',
        blockNumber: rec.blockNumber,
        blockHash: rec.blockHash,
        contractAddress: rec.contractAddress,
        gasUsed: '0xc350',
        effectiveGasPrice: '0x59682f00',
      };
    }
    if (method === 'eth_call') {
      const callObj = params[0] as { from?: string; to: string; data: string };
      const to = callObj.to.toLowerCase();
      const from = (callObj.from ?? '').toLowerCase();
      const sel = callObj.data.slice(0, 10).toLowerCase();
      if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') return blockHashFor(`0x${BigInt(callObj.data).toString(16)}`);
      if (to === '0x0000000000000000000000000000000000000001') {
        const [digest, v, r, s] = coder.decode(['bytes32', 'uint256', 'bytes32', 'bytes32'], callObj.data);
        return coder.encode(['address'], [recoverAddress(digest, { r, s, v: Number(v) })]);
      }
      if (to === APYX_CONTRACTS.multicall3.toLowerCase() && sel === ABI_SELECTORS.aggregate3) {
        const [calls] = coder.decode(['tuple(address target,bool allowFailure,bytes callData)[]'], `0x${callObj.data.slice(10)}`);
        const out = (calls as { target: string; allowFailure: boolean; callData: string }[]).map(c => {
          const t = c.target.toLowerCase();
          const d = c.callData.toLowerCase();
          const s = d.slice(0, 10);
          try {
            if (t === APYX_CONTRACTS.multicall3.toLowerCase()) {
              if (s === ABI_SELECTORS.getBlockNumber) return { success: true, returnData: coder.encode(['uint256'], [BigInt(devBlockNum)]) };
              if (s === ABI_SELECTORS.getCurrentBlockTimestamp) return { success: true, returnData: coder.encode(['uint256'], [BigInt(blockSec)]) };
              if (s === ABI_SELECTORS.getEthBalance) {
                const [addr] = coder.decode(['address'], `0x${d.slice(10)}`);
                const wei = devVaults.has(String(addr).toLowerCase()) ? 0n : 150_000_000_000_000_000n;
                return { success: true, returnData: coder.encode(['uint256'], [wei]) };
              }
            }
            const ret = handle('eth_call', [{ to: t, data: d }]);
            return { success: true, returnData: typeof ret === 'string' ? ret : '0x' };
          } catch {
            return { success: false, returnData: '0x' };
          }
        });
        return coder.encode(['tuple(bool success,bytes returnData)[]'], [out]);
      }
      const matchedVault = devVaults.get(to);
      if (matchedVault) {
        if (sel === SEL_GET_STATE) {
          const isAuthorized = Boolean(from) && (
            from === matchedVault.owner.toLowerCase()
            || (matchedVault.operator.toLowerCase() !== DEV_ZERO_ADDR && from === matchedVault.operator.toLowerCase())
          );
          if (!isAuthorized) {
            throw new RpcError(3, 'execution reverted: Unauthorized', '0x82b42900');
          }
          const g = matchedVault.guard;
          return coder.encode(
            [
              'address', 'address', 'address', 'bool', 'uint256',
              'address', 'address', 'address', 'address', 'uint8', 'uint8',
              'uint256', 'uint256', 'uint16', 'bool',
              'bytes32', 'bytes32',
              'address', 'bytes32', 'address', 'uint32',
              'address', 'uint8', 'uint256', 'uint256', 'bool', 'uint256', 'uint256',
            ],
            [
              matchedVault.owner,
              matchedVault.pendingOwner,
              matchedVault.operator,
              matchedVault.paused,
              matchedVault.orderEpoch,
              matchedVault.settlement,
              matchedVault.vaultRelayer,
              matchedVault.quoteToken,
              matchedVault.baseToken,
              matchedVault.quoteDecimals,
              matchedVault.baseDecimals,
              g.maxBuyPrice,
              g.minSellPrice,
              g.maxOrderDuration,
              g.allowSellOrders,
              matchedVault.domainSeparator,
              matchedVault.cowDomainSeparator,
              matchedVault.limitOrderProtocol,
              matchedVault.limitOrderDomainSeparator,
              matchedVault.protocolFeeRecipient,
              g.maxProtocolFeeUnits,
              matchedVault.secondaryBaseToken,
              matchedVault.secondaryBaseDecimals,
              g.secondaryMaxBuyPrice,
              g.secondaryMinSellPrice,
              g.allowSecondarySellOrders,
              matchedVault.protocolNonce,
              matchedVault.vaultVersion,
            ],
          );
        }
        if (sel === SEL_IS_VALID_SIG) {
          return '0x1626ba7e' + '00'.repeat(28);
        }
      }
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === ABI_SELECTORS.balanceOf) {
        return coder.encode(['uint256'], [15_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === ABI_SELECTORS.balanceOf) {
        return coder.encode(['uint256'], [0n]);
      }
      if (to === APYX_CONTRACTS.apyUsd.toLowerCase() && sel === ABI_SELECTORS.balanceOf) {
        return coder.encode(['uint256'], [0n]);
      }
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === ABI_SELECTORS.allowance) {
        return coder.encode(['uint256'], [5_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === ABI_SELECTORS.allowance) {
        return coder.encode(['uint256'], [5_000n * 10n ** 18n]);
      }
      if (to === APYX_CONTRACTS.apyUsd.toLowerCase() && sel === ABI_SELECTORS.allowance) {
        return coder.encode(['uint256'], [5_000n * 10n ** 18n]);
      }
      if (to === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
        if (sel === SEL_KYBER_NONCE) return coder.encode(['uint256'], [devVaultState.protocolNonce]);
        if (sel === SEL_KYBER_REMAINING) return coder.encode(['uint256'], [0n]);
      }
      if (to === COW_CONTRACTS.settlement.toLowerCase()) {
        const uid = String(coder.decode(['bytes'], `0x${callObj.data.slice(10)}`)[0]);
        const amt = invalidatedUids.has(uid.toLowerCase()) ? ((1n << 256n) - 1n) : 0n;
        return coder.encode(['uint256'], [amt]);
      }
    }
    return '0x0';
  };
  return {
    async request(method, params) { return handle(method, params); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        try {
          return { ok: true as const, result: handle(c.method, c.params) };
        } catch (err) {
          const rpcErr = err instanceof RpcError ? err : new RpcError(-32000, err instanceof Error ? err.message : 'RPC error', undefined);
          return { ok: false as const, error: rpcErr };
        }
      });
    },
  };
};

const devBnBinding: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: 'dev-bn-1001', accountMode: 'standard', credentialVersion: 1 };
let devBnShortQty = 51.4;
const devBinance: VenueConnector = {
  venue: 'binance',
  capabilities: { transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, maxClientOrderIdLength: 36, requestValidityMs: 10_000 },
  async instrument(symbol): Promise<Instrument> {
    return {
      venue: 'binance', symbol, kind: 'linear-perpetual', settleAsset: 'USDT', contractSize: '1',
      tickSize: '0.01', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '10000', maxMarketQuantity: '5000',
      minNotional: '5', catalogVersion: 'dev-1', assetClass: 'equity',
    };
  },
  async quote(symbol): Promise<Quote> {
    const t = Date.now();
    return { venue: 'binance', symbol, bid: '85.39', ask: '85.45', sourceTime: t, receivedAt: t, connectionGeneration: 1, sequence: 1, complete: true };
  },
  async account() {
    const qStr = devBnShortQty > 0 ? devBnShortQty.toFixed(1) : '0';
    return {
      venue: 'binance',
      accountId: devBnBinding.accountId,
      positionModes: { STRCUSDT: 'one-way' },
      positions: devBnShortQty > 0 ? [{ symbol: 'STRCUSDT', side: 'short', quantity: qStr, entryPrice: '85.42', markPrice: '85.42', unrealizedPnl: '0' }] : [],
      openOrders: [],
      receivedAt: Date.now(),
    };
  },
  async nativePositions() { return { venue: 'binance', accountId: devBnBinding.accountId, positions: [], receivedAt: Date.now() }; },
  async allOpenOrderSymbols() { return []; },
  async place(_b, o, opts): Promise<OrderReport> {
    opts.beforeSend();
    const qtyNum = Number(o.quantity);
    if (Number.isFinite(qtyNum) && qtyNum > 0) {
      if (o.side === 'sell') devBnShortQty = Math.round((devBnShortQty + qtyNum) * 10) / 10;
      else devBnShortQty = Math.max(0, Math.round((devBnShortQty - qtyNum) * 10) / 10);
    }
    return { clientOrderId: o.clientOrderId, remoteId: `dev-${Date.now()}`, symbol: o.symbol, side: o.side, quantity: o.quantity, filledQuantity: o.quantity, averagePrice: '85.40', status: 'filled', terminal: true, updatedAt: Date.now() };
  },
  async query() { return null; },
  async cancel(_b, o): Promise<OrderReport> { return { clientOrderId: o.clientOrderId, remoteId: 'dev-c', symbol: o.symbol, side: o.side, quantity: o.quantity, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: Date.now() }; },
};

const devL205Coordinator = createApyxL205Coordinator({ allowConcurrentSameAccount: true });
const devBnAccountKey = hedgeAccountKey(devBnBinding);

const apyxExec = new ApyxExecEngine({
  dataDir: dir,
  getMonitorSnapshot: () => feed.view({ touch: false }),
  binance: devBinance,
  binanceBinding: devBnBinding,
  l205Coordinator: devL205Coordinator,
  cowClient: devCow,
  kyberClient: devKyber,
  createRpcClient: () => devRpc(),
  log: () => {},
});

// 预置 2 条已结清历史仓位及对冲明细，便于验收 #/apyx/history
const pos1Id = '11111111-1111-4111-8111-111111111111';
const pos2Id = '22222222-2222-4222-8222-222222222222';
apyxExec.store.tx(() => {
  apyxExec.store.insertPosition({
    id: pos1Id,
    mode: 'live',
    walletMode: 'vault',
    vaultAddress: DEV_VAULT_ADDR,
    tradingAddress: DEV_VAULT_ADDR,
    status: 'closed',
    apxQtyRaw: (1_282n * 10n ** 18n).toString(),
    apxSoldRaw: (1_282n * 10n ** 18n).toString(),
    entryUsdcRaw: (1_000n * 10n ** 6n).toString(),
    exitUsdcRaw: (1_094_800_000n).toString(),
    entryAvgPriceUsd: 0.78,
    exitAvgPriceUsd: 0.854,
    anchorCrAtEntry: 0.875,
    hedgeRatio: 0.8,
    targetStrcQty: '10.2',
    hedgedStrcQty: '10.2',
    unwoundStrcQty: '10.2',
    hedgeAvgPrice: '86.10',
    unwindAvgPrice: '85.80',
    hedgeFeeUsd: 0.72,
    realizedPnlUsd: 97.14,
    openedAt: now - 16 * 3_600_000,
    closedAt: now - 4 * 3_600_000,
    updatedAt: now - 4 * 3_600_000,
    attentionReason: null,
  });
  apyxExec.store.insertHedge({
    clientOrderId: 'apx-h-dev-vault-1',
    positionId: pos1Id,
    mode: 'live',
    role: 'hedge',
    attempt: 1,
    symbol: 'STRCUSDT',
    side: 'sell',
    positionSide: 'short',
    reduceOnly: false,
    orderType: 'LIMIT_IOC',
    limitPrice: '85.90',
    qty: '10.2',
    filledQty: '10.2',
    avgPrice: '86.10',
    feeUsd: 0.36,
    status: 'filled',
    remoteId: 'sim-bn-101',
    sentAt: now - 16 * 3_600_000,
    ackAt: now - 16 * 3_600_000 + 250,
    error: null,
  });
  apyxExec.store.insertHedge({
    clientOrderId: 'apx-u-dev-vault-1',
    positionId: pos1Id,
    mode: 'live',
    role: 'unwind',
    attempt: 1,
    symbol: 'STRCUSDT',
    side: 'buy',
    positionSide: 'short',
    reduceOnly: true,
    orderType: 'LIMIT_IOC',
    limitPrice: '86.00',
    qty: '10.2',
    filledQty: '10.2',
    avgPrice: '85.80',
    feeUsd: 0.36,
    status: 'filled',
    remoteId: 'sim-bn-102',
    sentAt: now - 4 * 3_600_000,
    ackAt: now - 4 * 3_600_000 + 220,
    error: null,
  });
  apyxExec.store.insertPosition({
    id: pos2Id,
    mode: 'observe',
    walletMode: 'eoa',
    vaultAddress: null,
    tradingAddress: DEV_OPERATOR_ADDR,
    status: 'closed',
    apxQtyRaw: (625n * 10n ** 18n).toString(),
    apxSoldRaw: (625n * 10n ** 18n).toString(),
    entryUsdcRaw: (500n * 10n ** 6n).toString(),
    exitUsdcRaw: (536n * 10n ** 6n).toString(),
    entryAvgPriceUsd: 0.8,
    exitAvgPriceUsd: 0.8576,
    anchorCrAtEntry: 0.8884,
    hedgeRatio: 0.8,
    targetStrcQty: '5.1',
    hedgedStrcQty: '5.1',
    unwoundStrcQty: '5.1',
    hedgeAvgPrice: '87.20',
    unwindAvgPrice: '87.10',
    hedgeFeeUsd: 0.35,
    realizedPnlUsd: 36.16,
    openedAt: now - 30 * 3_600_000,
    closedAt: now - 22 * 3_600_000,
    updatedAt: now - 22 * 3_600_000,
    attentionReason: null,
  });
});

if (!values.unconfigured) {
  await apyxExec.setupWallet({
    mode: 'vault',
    vaultAddress: DEV_VAULT_ADDR,
    expectedCodeHash: DEV_EXPECTED_CODE_HASH,
    domainName: DEV_DOMAIN_NAME,
    domainVersion: DEV_DOMAIN_VERSION,
    operatorPrivateKey: DEV_OPERATOR_PK,
    expectedOwner: DEV_OWNER_ADDR,
  });
  await apyxExec.recoverOnBoot(new AbortController().signal);
}
await apyxExec.tick();

// ---- 离线替身：apyUSD 单块原子循环贷通用 MorphoLoopVault + ParaSwap/Pendle/Direct 实时比价 + 多 Builder + UnlockReceipt ----
const DEV_FL_VAULT_ADDR = '0xcccccccccccccccccccccccccccccccccccccccc';
const DEV_FL_OWNER_ADDR = '0xdddddddddddddddddddddddddddddddddddddddd';
// 离线演示专用固定占位私钥（与 CoW Operator 严格隔离，严禁用于真实资产）
const DEV_FL_OPERATOR_PK = '0x2222222222222222222222222222222222222222222222222222222222222222';
const DEV_FL_OPERATOR_ADDR = computeAddress(DEV_FL_OPERATOR_PK).toLowerCase();
const DEV_FL_RUNTIME_CODE = '0x600260005260206000f3';
const DEV_FL_EXPECTED_CODE_HASH = computeRuntimeCodeHash(DEV_FL_RUNTIME_CODE);
const DEV_FL_MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();

const FL_SEL_GET_STATE = encodeFlGetStateCall().toLowerCase();
const FL_SEL_GET_POS_STATE = encodeGetPositionStateCall().toLowerCase();
const FL_SEL_IS_ROUTER_ALLOWED = encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62).slice(0, 10).toLowerCase();
const FL_SEL_EMG_PAUSE = encodeFlEmergencyPauseCall().toLowerCase();
const FL_SEL_EXEC_LOOP = encodeExecuteFlashLoopCall({
  equityLoan: 1n,
  flashAmountLoan: 1n,
  minColOut: 1n,
  router: FLASH_LOOP_CONTRACTS.paraswapV62,
  routerData: '0x12345678',
  deadlineBlock: 1n,
}).slice(0, 10).toLowerCase();
const FL_SEL_EXEC_DELOOP = encodeExecuteDeLoopCall({
  repayShares: 0n,
  withdrawCollateral: 1n,
  minLoanOut: 1n,
  router: FLASH_LOOP_CONTRACTS.pendleV4,
  routerData: '0x12345678',
  deadlineBlock: 1n,
}).slice(0, 10).toLowerCase();
const UNLOCK_SEL_OWNER_OF = selector('ownerOf(uint256)').toLowerCase();
const UNLOCK_SEL_GET_RECEIPT = selector('getReceipt(uint256)').toLowerCase();
const UNLOCK_SEL_PREVIEW_CLAIM = selector('previewClaim(uint256)').toLowerCase();
const UNLOCK_SEL_IS_CLAIMABLE = selector('isClaimable(uint256)').toLowerCase();
const UNLOCK_ADDR_LOWER = FLASH_LOOP_CONTRACTS.unlockReceipt.toLowerCase();

interface DevFlVaultState {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  guard: typeof DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  remainingEquityBudget: bigint;
  paraswapAllowed: boolean;
  pendleAllowed: boolean;
  curveNgAllowed: boolean;
  collateral: bigint;
  borrowShares: bigint;
  debt: bigint;
  loanBalance: bigint;
  collateralBalance: bigint;
  apxBalance: bigint;
}

const defaultDevFlVault = (): DevFlVaultState => ({
  owner: DEV_FL_OWNER_ADDR,
  pendingOwner: DEV_ZERO_ADDR,
  operator: DEV_FL_OPERATOR_ADDR,
  paused: false,
  guard: { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG },
  remainingEquityBudget: 25_000n * 10n ** 6n,
  paraswapAllowed: true,
  pendleAllowed: true,
  curveNgAllowed: true,
  collateral: 4_320n * 10n ** 18n,
  borrowShares: 3_620n * 10n ** 12n,
  debt: 3_620n * 10n ** 6n,
  loanBalance: 8_500n * 10n ** 6n,
  collateralBalance: 450n * 10n ** 18n,
  apxBalance: 0n,
});
const devFlVaults = new Map<string, DevFlVaultState>([[DEV_FL_VAULT_ADDR, defaultDevFlVault()]]);
const devFlNonces = new Map<string, number>([[DEV_FL_OPERATOR_ADDR, 4]]);
const devFlReceipts = new Map<string, { blockNumber: string; blockHash: string; from: string; to: string; logs: { address: string; topics: string[]; data: string }[] }>();
const DEV_MORPHO_SUPPLY_COL_TOPIC = eventTopic('SupplyCollateral(bytes32,address,address,uint256)');
const DEV_MORPHO_BORROW_TOPIC = eventTopic('Borrow(bytes32,address,address,address,uint256,uint256)');
const DEV_MORPHO_WITHDRAW_COL_TOPIC = eventTopic('WithdrawCollateral(bytes32,address,address,address,uint256)');
const DEV_MORPHO_REPAY_TOPIC = eventTopic('Repay(bytes32,address,address,uint256,uint256)');
const DEV_COLLATERAL_SALE_SETTLED_TOPIC = eventTopic('CollateralSaleSettled(uint256,uint256)');
const devFlUnlocks = new Map<string, { owner: string; apyShares: bigint; netApxAssets: bigint; feeInAssets: bigint; createdAtSec: number; claimableAtSec: number; previewAssets: bigint }>([
  ['42', {
    owner: DEV_FL_OWNER_ADDR,
    apyShares: 320n * 10n ** 18n,
    netApxAssets: 469_800_000_000_000_000_000n,
    feeInAssets: 470_000_000_000_000_000n,
    createdAtSec: Math.floor((now - 5 * 86_400_000) / 1000),
    claimableAtSec: Math.floor((now - 2 * 86_400_000) / 1000),
    previewAssets: 459_100_000_000_000_000_000n,
  }],
  ['43', {
    owner: DEV_FL_OWNER_ADDR,
    apyShares: 180n * 10n ** 18n,
    netApxAssets: 264_200_000_000_000_000_000n,
    feeInAssets: 264_000_000_000_000_000n,
    createdAtSec: Math.floor((now - 1 * 86_400_000) / 1000),
    claimableAtSec: Math.floor((now + 2 * 86_400_000) / 1000),
    previewAssets: 257_300_000_000_000_000_000n,
  }],
]);

let devFlBlockNum = 25_000_120;
const devFlRpc = (): RpcClient => {
  const blockHashFor = (numHex: string): string => keccak256(Buffer.from(`dev-fl-block-${numHex}`, 'utf8'));
  const padTopicAddr = (addr: string): string => `0x${addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  const padTopicUint = (val: bigint | number): string => `0x${BigInt(val).toString(16).padStart(64, '0')}`;
  const handle = (method: string, params: readonly unknown[]): unknown => {
    const blockSec = Math.floor(Date.now() / 1000);
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_blockNumber') return `0x${devFlBlockNum.toString(16)}`;
    if (method === 'eth_getBlockByNumber') {
      const tag = String(params[0] ?? 'latest');
      const fullTxs = params[1] === true;
      const numVal = tag === 'finalized'
        ? Math.max(1, devFlBlockNum)
        : (tag.startsWith('0x') ? Number(BigInt(tag)) : devFlBlockNum);
      const numHex = `0x${numVal.toString(16)}`;
      const parentHex = `0x${Math.max(0, numVal - 1).toString(16)}`;
      const txs = fullTxs
        ? [...devFlReceipts.entries()]
            .filter(([, rec]) => rec.blockNumber === numHex)
            .map(([hash, rec]) => ({ hash, from: rec.from, nonce: `0x${Math.max(0, (devFlNonces.get(rec.from) ?? 1) - 1).toString(16)}` }))
        : [];
      return {
        number: numHex,
        timestamp: `0x${blockSec.toString(16)}`,
        baseFeePerGas: '0x3b9aca00',
        hash: blockHashFor(numHex),
        parentHash: blockHashFor(parentHex),
        transactions: txs,
      };
    }
    if (method === 'eth_getBlockReceipts') {
      const tag = String(params[0] ?? 'latest');
      const numHex = tag.startsWith('0x') ? tag : `0x${devFlBlockNum.toString(16)}`;
      return [...devFlReceipts.entries()]
        .filter(([, rec]) => rec.blockNumber === numHex)
        .map(([hash, rec]) => ({
          transactionHash: hash,
          from: rec.from,
          to: rec.to,
          status: '0x1',
          blockNumber: rec.blockNumber,
          blockHash: rec.blockHash,
          gasUsed: '0x9a420',
          effectiveGasPrice: '0x77359400',
          logs: rec.logs,
        }));
    }
    if (method === 'eth_getCode') {
      const addr = String(params[0] ?? '').toLowerCase();
      return devFlVaults.has(addr) ? DEV_FL_RUNTIME_CODE : '0x';
    }
    if (method === 'eth_getBalance') {
      const addr = String(params[0] ?? '').toLowerCase();
      return devFlVaults.has(addr) ? '0x0' : `0x${(280_000_000_000_000_000n).toString(16)}`;
    }
    if (method === 'eth_getTransactionCount') {
      const addr = String(params[0] ?? '').toLowerCase();
      return `0x${(devFlNonces.get(addr) ?? 0).toString(16)}`;
    }
    if (method === 'eth_maxPriorityFeePerGas') return '0x77359400';
    if (method === 'eth_estimateGas') {
      const txObj = params[0] as { to?: string | null; data?: string } | undefined;
      if (txObj?.data?.toLowerCase().startsWith(FL_SEL_EMG_PAUSE)) return '0x15f90';
      return '0xb71b0';
    }
    if (method === 'eth_sendRawTransaction') {
      const rawTx = String(params[0] ?? '');
      const parsed = Transaction.from(rawTx);
      const txHash = (parsed.hash ?? keccak256(rawTx)).toLowerCase();
      if (devFlReceipts.has(txHash)) return txHash;
      const fromAddr = (parsed.from ?? DEV_FL_OPERATOR_ADDR).toLowerCase();
      const dataHex = (parsed.data ?? '0x').toLowerCase();
      const targetAddr = (parsed.to ?? '').toLowerCase();
      const target = devFlVaults.get(targetAddr);
      const sel = dataHex.slice(0, 10);
      const logs: { address: string; topics: string[]; data: string }[] = [];
      if (target) {
        if (sel === FL_SEL_EMG_PAUSE) {
          target.paused = true;
        } else if (sel === FL_SEL_EXEC_LOOP) {
          const [eq, flash, minOut, router] = coder.decode(
            ['uint256', 'uint256', 'uint256', 'address', 'bytes', 'uint256'],
            `0x${dataHex.slice(10)}`,
          );
          const eqBig = BigInt(eq);
          const flashBig = BigInt(flash);
          const outBig = BigInt(minOut);
          const budgetBefore = target.remainingEquityBudget;
          const addedShares = flashBig * 1_000_000n;
          target.loanBalance = target.loanBalance > eqBig ? target.loanBalance - eqBig : 0n;
          target.remainingEquityBudget = target.remainingEquityBudget > eqBig ? target.remainingEquityBudget - eqBig : 0n;
          target.debt += flashBig;
          target.borrowShares += addedShares;
          target.collateral += outBig;
          const morphoAddr = APYX_CONTRACTS.morphoBlue.toLowerCase();
          logs.push(
            {
              address: targetAddr,
              topics: [MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC],
              data: coder.encode(['uint256', 'uint256'], [budgetBefore, target.remainingEquityBudget]),
            },
            {
              address: morphoAddr,
              topics: [DEV_MORPHO_SUPPLY_COL_TOPIC, DEV_FL_MARKET_ID, padTopicAddr(targetAddr), padTopicAddr(targetAddr)],
              data: coder.encode(['uint256'], [outBig]),
            },
            ...(flashBig > 0n ? [{
              address: morphoAddr,
              topics: [DEV_MORPHO_BORROW_TOPIC, DEV_FL_MARKET_ID, padTopicAddr(targetAddr), padTopicAddr(targetAddr)],
              data: coder.encode(['address', 'uint256', 'uint256'], [targetAddr, flashBig, addedShares]),
            }] : []),
            {
              address: targetAddr,
              topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padTopicAddr(fromAddr), padTopicUint(1), padTopicAddr(String(router))],
              data: coder.encode(['uint256', 'uint256'], [outBig, flashBig]),
            },
          );
        } else if (sel === FL_SEL_EXEC_DELOOP) {
          const [repayShares, withdrawCol, minLoanOut, router] = coder.decode(
            ['uint256', 'uint256', 'uint256', 'address', 'bytes', 'uint256'],
            `0x${dataHex.slice(10)}`,
          );
          const wCol = BigInt(withdrawCol);
          const rSh = BigInt(repayShares);
          const loanOut = BigInt(minLoanOut) > 0n ? BigInt(minLoanOut) : 1_200n * 10n ** 6n;
          target.collateral = target.collateral > wCol ? target.collateral - wCol : 0n;
          let repaidAssets = 0n;
          let actualRepaidShares = 0n;
          if (rSh > 0n) {
            if (rSh >= target.borrowShares) {
              repaidAssets = target.debt;
              actualRepaidShares = target.borrowShares;
              target.borrowShares = 0n;
              target.debt = 0n;
            } else {
              repaidAssets = (target.debt * rSh) / target.borrowShares;
              actualRepaidShares = rSh;
              target.borrowShares -= rSh;
              target.debt = target.debt > repaidAssets ? target.debt - repaidAssets : 0n;
            }
          }
          if (loanOut > repaidAssets) {
            target.loanBalance += loanOut - repaidAssets;
          } else if (repaidAssets > loanOut) {
            const deficit = repaidAssets - loanOut;
            target.loanBalance = target.loanBalance > deficit ? target.loanBalance - deficit : 0n;
          }
          const morphoAddr = APYX_CONTRACTS.morphoBlue.toLowerCase();
          logs.push(
            {
              address: morphoAddr,
              topics: [DEV_MORPHO_WITHDRAW_COL_TOPIC, DEV_FL_MARKET_ID, padTopicAddr(targetAddr), padTopicAddr(targetAddr)],
              data: coder.encode(['address', 'uint256'], [targetAddr, wCol]),
            },
            {
              address: targetAddr,
              topics: [DEV_COLLATERAL_SALE_SETTLED_TOPIC],
              data: coder.encode(['uint256', 'uint256'], [wCol, wCol]),
            },
            ...(repaidAssets > 0n ? [{
              address: morphoAddr,
              topics: [DEV_MORPHO_REPAY_TOPIC, DEV_FL_MARKET_ID, padTopicAddr(targetAddr), padTopicAddr(targetAddr)],
              data: coder.encode(['uint256', 'uint256'], [repaidAssets, actualRepaidShares]),
            }] : []),
            {
              address: targetAddr,
              topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padTopicAddr(fromAddr), padTopicUint(2), padTopicAddr(String(router))],
              data: coder.encode(['uint256', 'uint256'], [repaidAssets, loanOut]),
            },
          );
        }
      }
      devFlBlockNum += 1;
      devFlNonces.set(fromAddr, Math.max(devFlNonces.get(fromAddr) ?? 0, parsed.nonce + 1));
      const bHex = `0x${devFlBlockNum.toString(16)}`;
      devFlReceipts.set(txHash, { blockNumber: bHex, blockHash: blockHashFor(bHex), from: fromAddr, to: targetAddr, logs });
      return txHash;
    }
    if (method === 'eth_getTransactionReceipt') {
      const hash = String(params[0] ?? '').toLowerCase();
      const rec = devFlReceipts.get(hash);
      if (!rec) return null;
      return {
        transactionHash: hash,
        from: rec.from,
        to: rec.to,
        status: '0x1',
        blockNumber: rec.blockNumber,
        blockHash: rec.blockHash,
        gasUsed: '0x9a420',
        effectiveGasPrice: '0x77359400',
        logs: rec.logs,
      };
    }
    if (method === 'eth_call') {
      const callObj = params[0] as { from?: string; to: string; data: string };
      const to = callObj.to.toLowerCase();
      const from = (callObj.from ?? '').toLowerCase();
      const sel = callObj.data.slice(0, 10).toLowerCase();

      if (to === APYX_CONTRACTS.multicall3.toLowerCase() && sel === ABI_SELECTORS.aggregate3) {
        const [calls] = coder.decode(['tuple(address target,bool allowFailure,bytes callData)[]'], `0x${callObj.data.slice(10)}`);
        const out = (calls as { target: string; allowFailure: boolean; callData: string }[]).map(c => {
          const t = c.target.toLowerCase();
          const d = c.callData.toLowerCase();
          const s = d.slice(0, 10);
          try {
            if (t === APYX_CONTRACTS.multicall3.toLowerCase() && s === ABI_SELECTORS.getEthBalance) {
              const [addr] = coder.decode(['address'], `0x${d.slice(10)}`);
              const wei = devFlVaults.has(String(addr).toLowerCase()) ? 0n : 280_000_000_000_000_000n;
              return { success: true, returnData: coder.encode(['uint256'], [wei]) };
            }
            if (t === APYX_CONTRACTS.apxUsd.toLowerCase() && s === ABI_SELECTORS.balanceOf) {
              const [addr] = coder.decode(['address'], `0x${d.slice(10)}`);
              const v = devFlVaults.get(String(addr).toLowerCase());
              return { success: true, returnData: coder.encode(['uint256'], [v?.apxBalance ?? 0n]) };
            }
            if (t === APYX_CONTRACTS.apyUsd.toLowerCase() && s === ABI_SELECTORS.convertToAssets) {
              return { success: true, returnData: coder.encode(['uint256'], [1_469_600_000_000_000_000n]) };
            }
            if (t === APYX_CONTRACTS.crOracle.toLowerCase() && s === ABI_SELECTORS.latestRoundData) {
              return {
                success: true,
                returnData: coder.encode(
                  ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
                  [1n, 88_841_400n, BigInt(DEV_CR_UPDATED_AT_SEC - 60), BigInt(DEV_CR_UPDATED_AT_SEC), 1n],
                ),
              };
            }
            return { success: false, returnData: '0x' };
          } catch {
            return { success: false, returnData: '0x' };
          }
        });
        return coder.encode(['tuple(bool success,bytes returnData)[]'], [out]);
      }

      const flVault = devFlVaults.get(to);
      if (flVault) {
        if (sel === FL_SEL_GET_STATE || sel === FL_SEL_GET_POS_STATE || sel === FL_SEL_IS_ROUTER_ALLOWED) {
          const isAuthorized = Boolean(from) && (
            from === flVault.owner.toLowerCase()
            || (flVault.operator.toLowerCase() !== DEV_ZERO_ADDR && from === flVault.operator.toLowerCase())
          );
          if (!isAuthorized) {
            throw new RpcError(3, 'execution reverted: NotAuthorized', MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR);
          }
        }
        if (sel === FL_SEL_GET_STATE) {
          const g = flVault.guard;
          return coder.encode(
            [
              'address', 'address', 'address', 'bool',
              'address', 'bytes32', 'address', 'address', 'uint8', 'uint8', 'uint256',
              'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool',
            ],
            [
              flVault.owner, flVault.pendingOwner, flVault.operator, flVault.paused,
              APYX_CONTRACTS.morphoBlue, DEV_FL_MARKET_ID, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, APYX_MORPHO_MARKET_PARAMS.lltv,
              g.maxBuyPrice, g.minSellPrice, g.emergencyMinSellPrice, g.maxLtvBps, g.emergencyLtvBps, g.maxTotalDebt,
              g.maxDebtIncreasePerTx, g.maxEquityPerTx, g.maxEquityTopUpPerTx,
              flVault.remainingEquityBudget, g.maxBribeWei, g.allowOperatorDeLoop,
            ],
          );
        }
        if (sel === FL_SEL_GET_POS_STATE) {
          const oraclePrice24 = 1_305_600_000_000_000_000_000_000n; // $1.3056e24
          const colUsd6 = (flVault.collateral * oraclePrice24) / (10n ** 36n);
          const ltvBps = colUsd6 > 0n ? (flVault.debt * 10_000n) / colUsd6 : 0n;
          const hf1e4 = flVault.debt > 0n && ltvBps > 0n ? (8_600n * 10_000n) / ltvBps : 0n;
          return coder.encode(
            ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256'],
            [
              flVault.collateral, flVault.borrowShares, flVault.debt,
              oraclePrice24, ltvBps, hf1e4,
              flVault.loanBalance, flVault.collateralBalance, 3_520_000n * 10n ** 6n,
            ],
          );
        }
        if (sel === FL_SEL_IS_ROUTER_ALLOWED) {
          const [routerRaw] = coder.decode(['address'], `0x${callObj.data.slice(10)}`);
          const r = String(routerRaw).toLowerCase();
          const allowed = r === FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase()
            ? flVault.paraswapAllowed
            : r === FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase()
              ? flVault.pendleAllowed
              : r === APYX_CONTRACTS.curveRouterNg.toLowerCase()
                ? flVault.curveNgAllowed
                : false;
          return coder.encode(['bool'], [allowed]);
        }
        if (sel === FL_SEL_EXEC_LOOP || sel === FL_SEL_EXEC_DELOOP || sel === FL_SEL_EMG_PAUSE) {
          return '0x';
        }
      }
      if (to === UNLOCK_ADDR_LOWER) {
        const tokenId = BigInt(`0x${callObj.data.slice(10, 74)}`).toString();
        const entry = devFlUnlocks.get(tokenId) ?? {
          owner: DEV_FL_OWNER_ADDR,
          apyShares: 250n * 10n ** 18n,
          netApxAssets: 367_000_000_000_000_000_000n,
          feeInAssets: 367_000_000_000_000_000n,
          createdAtSec: Math.floor((now - 6 * 86_400_000) / 1000),
          claimableAtSec: Math.floor((now - 3 * 86_400_000) / 1000),
          previewAssets: 359_200_000_000_000_000_000n,
        };
        if (sel === UNLOCK_SEL_OWNER_OF) return coder.encode(['address'], [entry.owner]);
        if (sel === UNLOCK_SEL_GET_RECEIPT) {
          return coder.encode(
            ['uint256', 'uint256', 'uint256', 'uint256'],
            [entry.netApxAssets, entry.feeInAssets, BigInt(entry.createdAtSec), BigInt(entry.claimableAtSec)],
          );
        }
        if (sel === UNLOCK_SEL_PREVIEW_CLAIM) return coder.encode(['uint256'], [entry.previewAssets]);
        if (sel === UNLOCK_SEL_IS_CLAIMABLE) return coder.encode(['bool'], [blockSec >= entry.claimableAtSec]);
      }
    }
    return '0x0';
  };
  return {
    async request(method, params) { return handle(method, params); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        try {
          return { ok: true as const, result: handle(c.method, c.params) };
        } catch (err) {
          const rpcErr = err instanceof RpcError ? err : new RpcError(-32000, err instanceof Error ? err.message : 'RPC error', undefined);
          return { ok: false as const, error: rpcErr };
        }
      });
    },
  };
};

// 离线三路比价（ParaSwap V6.2 / Pendle V4 / Direct）与多 Builder 私有通道模拟
const devDirectQuote: DirectQuoteProvider = async (direction, amountInRaw) => {
  if (direction === 'open') {
    // 1 USDC -> ~0.831 apyUSD（约 $1.203/apyUSD）
    const expectedOutRaw = (amountInRaw * 831_200_000_000_000n) / 1_000n;
    return { expectedOutRaw, directSubpath: 'curve_plus_deposit', estimatedGas: 520_000n, routeSummary: 'Curve apxUSD/USDC + apyUSD.deposit()' };
  }
  // 平仓直走 Curve（1 apyUSD -> ~1.295 USDC，扣减默认 0.8% 滑点后仍满足默认 $1.28 minSellPrice 护栏）
  const expectedOutRaw = (amountInRaw * 1_295_000n) / (10n ** 18n);
  return { expectedOutRaw, directSubpath: 'curve_2hop', estimatedGas: 540_000n, routeSummary: 'Curve apyUSD/apxUSD -> Curve apxUSD/USDC' };
};

const devFlashLoopFetch: FetchLike = async (url, init) => {
  const urlStr = String(url);
  const mkJson = (obj: unknown, status = 200): Response => new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
  // ParaSwap V6.2
  if (urlStr.includes('api.paraswap.io/prices')) {
    const u = new URL(urlStr);
    const amt = BigInt(u.searchParams.get('amount') ?? '1000000');
    const isOpen = u.searchParams.get('srcToken')?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase();
    // 开仓 ParaSwap 略优 (~0.8345 apy/USDC)；平仓 ~1.2920 USDC/apy（略逊于 Pendle）
    const destAmount = isOpen
      ? ((amt * 834_500_000_000_000n) / 1_000n).toString()
      : ((amt * 1_292_000n) / (10n ** 18n)).toString();
    return mkJson({
      priceRoute: {
        srcToken: u.searchParams.get('srcToken'),
        destToken: u.searchParams.get('destToken'),
        srcAmount: amt.toString(),
        destAmount,
        gasCost: '710000',
        contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
        tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
        bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV2+UniswapV3' }] }] }],
      },
    });
  }
  if (urlStr.includes('api.paraswap.io/transactions')) {
    return mkJson({
      to: FLASH_LOOP_CONTRACTS.paraswapV62,
      value: '0',
      data: '0x1234567800000000000000000000000000000000000000000000000000000000',
      gas: '710000',
    });
  }
  // Pendle Router V4（平仓强主力，显著优于 Direct 与 ParaSwap）
  if (urlStr.includes('api-v2.pendle.finance')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { inputs?: { token?: string; amount?: string }[] };
    const first = body.inputs?.[0];
    const amt = BigInt(first?.amount ?? '1000000');
    const isOpen = first?.token?.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase();
    const outAmt = isOpen
      ? ((amt * 833_100_000_000_000n) / 1_000n).toString()
      : ((amt * 1_298_000n) / (10n ** 18n)).toString();
    return mkJson({
      routes: [{
        contractParamInfo: { method: 'swapExactTokenForToken' },
        tx: {
          to: FLASH_LOOP_CONTRACTS.pendleV4,
          value: '0',
          data: '0xabcdef0100000000000000000000000000000000000000000000000000000000',
          gas: '780000',
        },
        outputs: [{ amount: outAmt }],
        data: { priceImpact: -0.0018 },
      }],
    }, 201);
  }
  // 私有 Builder / Relay 扇出
  if (urlStr.includes('titanbuilder') || urlStr.includes('beaverbuild') || urlStr.includes('flashbots')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string; params?: unknown[] };
    const rpc = devFlRpc();
    if (body.method === 'eth_sendBundle') {
      const p0 = body.params?.[0] as { txs?: string[] } | undefined;
      const rawTx = p0?.txs?.[0];
      if (rawTx && urlStr.includes('titanbuilder')) {
        await rpc.request('eth_sendRawTransaction', [rawTx]);
      }
      return mkJson({ jsonrpc: '2.0', id: body.id ?? 1, result: { bundleHash: `0x${'ee'.repeat(32)}` } });
    }
    if (body.method === 'eth_sendPrivateRawTransaction') {
      const rawTx = String(body.params?.[0] ?? '');
      if (rawTx && urlStr.includes('titanbuilder')) {
        await rpc.request('eth_sendRawTransaction', [rawTx]);
      }
      return mkJson({ jsonrpc: '2.0', id: body.id ?? 1, result: `0x${'ff'.repeat(32)}` });
    }
    return mkJson({ jsonrpc: '2.0', id: body.id ?? 1, result: true });
  }
  return mkJson({ error: 'offline mock rejected external fetch' }, 404);
};

const apyxFlashLoop = new ApyxFlashLoopEngine({
  dataDir: dir,
  getMonitorSnapshot: () => feed.view({ touch: false }),
  binance: devBinance,
  binanceBinding: devBnBinding,
  l205Coordinator: devL205Coordinator,
  otherWallets: () => [DEV_VAULT_ADDR, DEV_OPERATOR_ADDR],
  createRpcClient: () => devFlRpc(),
  fetchImpl: devFlashLoopFetch,
  directQuote: devDirectQuote,
  getEthPriceUsd: () => 2_850,
  log: () => {},
});

// 预置 1 笔活动循环贷持仓、1 笔已平仓历史、2 笔单块 Builder 回执与 2 枚 UnlockReceipt 凭证
const flPos1Id = '33333333-3333-4333-8333-333333333333';
const flPos2Id = '44444444-4444-4444-8444-444444444444';
apyxFlashLoop.store.tx(() => {
  apyxFlashLoop.store.insertPosition({
    id: flPos1Id,
    mode: 'live',
    status: 'hedged',
    vaultAddress: DEV_FL_VAULT_ADDR,
    equityUsdc: 2_000,
    debtUsdc: 3_620,
    collateralApy: 4_320,
    equityUsdcRaw: (2_000n * 10n ** 6n).toString(),
    debtUsdcRaw: (3_620n * 10n ** 6n).toString(),
    collateralApyRaw: (4_320n * 10n ** 18n).toString(),
    borrowSharesRaw: (3_620n * 10n ** 12n).toString(),
    closedCollateralApyRaw: '0',
    repaidDebtUsdcRaw: '0',
    entryPriceUsdc: 1.2015,
    entryAnchorCr: 0.8752,
    entryVaultRate: 1.4696,
    entryVaultRate18: '1469600000000000000',
    routerUsed: 'paraswap',
    openTxHash: `0x${'a1'.repeat(32)}`,
    closeTxHash: null,
    hedgeSymbol: 'STRCUSDT',
    hedgeRatio: 0.8,
    targetHedgeQty: '51.4',
    hedgeQty: '51.4',
    unwoundHedgeQty: '0',
    hedgeAvgPrice: '85.42',
    unwindAvgPrice: null,
    hedgeFeeUsdc: 1.97,
    realizedPnlUsdc: null,
    attentionReason: null,
    binanceAccountKey: devBnAccountKey,
    marketKey: 'apyusd-usdc',
    marketId: DEV_FL_MARKET_ID,
    createdAt: now - 3 * 3_600_000,
    updatedAt: now - 3 * 3_600_000,
    closedAt: null,
  });
  apyxFlashLoop.store.insertPosition({
    id: flPos2Id,
    mode: 'live',
    status: 'closed',
    vaultAddress: DEV_FL_VAULT_ADDR,
    equityUsdc: 2_000,
    debtUsdc: 3_400,
    collateralApy: 4_180,
    equityUsdcRaw: (2_000n * 10n ** 6n).toString(),
    debtUsdcRaw: (3_400n * 10n ** 6n).toString(),
    collateralApyRaw: (4_180n * 10n ** 18n).toString(),
    borrowSharesRaw: (3_400n * 10n ** 12n).toString(),
    closedCollateralApyRaw: (4_180n * 10n ** 18n).toString(),
    repaidDebtUsdcRaw: (3_400n * 10n ** 6n).toString(),
    entryPriceUsdc: 1.184,
    entryAnchorCr: 0.872,
    entryVaultRate: 1.4696,
    entryVaultRate18: '1469600000000000000',
    routerUsed: 'paraswap',
    openTxHash: `0x${'b1'.repeat(32)}`,
    closeTxHash: `0x${'b2'.repeat(32)}`,
    hedgeSymbol: 'STRCUSDT',
    hedgeRatio: 0.8,
    targetHedgeQty: '49.8',
    hedgeQty: '49.8',
    unwoundHedgeQty: '49.8',
    hedgeAvgPrice: '86.20',
    unwindAvgPrice: '85.90',
    hedgeFeeUsdc: 3.85,
    realizedPnlUsdc: 248.65,
    attentionReason: null,
    binanceAccountKey: devBnAccountKey,
    marketKey: 'apyusd-usdc',
    marketId: DEV_FL_MARKET_ID,
    createdAt: now - 26 * 3_600_000,
    updatedAt: now - 11 * 3_600_000,
    closedAt: now - 11 * 3_600_000,
  });
  apyxFlashLoop.store.insertTx({
    id: '55555555-5555-4555-8555-555555555555',
    kind: 'open',
    mode: 'live',
    positionId: flPos1Id,
    status: 'confirmed',
    finalityState: 'finalized',
    finalizedBlockHash: `0x${'c1'.repeat(32)}`,
    txHash: `0x${'a1'.repeat(32)}`,
    nonce: 3,
    targetBlock: 25_000_098,
    blockNumber: 25_000_098,
    blockHash: `0x${'c1'.repeat(32)}`,
    submitMode: 'bundle',
    routerMode: 'paraswap',
    builderSummaryJson: JSON.stringify([
      {
        endpointLabel: 'rpc.titanbuilder.xyz',
        method: 'eth_sendBundle',
        targetBlockNumber: 25_000_098,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: `0x${'e1'.repeat(32)}`,
        txHash: null,
        latencyMs: 92,
        error: null,
      },
      {
        endpointLabel: 'rpc.beaverbuild.org',
        method: 'eth_sendBundle',
        targetBlockNumber: 25_000_098,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: `0x${'e2'.repeat(32)}`,
        txHash: null,
        latencyMs: 118,
        error: null,
      },
      {
        endpointLabel: 'relay.flashbots.net',
        method: 'eth_sendBundle',
        targetBlockNumber: 25_000_098,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: `0x${'e3'.repeat(32)}`,
        txHash: null,
        latencyMs: 145,
        error: null,
      },
    ]),
    gasUsed: '698420',
    effectiveGasPriceWei: '12500000000',
    feeEth: 0.00873,
    equityUsdc: 2_000,
    debtDeltaUsdc: 3_620,
    apyDelta: 4_320,
    walletAddress: DEV_FL_VAULT_ADDR,
    operatorAddress: DEV_FL_OPERATOR_ADDR,
    deadlineBlock: 25_000_100,
    contextJson: null,
    error: null,
    createdAt: now - 3 * 3_600_000,
    updatedAt: now - 3 * 3_600_000,
  });
  apyxFlashLoop.store.insertTx({
    id: '66666666-6666-4666-8666-666666666666',
    kind: 'deloop',
    mode: 'live',
    positionId: flPos2Id,
    status: 'confirmed',
    finalityState: 'finalized',
    finalizedBlockHash: `0x${'c2'.repeat(32)}`,
    txHash: `0x${'b2'.repeat(32)}`,
    nonce: 2,
    targetBlock: 24_997_402,
    blockNumber: 24_997_402,
    blockHash: `0x${'c2'.repeat(32)}`,
    submitMode: 'bundle',
    routerMode: 'pendle',
    builderSummaryJson: JSON.stringify([
      {
        endpointLabel: 'rpc.titanbuilder.xyz',
        method: 'eth_sendBundle',
        targetBlockNumber: 24_997_402,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: `0x${'d1'.repeat(32)}`,
        txHash: null,
        latencyMs: 88,
        error: null,
      },
      {
        endpointLabel: 'rpc.beaverbuild.org',
        method: 'eth_sendBundle',
        targetBlockNumber: 24_997_402,
        accepted: true,
        disposition: 'accepted',
        httpStatus: 200,
        bundleHash: `0x${'d2'.repeat(32)}`,
        txHash: null,
        latencyMs: 124,
        error: null,
      },
      {
        endpointLabel: 'relay.flashbots.net',
        method: 'eth_sendBundle',
        targetBlockNumber: 24_997_402,
        accepted: false,
        disposition: 'unknown',
        httpStatus: 503,
        bundleHash: null,
        txHash: null,
        latencyMs: 410,
        error: 'relay_timeout',
      },
    ]),
    gasUsed: '762110',
    effectiveGasPriceWei: '11200000000',
    feeEth: 0.00854,
    equityUsdc: null,
    debtDeltaUsdc: -3_400,
    apyDelta: -4_180,
    walletAddress: DEV_FL_VAULT_ADDR,
    operatorAddress: DEV_FL_OPERATOR_ADDR,
    deadlineBlock: 24_997_404,
    contextJson: null,
    error: null,
    createdAt: now - 11 * 3_600_000,
    updatedAt: now - 11 * 3_600_000,
  });
  apyxFlashLoop.store.upsertUnlock({
    tokenId: '42',
    vaultAddress: DEV_FL_VAULT_ADDR,
    apyShares: (320n * 10n ** 18n).toString(),
    netApxAssets: '469800000000000000000',
    feeInAssets: '470000000000000000',
    previewClaimAssets: '459100000000000000000',
    createdAt: now - 5 * 86_400_000,
    claimableAt: now - 2 * 86_400_000,
    isClaimable: true,
    status: 'claimable',
    claimTxHash: null,
    updatedAt: now - 60_000,
  });
  apyxFlashLoop.store.upsertUnlock({
    tokenId: '43',
    vaultAddress: DEV_FL_VAULT_ADDR,
    apyShares: (180n * 10n ** 18n).toString(),
    netApxAssets: '264200000000000000000',
    feeInAssets: '264000000000000000',
    previewClaimAssets: '257300000000000000000',
    createdAt: now - 1 * 86_400_000,
    claimableAt: now + 2 * 86_400_000,
    isClaimable: false,
    status: 'locked',
    claimTxHash: null,
    updatedAt: now - 60_000,
  });
});

if (!values.unconfigured) {
  await apyxFlashLoop.setupWallet({
    vaultAddress: DEV_FL_VAULT_ADDR,
    operatorPrivateKey: DEV_FL_OPERATOR_PK,
    expectedOwner: DEV_FL_OWNER_ADDR,
    expectedCodeHash: DEV_FL_EXPECTED_CODE_HASH,
    marketId: DEV_FL_MARKET_ID,
  });
  await apyxFlashLoop.recoverOnBoot(new AbortController().signal);
}
await apyxFlashLoop.maintenanceTick();

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [apyxHttp({
      view: opts => feed.view(opts),
      history: r => feed.history(r),
      refresh: s => feed.refreshNow(s),
      resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
      resetApxSupplyBaseline: () => feed.resetApxSupplyBaseline(),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
      exec: apyxExec,
      flashLoop: apyxFlashLoop,
    })],
    flags: { apyx: true },
  }),
  tradeRequests: { apyx: apyxTradeRequests(apyxExec, apyxFlashLoop) },
  startedMessage: `Apyx 监控、CoW Vault 与 apyUSD 循环贷预览（替身数据）已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context), apyxExec.loop(context), apyxFlashLoop.loop(context)],
  onStopping: () => { feed.shutdown(); apyxExec.shutdown(); apyxFlashLoop.shutdown(); },
  onStopped: async () => { await Promise.all([apyxExec.drain(), apyxFlashLoop.drain()]); apyxFlashLoop.close(); feed.close(); apyxStore.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开 Apyx 监控页：${link}#/apyx\n`);
process.stdout.write(`打开 apyUSD 单块循环贷页签：${link}#/apyx/flash-loop\n`);
const sampleProfile = JSON.stringify({
  schemaVersion: 1,
  contractType: 'CowSignerVault',
  chainId: 1,
  vaultAddress: DEV_VAULT_ADDR,
  expectedCodeHash: DEV_EXPECTED_CODE_HASH,
  domainName: DEV_DOMAIN_NAME,
  domainVersion: DEV_DOMAIN_VERSION,
  owner: DEV_OWNER_ADDR,
  operator: DEV_OPERATOR_ADDR,
  quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
  baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
});
const sampleFlProfile = JSON.stringify({
  schemaVersion: 1,
  contractType: 'MorphoLoopVault',
  chainId: 1,
  vaultAddress: DEV_FL_VAULT_ADDR,
  expectedCodeHash: DEV_FL_EXPECTED_CODE_HASH,
  owner: DEV_FL_OWNER_ADDR,
  operator: DEV_FL_OPERATOR_ADDR,
  morpho: APYX_CONTRACTS.morphoBlue.toLowerCase(),
  marketId: DEV_FL_MARKET_ID,
  marketParams: {
    loanToken: APYX_CONTRACTS.usdc.toLowerCase(),
    collateralToken: APYX_CONTRACTS.apyUsd.toLowerCase(),
    oracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle.toLowerCase(),
    irm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm.toLowerCase(),
    lltv: APYX_MORPHO_MARKET_PARAMS.lltv.toString(),
  },
});
if (!values.unconfigured) {
  process.stdout.write(`已预配置离线通用 CoW Vault 金库：${DEV_VAULT_ADDR}（Owner ${DEV_OWNER_ADDR} / Operator ${DEV_OPERATOR_ADDR} / 域 ${DEV_DOMAIN_NAME} v${DEV_DOMAIN_VERSION}）\n`);
  process.stdout.write(`已预配置离线通用循环贷 Vault：${DEV_FL_VAULT_ADDR}（Owner ${DEV_FL_OWNER_ADDR} / Operator ${DEV_FL_OPERATOR_ADDR}）\n`);
}
process.stdout.write(`示例 CoW profile.json：${sampleProfile}\n`);
process.stdout.write(`示例 MorphoLoop profile.json：${sampleFlProfile}\n`);

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
