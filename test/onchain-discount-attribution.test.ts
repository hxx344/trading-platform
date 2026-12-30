import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeSupplyDeltaPct,
  evaluateAttribution,
  resolveFairPriceUsd,
  shouldRunMintForensics,
} from '../src/onchain-discount/attribution.ts';
import { buildCuratedTargets } from '../src/onchain-discount/registry.ts';
import type {
  DexMarketSnapshot,
  MintForensicsSummary,
  OnchainDiscountTarget,
  SpotReferenceSnapshot,
  SupplyChainSnapshot,
} from '../src/onchain-discount/types.ts';

const NOW = 1_767_100_000_000;
const curated = buildCuratedTargets(NOW);
const wtaoTarget = curated.find(t => t.id === 'curated:1:wtao')!;
const wstEthTarget = curated.find(t => t.id === 'curated:1:wsteth')!;
const usdcTarget = curated.find(t => t.id === 'curated:1:usdc')!;

function makeSpot(anchorSymbol: string, priceUsd: number, quorum: SpotReferenceSnapshot['quorum'] = 'multi_venue'): SpotReferenceSnapshot {
  return {
    anchorSymbol,
    priceUsd,
    quorum,
    venueCount: quorum === 'multi_venue' ? 4 : quorum === 'single_venue' ? 1 : 0,
    dispersionPct: 0.12,
    venues: [],
    updatedAt: NOW,
  };
}

function makeDex(overrides: Partial<DexMarketSnapshot> = {}): DexMarketSnapshot {
  return {
    onchainPriceUsd: 100,
    totalLiquidityUsd: 2_000_000,
    poolCount: 2,
    primaryPool: null,
    volumeM5Usd: 150_000,
    volumeH1Usd: 1_500_000,
    volumeH24Usd: 6_000_000,
    buysM5: 10,
    sellsM5: 35,
    buysH1: 60,
    sellsH1: 180,
    sellPressureM5: 0.7778,
    sellPressureH1: 0.75,
    volumeSpikeRatio: 6.0,
    volumeToLiquidity1h: 0.75,
    priceChangeM5Pct: -12,
    priceChangeH1Pct: -35,
    fetchedAt: NOW,
    ...overrides,
  };
}

function makeSupply(raw: string, decimals: number, overrides: Partial<SupplyChainSnapshot> = {}): SupplyChainSnapshot {
  return {
    totalSupplyRaw: raw,
    totalSupplyFormatted: Number(raw) / (10 ** decimals),
    blockNumber: 21_500_000,
    blockTimestampMs: NOW - 12_000,
    fresh: true,
    onchainExchangeRate: null,
    paused: false,
    rpcLabel: 'eth.public',
    error: null,
    ...overrides,
  };
}

function makeMint(overrides: Partial<MintForensicsSummary> = {}): MintForensicsSummary {
  return {
    status: 'ok',
    scannedFromBlock: 21_499_701,
    scannedToBlock: 21_500_000,
    mintEventCount1h: 0,
    mintAmount1h: 0,
    mintUsd1h: 0,
    burnAmount1h: 0,
    netMintAmount1h: 0,
    mintPctOfSupply1h: 0,
    mintToLiquidityRatio: 0,
    maxRecipientSoldRatio: null,
    topRecipients: [],
    scannedAt: NOW,
    error: null,
    ...overrides,
  };
}

test('computeSupplyDeltaPct 使用 BigInt 缩放避免 18 位小数精度丢失', () => {
  const base = '1000000000000000000000000'; // 1,000,000 * 1e18
  const curr = '1052500000000000000000000'; // +5.25%
  assert.equal(computeSupplyDeltaPct(curr, base), 5.25);
  assert.equal(computeSupplyDeltaPct(curr, '0'), null);
  assert.equal(computeSupplyDeltaPct('invalid', base), null);
});

