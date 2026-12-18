import '../operations/crowdsec.css';
import './xyz-lab.css';
import { useState } from 'react';
import { Activity, ChevronDown, ClipboardCheck, FlaskConical, RefreshCw, Server, Zap } from 'lucide-react';
import type {
  LabLadderMetrics, LabLadderReason, LabLadderSnapshot, LabLadderState, LabLadderView, LabResearch, LabRound,
  LabShadowLedger, LabShadowSnapshot, LabSnapshot, LabStage, LabStream, LabStudy, PairResult, XyzLabView,
} from '../../../src/service/xyz-lab.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';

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
  noband: '正价差不足以定档', circuit: '单腿/预言机/逆向滑点熔断冷却', liqguard: '逐仓强平距离保护',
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
  loss: {
    tone: 'error',
    text: '排查指引（loss）：当期净现金已触及停开线，实盘已停止开新仓；请核实账本与盈亏后再决定是否开启新止损周期。',
  },
  authorization: {
    tone: 'warning',
    text: '排查指引（authorization）：钱包或代理授权尚未就绪，请核实 Hyperliquid Agent / API 授权是否已签名或过期。',
  },
  network: {
    tone: 'warning',
    text: '排查指引（network）：交易所 WS/REST 连接或代理链路中断，请排查本机出口网络与上游节点连通性。',
  },
  circuit: {
    tone: 'warning',
    text: '排查指引（circuit）：单腿折损、预言机拒单或逆向滑点护栏触发熔断冷却，冷却到期前暂停开新仓，已有持仓仍可正常平仓。',
  },
  liqguard: {
    tone: 'warning',
    text: '排查指引（liqguard）：逐仓强平距离低于安全阈值，暂停开新仓并在触及紧急线时主动减仓。',
  },
  settlement: {
    tone: 'warning',
    text: '排查指引（settlement）：平仓后的跨整点资金费或成交损益核账尚未闭环，周期未结清前暂停开新仓且累计现金与返还暂标未知；若持续数分钟未恢复，请核查 journalctl -u xyz-io-ladder（SETTLEMENT_PENDING）与账户资金费/成交明细。',
  },
  unknown: {
    tone: 'warning',
    text: '排查指引（unknown）：最近一笔委托成交状态仍在核对中，请核查交易所成交与持仓明细，确认前切勿推定为空仓。',
  },
  external: {
    tone: 'warning',
    text: '排查指引（external）：账户检测到其他仓位或外部委托占用，执行器已停止加仓；请核实同账户其他持仓与挂单。',
  },
};
const GATE_BLOCK_LABELS: Record<string, string> = {
  invalid: '盘口无效', warming: '模型预热中', refresh_wait: '等待成交后新帧', action_interval: '动作最小间隔',
  skew_skip: '双腿异步帧跳过', cooldown: '冷却/软止损暂停', circuit: '熔断冷却中', liqguard: '强平距离保护',
  max_layers: '已达最大层数', baB_guard: 'IO 点差过宽', baRt_guard: '往返点差过宽', spread_spike: '点差瞬时突刺',
  margin_cap: '保证金达上限', stop_cooldown: '止损后同向冷却', pre_hour_no_open: '整点前静默',
  neg_carry_no_stack: '负套息禁加层', depth_below_min: '顶档深度不足', slip1k_guard: '1k 滑点超限',
  walk_guard: '吃单穿档超限', confirm_mid_move: '确认期跳价重置', below_threshold: '未达开仓线',
  confirming_open: '开仓确认中', confirming_close: '平仓确认中', confirming_stop: '止损确认中',
  confirming_time_stop: '老化强平确认中', prep_stale: '下单前盘口过期', prep_depth: '下单前深度不足',
  prep_capacity: '可用额度不足', prep_notional: '名义不足 10 USDC', prep_loss_limit: '止损预检拦截',
  prep_growth_off: 'Growth 费率未开', prep_ctx_missing: '缺少市场上下文', ensure_cache_expired: '补刷缓存超时',
  still_fresh_expired: '签名前盘口过期', flat_cooldown: '归零后防串单', budget_quota: '请求配额不足',
};
const REJECT_CODE_LABELS: Record<string, string> = {
  ioc_cancel: 'IOC 未成撤销', oracle: '预言机偏离拒单', min_ntl: '低于最小名义额', margin: '保证金不足',
  reduce_only: '仅减仓校验失败', tick: '价格步长拒单', oi_cap: '持仓上限受限', max_pos: '仓位上限受限',
  rate_limit: '交易所限频', other: '其他拒单',
};
const gateLabel = (reason: string) => Object.hasOwn(GATE_BLOCK_LABELS, reason) ? GATE_BLOCK_LABELS[reason]! : reason;
const rejectLabel = (code: string) => Object.hasOwn(REJECT_CODE_LABELS, code) ? REJECT_CODE_LABELS[code]! : code;
const msText = (v: number | null) => v === null ? '—' : fixed(v, 1);
function ageText(ms: number) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return sec + ' 秒前';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分钟前';
  return Math.floor(min / 60) + ' 小时前';
}
const SHADOW_STALE_MS = 45_000;
const HOUR = 3_600_000;
const REFRESH_SECONDS = 2;
const CHECK_MINUTES = 15;
const LATE_MINUTES = 2 * CHECK_MINUTES;
const LADDER_STALE_MS = 5_000;
const LADDER_QUOTE_FRESH_MS = 2_000;
const LADDER_EVENT_STALE_MS = 6 * 60_000;
const actualMinsToSettle = (at: number) => (HOUR - (((at % HOUR) + HOUR) % HOUR)) / 60_000;
function circularMinuteDiff(a: number, b: number) {
  const diff = Math.abs(a - b) % 60;
  return Math.min(diff, 60 - diff);
}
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

