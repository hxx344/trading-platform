import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Interface } from 'ethers';
import {
  countActiveCapYtAlertRules,
  createCapYtAlertEngine,
  DEFAULT_CAP_YT_ALERT_CONFIG,
  parseCapYtAlertConfig,
  parsePersistedCapYtAlertConfig,
  type CapYtAlertConfig,
} from '../src/cap-yt/alerts.ts';
import { createCapYtClients } from '../src/cap-yt/clients.ts';
import {
  CAP_YT_CAMPAIGN,
  CAP_YT_CONTRACTS,
  CAP_YT_DB_FILE,
  CAP_YT_URLS,
} from '../src/cap-yt/contracts.ts';
import {
  createCapDumpTracker,
  parseCapDumpLedgerMeta,
} from '../src/cap-yt/dump-alerts.ts';
import {
  buildCapDumpInventorySummary,
  buildUpbitMarketView,
  CAP_DUMP_BASELINE,
  CAP_DUMP_MAX_CATCHUP_BLOCKS,
  CAP_DUMP_WALLET_META,
  expireDumpMonitorAt,
  type CapDumpUpbitMarketInput,
  type OnchainDumpWalletRead,
} from '../src/cap-yt/dump-model.ts';
import {
  CAP_DUMP_BYBIT_HOT_ADDRESS,
  CAP_DUMP_BYBIT_STAGING_DEPOSITS,
  CAP_DUMP_SAFE_ADDRESS,
  CAP_DUMP_TRACKED_WALLETS,
  CAP_DUMP_UPBIT_COLD_ADDRESS,
  CAP_DUMP_UPBIT_DEPOSITS,
  CAP_DUMP_UPBIT_HOT_ADDRESS,
  sanitizeCapTransferLogs,
  type RawCapTransferLogEvent,
} from '../src/cap-yt/dump-registry.ts';
import { createCapYtFeed } from '../src/cap-yt/feed.ts';
import { buildCapYtSnapshot, type CapYtFundingVenueView, type CapYtSnapshotView } from '../src/cap-yt/model.ts';
import { createCapYtStore } from '../src/cap-yt/store.ts';
import { readTokenCapYtView } from '../src/read-projections.ts';
import { MAX_ALERT_CARD_BYTES, utf8ByteLength, type FeishuCard } from '../src/service/feishu-card.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;
const TX_HASH_RE = /0x[0-9a-fA-F]{64}/;

const BURNER_6C40 = CAP_DUMP_TRACKED_WALLETS.find(w => w.key === 'burner_6c40')!.address;
const BURNER_27E8 = CAP_DUMP_TRACKED_WALLETS.find(w => w.key === 'burner_27e8')!.address;
const RES_0DE2 = CAP_DUMP_TRACKED_WALLETS.find(w => w.key === 'res_0de2')!.address;
const RES_3C4B = CAP_DUMP_TRACKED_WALLETS.find(w => w.key === 'res_3c4b')!.address;
const UPBIT_DEP_1 = CAP_DUMP_UPBIT_DEPOSITS[0]!.address;
const UPBIT_DEP_2 = CAP_DUMP_UPBIT_DEPOSITS[1]!.address;
const UNKNOWN_HOP = '0x5555555555555555555555555555555555555555';
const EXTERNAL_RANDOM = '0x9999999999999999999999999999999999991111';

const capRaw = (n: number): bigint => BigInt(Math.round(n)) * 10n ** 18n;
const txHash = (tag: string): string => `0x${tag.padEnd(64, 'a').slice(0, 64)}`;

function rawTransfer(
  blockNumber: number,
  logIndex: number,
  tag: string,
  from: string,
  to: string,
  amountCap: number,
  blockTimestamp?: number,
): RawCapTransferLogEvent {
  return {
    blockNumber,
    logIndex,
    txHash: txHash(tag),
    from,
    to,
    amountCapRaw: capRaw(amountCap),
    amountCap,
    ...(blockTimestamp !== undefined ? { blockTimestamp } : {}),
  };
}

function makeFullWallets(overrides: Partial<Record<string, Partial<OnchainDumpWalletRead>>> = {}): OnchainDumpWalletRead[] {
  const defaults: Record<string, { cap: number; eth: number }> = {
    safe_6b00: { cap: 62_600_000, eth: 0.01 },
    burner_6c40: { cap: 5_000_000, eth: 0.05 },
    burner_27e8: { cap: 160_000, eth: 0.0498 },
    res_0de2: { cap: 500_000, eth: 0 },
    res_3c4b: { cap: 400_000, eth: 0 },
    res_1f53: { cap: 300_000, eth: 0 },
    res_ff7d: { cap: 200_000, eth: 0 },
    res_434d: { cap: 200_000, eth: 0 },
    bithumb_01f9: { cap: 5_050_000, eth: 0.1 },
    upbit_hot: { cap: 95_000_000, eth: 3.2 },
    watch_7a84: { cap: 14_170_000, eth: 0 },
  };
  return CAP_DUMP_WALLET_META.map(m => {
    const d = defaults[m.key]!;
    const ov = overrides[m.key];
    return {
      key: m.key,
      capBalance: ov && 'capBalance' in ov ? ov.capBalance! : d.cap,
      ethBalance: ov && 'ethBalance' in ov ? ov.ethBalance! : d.eth,
    };
  });
}

function makeUpbitRaw(now: number, opts: {
  priceKrw?: number;
  krwUsdt?: number;
  volume24hUsd?: number;
  bidSizePerLevel?: number;
  stepKrw?: number;
  levels?: number;
} = {}): CapDumpUpbitMarketInput {
  const priceKrw = opts.priceKrw ?? 135;
  const krwUsdt = opts.krwUsdt ?? 1475;
  const levels = opts.levels ?? 30;
  const stepKrw = opts.stepKrw ?? 0.35;
  const bidSize = opts.bidSizePerLevel ?? 100_000;
  const bids = Array.from({ length: levels }, (_, i) => ({
    priceKrw: Number((priceKrw - 0.1 - i * stepKrw).toFixed(4)),
    sizeCap: bidSize,
  }));
  const asks = Array.from({ length: levels }, (_, i) => ({
    priceKrw: Number((priceKrw + 0.1 + i * stepKrw).toFixed(4)),
    sizeCap: bidSize,
  }));
  const volUsd = opts.volume24hUsd ?? 3_500_000;
  const volKrw = volUsd * krwUsdt;
  return {
    fetchedAt: now,
    exchangeTimestamp: now,
    krwUsdt,
    priceKrw,
    change24hPct: 2.5,
    volume24hCap: volKrw / priceKrw,
    volume24hKrw: volKrw,
    bestBidKrw: bids[0]!.priceKrw,
    bestAskKrw: asks[0]!.priceKrw,
    levels,
    bids,
    asks,
  };
}

function makeSnapshot(opts: {
  now: number;
  capPriceUsd?: number;
  priceOk?: boolean;
  upbitOk?: boolean;
  upbit?: ReturnType<typeof buildUpbitMarketView>;
  funding?: CapYtFundingVenueView[];
  fundingOk?: boolean;
  dump?: CapYtSnapshotView['dump'];
}): CapYtSnapshotView {
  const { now } = opts;
  const capPrice = opts.capPriceUsd ?? 0.0915;
  return buildCapYtSnapshot({
    now,
    staleAfterMs: 180_000,
    assetEnabled: false,
    assetImported: false,
    positionsStatus: 'unconfigured',
    positionsError: null,
    storage: { degraded: false, error: null },
    campaign: {
      asOf: new Date(now).toISOString(),
      startMs: CAP_YT_CAMPAIGN.startMs,
      maturityMs: CAP_YT_CAMPAIGN.maturityMs,
      capTotal: 15_000_000,
      ytTotal: 18_000_000,
      holders: 200,
      cumulativeCapAllocated: 2_000_000,
    },
    onchainTotalSupply: 18_000_000,
    market: {
      ytPriceUsd: 0.035,
      ptPriceUsd: 0.965,
      syPriceUsd: 1.0,
      impliedApy: 0.12,
      underlyingApy: 0.06,
      liquidityUsd: 1_000_000,
      volume24hUsd: 500_000,
      totalTvlUsd: 10_000_000,
      capPriceUsd: capPrice,
      capPriceSource: 'Bybit',
    },
    wallets: [],
    autoHedges: [],
    manualHedges: [],
    funding: opts.funding ?? [],
    dump: opts.dump,
    sources: {
      rpc: { ok: true, at: now, error: null, detail: 'mock-rpc' },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: true, at: now, error: null },
      price: { ok: opts.priceOk ?? true, at: now, error: null },
      funding: { ok: opts.fundingOk ?? true, at: now, error: null },
      asset: { ok: true, at: now, error: null },
      upbit: { ok: opts.upbitOk ?? true, at: now, error: null, detail: 'KRW-CAP · 30 档' },
    },
  });
}

