import { ChevronRight } from 'lucide-react';
import { focusSpreadSection, SpreadVenue } from '../SpreadDesk.tsx';
import type { QualityBudget } from '../../../src/vendor/perpetual-fees.ts';
import { fundingTotalIsFresh, fundingWindowTotal } from '../../../src/vendor/perpetual-funding-history.ts';
import { scannerDataHistoryForPair } from '../../../src/vendor/perpetual-scanner-data.ts';
import { evaluateFundingReadiness, isShortTermFresh, pairQualityHistory, pairQualityShortTerm, type PerpetualQualityReport } from '../../../src/vendor/perpetual-quality.ts';
import { perpetualSpreadKey, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange } from '../../../src/vendor/perpetual-types.ts';
import { percent, QuoteAge } from './PerpetualShared.tsx';
import type { ScannerHistoryTotals } from './perpetual-scanner-filters.ts';
import { estimateFundingPayback } from './perpetual-funding-payback.ts';
import { shortlistHistoryFailed, type shortlistOpportunities } from './perpetual-shortlist.ts';
import { DEFAULT_TARGET_NOTIONAL, formatNotionalTag, summarizeDepthEntry, type FundingStabilityFilter } from './perpetual-truth.ts';
import { usePerpetualFundingHistory } from './use-perpetual-funding-history.ts';

