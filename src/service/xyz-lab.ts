import http, { type IncomingMessage } from 'node:http';
import { exactSecretKeys, integer, isObject, oneOf } from '../contracts.ts';

// 展示协议 v1。平台和九文件原型各自校验，不交叉加载对方的运行代码。
export type PairResult = {
  symbol: string; samples: number; gaps: number; signals: number; entries: number; netUsd: number | null; drawdownUsd: number | null;
};
export type LabRound = { from: number; to: number; version: number } & (
  | { kind: 'replay'; pairs: PairResult[] }
  | { kind: 'performance'; samples: number; beforeMs: number; afterMs: number }
);
export type LabStage = 'sync' | 'replay' | 'review' | 'done' | 'blocked';
export type LabIteration = { revision: number; at: number; published: number; stage: LabStage; rounds: LabRound[] };
export type LabStudy = {
  generation: number; round: number; version: number; from: number; to: number; samples: number;
  topic: string | null; finding: string | null; next: string | null;
};
const TRIAL_STATES = ['preparing', 'released', 'blocked', 'unfilled', 'flat', 'partial', 'review'] as const;
export type LabResearch = {
  schema: 1; at: number; generation: number; completed: number; limit: number;
  phase: 'idle' | 'running' | 'handover'; focus: string | null; rows: LabStudy[];
  trial: { at: number; state: typeof TRIAL_STATES[number] } | null;
};
export type LabStream = {
  from: number; to: number; cpuPercent: number; rssBytes: number;
  pairs: { symbol: string; xyz: number; io: number; advances: number; samples: number; stale: number }[];
};
export type LabSnapshot = {
  schema: 1; version: number; startedAt: number; segments: number; bytes: number; lastSealMs: number | null;
  stream: LabStream | null; iteration: LabIteration | null; research?: LabResearch | null;
};
export type XyzLabView = {
  now: number; state: 'ok' | 'waiting' | 'quiet' | 'unpaired' | 'stale' | 'offline' | 'error'; snapshot: LabSnapshot | null;
};

const SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const DISPLAY_WORDS = new Set([...SYMBOLS, 'XYZ', 'IO', 'WS', 'HTTP', 'REST', 'IOC', 'API', 'P', 'bp', 'ms', 's',
  'USDC', 'USD', 'CPU', 'RSS', 'MiB', 'GB', 'r', 'k']);
const LIMIT = 32 * 1024;
const DAY = 86_400_000;
const count = (value: unknown, minimum = 0) => integer(value, minimum, 1e13 - 1, '计数');

function metric(value: unknown, bound = 1e13, signed = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= bound || (!signed && value < 0)) throw Error('指标无效');
  return value;
}

function pairs<T>(value: unknown, fields: string[], project: (row: Record<string, unknown>, symbol: string) => T): T[] {
  if (!Array.isArray(value) || value.length !== SYMBOLS.length) throw Error('标的数无效');
  return SYMBOLS.map((symbol, i) => {
    const row = exactSecretKeys(value[i], ['symbol', ...fields]);
    if (row.symbol !== symbol) throw Error('标的顺序无效');
    return project(row, symbol);
  });
}

function readStream(value: unknown, startedAt: number, now: number): LabStream {
  const row = exactSecretKeys(value, ['from', 'to', 'cpuPercent', 'rssBytes', 'pairs']);
  const from = count(row.from, startedAt), to = count(row.to);
  if (to <= from || to > now) throw Error('采集时段无效');
  return {
    from, to, cpuPercent: metric(row.cpuPercent), rssBytes: count(row.rssBytes),
    pairs: pairs(row.pairs, ['xyz', 'io', 'advances', 'samples', 'stale'], (pair, symbol) => {
      const xyz = count(pair.xyz), io = count(pair.io), advances = count(pair.advances);
      if (advances > xyz + io) throw Error('推进次数超出帧数');
      return { symbol, xyz, io, advances, samples: count(pair.samples), stale: count(pair.stale) };
    }),
  };
}