test('buildUpbitMarketView 与 expireDumpMonitorAt 遵守 L093/L217 完整度与过期保护', () => {
  const now = Date.UTC(2026, 11, 21, 20, 0, 0);
  // 1) 30 档步长过小无法覆盖到 -2%（mid=135, -2%=132.3, 最低买档 135-0.1-29*0.05=133.45 > 132.3）-> bid2Complete=false
  const shallow = buildUpbitMarketView({
    raw: makeUpbitRaw(now, { priceKrw: 135, stepKrw: 0.05, levels: 30 }),
    upbitOk: true,
    refPriceUsd: 0.0915,
    refPriceSource: 'Bybit (平台行情)',
    refPriceFresh: true,
  });
  assert.equal(shallow.ok, true);
  assert.equal(shallow.bid2Complete, false);
  assert.equal(shallow.bid5Complete, false);
  assert.equal(shallow.ask2Complete, false);
  assert.ok(shallow.bid2Usd !== null && shallow.bid2Usd > 0);
  assert.equal(shallow.fxBasisLabel, '按 Upbit KRW-USDT 折算');

  // 2) 30 档步长 0.35 覆盖至 124.75 KRW（< 132.3 且 < 128.25）-> bid2Complete/bid5Complete 均为 true
  const deep = buildUpbitMarketView({
    raw: makeUpbitRaw(now, { priceKrw: 135, stepKrw: 0.35, levels: 30 }),
    upbitOk: true,
    refPriceUsd: 0.0915,
    refPriceSource: 'Bybit (平台行情)',
    refPriceFresh: true,
  });
  assert.equal(deep.bid2Complete, true);
  assert.equal(deep.bid5Complete, true);
  assert.equal(deep.ask2Complete, true);
  assert.equal(deep.ask5Complete, true);
  assert.ok(deep.premiumPct !== null);

  // 3) 参考价过期（L217）-> premiumPct 严格为 null
  const staleRef = buildUpbitMarketView({
    raw: makeUpbitRaw(now),
    upbitOk: true,
    refPriceUsd: 0.0915,
    refPriceSource: 'Bybit',
    refPriceFresh: false,
  });
  assert.equal(staleRef.premiumPct, null);
  assert.equal(staleRef.refPriceUsd, null);

  // 4) expireDumpMonitorAt 在 Upbit 过期或参考价过期时清空派生值
  const wallets = makeFullWallets().map(r => {
    const m = CAP_DUMP_WALLET_META.find(x => x.key === r.key)!;
    return {
      key: m.key,
      group: m.group,
      role: m.role,
      roleLabel: m.roleLabel,
      addrShort: m.addrShort,
      capBalance: r.capBalance,
      capValueUsd: r.capBalance !== null ? r.capBalance * 0.0915 : null,
      ethBalance: r.ethBalance,
      gasReady: r.ethBalance !== null ? r.ethBalance >= 0.002 : null,
      note: m.note,
    };
  });
  const dumpView = {
    progress: {
      roundStartIso: CAP_DUMP_BASELINE.roundStartIso,
      anchorBlock: CAP_DUMP_BASELINE.anchorBlock,
      anchorAtIso: CAP_DUMP_BASELINE.anchorAtIso,
      depositedCap: CAP_DUMP_BASELINE.anchorDepositedCap,
      depositedUsd: 900_000,
      depositTxCount: 10,
      activeChannels: 1,
      knownChannels: 8,
      baselineDec17Cap: CAP_DUMP_BASELINE.baselineDec17Cap,
      baselineDec17Channels: CAP_DUMP_BASELINE.baselineDec17Channels,
      progressVsDec17Pct: 15.1,
      upbitHotExternalInCap: CAP_DUMP_BASELINE.anchorUpbitHotExternalInCap,
      upbitHotExternalOutCap: CAP_DUMP_BASELINE.anchorUpbitHotExternalOutCap,
      upbitHotNetExternalCap: CAP_DUMP_BASELINE.anchorUpbitHotExternalInCap - CAP_DUMP_BASELINE.anchorUpbitHotExternalOutCap,
      ledgerComplete: true,
    },
    inventory: buildCapDumpInventorySummary({ wallets, bybitTrackedOutflowCap: 5_000_000, refPriceUsd: 0.0915 }),
    wallets,
    upbit: deep,
    recentEvents: [{
      eventId: 'b1:i0:abcd1234ef56',
      kind: 'upbit_deposit' as const,
      blockNumber: CAP_DUMP_BASELINE.anchorBlock + 1,
      at: now,
      amountCap: 1_000_000,
      amountUsd: 91_500,
      srcKey: 'burner_27e8',
      srcLabel: '本轮活跃分批仓',
      dstKey: 'upbit_dep_62fe',
      dstLabel: 'Upbit 充值通道',
      dstChannelTag: 'upbit_dep_62fe',
      txShort: '0x1234…5678',
    }],
    historicalWaves: [],
    scan: {
      state: 'live' as const,
      lastScannedBlock: CAP_DUMP_BASELINE.anchorBlock + 1,
      headBlock: CAP_DUMP_BASELINE.anchorBlock + 1,
      behindBlocks: 0,
      gapBlocks: 0,
      ledgerComplete: true,
      lastScanAt: now,
      error: null,
      discoveredChannels: 0,
    },
  };
  const expiredBoth = expireDumpMonitorAt(dumpView, false, false, null, null, false)!;
  assert.equal(expiredBoth.upbit.ok, false);
  assert.equal(expiredBoth.upbit.priceKrw, null);
  assert.equal(expiredBoth.progress.depositedUsd, null);
  assert.equal(expiredBoth.inventory.coreReadCount, 0);
  assert.equal(expiredBoth.inventory.corePendingCap, null);
  assert.equal(expiredBoth.inventory.corePendingUsd, null);
  assert.equal(expiredBoth.inventory.combinedOverhangEstimateCap, null);
  assert.equal(expiredBoth.inventory.bybitEstimate.estimatedRemainingCap, 44_500_000);
  assert.equal(expiredBoth.inventory.bybitEstimate.estimatedRemainingUsd, null);
  assert.equal(expiredBoth.wallets[0]!.capBalance, null);
  assert.equal(expiredBoth.wallets[0]!.capValueUsd, null);
  assert.equal(expiredBoth.wallets[0]!.ethBalance, null);
  assert.equal(expiredBoth.wallets[0]!.gasReady, null);
  assert.equal(expiredBoth.recentEvents[0]!.amountUsd, null);
});

test('Multicall3 部分失败隔离（L235/L093）：单追踪钱包失败仅自身置 null 且核心合计不拼半数', async () => {
  const erc20Iface = new Interface([
    'function totalSupply() view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
  ]);
  const mc3Iface = new Interface([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
    'function getBlockNumber() view returns (uint256 blockNumber)',
    'function getCurrentBlockTimestamp() view returns (uint256 timestamp)',
    'function getEthBalance(address addr) view returns (uint256 balance)',
  ]);
  const morphoIface = new Interface([
    'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  ]);
  const irmIface = new Interface([
    'function rateAtTarget(bytes32 id) view returns (int256)',
  ]);
  const USER_ADDR = '0x1111111111111111111111111111111111111a2b';
  const failCapAddr = CAP_DUMP_TRACKED_WALLETS[3]!.address; // res_0de2

  const clients = createCapYtClients({
    rpcUrls: ['https://mock-rpc.local'],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] };
      if (body.method === 'eth_call') {
        const callObj = body.params[0] as { data: string };
        const decoded = mc3Iface.decodeFunctionData('aggregate3', callObj.data);
        const calls = decoded[0] as ReadonlyArray<{ target: string; allowFailure: boolean; callData: string }>;
        const results: Array<{ success: boolean; returnData: string }> = calls.map(c => {
          const target = c.target.toLowerCase();
          const selector = c.callData.slice(0, 10);
          if (target === CAP_YT_CONTRACTS.yt.toLowerCase() && selector === erc20Iface.getFunction('totalSupply')!.selector) {
            return { success: true, returnData: erc20Iface.encodeFunctionResult('totalSupply', [capRaw(18_000_000)]) };
          }
          if (target === CAP_YT_CONTRACTS.yt.toLowerCase() && selector === erc20Iface.getFunction('balanceOf')!.selector) {
            return { success: true, returnData: erc20Iface.encodeFunctionResult('balanceOf', [capRaw(500_000)]) };
          }
          if (target === CAP_YT_CONTRACTS.morphoBlue.toLowerCase()) {
            return { success: true, returnData: morphoIface.encodeFunctionResult('market', [0n, 0n, 0n, 0n, 0n, 0n]) };
          }
          if (selector === irmIface.getFunction('rateAtTarget')!.selector) {
            return { success: false, returnData: '0x' };
          }
          if (target === CAP_YT_CONTRACTS.capToken.toLowerCase()) {
            const [addr] = erc20Iface.decodeFunctionData('balanceOf', c.callData);
            if (String(addr).toLowerCase() === failCapAddr) {
              return { success: false, returnData: '0x' };
            }
            return { success: true, returnData: erc20Iface.encodeFunctionResult('balanceOf', [capRaw(1_000_000)]) };
          }
          if (target === CAP_YT_CONTRACTS.multicall3.toLowerCase()) {
            if (selector === mc3Iface.getFunction('getBlockNumber')!.selector) {
              return { success: true, returnData: mc3Iface.encodeFunctionResult('getBlockNumber', [BigInt(CAP_DUMP_BASELINE.anchorBlock + 1)]) };
            }
            if (selector === mc3Iface.getFunction('getCurrentBlockTimestamp')!.selector) {
              return { success: true, returnData: mc3Iface.encodeFunctionResult('getCurrentBlockTimestamp', [1_797_883_000n]) };
            }
            if (selector === mc3Iface.getFunction('getEthBalance')!.selector) {
              return { success: true, returnData: mc3Iface.encodeFunctionResult('getEthBalance', [50_000_000_000_000_000n]) };
            }
          }
          return { success: false, returnData: '0x' };
        });
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: mc3Iface.encodeFunctionResult('aggregate3', [results]),
        }), { status: 200 });
      }
      return new Response('bad method', { status: 400 });
    },
  });

  const onchain = await clients.fetchOnchainYt([USER_ADDR]);
  assert.equal(onchain.totalSupply, 18_000_000);
  assert.equal(onchain.balances.get(USER_ADDR), 500_000);
  assert.ok(onchain.dumpWallets && onchain.dumpWallets.length === CAP_DUMP_WALLET_META.length);
  const failedRow = onchain.dumpWallets!.find(w => w.key === 'res_0de2')!;
  assert.equal(failedRow.capBalance, null);
  assert.equal(failedRow.ethBalance, 0.05);
  const okRow = onchain.dumpWallets!.find(w => w.key === 'safe_6b00')!;
  assert.equal(okRow.capBalance, 1_000_000);

  // 核心 8 仓缺 1 仓 -> corePendingCap 必须为 null（L093 不拼半数合计）
  const summary = buildCapDumpInventorySummary({
    wallets: onchain.dumpWallets!.map(r => {
      const m = CAP_DUMP_WALLET_META.find(x => x.key === r.key)!;
      return {
        key: m.key,
        group: m.group,
        role: m.role,
        roleLabel: m.roleLabel,
        addrShort: m.addrShort,
        capBalance: r.capBalance,
        capValueUsd: r.capBalance !== null ? r.capBalance * 0.09 : null,
        ethBalance: r.ethBalance,
        gasReady: r.ethBalance !== null ? r.ethBalance >= 0.002 : null,
        note: m.note,
      };
    }),
    bybitTrackedOutflowCap: 5_000_000,
    refPriceUsd: 0.09,
  });
  assert.equal(summary.coreReadCount, 7);
  assert.equal(summary.coreTotalCount, 8);
  assert.equal(summary.corePendingCap, null);
  assert.equal(summary.combinedOverhangEstimateCap, null);
});

