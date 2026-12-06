// Apyx 独立监控与 Vault 执行页离线替身预览：仅绑定 127.0.0.1，注入逼真历史与脱锚/回退/高利用率/ERC-1271 金库场景，不访问真实外网。
//   pnpm build:web; node scripts/dev-apyx.ts [--port 4739] [--unconfigured]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AbiCoder, getCreateAddress, keccak256, recoverAddress, Transaction } from 'ethers';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import { APYX_CONTRACTS, COW_CONTRACTS, MORPHO_CORE_MARKETS } from '../src/apyx/contracts.ts';
import type { CowClient, CowRemoteOrder } from '../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { apyxHttp, apyxTradeRequests } from '../src/apyx/http.ts';
import { computeCurveTier } from '../src/apyx/model.ts';
import type { MorphoMarketMetrics } from '../src/apyx/model.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import { VAULT_CREATION_CODE, VAULT_RUNTIME_CODE } from '../src/apyx/vault-artifact.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeBumpOrderEpochCall,
  encodeEmergencyPauseCall,
  encodeGetVaultStateCall,
  encodeInvalidateCowOrderCall,
  encodeInvalidateCowOrdersCall,
  encodeIsValidSignatureCall,
  encodeVaultDeploymentData,
} from '../src/apyx/vault-deploy.ts';
import type { AccountBinding, Instrument, Quote } from '../src/contracts.ts';
import type { OrderReport, VenueConnector } from '../src/connector.ts';
import type { RpcCall, RpcClient, RpcOutcome } from '../src/mev/rpc.ts';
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
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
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
        cappedCrUpdatedAt: Date.now() - 5 * 3_600_000,
        strcOracleUsd: 87.1004,
        strcOracleUpdatedAt: Date.now() - 6 * 3_600_000,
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
          borrowAssets: 24_912_000,
          liquidityAssets: 228_000,
          supplyUsd: 25_140_000,
          borrowUsd: 24_912_000,
          liquidityUsd: 228_000,
          utilization: 0.9909,
          borrowApy: 0.368,
          supplyApy: 0.342,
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

// 离线替身 ERC-1271 Vault 合约状态 / CoW / 主网 RPC / Binance 连接器
const DEV_OWNER_ADDR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DEV_ZERO_ADDR = '0x0000000000000000000000000000000000000000';
// 离线演示专用固定占位私钥，严禁用于真实链上资产
const DEV_OPERATOR_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const DEV_OPERATOR_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const DEV_VAULT_ADDR = getCreateAddress({ from: DEV_OPERATOR_ADDR, nonce: 0 }).toLowerCase();
const DEV_CREATION_HASH = keccak256(Buffer.from('offline-apyx-vault-creation'));

const SEL_GET_VAULT_STATE = encodeGetVaultStateCall();
const SEL_EMERGENCY_PAUSE = encodeEmergencyPauseCall();
const SEL_BUMP_EPOCH = encodeBumpOrderEpochCall();
const DUMMY_UID = '0x' + '11'.repeat(56);
const SEL_INVALIDATE_ONE = encodeInvalidateCowOrderCall(DUMMY_UID).slice(0, 10);
const SEL_INVALIDATE_MANY = encodeInvalidateCowOrdersCall([DUMMY_UID]).slice(0, 10);
const SEL_IS_VALID_SIG = encodeIsValidSignatureCall('0x' + '00'.repeat(32), '0x').slice(0, 10);

