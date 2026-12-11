// 币种阶段与见顶见底研判页离线替身预览：仅绑定 127.0.0.1，零外网访问。
//   pnpm build:web; node scripts/dev-token-regime.ts [--port 4743]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { BUILTIN_CEX_SEEDS } from '../src/token-regime/contracts.ts';
import type { TokenRegimeClients } from '../src/token-regime/clients.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4743' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-token-regime-'));
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const now = Date.now();
const trStore = createTokenRegimeStore({ dir, log: () => {} });

const ONDO_ADDR = '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3';
const CAP_ADDR = '0x99991c6aabba5a096f24f250b73580f5179b9999';
const MM_ADDR = '0x111111111111111111111111111111111111abcd';
const BN_HOT = BUILTIN_CEX_SEEDS[0]!.address;
const BN_HOT2 = BUILTIN_CEX_SEEDS[1]!.address;

// 预置多阶段合成样本：ONDO（高位派发预警）、CAP（筑底/轧空温床）
trStore.saveWatchedToken({
  id: 'ondo',
  symbol: 'ONDO',
  displayName: 'Ondo Finance',
  llamaSlug: 'ondo-finance',
  totalSupply: 10_000_000_000,
  notes: '高位大额做市商充所 + OI 骤降样本',
  chains: [{ chainId: 1, tokenAddress: ONDO_ADDR, decimals: 18, blockscoutBaseUrl: null }],
}, now - 86_400_000);

trStore.saveWatchedToken({
  id: 'cap',
  symbol: 'CAP',
  displayName: 'Cap Protocol',
  llamaSlug: 'cap',
  totalSupply: 10_000_000_000,
  notes: '低位深负费率 + 逆势增仓样本',
  chains: [{ chainId: 1, tokenAddress: CAP_ADDR, decimals: 18, blockscoutBaseUrl: null }],
}, now - 86_400_000);

trStore.saveAddressTag({
  chainId: 1,
  address: MM_ADDR,
  tokenId: 'ondo',
  tagType: 'market_maker',
  label: '做市商 A',
  exchangeName: null,
}, now - 3_600_000);

// 预置真外部抛压 vs 假内部解锁事件
trStore.saveUnlockEvent({
  tokenId: 'ondo',
  unlockAt: now + 3 * 86_400_000,
  amountTokens: 15_000_000,
  pctCirculating: 1.85,
  category: 'vc_investor',
  recipientAddress: MM_ADDR,
  note: '早期私募份额释放',
}, now - 3_600_000);

trStore.saveUnlockEvent({
  tokenId: 'ondo',
  unlockAt: now + 5 * 86_400_000,
  amountTokens: 40_000_000,
  pctCirculating: 4.5,
  category: 'ecosystem',
  recipientAddress: null,
  note: '生态基金归属多签（假内部解锁）',
}, now - 3_600_000);

function makeSyntheticBars(tokenId: string, mode: 'distribution' | 'squeeze') {
  const hour = 3_600_000;
  const baseTs = Math.floor(now / hour) * hour;
  const bars = [];
  for (let i = 48; i >= 0; i--) {
    const ts = baseTs - i * hour;
    const progress = (48 - i) / 48;
    const price = mode === 'distribution'
      ? (i > 6 ? 1.15 + progress * 0.72 : 1.84 - (6 - i) * 0.015)
      : (i > 12 ? 0.055 - progress * 0.016 : 0.039 + Math.sin(i) * 0.0005);
    const oiBn = mode === 'distribution'
      ? (i > 4 ? 120_000_000 + progress * 20_000_000 : 138_000_000 * (1 - (5 - i) * 0.045))
      : 45_000_000 + progress * 14_000_000;
    const oiOkx = oiBn * 0.55;
    const fr = mode === 'distribution'
      ? (i > 4 ? 0.00065 : -0.00005)
      : -0.00068;
    for (const [ex, oi] of [['binance', oiBn], ['okx', oiOkx]] as const) {
      bars.push({
        tokenId,
        exchange: ex,
        interval: '1h' as const,
        bucketTs: ts,
        closePrice: Number(price.toFixed(5)),
        oiCoin: Math.round(oi),
        oiUsd: Math.round(oi * price),
        fundingRate8h: fr,
        volumeUsd: 8_500_000,
      });
    }
  }
  return bars;
}

