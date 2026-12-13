import { useState } from 'react';
import { Activity, ChevronDown, ClipboardCheck, FlaskConical, RefreshCw, Server, Zap } from 'lucide-react';
import type {
  LabLadderReason, LabLadderSnapshot, LabLadderState, LabLadderView, LabResearch, LabRound, LabSnapshot, LabStage,
  LabStream, LabStudy, PairResult, XyzLabView,
} from '../../src/service/xyz-lab.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const STAGES: Record<LabStage, string> = { sync: '同步中', replay: '回放中', review: '复核中', done: '已完成', blocked: '受阻' };
const PHASES = { idle: '空闲', running: '研究中', handover: '交接中' };
const TRIALS = {
  preparing: '准备中', released: '工具已发布，待服务器回执', blocked: '预检受阻', unfilled: '未成交',
  flat: '双腿成交，持仓已归零', partial: '部分成交，持仓已归零', review: '需要人工核账',
};
const LADDER_STATES: Record<LabLadderState, string> = {
  waiting: '等待', watching: '等待开仓', holding: '持仓中', checking: '核账中', halted: '已停新', attention: '需核查',
};
const LADDER_REASONS: Record<LabLadderReason, string> = {
  checking: '核账中', authorization: '等待钱包授权', warming: '积累样本', stale: '等待新报价', ready: '就绪',
  settlement: '损益待核', limit: '额度或金额受限', unknown: '成交待核', quota: '请求额度不足', paused: '手动停新',
  blocked: '账户或服务检查未通过', loss: '达到现金停开线', partial: '部分成交或持仓异常', uncertain: '回报曾中断',
  external: '其他仓单占用，停止加仓', network: '交易所连接中断', cost: '已触档，预计不足以覆盖手续费',
  noband: '正价差不足以定档', circuit: '单腿/预言机异常熔断冷却', liqguard: '逐仓强平距离保护',
  holding_for_funding: '临近正资费整点暂留收息',
};
const LADDER_ACTIONS = { open: '开仓', close: '平仓', reduce: '异常减仓' } as const;
const LADDER_UNCERTAIN_REASONS = new Set<LabLadderReason>([
  'checking', 'authorization', 'network', 'external', 'settlement', 'unknown', 'blocked', 'partial', 'uncertain',
]);
const LADDER_DIAGNOSTIC_GUIDES: Partial<Record<LabLadderReason, { tone: 'warning' | 'error'; text: string }>> = {
  blocked: {
    tone: 'error',
    text: '排查指引（blocked）：检查独立原型机 xyz-io-ladder.service 账户预检、可用保证金与启动参数（journalctl -u xyz-io-ladder）。',
  },
  uncertain: {
    tone: 'error',
    text: '排查指引（uncertain）：上次下单回报曾中断，请先在 XYZ / IO 账户核对真实持仓与未结订单再决定是否恢复。',
  },
  partial: {
    tone: 'error',
    text: '排查指引（partial）：检测到单腿或部分成交，请立即核实 XYZ / IO 净头寸偏差与残留委托，切勿推定为空仓。',
  },
  authorization: {
    tone: 'warning',
    text: '排查指引（authorization）：钱包或代理授权尚未就绪，请核实 Hyperliquid Agent / API 授权是否已签名或过期。',
  },
  network: {
    tone: 'warning',
    text: '排查指引（network）：交易所 WS/REST 连接或代理链路中断，请排查本机出口网络与上游节点连通性。',
  },
};
const HOUR = 3_600_000;
const REFRESH_SECONDS = 2;
const CHECK_MINUTES = 15;
const LATE_MINUTES = 2 * CHECK_MINUTES;
const LADDER_STALE_MS = 5_000;
const LADDER_QUOTE_FRESH_MS = 2_000;
const stamp = (at: number) => new Date(at + 8 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
const count = (n: number) => n.toLocaleString('zh-CN');
const fixed = (n: number, digits: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: digits });
const amount = (n: number) => n !== 0 && Math.abs(n) < 0.0001 ? n.toPrecision(3)
  : n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const memory = (n: number) => count(n / 1024 ** 2) + ' MiB';
