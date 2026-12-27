import { useState } from 'react';
import { Activity, BellRing, CalendarClock, ChevronRight, Database, RefreshCw, Server, TriangleAlert } from 'lucide-react';
import { HOST_PATH, HOST_REFRESH_MS, HOST_TIMEOUT_MS, formatBytes, hostLevel, hostWorst, pct, readHost, type HostView } from './host-status.ts';
import './status.css';
import { DependencyHistory } from './DependencyHistory.tsx';
import { MetricsTrendPanel } from './MetricsTrendPanel.tsx';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { ago, clock, stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { ServiceStatus } from '../shared/types.ts';

const REFRESH_MS = 5_000;
const mib = (bytes: number) => `${(bytes / 2 ** 20).toFixed(1)} MiB`;
const duration = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes} 分钟` : minutes < 2880 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟` : `${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes % 1440 / 60)} 小时`;
};

function Health({ health, inFlightJobs, current }: Pick<ServiceStatus, 'health' | 'inFlightJobs'> & { current: boolean }) {
  const { writes } = health;
  const buckets = writes.waitBuckets.map((count, index) => `${index < writes.waitBucketsMs.length ? `<${writes.waitBucketsMs[index]}ms` : `≥${writes.waitBucketsMs.at(-1)}ms`} ${count}`).join(' · ');
  return <div className="panel-body">
    <details className="health-writes" open={health.retired || health.walBytes > health.walLimitBytes || writes.busy > 0}>
      <summary><Database size={15} />数据库与写入详情<ChevronRight size={15} /></summary>
      <dl className="facts">
      <dt>运行时长</dt><dd>{duration(health.now - health.startedAt)}（启动于 {stamp(health.startedAt)}）</dd>
      <dt>写者代次</dt><dd className={health.retired ? 'err' : undefined}>{health.generation}{health.retired ? '（已失去写入权，请重启）' : ''}</dd>
      <dt>数据库</dt><dd>结构版本 {health.schemaVersion} · WAL <span className={health.walBytes > health.walLimitBytes ? 'err' : undefined}>{mib(health.walBytes)}</span> / 上限 {mib(health.walLimitBytes)}</dd>
      <dt>写入事务</dt><dd>{writes.transactions} 次 · 锁忙 <span className={writes.busy ? 'err' : undefined}>{writes.busy}</span> 次 · 最长等待 {writes.maxWaitMs.toFixed(1)} ms · 最长持有 {writes.maxHoldMs.toFixed(1)} ms<br /><span className="muted">等待分布：{buckets}</span></dd>
      </dl>
    </details>
    {health.loops.length ? <div className="table-wrap"><table className="data">
      <thead><tr><th>任务</th><th>最近循环成功</th><th className="num">连续失败</th><th>最近错误</th></tr></thead>
      <tbody>{health.loops.map(loop => <tr key={loop.name}>
        <td>{loop.name}{loop.name === '两腿任务循环' && <>
          <br /><span className="muted">{!current ? '在途任务数待核实' : inFlightJobs == null ? '在途任务数未知' : `在途任务 ${inFlightJobs} 个`}</span>
        </>}</td><td>{loop.lastOkAt ? <>{stamp(loop.lastOkAt)}{current && `（${ago(loop.lastOkAt, health.now)}）`}</> : <span className="muted">尚未成功</span>}</td>
        <td className={loop.failures ? 'err num' : 'num'}>{loop.failures}</td>
        <td>{loop.lastError ? <><span className={loop.failures ? 'err' : 'muted'}>{loop.lastError}</span><br /><span className="muted">{stamp(loop.lastErrorAt)}</span></> : '—'}</td>
      </tr>)}</tbody>
    </table></div> : <TableEmpty>没有后台循环</TableEmpty>}
  </div>;
}

function Budget({ budget, now }: { budget: NonNullable<ServiceStatus['budget']>; now: number }) {
  const cooling = budget.coolingUntil !== null && budget.coolingUntil > now;
  return <div className="panel-body"><dl className="facts">
    <dt>共享客户端用量</dt><dd>近一分钟 {budget.usedLastMinute} / {budget.limitPerMinute}</dd>
    <dt>出口 IP 本分钟</dt><dd>{budget.ipUsedThisMinute === null ? <span className="muted">本分钟尚无交易所报告</span> : <span className={budget.ipUsedThisMinute >= budget.ipCeiling ? 'err' : undefined}>{budget.ipUsedThisMinute}</span>}
      <span className="muted">（交易所报告，含同一 IP 上其他程序；达到 {budget.ipCeiling} 时暂停这个客户端的请求）</span></dd>
    <dt>冷却</dt><dd>{cooling ? <span className="err">冷却至 {stamp(budget.coolingUntil)}{budget.reason ? `：${budget.reason}` : ''}</span> : '无'}</dd>
  </dl></div>;
}

