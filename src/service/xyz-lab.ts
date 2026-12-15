import http, { type IncomingMessage } from 'node:http';
import { exactSecretKeys, integer, isObject, oneOf } from '../contracts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';

class DiagnosticValidationError extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(reason);
    this.path = path;
    this.reason = reason;
  }
}

function checkField<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof DiagnosticValidationError) {
      throw new DiagnosticValidationError(error.path ? `${path}.${error.path}` : path, error.reason);
    }
    const reason = sanitizeValidationError(error);
    throw new DiagnosticValidationError(path, reason);
  }
}

function sanitizeValidationError(error: unknown): string {
  if (error instanceof DiagnosticValidationError) return error.reason;
  if (error instanceof SyntaxError) return 'JSON 解析失败';
  if (!(error instanceof Error)) return '格式或内容无效';
  const msg = redactDiagnostic(error.message).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return msg ? msg.slice(0, 120) : '格式或内容无效';
}

function formatValidationIssue(error: unknown): string {
  if (error instanceof DiagnosticValidationError) {
    return error.path ? `${error.path}: ${error.reason}` : error.reason;
  }
  return sanitizeValidationError(error);
}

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
const LADDER_SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS', 'SKHX', 'GOOGL', 'META', 'AAPL'] as const;
const LADDER_STATES = ['waiting', 'watching', 'holding', 'checking', 'halted', 'attention'] as const;
const LADDER_BASE_REASONS = [
  'checking', 'stale', 'ready', 'authorization', 'network', 'external', 'settlement', 'limit',
  'unknown', 'quota', 'paused', 'warming', 'blocked', 'loss', 'partial', 'uncertain', 'cost', 'noband',
] as const;
const LADDER_V2_REASONS = [...LADDER_BASE_REASONS, 'circuit', 'liqguard', 'holding_for_funding'] as const;
const LADDER_REQUIRED = [
  'schema', 'at', 'symbol', 'state', 'reason', 'checkedAt', 'side', 'layers', 'bands', 'cycles',
  'xyzQty', 'ioQty', 'cashUsdc', 'feeUsdc', 'fundingUsdc', 'expectedRebateUsdc', 'selfUsdc', 'referralUsdc',
  'receivedUsdc', 'lastAction', 'lastAt',
] as const;
const ROLLING_REQUIRED = [
  'policy', 'samples', 'sourceAt', 'book', 'sellXyz', 'buyXyz', 'since', 'peakSell', 'peakBuy',
  'reached', 'cost', 'moved', 'submitted',
] as const;
const ROLLING_V2_OPTIONAL = [
  'fairBasisBp', 'sigmaBp', 'carryBph', 'minsToSettle', 'settleCushionBp', 'holdingForFunding',
  'confirmCount', 'cbUntil', 'liqDistPct', 'prepMs',
] as const;
export type LabLadderState = typeof LADDER_STATES[number];
export type LabLadderReason = typeof LADDER_V2_REASONS[number];
export type LabLadderPolicy = 'percentile-v1' | 'carry-v2';
export type LabLadderBands = { open: number[]; close: number[] };
export type LabLadderPrepMs = { last: number | null; p50: number | null };
export type LabLadderRolling = {
  policy: LabLadderPolicy; samples: number; sourceAt: number | null; book: 'l2' | 'l2Book' | null;
  sellXyz: number | null; buyXyz: number | null; since: number | null; peakSell: number | null; peakBuy: number | null;
  reached: number; cost: number; moved: number; submitted: number;
  fairBasisBp?: number | null; sigmaBp?: number | null; carryBph?: number | null; minsToSettle?: number | null;
  settleCushionBp?: number | null; holdingForFunding?: boolean; confirmCount?: number; cbUntil?: number | null;
  liqDistPct?: number | null; prepMs?: LabLadderPrepMs | null;
};
export type LabLadderSnapshot = {
  schema: 1; at: number; symbol: string; state: LabLadderState; reason: LabLadderReason; checkedAt: number | null;
  rolling?: LabLadderRolling; side: 'sellXyz' | 'buyXyz' | null; layers: number | null; bands: LabLadderBands | null;
  cycles: number; xyzQty: number | null; ioQty: number | null; cashUsdc: number | null; feeUsdc: number | null;
  fundingUsdc: number | null; expectedRebateUsdc: number | null; selfUsdc: number | null; referralUsdc: number | null;
  receivedUsdc: null; lastAction: 'open' | 'close' | 'reduce' | null; lastAt: number | null;
};
export type LabLadderView = {
  state: 'ok' | 'stale' | 'offline' | 'error'; snapshot: LabLadderSnapshot | null;
};
export type LabLadderMetrics = {
  schema: 1;
  at: number;
  version: number | null;
  algoVersion: 'carry-v3.5';
  modeFlags: { paused: boolean; flatten: boolean; upgrading: boolean };
  events: {
    bootId: string;
    seq: number;
    writtenBytes: number;
    rotated: boolean;
    lastEventAt: number | null;
    dropped: number;
  };
  session: {
    startedAt: number;
    fills: number;
    zeroMisses: number;
    partials: number;
    rescues: number;
    rejectsByCode: Record<string, number>;
  };
  lifetime: {
    cycles: number;
    cashUsdc: number | null;
    feeUsdc: number | null;
    fundingUsdc: number | null;
    expectedRebateUsdc: number | null;
  };
  adverseSlipBp: { last: number | null; max: number | null; recent3: number[] };
  prepMs: {
    last: number | null;
    p50: number | null;
    p95: number | null;
    lastDecision: number | null;
    lastSign: number | null;
    lastWal: number | null;
  };
  httpRttMs: { last: number | null; p50: number | null; p95: number | null };
  unrealizedUsd: number | null;
  periodCashUsdc: number | null;
  topGateBlocks: { reason: string; count: number }[];
  walBytes: number;
};
export type LabShadowLedger = {
  name: 'conservative' | 'ideal';
  feeBps: number;
  delayMs: number;
  equityUsd: number;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  openLayers: number;
  inventoryUsd: number;
  turnoverUsd: number;
  grossUsd: number;
  feesUsd: number;
  fundingUsd: number;
  cashNetUsd: number;
  expectedRebateUsd: number;
  selfRebateUsd: number;
  referralRebateUsd: number;
  netWithRebateUsd: number;
  unrealizedUsd: number;
  mtmNoRebateUsd: number;
  mtmWithRebateUsd: number;
  maxDrawdownWithRebateUsd: number;
};
export type LabShadowSymbol = {
  symbol: typeof LADDER_SYMBOLS[number];
  warmed: boolean;
  samples: number;
  sourceAt: number | null;
  book: 'l2' | 'l2Book' | null;
  basisBp: number | null;
  fairBasisBp: number | null;
  sigmaBp: number;
  carryBuyBph: number;
  settleCushionBp: number;
  holdingForFunding: boolean;
  aIsolated: boolean | null;
  bIsolated: boolean | null;
  side: 'sellXyz' | 'buyXyz' | null;
  layers: number;
  inventoryUsd: number;
  holdHours: number;
  entries: number;
  naturalCloses: number;
  legAborts: number;
  cashNetUsd: number;
  expectedRebateUsd: number;
  netWithRebateUsd: number;
  mtmWithRebateUsd: number;
};
export type LabShadowSnapshot = {
  schema: 1;
  policy: 'carry-v2';
  algoVersion: 'carry-v3.5';
  at: number;
  startedAt: number;
  restarts: number;
  gapMs: number;
  ticks: number;
  contextAt: number | null;
  minsToSettle: number;
  conservative: LabShadowLedger;
  ideal: LabShadowLedger;
  symbols: LabShadowSymbol[];
};
export type XyzLabView = {
  now: number; state: 'ok' | 'waiting' | 'quiet' | 'unpaired' | 'stale' | 'offline' | 'error'; snapshot: LabSnapshot | null;
  ladder?: LabLadderView;
  ladderMetrics?: LabLadderMetrics | null;
  shadow?: LabShadowSnapshot | null;
};

const SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const DISPLAY_WORDS = new Set([...SYMBOLS, 'XYZ', 'IO', 'WS', 'HTTP', 'REST', 'IOC', 'API', 'P', 'bp', 'ms', 's',
  'USDC', 'USD', 'CPU', 'RSS', 'MiB', 'GB', 'r', 'k']);
const PROGRESS_PORT = 18744;
const LADDER_PORT = 18745;
const LIMIT = 32 * 1024;
const SHADOW_LIMIT = 32 * 1024;
const LADDER_LIMIT = 16 * 1024;
const METRICS_LIMIT = 8 * 1024;
const LADDER_STALE_MS = 5_000;
const LOOPBACK_TIMEOUT_MS = 1500;
const DAY = 86_400_000;
const LADDER_METRICS_REQUIRED = [
  'schema', 'at', 'version', 'algoVersion', 'modeFlags', 'events', 'session', 'lifetime',
  'adverseSlipBp', 'prepMs', 'httpRttMs', 'unrealizedUsd', 'periodCashUsdc', 'topGateBlocks', 'walBytes',
] as const;
const SHADOW_REQUIRED = [
  'schema', 'policy', 'algoVersion', 'at', 'startedAt', 'restarts', 'gapMs', 'ticks',
  'contextAt', 'minsToSettle', 'conservative', 'ideal', 'symbols',
] as const;
const SHADOW_LEDGER_REQUIRED = [
  'name', 'feeBps', 'delayMs', 'equityUsd', 'entries', 'naturalCloses', 'forcedCloses', 'legAborts',
  'openLayers', 'inventoryUsd', 'turnoverUsd', 'grossUsd', 'feesUsd', 'fundingUsd', 'cashNetUsd',
  'expectedRebateUsd', 'selfRebateUsd', 'referralRebateUsd', 'netWithRebateUsd', 'unrealizedUsd',
  'mtmNoRebateUsd', 'mtmWithRebateUsd', 'maxDrawdownWithRebateUsd',
] as const;
const SHADOW_SYMBOL_REQUIRED = [
  'symbol', 'warmed', 'samples', 'sourceAt', 'book', 'basisBp', 'fairBasisBp', 'sigmaBp',
  'carryBuyBph', 'settleCushionBp', 'holdingForFunding', 'aIsolated', 'bIsolated',
  'side', 'layers', 'inventoryUsd', 'holdHours', 'entries', 'naturalCloses', 'legAborts',
  'cashNetUsd', 'expectedRebateUsd', 'netWithRebateUsd', 'mtmWithRebateUsd',
] as const;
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