test('Upbit 盘口、成交与换汇时钟独立过期，失败后只接受更新的盘口', async () => {
  await withTempDir('tp-upbit-clock-', async dir => {
    let now = Date.UTC(2026, 11, 22, 12);
    let bookAt: number | null = now - 500;
    let tickerAt = now - 181_000;
    let fxAt = now;
    let tradeAt: number | undefined;
    let fxTradeAt: number | undefined;
    let failed = false;
    const client = createCapYtClients({
      now: () => now,
      fetchImpl: async url => {
        if (String(url) === CAP_YT_URLS.upbitTickerUrl) return Response.json([
          { market: 'KRW-CAP', trade_price: 135, timestamp: tickerAt, trade_timestamp: tradeAt, acc_trade_volume_24h: 500_000 },
          { market: 'KRW-USDT', trade_price: 1475, timestamp: fxAt, trade_timestamp: fxTradeAt },
        ]);
        assert.equal(String(url), CAP_YT_URLS.upbitOrderbookUrl);
        return Response.json([{ market: 'KRW-CAP', timestamp: bookAt, orderbook_units: [
          { bid_price: 134, bid_size: 600, ask_price: 136, ask_size: 700 },
        ] }]);
      },
    });
    const unavailable = async (): Promise<never> => { throw new Error('其他来源离线'); };
    const feed = createCapYtFeed({
      dir, now: () => now, refreshCooldownMs: 0,
      clients: {
        fetchOnchainYt: unavailable, fetchCapCampaign: unavailable, fetchCapAccount: unavailable,
        fetchCapTimeseries: unavailable, fetchPendleMarket: unavailable,
        async fetchCapPriceAndFunding() {
          return { capPriceUsd: 0.09, capPriceAt: now, capPriceSource: 'Gate', funding: [], errors: [] };
        },
        async fetchUpbitCapMarket() {
          if (failed) throw new Error('Upbit 采样失败');
          return client.fetchUpbitCapMarket!();
        },
      },
    });
    const refresh = async () => (await feed.refreshNow()).snapshot;
    try {
      const fresh = await refresh();
      assert.equal(fresh.sources.upbit?.at, bookAt);
      assert.equal(fresh.sources.upbit?.ok, true);
      assert.equal(fresh.dump!.upbit.priceKrw, null);
      assert.equal(fresh.dump!.upbit.volume24hCap, null);
      assert.equal(fresh.dump!.upbit.premiumPct, null);
      assert.ok(fresh.dump!.upbit.bid2Usd! > 0);
      now += 10_000;
      tickerAt = now;
      fxAt = now - 181_000;
      bookAt = now - 200;
      const noFx = await refresh();
      assert.equal(noFx.dump!.upbit.ok, true);
      assert.equal(noFx.dump!.upbit.priceKrw, 135);
      assert.equal(noFx.dump!.upbit.bid2Cap, 600);
      assert.equal(noFx.dump!.upbit.bid2Usd, null);
      assert.equal(noFx.dump!.upbit.premiumPct, null);
      const last = bookAt;
      failed = true;
      assert.match((await refresh()).sources.upbit!.error!, /失败/);
      failed = false;
      fxAt = now;
      for (const bad of [last, last - 1, now - 181_000, now + 61_000, null]) {
        bookAt = bad;
        const stale = await refresh();
        assert.equal(stale.sources.upbit?.ok, false);
        assert.equal(stale.sources.upbit?.at, last);
        assert.equal(stale.dump!.upbit.bid2Usd, null);
        assert.match(stale.sources.upbit!.error!, bad === null || bad > now ? /时间缺失或异常/ : bad < now - 180_000 ? /过期/ : /未推进/);
      }
      bookAt = now;
      const recovered = await refresh();
      assert.equal(recovered.sources.upbit?.ok, true);
      assert.ok(recovered.dump!.upbit.premiumPct! > 0);
      assert.ok(recovered.dump!.upbit.bid2Usd! > 0);
      tradeAt = now - 181_000;
      const oldTrade = await refresh();
      assert.equal(oldTrade.dump!.upbit.ok, true);
      assert.equal(oldTrade.dump!.upbit.premiumPct, null);
      assert.ok(oldTrade.dump!.upbit.bid2Usd! > 0);
      tradeAt = now;
      fxTradeAt = now - 181_000;
      const oldFx = await refresh();
      assert.equal(oldFx.dump!.upbit.priceKrw, 135);
      assert.equal(oldFx.dump!.upbit.bid2Usd, null);
      assert.equal(oldFx.dump!.upbit.premiumPct, null);
      bookAt -= 1000;
      assert.equal((await refresh()).sources.upbit?.ok, false, '健康时也不接受回退的盘口');
    } finally { feed.close(); }
  });
});