function spreadText(v: number | null) {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  if (Math.abs(v) < 0.0001) return v > 0 ? '微正' : '微负';
  return fixed(v, Math.abs(v) < 0.01 ? 4 : 2);
}
const bandsText = (v?: number[]) => v?.length ? v.map(x => x.toFixed(2)).join(' / ') : '未定档';
const signedClass = (v: number | null) => v === null ? undefined : v > 0 ? 'xyz-pos' : v < 0 ? 'xyz-neg' : undefined;
function period({ from, to }: { from: number; to: number }) {
  const edge = (at: number) => stamp(at) + (at % 1000 ? '.' + String(at % 1000).padStart(3, '0') : '');
  const start = edge(from), end = edge(to);
  return start + ' – ' + (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end);
}

const ISSUES = { offline: '采集离线', error: '摘要异常', stale: '采集已过期', waiting: null, quiet: null, unpaired: null, ok: null };
const LADDER_ISSUES = { offline: '执行器未连接', error: '执行器回报异常', stale: '执行器回报已过期', ok: null };
// 双路各自保留上次快照，避免采集离线时阻断实盘执行器刷新；401 等失效由共享读取层同步清空 data。
function parseView(raw: unknown): XyzLabView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('摘要格式无效');
  const view = raw as XyzLabView;
  if (typeof view.now !== 'number' || !Number.isFinite(view.now) || typeof view.state !== 'string') {
    throw new Error('摘要格式无效');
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
    {late && <Callout tone="warning">研究进度超过 {LATE_MINUTES} 分钟未更新，当前研究阶段尚未确认（不影响上方实盘执行器与实时行情采集）。</Callout>}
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
    {late && <Callout tone="warning">研究验证进度超过 {LATE_MINUTES} 分钟未更新，当前研究阶段尚未确认（不影响上方实盘执行器与实时行情采集）。</Callout>}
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

function LadderPanel({ ladder, snapshot, now, globalProblem }: {
  ladder: LabLadderView; snapshot: LabLadderSnapshot | null; now: number; globalProblem: string | null;
}) {
  const stale = ladder.state === 'stale' || (!!snapshot && now - snapshot.at > LADDER_STALE_MS);
  const ownIssue = ladder.state === 'offline' || ladder.state === 'error' ? LADDER_ISSUES[ladder.state]
    : stale ? LADDER_ISSUES.stale : null;
  const degraded = !!globalProblem || !!ownIssue;

  if (!snapshot) {
    const title = globalProblem ?? ownIssue ?? '等待执行器';
    const detail = globalProblem
      ? '与平台连接异常，当前仓位和盈亏未知。恢复连接后自动重试。'
      : ladder.state === 'error'
      ? '本机 127.0.0.1:18745/v1/ladder 回报未通过校验，当前仓位和盈亏未知。'
      : '本机 127.0.0.1:18745/v1/ladder 无响应，当前仓位和盈亏未知。未部署实盘执行器时不影响下方采集与研究进度。';
    return <section className="panel xyz-ladder" aria-label="实盘执行器">
      <div className="panel-heading">
        <h2><Zap size={16} aria-hidden />实盘执行器</h2>
        <span className="xyz-badge xyz-badge-warn" role="status">{title}</span>
      </div>
      <div className="cs-meta"><span>{detail}</span></div>
    </section>;
  }

  const w = snapshot.rolling;
  const isV2 = w?.policy === 'carry-v2';
  const mode = !w ? '旧版固定加点' : isV2 ? 'carry-v2 自适应' : '动态分位';
  const sourceAge = w?.sourceAt != null ? now - w.sourceAt : null;
  const quoteFresh = !degraded && sourceAge !== null && sourceAge >= 0 && sourceAge < LADDER_QUOTE_FRESH_MS
    && w?.sellXyz !== null && w?.buyXyz !== null;
  const waitingReady = snapshot.state === 'waiting' && snapshot.reason === 'ready';
  const watchingStaleQuote = !degraded && !!w && !quoteFresh && snapshot.state === 'watching' && snapshot.reason === 'ready';
  const reasonText = LADDER_REASONS[snapshot.reason];
  const baseStatus = watchingStaleQuote ? '等待执行器有效报价'
    : waitingReady ? (snapshot.bands ? '等待执行器有效报价' : '等待执行器定档')
    : LADDER_STATES[snapshot.state] + (reasonText && reasonText !== LADDER_STATES[snapshot.state] && snapshot.reason !== 'ready'
      ? ' · ' + reasonText : '');
  const statusLabel = degraded ? '上次状态 · ' + baseStatus : baseStatus;
  const diagnosticGuide = !degraded ? LADDER_DIAGNOSTIC_GUIDES[snapshot.reason] : undefined;
  const badgeClass = degraded ? 'xyz-badge xyz-badge-warn'
    : snapshot.state === 'attention' ? 'xyz-badge xyz-badge-danger'
    : snapshot.state === 'halted' ? 'xyz-badge xyz-badge-warn'
    : diagnosticGuide ? (diagnosticGuide.tone === 'error' ? 'xyz-badge xyz-badge-danger' : 'xyz-badge xyz-badge-warn')
    : !watchingStaleQuote && (snapshot.state === 'holding' || (snapshot.state === 'watching' && snapshot.reason === 'ready'))
      ? 'xyz-badge xyz-badge-ok' : 'xyz-badge';

  const maxLayers = snapshot.bands?.open.length ?? (isV2 ? 5 : 3);
  const uncertainReason = LADDER_UNCERTAIN_REASONS.has(snapshot.reason);
  const posKnown = snapshot.layers !== null && snapshot.xyzQty !== null && snapshot.ioQty !== null
    && snapshot.state !== 'checking' && snapshot.state !== 'attention' && !uncertainReason;
  const flatVerified = !degraded && posKnown
    && snapshot.side === null && snapshot.layers === 0 && snapshot.xyzQty === 0 && snapshot.ioQty === 0;
  const sideLabel = snapshot.side === 'sellXyz' ? '空 XYZ / 多 IO' : snapshot.side === 'buyXyz' ? '多 XYZ / 空 IO' : null;
  const positionHeadline = !posKnown
    ? (snapshot.layers !== null && snapshot.layers > 0
      ? '待核实（回传 ' + (sideLabel ? sideLabel + ' · ' : '') + snapshot.layers + ' / ' + maxLayers + ' 档）'
      : '待核实')
    : degraded ? '上次 ' + (sideLabel ? sideLabel + ' · ' : '') + snapshot.layers + ' / ' + maxLayers + ' 档'
    : flatVerified ? '空仓 · 0 / ' + maxLayers + ' 档'
    : (sideLabel ? sideLabel + ' · ' : '') + snapshot.layers + ' / ' + maxLayers + ' 档';

  const subscriptionBlocked = snapshot.state === 'attention' || snapshot.reason === 'blocked'
    || snapshot.reason === 'authorization' || snapshot.reason === 'network';
  const subscriptionPaused = snapshot.state === 'halted' || snapshot.reason === 'paused';
  const bookSource = w?.book === 'l2' ? '增量' : w?.book === 'l2Book' ? '快照' : (subscriptionBlocked || subscriptionPaused) ? '未启用' : '待接入';
  const quoteSummary = !w ? '旧版执行器不含滚动盘口统计'
    : degraded ? '连接或回报异常，已隐藏实时价差'
    : quoteFresh ? '卖 XYZ ' + spreadText(w.sellXyz) + ' / 买 XYZ ' + spreadText(w.buyXyz) + ' bp · ' + bookSource + ' · ' + count(w.samples) + ' 组'
    : w.sourceAt === null
      ? (subscriptionBlocked ? '受异常状态阻塞，未启用盘口订阅'
        : subscriptionPaused ? '因停新暂未订阅双腿报价'
        : '等待双腿报价 · ' + bookSource) + ' · ' + count(w.samples) + ' 组'
    : '报价过期 · ' + bookSource + ' · ' + count(w.samples) + ' 组';

  const v2Items: { key: string; text: string }[] = [];
  if (isV2 && w) {
    if (w.fairBasisBp !== undefined) v2Items.push({ key: 'fairBasisBp', text: '公允基差 ' + (w.fairBasisBp === null ? '—' : fixed(w.fairBasisBp, 2) + ' bp') });
    if (w.sigmaBp !== undefined) v2Items.push({ key: 'sigmaBp', text: '波动 σ ' + (w.sigmaBp === null ? '—' : fixed(w.sigmaBp, 2) + ' bp') });
    if (w.carryBph !== undefined) v2Items.push({ key: 'carryBph', text: '套息 ' + (w.carryBph === null ? '—' : fixed(w.carryBph, 2) + ' bp/h') });
    if (w.settleCushionBp !== undefined) v2Items.push({ key: 'settleCushionBp', text: '资费垫 ' + (w.settleCushionBp === null ? '—' : fixed(w.settleCushionBp, 2) + ' bp') });
    if (w.minsToSettle !== undefined) v2Items.push({ key: 'minsToSettle', text: '距整点 ' + (w.minsToSettle === null ? '—' : fixed(w.minsToSettle, 1) + ' 分钟') });
    if (w.holdingForFunding !== undefined) v2Items.push({ key: 'holdingForFunding', text: '收息暂留 ' + (w.holdingForFunding ? '是' : '否') });
    if (w.confirmCount !== undefined) v2Items.push({ key: 'confirmCount', text: '连续确认 ' + count(w.confirmCount) });
    if (w.liqDistPct !== undefined) v2Items.push({ key: 'liqDistPct', text: '逐仓强平距离 ' + (w.liqDistPct === null ? '—' : fixed(w.liqDistPct, 2) + '%') });
    if (w.cbUntil !== undefined && w.cbUntil !== null) v2Items.push({ key: 'cbUntil', text: '熔断冷却至 ' + stamp(w.cbUntil) });
    if (w.prepMs !== undefined) {
      v2Items.push({
        key: 'prepMs',
        text: '准备耗时 ' + (w.prepMs === null ? '—'
          : (w.prepMs.last === null ? '—' : fixed(w.prepMs.last, 1)) + ' / P50 ' + (w.prepMs.p50 === null ? '—' : fixed(w.prepMs.p50, 1)) + ' ms'),
      });
    }
  }

  return <section className="panel xyz-ladder" aria-label="实盘执行器">
    <div className="panel-heading">
      <h2><Zap size={16} aria-hidden />{snapshot.symbol} 实盘执行器
        <span className="xyz-mode">{mode}</span>
      </h2>
      <div className="xyz-ladder-head-meta">
        <span className={badgeClass} role="status">{statusLabel}</span>
        <span className="status-line">回报 {stamp(snapshot.at)}</span>
      </div>
    </div>
    {!globalProblem && ownIssue && <Callout tone="warning">{ownIssue}，保留上次快照（截止 {stamp(snapshot.at)}），当前仓位和盈亏未知。</Callout>}
    {!degraded && snapshot.state === 'attention' && <Callout tone="error">实盘执行器需要人工核查（{reasonText}），请勿推定为空仓。{diagnosticGuide ? ' ' + diagnosticGuide.text : ''}</Callout>}
    {!degraded && snapshot.state === 'halted' && <Callout tone={diagnosticGuide?.tone === 'error' ? 'error' : 'warning'}>实盘执行器已停新（{reasonText}），保留减仓与核账能力。{diagnosticGuide ? ' ' + diagnosticGuide.text : ''}</Callout>}
    {!degraded && snapshot.state !== 'attention' && snapshot.state !== 'halted' && diagnosticGuide && <Callout tone={diagnosticGuide.tone}>{diagnosticGuide.text}</Callout>}
    <div className="cs-summary xyz-ladder-grid">
      <div>
        <span>{degraded ? '上次持仓与档数' : '当前持仓与档数'}</span>
        <strong className={!posKnown || degraded ? 'xyz-warn' : undefined}>{positionHeadline}</strong>
        <small>XYZ / IO 净数量：{snapshot.xyzQty === null || snapshot.ioQty === null ? '未知' : fixed(snapshot.xyzQty, 8) + ' / ' + fixed(snapshot.ioQty, 8)}</small>
        <small>最近委托：{snapshot.lastAction && snapshot.lastAt ? LADDER_ACTIONS[snapshot.lastAction] + ' ' + stamp(snapshot.lastAt)
          : snapshot.lastAction ? LADDER_ACTIONS[snapshot.lastAction] : '暂无'}</small>
      </div>
      <div>
        <span>开平仓档位（bp）</span>
        <strong>开 {bandsText(snapshot.bands?.open)}</strong>
        <small>平 {bandsText(snapshot.bands?.close)} · {sideLabel ? sideLabel + ' · 本轮锁定' : '执行器估计'}</small>
        <small>{quoteSummary}</small>
        {w && w.peakSell !== null && w.peakBuy !== null && <small>此前最高：卖 {spreadText(w.peakSell)} / 买 {spreadText(w.peakBuy)} bp</small>}
      </div>
      <div>
        <span>已实现现金（USDC）</span>
        <strong className={signedClass(snapshot.cashUsdc)}>{snapshot.cashUsdc === null ? '未知' : amount(snapshot.cashUsdc)}</strong>
        <small>手续费：{snapshot.feeUsdc === null ? '未知' : amount(snapshot.feeUsdc)} · 资金费：{snapshot.fundingUsdc === null ? '未知' : amount(snapshot.fundingUsdc)}</small>
        <small>已完成往返：{count(snapshot.cycles)} 次 · 核账 {snapshot.checkedAt ? stamp(snapshot.checkedAt) : '未知'}</small>
      </div>
      <div>
        <span>预计返还（USDC）</span>
        <strong>{snapshot.expectedRebateUsdc === null ? '未知' : fixed(snapshot.expectedRebateUsdc, 6)}</strong>
        <small>自返 {snapshot.selfUsdc === null ? '未知' : fixed(snapshot.selfUsdc, 6)} · 推荐 {snapshot.referralUsdc === null ? '未知' : fixed(snapshot.referralUsdc, 6)}</small>
        <small>实收返还：暂未回传（不计入已实现现金）</small>
      </div>
    </div>
    {w && <div className="cs-meta xyz-ladder-counts">
      <span>本次启动计数{w.since ? '（自 ' + stamp(w.since) + '）' : ''}：触及开档 <b>{count(w.reached)}</b> · 费用不足 <b>{count(w.cost)}</b> · 报价复核未过 <b>{count(w.moved)}</b> · 开仓发单 <b>{count(w.submitted)}</b>（非成交）</span>
      <span>行情源时间 {w.sourceAt ? stamp(w.sourceAt) : '暂无'}</span>
    </div>}
    {v2Items.length > 0 && <div className="cs-meta xyz-ladder-telemetry">
      {v2Items.map(item => <span key={item.key}>{item.text}</span>)}
    </div>}
  </section>;
}

export function XyzLabPage({ onExpired }: { onExpired: () => void }) {
  const { data, status, receivedAt, error, refresh } = useLiveResource<XyzLabView>('/api/xyz-lab', { intervalMs: REFRESH_SECONDS * 1000, parse: parseView, onExpired });
  const localNow = useCoarseNow(2_000, receivedAt);
  const [retained, setRetained] = useState<{ snapshot: LabSnapshot | null; ladder: LabLadderSnapshot | null }>({
    snapshot: null, ladder: null,
  });
  const snapshot = data === null ? null
    : data.snapshot ?? (data.state === 'offline' || data.state === 'error' ? retained.snapshot : null);
  const ladderSnapshot = data === null || data.ladder === undefined ? null
    : data.ladder.snapshot ?? (data.ladder.state === 'offline' || data.ladder.state === 'error' || data.ladder.state === 'stale' ? retained.ladder : null);
  if (snapshot !== retained.snapshot || ladderSnapshot !== retained.ladder) {
    setRetained({ snapshot, ladder: ladderSnapshot });
  }
  const now = (data?.now ?? 0) + (receivedAt === null ? 0 : Math.max(0, localNow - receivedAt));
  const stream = snapshot?.stream;
  const stale = data?.state === 'stale' || (!!snapshot && now - (stream?.to ?? snapshot.startedAt) > 45_000);
  const globalProblem = status === 'offline' ? '网络离线' : error ? '刷新失败' : null;
  const collectorProblem = globalProblem ?? (data && data.state !== 'stale' ? ISSUES[data.state] : null);
  const hasAnySnapshot = !!snapshot || !!ladderSnapshot;
  return <div className="feature-stack cs-page xyz-page" data-xyz-lab>
    <header className="wb-heading">
      <div><h1>XYZ–IO 迭代</h1><p>只读实盘与研究 · 每 {REFRESH_SECONDS} 秒刷新 · 北京时间</p></div>
      <div className="cs-controls">
        {data && <span className="status-line">平台查询 {stamp(data.now)}</span>}
        <button type="button" className="button secondary" disabled={status === 'loading'} onClick={() => void refresh()}>
          <RefreshCw size={14} aria-hidden />刷新</button>
      </div>
    </header>
    {globalProblem && (hasAnySnapshot
      ? <Callout tone="warning">{globalProblem}，保留上次快照。{stream ? '采集窗口截止 ' + stamp(stream.to) + '。'
        : snapshot ? '自 ' + stamp(snapshot.startedAt) + ' 启动后尚无完整采集窗口。'
        : ladderSnapshot ? '执行器回报截止 ' + stamp(ladderSnapshot.at) + '。' : ''}</Callout>
      : <StatePanel kind="error" title={globalProblem} detail="暂时没有可用快照，恢复连接后自动重试。" />)}
    {!data && !globalProblem && <StatePanel kind="loading" title="正在读取迭代进度" />}
    {data?.ladder && (!globalProblem || hasAnySnapshot) && <LadderPanel ladder={data.ladder} snapshot={ladderSnapshot} now={now} globalProblem={globalProblem} />}
    {!globalProblem && collectorProblem && (snapshot
      ? <Callout tone="warning">{collectorProblem}，保留上次快照。{stream ? '采集窗口截止 ' + stamp(stream.to) + '。' : '自 ' + stamp(snapshot.startedAt) + ' 启动后尚无完整采集窗口。'}</Callout>
      : <StatePanel kind="error" title={collectorProblem} detail="暂时没有可用快照，恢复连接后自动重试。" />)}
    {!collectorProblem && stale && <Callout tone="warning">采集已过期，超过 45 秒未收到完整窗口。{stream && '采集截止 ' + stamp(stream.to) + '。'}</Callout>}
    {!collectorProblem && !stale && data?.state === 'quiet' && <Callout tone="warning">采集进程有响应，最近窗口未收到盘口帧。下方验证记录来自历史窗口。</Callout>}
    {!collectorProblem && !stale && data?.state === 'unpaired' && <Callout tone="warning">最近窗口收到盘口帧，但没有合格的双腿样本。下方验证记录来自历史窗口。</Callout>}
    {snapshot && (snapshot.research ? <Research research={snapshot.research} snapshot={snapshot} now={now} old={!!collectorProblem} />
      : <Overview snapshot={snapshot} now={now} old={!!collectorProblem} />)}
    {data?.state === 'waiting' && !collectorProblem && !stale && <Callout>等待首个 15 秒窗口，采集统计尚未形成。</Callout>}
    {snapshot && <History snapshot={snapshot} now={now} old={!!collectorProblem} />}
    {snapshot && stream && <Capture stream={stream} snapshot={snapshot} />}
  </div>;
}
