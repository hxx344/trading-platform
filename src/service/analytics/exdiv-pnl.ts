import { finiteNum, isObj, parseDecimalNum, round2, strOrNull, type JsonObj } from './types.ts';

// 状态视图最多返回最近 100 个仓位和 40 个任务，另含活跃记录。按当前可见的已平仓样本核算。
export function exDivClosedPnl(raw: JsonObj, windowStartMs: number | null, until = Infinity) {
  const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
  const jobs = Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj) : [];

  // 汇总每个 positionId 在 recentJobs 中的明确手续费（src/exdiv-arb/types.ts: ExDivJobLeg.filledQty 为十进制字符串）
  const feeByPosition = new Map<string, { feeUsd: number; complete: boolean }>();
  for (const job of jobs) {
    const posId = strOrNull(job.positionId);
    if (!posId || job.mode === 'shadow') continue;
    const legs = Array.isArray(job.legs) ? job.legs.filter(isObj) : [];
    const filledLegs = legs.filter(l => (parseDecimalNum(l.filledQty) ?? 0) > 0);
    if (filledLegs.length === 0) continue;
    const cur = feeByPosition.get(posId) ?? { feeUsd: 0, complete: true };
    for (const leg of filledLegs) {
      const f = finiteNum(leg.feeUsd);
      if (f === null) {
        cur.complete = false;
      } else {
        cur.feeUsd += Math.abs(f);
      }
    }
    feeByPosition.set(posId, cur);
  }

  // src/exdiv-arb/executor.ts: pos.realizedPnlUsd 为两腿价差（+模拟分红）的未扣手续费毛盈亏
  let liveCount = 0;
  let livePriced = 0;
  let liveGross = 0;
  let liveFeesSum = 0;
  let liveFeesComplete = true;
  const livePosGrossAndFee: Array<{ gross: number; fee: number | null }> = [];

  let shadowCount = 0;
  let shadowPriced = 0;
  let shadowGross = 0;

  for (const pos of positions) {
    if (pos.status !== 'closed') continue;
    const ts = finiteNum(pos.closedAt) ?? finiteNum(pos.updatedAt) ?? finiteNum(pos.openedAt);
    if ((ts !== null && ts > until) || (windowStartMs !== null && (ts === null || ts < windowStartMs))) continue;
    const mode = strOrNull(pos.mode);
    const realized = finiteNum(pos.realizedPnlUsd);
    if (mode === 'shadow') {
      shadowCount += 1;
      if (realized !== null) {
        shadowPriced += 1;
        shadowGross += realized;
      }
      continue;
    }
    if (mode === 'live') {
      liveCount += 1;
      const posId = strOrNull(pos.id);
      const feeEntry = posId ? feeByPosition.get(posId) : undefined;
      // 列表截断时，单个可见平仓任务不能证明该持仓的开仓、合仓和调仓费用齐全。
      const posFee = feeEntry && feeEntry.complete && jobs.length < 40 ? feeEntry.feeUsd : null;
      if (realized !== null) {
        livePriced += 1;
        liveGross += realized;
        livePosGrossAndFee.push({ gross: realized, fee: posFee });
        if (posFee !== null) {
          liveFeesSum += posFee;
        } else {
          liveFeesComplete = false;
        }
      }
    }
  }

  if (livePriced < liveCount) liveFeesComplete = false;
  const hasLivePnl = livePriced > 0;
  const grossPnlUsd = hasLivePnl ? round2(liveGross) : null;
  const feesUsd = hasLivePnl && liveFeesComplete ? round2(liveFeesSum) : null;
  const netPnlUsd = hasLivePnl && feesUsd !== null ? round2(liveGross - feesUsd) : null;
  let liveWins: number | null = null;
  if (hasLivePnl && liveFeesComplete) {
    liveWins = livePosGrossAndFee.filter(item => item.gross - (item.fee ?? 0) > 0).length;
  }

  return { liveCount, livePriced, liveFeesComplete, hasLivePnl, grossPnlUsd, feesUsd, netPnlUsd, liveWins,
    shadowCount, shadowPriced, shadowGross };
}
