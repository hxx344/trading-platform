import { ChevronDown, ChevronUp } from 'lucide-react';
import { useState } from 'react';
import {
  VENUE_META_MAP, type FundingArbBackfill, type FundingArbBackfillVenue,
} from '../../src/funding-arb/types.ts';
import { fmtDateTime } from './funding-arb-form.ts';

function percent(ratio: number | null) {
  if (ratio === null) return '—';
  if (ratio > 0 && ratio < 0.001) return '<0.1%';
  if (ratio < 1 && ratio > 0.999) return '>99.9%';
  return `${Number((ratio * 100).toFixed(1))}%`;
}

const statusText = {
  stale: '旧快照',
  unqueued: '未入队', unavailable: '采集未运行', offline: '暂无行情', unsupported: '不支持历史',
  measuring: '测速中', running: '回补中', stalled: '暂无进展', cooldown: '限流中', retry: '待重试', scanned: '已查完',
};

function remaining(row: FundingArbBackfillVenue) {
  if (row.etaMs === null) return statusText[row.status];
  const minutes = Math.ceil(row.etaMs / 60_000);
  if (minutes <= 1) return '约 1 分内';
  if (minutes < 60) return `约 ${minutes} 分`;
  if (minutes < 1440) return `约 ${Number((minutes / 60).toFixed(1))} 小时`;
  return `约 ${Number((minutes / 1440).toFixed(1))} 天`;
}

function VenueRow({ row, stale }: { row: FundingArbBackfillVenue; stale: boolean }) {
  const name = VENUE_META_MAP.get(row.id)!.name;
  const outside = row.market - row.queued - row.unsupported;
  const status = row.market > 0 && row.unsupported === row.market ? 'unsupported' : row.status;
  if (status === 'unsupported' || status === 'offline' || status === 'unavailable') {
    return <tr className="funding-arb-backfill-muted">
      <th scope="row">{name}</th>
      <td colSpan={3}>{statusText[status]}{row.market > 0 && ` · ${row.market} 份合约`}</td>
    </tr>;
  }
  return <tr>
    <th scope="row">
      {name}
      <small>未入队 {outside}</small>
      {row.unsupported > 0 && <small>不支持 {row.unsupported}</small>}
    </th>
    <td>
      <div className="funding-arb-backfill-meter">
        {row.progress !== null && <progress aria-label={`${name} 回补进度`} value={row.progress} max={1} />}
        <span>{percent(row.progress)}</span>
      </div>
      <small>{row.queued ? `查完 ${row.scanned}/${row.queued}` : '无队列'}</small>
    </td>
    <td>
      {row.covered30d ? <strong>{percent(row.covered30d / row.market)}</strong> : '0%'}
      <small>{row.covered30d}/{row.market}</small>
    </td>
    <td>
      {stale ? '—' : remaining(row)}
      {row.failed > 0 && <small className="funding-arb-backfill-error">失败 {row.failed}</small>}
    </td>
  </tr>;
}

export function BackfillPanel({ report, at, stale }: {
  report: FundingArbBackfill; at: number; stale: boolean;
}) {
  const [open, setOpen] = useState(true);
  const total = report.venues.reduce((sum, row) => {
    if (row.status !== 'unsupported') {
      sum.market += row.market;
      sum.queued += row.queued;
      sum.scanned += row.scanned;
      sum.covered += row.covered30d;
      sum.failed += row.failed;
      sum.outside += row.market - row.queued - row.unsupported;
    }
    return sum;
  }, { market: 0, queued: 0, scanned: 0, covered: 0, failed: 0, outside: 0 });
  const missing = report.venues.filter(v => v.scannedWithout30d > 0)
    .map(v => `${VENUE_META_MAP.get(v.id)!.name} ${v.scannedWithout30d}`);
  const ToggleIcon = open ? ChevronUp : ChevronDown;
  return <section className="panel funding-arb-backfill" aria-label="全市场回补进度">
    <div className="funding-arb-backfill-head">
      <h2>全市场回补进度</h2>
      {stale && <span className="funding-arb-badge warn">旧快照 · 暂停估时</span>}
      <div className="funding-arb-backfill-summary">
        {!report.available ? <span>历史采集不可用，请检查合约价差采集状态</span>
          : !total.market ? <span>等待有效行情</span> : <>
            <span>30 天覆盖 <strong>{percent(total.covered / total.market)}</strong>（{total.covered}/{total.market}）</span>
            <span>查完 / 入队 <b>{total.scanned}/{total.queued}</b></span>
            <span>未入队 <b>{total.outside}</b></span>
            <span className={total.failed ? 'funding-arb-backfill-error' : undefined}>失败 {total.failed}</span>
          </>}
      </div>
      <button type="button" className="funding-arb-mini-btn" aria-expanded={open}
        aria-controls="funding-arb-backfill-detail" onClick={() => setOpen(!open)}>
        {open ? '收起明细' : '查看各所'} <ToggleIcon size={14} aria-hidden="true" />
      </button>
    </div>
    <div id="funding-arb-backfill-detail" hidden={!open}>
      <div className="funding-arb-backfill-grid">
        {[report.venues.slice(0, 6), report.venues.slice(6)].map(rows =>
          <table key={rows[0].id}>
            <thead><tr>
              <th scope="col">交易所</th>
              <th scope="col">回补进度</th>
              <th scope="col">30 天覆盖率</th>
              <th scope="col">队列预计剩余</th>
            </tr></thead>
            <tbody>{rows.map(row => <VenueRow key={row.id} row={row} stale={stale} />)}</tbody>
          </table>)}
      </div>
      {missing.length > 0 && <p className="funding-arb-backfill-short">已查完但 30 天历史不可用（不含读取失败） · {missing.join('，')}</p>}
      <p>回补进度按已查时长计算，最多查 32 天或查至上市日。30 天覆盖率统计支持历史的交易所，含未入队合约。</p>
      <p>剩余时间按近 5 分钟的速度估算，不含未入队、失败重试和缺口修复。更新于 {fmtDateTime(at)}</p>
    </div>
  </section>;
}
