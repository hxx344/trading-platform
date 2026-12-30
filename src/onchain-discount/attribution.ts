// Top 100 链上折价「砸盘 vs 超发」严格 fail-closed 归因引擎（docs/onchain-discount.md）。
// 纯函数、零副作用，遵循 L208（BigInt 安全供给变动计算）与 L228（缺失/过期证据绝不误判为纯砸盘）。
import {
  ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD,
  ONCHAIN_DISCOUNT_TRIGGER_DISCOUNT_PCT,
} from './contracts.ts';
import type {
  AttributionEvidence,
  AttributionOutcome,
  AttributionVerdict,
  DexMarketSnapshot,
  MintForensicsSummary,
  OnchainDiscountTarget,
  SpotReferenceSnapshot,
  SupplyChainSnapshot,
} from './types.ts';

export interface SupplyBaselines {
  readonly supplyRaw15m: string | null;
  readonly supplyRaw1h: string | null;
  readonly supplyRaw24h: string | null;
  readonly exchangeRate24h: number | null;
}

export interface AttributionInput {
  readonly target: OnchainDiscountTarget;
  readonly spot: SpotReferenceSnapshot | null;
  readonly dex: DexMarketSnapshot | null;
  readonly supply: SupplyChainSnapshot | null;
  readonly baselines: SupplyBaselines;
  readonly mint: MintForensicsSummary | null;
  /** 异常超发 1h 供给增幅阈值（%，默认 5.0）。 */
  readonly overmintSupplyJumpPct?: number;
  /** 折价判定起始门槛（%，默认 1.5）。 */
  readonly discountTriggerPct?: number;
}

const VALID_RATE_MIN = 0.5;
const VALID_RATE_MAX = 5.0;

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * BigInt 安全计算供给相对变化百分比（精度 0.0001%），防止 18 位精度代币 Number() 截断失真（L208）。
 */
export function computeSupplyDeltaPct(currentRaw: string | null, baselineRaw: string | null): number | null {
  if (!currentRaw || !baselineRaw) return null;
  if (!/^\d+$/.test(currentRaw) || !/^\d+$/.test(baselineRaw)) return null;
  const curr = BigInt(currentRaw);
  const base = BigInt(baselineRaw);
  if (base <= 0n) return null;
  const diff = curr - base;
  // 放大 1_000_000 倍（相当于 0.0001% 精度）再转有限浮点数。
  const scaled = (diff * 1_000_000n) / base;
  const pct = Number(scaled) / 10_000;
  return Number.isFinite(pct) ? round(pct, 4) : null;
}

export function computeRateDeltaPct(current: number | null, baseline: number | null): number | null {
  if (
    current === null || baseline === null
    || !Number.isFinite(current) || !Number.isFinite(baseline) || baseline <= 0
  ) {
    return null;
  }
  return round(((current - baseline) / baseline) * 100, 4);
}

/**
 * 计算公允锚价（USD）：
 * - stablecoin 固定 $1.00；
 * - lst_exchange_rate 必须同时具备有效现货价与链上权威汇率（严禁读不到汇率时假装 1:1）；
 * - 其余类别锚定现货基准价。
 */
export function resolveFairPriceUsd(
  target: OnchainDiscountTarget,
  spot: SpotReferenceSnapshot | null,
  supply: SupplyChainSnapshot | null,
): { fairPriceUsd: number | null; reason: string | null } {
  if (target.category === 'stablecoin') {
    return { fairPriceUsd: 1.0, reason: null };
  }
  const spotPrice = spot?.priceUsd ?? null;
  if (spotPrice === null || !Number.isFinite(spotPrice) || spotPrice <= 0) {
    return { fairPriceUsd: null, reason: '缺少有效现货基准价' };
  }
  if (target.category === 'lst_exchange_rate') {
    if (!supply?.fresh) {
      return { fairPriceUsd: null, reason: 'LST 链上区块或供给快照已过期，暂停折价归因（拒绝使用过期汇率或 1:1 假锚价）' };
    }
    const rate = supply.onchainExchangeRate ?? null;
    if (rate === null || !Number.isFinite(rate) || rate < VALID_RATE_MIN || rate > VALID_RATE_MAX) {
      return { fairPriceUsd: null, reason: 'LST 链上兑换汇率未核实（拒绝按 1:1 假锚价估算）' };
    }
    return { fairPriceUsd: spotPrice * rate, reason: null };
  }
  return { fairPriceUsd: spotPrice, reason: null };
}