const devVaultState = {
  owner: DEV_OWNER_ADDR,
  pendingOwner: DEV_ZERO_ADDR,
  operator: DEV_OPERATOR_ADDR,
  paused: false,
  orderEpoch: 1n,
  // 设 ownerMaxBuyPrice = $0.8000，使 -8% 档位（约 $0.8047）直观触发链上护栏拦截，同时 -10% / -12% 正常通过
  guard: {
    ...DEFAULT_VAULT_GUARD_CONFIG,
    ownerMaxBuyPrice: 80_000_000n,
  },
};
const devVaults = new Map<string, typeof devVaultState>();
const invalidatedUids = new Set<string>();
const txReceipts = new Map<string, { blockNumber: string; blockHash: string; from: string; contractAddress: string | null; to: string | null; nonce: number; input: string }>();
const accountNonces = new Map<string, number>();
let devBlockNum = 25_000_000;
const blockHashFor = (numHex: string): string => keccak256(Buffer.from(`dev-block-${numHex}`, 'utf8'));
if (!values.unconfigured) {
  devVaults.set(DEV_VAULT_ADDR, devVaultState);
  accountNonces.set(DEV_OPERATOR_ADDR, 2);
  const height = `0x${devBlockNum.toString(16)}`;
  txReceipts.set(DEV_CREATION_HASH, {
    blockNumber: height, blockHash: blockHashFor(height), from: DEV_OPERATOR_ADDR, contractAddress: DEV_VAULT_ADDR, to: null, nonce: 0,
    input: encodeVaultDeploymentData(DEV_OWNER_ADDR, DEV_OPERATOR_ADDR, devVaultState.guard),
  });
}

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