// 原因用于节流，不把随轮询变化的时间上限带入键中。
function researchTime(value: unknown, max: number, field: 'at' | 'trial.at'): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max) return value;
  throw new DiagnosticValidationError(field, field === 'at' ? '回传时间无效或晚于当前时间' : '测时记录时间无效或晚于回传时间');
}

function readResearch(value: unknown, now: number, iteration: LabIteration | null): LabResearch {
  const row = exactSecretKeys(value, ['schema', 'at', 'generation', 'completed', 'limit', 'phase', 'focus', 'rows', 'trial']);
  const at = researchTime(row.at, now, 'at');
  const generation = integer(row.generation, 1, 999_999, '任次'), limit = integer(row.limit, 1, 1000, '任期');
  const completed = checkField('completed', () => integer(row.completed, 0, limit, '有效轮次')), total = (generation - 1) * limit + completed;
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
    trial = { at: researchTime(t.at, at, 'trial.at'), state: oneOf(t.state, TRIAL_STATES, '测时状态') };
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
      : row.from < (previous.rows[0]?.to ?? 0)) throw new DiagnosticValidationError('rows', '研究窗口与已核实的记录冲突');
  }
}

export function snapshotView(input: unknown, now: number, previous: LabSnapshot | null = null,
  verifiedResearch = previous?.research, lastTrial = verifiedResearch?.trial, onResearchError?: (error: DiagnosticValidationError) => void): XyzLabView {
  const row = exactSecretKeys(input, ['schema', 'version', 'startedAt', 'segments', 'bytes', 'lastSealMs', 'stream', 'iteration'], ['research']);
  const version = checkField('version', () => count(row.version, 1));
  const startedAt = checkField('startedAt', () => count(row.startedAt, 1));
  if (row.schema !== 1 || startedAt > now) throw new DiagnosticValidationError('schema/startedAt', '摘要无效');
  const stream = row.stream === null ? null : checkField('stream', () => readStream(row.stream, startedAt, now));
  const iteration = row.iteration === null ? null : checkField('iteration', () => readIteration(row.iteration, now));
  // 同一进程中两路水位各自前进。重启后首个采集窗口尚未生成，历史研究可能早于此次启动。
  if (previous && startedAt <= previous.startedAt) {
    // 时钟回拨期间重启，等待完整的统计窗口追过上一份摘要，再按原有规则核对研究记录。
    if (startedAt < previous.startedAt && (!stream || stream.from < Math.max(previous.startedAt, previous.stream?.to ?? 0,
      previous.iteration?.at ?? 0))) throw new DiagnosticValidationError('startedAt', '重启时间倒退');
    if ((startedAt === previous.startedAt && version !== previous.version) ||
        (previous.stream && (!stream || stream.from < previous.stream.from || stream.to < previous.stream.to)) ||
        (previous.iteration && (!iteration || iteration.revision < previous.iteration.revision ||
          iteration.at < previous.iteration.at || iteration.published < previous.iteration.published ||
          (iteration.revision === previous.iteration.revision && JSON.stringify(iteration) !== JSON.stringify(previous.iteration))))) {
      throw new DiagnosticValidationError('progress', '摘要倒退');
    }
  }
  const state = now - (stream?.to ?? startedAt) > 45_000 ? 'stale' : !stream ? 'waiting'
    : !stream.pairs.some(p => p.xyz || p.io) ? 'quiet' : !stream.pairs.some(p => p.samples) ? 'unpaired' : 'ok';
  const snapshot: LabSnapshot = {
    schema: 1, version, startedAt, segments: checkField('segments', () => count(row.segments)),
    bytes: checkField('bytes', () => count(row.bytes)),
    lastSealMs: row.lastSealMs === null ? null : checkField('lastSealMs', () => metric(row.lastSealMs)),
    stream, iteration,
  };
  // 旧版省略扩展。新原型尚未回传或扩展无效时，仅撤下本次研究展示，独立采集与验证仍可读取。
  if (Object.hasOwn(row, 'research')) {
    try {
      const next = row.research === null ? null : checkField('research', () => readResearch(row.research, now, iteration));
      if (next?.rows.some(r => r.version > Math.max(version, iteration?.published ?? 0))) throw new DiagnosticValidationError('research.rows', '未知的采集版本');
      if (next && verifiedResearch && previous && startedAt <= previous.startedAt) {
        checkField('research', () => verifyResearchChange(next, verifiedResearch, lastTrial ?? null));
      }
      snapshot.research = next;
    } catch (error) {
      try {
        onResearchError?.(error instanceof DiagnosticValidationError ? error : new DiagnosticValidationError('research', '格式或内容无效'));
      } catch { /* ignore log failure */ }
      snapshot.research = null;
    }
  }
  return { now, state, snapshot };
}

function bounded(value: unknown, lo: number, hi: number): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi) throw Error('执行器指标无效');
  return value;
}

function ladderTime(value: unknown, max: number): number | null {
  return value === null ? null : integer(value, 1, max, '执行器时间');
}

function readLegacyBand(value: unknown, minLen: number): number[] {
  if (!Array.isArray(value) || value.length < minLen || value.length > 3) throw Error('执行器档位无效');
  const out: number[] = [];
  for (const [i, item] of value.entries()) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item <= 0 || item > 1100 || (i > 0 && item <= out[i - 1]!)) {
      throw Error('执行器档位无效');
    }
    out.push(item);
  }
  return out;
}

