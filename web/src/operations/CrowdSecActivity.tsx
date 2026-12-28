import { filterText, useListFilters } from '../shared/use-list-filters.ts';
import { useEffect, useState } from 'react';
import { ChevronDown, Search, Shield } from 'lucide-react';
import type { CrowdSecActivity, CrowdSecAlert, CrowdSecBan } from '../../../src/service/crowdsec.ts';
import { useCoarseNow } from '../use-live-resource.ts';

type Row = CrowdSecBan | CrowdSecAlert;
const PAGE_SIZE = 5;
const countries = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['zh-CN'], { type: 'region' }) : null;
const rules: Record<string, string> = {
  'ssh-bf': 'SSH 暴力破解', 'ssh-slow-bf': 'SSH 低频暴力破解', 'ssh-time-based-bf': 'SSH 持续暴力破解',
  'http-probing': 'HTTP 路径探测', 'http-bad-user-agent': '异常 HTTP 客户端',
  'http-bf-wordpress_bf': 'WordPress 登录尝试', 'http-sensitive-files': '敏感文件探测',
};
export const stamp = (at: number | null) => at ? new Date(at + 8 * 3600_000).toISOString().slice(5, 19).replace('T', ' ') : '暂无';
function reason(row: Row) {
  if ('origin' in row && row.origin === 'cscli') return '手动封禁';
  const key = row.scenario?.split('/')[1];
  if (!key) return '安全引擎规则';
  if (key.startsWith('ssh-') && key.endsWith('_user-enum')) return 'SSH 用户名枚举';
  return Object.hasOwn(rules, key) ? rules[key] : key;
}

function location(row: Row) {
  const country = row.country ? countries?.of(row.country) ?? row.country : null;
  return [country, row.asn ? 'AS' + row.asn : null].filter(Boolean).join(' · ') || '归属未知';
}

function remaining(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (!minutes) return '剩余不足 1 分钟';
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24;
  return '剩余 ' + [days && days + ' 天', hours && hours + ' 小时', !days && minutes % 60 && minutes % 60 + ' 分钟'].filter(Boolean).join(' ');
}

