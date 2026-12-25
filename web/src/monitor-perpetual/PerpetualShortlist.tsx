import { ChevronRight } from 'lucide-react';
import { focusSpreadSection, SpreadVenue } from '../SpreadDesk.tsx';
import { useMemo } from 'react';
import type { PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import type { QualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import { fundingWindowTotal } from '../../../src/vendor/perpetual-funding-history.ts';
import { evaluateFundingReadiness, isShortTermFresh, pairQualityHistory, pairQualityShortTerm, type PerpetualQualityReport } from '../../../src/vendor/perpetual-quality.ts';
import { perpetualSpreadKey, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange } from '../../../src/vendor/perpetual-types.ts';
import { percent, QuoteAge } from './PerpetualShared.tsx';
import { shortlistHistoryFailed, shortlistOpportunities } from './perpetual-shortlist.ts';
import { DEFAULT_TARGET_NOTIONAL, formatNotionalTag, summarizeDepthEntry } from './perpetual-truth.ts';
import { usePerpetualFundingHistory } from './use-perpetual-funding-history.ts';

export function PerpetualShortlist({ rows, funding, budget, venues, now, readNow, staleAfterMs, pending, depthReport, qualityReport, targetNotional = DEFAULT_TARGET_NOTIONAL, onInspect, onExpired }: {
  rows: readonly PerpetualSpread[];
  funding: boolean;
  budget: QualityBudget;
  venues: Map<string, PerpetualExchange>;
  now: number;
  readNow: () => number;
  staleAfterMs: number;
  pending: number;
  depthReport?: PerpetualDepthVerifyReport | null;
  qualityReport?: PerpetualQualityReport | null;
  targetNotional?: number;
  onInspect: (row: PerpetualSpread) => void;
  onExpired: () => void;
}) {
  const { leaders, positive, priced, bases } = useMemo(() => shortlistOpportunities(rows, funding, budget, now, staleAfterMs, { depthReport }),
    [rows, funding, budget, now, staleAfterMs, depthReport]);
  const pairs = leaders.map(({ row }) => ({
    base: row.base, longKey: row.long.exchange + ':' + row.long.symbol, shortKey: row.short.exchange + ':' + row.short.symbol,
    longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt,
  }));
  // Share the existing leg cache. Only the three visible leaders need history.
  const { report, error, failedKeys } = usePerpetualFundingHistory(pairs, funding && !!pairs.length, onExpired);
  const name = (id: string) => venues.get(id)?.name ?? id;
  if (!rows.length && !pending) return null;
  return <section className="perp-picks" aria-label="优先核对">
    <header>
      <h2>{funding ? '资金费' : '价差'} · 优先核对</h2>
      <div className="spread-jumps">
        <button className="spread-shortcut" type="button" onClick={() => focusSpreadSection('spread-filters')}>去筛选</button>
        <button className="spread-shortcut" type="button" onClick={() => focusSpreadSection('spread-results')}>去排行</button>
      </div>
      <span>{positive ? <><b>{bases} 币种</b> · {positive} 个组合入选</> : '暂无入选组合'}</span>
      <span>已估算 {priced} / {rows.length} 组{pending > 0 ? ' · 筛选仍在补齐' : ''}</span>
      <details>
        <summary>入选条件</summary>
        <p>仅比较已匹配、同计价币、双边盘口有效且相差不超过 5 秒的在市合约。每币保留费后估算最高的方向，最多展示 3 个币种。成本含双腿往返 taker 手续费和 {budget.slippagePercent.toFixed(3)}% 滑点预算。</p>
        <p>{funding
          ? '按当前费率、周期与下次结算时刻估算未来 24h，假设退出价差不变。要求 8h 费差为正，且费后估算能覆盖当前双腿买卖价差。过去 24h 的已结算费差与当前成本预算对照，不代表实际盈亏。'
          : '按开仓价差完全收敛估算，未计持有期间的资金费。8h 费差为当前空腿减多腿，负值表示付费。'} 均以单腿名义金额为基准，点击组合可按金额校验深度。</p>
      </details>
    </header>
    {leaders.length ? <>
      <div className="spread-picks">
        {leaders.map(({ row, gross, net, cost, carry8h, bookAt, depthEntry }, i) => {
          const pair = pairs[i]!;
          const past = funding ? fundingWindowTotal(report?.legs[pair.longKey], report?.legs[pair.shortKey], 24, now) : null;
          const past7d = funding ? fundingWindowTotal(report?.legs[pair.longKey], report?.legs[pair.shortKey], 168, now) : null;
          const failed = shortlistHistoryFailed(pair, failedKeys, !report && !!error);
          const comparison = past ? !failed && past.status === 'ready' ? past.netPercent : null : carry8h;
          const comparison7d = past7d && !failed && past7d.status === 'ready' ? past7d.netPercent : null;
          const covered = comparison !== null && comparison > cost;
          const missing = !past ? '待核实' : failed || past.status === 'error' ? '读取失败' : past.status === 'partial' ? '历史不足'
            : past.status === 'unsupported' ? '不支持' : past.status === 'stale' ? '已过期' : '采集中';
          const depthView = depthEntry ? summarizeDepthEntry(depthEntry, row, targetNotional, funding, now) : null;
          const history = pairQualityHistory(row, qualityReport ?? null);
          const st = pairQualityShortTerm(row, qualityReport ?? null);
          const readiness = funding ? evaluateFundingReadiness({
            row,
            history,
            shortTerm: st,
            reportGeneratedAt: qualityReport?.generatedAt ?? null,
            depthStatus: depthEntry?.status ?? null,
            depthBreakEvenHours: depthView?.breakEvenHours ?? null,
            depthNet24hPct: depthView?.net24hPct ?? null,
            funding24hNetPct: comparison,
            funding7dNetPct: comparison7d,
            now,
          }) : null;
          const stFresh = isShortTermFresh(st, now, 75_000, qualityReport?.generatedAt ?? null);
          const stSec = stFresh && (funding ? st!.positiveFundingRatio !== null : st!.positiveSpreadRatio !== null)
            ? (funding ? st!.continuousPositiveFundingSec : st!.continuousPositiveSpreadSec)
            : null;
          return <button className="perp-pick" key={perpetualSpreadKey(row)} type="button" onClick={() => onInspect(row)}>
            <strong>{row.base}<small>{row.long.quoteCurrency}</small></strong>
            <span className="perp-pick-legs">{([row.long, row.short] as const).map((leg, index) =>
              <span key={leg.exchange}>
                <SpreadVenue venue={leg.exchange} name={name(leg.exchange)} />
                <b>{index ? '空' : '多'}</b> {name(leg.exchange)} <small>{leg.symbol}</small>
              </span>)}
            </span>
            <strong className="perp-pick-net"><small>{funding ? '24h 费后估算' : '收敛净价差'}</small>{percent(net, 4)}</strong>
            <span className="spread-gross"><small>{funding ? '预估资金费' : '开仓价差'}</small>{percent(gross, 4)}</span>
            <span className="spread-cost"><small>手续费与滑点</small>{cost.toFixed(3)}%</span>
            <span className={comparison !== null && comparison < 0 ? 'spread-carry is-adverse' : 'spread-carry'}><small>{funding ? '24h 已结算费差' : '资金费差 / 8h'}</small>{comparison === null ? missing : percent(comparison, 4)}
              {funding && comparison !== null ? <span className={covered ? 'perp-past-covered' : 'perp-past-short'}>{covered ? '已覆盖成本' : '未覆盖成本'}</span> : null}
            </span>
            <span className="perp-pick-age">
              <small>盘口</small><QuoteAge at={bookAt} readNow={readNow}/>
              {depthView ? <span className={`perp-pick-tag is-${depthView.tone}`} title={depthView.title}>{depthView.status === 'verified' ? `${formatNotionalTag(targetNotional)}✓ ${depthView.label}` : depthView.sublabel}</span> : null}
              {stSec !== null && stSec >= 10 ? <span className="perp-pick-tag is-muted" title={`秒级连续保持正方向 ${stSec} 秒`}>连正 {stSec}s</span> : null}
              {readiness?.spikeWarning ? <span className="perp-pick-tag is-warning" title={readiness.spikeWarning}>疑脉冲</span> : null}
            </span>
            <span className="perp-pick-check">核对<ChevronRight size={14} aria-hidden="true"/></span>
          </button>;
        })}
      </div>
      <p className="perp-pick-note">{funding ? '持有 24h，假设费率与价差不变' : '假设价差归零，未计持有期资金费'} · 已扣往返手续费与滑点 · 自动校验 {formatNotionalTag(targetNotional)} 双腿开平深度</p>
    </> : <p>{!rows.length ? '正在核对筛选数据，匹配后自动更新。' : !priced ? '缺少可比较的双边盘口、费用或结算信息。' : funding ? '费后收益尚未覆盖买卖价差，或 8h 费差非正。' : '当前可估算组合的开仓价差均未覆盖成本。'}</p>}
  </section>;
}
