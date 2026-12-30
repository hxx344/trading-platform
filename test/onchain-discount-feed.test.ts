import assert from 'node:assert/strict';
import test from 'node:test';
import { createOnchainDiscountFeed } from '../src/onchain-discount/feed.ts';
import type { OnchainDiscountClients } from '../src/onchain-discount/clients.ts';
import type { DexMarketSnapshot, SupplyChainSnapshot } from '../src/onchain-discount/types.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('P1-7: 在途轮询期间删除或停用标的阻断孤儿回写与误告警，清理告警活跃计数与未命中旧缓存并正确统计并发 polling', async () => {
  let now = 1_767_200_000_000;
  let dexRound = 0;
  let releaseFirstFullDex: (() => void) | null = null;
  const firstFullStarted = deferred<void>();
  const notifiedTargets: string[] = [];

  const makeDex = (price: number): DexMarketSnapshot => ({
    onchainPriceUsd: price,
    totalLiquidityUsd: 1_000_000,
    poolCount: 1,
    primaryPool: null,
    volumeM5Usd: 100_000,
    volumeH1Usd: 1_000_000,
    volumeH24Usd: 2_000_000,
    buysM5: 5,
    sellsM5: 45,
    buysH1: 20,
    sellsH1: 180,
    sellPressureM5: 0.9,
    sellPressureH1: 0.9,
    volumeSpikeRatio: 10,
    volumeToLiquidity1h: 1.0,
    priceChangeM5Pct: -15,
    priceChangeH1Pct: -35,
    fetchedAt: now,
  });

  const makeSupply = (raw: string): SupplyChainSnapshot => ({
    totalSupplyRaw: raw,
    totalSupplyFormatted: Number(raw) / 1e9,
    resolvedDecimals: 9,
    blockNumber: 21_500_000,
    blockTimestampMs: now - 5_000,
    fresh: true,
    onchainExchangeRate: null,
    paused: false,
    rpcLabel: 'fake',
    error: null,
  });

  const clients: OnchainDiscountClients = {
    fetchTopMarkets: async () => ({ coins: [], updatedAt: now, fresh: true }),
    fetchSpotReferences: async syms => new Map(syms.map(sym => [sym, {
      anchorSymbol: sym,
      priceUsd: 100,
      quorum: 'multi_venue',
      venueCount: 3,
      dispersionPct: 0.1,
      venues: [],
      updatedAt: now,
    }])),
    fetchDexSnapshots: async targets => {
      dexRound++;
      // 第 2 轮（自定义标的存在时的全量轮询）故意挂起等待并发删改
      if (dexRound === 2) {
        firstFullStarted.resolve();
        await new Promise<void>(resolve => { releaseFirstFullDex = resolve; });
      }
      // 第 4 轮模拟 DexScreener 429 冷却，返回空 map
      if (dexRound >= 4) return new Map();
      return new Map(targets.map(t => [t.id, makeDex(60)]));
    },
    fetchSupplySnapshots: async targets => new Map(targets.map(t => [t.id, makeSupply('100000000000000')])),
    scanEvmMintForensics: async ({ target }) => ({
      summary: {
        status: 'ok',
        scannedFromBlock: 21_499_701,
        scannedToBlock: 21_500_000,
        mintEventCount1h: 1,
        mintAmount1h: 10_000,
        mintUsd1h: 1_000_000,
        burnAmount1h: 0,
        netMintAmount1h: 10_000,
        mintPctOfSupply1h: 10,
        mintToLiquidityRatio: 1.0,
        maxRecipientSoldRatio: 0.8,
        topRecipients: [],
        scannedAt: now,
        error: null,
      },
      events: [{
        targetId: target.id,
        chainId: target.chainId,
        txHash: `0x${'1'.repeat(64)}`,
        logIndex: 0,
        blockNumber: 21_499_999,
        blockTimestampMs: now,
        recipient: `0x${'2'.repeat(40)}`,
        amountRaw: '10000000000000',
        amountFormatted: 10_000,
        amountUsd: 1_000_000,
        transferredOutRatio: 0.8,
        observedAt: now,
      }],
    }),
    getSourceHealth: () => [],
    close: async () => undefined,
  };

  const feed = createOnchainDiscountFeed({
    dir: ':memory:',
    clock: () => now,
    clients,
    alertRobotName: '行情告警机器人',
    alertOutboxAvailable: true,
    alertNotify: (_text, _card, keys) => {
      notifiedTargets.push(keys?.[0] ?? '');
      return true;
    },
  });

  // 开启告警并添加 1 个自定义标的
  feed.saveAlerts({
    enabled: true,
    minDiscountPct: 3,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5,
    alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
    cooldownMinutes: 30,
    includeStablecoins: false,
    notifyRecovery: true,
  });
  const afterSave = feed.saveTarget({
    anchorSymbol: 'NEAR',
    tokenSymbol: 'wNEAR',
    chainId: 1,
    tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
    decimals: 9,
    category: 'bridged',
  });
  const customTarget = afterSave.items.find(i => i.target.tokenSymbol === 'WNEAR')!.target;

  // 第 1 轮先让 customTarget 触发活跃告警，确认 activeCount >= 1
  await feed.refreshNow(customTarget.id);
  assert.equal(feed.alertsView().activeCount, 1);
  assert.ok(feed.detailView(customTarget.id, '24h').item?.dex !== null);

  // 第 2 轮启动全量轮询并挂起，同时并发跑单币刷新验证 inFlightCount 计数
  now += 60_000;
  const fullPollPromise = feed.refreshNow(null);
  await firstFullStarted.promise;
  assert.equal(feed.stateView().polling, true);

  // 在途期间并发完成一次单币刷新，结束后 fullPoll 仍在途，polling 必须仍为 true
  await feed.refreshNow('curated:1:wtao');
  assert.equal(feed.stateView().polling, true, '并发单币刷新结束后，仍在途的全量轮询不得被清成 polling=false');
  assert.equal(feed.alertsView().activeCount, 2, 'customTarget 与 wtao 两条均处于活跃告警');

  // 在途期间删除 customTarget，并停用 curated:1:wbtc
  notifiedTargets.length = 0;
  feed.deleteTarget(customTarget.id);
  assert.equal(feed.alertsView().activeCount, 1, '删除活跃告警标的必须同步清除内存 activeCount（仅剩 wtao）');

  const wbtc = feed.stateView().items.find(i => i.target.id === 'curated:1:wbtc')!.target;
  feed.saveTarget({
    id: wbtc.id,
    anchorSymbol: wbtc.anchorSymbol,
    tokenSymbol: wbtc.tokenSymbol,
    chainId: wbtc.chainId,
    tokenAddress: wbtc.tokenAddress,
    decimals: wbtc.decimals,
    category: wbtc.category,
    enabled: false,
  });

  // 释放全量轮询完成
  releaseFirstFullDex!();
  await fullPollPromise;
  assert.equal(feed.stateView().polling, false);

  // 验证已删 customTarget 绝未复活快照/mintEvents/告警；已停用 wbtc 未写入本轮快照
  assert.equal(feed.detailView(customTarget.id, '24h').item, null);
  assert.equal(notifiedTargets.some(k => k.includes(customTarget.id)), false, '已删标的不得在途回写触发误告警');
  assert.equal(notifiedTargets.some(k => k.includes(wbtc.id)), false, '在途停用标的不得触发误告警');
  assert.equal(feed.stateView().items.find(i => i.target.id === wbtc.id)?.latest, null);

  // 第 4 轮全量轮询期间 DexScreener 返回空（429 冷却）时，wtao 旧 dexCache 与未跑取证的 forensicsCache 均必须同步清除
  now += 60_000;
  await feed.refreshNow(null);
  const wtaoItem = feed.stateView().items.find(i => i.target.id === 'curated:1:wtao')!;
  assert.equal(wtaoItem.latest?.onchainPriceUsd, null);
  assert.equal(wtaoItem.dex, null, '本轮未命中 DEX 时旧 dexCache 必须清理');
  assert.equal(wtaoItem.mintForensics, null, '本轮未跑取证时旧 forensicsCache 必须清理');

  feed.close();
});

