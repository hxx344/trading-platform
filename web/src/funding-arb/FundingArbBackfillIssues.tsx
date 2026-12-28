import { useListFilters } from '../shared/use-list-filters.ts';
import { useEffect, useRef, useState } from 'react';
import {
  SHORT_REASONS, type BackfillDetails, type BackfillFilter, type BackfillGap, type BackfillIssue,
  type BackfillQuery, type BackfillRetry, type BackfillRetryResult, type FundingArbBackfillVenue,
} from '../../../src/funding-arb/types.ts';
import { api, ApiError } from '../api.ts';
import { venueLabel } from './funding-arb-form.ts';
import type { RequestIds } from '../shared/request-ids.ts';
import { Callout, TableEmpty, type CalloutTone } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';

export const issueLabels: Record<BackfillFilter, string> = {
  failed: '失败重试', gaps: '缺口', short: '30 天不足', limited: '接口受限', recheck: '空窗复查',
  new: '上市未满 30 天', limit: '接口历史受限', missing: '结算记录缺失', stale: '数据过期', unknown: '待核验',
};

const path = '/api/funding-arb/backfill';
function issuePath(query: BackfillQuery) {
  const params = new URLSearchParams({ venue: query.venue, filter: query.filter, page: String(query.page) });
  if (query.symbol && query.gapPage) {
    params.set('symbol', query.symbol);
    params.set('gapPage', String(query.gapPage));
  }
  return `${path}?${params}`;
}

// 全历史可跨年，记录与预期结算时刻均用 UTC，保留非零毫秒。
function stamp(t: number | null) {
  return t && Math.abs(t) <= 8.64e15 ? new Date(t).toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '') : '待核验';
}

function Gap({ gap }: { gap: BackfillGap }) {
  return <div className="funding-arb-issue-line funding-arb-gap">
    <span>{gap.count == null ? '待核验区间' : '预计缺失'} {stamp(gap.from)}{gap.from !== gap.to && ` 至 ${stamp(gap.to)}`}
      {gap.count != null && ` · ${gap.count} 笔`}{gap.interval != null && ` · 每 ${gap.interval / 3_600_000} 小时`}</span>
    <span className="funding-arb-backfill-short">{gap.reason}</span>
    {gap.checks != null && <span>已复查 {gap.checks} 次</span>}
    {gap.nextAt != null && <span>下次复查 {stamp(gap.nextAt)}</span>}
  </div>;
}

function Pager({ page, pages, change, gaps = false }: {
  page: number; pages: number; change: (n: number) => void; gaps?: boolean;
}) {
  if (pages <= 1) return null;
  return <div className="funding-arb-actions" role="group" aria-label={gaps ? '缺口分页' : '合约分页'}>
    <button type="button" className="funding-arb-mini-btn" disabled={page <= 1} onClick={() => change(page - 1)}>上一页</button>
    <span>{page} / {pages}</span>
    <button type="button" className="funding-arb-mini-btn" disabled={page >= pages} onClick={() => change(page + 1)}>下一页</button>
  </div>;
}

type Props = Pick<BackfillQuery, 'venue' | 'filter'> & {
  row: FundingArbBackfillVenue; partial: boolean; ids: RequestIds; close: () => void; onExpired: () => void;
};