test('fetchUpbitCapMarket 覆盖 HTTP 400 档位回退、429 Retry-After 退避与 451 15m 冷却', async () => {
  // 1) HTTP 400 回退到不带 count=30 的默认盘口 URL
  const seenUrls: string[] = [];
  let t = 1_770_000_000_000;
  const fallbackClient = createCapYtClients({
    now: () => t,
    fetchImpl: async url => {
      const s = String(url);
      seenUrls.push(s);
      if (s === CAP_YT_URLS.upbitTickerUrl) {
        return new Response(JSON.stringify([
          { market: 'KRW-CAP', trade_price: 125.5, signed_change_rate: -0.02, acc_trade_volume_24h: 12_000_000, acc_trade_price_24h: 1_500_000_000, timestamp: t },
          { market: 'KRW-USDT', trade_price: 1470, timestamp: t },
        ]), { status: 200 });
      }
      if (s === CAP_YT_URLS.upbitOrderbookUrl) {
        return new Response('count unsupported', { status: 400 });
      }
      if (s === CAP_YT_URLS.upbitOrderbookFallbackUrl) {
        return new Response(JSON.stringify([{
          market: 'KRW-CAP',
          timestamp: t,
          orderbook_units: [
            { ask_price: 126, bid_price: 125, ask_size: 50_000, bid_size: 60_000 },
            { ask_price: 128, bid_price: 123, ask_size: 80_000, bid_size: 90_000 },
          ],
        }]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const res = await fallbackClient.fetchUpbitCapMarket!();
  assert.equal(res.usedFallbackBook, true);
  assert.equal(res.priceKrw, 125.5);
  assert.equal(res.krwUsdt, 1470);
  assert.equal(res.levels, 2);
  assert.ok(seenUrls.includes(CAP_YT_URLS.upbitOrderbookFallbackUrl));

  // 2) HTTP 429 + Retry-After=90 触发冷却，冷却期间不再发外网请求
  let callCount = 0;
  const rateLimitClient = createCapYtClients({
    now: () => t,
    fetchImpl: async () => {
      callCount += 1;
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } });
    },
  });
  await assert.rejects(() => rateLimitClient.fetchUpbitCapMarket!(), /429/);
  const callsAfter429 = callCount;
  await assert.rejects(() => rateLimitClient.fetchUpbitCapMarket!(), /冷却中/);
  assert.equal(callCount, callsAfter429, '冷却期间不得继续访问 Upbit');

  // 3) HTTP 451 地理封锁触发 15 分钟冷却
  let geoCalls = 0;
  const geoClient = createCapYtClients({
    now: () => t,
    fetchImpl: async () => {
      geoCalls += 1;
      return new Response('unavailable for legal reasons', { status: 451 });
    },
  });
  await assert.rejects(() => geoClient.fetchUpbitCapMarket!(), /451/);
  const geoCallsAfter = geoCalls;
  t += 10 * 60_000; // 10m < 15m 仍在冷却期
  await assert.rejects(() => geoClient.fetchUpbitCapMarket!(), /冷却中/);
  assert.equal(geoCalls, geoCallsAfter);
});

test('主力充币全链路：有界追赶、超 7200 块断层标红、两跳通道发现、幂等重启与 8 类飞书告警全覆盖', async () => {
  await withTempDir('tp-cap-dump-full-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    const sentCards: FeishuCard[] = [];
    let notifyShouldSucceed = true;
    let clock = Date.UTC(2026, 11, 21, 20, 10, 0);
    const engine = createCapYtAlertEngine({
      store,
      now: () => clock,
      robotName: '主力监控机器人',
      notify: (_text, card) => {
        if (!notifyShouldSucceed) return false;
        if (card) sentCards.push(card);
        return true;
      },
      sendTest: async () => {},
    });

    const baseTime = clock;
    // 启用全部告警规则
    const saved = engine.save({
      expectedRevision: 0,
      config: {
        ...DEFAULT_CAP_YT_ALERT_CONFIG,
        enabled: true,
        dumpUpbitDepositTxMinCap: 500_000,
        dumpUpbitRoundTotalMinCap: 15_000_000,
        dumpSafeOutflowMinCap: 1_000_000,
        dumpEthGasFundedEnabled: true,
        dumpMultiWalletSplitMin: 3,
        dumpUpbitBidWallMinUsd: 80_000,
        dumpUpbitBidWallDropPct: 40,
        dumpHighFundingAnnPct: 60,
        dumpNegativePremiumPct: 1.5,
      },
    });
    assert.equal(saved.revision, 1);

    // 1) 有界向前追赶：锚点 #26680988，链头领先 300 块 -> 分 3 轮（120 + 120 + 60）零漏扫，状态 catching_up -> live
    const anchor = CAP_DUMP_BASELINE.anchorBlock;
    const head300 = anchor + 300;
    const r1 = engine.nextCapDumpScanRange(head300, baseTime, true);
    assert.deepEqual(r1 && [r1.fromBlock, r1.toBlock], [anchor + 1, anchor + 120]);
    const snap1 = makeSnapshot({ now: baseTime });

    // 第 1 批含：1 笔直接充 Upbit（600k CAP，先模拟飞书失败测试重试不重复记账）+ 1 笔 Safe 转出 2M CAP + 1 笔 Bybit 提币 3M CAP + 1 笔两跳第一跳（burner_6c40 -> UNKNOWN_HOP 800k）+ 1 笔 Upbit 冷钱包内部调度（须忽略）
    notifyShouldSucceed = false;
    engine.beginPollBatch();
    engine.recordCapDumpScanResult({
      signals: sanitizeCapTransferLogs([
        rawTransfer(anchor + 10, 1, 'dep1', BURNER_27E8, UPBIT_DEP_1, 600_000, baseTime - 60_000),
        rawTransfer(anchor + 20, 2, 'safe1', CAP_DUMP_SAFE_ADDRESS, BURNER_6C40, 2_000_000, baseTime - 50_000),
        rawTransfer(anchor + 30, 3, 'bybit1', CAP_DUMP_BYBIT_HOT_ADDRESS, BURNER_27E8, 3_000_000, baseTime - 40_000),
        rawTransfer(anchor + 40, 4, 'hop1', BURNER_6C40, UNKNOWN_HOP, 800_000, baseTime - 30_000),
        rawTransfer(anchor + 50, 5, 'cold1', CAP_DUMP_UPBIT_COLD_ADDRESS, CAP_DUMP_UPBIT_HOT_ADDRESS, 50_000_000, baseTime - 20_000),
      ]),
      scannedFromBlock: r1!.fromBlock,
      scannedToBlock: r1!.toBlock,
      headBlock: head300,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'mock-rpc',
    }, snap1, baseTime, r1!.epoch);
    engine.flushPollBatch(snap1, baseTime);
    assert.equal(sentCards.length, 0, '飞书失败时不计已发送');
    let dumpView = engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: null, refPriceSource: null, refPriceFresh: false }), headBlock: head300, refPriceUsd: 0.09, priceOk: true });
    assert.equal(dumpView.scan.state, 'catching_up');
    assert.equal(dumpView.scan.behindBlocks, 180);
    assert.equal(dumpView.progress.depositedCap, CAP_DUMP_BASELINE.anchorDepositedCap + 600_000);
    assert.equal(dumpView.inventory.bybitEstimate.trackedOutflowCap, CAP_DUMP_BASELINE.anchorBybitTrackedOutflowCap + 3_000_000);
    assert.equal(dumpView.progress.upbitHotExternalInCap, CAP_DUMP_BASELINE.anchorUpbitHotExternalInCap, 'Upbit 冷热内部互转不得计入外部流入');

    // 第 2 批（重叠区重复包含 dep1 + 两跳归集 UNKNOWN_HOP -> Upbit Hot 800k + res_0de2 直接充 UPBIT_DEP_2 4_500_000），恢复飞书推送 -> 验证重试送达、去重不重复记账、两跳归因、累计破 15M、多钱包 3 仓 ≥2 通道全触发
    notifyShouldSucceed = true;
    const t2 = baseTime + 20_000;
    const r2 = engine.nextCapDumpScanRange(head300, t2, true);
    assert.ok(r2 && r2.fromBlock <= anchor + 120 && r2.toBlock > anchor + 120);
    engine.beginPollBatch();
    engine.recordCapDumpScanResult({
      signals: sanitizeCapTransferLogs([
        // 重叠重复事件
        rawTransfer(anchor + 10, 1, 'dep1', BURNER_27E8, UPBIT_DEP_1, 600_000, baseTime - 60_000),
        // 两跳第二跳：UNKNOWN_HOP -> Upbit Hot（自动发现新通道并归因给 burner_6c40）
        rawTransfer(anchor + 130, 1, 'hop2', UNKNOWN_HOP, CAP_DUMP_UPBIT_HOT_ADDRESS, 800_000, t2 - 10_000),
        // 第三个钱包 res_0de2 向第 2 条已知通道充入 4.5M -> 累计达到 9.84 + 0.6 + 0.8 + 4.5 = 15.74M (>=15M) 且 60m 内 3 个钱包充入 3 条通道！
        rawTransfer(anchor + 140, 2, 'dep3', RES_0DE2, UPBIT_DEP_2, 4_500_000, t2 - 5_000),
      ]),
      scannedFromBlock: r2!.fromBlock,
      scannedToBlock: r2!.toBlock,
      headBlock: head300,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'mock-rpc',
    }, snap1, t2, r2!.epoch);
    engine.evaluateSnapshot(snap1, [], false, t2);
    engine.flushPollBatch(snap1, t2);

    dumpView = engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: null, refPriceSource: null, refPriceFresh: false }), headBlock: head300, refPriceUsd: 0.09, priceOk: true });
    assert.equal(dumpView.progress.depositedCap, CAP_DUMP_BASELINE.anchorDepositedCap + 600_000 + 800_000 + 4_500_000, '重叠区 dep1 不得重复记账，两跳 800k 准确归因');
    assert.equal(dumpView.scan.discoveredChannels, 1);
    assert.equal(dumpView.progress.activeChannels, 3);
    assert.ok(dumpView.recentEvents.some(e => e.viaTwoHop === true && e.srcKey === 'burner_6c40' && e.amountCap === 800_000));

    // 第 3 批追平链头 -> state 转 live
    const t3 = t2 + 20_000;
    const r3 = engine.nextCapDumpScanRange(head300, t3, true);
    assert.ok(r3 && r3.toBlock === head300);
    engine.beginPollBatch();
    engine.recordCapDumpScanResult({
      signals: [],
      scannedFromBlock: r3!.fromBlock,
      scannedToBlock: r3!.toBlock,
      headBlock: head300,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'mock-rpc',
    }, snap1, t3, r3!.epoch);
    engine.flushPollBatch(snap1, t3);
    dumpView = engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: null, refPriceSource: null, refPriceFresh: false }), headBlock: head300, refPriceUsd: 0.09, priceOk: true });
    assert.equal(dumpView.scan.state, 'live');
    assert.equal(dumpView.scan.behindBlocks, 0);
    assert.equal(dumpView.progress.ledgerComplete, true);

    // 核对已触发的链上告警种类：单笔充 Upbit、Safe 转出、累计充 Upbit、多钱包并发充 Upbit
    const histKinds = new Set(engine.view().history.map(h => h.kind));
    assert.ok(histKinds.has('dump_upbit_deposit_tx'));
    assert.ok(histKinds.has('dump_safe_outflow'));
    assert.ok(histKinds.has('dump_upbit_round_total'));
    assert.ok(histKinds.has('dump_multi_wallet_split'));

    // 2) ETH Gas 静默基线 + 休眠分仓突然转入 Gas 告警（burner_6c40 已有 0.05 ETH 不误报；res_3c4b 从 0 -> 0.008 触发）
    engine.syncDumpOnchainWallets(makeFullWallets(), true);
    engine.beginPollBatch();
    engine.evaluateDumpEthGas(true, snap1, t3);
    engine.flushPollBatch(snap1, t3);
    assert.equal(engine.view().history.some(h => h.kind === 'dump_eth_gas_funded'), false, '首次建基线对已有 0.05 ETH 的 0x6c40 不得误报');

    const t4 = t3 + 30_000;
    engine.syncDumpOnchainWallets(makeFullWallets({ res_3c4b: { ethBalance: 0.008 } }), true);
    engine.beginPollBatch();
    engine.evaluateDumpEthGas(true, snap1, t4);
    engine.flushPollBatch(snap1, t4);
    assert.equal(engine.view().history.filter(h => h.kind === 'dump_eth_gas_funded').length, 1, '休眠分仓收到 0.008 ETH 必须触发');

    // 降到 <0.0005 ETH 重武装，冷却期过后再次转入 >=0.005 ETH 可再次触发
    engine.syncDumpOnchainWallets(makeFullWallets({ res_3c4b: { ethBalance: 0.0002 } }), true);
    engine.beginPollBatch();
    engine.evaluateDumpEthGas(true, snap1, t4 + 10_000);
    engine.flushPollBatch(snap1, t4 + 10_000);
    const t5 = t4 + 35 * 60_000;
    engine.syncDumpOnchainWallets(makeFullWallets({ res_3c4b: { ethBalance: 0.006 } }), true);
    engine.beginPollBatch();
    engine.evaluateDumpEthGas(true, snap1, t5);
    engine.flushPollBatch(snap1, t5);
    assert.equal(engine.view().history.filter(h => h.kind === 'dump_eth_gas_funded').length, 2, '重武装并过冷却后可再次触发');

    // 3) 盘面异动 3 类告警：
    // 3a) bid2Complete=false 必须抑制 dump_upbit_bid_wall_drop（即便 bid2Usd < $80k）
    const shallowUpbit = buildUpbitMarketView({
      raw: makeUpbitRaw(t5, { priceKrw: 135, stepKrw: 0.02, levels: 30, bidSizePerLevel: 5_000 }),
      upbitOk: true,
      refPriceUsd: 0.0915,
      refPriceSource: 'Bybit',
      refPriceFresh: true,
    });
    assert.equal(shallowUpbit.bid2Complete, false);
    assert.ok(shallowUpbit.bid2Usd! < 80_000);
    const snapShallow = makeSnapshot({
      now: t5,
      dump: engine.buildDumpView({ upbit: shallowUpbit, headBlock: head300, refPriceUsd: 0.0915, priceOk: true }),
    });
    engine.beginPollBatch();
    engine.evaluateSnapshot(snapShallow, [], false, t5);
    engine.flushPollBatch(snapShallow, t5);
    assert.equal(engine.view().history.some(h => h.kind === 'dump_upbit_bid_wall_drop'), false, 'bid2Complete=false 必须抑制买盘告警');

    // 3b) 完整深度先达 $200k 峰值，随后 3 分钟骤降至 $60k（同时触发下限 + 骤降 >=40%）
    const deepHigh = buildUpbitMarketView({
      raw: makeUpbitRaw(t5 + 60_000, { priceKrw: 135, stepKrw: 0.35, levels: 30, bidSizePerLevel: 280_000 }),
      upbitOk: true,
      refPriceUsd: 0.0915,
      refPriceSource: 'Bybit',
      refPriceFresh: true,
    });
    assert.equal(deepHigh.bid2Complete, true);
    assert.ok(deepHigh.bid2Usd! > 150_000);
    const snapHighBid = makeSnapshot({
      now: t5 + 60_000,
      dump: engine.buildDumpView({ upbit: deepHigh, headBlock: head300, refPriceUsd: 0.0915, priceOk: true }),
    });
    engine.beginPollBatch();
    engine.evaluateSnapshot(snapHighBid, [], false, t5 + 60_000);
    engine.flushPollBatch(snapHighBid, t5 + 60_000);

    const deepLow = buildUpbitMarketView({
      raw: makeUpbitRaw(t5 + 180_000, { priceKrw: 135, stepKrw: 0.35, levels: 30, bidSizePerLevel: 60_000 }),
      upbitOk: true,
      refPriceUsd: 0.0915,
      refPriceSource: 'Bybit',
      refPriceFresh: true,
    });
    assert.equal(deepLow.bid2Complete, true);
    assert.ok(deepLow.bid2Usd! < 80_000);
    const snapLowBid = makeSnapshot({
      now: t5 + 180_000,
      dump: engine.buildDumpView({ upbit: deepLow, headBlock: head300, refPriceUsd: 0.0915, priceOk: true }),
    });
    engine.beginPollBatch();
    engine.evaluateSnapshot(snapLowBid, [], false, t5 + 180_000);
    engine.flushPollBatch(snapLowBid, t5 + 180_000);
    assert.ok(engine.view().history.filter(h => h.kind === 'dump_upbit_bid_wall_drop').length >= 1, '完整深度跌破下限/骤降应触发告警');

    // 3c) 横盘高正资金费率：采样满 5 点覆盖 ≥10 分钟、振幅 <=4%、3 家主流所 >=60% 年化 -> 触发
    const hotFunding = (at: number): CapYtFundingVenueView[] => [
      { venue: 'Binance', symbol: 'CAPUSDT', markPriceUsd: 0.0915, fundingRatePeriod: 0.0004, intervalHours: 4, fundingAnnualizedPct: 87.6, openInterestUsd: 10_000_000, source: 'platform', updatedAt: at, fundingAt: at, openInterestAt: at },
      { venue: 'Bybit', symbol: 'CAPUSDT', markPriceUsd: 0.0915, fundingRatePeriod: 0.00035, intervalHours: 4, fundingAnnualizedPct: 76.65, openInterestUsd: 5_000_000, source: 'platform', updatedAt: at, fundingAt: at, openInterestAt: at },
      { venue: 'OKX', symbol: 'CAP-USDT-SWAP', markPriceUsd: 0.0915, fundingRatePeriod: 0.0003, intervalHours: 4, fundingAnnualizedPct: 65.7, openInterestUsd: 4_000_000, source: 'platform', updatedAt: at, fundingAt: at, openInterestAt: at },
      { venue: 'Bitget', symbol: 'CAPUSDT', markPriceUsd: 0.0915, fundingRatePeriod: 0.0001, intervalHours: 4, fundingAnnualizedPct: 21.9, openInterestUsd: 2_000_000, source: 'platform', updatedAt: at, fundingAt: at, openInterestAt: at },
    ];
    let tsSide = t5 + 5 * 60_000;
    for (let i = 0; i < 6; i += 1) {
      const p = 0.0915 + (i % 2) * 0.0004; // 振幅 ~0.44% <= 4%
      const upb = buildUpbitMarketView({
        raw: makeUpbitRaw(tsSide, { priceKrw: 135, stepKrw: 0.35, levels: 30, bidSizePerLevel: 200_000 }),
        upbitOk: true,
        refPriceUsd: p,
        refPriceSource: 'Bybit',
        refPriceFresh: true,
      });
      const snapSide = makeSnapshot({
        now: tsSide,
        capPriceUsd: p,
        funding: hotFunding(tsSide),
        dump: engine.buildDumpView({ upbit: upb, headBlock: head300, refPriceUsd: p, priceOk: true }),
      });
      engine.beginPollBatch();
      engine.evaluateSnapshot(snapSide, [], false, tsSide);
      engine.flushPollBatch(snapSide, tsSide);
      tsSide += 3 * 60_000; // 5 间隔 = 15 分钟 >= 10 分钟
    }
    assert.ok(engine.view().history.some(h => h.kind === 'dump_high_positive_funding'), '横盘 >=10m 且 >=3 主流所高正费率应触发');

    // 3d) 拉升期 Upbit 负溢价：30m 涨幅 >=3% + Upbit 折价 <= -1.5% + 24h 量 >= $2M -> 触发
    const pumpRefPrice = 0.0965; // 较 0.0915 涨 +5.46% >= 3%
    const pumpUpbit = buildUpbitMarketView({
      // Upbit 价 138 KRW / 1475 = $0.09356，相对 0.0965 溢价 -3.05% <= -1.5%
      raw: makeUpbitRaw(tsSide, { priceKrw: 138, krwUsdt: 1475, volume24hUsd: 4_000_000, stepKrw: 0.35, levels: 30, bidSizePerLevel: 200_000 }),
      upbitOk: true,
      refPriceUsd: pumpRefPrice,
      refPriceSource: 'Bybit',
      refPriceFresh: true,
    });
    assert.ok(pumpUpbit.premiumPct! <= -1.5);
    const snapPump = makeSnapshot({
      now: tsSide,
      capPriceUsd: pumpRefPrice,
      dump: engine.buildDumpView({ upbit: pumpUpbit, headBlock: head300, refPriceUsd: pumpRefPrice, priceOk: true }),
    });
    engine.beginPollBatch();
    engine.evaluateSnapshot(snapPump, [], false, tsSide);
    engine.flushPollBatch(snapPump, tsSide);
    assert.ok(engine.view().history.some(h => h.kind === 'dump_pump_negative_premium'), '拉升期 Upbit 负溢价应触发');

    // 4) 阈值抬高后 dump_upbit_round_total 自动重武装
    const curCfg = engine.view();
    clock = tsSide + 10_000;
    engine.save({
      expectedRevision: curCfg.revision,
      config: { ...curCfg.config, dumpUpbitRoundTotalMinCap: 20_000_000 },
    });
    const r4 = engine.nextCapDumpScanRange(head300 + 10, tsSide + 20_000, true);
    engine.beginPollBatch();
    engine.recordCapDumpScanResult({
      signals: sanitizeCapTransferLogs([
        rawTransfer(head300 + 5, 1, 'dep4', BURNER_27E8, UPBIT_DEP_1, 5_000_000, tsSide + 15_000),
      ]),
      scannedFromBlock: r4!.fromBlock,
      scannedToBlock: r4!.toBlock,
      headBlock: head300 + 10,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'mock-rpc',
    }, snapPump, tsSide + 20_000, r4!.epoch);
    engine.flushPollBatch(snapPump, tsSide + 20_000);
    assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_round_total').length, 2, '抬高本轮累计阈值后再次越线应重新触发');

    // 5) 超过 7200 块断层跳跃 -> state = gap_detected, ledgerComplete = false, gapBlocks > 0
    const farHead = head300 + 10 + CAP_DUMP_MAX_CATCHUP_BLOCKS + 500;
    const rGap = engine.nextCapDumpScanRange(farHead, tsSide + 60_000, true);
    assert.ok(rGap);
    engine.beginPollBatch();
    engine.recordCapDumpScanResult({
      signals: [],
      scannedFromBlock: rGap!.fromBlock,
      scannedToBlock: rGap!.toBlock,
      headBlock: farHead,
      truncated: false,
      droppedBlocks: 0,
      endpointLabel: 'mock-rpc',
    }, snapPump, tsSide + 60_000, rGap!.epoch);
    engine.flushPollBatch(snapPump, tsSide + 60_000);
    const gapView = engine.buildDumpView({ upbit: pumpUpbit, headBlock: farHead, refPriceUsd: pumpRefPrice, priceOk: true });
    assert.equal(gapView.scan.state, 'gap_detected');
    assert.equal(gapView.progress.ledgerComplete, false);
    assert.ok(gapView.scan.gapBlocks > 0);

    // 6) 进程重启恢复：新建引擎从同一 SQLite 恢复账本进度、断层标志与已发现通道
    const reloaded = createCapYtAlertEngine({
      store,
      now: () => clock,
      robotName: '主力监控机器人',
      notify: () => true,
      sendTest: async () => {},
    });
    const reloadedDump = reloaded.buildDumpView({ upbit: pumpUpbit, headBlock: farHead, refPriceUsd: pumpRefPrice, priceOk: true });
    assert.equal(reloadedDump.progress.depositedCap, gapView.progress.depositedCap);
    assert.equal(reloadedDump.scan.discoveredChannels, 1);
    assert.equal(reloadedDump.progress.ledgerComplete, false);
    assert.equal(reloadedDump.scan.gapBlocks, gapView.scan.gapBlocks);

    // 7) 严格隐私与体积审计：所有飞书卡片、对外视图、只读令牌投影、SQLite 原始字节均绝不含 42 位地址或 64 位哈希
    assert.ok(sentCards.length > 0);
    for (const card of sentCards) {
      const json = JSON.stringify(card);
      assert.ok(utf8ByteLength(json) <= MAX_ALERT_CARD_BYTES, '飞书卡片不得超过字节上限');
      assert.equal(ETH_ADDR_RE.test(json), false, `飞书卡片泄露 42 位地址: ${json}`);
      assert.equal(TX_HASH_RE.test(json), false, `飞书卡片泄露 64 位哈希: ${json}`);
    }
    const roView = readTokenCapYtView(makeSnapshot({ now: tsSide, dump: gapView })) as { dump?: { progress: { depositedCap: number } } };
    const roJson = JSON.stringify(roView);
    assert.equal(ETH_ADDR_RE.test(roJson), false, '只读令牌投影含 dump 时不得泄露 42 位地址');
    assert.equal(TX_HASH_RE.test(roJson), false, '只读令牌投影含 dump 时不得泄露 64 位哈希');
    assert.ok(roView.dump && roView.dump.progress.depositedCap === gapView.progress.depositedCap);

    store.close();
    const rawSqlite = readFileSync(join(dir, CAP_YT_DB_FILE)).toString('latin1');
    assert.equal(ETH_ADDR_RE.test(rawSqlite), false, 'SQLite 持久化数据不得写入任何 42 位地址');
    assert.equal(TX_HASH_RE.test(rawSqlite), false, 'SQLite 持久化数据不得写入任何 64 位哈希');
  });
});

