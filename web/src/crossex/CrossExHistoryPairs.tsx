import type { HistorySummary, PairedExecution } from '../../../src/crossex/history.ts';
import { stamp } from '../labels.ts';
import { costTone, costUnavailableText, formatDecimal, formatFeeSummary, historyModeLabel, spreadTone, VENUE } from './crossex-form.ts';

export function pairedVolume(s: HistorySummary): string {
  return s.pairedQty === null
    ? `${s.pairedCount} 批 · 多标的`
    : `${s.pairedCount} 批 · ${formatDecimal(s.pairedQty, 8)} ${s.pairedBase ?? '股'}`;
}

export function CrossExHistoryPairs({ pairs }: { pairs: readonly PairedExecution[] }) {
  return <div className="table-wrap"><table className="data cx-pairs">
    <thead><tr><th>时间</th><th>方向 / 多腿 / 空腿</th><th>数量</th><th>多腿 / 空腿均价</th><th>实际价差</th><th>差价损失</th><th>两腿手续费</th><th>合计成本</th></tr></thead>
    <tbody>{pairs.map(p => {
      const sTone = spreadTone(p.spreadBps);
      const lTone = costTone(p.spreadLoss);
      const cTone = costTone(p.totalCostUsdt);
      return <tr key={p.id}>
        <td>{stamp(p.at)}</td>
        <td>{p.action === 'open' ? '开仓' : '平仓'} · {VENUE[p.gate.venue]} / {VENUE[p.short.venue]}{p.mode && <small className="cx-cell-note">{historyModeLabel(p)}</small>}</td>
        <td>{p.qty} {p.baseCoin ?? '股'}</td>
        <td>{formatDecimal(p.gatePrice, 6)} / {formatDecimal(p.shortPrice, 6)} {p.quoteCoin ?? 'USDT'}</td>
        <td className={sTone && 'cx-' + sTone}>{formatDecimal(p.spreadBps, 2, { signed: true })} bp</td>
        <td className={lTone && 'cx-' + lTone}>{formatDecimal(p.spreadLoss, 4, { signed: true })} {p.quoteCoin ?? 'USDT'}</td>
        <td>{formatFeeSummary(p.fee)}</td>
        <td className={cTone && 'cx-' + cTone}>
          {p.totalCostUsdt !== null ? `${formatDecimal(p.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
          {p.costUnavailableReason ? <small className="cx-cell-note">{costUnavailableText(p.costUnavailableReason)}</small> : null}
        </td>
      </tr>;
    })}</tbody>
  </table></div>;
}
