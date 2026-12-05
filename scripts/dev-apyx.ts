// Apyx 独立监控页离线替身预览：仅绑定 127.0.0.1，注入逼真历史与脱锚/回退/高利用率场景，不访问真实外网。
//   pnpm build:web; node scripts/dev-apyx.ts [--port 4739]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { APYX_CONTRACTS, MORPHO_CORE_MARKETS } from '../src/apyx/contracts.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { apyxHttp } from '../src/apyx/http.ts';
import { computeCurveTier } from '../src/apyx/model.ts';
import type { MorphoMarketMetrics } from '../src/apyx/model.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4739' } } });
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
  // 留出一段 90 分钟断档（测试 SvgPlot 断线）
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

let tick = 0;
const feed = createApyxFeed({
  store: apyxStore,
  enableBackfill: false,
  refreshCooldownMs: 2_000,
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

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs', 'transfers'],
  ...demoHttp(executor, {
    modules: [apyxHttp({ view: opts => feed.view(opts), history: r => feed.history(r), refresh: s => feed.refreshNow(s) })],
    flags: { apyx: true },
  }),
  startedMessage: `Apyx 监控预览（替身数据）已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context)],
  onStopping: () => feed.shutdown(),
  onStopped: () => { feed.close(); apyxStore.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开 Apyx 监控页：${link}#/apyx\n`);

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