/** 判断本次采样是否需要触发 EVM 按需 Mint 日志取证。 */
export function shouldRunMintForensics(params: {
  discountPct: number | null;
  totalLiquidityUsd: number;
  supplyDelta15mPct: number | null;
  supplyDelta1hPct: number | null;
  supplyDelta24hPct: number | null;
  discountTriggerPct?: number;
}): boolean {
  const trigger = params.discountTriggerPct ?? ONCHAIN_DISCOUNT_TRIGGER_DISCOUNT_PCT;
  if (
    params.discountPct !== null
    && params.discountPct >= trigger
    && params.totalLiquidityUsd >= ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD
  ) {
    return true;
  }
  if (params.supplyDelta15mPct !== null && params.supplyDelta15mPct >= 0.5) return true;
  if (params.supplyDelta1hPct !== null && params.supplyDelta1hPct >= 1.0) return true;
  if (params.supplyDelta24hPct !== null && params.supplyDelta24hPct >= 3.0) return true;
  return false;
}

export function evaluateAttribution(input: AttributionInput): AttributionOutcome {
  const { target, spot, dex, supply, baselines, mint } = input;
  const overmintJumpPct = Math.max(0.5, input.overmintSupplyJumpPct ?? 5.0);
  const discountTriggerPct = Math.max(0.2, input.discountTriggerPct ?? ONCHAIN_DISCOUNT_TRIGGER_DISCOUNT_PCT);
  const isEvm = target.chainId !== 'solana';

  const { fairPriceUsd, reason: fairPriceMissingReason } = resolveFairPriceUsd(target, spot, supply);
  const onchainPriceUsd = dex?.onchainPriceUsd ?? null;
  const totalLiquidityUsd = dex?.totalLiquidityUsd ?? 0;

  let discountPct: number | null = null;
  let priceRatio: number | null = null;
  if (
    fairPriceUsd !== null && fairPriceUsd > 0
    && onchainPriceUsd !== null && Number.isFinite(onchainPriceUsd) && onchainPriceUsd > 0
  ) {
    priceRatio = round(onchainPriceUsd / fairPriceUsd, 6);
    discountPct = round(((fairPriceUsd - onchainPriceUsd) / fairPriceUsd) * 100, 3);
  }

  const supplyFresh = Boolean(supply?.fresh && supply.totalSupplyRaw !== null);
  const currentSupplyRaw = supplyFresh ? supply!.totalSupplyRaw : null;
  const freshOnchainRate = supply?.fresh ? (supply.onchainExchangeRate ?? null) : null;
  const supplyDelta15mPct = computeSupplyDeltaPct(currentSupplyRaw, baselines.supplyRaw15m);
  const supplyDelta1hPct = computeSupplyDeltaPct(currentSupplyRaw, baselines.supplyRaw1h);
  const supplyDelta24hPct = computeSupplyDeltaPct(currentSupplyRaw, baselines.supplyRaw24h);
  const exchangeRateDelta24hPct = computeRateDeltaPct(
    freshOnchainRate,
    baselines.exchangeRate24h,
  );

  const mintStatus = mint?.status ?? (isEvm ? 'not_needed' : 'unsupported');
  const mintEventCount1h = mint?.mintEventCount1h ?? 0;
  const mintAmount1h = mint?.mintAmount1h ?? 0;
  const mintUsd1h = mint?.mintUsd1h ?? null;
  const mintPctOfSupply1h = mint?.mintPctOfSupply1h ?? null;
  const mintToLiquidityRatio = mint?.mintToLiquidityRatio ?? null;
  const mintedSoldRatio = mint?.maxRecipientSoldRatio ?? null;
  const contractPaused = supply?.fresh ? (supply.paused ?? null) : null;
  const spotQuorum = target.category === 'stablecoin' ? 'fixed_peg' : (spot?.quorum ?? 'unavailable');

  const reasons: string[] = [];
  const missingEvidence: string[] = [];

  if (fairPriceMissingReason) missingEvidence.push(fairPriceMissingReason);
  if (onchainPriceUsd === null) missingEvidence.push('缺少链上有效 DEX 报价');
  if (totalLiquidityUsd < ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD) {
    missingEvidence.push(`DEX 池子流动性不足 $${Math.round(ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD / 1000)}k`);
  }
  if (!supplyFresh) {
    missingEvidence.push(supply?.error ? `链上总供给未核实（${supply.error}）` : '链上总供给快照缺失或已过期');
  }
  if (supplyFresh && baselines.supplyRaw1h === null) {
    missingEvidence.push('缺少 >=1 小时供给历史基线（冷启动采集中）');
  }
  if (spotQuorum === 'coingecko_fallback') {
    missingEvidence.push('现货锚仅来自 CoinGecko 兜底（缺少 CEX 实时现货）');
  }
  if (isEvm && (mintStatus === 'truncated' || mintStatus === 'error')) {
    missingEvidence.push(
      mintStatus === 'truncated'
        ? 'EVM 铸造日志扫描被截断，无法排除新增铸造'
        : `EVM 铸造日志扫描失败（${mint?.error ?? 'RPC 异常'}）`,
    );
  }

  // 1. 供给突增与 Mint 证据汇总（冷启动时若 eth_getLogs 已捕获明确大额 Mint，照样可即刻识别超发/增发砸盘！）
  const effectiveMintPct1h = Math.max(
    supplyDelta1hPct ?? -Infinity,
    mintPctOfSupply1h ?? -Infinity,
  );
  const hasKnownMintPct1h = Number.isFinite(effectiveMintPct1h);
  const effectiveSupplyJump24h = supplyDelta24hPct;

  const fixedCapOvermint = target.fixedCap && (
    (hasKnownMintPct1h && effectiveMintPct1h >= 1.5)
    || (effectiveSupplyJump24h !== null && effectiveSupplyJump24h >= 2.0)
  );
  const severeOvermint =
    fixedCapOvermint
    || (hasKnownMintPct1h && effectiveMintPct1h >= overmintJumpPct)
    || (effectiveSupplyJump24h !== null && effectiveSupplyJump24h >= Math.max(10.0, overmintJumpPct * 2))
    || (
      mintToLiquidityRatio !== null
      && mintToLiquidityRatio >= 2.0
      && hasKnownMintPct1h
      && effectiveMintPct1h >= 2.0
    );

  const moderateMintSurge =
    (hasKnownMintPct1h && effectiveMintPct1h >= 1.0)
    || (supplyDelta15mPct !== null && supplyDelta15mPct >= 0.5)
    || (effectiveSupplyJump24h !== null && effectiveSupplyJump24h >= 3.0)
    || (mintToLiquidityRatio !== null && mintToLiquidityRatio >= 0.25);

  // 2. DEX 砸盘抛压证据
  const sellPressureM5 = dex?.sellPressureM5 ?? null;
  const sellPressureH1 = dex?.sellPressureH1 ?? null;
  const volumeSpikeRatio = dex?.volumeSpikeRatio ?? null;
  const volumeToLiquidity1h = dex?.volumeToLiquidity1h ?? null;

  const hasSellPressure =
    (sellPressureM5 !== null && sellPressureM5 >= 0.58)
    || (sellPressureH1 !== null && sellPressureH1 >= 0.56)
    || (volumeSpikeRatio !== null && volumeSpikeRatio >= 2.0)
    || (volumeToLiquidity1h !== null && volumeToLiquidity1h >= 0.45)
    || (mintedSoldRatio !== null && mintedSoldRatio >= 0.30);

  // 3. LST 汇率下跌或合约暂停异常
  const lstRateDropped =
    target.category === 'lst_exchange_rate'
    && exchangeRateDelta24hPct !== null
    && exchangeRateDelta24hPct <= -0.3;

  const hasMeaningfulDiscount = discountPct !== null && discountPct >= discountTriggerPct;

  // ---- 状态机判定（优先级：高危超发/增发砸盘 > LST汇率或暂停异常 > 纯砸盘 > 证据不足 > 正常） ----
  let verdict: AttributionVerdict = 'normal';
  let confidence: 'high' | 'medium' | 'low' = 'high';
  let summary = '链上价格与公允锚价偏差在正常范围内';

  // 若同时有折价 + 显著铸造 + 明确抛压/二跳转出（例如今日 wTAO 跨链桥大额铸造后疯狂砸 DEX）：
  // - 达到极端超发阈值且无抛压 -> overmint
  // - 达到极端超发阈值且伴随巨量砸盘：若固定上限币或 1h 增幅 >= 20% 判 overmint，否则判 mint_and_dump（更精准刻画桥涌入砸盘）
  const catastrophicSupplyJump =
    fixedCapOvermint
    || (hasKnownMintPct1h && effectiveMintPct1h >= Math.max(20.0, overmintJumpPct * 3))
    || (effectiveSupplyJump24h !== null && effectiveSupplyJump24h >= 30.0);

  if (catastrophicSupplyJump) {
    verdict = 'overmint';
    confidence = 'high';
    if (hasKnownMintPct1h && effectiveMintPct1h > 0) reasons.push(`1h 供给/铸造激增 +${round(effectiveMintPct1h, 2)}%`);
    if (effectiveSupplyJump24h !== null && effectiveSupplyJump24h > 0) reasons.push(`24h 供给激增 +${round(effectiveSupplyJump24h, 2)}%`);
    if (mintToLiquidityRatio !== null && mintToLiquidityRatio >= 0.5) {
      reasons.push(`1h 铸造额为 DEX 流动性的 ${round(mintToLiquidityRatio, 2)} 倍`);
    }
    if (hasMeaningfulDiscount && discountPct !== null) reasons.push(`链上同步折价 ${round(discountPct, 2)}%`);
    summary = `检测到极高危异常超发（${reasons.join('，')}），禁止按普通砸盘抄底`;
  } else if (hasMeaningfulDiscount && moderateMintSurge && (hasSellPressure || (mintedSoldRatio !== null && mintedSoldRatio >= 0.25))) {
    verdict = 'mint_and_dump';
    confidence = (mintStatus === 'ok' || baselines.supplyRaw1h !== null) ? 'high' : 'medium';
    reasons.push(`链上折价 ${round(discountPct!, 2)}%`);
    if (hasKnownMintPct1h && effectiveMintPct1h > 0) reasons.push(`1h 供给/铸造增加 +${round(effectiveMintPct1h, 2)}%`);
    else if (effectiveSupplyJump24h !== null && effectiveSupplyJump24h > 0) reasons.push(`24h 供给增加 +${round(effectiveSupplyJump24h, 2)}%`);
    if (mintToLiquidityRatio !== null && mintToLiquidityRatio >= 0.25) {
      reasons.push(`1h 铸造额达池子深度 ${round(mintToLiquidityRatio * 100, 0)}%`);
    }
    if (mintedSoldRatio !== null && mintedSoldRatio >= 0.25) {
      reasons.push(`新铸造地址已转出 ${round(mintedSoldRatio * 100, 0)}%`);
    }
    if (sellPressureH1 !== null && sellPressureH1 >= 0.56) {
      reasons.push(`DEX 1h 卖单占比 ${round(sellPressureH1 * 100, 0)}%`);
    } else if (volumeSpikeRatio !== null && volumeSpikeRatio >= 2.0) {
      reasons.push(`DEX 1h 成交量较日均放大 ${round(volumeSpikeRatio, 1)} 倍`);
    }
    summary = `增发伴随集中砸盘（疑似跨链涌入或大额铸造抛压），须先核实桥/底层储备是否 1:1 足额`;
  } else if (severeOvermint) {
    verdict = 'overmint';
    confidence = (baselines.supplyRaw1h !== null || mintStatus === 'ok') ? 'high' : 'medium';
    if (hasKnownMintPct1h && effectiveMintPct1h > 0) reasons.push(`1h 供给/铸造增长 +${round(effectiveMintPct1h, 2)}%`);
    if (effectiveSupplyJump24h !== null && effectiveSupplyJump24h > 0) reasons.push(`24h 供给增长 +${round(effectiveSupplyJump24h, 2)}%`);
    if (mintToLiquidityRatio !== null && mintToLiquidityRatio >= 1.0) {
      reasons.push(`1h 铸造额为池深的 ${round(mintToLiquidityRatio, 2)} 倍`);
    }
    if (hasMeaningfulDiscount && discountPct !== null) reasons.push(`链上折价 ${round(discountPct, 2)}%`);
    summary = `检测到链上总供给异常暴增（${reasons.join('，')}），疑似超发或大额铸造风险`;
  } else if (lstRateDropped || contractPaused === true) {
    verdict = 'rate_anomaly';
    confidence = 'high';
    if (lstRateDropped) reasons.push(`LST 链上兑换汇率 24h 下跌 ${round(Math.abs(exchangeRateDelta24hPct!), 2)}%`);
    if (contractPaused === true) reasons.push('代币合约 paused() 返回 true（已暂停）');
    if (hasMeaningfulDiscount && discountPct !== null) reasons.push(`链上折价 ${round(discountPct, 2)}%`);
    summary = reasons.join('；');
  } else if (hasMeaningfulDiscount) {
    // 严格 fail-closed 判定「纯砸盘」：必须同时证明供给稳定、未发生超额 Mint、现货可靠、深度足够且确有抛压。
    const spotReliable = spotQuorum === 'multi_venue' || spotQuorum === 'single_venue' || spotQuorum === 'fixed_peg';
    const supplyProvenStable =
      supplyFresh
      && baselines.supplyRaw1h !== null
      && supplyDelta1hPct !== null
      && supplyDelta1hPct < 0.5
      && (supplyDelta24hPct === null || supplyDelta24hPct < 1.5);
    const mintProvenClean = isEvm
      ? (
        mintStatus === 'ok'
        && (mintToLiquidityRatio === null || mintToLiquidityRatio < 0.10)
        && (mintPctOfSupply1h === null || mintPctOfSupply1h < 0.5)
      )
      : true;
    const liquidEnough = totalLiquidityUsd >= ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD;

    if (spotReliable && supplyProvenStable && mintProvenClean && liquidEnough && hasSellPressure) {
      verdict = 'dump';
      confidence = spotQuorum === 'multi_venue' || spotQuorum === 'fixed_peg' ? 'high' : 'medium';
      reasons.push(`链上折价 ${round(discountPct!, 2)}%`);
      reasons.push(`1h 供给变动 ${supplyDelta1hPct! >= 0 ? '+' : ''}${round(supplyDelta1hPct!, 2)}%（未见超发）`);
      if (isEvm) reasons.push(`1h 链上 Mint ${mintEventCount1h} 笔，无异常增发`);
      if (sellPressureM5 !== null && sellPressureM5 >= 0.58) {
        reasons.push(`5m 卖单占比 ${round(sellPressureM5 * 100, 0)}%`);
      } else if (sellPressureH1 !== null && sellPressureH1 >= 0.56) {
        reasons.push(`1h 卖单占比 ${round(sellPressureH1 * 100, 0)}%`);
      }
      if (volumeSpikeRatio !== null && volumeSpikeRatio >= 2.0) {
        reasons.push(`1h 成交量放大 ${round(volumeSpikeRatio, 1)} 倍`);
      }
      summary = '存量抛压导致折价：已核实总供给平稳且无异常铸造，偏向 DEX 砸盘/流动性冲击';
    } else {
      verdict = 'inconclusive';
      confidence = 'low';
      reasons.push(`链上折价 ${round(discountPct!, 2)}%`);
      if (isEvm && mintStatus === 'not_needed') {
        missingEvidence.push('尚未完成 EVM 铸造日志复核');
      }
      if (!hasSellPressure) {
        missingEvidence.push('DEX 暂无明显放量卖压（可能是流动性枯竭或报价滞后）');
      }
      if (supplyDelta1hPct !== null && supplyDelta1hPct >= 0.5) {
        reasons.push(`1h 供给存在轻度增长 +${round(supplyDelta1hPct, 2)}%`);
      }
      summary = `检测到折价 ${round(discountPct!, 2)}%，但证据不足以确认纯砸盘（${missingEvidence[0] ?? '请人工复核'}）`;
    }
  } else if (
    fairPriceUsd === null
    && onchainPriceUsd !== null
    && target.category === 'lst_exchange_rate'
    && spot?.priceUsd !== null
    && spot?.priceUsd !== undefined
    && Number.isFinite(spot.priceUsd)
    && spot.priceUsd > 0
  ) {
    verdict = 'inconclusive';
    confidence = 'low';
    summary = supply?.fresh
      ? 'LST 链上兑换汇率不可读，暂停折价归因（拒绝按 1:1 假锚价估算）'
      : 'LST 链上区块或供给快照已过期，暂停折价归因（拒绝使用过期汇率或 1:1 假锚价）';
  } else {
    verdict = 'normal';
    confidence = (supplyFresh && fairPriceUsd !== null && onchainPriceUsd !== null) ? 'high' : 'low';
    if (discountPct !== null) {
      summary = discountPct >= 0
        ? `当前折价 ${round(discountPct, 2)}%，供给与锚定正常`
        : `当前溢价 ${round(Math.abs(discountPct), 2)}%，供给与锚定正常`;
    } else {
      summary = '等待有效现货或链上报价';
    }
  }

  const evidence: AttributionEvidence = {
    has15mBaseline: baselines.supplyRaw15m !== null,
    has1hBaseline: baselines.supplyRaw1h !== null,
    has24hBaseline: baselines.supplyRaw24h !== null,
    supplyDelta15mPct,
    supplyDelta1hPct,
    supplyDelta24hPct,
    exchangeRateDelta24hPct,
    supplyFresh,
    spotQuorum,
    spotDispersionPct: spot?.dispersionPct ?? null,
    totalLiquidityUsd,
    sellPressureM5,
    sellPressureH1,
    volumeSpikeRatio,
    volumeToLiquidity1h,
    mintStatus,
    mintEventCount1h,
    mintAmount1h,
    mintUsd1h,
    mintPctOfSupply1h,
    mintToLiquidityRatio,
    mintedSoldRatio,
    contractPaused,
    reasons,
    missingEvidence,
  };

  return {
    verdict,
    fairPriceUsd,
    discountPct,
    priceRatio,
    confidence,
    summary,
    evidence,
  };
}