const clients: TokenRegimeClients = {
  async fetchBulkPerpMarkets() {
    return {
      rows: [
        { exchange: 'binance', symbol: 'ONDOUSDT', base: 'ONDO', price: 1.75, change24hPct: -1.4, fundingRate8h: -0.00005, fundingAnnualizedPct: -5.5, oiCoin: 108_000_000, oiUsd: 189_000_000, volume24hUsd: 260_000_000, updatedAt: now },
        { exchange: 'okx', symbol: 'ONDO-USDT-SWAP', base: 'ONDO', price: 1.752, change24hPct: -1.2, fundingRate8h: -0.00004, fundingAnnualizedPct: -4.4, oiCoin: 59_000_000, oiUsd: 103_000_000, volume24hUsd: 110_000_000, updatedAt: now },
        { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', price: 0.0392, change24hPct: 1.1, fundingRate8h: -0.00068, fundingAnnualizedPct: -74.5, oiCoin: 59_000_000, oiUsd: 2_312_800, volume24hUsd: 14_200_000, updatedAt: now },
        { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', price: 0.0391, change24hPct: 0.9, fundingRate8h: -0.00062, fundingAnnualizedPct: -67.9, oiCoin: 32_500_000, oiUsd: 1_270_750, volume24hUsd: 6_800_000, updatedAt: now },
        { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: 0.84, change24hPct: 14.5, fundingRate8h: 0.00072, fundingAnnualizedPct: 78.8, oiCoin: 42_000_000, oiUsd: 35_280_000, volume24hUsd: 88_000_000, updatedAt: now },
        { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: 0.842, change24hPct: 14.8, fundingRate8h: 0.00025, fundingAnnualizedPct: 27.4, oiCoin: 11_000_000, oiUsd: 9_262_000, volume24hUsd: 19_000_000, updatedAt: now },
      ],
      venueStatus: {
        okx: { ok: true, at: now, cooldownUntil: null, error: null },
        bybit: { ok: true, at: now, cooldownUntil: null, error: null },
        gate: { ok: true, at: now, cooldownUntil: null, error: null },
        hyperliquid: { ok: true, at: now, cooldownUntil: null, error: null },
        binance: { ok: true, at: now, cooldownUntil: null, error: null },
      },
    };
  },
  async fetchBinanceOpenInterestBatch() {
    return new Map([['ONDO', 108_000_000], ['CAP', 59_000_000]]);
  },
  async fetchTokenPerpHistory(tokenId, symbol) {
    const mode = symbol === 'ONDO' ? 'distribution' : 'squeeze';
    const bars = makeSyntheticBars(tokenId, mode);
    return [
      { exchange: 'binance', ok: true, bars: bars.filter(b => b.exchange === 'binance'), latestOiCoin: bars.filter(b => b.exchange === 'binance').at(-1)?.oiCoin ?? null, latestFunding8h: mode === 'distribution' ? -0.00005 : -0.00068, error: null },
      { exchange: 'okx', ok: true, bars: bars.filter(b => b.exchange === 'okx'), latestOiCoin: bars.filter(b => b.exchange === 'okx').at(-1)?.oiCoin ?? null, latestFunding8h: mode === 'distribution' ? -0.00004 : -0.00062, error: null },
      { exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: '离线替身：未收录' },
    ];
  },
  async scanErc20Transfers(params) {
    if (params.tokenAddress === ONDO_ADDR) {
      return {
        ok: true,
        events: [
          // 做市商向 Binance 热钱包充所
          { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'aa'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_100, timestamp: now - 1_800_000, fromAddress: MM_ADDR, toAddress: BN_HOT, amountTokens: 280_000 },
          // Binance 内部热钱包归集（必须剔除）
          { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'bb'.repeat(32)}`, logIndex: 2, blockNumber: 22_000_105, timestamp: now - 900_000, fromAddress: BN_HOT, toAddress: BN_HOT2, amountTokens: 600_000 },
        ],
        lastBlock: 22_000_110,
        lastBlockHash: `0x${'cc'.repeat(32)}`,
        reorgDetected: false,
        truncated: false,
        endpointLabel: 'offline-mock-rpc',
        error: null,
      };
    }
    return {
      ok: true,
      events: [
        { chainId: 1, tokenAddress: CAP_ADDR, txHash: `0x${'dd'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_108, timestamp: now - 2_400_000, fromAddress: BN_HOT, toAddress: '0x2222222222222222222222222222222222223333', amountTokens: 3_500_000 },
      ],
      lastBlock: 22_000_110,
      lastBlockHash: `0x${'cc'.repeat(32)}`,
      reorgDetected: false,
      truncated: false,
      endpointLabel: 'offline-mock-rpc',
      error: null,
    };
  },
  async fetchHolders(params) {
    return {
      ok: true,
      sourceMode: params.tokenAddress === ONDO_ADDR ? 'blockscout_v2' : 'rpc_multicall3',
      totalSupply: 10_000_000_000,
      holders: [
        { address: MM_ADDR, balanceTokens: 480_000_000, sharePct: 4.8 },
        { address: BN_HOT, balanceTokens: 310_000_000, sharePct: 3.1 },
        { address: '0x3333333333333333333333333333333333334444', balanceTokens: 215_000_000, sharePct: 2.15 },
      ],
      error: null,
      blockscoutCooldownUntil: null,
    };
  },
  async fetchDexScreenerBatch() {
    const byAddress = new Map();
    byAddress.set(ONDO_ADDR, {
      liquidityUsd: 6_200_000,
      volumeM5: 185_000,
      volumeH1: 2_450_000,
      volumeH6: 11_800_000,
      volumeH24: 38_400_000,
      buysM5: 18,
      sellsM5: 36,
      buysH1: 112,
      sellsH1: 198,
      buysH24: 1820,
      sellsH24: 2650,
      fdvUsd: 17_500_000_000,
      pools: [{
        dexId: 'uniswap',
        pairAddress: '0x9999999999999999999999999999999999991111',
        chainId: 1,
        quoteSymbol: 'WETH',
        priceUsd: 1.75,
        liquidityUsd: 6_200_000,
        volumeM5: 185_000,
        volumeH1: 2_450_000,
        volumeH6: 11_800_000,
        volumeH24: 38_400_000,
        buysM5: 18,
        sellsM5: 36,
        buysH1: 112,
        sellsH1: 198,
        buysH24: 1820,
        sellsH24: 2650,
        fdvUsd: 17_500_000_000,
      }],
    });
    return { byAddress, error: null };
  },
  async fetchLlamaValuation(slug) {
    if (slug === 'ondo-finance') {
      return { ok: true, tvlUsd: 620_000_000, fdvUsd: 17_500_000_000, mcapUsd: 2_500_000_000, source: 'DefiLlama', error: null };
    }
    return { ok: true, tvlUsd: 18_500_000, fdvUsd: 392_000_000, mcapUsd: 82_000_000, source: 'DefiLlama', error: null };
  },
  async searchCandidates(query) {
    const sym = query.trim().toUpperCase();
    return {
      query,
      contracts: [
        {
          chainId: 1,
          chainName: 'ETH',
          tokenAddress: '0x5555555555555555555555555555555555556666',
          symbol: sym,
          name: `${sym} Token`,
          liquidityUsd: 3_400_000,
          priceUsd: 0.84,
          dexId: 'uniswap',
          pairAddress: '0x7777777777777777777777777777777777778888',
          fdvUsd: 840_000_000,
        },
      ],
      protocols: [
        { slug: sym.toLowerCase(), name: `${sym} Protocol`, symbol: sym, tvlUsd: 45_000_000, category: 'DeFi' },
      ],
      errors: [],
    };
  },
  getCooldownSnapshot: () => ({}),
  close: async () => {},
};

const feed = createTokenRegimeFeed({
  dir,
  store: trStore,
  clients,
  alertRobotName: '离线预览飞书机器人',
  alertNotify: () => true,
  alertSendTest: async () => {},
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
    modules: [tokenRegimeHttp({
      state: opts => feed.stateView(opts),
      detail: (id, r, iv, opts) => feed.detailView(id, r, iv, opts),
      search: (q, sig) => feed.searchCandidates(q, sig),
      refresh: (tid, sig) => feed.refreshNow(tid, sig),
      saveWatchedToken: inp => feed.saveWatchedToken(inp),
      deleteWatchedToken: id => feed.deleteWatchedToken(id),
      saveAddressTag: inp => feed.saveAddressTag(inp),
      deleteAddressTag: (cid, addr, tid) => feed.deleteAddressTag(cid, addr, tid),
      saveUnlockEvent: inp => feed.saveUnlockEvent(inp),
      deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })],
    flags: { tokenRegime: true },
  }),
  startedMessage: `币种阶段研判离线预览已启动，数据目录 ${dir}`,
  background: context => [feed.loop(context)],
  onStopping: () => { feed.shutdown(); },
  onStopped: async () => { feed.close(); },
});

let link = '';
for (let i = 0; i < 40 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim(); } catch { await new Promise(r => setTimeout(r, 50)); }
}
process.stdout.write(`登录并打开币种阶段研判页：${link}#/token-regime\n`);

const stop = () => {
  void run.shutdown('signal').finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(0);
  });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
