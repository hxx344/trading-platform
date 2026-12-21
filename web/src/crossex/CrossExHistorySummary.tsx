import type { HistorySummary } from '../../../src/crossex/history.ts';
import type { OpeningSummary } from '../../../src/crossex/opening-history.ts';
import { Callout } from '../StateViews.tsx';
import { costTone, costUnavailableText, formatDecimal, formatFeeSummary } from './crossex-form.ts';
import { HistoryMetric } from './CrossExOrderRows.tsx';
import { pairedVolume } from './CrossExHistoryPairs.tsx';

type Props = { summary: HistorySummary } & (
  | { scope: 'recent'; onShowAll: () => void }
  | { scope: 'all' }
  | { scope: 'opening'; summary: OpeningSummary }
);

export function recentHistoryLimitText(s: HistorySummary) {
  if (!s.ordersTruncated && !s.tradesTruncated) return '';
  const source = s.ordersTruncated && s.tradesTruncated ? '近期委托和成交各'
    : s.ordersTruncated ? '近期委托' : '近期成交';
  return `历史记录可能不完整。${source}最多显示 100 条。`;
}

// History can explain cost coverage only. Positions owns the separate account/ledger comparison.
export function CrossExHistorySummary(props: Props) {
  const s = props.summary;
  const loss = props.scope === 'opening' ? props.summary.spreadLossInQuote : s.totalSpreadLoss;
  const quote = props.scope === 'opening' ? props.summary.quoteCoin : 'USDT';
  const recent = props.scope === 'recent';
  const limitText = recent ? recentHistoryLimitText(s) : '';
  const paired = s.pairedCount > 0;
  const reason = costUnavailableText(s.costUnavailableReason);
  const excludedFees = s.unmatchedFees;
  const hasExcludedFees = Object.keys(excludedFees.byCoin).length > 0 || excludedFees.hasUnknownCoin;
  const feeReason = s.costUnavailableReason === 'non-usdt-quote' ? null : reason;

  return <>
    {(limitText || s.unmatchedCount > 0) && <Callout tone="info"
      action={recent ? { label: '查看全部成交', onClick: props.onShowAll } : undefined}>
      {limitText}
      {s.unmatchedCount > 0 && <>
        {s.unmatchedCount} 组成交记录未计入配对成本
        {s.truncatedBoundaryCount > 0 && `，其中 ${s.truncatedBoundaryCount} 组位于截断尾部`}。
        {paired && hasExcludedFees && `这些记录的手续费为 ${formatFeeSummary(excludedFees)}。`}
        {!hasExcludedFees && !excludedFees.complete && '这些记录缺少手续费信息。'}
        实仓请看「当前持仓情况」。
      </>}
    </Callout>}
    <div className="cx-metrics cx-history-metrics">
      <HistoryMetric
        name={props.scope === 'opening' ? '本次配对批次' : '历史配对批次'}
        value={pairedVolume(s)}
        note={props.scope === 'opening' ? '仅本次开仓' : recent ? '仅统计近期完整批次' : '仅统计已加载的完整批次'}
      />
      <HistoryMetric
        name="差价损失"
        value={loss !== null ? `${formatDecimal(loss, 4, { signed: true })} ${quote}` : '—'}
        tone={costTone(loss)}
        note={s.weightedSpreadBps !== null ? `加权价差 ${formatDecimal(s.weightedSpreadBps, 2, { signed: true })} bp`
          : paired ? '计价币不同，未汇总加权价差' : '暂无完整批次'}
      />
      <HistoryMetric
        name={paired ? '配对实收手续费' : recent ? '窗口内手续费' : '已加载手续费'}
        value={formatFeeSummary(paired ? s.pairedFees : s.allFees)}
        note={paired ? feeReason ?? '两腿实收合计' : s.unmatchedCount > 0 ? '未计入配对成本' : null}
      />
      <HistoryMetric
        name="合计执行成本"
        value={s.totalCostUsdt !== null ? `${formatDecimal(s.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
        tone={costTone(s.totalCostUsdt)}
        note={paired ? reason ?? '差价损失 + 配对手续费' : null}
      />
    </div>
  </>;
}