const coder = AbiCoder.defaultAbiCoder();
const devRpc = (): RpcClient => {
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
        transactions: [...txReceipts].filter(([, tx]) => tx.blockNumber === numHex).map(([hash]) => hash),
      };
    }
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_getCode') {
      const addr = String(params[0] ?? '').toLowerCase();
      return devVaults.has(addr) ? VAULT_RUNTIME_CODE : '0x';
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
      const txObj = params[0] as { to?: string | null; data?: string } | undefined;
      if (txObj && !txObj.to && typeof txObj.data === 'string' && txObj.data.toLowerCase().startsWith(VAULT_CREATION_CODE.toLowerCase())) {
        return '0x34a200';
      }
      return '0x15f90';
    }
    if (method === 'eth_sendRawTransaction') {
      const rawTx = String(params[0] ?? '');
      const parsed = Transaction.from(rawTx);
      const txHash = (parsed.hash ?? keccak256(rawTx)).toLowerCase();
      const fromAddr = (parsed.from ?? DEV_OPERATOR_ADDR).toLowerCase();
      const dataHex = (parsed.data ?? '0x').toLowerCase();
      let contractAddress: string | null = null;
      if (!parsed.to && dataHex.startsWith(VAULT_CREATION_CODE.toLowerCase())) {
        const argHex = `0x${dataHex.slice(VAULT_CREATION_CODE.length)}`;
        const [ownerRaw, operatorRaw, guardRaw] = coder.decode(
          ['address', 'address', 'tuple(uint256,uint256,uint256,uint256,uint16,uint16,bool,uint256,uint16)'],
          argHex,
        );
        contractAddress = getCreateAddress({ from: fromAddr, nonce: parsed.nonce }).toLowerCase();
        devVaults.set(contractAddress, {
          owner: String(ownerRaw).toLowerCase(),
          pendingOwner: DEV_ZERO_ADDR,
          operator: String(operatorRaw).toLowerCase(),
          paused: false,
          orderEpoch: 1n,
          guard: {
            minOracleCr: BigInt(guardRaw[0]),
            maxOracleCr: BigInt(guardRaw[1]),
            maxOracleStaleSec: Number(guardRaw[2]),
            ownerMaxBuyPrice: BigInt(guardRaw[3]),
            minBuyDiscountBps: Number(guardRaw[4]),
            maxOrderDuration: Number(guardRaw[5]),
            allowSellOrders: Boolean(guardRaw[6]),
            ownerMinSellPrice: BigInt(guardRaw[7]),
            minSellCrRatioBps: Number(guardRaw[8]),
          },
        });
      } else {
        const targetVault = devVaults.get((parsed.to ?? '').toLowerCase()) ?? devVaultState;
        const sel = dataHex.slice(0, 10);
        if (sel === SEL_EMERGENCY_PAUSE) {
          if (!targetVault.paused) {
            targetVault.paused = true;
            targetVault.orderEpoch += 1n;
          }
        } else if (sel === SEL_BUMP_EPOCH) {
          targetVault.orderEpoch += 1n;
        } else if (sel === SEL_INVALIDATE_MANY) {
          const uids = coder.decode(['bytes[]'], `0x${dataHex.slice(10)}`)[0] as unknown as string[];
          for (const u of uids) invalidatedUids.add(String(u).toLowerCase());
        } else if (sel === SEL_INVALIDATE_ONE) {
          const uid = String(coder.decode(['bytes'], `0x${dataHex.slice(10)}`)[0]);
          invalidatedUids.add(uid.toLowerCase());
        }
      }
      devBlockNum += 1;
      accountNonces.set(fromAddr, Math.max(accountNonces.get(fromAddr) ?? 0, parsed.nonce + 1));
      const bHex = `0x${devBlockNum.toString(16)}`;
      txReceipts.set(txHash, {
        blockNumber: bHex,
        blockHash: blockHashFor(bHex),
        from: fromAddr,
        contractAddress,
        to: parsed.to, nonce: parsed.nonce, input: dataHex,
      });
      return txHash;
    }
    if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
      const hash = String(params[0] ?? '').toLowerCase();
      const rec = txReceipts.get(hash);
      if (!rec) return null;
      if (method === 'eth_getTransactionByHash') return {
        hash, from: rec.from, to: rec.to, chainId: '0x1', value: '0x0', nonce: `0x${rec.nonce.toString(16)}`,
        input: rec.input, blockNumber: rec.blockNumber, blockHash: rec.blockHash, transactionIndex: '0x0',
      };
      return {
        transactionHash: hash,
        to: rec.to, transactionIndex: '0x0',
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
      const callObj = params[0] as { to: string; data: string };
      const to = callObj.to.toLowerCase();
      const sel = callObj.data.slice(0, 10).toLowerCase();
      if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
        const tag = String(params[1] ?? 'latest');
        const height = tag.startsWith('0x') ? Number(tag) : devBlockNum;
        if (sel === ABI_SELECTORS.getBlockNumber) return coder.encode(['uint256'], [height]);
        if (sel === ABI_SELECTORS.getCurrentBlockTimestamp) return coder.encode(['uint256'], [blockSec - (devBlockNum - height) * 12]);
        if (sel === ABI_SELECTORS.getEthBalance) {
          const [account] = coder.decode(['address'], `0x${callObj.data.slice(10)}`);
          return coder.encode(['uint256'], [handle('eth_getBalance', [account, tag])]);
        }
        if (sel === ABI_SELECTORS.aggregate3) {
          const [calls] = coder.decode(['tuple(address target,bool allowFailure,bytes callData)[]'], `0x${callObj.data.slice(10)}`);
          const results = Array.from(calls as readonly { target: string; allowFailure: boolean; callData: string }[], call => {
            try {
              const result = handle('eth_call', [{ to: call.target, data: call.callData }, tag]);
              if (typeof result !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(result)) throw new Error('离线子调用返回格式无效');
              return [true, result];
            } catch (error) {
              if (!call.allowFailure) throw error;
              return [false, '0x'];
            }
          });
          return coder.encode(['tuple(bool success,bytes returnData)[]'], [results]);
        }
      }
      if (to === '0x0000f90827f1c53a10cb7a02335b175320002935') return blockHashFor(`0x${BigInt(callObj.data).toString(16)}`);
      if (to === '0x0000000000000000000000000000000000000001') {
        const [digest, v, r, s] = coder.decode(['bytes32', 'uint256', 'bytes32', 'bytes32'], callObj.data);
        return coder.encode(['address'], [recoverAddress(digest, { r, s, v: Number(v) })]);
      }
      const matchedVault = devVaults.get(to);
      if (matchedVault) {
        if (sel === SEL_GET_VAULT_STATE) {
          const g = matchedVault.guard;
          return coder.encode(
            ['address', 'address', 'address', 'bool', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint16', 'uint16', 'bool', 'uint256', 'uint16'],
            [
              matchedVault.owner,
              matchedVault.pendingOwner,
              matchedVault.operator,
              matchedVault.paused,
              matchedVault.orderEpoch,
              g.minOracleCr,
              g.maxOracleCr,
              g.maxOracleStaleSec,
              g.ownerMaxBuyPrice,
              g.minBuyDiscountBps,
              g.maxOrderDuration,
              g.allowSellOrders,
              g.ownerMinSellPrice,
              g.minSellCrRatioBps,
            ],
          );
        }
        if (sel === SEL_IS_VALID_SIG) {
          return '0x1626ba7e' + '00'.repeat(28);
        }
      }
      if (to === APYX_CONTRACTS.crOracle.toLowerCase() && sel === ABI_SELECTORS.latestRoundData) {
        const roundId = (1n << 64n) | 791n;
        return coder.encode(
          ['uint80', 'int256', 'uint256', 'uint256', 'uint80'],
          [roundId, 88_841_400n, BigInt(blockSec - 120), BigInt(blockSec - 60), roundId],
        );
      }
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === ABI_SELECTORS.balanceOf) {
        return coder.encode(['uint256'], [15_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === ABI_SELECTORS.balanceOf) {
        return coder.encode(['uint256'], [0n]);
      }
      if (to === APYX_CONTRACTS.usdc.toLowerCase() && sel === ABI_SELECTORS.allowance) {
        return coder.encode(['uint256'], [5_000_000_000n]);
      }
      if (to === APYX_CONTRACTS.apxUsd.toLowerCase() && sel === ABI_SELECTORS.allowance) {
        return coder.encode(['uint256'], [5_000n * 10n ** 18n]);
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
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> { return calls.map(c => ({ ok: true as const, result: handle(c.method, c.params) })); },
  };
};

const devBnBinding: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: 'dev-bn-1001', accountMode: 'standard', credentialVersion: 1 };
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
  async account() { return { venue: 'binance', accountId: devBnBinding.accountId, positionModes: { STRCUSDT: 'one-way' }, positions: [], openOrders: [], receivedAt: Date.now() }; },
  async nativePositions() { return { venue: 'binance', accountId: devBnBinding.accountId, positions: [], receivedAt: Date.now() }; },
  async allOpenOrderSymbols() { return []; },
  async place(_b, o, opts): Promise<OrderReport> {
    opts.beforeSend();
    return { clientOrderId: o.clientOrderId, remoteId: `dev-${Date.now()}`, symbol: o.symbol, side: o.side, quantity: o.quantity, filledQuantity: o.quantity, averagePrice: '85.40', status: 'filled', terminal: true, updatedAt: Date.now() };
  },
  async query() { return null; },
  async cancel(_b, o): Promise<OrderReport> { return { clientOrderId: o.clientOrderId, remoteId: 'dev-c', symbol: o.symbol, side: o.side, quantity: o.quantity, filledQuantity: '0', averagePrice: null, status: 'canceled', terminal: true, updatedAt: Date.now() }; },
};

