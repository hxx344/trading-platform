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
export type LabStream = {
  from: number; to: number; cpuPercent: number; rssBytes: number;
  pairs: { symbol: string; xyz: number; io: number; advances: number; samples: number; stale: number }[];
};
export type LabSnapshot = {
  schema: 1; version: number; startedAt: number; segments: number; bytes: number; lastSealMs: number | null;
  stream: LabStream | null; iteration: LabIteration | null;
};
export type XyzLabView = {
  now: number; state: 'ok' | 'waiting' | 'quiet' | 'unpaired' | 'stale' | 'offline' | 'error'; snapshot: LabSnapshot | null;
};

const SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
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

export function snapshotView(input: unknown, now: number, previous: LabSnapshot | null = null): XyzLabView {
  const row = exactSecretKeys(input, ['schema', 'version', 'startedAt', 'segments', 'bytes', 'lastSealMs', 'stream', 'iteration']);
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
  return { now, state, snapshot: {
    schema: 1, version, startedAt, segments: count(row.segments), bytes: count(row.bytes),
    lastSealMs: row.lastSealMs === null ? null : metric(row.lastSealMs), stream, iteration,
  } };
}

// 固定回环地址、独立连接，不使用全局代理或跟随重定向。截止时间覆盖建连、响应头和整个响应体。
async function progress(): Promise<unknown> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: 18744, path: '/v1/progress', agent: false,
      headers: { 'X-XYZ-Lab': '1' }, signal: AbortSignal.timeout(1500), maxHeaderSize: 4096 }, resolve);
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
  let pending: Promise<XyzLabView> | undefined;
  async function load(): Promise<XyzLabView> {
    try {
      const view = snapshotView(await progress(), Date.now(), previous);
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