test('旧版 12 键 SQLite 告警配置升级无损补全 9 项新阈值，且回滚忽略未知键、HTTP 写路径仍严格 exactKeys', async () => {
  await withTempDir('tp-cap-dump-upgrade-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    // 写入旧版 v0.352.4 的 12 键 JSON（enabled: true）
    const legacy12 = {
      enabled: true,
      morphoNewMarketEnabled: true,
      morphoSupplyMinUsd: 120_000,
      ptBuyTxMinPt: 300_000,
      ptBuy5mMinPt: 600_000,
      impliedApyHighPct: 18,
      impliedApyLowPct: 8.5,
      underlyingApyHighPct: null,
      underlyingApyLowPct: null,
      cooldownMinutes: 20,
      hysteresisPct: 1,
      notifyRecovery: false,
    };
    store.close();
    const db = new DatabaseSync(join(dir, CAP_YT_DB_FILE));
    try {
      db.prepare('INSERT OR REPLACE INTO cap_yt_alert_config(id, revision, json, updated_at) VALUES (1, 5, ?, ?)').run(
        JSON.stringify(legacy12),
        Date.UTC(2026, 11, 20, 0, 0, 0),
      );
    } finally {
      db.close();
    }

    const upgradedStore = createCapYtStore({ dir, log: () => {} });
    try {
      const rec = upgradedStore.getAlertConfig();
      assert.equal(rec.revision, 5);
      assert.equal(rec.config.enabled, true, '升级后必须保留原有 enabled=true 而不重置关闭');
      assert.equal(rec.config.impliedApyHighPct, 18);
      assert.equal(rec.config.dumpUpbitDepositTxMinCap, DEFAULT_CAP_YT_ALERT_CONFIG.dumpUpbitDepositTxMinCap);
      assert.equal(rec.config.dumpUpbitRoundTotalMinCap, DEFAULT_CAP_YT_ALERT_CONFIG.dumpUpbitRoundTotalMinCap);
      assert.equal(rec.config.dumpEthGasFundedEnabled, true);
      assert.equal(countActiveCapYtAlertRules(rec.config), 15);
    } finally {
      upgradedStore.close();
    }

    // HTTP 写路径仍严格拒绝缺键或跨字段非法
    assert.throws(() => parseCapYtAlertConfig(legacy12), /缺少字段|不支持的字段/);
    assert.throws(() => parseCapYtAlertConfig({
      ...DEFAULT_CAP_YT_ALERT_CONFIG,
      dumpUpbitDepositTxMinCap: 2_000_000,
      dumpUpbitRoundTotalMinCap: 1_000_000,
    }), /本轮累计充 Upbit 阈值不能小于单笔充 Upbit 阈值/);

    // 模拟回滚：未来版本新增未知键时持久化读路径静默忽略
    const dropped: string[] = [];
    const parsed: CapYtAlertConfig = parsePersistedCapYtAlertConfig(
      { ...DEFAULT_CAP_YT_ALERT_CONFIG, futureToggle: true },
      keys => dropped.push(...keys),
    );
    assert.deepEqual(dropped, ['futureToggle']);
    assert.equal(parsed.dumpNegativePremiumPct, DEFAULT_CAP_YT_ALERT_CONFIG.dumpNegativePremiumPct);
  });
});

