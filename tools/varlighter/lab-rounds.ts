// 只在本机记账。心跳由各自的 Codex 会话在应用中操作和核实，工具不修改应用配置。
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { syncLock } from './lab-archive.ts';

type Owner = { owner: string; automationId: string };
type Pending = { ticket: string; successor?: string; automationId?: string };
type Rotation = Owner & {
  generation: number; limit: number; completed: number; lastTo: number; ids: string[];
  running: string | null; pending: Pending | null; previous: Owner;
};

const lockName = createHash('sha256').update('xyz-io-lab/rotation').digest('hex');
const uuid = (s: unknown): s is string => typeof s === 'string'
  && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function validate(s: Rotation) {
  const p = s.pending;
  if (!uuid(s.owner) || !uuid(s.automationId) || !positive(s.generation) || !positive(s.lastTo)
    || !positive(s.limit) || !Array.isArray(s.ids) || s.ids.length !== s.completed || s.completed > s.limit
    || s.ids.some(id => !id || typeof id !== 'string') || new Set(s.ids).size !== s.completed
    || (s.running !== null && !uuid(s.running)) || (p !== null) !== (s.completed === s.limit)
    || (p !== null && (s.running || !uuid(p.ticket) || (p.successor !== undefined && (!uuid(p.successor) || p.successor === s.owner))
      || (p.automationId !== undefined && (!p.successor || !uuid(p.automationId) || p.automationId === s.automationId))))) {
    throw Error('轮次记录异常，保留原文件');
  }
}

function credit(dir: string, s: Rotation) {
  // 每轮只认领一条已有明细的完成记录。重试不能重新使用实验编号、明细文件或时间窗口。
  const rows = readFileSync(join(dir, 'experiments.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const matching = rows.filter(row => row.run === s.running);
  const row = matching[0];
  if (matching.length !== 1 || row.owner !== s.owner || row.generation !== s.generation || row.source !== 'server'
    || row.status !== 'done' || !positive(row.version) || !positive(row.samples) || typeof row.conclusion !== 'string'
    || !row.conclusion.trim() || !positive(row.from) || !positive(row.to) || row.from < s.lastTo
    || row.to <= row.from || row.to - row.from > 86_400_000 || typeof row.id !== 'string'
    || !/^[a-zA-Z0-9_-]{1,120}$/.test(row.id) || row.file !== row.id + '.json'
    || rows.some(other => other !== row && (other.id === row.id || other.file === row.file))) {
    throw Error('未找到唯一有效的新窗口完成记录');
  }
  const path = join(dir, row.file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw Error('实验明细文件异常');
  const details = JSON.parse(readFileSync(path, 'utf8'));
  if (['run', 'from', 'to', 'version', 'samples'].some(k => details[k] !== row[k])
    || !details.result || typeof details.result !== 'object' || !Object.keys(details.result).length) {
    throw Error('实验明细与完成记录不符');
  }
  s.ids.push(row.id);
  s.lastTo = row.to;
  s.completed++;
  s.running = null;
  if (s.completed === s.limit) s.pending = { ticket: randomUUID() };
}

function change(dir: string, s: Rotation, actor: string, [op, token, id]: string[]) {
  const owner = actor === s.owner;
  if (op === 'begin') {
    if (!owner || token !== s.automationId || s.pending || s.running) throw Error('未接任、正在交接或已有在途实验');
    s.running = randomUUID();
  } else if (op === 'finish' || op === 'abort') {
    if (!owner || !s.running || s.running !== token) throw Error('没有对应的在途实验');
    if (op === 'finish') credit(dir, s);
    else s.running = null;
  } else {
    const p = s.pending;
    if (!p || token !== p.ticket) throw Error('交接轮次不符');
    if (op === 'bind' && owner && uuid(id) && id !== actor && (!p.successor || p.successor === id)) {
      p.successor = id;
    } else if (op === 'stage' && actor === p.successor && uuid(id) && id !== s.automationId
      && (!p.automationId || p.automationId === id)) {
      p.automationId = id;
    } else if (op === 'accept' && actor === p.successor && p.automationId && id === p.automationId) {
      s.previous = { owner: s.owner, automationId: s.automationId };
      s.owner = actor;
      s.automationId = id;
      s.generation++;
      s.completed = 0;
      s.ids = [];
      s.pending = null;
    } else if (op === 'reset' && owner) {
      // 仅当前任核实交接失败且候选未启用时使用。迟到的接班操作不能复用旧票。
      s.pending = { ticket: randomUUID() };
    } else throw Error('交接操作、会话或任务不符');
  }
}

export function labRounds(dir: string, actor: string, args: string[]) {
  const lock = syncLock(dir, lockName);
  try {
    const path = join(dir, 'rotation.json');
    const state: Rotation = JSON.parse(readFileSync(path, 'utf8'));
    validate(state);
    if (args[0] !== 'status') {
      change(dir, state, actor, args);
      validate(state);
      const tmp = path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', flush: true, mode: 0o600 });
      renameSync(tmp, path);
    }
    return state;
  } finally { lock.close(); }
}

if (import.meta.main) {
  console.log(JSON.stringify(labRounds(join(homedir(), '.cache', 'xyz-io-lab'), process.env.CODEX_THREAD_ID ?? '', process.argv.slice(2))));
}