function readRound(value: unknown, at: number, published: number): LabRound {
  const replay = isObject(value) && value.kind === 'replay';
  const fields = replay ? ['pairs'] : ['samples', 'beforeMs', 'afterMs'];
  const row = exactSecretKeys(value, ['kind', 'from', 'to', 'version', ...fields]);
  const from = count(row.from, 1), to = count(row.to), version = count(row.version, 1);
  if (version > published || to <= from || to > at || to - from > DAY) throw Error('研究时段或版本无效');
  if (row.kind === 'performance') {
    const beforeMs = metric(row.beforeMs, DAY), afterMs = metric(row.afterMs, DAY);
    if (!beforeMs || !afterMs) throw Error('耗时无效');
    return { kind: 'performance', from, to, version, samples: count(row.samples, 1), beforeMs, afterMs };
  }
  if (row.kind !== 'replay') throw Error('研究类型无效');
  return {
    kind: 'replay', from, to, version,
    pairs: pairs(row.pairs, ['samples', 'gaps', 'signals', 'entries', 'netUsd', 'drawdownUsd'], (pair, symbol) => {
      const samples = count(pair.samples), gaps = count(pair.gaps), signals = count(pair.signals), entries = count(pair.entries);
      if (entries > signals || entries > samples) throw Error('回放计数无效');
      const net = pair.netUsd === null ? null : metric(pair.netUsd, 1e12, true);
      const drawdown = pair.drawdownUsd === null ? null : metric(pair.drawdownUsd, 1e12);
      // 缺失收益也可能来自未平仓或缺少资金费。不能只凭有信号或有成交就补成零收益。
      const complete = samples > 0 && gaps === 0 && signals > 0 && entries > 0 && net !== null && drawdown !== null;
      return { symbol, samples, gaps, signals, entries, netUsd: complete ? net : null, drawdownUsd: complete ? drawdown : null };
    }),
  };
}

function readIteration(value: unknown, now: number): LabIteration {
  const row = exactSecretKeys(value, ['revision', 'at', 'published', 'stage', 'rounds']);
  const at = count(row.at, 1), published = count(row.published, 1);
  if (at > now || !Array.isArray(row.rounds) || row.rounds.length > 8) throw Error('研究记录无效');
  const stage = oneOf(row.stage, ['sync', 'replay', 'review', 'done', 'blocked'], '研究阶段');
  const rounds = Array.from(row.rounds, round => readRound(round, at, published));
  if (stage === 'done' && !rounds.length) throw Error('缺少完成记录');
  for (const [i, round] of rounds.entries()) {
    if (rounds.slice(0, i).some(newer => newer.kind === round.kind &&
      (newer.to < round.to || (newer.to === round.to && newer.from === round.from) ||
        (round.kind === 'replay' && newer.from < round.to)))) throw Error('历史窗口无效');
  }
  return { revision: count(row.revision, 1), at, published, stage, rounds };
}

// 仅接收专门撰写的展示短句，和原型各自校验。不得回退为实验日志或原始结论。
function displayText(value: unknown, max: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.length || value.length > max || value.trim() !== value ||
      !/\p{Script=Han}/u.test(value) || /[^\p{Script=Han}a-zA-Z0-9 ，。！？、（）%＋+−–×≥≤≈.·-]/u.test(value) ||
      /\d{8}|(?:\d+\.){2}|[.](?!\d)|\b0x|(?:私钥|密钥|密码|令牌|签名串)/iu.test(value) ||
      !(value.match(/[a-zA-Z]+/g) ?? []).every(word => DISPLAY_WORDS.has(word))) throw Error('展示短句无效');
  return value;
}

