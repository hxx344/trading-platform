import {
  FUNDING_ARB_MID_RATIO_MAX, FUNDING_ARB_MID_RATIO_MIN,
  type FundingArbOpportunityRow, type FundingArbWindow,
} from './types.ts';

export interface FundingArbBasisHistory {
  window: FundingArbWindow;
  samples: number;
  latestAt: number | null;
  meanBps: number | null;
  note: string | null;
}

/** 空腿中价减多腿中价，以双腿平均中价为基准。多空互换只改变符号。 */
export function midBasisBps(longMid: number, shortMid: number): number | null {
  const ratio = shortMid / longMid;
  if (!(longMid > 0 && shortMid > 0 && Number.isFinite(longMid + shortMid))
    || ratio < FUNDING_ARB_MID_RATIO_MIN || ratio > FUNDING_ARB_MID_RATIO_MAX) return null;
  return (shortMid - longMid) / (shortMid + longMid) * 20_000;
}

interface BasisOutcome {
  exitBps: number | null;
  spreadUsd: number | null;
  netUsd: number | null;
  capitalReturnPct: number | null;
}

export interface FundingArbBasisProjection {
  entryBps: number | null;
  note: string | null;
  history: FundingArbBasisHistory;
  unchanged: BasisOutcome;
  zero: BasisOutcome;
  mean: BasisOutcome;
}

/** 只给页面补充持有期情景，不把假设的平仓价差算入筛选、入榜跟踪或交易。 */
export function projectBasis(
  row: FundingArbOpportunityRow, history: FundingArbBasisHistory, now: number, identityVerified: boolean,
): FundingArbBasisProjection {
  const { longBid, longAsk, shortBid, shortAsk, longBidAskAt, shortBidAskAt, economics } = row;
  // book 中价已按 6 位小数展示，低单价合约须从所选档位的原价计算。
  let entryBps: number | null = null;
  let note: string | null = null;
  if (!identityVerified) note = '双腿合约身份未核实';
  else if (row.book.crossCurrency) note = '跨计价币缺少汇率，暂不估算价差收益';
  else if (row.longScaled || row.shortScaled) note = '合约倍率未对齐';
  else if (row.longMarketStatus !== 'open' || row.shortMarketStatus !== 'open') note = '市场休市或未确认';
  else if (longBid === null || longAsk === null || shortBid === null || shortAsk === null
    || row.book.openSpreadBps === null || row.book.closeSpreadBps === null
    || longBidAskAt === null || shortBidAskAt === null) note = row.book.note ?? '缺少可比盘口';
  else if (now - Math.min(longBidAskAt, shortBidAskAt) > 60_000 || Math.max(longBidAskAt, shortBidAskAt) > now + 5_000) {
    note = '盘口时间无效或过期';
  } else {
    entryBps = midBasisBps((longBid + longAsk) / 2, (shortBid + shortAsk) / 2);
    if (entryBps === null) note = '双腿中价异常';
  }

  // 基差不变时，哪怕缺乏可比中价，也可单独沿用原有资金费减成本参考值。
  function outcome(exitBps: number | null, unchanged = false): BasisOutcome {
    const spreadUsd = unchanged ? 0 : entryBps === null || exitBps === null ? null
      : economics.notional * (entryBps - exitBps) / 10_000;
    const netUsd = economics.netUsd === null || spreadUsd === null ? null : economics.netUsd + spreadUsd;
    return { exitBps, spreadUsd, netUsd, capitalReturnPct: netUsd === null ? null : netUsd / economics.capitalUsd * 100 };
  }
  return {
    entryBps, note, history,
    unchanged: outcome(entryBps, true), zero: outcome(0), mean: outcome(history.meanBps),
  };
}