function readV2Band(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) throw Error('执行器档位无效');
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < -100 || item > 1100) throw Error('执行器档位无效');
    out.push(item);
  }
  return out;
}

function readLadderRolling(value: unknown, now: number): LabLadderRolling {
  if (!isObject(value)) throw Error('执行器滚动状态无效');
  const policy = oneOf(value.policy, ['percentile-v1', 'carry-v2'] as const, '策略版本');
  const isCarryV2 = policy === 'carry-v2';
  const w = exactSecretKeys(value, ROLLING_REQUIRED, isCarryV2 ? ROLLING_V2_OPTIONAL : []);
  const samples = integer(w.samples, 0, isCarryV2 ? 1e9 : 3600, '样本数');
  const sourceAt = ladderTime(w.sourceAt, now);
  const book = w.book === null ? null : oneOf(w.book, ['l2', 'l2Book'] as const, '行情来源');
  const sellXyz = bounded(w.sellXyz, -1000, 1000), buyXyz = bounded(w.buyXyz, -1000, 1000);
  if ((sellXyz === null) !== (sourceAt === null) || (buyXyz === null) !== (sourceAt === null)) throw Error('执行器报价时间无效');
  const since = ladderTime(w.since, now);
  const peakSell = bounded(w.peakSell, -1000, 1000), peakBuy = bounded(w.peakBuy, -1000, 1000);
  const reached = count(w.reached), cost = count(w.cost), moved = count(w.moved), submitted = count(w.submitted);
  if (cost + moved + submitted > reached) throw Error('执行器触档计数无效');
  const rolling: LabLadderRolling = {
    policy, samples, sourceAt, book, sellXyz, buyXyz, since, peakSell, peakBuy, reached, cost, moved, submitted,
  };
  if (isCarryV2) {
    if (Object.hasOwn(w, 'fairBasisBp')) rolling.fairBasisBp = bounded(w.fairBasisBp, -1000, 1000);
    if (Object.hasOwn(w, 'sigmaBp')) rolling.sigmaBp = bounded(w.sigmaBp, 0, 1000);
    if (Object.hasOwn(w, 'carryBph')) rolling.carryBph = bounded(w.carryBph, -1000, 1000);
    if (Object.hasOwn(w, 'minsToSettle')) rolling.minsToSettle = bounded(w.minsToSettle, 0, 60);
    if (Object.hasOwn(w, 'settleCushionBp')) rolling.settleCushionBp = bounded(w.settleCushionBp, -100, 100);
    if (Object.hasOwn(w, 'holdingForFunding')) {
      if (typeof w.holdingForFunding !== 'boolean') throw Error('收息状态无效');
      rolling.holdingForFunding = w.holdingForFunding;
    }
    if (Object.hasOwn(w, 'confirmCount')) rolling.confirmCount = integer(w.confirmCount, 0, 1000, '确认计数');
    if (Object.hasOwn(w, 'cbUntil')) rolling.cbUntil = ladderTime(w.cbUntil, now + DAY);
    if (Object.hasOwn(w, 'liqDistPct')) rolling.liqDistPct = bounded(w.liqDistPct, 0, 1000);
    if (Object.hasOwn(w, 'prepMs')) {
      checkField('prepMs', () => {
        if (w.prepMs === null) {
          rolling.prepMs = null;
        } else {
          const p = exactSecretKeys(w.prepMs, ['last', 'p50']);
          rolling.prepMs = { last: checkField('last', () => bounded(p.last, 0, 600_000)), p50: checkField('p50', () => bounded(p.p50, 0, 600_000)) };
        }
      });
    }
  }
  return rolling;
}

// 兼容原型机实盘执行器三代协议（r11、percentile-v1、carry-v2），拒绝未知键或非法数值。
export function ladderView(input: unknown, now: number): LabLadderView {
  const row = exactSecretKeys(input, LADDER_REQUIRED, ['rolling']);
  const hasRolling = Object.hasOwn(row, 'rolling');
  const rolling = hasRolling ? checkField('rolling', () => readLadderRolling(row.rolling, now)) : undefined;
  const isCarryV2 = rolling?.policy === 'carry-v2';
  if (row.schema !== 1 || row.receivedUsdc !== null) throw new DiagnosticValidationError('schema/receivedUsdc', '执行器摘要无效');
  const at = checkField('at', () => integer(row.at, 1, now, '执行器回报时间'));
  const symbol = checkField('symbol', () => isCarryV2 ? oneOf(row.symbol, LADDER_SYMBOLS, '执行器标的') : oneOf(row.symbol, ['NVDA'] as const, '执行器标的'));
  const state = checkField('state', () => oneOf(row.state, LADDER_STATES, '执行器状态'));
  const reason = checkField('reason', () => oneOf(row.reason, isCarryV2 ? LADDER_V2_REASONS : LADDER_BASE_REASONS, '执行器原因'));
  const checkedAt = checkField('checkedAt', () => ladderTime(row.checkedAt, now));
  const side = row.side === null ? null : checkField('side', () => oneOf(row.side, ['sellXyz', 'buyXyz'] as const, '持仓方向'));
  const layers = row.layers === null ? null : checkField('layers', () => integer(row.layers, 0, isCarryV2 ? 5 : 3, '持仓档数'));
  let bands: LabLadderBands | null = null;
  if (row.bands !== null) {
    bands = checkField('bands', () => {
      const b = exactSecretKeys(row.bands, ['open', 'close']);
      const open = isCarryV2 ? readV2Band(b.open) : readLegacyBand(b.open, hasRolling ? 1 : 3);
      const close = isCarryV2 ? readV2Band(b.close) : readLegacyBand(b.close, hasRolling ? 1 : 3);
      if (open.length !== close.length || (!isCarryV2 && close.at(-1)! >= open[0]!)) throw Error('执行器档位无效');
      return { open, close };
    });
  }
  const amount = (field: string, value: unknown) => checkField(field, () => bounded(value, -1e7, 1e7));
  const snapshot: LabLadderSnapshot = {
    schema: 1, at, symbol, state, reason, checkedAt,
    ...(rolling ? { rolling } : {}),
    side, layers, bands, cycles: checkField('cycles', () => integer(row.cycles, 0, 1e7, '完成往返')),
    xyzQty: amount('xyzQty', row.xyzQty), ioQty: amount('ioQty', row.ioQty),
    cashUsdc: amount('cashUsdc', row.cashUsdc), feeUsdc: amount('feeUsdc', row.feeUsdc), fundingUsdc: amount('fundingUsdc', row.fundingUsdc),
    expectedRebateUsdc: amount('expectedRebateUsdc', row.expectedRebateUsdc), selfUsdc: amount('selfUsdc', row.selfUsdc), referralUsdc: amount('referralUsdc', row.referralUsdc),
    receivedUsdc: null,
    lastAction: row.lastAction === null ? null : checkField('lastAction', () => oneOf(row.lastAction, ['open', 'close', 'reduce'] as const, '最近动作')),
    lastAt: checkField('lastAt', () => ladderTime(row.lastAt, now)),
  };
  return { state: now - at > LADDER_STALE_MS ? 'stale' : 'ok', snapshot };
}