function readResearch(value: unknown, now: number, iteration: LabIteration | null): LabResearch {
  const row = exactSecretKeys(value, ['schema', 'at', 'generation', 'completed', 'limit', 'phase', 'focus', 'rows', 'trial']);
  const at = integer(row.at, 1, now, '回传时间');
  const generation = integer(row.generation, 1, 999_999, '任次'), limit = integer(row.limit, 1, 1000, '任期');
  const completed = integer(row.completed, 0, limit, '有效轮次'), total = (generation - 1) * limit + completed;
  const phase = oneOf(row.phase, ['idle', 'running', 'handover'], '指挥阶段'), focus = displayText(row.focus, 48);
  if (row.schema !== 1 || (phase === 'handover') !== (completed === limit) || (phase !== 'running' && focus !== null) ||
      !Array.isArray(row.rows) || row.rows.length !== Math.min(6, total)) throw Error('研究进度无效');
  const rows: LabStudy[] = [];
  for (const item of row.rows) {
    const r = exactSecretKeys(item, ['generation', 'round', 'version', 'from', 'to', 'samples', 'topic', 'finding', 'next']);
    const index = total - rows.length - 1;
    const owner = Math.floor(index / limit) + 1, round = index % limit + 1;
    const from = count(r.from, 1), to = count(r.to, 1), version = count(r.version, 1), samples = count(r.samples, 1);
    if (r.generation !== owner || r.round !== round || to <= from || to - from > DAY || to > (rows.at(-1)?.from ?? at)) {
      throw Error('研究轮次或窗口无效');
    }
    const replay = iteration?.rounds.find(x => x.kind === 'replay' && x.from === from && x.to === to);
    if (replay?.kind === 'replay' && (replay.version !== version || replay.pairs.reduce((sum, p) => sum + p.samples, 0) !== samples)) {
      throw Error('研究与回放不符');
    }
    rows.push({ generation: owner, round, version, from, to, samples, topic: displayText(r.topic, 48),
      finding: displayText(r.finding, 180), next: displayText(r.next, 100) });
  }
  let trial: LabResearch['trial'] = null;
  if (row.trial !== null) {
    const t = exactSecretKeys(row.trial, ['at', 'state']);
    trial = { at: integer(t.at, 1, at, '测时记录时间'), state: oneOf(t.state, TRIAL_STATES, '测时状态') };
  }
  return { schema: 1, at, generation, completed, limit, phase, focus, rows, trial };
}

function verifyResearchChange(next: LabResearch, previous: LabResearch, trial: LabResearch['trial']) {
  if (next.at < previous.at || next.generation < previous.generation || next.limit !== previous.limit ||
      (next.generation === previous.generation && next.completed < previous.completed) ||
      (next.at === previous.at && JSON.stringify(next) !== JSON.stringify(previous))) throw Error('研究进度倒退');
  if (next.trial && trial && (next.trial.at < trial.at ||
      (next.trial.at === trial.at && next.trial.state !== trial.state))) throw Error('测时证据倒退');
  for (const row of next.rows) {
    const prior = previous.rows.find(r => r.generation === row.generation && r.round === row.round);
    if (prior ? row.version !== prior.version || row.from !== prior.from || row.to !== prior.to || row.samples !== prior.samples
      : row.from < (previous.rows[0]?.to ?? 0)) throw Error('研究窗口与已核实的记录冲突');
  }
}