const apyxExec = new ApyxExecEngine({
  dataDir: dir,
  getMonitorSnapshot: () => feed.view({ touch: false }),
  binance: devBinance,
  binanceBinding: devBnBinding,
  cowClient: devCow,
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
    operatorPrivateKey: DEV_OPERATOR_PK,
    expectedOwner: DEV_OWNER_ADDR,
    creationTxHash: DEV_CREATION_HASH,
  });
  await apyxExec.recoverOnBoot(new AbortController().signal);
}
await apyxExec.tick();

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs', 'transfers'],
  ...demoHttp(executor, {
    modules: [apyxHttp({
      view: opts => feed.view(opts),
      history: r => feed.history(r),
      refresh: s => feed.refreshNow(s),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
      exec: apyxExec,
    })],
    flags: { apyx: true },
  }),
  tradeRequests: { apyx: apyxTradeRequests(apyxExec) },
  startedMessage: `Apyx 监控与 Vault 执行预览（替身数据）已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context), apyxExec.loop(context)],
  onStopping: () => { feed.shutdown(); apyxExec.shutdown(); },
  onStopped: async () => { await apyxExec.drain(); feed.close(); apyxStore.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开 Apyx 监控页：${link}#/apyx\n`);
if (!values.unconfigured) {
  process.stdout.write(`已预配置离线 Vault 金库：${DEV_VAULT_ADDR}（Owner ${DEV_OWNER_ADDR} / Operator ${DEV_OPERATOR_ADDR}）\n`);
}

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
