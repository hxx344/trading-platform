import { ChevronDown, ChevronUp } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import {
  VENUE_META_MAP, type BackfillFilter, type BackfillQuery, type FundingArbBackfill, type FundingArbBackfillVenue,
} from '../../../src/funding-arb/types.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { StatePanel } from '../StateViews.tsx';
import { backfillHasErrors, fmtDateTime } from './funding-arb-form.ts';
import { RequestIds } from '../shared/request-ids.ts';

const BackfillIssues = lazy(() => import('./FundingArbBackfillIssues.tsx').then(m => ({ default: m.BackfillIssues })));
const issueLabels: Record<BackfillFilter, string> = {
  failed: '失败重试', gaps: '缺口', short: '30 天不足', limited: '接口受限', recheck: '空窗复查',
  new: '上市未满 30 天', limit: '接口历史受限', missing: '结算记录缺失', stale: '数据过期', unknown: '待核验',
};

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

function duration(ms: number) {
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
  const remaining = target - (done ?? 0);
  const ms = archive ? row.archiveEtaMs : row.etaMs;
  const covered = archive ? row.archiveEtaCount : row.etaCount;
  const blocked = archive ? row.archiveBlocked : row.recentBlocked;
  const estimate = paused || row.status === 'stale' ? '暂停估时'
    : blocked === remaining ? '全部受阻'
    : ms != null && Number.isFinite(ms) && ms > 0 && covered !== 0
      ? <>{covered != null && covered < remaining && `仅 ${covered} 份 · `}<span>{duration(ms)}</span></>
      : ['stalled', 'cooldown', 'unavailable'].includes(row.status) ? '暂停估时'
      : row.status === 'retry' && blocked == null ? '等待重试' : archive ? '暂无法估时' : '测速中';
  return <td className="funding-arb-backfill-stage">
    <span className="funding-arb-backfill-label" aria-hidden="true">{label}</span>
    {done == null ? '暂无进度' : partial ? <b>{archive ? '已归档' : '已查'} {done} 份</b> : <>
      <div className="funding-arb-backfill-meter">
        <progress aria-label={`${name} ${label}进度`} value={done} max={target} />
        <b>{percent(done / target)}</b>
        <span>{done}/{target}</span>
      </div>
      <small>剩 {remaining}{remaining > 0 && <span>{estimate}</span>}</small>
      {!paused && !!blocked && blocked < remaining && <small>其中 {blocked} 份受阻</small>}
    </>}
  </td>;
}

type Selection = Pick<BackfillQuery, 'venue' | 'filter'>;
function VenueRow({ row, paused, kind = 'venue', selected, toggle, children }: {
  row: FundingArbBackfillVenue; paused: boolean; kind?: 'venue' | 'summary' | 'partial' | 'missing';
  selected?: BackfillFilter; toggle?: (filter: BackfillFilter) => void; children?: ReactNode;
}) {
  const partial = kind === 'partial';
  const name = partial ? '已收到的合约' : kind === 'summary' ? '全市场' : VENUE_META_MAP.get(row.id)!.name;
  const target = row.market - row.unsupported;
  const status = row.market > 0 && !target ? 'unsupported' : row.status;
  if (!partial && (kind === 'missing' || !target || status === 'unsupported' || status === 'offline' || (status === 'unavailable' && !row.unavailable))) {
    return <tr className="funding-arb-backfill-muted">
      <th scope="row">{name}</th>
      <td colSpan={4}>{kind === 'missing' ? '等待合约目录' : statusText[status]}{row.market > 0 && ` · ${row.market} 份合约`}
        {kind === 'venue' && row.id === 'variational' && ' · 永续公开接口仅提供当前和预测费率，已结算流水限个人账户。'}</td>
    </tr>;
  }
  function task(filter: BackfillFilter, count: number | undefined, className?: string) {
    if (!count) return null;
    const text = `${issueLabels[filter]} ${count}`;
    return toggle ? <button type="button" className={className} aria-label={`${name} ${text}`}
      aria-expanded={selected === filter} onClick={() => toggle(filter)}>{text}</button> : <span className={className}>{text}</span>;
  }
  return <><tr>
    <th scope="row">
      {name}
      <small>{partial ? `支持历史 ${target} 份` : statusText[status]}
        {!partial && !paused && !!row.failed && status !== 'retry' && ` · ${row.failed} 个待重试`}</small>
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
        {task('failed', row.failed, 'funding-arb-backfill-error')}
        {!!row.unavailable && <span className="funding-arb-backfill-error">不可用 {row.unavailable}</span>}
        {task('gaps', row.gaps, 'funding-arb-backfill-short')}
        {task('short', row.scannedWithout30d, 'funding-arb-backfill-short')}
        {task('limited', row.limited)}
        {task('recheck', row.recheck)}
        {!!row.unsupported && <span>不支持 {row.unsupported}</span>}
      </div>
    </td>
  </tr>{children && <tr className="funding-arb-backfill-expanded"><td colSpan={5}>{children}</td></tr>}</>;
}