test('wTAO 黑客跨链桥涌入砸盘场景判定为 mint_and_dump 或 overmint（绝不误判为纯砸盘）', () => {
  // 模拟 2026-12-30 wTAO：原有 200,000 wTAO，1h 新增桥铸造 15,000 wTAO（+7.5%）并迅速转出 92% 砸盘，导致折价 40%
  const res = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 96, totalLiquidityUsd: 1_500_000 }),
    supply: makeSupply('215000000000000', 9), // 215,000 wTAO (decimals=9)
    baselines: {
      supplyRaw15m: '200000000000000',
      supplyRaw1h: '200000000000000',
      supplyRaw24h: '200000000000000',
      exchangeRate24h: null,
    },
    mint: makeMint({
      mintEventCount1h: 4,
      mintAmount1h: 15_000,
      mintUsd1h: 2_400_000,
      mintPctOfSupply1h: 7.5,
      mintToLiquidityRatio: 1.6,
      maxRecipientSoldRatio: 0.92,
    }),
  });
  assert.equal(res.verdict, 'mint_and_dump');
  assert.equal(res.discountPct, 40);
  assert.equal(res.evidence.supplyDelta1hPct, 7.5);
  assert.equal(res.evidence.mintedSoldRatio, 0.92);
});

test('无限增发/超发漏洞场景（+80% 供给暴增）直接判定为 overmint', () => {
  const res = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 24, totalLiquidityUsd: 1_200_000 }),
    supply: makeSupply('360000000000000', 9),
    baselines: {
      supplyRaw15m: '200000000000000',
      supplyRaw1h: '200000000000000',
      supplyRaw24h: '200000000000000',
      exchangeRate24h: null,
    },
    mint: makeMint({
      mintEventCount1h: 1,
      mintAmount1h: 160_000,
      mintUsd1h: 25_600_000,
      mintPctOfSupply1h: 80,
      mintToLiquidityRatio: 21.33,
      maxRecipientSoldRatio: 0.98,
    }),
  });
  assert.equal(res.verdict, 'overmint');
  assert.equal(res.discountPct, 85);
});

test('冷启动尚无 1h SQLite 基线时，若 Mint 日志已捕获大额铸造仍能立即识别 mint_and_dump', () => {
  const res = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 112, totalLiquidityUsd: 1_000_000 }),
    supply: makeSupply('210000000000000', 9),
    baselines: { supplyRaw15m: null, supplyRaw1h: null, supplyRaw24h: null, exchangeRate24h: null },
    mint: makeMint({
      mintEventCount1h: 2,
      mintAmount1h: 10_000,
      mintUsd1h: 1_600_000,
      mintPctOfSupply1h: 5.0,
      mintToLiquidityRatio: 1.6,
      maxRecipientSoldRatio: 0.85,
    }),
  });
  assert.equal(res.verdict, 'mint_and_dump');
});

test('存量纯砸盘场景：供给平稳 + Mint 干净 + 明确 DEX 卖压 => dump', () => {
  const res = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 148, totalLiquidityUsd: 2_500_000, sellPressureH1: 0.78 }),
    supply: makeSupply('200000000000000', 9),
    baselines: {
      supplyRaw15m: '200000000000000',
      supplyRaw1h: '200000000000000',
      supplyRaw24h: '199500000000000',
      exchangeRate24h: null,
    },
    mint: makeMint({ status: 'ok', mintEventCount1h: 0, mintAmount1h: 0, mintToLiquidityRatio: 0 }),
  });
  assert.equal(res.verdict, 'dump');
  assert.equal(res.confidence, 'high');
  assert.equal(res.discountPct, 7.5);
});

