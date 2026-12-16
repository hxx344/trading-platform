import { ChevronDown, ChevronUp } from 'lucide-react';
import { useState } from 'react';
import {
  VENUE_META_MAP, type FundingArbBackfill, type FundingArbBackfillVenue,
} from '../../src/funding-arb/types.ts';
import { fmtDateTime } from './funding-arb-form.ts';

function percent(ratio: number) {
  if (ratio > 0 && ratio < 0.001) return '<0.1%';
  if (ratio < 1 && ratio > 0.999) return '>99.9%';
  return `${Number((ratio * 100).toFixed(1))}%`;
}

const statusText = {
  stale: '旧快照',
  unqueued: '等待回补', unavailable: '采集不可用', offline: '暂无合约', unsupported: '不支持历史',
  measuring: '测速中', running: '回补中', stalled: '暂无进展', cooldown: '限流中', retry: '待重试',
  scanned: '近期已查完', archiving: '追溯中', incremental: '增量更新',
};

function estimate(row: FundingArbBackfillVenue, archive: boolean, paused: boolean) {
  if (paused || ['stale', 'stalled', 'cooldown', 'unavailable'].includes(row.status)) return '暂停估时';
  const ms = archive ? row.archiveEtaMs : row.etaMs;
  if (ms == null || !Number.isFinite(ms) || ms <= 0) {
    if (row.status === 'retry') return '等待重试';
    if (archive) return '暂无法估时';
    return '测速中';
  }
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return '1 分钟内';
  if (minutes < 60) return `约 ${minutes} 分钟`;
  if (minutes < 1440) return `约 ${Number((minutes / 60).toFixed(1))} 小时`;
  return `约 ${Number((minutes / 1440).toFixed(1))} 天`;
}

const recentLabel = '近 32 天回补';
const archiveLabel = '全部历史归档';

function ProgressCell({ name, row, paused, partial, archive = false }: {
  name: string; row: FundingArbBackfillVenue; paused: boolean; partial: boolean; archive?: boolean;
}) {
  const label = archive ? archiveLabel : recentLabel;
  // 同一行的三个指标都按支持历史的合约计数，不能把已入队的子集当成分母。
  const target = row.market - row.unsupported;
  const done = archive ? row.archived : row.scanned;
  return <td className="funding-arb-backfill-stage">
    <span className="funding-arb-backfill-label" aria-hidden="true">{label}</span>
    {done == null ? '暂无进度' : partial ? <b>{archive ? '已归档' : '已查'} {done} 份</b> : <>
      <div className="funding-arb-backfill-meter">
        <progress aria-label={`${name} ${label}进度`} value={done} max={target} />
        <b>{percent(done / target)}</b>
        <span>{done}/{target}</span>
      </div>
      <small>剩 {target - done}{done < target && <span>{estimate(row, archive, paused)}</span>}</small>
    </>}
  </td>;
}