test('P1-1 / P1-3 / L049: 后台主循环同步回写 auto_top100 链上真实精度、过期块头不写库不取证并扣除执行耗时', async () => {
  let now = 1_767_300_000_000;
  let scanCalls = 0;
  const pyusdScan: { resolvedDecimals?: number | null; targetDecimals?: number } = {};
  let staleMode = false;

  const pyusdAddr = '0x6c3ea9036406852006290770bedfcaba0e23a0e8';
  const clients: OnchainDiscountClients = {
    fetchTopMarkets: async () => ({
      coins: [{
        coinId: 'paypal-usd',
        symbol: 'PYUSD',
        name: 'PayPal USD',
        marketCapRank: 40,
        marketCapUsd: 1_000_000_000,
        circulatingSupply: 1_000_000_000,
        currentPriceUsd: 1.0,
        platforms: { 1: pyusdAddr },
      }],
      updatedAt: now,
      fresh: true,
    }),
    fetchSpotReferences: async syms => new Map(syms.map(s => [s, {
      anchorSymbol: s,
      priceUsd: 3000,
      quorum: 'multi_venue',
      venueCount: 2,
      dispersionPct: 0.1,
      venues: [],
      updatedAt: now,
    }])),
    fetchDexSnapshots: async targets => new Map(targets.map(t => [t.id, {
      onchainPriceUsd: t.tokenSymbol === 'PYUSD' ? 0.92 : 3400,
      totalLiquidityUsd: 2_000_000,
      poolCount: 1,
      primaryPool: null,
      volumeM5Usd: 50_000,
      volumeH1Usd: 500_000,
      volumeH24Usd: 5_000_000,
      buysM5: 5,
      sellsM5: 25,
      buysH1: 30,
      sellsH1: 120,
      sellPressureM5: 0.83,
      sellPressureH1: 0.8,
      volumeSpikeRatio: 4,
      volumeToLiquidity1h: 0.25,
      priceChangeM5Pct: -3,
      priceChangeH1Pct: -8,
      fetchedAt: now,
    }])),
    fetchSupplySnapshots: async targets => {
      // 模拟轮询网络耗时 4 秒以核验 L049 扣减耗时
      now += 4_000;
      const out = new Map<string, SupplyChainSnapshot>();
      for (const t of targets) {
        if (staleMode) {
          out.set(t.id, {
            totalSupplyRaw: '1000000000',
            totalSupplyFormatted: 1000,
            resolvedDecimals: 6,
            blockNumber: 21_000_000,
            blockTimestampMs: now - 20 * 60_000,
            fresh: false,
            onchainExchangeRate: 1.2,
            paused: true,
            rpcLabel: 'stale',
            error: '链上区块时间已过期或超前',
          });
        } else {
          out.set(t.id, {
            totalSupplyRaw: '500000000000000',
            totalSupplyFormatted: 500_000_000,
            resolvedDecimals: t.tokenSymbol === 'PYUSD' ? 6 : t.decimals,
            blockNumber: 21_600_000,
            blockTimestampMs: now - 5_000,
            fresh: true,
            onchainExchangeRate: t.category === 'lst_exchange_rate' ? 1.2 : null,
            paused: false,
            rpcLabel: 'fresh',
            error: null,
          });
        }
      }
      return out;
    },
    scanEvmMintForensics: async params => {
      scanCalls++;
      if (params.target.tokenSymbol === 'PYUSD') {
        pyusdScan.resolvedDecimals = params.resolvedDecimals;
        pyusdScan.targetDecimals = params.target.decimals;
      }
      return {
        summary: {
          status: 'ok',
          scannedFromBlock: 21_599_701,
          scannedToBlock: 21_600_000,
          mintEventCount1h: 0,
          mintAmount1h: 0,
          mintUsd1h: 0,
          burnAmount1h: 0,
          netMintAmount1h: 0,
          mintPctOfSupply1h: 0,
          mintToLiquidityRatio: 0,
          maxRecipientSoldRatio: null,
          topRecipients: [],
          scannedAt: now,
          error: null,
        },
        events: [],
      };
    },
    getSourceHealth: () => [],
    close: async () => undefined,
  };

  const feed = createOnchainDiscountFeed({
    dir: ':memory:',
    clock: () => now,
    pollIntervalMs: 30_000,
    clients,
  });

  // 1) loop() 第一轮：自动发现 PYUSD 并回写 decimals=6，且 L049 扣除 4s 执行耗时后 pause(26_000)
  const observedWaits: number[] = [];
  let stopLoop = false;
  await feed.loop({
    stopped: () => stopLoop,
    pause: async ms => {
      observedWaits.push(ms);
      stopLoop = true;
    },
  });

  const pyusdItem = feed.stateView().items.find(i => i.target.tokenSymbol === 'PYUSD');
  assert.ok(pyusdItem, 'Top100 应自动发现 PYUSD');
  assert.equal(pyusdItem!.target.decimals, 6, 'auto_top100 应将链上核实的 decimals=6 持久化回库');
  assert.equal(pyusdScan.targetDecimals, 6);
  assert.equal(pyusdScan.resolvedDecimals, 6);
  assert.equal(observedWaits[0], 26_000, 'L049：轮询间隔 30s 扣除 4s 耗时后应等待 26s');

  // 2) 切换到 staleMode（过期区块头）：不得调用 scanEvmMintForensics，且落盘 onchainExchangeRate 必须为 null
  staleMode = true;
  scanCalls = 0;
  now += 60_000;
  await feed.refreshNow('curated:1:wsteth');
  assert.equal(scanCalls, 0, '过期区块头不得发起 EVM Mint 日志取证');
  const wstItem = feed.stateView().items.find(i => i.target.id === 'curated:1:wsteth')!;
  assert.equal(wstItem.latest?.onchainExchangeRate, null, '过期区块头不得将旧汇率按当前时间落盘');

  feed.close();
});