test('构建产物隔离与 feed 端到端脱敏：web/dist 与 API 快照绝不含任何服务端追踪地址', async () => {
  const allTrackedAddresses = [
    ...CAP_DUMP_TRACKED_WALLETS.map(w => w.address.toLowerCase()),
    ...CAP_DUMP_UPBIT_DEPOSITS.map(d => d.address.toLowerCase()),
    ...CAP_DUMP_BYBIT_STAGING_DEPOSITS,
    CAP_DUMP_UPBIT_COLD_ADDRESS.toLowerCase(),
    CAP_DUMP_BYBIT_HOT_ADDRESS.toLowerCase(),
  ];

  // 1) 若已构建 web/dist/assets，核验每个 JS/CSS 块零追踪地址泄露
  const assetsDir = join(process.cwd(), 'web', 'dist', 'assets');
  if (existsSync(assetsDir)) {
    const files = readdirSync(assetsDir).filter(f => /\.(js|css)$/.test(f));
    assert.ok(files.length > 0);
    for (const file of files) {
      const content = readFileSync(join(assetsDir, file), 'utf8').toLowerCase();
      for (const addr of allTrackedAddresses) {
        assert.equal(content.includes(addr), false, `前端产物 ${file} 严禁包含服务端追踪地址`);
      }
    }
  }

  // 2) feed 端到端刷新：快照（除公开 contracts 外）绝不含任何追踪地址
  await withTempDir('tp-cap-dump-feed-', async dir => {
    const now = Date.UTC(2026, 11, 21, 20, 30, 0);
    const feed = createCapYtFeed({
      dir,
      now: () => now,
      clients: {
        async fetchOnchainYt() {
          return {
            endpointLabel: 'mock-rpc',
            totalSupply: 18_000_000,
            balances: new Map(),
            blockNumber: CAP_DUMP_BASELINE.anchorBlock + 2,
            blockTimestamp: now,
            dumpWallets: makeFullWallets(),
          };
        },
        async fetchCapCampaign() {
          return {
            asOf: new Date(now).toISOString(),
            startMs: CAP_YT_CAMPAIGN.startMs,
            maturityMs: CAP_YT_CAMPAIGN.maturityMs,
            capTotal: 15_000_000,
            ytTotal: 18_000_000,
            holders: 200,
            cumulativeCapAllocated: 1_500_000,
          };
        },
        async fetchCapAccount() {
          return { asOf: new Date(now).toISOString(), ytBalance: 0, ytTotal: 18_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 };
        },
        async fetchCapTimeseries() { return []; },
        async fetchPendleMarket() {
          return { ytPriceUsd: 0.04, ptPriceUsd: 0.96, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.06, liquidityUsd: 1_000_000, volume24hUsd: 200_000, totalTvlUsd: 10_000_000 };
        },
        async fetchCapPriceAndFunding() {
          return { capPriceUsd: 0.0915, capPriceSource: 'Gate', capPriceAt: now, funding: [], errors: [] };
        },
        async fetchUpbitCapMarket() {
          return makeUpbitRaw(now);
        },
        async fetchCapTransfers(fromBlock, toBlock) {
          return {
            events: [
              rawTransfer(CAP_DUMP_BASELINE.anchorBlock + 1, 0, 'e2e1', BURNER_27E8, UPBIT_DEP_1, 500_000, now - 15_000),
              // 无关散户转账必须被剔除
              rawTransfer(CAP_DUMP_BASELINE.anchorBlock + 1, 1, 'noise', EXTERNAL_RANDOM, UNKNOWN_HOP, 999_999, now - 15_000),
            ],
            scannedFromBlock: fromBlock,
            scannedToBlock: toBlock,
            truncated: false,
            droppedBlocks: 0,
            endpointLabel: 'mock-rpc',
          };
        },
      },
      readEvmWallets: async () => ({ imported: true, wallets: [] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(now).toISOString(), exchanges: [] }),
    });
    // 触发 activeViewer，使 refreshNow 扫描 $CAP Transfer 日志
    feed.view();
    const { snapshot: snap } = await feed.refreshNow();
    assert.ok(snap.dump);
    assert.equal(snap.sources.upbit?.ok, true);
    assert.equal(snap.dump.progress.depositedCap, CAP_DUMP_BASELINE.anchorDepositedCap + 500_000);
    assert.equal(snap.dump.inventory.coreReadCount, 8);
    assert.ok(snap.dump.inventory.corePendingCap !== null && snap.dump.inventory.corePendingCap > 60_000_000);
    const snapJson = JSON.stringify({ ...snap, contracts: null }).toLowerCase();
    for (const addr of allTrackedAddresses) {
      assert.equal(snapJson.includes(addr), false, '快照视图严禁泄露服务端追踪地址');
    }
    assert.equal(ETH_ADDR_RE.test(snapJson), false, '快照视图严禁出现任何 42 位地址');
    feed.close();
  });
});

test('审查回归 P1-1：先全通再单钱包失败不回填旧值，RPC 失败/过期清空链上余额与核心合计', async () => {
  await withTempDir('tp-cap-dump-p1-1-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    try {
      const t0 = Date.UTC(2026, 11, 21, 21, 0, 0);
      const engine = createCapYtAlertEngine({
        store,
        now: () => t0,
        robotName: '主力监控机器人',
        notify: () => true,
        sendTest: async () => {},
      });
      const upbit = buildUpbitMarketView({ raw: makeUpbitRaw(t0), upbitOk: true, refPriceUsd: 0.0915, refPriceSource: 'Bybit', refPriceFresh: true });

      // 1) 首轮全通：8/8 核心实读
      engine.syncDumpOnchainWallets(makeFullWallets(), true);
      const v1 = engine.buildDumpView({ upbit, headBlock: CAP_DUMP_BASELINE.anchorBlock + 1, refPriceUsd: 0.0915, priceOk: true });
      assert.equal(v1.inventory.coreReadCount, 8);
      assert.ok(v1.inventory.corePendingCap !== null && v1.inventory.corePendingCap > 60_000_000);

      // 2) 次轮单钱包 allowFailure 返回 null：绝不能回填首轮旧值
      engine.syncDumpOnchainWallets(makeFullWallets({ res_0de2: { capBalance: null, ethBalance: null } }), true);
      const v2 = engine.buildDumpView({ upbit, headBlock: CAP_DUMP_BASELINE.anchorBlock + 2, refPriceUsd: 0.0915, priceOk: true });
      assert.equal(v2.inventory.coreReadCount, 7);
      assert.equal(v2.inventory.corePendingCap, null);
      assert.equal(v2.inventory.combinedOverhangEstimateCap, null);
      const wRes = v2.wallets.find(w => w.key === 'res_0de2')!;
      assert.equal(wRes.capBalance, null);
      assert.equal(wRes.ethBalance, null);

      // 3) RPC 整源失效：清空全部链上余额，仅保留 Bybit 滞留估算 CAP
      engine.syncDumpOnchainWallets(undefined, false);
      const v3 = engine.buildDumpView({ upbit, headBlock: CAP_DUMP_BASELINE.anchorBlock + 3, refPriceUsd: 0.0915, priceOk: true });
      assert.equal(v3.inventory.coreReadCount, 0);
      assert.equal(v3.inventory.corePendingCap, null);
      assert.equal(v3.wallets.every(w => w.capBalance === null && w.ethBalance === null), true);
      assert.ok(v3.inventory.bybitEstimate.estimatedRemainingCap > 0);
    } finally {
      store.close();
    }
  });
});

test('审查回归 P1-2/P1-3：断层跳块不永久锁死多钱包恢复；区块时间未知禁入 60 分钟窗口', async () => {
  await withTempDir('tp-cap-dump-p1-23-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    try {
      let clock = Date.UTC(2026, 11, 21, 21, 0, 0);
      const engine = createCapYtAlertEngine({
        store,
        now: () => clock,
        robotName: '主力监控机器人',
        notify: () => true,
        sendTest: async () => {},
      });
      const cur = engine.view();
      engine.save({ expectedRevision: cur.revision, config: { ...cur.config, enabled: true, notifyRecovery: true, cooldownMinutes: 5 } });
      const snapAt = (at: number) => makeSnapshot({ now: at });

      // 1) 区块时间未知（blockTimestamp=undefined -> s.at=null）：即使 3 仓 2 通道同时到达也不得误入 60m 窗口触发多钱包告警
      const head0 = CAP_DUMP_BASELINE.anchorBlock + 20;
      const r0 = engine.nextCapDumpScanRange(head0, clock, true)!;
      const noTimeEvents = [
        { ...rawTransfer(head0 - 5, 0, 'nt1', BURNER_27E8, UPBIT_DEP_1, 600_000, clock), blockTimestamp: undefined },
        { ...rawTransfer(head0 - 4, 0, 'nt2', BURNER_6C40, UPBIT_DEP_2, 600_000, clock), blockTimestamp: undefined },
        { ...rawTransfer(head0 - 3, 0, 'nt3', RES_0DE2, UPBIT_DEP_2, 600_000, clock), blockTimestamp: undefined },
      ];
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs(noTimeEvents),
        scannedFromBlock: r0.fromBlock,
        scannedToBlock: r0.toBlock,
        headBlock: head0,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snapAt(clock), clock, r0.epoch);
      engine.flushPollBatch(snapAt(clock), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_multi_wallet_split').length, 0, '缺区块时间不得误触发 60m 多钱包并发告警');
      assert.equal(engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: head0, refPriceUsd: 0.09, priceOk: true }).recentEvents[0]!.at, null);

      // 2) 超过 7200 块断层跳扫，再推进 65 分钟（越过 60m 窗口缺口）-> 触发多钱包告警 -> 再过 65 分钟恢复 -> 再次触发
      clock += 65 * 60_000;
      const farHead = head0 + CAP_DUMP_MAX_CATCHUP_BLOCKS + 500;
      const rGap = engine.nextCapDumpScanRange(farHead, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: [],
        scannedFromBlock: rGap.fromBlock,
        scannedToBlock: rGap.toBlock,
        headBlock: farHead,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snapAt(clock), clock, rGap.epoch);
      engine.flushPollBatch(snapAt(clock), clock);
      assert.equal(engine.view().scan.capDumpState, 'gap_detected');

      clock += 65 * 60_000;
      const h1 = farHead + 10;
      const r1 = engine.nextCapDumpScanRange(h1, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h1 - 2, 0, 'mw1a', BURNER_27E8, UPBIT_DEP_1, 300_000, clock - 60_000),
          rawTransfer(h1 - 2, 1, 'mw1b', BURNER_6C40, UPBIT_DEP_2, 300_000, clock - 45_000),
          rawTransfer(h1 - 1, 0, 'mw1c', RES_0DE2, UPBIT_DEP_2, 300_000, clock - 30_000),
        ]),
        scannedFromBlock: r1.fromBlock,
        scannedToBlock: r1.toBlock,
        headBlock: h1,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snapAt(clock), clock, r1.epoch);
      engine.flushPollBatch(snapAt(clock), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_multi_wallet_split' && h.severity === 'critical').length, 1);

      // 65 分钟后窗口自然清空：即使 ledger.gapBlocks > 0（scanState='gap_detected'），60m 窗口已完整，应正常恢复重武装
      clock += 65 * 60_000;
      const h2 = h1 + 10;
      const r2 = engine.nextCapDumpScanRange(h2, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: [],
        scannedFromBlock: r2.fromBlock,
        scannedToBlock: r2.toBlock,
        headBlock: h2,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snapAt(clock), clock, r2.epoch);
      engine.flushPollBatch(snapAt(clock), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_multi_wallet_split' && h.severity === 'recovery').length, 1, '历史断层后过 60 分钟应能正常恢复重武装');

      // 再次多钱包并发充币：必须再次触发第 2 次 critical 告警
      clock += 10 * 60_000;
      const h3 = h2 + 10;
      const r3 = engine.nextCapDumpScanRange(h3, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h3 - 2, 0, 'mw2a', BURNER_27E8, UPBIT_DEP_1, 300_000, clock - 60_000),
          rawTransfer(h3 - 2, 1, 'mw2b', BURNER_6C40, UPBIT_DEP_2, 300_000, clock - 45_000),
          rawTransfer(h3 - 1, 0, 'mw2c', RES_3C4B, UPBIT_DEP_2, 300_000, clock - 30_000),
        ]),
        scannedFromBlock: r3.fromBlock,
        scannedToBlock: r3.toBlock,
        headBlock: h3,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snapAt(clock), clock, r3.epoch);
      engine.flushPollBatch(snapAt(clock), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_multi_wallet_split' && h.severity === 'critical').length, 2, '恢复重武装后新一轮多钱包并发充币应再次告警');
    } finally {
      store.close();
    }
  });
});