function boolField(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw Error(`${name}无效`);
  return value;
}

function nullableBoolField(value: unknown, name: string): boolean | null {
  if (value === null) return null;
  return boolField(value, name);
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 校验 r23+ 独立执行器只读扩展指标（127.0.0.1:18745/v1/metrics，精确 15 键、零 0x、零凭据）。
export function ladderMetricsView(input: unknown, now: number): LabLadderMetrics {
  const row = exactSecretKeys(input, LADDER_METRICS_REQUIRED);
  if (row.schema !== 1) throw new DiagnosticValidationError('schema', '执行器指标版本无效');
  const at = checkField('at', () => integer(row.at, 1, now, '执行器指标时间'));
  const version = row.version === null ? null : checkField('version', () => integer(row.version, 1, 10_000, '执行器版本'));
  const algoVersion = checkField('algoVersion', () => oneOf(row.algoVersion, ['carry-v3.5'] as const, '策略算法版本'));
  const modeFlags = checkField('modeFlags', () => {
    const m = exactSecretKeys(row.modeFlags, ['paused', 'flatten', 'upgrading']);
    return {
      paused: boolField(m.paused, '停新状态'),
      flatten: boolField(m.flatten, '安全平仓状态'),
      upgrading: boolField(m.upgrading, '升级冻结状态'),
    };
  });
  const events = checkField('events', () => {
    const e = exactSecretKeys(row.events, ['bootId', 'seq', 'writtenBytes', 'rotated', 'lastEventAt', 'dropped']);
    if (typeof e.bootId !== 'string' || !/^[0-9a-f]{12}$/.test(e.bootId)) throw Error('启动标识无效');
    return {
      bootId: e.bootId,
      seq: count(e.seq),
      writtenBytes: count(e.writtenBytes),
      rotated: boolField(e.rotated, '轮转状态'),
      lastEventAt: ladderTime(e.lastEventAt, now),
      dropped: count(e.dropped),
    };
  });
  const session = checkField('session', () => {
    const s = exactSecretKeys(row.session, ['startedAt', 'fills', 'zeroMisses', 'partials', 'rescues', 'rejectsByCode']);
    if (!isObject(s.rejectsByCode)) throw Error('拒单统计无效');
    const entries = Object.entries(s.rejectsByCode);
    if (entries.length > 16) throw Error('拒单统计项超限');
    const rejectsByCode: Record<string, number> = {};
    for (const [k, v] of entries) {
      if (!/^[a-z_]{1,24}$/.test(k) || FORBIDDEN_RECORD_KEYS.has(k)) throw Error('拒单编码无效');
      Object.defineProperty(rejectsByCode, k, { value: count(v), enumerable: true, writable: true, configurable: true });
    }
    return {
      startedAt: integer(s.startedAt, 1, now, '执行器启动时间'),
      fills: count(s.fills),
      zeroMisses: count(s.zeroMisses),
      partials: count(s.partials),
      rescues: count(s.rescues),
      rejectsByCode,
    };
  });
  const amount = (field: string, value: unknown) => checkField(field, () => bounded(value, -1e7, 1e7));
  const lifetime = checkField('lifetime', () => {
    const l = exactSecretKeys(row.lifetime, ['cycles', 'cashUsdc', 'feeUsdc', 'fundingUsdc', 'expectedRebateUsdc']);
    return {
      cycles: integer(l.cycles, 0, 1e7, '累计往返'),
      cashUsdc: bounded(l.cashUsdc, -1e7, 1e7),
      feeUsdc: bounded(l.feeUsdc, -1e7, 1e7),
      fundingUsdc: bounded(l.fundingUsdc, -1e7, 1e7),
      expectedRebateUsdc: bounded(l.expectedRebateUsdc, -1e7, 1e7),
    };
  });
  const adverseSlipBp = checkField('adverseSlipBp', () => {
    const a = exactSecretKeys(row.adverseSlipBp, ['last', 'max', 'recent3']);
    if (!Array.isArray(a.recent3) || a.recent3.length > 3) throw Error('近期滑点数组无效');
    const recent3 = a.recent3.map(item => {
      if (typeof item !== 'number' || !Number.isFinite(item) || item < -1000 || item > 1000) throw Error('近期滑点无效');
      return item;
    });
    return {
      last: bounded(a.last, -1000, 1000),
      max: bounded(a.max, -1000, 1000),
      recent3,
    };
  });
  const prepMs = checkField('prepMs', () => {
    const p = exactSecretKeys(row.prepMs, ['last', 'p50', 'p95', 'lastDecision', 'lastSign', 'lastWal']);
    return {
      last: bounded(p.last, 0, 600_000),
      p50: bounded(p.p50, 0, 600_000),
      p95: bounded(p.p95, 0, 600_000),
      lastDecision: bounded(p.lastDecision, 0, 600_000),
      lastSign: bounded(p.lastSign, 0, 600_000),
      lastWal: bounded(p.lastWal, 0, 600_000),
    };
  });
  const httpRttMs = checkField('httpRttMs', () => {
    const h = exactSecretKeys(row.httpRttMs, ['last', 'p50', 'p95']);
    return {
      last: bounded(h.last, 0, 600_000),
      p50: bounded(h.p50, 0, 600_000),
      p95: bounded(h.p95, 0, 600_000),
    };
  });
  const topGateBlocks = checkField('topGateBlocks', () => {
    if (!Array.isArray(row.topGateBlocks) || row.topGateBlocks.length > 8) throw Error('门控统计无效');
    return row.topGateBlocks.map(item => {
      const g = exactSecretKeys(item, ['reason', 'count']);
      if (typeof g.reason !== 'string' || !/^[A-Za-z0-9_]{1,40}$/.test(g.reason)
          || FORBIDDEN_RECORD_KEYS.has(g.reason) || /0x/i.test(g.reason)) throw Error('门控原因无效');
      return { reason: g.reason, count: count(g.count) };
    });
  });
  return {
    schema: 1,
    at,
    version,
    algoVersion,
    modeFlags,
    events,
    session,
    lifetime,
    adverseSlipBp,
    prepMs,
    httpRttMs,
    unrealizedUsd: amount('unrealizedUsd', row.unrealizedUsd),
    periodCashUsdc: amount('periodCashUsdc', row.periodCashUsdc),
    topGateBlocks,
    walBytes: checkField('walBytes', () => count(row.walBytes)),
  };
}

function readShadowLedger(value: unknown, expectedName: 'conservative' | 'ideal'): LabShadowLedger {
  const l = exactSecretKeys(value, SHADOW_LEDGER_REQUIRED);
  const name = oneOf(l.name, [expectedName] as const, '影子账本');
  return {
    name,
    feeBps: metric(l.feeBps, 1000),
    delayMs: metric(l.delayMs, 600_000),
    equityUsd: metric(l.equityUsd, 1e9),
    entries: count(l.entries),
    naturalCloses: count(l.naturalCloses),
    forcedCloses: count(l.forcedCloses),
    legAborts: count(l.legAborts),
    openLayers: integer(l.openLayers, 0, 1000, '影子在仓层数'),
    inventoryUsd: metric(l.inventoryUsd, 1e9),
    turnoverUsd: metric(l.turnoverUsd, 1e12),
    grossUsd: metric(l.grossUsd, 1e9, true),
    feesUsd: metric(l.feesUsd, 1e9),
    fundingUsd: metric(l.fundingUsd, 1e9, true),
    cashNetUsd: metric(l.cashNetUsd, 1e9, true),
    expectedRebateUsd: metric(l.expectedRebateUsd, 1e9),
    selfRebateUsd: metric(l.selfRebateUsd, 1e9),
    referralRebateUsd: metric(l.referralRebateUsd, 1e9),
    netWithRebateUsd: metric(l.netWithRebateUsd, 1e9, true),
    unrealizedUsd: metric(l.unrealizedUsd, 1e9, true),
    mtmNoRebateUsd: metric(l.mtmNoRebateUsd, 1e9, true),
    mtmWithRebateUsd: metric(l.mtmWithRebateUsd, 1e9, true),
    maxDrawdownWithRebateUsd: metric(l.maxDrawdownWithRebateUsd, 1e9),
  };
}

// 校验 r23+ 采集端 24/7 影子模拟精简视图（127.0.0.1:18744/v1/shadow，compactView 精确契约、零 0x）。
export function shadowView(input: unknown, now: number): LabShadowSnapshot {
  const row = exactSecretKeys(input, SHADOW_REQUIRED);
  if (row.schema !== 1) throw new DiagnosticValidationError('schema', '影子模拟版本无效');
  const policy = checkField('policy', () => oneOf(row.policy, ['carry-v2'] as const, '影子策略'));
  const algoVersion = checkField('algoVersion', () => oneOf(row.algoVersion, ['carry-v3.5'] as const, '影子算法版本'));
  const at = checkField('at', () => integer(row.at, 1, now, '影子回报时间'));
  const startedAt = checkField('startedAt', () => integer(row.startedAt, 1, now, '影子启动时间'));
  const restarts = checkField('restarts', () => count(row.restarts));
  const gapMs = checkField('gapMs', () => integer(row.gapMs, 0, 1e15, '影子断流时长'));
  const ticks = checkField('ticks', () => integer(row.ticks, 0, 1e15, '影子帧数'));
  const contextAt = checkField('contextAt', () => ladderTime(row.contextAt, now));
  const minsToSettle = checkField('minsToSettle', () => {
    const v = bounded(row.minsToSettle, 0, 60);
    if (v === null) throw Error('距整点分钟无效');
    return v;
  });
  const conservative = checkField('conservative', () => readShadowLedger(row.conservative, 'conservative'));
  const ideal = checkField('ideal', () => readShadowLedger(row.ideal, 'ideal'));
  const symbols = checkField('symbols', () => {
    if (!Array.isArray(row.symbols) || row.symbols.length < 1 || row.symbols.length > LADDER_SYMBOLS.length) {
      throw Error('影子标的数无效');
    }
    const seen = new Set<string>();
    return row.symbols.map(item => {
      const s = exactSecretKeys(item, SHADOW_SYMBOL_REQUIRED);
      const symbol = oneOf(s.symbol, LADDER_SYMBOLS, '影子标的');
      if (seen.has(symbol)) throw Error('影子标的重复');
      seen.add(symbol);
      const book = s.book === null ? null : oneOf(s.book, ['l2', 'l2Book'] as const, '影子行情来源');
      const side = s.side === null ? null : oneOf(s.side, ['sellXyz', 'buyXyz'] as const, '影子持仓方向');
      const layers = integer(s.layers, 0, 100, '影子层数');
      if ((layers > 0) !== (side !== null)) throw Error('影子持仓方向与层数不一致');
      return {
        symbol,
        warmed: boolField(s.warmed, '预热状态'),
        samples: count(s.samples),
        sourceAt: ladderTime(s.sourceAt, now),
        book,
        basisBp: bounded(s.basisBp, -1000, 1000),
        fairBasisBp: bounded(s.fairBasisBp, -1000, 1000),
        sigmaBp: metric(s.sigmaBp, 10_000),
        carryBuyBph: metric(s.carryBuyBph, 100_000, true),
        settleCushionBp: metric(s.settleCushionBp, 1000, true),
        holdingForFunding: boolField(s.holdingForFunding, '收息状态'),
        aIsolated: nullableBoolField(s.aIsolated, 'XYZ 逐仓标记'),
        bIsolated: nullableBoolField(s.bIsolated, 'IO 逐仓标记'),
        side,
        layers,
        inventoryUsd: metric(s.inventoryUsd, 1e9),
        holdHours: metric(s.holdHours, 1e6),
        entries: count(s.entries),
        naturalCloses: count(s.naturalCloses),
        legAborts: count(s.legAborts),
        cashNetUsd: metric(s.cashNetUsd, 1e9, true),
        expectedRebateUsd: metric(s.expectedRebateUsd, 1e9),
        netWithRebateUsd: metric(s.netWithRebateUsd, 1e9, true),
        mtmWithRebateUsd: metric(s.mtmWithRebateUsd, 1e9, true),
      };
    });
  });
  return {
    schema: 1, policy, algoVersion, at, startedAt, restarts, gapMs, ticks,
    contextAt, minsToSettle, conservative, ideal, symbols,
  };
}

class LoopbackHttpStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super('响应无效');
    this.statusCode = statusCode;
  }
}