export function PerpetualShortlist({ shortlist, rowCount, funding, budget, venues, now, staleAfterMs, readNow, pending, qualityReport, scannerHistory, scannerHistoryHours, fundingStabilityFilter, targetNotional = DEFAULT_TARGET_NOTIONAL, onInspect, onExpired }: {
  shortlist: ReturnType<typeof shortlistOpportunities>;
  rowCount: number;
  funding: boolean;
  budget: QualityBudget;
  venues: Map<string, PerpetualExchange>;
  now: number;
  staleAfterMs: number;
  readNow: () => number;
  pending: number;
  qualityReport?: PerpetualQualityReport | null;
  scannerHistory?: ScannerHistoryTotals;
  scannerHistoryHours?: readonly number[];
  fundingStabilityFilter?: FundingStabilityFilter | null;
  targetNotional?: number;
  onInspect: (row: PerpetualSpread) => void;
  onExpired: () => void;
}) {
  const stabilityActive = Boolean(funding && fundingStabilityFilter?.enabled);
  const { leaders, positive, priced, bases } = shortlist;
  const pairs = leaders.map(({ row }) => ({
    base: row.base, longKey: row.long.exchange + ':' + row.long.symbol, shortKey: row.short.exchange + ':' + row.short.symbol,
    longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt,
  }));
  const totals = scannerHistory && scannerHistoryHours?.includes(24) && scannerHistoryHours.includes(168)
    ? { history: scannerHistory } : null;
  const { report, error, failedKeys } = usePerpetualFundingHistory(pairs, funding && !!pairs.length && !totals, onExpired);
  const name = (id: string) => venues.get(id)?.name ?? id;
  if (!rowCount && !pending) return null;
  return <section className="perp-picks" aria-label="优先核对">
    <header>
      <h2>{funding ? (stabilityActive ? '稳定资金费' : '资金费') : '价差'} · 优先核对</h2>
      <div className="spread-jumps">
        <button className="spread-shortcut" type="button" onClick={() => focusSpreadSection('spread-filters')}>去筛选</button>
        <button className="spread-shortcut" type="button" onClick={() => focusSpreadSection('spread-results')}>去排行</button>
      </div>
      <span>{positive ? <><b>{bases} 币种</b> · {positive} 个组合入选</> : '暂无入选组合'}</span>
      <span>已估算 {priced} / {rowCount} 组{pending > 0 ? ' · 筛选仍在补齐' : ''}</span>
      <details>
        <summary>入选条件</summary>
        <p>仅比较已匹配、同计价币、双边盘口有效且相差不超过 5 秒的在市合约。重排时每币取最优方向，最多展示 3 个币种。重排前保留仍符合条件的组合。成本含双腿往返 taker 手续费和 {budget.slippagePercent.toFixed(3)}% 滑点预算。</p>
        <p>{stabilityActive
          ? '按 30 天实际已结算资金费稳健度排序：要求完整 30 天结算达标（正收益日占比、连续负收益与累计回撤均过线，7 天与当前 8h 费差均为正），且 30 天实结净费高于往返手续费、滑点与买卖价差。'
          : funding
            ? '按当前费率、周期与下次结算时刻估算未来 24h，假设退出价差不变。要求 8h 费差为正，且费后估算能覆盖当前双腿买卖价差。过去 24h 的已结算费差与当前成本预算对照，不代表实际盈亏。'
            : '按开仓价差完全收敛估算，未计持有期间的资金费。8h 费差为当前空腿减多腿，负值表示付费。'} 均以单腿名义金额为基准，点击组合可按金额校验深度。</p>
      </details>
    </header>
    {leaders.length ? <>
      <div className="spread-picks">
        {leaders.map(({ row, gross, net, cost, carry8h, bookAt, depthEntry, stability30d, stability7d }, i) => {
          const pair = pairs[i]!;
          const windowFor = (hours: 24 | 168) => {
            if (!totals) return fundingWindowTotal(report?.legs[pair.longKey], report?.legs[pair.shortKey], hours, now);
            const total = scannerDataHistoryForPair(totals, pair, hours);
            if (!total) return fundingWindowTotal(undefined, undefined, hours, now);
            return total.status === 'ready' && !fundingTotalIsFresh(total, now) ? { ...total, status: 'stale' } : total;
          };
          const past = funding ? windowFor(24) : null;
          const past7d = funding ? windowFor(168) : null;
          const failed = !totals && shortlistHistoryFailed(pair, failedKeys, !report && !!error);
          const comparison = past ? !failed && past.status === 'ready' ? past.netPercent : null : carry8h;
          const comparison7d = past7d && !failed && past7d.status === 'ready' ? past7d.netPercent : null;
          const covered = comparison !== null && comparison > cost;
          const missing = !past ? '待核实' : failed || past.status === 'error' ? '读取失败' : past.status === 'partial' ? '历史不足'
            : past.status === 'unsupported' ? '不支持' : past.status === 'stale' ? '已过期' : '采集中';
          const payback = funding ? estimateFundingPayback(row, { budget, priceMode: 'book', now, staleAfterMs }) : undefined;
          const depthView = depthEntry || payback ? summarizeDepthEntry(depthEntry, row, targetNotional, payback, now) : null;
          const history = pairQualityHistory(row, qualityReport ?? null);
          const st = pairQualityShortTerm(row, qualityReport ?? null);
          const readiness = funding ? evaluateFundingReadiness({
            row,
            history,
            shortTerm: st,
            reportGeneratedAt: qualityReport?.generatedAt ?? null,
            depthStatus: depthView?.status === 'idle' ? null : depthView?.status ?? null,
            depthBreakEvenHours: payback?.best?.breakEvenHours ?? null,
            depthNet24hPct: payback?.best?.net24hPct ?? null,
            funding24hNetPct: comparison,
            funding7dNetPct: stability7d?.status === 'ready' ? stability7d.netPercent : comparison7d,
            stability30d: stabilityActive ? (stability30d ?? null) : undefined,
            stability7d: stabilityActive ? (stability7d ?? null) : undefined,
            now,
          }) : null;
          const stFresh = isShortTermFresh(st, now, 75_000, qualityReport?.generatedAt ?? null);
          const stSec = stFresh && (funding ? st!.positiveFundingRatio !== null : st!.positiveSpreadRatio !== null)
            ? (funding ? st!.continuousPositiveFundingSec : st!.continuousPositiveSpreadSec)
            : null;
          const m30 = stabilityActive && stability30d?.status === 'ready' ? stability30d.metrics : null;
          const m7 = stabilityActive && stability7d?.status === 'ready' ? stability7d.metrics : null;
          return <button className="perp-pick" key={perpetualSpreadKey(row)} type="button" onClick={() => onInspect(row)}>
            <strong>{row.base}<small>{row.long.quoteCurrency}</small></strong>
            <span className="perp-pick-legs">{([row.long, row.short] as const).map((leg, index) =>
              <span key={leg.exchange}>
                <SpreadVenue venue={leg.exchange} name={name(leg.exchange)} />
                <b>{index ? '空' : '多'}</b> {name(leg.exchange)} <small>{leg.symbol}</small>
              </span>)}
            </span>
            <strong className="perp-pick-net"><small>{m30 ? '30天实结扣费净估算' : funding ? '24h 费后估算' : '收敛净价差'}</small>{percent(net, 4)}</strong>
            <span className="spread-gross"><small>{m30 ? '30天正日 / 日均' : funding ? '预估资金费' : '开仓价差'}</small>{m30 ? `${Math.round(m30.positiveRatio * 100)}% · ${percent(m30.meanDayPercent, 4)}` : percent(gross, 4)}</span>
            <span className="spread-cost"><small>{funding ? '双吃手续费与滑点' : '手续费与滑点'}</small>{cost.toFixed(3)}%</span>
            <span className={!m30 && comparison !== null && comparison < 0 ? 'spread-carry is-adverse' : 'spread-carry'}>
              <small>{m30 ? '7d正日 / 连负 / 回撤' : funding ? '24h 已结算费差' : '资金费差 / 8h'}</small>
              {m30
                ? `${m7 ? `${Math.round(m7.positiveRatio * 100)}%` : '—'} · ${m30.longestNegativeDays}天 · ${m30.maxDrawdownPercent.toFixed(3)}%`
                : <>
                    {comparison === null ? missing : percent(comparison, 4)}
                    {funding && comparison !== null ? <span className={covered ? 'perp-past-covered' : 'perp-past-short'}>{covered ? '已覆盖成本' : '未覆盖成本'}</span> : null}
                  </>}
            </span>
            <span className="perp-pick-age">
              <small>盘口</small><QuoteAge at={bookAt} readNow={readNow}/>
              {depthView ? <span className={`perp-pick-tag is-${depthView.tone}`} title={depthView.title}>{payback
                ? `分批${depthView.label}`
                : depthView.status === 'verified' ? `${formatNotionalTag(targetNotional)}✓ ${depthView.label}` : depthView.sublabel}</span> : null}
              {depthView?.depthNote ? <span className="perp-pick-tag is-muted">{depthView.depthNote}</span> : null}
              {stSec !== null && stSec >= 10 ? <span className="perp-pick-tag is-muted" title={`秒级连续保持正方向 ${stSec} 秒`}>连正 {stSec}s</span> : null}
              {readiness?.spikeWarning ? <span className="perp-pick-tag is-warning" title={readiness.spikeWarning}>疑脉冲</span> : m30 && readiness?.status === 'ready' ? <span className="perp-pick-tag is-positive" title={readiness.reasons.join('；') || readiness.label}>稳健就绪</span> : null}
            </span>
            <span className="perp-pick-check">核对<ChevronRight size={14} aria-hidden="true"/></span>
          </button>;
        })}
      </div>
      <p className="perp-pick-note">{stabilityActive ? '按 30 天完整已结算资金费稳健度排序' : funding ? '持有 24h，假设费率与价差不变' : '假设价差归零，未计持有期资金费'} · 已扣双腿吃单手续费与滑点{funding ? ' · 回本按分批一挂一吃估算' : ''} · 自动校验 {formatNotionalTag(targetNotional)} 双腿开平深度</p>
    </> : <p>{!rowCount ? '正在核对筛选数据，匹配后自动更新。' : !priced ? '缺少可比较的双边盘口、费用或结算信息。' : stabilityActive ? '暂无同时满足 30 天稳健门槛、双边盘口与 30 天实结覆盖往返成本的组合。' : funding ? '费后收益尚未覆盖买卖价差，或 8h 费差非正。' : '当前可估算组合的开仓价差均未覆盖成本。'}</p>}
  </section>;
}