test('fail-closed：冷启动缺 1h 基线或 Mint 日志截断或 RPC 过期或仅 CoinGecko 兜底时禁止误判为 dump', () => {
  // 1) 缺 1h 基线
  const noBase = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 144 }),
    supply: makeSupply('200000000000000', 9),
    baselines: { supplyRaw15m: null, supplyRaw1h: null, supplyRaw24h: null, exchangeRate24h: null },
    mint: makeMint({ status: 'ok' }),
  });
  assert.equal(noBase.verdict, 'inconclusive');
  assert.ok(noBase.evidence.missingEvidence.some(m => m.includes('1 小时供给历史基线')));

  // 2) Mint 日志扫描截断
  const truncated = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 144 }),
    supply: makeSupply('200000000000000', 9),
    baselines: { supplyRaw15m: '200000000000000', supplyRaw1h: '200000000000000', supplyRaw24h: '200000000000000', exchangeRate24h: null },
    mint: makeMint({ status: 'truncated' }),
  });
  assert.equal(truncated.verdict, 'inconclusive');
  assert.ok(truncated.evidence.missingEvidence.some(m => m.includes('截断')));

  // 3) 现货仅 CoinGecko 兜底
  const cgOnly = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160, 'coingecko_fallback'),
    dex: makeDex({ onchainPriceUsd: 144 }),
    supply: makeSupply('200000000000000', 9),
    baselines: { supplyRaw15m: '200000000000000', supplyRaw1h: '200000000000000', supplyRaw24h: '200000000000000', exchangeRate24h: null },
    mint: makeMint({ status: 'ok' }),
  });
  assert.equal(cgOnly.verdict, 'inconclusive');
  assert.ok(cgOnly.evidence.missingEvidence.some(m => m.includes('CoinGecko')));

  // 4) RPC 供给过期
  const staleSup = evaluateAttribution({
    target: wtaoTarget,
    spot: makeSpot('TAO', 160),
    dex: makeDex({ onchainPriceUsd: 144 }),
    supply: makeSupply('200000000000000', 9, { fresh: false, error: 'RPC 超时' }),
    baselines: { supplyRaw15m: '200000000000000', supplyRaw1h: '200000000000000', supplyRaw24h: '200000000000000', exchangeRate24h: null },
    mint: makeMint({ status: 'ok' }),
  });
  assert.equal(staleSup.verdict, 'inconclusive');
});

test('LST 汇率锚定：读取链上汇率计算公允价；读不到汇率 fail-closed；汇率下跌 >0.3% 判 rate_anomaly', () => {
  // 正常汇率 1.20，ETH $3000 => 公允价 $3600；链上 $3590（折价 0.28%）=> normal
  const normalRes = evaluateAttribution({
    target: wstEthTarget,
    spot: makeSpot('ETH', 3000),
    dex: makeDex({ onchainPriceUsd: 3590 }),
    supply: makeSupply('3000000000000000000000000', 18, { onchainExchangeRate: 1.2 }),
    baselines: { supplyRaw15m: '3000000000000000000000000', supplyRaw1h: '3000000000000000000000000', supplyRaw24h: '3000000000000000000000000', exchangeRate24h: 1.1995 },
    mint: null,
  });
  assert.equal(normalRes.fairPriceUsd, 3600);
  assert.equal(normalRes.verdict, 'normal');

  // 读不到链上汇率 => 绝不按 1:1 假锚价估算
  const noRate = resolveFairPriceUsd(wstEthTarget, makeSpot('ETH', 3000), makeSupply('3000000000000000000000000', 18, { onchainExchangeRate: null }));
  assert.equal(noRate.fairPriceUsd, null);
  const noRateEval = evaluateAttribution({
    target: wstEthTarget,
    spot: makeSpot('ETH', 3000),
    dex: makeDex({ onchainPriceUsd: 3500 }),
    supply: makeSupply('3000000000000000000000000', 18, { onchainExchangeRate: null }),
    baselines: { supplyRaw15m: null, supplyRaw1h: null, supplyRaw24h: null, exchangeRate24h: 1.2 },
    mint: null,
  });
  assert.equal(noRateEval.verdict, 'inconclusive');

  // LST 汇率 24h 异常下跌 -1.5% => rate_anomaly
  const slashed = evaluateAttribution({
    target: wstEthTarget,
    spot: makeSpot('ETH', 3000),
    dex: makeDex({ onchainPriceUsd: 3500 }),
    supply: makeSupply('3000000000000000000000000', 18, { onchainExchangeRate: 1.182 }),
    baselines: { supplyRaw15m: '3000000000000000000000000', supplyRaw1h: '3000000000000000000000000', supplyRaw24h: '3000000000000000000000000', exchangeRate24h: 1.2 },
    mint: null,
  });
  assert.equal(slashed.verdict, 'rate_anomaly');
});