function isUnsupportedError(error: unknown): boolean {
  const err = error as { statusCode?: unknown } | null;
  return (error instanceof LoopbackHttpStatusError || typeof err?.statusCode === 'number')
    && (err?.statusCode === 403 || err?.statusCode === 404);
}

function isOfflineError(error: unknown): boolean {
  const err = error as { code?: unknown; name?: unknown; cause?: { name?: unknown } } | null;
  return err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET' || err?.code === 'ABORT_ERR' || err?.code === 'ETIMEDOUT'
    || err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.cause?.name === 'TimeoutError';
}

// 固定回环地址、独立连接，不使用全局代理或跟随重定向。截止时间覆盖建连、响应头和整个响应体。
async function readLoopbackJson(port: number, path: string, headers: Record<string, string>, limit: number): Promise<unknown> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1', port, path, agent: false,
      headers, signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS), maxHeaderSize: 4096,
    }, resolve);
    req.on('error', reject);
    req.on('upgrade', (_, socket) => { socket.destroy(); reject(Error('响应无效')); });
  });
  try {
    if (res.statusCode !== 200) {
      const code = res.statusCode ?? 0;
      res.destroy();
      throw new LoopbackHttpStatusError(code);
    }
    if (!/^application\/json(?:;|$)/i.test(res.headers['content-type'] ?? '') ||
        Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw Error('响应无效');
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > limit) {
        res.destroy();
        throw Error('摘要超限');
      }
      chunks.push(buf);
    }
    if (!res.complete) throw Error('摘要不完整');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } finally {
    if (!res.destroyed && !res.complete) res.destroy();
  }
}

