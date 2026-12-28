import { useListFilters } from '../shared/use-list-filters.ts';
import './crowdsec.css';
import { useEffect, useState, type ReactNode } from 'react';
import { Activity, ArrowDownToLine, ListFilter, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { CrowdSecFirewall, CrowdSecSnapshot, CrowdSecView } from '../../../src/service/crowdsec.ts';
import { Callout, StatePanel } from '../StateViews.tsx';
import { SvgPlot } from '../svg-plot.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { ActivityPanel, stamp } from './CrowdSecActivity.tsx';

const ORIGINS = { CAPI: '社区黑名单', crowdsec: '安全引擎', cscli: '手动封禁', lists: '订阅列表', other: '其他来源' };
const HOUR = 3_600_000;
const date = (at: number) => new Date(at + 8 * HOUR).toISOString();
const time = (at: number) => date(at).slice(11, 16);
const number = (n: number | null) => n === null ? '—' : n.toLocaleString('zh-CN');
function bytes(n: number | null) {
  if (n === null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(n, 1)) / 10));
  return (n / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + units[unit];
}
function sum(values: (number | null)[]) {
  const available = values.filter(n => n !== null);
  return available.length ? available.reduce((a, b) => a + b, 0) : null;
}

function Trend({ firewall, sampledAt }: { firewall: CrowdSecFirewall; sampledAt: number }) {
  const [{ metric }, changeMetric] = useListFilters('crowdsec.trend', { metric: ['packets', 'bytes'] });
  const start = sampledAt - 24 * HOUR;
  const rows = firewall.hours.map((row, index) => ({ ...row, time: start + (index + 0.5) * HOUR }));
  const peak = Math.max(...rows.map(row => row[metric] ?? -1));
  const step = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, peak))) - 1);
  const max = Math.max(4, Math.ceil(peak / (4 * step)) * 4 * step);
  return <section className="panel">
    <div className="panel-heading">
      <h2><Activity size={16} aria-hidden />每小时拦截量</h2>
      <div role="group" className="cs-controls" aria-label="趋势指标">
        {(['packets', 'bytes'] as const).map(key => <button key={key} className={'button ' + (metric === key ? 'primary' : 'secondary')}
          type="button" aria-pressed={metric === key} onClick={() => changeMetric({ metric: key })}>{key === 'packets' ? '数据包' : '流量'}</button>)}
      </div>
    </div>
    {peak < 0 ? <StatePanel kind="empty" title="暂无拦截计数" detail="当前时段内防火墙未上报该指标。" />
      : <div className="cs-chart">
        <SvgPlot rows={rows} xDomain={[start, sampledAt]} yDomain={[0, max]} yTicks={[0, max / 4, max / 2, max * 3 / 4, max]}
          margin={{ top: 10, right: 86, bottom: 24 }} height={194} layers={[]}
          xTick={at => (at === start || at === sampledAt) ? date(at).slice(5, 10) + ' ' + time(at) : time(at)}
          label={metric === 'packets' ? '每小时丢弃数据包' : '每小时丢弃流量'} yTick={metric === 'packets' ? number : bytes}
          underlay={({ x, y }, rect) => rows.map(row => {
            const value = row[metric], width = rect.width / 32;
            const height = value === null ? rect.height : value === 0 ? 0 : Math.max(2, y(0) - y(value));
            return <rect key={row.time} x={x(row.time) - width / 2} y={y(0) - height} width={width} height={height} rx={2}
              fill={value === null ? 'var(--surface-3)' : 'var(--accent)'} />;
          })}
          tooltip={row => {
            const hour = row as typeof rows[number];
            return <div><strong>{time(hour.time - HOUR / 2)} – {time(hour.time + HOUR / 2)}</strong>
              <p>{hour.packets === null ? '包数未上报' : number(hour.packets) + ' 包'} · {hour.bytes === null ? '流量未上报' : bytes(hour.bytes)}</p></div>;
          }} />
      </div>}
    <div className="cs-meta"><span>按上报时间分组，灰色表示缺报</span><span>近 24 小时收到 {firewall.reports} 次上报</span></div>
  </section>;
}

function SshAlerts({ data }: { data: CrowdSecSnapshot }) {
  return <div><span><ShieldAlert size={16} aria-hidden />全库 SSH 告警</span><strong>{number(data.sshAlerts)}</strong><small>最近 {stamp(data.lastAlert)}</small></div>;
}