export function BackfillIssues({ venue, filter, row, partial, ids, close, onExpired }: Props) {
  const [{ reason }, changeReason] = useListFilters('funding.backfill', { reason: ['short', ...SHORT_REASONS] });
  const [query, setQuery] = useState<BackfillQuery>(() => ({
    venue, page: 1, filter: filter === 'short' && reason !== 'short' && row.shortReasons?.[reason] ? reason : filter,
  }));
  const [single, focusGaps] = useState<BackfillQuery | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, notify] = useState<{ tone: CalloutTone; text: string } | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 仅订阅当前展开的一页，按单份查更多缺口时保留返回位置。切换路径即撤销旧读取。
  const details = useLiveResource<BackfillDetails>(issuePath(single ?? query), { intervalMs: 15_000, onExpired });
  const data = details.data;
  const breakdown = data?.breakdown ?? row;
  const name = partial ? '已收到的合约' : venue === 'all' ? '全市场' : venueLabel(venue);
  const heading = single ? `${venueLabel(single.venue)} ${single.symbol} · 缺口` : `${name} · ${issueLabels[filter]}`;
  const readFailed = !!details.error || details.status === 'offline';

  async function retry(item: BackfillIssue, token: string) {
    if (busyRef.current || busy || item.active || details.status !== 'ready') return;
    const key = JSON.stringify([item.venue, item.symbol, token]);
    const confirmed = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
    const label = `${venueLabel(item.venue)} ${item.symbol}`;
    busyRef.current = true;
    setBusy(true);
    notify(null);
    try {
      const result = await ids.run(key, token, async requestId => {
        const body: BackfillRetry = { venue: item.venue, symbol: item.symbol, token, requestId };
        const reply = await api<BackfillRetryResult>(path + '/retry', { body });
        if (reply?.queued !== true || !Number.isFinite(reply.nextAt)) throw new Error('未知结果');
        return reply;
      }, confirmed);
      if (!mountedRef.current) return;
      notify({ tone: 'success', text: `${label} 已排队，最早重试时间为 ${stamp(result.nextAt)} UTC，仍受交易所限流约束。` });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      const reason = error instanceof ApiError && error.status === 409
        ? '合约或任务状态已变化，可能已在处理或排队，请核对最新明细。'
        : confirmed(error) && error instanceof ApiError
          ? `本次重试未受理（HTTP ${error.status}），请核对最新状态。`
          : '排队结果未知，请核对明细。再次提交同一任务将沿用原请求编号。';
      notify({ tone: 'warning', text: `${label} ${reason}` });
    } finally {
      try {
        if (mountedRef.current) await details.refresh();
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    }
  }

  return <section className="funding-arb-issues" aria-label={heading}>
    <div className="funding-arb-actions">
      <h3>{heading}</h3>
      {data && <span>{!single && `${data.total} 份合约 · `}截至 {stamp(data.at)} UTC</span>}
      {single && <button type="button" className="funding-arb-mini-btn" onClick={() => focusGaps(null)}>返回合约列表</button>}
      <button type="button" className="funding-arb-mini-btn" disabled={busy || details.status === 'loading'}
        onClick={() => void details.refresh()}>刷新明细</button>
      <button type="button" className="funding-arb-mini-btn" onClick={close}>关闭明细</button>
    </div>
    {filter === 'short' && !single && <>
      <span>近期已查 {breakdown.scanned} 份，其中 {breakdown.scannedWithout30d} 份未满足 30 天要求。每份只按一个主因归类，可能同时存在读取失败或缺口。</span>
      {breakdown.shortReasons && <div role="group" aria-label="不足原因" className="funding-arb-actions">
        {(['short', ...SHORT_REASONS] as const).map(reason => {
          const count = reason === 'short' ? breakdown.scannedWithout30d : breakdown.shortReasons![reason];
          return <button key={reason} type="button" className={`funding-arb-mini-btn${query.filter === reason ? ' accent' : ''}`}
            disabled={!count} aria-pressed={query.filter === reason} onClick={() => { changeReason({ reason }); setQuery({ venue, filter: reason, page: 1 }); }}>
            {reason === 'short' ? '全部' : issueLabels[reason]} {count}
          </button>;
        })}
      </div>}
    </>}
    {(filter === 'gaps' || single) && <span>缺失时刻按已知结算周期列出。周期变化或旧档尚未接回时，待核验区间不推算笔数。缺失记录不按零计。</span>}
    {filter === 'limited' && !single && <span>接口当前可查范围有限，后续仍会复查更早记录。</span>}
    {filter === 'recheck' && !single && <span>本次查询未返回记录，按计划复查空窗。空窗本身不计入读取失败。</span>}
    {feedback && <Callout tone={feedback.tone}>{feedback.text}</Callout>}
    {readFailed && <Callout tone="warning">{details.status === 'offline' ? '网络离线' : '回补明细读取失败'}{data && '，下方为上次结果'}。请稍后刷新明细。</Callout>}
    {!readFailed && !data && <span role="status">正在读取回补明细…</span>}
    {data && !data.items.length && <TableEmpty>当前已无符合条件的合约。</TableEmpty>}
    {data?.items.map(item => <article key={`${item.venue}:${item.symbol}`} className="funding-arb-issue">
      <div className="funding-arb-issue-name">
        <b>{item.base} · {venueLabel(item.venue)}</b>
        <span>{item.symbol}</span>
        {item.short && <span className="funding-arb-backfill-short">{issueLabels[item.short]}</span>}
        {item.active && <span>读取中</span>}
      </div>
      <div className="funding-arb-issue-body">
        {item.failures.map((failure, index) => {
          const token = failure.token;
          return <div key={index} className="funding-arb-issue-line">
            <span className="funding-arb-backfill-error">{failure.stage} · {failure.reason}</span>
            <span>连续失败 {failure.count} 次</span>
            <span>最早重试 {stamp(failure.nextAt)}</span>
            {failure.queued ? <span>已排队</span> : token && <button type="button" className="funding-arb-mini-btn accent"
              disabled={busy || item.active || details.status !== 'ready'} aria-label={`重试 ${venueLabel(item.venue)} ${item.symbol} ${failure.stage}`}
              onClick={() => void retry(item, token)}>优先重试</button>}
          </div>;
        })}
        {(item.limited || item.recheck) && <div className="funding-arb-issue-line">
          {item.limited && <span>接口受限</span>}{item.recheck && <span>{item.recheck}</span>}
          {item.probeAt != null && <span>下次复查 {stamp(item.probeAt)}</span>}
        </div>}
        {!!item.gapTotal && <div className="funding-arb-issue-line">
          <b>待修复 {item.gapTotal} 段</b>
          <Pager page={item.gapPage} pages={item.gapPages} gaps change={gapPage =>
            focusGaps({ venue: item.venue, symbol: item.symbol, filter: 'gaps', page: 1, gapPage })} />
        </div>}
        {item.gaps.map((gap, index) => <Gap key={index} gap={gap} />)}
        <span className="funding-arb-subtitle">上市 {stamp(item.listedAt)} · 已查 {item.from == null || item.to == null
          ? '范围待核验' : `${stamp(item.from)} 至 ${stamp(item.to)}`}</span>
      </div>
    </article>)}
    {!single && data && <Pager page={data.page} pages={data.pages} change={page => setQuery({ ...query, page })} />}
  </section>;
}
