import { capYtSourcesAt, computeYtExpectedCashYieldUsd, type CapYtExitSample, type CapYtSnapshotView } from './model.ts';

const DAY = 86_400_000;
export const EXIT_BUCKET_MS = 300_000;

// 本轮仍须成功核对全网与钱包。官方晚发只影响估算标注和历史采样，不延长任何来源的有效期。
export function exitAllocationTiming(data: CapYtSnapshotView, now = data.generatedAt) {
  const asOf = Date.parse(data.campaign.asOf ?? '');
  if (!(asOf >= data.campaign.startAt && asOf <= data.generatedAt && data.generatedAt <= now)) return null;
  const delayMs = Math.max(0, now - asOf - 3_600_000);
  return { asOf, delayMs, canSample: delayMs <= data.staleAfterMs };
}

/** 只看从这一刻起持有带来的变化。两条路径相同的已分配奖励、旧空单浮盈不重复入账。 */
export function capYtExitWindow(data: CapYtSnapshotView, now = data.generatedAt) {
  const { campaign: c, position: p, hedge, settlement } = data;
  const m = data.exitMarket ?? data.market;
  const at = data.generatedAt;
  const sources = capYtSourcesAt(data.sources, now, data.staleAfterMs);
  if (now >= c.maturityAt) return 'YT 已到期，停止计算新增收益';
  if (!sources.cap.ok || !exitAllocationTiming(data, now)) return 'Cap 活动快照暂不可用';
  if (data.storage.degraded || !sources.positions.ok || data.assetStatus.positionsError
    || !['ok', 'unconfigured'].includes(data.assetStatus.positionsStatus)
    || hedge.positions.some(h => h.markDependentQty) || settlement?.matchedCap === null) {
    return '等待完整的固定数量空单记录';
  }
  if (c.dailyEmissionCap == null || c.remainingCapPool == null) return '等待合格 YT 和剩余奖励池更新';
  if (!settlement || !sources.asset.ok || !sources.rpc.ok || !data.wallets.length
    || data.assetStatus.evmWalletCount !== data.wallets.length || p.dailyAccrualCapNow == null) {
    return '等待链上余额与官方资格核对';
  }
  const qty = p.totalOnchainYt;
  if (!(qty > 0)) return '当前没有可评估的 YT 持仓';
  const { impliedApyPct, underlyingApyPct, capPriceUsd } = m;
  if (!sources.price.ok || capPriceUsd == null || !(capPriceUsd > 0)) return '等待有效的 CAP 价格';
  if (!sources.pendle.ok || !(m.ytPriceUsd && m.ytPriceUsd > 0) || impliedApyPct == null || impliedApyPct < 0
    || underlyingApyPct == null || underlyingApyPct < 0) return '等待有效的 Pendle 价格和 APY';
  const total = c.ytTotal;
  // 资格只在整点重算。本组转账不改变总量，净加仓仍需等下一次官方确认。
  const eligible = Math.min(p.totalEligibleYt, qty);
  if (!total || eligible <= 0 || total < eligible || !(c.dailyEmissionCap > 0)
    || c.cumulativeCapAllocated == null || !Number.isFinite(c.cumulativeCapAllocated) || c.cumulativeCapAllocated < 0) {
    return '等待合格 YT 和剩余奖励池更新';
  }

  const left = (c.maturityAt - at) / DAY;
  const days = Math.min(1, left);
  const rate = Math.log1p(impliedApyPct / 100) / 365;
  const decay = qty * Math.exp(-rate * left) * Math.expm1(rate * days);
  const interest = computeYtExpectedCashYieldUsd(qty, underlyingApyPct / 100, days);
  if (interest === null) return '底息暂不可用';
  const burn = decay - interest;
  const rewards = Math.min(c.dailyEmissionCap * days, c.remainingCapPool) * eligible / total;
  // 已分配与小时内外推均先占用已有空单。超出部分仅作潜在匹配，按此刻解除该空单的机会成本计价。
  const freeShort = Math.max(0, hedge.totalHedgedCap - p.accruedCap);
  const existingShare = rewards > 0 ? Math.min(1, freeShort / rewards) : 0;
  const fullK = burn > 0 ? rewards * capPriceUsd / burn : null;
  if (![at, qty, capPriceUsd, total, eligible, decay, interest, rewards, existingShare, fullK ?? 0, hedge.totalHedgedCap, p.accruedCap].every(Number.isFinite)
    || rewards < 0 || !(hedge.totalHedgedCap >= 0) || !(p.accruedCap >= 0)) return '退出测算输入不完整';
  const sample: CapYtExitSample = { at, capPriceUsd, ytTotal: total, fullK, existingShare };
  return { sample, days, decay, interest, burn, rewards, eligible, freeShort };
}

export interface ExitAssumptions {
  /** 未覆盖的新增奖励中，计划再覆盖的比例（0–1）。 */
  extraShare: number;
  /** 持有至领取的综合净成本 / 套保名义金额。 */
  costRate: number;
}

export function exitCoverage(point: CapYtExitSample, params: ExitAssumptions) {
  const { existingShare, fullK } = point;
  const share = existingShare + (1 - existingShare) * params.extraShare;
  const netPrice = point.capPriceUsd * (1 - params.costRate);
  const netK = fullK === null ? null : fullK * (1 - params.costRate);
  return {
    share, netPrice,
    existingK: netK === null ? null : netK * existingShare,
    scenarioK: netK === null ? null : netK * share,
  };
}

export function evaluateCapYtExit(window: Exclude<ReturnType<typeof capYtExitWindow>, string>, params: ExitAssumptions) {
  const { sample, burn, rewards, freeShort } = window;
  const coverage = exitCoverage(sample, params);
  const { netPrice, share } = coverage;
  const matched = rewards * share;
  const required = Math.max(0, burn) / netPrice;
  return {
    ...coverage,
    existingDelta: rewards * sample.existingShare * netPrice - burn,
    scenarioDelta: matched * netPrice - burn,
    requiredShare: rewards > 0 ? required / rewards : null,
    extraNeeded: required > rewards ? null : Math.max(0, required - freeShort),
    breakEvenPrice: matched > 0 && burn > 0 ? burn / matched / (1 - params.costRate) : null,
  };
}