test('稳定币固定锚定 $1.00 且合约 paused=true 判 rate_anomaly', () => {
  const pausedRes = evaluateAttribution({
    target: usdcTarget,
    spot: null,
    dex: makeDex({ onchainPriceUsd: 0.998 }),
    supply: makeSupply('40000000000000000', 6, { paused: true }),
    baselines: { supplyRaw15m: '40000000000000000', supplyRaw1h: '40000000000000000', supplyRaw24h: '40000000000000000', exchangeRate24h: null },
    mint: null,
  });
  assert.equal(pausedRes.fairPriceUsd, 1.0);
  assert.equal(pausedRes.verdict, 'rate_anomaly');
});

test('shouldRunMintForensics 仅在折价达标或供给跳变时按需触发', () => {
  assert.equal(shouldRunMintForensics({ discountPct: 0.4, totalLiquidityUsd: 500_000, supplyDelta15mPct: 0.1, supplyDelta1hPct: 0.2, supplyDelta24hPct: 0.5 }), false);
  assert.equal(shouldRunMintForensics({ discountPct: 2.0, totalLiquidityUsd: 50_000, supplyDelta15mPct: 0, supplyDelta1hPct: 0, supplyDelta24hPct: 0 }), true);
  assert.equal(shouldRunMintForensics({ discountPct: 0.1, totalLiquidityUsd: 50_000, supplyDelta15mPct: 0.6, supplyDelta1hPct: null, supplyDelta24hPct: null }), true);
});

test('P1-3 / P2-1: 过期 LST 区块快照拒绝计算公允价，且缺少现货基准价时不误报 LST 链上汇率不可读', () => {
  // 1) supply.fresh === false 即使携带 onchainExchangeRate/paused 也必须被拒绝
  const staleLst = evaluateAttribution({
    target: wstEthTarget,
    spot: makeSpot('ETH', 3000),
    dex: makeDex({ onchainPriceUsd: 3400 }),
    supply: makeSupply('3000000000000000000000000', 18, {
      fresh: false,
      onchainExchangeRate: 1.2,
      paused: true,
      error: '链上区块时间已过期或超前',
    }),
    baselines: {
      supplyRaw15m: '3000000000000000000000000',
      supplyRaw1h: '3000000000000000000000000',
      supplyRaw24h: '3000000000000000000000000',
      exchangeRate24h: 1.3,
    },
    mint: null,
  });
  assert.equal(staleLst.fairPriceUsd, null);
  assert.equal(staleLst.evidence.contractPaused, null);
  assert.equal(staleLst.evidence.exchangeRateDelta24hPct, null);
  assert.equal(staleLst.verdict, 'inconclusive');
  assert.match(staleLst.summary, /已过期/);

  // 2) LST 链上汇率正常可读，但现货基准价缺失 -> 不应误报「LST 链上兑换汇率不可读」
  const noSpotLst = evaluateAttribution({
    target: wstEthTarget,
    spot: { anchorSymbol: 'ETH', priceUsd: null, quorum: 'unavailable', venueCount: 0, dispersionPct: null, venues: [], updatedAt: null },
    dex: makeDex({ onchainPriceUsd: 3500 }),
    supply: makeSupply('3000000000000000000000000', 18, { fresh: true, onchainExchangeRate: 1.2 }),
    baselines: { supplyRaw15m: null, supplyRaw1h: null, supplyRaw24h: null, exchangeRate24h: 1.2 },
    mint: null,
  });
  assert.equal(noSpotLst.fairPriceUsd, null);
  assert.doesNotMatch(noSpotLst.summary, /LST 链上兑换汇率不可读/);
});