test('v0.432.2-P1-1-feed: feed 区分 marketsAt 与 directoryUpdatedAt，目录补拉成功即触发 Top100 同步而不篡改现货兜底时钟', async () => {
  const t0 = 1_767_400_000_000;
  let now = t0;
  let dirReady = false;
  const observedCgUpdatedAt: Array<number | null | undefined> = [];

  const clients: OnchainDiscountClients = {
    fetchTopMarkets: async () => ({
      coins: [{
        coinId: 'custom-new-top',
        symbol: 'NEWTOP',
        name: 'NewTop',
        marketCapRank: 66,
        marketCapUsd: 900_000_000,
        circulatingSupply: 100_000_000,
        currentPriceUsd: 9,
        platforms: dirReady ? { 1: '0x7777777777777777777777777777777777777777' } : {},
      }],
      updatedAt: t0,
      directoryUpdatedAt: dirReady ? now : null,
      fresh: true,
    }),
    fetchSpotReferences: async (syms, _cgPrices, _signal, cgUpdatedAt) => {
      observedCgUpdatedAt.push(cgUpdatedAt);
      return new Map(syms.map(s => [s, {
        anchorSymbol: s,
        priceUsd: 10,
        quorum: 'multi_venue',
        venueCount: 2,
        dispersionPct: 0.1,
        venues: [],
        updatedAt: now,
      }]));
    },
    fetchDexSnapshots: async () => new Map(),
    fetchSupplySnapshots: async () => new Map(),
    scanEvmMintForensics: async () => ({
      summary: {
        status: 'ok', scannedFromBlock: 1, scannedToBlock: 1,
        mintEventCount1h: 0, mintAmount1h: 0, mintUsd1h: 0, burnAmount1h: 0, netMintAmount1h: 0,
        mintPctOfSupply1h: 0, mintToLiquidityRatio: 0, maxRecipientSoldRatio: null,
        topRecipients: [], scannedAt: now, error: null,
      },
      events: [],
    }),
    getSourceHealth: () => [],
    close: async () => undefined,
  };

  const feed = createOnchainDiscountFeed({ dir: ':memory:', clock: () => now, clients });
  await feed.refreshNow(null);
  assert.equal(feed.stateView().items.some(i => i.target.tokenSymbol === 'NEWTOP'), false);
  assert.equal(observedCgUpdatedAt[0], t0);

  // 4 分钟后目录补拉成功：updatedAt 仍是 t0，directoryUpdatedAt 为 t0+4m -> feed 同步入库 NEWTOP，但透传给现货兜底的 cgUpdatedAt 仍严格是 t0
  now = t0 + 4 * 60_000;
  dirReady = true;
  await feed.refreshNow(null);
  assert.equal(feed.stateView().items.some(i => i.target.tokenSymbol === 'NEWTOP'), true, '目录补拉成功后必须立刻触发 Top100 入库');
  assert.equal(observedCgUpdatedAt[1], t0, '目录补拉不得篡改传给现货兜底的 coingeckoUpdatedAt');

  feed.close();
});