function Feishu({ feishu }: { feishu: NonNullable<ServiceStatus['feishu']> }) {
  if (!feishu.configured) return <div className="panel-body"><p className="muted">未配置飞书机器人，告警只写入日志。</p></div>;
  return <>
    <div className="panel-body"><dl className="facts">
      <dt>待发送</dt><dd className={feishu.pending ? 'err' : undefined}>{feishu.pending} 条{feishu.retrying ? `，其中 ${feishu.retrying} 条发送失败待重试` : ''}{feishu.nextRetryAt ? `（下次 ${stamp(feishu.nextRetryAt)}）` : ''}</dd>
      <dt>最近成功</dt><dd>{stamp(feishu.lastSentAt)}</dd>
      <dt>最近错误</dt><dd className={feishu.lastError ? 'err' : undefined}>{feishu.lastError ?? '无'}</dd>
    </dl></div>
    {feishu.recent.length ? <div className="table-wrap"><table className="data">
      <thead><tr><th>时间</th><th>消息</th><th>状态</th></tr></thead>
      <tbody>{feishu.recent.map(row => <tr key={row.id}>
        <td>{stamp(row.createdAt)}</td><td className="outbox-text">{row.text}</td>
        <td>{row.sentAt ? <span className="ok">已发送 {stamp(row.sentAt)}</span> : <span className="err">待发送{row.attempts ? `（已失败 ${row.attempts} 次：${row.lastError ?? ''}）` : ''}</span>}</td>
      </tr>)}</tbody>
    </table></div> : <TableEmpty>保留期内没有消息</TableEmpty>}
  </>;
}

const ROBOT = { scheduled: '定时机器人', event: '告警机器人' } as const;

function Summary({ summary }: { summary: NonNullable<ServiceStatus['summary']> }) {
  const where = summary.robot === 'scheduled' ? '定时机器人' : '告警机器人（密钥文件没有 feishuScheduled）';
  const source = summary.fromPage ? '页面设置' : 'config.json';
  return <div className="panel-body"><dl className="facts">
    <dt>状态</dt><dd>{summary.enabled ? `每 ${summary.intervalMinutes} 分钟一张（${source}），发往${where}` : summary.robot === null ? <span className="muted">未配置飞书机器人，不发送</span> : <span className="muted">已关闭（{source}；在「设置」页修改）</span>}</dd>
    {summary.enabled ? <><dt>下次</dt><dd>{stamp(summary.nextDueAt)}</dd></> : null}
    <dt>最近成功</dt><dd>{stamp(summary.lastSentAt)}{summary.lastSentAt !== null && summary.lastSentRobot ? `，${ROBOT[summary.lastSentRobot]}` : ''}</dd>
    <dt>最近错误</dt><dd className={summary.lastError ? 'err' : undefined}>{summary.lastError ? `${summary.lastError}（${stamp(summary.lastErrorAt)}）` : '无'}</dd>
  </dl></div>;
}

function Watch({ watch, now }: { watch: NonNullable<ServiceStatus['watch']>; now: number }) {
  return <div className="panel-body"><dl className="facts">
    <dt>推送到</dt><dd className="mono">{watch.url}</dd>
    <dt>最近送达</dt><dd className={watch.failures ? 'err' : undefined}>{watch.lastOkAt ? `${stamp(watch.lastOkAt)}（${ago(watch.lastOkAt, now)}），上报${watch.lastReady ? '就绪' : '未就绪'}` : <span className="muted">尚未送达</span>}{watch.failures ? `，${watch.lastOkAt ? '之后' : ''}连续失败 ${watch.failures} 次` : ''}</dd>
    <dt>最近错误</dt><dd className={watch.failures ? 'err' : undefined}>{watch.lastError ? <>{watch.lastError}<span className="muted">（{stamp(watch.lastErrorAt)}）</span></> : '无'}</dd>
  </dl></div>;
}

function Resources({ host, failed, resuming }: { host: HostView | null; failed: boolean; resuming?: boolean }) {
  const { cpu, memory, disk } = hostWorst(host);
  const values = [['CPU', cpu], ['内存', memory], ['磁盘', disk]] as const;
  return <section className="panel status-host">
    <div className="section-head"><h2><Server size={16} />服务器状态</h2>
      <span className={failed ? 'amber' : 'status-line'}>{failed ? '数据未更新' : host ? resuming ? '上次 ' + stamp(host.generatedAt) : clock(host.generatedAt) : '读取中'}</span>
    </div>
    <div className="panel-body">
      {failed && host && <p className="amber">显示 {stamp(host.generatedAt)} 的结果</p>}
      {values.map(([name, value]) => <div className={'host-bar ' + hostLevel(value)} key={name}>
        <span>{name}</span>
        {value === null ? <span className="host-missing" /> : <progress max={100} value={value} aria-label={name} />}
        <strong>{pct(value)}</strong>
      </div>)}
      {host?.disks.filter(item => item.error).map(item => <p className="amber" key={item.id}>{item.label}读取失败</p>)}
      <dl className="host-facts">
        <dt>可用内存</dt><dd>{formatBytes(host?.memory.availableBytes)}</dd>
        <dt>进程常驻内存</dt><dd>{formatBytes(host?.process.rssBytes)}</dd>
        <dt>服务运行时长</dt><dd>{host ? duration(host.process.uptimeSeconds * 1000) : '—'}</dd>
        <dt>事件循环延迟 p99</dt><dd>{host?.process.loopDelayMs ? host.process.loopDelayMs.p99 + ' ms' : '—'}</dd>
      </dl>
    </div>
  </section>;
}