function LadderPanel({ ladder, snapshot, metrics, now, globalProblem }: {
  ladder: LabLadderView; snapshot: LabLadderSnapshot | null; metrics: LabLadderMetrics | null; now: number; globalProblem: string | null;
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

  // 18745 主快照处于 ownIssue（滞后/断开/校验失败）或 metrics 自身超过 5 秒时，不将新旧快照混显在同一面板。
  const effectiveMetrics = ownIssue || (metrics && !globalProblem && now - metrics.at > LADDER_STALE_MS)
    ? null : metrics;
  const w = snapshot.rolling;
  const isV2 = w?.policy === 'carry-v2';
  const isV35 = effectiveMetrics?.algoVersion === 'carry-v3.5';
  const mode = !w ? '旧版固定加点'
    : isV35 ? 'carry-v3.5' + (effectiveMetrics?.version != null ? ' · r' + effectiveMetrics.version : '')
    : isV2 ? 'carry-v2 自适应' : '动态分位';
  const sourceAge = w?.sourceAt != null ? now - w.sourceAt : null;
  const quoteFresh = !degraded && sourceAge !== null && sourceAge >= 0 && sourceAge < LADDER_QUOTE_FRESH_MS
    && w?.sellXyz !== null && w?.buyXyz !== null;
  const waitingReady = snapshot.state === 'waiting' && snapshot.reason === 'ready';
  const watchingStaleQuote = !degraded && !!w && !quoteFresh && snapshot.state === 'watching' && snapshot.reason === 'ready';
  const reasonText = LADDER_REASONS[snapshot.reason];
  const maxLayers = snapshot.bands?.open.length ?? (isV35 ? 3 : isV2 ? 5 : 3);
  const uncertainReason = LADDER_UNCERTAIN_REASONS.has(snapshot.reason);
  const posKnown = snapshot.layers !== null && snapshot.xyzQty !== null && snapshot.ioQty !== null
    && snapshot.state !== 'checking' && snapshot.state !== 'attention' && !uncertainReason;
  const flatVerified = !degraded && posKnown
    && snapshot.side === null && snapshot.layers === 0 && snapshot.xyzQty === 0 && snapshot.ioQty === 0;
  const snapshotFlatPendingSettlement = snapshot.state === 'holding' && snapshot.reason === 'settlement'
    && snapshot.layers === 0 && snapshot.xyzQty === 0 && snapshot.ioQty === 0;
  const sideLabel = snapshot.side === 'sellXyz' ? '空 XYZ / 多 IO' : snapshot.side === 'buyXyz' ? '多 XYZ / 空 IO' : null;
  const criticalStop = snapshot.state === 'attention' || snapshot.reason === 'partial'
    || snapshot.reason === 'uncertain' || snapshot.reason === 'loss';
  const upgradingMode = !degraded && !criticalStop && Boolean(effectiveMetrics?.modeFlags.upgrading);
  const flattenMode = !degraded && !upgradingMode && !criticalStop && Boolean(effectiveMetrics?.modeFlags.flatten)
    && snapshot.state === 'halted' && snapshot.reason === 'paused';
  const eventsStale = !degraded && effectiveMetrics?.events.lastEventAt != null
    && now - effectiveMetrics.events.lastEventAt > LADDER_EVENT_STALE_MS;
  const minsToSettleDiverged = w?.minsToSettle != null && w.minsToSettle < 60
    && circularMinuteDiff(w.minsToSettle, actualMinsToSettle(snapshot.at)) > 2;
  const decisionFrozen = snapshotFlatPendingSettlement || upgradingMode || eventsStale || minsToSettleDiverged;
  const gateBlocksStale = snapshotFlatPendingSettlement || upgradingMode || eventsStale;
  const baseStatus = upgradingMode ? '升级核账中（只读冻结）'
    : flattenMode ? (flatVerified ? '安全平仓已归零' : posKnown ? '安全平仓中' : '安全平仓（待核实）')
    : snapshotFlatPendingSettlement ? '平仓待结清 · 损益待核'
    : watchingStaleQuote ? '等待执行器有效报价'
    : waitingReady ? (snapshot.bands ? '等待执行器有效报价' : '等待执行器定档')
    : LADDER_STATES[snapshot.state] + (reasonText && reasonText !== LADDER_STATES[snapshot.state] && snapshot.reason !== 'ready'
      ? ' · ' + reasonText : '');
  const statusLabel = degraded ? '上次状态 · ' + baseStatus : baseStatus;
  const diagnosticGuide = !degraded
    ? (snapshotFlatPendingSettlement
      ? {
        tone: 'warning' as const,
        text: '平仓待结清（settlement）：回传双腿净数量已归零（0 / 0），但跨整点资金费或成交损益核账尚未闭环；结清前执行器暂停开新仓、累计现金与返还暂标未知。若持续数分钟未恢复，请核查 journalctl -u xyz-io-ladder（SETTLEMENT_PENDING）与账户资金费/成交明细。',
      }
      : LADDER_DIAGNOSTIC_GUIDES[snapshot.reason])
    : undefined;
  const badgeClass = degraded ? 'xyz-badge xyz-badge-warn'
    : snapshot.state === 'attention' ? 'xyz-badge xyz-badge-danger'
    : upgradingMode || flattenMode ? 'xyz-badge xyz-badge-warn'
    : snapshot.state === 'halted' ? (diagnosticGuide?.tone === 'error' ? 'xyz-badge xyz-badge-danger' : 'xyz-badge xyz-badge-warn')
    : diagnosticGuide ? (diagnosticGuide.tone === 'error' ? 'xyz-badge xyz-badge-danger' : 'xyz-badge xyz-badge-warn')
    : !watchingStaleQuote && ((snapshot.state === 'holding' && (snapshot.reason === 'ready' || snapshot.reason === 'holding_for_funding'))
      || (snapshot.state === 'watching' && snapshot.reason === 'ready'))
      ? 'xyz-badge xyz-badge-ok' : 'xyz-badge';

  const positionHeadline = !posKnown
    ? (snapshotFlatPendingSettlement ? '待核实（回传已归零 · 损益待结清）'
      : snapshot.layers !== null && snapshot.layers > 0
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

  const v2Items: { key: string; text: string; warn?: boolean }[] = [];
  if (isV2 && w) {
    if (w.fairBasisBp !== undefined) v2Items.push({ key: 'fairBasisBp', text: '公允基差 ' + (w.fairBasisBp === null ? '—' : fixed(w.fairBasisBp, 2) + ' bp') });
    if (w.sigmaBp !== undefined) v2Items.push({ key: 'sigmaBp', text: '波动 σ ' + (w.sigmaBp === null ? '—' : fixed(w.sigmaBp, 2) + ' bp') });
    if (w.carryBph !== undefined) v2Items.push({ key: 'carryBph', text: '套息 ' + (w.carryBph === null ? '—' : fixed(w.carryBph, 2) + ' bp/h') });
    if (!isV35 && w.settleCushionBp !== undefined) v2Items.push({ key: 'settleCushionBp', text: '资费垫 ' + (w.settleCushionBp === null ? '—' : fixed(w.settleCushionBp, 2) + ' bp') });
    if (w.minsToSettle !== undefined) {
      const staleMins = decisionFrozen && w.minsToSettle !== null;
      v2Items.push({
        key: 'minsToSettle',
        warn: staleMins,
        text: (staleMins ? '上次决策距整点 ' : '距整点 ')
          + (w.minsToSettle === null ? '—' : fixed(w.minsToSettle, 1) + ' 分钟')
          + (staleMins ? '（决策未更新）' : ''),
      });
    }
    if (!isV35 && w.holdingForFunding !== undefined) v2Items.push({ key: 'holdingForFunding', text: '收息暂留 ' + (w.holdingForFunding ? '是' : '否') });
    if (w.confirmCount !== undefined) v2Items.push({ key: 'confirmCount', text: '连续确认 ' + count(w.confirmCount) });
    if (w.liqDistPct !== undefined) v2Items.push({ key: 'liqDistPct', text: '逐仓强平距离 ' + (w.liqDistPct === null ? '—' : fixed(w.liqDistPct, 2) + '%') });
    if (w.cbUntil !== undefined && w.cbUntil !== null) v2Items.push({ key: 'cbUntil', text: '熔断冷却至 ' + stamp(w.cbUntil) });
    if (!effectiveMetrics && w.prepMs !== undefined) {
      v2Items.push({
        key: 'prepMs',
        text: '准备耗时 ' + (w.prepMs === null ? '—'
          : (w.prepMs.last === null ? '—' : fixed(w.prepMs.last, 1)) + ' / P50 ' + (w.prepMs.p50 === null ? '—' : fixed(w.prepMs.p50, 1)) + ' ms'),
      });
    }
  }

  const slipAvg3 = effectiveMetrics && effectiveMetrics.adverseSlipBp.recent3.length > 0
    ? effectiveMetrics.adverseSlipBp.recent3.reduce((sum, x) => sum + x, 0) / effectiveMetrics.adverseSlipBp.recent3.length
    : null;
  const slipWarn = !!effectiveMetrics && ((effectiveMetrics.adverseSlipBp.last ?? 0) > 6 || (effectiveMetrics.adverseSlipBp.max ?? 0) > 10 || (slipAvg3 ?? 0) > 6);
  const rejectEntries = effectiveMetrics ? Object.entries(effectiveMetrics.session.rejectsByCode).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]) : [];
  const recordingWarn = !degraded && !!effectiveMetrics && (effectiveMetrics.events.dropped > 0 || effectiveMetrics.walBytes > 0);
  const guideRenderedInline = snapshot.state === 'attention' || (!upgradingMode && !flattenMode && snapshot.state === 'halted');

  return <section className="panel xyz-ladder" aria-label="实盘执行器">
    <div className="panel-heading">
      <h2><Zap size={16} aria-hidden />{snapshot.symbol} 实盘执行器
        <span className="xyz-mode">{mode}</span>
      </h2>
      <div className="xyz-ladder-head-meta">
        <span className={badgeClass} role="status">{statusLabel}</span>
        {!degraded && effectiveMetrics && (effectiveMetrics.events.dropped > 0
          ? <span className="xyz-badge xyz-badge-warn">落盘丢弃 {count(effectiveMetrics.events.dropped)} 条</span>
          : <span className={effectiveMetrics.events.seq > 0 ? 'xyz-badge xyz-badge-ok' : 'xyz-badge'}>落盘正常 · {count(effectiveMetrics.events.seq)} 条</span>)}
        {!degraded && effectiveMetrics && effectiveMetrics.walBytes > 0 && <span className="xyz-badge xyz-badge-warn">WAL 待提交 {count(effectiveMetrics.walBytes)} B</span>}
        <span className="status-line">回报 {stamp(snapshot.at)}</span>
      </div>
    </div>
    {!globalProblem && ownIssue && <Callout tone="warning">{ownIssue}，保留上次快照（截止 {stamp(snapshot.at)}），当前仓位和盈亏未知。</Callout>}
    {!degraded && snapshot.state === 'attention' && <Callout tone="error">实盘执行器需要人工核查（{reasonText}），请勿推定为空仓。{diagnosticGuide ? ' ' + diagnosticGuide.text : ''}</Callout>}
    {!degraded && upgradingMode && <Callout tone="warning">自动升级只读核账中，暂停开平仓与账本写盘，基线校验通过后自动恢复。</Callout>}
    {!degraded && flattenMode && <Callout tone="warning">管理员安全平仓开关已开启，禁止开新仓并按 LIFO 逐层安全平仓；归零后需手动移除开关恢复。</Callout>}
    {!degraded && !upgradingMode && !flattenMode && snapshot.state === 'halted' && <Callout tone={diagnosticGuide?.tone === 'error' ? 'error' : 'warning'}>实盘执行器已停新（{reasonText}），保留减仓与核账能力。{diagnosticGuide ? ' ' + diagnosticGuide.text : ''}</Callout>}
    {!degraded && !guideRenderedInline && diagnosticGuide && <Callout tone={diagnosticGuide.tone}>{diagnosticGuide.text}</Callout>}
    {recordingWarn && effectiveMetrics && <Callout tone="warning">
      {effectiveMetrics.events.dropped > 0 ? '事件账本出现 ' + count(effectiveMetrics.events.dropped) + ' 条落盘丢弃（不影响交易与状态账本）。' : ''}
      {effectiveMetrics.walBytes > 0 ? '当前 intent.wal 有 ' + count(effectiveMetrics.walBytes) + ' B 待提交。' : ''}
    </Callout>}
    <div className="cs-summary xyz-ladder-grid">
      <div>
        <span>{degraded ? '上次持仓与档数' : '当前持仓与档数'}</span>
        <strong className={!posKnown || degraded ? 'xyz-warn' : undefined}>{positionHeadline}</strong>
        <small>XYZ / IO 净数量：{snapshot.xyzQty === null || snapshot.ioQty === null ? '未知' : fixed(snapshot.xyzQty, 8) + ' / ' + fixed(snapshot.ioQty, 8)}</small>
        {effectiveMetrics && <small>未实现 MTM：<b className={signedClass(effectiveMetrics.unrealizedUsd)}>{effectiveMetrics.unrealizedUsd === null ? '—' : amount(effectiveMetrics.unrealizedUsd) + ' USDC'}</b></small>}
        <small>最近委托：{snapshot.lastAction && snapshot.lastAt ? LADDER_ACTIONS[snapshot.lastAction] + ' ' + stamp(snapshot.lastAt)
          : snapshot.lastAction ? LADDER_ACTIONS[snapshot.lastAction] : '暂无'}</small>
      </div>
      <div>
        <span>开平仓档位（bp）</span>
        <strong>开 {bandsText(snapshot.bands?.open)}</strong>
        <small>平 {bandsText(snapshot.bands?.close)} · {sideLabel
          ? (snapshotFlatPendingSettlement ? '上轮 ' + sideLabel + '（待结清）' : sideLabel + ' · ' + (isV35 ? '初始基准（随持仓衰减）' : '本轮锁定'))
          : '执行器估计'}</small>
        <small>{quoteSummary}</small>
        {w && w.peakSell !== null && w.peakBuy !== null && <small>此前最高：卖 {spreadText(w.peakSell)} / 买 {spreadText(w.peakBuy)} bp</small>}
      </div>
      <div>
        <span>已实现现金（USDC）</span>
        <strong className={snapshot.cashUsdc === null && snapshot.reason === 'settlement' ? 'xyz-warn' : signedClass(snapshot.cashUsdc)}>{snapshot.cashUsdc === null ? '未知' : amount(snapshot.cashUsdc)}</strong>
        {effectiveMetrics && <small>当期止损净现金：<b className={signedClass(effectiveMetrics.periodCashUsdc)}>{effectiveMetrics.periodCashUsdc === null ? '未知' : amount(effectiveMetrics.periodCashUsdc)}</b></small>}
        <small>手续费：{snapshot.feeUsdc === null ? '未知' : amount(snapshot.feeUsdc)} · 资金费：{snapshot.fundingUsdc === null ? '未知' : amount(snapshot.fundingUsdc)}</small>
        <small>已完成往返：{count(snapshot.cycles)} 次 · 核账 {snapshot.checkedAt ? stamp(snapshot.checkedAt) : '未知'}{!degraded && snapshot.reason === 'settlement' ? '（损益未结清）' : ''}</small>
      </div>
      <div>
        <span>预计返还（USDC）</span>
        <strong className={snapshot.expectedRebateUsdc === null && snapshot.reason === 'settlement' ? 'xyz-warn' : undefined}>{snapshot.expectedRebateUsdc === null ? '未知' : fixed(snapshot.expectedRebateUsdc, 6)}</strong>
        <small>自返 {snapshot.selfUsdc === null ? '未知' : fixed(snapshot.selfUsdc, 6)} · 推荐 {snapshot.referralUsdc === null ? '未知' : fixed(snapshot.referralUsdc, 6)}</small>
        <small>实收返还：暂未回传（不计入已实现现金）</small>
      </div>
    </div>
    {w && <div className="cs-meta xyz-ladder-counts">
      <span>本次启动计数{w.since ? '（自 ' + stamp(w.since) + '）' : ''}：触及开档 <b>{count(w.reached)}</b> · 费用不足 <b>{count(w.cost)}</b> · 报价复核未过 <b>{count(w.moved)}</b> · 开仓发单 <b>{count(w.submitted)}</b>（非成交）</span>
      <span>行情源时间 {w.sourceAt ? stamp(w.sourceAt) : '暂无'}</span>
    </div>}
    {effectiveMetrics && <div className="cs-meta xyz-ladder-telemetry">
      <span>本次执行：成交 <b>{count(effectiveMetrics.session.fills)}</b> · 零成交 <b>{count(effectiveMetrics.session.zeroMisses)}</b> · 部分 <b>{count(effectiveMetrics.session.partials)}</b> · 追平 <b>{count(effectiveMetrics.session.rescues)}</b></span>
      <span>逆向滑点：<b className={slipWarn ? 'xyz-warn' : undefined}>{effectiveMetrics.adverseSlipBp.last === null ? '—' : fixed(effectiveMetrics.adverseSlipBp.last, 2)}</b> / 最大 {effectiveMetrics.adverseSlipBp.max === null ? '—' : fixed(effectiveMetrics.adverseSlipBp.max, 2)}{slipAvg3 !== null ? ' / 近 3 笔均 ' + fixed(slipAvg3, 2) : ''} bp</span>
      <span>准备耗时 P50 {msText(effectiveMetrics.prepMs.p50)} / P95 {msText(effectiveMetrics.prepMs.p95)} ms（决策 {msText(effectiveMetrics.prepMs.lastDecision)} · 签名 {msText(effectiveMetrics.prepMs.lastSign)} · WAL {msText(effectiveMetrics.prepMs.lastWal)}）</span>
      <span>交易所往返 P50 {msText(effectiveMetrics.httpRttMs.p50)} / P95 {msText(effectiveMetrics.httpRttMs.p95)} ms</span>
      <span>事件账本 {count(effectiveMetrics.events.seq)} 条 · {fixed(effectiveMetrics.events.writtenBytes / 1024, 1)} KiB（{effectiveMetrics.events.lastEventAt ? stamp(effectiveMetrics.events.lastEventAt) + ' · ' + ageText(now - effectiveMetrics.events.lastEventAt) : '暂无事件'}）{effectiveMetrics.events.rotated ? ' · 已轮转' : ''}</span>
    </div>}
    {effectiveMetrics && (effectiveMetrics.topGateBlocks.length > 0 || rejectEntries.length > 0) && <div className="cs-meta xyz-ladder-telemetry">
      {effectiveMetrics.topGateBlocks.length > 0 && <span className={gateBlocksStale ? 'xyz-warn' : undefined}>{gateBlocksStale ? '上次活跃门控拦截（决策未更新）' : '近 5 分钟主要门控拦截'}：{effectiveMetrics.topGateBlocks.map(g => gateLabel(g.reason) + ' ' + count(g.count)).join(' · ')}</span>}
      {rejectEntries.length > 0 && <span>交易所拒单：{rejectEntries.map(([code, n]) => rejectLabel(code) + ' ' + count(n)).join(' · ')}</span>}
    </div>}
    {v2Items.length > 0 && <div className="cs-meta xyz-ladder-telemetry">
      {v2Items.map(item => <span key={item.key} className={item.warn ? 'xyz-warn' : undefined}>{item.text}</span>)}
    </div>}
  </section>;
}