function Firewall({ data, firewall: f, now, children }: { data: CrowdSecSnapshot; firewall: CrowdSecFirewall; now: number; children: ReactNode }) {
  const packets = sum(f.hours.map(row => row.packets)), volume = sum(f.hours.map(row => row.bytes));
  const entries = sum(f.sources.map(row => row.active));
  const late = f.lastReport !== null && now - f.lastReport > 35 * 60_000;
  const pullLate = f.lastPull === null || now - f.lastPull > 180_000;
  return <>
    <div className="cs-meta cs-times">
      <span>防火墙 #{f.id}</span><span>规则拉取　{stamp(f.lastPull)}</span><span>防火墙上报　{stamp(f.lastReport)}</span>
      <span>统计快照　{stamp(data.sampledAt)}</span>
    </div>
    {pullLate && <Callout tone="warning">最近 3 分钟未确认防火墙拉取规则，请检查 crowdsec-firewall-bouncer 服务。</Callout>}
    {late && <Callout tone="warning">防火墙已超过 35 分钟未上报，以下为历史数据。</Callout>}
    {!f.reports && <Callout>近 24 小时暂无防火墙指标。首次接入通常需要等待约 15 分钟，封禁和丢包数据暂时未知。</Callout>}
    <div className="cs-summary">
      <div><span><ShieldCheck size={16} aria-hidden />拦截数据包</span><strong>{number(packets)}</strong><small>处理 {number(f.processed.packets)} 包</small></div>
      <div><span><ArrowDownToLine size={16} aria-hidden />拦截流量</span><strong>{bytes(volume)}</strong><small>处理 {bytes(f.processed.bytes)}</small></div>
      <div><span><ListFilter size={16} aria-hidden />封禁条目</span><strong>{number(entries)}</strong><small>各来源最后上报值之和</small></div>
      <SshAlerts data={data} />
    </div>
    {children}
    {f.reports > 0 && <Trend firewall={f} sampledAt={data.sampledAt} />}
    {f.sources.length > 0 && <section className="panel">
      <div className="panel-heading"><h2>拦截来源</h2><span className="muted">按拦截包数排序</span></div>
      <div className="cs-row cs-columns" aria-hidden="true">
        <span>来源</span><span>拦截包数占比</span><span>拦截包数</span><span>拦截流量</span><span>封禁条目</span>
      </div>
      {f.sources.map(row => {
        const percent = packets && row.packets !== null ? row.packets * 100 / packets : null;
        return <div key={row.origin} className="cs-row">
          <b>{ORIGINS[row.origin]}</b>
          <span className="cs-share" aria-label="拦截包数占比">
            <svg viewBox="0 0 100 5" preserveAspectRatio="none" aria-hidden="true">
              <rect width="100" height="5" fill="var(--surface-4)" />
              <rect width={percent ?? 0} height="5" fill="var(--accent)" />
            </svg>{percent === null ? '—' : percent.toFixed(1) + '%'}
          </span>
          <span><small>拦截包数</small>{number(row.packets)}</span>
          <span><small>拦截流量</small>{bytes(row.bytes)}</span>
          <span><small>封禁条目</small>{number(row.active)}</span>
        </div>;
      })}
      <div className="cs-meta">封禁条目按来源及 IP 类型相加，同一 IP 可能重复。一个连接可产生多个数据包。未上报的指标显示为 —，不计入合计。</div>
    </section>}
  </>;
}

export function CrowdSecPage({ onExpired }: { onExpired: () => void }) {
  const { data, status, error, refresh, receivedAt } = useLiveResource<CrowdSecView>('/api/crowdsec', { intervalMs: 30_000, onExpired });
  const [{ firewall }, changeFilters] = useListFilters('crowdsec.firewall', { firewall: '' });
  const [choice, setChoice] = useState<number>();
  const snapshot = data?.snapshot;
  const first = snapshot?.firewalls[0]?.id;
  const initial = snapshot?.firewalls.find(f => String(f.id) === firewall)?.id ?? first;
  useEffect(() => { if (initial !== undefined) setChoice(previous => previous ?? initial); }, [initial]);
  const selected = snapshot?.firewalls.find(f => f.id === (choice ?? initial));
  const failed = status === 'offline' || status === 'error' || !!error;
  const details = data && snapshot && <ActivityPanel data={snapshot.activity} sampledAt={snapshot.sampledAt}
    now={data.now} receivedAt={receivedAt} failed={failed || data.state === 'stale'} />;
  return <div className="feature-stack cs-page" data-crowdsec>
    <header className="wb-heading"><div>
      <h1>拦截统计</h1><p>CrowdSec · 近 24 小时流量与告警 · 北京时间</p>
    </div><div className="cs-controls">
      {snapshot && first !== undefined && (snapshot.firewalls.length > 1 || !selected) && <select aria-label="防火墙组件" value={selected?.id ?? ''} onChange={event => {
        setChoice(Number(event.target.value));
        changeFilters({ firewall: event.target.value });
      }}>
        {!selected && <option value="" disabled>请选择防火墙</option>}
        {snapshot.firewalls.map(f => <option value={f.id} key={f.id}>防火墙 #{f.id}</option>)}
      </select>}
      <button type="button" className="button secondary" disabled={status === 'loading'} onClick={() => void refresh()}>
        <RefreshCw size={14} aria-hidden />刷新</button>
    </div></header>
    {failed && <Callout tone="warning">读取失败，{snapshot ? '保留上次快照' : '请稍后重试'}。</Callout>}
    {!data && !failed && <StatePanel kind="loading" title="读取拦截统计" />}
    {data?.state === 'missing' && <StatePanel kind="empty" title="等待 CrowdSec 统计快照"
      detail="首次启动请稍候。需要本机 CrowdSec 默认 SQLite 库，后装 CrowdSec 时重新运行平台安装器即可接入。" />}
    {data?.state === 'error' && <StatePanel kind="error" title="统计快照不可用" detail="请核对采集服务状态、文件权限与版本。" />}
    {data?.state === 'stale' && <Callout tone="warning">采集已超过 3 分钟未更新，保留上次快照。请检查 trading-platform-crowdsec.timer。</Callout>}
    {data && snapshot && (selected ? <Firewall data={snapshot} firewall={selected} now={data.now}>{details}</Firewall>
      : <>
        {first !== undefined ? <Callout tone="warning">防火墙 #{choice} 已不在列表中，请重新选择。</Callout>
          : <StatePanel kind="empty" title="未发现已注册的防火墙组件" detail="请确认 CrowdSec Firewall Bouncer 已连接。" />}
        <div className="cs-summary"><SshAlerts data={snapshot} /></div>
        {details}
      </>)}
    <p className="muted">封禁与告警涵盖此库所有主机，独立于防火墙选择。页面每 30 秒刷新，平台每分钟采集一次。防火墙通常每 15 分钟上报，统计只覆盖已收到的记录。</p>
  </div>;
}
