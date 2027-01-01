// Cap Pendle YT-stcUSD 独立监控页离线替身预览：仅绑定 127.0.0.1，不访问真实外网。
//   pnpm build:web; node scripts/dev-cap-yt.ts [--port 4742] [--empty]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CAP_YT_CAMPAIGN, CAP_YT_MORPHO_CORE_MARKET } from '../src/cap-yt/contracts.ts';
import { CAP_DUMP_BASELINE } from '../src/cap-yt/dump-model.ts';
import { createCapYtFeed } from '../src/cap-yt/feed.ts';
import { capYtHttp } from '../src/cap-yt/http.ts';
import { createCapYtStore } from '../src/cap-yt/store.ts';
import type { CapYtClients } from '../src/cap-yt/clients.ts';
import type { HubPositions } from '../src/asset/positions-types.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4742' },
    empty: { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-cap-yt-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const capStore = createCapYtStore({ dir, log: () => {} });
const now = Date.now();
const W1_ID = '11111111-1111-4111-8111-111111111111';
const W2_ID = '22222222-2222-4222-8222-222222222222';
const W1_ADDR = '0x1111111111111111111111111111111111111a2b';
const W2_ADDR = '0x2222222222222222222222222222222222223c4d';

if (!values.empty) {
  capStore.saveCostBasis(W1_ID, 42_500, now - 3_600_000);
  capStore.saveCostBasis(W2_ID, 6_675, now - 3_600_000);
  capStore.saveManualHedge({
    venue: 'Lighter',
    qty: 120_000,
    entryPriceUsd: 0.0412,
    note: '低费率轻仓补对冲',
  }, now - 7_200_000);
}

const clients: CapYtClients = {
  async fetchInterest(addresses, head, at) {
    return { head, through: head - 60, finalizedBlock: head - 60, finalizedAt: at - 720_000,
      amounts: new Map(addresses.map(a => [a, a === W1_ADDR ? 3_500 : 0])) };
  },
  async fetchOnchainYt(addresses) {
    const balances = new Map<string, number | null>();
    for (const addr of addresses) {
      if (addr === W1_ADDR) balances.set(addr, 1_000_000);
      else if (addr === W2_ADDR) balances.set(addr, 150_000);
      else balances.set(addr, 0);
    }
    return {
      endpointLabel: 'offline-mock-rpc',
      totalSupply: 18_420_000,
      balances,
      blockNumber: CAP_DUMP_BASELINE.anchorBlock + 12,
      blockHash: '0x' + 'a'.repeat(64),
      blockTimestamp: now,
      dumpWallets: [
        { key: 'safe_6b00', capBalance: 62_600_000, ethBalance: 0.012 },
        { key: 'burner_6c40', capBalance: 5_000_000, ethBalance: 0.05 },
        { key: 'burner_27e8', capBalance: 160_000, ethBalance: 0.0498 },
        { key: 'res_0de2', capBalance: 510_000, ethBalance: 0 },
        { key: 'res_3c4b', capBalance: 420_000, ethBalance: 0 },
        { key: 'res_1f53', capBalance: 250_000, ethBalance: 0 },
        { key: 'res_ff7d', capBalance: 220_000, ethBalance: 0 },
        { key: 'res_434d', capBalance: 210_000, ethBalance: 0 },
        { key: 'bithumb_01f9', capBalance: 5_050_000, ethBalance: 0.12 },
        { key: 'upbit_hot', capBalance: 95_200_000, ethBalance: 4.5 },
        { key: 'watch_7a84', capBalance: 14_170_000, ethBalance: 0.0001 },
      ],
      morphoCore: {
        marketId: CAP_YT_MORPHO_CORE_MARKET.marketId,
        label: CAP_YT_MORPHO_CORE_MARKET.label,
        isCore: true,
        listed: false,
        source: 'onchain',
        collateralSymbol: 'PT-stcUSD',
        loanSymbol: 'USDC',
        lltv: 0.86,
        supplyAssets: 1,
        borrowAssets: 0.9,
        liquidityAssets: 0.1,
        supplyUsd: 1,
        borrowUsd: 0.9,
        liquidityUsd: 0.1,
        utilization: 0.9,
        borrowApy: null,
        supplyApy: null,
        oracle: CAP_YT_MORPHO_CORE_MARKET.oracle,
      },
    };
  },
  async fetchMorphoMarkets(onchainCore) {
    return {
      ok: true,
      discoveryComplete: true,
      markets: onchainCore ? [{ ...onchainCore, source: 'onchain_rest', borrowApy: 0.0825, supplyApy: 0.071 }] : [],
      detail: '链上 + Morpho API 1 池',
      error: null,
    };
  },
  async fetchCapCampaign() {
    return {
      asOf: new Date(now - 900_000).toISOString(),
      startMs: CAP_YT_CAMPAIGN.startMs,
      maturityMs: CAP_YT_CAMPAIGN.maturityMs,
      capTotal: 15_000_000,
      ytTotal: 15_970_000,
      holders: 482,
      cumulativeCapAllocated: 1_965_000,
    };
  },
  async fetchCapAccount(address) {
    if (address === W1_ADDR) {
      return {
        asOf: new Date(now - 900_000).toISOString(),
        ytBalance: 1_000_000,
        ytTotal: 15_970_000,
        allocatedShare: 1_000_000 / 15_970_000,
        cumulativeCapAllocated: 148_250,
      };
    }
    // W2 刚买入尚未进入 Cap 整点快照，展示“待入快照”标签
    return {
      asOf: new Date(now - 900_000).toISOString(),
      ytBalance: 0,
      ytTotal: 15_970_000,
      allocatedShare: 0,
      cumulativeCapAllocated: 0,
    };
  },
  async fetchCapTimeseries(range) {
    const count = range === '7d' ? 48 : range === '30d' ? 30 : 45;
    const stepMs = range === '7d' ? 3_600_000 * 3.5 : 86_400_000;
    return Array.from({ length: count }, (_, i) => {
      const ratio = i / Math.max(1, count - 1);
      return {
        at: now - (count - 1 - i) * stepMs,
        ytTotal: Math.round((8_500_000 + ratio * 7_470_000 + Math.sin(i / 4) * 320_000)),
        holders: Math.round(210 + ratio * 272),
        cumulativeCapAllocated: Math.round(350_000 + ratio * 1_615_000),
        ytPriceUsd: null,
        capPriceUsd: null,
        myEffectiveYt: null,
        myAccruedCap: null,
      };
    });
  },
  async fetchPendleMarket() {
    return {
      ytPriceUsd: 0.0445,
      ptPriceUsd: 0.9555,
      syPriceUsd: 1.0012,
      impliedApy: 0.1252,
      underlyingApy: 0.0725,
      liquidityUsd: 4_820_000,
      volume24hUsd: 695_000,
      totalTvlUsd: 18_200_000,
    };
  },
  async fetchCapPriceAndFunding() {
    return {
      capPriceUsd: 0.0392,
      capPriceSource: 'Gate',
      funding: [
        {
          venue: 'Binance',
          symbol: 'CAPUSDT',
          markPriceUsd: 0.03922,
          fundingRatePeriod: 0.000359,
          intervalHours: 4,
          fundingAnnualizedPct: 78.62,
          openInterestUsd: 18_500_000,
          source: 'platform',
          updatedAt: now,
        },
        {
          venue: 'Bybit',
          symbol: 'CAPUSDT',
          markPriceUsd: 0.03921,
          fundingRatePeriod: 0.00005,
          intervalHours: 4,
          fundingAnnualizedPct: 10.95,
          openInterestUsd: 5_620_000,
          source: 'platform',
          updatedAt: now,
        },
        {
          venue: 'OKX',
          symbol: 'CAP-USDT-SWAP',
          markPriceUsd: 0.0392,
          fundingRatePeriod: 0.000314,
          intervalHours: 4,
          fundingAnnualizedPct: 68.77,
          openInterestUsd: 6_180_000,
          source: 'platform',
          updatedAt: now,
        },
        {
          venue: 'Gate',
          symbol: 'CAP_USDT',
          markPriceUsd: 0.0392,
          fundingRatePeriod: -0.000065,
          intervalHours: 4,
          fundingAnnualizedPct: -14.235,
          openInterestUsd: 1_940_000,
          source: 'public',
          updatedAt: now,
        },
        {
          venue: 'Lighter',
          symbol: 'CAP-PERP',
          markPriceUsd: 0.03915,
          fundingRatePeriod: -0.000022,
          intervalHours: 8,
          fundingAnnualizedPct: -2.409,
          openInterestUsd: 880_000,
          source: 'public',
          updatedAt: now,
        },
        {
          venue: 'Variational',
          symbol: 'CAP',
          markPriceUsd: 0.0391,
          fundingRatePeriod: 0.000048,
          intervalHours: 8,
          fundingAnnualizedPct: 5.256,
          openInterestUsd: 520_000,
          source: 'public',
          updatedAt: now,
        },
        {
          venue: 'Bitget',
          symbol: 'CAPUSDT',
          markPriceUsd: 0.03918,
          fundingRatePeriod: 0.000076,
          intervalHours: 4,
          fundingAnnualizedPct: 16.64,
          openInterestUsd: 2_860_000,
          source: 'platform',
          updatedAt: now,
        },
        {
          venue: 'Aster',
          symbol: 'CAPUSDT',
          markPriceUsd: 0.03925,
          fundingRatePeriod: 0.000361,
          intervalHours: 4,
          fundingAnnualizedPct: 79.06,
          openInterestUsd: 112_000,
          source: 'platform',
          updatedAt: now,
        },
      ],
      errors: [],
    };
  },
  async fetchUpbitCapMarket() {
    const bids = Array.from({ length: 30 }, (_, i) => ({
      priceKrw: Number((124 - i * 0.3).toFixed(2)),
      sizeCap: 85_000 + i * 8_000,
    }));
    const asks = Array.from({ length: 30 }, (_, i) => ({
      priceKrw: Number((124.2 + i * 0.3).toFixed(2)),
      sizeCap: 92_000 + i * 7_500,
    }));
    return {
      fetchedAt: now,
      exchangeTimestamp: now,
      krwUsdt: 1475,
      priceKrw: 124.1,
      change24hPct: -1.85,
      volume24hCap: 18_500_000,
      volume24hKrw: 2_295_850_000,
      bestBidKrw: bids[0]!.priceKrw,
      bestAskKrw: asks[0]!.priceKrw,
      levels: 30,
      bids,
      asks,
    };
  },
  async fetchCapTransfers(fromBlock, toBlock) {
    return {
      events: [],
      scannedFromBlock: fromBlock,
      scannedToBlock: toBlock,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'offline-mock-rpc',
    };
  },
};

const feed = createCapYtFeed({
  store: capStore,
  clients,
  alertRobotName: '预览飞书机器人',
  alertNotify: () => true,
  alertSendTest: async () => {},
  readEvmWallets: async () => values.empty
    ? { imported: true, wallets: [] }
    : {
        imported: true,
        wallets: [
          { id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false },
          { id: W2_ID, name: '新增仓位', label: '3c4d', address: W2_ADDR, unreadable: false },
        ],
      },
  readAssetPositions: async (): Promise<HubPositions & { capCash: () => import('../src/cap-yt/cash.ts').CapCashRead }> => ({
    capCash: () => ({ cash: { at: now, from: CAP_YT_CAMPAIGN.startMs, fundingUsd: 17, feesUsd: -5, realizedUsd: 48,
      netUsd: 60, trades: 19, fundingEvents: 22, bnbEstimated: false }, issue: null }),
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    exchanges: values.empty
      ? []
      : [{
          id: 'binance',
          name: 'Binance',
          accounts: [{
            id: 'default',
            name: 'Binance 主账户',
            configured: true,
            revision: '1',
            scopes: [{
              id: 'um',
              label: '普通 USDⓈ-M 合约',
              status: 'live',
              refreshing: false,
              fetchedAt: new Date(now).toISOString(),
              error: null,
              positions: [{
                id: 'pos-cap-1',
                symbol: 'CAPUSDT',
                instrumentId: 'CAPUSDT',
                side: 'short',
                quantity: '380000',
                quantityUnit: 'CAP',
                contractSize: '1',
                entryPrice: '0.0428',
                markPrice: '0.0392',
                notional: '14896',
                unrealizedPnl: '1368',
                leverage: '2',
                liquidationPrice: null,
                priceCurrency: 'USDT',
                notionalCurrency: 'USDT',
                pnlCurrency: 'USDT',
                marginMode: 'cross',
                sourceUpdatedAt: new Date(now).toISOString(),
              }],
            }],
          }],
        }],
  }),
});

await feed.refreshNow();

const run = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [capYtHttp({
      view: opts => feed.view(opts),
      history: (range, sig) => feed.history(range, sig),
      refresh: sig => feed.refreshNow(sig),
      saveCostBasis: feed.saveCostBasis,
      saveManualHedge: input => feed.saveManualHedge(input),
      deleteManualHedge: id => feed.deleteManualHedge(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })],
    flags: { capYt: true, asset: true },
  }),
  startedMessage: `Cap YT 离线预览已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context)],
  onStopping: () => { feed.shutdown(); },
  onStopped: async () => { feed.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开 Cap YT 监控页：${link}#/cap-yt\n`);

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