function ShadowMtm({ ledger, historical }: { ledger: LabShadowLedger; historical: boolean }) {
  return <>
    <span>{ledger.name === 'conservative' ? '保守' : '理想'}含返佣 MTM（USDC）</span>
    <strong className={historical ? undefined : signedClass(ledger.mtmWithRebateUsd)}>
      {amount(ledger.mtmWithRebateUsd)}{historical && <small>（历史估值）</small>}
    </strong>
    <small>纯现金：{amount(ledger.cashNetUsd)} · {historical && '上次'}未实现：{amount(ledger.unrealizedUsd)}</small>
  </>;
}

function ShadowPanel({ shadow, now, globalProblem }: {
  shadow: LabShadowSnapshot; now: number; globalProblem: string | null;
}) {
  const { conservative: c, ideal: id } = shadow;
  const rows = shadow.symbols.map(s => {
    const sourceIssue = s.sourceAt === null ? '时间未知' : now - s.sourceAt > SHADOW_STALE_MS ? '已过期' : null;
    return { s, sourceIssue, staleHolding: s.layers > 0 && sourceIssue !== null };
  });
  const affected = rows.filter(row => row.staleHolding).map(row => row.s.symbol);
  const responseStale = now - shadow.at > SHADOW_STALE_MS;
  const oldSnapshot = !!globalProblem || responseStale;
  // 保留原型双账本的完整合计。最新一帧只用于判断全体断流，不能给其他持仓的估值续期。
  const historical = oldSnapshot || affected.length > 0;
  const latestSourceAt = Math.max(...shadow.symbols.map(s => s.sourceAt ?? 0)) || null;
  const feedStale = now - (latestSourceAt ?? shadow.startedAt) > SHADOW_STALE_MS;
  let staleMessage = null;
  if (responseStale) {
    staleMessage = '影子模拟回报超过 45 秒未更新，下方为上次快照（回报于 ' + stamp(shadow.at) + '）。';
  } else if (feedStale) {
    staleMessage = latestSourceAt !== null
      ? '影子模拟盘口源超过 45 秒未更新，下方基差与未实现 MTM 来自上次盘口（最新盘口 ' + stamp(latestSourceAt) + '）。'
      : '影子模拟启动已超过 45 秒且尚未收到双腿盘口帧（启动于 ' + stamp(shadow.startedAt) + '）。';
  } else if (affected.length > 0) {
    staleMessage = affected.join('、') + ' 的盘口已过期或源时间未知，合计 MTM 仍包含这些持仓的历史估值。';
  }
  return <section className="panel xyz-shadow" aria-label="影子策略对照">
    <div className="panel-heading">
      <h2><Activity size={16} aria-hidden />影子策略 {shadow.algoVersion} · 24/7 实时模拟
        <span className="xyz-mode">模拟 · 非实盘</span>
      </h2>
      <div className="xyz-ladder-head-meta">
        <span className="status-line">{latestSourceAt !== null ? '最新盘口 ' + stamp(latestSourceAt) : '尚无盘口帧'}</span>
      </div>
    </div>
    {!globalProblem && staleMessage && <Callout tone="warning">{staleMessage}</Callout>}
    <div className="cs-meta xyz-metrics">
      <span>保守 {fixed(c.feeBps, 4)} bp / {count(c.delayMs)} ms 对照理想 {fixed(id.feeBps, 4)} bp / {count(id.delayMs)} ms（不代表实盘成交与收益）</span>
      <span>累计 {count(shadow.ticks)} 帧 · 重启 {count(shadow.restarts)} 次 · 资金费 {shadow.contextAt ? stamp(shadow.contextAt) : '待同步'} · 距整点 {fixed(shadow.minsToSettle, 1)} 分钟</span>
    </div>
    <div className="cs-summary xyz-ladder-grid">
      <div>
        <ShadowMtm ledger={c} historical={historical} />
        <small>已实现含返佣：{amount(c.netWithRebateUsd)}</small>
      </div>
      <div>
        <ShadowMtm ledger={id} historical={historical} />
        <small>开 {count(id.entries)} / 自然平 {count(id.naturalCloses)} / 单腿 {count(id.legAborts)}</small>
      </div>
      <div>
        <span>保守预计返还（USDC）</span>
        <strong>{fixed(c.expectedRebateUsd, 4)}</strong>
        <small>自返 {fixed(c.selfRebateUsd, 4)} · 推荐 {fixed(c.referralRebateUsd, 4)}（130% IO）</small>
        <small>开 {count(c.entries)} / 自然平 {count(c.naturalCloses)} / 单腿 {count(c.legAborts)}</small>
      </div>
      <div>
        <span>保守在仓与回撤</span>
        <strong>{count(c.openLayers)} 层 · {amount(c.inventoryUsd)} USDC</strong>
        <small>最大回撤（含返佣）：{amount(c.maxDrawdownWithRebateUsd)} USDC</small>
        <small>资金费：{amount(c.fundingUsd)} · 成交额：{amount(c.turnoverUsd)} USDC</small>
      </div>
    </div>
    <div className="table-wrap" tabIndex={0} role="region" aria-label="影子策略标的明细">
      <table className="data" aria-label="按标的统计影子模拟">
        <thead><tr>
          <th>标的 / 盘口</th><th>基差 / 公允 / σ（bp）</th><th>套息（bp/h）</th><th>持仓</th>
          <th>开 / 平 / 单腿</th><th>纯现金（USDC）</th><th>含返佣 MTM（USDC）</th>
        </tr></thead>
        <tbody>{rows.map(({ s, sourceIssue, staleHolding }) => <tr key={s.symbol}>
          <td><b>{s.symbol}</b><br /><small className={sourceIssue ? 'xyz-warn' : undefined}>
            {sourceIssue ?? (oldSnapshot ? '上次快照' : '正常')}{s.sourceAt !== null && ' · ' + ageText(now - s.sourceAt)}
          </small></td>
          <td className="num">{s.basisBp === null ? '—' : fixed(s.basisBp, 2)} / {s.fairBasisBp === null ? '—' : fixed(s.fairBasisBp, 2)} / {fixed(s.sigmaBp, 2)}</td>
          <td className="num">{fixed(s.carryBuyBph, 2)}</td>
          <td className="num">{s.layers > 0
            ? (s.side === 'sellXyz' ? '空 XYZ ' : s.side === 'buyXyz' ? '多 XYZ ' : '方向未知 ') + s.layers + ' 层 · ' + fixed(s.inventoryUsd, 0)
            : '空仓'}</td>
          <td className="num">{count(s.entries)} / {count(s.naturalCloses)} / {count(s.legAborts)}</td>
          <td className="num"><span className={signedClass(s.cashNetUsd)}>{amount(s.cashNetUsd)}</span></td>
          <td className="num">{oldSnapshot || staleHolding
            ? <span className="xyz-warn">{amount(s.mtmWithRebateUsd)}（历史）</span>
            : <span className={signedClass(s.mtmWithRebateUsd)}>{amount(s.mtmWithRebateUsd)}</span>}</td>
        </tr>)}</tbody>
      </table>
    </div>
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
  const ladderMetrics = data === null ? null : data.ladderMetrics ?? null;
  const shadow = data === null ? null : data.shadow ?? null;
  if (snapshot !== retained.snapshot || ladderSnapshot !== retained.ladder) {
    setRetained({ snapshot, ladder: ladderSnapshot });
  }
  const now = (data?.now ?? 0) + (receivedAt === null ? 0 : Math.max(0, localNow - receivedAt));
  const stream = snapshot?.stream;
  const stale = data?.state === 'stale' || (!!snapshot && now - (stream?.to ?? snapshot.startedAt) > 45_000);
  const globalProblem = status === 'offline' ? '网络离线' : error ? '刷新失败' : null;
  const collectorProblem = globalProblem ?? (data && data.state !== 'stale' ? ISSUES[data.state] : null);
  const hasAnySnapshot = !!snapshot || !!ladderSnapshot || !!shadow;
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
        : ladderSnapshot ? '执行器回报截止 ' + stamp(ladderSnapshot.at) + '。'
        : shadow ? '影子模拟更新于 ' + stamp(shadow.at) + '。' : ''}</Callout>
      : <StatePanel kind="error" title={globalProblem} detail="暂时没有可用快照，恢复连接后自动重试。" />)}
    {!data && !globalProblem && <StatePanel kind="loading" title="正在读取迭代进度" />}
    {data?.ladder && (!globalProblem || hasAnySnapshot) && <LadderPanel ladder={data.ladder} snapshot={ladderSnapshot} metrics={ladderMetrics} now={now} globalProblem={globalProblem} />}
    {shadow && (!globalProblem || hasAnySnapshot) && <ShadowPanel shadow={shadow} now={now} globalProblem={globalProblem} />}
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