test('审查回归 P1-4/P1-6/P2-3：两跳分批 FIFO 扣减、合并归集子 eventId、飞书失败跨重启补发与新地址直充已知通道', async () => {
  await withTempDir('tp-cap-dump-p1-46-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    try {
      let clock = Date.UTC(2026, 11, 21, 21, 30, 0);
      let failNotify = false;
      const sentCards: FeishuCard[] = [];
      const makeEngine = () => createCapYtAlertEngine({
        store,
        now: () => clock,
        robotName: '主力监控机器人',
        notify: (_text, card) => {
          if (failNotify) return false;
          if (card) sentCards.push(card);
          return true;
        },
        sendTest: async () => {},
      });
      const engine = makeEngine();
      const cur = engine.view();
      engine.save({ expectedRevision: cur.revision, config: { ...cur.config, enabled: true, dumpUpbitDepositTxMinCap: 500_000 } });
      const snap = makeSnapshot({ now: clock });

      // 1) P1-4a 分批两跳归集：burner_6c40 -> HOP_A (5M)，随后分两笔 2M + 3M 归集至 upbit_hot -> 总计归因 5M
      const HOP_A = '0x6666666666666666666666666666666666666661';
      const h1 = CAP_DUMP_BASELINE.anchorBlock + 30;
      const r1 = engine.nextCapDumpScanRange(h1, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h1 - 5, 0, 'split1', BURNER_6C40, HOP_A, 5_000_000, clock - 60_000),
          rawTransfer(h1 - 3, 0, 'split2', HOP_A, CAP_DUMP_UPBIT_HOT_ADDRESS, 2_000_000, clock - 40_000),
          rawTransfer(h1 - 2, 0, 'split3', HOP_A, CAP_DUMP_UPBIT_HOT_ADDRESS, 3_000_000, clock - 20_000),
        ]),
        scannedFromBlock: r1.fromBlock,
        scannedToBlock: r1.toBlock,
        headBlock: h1,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, clock, r1.epoch);
      engine.flushPollBatch(snap, clock);
      assert.equal(engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: h1, refPriceUsd: 0.09, priceOk: true }).progress.depositedCap, CAP_DUMP_BASELINE.anchorDepositedCap + 5_000_000);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_deposit_tx').length, 2, '两笔分批归集均应触发单笔告警');

      // 2) P2-3 已发现新通道后续再次归集：不应在 recentEvents 重复追加 upbit_hot_in
      clock += 60_000;
      const h2 = h1 + 10;
      const r2 = engine.nextCapDumpScanRange(h2, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h2 - 3, 0, 'hop2a', BURNER_6C40, HOP_A, 1_000_000, clock - 30_000),
          rawTransfer(h2 - 2, 0, 'hop2b', HOP_A, CAP_DUMP_UPBIT_HOT_ADDRESS, 1_000_000, clock - 15_000),
        ]),
        scannedFromBlock: r2.fromBlock,
        scannedToBlock: r2.toBlock,
        headBlock: h2,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, clock, r2.epoch);
      engine.flushPollBatch(snap, clock);
      const v2 = engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: h2, refPriceUsd: 0.09, priceOk: true });
      assert.equal(v2.recentEvents.filter(e => e.kind === 'upbit_hot_in').length, 0, '已发现新通道后续归集不得重复追加 upbit_hot_in');

      // 3) P1-4b 合并两跳归集 + P2-3 飞书发送失败后跨进程重启补发，不互相覆盖
      const HOP_B = '0x6666666666666666666666666666666666666662';
      failNotify = true;
      clock += 60_000;
      const h3 = h2 + 10;
      const r3 = engine.nextCapDumpScanRange(h3, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h3 - 4, 0, 'merge1', BURNER_6C40, HOP_B, 1_000_000, clock - 40_000),
          rawTransfer(h3 - 3, 0, 'merge2', RES_0DE2, HOP_B, 1_000_000, clock - 30_000),
          rawTransfer(h3 - 2, 0, 'merge3', HOP_B, CAP_DUMP_UPBIT_HOT_ADDRESS, 2_000_000, clock - 10_000),
        ]),
        scannedFromBlock: r3.fromBlock,
        scannedToBlock: r3.toBlock,
        headBlock: h3,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, clock, r3.epoch);
      engine.flushPollBatch(snap, clock);
      const v3 = engine.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: h3, refPriceUsd: 0.09, priceOk: true });
      const mergeEvents = v3.recentEvents.filter(e => e.blockNumber === h3 - 2 && e.kind === 'upbit_deposit');
      assert.equal(mergeEvents.length, 2, '同笔合并归集拆分的两条归因记录均应保留');
      assert.notEqual(mergeEvents[0]!.eventId, mergeEvents[1]!.eventId, '同笔归集拆分必须拥有唯一子 eventId');

      // 模拟进程重启并恢复飞书：重启后应补发先前失败的两条单笔告警
      failNotify = false;
      clock += 60_000;
      const restarted = makeEngine();
      const cardsBefore = sentCards.length;
      restarted.beginPollBatch();
      restarted.evaluateSnapshot(makeSnapshot({ now: clock }), [], false, clock);
      restarted.flushPollBatch(makeSnapshot({ now: clock }), clock);
      assert.ok(sentCards.length > cardsBefore, '飞书失败的单笔事件重启后应自动补发');
      assert.ok(restarted.view().history.filter(h => h.kind === 'dump_upbit_deposit_tx').length >= 5, '合并归集的两条单笔告警均应送达且不互相覆盖');

      // 4) P1-6 未预置新外部地址直接向已知专属 Upbit 通道充币 -> 必须纳入账本与告警
      clock += 60_000;
      const h4 = h3 + 10;
      const beforeDep = restarted.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: h3, refPriceUsd: 0.09, priceOk: true }).progress.depositedCap;
      const r4 = restarted.nextCapDumpScanRange(h4, clock, true)!;
      restarted.beginPollBatch();
      restarted.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([
          rawTransfer(h4 - 2, 0, 'extdep', EXTERNAL_RANDOM, UPBIT_DEP_1, 4_000_000, clock - 10_000),
        ]),
        scannedFromBlock: r4.fromBlock,
        scannedToBlock: r4.toBlock,
        headBlock: h4,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, makeSnapshot({ now: clock }), clock, r4.epoch);
      restarted.flushPollBatch(makeSnapshot({ now: clock }), clock);
      const afterDep = restarted.buildDumpView({ upbit: buildUpbitMarketView({ raw: null, upbitOk: false, refPriceUsd: 0.09, refPriceSource: null, refPriceFresh: false }), headBlock: h4, refPriceUsd: 0.09, priceOk: true }).progress.depositedCap;
      assert.equal(afterDep, beforeDep + 4_000_000, '新中转地址直充已知专属 Upbit 通道必须计入 depositedCap');
    } finally {
      store.close();
    }
  });
});

