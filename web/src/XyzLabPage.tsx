import { useState } from 'react';
import { Activity, ChevronDown, ClipboardCheck, FlaskConical, RefreshCw, Server } from 'lucide-react';
import type { LabResearch, LabRound, LabSnapshot, LabStage, LabStream, LabStudy, PairResult, XyzLabView } from '../../src/service/xyz-lab.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const STAGES: Record<LabStage, string> = { sync: '同步中', replay: '回放中', review: '复核中', done: '已完成', blocked: '受阻' };
const PHASES = { idle: '空闲', running: '研究中', handover: '交接中' };
const TRIALS = {
  preparing: '准备中', released: '工具已发布，待服务器回执', blocked: '预检受阻', unfilled: '未成交',
  flat: '双腿成交，持仓已归零', partial: '部分成交，持仓已归零', review: '需要人工核账',
};
const HOUR = 3_600_000;
const REFRESH_SECONDS = 2;
const CHECK_MINUTES = 15;
const LATE_MINUTES = 2 * CHECK_MINUTES;
const stamp = (at: number) => new Date(at + 8 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
const count = (n: number) => n.toLocaleString('zh-CN');
const amount = (n: number) => n !== 0 && Math.abs(n) < 0.0001 ? n.toPrecision(3)
  : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const memory = (n: number) => count(n / 1024 ** 2) + ' MiB';
function period({ from, to }: { from: number; to: number }) {
  const edge = (at: number) => stamp(at) + (at % 1000 ? '.' + String(at % 1000).padStart(3, '0') : '');
  const start = edge(from), end = edge(to);
  return start + ' – ' + (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end);
}

const ISSUES = { offline: '采集离线', error: '摘要异常', stale: '采集已过期', waiting: null, quiet: null, unpaired: null, ok: null };
// 断开时平台仍返回 200。若平台也没有快照，交给共享读取层保留上一份，401 等失效时同步清空。
class SummaryUnavailable extends Error {}
function parseView(raw: unknown): XyzLabView {
  const view = raw as XyzLabView;
  if (!view.snapshot && view.state !== 'waiting') {
    throw new SummaryUnavailable(ISSUES[view.state] ?? '摘要异常');
  }
  return view;
}

function unavailable(pair: PairResult) {
  if (!pair.samples) return '无样本';
  if (pair.gaps) return pair.signals ? '有缺口' : '有缺口，未配对';
  if (!pair.signals) return '无配对信号';
  if (!pair.entries) return '无入场';
  return pair.netUsd === null || pair.drawdownUsd === null ? '证据不全' : null;
}

function outcome(round: LabRound) {
  if (round.kind === 'performance') {
    const { beforeMs, afterMs } = round;
    return {
      title: beforeMs && afterMs ? '回放速度 ' + count(beforeMs / afterMs) + '×' : '回放耗时对比',
      detail: count(beforeMs) + ' ms → ' + count(afterMs) + ' ms · ' + count(round.samples) + ' 个样本',
    };
  }
  const reasons = new Map<string, number>();
  let valid = 0, wins = 0, losses = 0;
  for (const pair of round.pairs) {
    const reason = unavailable(pair);
    if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    else {
      valid++;
      if (pair.netUsd! > 0) wins++;
      if (pair.netUsd! < 0) losses++;
    }
  }
  return {
    title: valid ? valid + ' / ' + round.pairs.length + ' 个标的可评估' : '暂无法评估收益',
    detail: valid
      ? '模拟盈利 ' + wins + ' 个 · 亏损 ' + losses + ' 个 · 持平 ' + (valid - wins - losses) + ' 个'
      : reasons.get('有缺口，未配对') === round.pairs.length ? '所有标的均有数据缺口，未匹配到双腿成交'
        : reasons.get('无配对信号') === round.pairs.length ? '本轮未匹配到参考地址的双腿成交'
        : Array.from(reasons, ([reason, n]) => reason + ' ' + n + ' 个').join(' · '),
  };
}

function Study({ row, rounds, latest }: { row: LabStudy; rounds: LabRound[]; latest: boolean }) {
  // 研究账本与验证窗口独立滚动，不能按数组下标或单独按版本联读。
  const replay = rounds.find(r => r.kind === 'replay' && r.version === row.version && r.from === row.from && r.to === row.to);
  const proof = replay?.kind === 'replay' ? replay.pairs.reduce((total, p) => ({
    samples: total.samples + p.samples, signals: total.signals + p.signals,
    entries: total.entries + p.entries, gaps: total.gaps + p.gaps,
  }), { samples: 0, signals: 0, entries: 0, gaps: 0 }) : null;
  return <article className="xyz-study">
    <div className="xyz-line">
      <b>{latest && '最近完成 · '}第 {row.generation} 任 · 第 {row.round} 轮</b>
      <span>r{row.version} · 证据窗口 {period(row)}</span>
    </div>
    <h3>{row.topic ?? '课题未回传'}</h3>
    <dl>
      <dt>发现</dt><dd>{row.finding ?? '未回传'}</dd>
      <dt>下一步</dt><dd>{row.next ?? '未回传'}</dd>
    </dl>
    <div className="xyz-evidence">
      <span>双腿样本 <b>{count(row.samples)}</b></span>
      {proof?.samples === row.samples ? <>
        <span>配对信号 <b>{count(proof.signals)}</b></span>
        <span>模拟入场 <b>{count(proof.entries)}</b></span>
        <span>缺口行 <b className={proof.gaps ? 'xyz-warn' : undefined}>{count(proof.gaps)}</b></span>
      </> : <span>暂无与本轮对应的模拟回放</span>}
    </div>
  </article>;
}

function Research({ research, snapshot, old, now }: {
  research: LabResearch; snapshot: LabSnapshot; old: boolean; now: number;
}) {
  const { generation, completed, limit, phase, at, trial, rows, focus } = research;
  const { iteration, stream } = snapshot;
  const late = now - at > LATE_MINUTES * 60_000;
  const task = phase === 'running' ? focus ?? '本轮课题未回传' : phase === 'handover' ? '等待下一任指挥接手' : '等待下一轮研究';
  return <>
    {late && <Callout tone="warning">研究进度超过 {LATE_MINUTES} 分钟未更新，当前阶段尚未确认。</Callout>}
    <section className="panel xyz-research" aria-label="研究进度">
      <header className="xyz-lead">
        <div>
          <h2><FlaskConical size={16} aria-hidden />第 {generation} 任指挥
            <span className={old || late ? 'xyz-warn' : undefined}>{(old || late) && '上次阶段 · '}{PHASES[phase]}</span>
          </h2>
          <p>{task}</p>
          <div className="xyz-line"><span>进度回传 {stamp(at)}</span><span>本机约每 {CHECK_MINUTES} 分钟检查一次</span></div>
        </div>
        <div className="xyz-term">
          <div className="xyz-line"><span>本任有效轮次</span><strong>{count(completed)} / {count(limit)}</strong></div>
          <progress aria-label="本任有效轮次" value={completed} max={limit} />
          <small>每满 {count(limit)} 轮交接</small>
        </div>
      </header>
      {rows.length ? <Study latest row={rows[0]} rounds={iteration?.rounds ?? []} /> : <TableEmpty>尚无已核实的研究轮次</TableEmpty>}
      <div className="cs-meta xyz-trial">
        <span>NVDA 单次测时 · <b className={trial?.state === 'review' || trial?.state === 'blocked' ? 'xyz-warn' : undefined}>
          {trial ? TRIALS[trial.state] : '未回传'}</b></span>
        {trial && <span>测时记录 {stamp(trial.at)}</span>}
      </div>
      <div className="cs-meta">
        <span>{old ? '上次运行版' : '采集运行版'} r{snapshot.version} · 最近核实发布版 {iteration ? 'r' + iteration.published : '未知'}</span>
        <span>{stream ? '采集截止 ' + stamp(stream.to) : '尚无完整采集窗口'}</span>
      </div>
      {rows.length > 1 && <details className="cs-event xyz-past">
        <summary>回看此前 {rows.length - 1} 轮研究<ChevronDown size={16} aria-hidden /></summary>
        {rows.slice(1).map(row => <Study key={row.generation + '-' + row.round} row={row} rounds={iteration?.rounds ?? []} latest={false} />)}
      </details>}
    </section>
  </>;
}

function Overview({ snapshot, now, old }: { snapshot: LabSnapshot; now: number; old: boolean }) {
  const { version, iteration } = snapshot;
  const late = iteration && now - iteration.at > LATE_MINUTES * 60_000;
  const latest = iteration?.rounds[0];
  const result = latest && outcome(latest);
  return <>
    <Callout>{snapshot.research === undefined ? '当前原型仅提供采集和验证摘要，尚无指挥轮次与课题。'
      : '研究进度尚未回传或未通过校验，暂时只显示采集和验证摘要。'}</Callout>
    <div className="cs-summary xyz-summary">
      <div><span><Server size={16} aria-hidden />{old ? '上次运行版' : '采集运行版'}</span>
        <strong>r{version}</strong>
        <small>最近核实发布版 {iteration ? 'r' + iteration.published : '未知'}</small>
        <small>采集约每 15 秒更新</small>
      </div>
      <div><span><FlaskConical size={16} aria-hidden />{old || late ? '上次验证阶段' : '本机验证阶段'}</span>
        <strong className={iteration?.stage === 'blocked' || late ? 'xyz-warn' : undefined}>
          {iteration ? STAGES[iteration.stage] : '等待进度'}
        </strong>
        {iteration && <small>收到进度 {stamp(iteration.at)}</small>}
        <small>本机约每 {CHECK_MINUTES} 分钟检查一次</small>
      </div>
      <div><span><ClipboardCheck size={16} aria-hidden />最新验证{latest && ' · ' + (latest.kind === 'performance' ? '本机性能' : '模拟回放') + ' r' + latest.version}</span>
        <strong>{result?.title ?? '暂无验证结果'}</strong>
        <small>{result?.detail ?? '等待本机回传首个验证窗口'}</small>
        {latest && <small>数据截至 {stamp(latest.to)}</small>}
      </div>
    </div>
    {late && <Callout tone="warning">进度超过 {LATE_MINUTES} 分钟未更新，当前阶段尚未确认。</Callout>}
  </>;
}

function Capture({ stream, snapshot }: { stream: LabStream; snapshot: LabSnapshot }) {
  const active = stream.pairs.filter(pair => pair.samples > 0).length;
  return <section className="panel">
    <div className="panel-heading"><h2><Activity size={16} aria-hidden />采集窗口</h2>
      <span className="status-line">{period(stream)}</span></div>
    <div className="cs-meta xyz-metrics">
      <b className={active < stream.pairs.length ? 'xyz-warn' : undefined}>{active} / {stream.pairs.length} 个标的有合格双腿样本</b>
      <span>CPU（单核）{count(stream.cpuPercent)}%</span><span>RSS {memory(stream.rssBytes)}</span>
      <span>已封口 {count(snapshot.segments)} 片 · {memory(snapshot.bytes)}</span>
      <span>上次封口 {snapshot.lastSealMs === null ? '—' : count(snapshot.lastSealMs) + ' ms'}</span>
    </div>
    <div className="table-wrap" tabIndex={0} role="region" aria-label="盘口采集详情">
      <table className="data" aria-label="按标的统计盘口采集">
        <thead><tr><th>标的</th><th>双腿样本</th><th>XYZ 帧</th><th>IO 帧</th><th>源时间推进（次）</th><th>过期提示（次）</th></tr></thead>
        <tbody>{stream.pairs.map(p => <tr key={p.symbol}>
          <td><b>{p.symbol}</b></td><td className="num"><span className={p.samples ? undefined : 'xyz-warn'}>{count(p.samples)}</span></td>
          <td className="num">{count(p.xyz)}</td><td className="num">{count(p.io)}</td>
          <td className="num">{count(p.advances)}</td><td className="num">{count(p.stale)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="cs-meta"><span>推进次数为两腿合计。过期提示包含重复提醒，不能据此推算丢包数。</span>
      <span>采集启动 {stamp(snapshot.startedAt)}</span></div>
  </section>;
}

function Replay({ pairs }: { pairs: PairResult[] }) {
  return <>
    <div className="cs-meta"><span>guarded 模拟 · 每笔 300 USD · 每腿滑点 3 bp，费率 0.864 bp</span>
      <span>缺口按记录行数统计</span></div>
    <div className="table-wrap" tabIndex={0} role="region" aria-label="模拟回放详情">
      <table className="data" aria-label="按标的统计模拟回放">
        <thead><tr><th>标的</th><th>评估</th><th>净收益（USD）</th><th>最大回撤（USD）</th>
          <th>双腿样本</th><th>缺口行</th><th>配对信号</th><th>开仓次数</th></tr></thead>
        <tbody>{pairs.map(p => {
          const reason = unavailable(p);
          return <tr key={p.symbol}><td><b>{p.symbol}</b></td>
            <td><span className={reason ? 'xyz-warn' : undefined}>{reason ?? '可评估'}</span></td>
            <td className="num">{reason ? '—' : amount(p.netUsd!)}</td>
            <td className="num">{reason ? '—' : amount(p.drawdownUsd!)}</td>
            <td className="num">{count(p.samples)}</td><td className="num">{count(p.gaps)}</td>
            <td className="num">{count(p.signals)}</td><td className="num">{count(p.entries)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </>;
}

function RoundDetail({ round, first, showReason }: { round: LabRound; first: boolean; showReason: boolean }) {
  const [opened, setOpened] = useState(first);
  const result = outcome(round);
  return <details className="cs-event xyz-round" open={opened} onToggle={e => setOpened(e.currentTarget.open)}>
    <summary><b>{round.kind === 'performance' ? '本机性能' : '模拟回放'} · r{round.version}</b>
      <span>{period(round)}</span><b>{result.title}</b><ChevronDown size={16} aria-hidden /></summary>
    {round.kind === 'replay' ? <>
      {showReason && <div className="cs-meta"><span>{result.detail}</span></div>}
      <Replay pairs={round.pairs} />
    </> :
      <div className="cs-meta"><span>真实窗口 · 本机回放耗时</span><b>{result.detail}</b></div>}
  </details>;
}

function History({ snapshot, old, now }: { snapshot: LabSnapshot; old: boolean; now: number }) {
  const { iteration, research } = snapshot;
  const rounds = iteration?.rounds ?? [];
  const late = iteration && now - iteration.at > LATE_MINUTES * 60_000;
  return <section className="panel">
    <div className="panel-heading"><h2><ClipboardCheck size={16} aria-hidden />验证记录</h2>
      <span className="status-line">按回传顺序 · 时间为回放窗口</span></div>
    {research && iteration && <div className="cs-meta xyz-metrics">
      <span className={late || iteration.stage === 'blocked' ? 'xyz-warn' : undefined}>
        {old || late ? '上次验证阶段' : '本机验证阶段'} · {STAGES[iteration.stage]}{late && '（超过 ' + LATE_MINUTES + ' 分钟未更新）'}
      </span>
      <span>验证回传 {stamp(iteration.at)}</span>
    </div>}
    {!rounds.length && <TableEmpty>等待首份验证记录</TableEmpty>}
    {rounds.map((round, index) => <RoundDetail key={[round.kind, round.version, round.from, round.to].join('-')}
      round={round} first={index === 0} showReason={!!research || index > 0} />)}
  </section>;
}

export function XyzLabPage({ onExpired }: { onExpired: () => void }) {
  const { data, status, receivedAt, error, refresh } = useLiveResource<XyzLabView>('/api/xyz-lab', { intervalMs: REFRESH_SECONDS * 1000, parse: parseView, onExpired });
  const localNow = useCoarseNow(5_000, receivedAt);
  const now = (data?.now ?? 0) + (receivedAt === null ? 0 : Math.max(0, localNow - receivedAt));
  const snapshot = data?.snapshot;
  const stream = snapshot?.stream;
  const stale = data?.state === 'stale' || !!snapshot && now - (stream?.to ?? snapshot.startedAt) > 45_000;
  const problem = status === 'offline' ? '网络离线' : error instanceof SummaryUnavailable ? error.message
    : error ? '刷新失败' : data && data.state !== 'stale' && ISSUES[data.state];
  return <div className="feature-stack cs-page xyz-page" data-xyz-lab>
    <header className="wb-heading">
      <div><h1>XYZ–IO 迭代</h1><p>只读研究 · 每 {REFRESH_SECONDS} 秒刷新 · 北京时间</p></div>
      <div className="cs-controls">
        {data && <span className="status-line">平台查询 {stamp(data.now)}</span>}
        <button type="button" className="button secondary" disabled={status === 'loading'} onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden />刷新</button>
      </div>
    </header>
    {problem && (snapshot
      ? <Callout tone="warning">{problem}，保留上次快照。{stream ? '采集窗口截止 ' + stamp(stream.to) + '。' : '自 ' + stamp(snapshot.startedAt) + ' 启动后尚无完整采集窗口。'}</Callout>
      : <StatePanel kind="error" title={problem} detail="暂时没有可用快照，恢复连接后自动重试。" />)}
    {!data && !problem && <StatePanel kind="loading" title="正在读取迭代进度" />}
    {!problem && stale && <Callout tone="warning">采集已过期，超过 45 秒未收到完整窗口。{stream && '采集截止 ' + stamp(stream.to) + '。'}</Callout>}
    {!problem && !stale && data?.state === 'quiet' && <Callout tone="warning">采集进程有响应，最近窗口未收到盘口帧。下方验证记录来自历史窗口。</Callout>}
    {!problem && !stale && data?.state === 'unpaired' && <Callout tone="warning">最近窗口收到盘口帧，但没有合格的双腿样本。下方验证记录来自历史窗口。</Callout>}
    {snapshot && (snapshot.research ? <Research research={snapshot.research} snapshot={snapshot} now={now} old={!!problem} />
      : <Overview snapshot={snapshot} now={now} old={!!problem} />)}
    {data?.state === 'waiting' && !problem && !stale && <Callout>等待首个 15 秒窗口，采集统计尚未形成。</Callout>}
    {snapshot && <History snapshot={snapshot} now={now} old={!!problem} />}
    {snapshot && stream && <Capture stream={stream} snapshot={snapshot} />}
  </div>;
}