export function snapshotView(input: unknown, now: number, previous: LabSnapshot | null = null,
  verifiedResearch = previous?.research, lastTrial = verifiedResearch?.trial): XyzLabView {
  const row = exactSecretKeys(input, ['schema', 'version', 'startedAt', 'segments', 'bytes', 'lastSealMs', 'stream', 'iteration'], ['research']);
  const version = count(row.version, 1), startedAt = count(row.startedAt, 1);
  if (row.schema !== 1 || startedAt > now) throw Error('摘要无效');
  const stream = row.stream === null ? null : readStream(row.stream, startedAt, now);
  const iteration = row.iteration === null ? null : readIteration(row.iteration, now);
  // 同一进程中两路水位各自前进。重启后首个采集窗口尚未生成，历史研究可能早于此次启动。
  if (previous && startedAt <= previous.startedAt) {
    // 时钟回拨期间重启，等待完整的统计窗口追过上一份摘要，再按原有规则核对研究记录。
    if (startedAt < previous.startedAt && (!stream || stream.from < Math.max(previous.startedAt, previous.stream?.to ?? 0,
      previous.iteration?.at ?? 0))) throw Error('重启时间倒退');
    if ((startedAt === previous.startedAt && version !== previous.version) ||
        (previous.stream && (!stream || stream.from < previous.stream.from || stream.to < previous.stream.to)) ||
        (previous.iteration && (!iteration || iteration.revision < previous.iteration.revision ||
          iteration.at < previous.iteration.at || iteration.published < previous.iteration.published ||
          (iteration.revision === previous.iteration.revision && JSON.stringify(iteration) !== JSON.stringify(previous.iteration))))) {
      throw Error('摘要倒退');
    }
  }
  const state = now - (stream?.to ?? startedAt) > 45_000 ? 'stale' : !stream ? 'waiting'
    : !stream.pairs.some(p => p.xyz || p.io) ? 'quiet' : !stream.pairs.some(p => p.samples) ? 'unpaired' : 'ok';
  const snapshot: LabSnapshot = {
    schema: 1, version, startedAt, segments: count(row.segments), bytes: count(row.bytes),
    lastSealMs: row.lastSealMs === null ? null : metric(row.lastSealMs), stream, iteration,
  };
  // 旧版省略扩展。新原型尚未回传或扩展无效时，仅撤下本次研究展示，独立采集与验证仍可读取。
  if (Object.hasOwn(row, 'research')) {
    try {
      const next = row.research === null ? null : readResearch(row.research, now, iteration);
      if (next?.rows.some(r => r.version > Math.max(version, iteration?.published ?? 0))) throw Error('未知的采集版本');
      if (next && verifiedResearch && previous && startedAt <= previous.startedAt) {
        verifyResearchChange(next, verifiedResearch, lastTrial ?? null);
      }
      snapshot.research = next;
    } catch {
      snapshot.research = null;
    }
  }
  return { now, state, snapshot };
}

// 固定回环地址、独立连接，不使用全局代理或跟随重定向。截止时间覆盖建连、响应头和整个响应体。
async function progress(): Promise<unknown> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: 18744, path: '/v1/progress', agent: false,
      headers: { 'X-XYZ-Lab': '1', 'X-XYZ-Research': '1' }, signal: AbortSignal.timeout(1500), maxHeaderSize: 4096 }, resolve);
    req.on('error', reject);
    req.on('upgrade', (_, socket) => { socket.destroy(); reject(Error('响应无效')); });
  });
  if (res.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(res.headers['content-type'] ?? '') ||
      Number(res.headers['content-length']) > LIMIT) {
    res.destroy();
    throw Error('响应无效');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res) {
    bytes += chunk.length;
    if (bytes > LIMIT) throw Error('摘要超限');
    chunks.push(chunk);
  }
  if (!res.complete) throw Error('摘要不完整');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

export function createXyzLabReader(): () => Promise<XyzLabView> {
  let previous: LabSnapshot | null = null;
  // 无效或缺失的扩展不能降低同一次运行中已核实的研究水位，也不能继续当作有效内容展示。
  let verifiedResearch: LabResearch | null = null;
  let lastTrial: LabResearch['trial'] = null;
  let pending: Promise<XyzLabView> | undefined;
  async function load(): Promise<XyzLabView> {
    try {
      const view = snapshotView(await progress(), Date.now(), previous, verifiedResearch, lastTrial);
      if (!previous || (view.snapshot && view.snapshot.startedAt > previous.startedAt)) {
        verifiedResearch = null;
        lastTrial = null;
      }
      if (view.snapshot?.research) {
        verifiedResearch = view.snapshot.research;
        if (verifiedResearch.trial) lastTrial = verifiedResearch.trial;
      }
      previous = view.snapshot;
      return view;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const offline = code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ABORT_ERR' || code === 'ETIMEDOUT';
      return { now: Date.now(), state: offline ? 'offline' : 'error', snapshot: previous };
    }
  }
  return () => pending ??= load().finally(() => { pending = undefined; });
}
