import type { ReactNode } from 'react';
import { historyRowKey, type FeeSummary } from '../../../src/crossex/history.ts';
import { isMarketOrder, isRebalanceOrderText, type MakerCancelReason, type Order, type Trade } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';
import { baseCoinOf } from '../../../src/crossex/pair.ts';
import { TableEmpty } from '../StateViews.tsx';
import { formatFee, formatFeeSummary, sizeLabel, VENUE } from './crossex-form.ts';

const SIDE_LABEL = { BUY: '买', SELL: '卖' } as const;

export const MAKER_CANCEL_LABEL: Record<MakerCancelReason, string> = {
  chase: '跟进更优排位', priceGuard: '挂价保护收紧', market: '盘口、深度或滑点未通过', size: '双腿可执行数量变化',
  risk: '额度或风控复核未通过',
  position: '持仓变动或推送待核', asset: '资产变动或推送待核', order: '其他委托或身份待核', trade: '其他成交推送待核',
  refresh: '挂单保活未通过', expired: '保护快照到期', ttl: '挂单时限已到', stop: '停发或授权到期',
  disconnect: '连接中断', fill: '成交后撤余', evidence: '委托证据冲突', unknown: '未记录本地首撤原因',
};

export function rejectionNote(o: Order) {
  const note = [o.rejection, o.rejectionReason, o.rejectionCode && '代码：' + o.rejectionCode].filter(Boolean).join(' · ');
  return note || (o.status === 'REJECT' || o.status === 'FAIL' ? '未记录拒单原因' : '');
}

export function HistoryMetric({ name, value, note, tone }: { name: string; value: ReactNode; note?: ReactNode; tone?: 'up' | 'down' | 'warn' }) {
  return <div className="cx-metric">
    <span>{name}</span>
    <strong className={tone && 'cx-' + tone}>{value}</strong>
    {note ? <small>{note}</small> : null}
  </div>;
}

export function TradeRows({ rows }: { rows: Trade[] }) {
  return <div className="table-wrap"><table className="data cx-trades">
    <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交数量</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
    <tbody>{rows.map(row => <tr key={historyRowKey(row)}>
      <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}{row.symbol && <small className="cx-cell-note">{row.symbol}</small>}</td><td>{SIDE_LABEL[row.side]}</td>
      <td>{row.qty}</td><td>{row.price}</td>
      <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
      <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
      <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
    </tr>)}</tbody>
  </table></div>;
}

export function OrderRows({ rows, fees }: { rows: Order[]; fees?: ReadonlyMap<string, FeeSummary> }) {
  if (!rows.length) return <TableEmpty>暂无委托记录</TableEmpty>;
  return <div className="table-wrap"><table className="data">
    <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>委托 / 已成</th><th>委托价 / 均价</th><th>手续费</th><th>状态</th><th>订单号 / 原号</th></tr></thead>
    <tbody>{rows.map(o => {
      const key = historyRowKey(o);
      const resolved = fees?.get(key) ?? fees?.get(o.id);
      const feeText = resolved ? formatFeeSummary(resolved) : o.filled === '0' ? '—' : formatFee(o.fee, o.feeCoin);
      const market = isMarketOrder(o);
      const note = rejectionNote(o);
      const rebTag = isRebalanceOrderText(o.text) ? ' · 调仓' : '';
      return <tr key={key}>
        <td>{stamp(o.at)}</td><td>{VENUE[o.venue]}{o.symbol && <small className="cx-cell-note">{o.symbol}</small>}</td><td>{SIDE_LABEL[o.side]}{o.reduceOnly ? ' · 只减' : ''}{market ? ' · 市价' : o.tif && ' · ' + o.tif}{rebTag}</td>
        <td>{o.qty} / {o.filled} {o.symbol ? sizeLabel(baseCoinOf(o.symbol) ?? '标的单位') : '股'}</td><td>{market ? '市价' : (o.price || '—')} / {o.average ?? '—'}</td><td>{feeText}</td><td>{o.status}
          {o.makerCancel && <small className="cx-cell-note">{MAKER_CANCEL_LABEL[o.makerCancel]}</small>}
          {note ? <small className="cx-cell-note cx-rejection-note">{note}</small> : null}</td><td>{o.id} / {o.text}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}