const LOG_THROTTLE_MS = 5 * 60_000;

export function createXyzLabReader(options?: {
  log?: (line: string) => void;
  now?: () => number;
  readJson?: (port: number, path: string, headers: Record<string, string>, limit: number) => Promise<unknown>;
}): () => Promise<XyzLabView> {
  const log = options?.log ?? (line => process.stderr.write(`${line}\n`));
  const clock = options?.now ?? Date.now;
  const fetchJson = options?.readJson ?? readLoopbackJson;
  let previous: LabSnapshot | null = null;
  // 无效或缺失的扩展不能降低同一次运行中已核实的研究水位，也不能继续当作有效内容展示。
  let verifiedResearch: LabResearch | null = null;
  let lastTrial: LabResearch['trial'] = null;
  let previousLadder: LabLadderSnapshot | null = null;
  let pending: Promise<XyzLabView> | undefined;
  const loggedAt = new Map<string, number>();

  function logValidation(endpoint: string, error: unknown, now: number): void {
    try {
      const detail = formatValidationIssue(error);
      const key = `${endpoint}:${detail}`;
      const prevAt = loggedAt.get(key);
      if (prevAt !== undefined && now - prevAt < LOG_THROTTLE_MS) return;
      if (prevAt !== undefined) {
        loggedAt.delete(key);
      } else if (loggedAt.size >= 64) {
        const oldest = loggedAt.keys().next().value;
        if (oldest !== undefined) loggedAt.delete(oldest);
      }
      loggedAt.set(key, now);
      log(`[xyz-lab] ${endpoint} 校验失败（已脱敏）：${detail}`);
    } catch {
      // 日志异常不得影响 /api/xyz-lab 返回
    }
  }

  function logReadFailure(endpoint: string, error: unknown, now: number): void {
    // 传输层可能带回原始响应或凭据，只保留读取器定义的固定原因。
    const known = error instanceof SyntaxError || (error instanceof Error && ['响应无效', '摘要超限', '摘要不完整'].includes(error.message));
    logValidation(endpoint, known ? error : new Error('读取失败'), now);
  }

  async function load(): Promise<XyzLabView> {
    const [progressResult, ladderResult, metricsResult, shadowResult] = await Promise.allSettled([
      fetchJson(PROGRESS_PORT, '/v1/progress', { 'X-XYZ-Lab': '1', 'X-XYZ-Research': '1' }, LIMIT),
      fetchJson(LADDER_PORT, '/v1/ladder', { 'X-XYZ-Lab': '1' }, LADDER_LIMIT),
      fetchJson(LADDER_PORT, '/v1/metrics', { 'X-XYZ-Lab': '1' }, METRICS_LIMIT),
      fetchJson(PROGRESS_PORT, '/v1/shadow', { 'X-XYZ-Lab': '1' }, SHADOW_LIMIT),
    ]);
    const now = clock();
    let ladder: LabLadderView;
    if (ladderResult.status === 'fulfilled') {
      try {
        const next = ladderView(ladderResult.value, now);
        if (next.snapshot && (next.state === 'ok' || !previousLadder || next.snapshot.at >= previousLadder.at)) {
          previousLadder = next.snapshot;
        }
        ladder = next;
      } catch (error) {
        logValidation('/v1/ladder', error, now);
        ladder = { state: 'error', snapshot: previousLadder };
      }
    } else {
      const offline = isOfflineError(ladderResult.reason);
      if (!offline) logReadFailure('/v1/ladder', ladderResult.reason, now);
      ladder = { state: offline ? 'offline' : 'error', snapshot: previousLadder };
    }
    let ladderMetrics: LabLadderMetrics | null = null;
    if (metricsResult.status === 'fulfilled') {
      try {
        ladderMetrics = ladderMetricsView(metricsResult.value, now);
      } catch (error) {
        logValidation('/v1/metrics', error, now);
      }
    } else if (!isUnsupportedError(metricsResult.reason) && !isOfflineError(metricsResult.reason)) {
      logReadFailure('/v1/metrics', metricsResult.reason, now);
    }
    let shadow: LabShadowSnapshot | null = null;
    if (shadowResult.status === 'fulfilled') {
      try {
        shadow = shadowView(shadowResult.value, now);
      } catch (error) {
        logValidation('/v1/shadow', error, now);
      }
    } else if (!isUnsupportedError(shadowResult.reason) && !isOfflineError(shadowResult.reason)) {
      logReadFailure('/v1/shadow', shadowResult.reason, now);
    }
    if (progressResult.status === 'fulfilled') {
      try {
        const view = snapshotView(progressResult.value, now, previous, verifiedResearch, lastTrial, error => logValidation('/v1/progress.research', error, now));
        if (!previous || (view.snapshot && view.snapshot.startedAt > previous.startedAt)) {
          verifiedResearch = null;
          lastTrial = null;
        }
        if (view.snapshot?.research) {
          verifiedResearch = view.snapshot.research;
          if (verifiedResearch.trial) lastTrial = verifiedResearch.trial;
        }
        previous = view.snapshot;
        return { ...view, ladder, ladderMetrics, shadow };
      } catch (error) {
        logValidation('/v1/progress', error, now);
        return { now, state: 'error', snapshot: previous, ladder, ladderMetrics, shadow };
      }
    }
    const progressOffline = isOfflineError(progressResult.reason);
    if (!progressOffline) logReadFailure('/v1/progress', progressResult.reason, now);
    return { now, state: progressOffline ? 'offline' : 'error', snapshot: previous, ladder, ladderMetrics, shadow };
  }
  return () => pending ??= load().finally(() => { pending = undefined; });
}