/** The host resource is shared with both connection badges. */
export function StatusPage({ onExpired }: { onExpired: () => void }) {
  const [refreshSeq, setRefreshSeq] = useState(0);
  const { data, status, error, refresh } = useLiveResource<ServiceStatus>('/api/status', { intervalMs: REFRESH_MS, onExpired });
  const host = useLiveResource<HostView>(HOST_PATH, { intervalMs: HOST_REFRESH_MS, timeoutMs: HOST_TIMEOUT_MS, read: readHost, onExpired });
  const refreshAll = () => {
    setRefreshSeq(seq => seq + 1);
    void refresh();
    void host.refresh();
  };
  const heading = <header className="wb-heading">
    <h1>运行状态</h1>
    <button type="button" className="button secondary" aria-label="刷新运行状态" onClick={refreshAll}>
      <RefreshCw size={14} />服务每 5 秒刷新
    </button>
  </header>;
  if (!data) return <>{heading}{status === 'error' || status === 'offline' ? <StatePanel kind="error" title="读取运行状态失败" detail={error?.message ?? '网络离线'} /> : <StatePanel kind="loading" title="读取运行状态…" />}</>;
  const now = data.health.now;
  // A retry can be loading with a retained snapshot. Only a ready read describes current links.
  const hostFailed = host.status === 'error' || host.status === 'offline' || (host.data !== null && host.status !== 'ready');
  const connections = host.data?.connections ?? [];
  const impaired = connections.filter(link => link.state === 'warn' || link.state === 'down');
  const current = status === 'ready';
  const failedLoops = data.health.loops.filter(loop => loop.failures > 0).length;
  return <div className="status-desk">
    {heading}
    {error ? <p className="status-line err">刷新失败：{error.message}（显示的是 {stamp(now)} 的结果）</p> : null}
    {impaired.length > 0 && <div className="status-incident" role="status">
      <TriangleAlert size={18} /><strong>{hostFailed ? '上次读取有 ' : ''}{impaired.length} 项连线异常</strong>
      <span>{impaired.map(link => link.label + ' ' + link.detail).join(' / ')}</span><a href="#/logs">查看日志<ChevronRight size={14} /></a>
    </div>}
    <div className="status-grid">
      <div className="status-main">
        <DependencyHistory onExpired={onExpired} connections={connections} hostFailed={hostFailed} refreshSeq={refreshSeq} />
        <MetricsTrendPanel onExpired={onExpired} refreshSeq={refreshSeq} />
        <section className="panel status-loops" data-status-health>
          <div className="section-head">
            <h2><Activity size={17} />后台循环</h2>
            <span className={failedLoops ? 'err' : 'status-line'}>{current ? <>{failedLoops ? failedLoops + ' 项连续失败' : '服务健康检查'}　{clock(now)}</> : <>上次检查　{stamp(now)}</>}</span>
          </div>
          <Health health={data.health} inFlightJobs={data.inFlightJobs} current={current} />
        </section>
      </div>
      <div className="status-feed">
        <Resources host={host.data} failed={hostFailed && !host.resuming} resuming={host.resuming} />
        {data.feishu && <section className="panel">
          <div className="section-head"><h2><BellRing size={16} />飞书告警发件箱</h2><a href="#/feishu-alerts">告警设置<ChevronRight size={14} /></a></div>
          <Feishu feishu={data.feishu} />
        </section>}
        {data.summary && <section className="panel">
          <div className="section-head"><h2><CalendarClock size={16} />飞书定时运行摘要</h2></div>
          <Summary summary={data.summary} />
          <p className="panel-note">仅汇报已配置的原油或期权模块运行状态、读取时间及待处理任务数，不含金额。没有模块时不发送。</p>
        </section>}
        {data.watch && <section className="panel">
          <div className="section-head"><h2><Activity size={16} />副服务器巡检心跳</h2></div>
          <Watch watch={data.watch} now={now} />
          <p className="panel-note">每 30 秒上报就绪状态。副服务器 90 秒未收到心跳或收到未就绪状态时按阈值告警。推送失败不影响交易。</p>
        </section>}
        {data.budget && <section className="panel">
          <div className="section-head"><h2>ASTER 请求权重</h2></div>
          <Budget budget={data.budget} now={now} />
          <p className="panel-note">主进程共享客户端用量。原生跨所使用独立额度，不计在这里。</p>
        </section>}
      </div>
    </div>
  </div>;
}