function EventRow({ row, now, stale }: { row: Row; now: number; stale: boolean }) {
  const ban = 'decisionId' in row;
  const until = ban ? row.until : row.banUntil;
  const current = until !== null && until > now && !stale;
  const status = until === null ? '无关联封禁' : until <= now ? '已过到期时间'
    : stale ? '历史快照' : ban ? remaining(until - now) : '有关联封禁';
  const rule = reason(row);
  const ssh = row.scenario?.startsWith('crowdsecurity/ssh-') && row.scenario.includes('-bf');
  return <details className="cs-event">
    <summary className="cs-grid">
      <span className="cs-address"><b>{row.address ?? '地址不可用'}</b><small>{location(row)}</small></span>
      <span className="cs-reason"><b>{rule}</b><small>{ban && row.origin === 'cscli' ? 'cscli' : row.scenario ?? '未提供规则名'}</small></span>
      <span className="cs-count">{row.events ?? '—'}<small> 条事件</small></span>
      <span className="cs-created"><small>{ban ? '封禁' : '告警'}时间 </small>{stamp(row.at)}</span>
      <span className="cs-until"><b className={current ? 'cs-active' : ''}>{status}</b>
        {until !== null && <small>{stamp(until)} 到期</small>}</span>
      <ChevronDown size={16} aria-hidden />
    </summary>
    <div className="cs-extra">
      {ssh && <p>{rule === 'SSH 用户名枚举' ? '同一来源尝试了多个 SSH 用户名。' : '同一来源多次触发 SSH 认证失败规则。'}仅凭告警无法判断是否有人成功登录。</p>}
      <dl>
        <div><dt>网络归属</dt><dd>{row.network ?? '暂无'}{row.country && ' · ' + row.country}</dd></div>
        <div><dt>告警编号</dt><dd>{row.alertId === null ? '无关联告警' : '#' + row.alertId}</dd></div>
        {ban && <div><dt>封禁编号</dt><dd>#{row.decisionId} · {row.origin === 'cscli' ? '手动' : '安全引擎'}</dd></div>}
        {row.start !== null && <div><dt>首条事件</dt><dd>{stamp(row.start)}</dd></div>}
        {row.end !== null && <div><dt>末条事件</dt><dd>{stamp(row.end)}</dd></div>}
      </dl>
    </div>
  </details>;
}

export function ActivityPanel({ data, sampledAt, now, receivedAt, failed }: {
  data: CrowdSecActivity | null | undefined; sampledAt: number; now: number; receivedAt: number | null; failed: boolean;
}) {
  const [{ tab, query }, changeFilters] = useListFilters('crowdsec.activity', {
    tab: [null, 'bans', 'alerts'], query: filterText(96),
  });
  const [page, setPage] = useState(0);
  const local = useCoarseNow(10_000, receivedAt);
  const [wake, setWake] = useState(0);
  const serverNow = now + Math.max(0, Math.max(local, wake) - (receivedAt ?? local));
  const stale = failed || serverNow - sampledAt > 180_000;
  // Wake exactly at a known deadline even when the next poll or coarse tick is later.
  const next = !data || stale ? null : Math.min(sampledAt + 180_001,
    ...data.bans.map(row => row.until).filter(at => at > serverNow),
    ...data.alerts.map(row => row.banUntil ?? 0).filter(at => at > serverNow));
  useEffect(() => {
    if (next === null || receivedAt === null) return;
    const deadline = receivedAt + (next - now);
    const timer = window.setTimeout(() => setWake(Date.now()), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [receivedAt, next, now]);
  if (!data) return <section className="panel cs-unavailable">
    <b>封禁与告警明细</b>
    <span>{data === undefined ? '等待新版采集器生成明细快照。' : '明细暂不可用，请检查 CrowdSec 数据库版本。汇总统计仍可查看。'}</span>
  </section>;
  const active = tab ?? (!data.bans.length && data.alerts.length ? 'alerts' : 'bans');
  const bans = active === 'bans';
  const more = bans ? data.moreBans : data.moreAlerts;
  const term = query.trim().toLowerCase();
  const rows: Row[] = data[active].filter(row => !term ||
    [row.address, row.country, row.network, location(row), row.scenario, reason(row)].join(' ').toLowerCase().includes(term));
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const index = Math.max(0, Math.min(page, pages - 1));
  return <section className="panel cs-events" aria-label="封禁与告警明细">
    <div className="panel-heading">
      <h2><Shield size={16} aria-hidden />封禁与告警</h2>
      <div className="cs-tabs" role="group" aria-label="查看明细">
        {(['bans','alerts'] as const).map(key => <button type="button" key={key} aria-pressed={active === key}
          onClick={() => { changeFilters({ tab: key }); setPage(0); }}>
          {key === 'bans' ? '封禁快照' : '24 小时告警'} <b>{data[key].length}{(key === 'bans' ? data.moreBans : data.moreAlerts) ? '+' : ''}</b>
        </button>)}
      </div>
      <div className="cs-search"><Search size={14} aria-hidden /><input type="search" aria-label="筛选明细" placeholder="搜索 IP、地区、AS 或规则"
        value={query} maxLength={96} onChange={event => { changeFilters({ query: event.target.value }); setPage(0); }} /></div>
    </div>
    <div className="cs-hint">{stale && <b>历史快照 · </b>}{stamp(sampledAt)} · {bans
      ? '采样时全库生效的引擎和手动封禁，含网段。社区与订阅名单仅计入汇总。'
      : '全库近 24 小时的 CrowdSec IP 和网段规则告警，含未关联封禁的记录。'}
      {more && <b> 仅列出最近 {data[active].length} 条，搜索限这些记录。</b>}</div>
    {rows.length ? <>
      <div className="cs-grid cs-head" aria-hidden="true"><span>来源地址与归属</span><span>触发原因</span>
        <span>事件数</span><span>{bans ? '封禁' : '告警'}时间</span><span>{bans ? '封禁期限' : '关联封禁'}</span></div>
      {rows.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE).map(row =>
        <EventRow key={'decisionId' in row ? 'ban' + row.decisionId : 'alert' + row.alertId} row={row} now={serverNow} stale={stale} />)}
    </> : <div className="cs-empty">{term ? '已加载的记录中没有匹配项' : bans ? '采样时没有生效的引擎或手动封禁' : '近 24 小时未发现符合条件的告警'}</div>}
    <div className="cs-meta"><span>展开记录查看详情。事件数来自告警，丢包数只能按来源汇总。</span>
      {pages > 1 && <div className="cs-controls">
        <button className="button secondary" type="button" disabled={!index} onClick={() => setPage(index - 1)}>上一页</button>
        <span>{index + 1} / {pages}</span>
        <button className="button secondary" type="button" disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}>下一页</button>
      </div>}
    </div>
  </section>;
}
