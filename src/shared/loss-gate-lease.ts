// DEX 与独立 MEV Worker 共用的亏损熔断租约（docs/loss-breaker.md）。租约只存在内存，最后推送原子落盘供重启恢复。
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const LOSS_GATE_LEASE_MS = 60_000;
export const LOSS_GATE_FILE = 'loss-gate.json';

export interface LossGatePush {
  instanceId: string;
  seq: number;
  enabled: boolean;
  status: 'clear' | 'tripped' | 'unknown';
  tripId: string | null;
}

export interface LossGateBlock {
  code: 'loss_breaker_open' | 'loss_breaker_unknown';
  message: string;
}

export type LossGateOpenGate = () => LossGateBlock | null;

export interface LossGateView {
  received: boolean;
  expired: boolean;
  blocked: boolean;
  persistenceError: string | null;
}

const TRIPPED: LossGateBlock = { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓，平仓、减仓、撤单和对冲照常' };
const UNKNOWN: LossGateBlock = { code: 'loss_breaker_unknown', message: '当日亏损熔断状态未知或推送已过期，已暂停新开仓，平仓、减仓、撤单和对冲照常' };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 180);

/** 推送格式不合法必须显式拒绝，不能当成未启用或旧推送。 */
export function parseLossGatePush(input: unknown): LossGatePush {
  if (!isObject(input)) throw new Error('熔断推送格式无效');
  const { instanceId, seq, enabled, status, tripId } = input;
  if (typeof instanceId !== 'string' || !instanceId.trim() || instanceId.length > 128
    || !Number.isSafeInteger(seq) || (seq as number) < 0
    || typeof enabled !== 'boolean'
    || (status !== 'clear' && status !== 'tripped' && status !== 'unknown')
    || (tripId !== null && (typeof tripId !== 'string' || tripId.length > 128))) throw new Error('熔断推送格式无效');
  return { instanceId, seq: seq as number, enabled, status, tripId };
}

const signature = (push: LossGatePush): string => JSON.stringify(push);

function writeReplica(file: string, push: LossGatePush): void {
  const temp = `${file}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, signature(push), 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, file);
  } catch (error) {
    if (fd !== null) try { closeSync(fd); } catch { /* 保留原错误 */ }
    try { rmSync(temp, { force: true }); } catch { /* 保留原错误 */ }
    throw error;
  }
}

export function createLossGateLease({ dir, monoNow = () => performance.now(), log = () => undefined }: {
  dir: string;
  monoNow?: () => number;
  log?: (line: string) => void;
}) {
  const file = join(dir, LOSS_GATE_FILE);
  let last: LossGatePush | null = null;
  let lastSignature = '';
  let savedSignature = '';
  /** 只有本进程收到过推送才有租约；磁盘上的状态重启后按已过期处理。 */
  let receivedMonoAt = -Infinity;
  let persistenceError: string | null = null;
  let unreadable = false;
  mkdirSync(dir, { recursive: true });
  try {
    const saved = parseLossGatePush(JSON.parse(readFileSync(file, 'utf8')));
    last = saved;
    lastSignature = savedSignature = signature(saved);
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'ENOENT') {
      unreadable = true;
      persistenceError = `熔断副本无法读取：${textOf(error)}`;
      log(`亏损熔断：${persistenceError}，按状态未知暂停新开仓`);
    }
  }

  function expired(): boolean {
    if (!last) return false;
    const elapsed = monoNow() - receivedMonoAt;
    return !(elapsed >= 0 && elapsed < LOSS_GATE_LEASE_MS);
  }

  function openBlock(): LossGateBlock | null {
    if (unreadable) return UNKNOWN;
    if (!last) return null;
    if (last.status === 'tripped') return TRIPPED;
    if (last.status === 'unknown') return UNKNOWN;
    if (expired() && last.enabled) return UNKNOWN;
    return null;
  }

  function view(): LossGateView {
    return { received: last !== null, expired: expired(), blocked: openBlock() !== null, persistenceError };
  }

  return {
    openBlock,
    view,
    receive(input: unknown): { accepted: boolean; persisted: boolean; view: LossGateView } {
      const push = parseLossGatePush(input);
      const nextSignature = signature(push);
      if (last && push.instanceId === last.instanceId) {
        if (push.seq < last.seq || (push.seq === last.seq && nextSignature !== lastSignature)) return { accepted: false, persisted: persistenceError === null, view: view() };
      }
      last = push;
      lastSignature = nextSignature;
      receivedMonoAt = monoNow();
      unreadable = false;
      if (nextSignature !== savedSignature) {
        try {
          writeReplica(file, push);
          savedSignature = nextSignature;
          persistenceError = null;
        } catch (error) {
          // 内存状态已生效，不因磁盘故障误拦；每次续约都会重写，重启前没写成的状态由下一次推送补上。
          const text = `熔断副本写入失败：${textOf(error)}`;
          if (text !== persistenceError) log(`亏损熔断：${text}，内存状态继续生效，下次推送重试`);
          persistenceError = text;
        }
      } else persistenceError = null;
      return { accepted: true, persisted: persistenceError === null, view: view() };
    },
  };
}