export function BackfillPanel({ report, at, stale, onExpired }: {
  report: FundingArbBackfill; at: number; stale: boolean; onExpired: () => void;
}) {
  const [open, setOpen] = useState(() => stale || backfillHasErrors(report));
  const [selected, select] = useState<Selection | null>(null);
  const [ids] = useState(() => new RequestIds());
  const total = report.total;
  const partial = report.catalogs?.missing.length ? report.catalogs : null;
  const paused = stale || !!report.storageError || !report.available;
  const ToggleIcon = open ? ChevronUp : ChevronDown;
  function renderRow(row: FundingArbBackfillVenue, summary = false) {
    const venue = summary ? 'all' : row.id;
    const kind = summary ? partial ? 'partial' : 'summary' : partial?.missing.includes(row.id) ? 'missing' : 'venue';
    const enabled = report.diagnostics && !paused && row.status !== 'stale' && kind !== 'missing';
    const filter = enabled && selected?.venue === venue ? selected.filter : undefined;
    return <VenueRow key={venue} row={row} paused={paused} kind={kind} selected={filter}
      toggle={enabled ? next => select(filter === next ? null : { venue, filter: next }) : undefined}>
      {filter && <LazyBoundary what="回补诊断明细" className="notice">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载回补明细…" />}>
          <BackfillIssues key={filter} venue={venue} filter={filter} row={row} partial={kind === 'partial'}
            ids={ids} onExpired={onExpired} close={() => select(null)} />
        </Suspense>
      </LazyBoundary>}
    </VenueRow>;
  }
  return <section className="panel funding-arb-backfill" aria-label="全市场回补进度">
    <div className="funding-arb-backfill-head">
      <h2>全市场回补进度</h2>
      {stale && <span className="funding-arb-badge warn">旧快照 · 暂停估时</span>}
      {total?.records != null && <span>当前合约已归档 {total.records.toLocaleString('zh-CN')} 条结算记录</span>}
      <span>更新于 {fmtDateTime(at)}（本地时间）</span>
      <button type="button" className="funding-arb-mini-btn" aria-expanded={open}
        aria-controls="funding-arb-backfill-detail" onClick={() => { if (selected?.venue !== 'all') select(null); setOpen(!open); }}>
        {open ? '收起明细' : '查看各所'} <ToggleIcon size={14} aria-hidden="true" />
      </button>
    </div>
    {report.storageError && <p role="status" className="funding-arb-backfill-error">{report.storageError}</p>}
    {!report.available && !report.storageError && <p>历史采集不可用，请检查合约价差采集状态。</p>}
    {partial ? <p role="status" className="funding-arb-backfill-short">
      已收到 {partial.received}/{partial.expected} 所，等待 {partial.missing.map(id => VENUE_META_MAP.get(id)!.name).join('、')} 的合约目录。目录收齐后显示全市场进度和估时。
    </p> : report.available && !total?.market && <p>等待合约目录</p>}
    <table hidden={!open && !(total && total.market > 0)}>
      <thead><tr>
        <th scope="col">交易所</th>
        <th scope="col">{recentLabel}</th>
        <th scope="col">30 天可用</th>
        <th scope="col">{archiveLabel}</th>
        <th scope="col">合约状态</th>
      </tr></thead>
      {total && total.market > 0 && <tbody className="funding-arb-backfill-summary">
        {renderRow(total, true)}
      </tbody>}
      <tbody id="funding-arb-backfill-detail" hidden={!open}>
        {report.venues.map(row => renderRow(row))}
      </tbody>
    </table>
    {open && <p>按支持历史的合约统计。先查近 32 天或上市以来，再追溯到上市日或公开接口最早可查时间。30 天可用要求记录完整且未过期。</p>}
    {open && <p>估时只计未受阻且有测速样本、工作量已知的合约。失败、缺口、30 天不足和接口受限可能重叠。关闭页面不影响采集。</p>}
  </section>;
}