function VenueRow({ row, paused, kind = 'venue' }: {
  row: FundingArbBackfillVenue; paused: boolean; kind?: 'venue' | 'summary' | 'partial' | 'missing';
}) {
  const partial = kind === 'partial';
  const name = partial ? '已收到的合约' : kind === 'summary' ? '全市场' : VENUE_META_MAP.get(row.id)!.name;
  const target = row.market - row.unsupported;
  const status = row.market > 0 && !target ? 'unsupported' : row.status;
  if (!partial && (kind === 'missing' || !target || status === 'unsupported' || status === 'offline' || (status === 'unavailable' && !row.unavailable))) {
    return <tr className="funding-arb-backfill-muted">
      <th scope="row">{name}</th>
      <td colSpan={4}>{kind === 'missing' ? '等待合约目录' : statusText[status]}{row.market > 0 && ` · ${row.market} 份合约`}</td>
    </tr>;
  }
  return <tr>
    <th scope="row">
      {name}
      <small>{partial ? `支持历史 ${target} 份` : statusText[status]}</small>
    </th>
    <ProgressCell name={name} row={row} paused={paused} partial={partial} />
    <td className="funding-arb-backfill-coverage">
      <span className="funding-arb-backfill-label" aria-hidden="true">30 天可用</span>
      {partial ? <strong>{row.covered30d} 份</strong> : <>
        <strong>{percent(row.covered30d / target)}</strong>
        <small>{row.covered30d}/{target}</small>
      </>}
    </td>
    <ProgressCell name={name} row={row} paused={paused} partial={partial} archive />
    <td>
      <div className="funding-arb-backfill-tasks">
        {!!row.active && <span>{row.status === 'incremental' ? '更新中' : '在补'} {row.active}</span>}
        {!!row.waiting && <span>等待 {row.waiting}</span>}
        {!!row.failed && <span className="funding-arb-backfill-error">失败重试 {row.failed}</span>}
        {!!row.unavailable && <span className="funding-arb-backfill-error">不可用 {row.unavailable}</span>}
        {!!row.gaps && <span className="funding-arb-backfill-short">缺口 {row.gaps}</span>}
        {!!row.scannedWithout30d && <span className="funding-arb-backfill-short">30 天不足 {row.scannedWithout30d}</span>}
        {!!row.limited && <span>接口受限 {row.limited}</span>}
        {!!row.unsupported && <span>不支持 {row.unsupported}</span>}
      </div>
    </td>
  </tr>;
}

export function BackfillPanel({ report, at, stale }: {
  report: FundingArbBackfill; at: number; stale: boolean;
}) {
  const [open, setOpen] = useState(true);
  const total = report.total;
  const partial = report.catalogs?.missing.length ? report.catalogs : null;
  const paused = stale || !!report.storageError || !report.available;
  const ToggleIcon = open ? ChevronUp : ChevronDown;
  return <section className="panel funding-arb-backfill" aria-label="全市场回补进度">
    <div className="funding-arb-backfill-head">
      <h2>全市场回补进度</h2>
      {stale && <span className="funding-arb-badge warn">旧快照 · 暂停估时</span>}
      {total?.records != null && <span>当前合约已归档 {total.records.toLocaleString('zh-CN')} 条结算记录</span>}
      <span>更新于 {fmtDateTime(at)}</span>
      <button type="button" className="funding-arb-mini-btn" aria-expanded={open}
        aria-controls="funding-arb-backfill-detail" onClick={() => setOpen(!open)}>
        {open ? '收起明细' : '查看各所'} <ToggleIcon size={14} aria-hidden="true" />
      </button>
    </div>
    {report.storageError && <p role="status" className="funding-arb-backfill-error">{report.storageError}</p>}
    {!report.available && !report.storageError && <p>历史采集不可用，请检查合约价差采集状态。</p>}
    {partial ? <p role="status" className="funding-arb-backfill-short">
      已收到 {partial.received}/{partial.expected} 所，等待 {partial.missing.map(id => VENUE_META_MAP.get(id)!.name).join('、')} 的合约目录。目录收齐后显示全市场进度和估时。
    </p> : report.available && !total?.market && <p>等待合约目录</p>}
    <table>
      <thead><tr>
        <th scope="col">交易所</th>
        <th scope="col">{recentLabel}</th>
        <th scope="col">30 天可用</th>
        <th scope="col">{archiveLabel}</th>
        <th scope="col">合约状态</th>
      </tr></thead>
      {total && total.market > 0 && <tbody className="funding-arb-backfill-summary">
        <VenueRow row={total} paused={paused} kind={partial ? 'partial' : 'summary'} />
      </tbody>}
      <tbody id="funding-arb-backfill-detail" hidden={!open}>
        {report.venues.map(row => <VenueRow key={row.id} row={row} paused={paused}
          kind={partial?.missing.includes(row.id) ? 'missing' : 'venue'} />)}
      </tbody>
    </table>
    {open && <p>按支持历史的合约统计。先查近 32 天或上市以来，再追溯到上市日或公开接口最早可查时间。30 天可用要求记录完整且未过期。</p>}
    {open && <p>按近期速度估算剩余时间，可查范围或速度不明时暂不估算。归档后按结算时间自动更新，关闭页面不影响采集。</p>}
  </section>;
}