test('审查回归 P1-5/P2-1：冷却期内抬高本轮累计阈值立即重武装；买盘骤降旧峰滑出后正常恢复', async () => {
  await withTempDir('tp-cap-dump-p1-5-p2-1-', async dir => {
    const store = createCapYtStore({ dir, log: () => {} });
    try {
      let clock = Date.UTC(2026, 11, 21, 22, 0, 0);
      const engine = createCapYtAlertEngine({
        store,
        now: () => clock,
        robotName: '主力监控机器人',
        notify: () => true,
        sendTest: async () => {},
      });
      const cur = engine.view();
      engine.save({
        expectedRevision: cur.revision,
        config: {
          ...cur.config,
          enabled: true,
          notifyRecovery: true,
          cooldownMinutes: 30,
          dumpUpbitRoundTotalMinCap: 15_000_000,
          dumpUpbitBidWallMinUsd: null,
          dumpUpbitBidWallDropPct: 40,
        },
      });

      // 1) P1-5：t=0 越过 15M 触发累计告警 -> t=+3m（远小于 30m 冷却）抬高阈值到 20M -> t=+5m 越过 20M 立即触发
      const h1 = CAP_DUMP_BASELINE.anchorBlock + 10;
      const r1 = engine.nextCapDumpScanRange(h1, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([rawTransfer(h1 - 1, 0, 'rt1', BURNER_27E8, UPBIT_DEP_1, 6_000_000, clock - 10_000)]),
        scannedFromBlock: r1.fromBlock,
        scannedToBlock: r1.toBlock,
        headBlock: h1,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, makeSnapshot({ now: clock }), clock, r1.epoch);
      engine.flushPollBatch(makeSnapshot({ now: clock }), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_round_total').length, 1);

      clock += 3 * 60_000;
      const cfg2 = engine.view();
      engine.save({ expectedRevision: cfg2.revision, config: { ...cfg2.config, dumpUpbitRoundTotalMinCap: 20_000_000 } });

      clock += 2 * 60_000; // 仅距上次触发 5 分钟（< 30 分钟冷却）
      const h2 = h1 + 10;
      const r2 = engine.nextCapDumpScanRange(h2, clock, true)!;
      engine.beginPollBatch();
      engine.recordCapDumpScanResult({
        signals: sanitizeCapTransferLogs([rawTransfer(h2 - 1, 0, 'rt2', BURNER_27E8, UPBIT_DEP_1, 5_000_000, clock - 10_000)]),
        scannedFromBlock: r2.fromBlock,
        scannedToBlock: r2.toBlock,
        headBlock: h2,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, makeSnapshot({ now: clock }), clock, r2.epoch);
      engine.flushPollBatch(makeSnapshot({ now: clock }), clock);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_round_total').length, 2, '冷却期内上调阈值再次越线不得被旧档位冷却吞掉');

      // 2) P2-1：买盘由 ~$55k 骤降至 ~$14k 触发骤降告警，随后在 ~$14k 持续超 15 分钟旧峰滑出（peak15m < $20k）应正常恢复重武装
      const evalBid = (at: number, sizePerLevel: number) => {
        const upb = buildUpbitMarketView({
          raw: makeUpbitRaw(at, { priceKrw: 135, stepKrw: 0.35, levels: 30, bidSizePerLevel: sizePerLevel }),
          upbitOk: true,
          refPriceUsd: 0.0915,
          refPriceSource: 'Bybit',
          refPriceFresh: true,
        });
        const snap = makeSnapshot({ now: at, dump: engine.buildDumpView({ upbit: upb, headBlock: h2, refPriceUsd: 0.0915, priceOk: true }) });
        engine.beginPollBatch();
        engine.evaluateSnapshot(snap, [], false, at);
        engine.flushPollBatch(snap, at);
        return upb.bid2Usd!;
      };
      const peakUsd = evalBid(clock + 60_000, 80_000); // ~$58k >= $20k
      assert.ok(peakUsd >= 20_000);
      const lowUsd = evalBid(clock + 120_000, 18_000); // ~$13k < $20k, drop ~77% >= 40%
      assert.ok(lowUsd < 20_000);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_bid_wall_drop' && h.severity === 'critical').length, 1);

      // 16 分钟后在低深度采样 2 点，旧 $58k 峰值滑出窗口 -> 应正常恢复而不是永久锁死
      evalBid(clock + 18 * 60_000, 18_000);
      evalBid(clock + 19 * 60_000, 18_000);
      assert.equal(engine.view().history.filter(h => h.kind === 'dump_upbit_bid_wall_drop' && h.severity === 'recovery').length, 1, '旧峰值滑出 15 分钟窗口后买盘骤降规则应正常恢复重武装');
    } finally {
      store.close();
    }
  });
});

test('审查回归 P2-2/P2-4：Upbit 慢响应以请求起点 t0 锚定；CAP 日志超限自动有界二分扫描', async () => {
  // 1) Upbit 慢响应 4 秒：fetchedAt 必须等于请求起点 t0（L049）
  let fakeNow = Date.UTC(2026, 11, 21, 22, 30, 0);
  const startT0 = fakeNow;
  const upbitClients = createCapYtClients({
    now: () => fakeNow,
    fetchImpl: async url => {
      fakeNow += 2_000; // 模拟两次请求各慢 2 秒
      const u = String(url);
      if (u === CAP_YT_URLS.upbitTickerUrl) {
        return new Response(JSON.stringify([
          { market: 'KRW-CAP', trade_price: 135, signed_change_rate: 0.01, acc_trade_volume_24h: 10_000_000, acc_trade_price_24h: 1_350_000_000, timestamp: startT0 },
          { market: 'KRW-USDT', trade_price: 1475, timestamp: startT0 },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([{
        market: 'KRW-CAP',
        timestamp: startT0,
        orderbook_units: [{ bid_price: 134.9, bid_size: 100_000, ask_price: 135.1, ask_size: 100_000 }],
      }]), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const upbitRes = await upbitClients.fetchUpbitCapMarket!();
  assert.equal(upbitRes.fetchedAt, startT0, 'fetchedAt 必须锚定在请求发起时刻 t0');

  // 2) CAP Transfer 40 块范围报 query returned more than 10000 results -> 自动二分缩小块跨度并完整返回事件
  const spans: number[] = [];
  const encodeAddrTopic = (addr: string) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
  const rpcClients = createCapYtClients({
    rpcUrls: ['https://rpc.example.test'],
    now: () => startT0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: unknown[]; id?: number } | Array<{ id: number }>;
      if (Array.isArray(body)) {
        return new Response(JSON.stringify(body.map(item => ({
          jsonrpc: '2.0',
          id: item.id,
          result: { number: `0x${item.id.toString(16)}`, timestamp: `0x${Math.floor(startT0 / 1000).toString(16)}`, hash: `0x${'ab'.repeat(32)}` },
        }))), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'eth_getBlockByNumber') {
        const blkHex = String(body.params?.[0] ?? '0x1');
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: { number: blkHex, timestamp: `0x${Math.floor(startT0 / 1000).toString(16)}`, hash: `0x${'ab'.repeat(32)}` },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const filter = (body.params?.[0] ?? {}) as { fromBlock: string; toBlock: string };
      const fromB = Number.parseInt(filter.fromBlock, 16);
      const toB = Number.parseInt(filter.toBlock, 16);
      const span = toB - fromB + 1;
      spans.push(span);
      if (span > 10) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32005, message: 'query returned more than 10000 results. Try with this block range [0x1971426, 0x1971429].' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const logs = fromB <= 26_681_005 && toB >= 26_681_005
        ? [{
            address: CAP_YT_CONTRACTS.capToken,
            blockNumber: `0x${(26_681_005).toString(16)}`,
            blockHash: `0x${'ab'.repeat(32)}`,
            logIndex: '0x0',
            transactionHash: `0x${'11'.repeat(32)}`,
            topics: [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              encodeAddrTopic(BURNER_27E8),
              encodeAddrTopic(UPBIT_DEP_1),
            ],
            data: `0x${(1_000_000n * 10n ** 18n).toString(16).padStart(64, '0')}`,
          }]
        : [];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: logs }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const scanRes = await rpcClients.fetchCapTransfers!(26_681_000, 26_681_039);
  assert.ok(spans.includes(40) && spans.some(s => s <= 10), '应从 40 块自动二分缩小到 <=10 块并完成扫描');
  assert.equal(scanRes.events.length, 1);
  assert.equal(scanRes.events[0]!.amountCap, 1_000_000);
});

test('P2-A/P2-B：限流不触发二分放大、多 RPC 保留块超限并优先二分、追赶期缺时间第 1 跳仍可匹配历史第 2 跳', async () => {
  const startT0 = Date.UTC(2026, 11, 22, 11, 0, 0);

  // 1. 限流报错（JSON-RPC rate limit exceeded / Too Many Requests）禁止触发二分放大请求
  const rateLimitSpans: number[] = [];
  const rateLimitClients = createCapYtClients({
    rpcUrls: ['https://rpc-rate-limit.example.test'],
    now: () => startT0,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { params?: Array<{ fromBlock: string; toBlock: string }> };
      const filter = body.params?.[0];
      if (filter) {
        rateLimitSpans.push(Number.parseInt(filter.toBlock, 16) - Number.parseInt(filter.fromBlock, 16) + 1);
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32005, message: 'Too Many Requests: compute units per second limit exceeded' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  await assert.rejects(
    () => rateLimitClients.fetchCapTransfers!(26_681_000, 26_681_039),
    /Too Many Requests/i,
    '限流错误应直接抛出而非二分放大',
  );
  assert.deepEqual(rateLimitSpans, [40], '限流时只应发起 1 次 40 块请求，不得二分');

  // 2. 主 RPC 返回 HTTP 413 超限、备 RPC 返回 502 时：不给主 RPC 记冷却且不被 502 掩盖，主 RPC 自动二分成功
  const multiCalls: Array<{ url: string; span: number }> = [];
  const multiClients = createCapYtClients({
    rpcUrls: ['https://rpc-primary.example.test', 'https://rpc-backup.example.test'],
    now: () => startT0,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: unknown[] } | Array<{ id: number }>;
      if (Array.isArray(body)) {
        return new Response(JSON.stringify(body.map(item => ({
          jsonrpc: '2.0',
          id: item.id,
          result: { number: `0x${item.id.toString(16)}`, timestamp: `0x${Math.floor(startT0 / 1000).toString(16)}`, hash: `0x${'ab'.repeat(32)}` },
        }))), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (body.method === 'eth_getBlockByNumber') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { number: String(body.params?.[0] ?? '0x1'), timestamp: `0x${Math.floor(startT0 / 1000).toString(16)}`, hash: `0x${'ab'.repeat(32)}` },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const filter = (body.params?.[0] ?? {}) as { fromBlock: string; toBlock: string };
      const fromB = Number.parseInt(filter.fromBlock, 16);
      const toB = Number.parseInt(filter.toBlock, 16);
      const span = toB - fromB + 1;
      multiCalls.push({ url, span });
      if (url.includes('rpc-backup')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (span > 20) {
        return new Response('Payload Too Large', { status: 413 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const multiRes = await multiClients.fetchCapTransfers!(26_681_000, 26_681_039);
  assert.equal(multiRes.events.length, 0);
  assert.ok(
    multiCalls.some(c => c.url.includes('rpc-primary') && c.span === 40)
    && multiCalls.some(c => c.url.includes('rpc-primary') && c.span === 20),
    '主 RPC 返回 413 后不应被备 RPC 502 掩盖或误冷却，应直接在主 RPC 上二分成功',
  );

  // 3. 追赶期两跳第 1 跳缺块时间（经持久化恢复后保留 timeKnown=false）、第 2 跳带更早历史块时间仍成功归因
  const tracker1 = createCapDumpTracker();
  const baseBlock = 26_681_000;
  const freshHop = '0x6666666666666666666666666666666666666666';
  const catchupNow = startT0;
  const hop2RealBlockAt = catchupNow - 10 * 60_000;
  tracker1.recordScanResult({
    headBlock: baseBlock + 120,
    scannedFromBlock: baseBlock,
    scannedToBlock: baseBlock + 12,
    droppedBlocks: 0,
    truncated: false,
    endpointLabel: 'mock',
    signals: sanitizeCapTransferLogs([
      rawTransfer(baseBlock + 10, 0, 'p2b1', BURNER_27E8, freshHop, 600_000),
    ]),
  }, DEFAULT_CAP_YT_ALERT_CONFIG, catchupNow);
  const savedCursor = tracker1.serializeCursor();
  const parsed = parseCapDumpLedgerMeta(savedCursor);
  assert.equal(parsed.pendingHops.length, 1);
  assert.equal(parsed.pendingHops[0]!.timeKnown, false, '缺块时间第 1 跳持久化后应保留 timeKnown=false');

  const tracker2 = createCapDumpTracker();
  tracker2.restore(savedCursor, null, null);
  tracker2.recordScanResult({
    headBlock: baseBlock + 120,
    scannedFromBlock: baseBlock + 13,
    scannedToBlock: baseBlock + 39,
    droppedBlocks: 0,
    truncated: false,
    endpointLabel: 'mock',
    signals: sanitizeCapTransferLogs([
      rawTransfer(baseBlock + 15, 0, 'p2b2', freshHop, CAP_DUMP_UPBIT_HOT_ADDRESS, 600_000, hop2RealBlockAt),
    ]),
  }, DEFAULT_CAP_YT_ALERT_CONFIG, catchupNow + 10_000);
  assert.equal(
    tracker2.depositedCap(),
    CAP_DUMP_BASELINE.anchorDepositedCap + 600_000,
    '追赶期第 1 跳缺时间时，重启恢复后第 2 跳带更早历史块时间仍应按区块跨度成功归因',
  );
  assert.equal(parseCapDumpLedgerMeta(tracker2.serializeCursor()).pendingHops.length, 0);
});
